// User targets, score presets, 'montecarlo' / 'cnn' search methods, CNN surrogate, trade simulation (src/lib/tune/).
// Run: node --test tests/ext/tune-optimize.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const BT = await import('../../src/lib/analysis/backtest.js');
const SC = await import('../../src/lib/tune/score.js');
const SE = await import('../../src/lib/tune/search.js');
const SG = await import('../../src/lib/tune/signals.js');
const SU = await import('../../src/lib/tune/surrogate.js');
const MC = await import('../../src/lib/tune/montecarlo.js');

const near = (a, b, eps = 1e-9, msg = '') => assert.ok(Math.abs(a - b) <= eps, `${msg} expected ${b}, got ${a}`);
const seg = (o = {}) => ({ score: 1, n: 20, pf: 2, net: 10, dd: 5, winRate: 60, ...o });

// ───────────── A1 win rate ─────────────

test('A1 winRate is a percentage in both modes and in every segment', () => {
  const trades = [100, -50, 200, 0].map((profit, i) => ({ profit, entryTime: i }));
  near(SC.strategyMetrics(trades, { initialCapital: 1000 }).winRate, 50); // 2 of 4; a flat trade is no win
  assert.equal(SC.strategyMetrics([], { initialCapital: 1000 }).winRate, null);
  near(SC.metricsFromStats(BT.computeStats([1, -0.5, 2, 1].map((r) => ({ r, bars: 1 })))).winRate, 75);
  assert.equal(SC.metricsFromStats(BT.computeStats([])).winRate, null);
  assert.equal(SC.metricsFromStats(null).winRate, null);
  near(SC.scoreResult({ trades: 4, pf: 1, net: 0, dd: 0, winRate: 25 }, 'is').winRate, 25);
  assert.equal(SC.scoreResult({ trades: 0, pf: null, net: 0, dd: 0 }, 'is').winRate, null);

  const r = SC.evaluateStrategyTrades([1, -1, 1, 1].map((profit, i) => ({ profit, entryTime: i * 10 })), { tLast: 40, isRatio: 0.5, initialCapital: 100 });
  near(r.is.winRate, 50); // T_split = 20: trades 0, 10
  near(r.oos.winRate, 100);
});

test('A1 winRate passes through evaluateRule', () => {
  const bars = Array.from({ length: 200 }, (_, i) => {
    const c = 100 + 5 * Math.sin(i / 4) + i * 0.1;
    return { time: 1000 + i * 60, open: c - 0.4, high: c + 1.2, low: c - 1.3, close: c, volume: 10 };
  });
  const p = bars.map((_, i) => Math.cos(i / 4));
  const r = SG.evaluateRule(bars, { p }, { plot: 'p', op: 'cross_above', ref: 0, side: 'long' }, { stop: { type: 'pct', value: 2 }, target: { type: 'rr', value: 1 }, maxBars: 10 });
  assert.equal(r.error, undefined);
  assert.ok(r.is.n > 0);
  assert.ok(r.is.winRate >= 0 && r.is.winRate <= 100);
  near((r.is.winRate * r.is.n) / 100, Math.round((r.is.winRate * r.is.n) / 100), 1e-9, 'winRate * n is a whole number of wins');
});

// ───────────── A2 presets and weights ─────────────

test('A2 presets are frozen and complete; balanced gives the old score to the last digit', () => {
  assert.ok(Object.isFrozen(SC.SCORE_PRESETS));
  assert.deepEqual(Object.keys(SC.SCORE_PRESETS), ['balanced', 'profit', 'lowdd', 'winrate']);
  for (const w of Object.values(SC.SCORE_PRESETS)) {
    assert.ok(Object.isFrozen(w));
    assert.deepEqual(Object.keys(w).sort(), ['dd', 'net', 'pf', 'win']);
    assert.deepEqual(SC.normalizeWeights(w), { ...w });
  }
  assert.deepEqual({ ...SC.SCORE_PRESETS.balanced }, { ...SC.DEFAULT_WEIGHTS, win: 0 });
  const rnd = SE.mulberry32(5);
  for (let i = 0; i < 200; i++) {
    const m = { trades: 30, pf: rnd() * 6, net: rnd() * 100 - 50, dd: rnd() * 40, winRate: rnd() * 100 };
    const old = 1.0 * (Math.min(m.pf, 5) - 1) + 0.1 * m.net - 0.15 * m.dd;
    assert.equal(SC.scoreSegment(m), old);
    assert.equal(SC.scoreSegment(m, { weights: SC.SCORE_PRESETS.balanced }), old);
  }
});

