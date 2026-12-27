/**
 * Pine auto-tune: scoring and IS/OOS splitting (pure, no DOM / extension APIs; testable in node).
 *
 * Score per segment (T5):  score = wPf*(PFc-1) + wNet*NET - wDd*DD + wWin*(WINRATE-50)/10,  PFc = min(PF ?? 5, 5)
 *   - fewer trades than the segment minimum -> null (no score)
 *   - PF null means "no losing trade" (infinite) -> capped at PF_CAP
 *   - R units (signal rules, from computeStats): NET = totalR, DD = maxDrawdownR
 *   - % units (strategy trades): NET = net profit % of initial capital, DD = max drawdown % of the cumulative profit curve
 */

export const PF_CAP = 5;
export const DEFAULT_IS_RATIO = 0.7;
export const DEFAULT_MIN_TRADES = Object.freeze({ is: 10, oos: 5 });
export const DEFAULT_WEIGHTS = Object.freeze({ pf: 1.0, net: 0.1, dd: 0.15 });
/** Weight presets for the UI. balanced = DEFAULT_WEIGHTS with the win rate left out, so old scores stay identical. */
export const SCORE_PRESETS = Object.freeze({
  balanced: Object.freeze({ ...DEFAULT_WEIGHTS, win: 0 }),
  profit: Object.freeze({ pf: 0.5, net: 0.3, dd: 0.05, win: 0 }),
  lowdd: Object.freeze({ pf: 1.0, net: 0.05, dd: 0.5, win: 0 }),
  winrate: Object.freeze({ pf: 0.5, net: 0.05, dd: 0.1, win: 1.0 }),
});
export const TARGET_KEYS = Object.freeze(['winRate', 'net', 'pf', 'maxDd', 'minTrades']);

const fin = (v) => typeof v === 'number' && Number.isFinite(v);

/** Clamp a user-provided ratio into (0,1); anything invalid falls back to the default. */
export function normalizeIsRatio(r) {
  const v = Number(r);
  return fin(v) && v > 0 && v < 1 ? v : DEFAULT_IS_RATIO;
}

/** Merge partial weights { pf, net, dd, win } over the defaults (non-finite or negative values are ignored). */
export function normalizeWeights(w) {
  const out = { ...SCORE_PRESETS.balanced };
  if (w && typeof w === 'object') {
    for (const k of Object.keys(out)) if (fin(w[k]) && w[k] >= 0) out[k] = w[k];
  }
  return out;
}

/**
 * Score one segment. m = { trades, pf, net, dd, winRate } (pf may be null = infinite; winRate in percent, unknown = no win term).
 * Returns a number, or null when the segment has too few trades or net/dd is not finite.
 */
export function scoreSegment(m, opts = {}) {
  if (!m || !fin(m.trades)) return null;
  const minTrades = fin(opts.minTrades) ? opts.minTrades : DEFAULT_MIN_TRADES.is;
  if (m.trades < minTrades) return null;
  if (!fin(m.net) || !fin(m.dd)) return null;
  const w = normalizeWeights(opts.weights);
  // 沒有虧損交易時 pf 為 null：有獲利才算滿分，全部打平不加分
  const pf = m.pf === null || m.pf === undefined ? (m.net > 0 ? PF_CAP : 1) : Number(m.pf);
  if (Number.isNaN(pf)) return null;
  const pfc = Math.min(pf, PF_CAP);
  const score = w.pf * (pfc - 1) + w.net * m.net - w.dd * m.dd;
  return w.win > 0 && fin(m.winRate) ? score + (w.win * (m.winRate - 50)) / 10 : score;
}

/** computeStats() output (R units) -> { trades, pf, net, dd, winRate } (winRate: fraction -> percent). */
export function metricsFromStats(stats) {
  const s = stats || {};
  return {
    trades: s.trades ?? 0,
    pf: s.profitFactor ?? null,
    net: s.totalR ?? 0,
    dd: s.maxDrawdownR ?? 0,
    winRate: fin(s.winRate) ? s.winRate * 100 : null,
  };
}

/** Segment result = metrics + score. kind: 'is' | 'oos' picks the default minimum trade count. */
export function scoreResult(metrics, kind, opts = {}) {
  const minTrades = fin(opts.minTrades)
    ? opts.minTrades
    : (opts.minTradesBy && fin(opts.minTradesBy[kind]) ? opts.minTradesBy[kind] : DEFAULT_MIN_TRADES[kind] ?? DEFAULT_MIN_TRADES.is);
  return {
    score: scoreSegment(metrics, { minTrades, weights: opts.weights }),
    n: metrics?.trades ?? 0,
    pf: metrics?.pf ?? null,
    net: metrics?.net ?? 0,
    dd: metrics?.dd ?? 0,
    winRate: metrics?.winRate ?? null,
    ...(metrics?.normalizerFallback ? { normalizerFallback: true } : {}),
  };
}

