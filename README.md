# Launch-Burst Tier Bot

[![make.fun competition](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![make.fun rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/jehan771/pump-sprint-6h-dec14/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![make.fun reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/jehan771/pump-sprint-6h-dec14/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for the pump.fun 6-hour replay
(`pumpfun-replay/v2`, 10 SOL capital, ranked by net PnL).

## Strategy

Measuring the dev window's coin trajectories showed that generic momentum
chasing loses to fees, while a coin that reaches roughly 20 SOL of real
reserve within its first ~30 slots — with broad buying (many distinct
buyers, no single whale print) — keeps running often enough to pay for many
small probes. Entries are tiered:

- **B (only big tier):** age ≤ 30 slots, real reserve 20–44 SOL, ≥ 8
  distinct buyers in 300 slots, largest buy < 5 SOL. Probe 0.20 SOL, one
  1.5× add at +20%. Exit: −9% stop, +120% take profit, trailing stop
  armed at +25% peak.
- **A:** real reserve 35–45.5 SOL, 0.011 SOL probe.
- **C:** aged 400–2000 slots, real reserve 18–23.4 SOL, buy share ≥ 65%,
  0.011 SOL probe.
- **F:** pace filler (real reserve 3–25 SOL) taken only while round trips
  lag the pace needed to clear the 20-coin guardrail in 6 hours.
- A/C/F exit fast: −6% / +18% / 700 slots.

One entry per coin, at most 5 open positions with one slot reserved for a
B entry, buys capped at 0.9% of real reserve, slippage cap 2000 bps.
No clock, no randomness: identical input gives identical orders.

## Run

`node main.ts` speaks the `agent-fun/replay/v2` hello/batch/orders
protocol on stdin/stdout via the vendored `vendor/makefun-bot.ts` shim.
