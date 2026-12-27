// 自動調參面板（side panel）：讀取、目標、評分、方法、範圍、版本、結果、偏好。假 DOM、假圖表、假時鐘。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TUNE_PREFS_KEY, missText, mountTunePanel, parseNumber } from '../../src/sidepanel/tune-panel.js';
import { SCORE_PRESETS } from '../../src/lib/tune/score.js';
import { SEARCH_METHODS } from '../../src/lib/tune/search.js';

class El {
  constructor(tag, doc) {
    Object.assign(this, { tagName: tag, ownerDocument: doc, children: [], listeners: {}, attrs: {}, textContent: '', value: '', hidden: false, disabled: false, checked: false, open: false });
  }
  append(...kids) { this.children.push(...kids); }
  appendChild(kid) { this.children.push(kid); return kid; }
  replaceChildren(...kids) { this.children = kids; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  setAttribute(k, v) { this.attrs[k] = v; }
  focus() { this.ownerDocument.activeElement = this; }
  fire(type) { for (const fn of this.listeners[type] || []) fn({}); }
  click() { if (!this.disabled) this.fire('click'); }
  get all() { return [this, ...this.children.flatMap((c) => c.all ?? [])]; }
  get text() { return [this.textContent, ...this.children.map((c) => c.text ?? '')].join(' '); }
}

const LEN = { id: 'len', name: 'Length', type: 'integer', defval: 20, min: 5, max: 50, step: 5 };
const MULT = { id: 'mult', name: 'Mult', type: 'float', defval: 1.5, min: 0.5, max: 5, step: 0.5 };
const good = (v) => Math.max(0, 1 - Math.abs(v.len - 35) / 30);

function fakeChart({ inputs = [LEN], quality = good } = {}) {
  const chart = {
    t: 0, log: [], store: new Map(), sets: [], error: null, plots: ['K', 'D'],
    studies: [{ id: 'a', name: 'SKDJ' }, { id: 'b', name: 'EMA' }],
    values: Object.fromEntries(inputs.map((i) => [i.id, i.defval])),
  };
  const ok = (result) => ({ status: 'ok', result });
  const trades = () => Array.from({ length: 40 }, (_, i) => {
    const oos = i >= 20;
    const time = oos ? 3900 + (i - 20) * 50 : 1000 + i * 100;
    return { side: 'long', entry_time: time, exit_time: time + 20, profit: i % 10 < Math.round(3 + 6 * quality(chart.values, oos)) ? 100 : -100 };
  });
  const page = {
    get_symbol_interval: () => ok({ symbol: 'BINANCE:BTCUSDT', interval: '60' }),
    get_studies: () => ok({ studies: chart.studies }),
    get_study_inputs: (p) => ok({ study_id: p.study_id, name: chart.studies.find((s) => s.id === p.study_id)?.name, inputs: inputs.map((i) => ({ ...i, value: chart.values[i.id] })) }),
    set_study_inputs: (p) => {
      chart.sets.push({ ...p.values });
      const previous = Object.fromEntries(Object.keys(p.values).map((k) => [k, chart.values[k]]));
      const changed = Object.entries(p.values).some(([k, v]) => chart.values[k] !== v);
      Object.assign(chart.values, p.values);
      return ok({ applied: { ...p.values }, previous, ready: true, changed: changed || undefined, ms: 50, via: 'api' });
    },
    get_strategy_trades: () => ok({ strategy: 'SKDJ', shape: 'known', total: 40, count: 40, truncated: false, trades: trades() }),
    get_study_history: () => ok({ studies: [{ id: 'a', plots: chart.plots.map((title) => ({ id: title, title })), rows: [] }] }),
    get_ohlcv_bars: () => ok({ bars: [{ time: 4900 }, { time: 5000 }] }),
  };
  chart.exec = async (name, params = {}) => {
    chart.log.push(name);
    if (chart.error) return { status: 'error', result: { error: chart.error } };
    return page[name] ? page[name](params) : { status: 'ok', result: {} };
  };
  chart.storage = {
    get: async (k) => (chart.store.has(k) ? { [k]: structuredClone(chart.store.get(k)) } : {}),
    set: async (o) => { for (const [k, v] of Object.entries(o)) chart.store.set(k, structuredClone(v)); },
    remove: async (k) => { chart.store.delete(k); },
  };
  return chart;
}

async function panel(chart, extra = {}) {
  const doc = { createElement: (tag) => new El(tag, doc), activeElement: null };
  const host = new El('div', doc);
  const p = { chart, doc, host, asked: [], answer: true, busy: false, rules: {}, versions: { refreshed: 0 }, ticks: [] };
  p.ruleSet = { long: [{ plot: 'K', op: 'cross_above', ref: 'D' }], short: [] };
  const ui = mountTunePanel(host, {
    execOnChart: chart.exec,
    storage: chart.storage,
    now: () => chart.t,
    sleep: async (ms) => { chart.t += ms; },
    isBusy: () => p.busy,
    confirm: (t) => { p.asked.push(t); return p.answer; },
    getVersions: async () => [],
    getPrefs: async () => ({}),
    mountRules: (h, deps) => {
      Object.assign(p.rules, deps, { plots: null });
      return { el: h, setPlots: (n) => { p.rules.plots = n; }, getRuleSet: () => p.ruleSet, setRuleSet() {}, setDisabled: (b) => { p.rules.disabled = b; } };
    },
    mountVersions: (h, deps) => {
      Object.assign(p.versions, deps);
      return { el: h, refresh: async () => { p.versions.refreshed++; }, setDisabled: (b) => { p.versions.disabled = b; } };
    },
    poll: (fn, ms) => {
      const entry = { fn, ms, on: true };
      p.ticks.push(entry);
      return () => { entry.on = false; };
    },
    ...extra,
  });
  p.ui = ui;
  p.c = ui.controls;
  p.parts = ui.parts;
  p.tick = async () => {
    for (const t of p.ticks) if (t.on) t.fn();
    await ui.idle();
  };
  p.type = (field, value) => { field.input.value = value; field.input.fire('change'); };
  p.pick = (group, value) => group.items.find((i) => i.value === value).input.fire('change');
  p.change = async (control, value) => { control.value = value; control.fire('change'); await ui.idle(); };
  p.press = async (name) => { p.c[name].click(); await ui.idle(); };
  p.head = () => ui.body.children.find((n) => n.className === 'cp-tune-head');
  ui.body.open = true;
  await ui.setMode('pine');
  await ui.idle();
  return p;
}

// ── P1 ──
test('P1 reading works while the AI is busy; start, apply and restore are refused with the reason at the top', async () => {
  const chart = fakeChart();
  const p = await panel(chart);
  await p.press('btnStart');
  p.busy = true;
  chart.studies = [...chart.studies, { id: 'c', name: 'New' }];
  await p.press('btnLoad');
  assert.deepEqual(p.c.study.children.map((o) => o.value), ['a', 'b', 'c']);
  await p.change(p.c.study, 'b');
  assert.equal(p.ui.checkboxes().length, 1);
  await p.change(p.c.mode, 'signals');
  assert.deepEqual(p.rules.plots, ['K', 'D']);

  const sets = chart.sets.length;
  for (const name of ['btnStart', 'btnApply', 'btnRestore']) {
    p.parts.status.textContent = '';
    await p.press(name);
    assert.match(p.parts.status.textContent, /AI 回覆進行中/, name);
  }
  assert.equal(chart.sets.length, sets);
  assert.ok(p.head().all.includes(p.parts.status), 'status sits in the head');
  assert.ok(p.ui.body.children.indexOf(p.head()) === 1, 'right below the title');
  assert.ok(p.head().all.includes(p.c.btnStart));
});

test('P1 an empty list and a failed read both say why and what to do', async () => {
  const chart = fakeChart();
  chart.studies = [];
  const p = await panel(chart);
  assert.match(p.parts.studyHint.textContent, /沒有指標或策略。請先.*重新讀取/);
  assert.equal(p.parts.studyHint.hidden, false);
  assert.equal(p.parts.versionsFold.open, true);

  chart.error = '找不到圖表分頁';
  await p.press('btnLoad');
  assert.match(p.parts.studyHint.textContent, /找不到圖表分頁.*重新讀取/);
  assert.match(p.parts.status.textContent, /找不到圖表分頁/);

  chart.error = null;
  chart.studies = [{ id: 'a', name: 'SKDJ' }];
  await p.press('btnLoad');
  assert.equal(p.parts.studyHint.hidden, true);
  assert.match(p.parts.status.textContent, /^(已重新讀取，圖表上有 1 個.*)?$/);
  assert.equal(p.c.study.value, 'a');
});

test('P1 when the AI finishes the list refreshes by itself and keeps study, ticks and ranges; polling only while open', async () => {
  const chart = fakeChart({ inputs: [LEN, MULT] });
  const p = await panel(chart);
  assert.equal(p.ticks.length, 1);
  assert.equal(p.ticks[0].ms, 1500);
  await p.change(p.c.study, 'b');
  p.ui.checkboxes()[1].box.checked = false;
  p.type(p.ui.checkboxes()[0].fields.min, '10');

  p.busy = true;
  await p.tick();
  assert.equal(p.parts.busyNote.hidden, false);
  assert.equal(p.versions.disabled, true);
  await p.press('btnStart');
  chart.values.len = 25; // AI 改了圖表
  chart.studies = [{ id: 'n', name: 'New' }, ...chart.studies];
  const reads = chart.log.filter((n) => n === 'get_studies').length;
  await p.tick();
  assert.equal(chart.log.filter((n) => n === 'get_studies').length, reads, 'no reading while nothing changed');

  p.busy = false;
  await p.tick();
  assert.equal(p.c.study.children.length, 3);
  assert.equal(p.c.study.value, 'b');
  assert.match(p.parts.inputsBox.text, /目前 25/);
  assert.deepEqual(p.ui.checkboxes().map((b) => b.box.checked), [true, false]);
  assert.equal(p.ui.checkboxes()[0].fields.min.input.value, '10');
  assert.equal(p.parts.status.textContent, '', 'the refusal is cleared');
  assert.equal(p.parts.busyNote.hidden, true);
  assert.equal(p.versions.disabled, false);

  p.ui.body.open = false;
  p.ui.body.fire('toggle');
  assert.equal(p.ticks.every((t) => !t.on), true);
});

test('P1 a study added again under a new id stays selected', async () => {
  const chart = fakeChart();
  const p = await panel(chart);
  await p.change(p.c.study, 'b');
  chart.studies = [{ id: 'a', name: 'SKDJ' }, { id: 'b2', name: 'EMA' }];
  await p.press('btnLoad');
  assert.equal(p.c.study.value, 'b2');
});

// ── P2 ──
test('P2 numbers are read leniently and misses are written in plain words', () => {
  assert.deepEqual(['', ' ', '60%', '６０', '1,200', '-3 R', '.5'].map(parseNumber), [undefined, undefined, 60, 60, 1200, -3, 0.5]);
  for (const bad of ['abc', '%', '1.2.3', '5x']) assert.ok(Number.isNaN(parseNumber(bad)), bad);
  assert.equal(missText({ key: 'winRate', want: 60, got: 54.8 }), '勝率少 5.2%（要 60%，實際 54.8%）');
  assert.equal(missText({ key: 'maxDd', want: 10, got: 13 }, 'R'), '回撤多 3R（上限 10R，實際 13R）');
  assert.match(missText({ key: 'pf', want: 2, got: null }), /獲利因子沒有資料/);
});

test('P2 a bad goal is shown at its field, stops the start and gets the focus', async () => {
  const chart = fakeChart();
  const p = await panel(chart);
  for (const [key, value, why] of [['winRate', '120', /0 到 100/], ['pf', '-1', /不能小於 0/], ['minTrades', '2.5', /整數/], ['net', 'abc', /請輸入數字/]]) {
    const f = p.c.goals[key];
    p.type(f, value);
    assert.match(f.error.textContent, why);
    assert.equal(f.error.hidden, false);
    assert.equal(f.input.attrs['aria-invalid'], 'true');
    await p.press('btnStart');
    assert.equal(chart.sets.length, 0);
    assert.match(p.parts.status.textContent, /有欄位要修正/);
    assert.equal(p.doc.activeElement, f.input);
    p.type(f, '');
    assert.equal(f.error.hidden, true);
  }
});

test('P2 the unit of profit and drawdown follows the mode and each unit keeps its own number', async () => {
  const p = await panel(fakeChart());
  const { net, maxDd } = p.c.goals;
  assert.match(net.labelNode.textContent, /%/);
  p.type(net, '30');
  await p.change(p.c.mode, 'signals');
  assert.match(net.labelNode.textContent, /R/);
  assert.match(maxDd.labelNode.textContent, /R/);
  assert.equal(net.input.value, '');
  p.type(net, '5');
  await p.change(p.c.mode, 'strategy');
  assert.equal(net.input.value, '30');
  assert.match(p.ui.body.text, /不能憑空做出勝率/);
  assert.match(p.ui.body.text, /勝率高也不代表會賺錢/);
});

// ── P3 ──
test('P3 a preset fills the weights, editing one switches to custom, and the weights reach the score', async () => {
  const p = await panel(fakeChart());
  p.pick(p.c.preset, 'winrate');
  assert.deepEqual(Object.fromEntries(Object.entries(p.c.weights).map(([k, f]) => [k, f.value])), { ...SCORE_PRESETS.winrate });
  const score = () => /分數 (-?[\d.]+)/.exec(p.parts.tbody.children[0].text)[1];
  await p.press('btnStart');
  const before = score();

  for (const [k, v] of Object.entries({ pf: '1', net: '0', dd: '0', win: '0' })) p.type(p.c.weights[k], v);
  assert.equal(p.c.preset.value, 'custom');
  assert.equal(p.c.preset.items.find((i) => i.value === 'custom').input.checked, true);
  assert.equal(p.c.preset.items.find((i) => i.value === 'winrate').input.checked, false);
  await p.press('btnStart');
  assert.equal(score(), '0.5', '12 wins of 20: profit factor 1.5, minus 1');
  assert.notEqual(before, '0.5');

  p.type(p.c.weights.pf, '0');
  const rows = p.parts.tbody.children.length;
  await p.press('btnStart');
  assert.match(p.c.weights.pf.error.textContent, /至少一個權重/);
  assert.equal(p.parts.tbody.children.length, rows);
});

// ── P4 ──
test('P4 each method has one line of help, is used by the run, and none is called fastest', async () => {
  const p = await panel(fakeChart());
  assert.deepEqual(p.c.method.items.map((i) => i.value), ['auto', 'bayes', 'cnn', 'montecarlo', 'convex', 'lbfgs', 'adam', 'lp', 'transformer', 'rl', 'rnn', 'gbdt', 'cmaes', 'pso', 'ga', 'de', 'grid']);
  assert.deepEqual([...p.c.method.items.map((i) => i.value)].sort(), [...SEARCH_METHODS].sort());
  assert.equal(p.c.method.value, 'auto');
  assert.doesNotMatch(p.c.method.el.text, /最快|最好/);
  p.type(p.c.trialsField, '8');
  for (const [value, name] of [['montecarlo', '蒙地卡羅'], ['cnn', 'CNN'], ['grid', '網格'], ['bayes', '貝氏'], ['rnn', 'RNN'], ['pso', '粒子群'], ['convex', '凸最佳化'], ['rl', '強化學習'], ['auto', '自動']]) {
    p.pick(p.c.method, value);
    await p.press('btnStart');
    assert.ok(p.parts.tbody.children.length <= 8);
    assert.ok(p.parts.tbody.children.slice(1).some((r) => r.text.includes(name)), name);
    assert.match(p.parts.summary.text, new RegExp(name));
  }
});

test('P4 an edited range limits the values that are tried; a bad range is shown at the field', async () => {
  const chart = fakeChart();
  const p = await panel(chart);
  const row = p.ui.checkboxes()[0];
  assert.deepEqual(Object.values(row.fields).map((f) => f.input.value), ['5', '50', '5']);
  p.type(row.fields.min, '30');
  p.type(row.fields.max, '30');
  assert.match(row.fields.max.error.textContent, /最大要比最小大/);
  await p.press('btnStart');
  assert.equal(chart.sets.length, 0);
  assert.equal(row.fold.open, true);
  p.type(row.fields.max, '60');
  assert.match(row.fields.max.error.textContent, /5 到 50/);

  p.type(row.fields.max, '40');
  await p.press('btnStart');
  const tried = new Set(chart.sets.map((s) => s.len));
  tried.delete(20); // 還原成原始值
  assert.deepEqual([...tried].sort(), [30, 35, 40]);

  p.type(p.c.trialsField, '500');
  assert.match(p.c.trialsField.error.textContent, /1 到 120/);
});

test('P4 five ticked inputs are refused', async () => {
  const chart = fakeChart({ inputs: [1, 2, 3, 4, 5].map((n) => ({ ...LEN, id: `i${n}`, name: `I${n}` })), quality: () => 0.5 });
  const p = await panel(chart);
  const boxes = p.ui.checkboxes();
  assert.deepEqual(boxes.map((b) => b.box.checked), [true, true, true, true, false]);
  boxes[4].box.checked = true;
  boxes[4].box.fire('change');
  assert.match(p.parts.inputsNote.textContent, /最多 4 個/);
  await p.press('btnStart');
  assert.equal(chart.sets.length, 0);
});

// ── P5 ──
test('P5 a loaded version is found in the new list and selected; loading is refused while the AI is busy', async () => {
  const chart = fakeChart();
  const p = await panel(chart);
  chart.studies = [...chart.studies, { id: 'v', name: 'My Script' }];
  p.versions.onLoaded({ title: 'My Script' });
  await p.ui.idle();
  assert.equal(p.c.study.value, 'v');
  assert.match(p.parts.status.textContent, /已載入「My Script」/);

  assert.equal((await p.versions.execOnChart('load_pine', {})).status, 'ok');
  p.busy = true;
  const n = chart.log.length;
  const out = await p.versions.execOnChart('load_pine', {});
  assert.equal(out.status, 'error');
  assert.match(out.result.error, /AI 回覆進行中/);
  assert.equal(chart.log.length, n);
});

test('P5 AI rule suggestions use the configured endpoint and get only names', async () => {
  const requests = [];
  let endpoint = null;
  const p = await panel(fakeChart(), {
    getEndpoint: () => endpoint,
    streamFn: async (req) => {
      requests.push(req);
      return { text: '```json\n{"long":[{"plot":"K","op":"lt","ref":25}],"short":[]}\n```' };
    },
  });
  await assert.rejects(p.rules.suggest({ plots: ['K'] }), /還沒設定 AI/);
  endpoint = { protocol: 'openai' };
  assert.deepEqual(await p.rules.suggest({ plots: ['K'] }), { long: [{ plot: 'K', op: 'lt', ref: 25 }], short: [] });
  assert.equal(requests[0].endpoint, endpoint);
  assert.deepEqual(JSON.parse(requests[0].history[0].text), { study: 'SKDJ', plots: ['K'], maxConditionsPerSide: 4 });
});

test('P5 signals mode checks the conditions before anything runs', async () => {
  const chart = fakeChart();
  const p = await panel(chart);
  await p.change(p.c.mode, 'signals');
  assert.equal(p.parts.signals.hidden, false);
  p.ruleSet = { long: [], short: [] };
  await p.press('btnStart');
  assert.match(p.parts.status.textContent, /進場條件還沒填好/);
  assert.equal(chart.sets.length, 0);
});

test('P5 a signals run from the panel uses the conditions, stop and target, in R', async () => {
  const chart = fakeChart();
  const wave = (i) => Math.sin(i / 4);
  const bars = Array.from({ length: 400 }, (_, i) => {
    const mid = 100 + 5 * wave(i);
    return { time: 1000 + i * 3600, open: mid, high: mid + 1, low: mid - 1, close: mid + 0.2, volume: 1 };
  });
  const exec = chart.exec;
  const p = await panel(chart, {
    execOnChart: async (name, params) => {
      if (name === 'get_ohlcv_bars') return { status: 'ok', result: { bars } };
      if (name !== 'get_study_history') return exec(name, params);
      const rows = bars.map((b, i) => [b.time, wave(i) * chart.values.len, 0]);
      return { status: 'ok', result: { studies: [{ id: 'a', plots: [{ id: 'K', title: 'K' }, { id: 'D', title: 'D' }], rows }] } };
    },
  });
  await p.change(p.c.mode, 'signals');
  p.type(p.c.trialsField, '4');
  p.type(p.c.stopField, '0');
  await p.press('btnStart');
  assert.match(p.c.stopField.error.textContent, /大於 0/);
  assert.equal(chart.sets.length, 0);

  p.type(p.c.stopField, '1.5');
  await p.press('btnStart');
  assert.match(p.parts.status.textContent, /完成，已還原/);
  assert.match(p.parts.summary.text, /獲利 +-?[\d.]+R/);
  assert.match(p.parts.tbody.children[0].text, /[1-9]\d*／\d+ 筆/);
});

test('P5 the real rule editor and version list mount in the panel', async () => {
  const chart = fakeChart();
  const p = await panel(chart, { mountRules: undefined, mountVersions: undefined });
  await p.change(p.c.mode, 'signals');
  p.ui.rules.setRuleSet({ long: [{ plot: 'K', op: 'cross_above', ref: 'D' }], short: [] });
  assert.deepEqual(p.ui.rules.getRuleSet().long, [{ plot: 'K', op: 'cross_above', ref: 'D' }]);
  assert.ok(p.ui.body.all.some((n) => n.textContent === '載入到圖表'));
});

// ── P6 ──
test('P6 goals met: says so, marks the trials, shows win rate and Monte Carlo, applies without asking', async () => {
  const chart = fakeChart();
  const p = await panel(chart);
  p.type(p.c.goals.winRate, '80');
  await p.press('btnStart');
  assert.match(p.parts.summary.text, /達標：最佳組合/);
  assert.match(p.parts.summary.text, /勝率 +60% +60% +90% +90%/);
  const rows = p.parts.tbody.children.map((r) => r.text);
  assert.match(rows[0], /差 1 項/);
  assert.ok(rows.some((r) => /Length=35/.test(r) && /達標/.test(r) && /90%/.test(r)));
  const mc = p.parts.monteCarlo.text;
  for (const part of ['獲利範圍（5%～95%）', '回撤中位數', '回撤較差時（95%）', '賺錢的機會', '達到目標的機會', '不是對未來的預測']) assert.ok(mc.includes(part), part);
  await p.press('btnApply');
  assert.equal(p.asked.length, 0);
  assert.equal(chart.values.len, 35);
});

test('P6 no goal met: names the closest and the gap, and applying asks first', async () => {
  const chart = fakeChart();
  const p = await panel(chart);
  p.type(p.c.goals.winRate, '95');
  await p.press('btnStart');
  assert.match(p.parts.summary.text, /沒有組合達標，最接近的是 Length=35，差：勝率少 5%（要 95%，實際 90%）/);
  p.answer = false;
  await p.press('btnApply');
  assert.equal(p.asked.length, 1);
  assert.match(p.asked[0], /沒有達到你的目標.*勝率少 5%/);
  assert.equal(chart.values.len, 20);
  p.answer = true;
  await p.press('btnApply');
  assert.equal(chart.values.len, 35);
});

test('P6 met in sample only is told apart from met', async () => {
  const p = await panel(fakeChart({ quality: (v, oos) => (oos ? 0.5 : good(v)) }));
  p.type(p.c.goals.winRate, '80');
  await p.press('btnStart');
  assert.match(p.parts.summary.text, /只有樣本內達標，樣本外差：勝率少 20%/);
  assert.ok(p.parts.tbody.children.some((r) => r.text.includes('只有樣本內達標')));
  p.answer = false;
  await p.press('btnApply');
  assert.match(p.asked[0], /樣本外差/);
});

test('P6 without goals there is no verdict, no mark and no goal chance', async () => {
  const p = await panel(fakeChart());
  await p.press('btnStart');
  assert.doesNotMatch(p.parts.summary.text, /達標/);
  assert.doesNotMatch(p.parts.tbody.text, /達標|差 \d 項/);
  assert.doesNotMatch(p.parts.monteCarlo.text, /達到目標的機會/);
});

// ── P7 ──
test('P7 four sections in order, advanced parts folded, Stop replaces Start in the head during a run', async () => {
  const chart = fakeChart();
  const p = await panel(chart);
  const titles = p.ui.body.all.filter((n) => n.tagName === 'h4').map((n) => n.textContent);
  assert.deepEqual(titles, ['1 選擇目標', '2 目標與評分', '3 最佳化方式', '4 執行']);
  assert.equal(p.parts.weightsFold.open, false);
  assert.equal(p.ui.checkboxes()[0].fold.open, false);
  assert.equal(p.parts.versionsFold.open, false);
  let during = null;
  const exec = chart.exec;
  const q = await panel(chart, {
    execOnChart: (name, params) => {
      if (name === 'set_study_inputs') during ??= [q.c.btnStart.hidden, q.c.btnStop.hidden, q.rules.disabled, q.versions.disabled];
      return exec(name, params);
    },
  });
  await q.press('btnStart');
  assert.deepEqual(during, [true, false, true, true]);
  assert.deepEqual([q.c.btnStart.hidden, q.c.btnStop.hidden, q.rules.disabled, q.versions.disabled], [false, true, false, false]);
});

test('P7 goals, scoring, method and limits are kept and restored; broken data is ignored', async () => {
  const chart = fakeChart();
  const p = await panel(chart);
  p.type(p.c.goals.winRate, '55');
  p.type(p.c.goals.net, '12');
  p.type(p.c.weights.dd, '0.7');
  p.pick(p.c.method, 'cnn');
  p.type(p.c.trialsField, '25');
  p.type(p.c.minutesField, '5');
  await new Promise((r) => setImmediate(r));

  const q = await panel(chart);
  assert.equal(q.c.goals.winRate.input.value, '55');
  assert.equal(q.c.goals.net.input.value, '12');
  assert.equal(q.c.preset.value, 'custom');
  assert.equal(q.c.weights.dd.input.value, '0.7');
  assert.equal(q.c.method.value, 'cnn');
  assert.equal(q.c.trialsField.input.value, '25');
  assert.equal(q.c.minutesField.input.value, '5');

  chart.store.set(TUNE_PREFS_KEY, { goals: { winRate: {} }, preset: 'nope', method: 7, unitGoals: null, weights: 'x' });
  const r = await panel(chart);
  assert.equal(r.c.goals.winRate.input.value, '');
  assert.equal(r.c.preset.value, 'balanced');
  assert.equal(r.c.method.value, 'auto');
});

// ── P9 ──
test('P9 every control has a label and nothing is written as HTML', async () => {
  const p = await panel(fakeChart({ inputs: [LEN, MULT] }), { mountRules: undefined, mountVersions: undefined });
  const all = p.ui.root.all;
  const labels = all.filter((n) => n.tagName === 'label');
  const forIds = new Set(labels.map((l) => l.htmlFor).filter(Boolean));
  const wrapped = new Set(labels.flatMap((l) => l.all));
  const controls = all.filter((n) => ['input', 'select'].includes(n.tagName));
  assert.ok(controls.length > 20);
  for (const c of controls) assert.ok((c.id && forIds.has(c.id)) || wrapped.has(c) || c.attrs['aria-label'], c.className);
  const src = readFileSync(new URL('../../src/sidepanel/tune-panel.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\.innerHTML|insertAdjacentHTML|outerHTML/);
});

test('stored limits that are broken are ignored; a fixed field clears its message; the second click of a double click does not stop', async () => {
  const chart = fakeChart();
  await chart.store.set({ [TUNE_PREFS_KEY]: { trials: 'abc', minutes: '-1' } });
  const p = await panel(chart);
  assert.match(p.c.trialsField.input.value, /^\d+$/);
  assert.ok(Number(p.c.minutesField.input.value) > 0);
  p.c.trialsField.input.value = 'x';
  await p.press('btnStart');
  assert.match(p.parts.status.textContent, /有欄位要修正/);
  p.c.trialsField.input.value = '8';
  await p.ui.body.fire('change');
  assert.equal(p.parts.status.textContent, '');
  await p.press('btnLoad');
  await new Promise((r) => setImmediate(r));
  assert.match(p.parts.status.textContent, /已重新讀取/);
});

test('several symbols: the field reaches the run, each symbol is listed, the chart returns, the text is kept', async () => {
  const chart = fakeChart();
  let symbol = 'BINANCE:BTCUSDT';
  const exec = chart.exec;
  const seen = [];
  chart.exec = async (name, params = {}) => {
    if (name === 'get_symbol_interval') return { status: 'ok', result: { symbol, interval: '60' } };
    if (name === 'change_symbol') {
      symbol = params.symbol;
      seen.push(symbol);
      return { status: 'ok', result: { symbol, settled: true } };
    }
    if (name === 'get_strategy_trades') {
      const r = await exec(name, params);
      r.result.trades.forEach((x) => { x.profit *= symbol.includes('ETH') ? 1.5 : 1; });
      return r;
    }
    return exec(name, params);
  };
  const p = await panel(chart);
  p.c.symbolsInput.value = 'BINANCE:ETHUSDT，';
  p.c.trialsField.input.value = '4';
  await p.press('btnStart');
  assert.ok(seen.includes('BINANCE:ETHUSDT'), p.parts.status.textContent);
  assert.equal(symbol, 'BINANCE:BTCUSDT');
  assert.match(p.parts.summary.text ?? p.parts.summary.textContent, /各商品的樣本外成績：2 個中有 \d 個/);
  assert.equal((await chart.storage.get(TUNE_PREFS_KEY))[TUNE_PREFS_KEY].symbols, 'BINANCE:ETHUSDT，');
});

test('the starting capital reaches the run, makes the goals a % of the account, and is kept', async () => {
  const chart = fakeChart();
  const p = await panel(chart);
  const run = async (value) => {
    p.type(p.c.capitalField, value);
    await p.press('btnStart');
    return p.parts.summary.text + p.parts.notes.text;
  };
  p.type(p.c.trialsField, '3');
  assert.match(await run(''), /讀不到初始資金/);
  const small = await run('1000');
  assert.doesNotMatch(small, /讀不到初始資金/);
  assert.notEqual(small, await run('100000'));
  p.type(p.c.capitalField, '-5');
  const before = chart.log.length;
  await p.press('btnStart');
  assert.match(p.parts.status.textContent, /起始資金/);
  assert.equal(chart.log.length, before);
  p.type(p.c.capitalField, '5000');
  await new Promise((r) => setImmediate(r));
  const again = await panel(chart);
  assert.equal(again.c.capitalField.input.value, '5000');
  // 每個策略各自的資金
  const [first, second] = chart.studies.map((s) => s.id);
  await again.change(again.c.study, second);
  assert.equal(again.c.capitalField.input.value, '');
  again.type(again.c.capitalField, '700');
  await again.change(again.c.study, first);
  assert.equal(again.c.capitalField.input.value, '5000');
  await again.change(again.c.study, second);
  assert.equal(again.c.capitalField.input.value, '700');
  assert.equal(Boolean(p.parts.capitalBox.hidden), false);
  await p.change(p.c.mode, 'signals');
  assert.equal(p.parts.capitalBox.hidden, true);
});

test('a restore from the banner shows its result while the panel is folded', async () => {
  const chart = fakeChart();
  const old = { runId: 'old', symbol: 'BINANCE:BTCUSDT', interval: '60', studyId: 'gone', studyName: 'RSI', inputs: { len: 10 }, labels: {}, startedAt: 1 };
  await chart.storage.set({ cp_tune_backup: old });
  const p = await panel(chart);
  const press = async (name) => {
    await p.press(name);
    await new Promise((r) => setImmediate(r));
  };
  const seen = () => (p.parts.bannerResult.hidden ? '' : p.parts.bannerResult.textContent);
  p.ui.body.open = false;
  assert.equal(seen(), '');
  await press('btnRestore');
  assert.ok(seen().length > 5, 'the reason is visible');
  assert.equal(seen(), p.parts.status.textContent);
  p.ui.body.open = true;
  await press('btnRestore');
  assert.equal(seen(), '', 'the open panel already shows it');
  p.busy = true;
  await p.ui.setMode('chat');
  await press('btnRestore');
  assert.match(seen(), /AI 回覆進行中/);
  p.busy = false;
  await press('btnDiscard');
  assert.match(seen(), /已捨棄備份/);
});

test('the result says which settings are on the chart after apply and revert', async () => {
  const p = await panel(fakeChart());
  p.type(p.c.trialsField, '4');
  const now = () => p.parts.summary.text.match(/圖表目前是「(.+?)」/g);
  await p.press('btnStart');
  assert.deepEqual(now(), ['圖表目前是「原始設定」']);
  await p.press('btnApply');
  assert.deepEqual(now(), ['圖表目前是「最佳組合」']);
  await p.press('btnRevert');
  assert.deepEqual(now(), ['圖表目前是「原始設定」']);
});

test('an indicator scored as a strategy points to the signals mode', async () => {
  const chart = fakeChart();
  const p = await panel(chart);
  const { exec } = chart;
  chart.exec = null;
  const page = async (name, params) => (name === 'get_strategy_trades'
    ? { status: 'error', result: { error: '目前圖表上沒有掛載策略，或回測報告尚未產生。' } } : exec(name, params));
  const q = await panel(Object.assign(chart, { exec: page }));
  await q.press('btnStart');
  assert.match(q.parts.status.textContent, /沒有掛載策略.*指標訊號/);
  await q.ui.body.fire('change'); // 照著改了之後，舊訊息不再留著
  assert.equal(q.parts.status.textContent, '');
  assert.ok(p);
});

test('the starting capital is an amount: %, R and odd commas are refused before the chart is touched', async () => {
  const chart = fakeChart();
  const p = await panel(chart);
  for (const bad of ['50%', '2R', '1,5', '1,00', 'abc', '1e999']) {
    p.type(p.c.capitalField, bad);
    const before = chart.log.length;
    await p.press('btnStart');
    assert.match(p.parts.status.textContent, /起始資金/, bad);
    assert.equal(chart.log.length, before, bad);
  }
  p.type(p.c.capitalField, '10,000');
  assert.equal(p.c.capitalField.value, 10000);
  await new Promise((r) => setImmediate(r));
  assert.equal((await panel(chart)).c.capitalField.input.value, '10,000');
});

test('a strategy added after the list was empty does not inherit the previous capital', async () => {
  const chart = fakeChart();
  const p = await panel(chart);
  const [first, second] = chart.studies.slice();
  p.type(p.c.capitalField, '5000');
  chart.studies.splice(0);
  await p.press('btnLoad');
  assert.equal(p.c.capitalField.input.value, '');
  chart.studies.push(second);
  await p.press('btnLoad');
  assert.equal(p.c.capitalField.input.value, '');
  chart.studies.splice(0, 1, first);
  await p.press('btnLoad');
  assert.equal(p.c.capitalField.input.value, '5000');
});
