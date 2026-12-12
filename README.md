# pumpfun-sharpest-paper-bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Wwwxxxyy166/pumpfun-sharpest-paper-bot/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Wwwxxxyy166/pumpfun-sharpest-paper-bot/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

A deterministic paper-trading bot for the make.fun "Pump.fun 6h Paper Sprint:
Sharpest Trading Bot Wins" competition (10 SOL of paper capital on a frozen
6-hour pump.fun replay; no real funds). It runs two sleeves: a main sleeve
that buys speed on the graduation path — a coin whose real SOL reserve first
crosses 40 SOL (still at most 72 SOL) within 450 slots of creation, with
cumulative sells at most 30% of cumulative buys and a creator who has not
sold, sized up to 0.65 SOL under the per-order size cap — and an early quota
sleeve that places up to 22 tiny 0.015 SOL tickets (plus 16 more in a looser
late mode if needed) on fresh, fast-rising coins to clear the
20-distinct-coin round-trip guardrail without ever crowding out the main
sleeve. Every position exits on the same rules: take-profit +95%, stop-loss
-10%, a trailing exit after a +35% peak gain on an 18% fall from the peak,
a 1500-slot max hold, and stagnant/dead-coin exits. Each mint is bought at
most once, entries are capped per batch and per mint, and the main ticket
halves below 8.5 SOL equity and stops below 7.0 SOL. Decisions depend only
on the event tape and account state — no clock, environment, or randomness —
so two executions agree exactly.

## How to run

Requires Node 22.18 or later (TypeScript runs as-is, no build or install):

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol on stdin/stdout via the
vendored kit shim in `vendor/makefun-bot.ts`.
