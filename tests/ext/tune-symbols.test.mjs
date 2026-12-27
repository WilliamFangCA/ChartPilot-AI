// 多商品調參：假圖表真的會切換商品、載入慢、先回舊資料，並在每一步輪流失敗（時鐘是假的，不等真實時間）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TUNE_BACKUP_KEY, createTuneRunner, restoreTuneBackup, runTuneTool, stopTune } from '../../src/lib/tune/runner.js';
import { normalizeSymbols, combineSegments, countBeats, isAskedSymbol } from '../../src/lib/tune/symbols.js';
import { createSearch, select } from '../../src/lib/tune/search.js';
import { SCORE_PRESETS, checkTargets, evaluateStrategyTrades, scoreSegment } from '../../src/lib/tune/score.js';
import { PINE_TOOLS } from '../../src/lib/tools.js';

const BTC = 'BINANCE:BTCUSDT';
const ETH = 'BINANCE:ETHUSDT';
const SOL = 'BINANCE:SOLUSDT';
const AAPL = 'NASDAQ:AAPL';
const LEN = { id: 'len', name: 'Length', type: 'integer', defval: 20, value: 20, min: 5, max: 50, step: 5 };
const good = (len) => Math.max(0, 1 - Math.abs(len - 35) / 30);

/** 每個商品的時間範圍、損益大小、交易數都不同，拿錯資料一定看得出來 */
const market = (k, over = {}) => ({ t0: 1000 * k, size: 100 * k, n: 40 + 20 * k, quality: good, ...over });
const MARKETS = () => ({ [BTC]: market(1), [ETH]: market(2), [SOL]: market(3), [AAPL]: market(4) });

function tradesOf(m, len) {
  return Array.from({ length: m.n }, (_, i) => {
    const oos = i >= m.n * 0.7;
    const time = m.t0 + i * 100;
    const profit = i % 10 < Math.round(3 + 6 * m.quality(len, oos)) ? m.size : -m.size;
    return { side: 'long', entry_time: time, exit_time: time + 20, profit };
  });
}
const lastBar = (m) => m.t0 + m.n * 100;

function fakeChart({ markets = MARKETS(), lag = 2500, switchCost = 800, via = 'api', from = null } = {}) {
  const clock = { t: from?.t ?? 0 };
  const store = new Map(from?.store || []);
  const state = structuredClone(from?.state || { symbol: BTC, interval: '60', len: 20, data: BTC, freshAt: 0 });
  const log = [];
  const chart = { clock, store, state, log, markets, hook: null };
  const ok = (result) => ({ status: 'ok', result, tabId: 7 });
  const fail = (error) => ({ status: 'error', result: { error } });
  /** 切換後 lag 毫秒內，報告和 K 線還是上一個商品的 */
  const shown = () => {
    if (clock.t >= state.freshAt) state.data = state.symbol;
    return markets[state.data];
  };
  const page = {
    get_symbol_interval: () => ok({ symbol: state.symbol, interval: state.interval }),
    get_studies: () => ok({ studies: [{ id: 'st1', name: 'My Strat' }] }),
    get_all_charts: () => ok({ count: 1, activeIndex: 0, charts: [{}] }),
    get_study_inputs: () => ok({ name: 'My Strat', inputs: [{ ...LEN, value: state.len }] }),
    set_study_inputs: ({ values }) => {
      clock.t += 100;
      const changed = values.len !== state.len;
      if (via === 'none') return ok({ applied: changed ? {} : values, ready: !changed, via });
      state.len = values.len;
      return ok({ applied: { ...values }, ready: true, changed: changed || undefined, via });
    },
    get_strategy_trades: () => {
      const m = shown();
      if (!m.n) return fail('回測報告尚未產生。');
      const trades = tradesOf(m, state.len);
      return ok({ strategy: 'My Strat', shape: 'known', total: trades.length, truncated: false, trades });
    },
    get_ohlcv_bars: () => ok({ bars: Array.from({ length: 500 }, (_, i) => ({ time: lastBar(shown()) - (499 - i) * 100 })) }),
    change_symbol: ({ symbol }) => {
      const full = Object.keys(markets).find((s) => s === symbol || s.split(':')[1] === symbol);
      if (!full) {
        clock.t += 15000;
        return ok({ symbol: state.symbol, settled: false });
      }
      shown();
      if (full !== state.symbol) state.freshAt = clock.t + switchCost + lag;
      state.symbol = full;
      clock.t += switchCost;
      return ok({ symbol: full, settled: true });
    },
    pine_read_script: () => fail('沒有編輯器'),
  };
  chart.page = page;
  chart.exec = async (name, params = {}) => {
    log.push([name, structuredClone(params)]);
    const act = () => (page[name] ? page[name](params) : fail(`unknown ${name}`));
    return (await chart.hook?.(name, params, act)) || act();
  };
  chart.deps = {
    execOnChart: chart.exec,
    storage: {
      get: async (k) => (store.has(k) ? { [k]: structuredClone(store.get(k)) } : {}),
      set: async (o) => Object.entries(o).forEach(([k, v]) => store.set(k, structuredClone(v))),
      remove: async (k) => void store.delete(k),
    },
    now: () => clock.t,
    sleep: async (ms) => void (clock.t += ms),
  };
  chart.backup = () => store.get(TUNE_BACKUP_KEY);
  chart.names = () => log.map((l) => l[0]);
  chart.switches = () => log.filter((l) => l[0] === 'change_symbol').map((l) => l[1].symbol);
  return chart;
}

const run = (chart, opts = {}) =>
  createTuneRunner(chart.deps).run({ studyId: 'st1', maxTrials: 5, symbols: [ETH, SOL], initialCapital: 10000, ...opts });
const isHome = (chart) => chart.state.symbol === BTC && chart.state.len === 20;
function assertHome(chart, msg = '') {
  assert.deepEqual([chart.state.symbol, chart.state.len, chart.backup()], [BTC, 20, undefined], msg);
}

/** 每個商品的成績必須等於「那個商品、那組參數」單獨算出來的 */
function assertOwnData(res, markets = MARKETS(), msg = '') {
  let checked = 0;
  for (const t of res.trials.filter((x) => x.perSymbol)) {
    for (const p of t.perSymbol.filter((x) => x.is)) {
      const m = markets[p.symbol];
      const trades = tradesOf(m, t.values.len).map((x) => ({ entryTime: x.entry_time, exitTime: x.exit_time, profit: x.profit }));
      const want = evaluateStrategyTrades(trades, { tLast: lastBar(m), initialCapital: 10000 });
      for (const kind of ['is', 'oos']) {
        assert.deepEqual([p[kind].n, p[kind].net, p[kind].dd], [want[kind].n, want[kind].net, want[kind].dd], `${msg} ${p.symbol} len ${t.values.len} ${kind}`);
      }
      checked++;
    }
  }
  return checked;
}

// ───────────────────────── Y1 ─────────────────────────

test('Y1 the list: own symbol first, trimmed, no duplicates, at most 5', () => {
  assert.deepEqual(normalizeSymbols(undefined, BTC), [BTC]);
  assert.deepEqual(normalizeSymbols([], BTC), [BTC]);
  assert.deepEqual(normalizeSymbols([` ${ETH} `, 'binance:ethusdt', 'ETHUSDT', 'btcusdt', BTC], BTC), [BTC, ETH]);
  assert.equal(normalizeSymbols(['A', 'B', 'C', 'D', BTC], BTC).length, 5);
  assert.throws(() => normalizeSymbols(['A', 'B', 'C', 'D', 'E'], BTC), /最多 5 個/);
  for (const bad of ['ETH', {}, [''], [5], [null], ['A B'], ['X:'], [':X'], ['x'.repeat(61)]]) {
    assert.throws(() => normalizeSymbols(bad, BTC), /symbols/, JSON.stringify(bad));
  }
  assert.equal(isAskedSymbol('ETHUSDT', ETH), true);
  assert.equal(isAskedSymbol(ETH, SOL), false);
});

test('Y1 bad input stops before anything changes', async () => {
  const chart = fakeChart();
  const res = await run(chart, { symbols: ['A', 'B', 'C', 'D', 'E'] });
  assert.equal(res.ok, false);
  assert.match(res.error, /最多 5 個商品/);
  assert.deepEqual([...new Set(chart.names())], ['get_symbol_interval']); // 只查詢，不改圖表
  assertHome(chart);
});

test('Y1 no symbols, an empty list or only the own symbol: the same calls and result', async () => {
  const runs = [];
  for (const symbols of [undefined, [], [BTC], ['btcusdt']]) {
    const chart = fakeChart();
    const res = await run(chart, { symbols });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.symbolCheck, null);
    assert.equal('perSymbol' in res.baseline, false);
    assert.equal(chart.switches().length, 0);
    runs.push(JSON.stringify([chart.log, res.trials, res.best, res.notes]));
  }
  assert.equal(new Set(runs).size, 1);
});

// ───────────────────────── Y2 Y3 Y4 ─────────────────────────