// ───────────────────────── user targets ─────────────────────────

/**
 * User goals -> only the keys that are set: { winRate (min %), net (min), pf (min), maxDd (max), minTrades (min, whole number) }.
 * Form values may be strings. Empty, null, NaN, non-finite or meaningless (negative win rate / PF, minTrades <= 0) = not set.
 * A drawdown typed as -20 means 20; a win rate above 100 becomes 100; minTrades is rounded up.
 */
export function normalizeTargets(t) {
  const out = {};
  if (!t || typeof t !== 'object') return out;
  for (const k of TARGET_KEYS) {
    const raw = t[k];
    if (typeof raw !== 'number' && (typeof raw !== 'string' || !raw.trim())) continue;
    let v = Number(raw);
    if (!fin(v)) continue;
    if (k === 'maxDd') v = Math.abs(v);
    else if (k === 'minTrades') v = Math.ceil(v);
    else if (k === 'winRate') v = Math.min(100, v);
    if (k !== 'net' && v < 0) continue;
    if (k === 'minTrades' && v === 0) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Goals for the out-of-sample period alone. Net profit grows with time, so its goal is scaled by the length of the two
 * periods: net * (1 - isRatio) / isRatio (20 % at 70/30 -> about 8.6 %). minTrades is only a goal for the in-sample segment.
 */
export function oosTargets(targets, isRatio = DEFAULT_IS_RATIO) {
  const out = normalizeTargets(targets);
  delete out.minTrades;
  const r = normalizeIsRatio(isRatio);
  if ('net' in out) out.net = (out.net * (1 - r)) / r;
  return out;
}

/**
 * Compare a segment (scoreResult() output, or metrics with `trades`) with the targets.
 * Returns { set, met, all, misses: [{ key, want, got }], shortfall }: set / met are counts, all = every checked target is met
 * (true when none is set), shortfall = sum of the relative misses, each 0..1 (a value that is missing counts as 1).
 * kind 'oos' uses oosTargets(): no minTrades, net goal scaled to the shorter period (pass the isRatio of the split).
 */
export function checkTargets(seg, targets, kind = 'is', isRatio = DEFAULT_IS_RATIO) {
  const want = kind === 'oos' ? oosTargets(targets, isRatio) : normalizeTargets(targets);
  const s = seg || {};
  const got = { winRate: s.winRate, net: s.net, pf: s.pf, maxDd: s.dd, minTrades: s.n ?? s.trades };
  const misses = [];
  let set = 0;
  let shortfall = 0;
  for (const key of TARGET_KEYS) {
    if (!(key in want)) continue;
    set++;
    const w = want[key];
    const g = fin(got[key]) ? got[key] : null;
    // 沒有虧損交易時 pf 為 null（無窮大）：有獲利就算達標
    if (key === 'pf' && g === null && s.net > 0) continue;
    const gap = g === null ? Infinity : key === 'maxDd' ? g - w : w - g;
    // 剛好達標不能因為浮點誤差被算成未達（29/50 會算成 57.99999999999999 %）
    if (gap <= 1e-9 * Math.max(1, Math.abs(w))) continue;
    misses.push({ key, want: w, got: g });
    shortfall += Math.min(1, gap / (Math.abs(w) || 1));
  }
  return { set, met: set - misses.length, all: misses.length === 0, misses, shortfall };
}

// 壓到 (-1, 1) 之間；比 tanh 慢飽和，分數很大時仍分得出高低
const squash = (x) => x / (10 + Math.abs(x));

/**
 * One number for the optimizer, always inside (-6, 1.5). All targets met (or none set): 0.5 .. 1.5, ordered by score.
 * Any miss: -shortfall, equal shortfalls ordered by score. null when the segment has no score.
 * The score is recomputed when `weights` is given, else seg.score is used.
 */
export function objective(seg, { weights, targets } = {}) {
  if (!seg || seg.score === null) return null;
  const m = { ...seg, trades: seg.n ?? seg.trades };
  const score = weights || !fin(seg.score) ? scoreSegment(m, { minTrades: fin(seg.score) ? 0 : undefined, weights }) : seg.score;
  if (!fin(score)) return null;
  const c = checkTargets(seg, targets);
  return c.all ? 1 + 0.5 * squash(score) : -c.shortfall + 1e-9 * squash(score);
}

// ───────────────────────── split by index (signal rules) ─────────────────────────

/** split = floor(n * isRatio); IS = items[0,split), OOS = items[split,n). */
export function splitIndex(n, isRatio = DEFAULT_IS_RATIO) {
  return Math.floor(n * normalizeIsRatio(isRatio));
}

export function splitBarsByIndex(bars, isRatio = DEFAULT_IS_RATIO) {
  const arr = Array.isArray(bars) ? bars : [];
  const split = splitIndex(arr.length, isRatio);
  return { split, is: arr.slice(0, split), oos: arr.slice(split) };
}

// ───────────────────────── split by time (strategy trades) ─────────────────────────

/** 在切割點之前就平倉。跨過切割點的交易，損益已含樣本外的走勢，兩邊都不算。沒有平倉時間的視為已平倉 */
export const closedBy = (t, splitTime) => !(fin(t.exitTime) && t.exitTime > splitTime);

/**
 * T_split = t0 + isRatio * (tLast - t0), t0 = earliest trade entryTime, tLast = last bar time.
 * A trade is IS when entryTime < T_split. Trades without a finite entryTime are dropped (reported in `dropped`).
 * If tLast is missing/not after t0, T_split = t0 (everything is OOS) and `degenerate` is true.
 */
export function splitTradesByTime(trades, tLast, isRatio = DEFAULT_IS_RATIO) {
  const list = Array.isArray(trades) ? trades : [];
  const ok = list.filter((t) => t && fin(t.entryTime));
  const dropped = list.length - ok.length;
  if (!ok.length) return { splitTime: null, t0: null, is: [], oos: [], dropped, degenerate: true };
  let t0 = Infinity;
  for (const t of ok) if (t.entryTime < t0) t0 = t.entryTime;
  const ratio = normalizeIsRatio(isRatio);
  const degenerate = !fin(tLast) || tLast <= t0;
  const splitTime = degenerate ? t0 : t0 + ratio * (tLast - t0);
  const is = [];
  const oos = [];
  for (const t of ok) {
    if (t.entryTime >= splitTime) oos.push(t);
    else if (closedBy(t, splitTime)) is.push(t);
  }
  return { splitTime, t0, is, oos, dropped, degenerate };
}

// ───────────────────────── strategy trades -> metrics (% units) ─────────────────────────

function median(vals) {
  if (!vals.length) return 0;
  const s = vals.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Metrics for a list of strategy trades { profit } (profit in account currency).
 * NET = sum(profit) / base * 100; DD = max peak-to-trough fall of the cumulative profit curve / base * 100
 * (curve starts at 0, so a loss from the start counts). base = opts.initialCapital when > 0, otherwise the
 * fallback normalizer 10 x median |profit| and `normalizerFallback: true`.
 * PF = gross win / gross loss, null when there is no losing trade. winRate = % of trades with profit > 0 (null without trades).
 */
export function strategyMetrics(trades, opts = {}) {
  const list = (Array.isArray(trades) ? trades : []).filter((t) => t && fin(t.profit));
  let grossWin = 0;
  let grossLoss = 0;
  let cum = 0;
  let peak = 0;
  let dd = 0;
  let wins = 0;
  for (const t of list) {
    if (t.profit > 0) {
      wins++;
      grossWin += t.profit;
    } else if (t.profit < 0) grossLoss += -t.profit;
    cum += t.profit;
    if (cum > peak) peak = cum;
    if (peak - cum > dd) dd = peak - cum;
  }
  let base = Number(opts.initialCapital);
  let normalizerFallback = false;
  if (!(fin(base) && base > 0)) {
    base = 10 * median(list.map((t) => Math.abs(t.profit)));
    normalizerFallback = true;
  }
  const out = {
    trades: list.length,
    pf: grossLoss > 0 ? grossWin / grossLoss : null,
    net: base > 0 ? (cum / base) * 100 : 0,
    dd: base > 0 ? (dd / base) * 100 : 0,
    winRate: list.length ? (wins / list.length) * 100 : null,
  };
  if (normalizerFallback) out.normalizerFallback = true;
  return out;
}

/**
 * Strategy trades -> { is, oos, split } results, each {score,n,pf,net,dd,winRate}.
 * The same base (initial capital or the fallback normalizer computed over ALL trades) is used for both segments.
 */
export function evaluateStrategyTrades(trades, { tLast, isRatio, initialCapital, minTrades, weights } = {}) {
  const sp = splitTradesByTime(trades, tLast, isRatio);
  let base = Number(initialCapital);
  let fallback = false;
  if (!(fin(base) && base > 0)) {
    const all = [...sp.is, ...sp.oos].filter((t) => fin(t.profit));
    base = 10 * median(all.map((t) => Math.abs(t.profit)));
    fallback = true;
  }
  const mk = (list, kind) => {
    const m = strategyMetrics(list, { initialCapital: base > 0 ? base : undefined });
    if (fallback) m.normalizerFallback = true;
    else delete m.normalizerFallback;
    return scoreResult(m, kind, { minTradesBy: minTrades, weights });
  };
  return { is: mk(sp.is, 'is'), oos: mk(sp.oos, 'oos'), split: { time: sp.splitTime, degenerate: sp.degenerate, dropped: sp.dropped } };
}