test('A2 win weight scores (winRate - 50) / 10; bad weights fall back per key', () => {
  const m = { trades: 20, pf: 2, net: 10, dd: 5, winRate: 70 };
  const only = { pf: 0, net: 0, dd: 0, win: 1 };
  near(SC.scoreSegment(m, { weights: only }), 2);
  near(SC.scoreSegment({ ...m, winRate: 30 }, { weights: { ...only, win: 0.5 } }), -1);
  near(SC.scoreSegment({ ...m, winRate: null }, { weights: only }), 0);
  assert.deepEqual(SC.normalizeWeights({ pf: -1, net: NaN, dd: 0, win: 2 }), { pf: 1, net: 0.1, dd: 0, win: 2 });
  assert.deepEqual(SC.normalizeWeights({ win: -3, dd: Infinity }), { pf: 1, net: 0.1, dd: 0.15, win: 0 });
  assert.deepEqual(SC.normalizeWeights(null), { pf: 1, net: 0.1, dd: 0.15, win: 0 });
});

// ───────────── A3-A5 targets ─────────────

test('A3 normalizeTargets keeps only the keys that are set', () => {
  assert.deepEqual(SC.normalizeTargets({ winRate: '55.5', net: '', pf: null, maxDd: NaN, minTrades: ' ', other: 3 }), { winRate: 55.5 });
  assert.deepEqual(SC.normalizeTargets({ winRate: 120, net: -5, pf: '1.5', maxDd: -20, minTrades: 12.2 }), { winRate: 100, net: -5, pf: 1.5, maxDd: 20, minTrades: 13 });
  assert.deepEqual(SC.normalizeTargets({ net: 0, maxDd: 0, minTrades: 0, pf: -1, winRate: 'abc' }), { net: 0, maxDd: 0 });
  for (const t of [undefined, null, 5, 'x', {}, { net: true, pf: [2], winRate: Infinity }]) assert.deepEqual(SC.normalizeTargets(t), {});
});

test('A4 checkTargets: counts, misses and the relative shortfall', () => {
  const t = { winRate: 60, net: 20, pf: 1.5, maxDd: 10, minTrades: 30 };
  assert.deepEqual(SC.checkTargets(seg({ winRate: 60, net: 20, pf: 1.5, dd: 10, n: 30 }), t), { set: 5, met: 5, all: true, misses: [], shortfall: 0 });
  const c = SC.checkTargets(seg({ winRate: 45, net: -50, pf: 2, dd: 12, n: 15 }), t);
  assert.equal(c.set, 5);
  assert.equal(c.met, 1);
  assert.equal(c.all, false);
  assert.deepEqual(c.misses, [
    { key: 'winRate', want: 60, got: 45 }, // 0.25
    { key: 'net', want: 20, got: -50 }, // 3.5 -> 1
    { key: 'maxDd', want: 10, got: 12 }, // 0.2
    { key: 'minTrades', want: 30, got: 15 }, // 0.5
  ]);
  near(c.shortfall, 0.25 + 1 + 0.2 + 0.5);
  assert.equal(SC.checkTargets(seg({ n: 6 }), { minTrades: 10 }, 'oos').all, true, 'minTrades is an in-sample goal');
  assert.equal(SC.checkTargets(seg({ n: 6 }), { minTrades: 10 }).all, false);
});

test('A4 no losing trade counts as an infinite PF only with a profit; a missing value is a full miss', () => {
  assert.equal(SC.checkTargets(seg({ pf: null, net: 3 }), { pf: 4 }).all, true);
  assert.deepEqual(SC.checkTargets(seg({ pf: null, net: 0 }), { pf: 4 }).misses, [{ key: 'pf', want: 4, got: null }]);
  near(SC.checkTargets(seg({ winRate: null }), { winRate: 50 }).shortfall, 1);
  near(SC.checkTargets(null, { winRate: 50, net: 1 }).shortfall, 2);
  assert.ok(Number.isFinite(SC.checkTargets(seg({ net: -0.4, dd: 3 }), { net: 0, maxDd: 0 }).shortfall));
  assert.equal(SC.checkTargets(seg(), {}).all, true);
});

