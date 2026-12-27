/**
 * Pine 自動調參的執行器（側邊欄按鈕與 AI 的 tune_inputs 工具共用；不碰 DOM，可在 node 測試）。
 *
 * 安全規則（tuneloop T2/T3/T8）：
 *   - 第一次修改前先把原始設定寫入 chrome.storage.local（cp_tune_backup）；已有備份時拒絕開始。
 *   - 不論成功、停止或出錯，都還原原始設定並重新讀回比對；比對一致才刪備份，否則保留。
 *   - 同一時間只有一個調參（模組層級的鎖，按鈕與工具共用）。
 *   - 多商品：備份多記原始商品與商品清單，結束時先切回原始商品再還原參數；使用者自己切走的圖表不切。
 *     切換後要確認資料已換成新商品的才評分，否則那個商品算缺資料。
 */

import { createSearch, select, rangeOf, stepOf, MAX_TUNE_INPUTS, SEARCH_METHODS } from './search.js';
import {
  splitTradesByTime, closedBy, strategyMetrics, scoreResult, normalizeIsRatio, DEFAULT_MIN_TRADES,
  SCORE_PRESETS, TARGET_KEYS, normalizeWeights, normalizeTargets, checkTargets, oosTargets, objective, PF_CAP,
} from './score.js';
import { normalizeSymbols, isAskedSymbol, combineSegments, countBeats, poolProfits } from './symbols.js';
import { evaluateRule, buildRuleSignals, alignSeriesByTime, normalizeRule } from './signals.js';
import { normalizeRuleSet, rulePlots, evaluateRuleSet } from './rules.js';
import { simulateTrades, MIN_SIM_TRADES } from './montecarlo.js';
import { runBacktestOnSignals } from '../analysis/backtest.js';
import { listInputs, setDefaults } from './source-defaults.js';

export const TUNE_BACKUP_KEY = 'cp_tune_backup';
export const TUNE_LIMITS = Object.freeze({
  ui: Object.freeze({ trials: 40, maxTrials: 120, minutes: 10, maxMinutes: 60 }),
  tool: Object.freeze({ trials: 30, maxTrials: 30, minutes: 3, maxMinutes: 3 }),
  d6MaxTrials: 15,
});
export const TUNE_METHODS = SEARCH_METHODS;

const MIN_TRIAL_GAP_MS = 1500;
const MAX_CONSECUTIVE_ERRORS = 3;
const MAX_DEAD_SWITCHES = 3; // 連續幾次切換商品都沒載入，就當作 TradingView 已停止傳送資料
const UNCHANGED_REREAD_MS = 1000;
const HISTORY_BARS = 500;
const D6_WAIT_MS = 15000;
const D6_SETTLE_MS = 2000;
const PROPOSER_TIMEOUT_MS = 60000;
const MAX_BASELINE_READS = 3; // 讀原始設定時遇到斷線，每個商品最多讀幾次
const RELOAD_WAIT_MS = 15000; // 恢復連線後，等報告與 K 線重新載入的上限
const FLAPPING_MSG = 'TradingView 連線反覆中斷';
const OFFLINE_MSG = 'TradingView 的連線已中斷，圖表沒有再收到資料。請看圖表上有沒有登入或升級的視窗，重新整理頁面後再試。';
const OFFLINE_WAIT_MS = 30000; // 連線中斷後，等 TradingView 自己重新連線的上限
const SYMBOL_DATA_WAIT_MS = 15000; // 切換商品後等資料換新的上限
const SYMBOL_STABLE_MS = 1000; // 連續兩次讀到相同資料的間隔
const SWITCH_BARS = 300; // 切換商品後 TradingView 先載入的 K 線根數；看得到更多時才再補
const REPORT_LAG_MS = 2000; // K 線變多後，等回測報告重算的時間
const HISTORY_WAIT_MS = 10000; // 切換商品後歷史會分批載入（實測先 300 根再 500 根）：偏短時最多等這麼久
const SYMBOL_EMPTY_WAIT_MS = 6000; // 一直沒有成交／數值就不再等
const SYMBOL_ANSWER_MS = 45000; // 送出切換後，這麼久內都可能收到那個商品遲來的資料
const LATE_SWITCH_MS = 20000; // 切換逾時後，這麼久內圖表都可能才跳過去
const LATE_SWITCH_STOP_MS = 5000; // 使用者按了停止：最多再等這麼久

const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const defaultStorage = () => globalThis.chrome?.storage?.local || null;

// 整個側邊欄共用一把鎖：調參、套用、還原不可同時進行
let lock = null;
export const isTuneRunning = () => lock !== null;

/** 停止目前的調參（不論由按鈕或工具啟動） */
export function stopTune() {
  if (!lock) return false;
  lock.stopped = true;
  lock.abort.abort();
  return true;
}

function acquire(kind) {
  if (lock) return null;
  lock = { kind, stopped: false, abort: new AbortController() };
  return lock;
}

const BUSY_MSG = '已有一個調參作業在執行中，同一時間只能有一個。';

class Stopped extends Error {}
/** 不該重試的錯誤：立刻結束整個搜尋 */
class Fatal extends Error {
  constructor(message, reason) {
    super(message);
    this.reason = reason;
  }
}

/** 多商品：時間用完，放棄做到一半的試驗 */
class TimeUp extends Error {}
/** 已還原，但逾時的切換還沒有結果：再試一次也沒用，保留備份 */
class SwitchPending extends Error {}
/** 多商品：這些錯誤結束整個調參，其他的只算「這個商品缺資料」 */
const endsRun = (err) => err instanceof Stopped || err instanceof TimeUp || (err instanceof Fatal && err.reason !== 'unsupported');

// ───────────────────────── 頁面呼叫與備份 ─────────────────────────

/**
 * 第一次成功的呼叫決定圖表分頁，之後都指定同一個分頁：使用者切到另一個 TradingView 分頁，
 * 試驗與還原也不會跑到別的圖表。call.tab.id 可先指定（還原、套用）。
 */
function makeCall(execOnChart, tabId = null) {
  const tab = { id: tabId ?? null };
  const call = async (name, params = {}) => {
    let out;
    try {
      out = tab.id === null ? await execOnChart(name, params) : await execOnChart(name, params, { tabId: tab.id });
    } catch (err) {
      throw new Error(err?.message || String(err));
    }
    if (!out || out.status === 'error') {
      throw Object.assign(new Error(out?.result?.error || `${name} 執行失敗`), out?.tabGone && { tabGone: true });
    }
    if (tab.id === null && out.tabId != null) tab.id = out.tabId;
    return out.result || {};
  };
  call.tab = tab;
  return call;
}

export async function readTuneBackup(storage = defaultStorage()) {
  const got = await storage.get(TUNE_BACKUP_KEY);
  return got?.[TUNE_BACKUP_KEY] || null;
}

async function writeBackup(storage, backup) {
  await storage.set({ [TUNE_BACKUP_KEY]: backup });
}

/** 寫入本次的備份；別的作業留下的備份絕不覆蓋 */
async function saveOwnBackup(storage, backup) {
  const cur = await readTuneBackup(storage);
  if (!cur || cur.runId === backup.runId) await writeBackup(storage, backup);
}

/** 只刪自己那一份備份 */
async function deleteBackup(storage, runId) {
  const cur = await readTuneBackup(storage);
  if (cur && cur.runId === runId) await storage.remove(TUNE_BACKUP_KEY);
}

const sameValues = (inputs, values) => Object.entries(values).every(([id, v]) => inputs.get(id) === v);
const normCode = (s) => String(s ?? '').replace(/\r\n/g, '\n').trimEnd();

async function readInputMap(call, studyId) {
  const res = await call('get_study_inputs', { study_id: studyId });
  return { name: res.name, list: res.inputs || [], map: new Map((res.inputs || []).map((i) => [i.id, i.value])) };
}

/** 以 id 找指標；備援路徑重新加到圖表後 id 可能改變，才允許用唯一的同名指標 */
async function resolveStudy(call, studyId, name, byName) {
  const studies = (await call('get_studies', {})).studies || [];
  if (studies.some((s) => s.id === studyId)) return studyId;
  if (byName) {
    const same = studies.filter((s) => s.name === name);
    if (same.length === 1) return same[0].id;
  }
  throw new Error(`圖表上找不到指標「${name}」（id ${studyId}）`);
}

async function readPineSource(call) {
  let res = await call('pine_read_script', { internal: true });
  let code = String(res.code ?? '');
  for (let i = 0; res.truncated && res.next_start_line && i < 100; i++) {
    res = await call('pine_read_script', { internal: true, start_line: res.next_start_line });
    code += `\n${res.code ?? ''}`;
  }
  if (res.truncated) throw new Error('腳本太長，無法完整讀取。');
  if (fin(res.total_lines) && code.split('\n').length !== res.total_lines) throw new Error('腳本讀取不完整。');
  if (!code.trim()) throw new Error('Pine 編輯器沒有程式碼。');
  return code;
}

async function writePine(call, code) {
  await call('pine_set_script', { code });
  const added = await call('pine_add_to_chart', {});
  if (!added.clicked) throw new Error(`無法把腳本加到圖表：${added.reason || '找不到按鈕'}`);
}

/** 等到圖表上的參數值等於 wanted（備援路徑用），回傳指標 id */
async function waitValues(call, { studyId, studyName, wanted, now, sleep, stopped }) {
  const t0 = now();
  for (;;) {
    if (stopped?.()) throw new Stopped();
    let id = null;
    try {
      id = await resolveStudy(call, studyId, studyName, true);
      const cur = await readInputMap(call, id);
      if (sameValues(cur.map, wanted)) return id;
    } catch (err) {
      if (now() - t0 >= D6_WAIT_MS) throw err;
    }
    if (now() - t0 >= D6_WAIT_MS) throw new Error('新的預設值沒有套用到圖表上的指標（可能手動改過參數）。');
    await sleep(1000);
  }
}

/**
 * 使用者可能點到同一分頁的另一個圖表窗格：找到指標所在的窗格並切過去。
 * 回傳原本的窗格編號（還原後切回）；不需要切換或找不到時回傳 null。
 */
async function focusStudyPane(call, backup) {
  const has = async () =>
    ((await call('get_studies', {})).studies || []).some((s) => s.id === backup.studyId || (backup.codeWritten && s.name === backup.studyName));
  if (await has()) return null;
  const all = await call('get_all_charts', {});
  if (!(all.count > 1)) return null;
  let found = false;
  try {
    for (let i = 0; i < all.count && !found; i++) {
      if (i === all.activeIndex) continue;
      await call('set_active_chart', { index: i });
      found = await has();
    }
  } finally {
    if (!found) await call('set_active_chart', { index: all.activeIndex });
  }
  return found ? all.activeIndex : null;
}

/**
 * 改寫腳本會讓圖表參數跟著程式碼的預設值走。回傳無法保證還原的參數名稱：
 * 在程式碼裡找不到唯一對應、讀不出預設值，或預設值和圖表上的值不同。
 */
function unsafeForRewrite(code, list) {
  const found = listInputs(code);
  return list
    .filter((i) => {
      const hits = found.filter((r) => r.title === i.name || r.varName === i.name);
      return hits.length !== 1 || !hits[0].literal || hits[0].defval !== i.value;
    })
    .map((i) => i.name);
}

/** 沒有在調的參數（id → 值），備援還原後要一起核對 */
const untuned = (list, ids) => Object.fromEntries(list.filter((i) => !ids.includes(i.id)).map((i) => [i.id, i.value]));

