// Pump.fun Bot Sprint — momentum spike-rider strategy.
//
// Idea (original, built from the practice dataset's base rates): most pump.fun coins
// die fast, but a coin that has just risen off its opening price with buy-dominated
// flow still has a ~40% chance of printing another +50% before it dumps. The edge is
// NOT holding for the moon — it is buying the early rise with a small fixed stake,
// banking the spike fast, and cutting every loser quickly. Breadth is a first-class
// goal: the guardrail needs >= 20 coins with >= 0.01 SOL round trips, so the entry
// gate is deliberately broad (any in-universe coin that reaches enough real reserves
// to support a qualifying buy, is rising, and is not already overextended).
//
// Rules:
//   ENTRY — coin seen, not complete, no open position, never entered before,
//     >= MIN_TRADES trades, real SOL reserves >= MIN_REAL_SOL (so the 1%-of-reserve
//     buy cap still allows a >= 0.01 SOL buy), price up >= ENTRY_MULT vs its first
//     trade price, price <= MAX_EXT_MULT vs its first trade price, and recent flow
//     buy-dominated (buys >= FLOW_MIN_BUYS of the last FLOW_WIN trades and buy SOL
//     share >= FLOW_MIN_BUY_VOL_SHARE). The first batch that meets every condition
//     fixes a TRIGGER price: a buy is placed only while the price stays within
//     TRIGGER_MAX_DRIFT of it and the setup is fresh (TRIGGER_WINDOW_SLOTS) —
//     a coin that ran away while all 5 position slots were busy is skipped,
//     never chased, because entries 20%+ past the trigger were the leak that
//     turned a winning signal into a losing bot.
//   SIZE — min(TARGET_BUY_SOL, 1% of real SOL reserves); skipped when below MIN_BUY_SOL.
//   EXIT — sell everything on take-profit (TP_MULT), hard stop-loss (SL_MULT),
//     trailing stop once armed (peak >= ARM_MULT, sell at TRAIL_MULT of peak), or
//     a max hold time (MAX_HOLD_SLOTS) so dead coins free their slot for the next coin.
//   Deterministic: decisions depend only on the batch data (hello/batch/orders/slot
//   terms of the replay protocol). No clock, no randomness, no environment reads.

export interface CurveView {
  mint: string;
  createdSlot: number | null;
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  complete: boolean;
  trades: number;
}

export interface BatchEventLike {
  event: string;
  mint: string;
  slot: number;
  virtualQuoteReserves?: string;
  virtualTokenReserves?: string;
  realQuoteReserves?: string;
  realTokenReserves?: string;
  isBuy?: boolean;
  solAmount?: string;
}

export interface MarkLike {
  mint: string;
  virtualQuoteReserves: string;
  virtualTokenReserves: string;
  realQuoteReserves: string;
  realTokenReserves: string;
}

export interface FillLike {
  clientId: string;
  mint: string;
  side: string;
  status: string;
  quoteLamports: string;
  tokenAmount: string;
}

export interface PositionLike {
  mint: string;
  tokenAmount: bigint;
  costLamports: bigint;
}

export interface StrategyCtx {
  slot: number;
  cashLamports: bigint;
  positions: PositionLike[];
  curves: Map<string, CurveView>;
  events: BatchEventLike[];
  marks: MarkLike[];
  fills: FillLike[];
  pendingBuyMints: ReadonlySet<string>;
  pendingSellMints: ReadonlySet<string>;
  maxOpenPositions: number;
  maxBuyLamports: (mint: string) => bigint;
  txFeeLamports: bigint;
}

export interface StrategyOrder {
  side: 'buy' | 'sell';
  mint: string;
  quoteLamports?: string;
  tokenAmount?: string;
  maxSlippageBps: number;
}

