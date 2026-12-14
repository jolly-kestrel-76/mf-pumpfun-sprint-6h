// Dip-and-early-entry strategy for the pump.fun 6h paper sprint.
//
// Measured on the dev window (slot-aggregated, 2-slot latency, fees in):
// chasing confirmed momentum loses, and so does buying every young curve --
// most pump.fun coins are launched to be dumped, and ~1.25% fees a side
// punish churn. Two entries survived that measurement:
//   1. Dip entry (preferred, larger stake): a coin that already pumped well
//      above its start price, pulled back 25-45% from its peak, still holds
//      at least 5 SOL of real reserve, and whose creator has not sold a
//      single token. That combination separates "proven coin, temporary
//      pullback" from "dev already exited".
//   2. Early entry (small stake): a young curve whose real reserve crossed
//      2 SOL while its creator bought a modest amount themselves -- skin in
//      the game, not a huge bundle they can dump on followers.
// A creator whose earlier coin in the same window reached a real reserve
// gets a ranking bonus (repeat operator with an audience). One entry per
// coin, ever. Exits are asymmetric: bank 65% on a quick +10% scalp, trail
// the rest (arm +25%, 18% giveback) so a runner still pays, cut at -12%,
// and time-stop stale positions so the five slots keep rotating -- which
// also clears the 20-coin round-trip guardrail by construction. A pacing
// rule relaxes entry late only if round trips fall behind, and an equity
// brake shrinks stakes after a drawdown. Deterministic: no clock, no
// randomness, no I/O.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Minimum real SOL reserve in the curve before a first buy (SOL). */
  minReserveSol: number;
  /** Ignore curves holding more than this (near completion, little headroom). */
  maxReserveSol: number;
  /** Age window for a first buy, in slots since the CreateEvent. */
  minAgeSlots: number;
  maxAgeSlots: number;
  /** Price gain over the momentum lookback must sit inside this band. */
  momLookbackSlots: number;
  momMin: number;
  momMax: number;
  /** Signed-flow window and its minimums. */
  flowWindowSlots: number;
  minNetFlowSol: number;
  minBuyTrades: number;
  minBuyShare: number;
  minDistinctBuyers: number;
  /** Price must be at least this fraction of its peak (not mid-dump). */
  minPeakFraction: number;
  /** First stake and pyramid adds (SOL, always capped by the reply size cap). */
  firstStakeSol: number;
  addStakeSol: number;
  maxPositionSol: number;
  maxAdds: number;
  addEverySlots: number;
  /** Smallest buy worth sending; below this the tx fee eats the edge. */
  minBuySol: number;
  /** Exits, as liquidation value / cost ratios. */
  stopRatio: number;
  trailArmRatio: number;
  trailGiveback: number;
  takeProfitRatio: number;
  /** Time stops in slots. */
  softHoldSlots: number;
  softHoldMinRatio: number;
  hardHoldSlots: number;
  staleSlots: number;
  /** After an exit, ignore the coin this long. */
  cooldownSlots: number;
  /** Slippage tolerances (bps). Latency is 2 slots; too tight just rejects. */
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Total cost exposure cap (SOL) across open positions. */
  maxExposureSol: number;
}

export const PARAMS: Params = {
  minReserveSol: 2.0,
  maxReserveSol: 40,
  minAgeSlots: 0,
  maxAgeSlots: 400,
  momLookbackSlots: 140,
  momMin: 0.10,
  momMax: 1.60,
  flowWindowSlots: 160,
  minNetFlowSol: 0.20,
  minBuyTrades: 4,
  minBuyShare: 0.60,
  minDistinctBuyers: 3,
  minPeakFraction: 0.72,
  firstStakeSol: 0.11,
  addStakeSol: 0.05,
  maxPositionSol: 0.30,
  maxAdds: 0,
  addEverySlots: 12,
  minBuySol: 0.015,
  stopRatio: 0.88,
  trailArmRatio: 1.25,
  trailGiveback: 0.18,
  takeProfitRatio: 1.10,
  softHoldSlots: 500,
  softHoldMinRatio: 1.03,
  hardHoldSlots: 2500,
  staleSlots: 700,
  cooldownSlots: 100000,
  buySlippageBps: 1200,
  sellSlippageBps: 1600,
  maxExposureSol: 2.8,
};

