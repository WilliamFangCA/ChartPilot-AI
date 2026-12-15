/**
 * 執行中插入新指令的佇列（純模組，不碰 DOM，可單元測試）。
 *
 * 使用者在 AI 執行中送出的訊息先排進佇列：
 *  - 只有純文字項目會在下一個工具邊界插入（drainText）；帶圖片的項目永遠不在回合中途插入。
 *  - 回合正常結束後，剩下的項目（takeRest）合併成一則訊息自動送出；停止／錯誤時退回輸入框。
 */

import { MAX_IMAGES_PER_MESSAGE } from './msg-images.js';

/** 插入到模型面前的固定前綴（API 與 CLI 路徑共用） */
export const INJECT_FRAME = '[使用者在執行中補充的新指令，請優先納入]';

/** 把使用者補充的文字加上前綴；空字串回傳空字串 */
export function frameInjected(text) {
  const t = String(text ?? '').trim();
  return t ? `${INJECT_FRAME}\n${t}` : '';
}

/** 把插入的文字接在原本使用者提問之後（存檔與下一回合的歷史用，保持 user → assistant 交錯） */
export function appendInjectedText(baseText, injectedText) {
  const framed = frameInjected(injectedText);
  if (!framed) return String(baseText ?? '');
  const base = String(baseText ?? '');
  return base ? `${base}\n\n${framed}` : framed;
}

/**
 * 把回合中已插入的文字寫回歷史：以新物件取代 entry（不修改原物件，避免影響仍在使用它的請求）。
 * 找不到 entry（例如被安全機制擋下的提問已移出歷史）時不改動，避免產生連續兩則 user 訊息。
 * @returns {Array} 新的歷史陣列
 */
export function mergeInjectedIntoHistory(history, entry, texts) {
  const list = Array.isArray(history) ? [...history] : [];
  const joined = (Array.isArray(texts) ? texts : [texts])
    .map((t) => String(t ?? '').trim())
    .filter(Boolean)
    .join('\n\n');
  if (!joined) return list;
  const idx = entry ? list.lastIndexOf(entry) : -1;
  if (idx >= 0) list[idx] = { ...entry, text: appendInjectedText(entry.text, joined) };
  return list;
}

/** 合併多個項目成一則訊息：文字以空行相接，圖片依序最多 maxImages 張 */
export function combineItems(items, maxImages = MAX_IMAGES_PER_MESSAGE) {
  const list = Array.isArray(items) ? items : [];
  const text = list
    .map((it) => String(it?.text ?? '').trim())
    .filter(Boolean)
    .join('\n\n');
  const images = list.flatMap((it) => (Array.isArray(it?.images) ? it.images : [])).filter(Boolean);
  return { text, images: images.slice(0, maxImages), droppedImages: Math.max(0, images.length - maxImages) };
}

let seq = 0;
function defaultId() {
  seq += 1;
  return `inj-${Date.now().toString(36)}-${seq}`;
}

/**
 * 建立佇列。項目為 { id, text, images }。
 * @param {{ idFn?: () => string }} [opts]
 */
export function createInjectQueue({ idFn = defaultId } = {}) {
  let pending = [];
  const copy = (it) => ({ id: it.id, text: it.text, images: [...it.images] });

  return {
    /** 加入一項；文字與圖片都空則回傳 null */
    push({ text = '', images = [] } = {}) {
      const t = String(text ?? '').trim();
      const imgs = (Array.isArray(images) ? images : []).filter((u) => typeof u === 'string' && u);
      if (!t && imgs.length === 0) return null;
      const item = { id: idFn(), text: t, images: imgs };
      pending.push(item);
      return copy(item);
    },
    /** 移除尚未插入的項目；成功回傳 true */
    remove(id) {
      const before = pending.length;
      pending = pending.filter((it) => it.id !== id);
      return pending.length !== before;
    },
    /** 取出所有純文字項目（視為已插入，從佇列移除）；帶圖片的項目留在佇列 */
    drainText() {
      const taken = pending.filter((it) => it.images.length === 0);
      if (taken.length === 0) return [];
      pending = pending.filter((it) => it.images.length > 0);
      return taken.map(copy);
    },
    /** 取出剩下的全部項目並清空佇列 */
    takeRest() {
      const rest = pending.map(copy);
      pending = [];
      return rest;
    },
    /** 目前等待中的項目（副本） */
    list() {
      return pending.map(copy);
    },
    get size() {
      return pending.length;
    },
  };
}
