// Dec-15 paper sprint bot for the pumpfun-replay harness.
//
// Wire protocol (hello / batch / orders, slot-stamped) lives in
// vendor/makefun-bot.ts; this file is only the decision logic. The bot is
// fully deterministic: it reads no clock, no randomness and no environment,
// and every price test is a bigint cross-multiplication, so the harness's
// two executions emit byte-identical orders.
//
// Two sleeves share the five position slots:
//  - rider: the only sleeve with real size (0.15 SOL). It buys only coins
//    that have already proved themselves -- deep real reserve, price well
//    above the creation price, a burst of distinct buyers with net inflow
//    in the last 30 slots, price still near that burst's high. A creator
//    sell, or any single sell of 3 SOL or more, taints a coin forever:
//    never enter, exit at once if held.
//  - probe: 0.012 SOL round trips on a schedule over the 6h clock, purely
//    to clear the 20-coin guardrail with margin (target 22 filled). Each
//    due probe takes the deepest recently-traded untainted curve.
//
// Exits are queued before entries so the per-batch order cap can never
// truncate a sell behind fresh buys. Exit marks are spot value
// (virtual_quote * tokens / virtual_token) versus actual cost; spot
// overstates sell proceeds after curve fees and impact, so take-profit
// fires slightly early by design. The README says so plainly.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// Rider constants: Dec-14 precedent (take-profit +25%, stop neighborhood
// -8%/-10%/-12%), retuned on this kit's dev window (SCAN.md in the work
// dir): at a 50 SOL reserve floor no rider ever filled here (40 SOL also
// none); 20 SOL fills and 15/25 SOL neighbors stay dev-positive in the
// final combination, so 20 is a plateau, not a spike. The other entry
// gates (price multiple, buyers, net inflow, near-high) were not binding
// on this window and keep their Dec-14 values.
const RESERVE_FLOOR = 20n * LAMPORTS_PER_SOL;
const PRICE_MULT_NUM = 3n; // spot >= 3/2 x creation price
const PRICE_MULT_DEN = 2n;
const BURST_WINDOW = 30; // slots
const BURST_BUYERS = 8;
const BURST_NET_IN = 2n * LAMPORTS_PER_SOL;
const NEAR_HIGH_PCT = 95n;
const RIDER_LAMPORTS = 150_000_000n; // 0.15 SOL
const RIDER_TAKE_PCT = 125n;
const RIDER_CUT_PCT = 92n; // -8% (Dec-14 scan: -8% dev-positive too)
const RIDER_HOLD_SLOTS = 1500;
const RIDER_LAST_ENTRY = 52500; // no fresh rider near the window's end

const PROBE_LAMPORTS = 12_000_000n; // 0.012 SOL, above the 0.01 floor
const PROBE_GOAL = 22; // guardrail is 20; fewer probes, less fee bleed
const PROBE_WARMUP = 2000;
const PROBE_EVERY = 700;
const PROBE_TAKE_PCT = 110n;
const PROBE_CUT_PCT = 95n; // probes are guardrail filler: cut bleed at -5%
const PROBE_HOLD_SLOTS = 1800;
const PROBE_FRESH = 1500; // candidate traded within this many slots
const PROBE_FRESH_LATE = 4000; // relaxed late so the guardrail cannot starve
const PROBE_RESERVE_SLOT_UNTIL = 40000; // probes keep slot 5 free before this

const TAINT_SELL = 3n * LAMPORTS_PER_SOL;
const TRACK_FROM = 5n * LAMPORTS_PER_SOL; // only record bursts above this
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 2000;
const BUY_COOLDOWN_REJECTED = 25;
const BUY_COOLDOWN_FAILED = 120;
const SELL_COOLDOWN = 60; // failed/rejected sell: wait, do not pay tx fees per batch

interface Print {
  slot: number;
  user: string;
  buy: boolean;
  quote: bigint;
  vq: bigint;
  vt: bigint;
}

interface CoinMemory {
  creator: string | null;
  birthVq: bigint; // 0n when the create was never seen
  birthVt: bigint;
  tainted: boolean;
  lastTrade: number;
  prints: Print[];
}

interface PositionMeta {
  sleeve: 'rider' | 'probe';
  since: number;
}

const memory = new Map<string, CoinMemory>();
const meta = new Map<string, PositionMeta>();
const riderFilled = new Set<string>();
const probeFilled = new Set<string>();
const buyCooldown = new Map<string, number>();
const sellCooldown = new Map<string, number>();
let firstSlot = -1;
let nextId = 0;

function remember(mint: string): CoinMemory {
  let m = memory.get(mint);
  if (m === undefined) {
    m = { creator: null, birthVq: 0n, birthVt: 0n, tainted: false, lastTrade: -1, prints: [] };
    memory.set(mint, m);
  }
  return m;
}

