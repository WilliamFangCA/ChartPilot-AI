// Search plans trained beforehand: attention network ('transformer') and policy ('rl') (src/lib/tune/plans-learned.js).
// Run: node --test tests/ext/tune-plans-learned.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync, readFileSync } from 'node:fs';

const PL = await import('../../src/lib/tune/plans-learned.js');
const { TRANSFORMER, POLICY } = await import('../../src/lib/tune/learned-weights.js');
const { mulberry32, latinHypercube } = await import('../../src/lib/tune/search.js');
const { gaussian } = await import('../../src/lib/tune/surrogate.js');

const PLANS = { transformer: PL.transformerPlan, rl: PL.rlPlan };

// ───────────── the interface that search.js offers a plan, rebuilt here so the plans run without it ─────────────

const num = (name, count, lo = 0, step = 1) => ({
  name,
  count,
  at: (k) => lo + k * step,
  indexOf: (v) => Math.min(count - 1, Math.max(0, Math.round((v - lo) / step) || 0)),
  categorical: false,
});
const list = (name, items) => ({ name, count: items.length, at: (k) => items[k], indexOf: (v) => Math.max(0, items.indexOf(v)), categorical: true });

function harness(factory, dims, { seed = 1, remaining = 20, before = [] } = {}) {
  const rnd = mulberry32(seed);
  const log = [];
  const seen = new Set();
  const isSeen = (p) => seen.has(p.join());
  const total = dims.reduce((p, d) => p * d.count, 1);
  const randomPoint = () => dims.map((d) => Math.floor(rnd() * d.count));
  const nearPoint = (from, radius) =>
    from.map((k, i) => {
      const d = dims[i];
      if (d.categorical) return rnd() < Math.max(0.1, radius) ? Math.floor(rnd() * d.count) : k;
      return Math.min(d.count - 1, Math.max(0, Math.round(k + gaussian(rnd) * Math.max(0.7, radius * d.count))));
    });
  const scan = () => {
    const p = randomPoint();
    for (let n = 0; n < total; n++) {
      if (!isSeen(p)) return p;
      for (let i = 0; i < p.length; i++) {
        p[i] = (p[i] + 1) % dims[i].count;
        if (p[i] !== 0) break;
      }
    }
    return null;
  };
  const spread = (n) => {
    const queue = latinHypercube(dims, n, rnd);
    return () => {
      while (queue.length) {
        const p = queue.shift();
        if (!isSeen(p)) return p;
      }
      return scan();
    };
  };
  // score: a number, null, or { isScore, scores }
  const record = (p, score) => {
    seen.add(p.join());
    const extra = score && typeof score === 'object' ? score : { isScore: score };
    log.push({ values: Object.fromEntries(dims.map((d, i) => [d.name, d.at(p[i])])), ...extra });
  };
  for (const [p, s] of before) record(p, s);
  const plan = factory({ rnd, dims, sampler: { total, randomPoint, nearPoint, scan, spread }, remaining, trials: () => log.slice() });
  return { next: () => plan(isSeen), record, isSeen, total, log };
}

/** Runs n proposals and checks each: whole indexes inside the range, never tested before. Returns the points. */
function drive(factory, dims, score, n, opts = {}) {
  const h = harness(factory, dims, { remaining: n, ...opts });
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = h.next();
    if (p === null) {
      assert.equal(h.log.length, h.total, 'null only when every point was tested');
      break;
    }
    assert.equal(p.length, dims.length);
    p.forEach((k, d) => assert.ok(Number.isInteger(k) && k >= 0 && k < dims[d].count, `index ${k} of ${dims[d].name}`));
    assert.ok(!h.isSeen(p), `tested before: ${p}`);
    h.record(p, score(p, i));
    out.push(p);
  }
  return out;
}

const bump = (d) => Math.exp(-0.5 * d * d);

// ───────────── weights and networks ─────────────

test('weights: load, have the expected shape, are finite, and the file stays below 150 KB', () => {
  const file = new URL('../../src/lib/tune/learned-weights.js', import.meta.url);
  assert.ok(statSync(file).size <= 150 * 1024);
  assert.match(readFileSync(file, 'utf8').slice(0, 2000), /Seed \d+/);
  const { F, d, H, ff, L } = TRANSFORMER.shape;
  const t = PL.decodeWeights(TRANSFORMER);
  assert.equal(Object.keys(t).length, 2 + L * 11 + 3);
  assert.equal(t.We.length, F * d);
  for (let l = 0; l < L; l++) {
    for (const n of ['Wq', 'Wk', 'Wv', 'Wo']) assert.equal(t[n + l].length, d * d);
    assert.equal(t['Wg' + l].length, d * 4 * H);
    assert.equal(t['W1' + l].length, d * ff);
  }
  assert.equal(t.Wy.length, d * 2);
  const p = PL.decodeWeights(POLICY);
  assert.equal(p.W1.length, PL.FACTS * p.b1.length);
  assert.equal(p.b3.length, PL.MOVES.length);
  for (const w of [...Object.values(t), ...Object.values(p)]) {
    assert.ok(w.every(Number.isFinite));
    assert.ok(w.some((v) => v !== 0));
  }
  assert.throws(() => PL.decodeWeights({ ...POLICY, shapes: POLICY.shapes.slice(1) }), /size/);
});