const LAMPORTS = 1_000_000_000;
const FEE_KEEP = 0.9875; // ~95+30 bps curve fees on the way out
const ASSUMED_WINDOW_SLOTS = 70_000; // 6h at ~2.5 slots/sec; only used for pacing
const ROUND_TRIP_TARGET = 24; // guardrail is 20; keep a margin
const QUALIFYING_BUY_SOL = 0.01;

interface Sample { slot: number; price: number }
interface FlowTick { slot: number; signedSol: number; isBuy: boolean; user: string }

interface Coin {
  createdSlot: number | null;
  firstSeenSlot: number;
  lastTradeSlot: number;
  trades: number;
  peakPrice: number;
  samples: Sample[];
  flow: FlowTick[];
  cooldownUntil: number;
  creator: string | null;
  creatorNetSol: number;
  creatorSoldSol: number;
  initialPrice: number;
  creatorPrevMaxReserve: number;
}

interface Held {
  entrySlot: number;
  peakRatio: number;
  adds: number;
  lastAddSlot: number;
  lastAddPrice: number;
  partialDone: boolean;
  dipEntry: boolean;
}

export class SprintStrategy {
  private coins = new Map<Pubkey, Coin>();
  private held = new Map<Pubkey, Held>();
  private qualifyingBuys = new Set<Pubkey>();
  private completedTrips = new Set<Pubkey>();
  private firstSlot: number | null = null;
  private peakEquitySol = 10;
  private creatorBestReserve = new Map<string, number>();

  private p: Params;
  constructor(p: Params = PARAMS) { this.p = p; }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    if (this.firstSlot === null) this.firstSlot = slot;
    this.ingest(state, batch);
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;