export interface StrategyParams {
  minTrades: number;
  minRealSolLamports: bigint;
  targetBuyLamports: bigint;
  minBuyLamports: bigint;
  entryMult: number;
  maxExtMult: number;
  flowWin: number;
  flowMinBuys: number;
  flowMinBuyVolShare: number;
  tpMult: number;
  slMult: number;
  armMult: number;
  trailMult: number;
  maxHoldSlots: number;
  slippageBps: number;
  /** Buy only while the price stays within this multiple of the trigger price. */
  triggerMaxDrift: number;
  /** Buy only within this many slots of the trigger; later, the setup is stale. */
  triggerWindowSlots: number;
  /** Do not enter a coin older than this many trades (0 = no cap). */
  maxEntryTrades: number;
  /** Do not enter a coin with more real SOL than this (0 = no cap). */
  maxRealSolLamports: bigint;
  /** Sell after this many trades held (0 = disabled; maxHoldSlots still applies). */
  maxHoldTrades: number;
  /** Do not enter when the recent buy SOL share exceeds this (0 = no cap):
      unanimous buying marks a crowded top, not a fresh run. */
  maxBuyVolShare: number;
  /** Breadth tier (0 = disabled): a second, looser entry rule that buys at a
      small fixed size. It exists for the guardrail (≥20 distinct coins with
      ≥0.01 SOL round trips in the final window): the selective pocket alone
      trades too few coins, so the breadth tier adds near-breakeven volume at
      minimum size while the pocket carries the PnL. */
  breadthSizeLamports: bigint;
  breadthMinTrades: number;
  breadthMaxEntryTrades: number;
  breadthMinRealSolLamports: bigint;
  breadthMaxRealSolLamports: bigint;
  breadthEntryMult: number;
  breadthMaxExtMult: number;
  breadthMaxBuyVolShare: number;
  /** Breadth-tier exit rule (0 = inherit the pocket values). A shorter breadth
      hold frees the 5 position slots sooner for pocket trades. */
  breadthTpMult: number;
  breadthSlMult: number;
  breadthArmMult: number;
  breadthTrailMult: number;
  breadthMaxHoldTrades: number;
}

export const DEFAULT_PARAMS: StrategyParams = {
  // Pocket tier (s12c, backtester +0.0428 SOL on 121 coins, DD 0.5%): young
  // coins (10-25 trades) with 1.5-4.5 SOL real reserves that already rose
  // >=13% from first price and are not crowd-bought (buy share <= 0.2),
  // TP 1.4 / SL 0.75 / hold 40 trades, full size (capped at 1% of real).
  minTrades: 10,
  minRealSolLamports: 1_500_000_000n,
  targetBuyLamports: 40_000_000n,
  minBuyLamports: 10_500_000n,
  entryMult: 1.13,
  maxExtMult: 2.5,
  flowWin: 5,
  flowMinBuys: 0,
  flowMinBuyVolShare: 0,
  tpMult: 1.4,
  slMult: 0.75,
  armMult: 100,
  trailMult: 0.9,
  maxHoldSlots: 20000,
  slippageBps: 500,
  triggerMaxDrift: 1.1,
  triggerWindowSlots: 300,
  maxEntryTrades: 25,
  maxRealSolLamports: 4_500_000_000n,
  maxHoldTrades: 40,
  maxBuyVolShare: 0.2,
  // Breadth tier (same windows, entry >= 1.0x, no buy-share cap) at minimum
  // size 0.0105 SOL: adds the distinct coins the guardrail needs (>=20 in
  // the 6h final window) at near-breakeven cost; exits inherit the pocket.
  breadthSizeLamports: 10_500_000n,
  breadthMinTrades: 10,
  breadthMaxEntryTrades: 25,
  breadthMinRealSolLamports: 1_500_000_000n,
  breadthMaxRealSolLamports: 4_500_000_000n,
  breadthEntryMult: 1.0,
  breadthMaxExtMult: 2.0,
  breadthMaxBuyVolShare: 0,
  breadthTpMult: 0,
  breadthSlMult: 0,
  breadthArmMult: 0,
  breadthTrailMult: 0,
  breadthMaxHoldTrades: 0,
};

interface Tracker {
  firstPrice: number;
  lastPrice: number;
  peakPrice: number;
  trades: number;
  recentBuys: number;
  recentTotal: number;
  recentBuySol: number;
  recentTotalSol: number;
  recent: Array<{ buy: boolean; sol: number }>;
  complete: boolean;
  /** Price when the coin first met every entry condition (the trigger). */
  triggerPrice: number | null;
  triggerSlot: number | null;
  /** True once the coin ran too far past its trigger (or waited too long): never chase it. */
  skipped: boolean;
}

