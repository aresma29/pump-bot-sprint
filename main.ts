// Pump.fun Bot Sprint — entrypoint.
//
// Reads the agent-fun/replay/v2 stream (hello, then one batch per slot, then
// done) on stdin, answers every batch with exactly one reply on stdout, and lets
// the strategy in strategy.ts decide the orders. The wire client in protocol.ts
// owns the hello / batch / orders / slot bookkeeping: it keeps the account, the
// per-mint curves and the in-flight orders current before the strategy runs, so
// main.ts only adapts that state into the strategy's context and validates the
// orders it gets back.
//
// Run by the grader as: node main.ts (Node 22 runs this TypeScript directly).
// No network, no clock, no randomness: two runs on the same data produce
// byte-identical action logs.

import { WireClient, LAMPORTS_PER_SOL } from './protocol.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';
import type { StrategyCtx } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);
const wire = new WireClient();

let buffer = '';
let ended = false;
let batches = 0;

function fail(message: string): never {
  console.error(`pump-bot: ${message}`);
  process.exit(1);
}

function handleLine(line: string): void {
  if (line.trim() === '') return;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(line) as Record<string, unknown>;
  } catch {
    fail(`input line is not JSON: ${line.slice(0, 120)}`);
  }
  const type = msg.type;
  if (type === 'hello') {
    if (wire.state !== null) fail('second hello');
    wire.onHello(msg);
  } else if (type === 'batch') {
    if (wire.state === null) fail('batch before hello');
    batches += 1;
    wire.applyBatch(msg);
    const st = wire.state;
    const pendingBuyMints = new Set<string>();
    const pendingSellMints = new Set<string>();
    for (const p of st.pending.values()) {
      if (p.side === 'buy') pendingBuyMints.add(p.mint);
      else pendingSellMints.add(p.mint);
    }
    const ctx: StrategyCtx = {
      slot: st.slot,
      cashLamports: st.cashLamports,
      positions: [...st.positions.values()].map((p) => ({
        mint: p.mint,
        tokenAmount: p.tokenAmount,
        costLamports: p.costLamports,
      })),
      curves: st.curves,
      events: (msg.events as Array<Record<string, unknown>>).map((e) => ({
        event: String(e.event),
        mint: String(e.mint),
        slot: Number(e.slot),
        virtualQuoteReserves: e.virtual_quote_reserves as string | undefined,
        virtualTokenReserves: e.virtual_token_reserves as string | undefined,
        realQuoteReserves: e.real_quote_reserves as string | undefined,
        realTokenReserves: e.real_token_reserves as string | undefined,
        isBuy: e.is_buy as boolean | undefined,
        solAmount: e.sol_amount as string | undefined,
      })),
      marks: (msg.marks as Array<Record<string, unknown>>).map((m) => ({
        mint: String(m.mint),
        virtualQuoteReserves: String(m.virtual_quote_reserves),
        virtualTokenReserves: String(m.virtual_token_reserves),
        realQuoteReserves: String(m.real_quote_reserves),
        realTokenReserves: String(m.real_token_reserves),
      })),
      fills: (msg.fills as Array<Record<string, unknown>>).map((f) => ({
        clientId: String(f.client_id),
        mint: String(f.mint),
        side: String(f.side),
        status: String(f.status),
        quoteLamports: String(f.quote_lamports),
        tokenAmount: String(f.token_amount),
      })),
      pendingBuyMints,
      pendingSellMints,
      maxOpenPositions: st.maxOpenPositions,
      maxBuyLamports: (mint: string) => wire.maxBuyLamports(mint),
      txFeeLamports: st.txFeeLamports,
    };
    const raw = strategy.onBatch(ctx) as unknown as Array<Record<string, unknown>>;
    // The strategy speaks camelCase; the wire speaks the protocol's snake_case.
    const wireOrders = raw.map((o) => {
      if (o.side === 'buy') {
        return { side: 'buy', mint: o.mint, quote_lamports: o.quoteLamports, max_slippage_bps: o.maxSlippageBps };
      }
      return { side: 'sell', mint: o.mint, token_amount: o.tokenAmount, max_slippage_bps: o.maxSlippageBps };
    });
    const orders = wire.checkOrders(wireOrders);
    wire.recordOrders(orders);
    const reply = JSON.stringify({ type: 'reply', seq: Number(msg.seq), orders });
    process.stdout.write(`${reply}\n`);
  } else if (type === 'done') {
    if (wire.state === null) fail('done before hello');
    wire.applyDone(msg);
    const st = wire.state;
    const pnl = st.cashLamports - st.capitalLamports;
    console.error(
      `pump-bot: done (${String(msg.reason)}) after ${batches} batches, final cash ${(Number(st.cashLamports) / Number(LAMPORTS_PER_SOL)).toFixed(4)} SOL, ` +
        `net PnL ${(Number(pnl) / Number(LAMPORTS_PER_SOL)).toFixed(4)} SOL, open positions ${st.positions.size}`,
    );
    ended = true;
  } else {
    fail(`unknown message type ${String(type)}`);
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf('\n');
  while (idx !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    handleLine(line);
    if (ended) return;
    idx = buffer.indexOf('\n');
  }
});
process.stdin.on('end', () => {
  if (buffer.trim() !== '') handleLine(buffer);
  if (!ended) fail('input ended before done');
});
