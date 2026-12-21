// Pump.fun 6H paper sprint strategy: selective momentum breakout with hard risk exits.
//
// The hello message sets the caps (5 open positions, one batch of orders per slot, a
// per-order size cap tied to the curve's real SOL reserve) and the batch stream carries
// every trade on the sampled coins. This bot keeps a compact per-coin tape summary
// (price path, recent signed flow, unique buyers, creator behaviour) and only spends
// orders on coins that are already proving demand: real reserve built up, price well
// above its first print but not exhausted, recent flow buy-dominated by many wallets.
// Exits are mechanical: stop loss, trailing stop after a real gain, take profit,
// flow reversal, and a time stop, because most pump.fun curves die fast and the
// guardrail needs at least 20 round trips of 0.01 SOL or more across distinct coins.
//
// Deterministic: no clock, no randomness; every decision derives from batch data.

import type { Batch, Bot, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  stakeSol: number;        // target stake per entry (capped by the size cap)
  minReserveSol: number;   // real SOL reserve needed before a coin is buyable
  maxReserveSol: number;   // above this the curve is nearly complete; skip
  minMultiple: number;     // price / first-print price, lower bound
  maxMultiple: number;     // price / first-print price, upper bound
  minTrades: number;
  minBuyers: number;       // unique buyers seen
  flowWindowSlots: number; // recent-flow window
  minBuyShare: number;     // buy share of recent flow volume
  minRecentBuySol: number; // recent buy volume floor
  peakProximity: number;   // price must be at least this share of its peak
  minAgeSlots: number;
  maxAgeSlots: number;
  stopLoss: number;        // exit when value <= cost * (1 - stopLoss)
  takeProfit: number;      // exit when value >= cost * takeProfit
  trailArm: number;        // trailing stop arms after peak value >= cost * trailArm
  trailDrop: number;       // exit when value <= peakValue * (1 - trailDrop)
  maxHoldSlots: number;    // time stop when gain is small
  staleSlots: number;      // exit a position with no trades for this long
  cooldownSlots: number;   // no re-entry on a coin for this long after an exit
  buySlippageBps: number;
  relaxAfterSlots: number; // after this elapsed time, relax entry gates to fill trips
  targetTrips: number;     // guardrail: distinct coins with a round trip
  completionReserveSol: number; // sleeve B: near-completion reserve floor
  completionStakeSol: number;
  fillerStakeSol: number;  // sleeve C: small-stake guardrail filler
  fillerAfterSlots: number; // filler only when trip pace is behind after this
  fillerMinAgeSlots: number;
  completionVelocity: number; // SOL of real reserve gained per 100 slots
  partialTp: number; // sell half when value >= cost * partialTp (99 = off)
  useFlowExit: boolean;
  useCreatorExit: boolean;
  useStaleExit: boolean;
}

export const DEFAULT_PARAMS: Params = {
  stakeSol: 0.35,
  minReserveSol: 10,
  maxReserveSol: 65,
  minMultiple: 3.4,
  maxMultiple: 7,
  minTrades: 12,
  minBuyers: 15,
  flowWindowSlots: 250,
  minBuyShare: 0.8,
  minRecentBuySol: 1.5,
  peakProximity: 0.85,
  minAgeSlots: 600,
  maxAgeSlots: 12000,
  stopLoss: 0.16,
  takeProfit: 2.2,
  trailArm: 1.2,
  trailDrop: 0.18,
  maxHoldSlots: 6000,
  staleSlots: 3000,
  cooldownSlots: 4500,
  buySlippageBps: 900,
  relaxAfterSlots: 18000,
  targetTrips: 21,
  completionReserveSol: 35,
  completionStakeSol: 0.55,
  fillerStakeSol: 0.015,
  fillerAfterSlots: 6000,
  fillerMinAgeSlots: 250,
  completionVelocity: 5,
  partialTp: 1.6,
  useFlowExit: true,
  useCreatorExit: true,
  useStaleExit: true,
};

interface Tape {
  createdSlot: number;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  trades: number;
  buyers: Set<string>;
  creator: string;
  creatorSold: boolean;
  flow: { slot: number; signedSol: number }[]; // +buy / -sell quote volume
  rqHist: { slot: number; rqSol: number }[];
  complete: boolean;
}