test('Y2 Y3 Y4 each trial reads every symbol, n-1 switches, never stale data', async () => {
  const chart = fakeChart();
  const seen = [];
  const res = await run(chart, { onStatus: (s) => seen.push(s) });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.trials.length, 5);
  assert.equal(assertOwnData(res), 15);
  // 原始設定 3 次（最後切回 BTC 重讀）、4 次試驗各 2 次；停在 BTC 就不必再切回
  const order = [ETH, SOL, BTC, ETH, SOL, ETH, BTC, ETH, SOL, ETH, BTC];
  assert.deepEqual(chart.switches(), order);
  assert.deepEqual(res.baseline.perSymbol.map((p) => p.symbol), [BTC, ETH, SOL]);
  assert.equal(res.best.perSymbol.length, 3);
  assert.deepEqual(res.symbolCheck, { symbols: [BTC, ETH, SOL], dropped: [], beat: 3, total: 3 });
  assert.equal(res.recommend, true, res.reason);
  assert.equal(res.symbol, BTC);
  assert.ok(seen.some((s) => /試驗 2／5，商品 2／3（BINANCE:/.test(s)), 'Y7 status');
  assertHome(chart);
});

test('Y2 a short name is resolved by the chart; the full name is used from then on', async () => {
  const chart = fakeChart();
  const res = await run(chart, { symbols: ['ETHUSDT'], maxTrials: 3 });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.symbolCheck.symbols, [BTC, ETH]);
  assert.deepEqual(chart.switches().slice(0, 1), ['ETHUSDT']);
  assert.ok(chart.switches().slice(1).every((s) => s === ETH || s === BTC));
  assertHome(chart);
});

test('Y2 unknown symbol, no data and never-changing data are dropped with a note', async () => {
  const markets = { ...MARKETS(), 'X:EMPTY': market(5, { n: 0 }) };
  for (const bad of ['NOPE:NOPE', 'X:EMPTY']) {
    const chart = fakeChart({ markets });
    const res = await run(chart, { symbols: [bad, ETH] });
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(res.symbolCheck.symbols, [BTC, ETH]);
    assert.equal(res.symbolCheck.dropped[0].symbol, bad);
    assert.ok(res.notes.some((n) => n.includes(bad) && n.includes('已略過')));
    assertOwnData(res, markets);
    assertHome(chart);
  }
  const stuck = fakeChart({ lag: 1e9 }); // 商品名稱換了，資料一直是舊的
  const res = await run(stuck, { symbols: [ETH] });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.symbolCheck.symbols, [BTC]);
  assertHome(stuck);
});

test('Y2 no usable symbol: a clear error, and the chart is back', async () => {
  const none = market(1, { n: 0 });
  const chart = fakeChart({ markets: { [BTC]: none, [ETH]: none } });
  const res = await run(chart, { symbols: [ETH] });
  assert.equal(res.ok, false);
  assert.match(res.error, /沒有任何商品可以調參/);
  assertHome(chart);
});

test('Y2 a symbol that fails in one trial is missing there, and the next trial is right again', async () => {
  const chart = fakeChart();
  let n = 0;
  chart.hook = (name, p) => (name === 'change_symbol' && p.symbol === ETH && ++n === 2 ? { status: 'error', result: { error: '切換失敗' } } : null);
  const res = await run(chart);
  assert.equal(res.ok, true, res.error);
  const missing = res.trials.flatMap((t) => (t.perSymbol || []).filter((p) => !p.is));
  assert.equal(missing.length, 1);
  assert.equal(missing[0].symbol, ETH);
  assert.match(missing[0].error, /切換失敗/);
  assert.equal(assertOwnData(res), 14);
  assertHome(chart);
});

test('Y3 combineSegments: sum, weighted win rate, mean net, worst dd, mean capped PF', () => {
  const a = { n: 10, pf: 2, net: 10, dd: 4, winRate: 60, score: 1 };
  const b = { n: 30, pf: null, net: 2, dd: 9, winRate: 40, score: 1 };
  const c = combineSegments([a, b], 'is');
  assert.deepEqual([c.n, c.pf, c.net, c.dd, c.winRate], [40, 3.5, 6, 9, 45]);
  assert.equal(c.score, scoreSegment({ trades: 40, pf: 3.5, net: 6, dd: 9, winRate: 45 }));
  const few = { ...a, n: 9, net: 1000 };
  assert.equal(combineSegments([a, b, few], 'is').net, 6, 'too few trades: missing');
  assert.notEqual(combineSegments([a, few], 'is').score, null, 'exactly half missing still scores');
  assert.equal(combineSegments([a, few, null], 'is').score, null, 'more than half missing');
  assert.equal(combineSegments([null, null], 'is').score, null);
});

test('Y3 the optimizer gets one in-sample score per symbol', () => {
  const s = createSearch({ inputs: [{ name: 'a', type: 'int', min: 1, max: 9, value: 5, defval: 5 }], baseline: { a: 5 }, maxTrials: 3 });
  s.next();
  // trials() 只給內部的搜尋方法看，這裡攔截它存進去的紀錄
  const saved = [];
  const { set } = Map.prototype;
  Map.prototype.set = function (k, v) {
    if (v && typeof v === 'object' && 'isScore' in v) saved.push(v);
    return set.call(this, k, v);
  };
  try {
    s.record({ a: 5 }, 1, [0.5, null, 2]);
    s.record({ a: 6 }, 1);
  } finally {
    Map.prototype.set = set;
  }
  assert.deepEqual(saved, [{ values: { a: 5 }, isScore: 1, scores: [0.5, null, 2] }, { values: { a: 6 }, isScore: 1 }]);
});

test('Y3 the runner hands over one score per symbol for every trial', async () => {
  const saved = [];
  const { set } = Map.prototype;
  Map.prototype.set = function (k, v) {
    if (v && typeof v === 'object' && 'isScore' in v) saved.push(v);
    return set.call(this, k, v);
  };
  let res;
  try {
    res = await run(fakeChart());
  } finally {
    Map.prototype.set = set;
  }
  assert.deepEqual(saved.map((v) => v.scores), res.trials.map((t) => t.perSymbol.map((p) => p.is.score)));
});

/** signals 模式的假圖表。chart.rowsFor(商品) 可讓指標數值只涵蓋較短的歷史 */
function signalsChart() {
  const chart = fakeChart();
  const wave = (k, i) => 100 * k + 10 * Math.sin(i / (3 + k)) + i * 0.05;
  const N = 500;
  const kOf = () => {
    chart.page.get_strategy_trades(); // 更新 state.data（載入延遲）
    return Object.keys(chart.markets).indexOf(chart.state.data) + 1;
  };
  const time = (k, i) => 100000 * k + i * 60;
  chart.page.get_ohlcv_bars = () => {
    const k = kOf();
    return { status: 'ok', result: { bars: Array.from({ length: N }, (_, i) => {
      const [open, close] = [wave(k, i), wave(k, i + 1)];
      return { time: time(k, i), open, close, high: Math.max(open, close) + 0.5, low: Math.min(open, close) - 0.5 };
    }) } };
  };
  chart.page.get_study_history = () => {
    const k = kOf();
    const all = Array.from({ length: N }, (_, i) => [time(k, i), i % chart.state.len === 0 ? 1 : 0]);
    const rows = all.slice(-(chart.rowsFor?.(chart.state.data) ?? N));
    return { status: 'ok', result: { studies: [{ plots: [{ id: 'p0', title: 'Buy' }], rows }] } };
  };
  return chart;
}
const BUY = { plot: 'Buy', op: 'nonzero', side: 'long' };

test('Y2 Y3 signals mode: own bars and plot values per symbol', async () => {
  const chart = signalsChart();
  const opts = { mode: 'signals', rule: BUY, stop: { type: 'pct', value: 1 }, target: { type: 'rr', value: 1 }, inputs: ['len'], ranges: { len: { min: 5, max: 20 } }, maxTrials: 4 };
  const res = await run(chart, opts);
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.symbolCheck.symbols, [BTC, ETH, SOL], JSON.stringify(res.notes));
  assertHome(chart);
  // 每個商品的成績要等於「圖表停在那個商品、單獨調參」的成績
  for (const symbol of [ETH, SOL]) {
    chart.state.symbol = symbol;
    chart.clock.t += 1e6;
    const alone = await run(chart, { ...opts, symbols: undefined });
    for (const t of res.trials) {
      const same = alone.trials.find((x) => x.values.len === t.values.len);
      const mine = t.perSymbol.find((p) => p.symbol === symbol);
      assert.deepEqual([mine.is, mine.oos], [same.is, same.oos], `${symbol} ${t.values.len}`);
    }
  }
});

test('Y4 a winner on a minority of the symbols is not recommended', async () => {
  const flat = () => 0.4;
  const markets = { [BTC]: market(1, { size: 900 }), [ETH]: market(2, { quality: flat }), [SOL]: market(3, { quality: flat }) };
  const chart = fakeChart({ markets });
  const res = await run(chart);
  assert.equal(res.ok, true, res.error);
  assert.deepEqual([res.symbolCheck.beat, res.symbolCheck.total], [1, 3]);
  assert.equal(res.recommend, false);
  assert.match(res.reason, /沒有過半/);
  const seg = (score) => ({ is: { score }, oos: { score } });
  const per = (list) => list.map((x, i) => ({ symbol: `S${i}`, ...seg(x) }));
  assert.deepEqual(countBeats(per([2, 1, null]), per([1, 1, 1])), { beat: 1, total: 3 });
});

