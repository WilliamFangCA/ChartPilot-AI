// Pine 自動調參的新選項：目標、評分偏好、搜尋方式、多條件規則、蒙地卡羅。圖表、儲存與時鐘全是假的。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TUNE_BACKUP_KEY, TUNE_METHODS, createTuneRunner, runTuneTool } from '../../src/lib/tune/runner.js';
import { evaluateRule } from '../../src/lib/tune/signals.js';
import { PINE_TOOLS } from '../../src/lib/tools.js';

const PINE = `//@version=6
strategy("My Strat", overlay=true)
len = input.int(20, "Length", minval=1, maxval=100, step=1)
plot(ta.sma(close, len))
`;
const LEN = { id: 'len', name: 'Length', type: 'integer', defval: 20, min: 1, max: 100, step: 1 };

/** 40 筆交易，樣本內外各 20 筆；shape(values, isOos) -> {wins: 每 10 筆贏幾筆, size: 贏的金額} */
function makeTrades(values, shape, count = 40) {
  const half = count / 2;
  return Array.from({ length: count }, (_, i) => {
    const oos = i >= half;
    const { wins, size = 100 } = shape(values, oos);
    const time = oos ? 3900 + (i - half) * 50 : 1000 + i * 100;
    return { side: 'long', entry_time: time, exit_time: time + 20, profit: i % 10 < wins ? size : -100 };
  });
}

// len 越接近 35 越好
const honest = (v) => ({ wins: Math.round(3 + 6 * Math.max(0, 1 - Math.abs(v.len - 35) / 30)) });
// len 小：勝率高、賺得少；len 大：勝率普通、賺得多（分數較高）
const split = (v) => (v.len <= 30 ? { wins: 8, size: 40 + v.len } : { wins: 6, size: 200 + v.len * 3 });

