// Pine loop back（P1-P6）：純邏輯、版本紀錄、page-bridge 加到圖表、側邊欄接線
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// storage.js 需要 chrome.storage.local：用記憶體假物件
const mem = {};
globalThis.chrome = {
  storage: {
    local: {
      get: async (k) => {
        const keys = Array.isArray(k) ? k : [k];
        const out = {};
        for (const key of keys) if (key in mem) out[key] = structuredClone(mem[key]);
        return out;
      },
      set: async (obj) => {
        for (const [k, v] of Object.entries(obj)) mem[k] = structuredClone(v);
      },
      remove: async (keys) => {
        for (const k of [].concat(keys)) delete mem[k];
      },
    },
  },
  runtime: { id: 'a'.repeat(32) },
};

const L = await import('../../src/lib/pine-loop.js');
const S = await import('../../src/lib/storage.js');

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const ok = (name) => ({ name, status: 'ok' });
const base = (over = {}) => ({ outcome: 'ok', enabled: true, mode: 'pine', symbol: 'BINANCE:BTCUSDT', wroteCode: true, text: '', ...over });

// ── P1：純邏輯 ─────────────────────────────────────────────
test('P1: pine-loop.js has no DOM / chrome access', () => {
  const src = read('../../src/lib/pine-loop.js');
  assert.equal(/\bdocument\./.test(src), false);
  assert.equal(/\bwindow\./.test(src), false);
  assert.equal(/\bchrome\./.test(src), false);
  assert.equal(L.PINE_LOOP_MAX_ROUNDS, 5);
  assert.equal(L.PINE_VERSIONS_KEY, 'cp_pine_versions');
  assert.equal(L.PINE_VERSIONS_CAP, 50);
});

test('P1: turnWroteCode only counts successful pine_set_script / pine_edit_script', () => {
  assert.equal(L.turnWroteCode([ok('pine_set_script')]), true);
  assert.equal(L.turnWroteCode([ok('pine_read_script'), ok('pine_edit_script')]), true);
  assert.equal(L.turnWroteCode([{ name: 'pine_set_script', status: 'error' }]), false);
  assert.equal(L.turnWroteCode([ok('pine_read_script'), ok('pine_get_errors'), ok('pine_check')]), false);
  assert.equal(L.turnWroteCode(undefined), false);
});

test('P1: shouldStartLoop needs toggle on + pine mode + ok turn + code written', () => {
  const on = { enabled: true, mode: 'pine', outcome: 'ok', wroteCode: true };
  assert.equal(L.shouldStartLoop(on), true);
  assert.equal(L.shouldStartLoop({ ...on, enabled: false }), false); // unticked = no loop at all
  assert.equal(L.shouldStartLoop({ ...on, mode: 'copilot' }), false);
  assert.equal(L.shouldStartLoop({ ...on, outcome: 'abort' }), false);
  assert.equal(L.shouldStartLoop({ ...on, wroteCode: false }), false);
});

test('P1: [PINE_OK] marker parse (line start only, markdown tolerated)', () => {
  assert.equal(L.hasPineOkMarker('[PINE_OK]\n看起來正確'), true);
  assert.equal(L.hasPineOkMarker('  **[PINE_OK]** 結果符合'), true);
  assert.equal(L.hasPineOkMarker('說明…\n[pine_ok] 第二行'), false); // L2: only the first non-empty line counts
  assert.equal(L.hasPineOkMarker('我不會回覆 [PINE_OK]，因為還有錯'), false);
  assert.equal(L.hasPineOkMarker('PINE_OK'), false);
  assert.equal(L.hasPineOkMarker(''), false);
  assert.equal(L.hasPineOkMarker(null), false);
});

test('P1: errorsKey is order independent; repeated errors detected', () => {
  const a = [{ line: 3, message: 'x  undeclared' }, { line: 9, message: 'y', column: 2 }];
  const b = [{ line: 9, message: 'y' }, { line: 3, message: 'x undeclared' }];
  assert.equal(L.errorsKey(a), L.errorsKey(b));
  assert.equal(L.errorsKey([]), '');
  assert.equal(L.isRepeatedErrors(L.errorsKey(a), b), true);
  assert.equal(L.isRepeatedErrors(L.errorsKey(a), [{ line: 3, message: 'other' }]), false);
  assert.equal(L.isRepeatedErrors('', b), false);
  assert.equal(L.isRepeatedErrors(L.errorsKey(a), []), false);
});

test('P1: createLoopState / nextRoundState', () => {
  const st = L.createLoopState({ originalRequest: '  畫一條 20 日均線  ', symbol: 'A:X' });
  assert.equal(st.round, 0);
  assert.equal(st.maxRounds, 5);
  assert.equal(st.originalRequest, '畫一條 20 日均線');
  assert.match(st.id, /^pl_/);
  const n = L.nextRoundState(st);
  assert.equal(n.round, 1);
  assert.equal(st.round, 0); // pure
  assert.equal(L.createLoopState({ originalRequest: 'x'.repeat(5000) }).originalRequest.length, L.ORIGINAL_REQUEST_MAX);
});

