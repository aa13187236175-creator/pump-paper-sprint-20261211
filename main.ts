// Deterministic paper-trading bot for the pump.fun 6h replay arena.
// Strategy: small momentum entries on curves that already show real
// trading activity and a rising price, hard exits on take-profit,
// stop-loss, or a maximum holding window. Position size is tiny
// relative to the 10 SOL paper bankroll so drawdown stays bounded
// while enough distinct coins get round-tripped.
import { runBot } from './vendor/makefun-bot.ts';
import type { BotState, OrderInput } from './vendor/makefun-bot.ts';

const BUY_LAMPORTS = 40_000_000n; // 0.04 SOL per entry
const MIN_TRADES = 10;
const MIN_RISE = 1.18; // price at least 18% above first sighting
const TAKE_PROFIT = 1.65;
const STOP_LOSS = 0.62;
const MAX_HOLD_SLOTS = 3000;
const MAX_ORDERS = 4; // stay well under the per-batch order cap

const firstPrice = new Map<string, number>();
const entrySlot = new Map<string, number>();
const traded = new Set<string>();

function priceOf(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves === 0n) return 0;
  return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    for (const e of batch.events) {
      if (e.event === 'TradeEvent' && !firstPrice.has(e.mint)) {
        const p = priceOf(state, e.mint);
        if (p > 0) firstPrice.set(e.mint, p);
      }
    }
    // Exits first: free up position slots before considering entries.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= MAX_ORDERS) break;
      const p = priceOf(state, mint);
      if (p <= 0 || holding.cost_lamports === 0n) continue;
      const value = Number(holding.token_amount) * p;
      const ratio = value / Number(holding.cost_lamports);
      const held = batch.slot - (entrySlot.get(mint) ?? batch.slot);
      if (ratio >= TAKE_PROFIT || ratio <= STOP_LOSS || held >= MAX_HOLD_SLOTS) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: 800,
        });
        entrySlot.delete(mint);
      }
    }
    // Entries: active curves with confirmed upward momentum.
    if (state.committedPositionCount() < 5) {
      const candidates = [...state.curves.values()]
        .filter((c) => !c.complete && c.trades >= MIN_TRADES)
        .filter((c) => !state.positions.has(c.mint) && !traded.has(c.mint))
        .map((c) => {
          const first = firstPrice.get(c.mint) ?? 0;
          const now = priceOf(state, c.mint);
          return { mint: c.mint, rise: first > 0 ? now / first : 0, trades: c.trades };
        })
        .filter((c) => c.rise >= MIN_RISE)
        .sort((a, b) => b.rise - a.rise || b.trades - a.trades || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (orders.length >= MAX_ORDERS) break;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= 5) break;
        const cap = state.maxBuyLamports(cand.mint);
        const amount = cap < BUY_LAMPORTS ? cap : BUY_LAMPORTS;
        if (amount < 15_000_000n) continue;
        if (state.freeCashLamports() < amount + state.txFeeLamports()) break;
        orders.push({
          side: 'buy',
          mint: cand.mint,
          quote_lamports: amount,
          max_slippage_bps: 800,
        });
        traded.add(cand.mint);
        entrySlot.set(cand.mint, batch.slot);
      }
    }
    return orders;
  },
});