function fakeChart({ shape = honest, via = 'api', count = 40 } = {}) {
  const clock = { t: 0 };
  const log = [];
  const store = new Map();
  const state = { values: { len: 20 }, editor: PINE };
  const storage = {
    get: async (k) => (store.has(k) ? { [k]: structuredClone(store.get(k)) } : {}),
    set: async (o) => {
      for (const [k, v] of Object.entries(o)) {
        log.push('storage.set');
        store.set(k, structuredClone(v));
      }
    },
    remove: async (k) => void store.delete(k),
  };
  const ok = (result) => ({ status: 'ok', result });
  const page = {
    get_symbol_interval: () => ok({ symbol: 'BINANCE:BTCUSDT', interval: '60' }),
    get_studies: () => ok({ studies: [{ id: 'st1', name: 'My Strat' }] }),
    get_study_inputs: () => ok({ name: 'My Strat', inputs: [{ ...LEN, value: state.values.len }] }),
    set_study_inputs: (p) => {
      clock.t += 100;
      const changed = p.values.len !== state.values.len;
      if (via === 'none') return ok({ applied: changed ? {} : { ...p.values }, ready: !changed, via });
      Object.assign(state.values, p.values);
      return ok({ applied: { ...p.values }, ready: true, changed: changed || undefined, via });
    },
    get_strategy_trades: () => {
      const trades = makeTrades(state.values, shape, count);
      return ok({ strategy: 'My Strat', shape: 'known', total: trades.length, trades });
    },
    get_ohlcv_bars: () => ok({ bars: [{ time: 4900 }, { time: 5000 }] }),
    pine_read_script: () => ok({ code: state.editor }),
    pine_check: () => ok({ success: true }),
    pine_set_script: (p) => {
      state.editor = p.code;
      return ok(true);
    },
    pine_add_to_chart: () => {
      state.values.len = Number(/input\.int\((\d+), "Length"/.exec(state.editor)[1]);
      return ok({ clicked: true });
    },
  };
  const chart = { state, store, log, page, ok };
  chart.execOnChart = async (name, params = {}) => {
    log.push(name);
    return page[name] ? page[name](params) : { status: 'error', result: { error: `unknown ${name}` } };
  };
  chart.deps = {
    execOnChart: chart.execOnChart,
    storage,
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
  };
  return chart;
}

const run = (chart, opts = {}) => createTuneRunner(chart.deps).run({ studyId: 'st1', maxTrials: 10, ...opts });

function assertRestored(chart, res) {
  assert.equal(res.restored, true, res.restoreError);
  assert.equal(chart.state.values.len, 20);
  assert.equal(chart.store.get(TUNE_BACKUP_KEY), undefined);
}

function assertUntouched(chart, res, pattern) {
  assert.equal(res.ok, false);
  assert.match(res.error, pattern);
  assert.ok(!chart.log.includes('set_study_inputs') && !chart.log.includes('storage.set'), chart.log.join());
}

test('R1 invalid method or preset: Chinese error before anything changes', async () => {
  assert.deepEqual([...TUNE_METHODS], ['grid', 'montecarlo', 'cnn', 'rnn', 'bayes', 'gbdt', 'cmaes', 'ga', 'de', 'pso', 'adam', 'lbfgs', 'lp', 'convex', 'transformer', 'rl', 'auto']);
  for (const [opts, pattern] of [
    [{ method: 'genetic' }, /不認得的搜尋方式「genetic」/],
    [{ preset: 'yolo' }, /不認得的評分偏好「yolo」/],
    [{ preset: 'toString' }, /不認得的評分偏好/],
    [{ ruleSet: { long: [], short: [] }, stop: { type: 'pct', value: 3 }, target: { type: 'rr', value: 1 } }, /rule_set 不正確/],
  ]) {
    const chart = fakeChart();
    assertUntouched(chart, await run(chart, opts), pattern);
  }
});

test('R2 R5 without new options: new fields are empty and no trade list leaks into the result', async () => {
  const chart = fakeChart();
  const res = await run(chart);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.method, 'grid');
  assert.deepEqual(res.targets, {});
  assert.deepEqual(res.weights, { pf: 1, net: 0.1, dd: 0.15, win: 0 });
  assert.equal(res.closest, null);
  for (const t of res.trials) {
    assert.equal(t.targets, null);
    assert.deepEqual(Object.keys(t).sort(), ['index', 'is', 'oos', 'phase', 'targets', ...(t.index > 1 ? ['unchanged'] : []), 'values']);
  }
  assert.equal(res.monteCarlo.all.n, 40);
  assert.equal(res.monteCarlo.oos.n, 20);
  assert.equal(res.monteCarlo.all.probTargets, null);
  assertRestored(chart, res);
});

test('R1 targets: every trial is checked and the optimizer ranks by the targets', async () => {
  const plain = await run(fakeChart({ shape: split }), { maxTrials: 12 });
  const chart = fakeChart({ shape: split });
  const res = await run(chart, { maxTrials: 12, targets: { winRate: '70', net: '' } });
  assert.deepEqual(res.targets, { winRate: 70 });
  for (const t of res.trials) {
    assert.equal(t.targets.is.all, t.values.len <= 30);
    assert.equal(t.targets.oos.set, 1);
  }
  assert.ok(plain.best.values.len > 30, 'without targets the bigger score wins');
  assert.ok(res.best.values.len <= 30, 'with targets a candidate that meets them wins');
  assert.equal(res.closest, null);
  const nearGood = (r) => r.trials.filter((t) => t.phase === 'refine' && t.values.len <= 30).length;
  assert.ok(nearGood(res) > nearGood(plain), `refine follows the targets: ${nearGood(res)} vs ${nearGood(plain)}`);
  assert.ok(res.monteCarlo.all.probTargets > 0);
  assertRestored(chart, res);
});

test('R5 R6 R8 targets nobody meets: closest, Chinese reason, relative-capital note', async () => {
  const chart = fakeChart();
  const res = await run(chart, { targets: { winRate: 99, maxDd: 5 } });
  assert.equal(res.recommend, false);
  assert.equal(res.reason, '沒有任何組合在樣本內達到全部目標');
  assert.ok(res.closest.misses.some((m) => m.key === 'winRate' && m.want === 99));
  assert.deepEqual(Object.keys(res.closest).sort(), ['is', 'misses', 'oos', 'values']);
  assert.ok(res.notes.some((n) => n.includes('讀不到初始資金：淨利與回撤目標')), res.notes.join());
  const funded = await run(fakeChart(), { targets: { maxDd: 5 }, initialCapital: 10000 });
  assert.ok(!funded.notes.some((n) => n.includes('回撤目標')), funded.notes.join());
});