test('P1: decideAfterTurn — user turn starts a check only when code was written', () => {
  const st = L.createLoopState({ symbol: 'BINANCE:BTCUSDT' });
  assert.deepEqual(L.decideAfterTurn(st, base()), { action: 'check', reason: 'start' });
  assert.deepEqual(L.decideAfterTurn(st, base({ wroteCode: false })), { action: 'none', reason: 'no-code-written' });
  assert.deepEqual(L.decideAfterTurn(null, base()), { action: 'none', reason: 'no-loop' });
});

test('P1: decideAfterTurn — every stop reason', () => {
  const st = { ...L.createLoopState({ symbol: 'BINANCE:BTCUSDT' }), round: 2 };
  const reason = (over) => L.decideAfterTurn(st, base(over));
  assert.deepEqual(reason({ outcome: 'abort' }), { action: 'stop', reason: 'stopped' }); // user pressed stop
  assert.deepEqual(reason({ outcome: 'error' }), { action: 'stop', reason: 'error' });
  assert.deepEqual(reason({ userInterrupted: true }), { action: 'stop', reason: 'user-message' });
  assert.deepEqual(reason({ enabled: false }), { action: 'stop', reason: 'disabled' });
  assert.deepEqual(reason({ mode: 'copilot' }), { action: 'stop', reason: 'mode-changed' });
  assert.deepEqual(reason({ symbol: 'NASDAQ:AAPL' }), { action: 'stop', reason: 'symbol-changed' });
  assert.deepEqual(reason({ wroteCode: false, text: '[PINE_OK]\n正確' }), { action: 'stop', reason: 'passed' });
  assert.deepEqual(reason({ wroteCode: false, text: '看起來還行' }), { action: 'stop', reason: 'no-code' });
  // wrote code again (even with the marker) → re-check the new code
  assert.deepEqual(reason({ wroteCode: true, text: '[PINE_OK]' }), { action: 'check', reason: 'code-changed' });
  assert.deepEqual(reason({ wroteCode: true }), { action: 'check', reason: 'code-changed' });
  // symbol unreadable for a moment is not a symbol change
  assert.deepEqual(reason({ symbol: '' }), { action: 'check', reason: 'code-changed' });
});

test('P1: decideAfterCheck — fix errors, judge, same errors twice, max rounds', () => {
  const st0 = L.createLoopState({ symbol: 'A:X' });
  const E = [{ line: 4, message: 'Undeclared identifier "foo"' }];
  const d1 = L.decideAfterCheck(st0, { errors: E });
  assert.equal(d1.action, 'fix-errors');
  assert.equal(d1.state.lastErrorsKey, L.errorsKey(E));
  assert.equal(st0.lastErrorsKey, ''); // pure
  // next round, the same errors again → stop
  const st1 = L.nextRoundState(d1.state);
  assert.deepEqual(
    { action: L.decideAfterCheck(st1, { errors: [...E] }).action, reason: L.decideAfterCheck(st1, { errors: E }).reason },
    { action: 'stop', reason: 'same-errors' }
  );
  // different errors → fix again; no errors → judge (and the error memory resets)
  assert.equal(L.decideAfterCheck(st1, { errors: [{ line: 1, message: 'other' }] }).action, 'fix-errors');
  const j = L.decideAfterCheck(st1, { errors: [] });
  assert.equal(j.action, 'judge');
  assert.equal(j.state.lastErrorsKey, '');
  // after the 5th automatic round (L1): clean code → one final judge-only turn; errors → stop max-rounds
  const st5 = { ...st0, round: 5 };
  assert.deepEqual(
    (({ action, reason }) => ({ action, reason }))(L.decideAfterCheck(st5, { errors: [] })),
    { action: 'judge', reason: 'final-judge' }
  );
  assert.equal(L.decideAfterCheck(st5, { errors: [] }).state.finalJudge, true);
  assert.equal(L.decideAfterCheck(st5, { errors: E }).reason, 'max-rounds');
  assert.equal(L.decideAfterCheck({ ...st0, round: 4 }, { errors: [] }).action, 'judge');
});

test('P1: full simulated loop never sends more than 5 fix rounds + 1 judge-only turn', () => {
  let st = L.createLoopState({ symbol: 'A:X' });
  let sent = 0;
  let finals = 0;
  let d = L.decideAfterTurn(st, base({ symbol: 'A:X' }));
  for (let guard = 0; guard < 20 && d.action === 'check'; guard++) {
    const c = L.decideAfterCheck(st, { errors: [] }); // never [PINE_OK]: AI keeps changing code
    st = c.state;
    if (c.action === 'stop') break;
    const kind = c.reason === 'final-judge' ? 'final' : 'judge';
    st = L.autoSendState(st, kind);
    if (kind === 'final') finals++;
    else sent++;
    d = L.decideAfterTurn(st, base({ symbol: 'A:X', wroteCode: true }));
  }
  assert.equal(sent, 5);
  assert.equal(finals, 1);
  assert.equal(st.round, 5);
  assert.deepEqual(d, { action: 'stop', reason: 'unverified' });
});

