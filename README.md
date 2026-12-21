# Pump Sprint Dec 21

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/vedreal/pump-sprint-dec21-01/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a/vedreal/pump-sprint-dec21-01/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-21-e01d521a)

Deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(10 SOL paper capital, 5 open positions, orders decided per batch slot).

Three sleeves, all exits mechanical:

- **Proven momentum**: coin at least 600 slots old, price at least 3.4x its
  first trade print, real reserve at least 10 SOL, recent flow at least 80%
  buys, many unique buyers, price near its peak.
- **Completion velocity**: real reserve at least 35 SOL and still gaining at
  least 5 SOL per 100 slots, price near peak; tighter stop and partial
  take-profit because these reversals are violent.
- **Guardrail filler**: tiny 0.015 SOL stakes, only opened when the
  distinct-coin round-trip pace is behind what the 20-coin guardrail needs,
  with late-window escalation so the guardrail is met in time.

Exits: stop loss, trailing stop after a real gain, partial take-profit
(sell half), full take-profit, creator-sell and flow-reversal exits, time
and stale stops. No clock, no randomness: decisions derive only from the
hello/batch/orders stream, so both grading executions agree byte for byte.

Run: `node main.ts` (Node 22.18+). Strategy in `strategy.ts`, SDK shim in
`vendor/makefun-bot.ts`, offline backtest tools in `tools/`.