test('attention network: the order of the trials does not change the prediction; the number of questions neither', () => {
  const net = PL.createTransformer(TRANSFORMER);
  const dims = [{ count: 100 }, { count: 40 }, { count: 3, categorical: true }];
  const rnd = mulberry32(4);
  const point = () => dims.map((d) => Math.floor(rnd() * d.count));
  const points = Array.from({ length: 30 }, point);
  const ys = points.map(([a, b]) => 2 * bump((a - 60) / 20) - b / 40);
  const questions = Array.from({ length: 70 }, point);
  const one = net.context(points, ys, dims)(questions);
  const order = points.map((_, i) => i).sort((a, b) => ((a * 7) % 30) - ((b * 7) % 30));
  const two = net.context(order.map((i) => points[i]), order.map((i) => ys[i]), dims)(questions);
  questions.forEach((q, i) => {
    assert.ok(Math.abs(one.mean[i] - two.mean[i]) < 1e-9 && Math.abs(one.std[i] - two.std[i]) < 1e-9);
    assert.ok(one.std[i] > 0);
  });
  const alone = net.context(points, ys, dims)([questions[66]]);
  assert.ok(Math.abs(alone.mean[0] - one.mean[66]) < 1e-9);
});

test('attention network: has learned to follow the scores and to be less sure far away from the tested points', () => {
  const net = PL.createTransformer(TRANSFORMER);
  const dims = [{ count: 101 }];
  const at = [0, 6, 12, 18, 24, 30, 36, 42, 48];
  const f = (k) => 3 * bump((k - 30) / 12) - 1.5;
  const { mean, std } = net.context(at.map((k) => [k]), at.map(f), dims)([[27], [3], [45], [33], [95]]);
  [27, 3, 45, 33].forEach((k, i) => assert.ok(Math.abs(mean[i] - f(k)) < 0.4, `at ${k}: ${mean[i]} vs ${f(k)}`));
  assert.ok(std[4] > 2 * std[0], `${std[4]} vs ${std[0]}`);
});

test('policy: probabilities that depend on the state of the run', () => {
  const policy = PL.createPolicy(PL.decodeWeights(POLICY));
  const dims = [num('a', 100), num('b', 100)];
  const facts = (n) => {
    const rnd = mulberry32(n);
    const points = Array.from({ length: n }, () => [Math.floor(rnd() * 100), Math.floor(rnd() * 100)]);
    return PL.factsOf(dims, PL.runState(dims, points, points.map(([a]) => a)), 60);
  };
  const early = policy(facts(6));
  const late = policy(facts(58));
  for (const p of [early, late]) {
    assert.equal(p.length, PL.MOVES.length);
    assert.ok(p.every((v) => v >= 0 && v <= 1) && Math.abs(p.reduce((s, v) => s + v, 0) - 1) < 1e-9);
  }
  assert.ok(early.some((v, i) => Math.abs(v - late[i]) > 0.02));
});

test('score columns: one per symbol, without `scores` just one; nulls and many symbols are fine', () => {
  const plain = [{ isScore: 1 }, { isScore: null }, { isScore: 3 }];
  assert.equal(PL.scoreColumns(plain).length, 1);
  assert.deepEqual(PL.scoreColumns(plain)[0].rows, [0, 1, 2]);
  const two = [{ isScore: 1, scores: [1, 5] }, { isScore: 2, scores: [2, null] }, { isScore: null }, { isScore: 3, scores: [3, 1] }];
  const c = PL.scoreColumns(two);
  assert.equal(c.length, 2);
  assert.ok(c.every((x) => x.ys.length === 4 && x.ys.every(Number.isFinite)));
  assert.ok(c[0].ys[3] > c[0].ys[0] && c[1].ys[3] < c[1].ys[0]);
  const many = Array.from({ length: 5 }, (_, i) => ({ isScore: i, scores: Array.from({ length: 20 }, (_, s) => i * s) }));
  assert.ok(PL.scoreColumns(many).length <= 6);
});

// ───────────── both plans, every edge case of the contract ─────────────