test('P1: compile-fix prompt (zh-TW) carries the request, round n/5 and the errors', () => {
  const p = L.buildCompileFixPrompt({
    originalRequest: '幫我把均線改成 EMA 50',
    round: 2,
    maxRounds: 5,
    errors: [{ line: 12, message: 'Mismatched input' }],
    warnings: [{ line: 3, message: 'shadowed' }],
  });
  assert.match(p, /自動檢查 2\/5/);
  assert.match(p, /幫我把均線改成 EMA 50/);
  assert.match(p, /第 12 行：Mismatched input/);
  assert.match(p, /pine_edit_script/);
  assert.match(p, /警告/);
  assert.match(p, /不要回覆 \[PINE_OK\]/);
});

test('P1: screenshot-judge prompt asks for [PINE_OK] and flags a chart that may not be updated', () => {
  const p = L.buildScreenshotJudgePrompt({
    originalRequest: '在 RSI 低於 30 時畫綠色箭頭',
    round: 3,
    maxRounds: 5,
    addToChart: { clicked: true, label: 'Add to chart' },
    studyValues: '{"RSI":28.1}',
  });
  assert.match(p, /自動檢查 3\/5/);
  assert.match(p, /在 RSI 低於 30 時畫綠色箭頭/);
  assert.match(p, /第一行只寫 \[PINE_OK\]/);
  assert.match(p, /附圖/);
  assert.match(p, /RSI":28\.1/);
  assert.equal(/可能尚未更新/.test(p), false);
  const q = L.buildScreenshotJudgePrompt({ originalRequest: 'x', round: 1, addToChart: { clicked: false, reason: '找不到按鈕' }, screenshotOk: false });
  assert.match(q, /圖表可能尚未更新/);
  assert.match(q, /找不到按鈕/);
  assert.match(q, /無法擷取圖表截圖/);
  assert.match(L.buildAutoTurnLabel('fix', 2, 5), /^🔁 自動檢查 2\/5/);
  assert.match(L.buildAutoTurnLabel('judge', 4, 5), /^🔁 自動檢查 4\/5・截圖比對/);
});

test('P1: result line texts (zh-TW) for every stop reason', () => {
  assert.equal(L.loopResultText('passed', 2, 5), '🔁 Pine 自動檢查：第 2 輪通過 ✅');
  assert.match(L.loopResultText('max-rounds', 5, 5), /已達 5 輪仍未通過，請確認/);
  for (const r of ['same-errors', 'no-code', 'stopped', 'user-message', 'mode-changed', 'symbol-changed', 'disabled', 'error']) {
    assert.ok(L.STOP_REASON_TEXT[r], r);
    assert.equal(L.loopResultText(r, 1, 5).includes('{'), false, r);
  }
  assert.match(L.loopResultText('error', 1, 5, 'boom'), /boom$/);
  assert.match(L.loopResultText('unknown-reason', 1, 5), /錯誤/);
});

test('P1: summarizeStudyValues truncates', () => {
  assert.equal(L.summarizeStudyValues(null), '');
  assert.equal(L.summarizeStudyValues({ a: 1 }), '{"a":1}');
  assert.equal(L.summarizeStudyValues({ s: 'x'.repeat(5000) }, 100).length, 101);
});

test('P4: loopSleep resolves, and abort cancels a pending wait at once', async () => {
  await L.loopSleep(5);
  const ac = new AbortController();
  const t0 = Date.now();
  const p = L.loopSleep(5000, ac.signal);
  setTimeout(() => ac.abort(), 10);
  await assert.rejects(p, (e) => e.name === 'AbortError');
  assert.ok(Date.now() - t0 < 2000);
  const ac2 = new AbortController();
  ac2.abort();
  await assert.rejects(L.loopSleep(10, ac2.signal), (e) => e.name === 'AbortError');
});

// ── P2：版本紀錄 ───────────────────────────────────────────
test('P2: makeVersionEntry has the required fields', () => {
  const v = L.makeVersionEntry({ code: '//@version=6\nindicator("x")', symbol: 'A:X', round: 2, errors: [{ line: 1, message: 'm', column: 3 }], status: 'compile-error', loopId: 'pl_1', now: 1700000000000 });
  for (const k of ['id', 'createdAt', 'symbol', 'round', 'code', 'errors', 'status']) assert.ok(k in v, k);
  assert.equal(v.createdAt, 1700000000000);
  assert.equal(v.round, 2);
  assert.deepEqual(v.errors, [{ line: 1, message: 'm' }]);
  assert.equal(v.loopId, 'pl_1');
  const big = L.makeVersionEntry({ code: 'x'.repeat(L.PINE_VERSION_CODE_MAX + 5) });
  assert.equal(big.code.length, L.PINE_VERSION_CODE_MAX);
  assert.equal(big.truncated, true);
});

test('P2: addVersion caps at 50 and drops the oldest', () => {
  let list = [];
  for (let i = 0; i < 53; i++) list = L.addVersion(list, { id: `v${i}`, createdAt: i });
  assert.equal(list.length, 50);
  assert.equal(list[0].id, 'v3');
  assert.equal(list[49].id, 'v52');
  const frozen = Object.freeze([{ id: 'a' }]);
  assert.equal(L.addVersion(frozen, { id: 'b' }).length, 2); // input not mutated
});

test('P2: finalizeVersions updates the loop\'s last version or adds a new one', () => {
  const v1 = { id: 'v1', loopId: 'L', code: 'A', status: 'checking' };
  const other = { id: 'o', loopId: 'M', code: 'Z', status: 'checking' };
  const same = L.finalizeVersions([v1, other], { loopId: 'L', status: 'passed', code: 'A' });
  assert.equal(same.length, 2);
  assert.equal(same[0].status, 'passed');
  assert.equal(v1.status, 'checking'); // pure
  const noCode = L.finalizeVersions([v1], { loopId: 'L', status: 'symbol-changed' });
  assert.equal(noCode[0].status, 'symbol-changed');
  const changed = L.finalizeVersions([v1], { loopId: 'L', status: 'stopped', code: 'B', symbol: 'A:X', round: 3 });
  assert.equal(changed.length, 2);
  assert.equal(changed[1].code, 'B');
  assert.equal(changed[1].status, 'stopped');
  assert.equal(L.finalizeVersions([], { loopId: 'L', status: 'stopped' }).length, 0);
});

test('P2: download filename', () => {
  const name = L.pineVersionFilename({ symbol: 'BINANCE:BTCUSDT', round: 3, createdAt: new Date(2026, 0, 2, 3, 4).getTime() });
  assert.equal(name, 'pine_BINANCE_BTCUSDT_20260102-0304_r3.pine');
  assert.match(L.pineVersionFilename({}), /^pine_chart_\d{8}-\d{4}_r0\.pine$/);
});

test('P2: storage helpers write chrome.storage.local cp_pine_versions with cap 50', async () => {
  for (const k of Object.keys(mem)) delete mem[k];
  assert.equal(S.STORAGE_KEYS.PINE_VERSIONS, 'cp_pine_versions');
  assert.deepEqual(await S.getPineVersions(), []);
  for (let i = 0; i < 52; i++) {
    await S.addPineVersion(L.makeVersionEntry({ code: `c${i}`, symbol: 'A:X', round: i % 6, status: 'checking', loopId: 'L', now: 1000 + i }));
  }
  const list = await S.getPineVersions();
  assert.equal(list.length, 50);
  assert.equal(list[0].code, 'c2');
  assert.ok(Array.isArray(mem.cp_pine_versions));
  await S.finalizePineLoopVersions({ loopId: 'L', status: 'passed', code: 'c51' });
  const after = await S.getPineVersions();
  assert.equal(after.length, 50);
  assert.equal(after[49].status, 'passed');
});

test('P5: pineLoopBack pref defaults ON and persists OFF', async () => {
  for (const k of Object.keys(mem)) delete mem[k];
  assert.equal((await S.getPreferences()).pineLoopBack, true);
  const saved = await S.savePreferences({ pineLoopBack: false });
  assert.equal(saved.pineLoopBack, false);
  assert.equal((await S.getPreferences()).pineLoopBack, false);
  // other prefs untouched (autoVerifyPine behaviour unchanged)
  assert.equal((await S.getPreferences()).autoVerifyPine, true);
  await S.savePreferences({ pineLoopBack: true });
  assert.equal((await S.getPreferences()).pineLoopBack, true);
});

// ── P3：page-bridge pine_add_to_chart（以假 DOM 執行真實原始碼）──────────
const bridgeSrc = read('../../src/content/page-bridge.js');

function loadAddToChart() {
  const start = bridgeSrc.indexOf('  const RE_ADD_TO_CHART');
  const end = bridgeSrc.indexOf('  async function pineRestoreBackup()');
  assert.ok(start > 0 && end > start);
  const pineSel = /const PINE_CONTAINER_SELECTORS =\s*'([^']+)'/.exec(bridgeSrc)[1];
  return { body: bridgeSrc.slice(start, end), pineSel };
}