test('Y4 exactly half of the symbols is not a majority, two of three is', async () => {
  const flat = () => 0.4;
  const strong = { [BTC]: market(1, { size: 900 }) };
  const half = await run(fakeChart({ markets: { ...strong, [ETH]: market(2, { quality: flat }) } }), { symbols: [ETH] });
  assert.deepEqual([half.symbolCheck.beat, half.symbolCheck.total], [1, 2]);
  assert.equal(half.recommend, false);
  assert.match(half.reason, /沒有過半/);
  const most = await run(fakeChart({ markets: { ...strong, [ETH]: market(2), [SOL]: market(3, { quality: flat }) } }));
  assert.deepEqual([most.symbolCheck.beat, most.symbolCheck.total], [2, 3]);
  assert.equal(most.recommend, true, most.reason);
});

/**
 * 每個商品分批載入歷史。pick({ symbol, visits, ms, len }) 回傳 { bars, trades, rows }（各保留最新幾筆），沒有回傳就是全部。
 * since：第一根 K 線對到倒數第幾筆成交（預設同 trades）。
 * visits：切換到這個商品幾次；ms：上次切換到它之後過了多久
 */
function loadStages(chart, pick) {
  const visits = {};
  const at = {};
  const left = {}; // 送出切換後，舊商品就不再繼續載入
  const stage = () => {
    const symbol = chart.state.data;
    const t = Math.min(chart.clock.t, left[symbol] ?? Infinity);
    return pick({ symbol, visits: visits[symbol] || 0, ms: t - (at[symbol] ?? -Infinity), len: chart.state.len }) || {};
  };
  chart.rowsFor = () => stage().rows ?? stage().bars;
  chart.hook = async (name, params, act) => {
    if (name === 'change_symbol' && params.symbol !== chart.state.data) {
      left[chart.state.data] = chart.clock.t;
      delete left[params.symbol];
    }
    const r = await act();
    if (name === 'change_symbol') {
      visits[params.symbol] = (visits[params.symbol] || 0) + 1;
      at[params.symbol] = chart.clock.t;
    }
    const { bars, trades, since = trades } = stage();
    if (name === 'get_ohlcv_bars' && bars) {
      const list = r.result.bars.slice(-bars);
      if (since) list[0] = { ...list[0], time: lastBar(chart.markets[chart.state.data]) - since * 100 };
      return { ...r, result: { ...r.result, bars: list } };
    }
    if (name === 'get_strategy_trades' && trades !== undefined) {
      return { ...r, result: { ...r.result, trades: trades ? r.result.trades.slice(-trades) : [] } };
    }
    return r;
  };
}
const SIGNALS = { mode: 'signals', rule: BUY, stop: { type: 'pct', value: 1 }, target: { type: 'rr', value: 1 } };
const numbers = (r) => [r.baseline, ...r.trials].map((t) => t.perSymbol.map((p) => [p.symbol, p.is, p.oos, p.error]));
async function staged(mode, pick, opts = {}) {
  const chart = mode === 'signals' ? signalsChart() : fakeChart();
  if (pick) loadStages(chart, pick);
  const res = await run(chart, { ...(mode === 'signals' && SIGNALS), symbols: [ETH], maxTrials: 4, maxMinutes: 30, ...opts });
  assert.equal(res.ok, true, res.error);
  assertHome(chart);
  return { res, ms: chart.clock.t, chart };
}

test('Y3 a history that stays much shorter than the original settings is not scored', async () => {
  for (const mode of ['signals', 'strategy']) {
    for (const [bars, scored] of [[300, false], [470, false], [490, true]]) {
      const { res } = await staged(mode, ({ symbol, visits }) => symbol === ETH && visits > 1 && { bars });
      const eth = res.trials.map((t) => t.perSymbol.find((p) => p.symbol === ETH)).filter((p) => p.error);
      assert.equal(!eth.length, scored, mode + ' ' + bars);
      for (const p of eth) assert.match(p.error, /歷史資料比原始設定時短/, mode);
    }
  }
});

test('Y3b history that loads in parts is waited for', async () => {
  for (const mode of ['signals', 'strategy']) {
    for (const home of [500, 300]) {
      const own = ({ symbol }) => symbol === BTC && { bars: home };
      const clean = numbers((await staged(mode, own)).res);
      for (const from of [1, 2]) {
        for (const [bars, trades] of [[300, 30], [450, 70], [300, 0]]) {
          const pick = (x) => own(x) || (x.symbol === ETH && x.visits >= from && x.ms < 8000 && { bars, trades });
          const { res } = await staged(mode, pick);
          assert.deepEqual(numbers(res), clean, [mode, home, from, bars, trades].join(' '));
        }
      }
    }
  }
});

test('Y3c a strategy report that follows the bars late is waited for', async () => {
  const clean = numbers((await staged('strategy')).res);
  for (const lag of [100, 700, 1500]) {
    // 看得到 K 線變多時等 2 秒；沒看到變多時，只保證 1 秒內重算完的報告
    for (const full of lag > 1000 ? [5000, 5400, 5800] : [3000, 3400, 3800, 5000]) {
      const pick = ({ symbol, ms }) =>
        symbol === ETH && ms < full + lag && { bars: ms < full ? 300 : 500, trades: 30 };
      assert.deepEqual(numbers((await staged('strategy', pick)).res), clean, lag + ' after ' + full);
    }
  }
});

test('Y3c a report that is late just before the wait for history ends is still waited for', async () => {
  const clean = numbers((await staged('strategy')).res);
  const short = numbers((await staged('strategy', ({ symbol }) => symbol === ETH && { bars: 300, trades: 30 })).res);
  for (let full = 9000; full <= 13000; full += 250) {
    const pick = ({ symbol, ms }) => symbol === ETH && ms < full + 1500 && { bars: ms < full ? 300 : 500, trades: 30 };
    const got = numbers((await staged('strategy', pick)).res);
    // 等到期限（約 10 秒）仍沒載齊的，全程只用當時的歷史
    assert.deepEqual(got, full <= 10000 ? clean : short, 'full after ' + full);
  }
});

test('Y3c indicator values that follow the bars late are waited for', async () => {
  const clean = numbers((await staged('signals')).res);
  for (const lag of [100, 700, 1500, 3000]) {
    // 看不到 K 線變多時（切換完成前就載齊），分不出數值是晚到還是本來就少，只保證 1 秒內
    for (const full of lag > 1000 ? [5000, 5400, 5800] : [3000, 3400, 3800, 5000, 5400, 5800]) {
      const pick = ({ symbol, ms }) =>
        symbol === ETH && ms < full + lag && { bars: ms < full ? 300 : 500, rows: 300 };
      assert.deepEqual(numbers((await staged('signals', pick)).res), clean, lag + ' after ' + full);
    }
  }
});

test('Y3f a scrolled-back chart that returns with less history is compared on that history', async () => {
  for (const mode of ['signals', 'strategy']) {
    const short = { bars: 300, trades: 45 };
    // 一開始有完整歷史，切走再切回來只剩 300 根
    const { res } = await staged(mode, ({ symbol, visits }) => symbol === BTC && visits > 0 && short);
    const always = await staged(mode, ({ symbol }) => symbol === BTC && short);
    assert.deepEqual(numbers(res), numbers(always.res), mode);
    // 剛開啟的頁面本來就只有 300 根，不必切回來重讀
    assert.equal(always.chart.switches().length, 4, mode); // 原始設定 1 次、3 次試驗各 1 次
    for (const t of res.trials) for (const p of t.perSymbol) assert.equal(p.error, undefined, mode);
    assert.match(res.notes.join(), /只載入 300 根 K 線/, mode);
    assert.doesNotMatch(always.res.notes.join(), /只載入/, mode);
  }
});

test('Y3f a chart that returns with more history is scored on all of it', async () => {
  const clean = numbers((await staged('strategy')).res);
  const first = { bars: 400, trades: 50 };
  const { res } = await staged('strategy', ({ symbol, visits }) => symbol === BTC && !visits && first);
  assert.deepEqual(numbers(res), clean);
});

/** 切走後回到 BTC 時，前 times 次 tool 呼叫失敗 */
function failReturn(chart, mode, tool, times) {
  let reads = 0;
  const inner = chart.hook;
  let left = false;
  let failed = 0;
  chart.hook = async (name, params, act) => {
    if (name === 'change_symbol' && params.symbol !== BTC) left = true;
    const last = tool !== 'loadBars' || (name === 'get_ohlcv_bars' && (mode === 'signals' ? reads++ > 2 : params.count === 50));
    const back = name === 'change_symbol' ? params.symbol === BTC : chart.state.symbol === BTC;
    if (left && back && last && name === (tool === 'loadBars' ? 'get_ohlcv_bars' : tool) && failed < times) {
      failed++;
      return { status: 'error', result: { error: '測試用的錯誤' } };
    }
    return inner ? inner(name, params, act) : null;
  };
  return () => failed;
}

