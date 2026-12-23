// Clean Hourly Solana Paper Bot — original deterministic strategy.
//
// Idea: beat an equal-weight buy-and-hold of the whole universe over a short
// forward window (72 hourly bars) mainly by *exposure timing* and secondarily
// by relative-strength rotation, while paying as little churn as possible
// (fee 10 bps + slippage 5 bps per leg, so a round trip costs ~30 bps).
//
//   * Gross exposure follows the market regime: the median 12h return across
//     the universe and breadth (share of assets above their own 12h-ago
//     close). Strong tape -> near fully invested; weak tape -> mostly cash.
//   * Within the invested sleeve, weight tilts to the top-4 assets by a
//     multi-horizon momentum score (6h/12h/24h log returns) penalised by
//     realised hourly volatility, capped below the 25% weight cap.
//   * Rebalance every 12 bars, only when a weight is off target by >5% of
//     equity; sells go out on the rebalance bar, buys on the next bar (sell
//     proceeds cannot fund same-reply buys in this protocol).
//   * Per-position stop: an asset down >12% from its average cost is sold (catastrophic only).
//   * Portfolio guard: drawdown from peak equity >10% halves gross exposure.
//   * Early bars (little history) hold a diversified 92% sleeve so an
//     immediate rally is not missed entirely, then the regime logic takes over.
//
// Deterministic: no clock, no randomness, no network; ties break by symbol.