// 極簡選擇器比對：#id、.class、[a="v"]、[a*="v" i]、tag、逗號清單；後代選擇器只比最後一段
function matchesSimple(el, sel) {
  return sel.split(',').some((part) => {
    const last = part.trim().split(/\s+/).pop();
    const re = /(^[a-z]+)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(\*?)="([^"]*)"(\s+i)?\]/gi;
    let m;
    let any = false;
    while ((m = re.exec(last))) {
      any = true;
      if (m[1] && el.tag !== m[1].toLowerCase()) return false;
      if (m[2] && el.attrs.id !== m[2]) return false;
      if (m[3] && !(el.attrs.class || '').split(/\s+/).includes(m[3])) return false;
      if (m[4]) {
        const v = el.attrs[m[4]];
        if (v == null) return false;
        const a = m[7] ? String(v).toLowerCase() : String(v);
        const b = m[7] ? m[6].toLowerCase() : m[6];
        if (m[5] ? !a.includes(b) : a !== b) return false;
      }
    }
    return any;
  });
}

function fakeDom() {
  const all = [];
  const mk = (tag, attrs = {}, text = '', { visible = true, disabled = false, parent = null } = {}) => {
    const el = {
      tag,
      attrs,
      textContent: text,
      offsetParent: visible ? {} : null,
      disabled,
      parentElement: parent,
      clicked: 0,
      getAttribute: (n) => (n in attrs ? attrs[n] : null),
      click() {
        this.clicked++;
      },
      closest(sel) {
        for (let p = el; p; p = p.parentElement) if (matchesSimple(p, sel.replace(/\[role="button"\]/, '[role="button"]'))) return p;
        return null;
      },
      querySelectorAll(sel) {
        return all.filter((x) => x !== el && isDesc(x, el) && matchesSimple(x, sel));
      },
    };
    all.push(el);
    return el;
  };
  const isDesc = (x, anc) => {
    for (let p = x.parentElement; p; p = p.parentElement) if (p === anc) return true;
    return false;
  };
  const body = mk('body');
  const document = {
    body,
    documentElement: null,
    querySelectorAll: (sel) => all.filter((x) => matchesSimple(x, sel)),
    querySelector: (sel) => all.find((x) => matchesSimple(x, sel)) || null,
  };
  return { mk, body, document };
}

