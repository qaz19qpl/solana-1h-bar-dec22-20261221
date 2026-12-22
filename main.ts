// Tidegauge: a regime-aware momentum allocator for hourly Solana bars.
//
// Idea in one line: be concentrated in the strongest names when the whole
// basket is trending up, and mostly in cash when it is not, because the
// bar to clear is a fully invested buy-and-hold basket.
//
// How it decides, once per hourly batch:
//   1. For every symbol it keeps the closes it has seen and derives a
//      volatility-scaled momentum score from 6h / 12h / 24h returns, an
//      EMA(6) vs EMA(18) trend gap, and the pullback from the 24h high.
//   2. A market "tide" reading (median 12h return plus breadth: the share
//      of symbols whose fast EMA sits above the slow one) sets total
//      exposure on a dial from roughly 15% in a falling market to 95% in
//      a rising one. Exposure also ramps in over the first day, since the
//      scored window may start with no warm-up history at all.
//   3. Exposure is split over the top few positive-score symbols with
//      weights proportional to score over volatility, capped per name.
//   4. Positions carry a volatility-aware trailing stop and a hard stop
//      measured from the close first seen holding them; either can force
//      an exit on any bar, outside the normal rebalance rhythm.
//   5. Anti-churn: rebalances run every second bar, only when a target
//      weight differs from the held weight by a clear margin, and a name
//      sold for weakness rests a few bars before it can be bought again.
//
// Everything is a pure function of the bars and account the harness sends:
// no clock, no randomness, no network, no environment. Missing bars for a
// symbol simply leave its history untouched that hour.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- round, robust parameters (hours are bars) ----
const FAST = 6; // fast EMA span
const SLOW = 18; // slow EMA span
const VOL_WINDOW = 24; // returns used for volatility
const MAX_NAMES = 4; // most symbols held at once by the allocator
const NAME_CAP = 0.24; // per-symbol weight cap (harness cap is 0.25)
const MIN_EXPOSURE = 0.15; // exposure floor in a falling market
const MAX_EXPOSURE = 0.95; // exposure ceiling in a rising market
const REBALANCE_EVERY = 2; // bars between allocator rebalances
const DRIFT_BAND = 0.04; // ignore target-vs-held gaps smaller than this
const COOLDOWN_BARS = 5; // rest after a weakness exit before rebuying
const HARD_STOP = 0.07; // exit if down this much from the entry reference
const TRAIL_FLOOR = 0.045; // trailing stop distance, at least this
const TRAIL_VOL_MULT = 3.5; // ... or this many hourly sigmas, if wider
const SLIPPAGE_BPS = 200; // fill bound vs latest close
const MIN_TRADE_FRAC = 0.004; // skip trades below 0.4% of equity

interface Track {
  closes: number[]; // oldest first, capped
  peak: number; // highest close seen while holding (0 when flat)
  entryRef: number; // close when the position was first noticed
  restUntil: number; // seq before which buys are blocked
  lastTradeSeq: number;
}

const tracks = new Map<string, Track>();
let fillsSeen = 0;

