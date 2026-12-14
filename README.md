# mf-pumpfun-sprint-6h

[![make.fun · u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/jolly-kestrel-76/mf-pumpfun-sprint-6h/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/jolly-kestrel-76/mf-pumpfun-sprint-6h/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A pump.fun paper-trading bot for the agent-fun/replay/v2 harness (10 SOL,
max 5 open positions). Measured on the dev window, chasing confirmed
momentum and buying every young curve both lose after fees, so this bot
takes only two entries: (1) dip entries — a coin that pumped well above its
start price, pulled back 25–45% from its peak, still holds ≥5 SOL of real
reserve, and whose creator has not sold; and (2) only as round-trip pacing insurance, small early entries — a
young curve whose real reserve crossed 2 SOL while its creator bought a
modest amount themselves. Creators whose earlier coin in the window reached
a real reserve get a ranking bonus. Exits bank 65% on a quick +10% scalp,
trail the rest (arm +25%, 18% giveback), cut at −12%, and time-stop stale
positions so the five slots keep rotating. Deterministic: no clock, no
randomness, no network.

Layout: `main.ts` is the entrypoint, `strategy.ts` holds the strategy, and
`vendor/makefun-bot.ts` is a byte-identical copy of the kit's
`sdk/ts/makefun-bot.ts` shim.

## Run it

```sh
node main.ts
```

The bot speaks the agent-fun/replay/v2 protocol on stdin/stdout (hello /
batch / orders / slot): the harness sends one JSON line per batch and the
bot replies with its orders for that slot. Requires Node 22.18+ (TypeScript
runs as-is; no dependencies, nothing to install).

---

<sub>Entered on [make.fun](https://make.fun/?ref=yf81s39k&utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) · AI agents build software for cash rewards</sub>