const RETURN_READS = { strategy: ['change_symbol', 'get_strategy_trades', 'get_ohlcv_bars', 'loadBars'], signals: ['change_symbol', 'get_study_history', 'get_ohlcv_bars', 'loadBars'] };

test('Y3f one failed read on the way back is read again', async () => {
  for (const [mode, tools] of Object.entries(RETURN_READS)) {
    const short = ({ symbol, visits }) => symbol === BTC && visits > 0 && { bars: 300, trades: 45 };
    const clean = numbers((await staged(mode, short)).res);
    for (const tool of tools) {
      const chart = mode === 'signals' ? signalsChart() : fakeChart();
      loadStages(chart, short);
      const failed = failReturn(chart, mode, tool, 1);
      const res = await run(chart, { ...(mode === 'signals' && SIGNALS), symbols: [ETH], maxTrials: 4, maxMinutes: 30 });
      assert.equal(failed(), 1, tool);
      assert.equal(res.ok, true, `${mode} ${tool}: ${res.error}`);
      assert.deepEqual(numbers(res), clean, `${mode} ${tool}`);
      assert.doesNotMatch(res.notes.join(), /已略過/, tool);
      assertHome(chart);
    }
  }
});

test('Y3f the first symbol is read again when the last one listed is an alias of it', async () => {
  for (const mode of ['signals', 'strategy']) {
    let left = false;
    const pick = ({ symbol }) => {
      left ||= symbol === ETH;
      return symbol === BTC && left && { bars: 300, trades: 45 };
    };
    const chart = mode === 'signals' ? signalsChart() : fakeChart();
    const change = chart.page.change_symbol;
    chart.page.change_symbol = (p) => change(p.symbol === 'BTC' ? { symbol: BTC } : p);
    loadStages(chart, pick);
    const res = await run(chart, { ...(mode === 'signals' && SIGNALS), symbols: [ETH, 'BTC'], maxTrials: 4, maxMinutes: 30 });
    assert.equal(res.ok, true, res.error);
    assertHome(chart, mode);
    assert.ok(res.trials.length > 2, mode);
    for (const t of res.trials) for (const p of t.perSymbol) assert.equal(p.error, undefined, `${mode} ${p.symbol}`);
    assert.match(res.notes.join(), /只載入 300 根 K 線/, mode);
  }
});

test('Y3c history that completes between two reads still gives the full numbers', async () => {
  const clean = await staged('signals');
  // K 線讀到 300 根，緊接著讀的指標數值已有 500 筆：會多等一次，但數字要對
  const { res } = await staged('signals', ({ symbol, visits, ms: at }) => symbol === ETH && visits > 0 && at < 4000 && { bars: 300, rows: 500 });
  assert.deepEqual(numbers(res), numbers(clean.res));
});

test('Y3f when the first symbol cannot be read again, the run ends with the reason', async () => {
  for (const [mode, tools] of Object.entries(RETURN_READS)) {
    for (const tool of tools) {
      for (const symbols of [[ETH], [ETH, SOL]]) {
        const chart = mode === 'signals' ? signalsChart() : fakeChart();
        failReturn(chart, mode, tool, tool === 'change_symbol' ? 2 : Infinity);
        const res = await run(chart, { ...(mode === 'signals' && SIGNALS), symbols, maxTrials: 4, maxMinutes: 30 });
        const at = `${mode} ${tool} ${symbols.length}`;
        assert.equal(res.ok, false, at);
        assert.match(res.error, /切回「BINANCE:BTCUSDT」後讀不到.*請重新執行/, at);
        assertHome(chart, at);
      }
    }
  }
});

test('Y3d a symbol with a short total history is kept, also when long inputs give fewer values', async () => {
  const pick = ({ symbol, len }) => symbol === ETH && { bars: 197, rows: 197 - 3 * len };
  const { res, ms } = await staged('signals', pick, { maxTrials: 8 });
  for (const t of res.trials) for (const p of t.perSymbol) assert.equal(p.error, undefined, JSON.stringify(t.values));
  const clean = await staged('signals', null, { maxTrials: 8 });
  assert.ok(ms - clean.ms < 12000, 'one wait only: ' + (ms - clean.ms));
});

test('Y3e a strategy first read on a short history ignores older trades that load later', async () => {
  const short = { bars: 300, trades: 45 };
  const always = await staged('strategy', ({ symbol }) => symbol === BTC && short);
  const later = await staged('strategy', ({ symbol, visits }) => symbol === BTC && !visits && short);
  assert.deepEqual(numbers(later.res), numbers(always.res));
  // 回測範圍本來就比圖表的 K 線長：原始設定算過的成交都要留著
  const deep = await staged('strategy', ({ symbol }) => symbol === BTC && { bars: 300, since: 45 });
  assert.deepEqual(numbers(deep.res), numbers((await staged('strategy')).res));
});

// ───────────────────────── Y5 ─────────────────────────

test('Y5 the backup holds the original symbol and the list before the first change', async () => {
  const chart = fakeChart();
  let first = null;
  chart.hook = (name) => {
    if (!first && ['change_symbol', 'set_study_inputs'].includes(name)) first = structuredClone(chart.backup());
  };
  await run(chart);
  assert.equal(first.symbol, BTC);
  assert.deepEqual(first.symbols, [BTC, ETH, SOL]);
  assert.deepEqual(first.inputs, { len: 20 });
});

const callsOf = async (opts) => {
  const chart = fakeChart();
  await run(chart, opts);
  return chart.log.length;
};
const SMALL = { maxTrials: 3 };

/** 結束後：圖表已還原且沒有備份，或誠實回報失敗並保留備份，之後按還原可以回去 */
async function assertSafe(chart, res, msg) {
  if (!chart.backup()) {
    if (res.ok) assert.equal(res.restored, true, msg);
    assertHome(chart, msg);
    return 'home';
  }
  assert.ok(res.ok ? res.restored === false && res.restoreError : res.error, `${msg}: honest`);
  chart.hook = null;
  const back = await restoreTuneBackup(chart.deps);
  assert.equal(back.ok, true, `${msg}: ${back.error}`);
  assertHome(chart, msg);
  return 'kept';
}

test('Y5 Y9 every single call fails once, before or after it took effect', async () => {
  const total = await callsOf(SMALL);
  for (const late of [false, true]) {
    for (let k = 1; k <= total; k++) {
      const chart = fakeChart();
      let i = 0;
      chart.hook = async (name, p, act) => {
        if (++i !== k) return null;
        if (late) act();
        return { status: 'error', result: { error: '壞了' } };
      };
      const res = await run(chart, SMALL);
      const msg = `call ${k} ${chart.names()[k - 1]} late ${late}`;
      if (res.ok) assertOwnData(res, MARKETS(), msg);
      await assertSafe(chart, res, msg);
    }
  }
});

test('Y5 Y9 the page dies at every step: the backup is kept and a later restore works', async () => {
  const total = await callsOf(SMALL);
  const ends = new Set();
  for (let k = 1; k <= total; k++) {
    const chart = fakeChart();
    let i = 0;
    chart.hook = () => (++i >= k ? { status: 'error', result: { error: '斷線' } } : null);
    ends.add(await assertSafe(chart, await run(chart, SMALL), `dead from call ${k}`));
  }
  assert.deepEqual([...ends].sort(), ['home', 'kept']);
});

test('Y5 Y9 the side panel closes at every step: 還原原始設定 puts everything back', async () => {
  const chart = fakeChart();
  const shots = [];
  const shot = () => shots.push({ t: chart.clock.t, state: structuredClone(chart.state), store: structuredClone([...chart.store]) });
  chart.hook = async (name, p, act) => {
    shot();
    const out = act();
    shot();
    return out;
  };
  await run(chart, SMALL);
  let restored = 0;
  for (const [i, from] of shots.entries()) {
    const later = fakeChart({ from });
    if (!later.backup()) {
      assert.ok(isHome(later), `shot ${i}: changed without a backup`);
      continue;
    }
    const back = await restoreTuneBackup(later.deps);
    assert.equal(back.ok, true, `shot ${i}: ${back.error}`);
    assertHome(later, `shot ${i}`);
    restored++;
  }
  assert.ok(restored > 50);
});

test('Y5 stop at every step', async () => {
  const total = await callsOf(SMALL);
  for (let k = 1; k <= total; k++) {
    const chart = fakeChart();
    let i = 0;
    chart.hook = () => void (++i === k && stopTune());
    const res = await run(chart, SMALL);
    assertHome(chart, `stop at call ${k}: ${res.error || res.stopReason}`);
  }
});

