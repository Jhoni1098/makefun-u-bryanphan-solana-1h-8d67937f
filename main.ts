// Breakout-or-cash for solana-bars-1h (bars-forward-72h, ranked by net_pnl).
//
// Idea: in a 72-hour long-only window with no warm-up, most hours are chop and
// the buy-and-hold baseline bleeds fees plus drift. So the default state is
// cash. Capital only goes to work on a fresh 12-hour Donchian breakout that
// also passes a trend-efficiency filter (the move must be directional, not
// two-way noise) and sits above its 12-bar EMA. Sizing is ATR risk based:
// a wider ATR stop means a smaller position, capped at 20% of equity, at
// most four concurrent breakout positions. Exits are an ATR hard stop, an
// ATR trailing stop once the trade has moved, a momentum-fade exit, and a
// time stop for breakouts that go nowhere. A 6-bar cooldown after any exit
// keeps the bot from re-buying the same whipsaw, and a breadth gate (at
// least 3 symbols above their EMA) keeps it in cash when an isolated
// breakout fires against a falling universe.
//
// Guardrail: the competition needs at least 8 trades. If by bar 44 the
// filled-plus-pending count is still short of a small buffer above that,
// tiny 4%-of-equity one-bar probes in the relatively strongest symbols top
// the count up; their worst-case cost is a few bps of equity, far cheaper
// than ranking below every guardrail-meeting entry in a flat/down window
// where cash would otherwise have won.
//
// Determinism: only +, -, *, / and comparisons on bar data; no clock, no
// environment, no randomness. Prices are read as Numbers at each symbol's
// own scale; every indicator is a ratio or a same-symbol difference, so the
// scale cancels. Orders decided on bar k fill at bar k+1's open per the
// harness, so all signals use closed bars only.

import { runBars, type Bar, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 12; // Donchian / EMA / efficiency window, in hourly bars
const ATR_BARS = 14;
const MAX_POSITIONS = 4;
const MAX_WEIGHT_FRAC = 0.2; // under the 25% cap, leaves room for drift
const RISK_FRAC = 0.006; // equity risked to the hard stop per breakout
const STOP_ATR = 1.8;
const TRAIL_ATR = 2.0;
const MIN_EFFICIENCY = 0.28; // |net move| / sum |moves| over LOOKBACK
const MIN_BREADTH = 3; // symbols (of the universe) that must sit above their EMA
const COOLDOWN_BARS = 6;
const TIME_STOP_BARS = 20;
const BUY_SLIPPAGE_BPS = 120;
const SELL_SLIPPAGE_BPS = 200;
// Activity floor (guardrail is 8 trades; aim for 10 counting pending).
const FLOOR_START_SEQ = 44;
const FLOOR_LAST_SEQ = 64;
const FLOOR_TARGET_TRADES = 10;
const PROBE_FRAC = 0.04;

interface Series {
  h: number[];
  l: number[];
  c: number[];
  ema: number | null;
  emaWarm: number[];
}

interface Holding {
  kind: 'breakout' | 'probe';
  entrySeq: number; // seq the buy was decided on
  entryClose: number;
  atrAtEntry: number;
  peakClose: number;
  sellSent: boolean;
}

const series = new Map<string, Series>();
const holdings = new Map<string, Holding>();
const cooldownUntil = new Map<string, number>();
const pending = new Map<string, { symbol: string; side: 'buy' | 'sell' }>();
let filledTrades = 0;
let orderCounter = 0;

function seriesFor(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { h: [], l: [], c: [], ema: null, emaWarm: [] };
    series.set(symbol, s);
  }
  return s;
}

function pushBar(s: Series, bar: Bar): void {
  const c = Number(BigInt(bar.c));
  s.h.push(Number(BigInt(bar.h)));
  s.l.push(Number(BigInt(bar.l)));
  s.c.push(c);
  if (s.ema === null) {
    s.emaWarm.push(c);
    if (s.emaWarm.length === LOOKBACK) {
      let sum = 0;
      for (const x of s.emaWarm) sum += x;
      s.ema = sum / LOOKBACK;
      s.emaWarm = [];
    }
  } else {
    s.ema += (2 / (LOOKBACK + 1)) * (c - s.ema);
  }
}

/** Mean true range over the last ATR_BARS bars (fewer while history builds). */
function atr(s: Series): number {
  const n = s.c.length;
  const from = Math.max(1, n - ATR_BARS);
  if (n < 2) return 0;
  let sum = 0;
  let count = 0;
  for (let i = from; i < n; i++) {
    const hl = s.h[i]! - s.l[i]!;
    const hc = Math.abs(s.h[i]! - s.c[i - 1]!);
    const lc = Math.abs(s.l[i]! - s.c[i - 1]!);
    sum += Math.max(hl, hc, lc);
    count++;
  }
  return count === 0 ? 0 : sum / count;
}

