// Pine 自動調參：多條件規則（rules.js）與兩個面板小元件。DOM、儲存、圖表全是假的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MAX_CONDITIONS, normalizeRuleSet, rulePlots, evaluateRuleSet } from '../../src/lib/tune/rules.js';
import { evaluateRule, buildRuleSignals, SIGNAL_OPS } from '../../src/lib/tune/signals.js';
import { runBacktestOnSignals, computeStats } from '../../src/lib/analysis/backtest.js';
import { mountTuneRules } from '../../src/sidepanel/tune-rules-ui.js';
import { mountTuneVersions } from '../../src/sidepanel/tune-versions-ui.js';

// ───────────────────────── 假資料 ─────────────────────────

function rng(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

function market(seed, n = 400) {
  const r = rng(seed);
  const bars = [];
  let px = 100;
  for (let i = 0; i < n; i++) {
    const open = px;
    const close = Math.max(5, open + (r() - 0.5) * 4);
    bars.push({ time: 1000 + i * 60, open, high: Math.max(open, close) + r(), low: Math.min(open, close) - r(), close });
    px = close;
  }
  const wave = () => {
    let v = 50;
    return bars.map((_, i) => {
      v = Math.min(100, Math.max(0, v + (r() - 0.5) * 30));
      return i < 3 || i % 97 === 0 ? null : v;
    });
  };
  return { bars, series: { K: wave(), D: wave(), F: bars.map(() => (r() < 0.15 ? 1 : 0)) } };
}

const PARAMS = { stop: { type: 'atr', value: 1.5 }, target: { type: 'rr', value: 2 }, maxBars: 20 };
const refOf = (op) => (op === 'nonzero' ? {} : { ref: op.startsWith('cross') ? 'D' : 40 });

// ───────────────────────── S1 規則 ─────────────────────────

test('S1 normalizeRuleSet: validation, limits, legacy single rule, rulePlots', () => {
  const c = { plot: 'K', op: 'cross_above', ref: 'D' };
  assert.deepEqual(normalizeRuleSet({ long: [c, { plot: 'K', op: 'lt', ref: '25' }] }).ruleSet, {
    long: [c, { plot: 'K', op: 'lt', ref: 25 }],
    short: [],
  });
  assert.deepEqual(normalizeRuleSet({ short: [{ plot: 'F', op: 'nonzero', ref: 'D' }] }).ruleSet.short, [{ plot: 'F', op: 'nonzero' }]);
  assert.deepEqual(normalizeRuleSet({ ...c, side: 'short', edge: true }).ruleSet, { long: [], short: [c] });
  for (const bad of [
    null,
    {},
    { long: [], short: [] },
    { long: 'x' },
    { long: Array(MAX_CONDITIONS + 1).fill(c) },
    { long: [{ plot: '', op: 'gt', ref: 1 }] },
    { long: [{ plot: 'K', op: 'up', ref: 1 }] },
    { long: [{ plot: 'K', op: 'gt' }] },
    { long: [{ plot: 'K', op: 'gt', ref: '  ' }] },
    { long: [{ plot: 'K', op: 'gt', ref: NaN }] },
    { ...c },
  ]) {
    const r = normalizeRuleSet(bad);
    assert.ok(r.error && !r.ruleSet, JSON.stringify(bad));
    assert.match(r.error, /[\u4e00-\u9fff]/);
  }
  assert.equal(MAX_CONDITIONS, 4);
  assert.ok(normalizeRuleSet({ long: Array(MAX_CONDITIONS).fill(c) }).ruleSet);
  assert.deepEqual(rulePlots({ long: [c, { plot: 'K', op: 'lt', ref: 25 }], short: [{ plot: 'F', op: 'nonzero' }] }), ['K', 'D', 'F']);
});

test('S1 a single-condition set equals evaluateRule with edge:true (cross ops also without edge)', () => {
  let traded = 0;
  for (const seed of [1, 7, 23]) {
    const { bars, series } = market(seed);
    for (const op of SIGNAL_OPS) {
      for (const side of ['long', 'short']) {
        const rule = { plot: op === 'nonzero' ? 'F' : 'K', op, ...refOf(op), side };
        const got = evaluateRuleSet(bars, series, { [side]: [rule] }, PARAMS);
        const { tradesIs, tradesOos, ...rest } = got;
        assert.deepEqual(rest, evaluateRule(bars, series, { ...rule, edge: true }, PARAMS), `${seed} ${op} ${side}`);
        if (op.startsWith('cross')) assert.deepEqual(rest, evaluateRule(bars, series, rule, PARAMS));
        assert.equal(tradesIs.length, got.is.n);
        assert.equal(tradesOos.length, got.oos.n);
        traded += tradesIs.length + tradesOos.length;
      }
    }
  }
  assert.ok(traded > 100);
});

/** 價格不動、停損停利碰不到：每筆交易固定抱 maxBars 根，進場位置可直接推得 */
function flat(n) {
  return Array.from({ length: n }, (_, i) => ({ time: i, open: 100, high: 101, low: 99, close: 100 }));
}

test('S1 AND on the same bar; entry only on the first bar where all hold', () => {
  const n = 40;
  const bars = flat(n).map((b, i) => ({ ...b, open: 100 + i * 0.001, close: 100 + i * 0.001 }));
  const A = bars.map((_, i) => (i >= 5 && i < 30 ? 1 : 0));
  const B = bars.map((_, i) => ((i >= 2 && i < 8) || (i >= 12 && i < 20) || i >= 33 ? 1 : 0));
  const both = { long: [{ plot: 'A', op: 'nonzero' }, { plot: 'B', op: 'gt', ref: 0 }] };
  const params = { stop: { type: 'points', value: 50 }, target: { type: 'points', value: 50 }, maxBars: 1, isRatio: 0.99 };
  const got = evaluateRuleSet(bars, { A, B }, both, params);
  // 全部成立的區段是 5..7、12..19 → 只在第 5、12 根進場（抱一根就出場，也不會重複進）
  assert.equal(got.tradesIs.length, 2);
  const want = [5, 12].map((i) => (bars[i + 1].close - bars[i + 1].open) / 50);
  assert.deepEqual(got.tradesIs, want);
});

test('S1 long and short run separately and are merged by exit time', () => {
  const { bars, series } = market(11);
  const long = [{ plot: 'K', op: 'cross_above', ref: 'D' }];
  const short = [{ plot: 'K', op: 'cross_below', ref: 'D' }];
  const got = evaluateRuleSet(bars, series, { long, short }, PARAMS);
  const split = got.split;
  const spec = (side) => ({ ...got.spec, side });
  for (const [lo, hi, key, seg] of [[0, split, 'tradesIs', 'is'], [split, bars.length, 'tradesOos', 'oos']]) {
    const trades = [['long', long[0]], ['short', short[0]]].flatMap(([side, c]) => {
      const sig = buildRuleSignals(bars, series, { ...c, side });
      return runBacktestOnSignals(bars.slice(lo, hi), sig.slice(lo, hi), spec(side)).trades;
    });
    trades.sort((a, b) => a.exitTime - b.exitTime || a.entryTime - b.entryTime);
    assert.deepEqual(got[key], trades.map((t) => t.r));
    const st = computeStats(trades);
    assert.equal(got[seg].n, st.trades);
    assert.equal(got[seg].net, st.totalR);
    assert.equal(got[seg].dd, st.maxDrawdownR);
  }
  assert.equal(got.spec.side, 'both');
});

test('S1 errors: unknown plot, bad stop, empty set', () => {
  const { bars, series } = market(1, 50);
  assert.match(evaluateRuleSet(bars, series, { long: [{ plot: 'Z', op: 'nonzero' }] }, PARAMS).error, /Z/);
  assert.ok(evaluateRuleSet(bars, series, { long: [{ plot: 'F', op: 'nonzero' }] }, {}).error);
  assert.ok(evaluateRuleSet(bars, series, { long: [] }, PARAMS).error);
});

// ───────────────────────── S2 不偷看未來 ─────────────────────────

const SET = {
  long: [{ plot: 'K', op: 'cross_above', ref: 'D' }, { plot: 'K', op: 'lt', ref: 55 }],
  short: [{ plot: 'K', op: 'gt', ref: 60 }],
};

test('S2 changing later bars never changes earlier trades', () => {
  const { bars, series } = market(5, 900);
  const other = market(99, 900);
  for (const k of [300, 500, 700]) {
    const mix = (a, b) => a.map((v, i) => (i < k ? v : b[i]));
    const changed = Object.fromEntries(Object.keys(series).map((p) => [p, mix(series[p], other.series[p])]));
    const changedBars = mix(bars, other.bars.map((b, i) => ({ ...b, time: bars[i].time })));
    const full = evaluateRuleSet(bars, series, SET, PARAMS);
    const mod = evaluateRuleSet(changedBars, changed, SET, PARAMS);
    // 只看前 k 根的結果；最後兩筆可能是兩邊在段尾被迫平倉
    const early = evaluateRuleSet(bars, series, SET, { ...PARAMS, isRatio: k / bars.length }).tradesIs.slice(0, -2);
    assert.ok(early.length >= 3, `k=${k} has ${early.length}`);
    const whole = (r) => [...r.tradesIs, ...r.tradesOos];
    const m = Math.min(early.length, full.tradesIs.length - 2, mod.tradesIs.length - 2);
    assert.ok(m >= 3, `only ${m} comparable trades`);
    for (const r of [full, mod]) assert.deepEqual(whole(r).slice(0, m), early.slice(0, m));
    if (k >= full.split) assert.deepEqual(mod.tradesIs, full.tradesIs);
  }
});

test('S2 a signal at bar i ignores plot values after i (no one-bar peek)', () => {
  const { bars, series } = market(8);
  const other = market(41);
  // 抱一根就出場：每筆交易的 R 就是進場那根的 (收 - 開) / 50，可以認出是哪一根進場
  const params = { stop: { type: 'points', value: 50 }, target: { type: 'points', value: 50 }, maxBars: 1, isRatio: 0.99 };
  const barOfR = new Map(bars.map((b, i) => [(b.close - b.open) / 50, i]));
  const entries = (s) => evaluateRuleSet(bars, s, { long: SET.long.slice(0, 1) }, params).tradesIs.map((r) => barOfR.get(r));
  const full = entries(series);
  assert.ok(full.length > 8, `entries: ${full.length}`);
  for (let k = 20; k < 380; k += 3) {
    const changed = Object.fromEntries(
      Object.keys(series).map((p) => [p, series[p].map((v, i) => (i < k ? v : other.series[p][i]))])
    );
    // 訊號在 k-1 以前 → 進場在第 k 根以前
    assert.deepEqual(entries(changed).filter((i) => i <= k), full.filter((i) => i <= k), 'k=' + k);
  }
});

test('S2 in-sample / out-of-sample split is the one of evaluateRule', () => {
  const { bars, series } = market(3);
  const holes = bars.map((b, i) => (i % 50 === 7 ? { ...b, close: null } : b));
  for (const isRatio of [undefined, 0.5]) {
    const a = evaluateRuleSet(holes, series, SET, { ...PARAMS, isRatio });
    const b = evaluateRule(holes, series, { ...SET.short[0], side: 'short', edge: true }, { ...PARAMS, isRatio });
    assert.equal(a.split, b.split);
  }
  const outOnly = evaluateRuleSet(bars, series, SET, { ...PARAMS, minTrades: { is: 100000, oos: 1 } });
  assert.equal(outOnly.is.score, null);
  assert.equal(typeof outOnly.oos.score, 'number');
});

// ───────────────────────── 假 DOM ─────────────────────────

class El {
  constructor(tag) {
    this.tagName = tag;
    this.children = [];
    this.listeners = {};
    this.attrs = {};
    this.textContent = '';
    this.className = '';
    this.id = '';
    this.hidden = false;
    this.disabled = false;
    this._value = '';
  }
  set innerHTML(_) { throw new Error('innerHTML is not allowed'); }
  // select 和真的瀏覽器一樣：沒有這個選項就變成空字串
  get value() { return this._value; }
  set value(v) {
    this._value = this.tagName === 'select' && !this.children.some((o) => o.value === String(v)) ? '' : String(v);
  }
  appendChild(k) { this.children.push(k); return k; }
  replaceChildren(...kids) { this.children = kids; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  fire(type) { return Promise.all((this.listeners[type] || []).map((fn) => fn({}))); }
  click() { return this.disabled ? Promise.resolve() : this.fire('click'); }
}
const fakeDoc = { createElement: (tag) => new El(tag) };

function all(el, cls, out = []) {
  if (String(el.className).split(' ').includes(cls)) out.push(el);
  for (const k of el.children) all(k, cls, out);
  return out;
}
const one = (el, cls) => all(el, cls)[0];
const set = (el, value, type = 'change') => {
  el.value = value;
  return el.fire(type);
};

function rulesPanel(extra = {}) {
  const host = new El('div');
  const ui = mountTuneRules(host, { doc: fakeDoc, ...extra });
  const side = (i) => all(ui.el, 'cp-tune-rules-side')[i];
  const rows = (i) => all(side(i), 'cp-tune-rules-row');
  const cell = (i, r, name) => one(rows(i)[r], `cp-tune-rules-${name}`);
  const add = (i) => one(side(i), 'cp-tune-rules-add');
  return { host, ui, side, rows, cell, add };
}

// ───────────────────────── S3 規則元件 ─────────────────────────

test('S3 build "K crosses above D and K < 25", add / remove rows, max 4 per side', async () => {
  const p = rulesPanel();
  assert.equal(p.host.children[0], p.ui.el);
  p.ui.setPlots(['K', 'D']);
  assert.equal(p.rows(0).length, 1);
  assert.equal(p.rows(1).length, 0);
  assert.deepEqual(p.ui.getRuleSet(), { long: [], short: [] });
  assert.deepEqual(p.cell(0, 0, 'op').children.map((o) => o.textContent.slice(0, 4)), ['向上穿越', '向下穿越', '大於', '小於', '有值（不']);

  await set(p.cell(0, 0, 'plot'), 'K');
  await set(p.cell(0, 0, 'ref'), 'plot:D');
  assert.equal(p.cell(0, 0, 'num').hidden, true);
  await p.add(0).click();
  await set(p.cell(0, 1, 'plot'), 'K');
  await set(p.cell(0, 1, 'op'), 'lt');
  assert.equal(p.cell(0, 1, 'num').hidden, false);
  await set(p.cell(0, 1, 'num'), '25', 'input');
  const want = { long: [{ plot: 'K', op: 'cross_above', ref: 'D' }, { plot: 'K', op: 'lt', ref: 25 }], short: [] };
  assert.deepEqual(p.ui.getRuleSet(), want);
  assert.deepEqual(normalizeRuleSet(p.ui.getRuleSet()).ruleSet, want);

  await p.add(1).click();
  await set(p.cell(1, 0, 'plot'), 'D');
  await set(p.cell(1, 0, 'op'), 'nonzero');
  assert.equal(p.cell(1, 0, 'ref').hidden, true);
  assert.equal(p.cell(1, 0, 'num').hidden, true);
  assert.deepEqual(p.ui.getRuleSet().short, [{ plot: 'D', op: 'nonzero' }]);

  await p.add(0).click();
  await p.add(0).click();
  assert.equal(p.rows(0).length, 4);
  assert.equal(p.add(0).disabled, true);
  await p.add(0).fire('click');
  assert.equal(p.rows(0).length, 4);

  await p.cell(0, 0, 'del').click();
  assert.equal(p.rows(0).length, 3);
  assert.equal(p.add(0).disabled, false);
  assert.deepEqual(p.ui.getRuleSet().long, [want.long[1]]);
  assert.equal(p.cell(0, 0, 'and').hidden, true);
  assert.equal(p.cell(0, 1, 'and').hidden, false);
});

test('S3 half-filled rows are kept so normalizeRuleSet can complain; help, 或 and labels', async () => {
  const p = rulesPanel();
  p.ui.setPlots(['K']);
  await set(p.cell(0, 0, 'plot'), 'K');
  assert.match(normalizeRuleSet(p.ui.getRuleSet()).error, /做多第 1 個條件/);
  assert.match(one(p.ui.el, 'cp-tune-rules-help').textContent, /K 向上穿越 D，而且 K 小於 25/);
  assert.match(one(p.ui.el, 'cp-tune-rules-or').textContent, /^或/);
  for (const name of ['plot', 'op', 'ref', 'num', 'del']) assert.match(p.cell(0, 0, name).attrs['aria-label'], /做多第 1 個條件/);
  assert.equal(one(p.ui.el, 'cp-tune-rules-ai'), undefined, 'no AI button without suggest');
});

test('S3 setRuleSet / setPlots keep chosen values and mark missing ones', () => {
  const p = rulesPanel();
  const rs = { long: [{ plot: 'K', op: 'cross_above', ref: 'D' }], short: [{ plot: 'K', op: 'gt', ref: 80 }] };
  p.ui.setRuleSet(rs);
  assert.deepEqual(p.ui.getRuleSet(), rs, 'before plots are known');
  assert.equal(p.cell(0, 0, 'plot').attrs['aria-invalid'], 'false');
  p.ui.setPlots(['K', 'X']);
  assert.deepEqual(p.ui.getRuleSet(), rs);
  assert.equal(p.cell(0, 0, 'plot').value, 'K');
  assert.equal(p.cell(0, 0, 'ref').value, 'plot:D');
  assert.equal(p.cell(0, 0, 'ref').attrs['aria-invalid'], 'true');
  assert.ok(p.cell(0, 0, 'ref').children.some((o) => o.textContent === 'D（找不到）'));
  assert.match(one(p.ui.el, 'cp-tune-rules-missing').textContent, /「D」/);
  p.ui.setPlots(['K', 'D']);
  assert.equal(p.cell(0, 0, 'ref').attrs['aria-invalid'], 'false');
  assert.equal(one(p.ui.el, 'cp-tune-rules-missing').hidden, true);
  // 舊的單一規則
  p.ui.setRuleSet({ plot: 'D', op: 'lt', ref: 20, side: 'short' });
  assert.deepEqual(p.ui.getRuleSet(), { long: [], short: [{ plot: 'D', op: 'lt', ref: 20 }] });
  p.ui.setRuleSet(null);
  assert.equal(p.rows(0).length, 1);
});

test('S3 AI fill goes through normalizeRuleSet and plot names are checked', async () => {
  let answer;
  const asked = [];
  const p = rulesPanel({
    suggest: async (q) => {
      asked.push(q);
      return answer();
    },
  });
  const ai = () => one(p.ui.el, 'cp-tune-rules-ai');
  const msg = () => one(p.ui.el, 'cp-tune-rules-msg').textContent;
  assert.equal(ai().textContent, '請 AI 幫我填');
  await ai().click();
  assert.equal(asked.length, 0);
  assert.match(msg(), /線圖/);

  p.ui.setPlots(['K', 'D']);
  answer = () => ({ long: [{ plot: 'K', op: 'lt', ref: '25' }] });
  await ai().click();
  assert.deepEqual(asked[0], { plots: ['K', 'D'] });
  assert.deepEqual(p.ui.getRuleSet(), { long: [{ plot: 'K', op: 'lt', ref: 25 }], short: [] });
  const kept = p.ui.getRuleSet();
  for (const [a, re] of [
    [() => ({ long: [{ plot: 'K', op: 'between', ref: 1 }] }), /不能用/],
    [() => ({ short: [{ plot: 'K', op: 'gt', ref: 'Ghost' }] }), /不存在的線圖「Ghost」/],
    [() => null, /不能用/],
    [() => { throw new Error('連線逾時'); }, /AI 填寫失敗：連線逾時/],
  ]) {
    answer = a;
    await ai().click();
    assert.match(msg(), re);
    assert.deepEqual(p.ui.getRuleSet(), kept);
    assert.equal(ai().disabled, false);
  }
});

test('S3 controls are locked while AI answers and by setDisabled; a late answer is dropped', async () => {
  let done;
  const p = rulesPanel({ suggest: () => new Promise((r) => (done = r)) });
  p.ui.setPlots(['K']);
  const ai = one(p.ui.el, 'cp-tune-rules-ai');
  const pending = ai.click();
  assert.equal(ai.disabled, true);
  assert.equal(p.cell(0, 0, 'plot').disabled, true);
  p.ui.setDisabled(true);
  done({ long: [{ plot: 'K', op: 'gt', ref: 1 }] });
  await pending;
  assert.deepEqual(p.ui.getRuleSet(), { long: [], short: [] });
  assert.match(one(p.ui.el, 'cp-tune-rules-msg').textContent, /沒有套用/);
  assert.equal(p.cell(0, 0, 'op').disabled, true);
  assert.equal(p.add(0).disabled, true);
  p.ui.setDisabled(false);
  assert.equal(p.cell(0, 0, 'op').disabled, false);
});

// ───────────────────────── S4 版本元件 ─────────────────────────

const VERSIONS = [
  { id: 'a', createdAt: 1000, symbol: 'BINANCE:BTCUSDT', round: 1, status: 'compile-error', code: '//@version=6\nindicator("舊版 KD", overlay=false)\nplot(close)' },
  { id: 'b', createdAt: 3000, symbol: 'TWSE:2330', round: 3, status: 'passed', code: '//@version=6\n// indicator("註解")\nstrategy(shorttitle="短", title=\'My "Strat"\', overlay=true)' },
  { id: 'c', createdAt: 2000, symbol: 'X', round: 2, status: 'passed', code: 'indicator("太長")', truncated: true },
];

async function versionsPanel({ versions = VERSIONS, prefs = { pineAutoSave: true }, replies = {}, confirm = () => true } = {}) {
  const calls = [];
  const said = [];
  const loaded = [];
  const answers = {
    load_pine: { status: 'ok', result: { newScript: true } },
    pine_save: { status: 'ok', result: { saved: true } },
    pine_add_to_chart: { status: 'ok', result: { clicked: true } },
    ...replies,
  };
  const host = new El('div');
  const data = { versions };
  const ui = mountTuneVersions(host, {
    doc: fakeDoc,
    getVersions: async () => data.versions,
    getPrefs: async () => prefs,
    confirm,
    execOnChart: async (tool, params) => {
      if (tool !== 'pine_read_script') calls.push([tool, params]);
      return answers[tool];
    },
    onLoaded: async (x) => loaded.push(x),
    say: (t) => said.push(t),
  });
  await new Promise((r) => setImmediate(r));
  const select = one(ui.el, 'cp-tune-versions-select');
  const btn = one(ui.el, 'cp-tune-versions-load');
  const hint = one(ui.el, 'cp-tune-versions-hint');
  return { ui, host, data, calls, said, loaded, select, btn, hint };
}

test('S4 list is newest first with time, title, symbol, round, status; truncated is not loadable', async () => {
  const p = await versionsPanel();
  assert.deepEqual(p.select.children.map((o) => o.value), ['b', 'c', 'a']);
  const [b, c, a] = p.select.children.map((o) => o.textContent);
  const time = new Date(3000).toLocaleString('zh-TW', { hour12: false });
  for (const part of [time, 'My "Strat"', 'TWSE:2330', '第 3 輪', '通過']) assert.ok(b.includes(part), part);
  assert.ok(a.includes('舊版 KD') && a.includes('編譯錯誤'));
  assert.ok(c.includes('不能載入'));
  assert.equal(p.select.children[1].disabled, true);
  assert.equal(p.select.value, 'b');
  assert.equal(one(p.ui.el, 'cp-field-label').htmlFor, p.select.id);
  await set(p.select, 'c');
  assert.equal(p.btn.disabled, true);
  await p.btn.fire('click');
  assert.equal(p.calls.length, 0);
});

test('S4 load → save → add, then onLoaded with the title', async () => {
  const p = await versionsPanel();
  await p.btn.click();
  assert.deepEqual(p.calls.map((c) => c[0]), ['load_pine', 'pine_save', 'pine_add_to_chart']);
  assert.equal(p.calls[0][1].code, VERSIONS[1].code);
  assert.match(p.calls[1][1].name, /^ChartPilot-2330-\d{8}-\d{6}$/);
  assert.deepEqual(p.calls[2][1], { no_save: false });
  assert.deepEqual(p.loaded, [{ title: 'My "Strat"' }]);
  assert.equal(p.btn.disabled, false);
});

test('S4 auto save off: no pine_save, add with no_save', async () => {
  const p = await versionsPanel({ prefs: { pineAutoSave: false } });
  await p.btn.click();
  assert.deepEqual(p.calls.map((c) => c[0]), ['load_pine', 'pine_add_to_chart']);
  assert.deepEqual(p.calls[1][1], { no_save: true });
});

test('S4 stops at the first failure and says why; blocked save never adds', async () => {
  const cases = [
    [{ load_pine: { status: 'error', result: { error: '編輯器打不開' } } }, ['load_pine'], /載入編輯器失敗：編輯器打不開/],
    [{ pine_save: { status: 'ok', result: { saved: false, blocked: true, reason: '不是 AI 寫入的' } } }, ['load_pine', 'pine_save'], /不是 AI 寫入的.*沒有加到圖表/],
    [{ pine_save: { status: 'ok', result: { saved: true, blocked: true } } }, ['load_pine', 'pine_save'], /儲存腳本失敗/],
    [{ pine_save: { status: 'ok', result: { saved: false, reason: '尚未登入' } } }, ['load_pine', 'pine_save'], /尚未登入/],
    [{ pine_add_to_chart: { status: 'ok', result: { clicked: false, reason: '找不到按鈕' } } }, ['load_pine', 'pine_save', 'pine_add_to_chart'], /加到圖表失敗：找不到按鈕/],
    [{ load_pine: undefined }, ['load_pine'], /沒有回應/],
  ];
  for (const [replies, tools, re] of cases) {
    const p = await versionsPanel({ replies });
    await p.btn.click();
    assert.deepEqual(p.calls.map((c) => c[0]), tools);
    assert.match(p.said.at(-1), re);
    assert.equal(p.loaded.length, 0);
    assert.equal(p.btn.disabled, false);
  }
});

test('S4 empty list explains; refresh keeps the selection; setDisabled and double click', async () => {
  const p = await versionsPanel({ versions: [] });
  assert.match(p.hint.textContent, /Pine 模式.*AI 每次修改腳本/);
  assert.equal(p.hint.hidden, false);
  assert.equal(p.btn.disabled, true);

  p.data.versions = VERSIONS;
  await p.ui.refresh();
  assert.equal(p.hint.hidden, true);
  await set(p.select, 'a');
  p.data.versions = [...VERSIONS, { id: 'd', createdAt: 9000, code: 'indicator("新")' }];
  await p.ui.refresh();
  assert.equal(p.select.value, 'a');

  p.ui.setDisabled(true);
  assert.equal(p.btn.disabled, true);
  assert.equal(p.select.disabled, true);
  await p.btn.fire('click');
  assert.equal(p.calls.length, 0);
  p.ui.setDisabled(false);
  await Promise.all([p.btn.fire('click'), p.btn.fire('click')]);
  assert.equal(p.calls.filter((c) => c[0] === 'load_pine').length, 1);
});

// ───────────────────────── S5 ─────────────────────────

test('S5 no innerHTML in the two components', () => {
  for (const f of ['tune-rules-ui.js', 'tune-versions-ui.js']) {
    const src = readFileSync(new URL(`../../src/sidepanel/${f}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /innerHTML|insertAdjacentHTML|outerHTML/);
  }
});

test('S4 loading an old version asks first when the open script has edits that are in no saved version', async () => {
  const open = (code) => ({ pine_read_script: { status: 'ok', result: { code, truncated: false } } });
  const run = async (code, answer) => {
    const asked = [];
    const p = await versionsPanel({ replies: open(code), confirm: (t) => { asked.push(t); return answer; } });
    await p.btn.fire('click');
    return { asked, calls: p.calls.length, said: p.said.at(-1) };
  };
  const saved = VERSIONS[1].code;
  const no = await run(saved + '\nmine = 1', false);
  assert.deepEqual([no.asked.length, no.calls], [1, 0]);
  assert.match(no.said, /已取消載入/);
  assert.equal((await run(saved + '\nmine = 1', true)).calls, 3);
  for (const code of [saved, saved.replace(/\n/g, '\r\n'), 'indicator("別支")', '']) assert.equal((await run(code, false)).asked.length, 0, code);
});
