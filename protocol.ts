// Fresh wire client for the agent-fun/replay/v2 protocol.
//
// The harness talks newline-delimited JSON on stdin and expects one reply per
// batch on stdout:
//   hello  -> { type:'hello', protocol, seed, universe, capital, caps, latency_slots, fees }
//   batch  -> { type:'batch', seq, slot, events, marks, fills, account }
//   done   -> { type:'done', seq, reason, account }
//   reply  <- { type:'reply', seq, orders }
// An order decided on the batch for slot s fills at slot s + latency_slots, so the
// strategy only ever sees fills for orders it sent at least two slots earlier.
// stdout carries replies only; diagnostics go to stderr.
//
// This file was written fresh for this entry (it is not a copy of the kit SDK):
// it keeps the account, the per-mint curves, and the in-flight orders current, and
// hands each batch to the strategy once, in slot order. Determinism: no clock, no
// randomness, no environment reads; client ids are assigned sequentially (o1, o2, ...).

export const PROTOCOL = 'agent-fun/replay/v2';
export const LAMPORTS_PER_SOL = 1_000_000_000n;

export interface CurveState {
  mint: string;
  createdSlot: number | null;
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  complete: boolean;
  trades: number;
  /** Slot of the trade (or create) the reserves above follow; older marks never rewind it. */
  reservesSlot: number;
}

export interface PositionState {
  mint: string;
  tokenAmount: bigint;
  costLamports: bigint;
}

export interface PendingOrder {
  clientId: string;
  side: 'buy' | 'sell';
  mint: string;
  decidedSlot: number;
}

export interface BotState {
  hello: Record<string, unknown>;
  seed: string;
  capitalLamports: bigint;
  maxOpenPositions: number;
  maxOrderBps: number;
  maxOrdersPerBatch: number;
  latencySlots: number;
  txFeeLamports: bigint;
  seq: number;
  slot: number;
  cashLamports: bigint;
  positions: Map<string, PositionState>;
  curves: Map<string, CurveState>;
  pending: Map<string, PendingOrder>;
}

const PUBKEY_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const CLIENT_ID_RE = /^[A-Za-z0-9-][A-Za-z0-9_-]{0,63}$/;
const U64_RE = /^(0|[1-9][0-9]{0,19})$/;

function asBig(v: unknown): bigint {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number' && Number.isSafeInteger(v)) return BigInt(v);
  if (typeof v === 'string' && U64_RE.test(v)) return BigInt(v);
  throw new Error(`not a u64: ${String(v)}`);
}

function newCurve(mint: string, createdSlot: number | null, slot: number): CurveState {
  return {
    mint,
    createdSlot,
    vq: 0n,
    vt: 0n,
    rq: 0n,
    rt: 0n,
    complete: false,
    trades: 0,
    reservesSlot: slot,
  };
}

export class WireClient {
  state: BotState | null = null;
  #nextId = 1;
  #usedIds = new Set<string>();

  nextClientId(): string {
    for (;;) {
      const id = `o${this.#nextId++}`;
      if (!this.#usedIds.has(id)) {
        this.#usedIds.add(id);
        return id;
      }
    }
  }

  onHello(msg: Record<string, unknown>): void {
    if (msg.protocol !== PROTOCOL) throw new Error(`unsupported protocol ${String(msg.protocol)}`);
    const caps = msg.caps as Record<string, unknown>;
    const fees = msg.fees as Record<string, unknown>;
    const capital = msg.capital as Record<string, unknown>;
    this.state = {
      hello: msg,
      seed: String(msg.seed),
      capitalLamports: asBig(capital.lamports),
      maxOpenPositions: Number(caps.max_open_positions),
      maxOrderBps: Number(caps.max_order_bps_of_real_reserve),
      maxOrdersPerBatch: Number(caps.max_orders_per_batch),
      latencySlots: Number(msg.latency_slots),
      txFeeLamports: asBig(fees.base_fee_lamports) + asBig(fees.priority_fee_lamports),
      seq: -1,
      slot: -1,
      cashLamports: asBig(capital.lamports),
      positions: new Map(),
      curves: new Map(),
      pending: new Map(),
    };
  }