// Fold one batch of events into coin memory; return mints that traded.
function absorb(batch: Batch): string[] {
  const traded: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const m = remember(e.mint);
      m.creator = e.creator;
      m.birthVq = BigInt(e.virtual_quote_reserves);
      m.birthVt = BigInt(e.virtual_token_reserves);
    } else if (e.event === 'TradeEvent') {
      const m = remember(e.mint);
      if (m.creator === null) m.creator = e.creator;
      m.lastTrade = e.slot;
      const quote = BigInt(e.quote_amount);
      if (!e.is_buy && (e.user === m.creator || quote >= TAINT_SELL)) m.tainted = true;
      if (BigInt(e.real_quote_reserves) >= TRACK_FROM || m.prints.length > 0) {
        m.prints.push({
          slot: e.slot,
          user: e.user,
          buy: e.is_buy,
          quote,
          vq: BigInt(e.virtual_quote_reserves),
          vt: BigInt(e.virtual_token_reserves),
        });
        while (m.prints.length > 0 && m.prints[0].slot < e.slot - BURST_WINDOW) m.prints.shift();
      }
      if (!seen.has(e.mint)) {
        seen.add(e.mint);
        traded.push(e.mint);
      }
    }
  }
  return traded;
}

// Update sleeve bookkeeping from fills and back off after refusals.
function learn(batch: Batch): void {
  for (const f of batch.fills) {
    const tag = f.client_id.slice(0, 2);
    if (f.status === 'filled' && f.side === 'buy' && (tag === 'r-' || tag === 'p-')) {
      const sleeve = tag === 'r-' ? 'rider' : 'probe';
      if (sleeve === 'rider') riderFilled.add(f.mint);
      else probeFilled.add(f.mint);
      const prev = meta.get(f.mint);
      if (prev === undefined || sleeve === 'rider') {
        meta.set(f.mint, { sleeve, since: prev?.since ?? f.decided_slot });
      }
    } else if (f.status !== 'filled' && f.side === 'buy') {
      const wait = f.status === 'failed' ? BUY_COOLDOWN_FAILED : BUY_COOLDOWN_REJECTED;
      buyCooldown.set(f.mint, batch.slot + wait);
    } else if (f.status === 'filled' && f.side === 'sell') {
      meta.delete(f.mint);
    } else if (f.status !== 'filled' && f.side === 'sell') {
      sellCooldown.set(f.mint, batch.slot + SELL_COOLDOWN);
    }
  }
}

interface Pending {
  buys: Set<string>;
  sells: Set<string>;
  probeBuys: number;
}

function pendingOf(state: BotState): Pending {
  const buys = new Set<string>();
  const sells = new Set<string>();
  let probeBuys = 0;
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') {
      buys.add(p.order.mint);
      if (p.order.client_id.startsWith('p-')) probeBuys += 1;
    } else {
      sells.add(p.order.mint);
    }
  }
  return { buys, sells, probeBuys };
}

// Does this mint pass every rider entry test at the current batch?
function riderReady(state: BotState, mint: string): boolean {
  const m = memory.get(mint);
  const curve = state.curves.get(mint);
  if (m === undefined || curve === undefined || curve.complete || m.tainted) return false;
  if (m.birthVq === 0n || m.birthVt === 0n) return false; // no creation baseline
  if (curve.real_quote_reserves < RESERVE_FLOOR) return false;
  const vq = curve.virtual_quote_reserves;
  const vt = curve.virtual_token_reserves;
  if (vt === 0n) return false;
  // vq/vt >= (3/2) * birthVq/birthVt, cross-multiplied
  if (vq * m.birthVt * PRICE_MULT_DEN < vt * m.birthVq * PRICE_MULT_NUM) return false;
  const buyers = new Set<string>();
  let net = 0n;
  let hiVq = 0n;
  let hiVt = 1n;
  for (const t of m.prints) {
    if (t.slot < state.slot - BURST_WINDOW) continue;
    if (t.buy) {
      buyers.add(t.user);
      net += t.quote;
    } else {
      net -= t.quote;
    }
    if (t.vt > 0n && t.vq * hiVt > hiVq * t.vt) {
      hiVq = t.vq;
      hiVt = t.vt;
    }
  }
  if (buyers.size < BURST_BUYERS || net < BURST_NET_IN) return false;
  // still within 5% of the burst high: vq/vt >= 95% * hiVq/hiVt
  if (hiVq > 0n && vq * hiVt * 100n < hiVq * vt * NEAR_HIGH_PCT) return false;
  return true;
}

