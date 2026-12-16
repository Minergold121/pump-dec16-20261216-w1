// Broad Tape Runner — pumpfun-replay/v2 paper bot, 6h forward window.
//
// Entries demand broad participation: sixteen or more distinct buyers, a
// recent tape where buy SOL is at least 2.6x sell SOL with a solid median
// ticket, price already up from launch but not vertical, and prints still
// near the high and rising. Positions are a fraction of a SOL, capped by
// the harness reserve rule. The exit side is deliberately patient —
// memecoin runners whipsaw hard, so the stop is wide, the trailing stop
// only arms after a real push and allows a deep giveback, a third is
// banked into strength, and only a flipped tape, true staleness, or a
// long maximum hold forces an early exit. Micro-probes on liquid rising
// curves keep the 20-distinct-coin guardrail on pace if selective entries
// are scarce. Deterministic: no clock, no randomness, no network.

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const WINDOW_SLOTS = 54_000;

const AGE_MIN = 35;
const AGE_MAX = 11_000;
const RESERVE_MIN = 6;
const RESERVE_MAX = 68;
const TRADES_MIN = 26;
const BUYERS_MIN = 16;
const TAPE_N = 42;
const TAPE_BUY_MIN = 2.6;
const RATIO_MIN = 2.6;
const SHARE_MIN = 0.6;
const MED_BUY_MIN = 0.038;
const RUN_MIN = 1.16;
const RUN_MAX = 3.8;
const NEAR_PEAK_MIN = 0.94;
const RISE_MIN = 1.06;

const SIZE_BASE = 0.28;
const SIZE_MAX = 0.4;
const SIZE_MIN = 0.035;
const PROBE_SIZE = 0.027;
const TAKE_ALL = 0.95;
const BANK_AT = 0.38;
const BANK_PART = 0.34;
const TRAIL_ARM = 0.3;
const TRAIL_BACK = 0.26;
const STOP = -0.28;
const STALE_SLOTS = 3_600;
const STALE_GAIN = 0.07;
const HOLD_MAX = 6_000;
const PROBE_TAKE = 0.08;
const PROBE_STOP = -0.09;
const PROBE_HOLD = 460;
const BUY_SLIP = 1_100;
const SELL_SLIP = 1_400;

interface Print {
  buy: boolean;
  sol: number;
}

interface Tracked {
  firstPx: number;
  peakPx: number;
  lastPx: number;
  buyers: Set<string>;
  prints: Print[];
  pxPath: number[];
}

interface HeldMeta {
  since: number;
  peakGain: number;
  banked: boolean;
  probe: boolean;
}

const tracked = new Map<string, Tracked>();
const heldMeta = new Map<string, HeldMeta>();
const touched = new Set<string>();
const finished = new Set<string>();
const attempts = new Map<string, number>();
const probeMarks = new Set<string>();
let windowStart: number | null = null;

const spot = (q: bigint, t: bigint): number => (t === 0n ? 0 : Number(q) / Number(t));

function medianOf(xs: number[]): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function tapeStats(t: Tracked) {
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let sells = 0;
  const tickets: number[] = [];
  for (const p of t.prints.slice(-TAPE_N)) {
    if (p.buy) {
      buySol += p.sol;
      buys += 1;
      tickets.push(p.sol);
    } else {
      sellSol += p.sol;
      sells += 1;
    }
  }
  return { buySol, sellSol, buys, sells, medTicket: medianOf(tickets) };
}

function gainNow(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve || curve.virtual_token_reserves === 0n) return null;
  const tokens = Number(pos.token_amount);
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  const proceeds = ((vq * tokens) / (vt + tokens)) * 0.9875 / LAMPORTS;
  const cost = Number(pos.cost_lamports) / LAMPORTS;
  return cost > 0 ? proceeds / cost - 1 : null;
}