async function runAdd(build, { opened = true } = {}) {
  const { body, pineSel } = loadAddToChart();
  const dom = fakeDom();
  const ctx = build(dom);
  const itemText = (el) => (el.textContent || '').replace(/\s+/g, ' ').trim();
  const fn = new Function(
    'document',
    'itemText',
    'ensurePineOpen',
    'sleep',
    'PINE_CONTAINER_SELECTORS',
    `${body}\nreturn pineAddToChart;`
  );
  const pineAddToChart = fn(dom.document, itemText, async () => ({ opened }), async () => {}, pineSel);
  return { res: await pineAddToChart(), ...ctx };
}

test('P3: clicks the button found by data-qa-id', async () => {
  const { res, btn } = await runAdd(({ mk, body }) => {
    const dlg = mk('div', { 'data-name': 'pine-dialog' }, '', { parent: body });
    const btn = mk('button', { 'data-qa-id': 'add-script-to-chart' }, 'Add to chart', { parent: dlg });
    return { btn };
  });
  assert.equal(res.clicked, true);
  assert.equal(res.via, 'selector');
  assert.equal(btn.clicked, 1);
});

test('P3: finds the button by text / aria-label in English, Traditional and Simplified Chinese', async () => {
  for (const [attrs, text] of [
    [{}, '加到圖表'],
    [{}, '添加到图表'],
    [{ 'aria-label': 'Update on chart' }, ''],
    [{ title: '在圖表上更新' }, ''],
  ]) {
    const { res, btn } = await runAdd(({ mk, body }) => {
      const dlg = mk('div', { id: 'pine-editor-bottom' }, '', { parent: body });
      mk('button', {}, 'Save', { parent: dlg });
      const btn = mk('button', attrs, text, { parent: dlg });
      return { btn };
    });
    assert.equal(res.clicked, true, JSON.stringify(attrs) + text);
    assert.equal(res.via, 'label');
    assert.equal(btn.clicked, 1);
    assert.ok(res.label);
  }
});

test('P3: finds the toolbar near the Monaco editor when no known container matches', async () => {
  const { res, btn } = await runAdd(({ mk, body }) => {
    const wrap = mk('div', { class: 'newLayout' }, '', { parent: body });
    const bar = mk('div', {}, '', { parent: wrap });
    const btn = mk('div', { role: 'button' }, 'Add to chart', { parent: bar });
    const host = mk('div', {}, '', { parent: wrap });
    mk('div', { class: 'monaco-editor' }, '', { parent: host });
    return { btn };
  });
  assert.equal(res.clicked, true);
  assert.equal(btn.clicked, 1);
});

test('P3: never clicks remove / hidden / disabled buttons; reports a reason', async () => {
  const { res, btns } = await runAdd(({ mk, body }) => {
    const dlg = mk('div', { 'data-name': 'pine-dialog' }, '', { parent: body });
    const btns = [
      mk('button', {}, 'Remove from chart', { parent: dlg }),
      mk('button', {}, 'Add to chart', { parent: dlg, visible: false }),
      mk('button', {}, '加到圖表', { parent: dlg, disabled: true }),
      mk('button', { 'aria-disabled': 'true' }, 'Update on chart', { parent: dlg }),
    ];
    return { btns };
  });
  assert.equal(res.clicked, false);
  assert.match(res.reason, /找不到/);
  assert.equal(btns.reduce((n, b) => n + b.clicked, 0), 0);
  const closed = await runAdd(() => ({}), { opened: false });
  assert.deepEqual(closed.res, { clicked: false, reason: 'Pine 編輯器未開啟' });
});

test('P3: wired in the bridge dispatch table, not in the AI tool list, no Ctrl+S', () => {
  assert.match(bridgeSrc, /pine_add_to_chart: \(\) => pineAddToChart\(\),/);
  const { body } = loadAddToChart();
  assert.equal(/KeyS|ctrlKey|metaKey|'s'/.test(body), false);
  const tools = read('../../src/lib/tools.js');
  assert.equal(tools.includes('pine_add_to_chart'), false);
  const agent = read('../../src/lib/agent.js');
  assert.equal(agent.includes('pine_add_to_chart'), false);
});

// ── P4／P5：側邊欄接線（原始碼檢查）──────────────────────────
const sp = read('../../src/sidepanel/sidepanel.js');
const html = read('../../sidepanel.html');
const fnBody = (name) => {
  const i = sp.indexOf(name);
  assert.ok(i >= 0, name);
  const j = sp.indexOf('\n}\n', i);
  return sp.slice(i, j);
};