/** 依備份還原一次並重新讀回比對；不一致就丟出原因 */
async function restoreOnce(call, backup, { now, sleep }) {
  const d6 = !!backup.codeWritten;
  let studyId = await resolveStudy(call, backup.studyId, backup.studyName, d6).catch((err) => {
    // 移除後重新加入的指標 id 不同，備份對不上，再按幾次還原都一樣
    if (/找不到指標/.test(err.message)) err.message += '。如果你已移除或重新加入這個指標，請自行確認參數，再按「捨棄備份」';
    throw err;
  });
  const before = await readInputMap(call, studyId);
  if (before.name !== backup.studyName) throw new Error(`id ${studyId} 現在是「${before.name}」，不是備份的「${backup.studyName}」`);
  if (d6) {
    await writePine(call, backup.code);
    studyId = await waitValues(call, { studyId, studyName: backup.studyName, wanted: backup.inputs, now, sleep });
    if (normCode(await readPineSource(call)) !== normCode(backup.code)) throw new Error('編輯器內容與備份的程式碼不一致');
    const cur = await readInputMap(call, studyId);
    const moved = cur.list.filter((i) => backup.others && i.id in backup.others && backup.others[i.id] !== i.value);
    if (moved.length) {
      const text = moved.map((i) => `${i.name} 原本是 ${backup.others[i.id]}，現在是 ${i.value}`).join('、');
      throw new Error(`調參的參數已改回，但其他參數不同，請手動改回：${text}`);
    }
  } else {
    let failed = null;
    try {
      await call('set_study_inputs', { study_id: studyId, values: backup.inputs });
    } catch (err) {
      failed = err;
    }
    // 不論呼叫結果如何，以重新讀回的值為準
    const after = await readInputMap(call, studyId);
    if (!sameValues(after.map, backup.inputs)) throw failed || new Error('重新讀回的參數值與原始值不同');
  }
}

const symbolNow = async (call) => (await call('get_symbol_interval', {})).symbol;

/** 圖表停在這次調參用的商品（unresolved：還沒切換過，不知道 TradingView 會用哪個交易所） */
const isTunedSymbol = (backup, shown) =>
  (backup.symbols || []).includes(shown) || (backup.unresolved || []).some((s) => isAskedSymbol(s, shown));

/** 多商品：切回原本的商品。使用者自己切到清單以外的商品就不動，回傳說明 */
async function returnSymbol(call, backup, sameChart) {
  const moved = (shown) => (isTunedSymbol(backup, shown) ? '' : `圖表已切到調參以外的商品 ${shown}，沒有切回原本的 ${backup.symbol}。`);
  const from = await symbolNow(call);
  if (from === backup.symbol) return '';
  if (moved(from)) return moved(from);
  // 指標不在這個窗格，而且無法確定是哪個窗格：不能切換別人的圖表
  const studies = (await call('get_studies', {})).studies || [];
  if (!studies.some((s) => s.id === backup.studyId) && (sameChart || (await call('get_all_charts', {})).count > 1)) {
    throw new Error(`找不到指標「${backup.studyName}」所在的圖表，沒有切換商品`);
  }
  // 上面查詢的時候使用者可能剛切走：切換前最後確認一次
  const latest = await symbolNow(call);
  if (latest !== backup.symbol && moved(latest)) return moved(latest);
  let failed = null;
  let settled = false;
  try {
    settled = (await call('change_symbol', { symbol: backup.symbol })).settled === true;
  } catch (err) {
    failed = err;
  }
  await checkSymbol(call, backup, failed);
  backup.unloaded = !settled;
  delete backup.late; // 新的切換完成，之前逾時的切換就作廢
  return '';
}

/** 有逾時的切換（backup.late）：圖表可能晚一點才跳過去。看著圖表，跳過去就切回來。回傳說明 */
async function watchLateSwitch(call, backup, { now, sleep, sameChart, stopped }) {
  if (!backup.late) return '';
  const { symbol, at } = backup.late;
  const end = Math.min(at, now()) + LATE_SWITCH_MS;
  if (now() >= end) return '';
  let stopAt = null;
  while (now() < end) {
    if (stopped()) {
      stopAt ??= now();
      if (now() - stopAt >= LATE_SWITCH_STOP_MS) {
        throw new SwitchPending(
          `圖表目前是原本的商品與設定，但切換到「${symbol}」的動作逾時，圖表可能晚一點才跳過去。備份已保留，請過幾秒再按「還原原始設定」。`
        );
      }
    }
    await sleep(Math.min(1000, end - now()));
    const text = await returnSymbol(call, backup, sameChart);
    if (text || !backup.late) return text;
  }
  return `切換到「${symbol}」的動作一直沒有完成；如果圖表之後自己跳過去，請手動切回 ${backup.symbol}。`;
}

/** 不論切換指令的回覆如何，以重新讀回的商品為準 */
async function checkSymbol(call, backup, failed = null) {
  const shown = await symbolNow(call);
  if (shown !== backup.symbol) {
    throw new Error(`圖表沒有回到原本的商品 ${backup.symbol}（目前是 ${shown}）${failed ? `：${failed.message}` : ''}`);
  }
}

/** 還原商品與參數；一項失敗仍會做另一項。回傳要告訴使用者的說明 */
async function restoreChart(call, backup, { now, sleep, sameChart, symbolOnly, stopped }) {
  if (!backup.symbols) {
    await restoreOnce(call, backup, { now, sleep });
    return '';
  }
  const errors = [];
  let text = '';
  try {
    text = await returnSymbol(call, backup, sameChart);
  } catch (err) {
    errors.push(err.message);
  }
  if (!symbolOnly) {
    try {
      await restoreOnce(call, backup, { now, sleep });
    } catch (err) {
      errors.push(err.message);
    }
  }
  if (errors.length) throw new Error(errors.join('；'));
  if (text) return text;
  await checkSymbol(call, backup);
  text = await watchLateSwitch(call, backup, { now, sleep, sameChart, stopped });
  // 商品名稱與參數都對了，但畫面上可能還是別的商品的 K 線
  if (backup.unloaded) text += `${backup.symbol} 的 K 線可能還沒有載入，畫面上也許是別的商品的價格；若沒有自己恢復，請重新整理 TradingView 頁面。`;
  return text;
}

/**
 * sameChart：在別的分頁還原時，指標所在的窗格必須是同商品（多商品調參：清單裡的商品）、同時框。
 * symbolOnly：參數還沒改過，只切回商品。
 * stopped：使用者是否已按停止（不再久等逾時的切換）。
 */
async function restoreCore({ call, storage, backup, now, sleep, sameChart = false, symbolOnly = false, stopped = () => false }) {
  let error = '';
  let pending = '';
  let note = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    let backTo = null;
    let symbolNote = '';
    try {
      try {
        backTo = await focusStudyPane(call, backup);
      } catch (_) {
        /* 找不到窗格資訊：照原本的窗格還原，失敗會回報 */
      }
      try {
        if (sameChart) {
          const chart = await call('get_symbol_interval', {});
          if ((chart.symbol !== backup.symbol && !isTunedSymbol(backup, chart.symbol)) || chart.interval !== backup.interval) {
            throw new Error(`原本的圖表分頁已關閉，請先把圖表切到 ${backup.symbol} ${backup.interval}`);
          }
        }
        symbolNote = await restoreChart(call, backup, { now, sleep, sameChart, symbolOnly, stopped });
      } finally {
        note = '';
        if (backTo !== null) {
          const back = () => call('set_active_chart', { index: backTo });
          await back().catch(back).catch(() => {
            note = '無法切回你原本選的圖表窗格，請自行點選。';
          });
        }
      }
      try {
        await deleteBackup(storage, backup.runId);
      } catch (_) {
        /* 刪不掉只會讓下次多出現一次還原提示 */
      }
      return { ok: true, note: symbolNote + note };
    } catch (err) {
      error = err?.message || String(err);
      if (err instanceof SwitchPending) {
        pending = error + note;
        break;
      }
      if (attempt === 0) await sleep(1500);
    }
  }
  // 失敗：確保備份還在（不覆蓋別人的）
  try {
    await saveOwnBackup(storage, backup);
  } catch (_) {}
  if (pending) return { ok: false, error: pending };
  const orig = Object.entries(backup.inputs).map(([k, v]) => `${backup.labels?.[k] || k}=${v}`).join('、');
  return {
    ok: false,
    error: `無法還原「${backup.studyName}」的原始設定：${error}。備份已保留（${backup.symbol} ${backup.interval}，原始值 ${orig}）。`,
  };
}

/** 橫幅的「還原原始設定」 */
export async function restoreTuneBackup({ execOnChart, storage = defaultStorage(), now = Date.now, sleep = defaultSleep }) {
  const ctl = acquire('restore');
  if (!ctl) return { ok: false, error: BUSY_MSG };
  try {
    const backup = await readTuneBackup(storage);
    if (!backup) return { ok: true, nothing: true };
    // 優先還原當時的分頁；那個分頁已關閉（或瀏覽器重開過）才用目前的分頁
    let call = makeCall(execOnChart, backup.tabId);
    let sameChart = false;
    try {
      await call('get_symbol_interval', {});
    } catch (err) {
      if (err.tabGone) {
        call = makeCall(execOnChart);
        sameChart = true;
      }
    }
    return await restoreCore({ call, storage, backup, now, sleep, sameChart, stopped: () => ctl.stopped });
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    lock = null;
  }
}

/** 使用者確認後放棄備份（例如指標已被移除，永遠無法還原） */
export async function discardTuneBackup(storage = defaultStorage()) {
  if (lock) return false;
  await storage.remove(TUNE_BACKUP_KEY);
  return true;
}

/**
 * 把一組值套用到圖表（「套用最佳」與「改回原本設定」）。target 來自調參結果。
 * 套用前先寫備份，套用後讀回比對；失敗就回到套用前的設定。
 */
export async function applyTuneValues({ execOnChart, storage = defaultStorage(), now = Date.now, sleep = defaultSleep, target, values }) {
  if (!acquire('apply')) return { ok: false, error: BUSY_MSG };
  const call = makeCall(execOnChart, target.tabId);
  try {
    if (await readTuneBackup(storage)) return { ok: false, error: '還有未還原的備份，請先按「還原原始設定」。' };
    const chart = await call('get_symbol_interval', {});
    if (chart.symbol !== target.symbol || chart.interval !== target.interval) {
      return { ok: false, error: `圖表已切換（調參時是 ${target.symbol} ${target.interval}），未套用。` };
    }
    const studyId = await resolveStudy(call, target.studyId, target.studyName, target.d6);
    const cur = await readInputMap(call, studyId);
    if (cur.name !== target.studyName) return { ok: false, error: `指標已改變（現在是「${cur.name}」），未套用。` };
    const previous = Object.fromEntries(Object.keys(values).map((id) => [id, cur.map.get(id)]));
    const backup = {
      runId: `apply-${now()}-${Math.random().toString(36).slice(2, 8)}`,
      symbol: target.symbol,
      interval: target.interval,
      studyId,
      studyName: target.studyName,
      inputs: previous,
      labels: target.labels,
      startedAt: now(),
      tabId: call.tab.id,
    };
    let code = null;
    if (target.d6) {
      const changes = Object.fromEntries(Object.entries(values).map(([id, v]) => [target.labels[id], v]));
      const next = setDefaults(target.originalCode, changes);
      if (next.skipped.length) return { ok: false, error: '無法改寫腳本的預設值，未套用。' };
      code = next.code;
      backup.code = await readPineSource(call);
      backup.others = untuned(cur.list, Object.keys(values));
      if (unsafeForRewrite(backup.code, cur.list).length) return { ok: false, error: '圖表上的參數和腳本預設值不同，套用失敗時無法還原，未套用。' };
      backup.codeWritten = true;
    }
    await writeBackup(storage, backup);
    try {
      if (target.d6) {
        await writePine(call, code);
        await waitValues(call, { studyId, studyName: target.studyName, wanted: values, now, sleep });
      } else {
        await call('set_study_inputs', { study_id: studyId, values });
        const after = await readInputMap(call, studyId);
        if (!sameValues(after.map, values)) throw new Error('重新讀回的參數值與要套用的值不同');
      }
    } catch (err) {
      const back = await restoreCore({ call, storage, backup, now, sleep });
      return { ok: false, restored: back.ok, error: `套用失敗：${err.message}。${back.ok ? '已回到套用前的設定。' : back.error}` };
    }
    await deleteBackup(storage, backup.runId);
    return { ok: true, values: { ...values } };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  } finally {
    lock = null;
  }
}