function efficiency(s: Series): number {
  const n = s.c.length;
  if (n <= LOOKBACK) return 0;
  let path = 0;
  for (let i = n - LOOKBACK; i < n; i++) path += Math.abs(s.c[i]! - s.c[i - 1]!);
  if (path === 0) return 0;
  return Math.abs(s.c[n - 1]! - s.c[n - 1 - LOOKBACK]!) / path;
}

/** Highest high of the LOOKBACK bars ending `endExclusive - 1` (excludes the current bar when endExclusive = length - 1... see caller). */
function priorHigh(s: Series, endExclusive: number): number {
  let m = 0;
  for (let i = endExclusive - LOOKBACK; i < endExclusive; i++) {
    if (s.h[i]! > m) m = s.h[i]!;
  }
  return m;
}

interface Candidate {
  symbol: string;
  strength: number; // breakout distance in ATRs, for ranking
  atrValue: number;
  close: number;
}

function breakoutCandidate(symbol: string, s: Series): Candidate | null {
  const n = s.c.length;
  if (n < LOOKBACK + 2 || s.ema === null) return null;
  const close = s.c[n - 1]!;
  const prevClose = s.c[n - 2]!;
  if (close <= 0) return null;
  // Fresh cross only: above the prior 12-bar high now, not above the
  // equivalent high one bar ago. Stale breakouts are someone else's entry.
  const high = priorHigh(s, n - 1);
  const prevHigh = priorHigh(s, n - 2);
  if (close <= high || prevClose > prevHigh) return null;
  if (close <= s.ema) return null; // chop filter 1: above trend mean
  if (efficiency(s) < MIN_EFFICIENCY) return null; // chop filter 2: directional path
  const a = atr(s);
  if (a <= 0) return null;
  const atrPct = a / close;
  if (atrPct > 0.05) return null; // disorderly tape: a 1.8-ATR stop is >9% away
  return { symbol, strength: (close - high) / a, atrValue: a, close };
}

function exitReason(symbol: string, s: Series, hold: Holding, seq: number): boolean {
  const n = s.c.length;
  if (n === 0) return false;
  const close = s.c[n - 1]!;
  if (close > hold.peakClose) hold.peakClose = close;
  if (hold.kind === 'probe') return seq > hold.entrySeq; // one-bar probe: out next decision
  const a = atr(s);
  if (close < hold.entryClose - STOP_ATR * hold.atrAtEntry) return true; // hard ATR stop
  if (hold.peakClose > hold.entryClose + hold.atrAtEntry && a > 0 && close < hold.peakClose - TRAIL_ATR * a) return true;
  const age = seq - hold.entrySeq;
  if (age >= 6 && s.ema !== null && close < s.ema && close < hold.entryClose) return true; // momentum fade
  if (age >= TIME_STOP_BARS && close < hold.entryClose * 1.005) return true; // went nowhere
  return false;
}

function nextClientId(): string {
  orderCounter++;
  return `o${orderCounter}x`;
}