test('P4: sendUserMessage starts / continues the loop at the end of every turn, inside try/catch', () => {
  const send = fnBody('async function sendUserMessage(');
  assert.match(send, /const isAutoLoop = Boolean\(options\?\.pineLoopAuto\)/);
  assert.match(send, /if \(!isAutoLoop && pineLoop\) endPineLoop\('user-message'\)/);
  assert.match(send, /await continuePineLoopAfterTurn\(\{/);
  assert.match(send, /userInterrupted: isAutoLoop && injectedTexts\.length > 0/);
  assert.match(send, /userMsg\.text = String\(options\.displayText\)/);
  assert.match(send, /userMsg\.llmText = actualPromptForLlm/);
  const cont = fnBody('async function continuePineLoopAfterTurn(');
  assert.match(cont, /shouldStartLoop\(/);
  assert.match(cont, /decideAfterTurn\(/);
  assert.match(cont, /\} catch \(err\) \{[\s\S]*endPineLoop\('error'/);
});

test('P4: check step saves a version, reads errors, adds to chart, waits (abortable), screenshots', () => {
  const chk = fnBody('async function runPineLoopCheck(');
  const order = ['readFullPineCode()', "'pine_get_errors'", 'decideAfterCheck(', 'addPineVersion(', "'pine_add_to_chart'", 'loopSleep(', "type: 'CAPTURE_CHART'", "'get_all_study_values'", 'buildScreenshotJudgePrompt('];
  let at = -1;
  for (const s of order) {
    const k = chk.indexOf(s);
    assert.ok(k > at, `${s} in order`);
    at = k;
  }
  assert.match(chk, /loopSleep\(addInfo\.clicked \? 2500 : 600, ac\.signal\)/);
  assert.match(chk, /buildCompileFixPrompt\(/);
  assert.equal(/Ctrl\+S|KeyS|ctrlKey/.test(chk), false);
  const turn = fnBody('async function sendPineLoopTurn(');
  assert.match(turn, /await sendUserMessage\(prompt, \{/);
  assert.match(turn, /pineLoopAuto: true/);
  assert.match(turn, /displayText: buildAutoTurnLabel\(/);
  assert.match(turn, /endPineLoop\('error'/);
});

test('P4: stop cancels pending waits; mode change, new chat and session load end the loop', () => {
  const stop = fnBody('function stopGeneration(');
  assert.match(stop, /if \(pineLoop && !isGenerating\) endPineLoop\('stopped'\)/);
  const end = fnBody('function endPineLoop(');
  assert.match(end, /pineLoopAbort\.abort\(\)/);
  assert.match(end, /showDrawToast\(text/);
  assert.match(end, /saveFinalPineVersion\(st, reason\)/);
  assert.match(sp, /if \(isGenerating \|\| pineLoop\) stopGeneration\(\);/);
  assert.match(sp, /el\.stopBtn\.hidden = !\(isGenerating \|\| pineLoopBusy\)/);
  assert.match(fnBody('function renderWelcomeAndMode('), /if \(!isPine && pineLoop\) endPineLoop\('mode-changed'\)/);
  assert.match(fnBody('function startNewChat('), /if \(pineLoop\) endPineLoop\('stopped'\)/);
});

test('P5: visible tick box in Pine mode next to the composer + same pref in settings, kept in sync', () => {
  const bar = /<div id="cp-pine-loop-bar"[\s\S]*?<\/div>/.exec(html)?.[0] || '';
  assert.match(bar, /<input type="checkbox" id="cp-pine-loop-check" class="cp-checkbox" checked \/>/);
  assert.match(bar, /🔁 自動檢查迴圈 \(最多 5 輪\)/);
  assert.match(bar, /id="cp-pine-versions-btn"[^>]*>版本紀錄</);
  // inside the composer footer, before the input row
  const footer = html.slice(html.indexOf('<footer class="cp-composer">'), html.indexOf('</footer>'));
  assert.ok(footer.indexOf('id="cp-pine-loop-bar"') >= 0 && footer.indexOf('id="cp-pine-loop-bar"') < footer.indexOf('class="cp-input-row"'));
  // settings: right after #cp-pref-verify-pine
  const iV = html.indexOf('id="cp-pref-verify-pine"');
  const iL = html.indexOf('id="cp-pref-pine-loop"');
  assert.ok(iV > 0 && iL > iV && iL - iV < 900);
  assert.match(fnBody('function renderWelcomeAndMode('), /el\.pineLoopBar\.hidden = !isPine/);
  const apply = fnBody('function applyPineLoopPref(');
  assert.match(apply, /el\.pineLoopCheck\.checked = on/);
  assert.match(apply, /el\.prefPineLoop\.checked = on/);
  assert.match(apply, /endPineLoop\('disabled'\)/);
  assert.match(sp, /pineLoopBack: el\.prefPineLoop\.checked/);
  assert.match(sp, /el\.pineLoopCheck\?\.addEventListener\('change', \(\) => void setPineLoopPref\(el\.pineLoopCheck\.checked\)\)/);
  assert.match(fnBody('async function setPineLoopPref('), /savePreferences\(\{ pineLoopBack: Boolean\(on\) \}\)/);
  assert.match(sp, /pineLoopBack: true,/); // in-memory default ON
});

test('P5: version list escapes text; restore via pine_set_script; download .pine via Blob', () => {
  const r = fnBody('async function renderPineVersions(');
  assert.match(r, /escapeHtml\(time\)/);
  assert.match(r, /escapeHtml\(shortSymbol\(v\.symbol\)/);
  assert.match(r, /escapeHtml\(status\)/);
  assert.match(r, /data-ver-restore="\$\{id\}"/);
  assert.match(r, /const id = escapeHtml\(v\.id\)/);
  assert.match(r, />還原</);
  assert.match(r, />下載 \.pine</);
  assert.equal(/\$\{v\.(symbol|status|code|id)\}/.test(r), false); // no raw user text in HTML
  assert.match(fnBody('async function restorePineVersion('), /execOnChart\('pine_set_script', \{ code:/);
  const dl = fnBody('function downloadPineVersion(');
  assert.match(dl, /new Blob\(/);
  assert.match(dl, /pineVersionFilename\(v\)/);
  assert.match(fnBody('function downloadBlobFile('), /a\.download = filename/);
  assert.match(html, /id="cp-pine-versions-modal"/);
  assert.match(html, /id="cp-pine-versions-list"/);
});

// ── 修正：最後一輪也判斷（L1）、[PINE_OK] 只看第一行（L2）、重新生成自動回合不開新迴圈（L3）──

const round5 = () => ({ ...L.createLoopState({ symbol: 'A:X' }), round: 5 }); // after the 5th fix turn wrote code

test('L1: round 5 clean → judge-only turn (no round increment) → [PINE_OK] → passed', () => {
  const c = L.decideAfterCheck(round5(), { errors: [] });
  assert.equal(c.action, 'judge');
  assert.equal(c.reason, 'final-judge');
  const sent = L.autoSendState(c.state, 'final');
  assert.equal(sent.round, 5); // still 5/5, not a 6th round
  assert.equal(sent.finalJudge, true);
  const d = L.decideAfterTurn(sent, base({ symbol: 'A:X', wroteCode: false, text: '**[PINE_OK]**\n箭頭位置正確' }));
  assert.deepEqual(d, { action: 'stop', reason: 'passed' });
  assert.equal(L.loopResultText(d.reason, sent.round, sent.maxRounds), '🔁 Pine 自動檢查：第 5 輪通過 ✅');
});

test('L1: round 5 judge not OK → stop max-rounds with the judgement in the result line', () => {
  const st = L.autoSendState(L.decideAfterCheck(round5(), { errors: [] }).state, 'final');
  const d = L.decideAfterTurn(st, base({ symbol: 'A:X', wroteCode: false, text: '\n**箭頭畫在 RSI 高於 70 的地方，方向相反**\n細節…' }));
  assert.deepEqual(d, { action: 'stop', reason: 'max-rounds', detail: '箭頭畫在 RSI 高於 70 的地方，方向相反' });
  const line = L.loopResultText(d.reason, st.round, st.maxRounds, d.detail);
  assert.match(line, /已達 5 輪仍未通過，請確認：箭頭畫在 RSI 高於 70 的地方，方向相反$/);
  // [PINE_OK] only on line 2 of the final judgement is not a pass either
  assert.equal(L.decideAfterTurn(st, base({ symbol: 'A:X', wroteCode: false, text: '看起來\n[PINE_OK]' })).reason, 'max-rounds');
});

test('L1: judge-only turn that writes code anyway → stop "unverified" (code saved as a version)', () => {
  const st = L.autoSendState(L.decideAfterCheck(round5(), { errors: [] }).state, 'final');
  const d = L.decideAfterTurn(st, base({ symbol: 'A:X', wroteCode: true, text: '[PINE_OK]' }));
  assert.deepEqual(d, { action: 'stop', reason: 'unverified' });
  assert.match(L.loopResultText('unverified', 5, 5), /^🔁 Pine 自動檢查：已達 5 輪/);
  assert.ok(L.VERSION_STATUS_TEXT.unverified);
  // finalize: the new editor code differs from the loop's last version → a new entry with status unverified
  const prev = [L.makeVersionEntry({ code: 'v5', round: 5, status: 'checking', loopId: st.id, now: 1 })];
  const out = L.finalizeVersions(prev, { loopId: st.id, status: d.reason, code: 'v5-changed', round: st.round, now: 2 });
  assert.equal(out.length, 2);
  assert.equal(out[1].status, 'unverified');
  assert.equal(out[1].code, 'v5-changed');
  // and never another check / fix send after it (a stray check on a final state stops too)
  assert.equal(L.decideAfterCheck(st, { errors: [] }).action, 'stop');
});

test('L1: round 5 with compile errors → no judge turn, stop max-rounds with the errors', () => {
  const c = L.decideAfterCheck(round5(), { errors: [{ line: 7, message: 'Undeclared identifier "x"' }] });
  assert.equal(c.action, 'stop');
  assert.equal(c.reason, 'max-rounds');
  assert.equal(c.detail, '第 7 行：Undeclared identifier "x"');
  assert.match(L.loopResultText(c.reason, 5, 5, c.detail), /請確認：第 7 行：Undeclared identifier "x"$/);
  const many = Array.from({ length: 5 }, (_, i) => ({ line: i + 1, message: 'e' }));
  assert.equal(L.errorsDetail(many), '第 1 行：e；第 2 行：e；第 3 行：e；…另有 2 個');
});

test('L1: never a 6th fix send — every path after round 5 ends within one judge-only turn', () => {
  for (const judgeTurn of [
    { wroteCode: false, text: '[PINE_OK]' },
    { wroteCode: false, text: '不對' },
    { wroteCode: true, text: '' },
  ]) {
    let st = L.createLoopState({ symbol: 'A:X' });
    let fixSends = 0;
    let judgeOnly = 0;
    let d = L.decideAfterTurn(st, base({ symbol: 'A:X' }));
    for (let guard = 0; guard < 20 && d.action === 'check'; guard++) {
      const c = L.decideAfterCheck(st, { errors: [] });
      st = c.state;
      if (c.action === 'stop') break;
      const kind = c.reason === 'final-judge' ? 'final' : 'judge';
      st = L.autoSendState(st, kind);
      if (kind === 'final') judgeOnly++;
      else fixSends++;
      d = L.decideAfterTurn(st, base({ symbol: 'A:X', ...(kind === 'final' ? judgeTurn : { wroteCode: true }) }));
    }
    assert.equal(fixSends, 5, judgeTurn.text);
    assert.equal(judgeOnly, 1, judgeTurn.text);
    assert.equal(d.action, 'stop', judgeTurn.text);
  }
});

test('L1: final judge prompt / label tell the model not to change the code', () => {
  const p = L.buildScreenshotJudgePrompt({ originalRequest: 'EMA 50', round: 5, maxRounds: 5, addToChart: { clicked: true }, final: true });
  assert.match(p, /自動檢查 5\/5：最終確認/);
  assert.match(p, /不要修改程式碼/);
  assert.match(p, /第一行只寫 \[PINE_OK\]/);
  assert.equal(/直接用 pine_read_script \/ pine_edit_script 修正/.test(p), false);
  assert.match(L.buildAutoTurnLabel('final', 5, 5), /^🔁 自動檢查 5\/5・最終確認/);
  const chk = fnBody('async function runPineLoopCheck(');
  assert.match(chk, /const final = Boolean\(st\.finalJudge\)/);
  assert.match(chk, /round: final \? st\.round : st\.round \+ 1/);
  assert.match(chk, /sendPineLoopTurn\(final \? 'final' : 'judge'/);
  assert.match(chk, /endPineLoop\(dec\.reason, dec\.detail \|\| ''\)/);
  assert.match(fnBody('async function sendPineLoopTurn('), /pineLoop = autoSendState\(pineLoop, kind\)/);
  assert.match(fnBody('async function continuePineLoopAfterTurn('), /endPineLoop\(d\.reason, d\.detail \|\| ''\)/);
});

test('L2: [PINE_OK] only counts on the first non-empty line', () => {
  assert.equal(L.hasPineOkMarker('[PINE_OK]\n正確'), true); // line 1
  assert.equal(L.hasPineOkMarker('\n\n  \r\n[PINE_OK] 正確'), true); // leading blank lines ok
  assert.equal(L.hasPineOkMarker('**[PINE_OK]**'), true); // leading markdown tolerated
  assert.equal(L.hasPineOkMarker('> [pine_ok]'), true);
  assert.equal(L.hasPineOkMarker('結果如下\n[PINE_OK]'), false); // line 2 rejected
  assert.equal(L.hasPineOkMarker('讓我先讀程式碼。\n\n[PINE_OK]\n正確'), false);
  assert.equal(L.hasPineOkMarker('正確 [PINE_OK]'), false); // not at line start
  assert.equal(L.hasPineOkMarker('   '), false);
});

test('L3: regenerating an auto-check turn resends it as a plain turn and never starts a loop', () => {
  const ok = { enabled: true, mode: 'pine', outcome: 'ok', wroteCode: true };
  assert.equal(L.shouldStartLoop(ok), true);
  assert.equal(L.shouldStartLoop({ ...ok, autoReplay: true }), false);
  const regen = fnBody('async function regenerateFromUserMessage(');
  assert.match(regen, /if \(target\.autoLoop\) \{[\s\S]*retryOpts\.autoLoopReplay = true;[\s\S]*retryOpts\.displayText = target\.text/);
  const send = fnBody('async function sendUserMessage(');
  assert.match(send, /const isAutoReplay = !isAutoLoop && Boolean\(options\?\.autoLoopReplay\)/);
  assert.match(send, /if \(\(isAutoLoop \|\| isAutoReplay\) && options\?\.displayText\) \{/); // bubble keeps the short label
  assert.match(send, /autoReplay: isAutoReplay,/);
  const cont = fnBody('async function continuePineLoopAfterTurn(');
  assert.match(cont, /\{ aiMsg, turnOutcome, auto, autoReplay, startText, userInterrupted \}/);
  assert.match(cont, /shouldStartLoop\(\{[\s\S]*autoReplay,[\s\S]*\}\)/);
  // the start check comes before createLoopState, so a replay returns before any loop is created
  assert.ok(cont.indexOf('shouldStartLoop(') < cont.indexOf('createLoopState('));
});
