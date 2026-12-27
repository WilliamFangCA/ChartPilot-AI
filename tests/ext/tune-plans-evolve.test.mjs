// Population-based search plans (src/lib/tune/plans-evolve.js): CMA-ES, GA, DE, PSO.
// Run: node --test tests/ext/tune-plans-evolve.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const EV = await import('../../src/lib/tune/plans-evolve.js');
const { mulberry32 } = await import('../../src/lib/tune/search.js');

const PLANS = { cmaes: EV.cmaesPlan, ga: EV.gaPlan, de: EV.dePlan, pso: EV.psoPlan };

// ───────────── harness (same contract as createSampler / createSearch in search.js) ─────────────

const num = (name, count) => ({ name, count, at: (k) => k, indexOf: (v) => Math.min(count - 1, Math.max(0, Math.round(v))), categorical: false });
const cat = (name, list) => ({ name, count: list.length, at: (k) => list[k], indexOf: (v) => Math.max(0, list.indexOf(v)), categorical: true });

function samplerFor(dims, rnd, isSeen) {
  const total = dims.reduce((p, d) => p * d.count, 1);
  const randomPoint = () => dims.map((d) => Math.floor(rnd() * d.count));
  const nearPoint = (from, radius) =>
    from.map((k, i) => Math.min(dims[i].count - 1, Math.max(0, Math.round(k + (rnd() - 0.5) * 2 * Math.max(1, radius * dims[i].count)))));
  const scan = () => {
    const start = randomPoint();
    const p = start.slice();
    do {
      if (!isSeen(p)) return p;
      for (let i = 0; i < p.length; i++) {
        p[i] = (p[i] + 1) % dims[i].count;
        if (p[i] !== 0) break;
      }
    } while (p.join() !== start.join());
    return null;
  };
  const spread = () => () => {
    for (let t = 0; t < 50; t++) {
      const p = randomPoint();
      if (!isSeen(p)) return p;
    }
    return scan();
  };
  return { total, randomPoint, nearPoint, scan, spread };
}

/** A search like createSearch: the baseline is trial 1, then the plan proposes; record() may also add foreign points. */
function session(factory, dims, { seed = 1, budget = 30, score = () => 0, baseline = dims.map(() => 0) } = {}) {
  const rnd = mulberry32(seed);
  const trials = [];
  const seen = new Set();
  const valuesOf = (p) => Object.fromEntries(dims.map((d, i) => [d.name, d.at(p[i])]));
  const isSeen = (p) => seen.has(p.join());
  const record = (p, s = score(p, trials.length)) => {
    seen.add(p.join());
    trials.push({ values: valuesOf(p), isScore: s });
  };
  record(baseline);
  const plan = factory({ rnd, dims, sampler: samplerFor(dims, rnd, isSeen), remaining: budget - 1, trials: () => [...trials] });
  const propose = () => {
    const p = plan(isSeen);
    if (p) {
      assert.equal(p.length, dims.length);
      p.forEach((k, i) => assert.ok(Number.isInteger(k) && k >= 0 && k < dims[i].count, `index ${k} of ${dims[i].name}`));
      assert.ok(!isSeen(p), `tested point proposed again: ${p}`);
    }
    return p;
  };
  /** Runs until the budget is used or the plan gives up; returns the proposed points. */
  const run = (n = budget - trials.length) => {
    const out = [];
    for (let i = 0; i < n; i++) {
      const p = propose();
      if (!p) break;
      out.push(p);
      record(p);
    }
    return out;
  };
  return { plan, propose, record, run, trials, isSeen };
}

const bowl = (dims, at) => (p) => 1 / (1 + p.reduce((s, k, i) => s + ((k / (dims[i].count - 1 || 1) - at[i]) / 0.2) ** 2, 0));
const has = (list, point) => list.some((e) => e.point.join() === point.join());

// ───────────── edge cases ─────────────

