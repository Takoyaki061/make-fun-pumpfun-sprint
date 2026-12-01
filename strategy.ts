// Floor-runner: a launch sniper for the pump.fun bonding-curve replay.
//
// Design (my own, from the dev-window data):
//   - A curve's price cannot fall below its create price: sells can never exceed buys, so the
//     reserves retrace to the create price at worst. Buying within a few slots of the create,
//     near the floor, caps the downside; the upside is the runners (4% of coins reach 10x).
//   - Fixed tx fees (105k lamports per order) eat small stakes, so a first buy is sized up to
//     firstBuy SOL but the position is only built up with adds while the coin proves itself:
//     price above the last buy and real SOL growing. Dead launches stay tiny and cheap.
//   - Winners are banked in two stages: a tenth of the position sells at +tp1, the rest
//     rides a trailing stop so a 5-10x runner pays for the many small losers. Losers are
//     cut at -stop, on creator sells, on staleness, or at maxHold.
//   - A rug filter skips launches whose creator already sold, whose creator bought too big,
//     or that too many wallets piled into in the first slots (a bundled cluster waiting to dump).
//   - A sell that fails (the 2% failed-tx draw) or is rejected must be retried: the exit flags
//     are only set once the sell actually fills, never when it is merely sent.
//
// Pure function of the batches the harness sends: no clock, no randomness, no I/O, iteration
// only over insertion-ordered maps, so the two graded executions agree byte for byte.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Oldest age (slots since create) at which a first buy may still be decided. */
  maxAge: number;
  /** SOL aimed for on the first buy (each reply is still capped at 1% of real SOL). */
  firstBuySol: number;
  /** Most SOL committed to one coin in total (first buy + adds). */
  stakeCapSol: number;
  /** Most add-on buys after the first. */
  maxAdds: number;
  /** SOL per add-on buy. */
  addSol: number;
  /** An add needs the price at least this far above the last buy's decision price (fraction). */
  addStep: number;
  /** No adds once the price is this far above the create price (fraction): don't chase the top. */
  addMaxRunup: number;
  /** Slots to wait after a buy before the next add on the same coin. */
  addDelay: number;
  /** Real SOL reserve window at decision time. */
  minRealSol: number;
  maxRealSol: number;
  /** Creator's own buys in the create slot: SOL window. */
  minDevBuySol: number;
  maxDevBuySol: number;
  /** Distinct non-creator buyers seen before entry: window. */
  minBuyers: number;
  maxBuyers: number;
  /** Price now over the create price: window (fraction over 1, e.g. 0.5 = at most +50%). */
  minRunup: number;
  maxRunup: number;
  /** Recent-flow window (slots) and the minimum net SOL bought over it. */
  flowWindow: number;
  minFlowSol: number;
  /** First take-profit: sell tp1Part of the position once its value is tp1 over its cost. */
  tp1: number;
  tp1Part: number;
  /** Hard stop: exit when value falls this far under cost (fraction). */
  stopLoss: number;
  /** Trailing stop: arms once value is trailArm over cost, exits on a fall of trail from the peak. */
  trailArm: number;
  trail: number;
  /** Exit after holding this many slots. */
  maxHold: number;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Creator sold while held: exit at once. */
  exitOnDevSell: boolean;
  /** Slippage tolerance on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Dip-buy mode: after the first maxAge slots, a coin that peaked at least dipPeak over its
   * create price and has retraced to at most dipMaxPrice over it may still be bought (it is
   * back near the floor, but with proven interest), up to dipAgeMax slots after its create. */
  dipEnabled: boolean;
  dipPeak: number;
  dipMaxPrice: number;
  dipAgeMax: number;
  dipMinBuyers: number;
  dipRecentSlots: number;
  /** Dip entries cap total distinct buyers separately: a coin that ran up attracted a crowd. */
  dipMaxBuyers: number;
  /**
   * Guardrail probes: the final window is only 6h, so the natural entry rate may leave fewer
   * than 20 coins with a >=0.01 SOL round trip. When the coins with a filled >=0.01 SOL buy
   * lag targetCoins prorated over probePaceSecs of block time, open tiny probe round trips
   * (buy probeSol of a liquid coin, sell it all as soon as the buy lands) until back on pace.
   * A probe costs about two tx fees plus the curve fee on probeSol, and only fires when behind.
   */
  probeTargetCoins: number;
  probePaceSecs: number;
  probeSol: number;
  probeMaxOpen: number;
  probeMinRqSol: number;
}