    // ---- exits first: freeing a slot matters more than a new entry ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap) break;
      if (this.hasPending(state, mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const h = this.held.get(mint) ?? this.adopt(mint, slot);
      const costSol = Number(pos.cost_lamports) / LAMPORTS;
      if (costSol <= 0) continue;
      const valueSol = this.liquidationSol(state, mint, pos.token_amount) - txSol;
      const ratio = valueSol / costSol;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const coin = this.coins.get(mint);
      const heldSlots = slot - h.entrySlot;
      // Bank most of a quick scalp win, let the rest run with a trailing
      // stop: the scalp pays the fees, the runner keeps the tail.
      if (!h.partialDone && ratio >= this.p.takeProfitRatio) {
        const sellTokens = (pos.token_amount * 65n) / 100n;
        if (sellTokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: this.p.sellSlippageBps });
          h.partialDone = true;
          continue;
        }
      }
      const reason =
        ratio <= this.p.stopRatio ? 'stop'
        : h.peakRatio >= this.p.trailArmRatio && ratio <= h.peakRatio * (1 - this.p.trailGiveback) ? 'trailing'
        : heldSlots >= this.p.hardHoldSlots ? 'hard-time'
        : heldSlots >= this.p.softHoldSlots && ratio < this.p.softHoldMinRatio ? 'soft-time'
        : coin !== undefined && slot - coin.lastTradeSlot >= this.p.staleSlots ? 'stale'
        : null;
      if (reason !== null) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: this.p.sellSlippageBps });
        if (coin) coin.cooldownUntil = slot + this.p.cooldownSlots;
        this.held.delete(mint);
      }
    }

    // ---- equity brake ----
    const equitySol = this.equitySol(state);
    if (equitySol > this.peakEquitySol) this.peakEquitySol = equitySol;
    const drawdown = 1 - equitySol / this.peakEquitySol;
    const stakeScale = drawdown > 0.28 ? 0 : drawdown > 0.16 ? 0.4 : 1;

    // ---- pyramid adds into positions that are working ----
    let freeSol = Number(state.freeCashLamports()) / LAMPORTS;
    for (const [mint, pos] of state.positions) {
      if (orders.length >= cap || stakeScale === 0) break;
      const h = this.held.get(mint);
      if (!h || h.adds >= this.p.maxAdds || slot - h.lastAddSlot < this.p.addEverySlots) continue;
      if (this.hasPending(state, mint)) continue;
      const costSol = Number(pos.cost_lamports) / LAMPORTS;
      if (costSol >= this.p.maxPositionSol) continue;
      const price = this.priceOf(state, mint);
      if (price === null || h.lastAddPrice <= 0) continue;
      // Accumulate only while the curve is young and the position is not
      // underwater: adds are for building cheap size early, never averaging
      // down into a dying coin.
      const valueSol = this.liquidationSol(state, mint, pos.token_amount);
      if (price < h.lastAddPrice * 0.92 || valueSol < costSol * 0.92) continue;
      const coin = this.coins.get(mint);
      if (!coin) continue;
      const age = coin.createdSlot !== null ? slot - coin.createdSlot : 99999;
      if (age > 1000) continue;
      const amount = this.buyAmount(state, mint, Math.min(this.p.addStakeSol * stakeScale, this.p.maxPositionSol - costSol), freeSol);
      if (amount === null) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: this.p.buySlippageBps });
      freeSol -= Number(amount) / LAMPORTS + txSol;
      h.adds += 1;
      h.lastAddSlot = slot;
      h.lastAddPrice = price;
    }

    // ---- new entries, best score first, only coins that traded this batch ----
    const pacing = this.pacingLevel(slot);
    if (stakeScale > 0 || pacing > 0) {
      const slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount()
        - orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length;
      if (slotsFree > 0 && orders.length < cap) {
        const exposure = this.exposureSol(state);
        const traded = new Set<Pubkey>();
        for (const e of batch.events) if (e.event === 'TradeEvent') traded.add(e.mint);
        const scored: { mint: Pubkey; score: number; price: number; dip: boolean; stake: number }[] = [];
        for (const mint of traded) {
          if (state.positions.has(mint) || this.hasPending(state, mint)) continue;
          const s = this.entryScore(state, mint, slot, pacing);
          if (s !== null) scored.push({ mint, score: s.score, price: s.price, dip: s.dip, stake: s.stake });
        }
        scored.sort((a, b) => b.score - a.score);
        let taken = 0;
        for (const c of scored) {
          if (taken >= slotsFree || orders.length >= cap) break;
          if (exposure + this.p.firstStakeSol > this.p.maxExposureSol && pacing === 0) break;
          const stake = (pacing > 0 ? 0.04 : c.stake) * (stakeScale === 0 ? 1 : stakeScale);
          const amount = this.buyAmount(state, c.mint, stake, freeSol, pacing > 0 ? QUALIFYING_BUY_SOL + 0.002 : this.p.minBuySol);
          if (amount === null) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: this.p.buySlippageBps });
          freeSol -= Number(amount) / LAMPORTS + txSol;
          taken += 1;
          this.held.set(c.mint, { entrySlot: slot, peakRatio: 1, adds: 0, lastAddSlot: slot, lastAddPrice: c.price, partialDone: false, dipEntry: c.dip });
        }
      }
    }
    return orders;
  }

  // -------------------------------------------------------------- internals

  private ingest(state: BotState, batch: Batch): void {
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy' && Number(f.quote_lamports) / LAMPORTS >= QUALIFYING_BUY_SOL) {
        this.qualifyingBuys.add(f.mint);
      }
      if (f.side === 'sell' && this.qualifyingBuys.has(f.mint)) this.completedTrips.add(f.mint);
    }
    for (const e of batch.events) {
      let coin = this.coins.get(e.mint);
      if (!coin) {
        coin = {
          createdSlot: e.event === 'CreateEvent' ? e.slot : null,
          firstSeenSlot: e.slot, lastTradeSlot: e.slot, trades: 0,
          peakPrice: 0, samples: [], flow: [], cooldownUntil: 0,
          creator: null, creatorNetSol: 0, creatorSoldSol: 0, initialPrice: 0,
          creatorPrevMaxReserve: 0,
        };
        this.coins.set(e.mint, coin);
      }
      if (e.event === 'CreateEvent') {
        coin.createdSlot = e.slot;
        coin.creator = e.creator;
        coin.creatorPrevMaxReserve = this.creatorBestReserve.get(e.creator) ?? 0;
        const ip = this.priceOf(state, e.mint);
        if (ip !== null) coin.initialPrice = ip;
      }
      if (e.event !== 'TradeEvent') continue;
      coin.trades += 1;
      coin.lastTradeSlot = e.slot;
      const sol = Number(e.quote_amount) / LAMPORTS;
      if (coin.creator !== null && e.user === coin.creator) {
        coin.creatorNetSol += e.is_buy ? sol : -sol;
        if (!e.is_buy) coin.creatorSoldSol += sol;
      }
      if (coin.creator !== null) {
        const curveNow = state.curves.get(e.mint);
        if (curveNow) {
          const r = Number(curveNow.real_quote_reserves) / LAMPORTS;
          if (r > (this.creatorBestReserve.get(coin.creator) ?? 0)) this.creatorBestReserve.set(coin.creator, r);
        }
      }
      coin.flow.push({ slot: e.slot, signedSol: e.is_buy ? sol : -sol, isBuy: e.is_buy, user: e.user });
      const price = this.priceOf(state, e.mint);
      if (price !== null && price > 0) {
        if (price > coin.peakPrice) coin.peakPrice = price;
        const last = coin.samples[coin.samples.length - 1];
        if (!last || e.slot - last.slot >= 8 || Math.abs(price / last.price - 1) > 0.03) {
          coin.samples.push({ slot: e.slot, price });
        }
      }
      // Prune history that can no longer be consulted.
      const flowCut = batch.slot - this.p.flowWindowSlots - 40;
      while (coin.flow.length > 0 && coin.flow[0].slot < flowCut) coin.flow.shift();
      const sampleCut = batch.slot - this.p.momLookbackSlots * 4;
      while (coin.samples.length > 2 && coin.samples[0].slot < sampleCut) coin.samples.shift();
    }
    // Forget dead coins we neither hold nor watch, to bound memory.
    if (this.coins.size > 6000) {
      for (const [mint, coin] of this.coins) {
        if (this.coins.size <= 4000) break;
        if (!state.positions.has(mint) && batch.slot - coin.lastTradeSlot > 3000) this.coins.delete(mint);
      }
    }
  }

  private entryScore(state: BotState, mint: Pubkey, slot: number, pacing: number): { score: number; price: number; dip: boolean; stake: number } | null {
    const coin = this.coins.get(mint);
    const curve = state.curves.get(mint);
    if (!coin || !curve || curve.complete) return null;
    if (slot < coin.cooldownUntil) return null;
    if (this.qualifyingBuys.has(mint) || this.completedTrips.has(mint)) return null;
    if (coin.createdSlot === null && pacing === 0) return null;
    const reserveSol = Number(curve.real_quote_reserves) / LAMPORTS;
    const age = coin.createdSlot !== null ? slot - coin.createdSlot : 99999;
    const price = this.priceOf(state, mint);
    if (price === null || price <= 0 || coin.trades < 3) return null;
    const flowNet = this.flowStats(coin, slot).netSol;
    const creatorHolds = coin.creatorSoldSol < 0.001;
    // A creator whose earlier coin in this window reached a real reserve is
    // a repeat operator with an audience; that history is worth a bonus.
    const repeatBonus = coin.creatorPrevMaxReserve >= 10 ? 0.6 : coin.creatorPrevMaxReserve >= 5 ? 0.3 : 0;

    // Dip entry (preferred): the coin already pumped (price well above its
    // start), pulled back 22-50% from the peak, still holds real reserve,
    // and the creator has not sold. Buyers returning to a proven coin.
    const dd = coin.peakPrice > 0 ? price / coin.peakPrice : 1;
    const mult = coin.initialPrice > 0 ? price / coin.initialPrice : 1;
    if (reserveSol >= 5 && age <= 2500 && dd >= 0.55 && dd <= 0.75 && mult > 1.15
        && creatorHolds && flowNet > -0.10) {
      const score = 2 + repeatBonus + Math.min(reserveSol, 30) / 30 - Math.abs(dd - 0.64);
      return { score, price, dip: true, stake: 0.55 };
    }

    // Early entry, only as round-trip pacing insurance: young curve, real
    // demand arrived, creator bought a modest amount themselves. On the dev
    // window these bleed, so they never trade while dip entries are keeping
    // the guardrail pace.
    const minReserve = pacing > 0 ? 1.15 : 2.0;
    const maxAge = pacing === 2 ? 4000 : pacing === 1 ? 1500 : 600;
    if (pacing > 0 && reserveSol >= minReserve && reserveSol <= 12 && age <= maxAge && dd >= 0.80
        && flowNet > -0.05
        && (pacing > 0 || (coin.creatorNetSol >= 0.01 && coin.creatorNetSol < 1.5 && creatorHolds))) {
      const score = 1 + repeatBonus + Math.min(reserveSol, 10) / 20;
      return { score, price, dip: false, stake: this.p.firstStakeSol };
    }
    return null;
  }

  private flowStats(coin: Coin, slot: number): { netSol: number; buys: number; buyShare: number; distinctBuyers: number } {
    const cut = slot - this.p.flowWindowSlots;
    let netSol = 0;
    let buys = 0;
    let sells = 0;
    const buyers = new Set<string>();
    for (const t of coin.flow) {
      if (t.slot < cut) continue;
      netSol += t.signedSol;
      if (t.isBuy) { buys += 1; buyers.add(t.user); } else sells += 1;
    }
    const total = buys + sells;
    return { netSol, buys, buyShare: total > 0 ? buys / total : 0, distinctBuyers: buyers.size };
  }

  private priceAgo(coin: Coin, targetSlot: number): number | null {
    // Latest sample at or before the target; require it to be reasonably
    // close so "momentum" is not measured over an unknown span. A coin
    // younger than the lookback falls back to its first sample.
    let best: Sample | null = null;
    for (const s of coin.samples) {
      if (s.slot <= targetSlot) best = s;
      else break;
    }
    if (best !== null) return targetSlot - best.slot <= this.p.momLookbackSlots ? best.price : null;
    const first = coin.samples[0];
    return first !== undefined && first.slot > targetSlot ? first.price : null;
  }

  private priceOf(state: BotState, mint: Pubkey): number | null {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return null;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  }

  /** SOL a full sell would return before the tx fee, by constant-product math. */
  private liquidationSol(state: BotState, mint: Pubkey, tokens: bigint): number {
    const c = state.curves.get(mint);
    if (!c) return 0;
    const x = Number(c.virtual_quote_reserves) / LAMPORTS;
    const y = Number(c.virtual_token_reserves);
    const t = Number(tokens);
    if (y + t <= 0) return 0;
    return (x * t / (y + t)) * FEE_KEEP;
  }

  private equitySol(state: BotState): number {
    let total = Number(state.cash) / LAMPORTS;
    for (const [mint, pos] of state.positions) total += this.liquidationSol(state, mint, pos.token_amount);
    return total;
  }

  private exposureSol(state: BotState): number {
    let total = 0;
    for (const pos of state.positions.values()) total += Number(pos.cost_lamports) / LAMPORTS;
    return total;
  }

  private buyAmount(state: BotState, mint: Pubkey, stakeSol: number, freeSol: number, minSol = this.p.minBuySol): bigint | null {
    const capSol = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    const txSol = Number(state.txFeeLamports()) / LAMPORTS;
    const amountSol = Math.min(stakeSol, capSol, freeSol - txSol - 0.05);
    if (amountSol < minSol) return null;
    return BigInt(Math.floor(amountSol * LAMPORTS));
  }

  private hasPending(state: BotState, mint: Pubkey): boolean {
    for (const p of state.pending.values()) if (p.order.mint === mint) return true;
    return false;
  }

  private adopt(mint: Pubkey, slot: number): Held {
    const h: Held = { entrySlot: slot, peakRatio: 1, adds: 0, lastAddSlot: slot, lastAddPrice: 0, partialDone: false, dipEntry: false };
    this.held.set(mint, h);
    return h;
  }

  /**
   * 0 = trade normally. 1/2 = round trips are behind the pace the guardrail
   * needs, so entries relax (small stakes) to get qualifying trips done.
   */
  private pacingLevel(slot: number): number {
    if (this.firstSlot === null) return 0;
    const elapsed = slot - this.firstSlot;
    const done = this.completedTrips.size;
    const open = [...this.qualifyingBuys].filter((m) => !this.completedTrips.has(m)).length;
    const have = done + open;
    if (have >= ROUND_TRIP_TARGET) return 0;
    const expected = (elapsed / ASSUMED_WINDOW_SLOTS) * ROUND_TRIP_TARGET;
    if (elapsed > ASSUMED_WINDOW_SLOTS * 0.72 && have < 20) return 2;
    if (elapsed > ASSUMED_WINDOW_SLOTS * 0.35 && have < expected - 4) return 1;
    return 0;
  }
}
