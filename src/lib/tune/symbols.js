/**
 * Pine 自動調參：多商品（純函式，不碰圖表與 DOM，可在 node 測試）。
 * 一組參數在每個商品各自評分，再合成一段成績；格式和 scoreResult() 相同，目標、評分偏好與 select() 都照舊使用。
 */

import { PF_CAP, DEFAULT_MIN_TRADES, scoreResult } from './score.js';

export const MAX_TUNE_SYMBOLS = 5;

const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const upper = (s) => String(s ?? '').trim().toUpperCase();
const tickerOf = (s) => upper(s).split(':').pop();
const BAD_CHARS = /[\s,，、;；"'`<>\\]/;

export const sameSymbol = (a, b) => upper(a) === upper(b);

/** asked 是要求切換的商品、shown 是圖表回報的名稱：TradingView 會補上或換掉交易所，不完整的代號也會補完（BTC → BTCUSD） */
export function isAskedSymbol(asked, shown) {
  if (!upper(asked) || !upper(shown)) return false;
  if (tickerOf(asked) === tickerOf(shown)) return true;
  return !upper(asked).includes(':') && tickerOf(shown).startsWith(tickerOf(asked));
}

/**
 * 使用者給的商品清單 -> [圖表目前的商品, ...其他]；去頭尾空白與重複，寫錯就丟出原因。
 * 沒有交易所的代號（ETHUSDT）和清單裡同代號的商品視為重複。
 */
export function normalizeSymbols(raw, home) {
  if (raw === undefined || raw === null) return [home];
  if (!Array.isArray(raw)) throw new Error('symbols 要是商品代號的陣列，例如 ["BINANCE:ETHUSDT"]。');
  const out = [home];
  raw.forEach((item, i) => {
    const s = typeof item === 'string' ? item.trim() : '';
    if (!s) throw new Error(`symbols 的第 ${i + 1} 個商品是空白或不是文字。`);
    if (s.length > 60 || BAD_CHARS.test(s) || s.startsWith(':') || s.endsWith(':')) {
      throw new Error(`symbols 的「${s.slice(0, 40)}」不是正確的商品代號，例如 BINANCE:ETHUSDT。`);
    }
    if (!out.some((o) => sameSymbol(o, s) || (!s.includes(':') && tickerOf(o) === tickerOf(s)))) out.push(s);
  });
  if (out.length > MAX_TUNE_SYMBOLS) {
    throw new Error(`最多 ${MAX_TUNE_SYMBOLS} 個商品（含圖表目前的 ${home}），收到 ${out.length} 個。`);
  }
  if (out.length > 1 && !upper(home)) throw new Error('讀不到圖表目前的商品，結束後無法切回，不執行多商品調參。');
  return out;
}

const cappedPf = (s) => (fin(s.pf) ? Math.min(s.pf, PF_CAP) : s.net > 0 ? PF_CAP : 1);

/**
 * 各商品同一段的成績（scoreResult() 的輸出，null＝讀不到）合成一段。
 * 交易數相加、勝率依交易數加權、淨利取平均、回撤取最差、PF 取封頂後的平均。
 * 交易數不到下限的商品算缺資料，不併入；超過一半缺資料就沒有分數。
 */
export function combineSegments(segs, kind = 'is', { minTradesBy, weights } = {}) {
  const list = Array.isArray(segs) ? segs : [];
  const min = fin(minTradesBy?.[kind]) ? minTradesBy[kind] : DEFAULT_MIN_TRADES[kind];
  const present = list.filter((s) => s && fin(s.n));
  const valid = present.filter((s) => s.n >= min);
  const used = valid.length ? valid : present; // 全部不足時只用來顯示，不會有分數
  const trades = used.reduce((sum, s) => sum + s.n, 0);
  const mean = (f) => (used.length ? used.reduce((sum, s) => sum + f(s), 0) / used.length : 0);
  const known = used.filter((s) => fin(s.winRate) && s.n > 0);
  const knownTrades = known.reduce((sum, s) => sum + s.n, 0);
  const out = scoreResult(
    {
      trades,
      pf: used.length ? mean(cappedPf) : null,
      net: mean((s) => s.net),
      dd: used.reduce((worst, s) => Math.max(worst, s.dd), 0),
      winRate: knownTrades ? known.reduce((sum, s) => sum + s.winRate * s.n, 0) / knownTrades : null,
      normalizerFallback: used.some((s) => s.normalizerFallback),
    },
    kind,
    { minTradesBy, weights },
  );
  if (!valid.length || (list.length - valid.length) * 2 > list.length) out.score = null;
  return out;
}

/** 有幾個商品的樣本外分數高於自己的原始設定；任一邊沒有分數就不算 */
export function countBeats(best, baseline) {
  const base = Array.isArray(baseline) ? baseline : [];
  const beat = base.filter((b) => {
    const mine = (best || []).find((r) => r.symbol === b.symbol)?.oos?.score;
    return fin(mine) && fin(b.oos?.score) && mine > b.oos.score;
  }).length;
  return { beat, total: base.length };
}

/** 各商品的逐筆損益換成各自資金的 %（R 不換算），再平均分配資金；給蒙地卡羅用 */
export function poolProfits(list, key) {
  return list.flatMap(({ profits, base }) => profits[key].map((p) => (p * (fin(base) && base > 0 ? 100 / base : 1)) / list.length));
}