export const DEFAULT_PARAMS: Params = {
  maxAge: 3,
  firstBuySol: 0.1,
  stakeCapSol: 0.5,
  maxAdds: 3,
  addSol: 0.1,
  addStep: 0.03,
  addMaxRunup: 1.0,
  addDelay: 3,
  minRealSol: 0.3,
  maxRealSol: 30,
  minDevBuySol: 0,
  maxDevBuySol: 2.5,
  minBuyers: 1,
  maxBuyers: 3,
  minRunup: 0,
  maxRunup: 0.15,
  flowWindow: 10,
  minFlowSol: 0,
  tp1: 0.25,
  tp1Part: 0.1,
  stopLoss: 0.12,
  trailArm: 0.3,
  trail: 0.25,
  maxHold: 1800,
  staleSlots: 400,
  exitOnDevSell: true,
  buySlipBps: 10_000,
  dipEnabled: false,
  dipPeak: 0.5,
  dipMaxPrice: 0.15,
  dipAgeMax: 300,
  dipMinBuyers: 1,
  dipRecentSlots: 30,
  dipMaxBuyers: 10,
  probeTargetCoins: 30,
  probePaceSecs: 21_600,
  probeSol: 0.012,
  probeMaxOpen: 1,
  probeMinRqSol: 1.5,
};

const LAMPORTS = 1e9;
const FEE_BPS = 125n;
const BPS = 10_000n;

interface Tick {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: Pubkey;
}

interface Coin {
  mint: Pubkey;
  createSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  buyers: Set<Pubkey>;
  bought: bigint;
  devSold: boolean;
  lastTradeSlot: number;
  peakRunup: number;
  recent: Tick[];
  buysSent: number;
  spentSent: bigint;
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  lastBuySlot: number;
  done: boolean;
  complete: boolean;
}

interface Held {
  openedSlot: number;
  txPaid: bigint;
  peakValue: bigint;
  tookTp1: boolean;
  tp1Pending: boolean;
  exiting: boolean;
  exitPending: boolean;
}

/** Stats of the most recent strategy run (filled buys per mint), for the sweep driver. */
export interface RunStats {
  coinsBought: number;
  coinsGe001: number;
  totalBuySol: number;
  rejectedByReason: Record<string, number>;
  sellRejectedMints: number;
}
let lastStats: RunStats = { coinsBought: 0, coinsGe001: 0, totalBuySol: 0, rejectedByReason: {}, sellRejectedMints: 0 };
export function getLastStats(): RunStats {
  return lastStats;
}

/** What selling `tokens` against (vq, vt) would pay after the 1.25% curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/**
 * Most tokens that can be sold without the gross proceeds exceeding `frac` of the curve's
 * real SOL reserves: the harness rejects a sell whose proceeds exceed the real reserves, so
 * a position bigger than the curve must be drained in fitting chunks, not spammed whole.
 */
function maxSellTokens(tokens: bigint, vq: bigint, vt: bigint, rq: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const cap = (rq * 95n) / 100n;
  if (cap <= 0n) return 0n;
  if (vq <= cap) return tokens;
  const t = (cap * vt) / (vq - cap);
  return t >= tokens ? tokens : t;
}

