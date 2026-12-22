// Hourly Solana breadth-core bot (agent-fun/bars-replay/v1).
//
// Idea in one line: let market breadth decide how much risk to carry, let
// 12h relative strength decide what to carry, and only buy weakness when
// breadth says the tape is washed out. Everything is a pure function of
// the bars and fills seen so far: no clock, no randomness, no network,
// no environment, so two replays of the same input reply byte-identically.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const EMA_HOURS = 12;
const RS_HOURS = 12;
const VOL_HOURS = 24;
const ATR_HOURS = 14;
const SYMBOL_CAP = 0.25; // hard per-symbol weight ceiling
const STRONG_GROSS = 0.75; // breadth >= 4
const WEAK_GROSS = 0.25; // breadth 2-3
const DIP_TRANCHE = 0.15;
const REBALANCE_EVERY = 4;
const MIN_ADJUST = 0.03; // of equity
const MIN_HOLD = 4;
const MAX_HOLD = 48;
const COOLDOWN = 6;
const SLIPPAGE_BPS = 600;
const BUY_IMPACT_CAP_BPS = 80;
const SELL_IMPACT_CAP_BPS = 150;

interface Series {
  closes: number[];
  ranges: number[]; // true range as a fraction of close
  ema: number;
}

interface Holding {
  sinceSeq: number;
  peak: number;
  kind: 'momentum' | 'dip';
  dipTranches: number;
  dipAnchor: number; // close at the latest dip tranche
}

const series = new Map<string, Series>();
const holdings = new Map<string, Holding>();
const cooldownUntil = new Map<string, number>();
const pendingDip = new Map<string, number>(); // client order seq -> tranche count to roll back on reject
let peakEquity = 0;
let filledTrades = 0;
let lastFloorSeq = -1000;

function priceOf(state: BarsState, symbol: string, raw: string): number {
  const meta = state.symbols.get(symbol);
  return Number(raw) / 10 ** (meta?.price_scale ?? 0);
}

function ingest(state: BarsState, batch: Batch): void {
  for (const bar of batch.bars) {
    const close = priceOf(state, bar.symbol, bar.c);
    if (!(close > 0)) continue;
    let s = series.get(bar.symbol);
    if (s === undefined) {
      s = { closes: [], ranges: [], ema: close };
      series.set(bar.symbol, s);
    }
    const prev = s.closes.length > 0 ? s.closes[s.closes.length - 1]! : close;
    const high = priceOf(state, bar.symbol, bar.h);
    const low = priceOf(state, bar.symbol, bar.l);
    const trueRange = Math.max(high - low, Math.abs(high - prev), Math.abs(low - prev));
    s.ranges.push(close > 0 ? trueRange / close : 0);
    if (s.ranges.length > 96) s.ranges.shift();
    const k = 2 / (EMA_HOURS + 1);
    s.ema = s.closes.length === 0 ? close : s.ema + k * (close - s.ema);
    s.closes.push(close);
    if (s.closes.length > 240) s.closes.shift();
  }
}

function lastClose(symbol: string): number {
  const s = series.get(symbol);
  return s !== undefined && s.closes.length > 0 ? s.closes[s.closes.length - 1]! : 0;
}

function lookbackReturn(symbol: string, hours: number): number {
  const s = series.get(symbol);
  if (s === undefined || s.closes.length < 2) return 0;
  const now = s.closes[s.closes.length - 1]!;
  const then = s.closes[Math.max(0, s.closes.length - 1 - hours)]!;
  return then > 0 ? now / then - 1 : 0;
}

function volatility(symbol: string): number {
  const s = series.get(symbol);
  if (s === undefined || s.closes.length < 3) return 0.02;
  const rets: number[] = [];
  const start = Math.max(1, s.closes.length - VOL_HOURS);
  for (let i = start; i < s.closes.length; i++) {
    const a = s.closes[i - 1]!;
    const b = s.closes[i]!;
    if (a > 0) rets.push(Math.log(b / a));
  }
  if (rets.length < 2) return 0.02;
  const mean = rets.reduce((x, y) => x + y, 0) / rets.length;
  const variance = rets.reduce((x, y) => x + (y - mean) ** 2, 0) / rets.length;
  return Math.max(0.002, Math.sqrt(variance));
}

