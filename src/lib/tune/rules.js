/**
 * Pine 自動調參：多條件進場規則（純函式，可用 node 測試）。
 *
 * ruleSet = { long: [cond], short: [cond] }（任一邊可空，不可兩邊都空）
 * cond = { plot, op, ref }：op 同 signals.js 的 SIGNAL_OPS；ref 是數值或線圖名稱，nonzero 沒有 ref。
 * 同一邊的條件要在同一根 K 線全部成立；只在第一次全部成立的那根進場，要等某個條件不成立後才會再進場。
 * 做多、做空各自回測，再依出場時間合併計算。
 */
import { runBacktestOnSignals, normalizeSpec, computeStats } from '../analysis/backtest.js';
import { splitIndex, normalizeIsRatio, metricsFromStats, scoreResult, DEFAULT_IS_RATIO } from './score.js';
import { SIGNAL_OPS, normalizeRule, buildRuleSignals } from './signals.js';

export const MAX_CONDITIONS = 4;

const SIDES = ['long', 'short'];
const SIDE_NAME = { long: '做多', short: '做空' };

const fin = (v) => typeof v === 'number' && Number.isFinite(v);

function normalizeCondition(raw, side, where) {
  const c = raw && typeof raw === 'object' ? raw : {};
  if (typeof c.plot !== 'string' || !c.plot) return { error: `${where}：請選線圖` };
  if (!SIGNAL_OPS.includes(c.op)) return { error: `${where}：請選條件` };
  if (c.op !== 'nonzero' && !(fin(c.ref) || (typeof c.ref === 'string' && c.ref.trim() !== ''))) {
    return { error: `${where}：請填數值，或選另一條線圖` };
  }
  const { rule, error } = normalizeRule({ plot: c.plot, op: c.op, ref: c.ref, side });
  if (error) return { error: `${where}：內容不正確` };
  const cond = { plot: rule.plot, op: rule.op };
  if (rule.op !== 'nonzero') cond.ref = rule.ref;
  return { cond };
}

/** 驗證規則；回傳 { ruleSet } 或 { error }。也接受舊的單一規則 { plot, op, ref, side, edge }（一律只在剛成立時進場）。 */
export function normalizeRuleSet(raw) {
  if (!raw || typeof raw !== 'object') return { error: '請至少填一邊（做多或做空）的條件' };
  let src = raw;
  if (!('long' in raw) && !('short' in raw) && 'plot' in raw) {
    if (!SIDES.includes(raw.side)) return { error: '單一規則要指定做多（long）或做空（short）' };
    src = { [raw.side]: [raw] };
  }
  const ruleSet = { long: [], short: [] };
  for (const side of SIDES) {
    const list = src[side] ?? [];
    if (!Array.isArray(list)) return { error: `${SIDE_NAME[side]}的條件格式不對` };
    if (list.length > MAX_CONDITIONS) return { error: `${SIDE_NAME[side]}最多 ${MAX_CONDITIONS} 個條件` };
    for (let i = 0; i < list.length; i++) {
      const r = normalizeCondition(list[i], side, `${SIDE_NAME[side]}第 ${i + 1} 個條件`);
      if (r.error) return r;
      ruleSet[side].push(r.cond);
    }
  }
  if (!ruleSet.long.length && !ruleSet.short.length) return { error: '請至少填一邊（做多或做空）的條件' };
  return { ruleSet };
}

/** 規則用到的所有線圖名稱（不重複） */
export function rulePlots(ruleSet) {
  const names = new Set();
  for (const side of SIDES) {
    for (const c of ruleSet?.[side] || []) {
      if (typeof c?.plot === 'string' && c.plot) names.add(c.plot);
      if (c?.op !== 'nonzero' && typeof c?.ref === 'string' && c.ref) names.add(c.ref);
    }
  }
  return [...names];
}

/** 一邊的進場訊號：所有條件同時成立的第一根。條件列表不可為空。 */
function sideSignals(bars, series, conds, side) {
  const all = new Uint8Array(bars.length).fill(1);
  for (const c of conds) {
    const s = buildRuleSignals(bars, series, { ...c, side });
    for (let i = 0; i < all.length; i++) all[i] &= s[i];
  }
  const sig = new Uint8Array(all.length);
  for (let i = 0; i < all.length; i++) sig[i] = all[i] && !(i > 0 && all[i - 1]) ? 1 : 0;
  return sig;
}

const barOk = (b) => b && fin(b.open) && fin(b.high) && fin(b.low) && fin(b.close);

/**
 * 回測一組規則；樣本內外的切法與 params 同 signals.js 的 evaluateRule。
 * 回傳 { is, oos, split, spec, tradesIs, tradesOos } 或 { error }；trades* 是依出場時間排列的每筆 R。
 * 兩邊都有規則時 spec.side 是 'both'。
 */
export function evaluateRuleSet(bars, series, ruleSet, params = {}) {
  const nr = normalizeRuleSet(ruleSet);
  if (nr.error) return { error: nr.error };
  const sides = SIDES.filter((s) => nr.ruleSet[s].length);

  const srcBars = Array.isArray(bars) ? bars : [];
  const keep = [];
  for (let i = 0; i < srcBars.length; i++) if (barOk(srcBars[i])) keep.push(i);
  const cleanBars = keep.map((i) => srcBars[i]);
  const cleanSeries = {};
  for (const k of Object.keys(series || {})) {
    const s = series[k];
    if (Array.isArray(s)) cleanSeries[k] = keep.map((i) => (i < s.length ? s[i] : null));
  }

  const runs = [];
  for (const side of sides) {
    // entry 只是佔位（訊號另外提供）；實際只用到 side / stop / target / maxBars
    const norm = normalizeSpec({
      entry: { type: 'close_above', value: 0 },
      side,
      stop: params.stop,
      target: params.target,
      maxBars: params.maxBars,
    });
    if (norm.error) return { error: norm.error };
    try {
      runs.push({ spec: norm.spec, sig: sideSignals(cleanBars, cleanSeries, nr.ruleSet[side], side) });
    } catch (e) {
      return { error: e.message };
    }
  }

  const n = cleanBars.length;
  const split = splitIndex(n, normalizeIsRatio(params.isRatio ?? DEFAULT_IS_RATIO));
  const segment = (lo, hi) => {
    const slice = cleanBars.slice(lo, hi);
    return runs
      .flatMap((r) => runBacktestOnSignals(slice, r.sig.slice(lo, hi), r.spec).trades)
      .sort((a, b) => a.exitIdx - b.exitIdx || a.entryIdx - b.entryIdx);
  };
  const isTrades = segment(0, split);
  const oosTrades = segment(split, n);
  const mt = params.minTrades || {};
  const mk = (trades, kind) =>
    scoreResult(metricsFromStats(computeStats(trades)), kind, { minTradesBy: mt, weights: params.weights });
  return {
    is: mk(isTrades, 'is'),
    oos: mk(oosTrades, 'oos'),
    split,
    spec: runs.length > 1 ? { ...runs[0].spec, side: 'both' } : runs[0].spec,
    tradesIs: isTrades.map((t) => t.r),
    tradesOos: oosTrades.map((t) => t.r),
  };
}