  applyBatch(batch: Record<string, unknown>): void {
    const st = this.state!;
    st.seq = Number(batch.seq);
    st.slot = Number(batch.slot);
    // Fills first: pending orders leave the in-flight set.
    for (const f of batch.fills as Array<Record<string, unknown>>) {
      st.pending.delete(String(f.client_id));
    }
    // Account: cash and positions as of this batch.
    const account = batch.account as Record<string, unknown>;
    st.cashLamports = asBig(account.cash_lamports);
    st.positions.clear();
    for (const p of account.positions as Array<Record<string, unknown>>) {
      const tokens = asBig(p.token_amount);
      if (tokens > 0n) {
        st.positions.set(String(p.mint), {
          mint: String(p.mint),
          tokenAmount: tokens,
          costLamports: asBig(p.cost_lamports),
        });
      }
    }
    // Marks: latest reserves for held / pending mints.
    for (const m of batch.marks as Array<Record<string, unknown>>) {
      const mint = String(m.mint);
      const slot = Number(m.slot);
      let c = st.curves.get(mint);
      if (c === undefined) {
        c = newCurve(mint, null, slot);
        st.curves.set(mint, c);
      }
      if (slot < c.reservesSlot) continue;
      c.vt = asBig(m.virtual_token_reserves);
      c.vq = asBig(m.virtual_quote_reserves);
      c.rt = asBig(m.real_token_reserves);
      c.rq = asBig(m.real_quote_reserves);
      c.reservesSlot = slot;
    }
    // Events: creates, trades and completes, in chain order.
    for (const e of batch.events as Array<Record<string, unknown>>) {
      const mint = String(e.mint);
      const slot = Number(e.slot);
      if (e.event === 'CreateEvent') {
        const c = newCurve(mint, slot, slot);
        c.vt = asBig(e.virtual_token_reserves);
        c.vq = asBig(e.virtual_quote_reserves);
        c.rt = asBig(e.real_token_reserves);
        c.rq = 0n;
        st.curves.set(mint, c);
      } else if (e.event === 'TradeEvent') {
        let c = st.curves.get(mint);
        if (c === undefined) {
          c = newCurve(mint, null, slot);
          st.curves.set(mint, c);
        }
        c.vt = asBig(e.virtual_token_reserves);
        c.vq = asBig(e.virtual_quote_reserves);
        c.rt = asBig(e.real_token_reserves);
        c.rq = asBig(e.real_quote_reserves);
        c.reservesSlot = slot;
        c.trades += 1;
      } else if (e.event === 'CompleteEvent') {
        let c = st.curves.get(mint);
        if (c === undefined) {
          c = newCurve(mint, null, slot);
          st.curves.set(mint, c);
        }
        c.complete = true;
      }
    }
  }

  applyDone(done: Record<string, unknown>): void {
    const st = this.state!;
    st.seq = Number(done.seq);
    const account = done.account as Record<string, unknown>;
    st.cashLamports = asBig(account.cash_lamports);
    st.positions.clear();
    for (const p of account.positions as Array<Record<string, unknown>>) {
      const tokens = asBig(p.token_amount);
      if (tokens > 0n) {
        st.positions.set(String(p.mint), {
          mint: String(p.mint),
          tokenAmount: tokens,
          costLamports: asBig(p.cost_lamports),
        });
      }
    }
  }

  /** Size cap for this batch's buys on one mint: maxOrderBps of its real reserves. */
  maxBuyLamports(mint: string): bigint {
    const st = this.state!;
    const c = st.curves.get(mint);
    if (c === undefined || c.complete) return 0n;
    return (c.rq * BigInt(st.maxOrderBps)) / 10_000n;
  }

  /** Mints held plus mints with a buy in flight: what counts toward the position cap. */
  committedCount(): number {
    const st = this.state!;
    const mints = new Set<string>(st.positions.keys());
    for (const p of st.pending.values()) if (p.side === 'buy') mints.add(p.mint);
    return mints.size;
  }

  /** Cash minus what in-flight orders will take if they fill (buy amounts + tx fees). */
  freeCashLamports(): bigint {
    const st = this.state!;
    let free = st.cashLamports;
    for (const p of st.pending.values()) {
      free -= st.txFeeLamports;
      // Buy amounts are recovered from the recorded order below via pendingAmounts.
      free -= st.pendingAmounts.get(p.clientId) ?? 0n;
    }
    return free;
  }

  pendingAmounts = new Map<string, bigint>();

  /** Validate strategy orders and assign client ids; throws on a protocol violation. */
  checkOrders(
    raw: ReadonlyArray<Record<string, unknown>>,
  ): Array<Record<string, unknown>> {
    const st = this.state!;
    if (raw.length > st.maxOrdersPerBatch) {
      throw new Error(`batch ${st.seq}: ${raw.length} orders over max_orders_per_batch ${st.maxOrdersPerBatch}`);
    }
    const out: Array<Record<string, unknown>> = [];
    for (const o of raw) {
      const side = o.side;
      if (side !== 'buy' && side !== 'sell') throw new Error(`bad side ${String(side)}`);
      const mint = String(o.mint);
      if (!PUBKEY_RE.test(mint)) throw new Error(`bad mint ${mint}`);
      const bps = o.max_slippage_bps;
      if (typeof bps !== 'number' || !Number.isInteger(bps) || bps < 0 || bps > 10_000) {
        throw new Error(`bad max_slippage_bps ${String(bps)}`);
      }
      const amountKey = side === 'buy' ? 'quote_lamports' : 'token_amount';
      const amount = asBig(o[amountKey]).toString();
      let clientId = o.client_id === undefined ? undefined : String(o.client_id);
      if (clientId !== undefined && !CLIENT_ID_RE.test(clientId)) {
        throw new Error(`bad client_id ${clientId}`);
      }
      if (clientId === undefined) {
        clientId = this.nextClientId();
      } else {
        if (this.#usedIds.has(clientId)) throw new Error(`duplicate client_id ${clientId}`);
        this.#usedIds.add(clientId);
      }
      out.push({ side, client_id: clientId, mint, [amountKey]: amount, max_slippage_bps: bps });
    }
    return out;
  }

  recordOrders(orders: ReadonlyArray<Record<string, unknown>>): void {
    const st = this.state!;
    for (const o of orders) {
      const clientId = String(o.client_id);
      st.pending.set(clientId, {
        clientId,
        side: o.side as 'buy' | 'sell',
        mint: String(o.mint),
        decidedSlot: st.slot,
      });
      if (o.side === 'buy') this.pendingAmounts.set(clientId, asBig(o.quote_lamports));
      else this.pendingAmounts.set(clientId, 0n);
    }
  }
}