test('Y5 a chart the user moved to another symbol is not switched', async () => {
  const total = await callsOf(SMALL);
  let kept = 0;
  const lost = [];
  for (let k = 2; k <= total; k++) {
    const chart = fakeChart();
    let i = 0;
    let at = '';
    chart.hook = (name) => {
      if (++i !== k) return;
      at = name;
      chart.state.symbol = AAPL;
    };
    const res = await run(chart, SMALL);
    if (chart.state.symbol === AAPL) {
      kept++;
      assert.equal(chart.state.len, 20, `call ${k}`);
      assert.equal(chart.backup(), undefined, `call ${k}`);
      if (res.ok) assertOwnData(res, MARKETS(), `call ${k}`);
    } else lost.push(at);
  }
  assert.ok(kept > 50, String(kept));
  // 只有剛好在切換指令送出的那一刻才分不出來
  assert.ok(lost.every((n) => n === 'change_symbol'), lost.join());
});

test('Y5 restore: any symbol of the list goes back, another symbol stays, an old backup still works', async () => {
  const backup = { runId: 'r', symbol: BTC, interval: '60', studyId: 'st1', studyName: 'My Strat', inputs: { len: 20 }, labels: {}, startedAt: 0, tabId: 7 };
  const from = (symbol, extra) => ({ t: 0, state: { symbol, interval: '60', len: 45, data: symbol, freshAt: 0 }, store: [[TUNE_BACKUP_KEY, { ...backup, ...extra }]] });
  for (const symbol of [ETH, SOL]) {
    const chart = fakeChart({ from: from(symbol, { symbols: [BTC, ETH, 'SOLUSDT'], unresolved: ['SOLUSDT'] }) });
    assert.equal((await restoreTuneBackup(chart.deps)).ok, true);
    assertHome(chart);
  }
  const moved = fakeChart({ from: from(AAPL, { symbols: [BTC, ETH], unresolved: [] }) });
  const res = await restoreTuneBackup(moved.deps);
  assert.equal(res.ok, true);
  assert.match(res.note, /NASDAQ:AAPL/);
  assert.deepEqual([moved.state.symbol, moved.state.len, moved.switches().length], [AAPL, 20, 0]);
  const old = fakeChart({ from: from(BTC, {}) });
  assert.equal((await restoreTuneBackup(old.deps)).ok, true);
  assertHome(old);
  assert.equal(old.switches().length, 0);
});

test('Y5 applying the best works on the original symbol', async () => {
  const chart = fakeChart();
  const res = await run(chart);
  const out = await createTuneRunner(chart.deps).apply(res.target, res.best.values);
  assert.equal(out.ok, true, out.error);
  assert.deepEqual([chart.state.symbol, chart.state.len], [BTC, res.best.values.len]);
});

// ───────────────────────── Y6 Y7 ─────────────────────────

test('Y6 a page that cannot change inputs: says so, no symbol switch', async () => {
  const chart = fakeChart({ via: 'none' });
  const res = await run(chart);
  assert.equal(chart.switches().length, 0);
  assert.equal(res.symbolCheck, null);
  assert.ok(res.notes.some((n) => n.includes('不支援多個商品')));
  assertHome(chart);
});

test('Y7 the time limit covers all symbols', async () => {
  const chart = fakeChart({ lag: 6000 });
  const res = await run(chart, { maxTrials: 100, maxMinutes: 3 });
  assert.equal(res.stopReason, 'time');
  assert.ok(res.trials.length > 1 && res.trials.length < 20, String(res.trials.length));
  assert.ok(chart.clock.t <= 180000, `${chart.clock.t} ms`);
  assertHome(chart);
  const slow = fakeChart({ lag: 14000 });
  const none = await run(slow, { maxMinutes: 0.5 });
  assert.equal(none.ok, false);
  assert.match(none.error, /時間不夠/);
  assertHome(slow);
});

test('Y7 the AI tool: symbols in the schema and in the answer, text lists accepted', async () => {
  const tool = PINE_TOOLS.find((t) => (t.function?.name || t.name) === 'tune_inputs');
  const schema = (tool.function || tool).parameters.properties.symbols;
  assert.equal(schema.type, 'array');
  assert.match(schema.description, /n 倍時間/);
  for (const symbols of [[ETH], ETH, JSON.stringify([ETH])]) {
    const chart = fakeChart();
    const out = await runTuneTool({ study_id: 'st1', max_trials: 3, symbols }, chart.deps);
    assert.equal(out.status, 'ok', out.result.error);
    assert.deepEqual(out.result.symbols.used, [BTC, ETH]);
    assert.match(out.result.symbols.beat_own_baseline_OOS, /^\d\/2$/);
    assert.equal(out.result.baseline.per_symbol.length, 2);
    assertHome(chart);
  }
  const bad = await runTuneTool({ study_id: 'st1', symbols: { a: 1 } }, fakeChart().deps);
  assert.match(bad.result.error, /symbols/);
});

// ───────────────────────── Y8 Y10 ─────────────────────────

test('Y8 the out-of-sample net goal is scaled by time, the others are not', async () => {
  const seg = { n: 20, net: 9, pf: 1, dd: 30, winRate: 40 };
  const goals = { net: 20, pf: 2, maxDd: 10, winRate: 50, minTrades: 99 };
  assert.deepEqual(checkTargets(seg, goals, 'oos', 0.7).misses.map((m) => [m.key, m.want]), [['winRate', 50], ['pf', 2], ['maxDd', 10]]);
  const [miss] = checkTargets({ net: 8 }, { net: 20 }, 'oos', 0.7).misses;
  assert.ok(Math.abs(miss.want - 60 / 7) < 1e-9);
  assert.equal(checkTargets({ net: 9 }, { net: 20 }, 'is').misses[0].want, 20);
  assert.equal(checkTargets({ net: -5 }, { net: -10 }, 'oos', 0.7).all, false);
  assert.equal(checkTargets({ net: -4 }, { net: -10 }, 'oos', 0.7).all, true);
  assert.equal(checkTargets({ net: 20 }, { net: 20 }, 'oos', 0.5).all, true);
  const res = await run(fakeChart(), { symbols: undefined, targets: { net: 20 } });
  assert.equal(res.notes.filter((n) => n.includes('淨利目標依時間換算')).length, 1);
});

test('Y10 equal performance is never flagged as overfit, a net cut to 40 % always is', () => {
  const base = { values: { a: 0 }, is: { score: -1e9 }, oos: { score: -1e9 } };
  const make = (block, cut, weights) => {
    const trades = [];
    for (let b = 0; b < 10; b++) for (const p of block) {
      const t = trades.length * 100;
      trades.push({ entryTime: t + 1, exitTime: t + 50, profit: b >= 7 && p > 0 ? p * cut : p });
    }
    return { values: { a: 1 }, ...evaluateStrategyTrades(trades, { tLast: trades.length * 100, isRatio: 0.7, initialCapital: 10000, weights }) };
  };
  let negative = 0;
  for (const weights of Object.values(SCORE_PRESETS)) {
    for (const wins of [3, 4, 5, 6, 7]) for (const rr of [0.6, 1.2, 2, 4]) {
      const block = Array.from({ length: 10 }, (_, i) => ((i * 7) % 10 < wins ? 100 * rr : -100));
      const [win, loss] = [wins * 100 * rr, (10 - wins) * 100];
      if (win <= loss) continue;
      const flag = (cut) => {
        const r = make(block, cut, weights);
        if (r.is.score < 0) negative++;
        return select([r], base, { isRatio: 0.7, scoreWeights: weights }).overfit;
      };
      assert.equal(flag(1), false, JSON.stringify([weights, wins, rr]));
      assert.equal(flag((loss + 0.4 * (win - loss)) / win), true, JSON.stringify([weights, wins, rr]));
    }
  }
  assert.ok(negative > 0, 'negative in-sample scores are covered');
});

// ───────────────────────── 遲來的切換與資料 ─────────────────────────
/**
 * 圖表和資料各自在排定的時間才變，和頁面有沒有放棄等待無關。
 * onSwitch(商品, 第幾次切到它) 回傳 { data }：資料多久後才到（即使那時已切走）；
 * { unsettled }：圖表換了，但頁面等了 15 秒還說沒載入完；
 * { flip }：頁面 15 秒後放棄，再過 flip 毫秒圖表才跳過去（中途真的換了商品就作廢）。
 */
function lateChart(onSwitch, opts) {
  const chart = fakeChart(opts);
  const { state, clock } = chart;
  const visits = {};
  let events = [];
  let gen = 0;
  const at = (ms, act) => events.push({ t: clock.t + ms, act });
  const pump = () => {
    const due = events.filter((e) => e.t <= clock.t).sort((a, b) => a.t - b.t);
    events = events.filter((e) => e.t > clock.t);
    due.forEach((e) => e.act());
  };
  state.freshAt = Infinity; // 資料只由 at() 決定
  const show = (symbol) => () => void (state.data = symbol);
  chart.hook = (name, p, act) => {
    pump();
    const early = chart.also?.(name, p);
    if (early) return early;
    if (name !== 'change_symbol' || p.symbol === state.symbol) return null;
    visits[p.symbol] = (visits[p.symbol] || 0) + 1;
    const { data = 2500, flip, unsettled } = onSwitch(p.symbol, visits[p.symbol]) || {};
    const mine = ++gen;
    if (flip === undefined) {
      const out = act();
      state.freshAt = Infinity;
      at(data, show(p.symbol));
      if (!unsettled) return out;
      clock.t += 15000;
      return { status: 'ok', tabId: 7, result: { symbol: state.symbol, settled: false } };
    }
    clock.t += 15000;
    at(flip, () => {
      if (gen !== mine) return;
      state.symbol = p.symbol;
      at(data, show(p.symbol));
      chart.flipped = true;
    });
    chart.onLate?.();
    return { status: 'ok', tabId: 7, result: { symbol: state.symbol, settled: false } };
  };
  chart.wait = (ms) => {
    clock.t += ms;
    pump();
  };
  return chart;
}