// ───────────────────────── 可調參數 ─────────────────────────

/** TradingView 的 get_study_inputs 項目 -> search.js 的輸入；不可調的（source、text、時間…）回傳 null */
export function toTuneInput(raw) {
  if (!raw || raw.id === undefined) return null;
  const hasOptions = Array.isArray(raw.options) && raw.options.length > 0;
  const base = { name: String(raw.id), label: raw.name || String(raw.id), value: raw.value, defval: raw.defval ?? raw.value };
  if (['integer', 'float', 'price', 'text'].includes(raw.type) && hasOptions) {
    return { ...base, type: 'options', options: raw.options.slice() };
  }
  if (raw.type === 'bool') return { ...base, type: 'bool' };
  if (!['integer', 'float', 'price'].includes(raw.type) || !fin(raw.value)) return null;
  const out = { ...base, type: raw.type === 'integer' ? 'int' : 'float' };
  for (const k of ['min', 'max', 'step']) if (fin(raw[k])) out[k] = raw[k];
  return out;
}

function withRange(input, range) {
  if (!range || (input.type !== 'int' && input.type !== 'float')) return input;
  const out = { ...input };
  // 使用者／AI 的範圍只能縮小指標本身的限制
  if (fin(range.min)) out.min = fin(input.min) ? Math.max(input.min, range.min) : range.min;
  if (fin(range.max)) out.max = fin(input.max) ? Math.min(input.max, range.max) : range.max;
  if (fin(range.step) && range.step > 0) out.step = range.step;
  if (fin(range.min) || fin(range.max)) out.rangeGiven = true; // 有指定範圍就照用，不再縮到目前值附近
  return out;
}

function chooseInputs(rawInputs, wanted, candidates, ranges) {
  const tunable = rawInputs.map(toTuneInput).filter(Boolean);
  const listText = tunable.map((i) => `${i.name}（${i.label}）`).join('、') || '（沒有可調參數）';
  const find = (key) => tunable.find((i) => i.name === key) || tunable.find((i) => i.label === key);
  let keys = (Array.isArray(wanted) ? wanted : []).map((w) => (w && typeof w === 'object' ? w : { id: w }));
  const notes = [];
  if (!keys.length) {
    const fromCands = [...new Set((candidates || []).flatMap((c) => Object.keys(c || {})))];
    keys = fromCands.map((id) => ({ id }));
    if (!keys.length) {
      keys = tunable.slice(0, MAX_TUNE_INPUTS).map((i) => ({ id: i.name }));
      if (tunable.length > MAX_TUNE_INPUTS) notes.push(`未指定參數，只調前 ${MAX_TUNE_INPUTS} 個。`);
    }
  }
  for (const key of Object.keys(ranges || {})) {
    if (!find(key)) return { error: `ranges 的「${key}」不是可調的參數。可調參數：${listText}` };
  }
  const picked = [];
  for (const k of keys) {
    const hit = find(String(k.id));
    if (!hit) return { error: `參數「${k.id}」不存在或不可調。可調參數：${listText}` };
    if (!picked.some((p) => p.name === hit.name)) picked.push(withRange(hit, { ...(ranges?.[hit.name] ?? ranges?.[hit.label]), ...k }));
  }
  if (!picked.length) return { error: `沒有可調的參數。可調參數：${listText}` };
  if (picked.length > MAX_TUNE_INPUTS) return { error: `一次最多調 ${MAX_TUNE_INPUTS} 個參數。` };
  return { inputs: picked, notes };
}

/** 候選值的鍵接受 id 或名稱 */
function keyedById(inputs, candidates) {
  return (Array.isArray(candidates) ? candidates : [])
    .filter((c) => c && typeof c === 'object' && !Array.isArray(c))
    .map((c) => {
      const out = {};
      for (const [k, v] of Object.entries(c)) {
        const hit = inputs.find((i) => i.name === k) || inputs.find((i) => i.label === k);
        if (hit) out[hit.name] = v;
      }
      return out;
    })
    .filter((c) => Object.keys(c).length);
}

/** 使用者的目標、評分偏好與搜尋方式；寫錯就在動圖表之前丟出原因 */
function tuneChoices({ method, preset, weights, targets }) {
  const how = method || 'grid';
  if (!TUNE_METHODS.includes(how)) throw new Error(`不認得的搜尋方式「${how}」，可用：${TUNE_METHODS.join('、')}。`);
  if (preset && !Object.hasOwn(SCORE_PRESETS, preset)) {
    throw new Error(`不認得的評分偏好「${preset}」，可用：${Object.keys(SCORE_PRESETS).join('、')}。`);
  }
  const goals = normalizeTargets(targets);
  return {
    method: how,
    weights: normalizeWeights(weights || SCORE_PRESETS[preset]),
    targets: goals,
    hasTargets: Object.keys(goals).length > 0,
  };
}

/** 單一 rule 每段的逐筆 R（切法和 evaluateRule 相同），只給蒙地卡羅用 */
function ruleProfits(bars, series, rule, { spec, split }) {
  const keep = [];
  bars.forEach((b, i) => {
    if (b && [b.open, b.high, b.low, b.close].every(fin)) keep.push(i);
  });
  const clean = keep.map((i) => bars[i]);
  const cleanSeries = Object.fromEntries(Object.entries(series).map(([k, s]) => [k, keep.map((i) => s[i] ?? null)]));
  const sig = buildRuleSignals(clean, cleanSeries, rule);
  const part = (lo, hi) => runBacktestOnSignals(clean.slice(lo, hi), sig.slice(lo, hi), spec).trades.map((t) => t.r);
  return { is: part(0, split), oos: part(split, clean.length) };
}

// ───────────────────────── 執行器 ─────────────────────────

const REASON_ZH = {
  'baseline IS score unavailable': '原始設定的樣本內交易數不足，沒有可比較的分數',
  'no scored candidate': '沒有任何候選組合有足夠的樣本內交易',
  'targets met, the baseline misses them': '樣本內外都達到你的目標，原始設定沒有全部達標',
  'best IS score does not beat the baseline': '沒有任何組合在樣本內勝過原始設定',
  'OOS score missing (too few OOS trades) for the baseline or the best candidate': '樣本外交易數不足，無法驗證',
  'best candidate OOS score is below the baseline OOS score': '樣本內最佳組合在樣本外不如原始設定',
  'IS improved and OOS not worse than the baseline': '樣本內較好，且樣本外不比原始設定差',
  'no candidate meets the targets in sample': '沒有任何組合在樣本內達到全部目標',
  'targets met in sample but not out of sample': '樣本內達到目標，但樣本外沒有達到',
  'best candidate does not beat the baseline out of sample on more than half of the symbols': '樣本外勝過自己原始設定的商品沒有過半，可能只適合少數商品',
};

const LATE_SWITCH = '商品切換太慢，這次的資料不採用';
const NO_IS_TRADES = '原始設定在樣本內沒有任何成交';

const ABORT_REASONS = new Set(['chart_changed', 'disconnected', 'errors', 'unsupported']);

export const STOP_REASON_ZH = {
  done: '搜尋完畢',
  trials: '達到次數上限',
  time: '達到時間上限',
  stopped: '已停止',
  errors: `連續 ${MAX_CONSECUTIVE_ERRORS} 次失敗`,
  chart_changed: '圖表商品、時框或指標清單改變',
  disconnected: '與圖表頁面失去連線',
  unsupported: '無法評分',
};

/**
 * proposer({inputs, baseline, table, maxCandidates, targets?, signal}) -> [{id: value}]；table 只含樣本內資料。
 */