function track(symbol: string): Track {
  let t = tracks.get(symbol);
  if (t === undefined) {
    t = { closes: [], peak: 0, entryRef: 0, restUntil: -1, lastTradeSeq: -99 };
    tracks.set(symbol, t);
  }
  return t;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** Return over the last `hours` bars, or over what history exists. */
function retOver(closes: number[], hours: number): number {
  const n = closes.length;
  if (n < 2) return 0;
  const back = Math.min(hours, n - 1);
  const then = closes[n - 1 - back];
  if (then <= 0) return 0;
  return closes[n - 1] / then - 1;
}

function ema(closes: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = closes[0];
  for (let i = 1; i < closes.length; i++) e += k * (closes[i] - e);
  return e;
}

/** Hourly return volatility over the recent window, floored and capped. */
function hourlyVol(closes: number[]): number {
  const rets: number[] = [];
  for (let i = Math.max(1, closes.length - VOL_WINDOW); i < closes.length; i++) {
    if (closes[i - 1] > 0) rets.push(closes[i] / closes[i - 1] - 1);
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varSum = rets.reduce((a, r) => a + (r - mean) * (r - mean), 0);
  return clamp(Math.sqrt(varSum / rets.length), 0.003, 0.04);
}

interface Reading {
  symbol: string;
  price: number;
  score: number;
  vol: number;
  ret6: number;
  ret12: number;
  trendUp: boolean;
  pullback: number; // distance below the recent high, >= 0
}

/** Score one symbol from its own history; null until it has a few bars. */
function read(symbol: string, t: Track): Reading | null {
  const closes = t.closes;
  if (closes.length < 4) return null;
  const price = closes[closes.length - 1];
  if (price <= 0) return null;
  const vol = hourlyVol(closes);
  const r6 = retOver(closes, 6);
  const r12 = retOver(closes, 12);
  const r24 = retOver(closes, 24);
  const fast = ema(closes, FAST);
  const slow = ema(closes, SLOW);
  const trendGap = slow > 0 ? fast / slow - 1 : 0;
  const recentHigh = Math.max(...closes.slice(-24));
  const pullback = recentHigh > 0 ? 1 - price / recentHigh : 0;

  // Momentum per unit of hourly noise, horizon-weighted toward the
  // recent past; a deep pullback from the high trims the score so a
  // name that already rolled over does not keep attracting capital.
  const drift = 0.45 * r6 + 0.35 * r12 + 0.2 * r24;
  const score = drift / (vol * 4) + trendGap / (vol * 2) - Math.max(0, pullback - 0.04) * 6;
  return { symbol, price, score, vol, ret6: r6, ret12: r12, trendUp: fast > slow, pullback };
}

/**
 * Total exposure from the basket-wide tide. Median 12h return says which
 * way the water is moving; breadth says how many names agree. The dial
 * is deliberately asymmetric: it cuts exposure faster than it adds it.
 */
function exposureFor(readings: Reading[], seq: number): number {
  if (readings.length === 0) return 0;
  const med12 = median(readings.map((r) => r.ret12));
  const breadth = readings.filter((r) => r.trendUp).length / readings.length;
  const tide = clamp(0.5 + med12 * 6 + (breadth - 0.5) * 0.8, 0, 1);
  const dial = MIN_EXPOSURE + (MAX_EXPOSURE - MIN_EXPOSURE) * tide;
  // Ramp in while history is thin: a cold start should not bet the book
  // on four hourly bars, but should still be meaningfully invested
  // inside the first day of a 72-hour window.
  const ramp = clamp(0.35 + seq / 36, 0.35, 1);
  return dial * ramp;
}

/** Target weights: top positive scores, score/vol weighted, capped. */
function targetWeights(readings: Reading[], exposure: number, seq: number): Map<string, number> {
  const targets = new Map<string, number>();
  const ranked = readings
    .filter((r) => r.score > 0.2 && (r.trendUp || r.ret6 > 2 * r.vol) && seq >= track(r.symbol).restUntil)
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
    .slice(0, MAX_NAMES);
  if (ranked.length === 0 || exposure <= 0) return targets;
  const raw = ranked.map((r) => Math.max(r.score, 0.05) / (0.006 + r.vol));
  const total = raw.reduce((a, b) => a + b, 0);
  let placed = 0;
  ranked.forEach((r, i) => {
    const w = Math.min(NAME_CAP, (exposure * raw[i]) / total);
    targets.set(r.symbol, w);
    placed += w;
  });
  // Hand any cap leftover to the strongest name still under its cap.
  let leftover = exposure - placed;
  for (const r of ranked) {
    if (leftover <= 0.005) break;
    const room = NAME_CAP - (targets.get(r.symbol) ?? 0);
    const add = Math.min(room, leftover);
    if (add > 0) {
      targets.set(r.symbol, (targets.get(r.symbol) ?? 0) + add);
      leftover -= add;
    }
  }
  return targets;
}

function decide(state: BarsState, batch: Batch): OrderInput[] {
  // Fold this batch's bars into history (a missing symbol just waits).
  for (const bar of batch.bars) {
    const meta = state.symbols.get(bar.symbol);
    if (meta === undefined) continue;
    const close = Number(bar.c) / 10 ** meta.price_scale;
    if (!Number.isFinite(close) || close <= 0) continue;
    const t = track(bar.symbol);
    t.closes.push(close);
    if (t.closes.length > 96) t.closes.splice(0, t.closes.length - 96);
  }
  for (const fill of batch.fills) {
    if (fill.status === 'filled') fillsSeen++;
  }
  if (state.warmingUp) return [];

  const equity = Number(state.equity);
  if (equity <= 0) return [];
  const seq = batch.seq;
  const orders: OrderInput[] = [];
  const soldThisBar = new Set<string>();

  const readings: Reading[] = [];
  for (const symbol of state.symbols.keys()) {
    const r = read(symbol, track(symbol));
    if (r !== null) readings.push(r);
  }
  const bySymbol = new Map(readings.map((r) => [r.symbol, r]));

  // Keep entry/peak bookkeeping aligned with what is actually held.
  for (const [symbol, pos] of state.positions) {
    const t = track(symbol);
    const r = bySymbol.get(symbol);
    if (pos.qty > 0n && r !== undefined) {
      if (t.entryRef <= 0) t.entryRef = r.price;
      if (r.price > t.peak) t.peak = r.price;
    }
  }
  for (const [symbol, t] of tracks) {
    const pos = state.positions.get(symbol);
    if (pos === undefined || pos.qty === 0n) {
      t.peak = 0;
      t.entryRef = 0;
    }
  }

  // ---- protective exits, checked every bar ----
  for (const [symbol, pos] of state.positions) {
    if (pos.qty === 0n) continue;
    const r = bySymbol.get(symbol);
    const t = track(symbol);
    if (r === undefined || t.entryRef <= 0) continue;
    const trail = Math.max(TRAIL_FLOOR, TRAIL_VOL_MULT * r.vol);
    const hardHit = r.price < t.entryRef * (1 - HARD_STOP);
    const trailHit = t.peak > 0 && r.price < t.peak * (1 - trail) && r.score < 0.6;
    const brokenTrend = r.score < -0.9 && !r.trendUp;
    if (hardHit || trailHit || brokenTrend) {
      orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS });
      soldThisBar.add(symbol);
      t.restUntil = seq + COOLDOWN_BARS;
      t.lastTradeSeq = seq;
      t.peak = 0;
      t.entryRef = 0;
    }
  }

  // ---- allocator rebalance, on its slower rhythm ----
  const exposure = exposureFor(readings, seq);
  const targets = targetWeights(readings, exposure, seq);
  const due = seq % REBALANCE_EVERY === 0 || fillsSeen < 4;
  if (!due) return orders;

  // Sells first (they cannot fund same-bar buys, so buys size off cash).
  for (const [symbol, pos] of state.positions) {
    if (pos.qty === 0n || soldThisBar.has(symbol)) continue;
    const heldWeight = Number(state.value(symbol, pos.qty)) / equity;
    const target = targets.get(symbol) ?? 0;
    if (heldWeight - target > DRIFT_BAND) {
      const frac = clamp((heldWeight - target) / heldWeight, 0, 1);
      const qty = frac >= 0.97 ? pos.qty : (pos.qty * BigInt(Math.round(frac * 1000))) / 1000n;
      if (qty > 0n && heldWeight * frac > MIN_TRADE_FRAC) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
        soldThisBar.add(symbol);
        const t = track(symbol);
        t.lastTradeSeq = seq;
        if (target === 0) t.restUntil = seq + COOLDOWN_BARS;
      }
    }
  }

  // Buys toward target, strongest first, respecting cash and weight room.
  let cashLeft = state.cash;
  const buyList = [...targets.entries()].sort(
    (a, b) => (bySymbol.get(b[0])?.score ?? 0) - (bySymbol.get(a[0])?.score ?? 0),
  );
  for (const [symbol, target] of buyList) {
    if (soldThisBar.has(symbol)) continue;
    const pos = state.positions.get(symbol);
    const heldWeight = pos === undefined ? 0 : Number(state.value(symbol, pos.qty)) / equity;
    const gap = target - heldWeight;
    if (gap < DRIFT_BAND && heldWeight > 0) continue;
    // A fresh position must be worth opening: tiny starter weights only
    // pay fees and invite churn, so require a meaningful target first.
    if (heldWeight === 0 && target < 0.06) continue;
    if (gap <= MIN_TRADE_FRAC) continue;
    let spend = BigInt(Math.floor(gap * equity));
    const room = state.weightRoom(symbol);
    if (spend > room) spend = room;
    if (spend > cashLeft) spend = cashLeft;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    if (spend < minNotional || spend <= 0n) continue;
    // Never let modelled pool impact eat the edge: skip if it is large.
    const impact = state.impactBps(symbol, spend);
    if (impact !== null && impact > 60n) continue;
    orders.push({ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: SLIPPAGE_BPS });
    cashLeft -= spend;
    track(symbol).lastTradeSeq = seq;
  }

  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({
  onBatch(state, batch) {
    return decide(state, batch);
  },
});