test('A5 objective: met above missed, then shortfall, then score; bounded; null without a score', () => {
  const targets = { winRate: 60, maxDd: 10 };
  const ob = (o, extra = {}) => SC.objective(seg(o), { targets, ...extra });
  const metBad = ob({ score: -400, winRate: 60, dd: 10 });
  const metGood = ob({ score: 3, winRate: 60, dd: 10 });
  const missTiny = ob({ score: 900, winRate: 59.9999 });
  const missSmall = ob({ score: -5, winRate: 55 });
  const missSmallBetter = ob({ score: 5, winRate: 55 });
  const missBig = ob({ score: 900, winRate: 30 });
  const order = [metGood, metBad, missTiny, missSmallBetter, missSmall, missBig];
  for (let i = 1; i < order.length; i++) assert.ok(order[i - 1] > order[i], `rank ${i}: ${order}`);
  assert.equal(ob({ score: null }), null);
  assert.equal(SC.objective(null, { targets }), null);
  for (const score of [-1e9, 1e9]) for (const winRate of [0, 60]) assert.ok(Math.abs(ob({ score, winRate })) < 7);
  assert.ok(SC.objective(seg({ score: 2 })) > SC.objective(seg({ score: 1 })), 'without targets the order is the score order');
  const byWin = { weights: { pf: 0, net: 0, dd: 0, win: 1 } };
  assert.ok(SC.objective(seg({ score: 1, winRate: 70 }), byWin) > SC.objective(seg({ score: 9, winRate: 60 }), byWin), 'weights re-score the segment');
});

// ───────────── A6-A8 search methods ─────────────

const INT = (name, min, max, defval) => ({ name, type: 'int', min, max, defval, rangeGiven: true });
const FLOAT = (name, min, max, step, defval) => ({ name, type: 'float', min, max, step, defval, rangeGiven: true });

/** Run a whole search; f(values) is the recorded number. */
function drain(opts, f) {
  const s = SE.createSearch(opts);
  const out = [];
  for (let t = s.next(); t; t = s.next()) {
    const y = f(t.values, out.length);
    out.push({ ...t, y });
    s.record(t.values, y);
  }
  assert.equal(s.next(), null, 'stays finished');
  return out;
}
const AB = { inputs: [INT('a', 1, 100, 20), FLOAT('b', 0.5, 5, 0.1, 2)], baseline: { a: 20, b: 2, other: 'keep' } };
const peak = (v) => Math.exp(-(((v.a - 71) / 18) ** 2) - ((v.b - 3.3) / 0.9) ** 2);

test("A6 'grid' is the default and unknown names mean grid", () => {
  const base = { ...AB, maxTrials: 40, seed: 3 };
  const a = drain(base, peak);
  assert.deepEqual(drain({ ...base, method: 'grid' }, peak), a);
  assert.deepEqual(drain({ ...base, method: 'nope' }, peak), a);
  assert.deepEqual([...new Set(a.map((t) => t.phase))], ['baseline', 'grid', 'refine']);
});

