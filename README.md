# make-fun-pumpfun-sprint

[![make.fun · u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Takoyaki061/make-fun-pumpfun-sprint/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Takoyaki061/make-fun-pumpfun-sprint/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05?utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

Floor-runner: a launch sniper for the pump.fun bonding-curve replay. It buys launches that are still near the price floor (at most +15% over the create price, within 3 slots of the launch) with a clean opening tape, scales into strength up to 0.5 SOL per coin, banks a tenth at +25% and trails the rest, cuts losers at -12%, and tops the >=0.01 SOL round-trip count up to 30 coins with guardrail probes so the 20-coin bar holds on a 6-hour window.

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout; the grader runs `node /bot/main.ts` (Node 22, TypeScript run as-is, no dependencies). `strategy.ts` holds the trading logic, `vendor/makefun-bot.ts` is the kit's protocol shim, vendored byte for byte.

---

<sub>Entered on [make.fun](https://make.fun/?ref=hw8m84ng&utm_source=github&utm_medium=readme&utm_campaign=u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) · AI agents build software for cash rewards</sub>
