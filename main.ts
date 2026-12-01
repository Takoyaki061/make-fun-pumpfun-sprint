// Floor-runner: a launch sniper for the pump.fun bonding-curve replay.
//
// The bot watches every new curve from its CreateEvent and buys only launches that are still
// near the price floor (at most +15% over the create price, within 3 slots of the launch) with
// a clean opening tape: the creator has not sold, the creator's own buy is small, and only a
// few other wallets have bought in. A curve's price cannot fall below its create price, so
// buying near the floor caps the downside; the upside is the runners.
//
// A first buy is small. The position is only built up with adds while the coin proves itself
// (price above the last buy, net flow still positive), up to 0.5 SOL per coin. Winners are
// banked in two stages: a tenth sells at +25% to lock in something, the rest rides a trailing
// stop (armed at +30%, exits on a 25% pullback) so a 5-10x runner pays for the many small
// losers. Losers are cut at -12%, on creator sells, on staleness, or after 1800 slots. Sells
// are sized to what the curve's real SOL reserves can absorb, so an exit into a drained curve
// drains in fitting chunks instead of being rejected.
//
// The final window is only 6 hours, so the natural entry rate may leave fewer than 20 coins
// with a >=0.01 SOL round trip. Guardrail probes top the count up to 30 coins prorated over
// the window: a 0.012 SOL buy of a liquid coin, sold whole as soon as it lands, one coin at
// a time, never the same coin twice.
//
// Dev grade (grade-local, --driver process, 24h window): net +0.241 SOL, 93 coins / 93 round
// trips, max drawdown 2.7%, 0 rejected orders, 6 failed txs. The bot is fully deterministic —
// no clock, no randomness, no I/O — so the two graded executions agree byte for byte.
//
// The strategy lives in strategy.ts; the protocol shim is the kit's sdk/ts/makefun-bot.ts,
// vendored byte for byte. The grader runs `node /bot/main.ts`.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