for (const [method, phase] of [['montecarlo', 'mc'], ...['cnn', 'rnn', 'bayes', 'gbdt', 'cmaes', 'ga', 'de', 'pso', 'adam', 'lbfgs', 'lp', 'convex', 'transformer', 'rl'].map((m) => [m, m])]) {
  test(`A6 ${method}: baseline, candidates set late, then '${phase}'; no duplicates, valid values, maxTrials`, () => {
    const opts = { ...AB, maxTrials: 24, seed: 2, method };
    const trials = drain(opts, (v, i) => {
      if (i === 0) opts.candidates = [{ a: 50 }, { a: 50 }, { a: 7, b: 1.04 }]; // the runner asks the AI after the baseline
      return peak(v);
    });
    assert.equal(trials.length, 24);
    assert.deepEqual(trials[0].values, AB.baseline);
    assert.deepEqual(trials.map((t) => t.phase), ['baseline', 'candidates', 'candidates', ...Array(21).fill(phase)]);
    assert.deepEqual(trials.map((t) => t.index), trials.map((_, i) => i + 1));
    assert.equal(new Set(trials.map((t) => SE.valuesKey(t.values))).size, 24);
    for (const { values: v } of trials) {
      assert.equal(v.other, 'keep');
      assert.ok(Number.isInteger(v.a) && v.a >= 1 && v.a <= 100);
      assert.ok(v.b >= 0.5 && v.b <= 5 && Math.abs(v.b * 10 - Math.round(v.b * 10)) < 1e-9, `b on its step: ${v.b}`);
    }
  });

  test(`A6 ${method}: the same seed repeats the run, another seed does not`, () => {
    const run = (seed) => drain({ ...AB, maxTrials: 16, seed, method }, peak).map((t) => t.values);
    assert.deepEqual(run(4), run(4));
    assert.notDeepEqual(run(4), run(5));
  });

  test(`A6 ${method}: ends with null once every value set was tried`, () => {
    const inputs = [INT('n', 1, 4, 2), { name: 'on', type: 'bool', defval: false }, { name: 'o', type: 'options', options: ['x', 'y', 'z'], defval: 'x' }];
    const trials = drain({ inputs, baseline: { n: 2, on: false, o: 'x' }, maxTrials: 500, method }, (v) => v.n);
    assert.equal(trials.length, 4 * 2 * 3);
    assert.equal(drain({ inputs: [], baseline: { q: 1 }, maxTrials: 5, method }, () => 1).length, 1);
  });

  test(`A6 ${method}: null and constant scores never break the plan`, () => {
    for (const f of [() => null, () => 1, (v, i) => (i % 3 ? null : NaN), (v) => (v.a > 50 ? null : v.a)]) {
      const trials = drain({ ...AB, maxTrials: 14, method }, f);
      assert.equal(trials.length, 14);
      for (const t of trials) assert.ok(Number.isFinite(t.values.a) && Number.isFinite(t.values.b));
    }
  });
}

test('A7 the space is every allowed step, with the grid narrowing for huge ranges', () => {
  const dims = SE.spaceOf([INT('a', 2, 200, 14), FLOAT('b', 0, 1, 0.3, 0.3), { name: 'c', type: 'bool' }, { name: 'rsi', type: 'int', min: 1, max: 2000, defval: 14 }]);
  assert.deepEqual(dims.map((d) => d.count), [199, 4, 2, 38]); // b: 0 .3 .6 .9; rsi: 14/3 .. 42 -> 5..42
  assert.equal(dims[0].at(198), 200);
  assert.equal(dims[0].indexOf(14), 12);
  const huge = SE.spaceOf([FLOAT('x', 0, 1e6, 0.01, 5)])[0];
  near(huge.at(huge.indexOf(1234.56)), 1234.56, 1e-6);
});

test('A7 Latin hypercube covers every stratum of every input once', () => {
  const dims = SE.spaceOf([INT('a', 1, 200, 14), INT('b', 1, 100, 14)]);
  const pts = SE.latinHypercube(dims, 20, SE.mulberry32(9));
  assert.equal(new Set(pts.map((p) => Math.floor(p[0] / 10))).size, 20);
  assert.equal(new Set(pts.map((p) => Math.floor(p[1] / 5))).size, 20);
});

test('A7 montecarlo: 60 % spread out, then closer and closer around the best points', () => {
  const mean = (l) => l.reduce((s, v) => s + v, 0) / l.length;
  const early = [];
  const late = [];
  const spreadLevels = [];
  for (let seed = 1; seed <= 10; seed++) {
    const trials = drain({ ...AB, maxTrials: 51, seed, method: 'montecarlo' }, peak).slice(1);
    const dist = (t) => Math.hypot((t.values.a - 71) / 99, (t.values.b - 3.3) / 4.5);
    early.push(mean(trials.slice(0, 30).map(dist)));
    late.push(mean(trials.slice(-8).map(dist)));
    spreadLevels.push(new Set(trials.slice(0, 30).map((t) => t.values.a)).size);
  }
  assert.ok(mean(late) < mean(early) / 3, `late ${mean(late)} early ${mean(early)}`);
  assert.ok(Math.min(...spreadLevels) > 20, 'uses many more than 5 levels');
});

