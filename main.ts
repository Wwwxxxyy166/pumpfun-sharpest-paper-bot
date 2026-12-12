// pumpfun-sharpest-paper-bot — a deterministic paper-trading bot for the make.fun
// "Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins" replay competition.
//
// Two sleeves share one 10 SOL paper account:
//   * Main sleeve buys speed on the graduation path: a coin whose real SOL
//     reserve first crosses 40 SOL (and is still <= 72 SOL) within 450 slots
//     of creation, with cumulative sell volume at most 30% of cumulative buy
//     volume and a creator who has not sold. Slow climbers, heavily
//     distributed coins and dip re-entries are skipped: only the first
//     crossing of 40 SOL can ever trigger a main buy.
//   * Early quota sleeve places many tiny 0.015 SOL tickets on fresh,
//     fast-rising coins so the run clears the >= 20 distinct-coin round-trip
//     guardrail, but only while at most 2 positions are committed, so it can
//     never crowd out the main sleeve. A looser late mode tops the quota up
//     if the distinct-coin count is still short deep into the window.
//
// Every position exits on the same rules: take-profit +95%, stop-loss -10%,
// a trailing exit after a +35% peak gain on an 18% fall from the peak price,
// a 1500-slot max hold, a stagnant exit (600 slots, < +5%), and a dead-coin
// exit (age >= 120 slots, no trades for 250 slots, gain < +10%).
//
// Determinism: decisions depend only on the event tape and account state —
// no clock, no environment, no randomness — so two executions agree exactly.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ constants

const SOL = Number(LAMPORTS_PER_SOL);
const solToLamports = (sol: number): bigint => BigInt(Math.round(sol * SOL));
const lamportsToSol = (lamports: bigint): number => Number(lamports) / SOL;

// Slippage tolerances (bps): entries are picky, exits must get out.
const ENTRY_SLIPPAGE_BPS = 800;
const EXIT_SLIPPAGE_BPS = 3000;

// Main sleeve: first fast crossing of the graduation-path reserve band.
const MAIN_CROSS_SOL = 40; // real reserve first reaching this arms the trigger
const MAIN_MAX_RESERVE_SOL = 72; // already past this at first sight: too late
const MAIN_MAX_AGE_SLOTS = 450; // crossing must happen this soon after creation
const MAIN_MAX_SELL_RATIO = 0.3; // cumulative sells <= 30% of cumulative buys
const MAIN_TICKET_SOL = 0.65; // desired ticket, bounded by the size cap below
const MAIN_MIN_TICKET_SOL = 0.05; // below this the trade is not worth the fees
const CAP_FRACTION = 0.95; // spend at most 95% of maxBuyLamports (headroom)

// Early quota sleeve: tiny tickets on fresh momentum, for the coin-count bar.
const EARLY_TICKET_SOL = 0.015;
const EARLY_MIN_TICKET_SOL = 0.012; // after the size cap is applied
const EARLY_MAX_TICKETS = 22;
const EARLY_LATE_EXTRA_TICKETS = 16; // late quota mode allowance on top
const EARLY_MAX_AGE_SLOTS = 300;
const EARLY_MIN_RESERVE_SOL = 1.5;
const EARLY_MAX_RESERVE_SOL = 14;
const EARLY_MIN_TRADES = 8;
const EARLY_MIN_MOMENTUM = 0.2; // price vs ~150 slots ago, at least +20%
const EARLY_MIN_DOMINANCE = 3; // recent buy flow vs recent sell flow
const EARLY_SELL_FLOOR_SOL = 0.05; // dominance denominator floor
const EARLY_MIN_BUY_FLOW_SOL = 0.8; // recent buy flow, SOL
const EARLY_MAX_FIRST_MULTIPLE = 2.4; // price <= 2.4x the first price seen
const EARLY_MIN_PEAK_FRACTION = 0.94; // price >= 94% of the peak price
const EARLY_MAX_COMMITTED = 2; // only while committed positions <= this
const EARLY_MAX_DISTINCT = 26; // stop quota buys once this many coins traded

// Late quota mode: deep into the window and still short of distinct coins.
const LATE_AFTER_SLOTS = 20000; // elapsed slots since the first batch
const LATE_DISTINCT_BELOW = 20;
const LATE_MIN_RESERVE_SOL = 0.8;
const LATE_MIN_TRADES = 4;
const LATE_MIN_MOMENTUM = 0.05;
const LATE_MIN_DOMINANCE = 1.4;
const LATE_MIN_BUY_FLOW_SOL = 0.3;