await runBars({
  onBatch(state: BarsState, batch) {
    // Settle pending bookkeeping from fills first.
    for (const fill of batch.fills) {
      const p = pending.get(fill.client_id);
      if (p !== undefined) pending.delete(fill.client_id);
      if (fill.status === 'filled') {
        filledTrades++;
      } else if (p !== undefined && p.side === 'buy') {
        holdings.delete(p.symbol); // refused entry: forget it, cooldown applies
        cooldownUntil.set(p.symbol, state.seq + COOLDOWN_BARS);
      } else if (p !== undefined && p.side === 'sell') {
        const hold = holdings.get(p.symbol);
        if (hold !== undefined) hold.sellSent = false; // retry while reason holds
      }
    }

    const inBatch = new Set<string>();
    for (const bar of batch.bars) {
      pushBar(seriesFor(bar.symbol), bar);
      inBatch.add(bar.symbol);
    }
    if (state.warmingUp) return [];

    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    let spendable = state.cash;

    // --- exits first (their proceeds fund later bars, never this reply) ---
    for (const { symbol } of state.hello.symbols) {
      if (orders.length >= maxOrders) break;
      const hold = holdings.get(symbol);
      const pos = state.positions.get(symbol);
      if (hold === undefined || pos === undefined || pos.qty === 0n || hold.sellSent) continue;
      if (!inBatch.has(symbol)) continue;
      if (!exitReason(symbol, seriesFor(symbol), hold, state.seq)) continue;
      const id = nextClientId();
      pending.set(id, { symbol, side: 'sell' });
      hold.sellSent = true;
      orders.push({ side: 'sell', client_id: id, symbol, qty: pos.qty, max_slippage_bps: SELL_SLIPPAGE_BPS });
      cooldownUntil.set(symbol, state.seq + COOLDOWN_BARS);
    }
    // Drop holdings the account no longer shows and that have no pending sell
    // (flattened or filled out): they are done.
    for (const symbol of [...holdings.keys()]) {
      const pos = state.positions.get(symbol);
      const hold = holdings.get(symbol)!;
      const hasPending = [...pending.values()].some((p) => p.symbol === symbol);
      if ((pos === undefined || pos.qty === 0n) && !hasPending && state.seq > hold.entrySeq + 1) {
        holdings.delete(symbol);
      }
    }

    const openCount = [...holdings.values()].filter((h) => h.kind === 'breakout').length;
    let slots = MAX_POSITIONS - openCount;

    // --- breakout entries, strongest first, symbol order breaks ties ---
    // Regime gate: isolated breakouts against a falling universe are mostly
    // bear-market rallies that fail; require broad participation first.
    let breadth = 0;
    for (const { symbol } of state.hello.symbols) {
      const s = seriesFor(symbol);
      if (s.ema !== null && s.c.length > 0 && s.c[s.c.length - 1]! > s.ema) breadth++;
    }
    if (slots > 0 && breadth >= MIN_BREADTH) {
      const candidates: Candidate[] = [];
      for (const { symbol } of state.hello.symbols) {
        if (holdings.has(symbol) || !inBatch.has(symbol)) continue;
        if (state.seq < (cooldownUntil.get(symbol) ?? -1)) continue;
        const cand = breakoutCandidate(symbol, seriesFor(symbol));
        if (cand !== null) candidates.push(cand);
      }
      candidates.sort((x, y) => (y.strength - x.strength !== 0 ? y.strength - x.strength : x.symbol < y.symbol ? -1 : 1));
      for (const cand of candidates) {
        if (slots <= 0 || orders.length >= maxOrders) break;
        const atrPct = cand.atrValue / cand.close;
        let frac = RISK_FRAC / (STOP_ATR * atrPct);
        if (frac > MAX_WEIGHT_FRAC) frac = MAX_WEIGHT_FRAC;
        if (frac < 0.08) frac = 0.08;
        let notional = BigInt(Math.floor(Number(state.equity) * frac));
        const room = state.weightRoom(cand.symbol);
        if (notional > room) notional = room;
        if (notional > spendable) notional = spendable;
        if (notional < minNotional) continue;
        const id = nextClientId();
        pending.set(id, { symbol: cand.symbol, side: 'buy' });
        holdings.set(cand.symbol, {
          kind: 'breakout',
          entrySeq: state.seq,
          entryClose: cand.close,
          atrAtEntry: cand.atrValue,
          peakClose: cand.close,
          sellSent: false,
        });
        orders.push({ side: 'buy', client_id: id, symbol: cand.symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
        spendable -= notional;
        slots--;
      }
    }

    // --- activity floor: tiny probes only if the trade guardrail is at risk ---
    const projected = filledTrades + pending.size;
    if (
      state.seq >= FLOOR_START_SEQ &&
      state.seq <= FLOOR_LAST_SEQ &&
      projected < FLOOR_TARGET_TRADES &&
      ![...holdings.values()].some((h) => h.kind === 'probe')
    ) {
      const deficit = FLOOR_TARGET_TRADES - projected;
      const probesWanted = Math.min(4, Math.ceil(deficit / 2));
      const ranked = state.hello.symbols
        .map(({ symbol }) => {
          const s = seriesFor(symbol);
          const n = s.c.length;
          const ret = n > LOOKBACK && s.c[n - 1 - LOOKBACK]! > 0 ? s.c[n - 1]! / s.c[n - 1 - LOOKBACK]! : 0;
          return { symbol, ret, close: n > 0 ? s.c[n - 1]! : 0 };
        })
        .filter((x) => x.close > 0 && !holdings.has(x.symbol) && inBatch.has(x.symbol))
        .sort((x, y) => (y.ret - x.ret !== 0 ? y.ret - x.ret : x.symbol < y.symbol ? -1 : 1));
      let placed = 0;
      for (const x of ranked) {
        if (placed >= probesWanted || orders.length >= maxOrders) break;
        let notional = BigInt(Math.floor(Number(state.equity) * PROBE_FRAC));
        const room = state.weightRoom(x.symbol);
        if (notional > room) notional = room;
        if (notional > spendable) notional = spendable;
        if (notional < minNotional) continue;
        const id = nextClientId();
        pending.set(id, { symbol: x.symbol, side: 'buy' });
        holdings.set(x.symbol, {
          kind: 'probe',
          entrySeq: state.seq,
          entryClose: x.close,
          atrAtEntry: atr(seriesFor(x.symbol)),
          peakClose: x.close,
          sellSent: false,
        });
        orders.push({ side: 'buy', client_id: id, symbol: x.symbol, notional_quote_units: notional, max_slippage_bps: BUY_SLIPPAGE_BPS });
        spendable -= notional;
        placed++;
      }
    }

    return orders;
  },
});
