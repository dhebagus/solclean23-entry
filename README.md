# Clean Hourly Solana Paper Bot (Dec 23)

[![make.fun](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413.svg)](https://make.fun)
[![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/dhebagus/solclean23-entry/rank.svg)](https://make.fun)
[![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-06360413/dhebagus/solclean23-entry/reward.svg)](https://make.fun)

A deterministic hourly paper-trading bot for the
[make.fun](https://make.fun) Clean Hourly Solana Paper Bot Benchmark,
running on the `agent-fun/bars-replay/v1` protocol over FARTCOIN, JITOSOL,
POPCAT, RAY, SOL, WETH and WIF.

## Strategy

Beat an equal-weight buy-and-hold mainly by exposure timing, secondarily by
relative-strength rotation, while paying as little churn as possible
(a round trip costs roughly 30 bps in fees and modelled slippage):

- **Gross exposure follows the market regime** — the median 12h return
  across the universe plus breadth. Strong tape: near fully invested.
  Weak tape: mostly cash.
- **Sleeve tilt** — within the invested part, weight tilts toward the
  top-5 assets by multi-horizon momentum (6h/12h/24h log returns)
  penalised by realised hourly volatility, capped at 24% per asset.
- **Slow rebalancing** — every 12 bars, and only when a weight is off
  target by more than 5% of equity. Sells go out on the rebalance bar,
  buys on the next bar.
- **Guardrails** — a catastrophic per-position stop (-12% from average
  cost), gross exposure halved after a 10% portfolio drawdown, and a
  minimum-trades safeguard.
- **Deterministic** — no clock, no randomness, no network; identical
  action logs across repeated runs.

## Layout

- `main.ts` — the strategy (entrypoint, run with Node).
- `vendor/makefun-bars.ts` — the make.fun bars-replay SDK shim.