test('A8 backpropagation matches numeric gradients, also of the convolution weights', () => {
  const net = SU.createNet(3, SE.mulberry32(3));
  const x = SU.encodePoint([{ pos: 0.3 }, { pos: 0.95 }, { index: 1, count: 2 }]);
  const grad = new Float64Array(net.size);
  net.backward(2 * net.forward(x), grad); // loss = y^2
  const nConv = SU.FILTERS * 3 * SU.KERNEL;
  assert.ok(grad.slice(0, nConv).some((g) => Math.abs(g) > 1e-4), 'the convolution learns');
  for (let i = 0; i < net.size; i++) {
    const w = net.w[i];
    net.w[i] = w + 1e-5;
    const up = net.forward(x) ** 2;
    net.w[i] = w - 1e-5;
    const down = net.forward(x) ** 2;
    net.w[i] = w;
    near(grad[i], (up - down) / 2e-5, 1e-6, `weight ${i}`);
  }
});

test('A8 the ensemble learns a peak, and its input encoding is a bump or one-hot', () => {
  const bump = [...SU.encodePoint([{ pos: 1 }])].slice(1, 1 + SU.BINS);
  assert.equal(bump.indexOf(Math.max(...bump)), SU.BINS - 1);
  assert.ok(bump[SU.BINS - 2] > 0.1);
  assert.deepEqual([...SU.encodePoint([{ index: 2, count: 4 }])].filter((v) => v !== 0), [1]);

  const rnd = SE.mulberry32(8);
  const f = (p) => Math.exp(-(((p[0] - 0.6) / 0.25) ** 2) - ((p[1] - 0.3) / 0.25) ** 2);
  const pts = Array.from({ length: 60 }, () => [rnd(), rnd()]);
  const enc = (p) => SU.encodePoint(p.map((pos) => ({ pos })));
  const model = SU.createEnsemble({ channels: 2, rnd });
  model.fit(pts.map(enc), SU.standardize(pts.map(f)));
  const top = model.predict(enc([0.6, 0.3]));
  const corner = model.predict(enc([0.05, 0.95]));
  assert.ok(top.mean > 1 && corner.mean < 0, `${top.mean} ${corner.mean}`);
  assert.ok(top.std >= 0);
});

test('A8 standardize: mean 0, spread 1, null = worst score, constant or empty = zeros', () => {
  const y = SU.standardize([1, 2, 3, null]);
  near(y.reduce((s, v) => s + v, 0), 0);
  assert.equal(y[3], y[0]);
  assert.deepEqual(SU.standardize([2, 2, null]), [0, 0, 0]);
  assert.deepEqual(SU.standardize([null, null]), [0, 0]);
});

test('A8 cnn: starts spread out, then finds the peak better than the spread alone', () => {
  let better = 0;
  for (let seed = 1; seed <= 4; seed++) {
    const ys = drain({ ...AB, maxTrials: 26, seed, method: 'cnn' }, peak).map((t) => t.y);
    const first = Math.max(...ys.slice(0, 7));
    const all = Math.max(...ys);
    if (all > first && all > 0.8) better++;
  }
  assert.ok(better >= 3, `${better} of 4 seeds`);
});

test('A8 cnn: one proposal with 60 trials behind it is fast', () => {
  const inputs = ['a', 'b', 'c', 'd'].map((n) => INT(n, 2, 200, 20));
  const s = SE.createSearch({ inputs, baseline: { a: 20, b: 20, c: 20, d: 20 }, maxTrials: 66, method: 'cnn' });
  const ms = [];
  for (let i = 0; i < 66; i++) {
    const t0 = performance.now();
    const t = s.next();
    ms.push(performance.now() - t0);
    s.record(t.values, Math.sin(t.values.a / 30) + t.values.b / 200);
  }
  const best = Math.min(...ms.slice(60)); // the quickest of 6: a busy machine only makes a step slower
  assert.ok(best < 300, `${best.toFixed(0)} ms (goal 150 ms on an idle machine; the limit leaves room for a loaded one)`);
});

