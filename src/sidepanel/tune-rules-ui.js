/**
 * 自動調參面板的「指標進場規則」小元件（只用 createElement / textContent）。
 * mountTuneRules(host, { doc, suggest }) → { el, setPlots, getRuleSet, setRuleSet, setDisabled }
 *
 * getRuleSet() 回傳目前畫面上的 { long, short }（完全沒填的列略過，填一半的列照樣帶出），
 * 使用端用 normalizeRuleSet() 取得錯誤訊息。
 */
import { MAX_CONDITIONS, normalizeRuleSet, rulePlots } from '../lib/tune/rules.js';

const OPS = [
  ['cross_above', '向上穿越'],
  ['cross_below', '向下穿越'],
  ['gt', '大於'],
  ['lt', '小於'],
  ['nonzero', '有值（不是 0）'],
];
const SIDES = [
  ['long', '做多'],
  ['short', '做空'],
];
const NUM = 'num';
const PLOT = 'plot:';
const HELP =
  '同一邊的條件要在同一根 K 線全部成立才進場。例：K 向上穿越 D，而且 K 小於 25。';

let mounted = 0;

export function mountTuneRules(host, { doc = globalThis.document, suggest } = {}) {
  const uid = `cp-tune-rules-${++mounted}`;
  let plots = [];
  let plotsKnown = false;
  let disabled = false;
  let busy = false;

  const h = (tag, className, text) => {
    const e = doc.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const button = (className, text, onClick) => {
    const b = h('button', `cp-btn-ghost cp-btn-sm ${className}`, text);
    b.type = 'button';
    b.addEventListener('click', onClick);
    return b;
  };
  const option = (value, text) => {
    const o = h('option', '', text);
    o.value = value;
    return o;
  };

  const root = h('div', 'cp-tune-rules');
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', '指標進場規則');
  root.appendChild(h('p', 'cp-field-hint cp-tune-rules-help', HELP));

  const sides = {};
  for (const [side, name] of SIDES) {
    if (side === 'short') root.appendChild(h('div', 'cp-tune-rules-or', '或（做多、做空各自獨立）'));
    const box = h('div', 'cp-tune-rules-side');
    const title = h('div', 'cp-field-label', name);
    title.id = `${uid}-${side}`;
    box.setAttribute('role', 'group');
    box.setAttribute('aria-labelledby', title.id);
    const list = h('div', 'cp-tune-rules-rows');
    const add = button('cp-tune-rules-add', '＋ 新增條件', () => {
      if (sides[side].rows.length >= MAX_CONDITIONS) return;
      const row = makeRow(side);
      sides[side].rows.push(row);
      render(side);
      row.plot.focus?.();
    });
    add.setAttribute('aria-label', `新增${name}條件`);
    box.appendChild(title);
    box.appendChild(list);
    box.appendChild(add);
    root.appendChild(box);
    sides[side] = { name, list, add, rows: [] };
  }

  const ai = suggest ? button('cp-tune-rules-ai', '請 AI 幫我填', askAi) : null;
  if (ai) root.appendChild(ai);
  const missing = h('p', 'cp-field-hint cp-tune-rules-missing');
  missing.setAttribute('role', 'status');
  const msg = h('p', 'cp-field-hint cp-tune-rules-msg');
  msg.setAttribute('role', 'alert');
  root.appendChild(missing);
  root.appendChild(msg);

  /** 一列條件；狀態放在 row 物件裡，畫面只是它的顯示 */
  function makeRow(side, cond = {}) {
    const ref = cond.ref;
    const refIsPlot = typeof ref === 'string' && ref !== '' && !Number.isFinite(Number(ref));
    const row = {
      side,
      state: {
        plot: typeof cond.plot === 'string' ? cond.plot : '',
        op: OPS.some(([v]) => v === cond.op) ? cond.op : 'cross_above',
        refPlot: refIsPlot ? ref : '',
        num: !refIsPlot && ref !== undefined && ref !== null ? String(ref) : '',
      },
      el: h('div', 'cp-tune-rules-row'),
      and: h('span', 'cp-tune-rules-and', '而且'),
      plot: h('select', 'cp-select cp-tune-rules-plot'),
      op: h('select', 'cp-select cp-tune-rules-op'),
      ref: h('select', 'cp-select cp-tune-rules-ref'),
      num: h('input', 'cp-input cp-tune-rules-num'),
      del: null,
    };
    const { state } = row;
    row.num.type = 'number';
    row.num.step = 'any';
    row.num.placeholder = '數值';
    for (const [v, t] of OPS) row.op.appendChild(option(v, t));
    row.plot.addEventListener('change', () => {
      state.plot = row.plot.value;
      msg.textContent = '';
      fill(row);
      showMissing();
    });
    row.op.addEventListener('change', () => {
      state.op = row.op.value;
      msg.textContent = '';
      fill(row);
      showMissing();
    });
    row.ref.addEventListener('change', () => {
      state.refPlot = row.ref.value === NUM ? '' : row.ref.value.slice(PLOT.length);
      msg.textContent = '';
      fill(row);
      showMissing();
    });
    row.num.addEventListener('input', () => {
      state.num = row.num.value;
      msg.textContent = '';
    });
    row.del = button('cp-tune-rules-del', '✕', () => {
      const s = sides[side];
      s.rows.splice(s.rows.indexOf(row), 1);
      render(side);
      showMissing();
      s.add.focus?.();
    });
    for (const e of [row.and, row.plot, row.op, row.ref, row.num, row.del]) row.el.appendChild(e);
    return row;
  }

  const gone = (name) => plotsKnown && !!name && !plots.includes(name);

  /** 依狀態與目前的線圖清單重建一列的選項 */
  function fill(row) {
    const { state } = row;
    const names = (chosen) => (chosen && !plots.includes(chosen) ? [...plots, chosen] : plots);
    const label = (p) => (gone(p) ? `${p}（找不到）` : p);
    row.plot.replaceChildren(option('', '選線圖'), ...names(state.plot).map((p) => option(p, label(p))));
    row.plot.value = state.plot;
    row.op.value = state.op;
    row.ref.replaceChildren(option(NUM, '數值'), ...names(state.refPlot).map((p) => option(PLOT + p, label(p))));
    row.ref.value = state.refPlot ? PLOT + state.refPlot : NUM;
    row.num.value = state.num;
    row.ref.hidden = state.op === 'nonzero';
    row.num.hidden = state.op === 'nonzero' || !!state.refPlot;
    row.plot.setAttribute('aria-invalid', gone(state.plot) ? 'true' : 'false');
    row.ref.setAttribute('aria-invalid', state.op !== 'nonzero' && gone(state.refPlot) ? 'true' : 'false');
  }

  function render(side) {
    const s = sides[side];
    s.rows.forEach((row, i) => {
      const where = `${s.name}第 ${i + 1} 個條件`;
      row.and.hidden = i === 0;
      row.plot.setAttribute('aria-label', `${where}：線圖`);
      row.op.setAttribute('aria-label', `${where}：比較方式`);
      row.ref.setAttribute('aria-label', `${where}：比較對象`);
      row.num.setAttribute('aria-label', `${where}：數值`);
      row.del.setAttribute('aria-label', `刪除${where}`);
      fill(row);
    });
    s.list.replaceChildren(...s.rows.map((r) => r.el));
    enable();
  }

  function enable() {
    const off = disabled || busy;
    for (const s of Object.values(sides)) {
      for (const r of s.rows) for (const e of [r.plot, r.op, r.ref, r.num, r.del]) e.disabled = off;
      s.add.disabled = off || s.rows.length >= MAX_CONDITIONS;
    }
    if (ai) ai.disabled = off;
  }

  function showMissing() {
    const lost = rulePlots(getRuleSet()).filter(gone);
    missing.textContent = lost.length ? `這個指標沒有線圖「${lost.join('、')}」，請重新選。` : '';
    missing.hidden = !lost.length;
  }

  function getRuleSet() {
    const out = { long: [], short: [] };
    for (const [side] of SIDES) {
      for (const { state } of sides[side].rows) {
        if (!state.plot && !state.refPlot && !state.num.trim()) continue;
        const cond = { plot: state.plot, op: state.op };
        if (state.op !== 'nonzero') {
          if (state.refPlot) cond.ref = state.refPlot;
          else if (state.num.trim() && Number.isFinite(Number(state.num))) cond.ref = Number(state.num);
        }
        out[side].push(cond);
      }
    }
    return out;
  }

  /** 接受 ruleSet 或舊的單一規則；null 代表清空 */
  function setRuleSet(rs) {
    let src = rs && typeof rs === 'object' ? rs : {};
    if (!src.long && !src.short && src.plot) src = { [src.side === 'short' ? 'short' : 'long']: [src] };
    for (const [side] of SIDES) {
      const list = Array.isArray(src[side]) ? src[side].slice(0, MAX_CONDITIONS) : [];
      sides[side].rows = list.map((c) => makeRow(side, c || {}));
    }
    // 兩邊都空時留一列做多，讓使用者直接填
    if (!sides.long.rows.length && !sides.short.rows.length) sides.long.rows.push(makeRow('long'));
    msg.textContent = '';
    for (const [side] of SIDES) render(side);
    showMissing();
  }

  function setPlots(names) {
    plots = [...new Set((Array.isArray(names) ? names : []).filter((p) => typeof p === 'string' && p))];
    plotsKnown = true;
    for (const [side] of SIDES) render(side);
    showMissing();
  }

  async function askAi() {
    if (disabled || busy) return;
    if (!plots.length) {
      msg.textContent = '還沒讀到線圖，請先選指標。';
      return;
    }
    busy = true;
    enable();
    msg.textContent = 'AI 填寫中…';
    try {
      const raw = await suggest({ plots: [...plots] });
      const r = normalizeRuleSet(raw);
      const unknown = r.ruleSet ? rulePlots(r.ruleSet).filter((p) => !plots.includes(p)) : [];
      if (r.error) msg.textContent = `AI 給的規則不能用（${r.error}），請再試一次或自己填。`;
      else if (unknown.length) msg.textContent = `AI 用了不存在的線圖「${unknown.join('、')}」，沒有套用。`;
      else if (disabled) msg.textContent = '現在不能改規則，AI 的結果沒有套用。';
      else {
        setRuleSet(r.ruleSet);
        msg.textContent = 'AI 填好了，請看過再開始。';
      }
    } catch (e) {
      msg.textContent = `AI 填寫失敗：${e?.message || e}`;
    } finally {
      busy = false;
      enable();
    }
  }

  setRuleSet(null);
  host.appendChild(root);

  return {
    el: root,
    setPlots,
    getRuleSet,
    setRuleSet,
    setDisabled(b) {
      disabled = !!b;
      enable();
    },
  };
}
