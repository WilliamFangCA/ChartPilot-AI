// Model-based search plans: GRU ('rnn'), Gaussian process ('bayes'), boosted trees ('gbdt') (src/lib/tune/plans-model.js).
// Run: node --test tests/ext/tune-plans-model.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const PM = await import('../../src/lib/tune/plans-model.js');
const { mulberry32, latinHypercube } = await import('../../src/lib/tune/search.js');
const { gaussian } = await import('../../src/lib/tune/surrogate.js');

const PLANS = { rnn: PM.rnnPlan, bayes: PM.bayesPlan, gbdt: PM.gbdtPlan };

// ───────────── the interface that search.js offers a plan (spaceOf / createSampler), rebuilt here so the plans run without it ─────────────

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
  const record = (p, isScore) => {
    seen.add(p.join());
    log.push({ values: Object.fromEntries(dims.map((d, i) => [d.name, d.at(p[i])])), isScore });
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

// ───────────── the models ─────────────

test('GRU: backpropagation through time equals numeric gradients (error below 1e-6)', () => {
  for (const [inputs, hidden, steps, seed] of [[5, 4, 4, 3], [2, 8, 12, 4], [3, 4, 1, 5]]) {
    const rnd = mulberry32(seed);
    const net = PM.createGru(inputs, hidden, rnd);
    const x = Float64Array.from({ length: inputs * steps }, () => rnd() * 2 - 1);
    const loss = () => 0.5 * (net.forward(x) - 0.3) ** 2;
    const grad = new Float64Array(net.size);
    net.backward(net.forward(x) - 0.3, grad);
    let worst = 0;
    let largest = 0;
    for (let i = 0; i < net.size; i++) {
      const w = net.w[i];
      net.w[i] = w + 1e-5;
      const up = loss();
      net.w[i] = w - 1e-5;
      const down = loss();
      net.w[i] = w;
      worst = Math.max(worst, Math.abs(grad[i] - (up - down) / 2e-5));
      largest = Math.max(largest, Math.abs(grad[i]));
    }
    assert.ok(worst < 1e-6, `worst error ${worst}`);
    assert.ok(largest > 1e-3, 'the gradient is not simply zero');
  }
});

test('GRU: a longer sequence after a shorter one gives the same output as a fresh network', () => {
  const a = PM.createGru(2, 4, mulberry32(1));
  const b = PM.createGru(2, 4, mulberry32(1));
  const long = Float64Array.from({ length: 16 }, (_, i) => Math.sin(i));
  assert.ok(Number.isFinite(a.forward(long.slice(0, 4))));
  assert.equal(a.forward(long), b.forward(long));
});

test('Gaussian process: goes through known points with almost no variance, unsure far away', () => {
  const xs = [[0.05, 0], [0.3, 1], [0.5, 0], [0.7, 1], [0.95, 0]];
  const ys = [-1, 0.4, 1.2, 0.1, -0.7];
  const gp = PM.fitGp(xs, ys, { scales: [0.25, 1], noise: 1e-8, categorical: [false, true] });
  xs.forEach((x, i) => {
    const { mean, std } = gp.predict(x);
    assert.ok(Math.abs(mean - ys[i]) < 1e-5, `mean ${mean} at ${x}`);
    assert.ok(std * std < 1e-6, `variance ${std * std} at ${x}`);
  });
  const far = gp.predict([3, 0]);
  assert.ok(far.std > 0.5 && Math.abs(far.mean) < 0.05);
  // categorical: only equal or different counts, not how far apart the indexes are
  const cat = PM.fitGp([[0], [3]], [1, -1], { scales: [1], noise: 1e-6, categorical: [true] });
  assert.ok(Math.abs(cat.predict([1]).mean - cat.predict([7]).mean) < 1e-12);
});

test('Gaussian process: the same point twice with different scores is no problem', () => {
  const gp = PM.fitGp([[0.5], [0.5], [0.1]], [1, 0, -1], { scales: [0.3], noise: 0 });
  assert.ok(Number.isFinite(gp.fitness) && Number.isFinite(gp.predict([0.4]).mean));
});

test('Expected Improvement matches numeric integration and keeps its order in the far tail', () => {
  for (const [mean, std, best] of [[0, 1, 0], [0.5, 0.3, 1], [2, 0.5, 1], [-1, 0.6, 1]]) {
    let sum = 0;
    const h = 1e-3;
    for (let z = -9; z < 9; z += h) sum += Math.max(0, mean + std * z - best) * Math.exp(-0.5 * z * z) * h;
    const want = Math.log(sum / Math.sqrt(2 * Math.PI));
    assert.ok(Math.abs(PM.logImprovement(mean, std, best) - want) < 0.01, `${mean} ${std}: ${PM.logImprovement(mean, std, best)} vs ${want}`);
  }
  let last = Infinity;
  for (let m = 1; m > -60; m -= 0.25) {
    const v = PM.logImprovement(m, 1, 0);
    assert.ok(v < last, `order at mean ${m}`);
    last = v;
  }
});

test('boosted trees fit a step function; constant targets stay constant', () => {
  const xs = Array.from({ length: 40 }, (_, i) => [i / 39, (i * 7) % 5]);
  const ys = xs.map(([a]) => (a < 0.4 ? -1 : a < 0.7 ? 2 : 0.5));
  const f = PM.fitBoost(xs, ys, mulberry32(2), { trees: 120 });
  xs.forEach((x, i) => assert.ok(Math.abs(f(x) - ys[i]) < 0.15, `x ${x[0]}: ${f(x)} vs ${ys[i]}`));
  assert.equal(PM.fitBoost(xs, xs.map(() => 0), mulberry32(2))([0.3, 1]), 0);
});

// ───────────── every plan, every edge case of the contract ─────────────

const CASES = {
  'one input': { dims: [num('a', 60, 2)], score: ([a]) => bump((a - 40) / 10), n: 14 },
  'an input with one value': { dims: [num('a', 1), num('b', 40)], score: ([, b]) => -b, n: 12 },
  'only inputs with one value': { dims: [num('a', 1), list('c', ['x'])], score: () => 1, n: 3 },
  'all scores null': { dims: [num('a', 30), num('b', 30)], score: () => null, n: 16 },
  'a single score, the rest null': { dims: [num('a', 30), num('b', 30)], score: (_, i) => (i === 3 ? 1 : null), n: 14 },
  'all scores equal': { dims: [num('a', 30), num('b', 30)], score: () => 5, n: 14 },
  'huge scores': { dims: [num('a', 30), num('b', 30)], score: ([a, b]) => (a - b) * 1e307, n: 14 },
  'large negative scores': { dims: [num('a', 30), num('b', 30)], score: ([a, b]) => -1e12 - a * 1e9 - b, n: 14 },
  'more than 5000 steps': { dims: [num('a', 20001, 0, 0.01), num('b', 8000)], score: ([a, b]) => bump((a - 9000) / 3000) - b / 8000, n: 14 },
  'bool and options': { dims: [list('u', [false, true]), list('m', ['ema', 'sma', 'wma', 'rma']), num('a', 50)], score: ([u, m, a]) => u + (m === 2) + a / 50, n: 16 },
  'only bool and options': { dims: [list('u', [false, true]), list('m', ['ema', 'sma', 'wma'])], score: ([u, m]) => u - m, n: 9 },
  'a long option list': { dims: [list('m', Array.from({ length: 40 }, (_, i) => `o${i}`)), num('a', 9)], score: ([m, a]) => (m === 21) + a, n: 14 },
};

for (const [method, factory] of Object.entries(PLANS)) {
  for (const [name, c] of Object.entries(CASES)) {
    test(`${method}: ${name}`, () => {
      const want = Math.min(c.n, c.dims.reduce((p, d) => p * d.count, 1));
      assert.equal(drive(factory, c.dims, c.score, c.n).length, want);
    });
  }

  test(`${method}: a space smaller than the budget is tried completely, then null`, () => {
    const dims = [num('a', 5), list('u', [false, true])];
    assert.equal(drive(factory, dims, ([a, u]) => a - u, 30).length, 10);
  });

  test(`${method}: remaining = 1, with and without earlier trials`, () => {
    const dims = [num('a', 50), num('b', 50)];
    assert.equal(drive(factory, dims, () => 1, 1).length, 1);
    const before = Array.from({ length: 12 }, (_, i) => [[i * 4, (i * 17) % 50], i]);
    assert.equal(drive(factory, dims, () => 1, 1, { before }).length, 1);
  });

  test(`${method}: same seed, same order; another seed, another order`, () => {
    const dims = [num('a', 100), num('b', 100), list('u', [false, true])];
    const f = ([a, b, u]) => bump((a - 30) / 20) * bump((b - 60) / 20) + u * 0.1;
    const runs = [5, 5, 6].map((seed) => drive(factory, dims, f, 14, { seed }).join('|'));
    assert.equal(runs[0], runs[1]);
    assert.notEqual(runs[0], runs[2]);
  });

  test(`${method}: learns from trials that other methods made`, () => {
    // 24 trials from elsewhere show the peak near 70; the first own proposal must already use them
    const dims = [num('a', 101)];
    const before = Array.from({ length: 24 }, (_, i) => [[i * 4], bump((i * 4 - 70) / 12)]);
    const [p] = drive(factory, dims, () => 0, 1, { before, remaining: 20 });
    assert.ok(Math.abs(p[0] - 70) <= 12, `proposed ${p[0]}`);
  });

  test(`${method}: better than random search on a smooth surface`, () => {
    const dims = [num('a', 100), num('b', 100)];
    const f = ([a, b]) => bump((a - 72) / 18) * bump((b - 25) / 18);
    let model = 0;
    let random = 0;
    for (let seed = 1; seed <= 5; seed++) {
      model += Math.max(...drive(factory, dims, f, 22, { seed }).map(f)) / 5;
      random += Math.max(...drive(({ sampler }) => () => sampler.scan(), dims, f, 22, { seed }).map(f)) / 5;
    }
    assert.ok(model > random + 0.05 && model > 0.9, `model ${model.toFixed(3)}, random ${random.toFixed(3)}`);
  });
}