function absorb(batch: Batch): Set<string> {
  const active = new Set<string>();
  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      const px = spot(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
      tracked.set(ev.mint, {
        firstPx: px,
        peakPx: px,
        lastPx: px,
        buyers: new Set<string>(),
        prints: [],
        pxPath: px > 0 ? [px] : [],
      });
    } else if (ev.event === 'TradeEvent') {
      active.add(ev.mint);
      const px = spot(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
      let t = tracked.get(ev.mint);
      if (!t) {
        t = { firstPx: px, peakPx: px, lastPx: px, buyers: new Set<string>(), prints: [], pxPath: [] };
        tracked.set(ev.mint, t);
      }
      if (px > 0) {
        if (t.firstPx <= 0) t.firstPx = px;
        t.lastPx = px;
        t.peakPx = Math.max(t.peakPx, px);
        t.pxPath.push(px);
        if (t.pxPath.length > 140) t.pxPath.splice(0, t.pxPath.length - 140);
      }
      if (ev.is_buy) t.buyers.add(ev.user);
      t.prints.push({ buy: ev.is_buy, sol: Number(BigInt(ev.quote_amount)) / LAMPORTS });
      if (t.prints.length > 180) t.prints.splice(0, t.prints.length - 180);
    }
  }
  for (const fill of batch.fills) {
    if (fill.status === 'filled' && fill.side === 'buy') {
      touched.add(fill.mint);
      if (!heldMeta.has(fill.mint)) {
        heldMeta.set(fill.mint, {
          since: fill.slot,
          peakGain: 0,
          banked: false,
          probe: probeMarks.has(fill.mint),
        });
      }
      probeMarks.delete(fill.mint);
    }
  }
  return active;
}

function pendingOf(state: BotState, side: 'buy' | 'sell'): Set<string> {
  const out = new Set<string>();
  for (const p of state.pending.values()) if (p.order.side === side) out.add(p.order.mint);
  return out;
}

function buildExits(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const selling = pendingOf(state, 'sell');
  for (const [mint, pos] of state.positions) {
    if (selling.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const meta = heldMeta.get(mint) ?? { since: batch.slot, peakGain: 0, banked: false, probe: false };
    heldMeta.set(mint, meta);
    const gain = gainNow(state, mint);
    if (gain === null) continue;
    meta.peakGain = Math.max(meta.peakGain, gain);
    const age = batch.slot - meta.since;
    const t = tracked.get(mint);
    const tape = t ? tapeStats(t) : null;
    const flipped = tape !== null && age > 150 && tape.sellSol > 2.3 * tape.buySol + 0.2 && gain < 0.05;

    let fraction = 0;
    if (meta.probe) {
      if (gain >= PROBE_TAKE || gain <= PROBE_STOP || age >= PROBE_HOLD || flipped) fraction = 1;
    } else if (gain >= TAKE_ALL || gain <= STOP || flipped) {
      fraction = 1;
    } else if (meta.peakGain >= TRAIL_ARM && gain <= meta.peakGain - TRAIL_BACK) {
      fraction = 1;
    } else if (age >= HOLD_MAX) {
      fraction = 1;
    } else if (age >= STALE_SLOTS && gain < STALE_GAIN) {
      fraction = 1;
    } else if (!meta.banked && gain >= BANK_AT) {
      fraction = BANK_PART;
      meta.banked = true;
    }
    if (fraction <= 0) continue;
    const amount =
      fraction >= 1 ? pos.token_amount : (pos.token_amount * BigInt(Math.round(fraction * 100))) / 100n;
    if (amount <= 0n) continue;
    if (fraction >= 1) finished.add(mint);
    orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: SELL_SLIP });
  }
  for (const mint of [...heldMeta.keys()]) {
    if (!state.positions.has(mint) && !selling.has(mint)) heldMeta.delete(mint);
  }
  return orders;
}

function climbRatio(t: Tracked): number {
  if (t.pxPath.length < 6) return 1;
  const ref = t.pxPath[Math.max(0, t.pxPath.length - 17)];
  return ref > 0 ? t.lastPx / ref : 1;
}

interface Setup {
  mint: string;
  score: number;
  size: number;
  probe: boolean;
}