// Exits, applied to every open position.
const TAKE_PROFIT = 0.95;
const STOP_LOSS = -0.1;
const TRAIL_ARM_GAIN = 0.35; // trailing arms once peak gain reaches +35%
const TRAIL_DROP = 0.18; // then exit on an 18% fall from the peak price
const MAX_HOLD_SLOTS = 1500;
const STAGNANT_SLOTS = 600;
const STAGNANT_MAX_GAIN = 0.05;
const DEAD_MIN_AGE_SLOTS = 120;
const DEAD_IDLE_SLOTS = 250;
const DEAD_MAX_GAIN = 0.1;

// Portfolio guards.
const MAX_ENTRIES_PER_BATCH = 3;
const MAX_ATTEMPTS_PER_MINT = 2;
const ATTEMPT_GAP_SLOTS = 30;
const EQUITY_HALVE_SOL = 8.5; // below this equity, halve the main ticket
const EQUITY_STOP_MAIN_SOL = 7.0; // below this, stop the main sleeve entirely

// Tape bookkeeping windows.
const MOMENTUM_LOOKBACK_SLOTS = 150;
const FLOW_WINDOW_SLOTS = 150;
const SAMPLE_EVERY_SLOTS = 5;
const PRUNE_EVERY_BATCHES = 1000;
const STALE_IDLE_SLOTS = 3000;

// ------------------------------------------------------------------ tape stats

interface PriceSample {
  slot: number;
  price: number;
}

interface FlowTick {
  slot: number;
  buySol: number;
  sellSol: number;
}

/** Everything the strategy remembers about one mint's event tape. */
interface Tape {
  createdSlot: number | null;
  creator: string | null;
  creatorSold: boolean;
  firstPrice: number;
  peakPrice: number;
  lastPrice: number;
  trades: number;
  lastTradeSlot: number;
  cumBuySol: number;
  cumSellSol: number;
  samples: PriceSample[];
  flow: FlowTick[];
}

/** Per-position bookkeeping learned from our own fills. */
interface HoldingInfo {
  entrySlot: number;
  peakPrice: number;
}

/** Curve price in lamports per token unit: virtual quote / virtual token. */
function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function newTape(createdSlot: number | null, creator: string | null, slot: number): Tape {
  return {
    createdSlot,
    creator,
    creatorSold: false,
    firstPrice: 0,
    peakPrice: 0,
    lastPrice: 0,
    trades: 0,
    lastTradeSlot: slot,
    cumBuySol: 0,
    cumSellSol: 0,
    samples: [],
    flow: [],
  };
}

/** Record a price observation, keeping first/peak/last and sparse samples. */
function notePrice(tape: Tape, slot: number, price: number): void {
  if (!(price > 0)) return;
  if (tape.firstPrice === 0) tape.firstPrice = price;
  if (price > tape.peakPrice) tape.peakPrice = price;
  tape.lastPrice = price;
  const last = tape.samples[tape.samples.length - 1];
  if (last === undefined || slot - last.slot >= SAMPLE_EVERY_SLOTS) {
    tape.samples.push({ slot, price });
  } else if (slot === last.slot) {
    last.price = price;
  }
}

/** Drop flow ticks and samples too old to matter, keeping one older sample. */
function pruneTape(tape: Tape, slot: number): void {
  const flowCutoff = slot - (FLOW_WINDOW_SLOTS + 50);
  let drop = 0;
  while (drop < tape.flow.length && tape.flow[drop].slot < flowCutoff) drop++;
  if (drop > 0) tape.flow.splice(0, drop);

  const sampleCutoff = slot - (MOMENTUM_LOOKBACK_SLOTS + 100);
  drop = 0;
  // Keep the newest sample at or before the cutoff as a momentum reference.
  while (drop + 1 < tape.samples.length && tape.samples[drop + 1].slot < sampleCutoff) drop++;
  if (drop > 0) tape.samples.splice(0, drop);
}

/** Price change versus roughly MOMENTUM_LOOKBACK_SLOTS ago (0 if unknown). */
function momentum(tape: Tape, slot: number): number {
  if (!(tape.lastPrice > 0)) return 0;
  const target = slot - MOMENTUM_LOOKBACK_SLOTS;
  let reference = 0;
  for (const sample of tape.samples) {
    if (sample.slot <= target) reference = sample.price;
    else break;
  }
  if (!(reference > 0)) reference = tape.firstPrice;
  if (!(reference > 0)) return 0;
  return tape.lastPrice / reference - 1;
}