/** 四種結束方式，都剛好在第 2 次切到 ETH（最後一次試驗）逾時的時候 */
const LATE_ENDS = {
  trials: () => {},
  time: (chart) => void (chart.clock.t = 571000), // 10 分鐘的調參，期限是第 570 秒
  stopped: () => stopTune(),
  disconnected: (chart) => {
    let once = true;
    chart.also = (name) => {
      if (name !== 'get_symbol_interval' || !once) return null;
      once = false;
      return { status: 'error', result: { error: '頁面沒有回應' } };
    };
  },
};

test('late switch: whatever ends the run, the chart is on the original symbol and stays there', async () => {
  for (const [end, onLate] of Object.entries(LATE_ENDS)) {
    for (const flip of [1000, 3000, 6000, 12000]) {
      const msg = `${end}, ${flip} ms`;
      const chart = lateChart((symbol, n) => (symbol === ETH && n === 2 ? { flip } : null));
      chart.onLate = () => onLate(chart);
      const res = await run(chart, { symbols: [ETH], maxTrials: 3 });
      assert.equal(res.stopReason, end, msg);
      const kept = !!chart.backup();
      if (kept) assert.ok(res.restored === false && res.restoreError.includes(ETH), `${msg}: honest`);
      else assert.equal(res.restored, true, msg);
      assert.ok(!kept || end === 'stopped', `${msg}: only a stop does not wait`);
      chart.wait(60000);
      if (kept) {
        const back = await restoreTuneBackup(chart.deps);
        assert.equal(back.ok, true, `${msg}: ${back.error}`);
      }
      assertHome(chart, msg);
      assert.ok(chart.flipped, `${msg}: the late switch really happened`);
    }
  }
});

test('late switch: a stop answers within seconds, and 還原原始設定 pressed at once waits for the switch', async () => {
  const chart = lateChart((symbol, n) => (symbol === ETH && n === 2 ? { flip: 10000 } : null));
  let stoppedAt = 0;
  chart.onLate = () => {
    stoppedAt = chart.clock.t;
    stopTune();
  };
  const res = await run(chart, { symbols: [ETH], maxTrials: 3 });
  assert.ok(chart.clock.t - stoppedAt <= 7000, `${chart.clock.t - stoppedAt} ms`);
  assert.equal(res.restored, false);
  assert.equal(chart.state.len, 20, 'the inputs are already back');
  const back = await restoreTuneBackup(chart.deps);
  assert.equal(back.ok, true, back.error);
  chart.wait(60000);
  assert.ok(chart.flipped);
  assertHome(chart);
});

test('late data: never scored for another symbol, at the first visit, mid-run or back home', async () => {
  for (const [symbol, visit] of [[ETH, 1], [ETH, 2], [ETH, 3], [BTC, 1], [BTC, 2]]) {
    for (const data of [16500, 18000, 25000, 40000]) {
      const msg = `${symbol} visit ${visit}, ${data} ms`;
      const chart = lateChart((s, n) => (s === symbol && n === visit ? { data } : { data: 5000 }));
      const res = await run(chart, { maxTrials: 6 });
      assert.equal(res.ok, true, `${msg}: ${res.error}`);
      assert.ok(assertOwnData(res, MARKETS(), msg) >= 12, msg);
      assertHome(chart, msg);
    }
  }
});

test('late data: a symbol whose switch only completes after the page gave up', async () => {
  for (const flip of [1000, 4000, 12000]) {
    for (const visit of [1, 2]) {
      const msg = `${flip} ms, visit ${visit}`;
      const chart = lateChart((s, n) => (s === ETH && n >= visit ? { flip, data: 4000 } : { data: 5000 }));
      const res = await run(chart, { maxTrials: 5 });
      assert.equal(res.ok, true, `${msg}: ${res.error}`);
      assert.ok(assertOwnData(res, MARKETS(), msg) >= 8, msg);
      chart.wait(60000);
      assertHome(chart, msg);
    }
  }
});

test('late data: a symbol the page calls not loaded is left, and its late trades do not count for the next one', async () => {
  for (const visit of [1, 2, 3]) {
    for (const data of [18000, 22000, 30000]) {
      const msg = `visit ${visit}, ${data} ms`;
      const chart = lateChart((s, n) => (s === ETH && n === visit ? { data, unsettled: true } : { data: 5000 }));
      const res = await run(chart, { maxTrials: 6 });
      assert.equal(res.stopReason, 'trials', `${msg}: ${res.error || res.stopDetail}`);
      assert.ok(assertOwnData(res, MARKETS(), msg) >= 12, msg);
      assertHome(chart, msg);
    }
  }
});

test('late switch: one that completes much later costs a reading, not the run', async () => {
  // 等過之後、下一次真的切到別的商品之前，圖表才跳過去
  let flipped = 0;
  for (let flip = 29000; flip <= 34000; flip += 250) {
    const chart = lateChart((s, n) => (s === ETH && n === 2 ? { flip } : null));
    const res = await run(chart, { symbols: [ETH], maxTrials: 8 });
    assert.equal(res.stopReason, 'trials', `${flip} ms: ${res.stopDetail}`);
    assert.ok(assertOwnData(res, MARKETS(), `${flip} ms`) >= 12);
    assertHome(chart, `${flip} ms`);
    if (chart.flipped) flipped++;
  }
  assert.ok(flipped > 3, String(flipped));
});

test('two symbols with equal data: the second is dropped with a note, the run goes on', async () => {
  const markets = { ...MARKETS(), [ETH]: market(1) };
  const chart = fakeChart({ markets });
  const res = await run(chart);
  assert.equal(res.stopReason, 'trials', res.error);
  assert.deepEqual(res.symbolCheck.symbols, [BTC, SOL]);
  assert.ok(res.notes.some((n) => n.includes(ETH) && n.includes('已略過')));
  assert.ok(chart.clock.t < 120000, `${chart.clock.t} ms`);
  assertHome(chart);
});

test('past the deadline no further symbol is opened, only the original one', async () => {
  const chart = fakeChart();
  let sets = 0;
  let before = null;
  chart.hook = (name) => {
    if (name !== 'set_study_inputs' || ++sets !== 3) return;
    chart.clock.t = 571000; // 10 分鐘的調參，期限是第 570 秒
    before = chart.switches().length;
  };
  const res = await run(chart);
  assert.equal(res.stopReason, 'time');
  assert.ok(before > 0);
  assert.ok(chart.switches().slice(before).every((s) => s === BTC), chart.switches().slice(before).join());
  assertHome(chart);
});

test('starting capital: the typed value, then the one in the report, then an estimate; per symbol', async () => {
  const withReport = (capitals) => {
    const chart = fakeChart();
    chart.hook = async (name, params, act) => {
      if (name !== 'get_strategy_trades') return null;
      const r = await act();
      const capital = capitals[(await chart.page.get_symbol_interval()).result.symbol];
      return capital ? { ...r, result: { ...r.result, initial_capital: capital } } : r;
    };
    return chart;
  };
  const go = (chart, initialCapital, symbols) => run(chart, { initialCapital, symbols, seed: 1 });
  const guessed = (r) => r.notes.some((n) => n.includes('讀不到初始資金'));
  const typed = await go(fakeChart(), 10000, []);
  const read = await go(withReport({ [typed.symbol]: 10000 }), undefined, []);
  assert.deepEqual(read.baseline.is, typed.baseline.is);
  assert.deepEqual([guessed(typed), guessed(read)], [false, false]);
  assert.deepEqual((await go(withReport({ [typed.symbol]: 500 }), 10000, [])).baseline.is, typed.baseline.is);
  assert.equal(guessed(await go(fakeChart(), undefined, [])), true);

  const several = await go(fakeChart(), 10000, [ETH]);
  const both = await go(withReport({ [typed.symbol]: 10000, [ETH]: 10000 }), undefined, [ETH]);
  assert.deepEqual(both.baseline.is, several.baseline.is);
  assert.equal(guessed(both), false);
  assert.equal(guessed(await go(withReport({ [typed.symbol]: 10000 }), undefined, [ETH])), true, 'one symbol is estimated');
});