import { runBars, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

const SLIP_BPS = 600; // wide enough that a fast hourly bar rarely rejects the order outright
const REBAL_EVERY = 12; // hourly momentum is mostly noise; churn (30 bps/round trip) is the enemy
const DRIFT_BAND = 0.05; // only trade when |target - current| > 5% of equity
const MAX_W = 0.24; // stay under the 25% cap with headroom for price drift
const STOP_LOSS = -0.12; // catastrophic only: a tight stop whipsaws on hourly noise
const DD_GUARD = 0.10;

const closes = new Map<string, number[]>();
let peakEquity = 0;
let ordersSent = 0;
let pendingBuys: Map<string, number> | null = null; // symbol -> target weight

function logRet(hist: number[], bars: number): number | null {
  if (hist.length <= bars) return null;
  return Math.log(hist[hist.length - 1] / hist[hist.length - 1 - bars]);
}

function hourlyVol(hist: number[], lookback: number): number {
  const rets: number[] = [];
  for (let i = Math.max(1, hist.length - lookback); i < hist.length; i++) {
    rets.push(Math.log(hist[i] / hist[i - 1]));
  }
  if (rets.length < 3) return 0.008;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varr = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.max(0.003, Math.sqrt(varr));
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

interface Scored { symbol: string; score: number; vol: number; ret12: number | null }

function targetWeights(symbols: string[], seq: number): Map<string, number> {
  const scored: Scored[] = [];
  for (const symbol of symbols) {
    const hist = closes.get(symbol) ?? [];
    if (hist.length < 2) continue;
    const r6 = logRet(hist, 6);
    const r12 = logRet(hist, 12);
    const r24 = logRet(hist, 24);
    const vol = hourlyVol(hist, 24);
    // Weight the horizons we actually have; short history leans on r6/r12.
    let mom = 0;
    let wsum = 0;
    if (r6 !== null) { mom += 0.6 * r6; wsum += 0.6; }
    if (r12 !== null) { mom += 0.3 * r12; wsum += 0.3; }
    if (r24 !== null) { mom += 0.1 * r24; wsum += 0.1; }
    if (wsum === 0) mom = Math.log(hist[hist.length - 1] / hist[0]);
    else mom /= wsum;
    // Volatility penalty: prefer the same momentum with less hourly noise.
    const score = mom - 0.5 * vol;
    scored.push({ symbol, score, vol, ret12: r12 });
  }
  const targets = new Map<string, number>();
  if (scored.length === 0) return targets;

  // --- gross exposure from the market regime ---
  const r12s = scored.map((s) => s.ret12).filter((x): x is number => x !== null);
  let gross: number;
  if (r12s.length < 3 || seq < 12) {
    gross = 0.92; // not enough history to judge the tape: diversified sleeve, near-fully invested so an opening rally is not missed
  } else {
    const med = median(r12s);
    const breadth = r12s.filter((x) => x > 0).length / r12s.length;
    if (med > 0.02 && breadth >= 0.5) gross = 0.98;
    else if (med > 0.005) gross = 0.9;
    else if (med > -0.01) gross = 0.75;
    else if (med > -0.025) gross = 0.55;
    else if (med > -0.05) gross = 0.35;
    else gross = 0.2;
    if (breadth <= 0.15 && med < 0) gross = Math.min(gross, 0.2);
  }

  // --- sleeve composition ---
  const ranked = [...scored].sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  if (seq < 12 || r12s.length < 3) {
    // Early: equal weight across everything priced, scaled by gross.
    const each = Math.min(MAX_W, gross / ranked.length);
    for (const s of ranked) targets.set(s.symbol, each);
    return targets;
  }
  const top = ranked.slice(0, 5).filter((s) => s.score > -0.02);
  const picks = top.length >= 2 ? top : ranked.slice(0, 2);
  // Softmax-ish tilt on score, tempered so one meme cannot dominate.
  const weights = picks.map((s) => Math.exp(Math.max(-1.5, Math.min(1.5, s.score * 4))));
  const wsum = weights.reduce((a, b) => a + b, 0);
  picks.forEach((s, i) => {
    targets.set(s.symbol, Math.min(MAX_W, (gross * weights[i]) / wsum));
  });
  // Redistribute cap overflow to uncapped picks, one pass.
  let placed = [...targets.values()].reduce((a, b) => a + b, 0);
  for (const s of picks) {
    if (placed >= gross - 0.005) break;
    const cur = targets.get(s.symbol) ?? 0;
    const add = Math.min(MAX_W - cur, gross - placed);
    if (add > 0) { targets.set(s.symbol, cur + add); placed += add; }
  }
  return targets;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) {
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(Number(BigInt(bar.c)));
      if (hist.length > 200) hist.shift();
      closes.set(bar.symbol, hist);
    }
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (equity <= 0) return [];
    peakEquity = Math.max(peakEquity, equity);
    const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
    const curWeight = new Map<string, number>();
    for (const symbol of symbols) {
      const held = state.positions.get(symbol);
      curWeight.set(symbol, held ? Number(state.value(symbol, held.qty)) / equity : 0);
    }

    const orders: OrderInput[] = [];
    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));

    // --- per-position stop, checked every bar ---
    const stopped = new Set<string>();
    for (const symbol of symbols) {
      const held = state.positions.get(symbol);
      if (!held || held.qty === 0n || held.cost === 0n) continue;
      const value = Number(state.value(symbol, held.qty));
      if (value / Number(held.cost) - 1 < STOP_LOSS) {
        orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: SLIP_BPS } satisfies SellInput);
        stopped.add(symbol);
        if (pendingBuys) pendingBuys.delete(symbol);
      }
    }
    if (orders.length > 0) { ordersSent += orders.length; return orders; }

    const seq = state.seq - state.warmupBars;

    // --- second leg of a rebalance: buys funded by yesterday's sells ---
    if (pendingBuys !== null) {
      let cash = Number(state.cash);
      for (const [symbol, target] of [...pendingBuys.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        const want = (target - (curWeight.get(symbol) ?? 0)) * equity;
        if (want <= DRIFT_BAND * 0.5 * equity) continue;
        const room = Number(state.weightRoom(symbol));
        const spend = Math.min(want, cash, room);
        if (spend < Math.max(minNotional, equity * 0.01)) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(spend)), max_slippage_bps: SLIP_BPS } satisfies BuyInput);
        cash -= spend;
      }
      pendingBuys = null;
      ordersSent += orders.length;
      return orders;
    }

    // --- scheduled rebalance: sells now, buys next bar ---
    if (seq % REBAL_EVERY !== 0) {
      // Minimum-trades safeguard: never drift to the end under 8 trades.
      if ((seq === 40 || seq === 52) && ordersSent < 9) {
        const room = symbols
          .map((s) => ({ s, room: Number(state.weightRoom(s)), w: curWeight.get(s) ?? 0 }))
          .filter((x) => x.room > equity * 0.02)
          .sort((a, b) => a.w - b.w)[0];
        if (room && Number(state.cash) > equity * 0.02) {
          ordersSent += 1;
          return [{ side: 'buy', symbol: room.s, notional_quote_units: BigInt(Math.floor(equity * 0.02)), max_slippage_bps: SLIP_BPS } satisfies BuyInput];
        }
      }
      return [];
    }

    const targets = targetWeights(symbols, seq);
    if (drawdown > DD_GUARD) {
      for (const [k, v] of targets) targets.set(k, v * 0.5);
    }
    const buys = new Map<string, number>();
    for (const symbol of symbols) {
      const target = targets.get(symbol) ?? 0;
      const cur = curWeight.get(symbol) ?? 0;
      const delta = target - cur;
      if (delta < -DRIFT_BAND) {
        const held = state.positions.get(symbol);
        if (!held || held.qty === 0n) continue;
        const value = Number(state.value(symbol, held.qty));
        if (value <= 0) continue;
        const sellValue = Math.min(value, -delta * equity);
        const qty = sellValue >= value * 0.98 ? held.qty : (held.qty * BigInt(Math.floor(sellValue * 1e6))) / BigInt(Math.floor(value * 1e6));
        if (qty > 0n) orders.push({ side: 'sell', symbol, qty, max_slippage_bps: SLIP_BPS } satisfies SellInput);
      } else if (delta > DRIFT_BAND) {
        buys.set(symbol, target);
      }
    }
    if (buys.size > 0) {
      // If no sells are needed and cash covers the buys, do them right away;
      // otherwise queue them for the next bar when proceeds have landed.
      const totalWant = [...buys.entries()].reduce((a, [s, t]) => a + (t - (curWeight.get(s) ?? 0)) * equity, 0);
      if (orders.length === 0 && Number(state.cash) >= totalWant * 0.9) {
        let cash = Number(state.cash);
        for (const [symbol, target] of [...buys.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
          const want = (target - (curWeight.get(symbol) ?? 0)) * equity;
          const spend = Math.min(want, cash, Number(state.weightRoom(symbol)));
          if (spend < Math.max(minNotional, equity * 0.01)) continue;
          orders.push({ side: 'buy', symbol, notional_quote_units: BigInt(Math.floor(spend)), max_slippage_bps: SLIP_BPS } satisfies BuyInput);
          cash -= spend;
        }
      } else {
        pendingBuys = buys;
      }
    }
    ordersSent += orders.length;
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