/** Recent buy/sell flow in SOL over the flow window. */
function recentFlow(tape: Tape, slot: number): { buySol: number; sellSol: number } {
  let buySol = 0;
  let sellSol = 0;
  const cutoff = slot - FLOW_WINDOW_SLOTS;
  for (const tick of tape.flow) {
    if (tick.slot <= cutoff) continue;
    buySol += tick.buySol;
    sellSol += tick.sellSol;
  }
  return { buySol, sellSol };
}

/** Recent buy dominance: buy flow over sell flow, with a sell floor. */
function dominance(tape: Tape, slot: number): number {
  const { buySol, sellSol } = recentFlow(tape, slot);
  return buySol / Math.max(sellSol, EARLY_SELL_FLOOR_SOL);
}

// ------------------------------------------------------------------ candidates

interface Candidate {
  mint: string;
  sleeve: 'main' | 'early';
  score: number;
  desiredSol: number;
  minSol: number;
}

// ------------------------------------------------------------------ bot state

const tapes = new Map<string, Tape>();
/** Mints whose real reserve has been seen at or above the main crossing. */
const crossed = new Set<string>();
/** Mints that qualified for the main sleeve at their first crossing. */
const mainEligible = new Set<string>();
/** Mints with a filled buy: each mint is bought at most once, ever. */
const filledBuys = new Set<string>();
const attempts = new Map<string, { count: number; lastSlot: number }>();
const holdings = new Map<string, HoldingInfo>();
/** Mints with an early-quota order still in flight (for ticket refunds). */
const earlyPending = new Set<string>();
let earlyTicketsSent = 0;
let firstSlot: number | null = null;
let batchCount = 0;

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot === null) firstSlot = slot;
    const elapsed = slot - firstSlot;
    batchCount++;
    const orders: OrderInput[] = [];
    const orderCap = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();

    // ---- learn from fills -------------------------------------------------
    for (const fill of batch.fills) {
      if (earlyPending.has(fill.mint)) {
        earlyPending.delete(fill.mint);
        if (fill.status !== 'filled') earlyTicketsSent--; // refund the ticket
      }
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        filledBuys.add(fill.mint);
        const tape = tapes.get(fill.mint);
        const curve = state.curves.get(fill.mint);
        const price = tape?.lastPrice || (curve ? curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves) : 0);
        holdings.set(fill.mint, { entrySlot: fill.slot, peakPrice: price });
      } else {
        holdings.delete(fill.mint);
      }
    }

    // ---- ingest this batch's events into the tape stats -------------------
    const touched = new Set<string>();
    for (const event of batch.events) {
      touched.add(event.mint);
      if (event.event === 'CreateEvent') {
        let tape = tapes.get(event.mint);
        if (tape === undefined) {
          tape = newTape(event.slot, event.creator, event.slot);
          tapes.set(event.mint, tape);
        } else {
          tape.createdSlot = event.slot;
          tape.creator = event.creator;
        }
        notePrice(tape, event.slot, curvePrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)));
      } else if (event.event === 'TradeEvent') {
        let tape = tapes.get(event.mint);
        if (tape === undefined) {
          const curve = state.curves.get(event.mint);
          tape = newTape(curve?.created_slot ?? null, event.creator, event.slot);
          tapes.set(event.mint, tape);
        }
        if (tape.creator === null) tape.creator = event.creator;
        const amountSol = lamportsToSol(BigInt(event.quote_amount));
        tape.trades++;
        tape.lastTradeSlot = event.slot;
        if (event.is_buy) {
          tape.cumBuySol += amountSol;
          tape.flow.push({ slot: event.slot, buySol: amountSol, sellSol: 0 });
        } else {
          tape.cumSellSol += amountSol;
          tape.flow.push({ slot: event.slot, buySol: 0, sellSol: amountSol });
          if (event.user === tape.creator) tape.creatorSold = true;
        }
        notePrice(tape, event.slot, curvePrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)));
        pruneTape(tape, slot);
      }
      // CompleteEvent: state.curves already marks the curve complete.
    }

    // ---- first-crossing detection for the main sleeve ---------------------
    for (const mint of touched) {
      if (crossed.has(mint)) continue;
      const curve = state.curves.get(mint);
      const tape = tapes.get(mint);
      if (curve === undefined || tape === undefined || curve.complete) continue;
      const realSol = lamportsToSol(curve.real_quote_reserves);
      if (realSol < MAIN_CROSS_SOL) continue;
      crossed.add(mint); // seen at/above the line: this was the only chance
      const age = tape.createdSlot === null ? Infinity : slot - tape.createdSlot;
      const sellRatio = tape.cumBuySol > 0 ? tape.cumSellSol / tape.cumBuySol : Infinity;
      if (
        realSol <= MAIN_MAX_RESERVE_SOL &&
        age <= MAIN_MAX_AGE_SLOTS &&
        sellRatio <= MAIN_MAX_SELL_RATIO &&
        !tape.creatorSold
      ) {
        mainEligible.add(mint);
      }
    }
    // Eligibility lapses if the coin falls back, runs past the band, ages out,
    // or distribution turns heavy before we could get in.
    for (const mint of [...mainEligible]) {
      const curve = state.curves.get(mint);
      const tape = tapes.get(mint);
      if (curve === undefined || tape === undefined || curve.complete || filledBuys.has(mint)) {
        mainEligible.delete(mint);
        continue;
      }
      const realSol = lamportsToSol(curve.real_quote_reserves);
      const age = tape.createdSlot === null ? Infinity : slot - tape.createdSlot;
      const sellRatio = tape.cumBuySol > 0 ? tape.cumSellSol / tape.cumBuySol : Infinity;
      if (realSol < MAIN_CROSS_SOL || realSol > MAIN_MAX_RESERVE_SOL || age > MAIN_MAX_AGE_SLOTS + 150 || sellRatio > MAIN_MAX_SELL_RATIO || tape.creatorSold) {
        mainEligible.delete(mint);
      }
    }

    // ---- periodic cleanup of stale tape stats -----------------------------
    if (batchCount % PRUNE_EVERY_BATCHES === 0) {
      for (const [mint, tape] of tapes) {
        if (!state.positions.has(mint) && slot - tape.lastTradeSlot > STALE_IDLE_SLOTS) {
          tapes.delete(mint);
          mainEligible.delete(mint);
        }
      }
    }

    const pendingMints = new Set<string>();
    for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);

    // ---- exits -------------------------------------------------------------
    const positionMints = [...state.positions.keys()].sort();
    for (const mint of positionMints) {
      if (orders.length >= orderCap) break;
      if (pendingMints.has(mint)) continue;
      const position = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (position === undefined || curve === undefined || curve.complete) continue;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (!(price > 0) || position.cost_lamports <= 0n) continue;
      let info = holdings.get(mint);
      if (info === undefined) {
        info = { entrySlot: slot, peakPrice: price };
        holdings.set(mint, info);
      }
      if (price > info.peakPrice) info.peakPrice = price;
      const tokens = Number(position.token_amount);
      const cost = Number(position.cost_lamports);
      const gain = (tokens * price) / cost - 1;
      const peakGain = (tokens * info.peakPrice) / cost - 1;
      const heldSlots = slot - info.entrySlot;
      const tape = tapes.get(mint);
      const idleSlots = tape === undefined ? Infinity : slot - tape.lastTradeSlot;

      const shouldExit =
        gain >= TAKE_PROFIT ||
        gain <= STOP_LOSS ||
        (peakGain >= TRAIL_ARM_GAIN && price <= info.peakPrice * (1 - TRAIL_DROP)) ||
        heldSlots >= MAX_HOLD_SLOTS ||
        (heldSlots >= STAGNANT_SLOTS && gain < STAGNANT_MAX_GAIN) ||
        (heldSlots >= DEAD_MIN_AGE_SLOTS && idleSlots >= DEAD_IDLE_SLOTS && gain < DEAD_MAX_GAIN);
      if (shouldExit) {
        orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: EXIT_SLIPPAGE_BPS });
      }
    }

    // ---- equity guard -------------------------------------------------------
    let equitySol = lamportsToSol(state.cash);
    for (const [mint, position] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      equitySol += (Number(position.token_amount) * price) / SOL;
    }

    // ---- entry candidates ---------------------------------------------------
    const committed = state.committedPositionCount();
    const distinct = filledBuys.size;
    const lateMode = elapsed > LATE_AFTER_SLOTS && distinct < LATE_DISTINCT_BELOW;
    const earlyTicketCap = EARLY_MAX_TICKETS + (lateMode ? EARLY_LATE_EXTRA_TICKETS : 0);
    const candidates: Candidate[] = [];

    if (equitySol >= EQUITY_STOP_MAIN_SOL) {
      const desired = equitySol < EQUITY_HALVE_SOL ? MAIN_TICKET_SOL / 2 : MAIN_TICKET_SOL;
      for (const mint of mainEligible) {
        const tape = tapes.get(mint);
        const curve = state.curves.get(mint);
        if (tape === undefined || curve === undefined) continue;
        const realSol = lamportsToSol(curve.real_quote_reserves);
        const score = Math.min(momentum(tape, slot), 1) * Math.min(dominance(tape, slot), 5) * Math.min(realSol, 60);
        candidates.push({ mint, sleeve: 'main', score, desiredSol: desired, minSol: MAIN_MIN_TICKET_SOL });
      }
    }

    if (committed <= EARLY_MAX_COMMITTED && earlyTicketsSent < earlyTicketCap && distinct < EARLY_MAX_DISTINCT) {
      const minReserve = lateMode ? LATE_MIN_RESERVE_SOL : EARLY_MIN_RESERVE_SOL;
      const minTrades = lateMode ? LATE_MIN_TRADES : EARLY_MIN_TRADES;
      const minMomentum = lateMode ? LATE_MIN_MOMENTUM : EARLY_MIN_MOMENTUM;
      const minDominance = lateMode ? LATE_MIN_DOMINANCE : EARLY_MIN_DOMINANCE;
      const minFlow = lateMode ? LATE_MIN_BUY_FLOW_SOL : EARLY_MIN_BUY_FLOW_SOL;
      for (const mint of touched) {
        if (mainEligible.has(mint)) continue;
        const tape = tapes.get(mint);
        const curve = state.curves.get(mint);
        if (tape === undefined || curve === undefined || curve.complete) continue;
        if (tape.createdSlot === null || slot - tape.createdSlot > EARLY_MAX_AGE_SLOTS) continue;
        const realSol = lamportsToSol(curve.real_quote_reserves);
        if (realSol < minReserve || realSol > EARLY_MAX_RESERVE_SOL) continue;
        if (tape.trades < minTrades) continue;
        if (!(tape.firstPrice > 0) || !(tape.lastPrice > 0)) continue;
        if (tape.lastPrice > EARLY_MAX_FIRST_MULTIPLE * tape.firstPrice) continue;
        if (tape.lastPrice < EARLY_MIN_PEAK_FRACTION * tape.peakPrice) continue;
        const mom = momentum(tape, slot);
        if (mom < minMomentum) continue;
        const dom = dominance(tape, slot);
        if (dom < minDominance) continue;
        if (recentFlow(tape, slot).buySol < minFlow) continue;
        const score = Math.min(mom, 1.5) * Math.min(dom, 6);
        candidates.push({ mint, sleeve: 'early', score, desiredSol: EARLY_TICKET_SOL, minSol: EARLY_MIN_TICKET_SOL });
      }
    }

    // Main sleeve first, then by score; mint string breaks ties.
    candidates.sort((a, b) => {
      if (a.sleeve !== b.sleeve) return a.sleeve === 'main' ? -1 : 1;
      if (a.score !== b.score) return b.score - a.score;
      return a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0;
    });

    // ---- place entries under every guard ------------------------------------
    let plannedEntries = 0;
    let plannedSpend = 0n;
    for (const candidate of candidates) {
      if (plannedEntries >= MAX_ENTRIES_PER_BATCH) break;
      if (orders.length >= orderCap) break;
      const { mint } = candidate;
      if (filledBuys.has(mint) || state.positions.has(mint) || pendingMints.has(mint)) continue;
      if (committed + plannedEntries >= state.hello.caps.max_open_positions) break;
      if (candidate.sleeve === 'early') {
        if (earlyTicketsSent >= earlyTicketCap) continue;
        if (distinct + plannedEntries >= EARLY_MAX_DISTINCT) continue;
        // Never let quota tickets fill the book ahead of the main sleeve.
        if (committed + plannedEntries >= EARLY_MAX_COMMITTED + 1) continue;
      }
      const attempt = attempts.get(mint);
      if (attempt !== undefined && (attempt.count >= MAX_ATTEMPTS_PER_MINT || slot - attempt.lastSlot < ATTEMPT_GAP_SLOTS)) continue;

      const capLamports = (state.maxBuyLamports(mint) * BigInt(Math.round(CAP_FRACTION * 100))) / 100n;
      if (capLamports <= 0n) continue;
      let ticket = solToLamports(candidate.desiredSol);
      if (ticket > capLamports) ticket = capLamports;
      const available = state.freeCashLamports() - plannedSpend - txFee * BigInt(orders.length + 1);
      if (ticket > available) ticket = available;
      if (ticket < solToLamports(candidate.minSol)) continue;

      orders.push({ side: 'buy', mint, quote_lamports: ticket, max_slippage_bps: ENTRY_SLIPPAGE_BPS });
      plannedEntries++;
      plannedSpend += ticket;
      attempts.set(mint, { count: (attempt?.count ?? 0) + 1, lastSlot: slot });
      if (candidate.sleeve === 'early') {
        earlyTicketsSent++;
        earlyPending.add(mint);
      }
    }

    return orders;
  },
});