test('R6 targets met in sample only: Chinese reason', async () => {
  const shape = (v, oos) => (oos ? { wins: 4 } : honest(v));
  const res = await run(fakeChart({ shape }), { targets: { winRate: 60 } });
  assert.equal(res.reason, '樣本內達到目標，但樣本外沒有達到');
  assert.equal(res.recommend, false);
});

test('R5 R8 too few trades: no Monte Carlo for that part and a note when targets are set', async () => {
  const some = await run(fakeChart({ count: 24 }), { targets: { winRate: 50 }, minTrades: { is: 5, oos: 2 } });
  assert.equal(some.monteCarlo.all.n, 24);
  assert.equal(some.monteCarlo.oos.n, 12);
  const few = await run(fakeChart({ count: 16 }), { targets: { winRate: 50 }, minTrades: { is: 5, oos: 2 } });
  assert.equal(few.monteCarlo.all.n, 16);
  assert.equal(few.monteCarlo.oos, null);
  assert.ok(few.notes.some((n) => n.includes('交易太少')), few.notes.join());
  const none = await run(fakeChart({ count: 16 }), { targets: { winRate: 50 } });
  assert.equal(none.monteCarlo, null);
  assert.equal(none.closest, null);
  assert.ok(none.notes.some((n) => n.includes('無法判斷目標')), none.notes.join());
});

test('R1 preset sets the weights and explicit weights win over it', async () => {
  const preset = await run(fakeChart(), { preset: 'winrate' });
  assert.deepEqual(preset.weights, { pf: 0.5, net: 0.05, dd: 0.1, win: 1 });
  const both = await run(fakeChart(), { preset: 'winrate', weights: { win: 0 } });
  assert.deepEqual(both.weights, { pf: 1, net: 0.1, dd: 0.15, win: 0 });
  assert.notEqual(preset.baseline.is.score, both.baseline.is.score);
});

for (const method of TUNE_METHODS) {
  test(`R3 ${method}: Stop halfway restores the original values`, async () => {
    for (const via of ['api', 'none']) {
      const chart = fakeChart({ via });
      const runner = createTuneRunner(chart.deps);
      const res = await runner.run({
        studyId: 'st1',
        maxTrials: 12,
        method,
        preset: 'lowdd',
        targets: { winRate: 60 },
        onTrial: (rec, { done }) => done === 4 && runner.stop(),
      });
      assert.equal(res.ok, true, res.error);
      assert.equal(res.method, method);
      assert.equal(res.stopReason, 'stopped');
      assert.equal(res.trials.length, 4);
      assert.equal(res.target.d6, via === 'none');
      assertRestored(chart, res);
    }
  });

  test(`R4 ${method}: AI candidates run right after the original and the proposer gets the targets`, async () => {
    for (const targets of [undefined, { winRate: 60 }]) {
      const chart = fakeChart();
      const asked = [];
      const proposer = async (req) => {
        asked.push(req);
        return [{ len: 45 }, { len: 46 }];
      };
      const res = await createTuneRunner({ ...chart.deps, proposer }).run({ studyId: 'st1', maxTrials: 8, method, targets });
      assert.deepEqual(res.trials.slice(0, 3).map((t) => t.values.len), [20, 45, 46]);
      assert.deepEqual(asked[0].targets, targets);
      assert.equal('targets' in asked[0], !!targets);
      assert.ok(!/oos/i.test(JSON.stringify({ ...asked[0], signal: null })));
      assert.equal(res.trials.length, 8);
      assertRestored(chart, res);
    }
  });
}