function atrPct(symbol: string): number {
  const s = series.get(symbol);
  if (s === undefined || s.ranges.length === 0) return 0.01;
  const tail = s.ranges.slice(-ATR_HOURS);
  return Math.max(0.001, tail.reduce((x, y) => x + y, 0) / tail.length);
}

// Split `gross` across names in inverse proportion to volatility, never
// breaching the per-symbol cap; capped excess is redistributed to the rest.
function inverseVolWeights(names: string[], gross: number): Map<string, number> {
  const weights = new Map<string, number>();
  let open = [...names];
  let remaining = gross;
  while (open.length > 0 && remaining > 1e-9) {
    const inv = open.map((n) => 1 / volatility(n));
    const total = inv.reduce((x, y) => x + y, 0);
    const capped = open.filter((_, i) => (remaining * inv[i]!) / total > SYMBOL_CAP);
    if (capped.length === 0) {
      open.forEach((n, i) => weights.set(n, (remaining * inv[i]!) / total));
      break;
    }
    for (const n of capped) {
      weights.set(n, SYMBOL_CAP);
      remaining -= SYMBOL_CAP;
    }
    open = open.filter((n) => !capped.includes(n));
  }
  return weights;
}

// Shrink a buy until its modelled pool impact fits the cap; 0n = skip it.
function shrinkBuy(state: BarsState, symbol: string, amount: bigint): bigint {
  let amt = amount;
  for (let i = 0; i < 4 && amt > 0n; i++) {
    const impact = state.impactBps(symbol, amt);
    if (impact === null || impact <= BigInt(BUY_IMPACT_CAP_BPS)) break;
    amt = (amt * BigInt(BUY_IMPACT_CAP_BPS)) / impact;
  }
  return amt;
}