const EDGES = {
  '1 dim': { dims: [num('a', 100)] },
  'a dim with count 1': { dims: [num('a', 1), num('b', 50), cat('c', ['only'])] },
  'all scores null': { dims: [num('a', 60), num('b', 60)], score: () => null },
  'mostly null scores': { dims: [num('a', 60), num('b', 60)], score: (p, n) => (n % 7 === 3 ? p[0] : null) },
  'all scores equal': { dims: [num('a', 60), num('b', 60)], score: () => 5 },
  'huge and negative scores': { dims: [num('a', 60), num('b', 60)], score: (p) => (p[0] - 30) * 1e300 },
  'count over 5000': { dims: [num('a', 20000), num('b', 7000)], score: (p) => -Math.abs(p[0] - 123) },
  'bool and options': { dims: [num('a', 30), cat('flag', [false, true]), cat('kind', ['x', 'y', 'z', 'w'])], score: (p) => p[0] + p[1] + p[2] },
  'categorical only': { dims: [cat('flag', [false, true]), cat('kind', [...'abcdefghijklmnopqrstuvwxyz'])], score: (p) => p[1] },
  '4 dims': { dims: [num('a', 40), num('b', 40), num('c', 40), num('d', 40)], score: (p) => -p[0] - p[3] },
};

for (const [name, factory] of Object.entries(PLANS)) {
  test(`${name}: edge cases use the whole budget without repeating a point`, () => {
    for (const [label, edge] of Object.entries(EDGES)) {
      const s = session(factory, edge.dims, { budget: 40, score: edge.score });
      const total = edge.dims.reduce((p, d) => p * d.count, 1);
      assert.equal(s.run().length, Math.min(39, total - 1), `${name} / ${label}`);
    }
  });

  test(`${name}: a space smaller than the budget is covered completely, then null`, () => {
    for (const dims of [[num('a', 1)], [num('a', 3), cat('flag', [false, true])], [num('a', 5), num('b', 5)]]) {
      for (const score of [() => null, () => 1, (p) => p[0]]) {
        const s = session(factory, dims, { budget: 200, score });
        const total = dims.reduce((p, d) => p * d.count, 1);
        assert.equal(s.run().length, total - 1);
        assert.equal(s.propose(), null);
      }
    }
  });

  test(`${name}: remaining = 1 gives one untested point`, () => {
    const s = session(factory, [num('a', 100), num('b', 100)], { budget: 2, score: (p) => p[0] });
    assert.equal(s.run(1).length, 1);
  });

  test(`${name}: same seed, same order`, () => {
    const dims = [num('a', 100), num('b', 80), cat('flag', [false, true])];
    const go = (seed) => JSON.stringify(session(factory, dims, { seed, budget: 40, score: bowl(dims, [0.7, 0.2, 1]) }).run());
    assert.equal(go(3), go(3));
    assert.notEqual(go(3), go(4));
  });
}

// ───────────── foreign trials in between ─────────────

const DIMS2 = [num('a', 101), num('b', 101)];
const low = (p) => (p[0] + p[1]) / 1000; // own points score at most 0.2

for (const name of ['ga', 'de', 'pso']) {
  test(`${name}: a good point found by another method enters the population`, () => {
    const s = session(PLANS[name], DIMS2, { budget: 60, score: low });
    s.run(20);
    s.record([90, 7], 50);
    s.run(1);
    const state = s.plan.state();
    assert.equal(state.trials, s.trials.length - 1); // all but the point just recorded
    const list = state.population || state.swarm.map((q) => q.best);
    assert.ok(has(list, [90, 7]), JSON.stringify(list));
  });
}