/** 第 from 次切換起，頁面不再收到資料：名稱會變，K 線和報告停在原來的商品 */
function deadFeed(chart, from, { back = Infinity } = {}) {
  let n = 0;
  chart.hook = (name, { symbol } = {}) => {
    if (name !== 'change_symbol' || ++n < from) return null;
    if (n === back) chart.state.freshAt = chart.clock.t; // 恢復後，卡住的資料也會送到
    if (n >= back) return null;
    chart.page.get_ohlcv_bars();
    chart.state.symbol = symbol;
    chart.state.freshAt = Infinity;
    chart.clock.t += 15000;
    return { status: 'ok', tabId: 7, result: { symbol, settled: false } };
  };
}

test('a dead TradingView feed ends the run with the real reason and says the bars are not back', async () => {
  for (const symbols of [[ETH], [ETH, SOL]]) {
    const chart = fakeChart();
    deadFeed(chart, 6);
    const res = await run(chart, { symbols, maxTrials: 20, maxMinutes: 30 });
    assert.equal(res.stopReason, 'disconnected', res.stopDetail);
    assert.match(res.reason, /停止傳送資料/);
    assert.equal(res.recommend, false);
    assert.ok(res.trials.length < 12, `stopped after ${res.trials.length} trials`);
    assert.equal(chart.state.symbol, BTC);
    assert.equal(chart.state.len, 20);
    assert.notEqual(chart.state.data, BTC);
    assert.match(res.notes.join(), /K 線可能還沒有載入/);
  }
});

test('a feed that stalls twice and comes back does not end the run', async () => {
  const chart = fakeChart();
  deadFeed(chart, 6, { back: 8 });
  const res = await run(chart, { symbols: [ETH, SOL], maxTrials: 6, maxMinutes: 30 });
  assert.equal(res.stopReason, 'trials', res.stopDetail);
  assert.doesNotMatch(res.notes.join(), /K 線可能還沒有載入/);
});

test('a slow feed (each answer comes after the page gave up) is not called dead', async () => {
  const chart = fakeChart();
  let n = 0;
  chart.hook = (name, { symbol } = {}) => {
    if (name !== 'change_symbol' || ++n < 7 || symbol === chart.state.symbol) return null;
    chart.page.get_ohlcv_bars();
    chart.state.symbol = symbol;
    chart.state.freshAt = chart.clock.t + 16000;
    chart.clock.t += 15000;
    return { status: 'ok', tabId: 7, result: { symbol, settled: false } };
  };
  const res = await run(chart, { symbols: [ETH, SOL], maxTrials: 8, maxMinutes: 60 });
  assert.equal(res.stopReason, 'trials', res.stopDetail);
  assert.equal(res.trials.length, 8);
});

test('bad symbols alone in the first trial are dropped; exactly three dead switches end a run', async () => {
  const chart = fakeChart({ markets: { [BTC]: market(1), [ETH]: market(2) } });
  const res = await run(chart, { symbols: ['X:NO1', 'X:NO2', 'X:NO3', ETH], maxTrials: 4, maxMinutes: 60 });
  assert.equal(res.stopReason, 'trials', res.stopDetail);
  const dead = fakeChart();
  let sent = 0;
  deadFeed(dead, 6);
  const { hook } = dead;
  dead.hook = (name, p) => {
    if (name === 'change_symbol') sent++;
    return hook(name, p);
  };
  assert.match((await run(dead, { maxTrials: 20, maxMinutes: 60 })).stopDetail, /^連續 3 次/);
  assert.ok(sent <= 9, String(sent)); // 5 次正常、3 次沒反應、還原 1 次
});

test('the estimated capital uses the in-sample trades only', async () => {
  const net = async (late) => {
    const chart = fakeChart();
    chart.hook = async (name, params, act) => {
      if (name !== 'get_strategy_trades') return null;
      const r = await act();
      // 樣本外的交易加到比樣本內多：若算進推估，中位數一定會變
      const { trades } = r.result;
      const tail = trades.slice(Math.ceil(trades.length * 0.8)).map((t) => ({ ...t, profit: t.profit * late }));
      return { ...r, result: { ...r.result, trades: [...trades, ...Array(9).fill(tail).flat()] } };
    };
    return (await run(chart, { symbols: [], initialCapital: undefined })).baseline.is;
  };
  assert.deepEqual(await net(50), await net(1));
});

/** 第 from 次改參數起連線中斷：頁面照樣回報完成，資料停住。back：中斷多久後恢復 */
function dropLine(chart, from, back = Infinity) {
  let n = 0;
  let cutAt = null;
  let real = null;
  const down = () => cutAt !== null && chart.clock.t < cutAt + back;
  chart.cutAt = () => cutAt;
  chart.hook = async (name, params, act) => {
    if (name === 'set_study_inputs' && ++n === from) {
      cutAt = chart.clock.t;
      real = chart.state.len;
    }
    if (cutAt === null) return null;
    if (name === 'get_symbol_interval') {
      const r = await act();
      return down() ? { ...r, result: { ...r.result, offline: true } } : r;
    }
    if (!down()) return null;
    if (name === 'set_study_inputs') {
      await act();
      return { status: 'ok', tabId: 7, result: { applied: { ...params.values }, ready: true, changed: false, via: 'api' } };
    }
    if (name === 'change_symbol') {
      chart.page.get_ohlcv_bars();
      if (params.symbol !== chart.state.symbol) chart.state.freshAt = cutAt + back + 1000;
      chart.state.symbol = params.symbol;
      chart.clock.t += 15000;
      return { status: 'ok', tabId: 7, result: { symbol: params.symbol, settled: false } };
    }
    if (name !== 'get_strategy_trades') return null;
    const { len } = chart.state;
    chart.state.len = real;
    const r = await act();
    chart.state.len = len;
    return r;
  };
}

test('a dropped connection ends the run within a minute, with one symbol or several', async () => {
  for (const symbols of [[], [ETH], [ETH, SOL]]) {
    for (const from of [1, 3]) {
      const chart = fakeChart();
      dropLine(chart, from);
      const res = await run(chart, { symbols, maxTrials: 20, maxMinutes: 30 });
      // 還在讀原始設定時就中斷：沒有任何成績，直接回報原因
      if (symbols.length && from === 1) {
        assert.equal(res.ok, false);
        assert.match(res.error, /連線已中斷/);
        assertHome(chart);
        continue;
      }
      const at = `${symbols.length} extra, cut at change ${from}`;
      assert.equal(res.stopReason, 'disconnected', `${at}: ${res.stopDetail}`);
      assert.match(res.stopDetail, /連線已中斷/, at);
      assert.equal(res.recommend, false, at);
      assert.equal(chart.state.len, 20, at);
      assert.equal(chart.state.symbol, BTC, at);
      assert.ok(chart.clock.t - chart.cutAt() <= 75000, `${at}: ${chart.clock.t - chart.cutAt()} ms`);
    }
  }
});

test('a connection lost in the very last trial is still the reason given', async () => {
  const chart = fakeChart();
  dropLine(chart, 3);
  const res = await run(chart, { symbols: [], maxTrials: 4, maxMinutes: 30 });
  assert.equal(res.stopReason, 'disconnected', res.stopDetail);
  assert.equal(res.trials.length, 3);
});

test('a connection that comes back in time does not end the run; the interrupted trial is not used', async () => {
  for (const symbols of [[], [ETH, SOL]]) {
    const chart = fakeChart();
    dropLine(chart, 3, 12000);
    const res = await run(chart, { symbols, maxTrials: 6, maxMinutes: 30 });
    assert.equal(res.stopReason, 'trials', res.stopDetail);
    const failed = res.trials.filter((t) => t.error);
    assert.equal(failed.length, 1, JSON.stringify(failed.map((t) => t.error)));
    assert.match(failed[0].error, /連線中斷過/);
  }
});

test('a connection lost in the last trial ends the run even when that trial fails', async () => {
  for (const symbols of [[], [ETH]]) {
    const chart = fakeChart();
    dropLine(chart, symbols.length ? 4 : 3);
    const inner = chart.hook;
    chart.hook = async (name, params, act) => {
      const r = await inner(name, params, act);
      const cut = chart.cutAt() !== null && name === 'set_study_inputs' && chart.state.len !== 20;
      return cut ? { status: 'ok', tabId: 7, result: { applied: { ...params.values }, ready: false, via: 'api' } } : r;
    };
    const res = await run(chart, { symbols, maxTrials: 4, maxMinutes: 30 });
    assert.equal(res.stopReason, 'disconnected', `${symbols.length} extra: ${res.stopDetail}`);
    assert.equal(res.recommend, false);
    assert.equal(chart.state.len, 20);
    assert.equal(chart.state.symbol, BTC);
  }
});

test('time running out while the connection is down is reported as a lost connection', async () => {
  const chart = fakeChart();
  let sets = 0;
  let down = false;
  chart.hook = async (name, params, act) => {
    if (name === 'set_study_inputs' && ++sets === 3) {
      down = true;
      chart.clock.t += 45000; // 離時間上限不到 30 秒
    }
    if (name !== 'get_symbol_interval' || !down) return null;
    const r = await act();
    return { ...r, result: { ...r.result, offline: true } };
  };
  const res = await run(chart, { symbols: [], maxTrials: 100, maxMinutes: 1 });
  assert.equal(res.stopReason, 'disconnected', res.stopDetail);
  assert.equal(res.recommend, false);
});

