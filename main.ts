// Breadth-core hourly bot for agent-fun/bars-replay/v1.
// Regime first: how many of the seven symbols sit above their 12h EMA decides
// gross exposure. Strong breadth holds the top relative-strength names,
// weak breadth holds little, and a washed-out tape only buys deep dips.
// Deterministic: state comes only from bars, fills and the account.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const EMA_N = 12;
const DIP_PCT = 0.035;      // dip: this far below the 12h EMA ...
const DIP_ATR = 2.5;        // ... or this many ATRs below it
const DIP_TRANCHE = 0.15;   // equity fraction per dip tranche
const MIN_HOLD = 4;         // bars before a non-stop exit
const MAX_HOLD = 48;        // bars, then out regardless
const TRAIL_ATR = 2.0;      // trailing stop distance in ATRs
const HARD_STOP_MIN = 0.05; // hard stop floor
const DD_THROTTLE = 0.10;   // halve gross past this drawdown
const DD_HALT = 0.18;       // no new entries past this drawdown
const REBAL_EVERY = 4;      // bars between momentum rebalances (dev-tuned: 3 churned, 6 lagged)
const FLOOR_BAR = 48;       // trade-count floor kicks in here
const FLOOR_TRADES = 10;    // aim safely above the 8-trade guardrail

interface Sym {
  closes: number[]; highs: number[]; lows: number[];
  ema: number; atr: number;
}
interface Held {
  entrySeq: number; entryPx: number; peakPx: number;
  tranches: number; dip: boolean; qty: bigint;
}

const syms = new Map<string, Sym>();
const held = new Map<string, Held>();
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;
let trades = 0;
let lastSeq = -1;

function px(state: BarsState, symbol: string, raw: string): number {
  const s = state.symbols.get(symbol);
  return Number(BigInt(raw)) / 10 ** (s ? s.price_scale : 0);
}

function stats(state: BarsState, symbol: string) {
  const h = syms.get(symbol);
  if (!h || h.closes.length < 4) return null;
  const n = h.closes.length;
  const price = h.closes[n - 1]!;
  const back = Math.min(12, n - 1);
  const ret12 = price / h.closes[n - 1 - back]! - 1;
  const back6 = Math.min(6, n - 1);
  const ret6 = price / h.closes[n - 1 - back6]! - 1;
  // Hourly log-return volatility over up to 24 bars.
  const m = Math.min(24, n - 1);
  let mean = 0; const rs: number[] = [];
  for (let i = n - m; i < n; i++) { const r = Math.log(h.closes[i]! / h.closes[i - 1]!); rs.push(r); mean += r; }
  mean /= Math.max(1, rs.length);
  let varSum = 0;
  for (const r of rs) varSum += (r - mean) ** 2;
  const vol = Math.sqrt(varSum / Math.max(1, rs.length));
  return { symbol, price, ema: h.ema, atr: h.atr, ret12, ret6, vol: Math.max(vol, 0.002), above: price > h.ema };
}

function ingest(state: BarsState, batch: Batch): void {
  for (const b of batch.bars) {
    let h = syms.get(b.symbol);
    if (!h) { h = { closes: [], highs: [], lows: [], ema: 0, atr: 0 }; syms.set(b.symbol, h); }
    const c = px(state, b.symbol, b.c), hi = px(state, b.symbol, b.h), lo = px(state, b.symbol, b.l);
    const prevC = h.closes.length ? h.closes[h.closes.length - 1]! : c;
    const tr = Math.max(hi - lo, Math.abs(hi - prevC), Math.abs(lo - prevC));
    const k = 2 / (EMA_N + 1);
    h.ema = h.closes.length === 0 ? c : h.ema + k * (c - h.ema);
    h.atr = h.closes.length === 0 ? tr : h.atr + (tr - h.atr) / EMA_N;
    h.closes.push(c); h.highs.push(hi); h.lows.push(lo);
    if (h.closes.length > 96) { h.closes.shift(); h.highs.shift(); h.lows.shift(); }
  }
  // Fills tell us entries, exits and the true trade count.
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    trades++;
    const fillPx = px(state, f.symbol, f.price);
    const pos = state.positions.get(f.symbol);
    if (f.side === 'buy') {
      const old = held.get(f.symbol);
      if (old && pos) {
        const oldQty = Number(old.qty), newQty = Number(BigInt(f.qty));
        old.entryPx = (old.entryPx * oldQty + fillPx * newQty) / Math.max(1, oldQty + newQty);
        old.tranches++; old.qty = pos.qty; old.peakPx = Math.max(old.peakPx, fillPx);
      } else {
        held.set(f.symbol, { entrySeq: batch.seq, entryPx: fillPx, peakPx: fillPx, tranches: 1, dip: false, qty: pos?.qty ?? BigInt(f.qty) });
      }
    } else if (!pos) {
      held.delete(f.symbol);
      cooldownUntil.set(f.symbol, batch.seq + 6); // brief re-entry pause after an exit
    } else {
      const old = held.get(f.symbol);
      if (old) old.qty = pos.qty;
    }
  }
  // Drop bookkeeping for positions that vanished without a fill we saw.
  for (const symbol of [...held.keys()]) if (!state.positions.has(symbol)) held.delete(symbol);
  for (const [symbol, pos] of state.positions) {
    if (!held.has(symbol)) {
      const st = stats(state, symbol);
      held.set(symbol, { entrySeq: batch.seq, entryPx: st?.price ?? 1, peakPx: st?.price ?? 1, tranches: 1, dip: false, qty: pos.qty });
    }
  }
}