for (const name of ['de', 'pso']) {
  test(`${name}: the score of an own proposal is attributed to it although others came in between`, () => {
    const s = session(PLANS[name], DIMS2, { budget: 60, score: low });
    s.run(20);
    const mine = s.propose();
    s.record([3, 4], 0.001);
    s.record([5, 6], 0.002);
    s.record(mine, 99);
    s.run(1);
    const state = s.plan.state();
    const list = state.population || state.swarm.map((q) => q.best);
    assert.equal(list.filter((e) => e.point.join() === mine.join()).length, 1, JSON.stringify(list));
    assert.ok(!has(list, [3, 4]) && !has(list, [5, 6]), 'bad foreign points must not push good ones out');
  });
}

test('cmaes: foreign points are injected into the next generation and move the mean', () => {
  const s = session(EV.cmaesPlan, DIMS2, { budget: 80, score: low });
  s.run(20);
  const before = s.plan.state();
  const goal = [0.05, 0.95]; // away from where the own scores lead
  const dist = (m) => Math.hypot(m[0] - goal[0], m[1] - goal[1]);
  [[5, 95], [6, 94], [4, 96], [7, 93]].forEach((p, i) => s.record(p, 100 + i));
  s.run(1);
  const after = s.plan.state();
  assert.ok(after.generation > before.generation);
  assert.ok(dist(after.mean) < dist(before.mean), `${before.mean} -> ${after.mean}`);
});

test('cmaes: covariance stays finite and positive, and it restarts when nothing improves', () => {
  const s = session(EV.cmaesPlan, DIMS2, { budget: 300, score: () => 1 });
  s.run();
  const { cov, sigma, mean, restarts } = s.plan.state();
  assert.ok(restarts > 0);
  assert.ok(sigma > 0 && sigma <= 0.6 && mean.every((v) => v >= 0 && v <= 1));
  assert.ok(cov.flat().every(Number.isFinite) && cov[0][0] > 0 && cov[1][1] > 0);
});

// ───────────── quality ─────────────

test('every plan beats random search on a smooth surface at 40 trials (mean of 20 seeds)', () => {
  const dims = [num('a', 100), num('b', 100), num('c', 40)];
  const random = ({ sampler }) => sampler.spread(0);
  const mean = (factory) => {
    let sum = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const r = mulberry32(seed * 977);
      const score = bowl(dims, [r(), r(), r()]);
      const s = session(factory, dims, { seed, budget: 40, score });
      s.run();
      sum += Math.max(...s.trials.map((t) => t.isScore));
    }
    return sum / 20;
  };
  const base = mean(random);
  for (const [name, factory] of Object.entries(PLANS)) {
    const got = mean(factory);
    assert.ok(got > base + 0.05, `${name} ${got.toFixed(3)} vs random ${base.toFixed(3)}`);
  }
});

test('cmaes: the covariance learns from the whole generation, not only from the step of the mean', () => {
  const s = session(EV.cmaesPlan, [num('a', 101), num('b', 101), num('c', 101)], { budget: 80, score: (p) => -((p[0] - 60) ** 2) - (p[1] - 40) ** 2 - (p[2] - 55) ** 2 });
  while (s.plan.state().generation < 1) s.run(1);
  const { cov: C } = s.plan.state();
  // with the step of the mean alone, C = x * I + y * v v', and these three are equal
  const x = [C[0][0] - (C[0][1] * C[0][2]) / C[1][2], C[1][1] - (C[0][1] * C[1][2]) / C[0][2], C[2][2] - (C[0][2] * C[1][2]) / C[0][1]];
  assert.ok(Math.max(...x) - Math.min(...x) > 1e-6, x.join());
});

test('cmaes: the covariance learns which way a valley runs', () => {
  const corr = (sign) => {
    const s = session(EV.cmaesPlan, DIMS2, { budget: 60, score: (p) => -((p[0] - 50 - sign * (p[1] - 50)) ** 2) - 0.02 * (p[0] - 50) ** 2 });
    s.run();
    const { cov } = s.plan.state();
    return cov[0][1] / Math.sqrt(cov[0][0] * cov[1][1]);
  };
  assert.ok(corr(1) > 0.3 && corr(-1) < -0.3, `${corr(1)} ${corr(-1)}`);
});
