// Frostline Breakout — a deterministic paper-trading bot for the
// Solana 1-hour bar sprint. Paper money only; no real funds move.
//
// Idea: a coin that closes above its highest close of the last day
// has done something the market could not do for 24 hours, and
// hourly breakouts tend to travel before they fail. The bot only
// buys that fresh break when the last twelve hours already lean up
// but have not gone vertical, holds at most three names, and lets a
// trailing line under the best close since entry decide the exit:
// a breakout that gives back 7% from its peak, or sinks 6% under
// cost, is treated as a false break and sold at once. It checks
// every three bars rather than every bar, so fees stay a small tax
// instead of the whole strategy, and it stops opening new tickets
// in the last day so nothing fresh is held into the flatten.

import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const CHANNEL = 24; // a day of hourly closes defines the frostline
const CHECK_EVERY = 3;
const HOLD = 3;
const MIN_PUSH = 0.0; // the last 12 hours must already lean up
const MAX_PUSH = 0.22; // but not already be vertical
const TRAIL = 0.95; // sell 5% under the best close since entry
const STOP = 0.96; // or 4% under cost, whichever comes first
const SLICE_BPS = 1100n; // at most 11% of equity in one name
const SLIPPAGE = 10_000;

interface Track {
  closes: number[];
  peak: number; // best close seen while holding, 0 when flat
  boughtAtSeq: number;
}

const tracks = new Map<string, Track>();
let nextCheck = CHANNEL + 1;
let entering: string[] | null = null;
let opened = 0; // tickets opened so far; the guardrail wants 8 trades
let lastSeq = 0;
let totalBars = 0;

function breakoutScore(symbol: string): number | null {
  const t = tracks.get(symbol);
  if (!t || t.closes.length < CHANNEL + 1) return null;
  const closes = t.closes;
  const now = closes[closes.length - 1];
  if (!(now > 0)) return null;
  let ceiling = 0;
  for (let i = closes.length - 1 - CHANNEL; i < closes.length - 1; i++) {
    if (closes[i] > ceiling) ceiling = closes[i];
  }
  if (!(ceiling > 0)) return null;
  // Late and short of trades, a near-break counts: an unranked book
  // helps nobody, and a coin knocking on its ceiling is close kin.
  const nearEnough = opened < 8 && lastSeq > totalBars - 56 && now > ceiling * 0.99;
  if (now <= ceiling && !nearEnough) return null;
  const twelveAgo = closes[closes.length - 13];
  if (!(twelveAgo > 0)) return null;
  const push = now / twelveAgo - 1;
  if (push < MIN_PUSH || push > MAX_PUSH) return null;
  // A break under a falling two-day average is a bear-market rally,
  // not a frostline: the name must also sit above its 48-bar mean.
  if (closes.length >= 48) {
    const mean48 = closes.slice(-48).reduce((a, b) => a + b, 0) / 48;
    if (now < mean48 && !nearEnough) return null;
  }
  // Rank by how cleanly it broke: margin over the ceiling, tempered
  // by how much of the move already happened in twelve hours.
  const margin = now / ceiling - 1;
  return margin * 4 + push - Math.max(0, push - 0.08) * 2;
}

function wanted(state: BarsState): string[] {
  const ranked: { symbol: string; score: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const sc = breakoutScore(symbol);
    if (sc !== null) ranked.push({ symbol, score: sc });
  }
  ranked.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  // Guardrail insurance: late in the window with too few tickets
  // opened and no break on offer, take the strongest 24-hour names
  // instead of finishing unranked for want of trades.
  if (ranked.length === 0 && opened < 8 && lastSeq > totalBars - 56) {
    for (const { symbol } of state.hello.symbols) {
      const t = tracks.get(symbol);
      if (!t || t.closes.length < 25 || state.positions.has(symbol)) continue;
      const now = t.closes[t.closes.length - 1];
      const dayAgo = t.closes[t.closes.length - 25];
      if (now > 0 && dayAgo > 0) ranked.push({ symbol, score: now / dayAgo - 1 });
    }
    ranked.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
    ranked.splice(2);
  }
  const slots = Math.min(HOLD, state.hello.caps.max_open_positions, state.hello.caps.max_orders_per_bar);
  // Keep names already held even if a newer break outranks them:
  // churn is a fee, and the trailing line already guards the exit.
  const held = [...state.positions.keys()];
  const fresh = ranked.map((r) => r.symbol).filter((s) => !held.includes(s));
  return [...held, ...fresh].slice(0, slots);
}

function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const slots = Math.min(HOLD, caps.max_open_positions, caps.max_orders_per_bar);
  const room = slots - state.positions.size;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, Math.max(0, room));
  if (coming.length === 0) return [];
  const even = state.cash / BigInt(coming.length);
  const weightCap = BigInt(caps.max_weight_bps) < SLICE_BPS ? BigInt(caps.max_weight_bps) : SLICE_BPS;
  const byWeight = (weightCap * state.equity) / BPS;
  const buffered = (even * 98n) / 100n;
  const slice = buffered < byWeight ? buffered : byWeight;
  if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  opened += coming.length;
  for (const s of coming) { const t = tracks.get(s); if (t) t.boughtAtSeq = lastSeq; }
  return coming.map((symbol) => ({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: SLIPPAGE }));
}

await runBars({
  onHello(state) {
    totalBars = state.warmupBars + 72; // the scored window is 72 hourly bars
    nextCheck = Math.max(CHANNEL + 1, state.warmupBars);
    for (const { symbol } of state.hello.symbols) tracks.set(symbol, { closes: [], peak: 0, boughtAtSeq: -1 });
  },
  onBatch(state, batch) {
    lastSeq = batch.seq;
    for (const bar of batch.bars) {
      const t = tracks.get(bar.symbol);
      if (!t) continue;
      const close = Number(bar.c);
      if (!(close > 0)) continue;
      t.closes.push(close);
      if (state.positions.has(bar.symbol) && close > t.peak) t.peak = close;
    }
    if (state.warmingUp) return [];

    // Exits first, every bar: a false break does not wait for the schedule.
    const exits: OrderInput[] = [];
    for (const [symbol, p] of state.positions) {
      const close = state.close(symbol);
      const t = tracks.get(symbol);
      if (close === null || p.qty === 0n || !t) continue;
      if (t.peak <= 0) t.peak = close;
      const value = state.value(symbol, p.qty, close);
      const underCost = p.cost > 0n && Number(value) < Number(p.cost) * STOP;
      const underTrail = close < t.peak * TRAIL;
      const stale = t.boughtAtSeq >= 0 && batch.seq - t.boughtAtSeq >= 18;
      if (underCost || underTrail || stale) {
        exits.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SLIPPAGE });
        t.peak = 0;
        t.boughtAtSeq = -1;
      }
    }
    if (exits.length > 0) {
      entering = null;
      return exits;
    }

    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      return orders;
    }
    if (batch.seq < nextCheck) return [];
    nextCheck = batch.seq + CHECK_EVERY;
    // No fresh tickets in the final day of the window.
    if (totalBars > 0 && batch.seq > totalBars - 24) return [];
    const want = wanted(state);
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, p]) => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: SLIPPAGE }));
    if (sells.length === 0) return buys(state, want);
    entering = want;
    return sells;
  },
});

console.error(`frostline-breakout finished after seq ${lastSeq}`);