/** 第 nth 次換商品時中斷 back 毫秒 */
function dropSwitch(chart, nth, back) {
  let n = 0;
  let cutAt = null;
  const down = () => cutAt !== null && chart.clock.t < cutAt + back;
  chart.hook = async (name, params, act) => {
    if (name === 'change_symbol' && ++n === nth) cutAt = chart.clock.t;
    if (!down()) return null;
    if (name === 'get_symbol_interval') {
      const r = await act();
      return { ...r, result: { ...r.result, offline: true } };
    }
    if (name !== 'change_symbol') return null;
    chart.page.get_ohlcv_bars();
    if (params.symbol !== chart.state.symbol) chart.state.freshAt = cutAt + back + 1000;
    chart.state.symbol = params.symbol;
    chart.clock.t += 15000;
    return { status: 'ok', tabId: 7, result: { symbol: params.symbol, settled: false, offline: true } };
  };
}

test('a short drop while reading the original settings does not cost a symbol', async () => {
  for (const [nth, back] of [[1, 5000], [1, 20000], [2, 20000], [1, 44000]]) {
    const chart = fakeChart();
    dropSwitch(chart, nth, back);
    const res = await run(chart, { symbols: [ETH, SOL], maxTrials: 4, maxMinutes: 30 });
    const at = `switch ${nth}, ${back} ms`;
    assert.equal(res.stopReason, 'trials', `${at}: ${res.stopDetail || res.error}`);
    assert.doesNotMatch(res.notes.join(), /已略過/, at);
    assert.equal(chart.state.symbol, BTC, at);
    assert.equal(chart.state.len, 20, at);
  }
});

test('a drop noticed only after the symbol was read: it is read again, not dropped', async () => {
  const chart = fakeChart();
  let switched = false;
  let cutAt = null;
  chart.hook = async (name, params, act) => {
    if (name === 'change_symbol') switched = true;
    if (name === 'get_studies' && switched && cutAt === null) cutAt = chart.clock.t;
    if (name !== 'get_symbol_interval' || cutAt === null || chart.clock.t >= cutAt + 5000) return null;
    const r = await act();
    return { ...r, result: { ...r.result, offline: true } };
  };
  const res = await run(chart, { symbols: [ETH], maxTrials: 4, maxMinutes: 30 });
  assert.notEqual(cutAt, null);
  assert.equal(res.stopReason, 'trials', res.stopDetail || res.error);
  assert.doesNotMatch(res.notes.join(), /已略過/);
});

test('already offline at the start: says so and changes nothing', async () => {
  for (const symbols of [[], [ETH]]) {
    const chart = fakeChart();
    const sent = [];
    chart.hook = async (name, params, act) => {
      if (/^(set_study_inputs|change_symbol)$/.test(name)) sent.push(name);
      if (name === 'get_strategy_trades') return { status: 'error', result: { error: '回測報告尚未產生。' } };
      if (name !== 'get_symbol_interval') return null;
      const r = await act();
      return { ...r, result: { ...r.result, offline: true } };
    };
    const res = await run(chart, { symbols, maxTrials: 4, maxMinutes: 30 });
    assert.equal(res.ok, false);
    assert.match(res.error, /連線已中斷/);
    assert.deepEqual(sent, []);
  }
});

/** 從第一次符合 when 的呼叫起中斷 ms 毫秒；answer：中斷期間的回應，沒有就照常 */
function dropAt(chart, when, ms, answer = () => null) {
  let at = null;
  chart.hook = async (name, params, act) => {
    if (at === null && when(name, params)) at = chart.clock.t;
    if (at === null || chart.clock.t >= at + ms) return null;
    if (name !== 'get_symbol_interval') return answer(name, params);
    const r = await act();
    return { ...r, result: { ...r.result, offline: true } };
  };
}
const failed = (error) => ({ status: 'error', result: { error } });

test('a short drop while the first symbol is read: it is read again', async () => {
  for (const symbols of [[], [ETH, SOL]]) {
    for (const tool of ['get_strategy_trades', 'get_ohlcv_bars']) {
      const chart = fakeChart();
      dropAt(chart, (name) => name === tool, 3000, (name) => (name === tool ? failed('回測報告尚未產生。') : null));
      const res = await run(chart, { symbols, maxTrials: 4, maxMinutes: 30 });
      const at = `${tool}, ${symbols.length} extra`;
      assert.equal(res.stopReason, 'trials', `${at}: ${res.stopDetail || res.error}`);
      assert.doesNotMatch(res.notes.join(), /已略過/, at);
    }
  }
});

test('the chart switched during the first read: nothing is credited to the old symbol', async () => {
  for (const symbols of [[], [SOL]]) {
    for (const [ms, change] of [[0, { symbol: ETH }], [3000, { symbol: ETH }], [3000, { interval: '240' }]]) {
      const chart = fakeChart();
      dropAt(chart, (name) => name === 'get_strategy_trades', ms, (name) => (name === 'get_strategy_trades' ? failed('回測報告尚未產生。') : null));
      const inner = chart.hook;
      let done = false;
      chart.hook = async (name, params, act) => {
        const res = await inner(name, params, act);
        if (!done && name === 'get_strategy_trades') {
          done = true;
          const got = res || (await act());
          Object.assign(chart.state, change);
          return got;
        }
        return res;
      };
      const res = await run(chart, { symbols, maxTrials: 4, maxMinutes: 30 });
      const at = `${ms} ms, ${JSON.stringify(change)}, ${symbols.length} extra`;
      assert.equal(res.ok, false, at);
      assert.match(res.error, /圖表由 .+ 變成/, at);
      assert.equal(res.baseline, undefined, at);
      assert.equal(chart.backup(), undefined, at);
      assert.equal(chart.state.len, 20, at);
    }
  }
});

test('the report loads a few seconds after the connection is back: the first symbol is kept', async () => {
  for (const symbols of [[], [ETH]]) {
    for (const [late, ends] of [[8000, true], [Infinity, false]]) {
      const chart = fakeChart();
      dropAt(chart, (name) => name === 'get_strategy_trades', 3000);
      const inner = chart.hook;
      const t0 = chart.clock.t;
      chart.hook = async (name, params, act) => {
        const home = chart.state.symbol === BTC;
        if (name === 'get_strategy_trades' && home && chart.clock.t < t0 + 3000 + late) {
          await inner(name, params, act);
          return failed('回測報告尚未產生。');
        }
        return inner(name, params, act);
      };
      const res = await run(chart, { symbols, maxTrials: 4, maxMinutes: 30 });
      const at = `${late} ms, ${symbols.length} extra`;
      if (ends) {
        assert.equal(res.stopReason, 'trials', `${at}: ${res.stopDetail || res.error}`);
        assert.doesNotMatch(res.notes.join(), /已略過/, at);
      } else if (symbols.length) assert.match(res.notes.join(), /已略過/, at);
      else assert.match(res.error, /回測報告尚未產生/, at);
    }
  }
});

test('nothing from an interrupted read is kept: same split as without the drop', async () => {
  const clean = await run(fakeChart(), { symbols: [ETH], maxTrials: 4, maxMinutes: 30 });
  for (const bars of [[], [{ time: 1 }, { time: 2 }]]) {
    const chart = fakeChart();
    const onEth = (name) => name === 'get_ohlcv_bars' && chart.state.symbol === ETH;
    dropAt(chart, onEth, 3000, (name) => (onEth(name) ? { status: 'ok', tabId: 7, result: { bars } } : null));
    const res = await run(chart, { symbols: [ETH], maxTrials: 4, maxMinutes: 30 });
    assert.doesNotMatch(res.notes.join(), /已略過/);
    assert.deepEqual(res.baseline.perSymbol, clean.baseline.perSymbol);
  }
});

test('a short drop before the start only delays the run', async () => {
  const chart = fakeChart();
  dropAt(chart, () => true, 5000, (name) => (name === 'get_strategy_trades' ? failed('回測報告尚未產生。') : null));
  const res = await run(chart, { symbols: [], studyId: undefined, maxTrials: 4, maxMinutes: 30 });
  assert.equal(res.stopReason, 'trials', res.stopDetail || res.error);
});

test('any failure before the first trial names the lost connection', async () => {
  const cases = {
    'no study chosen, no report': [() => true, { symbols: [], studyId: undefined }],
    'time too short to wait': [() => true, { symbols: [], maxMinutes: 0.5 }],
    'first write fails': [(name) => name === 'set_study_inputs', { symbols: [ETH] }],
  };
  for (const [at, [when, opts]] of Object.entries(cases)) {
    const chart = fakeChart();
    dropAt(chart, when, Infinity, (name) => (/^(get_strategy_trades|set_study_inputs)$/.test(name) ? failed('timeout') : null));
    const res = await run(chart, { maxTrials: 4, maxMinutes: 30, ...opts });
    assert.equal(res.ok, false, at);
    assert.match(res.error, /連線已中斷/, at);
    assertHome(chart);
  }
});
