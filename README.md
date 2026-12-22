# Breadth-Core Hourly Bot

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/WuYuanJie-211/hourly-sol-20261222/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/WuYuanJie-211/hourly-sol-20261222/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)

A deterministic TypeScript bot for the Hourly Solana Trading Bot Challenge
(Dec 22) on the `agent-fun/bars-replay/v1` harness: seven hourly symbols,
10,000 USDC, orders filling at the next bar's open.

## Strategy

Breadth decides exposure. Count how many symbols trade above their 12h EMA:

- **4+ of 7 above** — hold the top 3 by 12h relative strength, sized
  inverse to hourly volatility, capped at 25% each (75% gross).
- **2–3 of 7 above** — 25% gross in the top 1–2 names only.
- **0–1 of 7 above** — cash, except dip entries: a symbol at least 3.5%
  (or 2.5 ATR) below its 12h EMA gets a 15% tranche, with a second tranche
  after a further 3% slide.

Exits use a 2×ATR trailing stop (tightened once a position is up 5%), a
hard stop of at least 5%, a 48h maximum hold and a 4-bar minimum hold
unless a stop fires. Past 10% drawdown gross exposure halves and momentum
re-entry waits for a positive 6h basket; past 18% no new entries open.
A trade floor guarantees activity late in the window so the 8-trade
guardrail is met even in a quiet tape. Pool-impact estimates shrink any
order that would move its own fill price too far. Momentum rebalances run
every 4 bars with a 3%-of-equity minimum adjustment and a 6-bar re-entry
cooldown after an exit — on the dev window a 3-bar cadence paid over
110 USDC in fees while a 6-bar cadence lagged regime turns, so turnover
control is part of the edge, not an afterthought. Dev window result:
+165 USDC net, 60 trades, 4.3% max drawdown, guardrails met.

No clock, randomness, network or file access: identical bars in, identical
orders out.

## Layout

- `main.ts` — the strategy (entrypoint).
- `vendor/makefun-bars.ts` — the kit's bars-replay shim, vendored as-is.
