# Pump.fun Bot Sprint — Young-Coin Spike-Rider (Two-Tier)

[![Pump.fun Bot Sprint](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/competitions/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![Rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/aresma29/pump-bot-sprint/rank.svg)](https://make.fun/competitions/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![Reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/aresma29/pump-bot-sprint/reward.svg)](https://make.fun/competitions/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

A paper-money trading bot for the [Pump.fun Bot Sprint](https://make.fun/competitions/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed) competition. It trades on the replayed pump.fun bonding-curve tape (`agent-fun/replay/v2`) and is ranked on net PnL in SOL after fees.

## Strategy

Two tiers, one exit discipline. The practice tape (1,222 coins, 24 h) shows the only durable edge is in **young coins that have already risen and are not crowd-bought**: buying at the touch price is impossible (a batch per slot plus a 2-slot fill delay means entries land ~1.2× the first price), and every broad momentum frame loses money after fees. So the pocket is selective, and a minimum-size breadth tier buys the distinct-coin count the guardrail requires.

- **Pocket tier (carries the PnL):** a coin with 10–25 trades, 1.5–4.5 SOL of real reserves, up ≥ 13% from its first-trade price (and ≤ 2.5×), whose last 5 trades are at most 20% buy SOL (sell-dominated flow after the first push — unanimous buying marks a crowded top). Size min(0.04 SOL, 1% of real reserves), at most 5 open positions. Entries use trigger discipline: the first batch meeting every condition fixes the trigger price; the buy only fires while the price stays within 10% of it and within 300 slots, so the bot never chases a runaway.
- **Breadth tier (buys the guardrail):** the same age/reserve windows, entry at ≥ 1.0× first price, no buy-share cap, at the minimum 0.0105 SOL size — just above the 0.01 SOL round-trip floor. Near-breakeven on its own; it exists so the bot clears the ≥ 20 distinct coins bar in the 6 h final window, where the pocket alone would only trade ~9 coins.
- **Exit (both tiers):** sell everything on take-profit (+40%), hard stop-loss (−25%), or a max hold of 40 trades after entry. No trailing stop (it cut winners in backtests).

## Layout

- `main.ts` — entrypoint: reads the `hello` / `batch` / `done` stream on stdin, answers every batch with exactly one `reply` carrying its `orders`, and reports the final PnL to stderr.
- `strategy.ts` — the strategy: per-coin trackers, entry/exit rules, position bookkeeping from fills. Pure and deterministic.
- `protocol.ts` — a fresh wire client for `agent-fun/replay/v2`: keeps the account, per-mint curves, and in-flight orders current, validates orders, and assigns sequential client ids.

## Properties

- **Deterministic:** no clock, no randomness, no environment reads, no network. Two runs on the same data produce byte-identical action logs.
- **Fees-aware:** every order pays base + priority tx fees and ~1.25% curve fees per side, so entries need a real move to clear costs; positions are sized so a round trip clears the 0.01 SOL minimum bar.

## Validation

Grade locally against the kit's practice dataset (Node 22, from the kit directory):

```sh
node cli/makefun.mjs grade-local --kit . --bot /path/to/pump-bot-sprint --driver process
```

Practice result (25 Nov 2026, `--worktree --driver process`, Node 22.21.0):

- **Net PnL +0.0438 SOL** (return +0.44%; 90% interval −0.056..+0.163 SOL — the edge is thin and the final 6 h window is a fresh sample, so the prize is not guaranteed)
- **121 coins** with ≥ 0.01 SOL round trips (121 round trips, win rate 27.3%), **max drawdown 0.51%** — guardrails met with margin
- Fees 0.0418 SOL curve + 0.0259 SOL tx; at 2× fees net PnL −0.024 SOL
- Determinism: L1 regrade reproduced byte for byte; action_log_sha256 `4bcd7187…`
- A matching offline backtester (same rules, same dataset) gives +0.0428 SOL on the same 121 coins

## License

MIT — see `LICENSE`.
