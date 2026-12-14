// Launch-burst tier bot for pumpfun-replay/v2 (hello / batch / orders / slot).
//
// Idea, from measuring the dev window's coin trajectories: most momentum
// chasing loses to fees, but a coin that reaches roughly 20 SOL of real
// reserve within its first ~30 slots, with broad buying (many distinct
// buyers, no single whale print), keeps running often enough to pay for
// many small probes. So the bot tiers its entries:
//
//   B (the only big tier): age <= 30 slots, real reserve 20..44 SOL,
//      >= 8 distinct buyers in the last 300 slots, largest buy < 5 SOL.
//      Probe 0.20 SOL, one add of 1.5x probe if it runs +20%.
//      Exit: stop -9%, take profit +120%, trailing stop armed at +25%
//      peak giving back 20% of (1 + peak).
//   A: real reserve 35..45.5 SOL (near completion), 0.011 SOL probe.
//   C: aged 400..2000 slots, real reserve 18..23.4 SOL, buy share >= 65%,
//      0.011 SOL probe.
//   F: pace filler, real reserve 3..25 SOL, buy share >= 60%, >= 5 buyers,
//      0.011 SOL probe, taken only while round trips lag the pace needed
//      to clear the 20-coin guardrail inside a 6-hour window.
//   A/C/F exit fast: -6% stop, +18% take profit, or 700 slots held.
//
// One entry per coin ever, at most 5 open positions (one slot is reserved
// for a B entry), every buy capped at 0.9% of the coin's real reserve so
// it stays under the harness 1% order cap, slippage cap 2000 bps because
// a tighter cap rejects exactly the launch bursts that keep running.
// Fully deterministic: decisions depend only on batch contents and slot.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const SLIP_BPS = 2000;
const MAX_POSITIONS = 5;

interface TapePrint { slot: number; sol: number; user: string; isBuy: boolean }
interface CoinWatch {
  firstSlot: number;
  lastTradeSlot: number;
  tape: TapePrint[];
  statsSlot: number;
  buyers: number;
  maxBuy: number;
  buyShare: number;
}
interface Held {
  tier: string;
  entrySlot: number;
  peakRet: number;
  added: boolean;
  probeSol: number;
}

const watch = new Map<string, CoinWatch>();
const held = new Map<string, Held>();
const exited = new Set<string>();
const buySolByMint = new Map<string, number>();
const countedRoundTrip = new Set<string>();
let firstSlot = -1;
let roundTrips = 0;

function watchFor(mint: string, slot: number): CoinWatch {
  let w = watch.get(mint);
  if (!w) {
    w = { firstSlot: slot, lastTradeSlot: slot, tape: [], statsSlot: -999, buyers: 0, maxBuy: 0, buyShare: 0 };
    watch.set(mint, w);
  }
  return w;
}

// Refresh the 300-slot tape statistics at most every 10 slots per coin.
function refreshStats(w: CoinWatch, slot: number): void {
  if (slot - w.statsSlot < 10) return;
  w.statsSlot = slot;
  while (w.tape.length > 0 && slot - w.tape[0].slot > 300) w.tape.shift();
  const buyers = new Set<string>();
  let buyVol = 0;
  let sellVol = 0;
  let maxBuy = 0;
  for (const t of w.tape) {
    if (t.isBuy) {
      buyVol += t.sol;
      buyers.add(t.user);
      if (t.sol > maxBuy) maxBuy = t.sol;
    } else {
      sellVol += t.sol;
    }
  }
  w.buyers = buyers.size;
  w.maxBuy = maxBuy;
  w.buyShare = buyVol + sellVol > 0 ? buyVol / (buyVol + sellVol) : 0;
}

// Estimated SOL proceeds of selling `tokens` raw units into the curve now,
// after the ~1.25% curve fees. Constant-product on virtual reserves.
function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n || curve.virtual_token_reserves <= 0n) return 0;
  const vq = Number(curve.virtual_quote_reserves) / LAMPORTS;
  const vt = Number(curve.virtual_token_reserves);
  const tk = Number(tokens);
  return (vq * tk) / (vt + tk) * 0.9875;
}

function realReserveSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / LAMPORTS : 0;
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: OrderInput[] = [];

  // Fold this batch's fills into round-trip accounting.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      const sol = Number(BigInt(fill.quote_lamports)) / LAMPORTS;
      buySolByMint.set(fill.mint, (buySolByMint.get(fill.mint) ?? 0) + sol);
    } else if ((buySolByMint.get(fill.mint) ?? 0) >= 0.01 && !countedRoundTrip.has(fill.mint)) {
      countedRoundTrip.add(fill.mint);
      roundTrips += 1;
    }
  }

  // Record the tape and remember which mints traded in this batch; only
  // those can newly qualify for entry, which keeps each batch cheap.
  const tradedNow = new Set<string>();
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      watchFor(event.mint, slot).firstSlot = slot;
    } else if (event.event === 'TradeEvent') {
      const w = watchFor(event.mint, slot);
      w.lastTradeSlot = slot;
      w.tape.push({
        slot,
        sol: Number(BigInt(event.quote_amount)) / LAMPORTS,
        user: event.user,
        isBuy: event.is_buy,
      });
      if (w.tape.length > 500) w.tape.splice(0, w.tape.length - 400);
      tradedNow.add(event.mint);
    }
  }

  const pendingMints = new Set<string>();
  for (const pending of state.pending.values()) pendingMints.add(pending.order.mint);

  // Exits and the single B-tier add, over at most 5 held positions.
  for (const [mint, position] of state.positions) {
    const h = held.get(mint);
    if (!h) {
      held.set(mint, { tier: 'F', entrySlot: slot, peakRet: 0, added: true, probeSol: 0.011 });
      continue;
    }
    if (pendingMints.has(mint)) continue;
    const costSol = Number(position.cost_lamports) / LAMPORTS;
    if (costSol <= 0) continue;
    const ret = sellValueSol(state, mint, position.token_amount) / costSol - 1;
    if (ret > h.peakRet) h.peakRet = ret;
    const holdSlots = slot - h.entrySlot;
    const w = watch.get(mint);
    let sell = false;
    if (h.tier === 'B') {
      if (ret <= -0.09 || ret >= 1.2) sell = true;
      else if (h.peakRet >= 0.25 && ret <= h.peakRet - 0.2 * (1 + h.peakRet)) sell = true;
      else if (holdSlots > 9000) sell = true;
      else if (holdSlots > 1500 && ret < 0.05 && w && slot - w.lastTradeSlot > 400) sell = true;
    } else if (ret <= -0.06 || ret >= 0.18 || holdSlots > 700) {
      sell = true;
    }
    if (sell) {
      orders.push({ side: 'sell', mint, token_amount: position.token_amount, max_slippage_bps: SLIP_BPS });
      exited.add(mint);
      held.delete(mint);
      continue;
    }
    if (h.tier === 'B' && !h.added && ret >= 0.2) {
      const real = realReserveSol(state, mint);
      const freeCash = Number(state.freeCashLamports()) / LAMPORTS;
      const amt = Math.min(h.probeSol * 1.5, real * 0.009, freeCash * 0.2);
      if (amt >= 0.01) {
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: BigInt(Math.floor(amt * LAMPORTS)),
          max_slippage_bps: SLIP_BPS,
        });
        h.added = true;
      }
    }
  }

  // Entries. Committed = held + pending buys; non-B tiers may not take
  // the last slot, so a launch burst always has somewhere to go.
  let committed = state.committedPositionCount();
  const freeCashSol = Number(state.freeCashLamports()) / LAMPORTS;
  if (committed < MAX_POSITIONS && freeCashSol > 0.5) {
    const elapsed = slot - firstSlot;
    const desiredRoundTrips = Math.min(26, elapsed / 3500);
    const candidates: { score: number; mint: string; tier: string; probe: number }[] = [];
    for (const mint of tradedNow) {
      if (state.positions.has(mint) || pendingMints.has(mint) || exited.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const w = watch.get(mint);
      if (!w) continue;
      const created = curve.created_slot ?? w.firstSlot;
      const age = slot - created;
      const real = realReserveSol(state, mint);
      let tier = '';
      let probe = 0.011;
      if (real >= 35 && real <= 45.5) {
        tier = 'A';
      } else if (age <= 30 && real >= 20 && real <= 44) {
        refreshStats(w, slot);
        if (w.maxBuy >= 5 || w.buyers < 8) continue;
        tier = 'B';
        probe = 0.2;
      } else if (age >= 400 && age <= 2000 && real >= 18 && real <= 23.4) {
        refreshStats(w, slot);
        if (w.buyShare < 0.65) continue;
        tier = 'C';
      } else if (real >= 3 && real <= 25) {
        if (roundTrips + committed >= desiredRoundTrips) continue;
        refreshStats(w, slot);
        if (w.buyShare < 0.6 || w.buyers < 5) continue;
        tier = 'F';
      } else {
        continue;
      }
      const score = (tier === 'B' ? 30 : tier === 'A' ? 40 : tier === 'C' ? 20 : 1) + real / 100;
      candidates.push({ score, mint, tier, probe });
    }
    candidates.sort((a, b) => b.score - a.score);
    for (const cand of candidates) {
      if (committed >= MAX_POSITIONS) break;
      if (cand.tier !== 'B' && committed >= MAX_POSITIONS - 1) continue;
      const real = realReserveSol(state, cand.mint);
      const amt = Math.min(cand.probe, real * 0.009, freeCashSol * 0.15);
      if (amt < 0.01) continue;
      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: BigInt(Math.floor(amt * LAMPORTS)),
        max_slippage_bps: SLIP_BPS,
      });
      held.set(cand.mint, { tier: cand.tier, entrySlot: slot, peakRet: 0, added: false, probeSol: amt });
      committed += 1;
    }
  }

  return orders.slice(0, 16);
}

await runBot({ onBatch });