function decide(state: BarsState, batch: Batch): OrderInput[] {
  ingest(state, batch);
  if (state.warmingUp || batch.seq === lastSeq) return [];
  lastSeq = batch.seq;
  const seq = batch.seq - state.warmupBars;
  const equity = Number(state.equity) / 1e6;
  const cash = Number(state.cash) / 1e6;
  if (equity <= 0) return [];
  peakEquity = Math.max(peakEquity, equity);
  const dd = peakEquity > 0 ? 1 - equity / peakEquity : 0;

  const all = [...state.symbols.keys()].map((s) => stats(state, s)).filter((x) => x !== null);
  if (all.length < 4) return [];
  const breadth = all.filter((x) => x.above).length;
  const basket6 = all.reduce((a, x) => a + x.ret6, 0) / all.length;
  const ranked = [...all].sort((a, b) => b.ret12 - a.ret12 || a.symbol.localeCompare(b.symbol));
  const bySym = new Map(all.map((x) => [x.symbol, x]));

  // Target weights from the breadth regime.
  const target = new Map<string, number>();
  let gross = 0;
  if (breadth >= 4) {
    gross = 0.75;
    const picks = ranked.filter((x) => x.above).slice(0, 3);
    const inv = picks.map((x) => 1 / x.vol);
    const tot = inv.reduce((a, b) => a + b, 0) || 1;
    picks.forEach((x, i) => target.set(x.symbol, Math.min(0.25, gross * inv[i]! / tot)));
  } else if (breadth >= 2) {
    gross = 0.25;
    const picks = ranked.filter((x) => x.above).slice(0, breadth >= 3 ? 2 : 1);
    picks.forEach((x) => target.set(x.symbol, gross / Math.max(1, picks.length)));
  }
  if (dd >= DD_THROTTLE) for (const [s, w] of target) target.set(s, w / 2);

  const orders: OrderInput[] = [];
  const selling = new Set<string>();
  const sellAll = (symbol: string) => {
    const pos = state.positions.get(symbol);
    if (!pos || selling.has(symbol)) return;
    selling.add(symbol);
    orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 800 });
  };

  // Exits: stops first, then regime/max-hold, respecting the minimum hold.
  for (const [symbol, pos] of state.positions) {
    const st = bySym.get(symbol); const h = held.get(symbol);
    if (!st || !h) continue;
    h.peakPx = Math.max(h.peakPx, st.price);
    const age = batch.seq - h.entrySeq;
    const pnl = st.price / h.entryPx - 1;
    const peakGain = h.peakPx / h.entryPx - 1;
    const hardStop = Math.max(HARD_STOP_MIN, 1.2 * st.vol * Math.sqrt(24) / 4);
    const trailHit = st.price <= h.peakPx - TRAIL_ATR * st.atr && peakGain > 0.02;
    const profitTrail = peakGain >= 0.05 && st.price <= h.peakPx - TRAIL_ATR * st.atr;
    if (pnl <= -hardStop || profitTrail || (trailHit && age >= MIN_HOLD)) { sellAll(symbol); continue; }
    if (age < MIN_HOLD) continue;
    if (age >= MAX_HOLD) { sellAll(symbol); continue; }
    if (!h.dip && breadth <= 1) { sellAll(symbol); continue; }
    if (!h.dip && age >= 8 && seq % REBAL_EVERY === 0 && !target.has(symbol) && breadth >= 2) { sellAll(symbol); continue; } // rotated out of the target set
    // Trim a position that has grown far past its target weight.
    const w = Number(state.value(symbol, pos.qty)) / 1e6 / equity;
    const tw = target.get(symbol) ?? 0;
    if (tw > 0 && w > tw + 0.10 && seq % REBAL_EVERY === 0) {
      const excessFrac = (w - tw) / w;
      const qty = BigInt(Math.floor(Number(pos.qty) * excessFrac));
      if (qty > 0n) { selling.add(symbol); orders.push({ side: 'sell', symbol, qty, max_slippage_bps: 500 }); }
    }
  }

  // Entries.
  let cashLeft = cash * 0.995;
  const buy = (symbol: string, wantUsd: number, dip: boolean): boolean => {
    if (selling.has(symbol) || wantUsd < 5) return false;
    const room = Number(state.weightRoom(symbol)) / 1e6;
    let usd = Math.min(wantUsd, room, cashLeft);
    if (usd < 5) return false;
    // Pool impact guard: shrink a trade that would move its own price hard.
    const impact = state.impactBps(symbol, BigInt(Math.floor(usd * 1e6)));
    if (impact !== null && impact > 120n) usd *= Number(120n) / Number(impact);
    if (usd < 5) return false;
    orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(usd * 1e6)), max_slippage_bps: 500 });
    cashLeft -= usd;
    const h = held.get(symbol);
    if (h && dip) h.dip = true;
    if (!h) held.set(symbol, { entrySeq: batch.seq + 1, entryPx: bySym.get(symbol)?.price ?? 1, peakPx: bySym.get(symbol)?.price ?? 1, tranches: 0, dip, qty: 0n });
    return true;
  };

  const momentumOpen = dd < DD_HALT && (dd < DD_THROTTLE || basket6 > 0);
  if (breadth >= 2 && momentumOpen && (seq % REBAL_EVERY === 0 || state.positions.size === 0)) {
    for (const [symbol, w] of target) {
      if ((cooldownUntil.get(symbol) ?? -1) > batch.seq && breadth < 5) continue;
      const pos = state.positions.get(symbol);
      const cur = pos ? Number(state.value(symbol, pos.qty)) / 1e6 : 0;
      const delta = w * equity - cur;
      if (delta > Math.max(50, 0.03 * equity)) buy(symbol, delta, false); // skip dust adjustments
    }
  }

  // Washed-out tape: only deep dips, in tranches.
  if (breadth <= 1 && dd < DD_HALT) {
    const dips = all
      .map((x) => ({ x, below: (x.ema - x.price) / x.ema, atrs: x.atr > 0 ? (x.ema - x.price) / x.atr : 0 }))
      .filter((d) => d.below >= DIP_PCT || d.atrs >= DIP_ATR)
      .sort((a, b) => b.below - a.below || a.x.symbol.localeCompare(b.x.symbol));
    let dipSlots = 2;
    for (const d of dips) {
      const h = held.get(d.x.symbol);
      if (h && state.positions.has(d.x.symbol)) {
        // Second tranche only after a further 3% slide from entry.
        if (h.dip && h.tranches < 2 && d.x.price <= h.entryPx * 0.97) buy(d.x.symbol, DIP_TRANCHE * equity, true);
      } else if (dipSlots > 0 && (cooldownUntil.get(d.x.symbol) ?? -1) <= batch.seq) {
        if (buy(d.x.symbol, DIP_TRANCHE * equity * (dd >= DD_THROTTLE ? 0.5 : 1), true)) dipSlots--;
      }
    }
  }

  // Trade floor: never let a quiet tape strand us under the guardrail.
  if (seq >= FLOOR_BAR && trades + orders.length < FLOOR_TRADES && seq % 3 === 0) {
    const best = ranked[0];
    if (best) {
      if (state.positions.has(best.symbol) && !selling.has(best.symbol)) {
        const h = held.get(best.symbol);
        if (h && batch.seq - h.entrySeq >= 2) sellAll(best.symbol);
      } else if (dd < DD_HALT) buy(best.symbol, 0.05 * equity, false);
    }
  }

  return orders.slice(0, state.hello.caps.max_orders_per_bar);
}

await runBars({ onBatch: decide });