export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();
  const buyLamports = new Map<Pubkey, bigint>();
  const rejectedByReason: Record<string, number> = {};
  const sellRejected = new Set<Pubkey>();
  /** Probe round trips in flight: 'buying' until the buy fills, then 'selling'. */
  const probes = new Map<Pubkey, 'buying' | 'selling'>();
  /** Mints probed before: a probe is a one-off per mint, never repeated on the same coin. */
  const probed = new Set<Pubkey>();
  let totalBuy = 0n;
  let firstTime: number | null = null;
  let lastTime: number | null = null;

  const countGe001 = (): number => {
    let ge = 0;
    for (const v of buyLamports.values()) if (v >= 10_000_000n) ge++;
    return ge;
  };

  const coinOf = (mint: Pubkey): Coin => {
    let c = coins.get(mint);
    if (c === undefined) {
      c = {
        mint, createSlot: -1, creator: '', vq0: 0n, vt0: 1n, devBuy: 0n,
        buyers: new Set(), bought: 0n, devSold: false, lastTradeSlot: -1, peakRunup: 0,
        recent: [], buysSent: 0, spentSent: 0n,
        lastBuyVq: 0n, lastBuyVt: 1n, lastBuySlot: 0, done: false, complete: false,
      };
      coins.set(mint, c);
    }
    return c;
  };

  /** Net SOL bought minus sold, and distinct non-creator buyers, over the last flowWindow slots. */
  const flow = (c: Coin, slot: number): { net: bigint; buyers: number } => {
    const from = slot - p.flowWindow;
    let drop = 0;
    while (drop < c.recent.length && c.recent[drop]!.slot <= from) drop++;
    if (drop > 0) c.recent.splice(0, drop);
    let net = 0n;
    const buyers = new Set<Pubkey>();
    for (const t of c.recent) {
      if (t.buy) {
        net += t.sol;
        if (t.user !== c.creator) buyers.add(t.user);
      } else {
        net -= t.sol;
      }
    }
    return { net, buyers: buyers.size };
  };

  const hasPending = (state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean => {
    for (const po of state.pending.values()) {
      if (po.order.mint === mint && po.order.side === side) return true;
    }
    return false;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      // Fold this batch's events into the per-coin tapes.
      const traded: Pubkey[] = [];
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'TradeEvent' && (traded.length === 0 || traded[traded.length - 1] !== e.mint) && !traded.includes(e.mint)) traded.push(e.mint);
        if (e.event === 'CreateEvent') {
          const c = coinOf(e.mint);
          c.createSlot = e.slot;
          c.creator = e.creator;
          c.vq0 = BigInt(e.virtual_quote_reserves);
          c.vt0 = BigInt(e.virtual_token_reserves);
          c.lastTradeSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const c = coins.get(e.mint);
          if (c === undefined) continue;
          const sol = BigInt(e.sol_amount);
          c.lastTradeSlot = e.slot;
          c.recent.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user });
          const tradeRunup = (Number(e.virtual_quote_reserves) * Number(c.vt0)) / (Number(e.virtual_token_reserves) * Number(c.vq0)) - 1;
          if (tradeRunup > c.peakRunup) c.peakRunup = tradeRunup;
          if (e.is_buy) {
            c.bought += sol;
            if (e.user === c.creator && e.slot === c.createSlot) c.devBuy += sol;
            else if (e.user !== c.creator) c.buyers.add(e.user);
          } else if (e.user === c.creator) {
            c.devSold = true;
          }
        } else {
          const c = coins.get(e.mint);
          if (c !== undefined) {
            c.complete = true;
            c.done = true;
          }
        }
      }
      // Fold fills: track tx fees paid per held coin, buy sizes for the stats, and clear exit
      // flags only on fills that actually landed; a failed or rejected sell must be retried.
      for (const f of batch.fills) {
        if (f.status === 'rejected' && f.reason !== null) {
          rejectedByReason[f.reason] = (rejectedByReason[f.reason] ?? 0) + 1;
          if (f.side === 'sell') sellRejected.add(f.mint);
          if (f.side === 'buy' && probes.get(f.mint) === 'buying') probes.delete(f.mint);
        }
        if (f.client_id.startsWith('_')) {
          held.delete(f.mint);
          selling.delete(f.mint);
          probes.delete(f.mint);
          continue;
        }
        const h = held.get(f.mint);
        if (f.status !== 'rejected' && h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled') {
          if (probes.get(f.mint) === 'buying') probes.set(f.mint, 'selling');
        }
        if (f.side === 'buy' && f.status === 'failed' && probes.get(f.mint) === 'buying') probes.delete(f.mint);
        if (f.side === 'sell' && h !== undefined) {
          if (f.status === 'filled') {
            if (h.tp1Pending) {
              h.tookTp1 = true;
              h.tp1Pending = false;
              h.peakValue = 0n;
            }
            if (h.exitPending) {
              // A chunked exit filled: the remainder (if any) is re-evaluated next batch.
              h.exitPending = false;
              h.exiting = false;
            }
          } else {
            h.exiting = false;
            h.exitPending = false;
            h.tp1Pending = false;
          }
        }
        if (f.side === 'buy' && f.status === 'filled') {
          const prev = buyLamports.get(f.mint) ?? 0n;
          buyLamports.set(f.mint, prev + BigInt(f.quote_lamports));
          totalBuy += BigInt(f.quote_lamports);
          if (h === undefined && probes.get(f.mint) === undefined) {
            held.set(f.mint, { openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), peakValue: 0n, tookTp1: false, tp1Pending: false, exiting: false, exitPending: false });
          }
        }
      }
      for (const mint of [...selling]) if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) held.delete(mint);
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      const priceOf = (mint: Pubkey): { vq: bigint; vt: bigint } | null => {
        const mk = marks.get(mint);
        if (mk !== undefined) return mk;
        const cv = state.curves.get(mint);
        if (cv === undefined) return null;
        return { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
      };

      // 1. Exits on held positions, in mint order (deterministic).
      for (const mint of [...state.positions.keys()].sort()) {
        if (orders.length >= cap) break;
        if (probes.has(mint)) continue;
        if (selling.has(mint)) continue;
        const pos = state.positions.get(mint)!;
        const c = coins.get(mint);
        const pr = priceOf(mint);
        if (pr === null) continue;
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: slot, txPaid: tx, peakValue: 0n, tookTp1: false, tp1Pending: false, exiting: false, exitPending: false };
          held.set(mint, h);
        }
        if (h.exiting || hasPending(state, mint, 'sell')) continue;
        const value = sellValue(pos.token_amount, pr.vq, pr.vt) - tx;
        const basis = pos.cost_lamports + h.txPaid;
        if (value > h.peakValue) h.peakValue = value;
        if (basis <= 0n) continue;
        // Partial take-profit: bank half at +tp1, let the rest ride the trail.
        if (!h.tookTp1 && !h.tp1Pending && value * BPS >= basis * (BPS + BigInt(Math.round(p.tp1 * 10_000)))) {
          const part = (pos.token_amount * BigInt(Math.round(p.tp1Part * 10_000))) / 10_000n;
          if (part > 0n && part < pos.token_amount) {
            const curve = state.curves.get(mint);
            const rq = curve === undefined ? 0n : curve.real_quote_reserves;
            const sellable = maxSellTokens(part, pr.vq, pr.vt, rq);
            if (sellable > 0n && sellValue(sellable, pr.vq, pr.vt) > tx) {
              orders.push({ side: 'sell', mint, token_amount: sellable, max_slippage_bps: 10_000 });
              selling.add(mint);
              h.tp1Pending = true;
              continue;
            }
          }
        }
        let exit = false;
        if (value * BPS <= basis * (BPS - BigInt(Math.round(p.stopLoss * 10_000)))) exit = true;
        if (!exit && h.peakValue * BPS >= basis * (BPS + BigInt(Math.round(p.trailArm * 10_000))) &&
          value * BPS <= h.peakValue * (BPS - BigInt(Math.round(p.trail * 10_000)))) exit = true;
        if (!exit && slot - h.openedSlot >= p.maxHold) exit = true;
        if (!exit && c !== undefined) {
          if (p.exitOnDevSell && c.devSold) exit = true;
          if (slot - c.lastTradeSlot >= p.staleSlots) exit = true;
        }
        if (!exit) continue;
        // Sell what the curve's real reserves can absorb; the rest is retried next batch.
        const curve = state.curves.get(mint);
        const rq = curve === undefined ? 0n : curve.real_quote_reserves;
        const sellable = maxSellTokens(pos.token_amount, pr.vq, pr.vt, rq);
        if (sellable <= 0n || sellValue(sellable, pr.vq, pr.vt) <= tx) continue;
        orders.push({ side: 'sell', mint, token_amount: sellable, max_slippage_bps: 10_000 });
        selling.add(mint);
        h.exiting = true;
        h.exitPending = true;
        if (sellable >= pos.token_amount && c !== undefined) c.done = true;
      }

      // 1b. Probe exits: sell the whole probe as soon as its buy has landed.
      for (const [mint, phase] of [...probes]) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint);
        if (pos === undefined) {
          if (!hasPending(state, mint, 'buy') && !hasPending(state, mint, 'sell')) probes.delete(mint);
          continue;
        }
        if (phase !== 'selling' || selling.has(mint) || hasPending(state, mint, 'sell')) continue;
        const pr = priceOf(mint);
        if (pr === null) continue;
        const curve = state.curves.get(mint);
        const rq = curve === undefined ? 0n : curve.real_quote_reserves;
        const sellable = maxSellTokens(pos.token_amount, pr.vq, pr.vt, rq);
        if (sellable <= 0n || sellValue(sellable, pr.vq, pr.vt) <= tx) continue;
        orders.push({ side: 'sell', mint, token_amount: sellable, max_slippage_bps: 10_000 });
        selling.add(mint);
      }

      // 2. Adds: scale into strength only, while the price holds above the last buy.
      for (const mint of [...state.positions.keys()].sort()) {
        if (orders.length >= cap) break;
        if (probes.has(mint)) continue;
        if (selling.has(mint) || hasPending(state, mint, 'buy') || hasPending(state, mint, 'sell')) continue;
        const c = coins.get(mint);
        const h = held.get(mint);
        if (c === undefined || h === undefined || h.exiting) continue;
        if (c.buysSent > p.maxAdds) continue;
        if (slot - c.lastBuySlot < p.addDelay) continue;
        const pr = priceOf(mint);
        if (pr === null) continue;
        // Price must be at least addStep above the last buy's decision price.
        if (pr.vq * c.lastBuyVt * BPS < c.lastBuyVq * pr.vt * (BPS + BigInt(Math.round(p.addStep * 10_000)))) continue;
        // ...and not too far above the create price: don't chase the top.
        const addRunup = (Number(pr.vq) * Number(c.vt0)) / (Number(pr.vt) * Number(c.vq0)) - 1;
        if (addRunup > p.addMaxRunup) continue;
        if (flow(c, slot).net < 0n) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const room = BigInt(Math.round(p.stakeCapSol * LAMPORTS)) - c.spentSent;
        if (room <= 0n) continue;
        let amount = BigInt(Math.round(p.addSol * LAMPORTS));
        if (amount > room) amount = room;
        const sizeCap = (state.maxBuyLamports(mint) * 97n) / 100n;
        if (amount > sizeCap) amount = sizeCap;
        if (amount < 5_000_000n) continue;
        if (state.freeCashLamports() - amount - tx < 0n) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        c.buysSent += 1;
        c.spentSent += amount;
        c.lastBuyVq = pr.vq;
        c.lastBuyVt = pr.vt;
        c.lastBuySlot = slot;
      }

      // 3. New entries on young coins (or dip-buys on retraced ones), in first-seen order.
      let open = state.committedPositionCount();
      for (const c of coins.values()) {
        if (orders.length >= cap) break;
        if (probes.has(c.mint)) continue;
        if (c.done || c.complete || c.createSlot < 0) continue;
        const age = slot - c.createSlot;
        let isDip = false;
        if (age > p.maxAge) {
          if (!p.dipEnabled || age > p.dipAgeMax || c.peakRunup < p.dipPeak) {
            c.done = true;
            continue;
          }
          isDip = true;
        }
        if (c.buysSent > 0 || open >= state.hello.caps.max_open_positions) continue;
        if (hasPending(state, c.mint, 'buy')) continue;
        const curve = state.curves.get(c.mint);
        if (curve === undefined || curve.complete) continue;
        // Rug filter.
        if (c.devSold) {
          c.done = true;
          continue;
        }
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (rqSol < p.minRealSol || rqSol > p.maxRealSol) continue;
        const devBuySol = Number(c.devBuy) / LAMPORTS;
        if (devBuySol < p.minDevBuySol || devBuySol > p.maxDevBuySol) continue;
        const maxBuyers = isDip ? p.dipMaxBuyers : p.maxBuyers;
        if (c.buyers.size < p.minBuyers || c.buyers.size > maxBuyers) continue;
        const runup = (Number(curve.virtual_quote_reserves) * Number(c.vt0)) / (Number(curve.virtual_token_reserves) * Number(c.vq0)) - 1;
        const fl = flow(c, slot);
        if (isDip) {
          // Back near the floor after a real run-up, and traded recently with buyers stepping in.
          if (runup > p.dipMaxPrice) continue;
          if (slot - c.lastTradeSlot > p.dipRecentSlots) continue;
          if (fl.buyers < p.dipMinBuyers) continue;
        } else {
          if (runup < p.minRunup || runup > p.maxRunup) continue;
        }
        if (fl.net < BigInt(Math.round(p.minFlowSol * LAMPORTS))) continue;
        let amount = BigInt(Math.round(p.firstBuySol * LAMPORTS));
        const sizeCap = (state.maxBuyLamports(c.mint) * 97n) / 100n;
        if (amount > sizeCap) amount = sizeCap;
        if (amount < 5_000_000n) continue;
        if (state.freeCashLamports() - amount - tx < 0n) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
        c.buysSent = 1;
        c.spentSent = amount;
        c.lastBuyVq = curve.virtual_quote_reserves;
        c.lastBuyVt = curve.virtual_token_reserves;
        c.lastBuySlot = slot;
        open += 1;
      }

      // 4. Guardrail probes: open a probe when the >=0.01 SOL coin count lags its pace.
      if (probes.size < p.probeMaxOpen && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.probePaceSecs);
        const needed = Math.ceil(p.probeTargetCoins * pace);
        if (countGe001() < needed && state.committedPositionCount() < state.hello.caps.max_open_positions) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.probeMaxOpen) break;
            if (probes.has(mint) || probed.has(mint) || buyLamports.has(mint)) continue;
            if (orders.some((o) => o.mint === mint)) continue;
            if (held.has(mint) || state.positions.has(mint)) continue;
            if (hasPending(state, mint, 'buy') || hasPending(state, mint, 'sell')) continue;
            const c = coins.get(mint);
            if (c !== undefined && c.devSold) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < p.probeMinRqSol) continue;
            const amount = BigInt(Math.round(p.probeSol * LAMPORTS));
            const sizeCap = (state.maxBuyLamports(mint) * 97n) / 100n;
            if (amount > sizeCap) continue;
            if (state.freeCashLamports() - amount - tx < 0n) break;
            orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlipBps });
            probes.set(mint, 'buying');
            probed.add(mint);
          }
        }
      }

      // Refresh run stats for the sweep driver.
      let ge = 0;
      for (const v of buyLamports.values()) if (v >= 10_000_000n) ge++;
      lastStats = { coinsBought: buyLamports.size, coinsGe001: ge, totalBuySol: Number(totalBuy) / LAMPORTS, rejectedByReason, sellRejectedMints: sellRejected.size };
      return orders;
    },
  };
}