// ───────────── A9 trade simulation ─────────────

test('A9 simulateTrades: shape, order, units and determinism', () => {
  const profits = Array.from({ length: 40 }, (_, i) => (i % 5 < 3 ? 30 : -25)); // 60 % wins, sum 320
  const r = MC.simulateTrades(profits, { base: 1000, seed: 7 });
  assert.deepEqual(Object.keys(r), ['runs', 'n', 'net', 'dd', 'winRate', 'probProfit', 'probTargets']);
  assert.equal(r.runs, 1000);
  assert.equal(r.n, 40);
  assert.ok(r.net.p5 < r.net.p50 && r.net.p50 < r.net.p95);
  assert.ok(r.dd.p50 > 0 && r.dd.p50 < r.dd.p95);
  near(r.net.p50, 32, 4, 'median near the real net profit in %');
  near(r.winRate.p50, 60, 3);
  assert.ok(r.probProfit > 0.9 && r.probProfit <= 1);
  assert.equal(r.probTargets, null, 'no goals, no probability');
  assert.deepEqual(MC.simulateTrades(profits, { base: 1000, seed: 7 }), r);
  assert.notDeepEqual(MC.simulateTrades(profits, { base: 1000, seed: 8 }), r);
  const raw = MC.simulateTrades(profits, { seed: 7 });
  near(raw.net.p50, r.net.p50 * 10);
  near(raw.dd.p95, r.dd.p95 * 10);
});

test('A9 simulateTrades: goals, too few trades, bad entries, extremes', () => {
  const mixed = Array.from({ length: 30 }, (_, i) => (i % 2 ? 12 : -10));
  const p = (targets) => MC.simulateTrades(mixed, { base: 100, targets }).probTargets;
  const easy = p({ net: -1000 });
  const mid = p({ winRate: 50 });
  const hard = p({ winRate: 50, net: 60, maxDd: 20 });
  assert.equal(easy, 1);
  assert.ok(mid > hard && mid < 1 && hard >= 0);
  assert.equal(p({ minTrades: 500 }), null, 'minTrades alone is no goal here');
  assert.equal(MC.simulateTrades([1, 2, 3, 4, 5, 6, 7, 8, 9]), null);
  assert.equal(MC.simulateTrades([1, 2, 3, 4, 5, 6, 7, 8, 9, NaN]), null);
  assert.equal(MC.simulateTrades(null), null);
  const wins = MC.simulateTrades(Array(10).fill(5), { targets: { pf: 3 } });
  assert.deepEqual([wins.probProfit, wins.probTargets, wins.dd.p95, wins.winRate.p5], [1, 1, 0, 100]);
});

test('A9 blocks keep losing streaks, so the drawdown is deeper', () => {
  const streaks = Array.from({ length: 100 }, (_, i) => (i % 20 < 10 ? 10 : -9));
  const single = MC.simulateTrades(streaks, { seed: 2 });
  const block = MC.simulateTrades(streaks, { seed: 2, blockSize: 10 });
  assert.ok(block.dd.p50 > single.dd.p50 * 1.3, `${block.dd.p50} vs ${single.dd.p50}`);
});

test('A9 1,000 runs of 500 trades are quick', () => {
  const rnd = SE.mulberry32(1);
  const profits = Array.from({ length: 500 }, () => rnd() * 20 - 9);
  const ms = [0, 1, 2].map(() => {
    const t0 = performance.now();
    MC.simulateTrades(profits, { base: 1000, targets: { winRate: 50, net: 1 } });
    return performance.now() - t0;
  });
  assert.ok(Math.min(...ms) < 300, `${Math.min(...ms).toFixed(0)} ms`);
});

// ───────────── A10 selection ─────────────

const rec = (k, is, oos) => ({ values: { k }, is: seg(is), oos: seg(oos) });
const BASE = rec('base', { score: 1, winRate: 40 }, { score: 1, winRate: 40 });