export function createTuneRunner({
  execOnChart,
  storage = defaultStorage(),
  now = Date.now,
  sleep = defaultSleep,
  proposer,
  proposerTimeoutMs = PROPOSER_TIMEOUT_MS,
} = {}) {
  let sawOffline = false; // 任何一次呼叫回報過連線中斷
  const pageCall = makeCall(execOnChart);
  const call = async (name, params) => {
    const r = await pageCall(name, params);
    if (r.offline === true) sawOffline = true;
    return r;
  };
  call.tab = pageCall.tab;
  /** 現在連線是不是斷的（問不到就當作不是） */
  const isOffline = async () => (await call('get_symbol_interval', {}).catch(() => ({}))).offline === true;

  async function run(opts = {}) {
    const ctl = acquire('run');
    if (!ctl) return { ok: false, error: BUSY_MSG };
    const onAbort = () => stopTune();
    try {
      if (opts.signal?.aborted) return { ok: false, error: '已中止，未開始調參。' };
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      return await doRun(opts, ctl);
    } catch (err) {
      // 到這裡的錯誤都發生在第一次修改之前（之後的錯誤由 doRun 內部處理並還原）
      if (err instanceof Stopped) return { ok: false, error: '已停止，圖表未被修改。' };
      if (!(err instanceof Fatal) && (await isOffline())) return { ok: false, error: OFFLINE_MSG };
      if (err instanceof TimeUp) return { ok: false, error: '時間到了，還沒開始試驗，圖表未被修改。請加長時間。' };
      return { ok: false, error: err?.message || String(err) };
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
      lock = null;
    }
  }

  async function doRun(opts, ctl) {
    if (!storage) throw new Error('沒有可用的儲存空間，無法備份原始設定，不執行。');
    if (await readTuneBackup(storage)) {
      return { ok: false, hasBackup: true, error: '上一次調參的原始設定尚未還原。請先在 Pine 工作室按「還原原始設定」（指標已移除的話，按「捨棄備份」）。' };
    }
    const stopped = () => ctl.stopped;
    const checkStop = () => {
      if (ctl.stopped) throw new Stopped();
    };
    /**
     * 頁面回報連線中斷時，等它恢復；太久沒恢復就結束（斷線時改參數一樣會回報完成，但資料不會變）。
     * 回傳是否中斷過。資料來得慢不算中斷
     */
    async function ensureFeed() {
      const t0 = now();
      let dropped = false;
      while (await isOffline()) {
        checkStop();
        if (now() >= deadline) throw new TimeUp();
        if (now() - t0 >= OFFLINE_WAIT_MS) {
          throw new Fatal(OFFLINE_MSG, 'disconnected');
        }
        if (!dropped) status('TradingView 連線中斷，等待恢復…');
        dropped = true;
        await sleep(1000);
      }
      return dropped;
    }
    const status = (text) => {
      try {
        opts.onStatus?.(text);
      } catch (_) {
        /* 畫面更新失敗不能影響還原 */
      }
    };

    const limits = opts.source === 'tool' ? TUNE_LIMITS.tool : TUNE_LIMITS.ui;
    const maxTrials = Math.min(limits.maxTrials, Math.max(1, Math.floor(Number(opts.maxTrials) || limits.trials)));
    const maxMinutes = Math.min(limits.maxMinutes, Number(opts.maxMinutes) > 0 ? Number(opts.maxMinutes) : limits.minutes);
    const startedAt = now();
    const maxMs = maxMinutes * 60000;
    const deadline = startedAt + maxMs - Math.min(30000, maxMs * 0.2); // 預留時間給最後一次試驗與還原

    const { method, weights, targets, hasTargets } = tuneChoices(opts);
    const mode = opts.mode || (opts.rule || opts.ruleSet ? 'signals' : 'strategy');
    if (mode !== 'strategy' && mode !== 'signals') throw new Error("mode 必須是 'strategy' 或 'signals'。");
    let rule = null; // 單一條件
    let ruleSet = null; // 多條件（有給就不看 rule）
    if (mode === 'signals') {
      if (opts.ruleSet) {
        const ns = normalizeRuleSet(opts.ruleSet);
        if (ns.error) throw new Error(`signals 模式的 rule_set 不正確：${ns.error}`);
        ruleSet = ns.ruleSet;
      } else {
        const nr = normalizeRule(opts.rule);
        if (nr.error) throw new Error(`signals 模式需要 rule：${nr.error}`);
        rule = nr.rule;
      }
      if (!opts.stop || !opts.target) throw new Error('signals 模式需要 stop 與 target。');
    }
    const plotsUsed = ruleSet ? rulePlots(ruleSet) : rule ? [rule.plot, ...(typeof rule.ref === 'string' ? [rule.ref] : [])] : [];
    const isRatio = normalizeIsRatio(opts.isRatio);
    const minTrades = { ...DEFAULT_MIN_TRADES, ...opts.minTrades };
    const notes = [];

    status('讀取圖表與原始設定…');
    call.tab.id = null; // 每次調參重新決定圖表分頁
    const chart = await call('get_symbol_interval', {});
    const symbols = normalizeSymbols(opts.symbols, chart.symbol);
    let multi = symbols.length > 1;
    await ensureFeed(); // 一開始就斷線：直接說明原因
    const studies = (await call('get_studies', {})).studies || [];

    let studyId = opts.studyId ? String(opts.studyId) : '';
    if (!studyId && mode === 'strategy') {
      const name = (await call('get_strategy_trades', { count: 1 })).strategy;
      const same = studies.filter((s) => s.name === name);
      if (same.length === 1) studyId = same[0].id;
    }
    if (!studies.some((s) => s.id === studyId)) {
      const list = studies.map((s) => `${s.id}（${s.name}）`).join('、') || '（沒有）';
      throw new Error(`請指定 study_id。圖表上的指標：${list}`);
    }

    const meta = await readInputMap(call, studyId);
    const studyName = meta.name;
    const chosen = chooseInputs(meta.list, opts.inputs, opts.candidates, opts.ranges);
    if (chosen.error) throw new Error(chosen.error);
    const inputs = chosen.inputs;
    notes.push(...chosen.notes);
    const ids = inputs.map((i) => i.name);
    const labels = Object.fromEntries(inputs.map((i) => [i.name, i.label]));
    const baseline = Object.fromEntries(inputs.map((i) => [i.name, i.value]));

    // ── 資料讀取與評分 ──
    const capital = Number(opts.initialCapital) > 0 ? Number(opts.initialCapital) : null;
    /** 一個商品自己的 K 線、切割時間與資金基準。raw：上次確認屬於它的資料，rawFor：當時的參數 */
    const market = (symbol) => ({
      symbol, bars: null, tLast: null, splitTime: null, base: capital, estimated: false, sig: null, raw: null, rawFor: null, size: 0, since: null, first: null, visited: false,
    });
    const markets = symbols.map(market);
    const home = markets[0];
    home.visited = true;
    let here = home; // 調參自己設定的商品

    async function readStrategy(isBaseline) {
      const r = await call('get_strategy_trades', { count: 5000 });
      if (r.shape === 'unknown' || (r.shape === 'open_only' && isBaseline)) {
        const keys = (r.trade_keys || r.report_keys || []).join(', ');
        const why = r.shape === 'open_only' ? '沒有任何已出場的交易' : `成交紀錄格式無法辨識（${keys}）`;
        throw new Fatal(`無法用策略成交評分：${why}。可改用 signals 模式（指定 rule）。`, 'unsupported');
      }
      const all = Array.isArray(r.trades) ? r.trades : [];
      const trades = all
        .filter((t) => fin(t.entry_time) && fin(t.exit_time) && fin(t.profit))
        .map((t) => ({ entryTime: t.entry_time, exitTime: t.exit_time, profit: t.profit }));
      if (isBaseline && !trades.length && all.some((t) => fin(t.exit_time))) {
        throw new Fatal('無法用策略成交評分：讀不到每筆交易的損益。可改用 signals 模式（指定 rule）。', 'unsupported');
      }
      if (isBaseline && r.strategy && r.strategy !== studyName) {
        notes.push(`注意：成交紀錄來自「${r.strategy}」，調整的指標是「${studyName}」，請確認兩者是同一個策略。`);
      }
      if (r.truncated && !notes.some((n) => n.includes('成交過多'))) notes.push('成交過多，最舊的交易未納入評分。');
      const sig = JSON.stringify([r.total, trades]);
      return { trades, sig, raw: sig, empty: !trades.length, capital: r.initial_capital };
    }

    /** 指標數值對齊到這個商品的 K 線 */
    function alignTo(cx, st) {
      const series = {};
      (st.plots || []).forEach((plot, k) => {
        const points = (st.rows || []).map((row) => ({ time: row[0], value: row[k + 1] }));
        const aligned = alignSeriesByTime(cx.bars || [], points);
        for (const key of [plot.title, plot.id]) if (key && !(key in series)) series[key] = aligned;
      });
      return { series, sig: JSON.stringify(plotsUsed.map((k) => series[k] ?? null)) };
    }

    async function readSignals(id, cx) {
      const r = await call('get_study_history', { study_id: id, count: HISTORY_BARS, max_chars: 1e7 });
      const st = r.studies?.[0];
      if (!st || st.error) throw new Error(st?.error || '讀不到指標數值。');
      const rows = st.rows || [];
      // raw 不含最後一根：還沒收盤，每次讀都可能不同
      return { st, ...alignTo(cx, st), raw: JSON.stringify(rows.slice(0, -1)), empty: !rows.length };
    }

    let shownRaw = null; // 圖表上最後一次讀到的資料
    async function readData(id, cx, isBaseline = false) {
      // 多商品：先看載入了幾根 K 線，才知道這份資料是不是只有一部分歷史。不看指標數值的筆數：參數越長筆數可能越少
      const bars = multi ? (await call('get_ohlcv_bars', { count: HISTORY_BARS })).bars || [] : [];
      const data = await (mode === 'strategy' ? readStrategy(isBaseline) : readSignals(id, cx));
      Object.assign(data, { loaded: bars.length, since: bars[0]?.time });
      shownRaw = data.raw;
      return data;
    }

    /** profits（逐筆損益）只給蒙地卡羅用，不放進試驗紀錄 */
    /** 重讀原始設定前清掉上一次讀到一半留下的切割點與基準 */
    const resetBase = (cx) => Object.assign(cx, { tLast: null, splitTime: null, base: capital, estimated: false });

    function score(data, cx) {
      if (mode === 'signals') {
        const params = { stop: opts.stop, target: opts.target, maxBars: opts.maxBars, isRatio, minTrades, weights };
        const res = ruleSet
          ? evaluateRuleSet(cx.bars, data.series, ruleSet, params)
          : evaluateRule(cx.bars, data.series, rule, params);
        if (res.error) throw new Fatal(res.error, 'unsupported');
        const r = ruleSet ? { is: res.tradesIs || [], oos: res.tradesOos || [] } : ruleProfits(cx.bars, data.series, rule, res);
        return { is: res.is, oos: res.oos, profits: { all: [...r.is, ...r.oos], oos: r.oos } };
      }
      // 原始設定只載入較短的歷史：之後多載入的更早成交不算，才能互相比較
      const trades = cx.since === null ? data.trades : data.trades.filter((t) => t.entryTime >= cx.since);
      // 切割時間與正規化基準只定一次（原始設定），各次試驗才可比較
      if (cx.splitTime === null && trades.length) {
        const sp = splitTradesByTime(trades, cx.tLast, isRatio);
        cx.splitTime = sp.splitTime;
        // 沒有樣本內資料就選不出參數，不必白跑其餘試驗
        if (sp.degenerate) throw new Fatal('讀不到 K 線時間或交易時間範圍太短，無法切出樣本內資料。', 'unsupported');
      }
      const { splitTime } = cx;
      // 使用者填的優先，其次是回測報告裡的，都沒有才推估
      if (cx.base === null && !cx.estimated && data.capital > 0) cx.base = data.capital;
      if (cx.base === null && trades.length) {
        cx.estimated = true;
        // 只用樣本內的交易：樣本外資料不能影響挑選
        const early = trades.filter((t) => t.entryTime < splitTime && closedBy(t, splitTime));
        const abs = (early.length ? early : trades).map((t) => Math.abs(t.profit)).sort((a, b) => a - b);
        const m = abs.length >> 1;
        const median = abs.length % 2 ? abs[m] : (abs[m - 1] + abs[m]) / 2;
        if (median > 0) cx.base = 10 * median;
      }
      const seg = (list, kind) => {
        const m = strategyMetrics(list, { initialCapital: cx.base ?? undefined });
        if (cx.estimated || cx.base === null) m.normalizerFallback = true;
        return scoreResult(m, kind, { minTradesBy: minTrades, weights });
      };
      const early = trades.filter((t) => t.entryTime < splitTime && closedBy(t, splitTime));
      const late = trades.filter((t) => !(t.entryTime < splitTime));
      const profit = (t) => t.profit;
      return { is: seg(early, 'is'), oos: seg(late, 'oos'), profits: { all: trades.map(profit), oos: late.map(profit) } };
    }

    const goalsOf = (is, oos) =>
      hasTargets ? { is: checkTargets(is, targets), oos: checkTargets(oos, targets, 'oos', isRatio) } : null;
    const judged = ({ is, oos }) => ({ is, oos, targets: goalsOf(is, oos) });
    /** 給最佳化用的分數：有目標時先看達標，沒有就是原本的分數 */
    const rank = (seg) => (hasTargets ? objective(seg, { targets, weights }) : seg.score);

    async function loadBars(cx) {
      if (mode === 'signals') {
        const got = (await call('get_ohlcv_bars', { count: HISTORY_BARS })).bars || [];
        cx.bars = got.slice(0, -1); // 最後一根尚未收盤
        if (cx.bars.length < 50) throw new Error('K 線資料不足，無法回測。');
      } else {
        const got = (await call('get_ohlcv_bars', { count: 50 })).bars || [];
        cx.tLast = got.length ? got[got.length - 1].time : null;
      }
    }
    function checkPlots(data) {
      if (mode !== 'signals') return;
      for (const key of plotsUsed) {
        const s = data.series[key];
        if (!s || !s.some(fin)) {
          const err = new Error(`plot「${key}」不存在或沒有資料。可用的 plot：${Object.keys(data.series).join('、')}`);
          throw Object.assign(err, { wrongRule: !s });
        }
      }
    }

    // 多商品時，目前的商品不能用也可以只調其他商品；規則寫錯則換商品也沒用
    let homeError = null;
    const failHome = (err) => {
      if (endsRun(err)) throw err;
      if (!multi || err.wrongRule || (mode === 'signals' && err instanceof Fatal)) throw err;
      homeError = err;
    };
    let baseData = null;
    let reloadBy = 0;
    // 途中斷線又恢復：不是商品的問題，重讀一次
    for (let attempt = 1; ; ) {
      checkStop();
      let failed = null;
      baseData = null;
      sawOffline = false;
      resetBase(home);
      try {
        await loadBars(home);
        baseData = await readData(studyId, home, true);
        checkPlots(baseData);
        home.first = score(baseData, home);
        if (!home.first.is.n) {
          throw new Error(multi ? NO_IS_TRADES : `${NO_IS_TRADES}，沒有比較基準，未開始調參。請換較長的歷史資料或較寬鬆的原始設定。`);
        }
      } catch (err) {
        failed = err;
      }
      await ensureFeed();
      const shown = await call('get_symbol_interval', {}).catch((err) => {
        if (!failed) throw err;
        return chart;
      });
      // 讀取或等待連線時使用者切換了圖表：讀到的是別的商品，不能記在原本的商品上
      if (shown.symbol !== chart.symbol || shown.interval !== chart.interval) {
        throw new Error(`讀取原始成績時圖表由 ${chart.symbol} ${chart.interval} 變成 ${shown.symbol} ${shown.interval}，未開始調參，請重新執行。`);
      }
      if (sawOffline) {
        if (attempt++ < MAX_BASELINE_READS) {
          reloadBy = now() + RELOAD_WAIT_MS;
          continue;
        }
        failed = new Error(FLAPPING_MSG);
      } else if (failed && !endsRun(failed) && !failed.wrongRule && now() < Math.min(reloadBy, deadline)) {
        await sleep(1000); // 剛恢復連線，資料可能還在重新載入
        continue;
      }
      if (failed) failHome(failed);
      break;
    }
    // 讀取成交的同時參數被改掉：成績會記在錯的參數上
    if (JSON.stringify((await readInputMap(call, studyId)).list.map((i) => [i.id, i.value])) !== JSON.stringify(meta.list.map((i) => [i.id, i.value]))) {
      throw new Error('讀取原始成績時參數被改動，未開始調參，請重新執行。');
    }
    let baseScore = multi ? null : judged(home.first); // 多商品：每個商品都跑過原始設定才有
    checkStop();

    // ── 第一次修改前寫入備份 ──
    const runId = `${startedAt}-${Math.random().toString(36).slice(2, 8)}`;
    const backup = {
      runId,
      symbol: chart.symbol,
      interval: chart.interval,
      studyId,
      studyName,
      inputs: { ...baseline },
      labels,
      startedAt,
      tabId: call.tab.id,
      ...(multi && { symbols: symbols.slice(), unresolved: symbols.slice(1) }),
    };
    await writeBackup(storage, backup);
    if ((await readTuneBackup(storage))?.runId !== runId) throw new Error('備份寫入失敗，不執行調參。');

    // ── 搜尋 ──
    const trials = [];
    const searchOpts = {
      inputs,
      baseline,
      candidates: keyedById(inputs, opts.candidates),
      maxTrials,
      seed: opts.seed ?? 1,
      method,
    };
    const profitsOf = new Map(); // 試驗紀錄 -> 逐筆損益
    const search = createSearch(searchOpts);
    let currentId = studyId;
    home.sig = baseData?.sig ?? null;
    let trialCap = maxTrials;
    let d6 = false;
    let touched = false; // 是否可能已改到圖表；沒有就不需要還原
    let active = [home]; // 可用的商品
    const dropped = []; // 不能用的商品 [{symbol, reason}]
    let moved = false; // 是否可能已切換過商品
    let proven = true; // 圖表顯示的資料確定屬於 here
    let late = null; // 切換逾時的商品：圖表可能晚一點才跳過去（backup.late 給還原用）
    let owed = null; // 切換過但沒等到資料的商品：資料可能很晚才到 {at: 切換的時間, seen: 當時已知的資料}
    const keyOf = (values) => JSON.stringify(ids.map((id) => values[id]));
    let nowKey = keyOf(baseline); // 圖表上的參數；null＝不確定
    let originalCode = null;
    let lastSetAt = null;
    let lastTrialMs = 0;
    let consecutive = 0;
    let stopReason = 'done';
    let stopDetail = '';

    const push = (rec) => {
      trials.push(rec);
      try {
        opts.onTrial?.(rec, { done: trials.length, max: trialCap });
      } catch (_) {}
    };
    const signature = (list, key) => list.map((s) => s[key]).sort().join('\u0001');
    const studiesKey = signature(studies, 'id');
    const namesKey = signature(studies, 'name');

    const others = (list) => JSON.stringify(list.filter((i) => !ids.includes(i.id)).map((i) => [i.id, i.value]));
    const othersKey = others(meta.list);

    /** expected：這次試驗套用的值；途中被改掉就不採用這筆。回傳 false：逾時的切換現在才完成，剛讀的資料不能用 */
    async function checkChart(expected = null) {
      let now_;
      let list;
      try {
        now_ = await call('get_symbol_interval', {});
        list = (await call('get_studies', {})).studies || [];
      } catch (err) {
        throw new Fatal(err.message, 'disconnected');
      }
      if (late && now_.symbol !== here.symbol && now_.interval === chart.interval && isTarget(late, now_.symbol)) {
        proven = false;
        await lateArrived(now_.symbol);
        return false;
      }
      if (now_.symbol !== here.symbol || now_.interval !== chart.interval) {
        throw new Fatal(`圖表由 ${here.symbol} ${chart.interval} 變成 ${now_.symbol} ${now_.interval}`, 'chart_changed');
      }
      // 備援路徑重新加到圖表時 id 可能改變，改比對名稱
      if (d6 ? signature(list, 'name') !== namesKey : signature(list, 'id') !== studiesKey) {
        throw new Fatal('圖表上的指標清單改變', 'chart_changed');
      }
      const cur = await readInputMap(call, currentId);
      if (others(cur.list) !== othersKey) throw new Fatal(`「${studyName}」的其他參數在途中被改動，前後成績無法比較`, 'chart_changed');
      if (expected && !sameValues(cur.map, expected)) {
        if (!touched) throw new Fatal('開始試驗前參數被改動，保留你改的值', 'chart_changed');
        throw new Error('參數在這次試驗途中被改動，不採用。');
      }
      return true;
    }

    // ── 多商品 ──
    /** 圖表顯示的 shown 是不是切換到 cx 的結果；到過一次就知道確切名稱，必須完全相同 */
    const isTarget = (cx, shown) => (cx.visited ? cx.symbol === shown : isAskedSymbol(cx.symbol, shown));

    async function arrive(cx, shown) {
      here = cx;
      if (cx.visited) return;
      cx.visited = true;
      backup.symbols = backup.symbols.map((s) => (s === cx.symbol ? shown : s));
      backup.unresolved = backup.unresolved.filter((s) => s !== cx.symbol);
      cx.symbol = shown;
      await saveOwnBackup(storage, backup);
    }

    function setLate(cx) {
      late = cx;
      if (cx) backup.late = { symbol: cx.symbol, at: now() };
      else delete backup.late;
    }

    /** 逾時的切換現在才完成：從現在起才會收到它的資料 */
    async function lateArrived(shown) {
      const cx = late;
      setLate(null);
      owed = { at: now(), seen: new Set([shownRaw, ...markets.map((m) => m.raw)]) };
      await arrive(cx, shown);
    }

    /**
     * 上一次切換的資料還沒來就切到下一個商品，遲來的資料會被當成下一個商品的。
     * 所以先等它來（連續兩次相同的新資料），或等到不會再來。回傳是否等到了
     */
    async function settleOwed() {
      let last = null;
      while (owed && now() < owed.at + SYMBOL_ANSWER_MS) {
        checkStop();
        if (now() >= deadline) throw new TimeUp();
        if (await ensureFeed()) owed.at = now(); // 恢復連線後才會送來，重新計時
        const data = await readData(currentId, here).catch(() => null);
        const raw = data && !data.empty && !owed.seen.has(data.raw) ? data.raw : null;
        if (raw !== null && raw === last) {
          owed = null;
          return true;
        }
        last = raw;
        await sleep(SYMBOL_STABLE_MS);
      }
      owed = null;
      return false;
    }

    /** 確認過圖表沒有跑掉之後才記住：這份資料屬於 cx */
    function remember(cx, data) {
      Object.assign(cx, { sig: data.sig, raw: data.raw, rawFor: nowKey });
    }

    /**
     * 等到資料換成 cx 的（和別的商品不同，且連續兩次相同）；等不到就丟出原因。
     * 還沒換就離開，遲來的資料會混進下一個商品，所以等到不會再來為止（sentAt：送出切換的時間）
     */
    async function freshData(cx, foreign, sentAt) {
      const t0 = now();
      let last = null;
      let seen = 0; // 上次看到幾根 K 線
      let grewAt = -Infinity;
      let count = 0; // 上次看到幾筆指標數值
      let oldCount = -1; // K 線變多之前有幾筆指標數值
      for (;;) {
        checkStop();
        if (now() >= deadline) throw new TimeUp();
        if (await ensureFeed()) {
          sentAt = now();
          if (owed) owed.at = sentAt;
        }
        let data = null;
        let why = '資料沒有換成這個商品的，不採用';
        try {
          data = await readData(currentId, cx);
        } catch (err) {
          why = err.message;
        }
        // 切回來時，和它自己在相同參數下確認過的資料相同也可以
        const own = data && cx.raw === data.raw && cx.rawFor === nowKey;
        const good = data && !data.empty && (own || !foreign.has(data.raw));
        if (data) {
          if (seen && data.loaded > seen) {
            grewAt = now();
            // 數值比 K 線多時也照等：多出來的可能是上一個商品的舊數值（最多多等 HISTORY_WAIT_MS）
            oldCount = count;
          }
          seen = data.loaded;
          count = data.st?.rows?.length ?? 0;
        }
        // 歷史還沒載齊，或 K 線變多了而指標數值還沒跟上
        const short = !!data && (data.loaded < (cx.size || HISTORY_BARS) || (mode === 'signals' && count <= oldCount));
        // 剛載齊時回測報告可能還沒重算：就算等待時間到了，也要等報告跟上
        const lagging = !!data && mode === 'strategy' && now() - grewAt < REPORT_LAG_MS;
        const partial = (short && now() - t0 < HISTORY_WAIT_MS) || lagging;
        if (good && !partial && last?.raw === data.raw && last.loaded === data.loaded) return data;
        const changing = good && last !== null;
        last = good ? data : null;
        const waited = now() - t0;
        const expired = now() - sentAt >= SYMBOL_ANSWER_MS;
        // 確認過資料的商品：空的就是這組參數沒有交易。第一次來則可能只是還在載入
        if (data?.empty && !partial && waited >= SYMBOL_EMPTY_WAIT_MS && (cx.raw || expired)) {
          owed = null;
          throw new Error(mode === 'strategy' ? '沒有任何已出場的交易' : '沒有指標數值');
        }
        if (good && waited >= SYMBOL_DATA_WAIT_MS && (changing || expired)) throw new Error('資料一直在變動，不採用');
        if (!good && expired) throw new Error(why);
        await sleep(SYMBOL_STABLE_MS);
      }
    }

    /** 切換到 cx 並回傳確定屬於它的資料。呼叫前要剛檢查過圖表（checkChart），才不會切到使用者的別張圖 */
    let deadSwitches = 0;
    /** 切換沒有完成的錯誤；連續太多次就結束，不把失敗怪到參數上 */
    const notSettled = (message) => {
      deadSwitches++;
      if (!trials.length || deadSwitches < MAX_DEAD_SWITCHES) return new Error(message);
      return new Fatal(
        `連續 ${deadSwitches} 次切換商品都沒有載入資料，TradingView 可能已停止傳送資料。請看圖表上有沒有登入或升級的視窗，重新整理頁面後再試（最後一次：${message}）`,
        'disconnected',
      );
    };

    async function moveTo(cx, again = false) {
      checkStop();
      if (now() >= deadline) throw new TimeUp();
      let before;
      let from;
      let gotFresh = false;
      for (;;) {
        await ensureFeed();
        const answered = await settleOwed();
        if (answered) gotFresh = true;
        if (answered) deadSwitches = 0; // 只是慢，資料還是有送來
        before = await readData(currentId, here).then((d) => d.raw, () => null);
        // 讀資料的時候使用者可能剛切走：切換前最後確認一次
        from = await symbolNow(call).catch((err) => {
          throw new Fatal(err.message, 'disconnected');
        });
        if (from === here.symbol) break;
        if (!late || !isTarget(late, from)) throw new Fatal(`圖表由 ${here.symbol} 變成 ${from}`, 'chart_changed');
        proven = false;
        await lateArrived(from);
        if (answered) owed = null; // 剛才等到的就是它的資料
      }
      const foreign = new Set(markets.filter((m) => m !== cx).map((m) => m.raw));
      // 斷線後重讀同一個商品：圖表已經在 cx，剛等到的新資料就是它的
      if (!(again && gotFresh && isTarget(cx, from))) foreign.add(before);
      moved = true;
      proven = false;
      // 真的換了商品，之前逾時的切換才作廢；圖表已經在 cx 就不算
      if (from !== cx.symbol) setLate(null);
      const sentAt = now();
      owed = { at: sentAt, seen: foreign };
      let settled = false;
      let failed = '';
      try {
        settled = (await call('change_symbol', { symbol: cx.symbol })).settled === true;
      } catch (err) {
        failed = err.message;
      }
      if (settled) deadSwitches = 0;
      backup.unloaded = !settled; // 還原時就算商品名稱已經對了，也要提醒
      let shown;
      try {
        shown = await symbolNow(call);
      } catch (err) {
        if (!settled) setLate(cx);
        throw new Fatal(err.message, 'disconnected');
      }
      // 圖表本來就在 cx，之前逾時的切換偏偏在這時完成
      if (late && !isTarget(cx, shown) && isTarget(late, shown)) {
        await lateArrived(shown);
        throw new Error(LATE_SWITCH);
      }
      const known = markets.find((m) => m.visited && m.symbol === shown);
      if (known && known !== cx) {
        here = known;
        if (settled) {
          owed = null;
          throw new Error(`和「${known.symbol}」是同一個商品`);
        }
        setLate(cx);
        throw notSettled(failed || `無法切換到 ${cx.symbol}`);
      }
      if (!known && !isTarget(cx, shown)) throw new Fatal(`圖表變成 ${shown}，不是調參切換的 ${cx.symbol}`, 'chart_changed');
      await arrive(cx, shown);
      if (!settled) throw notSettled(failed || `${cx.symbol} 載入逾時`);
      const data = await freshData(cx, foreign, sentAt);
      owed = null;
      proven = true;
      return data;
    }

    /** 各商品的成績合成一筆；沒有資料的商品 is／oos 為 null */
    function combine(results) {
      const perSymbol = active.map((cx) => {
        const r = results.get(cx);
        return r.error ? { symbol: cx.symbol, is: null, oos: null, error: r.error } : { symbol: cx.symbol, is: r.is, oos: r.oos };
      });
      const seg = (kind) => combineSegments(perSymbol.map((p) => p[kind]), kind, { minTradesBy: minTrades, weights });
      return { ...judged({ is: seg('is'), oos: seg('oos') }), perSymbol };
    }
    /** 給最佳化用：每個商品各自的樣本內分數 */
    const scoresOf = (rec) => (rec.perSymbol ? [rec.perSymbol.map((p) => (p.is ? rank(p.is) : null))] : []);

    /** 用原始設定把每個商品跑一次，決定哪些能用 */
    async function baselineTour() {
      // 送出和目前相同的值，圖表不會變；只為了知道頁面能不能直接改參數
      const probe = await call('set_study_inputs', { study_id: studyId, values: baseline });
      if (probe.via === 'none') {
        multi = false;
        delete backup.symbols;
        delete backup.unresolved;
        await saveOwnBackup(storage, backup);
        notes.push('此頁面無法直接改指標參數，「改寫腳本預設值」備援方式不支援多個商品，只用圖表目前的商品調參。');
        if (homeError) throw homeError;
        baseScore = judged(home.first);
        return;
      }
      const t0 = now();
      const results = new Map();
      if (!homeError) {
        remember(home, baseData);
        rememberHistory(home, baseData);
      }
      // 往回捲過的圖表切走再切回來，載入的歷史會變短：最後切回來重算一次，和之後的試驗用相同的歷史
      const tour = !homeError && baseData.loaded > SWITCH_BARS ? [...markets, home] : markets;
      for (const [i, cx] of tour.entries()) {
        const again = i >= markets.length;
        if (again && !markets.some((m) => m !== home && m.visited)) break; // 一直沒有離開過
        const before = home.size;
        let error = cx === home && !again ? homeError?.message || '' : '';
        if (cx !== home || again) {
          status(again ? `重讀原始設定（${cx.symbol}）…` : `原始設定，商品 ${i + 1}／${markets.length}（${cx.symbol}）…`);
          let data = null;
          let stayed = true;
          // 途中斷線又恢復：不是商品的問題，重讀一次
          for (let attempt = 1; ; attempt++) {
            error = '';
            data = null;
            sawOffline = false;
            resetBase(cx);
            cx.since = null;
            try {
              data = await moveTo(cx, attempt > 1);
              await loadBars(cx);
              if (data.st) Object.assign(data, alignTo(cx, data.st));
              checkPlots(data);
              cx.first = score(data, cx);
              if (!cx.first.is.n) throw new Error(NO_IS_TRADES);
            } catch (err) {
              if (endsRun(err)) throw err;
              error = err.message;
            }
            stayed = await checkChart(baseline);
            if (!stayed && !error) error = LATE_SWITCH;
            await ensureFeed();
            // 切回第一個商品沒讀到：再試一次，不能拿較長歷史的成績和之後的試驗比
            const unread = again && error && error !== NO_IS_TRADES;
            if (!sawOffline && !unread) break;
            if (owed) owed.at = now(); // 恢復連線後才會送來，重新計時
            if (data && stayed) Object.assign(cx, { raw: data.raw, rawFor: nowKey });
            if (attempt >= (sawOffline ? MAX_BASELINE_READS : 2)) {
              if (sawOffline) error = FLAPPING_MSG;
              break;
            }
          }
          if (again && error && error !== NO_IS_TRADES) {
            throw new Fatal(`切回「${cx.symbol}」後讀不到原始設定的成績（${error.replace(/。$/, '')}），請重新執行。`, 'errors');
          }
          if (!error) {
            remember(cx, data);
            rememberHistory(cx, data);
            if (again && cx.size < before * 0.95) {
              notes.push(
                `「${cx.symbol}」切換後只載入 ${cx.size} 根 K 線（原本至少 ${before} 根），原始設定已用這段歷史重算。想用更長的歷史，請先把圖表縮小到看得到更多 K 線，再開始調參。`,
              );
            }
          }
        }
        if (error) {
          results.delete(cx);
          dropped.push({ symbol: cx.symbol, reason: error });
          notes.push(`商品「${cx.symbol}」無法使用，已略過：${error}`);
        } else results.set(cx, cx.first);
      }
      active = [...results.keys()];
      if (!active.length) {
        throw new Fatal(`沒有任何商品可以調參：${dropped.map((d) => `${d.symbol}（${d.reason}）`).join('、')}`, 'unsupported');
      }
      baseScore = combine(results);
      const few = active.filter((cx) => cx.first.is.score === null || cx.first.oos.score === null);
      if (few.length) {
        const list = few.map((cx) => `${cx.symbol}（樣本內 ${cx.first.is.n} 筆、樣本外 ${cx.first.oos.n} 筆）`).join('、');
        notes.push(`原始設定在這些商品的交易數不足，算缺資料：${list}。`);
      }
      lastTrialMs = now() - t0;
    }

    /** 記住原始設定讀到多少歷史（K 線根數），之後每次都要載齊才計分 */
    function rememberHistory(cx, data) {
      cx.size = data.loaded;
      if (mode !== 'strategy' || cx.size >= HISTORY_BARS || !fin(data.since)) return;
      cx.since = data.trades.reduce((min, t) => Math.min(min, t.entryTime), data.since);
    }

    /** 參數已改好，依序讀每個商品：從目前的商品開始，下一次試驗就反方向，每次只切換 n-1 次 */
    async function readAll(applied, unmoved) {
      const at = active.indexOf(here);
      const order =
        at === 0 ? active : at === active.length - 1 ? active.slice().reverse() : [here, ...active.filter((cx) => cx !== here)];
      const results = new Map();
      let same = unmoved;
      for (const [k, cx] of order.entries()) {
        checkStop();
        status(`試驗 ${trials.length + 1}／${trialCap}，商品 ${k + 1}／${order.length}（${cx.symbol}）…`);
        let data = null;
        let scored = null;
        let error = '';
        const lastSig = cx.sig;
        try {
          data = k === 0 ? (await readHere(unmoved)).data : await moveTo(cx);
          if (data.loaded < cx.size * 0.95) throw new Error('切換商品後載入的歷史資料比原始設定時短，無法比較');
          scored = score(data, cx);
        } catch (err) {
          if (endsRun(err)) throw err;
          error = err.message;
        }
        if (!(await checkChart(applied)) && !error) error = LATE_SWITCH;
        if (error) {
          results.set(cx, { error });
          continue;
        }
        if (data.sig !== lastSig) same = false;
        remember(cx, data);
        results.set(cx, scored);
      }
      const good = active.map((cx) => ({ cx, r: results.get(cx) })).filter((x) => !x.r.error);
      if (!good.length) throw new Error(`每個商品都沒有資料：${results.get(order[0]).error}`);
      const pool = good.map(({ cx, r }) => ({ profits: r.profits, base: mode === 'signals' ? null : cx.base }));
      return {
        rec: { values: applied, ...combine(results), unchanged: same },
        profits: { all: poolProfits(pool, 'all'), oos: poolProfits(pool, 'oos') },
      };
    }

    async function enterD6() {
      const code = await readPineSource(call);
      const decl = /(?:^|\n)[ \t]*(?:indicator|strategy)[ \t]*\(([^\n]*)/.exec(code);
      const titles = decl ? [...decl[1].matchAll(/(["'])((?:\\.|(?!\1).)*)\1/g)].map((m) => m[2]) : [];
      if (!titles.includes(studyName)) {
        throw new Fatal(`此頁面無法直接改參數，而 Pine 編輯器裡的腳本不是「${studyName}」，不改寫。`, 'unsupported');
      }
      const dry = setDefaults(code, Object.fromEntries(inputs.map((i) => [i.label, i.value])));
      if (dry.skipped.length) {
        const why = dry.skipped.map((s) => `${s.key}（${s.reason}）`).join('、');
        throw new Fatal(`此頁面無法直接改參數，腳本預設值也無法改寫：${why}`, 'unsupported');
      }
      // 手動改過的參數不在程式碼裡，編輯器的程式碼也可能比圖表上的新：
      // 只要有一個參數無法確認和程式碼一致，重新加到圖表後就可能回不去，不走這條路
      const manual = [
        ...unsafeForRewrite(code, meta.list),
        ...meta.list.filter((i) => i.defval !== undefined && i.value !== i.defval).map((i) => i.name),
      ];
      if (manual.length) {
        const which = [...new Set(manual)].join('、');
        throw new Fatal(`此頁面無法直接改參數，而「${which}」的值和腳本預設值不同或無法確認，改寫腳本後會無法還原，不執行`, 'unsupported');
      }
      originalCode = code;
      backup.code = code;
      backup.codeWritten = false;
      backup.others = untuned(meta.list, ids);
      await saveOwnBackup(storage, backup);
      d6 = true;
      trialCap = Math.min(maxTrials, TUNE_LIMITS.d6MaxTrials);
      notes.push(`此頁面無法直接改指標參數，改用「改寫腳本預設值」備援方式，最多 ${TUNE_LIMITS.d6MaxTrials} 次。`);
    }

    async function d6Apply(values) {
      const changes = Object.fromEntries(inputs.map((i) => [i.label, values[i.name]]));
      const next = setDefaults(originalCode, changes);
      if (next.skipped.length) throw new Error('無法改寫腳本預設值。');
      const chk = await call('pine_check', { source: next.code });
      const errors = chk.result?.errors || chk.errors || [];
      if (chk.success !== true && errors.length) throw new Error(`編譯錯誤：${errors[0].message || errors[0]}`);
      if (!touched) await checkChart(baseline);
      checkStop();
      backup.codeWritten = true;
      await saveOwnBackup(storage, backup);
      touched = true;
      await writePine(call, next.code);
      currentId = await waitValues(call, { studyId: currentId, studyName, wanted: values, now, sleep, stopped });
      backup.studyId = currentId;
      await saveOwnBackup(storage, backup);
      await sleep(D6_SETTLE_MS);
    }

    /** 改完參數後讀目前這個商品；回報沒有變化時隔一下再讀一次 */
    async function readHere(unmoved) {
      let data = await readData(currentId, here);
      let unchanged = false;
      if (unmoved && (!d6 || data.sig === here.sig)) {
        await sleep(UNCHANGED_REREAD_MS);
        data = await readData(currentId, here);
        unchanged = data.sig === here.sig;
      }
      here.sig = data.sig;
      return { data, unchanged };
    }

    async function trial(values) {
      // 備份若被清掉就補寫自己的
      await saveOwnBackup(storage, backup);
      // 上一次沒讀到最後一個商品：先回到資料確定的商品，才不會把別的商品的資料算進來
      if (multi && (!proven || !active.includes(here))) {
        await moveTo([active[active.length - 1], ...active].find((cx) => cx.raw && cx.rawFor === nowKey) || active.find((cx) => cx !== here) || active[0]);
        if (!(await checkChart(touched ? null : baseline))) throw new Error(LATE_SWITCH);
      }
      let applied = values;
      let unmoved = false;
      if (!d6) {
        const before = touched;
        nowKey = null;
        touched = true; // 呼叫失敗時也當作可能改到了
        const r = await call('set_study_inputs', { study_id: currentId, values });
        const got = r.applied || {};
        if (r.via === 'none') touched = before;
        if (r.via === 'none' && multi) throw new Fatal('此頁面無法直接改指標參數，備援方式不支援多個商品', 'unsupported');
        if (r.via === 'none' && ids.some((id) => got[id] !== values[id])) await enterD6();
        else {
          if (!r.ready) throw new Error('指標重算逾時，不採用這次資料。');
          applied = { ...values };
          for (const id of ids) if (got[id] !== undefined) applied[id] = got[id];
          unmoved = r.changed === false;
        }
      }
      if (d6) {
        await d6Apply(values);
        unmoved = true; // 沒有重算完成旗標：資料沒變就重讀一次
      }
      checkStop();
      nowKey = keyOf(applied);
      if (multi) return readAll(applied, unmoved);
      const { data, unchanged } = await readHere(unmoved);
      await checkChart(applied); // 試驗途中切換圖表或改參數：這筆資料不能用
      const scored = score(data, here);
      return { rec: { values: applied, ...judged(scored), unchanged }, profits: scored.profits };
    }

    try {
      if (multi) await baselineTour();
      while (true) {
        checkStop();
        if (now() + lastTrialMs >= deadline && trials.length) {
          stopReason = 'time';
          break;
        }
        if (trials.length >= trialCap) {
          stopReason = 'trials';
          break;
        }
        const next = search.next();
        if (!next) {
          stopReason = search.issued >= maxTrials ? 'trials' : 'done';
          break;
        }
        if (next.phase === 'baseline') {
          search.record(baseline, rank(baseScore.is), ...scoresOf(baseScore));
          push({ index: 1, phase: 'baseline', values: { ...baseline }, ...baseScore });
          if (!searchOpts.candidates.length && proposer && maxTrials > 1) {
            status('請 AI 建議候選組合（只提供樣本內資料）…');
            searchOpts.candidates = keyedById(inputs, await propose(inputs, baseline, baseScore.is, maxTrials, deadline, ctl, notes, hasTargets ? targets : null));
          }
          continue;
        }
        await ensureFeed();
        await checkChart(touched ? null : baseline);
        if (lastSetAt !== null && now() - lastSetAt < MIN_TRIAL_GAP_MS) await sleep(MIN_TRIAL_GAP_MS - (now() - lastSetAt));
        checkStop();
        status(`試驗 ${trials.length + 1}／${trialCap}…`);
        const t0 = now();
        lastSetAt = t0;
        const index = trials.length + 1;
        try {
          sawOffline = false;
          const { rec, profits } = await trial(next.values);
          await ensureFeed();
          // 中斷期間改的參數不一定有重算，讀到的可能是上一組的資料
          if (sawOffline) throw new Error('試驗途中 TradingView 連線中斷過，不採用');
          consecutive = 0;
          search.record(next.values, rec.unchanged ? null : rank(rec.is), ...(rec.unchanged ? [] : scoresOf(rec)));
          const full = { index, phase: next.phase, ...rec };
          profitsOf.set(full, profits);
          push(full);
        } catch (err) {
          if (err instanceof Stopped || err instanceof Fatal || err instanceof TimeUp) throw err;
          await ensureFeed(); // 失敗可能是斷線造成的；最後一次試驗也要查
          search.record(next.values, null);
          push({ index, phase: next.phase, values: { ...next.values }, error: err.message });
          if (++consecutive >= MAX_CONSECUTIVE_ERRORS) {
            stopReason = 'errors';
            stopDetail = err.message;
            break;
          }
        }
        lastSetAt = now();
        lastTrialMs = now() - t0;
      }
    } catch (err) {
      if (err instanceof Stopped) stopReason = 'stopped';
      else if (err instanceof Fatal) {
        stopReason = err.reason;
        stopDetail = err.message;
      } else if (await isOffline()) {
        // 時間到或讀取失敗的時候連線是斷的：原因是斷線
        stopReason = 'disconnected';
        stopDetail = OFFLINE_MSG;
      } else if (err instanceof TimeUp) stopReason = 'time';
      else {
        stopReason = 'errors';
        stopDetail = err?.message || String(err);
      }
    }

    status('還原原始設定…');
    let restore = { ok: true };
    if (touched || moved) restore = await restoreCore({ call, storage, backup, now, sleep, symbolOnly: !touched, stopped });
    else await deleteBackup(storage, runId).catch(() => {});
    if (restore.note) notes.push(restore.note);
    if (!baseScore) {
      // 多商品的原始設定沒有跑完，沒有可比較的基準
      const why = { stopped: '已停止', time: '時間不夠每個商品跑完原始設定，請減少商品或加長時間' }[stopReason] || stopDetail;
      const end = !restore.ok ? restore.error : restore.note || (moved ? '圖表已回到原本的商品與設定。' : '圖表未被修改。');
      return { ok: false, ...(!restore.ok && { hasBackup: true }), error: `${why.replace(/。$/, '')}。${end}` };
    }

    // ── 挑選（只依樣本內排名；資料沒動的試驗不列入） ──
    const usable = trials.filter((t) => t.is && !t.unchanged);
    const baseRec = { values: { ...baseline }, ...baseScore };
    const sel = select(usable, baseRec, { isRatio, scoreWeights: weights, ...(hasTargets ? { targets, weights } : {}) });
    let reason = REASON_ZH[sel.reason] || sel.reason;
    if (sel.recommend && sel.overfit) reason = '樣本內較好，但樣本外落差太大';
    if (trials.length > 1 && !usable.some((t) => t.phase !== 'baseline') && trials.some((t) => t.unchanged)) {
      reason = '改參數後資料完全沒有變化（參數可能不影響訊號，或成交紀錄不是這個策略的）';
    }
    if (baseScore.is.score === null || baseScore.oos.score === null) {
      notes.push(`原始設定交易數不足（樣本內 ${baseScore.is.n} 筆、樣本外 ${baseScore.oos.n} 筆；至少要 ${minTrades.is}／${minTrades.oos}）。`);
    }
    // 中途中止：只試了一部分，或圖表已不是原本的，不給建議
    const aborted = ABORT_REASONS.has(stopReason);
    if (aborted) reason = `調參中途中止（${stopDetail || STOP_REASON_ZH[stopReason]}），結果不完整，請重新執行`;
    const unchangedCount = trials.filter((t) => t.unchanged).length;
    if (unchangedCount) notes.push(`${unchangedCount} 次試驗的資料沒有變化，不列入挑選。`);
    const slim = (r) => (r ? { values: r.values, is: r.is, oos: r.oos, targets: r.targets, ...(r.perSymbol && { perSymbol: r.perSymbol }) } : null);

    // 沒有任何組合在樣本內達標時，指出最接近的一組
    let closest = null;
    const ranked = hasTargets ? usable.map((t) => ({ t, v: rank(t.is) })).filter((x) => x.v !== null) : [];
    if (ranked.length && !ranked.some((x) => x.t.targets.is.all)) {
      const { t } = ranked.reduce((a, b) => (b.v > a.v ? b : a));
      closest = { values: t.values, is: t.is, oos: t.oos, misses: t.targets.is.misses };
    }
    // 把最佳組合的成交重新抽樣（圖表已還原，只是計算）
    let monteCarlo = null;
    const picked = profitsOf.get(sel.best);
    if (picked) {
      // 多商品的損益已換算成 %；只含樣本外的模擬，淨利目標也依時間換算
      const base = multi || mode === 'signals' ? null : home.base;
      const sim = (list, goals) => simulateTrades(list, { base, targets: goals, seed: opts.seed ?? 1 });
      const all = sim(picked.all, targets);
      const oos = sim(picked.oos, oosTargets(targets, isRatio));
      if (all || oos) monteCarlo = { all, oos };
    }
    const estimated = mode === 'strategy' && markets.some((cx) => cx.estimated || (cx === home && cx.base === null));
    if (estimated) notes.push('讀不到初始資金：淨利與回撤是以「10 × 單筆損益中位數」為基準的百分比，不是帳戶報酬率。');
    if (hasTargets) {
      if (!ranked.length) notes.push('沒有任何組合的樣本內交易數足夠評分，無法判斷目標是否達成。');
      const shown = sel.best || baseRec;
      if (shown.is.n < MIN_SIM_TRADES || shown.oos.n < MIN_SIM_TRADES) {
        notes.push(`交易太少（樣本內 ${shown.is.n} 筆、樣本外 ${shown.oos.n} 筆；少於 ${MIN_SIM_TRADES} 筆的部分），目標是否達成參考性很低，也無法做蒙地卡羅模擬。`);
      }
      if ('net' in targets) {
        const unit = mode === 'signals' ? ' R' : '%';
        notes.push(`樣本外期間較短，淨利目標依時間換算：樣本內 ${r4(targets.net)}${unit}，樣本外 ${r4(oosTargets(targets, isRatio).net)}${unit}。`);
      }
      if (multi && targets.pf > PF_CAP) notes.push(`多個商品的 PF 取封頂 ${PF_CAP} 後的平均，獲利因子目標超過 ${PF_CAP} 不可能達到。`);
      if ('net' in targets || 'maxDd' in targets) {
        if (mode === 'signals') notes.push('淨利與回撤目標以 R（停損距離的倍數）計算，不是百分比。');
        else if (estimated) notes.push('讀不到初始資金：淨利與回撤目標只能比對相對值，無法判斷是否達到帳戶的百分比。');
      }
    }

    return {
      ok: true,
      mode,
      unit: mode === 'signals' ? 'R' : '%',
      symbol: chart.symbol,
      interval: chart.interval,
      study: { id: studyId, name: studyName },
      inputs: inputs.map((i) => {
        const out = { id: i.name, name: i.label, type: i.type };
        if (i.type === 'int' || i.type === 'float') Object.assign(out, { min: rangeOf(i).lo, max: rangeOf(i).hi, step: stepOf(i) });
        return out;
      }),
      isRatio,
      stopReason,
      stopDetail,
      method,
      targets,
      weights,
      closest,
      monteCarlo,
      // 多商品：beat＝最佳組合在幾個商品的樣本外勝過自己的原始設定
      symbolCheck: multi
        ? { symbols: active.map((cx) => cx.symbol), dropped, ...countBeats(sel.best?.perSymbol, baseScore.perSymbol) }
        : null,
      trials,
      errorCount: trials.filter((t) => t.error).length,
      baseline: baseRec,
      best: slim(sel.best),
      aborted,
      recommend: sel.recommend && !aborted,
      overfit: sel.overfit,
      reason,
      notes,
      restored: restore.ok,
      restoreError: restore.ok ? '' : restore.error,
      // 套用／改回用；originalCode 只在備援路徑，不提供給 AI
      target: {
        symbol: chart.symbol,
        interval: chart.interval,
        studyId: d6 ? backup.studyId : studyId,
        studyName,
        labels,
        d6,
        originalCode,
        tabId: call.tab.id,
      },
    };
  }

  async function propose(inputs, baseline, is, maxTrials, deadline, ctl, notes, targets) {
    let timer = null;
    let onStop = null;
    try {
      const task = proposer({
        inputs: inputs.map((i) => {
          const out = { id: i.name, name: i.label, type: i.type, options: i.options };
          if (i.type === 'int' || i.type === 'float') Object.assign(out, { min: rangeOf(i).lo, max: rangeOf(i).hi, step: stepOf(i) });
          return out;
        }),
        baseline: { ...baseline },
        table: [{ values: { ...baseline }, IS: { ...is } }],
        maxCandidates: Math.max(1, Math.min(8, Math.floor(maxTrials / 3))),
        ...(targets && { targets: { ...targets } }),
        signal: ctl.abort.signal,
      });
      const limit = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('逾時')), Math.max(0, Math.min(proposerTimeoutMs, deadline - now())));
        onStop = () => reject(new Stopped());
        ctl.abort.signal.addEventListener('abort', onStop, { once: true });
        if (ctl.stopped) onStop();
      });
      const out = await Promise.race([task, limit]);
      return Array.isArray(out) ? out : [];
    } catch (err) {
      if (err instanceof Stopped || ctl.stopped) throw new Stopped();
      notes.push(`AI 候選組合取得失敗（${err?.message || err}），只用格點搜尋。`);
      return [];
    } finally {
      clearTimeout(timer);
      if (onStop) ctl.abort.signal.removeEventListener('abort', onStop);
    }
  }

  return {
    run,
    stop: stopTune,
    readBackup: () => readTuneBackup(storage),
    restore: () => restoreTuneBackup({ execOnChart, storage, now, sleep }),
    apply: (target, values) => applyTuneValues({ execOnChart, storage, now, sleep, target, values }),
    discard: () => discardTuneBackup(storage),
  };
}

// ───────────────────────── AI 工具 tune_inputs ─────────────────────────

const r4 = (v) => (fin(v) ? Number(v.toPrecision(4)) : v);
/** 一段的指標（PF null＝沒有虧損交易） */
export const segmentSummary = (s) =>
  s ? { score: r4(s.score), trades: s.n, PF: s.n && s.pf === null ? '∞' : r4(s.pf), NET: r4(s.net), DD: r4(s.dd) } : null;

/**
 * AI 傳來的參數：'60%'、'1,000' 這類寫法轉成數字，看不懂的就回報錯誤，不能默默忽略（忽略目標或範圍等於做了別的事）。
 * 回傳 { args } 或 { error }。
 */
function readToolArgs(raw) {
  const args = { ...(raw || {}) };
  const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const absent = (v) => v === undefined || v === null || v === '';
  const toNumber = (v) => {
    if (typeof v === 'number') return v;
    const text = typeof v === 'string' ? v.replace(/[,\s%％]/g, '') : '';
    return text ? Number(text) : NaN;
  };
  for (const key of ['targets', 'ranges', 'inputs', 'candidates', 'symbols']) {
    if (typeof args[key] === 'string' && /^\s*[[{]/.test(args[key])) {
      try { args[key] = JSON.parse(args[key]); } catch (_) { return { error: `${key} 不是有效的 JSON。` }; }
    }
  }
  if (typeof args.inputs === 'string') args.inputs = args.inputs.split(',').map((s) => s.trim()).filter(Boolean);
  if (typeof args.symbols === 'string') args.symbols = args.symbols.split(',').map((s) => s.trim()).filter(Boolean);
  if (!absent(args.symbols) && !Array.isArray(args.symbols)) return { error: 'symbols 要是商品代號的陣列，例如 ["BINANCE:ETHUSDT"]。' };
  if (!absent(args.inputs) && !Array.isArray(args.inputs)) return { error: 'inputs 要是參數 id 的陣列，例如 ["in_0"]。' };
  if (!absent(args.candidates) && !Array.isArray(args.candidates)) return { error: 'candidates 要是陣列，例如 [{"in_0": 20}]。' };

  if (!absent(args.targets)) {
    if (!isObject(args.targets)) return { error: 'targets 要是物件，例如 {"winRate": 60}。' };
    const targets = {};
    for (const [key, v] of Object.entries(args.targets)) {
      if (!TARGET_KEYS.includes(key)) return { error: `targets 沒有「${key}」。可用：${TARGET_KEYS.join('、')}。` };
      if (absent(v)) continue;
      const n = toNumber(v);
      if (!fin(n)) return { error: `targets.${key} 要是數字，收到「${String(v).slice(0, 40)}」。` };
      if (n < 0 && key !== 'net' && key !== 'maxDd') return { error: `targets.${key} 不能是負數。` };
      targets[key] = n;
    }
    args.targets = targets;
  }
  if (!absent(args.ranges)) {
    if (!isObject(args.ranges)) return { error: 'ranges 要是物件，例如 {"in_0": {"min": 5, "max": 50}}。' };
    const ranges = {};
    for (const [id, range] of Object.entries(args.ranges)) {
      if (absent(range)) continue;
      if (!isObject(range)) return { error: `ranges.${id} 要是 {min, max, step}。` };
      ranges[id] = {};
      for (const key of ['min', 'max', 'step']) {
        if (absent(range[key])) continue;
        const n = toNumber(range[key]);
        if (!fin(n)) return { error: `ranges.${id}.${key} 要是數字，收到「${String(range[key]).slice(0, 40)}」。` };
        ranges[id][key] = n;
      }
      if (ranges[id].min > ranges[id].max) return { error: `ranges.${id} 的 min 比 max 大。` };
    }
    args.ranges = ranges;
  }
  if (!absent(args.initial_capital)) {
    const raw = args.initial_capital;
    // 「50%」「1,5」不能當成金額；逗號只接受千分位
    const plain = typeof raw !== 'string' || /^\s*(\d+|\d{1,3}(,\d{3})+)(\.\d+)?\s*$/.test(raw);
    const n = plain ? toNumber(raw) : NaN;
    if (!(fin(n) && n > 0)) return { error: `initial_capital 要是大於 0 的數字，收到「${String(args.initial_capital).slice(0, 40)}」。` };
    args.initial_capital = n;
  }
  return { args };
}

/** 工具的入口：上限 30 次／3 分鐘；結束時一定是原始設定，除非 apply:true 且勝出組合通過驗證且沒有過度擬合警訊 */
export async function runTuneTool(rawArgs = {}, deps = {}) {
  const { args, error: badArgs } = readToolArgs(rawArgs);
  if (badArgs) return { status: 'error', result: { error: badArgs } };
  const runner = createTuneRunner(deps);
  const res = await runner.run({
    source: 'tool',
    studyId: args.study_id,
    inputs: args.inputs,
    ranges: args.ranges,
    mode: args.mode,
    rule: args.rule,
    ruleSet: args.rule_set,
    targets: args.targets,
    preset: args.preset,
    method: args.method,
    stop: args.stop,
    target: args.target,
    maxBars: args.max_bars,
    maxTrials: args.max_trials,
    maxMinutes: args.max_minutes,
    initialCapital: args.initial_capital,
    candidates: args.candidates,
    symbols: args.symbols,
    signal: deps.signal,
  });
  if (!res.ok) return { status: 'error', result: { error: res.error } };

  const wantApply = args.apply === true || args.apply === 'true';
  let applied = false;
  let chartNow = res.restored ? 'original' : 'unknown';
  let applyNote = '';
  let values = res.baseline.values;
  if (wantApply) {
    if (!res.recommend) applyNote = '沒有建議套用的組合，保留原始設定。';
    else if (res.overfit) applyNote = '勝出組合有過度擬合警訊，不自動套用。';
    else if (!res.restored || deps.signal?.aborted || !['done', 'trials', 'time'].includes(res.stopReason)) {
      applyNote = '調參未正常結束，不套用。';
    } else {
      const out = await runner.apply(res.target, res.best.values);
      if (out.ok) {
        applied = true;
        chartNow = 'best';
        values = res.best.values;
      } else {
        applyNote = out.error;
        if (out.restored === false) chartNow = 'unknown';
      }
    }
  }

  const hasTargets = Object.keys(res.targets).length > 0;
  // 有目標或偏重勝率時才附勝率
  const summary = (s) =>
    s && (hasTargets || res.weights.win > 0) ? { ...segmentSummary(s), winRate: r4(s.winRate) } : segmentSummary(s);
  const short = (misses) => misses.map((m) => ({ key: m.key, want: m.want, got: r4(m.got) }));
  const seg = (r) =>
    r
      ? {
          values: r.values,
          IS: summary(r.is),
          OOS: summary(r.oos),
          ...(r.targets && { misses_IS: short(r.targets.is.misses), misses_OOS: short(r.targets.oos.misses) }),
          ...(r.perSymbol && {
            per_symbol: r.perSymbol.map((p) => ({ symbol: p.symbol, IS: summary(p.is), OOS: summary(p.oos), ...(p.error && { error: p.error }) })),
          }),
        }
      : null;
  const order = (t) =>
    hasTargets ? objective(t.is, { targets: res.targets, weights: res.weights }) : t.is.score;
  const top = res.trials
    .filter((t) => t.is && fin(t.is.score) && !t.unchanged && t.phase !== 'baseline')
    .sort((a, b) => order(b) - order(a))
    .slice(0, 5)
    .map((t) => ({ values: t.values, IS: summary(t.is) }));
  const spread = (o, keys) => keys.map((k) => r4(o[k]));
  const sim = (m) =>
    m && {
      trades: m.n,
      NET_p5_p50_p95: spread(m.net, ['p5', 'p50', 'p95']),
      DD_p50_p95: spread(m.dd, ['p50', 'p95']),
      winRate_p5_p50_p95: spread(m.winRate, ['p5', 'p50', 'p95']),
      prob_profit: r4(m.probProfit),
      ...(m.probTargets !== null && { prob_targets: r4(m.probTargets) }),
    };
  const chartText = {
    original: '圖表目前是「原始設定」。',
    best: '圖表目前是「最佳組合」（已套用）。',
    unknown: '圖表目前的設定不確定：還原失敗，請告訴使用者到 Pine 工作室按「還原原始設定」。',
  }[chartNow];
  return {
    status: chartNow === 'unknown' ? 'error' : 'ok',
    result: {
      ...(chartNow === 'unknown' ? { error: res.restoreError || applyNote } : {}),
      chart: { settings: chartNow, text: chartText, values },
      applied,
      ...(applyNote ? { apply_note: applyNote } : {}),
      recommend: res.recommend && !res.overfit ? 'best' : 'keep_original',
      reason: res.reason,
      overfit: res.overfit,
      mode: res.mode,
      method: res.method,
      ...(hasTargets && { targets: res.targets }),
      unit: res.unit === 'R' ? 'NET/DD 單位為 R' : 'NET/DD 單位為 %',
      study: res.study,
      inputs: Object.fromEntries(res.inputs.map((i) => [i.id, i.name])),
      stopped: STOP_REASON_ZH[res.stopReason] + (res.stopDetail ? `：${res.stopDetail}` : ''),
      trials: res.trials.length,
      failed_trials: res.errorCount,
      baseline: seg(res.baseline),
      best_in_sample: seg(res.best),
      other_trials_in_sample_only: top,
      ...(res.closest && {
        closest: {
          values: res.closest.values,
          IS: summary(res.closest.is),
          OOS: summary(res.closest.oos),
          misses: short(res.closest.misses),
        },
      }),
      ...(res.symbolCheck && {
        symbols: {
          used: res.symbolCheck.symbols,
          dropped: res.symbolCheck.dropped,
          beat_own_baseline_OOS: `${res.symbolCheck.beat}/${res.symbolCheck.total}`,
        },
      }),
      ...(res.monteCarlo && {
        monte_carlo: {
          note: '最佳組合的成交重新抽樣，只代表過去交易的起伏，不是未來保證。all＝全部交易、oos＝只含樣本外。',
          all: sim(res.monteCarlo.all),
          oos: sim(res.monteCarlo.oos),
        },
      }),
      notes: res.notes,
      caution: 'IS＝樣本內（用來挑選）、OOS＝樣本外（只用來驗證）。不要依 OOS 結果改候選值重跑。過去表現不代表未來。',
    },
  };
}
