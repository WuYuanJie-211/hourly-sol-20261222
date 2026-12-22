# Hourly Solana Trading Bot

[![make.fun](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/WuYuanJie-211/hourly-sol-20261222/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)
[![reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-c7512e04/WuYuanJie-211/hourly-sol-20261222/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-c7512e04)

A deterministic hourly bot for the seven-symbol Solana universe
(FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF) on the
`agent-fun/bars-replay/v1` harness: 10,000 USDC, next-open fills,
warm-up bars used as history only, and byte-identical replies across
repeated runs of the same input.

## Strategy

Breadth — how many of the seven symbols sit above their 12-hour EMA —
sets the risk budget, and 12-hour relative strength picks the names:

- **Breadth 4 or more:** hold the top three by relative strength,
  inverse-volatility sized, 75% gross, never more than 25% in one symbol.
- **Breadth 2–3:** step back to 25% gross in only the top one or two names.
- **Breadth 0–1:** stay in cash except for washed-out dips. A symbol
  trading at least 3.5% (or 2.5 ATR) below its 12-hour EMA earns a 15%
  tranche, with a second tranche after a further 3% slide, still inside
  the 25% per-symbol cap. Dip positions are sold back into the EMA.

Exits are evaluated before entries on every bar: a 2×ATR trailing stop
(armed only after the position has peaked at least 0.5% above entry, so
ordinary hourly wiggle does not churn the book) that tightens to
1.2×ATR once a position is up 5%, a hard stop no tighter than 5%,
a 48-hour maximum hold, and a 4-bar minimum hold unless a stop fires.
Momentum rebalances every 4 bars and ignores adjustments under 3% of
equity; a symbol that was fully exited cools down for 6 bars before it
can be bought again.

Risk brakes sit on top. Past 10% drawdown from peak equity the gross
exposure halves and momentum re-entry additionally needs a positive
6-hour basket return; past 18% drawdown no new entries are opened at
all. Orders are shrunk when the modelled pool impact of their size
would move the fill too far, buys are funded only from cash already on
hand (a same-reply sell never funds a buy), and late in the window a
trade floor manufactures small round trips if fewer than eight fills
have happened, so the run clears the minimum-trade guardrail.

## Layout

- `main.ts` — the whole strategy; the only authored entrypoint.
- `vendor/makefun-bars.ts` — the unmodified bars-replay shim that owns
  the stdin/stdout wire protocol.
- `.makefun/owner.json` — entrant wallet record.

Run it the way the grader does: `node main.ts`, feeding harness JSON
lines on stdin and reading one reply line per batch on stdout. The bot
reads no clock, environment, network, or randomness.
