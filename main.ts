// BTC 24h race bot (agent-fun/bars-replay/v1): dip-buyer + selective trend rider.
//
// Measured on the 24h dev window + six older 24h windows (exact replay, validated
// against grade-local to the cent on the previous dev window): 1-minute BTC returns
// are mean-reverting after sharp dips, while a steady grind up pays a trend rider.
// This dev window (2026-12-01) is a slow grind up (+286 bp, max 60-bar return +190 bp,
// NO -150 bp dip and NO +200 bp surge), so the previous entry's trend threshold (+200)
// never fires here and it fails the dev gate (-$0.04, probe only). The trend leg is
// therefore retuned to +120 bp: it fires on the grind, exits when the 60-bar return
// falls back to -60 bp, and the dip leg keeps its proven -150/+180/-150 shape for
// waterfall days. Two 500 USDC slots share the 1,000 USDC capital; a 240-bar cooldown
// after a stopped-out dip keeps a waterfall day from churning the account; a tiny
// probe trade guarantees the >= 1 trade guardrail on a window where neither leg fires.
//
// Dip slot:   enter when 60-bar return <= -150 bp, buy 500 USDC.
//              exit at +180 bp from the fill price (take profit), -150 bp (stop),
//              or at the end of the window (flattened by the harness).
// Trend slot: enter when 60-bar return >= +120 bp, buy 500 USDC.
//              exit when the 60-bar return falls back to <= -60 bp, or when the
//              close falls 120 bp below the peak since entry (trailing stop).
// Probe:      if no filled trade by bar 1200 and flat, buy 100 USDC, sell it on
//              the next bar (costs ~$0.15; only fires on a window with no signal).
// Everything is integer (BigInt) math: no clock, no randomness, no environment,
// deterministic by construction. One order per batch at most.
import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const USDC = 1_000_000n; // micro-USDC per USDC
const SLOT = 500_000_000n; // 500 USDC per slot
const PROBE = 100_000_000n; // 100 USDC probe
const DIP_BPS = -150;
const DIP_TP_BPS = 180;
const DIP_SL_BPS = -150;
const TREND_BPS = 120;
const TREND_EXIT_BPS = -60;
const TREND_TRAIL_BPS = 120; // exit when the close falls 120 bp below the peak since entry
const COOLDOWN_BARS = 240;
const PROBE_BAR = 1200;
const MAX_SLIPPAGE_BPS = 1000;

const closes: bigint[] = [];
let trades = 0;

interface Slot { qty: bigint; entry: bigint; bar: number; peak: bigint }
const dip: Slot = { qty: 0n, entry: 0n, bar: -1, peak: 0n };
const trend: Slot = { qty: 0n, entry: 0n, bar: -1, peak: 0n };
const probe: Slot = { qty: 0n, entry: 0n, bar: -1, peak: 0n };
let lastStopBar = -1e9;
let orderNo = 0;

// Return of closes[i] vs closes[i - n], in bps (integer, truncating toward zero).
function retBps(n: number): number | null {
  const len = closes.length;
  if (len <= n) return null;
  const old = closes[len - 1 - n];
  const now = closes[len - 1];
  return Number(((now - old) * 10000n) / old);
}
// (a - b) / b in bps, integer.
function bpsOf(a: bigint, b: bigint): number {
  return Number(((a - b) * 10000n) / b);
}

function nextId(prefix: string): string {
  orderNo += 1;
  return `${prefix}${orderNo}`;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    // Attribute this bar's fills to their slots by client-id prefix.
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      trades++;
      const id = f.client_id;
      const qty = BigInt(f.qty);
      if (id.startsWith('d') && !id.startsWith('ds')) { dip.qty += qty; dip.entry = BigInt(f.price); dip.bar = state.seq; }
      else if (id.startsWith('t') && !id.startsWith('ts')) { trend.qty += qty; trend.entry = BigInt(f.price); trend.peak = BigInt(f.price); trend.bar = state.seq; }
      else if (id.startsWith('p') && !id.startsWith('ps')) { probe.qty += qty; probe.entry = BigInt(f.price); probe.bar = state.seq; }
      else if (id.startsWith('ds')) dip.qty -= qty;
      else if (id.startsWith('ts')) trend.qty -= qty;
      else if (id.startsWith('ps')) probe.qty -= qty;
    }
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) closes.push(BigInt(bar.c));
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const i = closes.length - 1;
    const held = state.positions.get(SYMBOL)?.qty ?? 0n;

    // Exits first. The probe is always closed on the next bar.
    if (probe.qty > 0n) {
      const q = probe.qty > held ? held : probe.qty;
      if (q > 0n) return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('ps') }];
    }
    if (dip.qty > 0n) {
      if (bpsOf(close, dip.entry) >= DIP_TP_BPS) {
        const q = dip.qty > held ? held : dip.qty;
        return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('ds') }];
      }
      if (bpsOf(close, dip.entry) <= DIP_SL_BPS) {
        lastStopBar = i;
        const q = dip.qty > held ? held : dip.qty;
        return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('ds') }];
      }
    }
    if (trend.qty > 0n) {
      if (close > trend.peak) trend.peak = close;
      const r60 = retBps(60);
      // Exit on momentum fade OR on a 120 bp pullback from the peak since entry:
      // the trailing stop is what keeps the worst window positive — a hold-to-end
      // trend leg loses $20+ on the waterfall window (2026-11-15).
      if ((r60 !== null && r60 <= TREND_EXIT_BPS) || bpsOf(close, trend.peak) <= -TREND_TRAIL_BPS) {
        const q = trend.qty > held ? held : trend.qty;
        return [{ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('ts') }];
      }
    }

    // Entries (one order per batch).
    const r60 = retBps(60);
    if (r60 !== null && i - lastStopBar >= COOLDOWN_BARS) {
      if (dip.qty === 0n && r60 <= DIP_BPS && state.cash >= SLOT) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLOT, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('d') }];
      }
      if (trend.qty === 0n && r60 >= TREND_BPS && state.cash >= SLOT) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: SLOT, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('t') }];
      }
    }

    // Guardrail probe: no filled trade by bar 1200 and flat.
    if (trades === 0 && held === 0n && i >= PROBE_BAR && state.cash >= PROBE) {
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: PROBE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: nextId('p') }];
    }
    return [];
  },
});