function signalsChart() {
  const chart = fakeChart();
  const bars = Array.from({ length: 501 }, (_, i) => {
    const close = 100 + 10 * Math.sin(i / 3);
    return { time: 1000 + i * 60, open: close, high: close + 2, low: close - 2, close };
  });
  const osc = (i) => Math.sin((i + chart.state.values.len) / 3);
  chart.bars = bars;
  chart.page.get_ohlcv_bars = () => chart.ok({ bars });
  chart.page.get_study_history = () =>
    chart.ok({
      studies: [{
        id: 'st1',
        plots: [{ id: 'p0', title: 'Osc' }, { id: 'p1', title: 'Zero' }],
        rows: bars.map((b, i) => [b.time, osc(i), 0]),
      }],
    });
  chart.series = () => ({ Osc: bars.slice(0, -1).map((b, i) => osc(i)) });
  return chart;
}

const EXIT = { stop: { type: 'pct', value: 3 }, target: { type: 'rr', value: 1.5 } };
const SINGLE = { plot: 'Osc', op: 'gt', ref: 0, side: 'long' };

test('R2 the old single rule scores exactly like evaluateRule and feeds Monte Carlo in R', async () => {
  const chart = signalsChart();
  const series = chart.series();
  const want = evaluateRule(chart.bars.slice(0, -1), series, SINGLE, { ...EXIT, minTrades: { is: 10, oos: 5 } });
  const res = await run(chart, { rule: SINGLE, ...EXIT, maxTrials: 5 });
  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.baseline.is, want.is);
  assert.deepEqual(res.baseline.oos, want.oos);
  assert.ok(res.best, 'has a best candidate');
  assert.equal(res.monteCarlo.all.n, res.best.is.n + res.best.oos.n);
  assert.equal(res.monteCarlo.oos.n, res.best.oos.n);
  // 同一批交易的總和：抽樣中位數應落在實際淨 R 附近
  assert.ok(Math.abs(res.monteCarlo.oos.net.p50 - res.best.oos.net) < Math.max(3, Math.abs(res.best.oos.net)));
  assertRestored(chart, res);
});

test('R1 rule_set with several conditions works in signals mode with targets and every method', async () => {
  const ruleSet = {
    long: [{ plot: 'Osc', op: 'cross_above', ref: 'Zero' }],
    short: [{ plot: 'Osc', op: 'lt', ref: 0 }, { plot: 'Osc', op: 'nonzero' }],
  };
  for (const method of TUNE_METHODS) {
    const chart = signalsChart();
    const res = await run(chart, { ruleSet, ...EXIT, method, targets: { winRate: 1, maxDd: 1000 }, maxTrials: 5 });
    assert.equal(res.ok, true, res.error);
    assert.equal(res.mode, 'signals');
    assert.equal(res.unit, 'R');
    assert.ok(res.trials.every((t) => t.targets && !('tradesIs' in t) && !('profits' in t)));
    assert.equal(res.monteCarlo.all.n, res.best.is.n + res.best.oos.n);
    assert.ok(res.notes.some((n) => n.includes('以 R')), res.notes.join());
    assertRestored(chart, res);
  }
});

test('R1 rule_set naming an unknown plot aborts before anything changes', async () => {
  const chart = signalsChart();
  const res = await run(chart, { ruleSet: { long: [{ plot: 'Nope', op: 'gt', ref: 0 }] }, ...EXIT });
  assertUntouched(chart, res, /plot「Nope」/);
});

