/**
 * 自動調參面板的「載入我存的 Pine 版本」小元件（只用 createElement / textContent）。
 * mountTuneVersions(host, { doc, getVersions, getPrefs, execOnChart, onLoaded, say, confirm }) → { el, refresh, setDisabled }
 */
import { readEditorScript } from '../lib/pine-preflight.js';
import { autoScriptName, VERSION_STATUS_TEXT } from '../lib/pine-loop.js';

const EMPTY =
  '目前沒有版本。在 Pine 模式開啟「🔁 自動檢查迴圈」後，AI 每次修改腳本都會存一份，並出現在這裡。';

/** indicator() / strategy() / library() 宣告的標題；找不到回傳 '' */
function scriptTitle(code) {
  const src = String(code || '');
  const call = /^[ \t]*(?:indicator|strategy|library)[ \t]*\(/m.exec(src);
  if (!call) return '';
  const args = src.slice(call.index + call[0].length, call.index + call[0].length + 600);
  const str = `("(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*')`;
  const m = new RegExp(`^\\s*${str}`).exec(args) || new RegExp(`\\btitle\\s*=\\s*${str}`).exec(args);
  return m ? m[1].slice(1, -1).replace(/\\(.)/g, '$1').trim() : '';
}

let mounted = 0;

export function mountTuneVersions(
  host,
  { doc = globalThis.document, getVersions, getPrefs, execOnChart, onLoaded, say = () => {}, confirm = (text) => globalThis.confirm(text) } = {}
) {
  let list = [];
  let disabled = false;
  let loading = false;
  let seq = 0;

  const h = (tag, className, text) => {
    const e = doc.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  };

  const root = h('div', 'cp-form-group cp-tune-versions');
  const select = h('select', 'cp-select cp-tune-versions-select');
  select.id = `cp-tune-versions-${++mounted}`;
  const label = h('label', 'cp-field-label', '我存的 Pine 版本');
  label.htmlFor = select.id;
  const btn = h('button', 'cp-btn-ghost cp-btn-sm cp-tune-versions-load', '載入到圖表');
  btn.type = 'button';
  const row = h('div', 'cp-tune-versions-row');
  row.appendChild(select);
  row.appendChild(btn);
  const hint = h('p', 'cp-field-hint cp-tune-versions-hint');
  hint.setAttribute('role', 'status');
  for (const e of [label, row, hint]) root.appendChild(e);

  const selected = () => list.find((v) => v.id === select.value);

  function enable() {
    select.disabled = disabled || loading || !list.length;
    const v = selected();
    btn.disabled = disabled || loading || !v || !!v.truncated;
  }

  function optionText(v) {
    const time = new Date(Number(v.createdAt) || 0).toLocaleString('zh-TW', { hour12: false });
    const parts = [
      time,
      scriptTitle(v.code) || '（未命名）',
      v.symbol || '商品不明',
      `第 ${Number(v.round) || 0} 輪`,
      VERSION_STATUS_TEXT[v.status] || String(v.status || ''),
    ];
    if (v.truncated) parts.push('程式太長沒存完整，不能載入');
    return parts.filter(Boolean).join('・');
  }

  async function refresh() {
    const mine = ++seq;
    let next = [];
    let problem = '';
    try {
      next = await getVersions();
    } catch (e) {
      problem = `讀不到版本紀錄：${e?.message || e}`;
    }
    if (mine !== seq) return; // 較舊的讀取不蓋掉較新的
    const keep = select.value;
    list = (Array.isArray(next) ? next : [])
      .filter((v) => v && typeof v === 'object' && typeof v.code === 'string' && v.code.trim())
      .map((v, i) => ({ ...v, id: String(v.id || `v${i}`) }))
      .reverse() // 紀錄是舊到新
      .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
    select.replaceChildren(
      ...list.map((v) => {
        const o = h('option', '', optionText(v));
        o.value = v.id;
        o.disabled = !!v.truncated;
        return o;
      })
    );
    const pick = list.find((v) => v.id === keep) || list.find((v) => !v.truncated) || list[0];
    select.value = pick ? pick.id : '';
    row.hidden = !list.length;
    hint.textContent = problem || (list.length ? '' : EMPTY);
    hint.hidden = !hint.textContent;
    enable();
  }

  /** 呼叫一個圖表工具；失敗時丟出可直接顯示的原因 */
  async function call(tool, params, step, passed = () => true) {
    const r = await execOnChart(tool, params);
    const res = r?.result;
    if (r?.status === 'ok' && !res?.error && passed(res)) return;
    const why = res?.reason || res?.error || '沒有回應';
    const guard = res?.blocked ? '（沒有加到圖表，以免蓋掉原本的腳本）' : '';
    throw new Error(`${step}失敗：${why}${guard}`);
  }

  /** 編輯器開著同一支腳本，而且內容不在版本紀錄裡：載入舊版會蓋掉 */
  async function isNewer(v, title) {
    const now = await readEditorScript(execOnChart).catch(() => '');
    const key = (s) => String(s || '').replace(/\s+/g, '');
    if (!key(now) || (scriptTitle(now) || '') !== (title || '')) return false;
    return !list.some((x) => !x.truncated && key(x.code) === key(now));
  }

  async function load() {
    const v = selected();
    if (disabled || loading || !v || v.truncated) return;
    loading = true;
    enable();
    const title = scriptTitle(v.code);
    try {
      if ((await isNewer(v, title)) && !confirm(`編輯器裡的「${title || '未命名'}」和這個版本不同，而且版本紀錄裡沒有。載入會換掉它，確定要載入嗎？`)) return say('已取消載入，圖表和編輯器都沒有變。');
      say('正在載入到圖表…');
      await call('load_pine', { code: v.code }, '載入編輯器');
      const autoSave = (await getPrefs())?.pineAutoSave === true;
      if (autoSave) {
        await call('pine_save', { name: autoScriptName(v.symbol) }, '儲存腳本', (res) => res?.saved === true && !res.blocked);
      }
      await call('pine_add_to_chart', { no_save: !autoSave }, '加到圖表', (res) => res?.clicked === true);
      say(`已載入「${title || '未命名'}」到圖表。`);
      await onLoaded?.({ title });
    } catch (e) {
      say(e?.message || String(e));
    } finally {
      loading = false;
      enable();
    }
  }

  btn.addEventListener('click', load);
  select.addEventListener('change', enable);
  row.hidden = true;
  hint.hidden = true;
  enable();
  host.appendChild(root);
  refresh();

  return {
    el: root,
    refresh,
    setDisabled(b) {
      disabled = !!b;
      enable();
    },
  };
}