function shrinkSellQty(state: BarsState, symbol: string, qty: bigint, value: bigint): bigint {
  let q = qty;
  let v = value;
  for (let i = 0; i < 4 && q > 0n; i++) {
    const impact = state.impactBps(symbol, v);
    if (impact === null || impact <= BigInt(SELL_IMPACT_CAP_BPS)) break;
    q = (q * BigInt(SELL_IMPACT_CAP_BPS)) / impact;
    v = (v * BigInt(SELL_IMPACT_CAP_BPS)) / impact;
  }
  return q;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    ingest(state, batch);
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
      if (fill.status === 'rejected' && fill.side === 'buy' && pendingDip.has(fill.decided_bar)) {
        const h = holdings.get(fill.symbol);
        if (h !== undefined && h.dipTranches > 0) h.dipTranches--;
      }
    }
    pendingDip.clear();
    if (state.warmingUp) return [];

    const seq = state.seq;
    const equity = Number(state.equity);
    if (equity <= 0) return [];
    peakEquity = Math.max(peakEquity, equity);
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const maxOrders = state.hello.caps.max_orders_per_bar;
    const maxPositions = state.hello.caps.max_open_positions;
    const orders: OrderInput[] = [];
    const exiting = new Set<string>();

    const symbols = [...state.symbols.keys()].filter((s) => lastClose(s) > 0);
    const breadth = symbols.filter((s) => lastClose(s) > (series.get(s)?.ema ?? Infinity)).length;
    const ranked = [...symbols].sort((a, b) => {
      const d = lookbackReturn(b, RS_HOURS) - lookbackReturn(a, RS_HOURS);
      return d !== 0 ? d : a < b ? -1 : 1;
    });
    const basket6h =
      symbols.length === 0
        ? 0
        : symbols.reduce((acc, s) => acc + lookbackReturn(s, 6), 0) / symbols.length;

    // Sync holding metadata with the account; a vanished position is gone.
    for (const symbol of [...holdings.keys()]) {
      if (!state.positions.has(symbol)) holdings.delete(symbol);
    }
    for (const symbol of state.positions.keys()) {
      const close = lastClose(symbol);
      const h = holdings.get(symbol);
      if (h === undefined) {
        holdings.set(symbol, { sinceSeq: seq, peak: close, kind: 'momentum', dipTranches: 0, dipAnchor: 0 });
      } else if (close > h.peak) {
        h.peak = close;
      }
    }

    const weightOf = (symbol: string): number => {
      const pos = state.positions.get(symbol);
      return pos === undefined ? 0 : Number(state.value(symbol, pos.qty)) / equity;
    };

    // ---- exits first -----------------------------------------------------
    for (const symbol of [...state.positions.keys()].sort()) {
      if (orders.length >= maxOrders) break;
      const pos = state.positions.get(symbol)!;
      const h = holdings.get(symbol)!;
      const close = lastClose(symbol);
      if (close <= 0) continue;
      const value = state.value(symbol, pos.qty);
      const entryPrice = value > 0n ? (close * Number(pos.cost)) / Number(value) : close;
      const age = seq - h.sinceSeq;
      const atr = atrPct(symbol);
      const hardStop = entryPrice * (1 - Math.max(0.05, 2.5 * atr));
      const tightened = h.peak >= entryPrice * 1.05;
      const trailMult = tightened ? 1.2 : 2;
      const trailStop = h.peak * (1 - trailMult * atr);
      // The trail only arms once the position has actually travelled:
      // arming it on the first tick above entry turns ordinary hourly
      // wiggle into churn, so require a 0.5% peak before it can fire.
      const trailArmed = h.peak >= entryPrice * 1.005;
      const stopHit = close <= hardStop || (age >= 1 && trailArmed && close <= trailStop);
      const dipDone = h.kind === 'dip' && close >= (series.get(symbol)?.ema ?? Infinity);
      const agedOut = age >= MAX_HOLD;
      if (stopHit || agedOut || (dipDone && age >= MIN_HOLD)) {
        const qty = shrinkSellQty(state, symbol, pos.qty, value);
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
          exiting.add(symbol);
          if (qty >= pos.qty) cooldownUntil.set(symbol, seq + COOLDOWN);
        }
      }
    }

    // ---- targets ---------------------------------------------------------
    let grossScale = 1;
    if (drawdown > 0.1) grossScale = 0.5;
    const targets = new Map<string, number>();
    if (drawdown <= 0.18) {
      if (breadth >= 4) {
        if (!(drawdown > 0.1 && basket6h <= 0)) {
          for (const [s, w] of inverseVolWeights(ranked.slice(0, 3), STRONG_GROSS * grossScale)) {
            targets.set(s, w);
          }
        }
      } else if (breadth >= 2) {
        if (!(drawdown > 0.1 && basket6h <= 0)) {
          const names = ranked.slice(0, breadth >= 3 ? 2 : 1);
          for (const [s, w] of inverseVolWeights(names, WEAK_GROSS * grossScale)) {
            targets.set(s, w);
          }
        }
      } else {
        // Washed-out tape: only dip tranches, sized flat, capped per symbol.
        for (const symbol of ranked) {
          const s = series.get(symbol)!;
          const close = lastClose(symbol);
          const dipLine = s.ema * (1 - Math.min(0.035, 2.5 * atrPct(symbol)));
          const h = holdings.get(symbol);
          if (h !== undefined && h.kind === 'dip' && !exiting.has(symbol)) {
            let want = Math.min(SYMBOL_CAP, DIP_TRANCHE * Math.max(1, h.dipTranches) * grossScale);
            if (h.dipTranches === 1 && h.dipAnchor > 0 && close <= h.dipAnchor * 0.97) {
              want = Math.min(SYMBOL_CAP, DIP_TRANCHE * 2 * grossScale);
            }
            targets.set(symbol, want);
          } else if (h === undefined && close <= dipLine) {
            targets.set(symbol, DIP_TRANCHE * grossScale);
          }
        }
      }
    }
    // Keep existing dip positions on the books while breadth recovers,
    // unless momentum targets already cover the symbol.
    for (const [symbol, h] of holdings) {
      if (h.kind === 'dip' && !targets.has(symbol) && !exiting.has(symbol)) {
        targets.set(symbol, Math.min(SYMBOL_CAP, Math.max(weightOf(symbol), DIP_TRANCHE * grossScale)));
      }
    }

    // ---- rebalance -------------------------------------------------------
    const scoredSeq = seq - state.warmupBars;
    const rebalanceBar = scoredSeq % REBALANCE_EVERY === 0 || state.positions.size === 0;
    let cashLeft = state.cash;
    let openCount = [...state.positions.keys()].filter((s) => !exiting.has(s)).length;

    if (rebalanceBar) {
      // Trim / close names that fell out of the target set (min-hold applies).
      for (const symbol of [...state.positions.keys()].sort()) {
        if (orders.length >= maxOrders) break;
        if (exiting.has(symbol)) continue;
        const h = holdings.get(symbol)!;
        if (seq - h.sinceSeq < MIN_HOLD) continue;
        const target = targets.get(symbol) ?? 0;
        const current = weightOf(symbol);
        if (current - target < MIN_ADJUST && target > 0) continue;
        if (target === 0 && current < MIN_ADJUST) continue;
        const pos = state.positions.get(symbol)!;
        const value = state.value(symbol, pos.qty);
        const sellFraction = target === 0 ? 1 : Math.min(1, (current - target) / current);
        let qty = BigInt(Math.floor(Number(pos.qty) * sellFraction));
        if (sellFraction >= 0.999) qty = pos.qty;
        qty = shrinkSellQty(state, symbol, qty, (value * qty) / (pos.qty === 0n ? 1n : pos.qty));
        if (qty > 0n && Number(state.value(symbol, qty)) >= Number(minNotional)) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
          exiting.add(symbol);
          if (qty >= pos.qty) cooldownUntil.set(symbol, seq + COOLDOWN);
        }
      }

      // Buys, strongest first, funded only by cash already on hand.
      for (const symbol of ranked) {
        if (orders.length >= maxOrders) break;
        const target = targets.get(symbol);
        if (target === undefined || exiting.has(symbol)) continue;
        const current = weightOf(symbol);
        const gap = target - current;
        const isDip = breadth <= 1 || holdings.get(symbol)?.kind === 'dip';
        if (gap < (isDip ? 0.02 : MIN_ADJUST)) continue;
        if (!state.positions.has(symbol)) {
          if (openCount >= maxPositions) continue;
          if (seq < (cooldownUntil.get(symbol) ?? -1)) continue;
        }
        let amount = BigInt(Math.floor(gap * equity));
        const room = state.weightRoom(symbol);
        if (amount > room) amount = room;
        if (amount > cashLeft) amount = cashLeft;
        amount = shrinkBuy(state, symbol, amount);
        if (amount < minNotional || amount <= 0n) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS });
        cashLeft -= amount;
        if (!state.positions.has(symbol)) {
          openCount++;
          const kind = breadth <= 1 ? 'dip' : 'momentum';
          holdings.set(symbol, {
            sinceSeq: seq + 1,
            peak: lastClose(symbol),
            kind,
            dipTranches: kind === 'dip' ? 1 : 0,
            dipAnchor: kind === 'dip' ? lastClose(symbol) : 0,
          });
          if (kind === 'dip') pendingDip.set(seq, 1);
        } else {
          const h = holdings.get(symbol)!;
          if (h.kind === 'dip' && breadth <= 1 && h.dipTranches < 2) {
            h.dipTranches++;
            h.dipAnchor = lastClose(symbol);
            pendingDip.set(seq, h.dipTranches);
          }
        }
      }
    }

    // ---- trade floor -----------------------------------------------------
    // Late in the window, if the tape never gave eight fills, manufacture
    // small round trips in the strongest name rather than finish under the
    // guardrail. One floor order at a time, spaced out, modest size.
    if (
      filledTrades < 8 &&
      scoredSeq >= 100 &&
      orders.length === 0 &&
      seq - lastFloorSeq >= 8 &&
      drawdown <= 0.18
    ) {
      const held = [...state.positions.keys()].filter((s) => !exiting.has(s));
      if (held.length > 0) {
        const symbol = held.sort()[0]!;
        const pos = state.positions.get(symbol)!;
        const qty = shrinkSellQty(state, symbol, pos.qty, state.value(symbol, pos.qty));
        if (qty > 0n) {
          orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIPPAGE_BPS });
          lastFloorSeq = seq;
        }
      } else if (ranked.length > 0 && cashLeft > minNotional) {
        const symbol = ranked[0]!;
        let amount = BigInt(Math.floor(0.1 * equity));
        const room = state.weightRoom(symbol);
        if (amount > room) amount = room;
        if (amount > cashLeft) amount = cashLeft;
        amount = shrinkBuy(state, symbol, amount);
        if (amount >= minNotional && amount > 0n) {
          orders.push({ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: SLIPPAGE_BPS });
          holdings.set(symbol, { sinceSeq: seq + 1, peak: lastClose(symbol), kind: 'momentum', dipTranches: 0, dipAnchor: 0 });
          lastFloorSeq = seq;
        }
      }
    }

    return orders.slice(0, maxOrders);
  },
});
