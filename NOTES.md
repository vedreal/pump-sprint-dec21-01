# Backtest notes (kit dev window, local engine port)

Dev dataset: 24h sampled pump.fun window, 1222 coins. Local sim via
`tools/sweep.ts` / `tools/backtest.ts` against the kit's engine port.

Design iterations, in order:

1. Loose momentum (multiple >= 1.4, reserve >= 3 SOL): net -4.77 SOL / 24h.
   Chasing early pumps buys tops; win rate ~15%.
2. Event study on the dev tape: strict momentum (multiple >= 3, reserve
   >= 8, buy share >= 0.75) and near-completion coins were the only
   positive buckets; dips/second legs/breakouts were all negative.
3. Age gate discovery: requiring coin age >= 500-600 slots cut the 24h
   loss from about -2.5 to about -0.3 SOL. Young-coin momentum is noise.
4. Completion velocity: reserve >= 35 SOL gaining >= 5 SOL/100 slots had
   ~60% win rate in the event study; became its own sleeve with tighter
   exits and a partial take-profit.
5. Bug found by diagnostics: a buy in flight is not a position yet, so the
   same coin was re-bought every batch until the fill landed. Excluding
   pending-order mints roughly halved the loss.
6. Guardrail filler: small stakes only when round-trip pace is behind,
   escalating late in the window; fast exits (900-slot time stop).

Final defaults, local sim:

- Full 24h dev: net about -0.33 SOL, 42 trips, 40 coins, max DD ~6.5%.
- Four 6h quarters (orders suppressed before each quarter): -0.025,
  +0.057, -0.218, +0.258 SOL; 22-29 distinct trip coins each, so the
  20-coin guardrail holds in every quarter.

The final window is a fresh 6h sample; the bot is built for variance with
capped downside per trade rather than for the dev window's exact coins.
