/**
 * Pine auto-tune: Monte Carlo robustness check of a list of trades (pure, node-testable).
 *
 * The trades that really happened are only one order of one sample. Drawing them again with replacement many times shows
 * how much of the result could be luck: the spread of net profit, drawdown and win rate, and how often the goals still hold.
 */
import { checkTargets, normalizeTargets } from './score.js';
import { mulberry32 } from './search.js';

export const MIN_SIM_TRADES = 10;

const fin = (v) => typeof v === 'number' && Number.isFinite(v);

/** Percentile p (0..1) of a sorted array, linear between neighbours. */
function percentile(sorted, p) {
  const at = p * (sorted.length - 1);
  const i = Math.floor(at);
  const j = Math.min(sorted.length - 1, i + 1);
  return sorted[i] + (sorted[j] - sorted[i]) * (at - i);
}

/**
 * Bootstrap simulation. profits = profit per trade in time order (account currency or R).
 * opts.base: capital; net and dd are then % of it. Null / not positive -> raw unit of `profits`.
 * opts.blockSize: trades drawn together as neighbours (1 = one by one); larger blocks keep losing streaks as they were.
 * opts.targets: user goals (see normalizeTargets); minTrades is ignored, every run has the same number of trades.
 * Returns { runs, n, net: {p5,p50,p95}, dd: {p50,p95}, winRate: {p5,p50,p95}, probProfit, probTargets },
 * probabilities 0..1, probTargets null when no goal is set; dd.p95 is the bad end. Null with fewer than MIN_SIM_TRADES trades.
 */
export function simulateTrades(profits, { base = null, runs = 1000, seed = 1, targets, blockSize = 1 } = {}) {
  const list = (Array.isArray(profits) ? profits : []).filter(fin);
  const n = list.length;
  if (n < MIN_SIM_TRADES) return null;
  const count = Math.max(1, Math.floor(Number(runs)) || 1000);
  const block = Math.min(n, Math.max(1, Math.floor(Number(blockSize)) || 1));
  const unit = fin(base) && base > 0 ? 100 / base : 1;
  const goals = normalizeTargets(targets);
  delete goals.minTrades;
  const hasGoals = Object.keys(goals).length > 0;
  const rnd = mulberry32(seed);
  const nets = new Float64Array(count);
  const dds = new Float64Array(count);
  const wins = new Float64Array(count);
  let profitable = 0;
  let reached = 0;
  for (let r = 0; r < count; r++) {
    let cum = 0;
    let peak = 0;
    let dd = 0;
    let won = 0;
    let grossWin = 0;
    let grossLoss = 0;
    let at = 0;
    for (let i = 0; i < n; i++) {
      // 區塊頭尾相接，每筆交易被抽到的機會相同
      at = i % block === 0 ? Math.floor(rnd() * n) : (at + 1) % n;
      const p = list[at];
      if (p > 0) {
        won++;
        grossWin += p;
      } else grossLoss -= p;
      cum += p;
      if (cum > peak) peak = cum;
      if (peak - cum > dd) dd = peak - cum;
    }
    nets[r] = cum * unit;
    dds[r] = dd * unit;
    wins[r] = (won / n) * 100;
    if (cum > 0) profitable++;
    if (hasGoals) {
      const seg = { net: nets[r], dd: dds[r], winRate: wins[r], pf: grossLoss > 0 ? grossWin / grossLoss : null };
      if (checkTargets(seg, goals).all) reached++;
    }
  }
  nets.sort();
  dds.sort();
  wins.sort();
  return {
    runs: count,
    n,
    net: { p5: percentile(nets, 0.05), p50: percentile(nets, 0.5), p95: percentile(nets, 0.95) },
    dd: { p50: percentile(dds, 0.5), p95: percentile(dds, 0.95) },
    winRate: { p5: percentile(wins, 0.05), p50: percentile(wins, 0.5), p95: percentile(wins, 0.95) },
    probProfit: profitable / count,
    probTargets: hasGoals ? reached / count : null,
  };
}