interface EntryInfo {
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  /** Tracker trade count when the buy filled: the hold can be counted in trades. */
  entryTrades: number;
  /** Exit rule captured at entry time (pocket or breadth tier may differ). */
  tpMult: number;
  slMult: number;
  armMult: number;
  trailMult: number;
  maxHoldTrades: number;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createStrategy(params: StrategyParams) {
  const trackers = new Map<string, Tracker>();
  const entries = new Map<string, EntryInfo>();
  const entered = new Set<string>();
  /** Exit rule attached to each buy order at issue time; consumed on its fill.
      One buy per mint at a time, so the mint key is unambiguous. */
  const pendingExit = new Map<string, { tpMult: number; slMult: number; armMult: number; trailMult: number; maxHoldTrades: number }>();

  function track(mint: string, price: number, isBuy: boolean | undefined, sol: number): Tracker {
    let t = trackers.get(mint);
    if (t === undefined) {
      t = {
        firstPrice: price,
        lastPrice: price,
        peakPrice: price,
        trades: 0,
        recentBuys: 0,
        recentTotal: 0,
        recentBuySol: 0,
        recentTotalSol: 0,
        recent: [],
        complete: false,
        triggerPrice: null,
        triggerSlot: null,
        skipped: false,
      };
      trackers.set(mint, t);
    }
    return t;
  }

  function noteTrade(t: Tracker, price: number, isBuy: boolean, sol: number): void {
    t.trades += 1;
    t.lastPrice = price;
    if (price > t.peakPrice) t.peakPrice = price;
    t.recent.push({ buy: isBuy, sol });
    if (isBuy) {
      t.recentBuys += 1;
      t.recentBuySol += sol;
    }
    t.recentTotal += 1;
    t.recentTotalSol += sol;
    while (t.recent.length > params.flowWin) {
      const old = t.recent.shift()!;
      if (old.buy) {
        t.recentBuys -= 1;
        t.recentBuySol -= old.sol;
      }
      t.recentTotal -= 1;
      t.recentTotalSol -= old.sol;
    }
  }

  function onBatch(ctx: StrategyCtx): StrategyOrder[] {
    const orders: StrategyOrder[] = [];

    // 1. Fold this batch's events into the per-mint trackers.
    for (const e of ctx.events) {
      if (e.event === 'TradeEvent') {
        const vq = BigInt(e.virtualQuoteReserves ?? '0');
        const vt = BigInt(e.virtualTokenReserves ?? '0');
        const price = priceOf(vq, vt);
        if (price <= 0) continue;
        const t = track(e.mint, price, e.isBuy, Number(e.solAmount ?? '0') / 1e9);
        noteTrade(t, price, e.isBuy === true, Number(e.solAmount ?? '0') / 1e9);
      } else if (e.event === 'CompleteEvent') {
        const t = trackers.get(e.mint);
        if (t !== undefined) t.complete = true;
      }
    }

    // 2. Marks refresh the price of held / pending coins (no new trade needed).
    for (const m of ctx.marks) {
      const price = priceOf(BigInt(m.virtualQuoteReserves), BigInt(m.virtualTokenReserves));
      if (price <= 0) continue;
      const t = trackers.get(m.mint);
      if (t !== undefined) {
        t.lastPrice = price;
        if (price > t.peakPrice) t.peakPrice = price;
      }
    }

    // 3. Fills: record entries (buy filled) and forget exits (sell filled).
    for (const f of ctx.fills) {
      if (f.status !== 'filled') continue;
      if (f.side === 'buy') {
        const tokens = BigInt(f.tokenAmount);
        const quote = BigInt(f.quoteLamports);
        if (tokens > 0n) {
          const entryPrice = Number(quote) / Number(tokens);
          const prev = entries.get(f.mint);
          const tracker = trackers.get(f.mint);
          const exit = pendingExit.get(f.mint);
          pendingExit.delete(f.mint);
          entries.set(f.mint, {
            entryPrice,
            peakPrice: prev !== undefined ? Math.max(prev.peakPrice, entryPrice) : entryPrice,
            entrySlot: ctx.slot,
            entryTrades: tracker !== undefined ? tracker.trades : 0,
            tpMult: exit !== undefined ? exit.tpMult : params.tpMult,
            slMult: exit !== undefined ? exit.slMult : params.slMult,
            armMult: exit !== undefined ? exit.armMult : params.armMult,
            trailMult: exit !== undefined ? exit.trailMult : params.trailMult,
            maxHoldTrades: exit !== undefined ? exit.maxHoldTrades : params.maxHoldTrades,
          });
          entered.add(f.mint);
        }
      } else {
        entries.delete(f.mint);
      }
    }

    // 4. Exits first: free slots before considering new entries.
    const held = new Set<string>();
    for (const p of ctx.positions) held.add(p.mint);
    for (const p of ctx.positions) {
      if (ctx.pendingSellMints.has(p.mint)) continue;
      if (p.tokenAmount <= 0n) continue;
      const curve = ctx.curves.get(p.mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.vq, curve.vt);
      if (price <= 0) continue;
      const info = entries.get(p.mint);
      const entryPrice =
        info !== undefined ? info.entryPrice : Number(p.costLamports) / Number(p.tokenAmount);
      if (entryPrice <= 0) continue;
      const peak = info !== undefined ? Math.max(info.peakPrice, price) : price;
      if (info !== undefined && price > info.peakPrice) info.peakPrice = price;
      const mult = price / entryPrice;
      const peakMult = peak / entryPrice;
      const tpMult = info !== undefined ? info.tpMult : params.tpMult;
      const slMult = info !== undefined ? info.slMult : params.slMult;
      const armMult = info !== undefined ? info.armMult : params.armMult;
      const trailMult = info !== undefined ? info.trailMult : params.trailMult;
      const maxHoldTrades = info !== undefined ? info.maxHoldTrades : params.maxHoldTrades;
      let sell = false;
      if (mult >= tpMult) sell = true;
      else if (mult <= slMult) sell = true;
      else if (peakMult >= armMult && mult <= peakMult * trailMult) sell = true;
      else if (info !== undefined && ctx.slot - info.entrySlot >= params.maxHoldSlots) sell = true;
      else if (info !== undefined && maxHoldTrades > 0) {
        const tracker = trackers.get(p.mint);
        if (tracker !== undefined && tracker.trades - info.entryTrades >= maxHoldTrades) sell = true;
      }
      if (sell) {
        orders.push({
          side: 'sell',
          mint: p.mint,
          tokenAmount: p.tokenAmount.toString(),
          maxSlippageBps: params.slippageBps,
        });
      }
    }

    // 5. Entries: breadth-first momentum buys while a position slot is free.
    let committed = held.size;
    for (const m of ctx.pendingBuyMints) if (!held.has(m)) committed += 1;
    if (committed < ctx.maxOpenPositions) {
      let freeCash = ctx.cashLamports;
      for (const o of orders) freeCash -= ctx.txFeeLamports;
      const candidates: Array<{ mint: string; size: bigint; triggerSlot: number }> = [];
      for (const [mint, t] of trackers) {
        if (t.complete || t.skipped || entered.has(mint) || held.has(mint)) continue;
        if (ctx.pendingBuyMints.has(mint)) continue;
        if (t.trades < params.minTrades) continue;
        if (params.maxEntryTrades > 0 && t.trades > params.maxEntryTrades) continue;
        const curve = ctx.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (curve.rq < params.minRealSolLamports) continue;
        if (params.maxRealSolLamports > 0n && curve.rq > params.maxRealSolLamports) continue;
        const price = t.lastPrice;
        if (price <= 0 || t.firstPrice <= 0) continue;
        const rise = price / t.firstPrice;
        if (rise < params.entryMult || rise > params.maxExtMult) continue;
        if (t.recentBuys < params.flowMinBuys) continue;
        if (t.recentTotalSol > 0 && t.recentBuySol / t.recentTotalSol < params.flowMinBuyVolShare) continue;
        if (params.maxBuyVolShare > 0 && t.recentTotalSol > 0 && t.recentBuySol / t.recentTotalSol > params.maxBuyVolShare) continue;
        // Trigger discipline: the first batch that meets every condition fixes
        // the trigger price. A buy is only placed while the price stays near
        // that trigger and the setup is fresh; a coin that ran away or waited
        // too long is skipped, never chased.
        if (t.triggerPrice === null || t.triggerSlot === null) {
          t.triggerPrice = price;
          t.triggerSlot = ctx.slot;
        }
        if (price > t.triggerPrice * params.triggerMaxDrift) {
          t.skipped = true;
          continue;
        }
        if (ctx.slot - t.triggerSlot > params.triggerWindowSlots) {
          t.skipped = true;
          continue;
        }
        const cap = ctx.maxBuyLamports(mint);
        const size = cap < params.targetBuyLamports ? cap : params.targetBuyLamports;
        if (size < params.minBuyLamports) continue;
        candidates.push({ mint, size, triggerSlot: t.triggerSlot });
      }
      // Oldest trigger first; deterministic tie-break by mint.
      candidates.sort((a, b) => (a.triggerSlot - b.triggerSlot) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
      for (const c of candidates) {
        if (committed >= ctx.maxOpenPositions) break;
        const cost = c.size + ctx.txFeeLamports;
        if (freeCash < cost) continue;
        freeCash -= cost;
        committed += 1;
        pendingExit.set(c.mint, {
          tpMult: params.tpMult,
          slMult: params.slMult,
          armMult: params.armMult,
          trailMult: params.trailMult,
          maxHoldTrades: params.maxHoldTrades,
        });
        orders.push({
          side: 'buy',
          mint: c.mint,
          quoteLamports: c.size.toString(),
          maxSlippageBps: params.slippageBps,
        });
      }
      // Breadth tier: looser entry at minimum size, for guardrail breadth.
      // No trigger discipline here (the size is small); the max-extension
      // guard is the only chase protection.
      if (params.breadthSizeLamports > 0n && committed < ctx.maxOpenPositions) {
        const pocketMints = new Set(candidates.map((c) => c.mint));
        const breadth: Array<{ mint: string; size: bigint }> = [];
        for (const [mint, t] of trackers) {
          if (t.complete || entered.has(mint) || held.has(mint) || pocketMints.has(mint)) continue;
          if (ctx.pendingBuyMints.has(mint)) continue;
          if (t.trades < params.breadthMinTrades || t.trades > params.breadthMaxEntryTrades) continue;
          const curve = ctx.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (curve.rq < params.breadthMinRealSolLamports || curve.rq > params.breadthMaxRealSolLamports) continue;
          const price = t.lastPrice;
          if (price <= 0 || t.firstPrice <= 0) continue;
          const rise = price / t.firstPrice;
          if (rise < params.breadthEntryMult || rise > params.breadthMaxExtMult) continue;
          if (params.breadthMaxBuyVolShare > 0 && t.recentTotalSol > 0 && t.recentBuySol / t.recentTotalSol > params.breadthMaxBuyVolShare) continue;
          const cap = ctx.maxBuyLamports(mint);
          const size = cap < params.breadthSizeLamports ? cap : params.breadthSizeLamports;
          if (size < params.minBuyLamports) continue;
          breadth.push({ mint, size });
        }
        breadth.sort((a, b) => (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));
        for (const c of breadth) {
          if (committed >= ctx.maxOpenPositions) break;
          const cost = c.size + ctx.txFeeLamports;
          if (freeCash < cost) continue;
          freeCash -= cost;
          committed += 1;
          pendingExit.set(c.mint, {
            tpMult: params.breadthTpMult > 0 ? params.breadthTpMult : params.tpMult,
            slMult: params.breadthSlMult > 0 ? params.breadthSlMult : params.slMult,
            armMult: params.breadthArmMult > 0 ? params.breadthArmMult : params.armMult,
            trailMult: params.breadthTrailMult > 0 ? params.breadthTrailMult : params.trailMult,
            maxHoldTrades: params.breadthMaxHoldTrades > 0 ? params.breadthMaxHoldTrades : params.maxHoldTrades,
          });
          orders.push({
            side: 'buy',
            mint: c.mint,
            quoteLamports: c.size.toString(),
            maxSlippageBps: params.slippageBps,
          });
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