function scanSetups(state: BotState, batch: Batch, active: Set<string>, progress: number): Setup[] {
  const buying = pendingOf(state, 'buy');
  const setups: Setup[] = [];
  const pace = Math.floor(24 * Math.min(1, progress / 0.8));
  const probesNeeded = progress > 0.12 && touched.size + buying.size < pace;

  for (const mint of active) {
    if (state.positions.has(mint) || buying.has(mint) || finished.has(mint)) continue;
    if ((attempts.get(mint) ?? 0) >= 2) continue;
    const curve = state.curves.get(mint);
    const t = tracked.get(mint);
    if (!curve || !t || curve.complete || t.lastPx <= 0 || t.firstPx <= 0) continue;
    const reserve = Number(curve.real_quote_reserves) / LAMPORTS;
    const cap = Number(state.maxBuyLamports(mint)) / LAMPORTS;
    if (cap < SIZE_MIN) continue;
    const tape = tapeStats(t);
    const run = t.lastPx / t.firstPx;
    const nearPeak = t.peakPx > 0 ? t.lastPx / t.peakPx : 0;
    const age = curve.created_slot === null ? null : batch.slot - curve.created_slot;

    const qualifies =
      age !== null &&
      age >= AGE_MIN &&
      age <= AGE_MAX &&
      reserve >= RESERVE_MIN &&
      reserve <= RESERVE_MAX &&
      curve.trades >= TRADES_MIN &&
      t.buyers.size >= BUYERS_MIN &&
      tape.buySol >= TAPE_BUY_MIN &&
      tape.buySol >= RATIO_MIN * (tape.sellSol + 0.05) &&
      tape.buys / Math.max(1, tape.buys + tape.sells) >= SHARE_MIN &&
      tape.medTicket >= MED_BUY_MIN &&
      run >= RUN_MIN &&
      run <= RUN_MAX &&
      nearPeak >= NEAR_PEAK_MIN &&
      climbRatio(t) >= RISE_MIN;

    if (qualifies) {
      const score =
        Math.log1p(tape.buySol) +
        Math.min(1.6, tape.buySol / (tape.sellSol + 0.1)) * 0.45 +
        Math.min(1, t.buyers.size / 45) * 0.55 +
        Math.min(1, run - 1) * 0.35;
      const size = Math.min(SIZE_MAX, SIZE_BASE * (0.78 + score * 0.16), cap * 0.92);
      if (size >= SIZE_MIN) setups.push({ mint, score, size, probe: false });
      continue;
    }

    if (
      probesNeeded &&
      !touched.has(mint) &&
      reserve >= 5 &&
      reserve <= RESERVE_MAX &&
      curve.trades >= 16 &&
      t.buyers.size >= 9 &&
      tape.buySol >= tape.sellSol &&
      nearPeak >= 0.9 &&
      run >= 1.0 &&
      run <= 3.0
    ) {
      const size = Math.min(PROBE_SIZE, cap * 0.92);
      if (size >= 0.016) setups.push({ mint, score: -1 + Math.log1p(tape.buySol) * 0.1, size, probe: true });
    }
  }
  setups.sort((a, b) => b.score - a.score);
  return setups;
}

await runBot({
  onBatch(state, batch) {
    if (windowStart === null) windowStart = batch.slot;
    const progress = Math.min(1, Math.max(0, (batch.slot - windowStart) / WINDOW_SLOTS));
    const active = absorb(batch);
    const orders = buildExits(state, batch);

    if (progress < 0.96) {
      const free = state.hello.caps.max_open_positions - state.committedPositionCount();
      const wanted = Math.min(2, free);
      let budget = Math.max(0, Number(state.freeCashLamports()) / LAMPORTS - 0.5);
      let placed = 0;
      for (const setup of scanSetups(state, batch, active, progress)) {
        if (placed >= wanted) break;
        if (setup.size > budget) continue;
        budget -= setup.size;
        placed += 1;
        attempts.set(setup.mint, (attempts.get(setup.mint) ?? 0) + 1);
        if (setup.probe) probeMarks.add(setup.mint);
        orders.push({
          side: 'buy',
          mint: setup.mint,
          quote_lamports: BigInt(Math.round(setup.size * LAMPORTS)),
          max_slippage_bps: BUY_SLIP,
        });
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