function decide(state: BotState, batch: Batch): OrderInput[] {
  if (firstSlot < 0) firstSlot = batch.slot;
  const elapsed = batch.slot - firstSlot;
  learn(batch);
  const traded = absorb(batch);
  const pend = pendingOf(state);
  const orders: OrderInput[] = [];
  const txFee = state.txFeeLamports();
  let committed = state.committedPositionCount();
  let free = state.freeCashLamports();
  const cap = state.hello.caps.max_orders_per_batch;

  // 1) Exits first: taint, take-profit, cut, timeout -- never truncated
  //    behind entries by the per-batch cap.
  for (const [mint, pos] of state.positions) {
    if (orders.length >= cap) break;
    if (pend.sells.has(mint) || pend.buys.has(mint)) continue;
    const tainted = memory.get(mint)?.tainted === true;
    // A taint exit is urgent (creator dumping): it ignores the sell
    // cooldown that otherwise stops failed sells paying tx fees per batch.
    if (!tainted && (sellCooldown.get(mint) ?? -1) > batch.slot) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete || curve.virtual_token_reserves === 0n) continue;
    const info = meta.get(mint) ?? { sleeve: 'probe' as const, since: batch.slot };
    const spot = (curve.virtual_quote_reserves * pos.token_amount) / curve.virtual_token_reserves;
    const take = info.sleeve === 'rider' ? RIDER_TAKE_PCT : PROBE_TAKE_PCT;
    const cut = info.sleeve === 'rider' ? RIDER_CUT_PCT : PROBE_CUT_PCT;
    const holdLimit = info.sleeve === 'rider' ? RIDER_HOLD_SLOTS : PROBE_HOLD_SLOTS;
    const hitTake = spot * 100n >= pos.cost_lamports * take;
    const hitCut = spot * 100n <= pos.cost_lamports * cut;
    const timedOut = batch.slot - info.since >= holdLimit;
    if (!tainted && !hitTake && !hitCut && !timedOut) continue;
    nextId += 1;
    orders.push({
      side: 'sell',
      mint,
      token_amount: pos.token_amount,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
      client_id: `x-${nextId}`,
    });
    pend.sells.add(mint);
  }

  // 2) Rider entries on coins that traded this batch (a held probe coin
  //    that now qualifies can be topped up into a rider position).
  if (elapsed <= RIDER_LAST_ENTRY) {
    for (const mint of traded) {
      if (orders.length >= cap) break;
      if (riderFilled.has(mint) || pend.buys.has(mint) || pend.sells.has(mint)) continue;
      if ((buyCooldown.get(mint) ?? -1) > batch.slot) continue;
      const alreadyHeld = state.positions.has(mint);
      if (!alreadyHeld && committed >= state.hello.caps.max_open_positions) continue;
      if (state.maxBuyLamports(mint) < RIDER_LAMPORTS) continue;
      if (free < RIDER_LAMPORTS + txFee) continue;
      if (!riderReady(state, mint)) continue;
      nextId += 1;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: RIDER_LAMPORTS,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
        client_id: `r-${nextId}`,
      });
      pend.buys.add(mint);
      if (!alreadyHeld) committed += 1;
      free -= RIDER_LAMPORTS + txFee;
    }
  }

  // 3) Probe entries on schedule: deepest fresh untainted curve wins.
  const due =
    elapsed < PROBE_WARMUP
      ? 0
      : Math.min(PROBE_GOAL, 1 + Math.floor((elapsed - PROBE_WARMUP) / PROBE_EVERY));
  const probeCount = probeFilled.size + pend.probeBuys;
  const slotCap =
    elapsed < PROBE_RESERVE_SLOT_UNTIL
      ? state.hello.caps.max_open_positions - 1
      : state.hello.caps.max_open_positions;
  const freshLimit = elapsed < PROBE_RESERVE_SLOT_UNTIL ? PROBE_FRESH : PROBE_FRESH_LATE;
  if (
    orders.length < cap &&
    probeCount < due &&
    pend.probeBuys < 3 &&
    committed < slotCap &&
    free >= PROBE_LAMPORTS + txFee
  ) {
    let best: string | null = null;
    let bestReserve = 0n;
    for (const [mint, m] of memory) {
      if (m.tainted || probeFilled.has(mint) || riderFilled.has(mint)) continue;
      if (pend.buys.has(mint) || state.positions.has(mint)) continue;
      if (batch.slot - m.lastTrade > freshLimit) continue;
      if ((buyCooldown.get(mint) ?? -1) > batch.slot) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (curve.real_quote_reserves <= bestReserve) continue;
      if (state.maxBuyLamports(mint) < PROBE_LAMPORTS) continue;
      best = mint;
      bestReserve = curve.real_quote_reserves;
    }
    if (best !== null) {
      nextId += 1;
      orders.push({
        side: 'buy',
        mint: best,
        quote_lamports: PROBE_LAMPORTS,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
        client_id: `p-${nextId}`,
      });
    }
  }

  return orders.slice(0, cap);
}

await runBot({
  onBatch: (state, batch) => decide(state, batch),
});