test('R7 R5 tune_inputs: schema, pass-through, misses, closest and a short Monte Carlo summary', async () => {
  const def = PINE_TOOLS.find((t) => t.name === 'tune_inputs');
  const props = def.parameters.properties;
  assert.deepEqual(props.method.enum, [...TUNE_METHODS]);
  assert.ok(props.targets.properties.winRate && props.preset.enum.includes('winrate') && props.rule_set.properties.short);
  assert.equal(props.max_trials.maximum, 30);
  assert.ok(!def.parameters.required);
  assert.match(def.description, /沒有任何方法能保證勝率/);

  const chart = fakeChart();
  const out = await runTuneTool(
    { study_id: 'st1', max_trials: 99, targets: { winRate: 99 }, preset: 'winrate', method: 'montecarlo', apply: true },
    chart.deps,
  );
  assert.equal(out.status, 'ok');
  const r = out.result;
  assert.equal(r.method, 'montecarlo');
  assert.ok(r.trials <= 30);
  assert.equal(r.applied, false);
  assert.deepEqual(r.targets, { winRate: 99 });
  assert.equal(r.baseline.misses_IS[0].key, 'winRate');
  assert.ok(r.closest.misses.length && typeof r.closest.IS.winRate === 'number');
  assert.equal(r.monte_carlo.all.trades, 40);
  assert.equal(r.monte_carlo.all.NET_p5_p50_p95.length, 3);
  assert.ok(r.monte_carlo.all.prob_targets < 0.5);
  assert.ok(JSON.stringify(r).length < 6000, String(JSON.stringify(r).length));
  assert.equal(chart.state.values.len, 20);

  const bad = await runTuneTool({ study_id: 'st1', method: 'x' }, fakeChart().deps);
  assert.equal(bad.status, 'error');
  assert.match(bad.result.error, /搜尋方式/);

  const sig = signalsChart();
  const viaSet = await runTuneTool(
    { study_id: 'st1', rule_set: { long: [{ plot: 'Osc', op: 'gt', ref: '0' }] }, ...EXIT, max_trials: 3 },
    sig.deps,
  );
  assert.equal(viaSet.status, 'ok', viaSet.result.error);
  assert.equal(viaSet.result.mode, 'signals');
  assert.ok(!('targets' in viaSet.result) && !('closest' in viaSet.result));
});

test('tool arguments: readable numbers are used, unreadable ones are an error before the chart is touched', async () => {
  const good = await runTuneTool({ study_id: 'st1', max_trials: 6, targets: '{"winRate":"60%"}', method: 'montecarlo' }, fakeChart().deps);
  assert.equal(good.status, 'ok', JSON.stringify(good.result));
  assert.match(JSON.stringify(good.result), /"winRate":60\b/);
  const bad = [
    [{ targets: { winRate: 'high' } }, /targets\.winRate/],
    [{ targets: { wins: 60 } }, /targets 沒有「wins」/],
    [{ targets: [60] }, /targets 要是物件/],
    [{ targets: { winRate: -5 } }, /winRate 不能是負數/],
    [{ ranges: { len: { min: 'a' } } }, /ranges\.len\.min/],
    [{ ranges: { len: { min: 50, max: '20' } } }, /min 比 max 大/],
    [{ ranges: { nothere: { min: 5 } } }, /ranges 的「nothere」/],
    [{ inputs: 'nothere' }, /「nothere」不存在/],
    [{ inputs: 5 }, /inputs 要是/],
    [{ candidates: 'x' }, /candidates 要是/],
  ];
  for (const [args, why] of bad) {
    const chart = fakeChart();
    const out = await runTuneTool({ study_id: 'st1', max_trials: 6, ...args }, chart.deps);
    assert.equal(out.status, 'error', JSON.stringify(args));
    assert.match(out.result.error, why);
  }
});

test('tool: initial_capital reaches the run; a bad value is refused before the chart is touched', async () => {
  const args = { study_id: 'st1', max_trials: 3, targets: { maxDd: 5 } };
  const good = await runTuneTool({ ...args, initial_capital: '10,000' }, fakeChart().deps);
  assert.equal(good.status, 'ok', JSON.stringify(good.result));
  assert.doesNotMatch(JSON.stringify(good.result), /讀不到初始資金/);
  assert.match(JSON.stringify((await runTuneTool(args, fakeChart().deps)).result), /讀不到初始資金/);
  for (const initial_capital of [0, -5, 'lots', '50%', '1,5', '1.000,50']) {
    const chart = fakeChart();
    const out = await runTuneTool({ ...args, initial_capital }, chart.deps);
    assert.deepEqual([out.status, chart.log.length], ['error', 0]);
    assert.match(out.result.error, /initial_capital/);
  }
  assert.ok(PINE_TOOLS.find((t) => t.name === 'tune_inputs').parameters.properties.initial_capital);
});
