// Solana 1H Bar Paper Sprint bot (Dec 26 edition).
//
// Scored on a future 72-hour window of hourly bars, net of 10bps fees and
// 5bps slippage, against an equal-weight buy-and-hold baseline. Guardrails:
// at least 8 trades, max drawdown 25%, max weight 25% per symbol.
//
// Design notes:
//   * Opening bar takes a small equal slice of every priced symbol
//     (openingGross of equity in total): enough exposure to participate
//     and to satisfy the trade-count guardrail immediately, without
//     committing the whole book before any momentum signal exists.
//   * The first review is at bar 6, then every 12 bars. Each
//     symbol gets a blended momentum score (6h/12h/24h returns, shorter
//     horizons weighted more because the whole window is only 72 bars),
//     reduced by a volatility penalty and by an EMA12 trend penalty when
//     price sits below its EMA.
//   * Only the strongest TOP_K symbols with a clearly positive score are
//     held, each at most MAX_WEIGHT of equity. If nothing qualifies the
//     target book is empty: holding cash beats buy-and-hold whenever the
//     basket falls, which is exactly when momentum is negative.
//   * Orders are the diff between current positions and targets. Sells
//     are emitted before buys and buys are sized from cash on hand, since
//     sell proceeds do not fund buys in the same reply. Dust-sized diffs
//     are skipped to keep fee drag down.
//
// Warm-up bars only build price history; trading starts on the first
// scored batch. Deterministic by construction: no clock, no randomness,
// every sort has a symbol-name tie-break, so repeated graded runs agree
// byte for byte.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const CONFIG = {
  horizons: [
    { bars: 6, weight: 0.5 },
    { bars: 12, weight: 0.3 },
    { bars: 24, weight: 0.2 },
  ],
  topK: 2,
  rebalanceEvery: 12,
  firstReviewBar: 6,
  openingGross: 0.2,
  emaPeriod: 12,
  emaPenalty: 0.04,
  volPenalty: 0.35,
  // Post-penalty score must clear 1%: deliberately conservative, so a
  // falling basket rotates to cash instead of chasing weak momentum.
  entryThreshold: 0.01,
  maxWeight: 0.25,
  grossTarget: 0.95,
  slippageBps: 250,
  dustFraction: 0.0015,
};

type History = Map<string, number[]>;
const history: History = new Map();
let opened = false;

function record(symbol: string, close: number): void {
  const series = history.get(symbol);
  if (series) series.push(close);
  else history.set(symbol, [close]);
}

function blendedReturn(series: number[]): number {
  const last = series[series.length - 1];
  let weighted = 0;
  let weightSum = 0;
  for (const { bars, weight } of CONFIG.horizons) {
    const back = Math.min(bars, series.length - 1);
    if (back <= 0) continue;
    const base = series[series.length - 1 - back];
    if (base <= 0) continue;
    // Scale short-history returns to the full horizon so early scores
    // stay comparable with later ones. Review note: at the bar-6 first
    // review the 24h leg is scaled 4x, which amplifies noise; the vol
    // and EMA penalties plus the 1% entry threshold are what keep that
    // amplified early score from forcing a weak rotation.
    weighted += weight * (last / base - 1) * (bars / back);
    weightSum += weight;
  }
  return weightSum > 0 ? weighted / weightSum : 0;
}

function emaOf(series: number[], period: number): number {
  const alpha = 2 / (period + 1);
  let value = series[0];
  for (let i = 1; i < series.length; i++) {
    value += alpha * (series[i] - value);
  }
  return value;
}

function hourlyVolatility(series: number[]): number {
  const window = series.slice(-25);
  if (window.length < 3) return 0;
  const moves: number[] = [];
  for (let i = 1; i < window.length; i++) {
    if (window[i - 1] > 0) moves.push(Math.log(window[i] / window[i - 1]));
  }
  if (moves.length < 2) return 0;
  const mean = moves.reduce((a, b) => a + b, 0) / moves.length;
  const variance =
    moves.reduce((a, b) => a + (b - mean) * (b - mean), 0) / moves.length;
  return Math.sqrt(variance);
}

function scoreOf(symbol: string): number {
  const series = history.get(symbol) ?? [];
  if (series.length < 2) return 0;
  let score = blendedReturn(series);
  score -= CONFIG.volPenalty * hourlyVolatility(series) * Math.sqrt(12);
  if (series[series.length - 1] < emaOf(series, CONFIG.emaPeriod)) {
    score -= CONFIG.emaPenalty;
  }
  return score;
}

await runBars({
  onBatch(state, batch) {
    for (const bar of batch.bars) record(bar.symbol, Number(BigInt(bar.c)));
    if (state.warmingUp) return [];

    const equity = Number(state.equity);
    if (!(equity > 0)) return [];
    const priced = state.hello.symbols
      .map((entry) => entry.symbol)
      .filter((symbol) => state.close(symbol) !== null)
      .sort();
    if (priced.length === 0) return [];

    const targets = new Map<string, number>();
    if (!opened) {
      opened = true;
      const slice = Math.min(
        (equity * CONFIG.openingGross) / priced.length,
        equity * CONFIG.maxWeight,
      );
      for (const symbol of priced) targets.set(symbol, slice);
    } else {
      const sinceFirst = state.seq - CONFIG.firstReviewBar;
      if (sinceFirst < 0 || sinceFirst % CONFIG.rebalanceEvery !== 0) return [];
      const ranking = priced
        .map((symbol) => ({ symbol, score: scoreOf(symbol) }))
        .sort((a, b) => b.score - a.score || a.symbol.localeCompare(b.symbol));
      const chosen = ranking
        .slice(0, CONFIG.topK)
        .filter((row) => row.score > CONFIG.entryThreshold);
      if (chosen.length > 0) {
        const each = equity * Math.min(CONFIG.maxWeight, CONFIG.grossTarget / chosen.length);
        for (const row of chosen) targets.set(row.symbol, each);
      }
    }

    // Skip diffs too small to cover their own fees and slippage.
    const dust = equity * CONFIG.dustFraction;
    const orders: OrderInput[] = [];

    const heldSymbols = [...state.positions.keys()].sort();
    for (const symbol of heldSymbols) {
      const position = state.positions.get(symbol);
      if (!position || position.qty <= 0n) continue;
      const value = Number(state.value(symbol, position.qty));
      const goal = targets.get(symbol) ?? 0;
      if (value <= 0 || value - goal <= dust) continue;
      const fraction = Math.min(1, (value - goal) / value);
      const qty = (position.qty * BigInt(Math.floor(fraction * 1_000_000))) / 1_000_000n;
      if (qty > 0n) {
        orders.push({
          side: 'sell',
          symbol,
          qty,
          max_slippage_bps: CONFIG.slippageBps,
        });
      }
    }

    const minNotional = Number(BigInt(state.hello.fees.min_notional_quote_units));
    let cashLeft = Number(state.cash);
    for (const symbol of [...targets.keys()].sort()) {
      const goal = targets.get(symbol) ?? 0;
      const held = state.positions.get(symbol);
      const value = held ? Number(state.value(symbol, held.qty)) : 0;
      const room = Number(state.weightRoom(symbol));
      const spend = Math.min(goal - value, cashLeft, room);
      if (spend <= dust || spend < minNotional) continue;
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: BigInt(Math.floor(spend)),
        max_slippage_bps: CONFIG.slippageBps,
      });
      cashLeft -= spend;
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