const CASES = {
  'one input': { dims: [num('a', 60, 2)], score: ([a]) => bump((a - 40) / 10), n: 14 },
  'an input with one value': { dims: [num('a', 1), num('b', 40)], score: ([, b]) => -b, n: 12 },
  'only inputs with one value': { dims: [num('a', 1), list('c', ['x'])], score: () => 1, n: 3 },
  'all scores null': { dims: [num('a', 30), num('b', 30)], score: () => null, n: 16 },
  'a single score, the rest null': { dims: [num('a', 30), num('b', 30)], score: (_, i) => (i === 3 ? 1 : null), n: 14 },
  'all scores equal': { dims: [num('a', 30), num('b', 30)], score: () => 5, n: 14 },
  'all scores zero': { dims: [num('a', 30), num('b', 30)], score: () => 0, n: 14 },
  'huge scores': { dims: [num('a', 30), num('b', 30)], score: ([a, b]) => (a - b) * 1e307, n: 14 },
  'large negative scores': { dims: [num('a', 30), num('b', 30)], score: ([a, b]) => -1e12 - a * 1e9 - b, n: 14 },
  'more than 5000 steps': { dims: [num('a', 20001, 0, 0.01), num('b', 8000)], score: ([a, b]) => bump((a - 9000) / 3000) - b / 8000, n: 14 },
  'bool and options': { dims: [num('a', 40), list('on', [false, true]), list('ma', ['x', 'y', 'z'])], score: ([a, on, m]) => bump((a - 20) / 8) + on * 0.3 + (m === 1 ? 0.5 : 0), n: 24 },
  'only options': { dims: [list('on', [false, true]), list('ma', ['x', 'y', 'z'])], score: ([on, m]) => on + m, n: 10 },
  'four inputs': { dims: [num('a', 100), num('b', 50), num('c', 30), num('d', 20)], score: (p) => -p.reduce((s, k) => s + k, 0), n: 18 },
  'one trial left': { dims: [num('a', 100), num('b', 50)], score: () => 1, n: 1, before: [[[5, 5], 1], [[50, 20], 2], [[70, 40], 0]] },
  'space smaller than the budget': { dims: [num('a', 4), num('b', 3)], score: ([a, b]) => a - b, n: 30 },
  'scores per symbol, some null': { dims: [num('a', 50), num('b', 50)], score: ([a, b], i) => (i % 5 === 4 ? null : { isScore: a - b, scores: [a, i % 3 ? -b : null, 1] }), n: 16 },
};

for (const [name, plan] of Object.entries(PLANS)) {
  test(`${name}: edge cases give untested points inside the range, and the whole space when the budget allows it`, () => {
    for (const [what, c] of Object.entries(CASES)) {
      const out = drive(plan, c.dims, c.score, c.n, { before: c.before || [] });
      const total = c.dims.reduce((p, d) => p * d.count, 1);
      assert.equal(out.length, Math.min(c.n, total), what);
    }
  });

  test(`${name}: same seed, same order; another seed, another order`, () => {
    const dims = [num('a', 80), num('b', 60), list('m', ['x', 'y'])];
    const score = ([a, b, m]) => bump((a - 50) / 15) * bump((b - 20) / 15) + m * 0.1;
    const run = (seed) => JSON.stringify(drive(plan, dims, score, 18, { seed }));
    assert.equal(run(3), run(3));
    assert.notEqual(run(3), run(4));
  });

  test(`${name}: uses trials of other methods (after 25 foreign trials no new even spread, next to the good area)`, () => {
    const dims = [num('a', 100), num('b', 100)];
    const f = ([a, b]) => bump((a - 70) / 18) * bump((b - 30) / 18);
    const rnd = mulberry32(8);
    const before = Array.from({ length: 25 }, () => [Math.floor(rnd() * 100), Math.floor(rnd() * 100)]).map((p) => [p, f(p)]);
    const out = drive(plan, dims, f, 12, { before });
    assert.ok(Math.max(...out.map(f)) > 0.85, `best ${Math.max(...out.map(f))}`);
  });

  test(`${name}: beats random search on a smooth surface at 40 trials (mean of 20 seeds)`, () => {
    const dims = [num('a', 120), num('b', 60)];
    let plus = 0;
    let random = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const r = mulberry32(seed * 977);
      const a = 15 + r() * 90;
      const b = 8 + r() * 44;
      const f = (p) => bump((p[0] - a) / 14) * bump((p[1] - b) / 9);
      plus += Math.max(...drive((c) => plan(c, name === 'transformer' ? { pool: 150 } : {}), dims, (p) => f(p) + 0.03 * gaussian(r), 40, { seed }).map(f)) / 20;
      random += Math.max(...Array.from({ length: 40 }, () => f([Math.floor(r() * 120), Math.floor(r() * 60)]))) / 20;
    }
    assert.ok(plus > random + 0.03, `${plus} vs random ${random}`);
  });
}

test('one proposal with 80 trials, 4 inputs and 3 symbols takes far less than a chart recalculation', () => {
  const dims = [num('a', 200), num('b', 200), num('c', 200), num('d', 200)];
  const rnd = mulberry32(2);
  const before = Array.from({ length: 80 }, () => {
    const p = dims.map(() => Math.floor(rnd() * 200));
    return [p, { isScore: -p[0], scores: [-p[0], p[1], -p[2]] }];
  });
  for (const plan of Object.values(PLANS)) {
    const h = harness(plan, dims, { before, remaining: 10 });
    h.next();
    const t = performance.now();
    assert.ok(h.next());
    assert.ok(performance.now() - t < 1500); // generous: the machine may be busy
  }
});