test('A10 with targets: the candidate that meets them wins over a higher score', () => {
  const high = rec('high', { score: 9, winRate: 45 }, { score: 9 });
  const good = rec('good', { score: 2, winRate: 65 }, { score: 2, winRate: 62, n: 6 });
  const targets = { winRate: 60, minTrades: 15 };
  const r = SE.select([high, good], BASE, { targets });
  assert.equal(r.recommend, true);
  assert.equal(r.choice, good);
  assert.equal(r.targets.is.all, true);
  assert.equal(r.targets.oos.all, true, 'minTrades is not asked of the 6 OOS trades');
  assert.equal(SE.select([high, good], BASE).choice, high, 'without targets the score decides');
});

test('A10 with targets: distinct reasons for the two ways to miss', () => {
  const targets = { winRate: 60 };
  const a = SE.select([rec('x', { score: 9, winRate: 45 }, { score: 9, winRate: 80 }), rec('y', { score: 2, winRate: 55 }, { score: 2 })], BASE, { targets });
  assert.equal(a.recommend, false);
  assert.equal(a.choice, BASE);
  assert.equal(a.best.values.k, 'y', 'the nearest miss');
  assert.equal(a.reason, 'no candidate meets the targets in sample');
  const b = SE.select([rec('x', { score: 9, winRate: 65 }, { score: 9, winRate: 50 })], BASE, { targets });
  assert.equal(b.recommend, false);
  assert.equal(b.reason, 'targets met in sample but not out of sample');
});

test('A10 goals come before the score: a candidate that meets them wins when the original does not', () => {
  const good = rec('x', { winRate: 70, score: 0.5 }, { winRate: 70, score: 0.4 });
  const r = SE.select([good], BASE, { targets: { winRate: 60 } });
  assert.deepEqual([r.recommend, r.choice, r.reason], [true, good, 'targets met, the baseline misses them']);
});

test('goals: an exactly met goal is met in spite of rounding', () => {
  assert.equal(SC.checkTargets({ winRate: (29 / 50) * 100 - 1e-14, n: 50 }, { winRate: 58 }).all, true);
  assert.equal(SC.checkTargets({ winRate: 57.9, n: 50 }, { winRate: 58 }).all, false);
});

test('A10 targets do not switch off the rules about beating a baseline that meets them too', () => {
  const targets = { winRate: 60 };
  const BASE = rec('base', { score: 1, winRate: 65 }, { score: 1, winRate: 65 });
  const why = (is, oos) => SE.select([rec('x', { winRate: 70, ...is }, { winRate: 70, ...oos })], BASE, { targets }).reason;
  assert.match(why({ score: 0.5 }, { score: 5 }), /does not beat the baseline/);
  assert.match(why({ score: 5 }, { score: 0.5 }), /OOS score is below the baseline/);
  assert.match(why({ score: 5 }, { score: null }), /OOS score missing/);
});

test('A10 empty targets change nothing, not even the shape of the result', () => {
  const list = [rec('x', { score: 3 }, { score: 2 }), rec('y', { score: 5 }, { score: 0.2 })];
  const plain = SE.select(list, BASE);
  assert.deepEqual(SE.select(list, BASE, { targets: { winRate: '', net: null } }), plain);
  assert.equal('targets' in plain, false);
});

test('auto: a method that keeps finding new bests gets the most turns, and none is starved', () => {
  const turns = (win) => {
    const s = SE.createSearch({ ...AB, method: 'auto', maxTrials: 40, seed: 3 });
    const count = {};
    let best = 0;
    for (let t = s.next(); t; t = s.next()) {
      count[t.phase] = (count[t.phase] || 0) + 1;
      s.record(t.values, t.phase === win ? ++best : 0);
    }
    return count;
  };
  for (const win of ['bayes', 'gbdt', 'montecarlo']) {
    const { baseline, auto, ...arms } = turns(win);
    const rest = Object.entries(arms).filter(([k]) => k !== win).map(([, n]) => n);
    assert.equal(rest.length, 3, JSON.stringify(arms));
    assert.ok(rest.every((n) => n >= 2 && n * 2 < arms[win]), JSON.stringify(arms));
  }
  const even = Object.entries(turns('none')).filter(([k]) => k !== 'baseline' && k !== 'auto').map(([, n]) => n);
  assert.ok(Math.max(...even) - Math.min(...even) <= 2, even.join());
});