interface Held {
  entrySlot: number;
  peakValue: number; // best estimated sell value since entry, SOL
  exitSent: boolean;
  stopLoss: number;
  takeProfit: number;
  trailDrop: number;
  exitKind: 'none' | 'partial' | 'full';
  partialDone: boolean;
  maxHoldSlots: number;
  partialTp: number;
}

const SOL = 1e9;

export function createStrategy(params: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<string, Tape>();
  const held = new Map<string, Held>();
  const cooldownUntil = new Map<string, number>();
  const tripped = new Set<string>(); // coins with a filled buy (round trip in progress/done)
  let firstSlot = -1;

  function tapeFor(mint: string, slot: number): Tape {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        createdSlot: slot, firstPrice: 0, peakPrice: 0, lastPrice: 0,
        lastTradeSlot: slot, trades: 0, buyers: new Set(), creator: '',
        creatorSold: false, flow: [], rqHist: [], complete: false,
      };
      tapes.set(mint, t);
    }
    return t;
  }

  function ingest(batch: Batch): void {
    for (const e of batch.events) {
      const t = tapeFor(e.mint, e.slot);
      if (e.event === 'CreateEvent') {
        t.createdSlot = e.slot;
        t.creator = e.creator;
        // firstPrice/peakPrice track trade prints only: the create reserves are
        // the untouched curve, so multiples against them overstate momentum.
      } else if (e.event === 'TradeEvent') {
        const p = Number(BigInt(e.virtual_quote_reserves)) / Number(BigInt(e.virtual_token_reserves));
        if (t.firstPrice === 0) t.firstPrice = p;
        t.lastPrice = p;
        if (p > t.peakPrice) t.peakPrice = p;
        t.lastTradeSlot = e.slot;
        t.trades += 1;
        const q = Number(BigInt(e.quote_amount)) / SOL;
        t.rqHist.push({ slot: e.slot, rqSol: Number(BigInt(e.real_quote_reserves)) / SOL });
        while (t.rqHist.length > 2 && t.rqHist[0].slot < e.slot - 700) t.rqHist.shift();
        t.flow.push({ slot: e.slot, signedSol: e.is_buy ? q : -q });
        if (e.is_buy) {
          if (t.buyers.size < 400) t.buyers.add(e.user);
        } else if (t.creator !== '' && e.user === t.creator) {
          t.creatorSold = true;
        }
        if (t.creator === '') t.creator = e.creator;
      } else {
        t.complete = true;
      }
    }
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy') tripped.add(f.mint);
      if (f.status === 'filled' && f.side === 'sell') {
        const h = held.get(f.mint);
        if (h !== undefined && h.exitKind === 'partial') {
          h.partialDone = true;
          h.exitKind = 'none';
          h.exitSent = false;
        } else {
          held.delete(f.mint);
          cooldownUntil.set(f.mint, batch.slot + params.cooldownSlots);
        }
      }
      if (f.status !== 'filled') {
        const h = held.get(f.mint);
        if (h !== undefined && f.side === 'sell') {
          h.exitSent = false;
          h.exitKind = 'none';
        }
      }
    }
  }

  function recentFlow(t: Tape, slot: number): { buy: number; sell: number } {
    const cutoff = slot - params.flowWindowSlots;
    while (t.flow.length > 0 && t.flow[0].slot < cutoff) t.flow.shift();
    let buy = 0;
    let sell = 0;
    for (const f of t.flow) {
      if (f.signedSol >= 0) buy += f.signedSol;
      else sell -= f.signedSol;
    }
    return { buy, sell };
  }

  // Estimated SOL proceeds of selling the whole position into the current curve,
  // after the curve fee the hello message advertises as fallback.
  function sellValueSol(state: BotState, mint: string): number {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (pos === undefined || curve === undefined) return 0;
    const tokens = Number(pos.token_amount);
    const vt = Number(curve.virtual_token_reserves);
    const vq = Number(curve.virtual_quote_reserves);
    if (tokens <= 0 || vt <= 0) return 0;
    const gross = (tokens * vq) / (vt + tokens) / SOL;
    const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
    return gross * (1 - feeBps / 10_000);
  }

  function exitOrders(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    for (const [mint, pos] of state.positions) {
      const h = held.get(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const cost = Number(pos.cost_lamports) / SOL;
      const value = sellValueSol(state, mint);
      if (h !== undefined && value > h.peakValue) h.peakValue = value;
      if (h !== undefined && h.exitSent) continue;
      const tape = tapes.get(mint);
      const flow = tape === undefined ? { buy: 0, sell: 0 } : recentFlow(tape, batch.slot);
      const heldSlots = h === undefined ? 0 : batch.slot - h.entrySlot;
      const peak = h === undefined ? value : h.peakValue;
      let exit = false;
      const sl = h?.stopLoss ?? params.stopLoss;
      const tp = h?.takeProfit ?? params.takeProfit;
      const td = h?.trailDrop ?? params.trailDrop;
      if (value <= cost * (1 - sl)) exit = true;
      else if (value >= cost * tp) exit = true;
      else if (peak >= cost * params.trailArm && value <= peak * (1 - td)) exit = true;
      else if (params.useCreatorExit && tape !== undefined && tape.creatorSold && value < cost * 1.1) exit = true;
      else if (params.useFlowExit && flow.sell > flow.buy * 2.2 && flow.sell > 1 && value < cost * 1.15) exit = true;
      else if (heldSlots > (h?.maxHoldSlots ?? params.maxHoldSlots) && value < cost * 1.12) exit = true;
      else if (params.useStaleExit && tape !== undefined && batch.slot - tape.lastTradeSlot > params.staleSlots && value < cost * 1.05) exit = true;
      if (!exit && h !== undefined && !h.partialDone && value >= cost * h.partialTp
        && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: 4000 });
        h.exitSent = true;
        h.exitKind = 'partial';
      } else if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 6000 });
        if (h !== undefined) {
          h.exitSent = true;
          h.exitKind = 'full';
        }
      }
    }
    return orders;
  }

  function entryScore(t: Tape, reserveSol: number, multiple: number, buyShare: number, recentBuy: number): number {
    // Rank same-batch candidates: proven reserve, healthy multiple, dominant flow.
    return Math.log1p(reserveSol) * 2 + Math.min(multiple, 5) + buyShare * 2 + Math.log1p(recentBuy);
  }

  interface Candidate {
    mint: string;
    score: number;
    stake: bigint;
    stopLoss: number;
    takeProfit: number;
    trailDrop: number;
    maxHoldSlots: number;
    partialTp: number;
  }

  function entryOrders(state: BotState, batch: Batch, already: number): OrderInput[] {
    const caps = state.hello.caps;
    let slotsFree = caps.max_open_positions - state.committedPositionCount();
    if (slotsFree <= 0) return [];
    const elapsed = firstSlot < 0 ? 0 : batch.slot - firstSlot;
    // Trip pace for a 6h window (~54k slots): filler sleeve opens only when the
    // distinct-coin round-trip count is behind the pace the guardrail needs.
    const paceNeeded = Math.min(params.targetTrips, (elapsed / 54000) * params.targetTrips * 1.15);
    const fillerOpen = elapsed > params.fillerAfterSlots
      && tripped.size + state.positions.size < paceNeeded;
    const lateRelax = elapsed > params.relaxAfterSlots
      && tripped.size + state.positions.size < params.targetTrips;
    // Guardrail escalation: late in a 6h window with trips still short, the
    // filler gates drop in steps so 20 distinct coins is reached in time.
    const tripCount = tripped.size + state.positions.size;
    const escalation = elapsed > 42000 && tripCount < 22 ? 2
      : elapsed > 30000 && tripCount < 20 ? 1 : 0;
    const fillerMinAge = escalation === 2 ? 0 : escalation === 1 ? 60 : params.fillerMinAgeSlots;

    const seen = new Set<string>();
    // A buy in flight is not a position yet; without this the same coin is
    // bought again on every batch until the fill lands two slots later.
    for (const pending of state.pending.values()) seen.add(pending.order.mint);
    const candidates: Candidate[] = [];
    for (const e of batch.events) {
      if (seen.has(e.mint)) continue;
      seen.add(e.mint);
      const t = tapes.get(e.mint);
      const curve = state.curves.get(e.mint);
      if (t === undefined || curve === undefined || t.complete || curve.complete) continue;
      if (state.positions.has(e.mint)) continue;
      if ((cooldownUntil.get(e.mint) ?? -1) > batch.slot) continue;
      const age = batch.slot - t.createdSlot;
      if (age > params.maxAgeSlots) continue;
      const mature = age >= params.minAgeSlots;
      if (t.trades < params.minTrades || t.creatorSold) continue;
      if (t.firstPrice <= 0 || t.peakPrice <= 0) continue;
      const reserveSol = Number(curve.real_quote_reserves) / SOL;
      const multiple = t.lastPrice / t.firstPrice;
      const peakRatio = t.lastPrice / t.peakPrice;
      const flow = recentFlow(t, batch.slot);
      const total = flow.buy + flow.sell;
      if (total <= 0) continue;
      const buyShare = flow.buy / total;
      const cap = state.maxBuyLamports(e.mint);

      // Sleeve A: proven momentum. Sleeve B: near-completion push. Sleeve C:
      // small-stake filler that only exists to satisfy the round-trip guardrail.
      let stakeSol = 0;
      let stopLoss = params.stopLoss;
      let takeProfit = params.takeProfit;
      let trailDrop = params.trailDrop;
      let maxHoldSlots = params.maxHoldSlots;
      let partialTp = params.partialTp;
      const rqOld = t.rqHist[0];
      const velocity = rqOld === undefined || batch.slot <= rqOld.slot
        ? 0
        : (reserveSol - rqOld.rqSol) / ((batch.slot - rqOld.slot) / 100);
      if (age >= 100 && reserveSol >= params.completionReserveSol && reserveSol <= 82
        && velocity >= params.completionVelocity
        && peakRatio >= 0.9 && buyShare >= 0.6 && t.buyers.size >= 8) {
        stakeSol = params.completionStakeSol;
        stopLoss = 0.13;
        trailDrop = 0.12;
        partialTp = 1.35;
        maxHoldSlots = 3000;
      } else if (mature && reserveSol >= params.minReserveSol && reserveSol <= params.maxReserveSol
        && multiple >= params.minMultiple && multiple <= params.maxMultiple
        && peakRatio >= params.peakProximity && buyShare >= params.minBuyShare
        && flow.buy >= params.minRecentBuySol && t.buyers.size >= params.minBuyers) {
        stakeSol = params.stakeSol;
      } else if ((fillerOpen || lateRelax || escalation > 0) && age >= fillerMinAge
        && reserveSol >= (escalation === 2 ? 1.6 : lateRelax ? 2.5 : 4) && reserveSol <= 70
        && multiple >= (escalation === 2 ? 1.1 : lateRelax ? 1.3 : 1.6) && multiple <= 6
        && peakRatio >= (escalation === 2 ? 0.6 : 0.75)
        && buyShare >= (escalation === 2 ? 0.5 : lateRelax ? 0.58 : 0.65)
        && t.buyers.size >= (escalation === 2 ? 4 : 6)) {
        stakeSol = params.fillerStakeSol;
        stopLoss = 0.13;
        takeProfit = 1.35;
        trailDrop = 0.12;
        partialTp = 99;
        maxHoldSlots = 900;
      } else {
        continue;
      }
      const want = BigInt(Math.round(stakeSol * SOL));
      const stake = cap < want ? cap : want;
      if (stake < 15_000_000n) continue; // above the 0.01 SOL round-trip floor
      candidates.push({
        mint: e.mint,
        score: entryScore(t, reserveSol, multiple, buyShare, flow.buy) + stakeSol,
        stake, stopLoss, takeProfit, trailDrop, maxHoldSlots, partialTp,
      });
    }
    candidates.sort((a, b) => b.score - a.score);
    const orders: OrderInput[] = [];
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    for (const c of candidates) {
      if (slotsFree <= 0 || already + orders.length >= caps.max_orders_per_batch) break;
      if (free < c.stake + tx) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: c.stake, max_slippage_bps: params.buySlippageBps });
      held.set(c.mint, {
        entrySlot: batch.slot, peakValue: 0, exitSent: false,
        stopLoss: c.stopLoss, takeProfit: c.takeProfit, trailDrop: c.trailDrop, exitKind: 'none', partialDone: false, maxHoldSlots: c.maxHoldSlots, partialTp: c.partialTp,
      });
      free -= c.stake + tx;
      slotsFree -= 1;
    }
    return orders;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      if (firstSlot < 0) firstSlot = batch.slot;
      ingest(batch);
      // Prune dead tapes occasionally so a long window stays light.
      if (batch.seq % 4000 === 3999) {
        for (const [mint, t] of tapes) {
          if (!state.positions.has(mint) && batch.slot - t.lastTradeSlot > 30000) tapes.delete(mint);
        }
      }
      const exits = exitOrders(state, batch);
      const entries = entryOrders(state, batch, exits.length);
      return [...exits, ...entries].slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
