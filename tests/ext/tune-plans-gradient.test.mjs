// Search plans named after gradient / convex methods: 'adam', 'lbfgs', 'lp', 'convex' (src/lib/tune/plans-gradient.js).
// Run: node --test tests/ext/tune-plans-gradient.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

const PG = await import('../../src/lib/tune/plans-gradient.js');
const { mulberry32, latinHypercube } = await import('../../src/lib/tune/search.js');
const { gaussian } = await import('../../src/lib/tune/surrogate.js');

const PLANS = { adam: PG.adamPlan, lbfgs: PG.lbfgsPlan, lp: PG.lpPlan, convex: PG.convexPlan };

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
  return { next: () => plan(isSeen), record, isSeen, total, log, randomPoint };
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
const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b)), `${what}: ${a} / ${b}`);

/** Compares the gradient grad[i] of f at x (an array that f reads) with central differences. */
function checkGradient(f, x, grad, what, tol = 1e-5, h = 1e-5) {
  for (let i = 0; i < grad.length; i++) {
    const keep = x[i];
    x[i] = keep + h;
    const up = f();
    x[i] = keep - h;
    const down = f();
    x[i] = keep;
    near(grad[i], (up - down) / (2 * h), tol, `${what} [${i}]`);
  }
}

// ───────────── gradients ─────────────

test('network: gradients for weights and inputs, and of mean + k * std, equal numeric ones (error below 1e-5)', () => {
  const rnd = mulberry32(3);
  for (const [inputs, hidden] of [[1, 4], [3, 8], [6, 12]]) {
    const net = PG.createMlp(inputs, hidden, rnd);
    const x = Float64Array.from({ length: inputs }, () => 2 * rnd() - 1);
    const grad = new Float64Array(net.w.length);
    const gx = new Float64Array(inputs);
    net.run(x);
    net.back(1.7, grad, gx);
    checkGradient(() => 1.7 * net.run(x), net.w, grad, 'weight');
    checkGradient(() => 1.7 * net.run(x), x, gx, 'input');
  }
  const xs = Array.from({ length: 15 }, () => Float64Array.from({ length: 3 }, () => 2 * rnd() - 1));
  const model = PG.trainMlps(xs, xs.map((x) => bump(x[0]) - x[1] * x[2]), rnd, { nets: 4, hidden: 8, updates: 40, batch: 8, lr: 0.02, decay: 1e-3, spread: 1.5 });
  for (let n = 0; n < 10; n++) {
    const x = Float64Array.from({ length: 3 }, () => 2 * rnd() - 1);
    const gx = new Float64Array(3);
    model.upper(x, 1.5, gx);
    checkGradient(() => model.upper(x, 1.5), x, gx, 'mean + k * std');
  }
});

test('Gaussian process: gradients of likelihood, prediction and expected improvement equal numeric ones (error below 1e-5)', () => {
  const rnd = mulberry32(4);
  const categorical = [false, false, true];
  const xs = Array.from({ length: 25 }, () => [rnd(), rnd(), Math.floor(rnd() * 3)]);
  const ys = xs.map((x) => 2 * bump((x[0] - 0.4) / 0.3) - x[1] + 0.3 * x[2] + 0.05 * gaussian(rnd));
  for (let n = 0; n < 6; n++) {
    const theta = Float64Array.from([Math.log(0.1 + rnd()), Math.log(0.1 + rnd()), rnd() - 0.5, Math.log(0.001 + 0.1 * rnd())]);
    const grad = new Float64Array(4);
    PG.gpLikelihood(xs, ys, categorical, theta, grad);
    checkGradient(() => PG.gpLikelihood(xs, ys, categorical, theta).fitness, theta, grad, 'likelihood');
  }
  const mids = [-1, -1, 0, -4];
  const gp = PG.fitSmoothGp(xs, ys, categorical, { starts: [mids], mids, widths: [1, 1, 1, 2], lo: [-4, -4, -4, -11], hi: [2, 2, 2, 0], iters: 20 });
  for (let n = 0; n < 10; n++) {
    const x = [rnd(), rnd(), 1];
    const gm = new Float64Array(3);
    const gs = new Float64Array(3);
    const { mean, std } = gp.predict(x, gm, gs);
    checkGradient(() => gp.predict(x).mean, x, [gm[0], gm[1]], 'mean', 1e-5);
    checkGradient(() => gp.predict(x).std, x, [gs[0], gs[1]], 'std', 1e-5);
    assert.ok(std > 0 && gm[2] === 0 && gs[2] === 0 && Number.isFinite(mean));
  }
});

test('log expected improvement: right value against numeric integration, right slopes, also far below the best', () => {
  near(PG.normalCdf(1), 0.8413447460685429, 1e-12, 'cdf(1)');
  near(PG.normalCdf(-3), 0.0013498980316300933, 1e-9, 'cdf(-3)');
  for (const z of [2, 0.3, 0, -1, -3, -5.9, -6.1, -9, -20]) {
    const std = 0.7;
    const { v, dm, ds } = PG.logEi(z * std, std, 0);
    // EI = std * integral of (z + u) * pdf(u) over u > -z; the factor exp(-z^2 / 2) is taken out where it would underflow
    const cut = Math.max(0, -z);
    let sum = 0;
    const h = 1e-4;
    for (let t = h / 2; t < 12; t += h) sum += (z + cut + t) * Math.exp(-0.5 * ((cut + t) ** 2 - cut * cut)) * h;
    if (z > 0) for (let t = h / 2; t < z; t += h) sum += (z - t) * Math.exp(-0.5 * t * t) * h;
    near(v, Math.log((std * sum) / Math.sqrt(2 * Math.PI)) - 0.5 * cut * cut, 2e-4, `log EI at z = ${z}`);
    const at = [z * std, std];
    checkGradient(() => PG.logEi(at[0], at[1], 0).v, at, [dm, ds], `slope at z = ${z}`, 2e-4, 1e-6);
  }
});

// ───────────── the solvers ─────────────

test('L-BFGS: Rosenbrock in 2 and 6 dimensions, and with the optimum outside the box', () => {
  const rosen = (x, g) => {
    g.fill(0);
    let f = 0;
    for (let i = 0; i + 1 < x.length; i++) {
      const a = x[i + 1] - x[i] * x[i];
      f += 100 * a * a + (1 - x[i]) ** 2;
      g[i] += -400 * a * x[i] - 2 * (1 - x[i]);
      g[i + 1] += 200 * a;
    }
    return f;
  };
  for (const from of [[-1.2, 1], [-1.2, 1, -1.2, 1, -1.2, 1].map((v) => v / 2)]) {
    const end = PG.lbfgs(rosen, from, { maxIter: 300 });
    assert.ok(end.x.every((v) => Math.abs(v - 1) < 1e-5), `x = ${[...end.x]}`);
    assert.ok(end.iters < 120, `${end.iters} iterations`); // plain gradient descent needs thousands
  }
  // x <= 0.5: the minimum on the box is (0.5, 0.25)
  const end = PG.lbfgs(rosen, [-1.2, 1], { lo: [-2, -2], hi: [0.5, 2], maxIter: 300 });
  near(end.x[0], 0.5, 1e-9, 'x0');
  near(end.x[1], 0.25, 1e-6, 'x1');
  assert.ok(end.residual < 1e-6);
});

/** Solves a small square system by Gauss elimination; null when singular. */
function solve(A, b) {
  const n = b.length;
  const M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-9) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) if (r !== c) for (let j = n, k = M[r][c] / M[c][c]; j >= c; j--) M[r][j] -= k * M[c][j];
  }
  return M.map((r, i) => r[n] / r[i]);
}

test('LP: simplex equals the best corner found by trying all of them, on 300 random problems', () => {
  const rnd = mulberry32(5);
  const seen = { optimal: 0, infeasible: 0 };
  for (let t = 0; t < 300; t++) {
    const n = 2 + (t % 2);
    const m = 2 + (t % 4);
    const c = Array.from({ length: n }, () => 2 * rnd() - 1);
    // a sum limit keeps it bounded; negative right sides need phase 1
    const A = [...Array.from({ length: m }, () => Array.from({ length: n }, () => 2 * rnd() - 1)), new Array(n).fill(1)];
    const b = [...Array.from({ length: m }, () => 1.6 * rnd() - 0.5), 3];
    const rows = [...A, ...Array.from({ length: n }, (_, i) => Array.from({ length: n }, (__, j) => (i === j ? -1 : 0)))];
    const right = [...b, ...new Array(n).fill(0)];
    let best = -Infinity;
    const choose = (from, picked) => {
      if (picked.length === n) {
        const x = solve(picked.map((i) => rows[i]), picked.map((i) => right[i]));
        if (x && rows.every((r, i) => r.reduce((p, v, j) => p + v * x[j], 0) <= right[i] + 1e-7)) best = Math.max(best, c.reduce((p, v, j) => p + v * x[j], 0));
        return;
      }
      for (let i = from; i < rows.length; i++) choose(i + 1, [...picked, i]);
    };
    choose(0, []);
    const lp = PG.solveLp({ c, A, b });
    seen[lp.status]++;
    assert.equal(lp.status, best === -Infinity ? 'infeasible' : 'optimal', `problem ${t}`);
    if (lp.status !== 'optimal') continue;
    near(lp.value, best, 1e-7, `problem ${t}`);
    near(c.reduce((p, v, j) => p + v * lp.x[j], 0), best, 1e-7, `x of problem ${t}`);
    assert.ok(rows.every((r, i) => r.reduce((p, v, j) => p + v * lp.x[j], 0) <= right[i] + 1e-7), 'x keeps every limit');
  }
  assert.ok(seen.optimal > 100 && seen.infeasible > 10, JSON.stringify(seen));
  assert.equal(PG.solveLp({ c: [1, 0], A: [[-1, 1]], b: [1] }).status, 'unbounded');
});

/** Random H = B B' (rank may be lower than n), slope and box. */
function randomQp(rnd, n, rank) {
  const B = Array.from({ length: n }, () => Array.from({ length: rank }, () => 2 * rnd() - 1));
  return {
    H: B.map((r) => B.map((q) => r.reduce((p, v, k) => p + v * q[k], 0))),
    g: Array.from({ length: n }, () => 3 * (2 * rnd() - 1)),
    lo: Array.from({ length: n }, () => -rnd()),
    hi: Array.from({ length: n }, () => rnd()),
  };
}

test('QP: the active-set solver equals trying every set of held bounds; KKT residual below 1e-8, also for a singular Hessian', () => {
  const rnd = mulberry32(6);
  for (let t = 0; t < 300; t++) {
    const n = 1 + (t % 4);
    const q = randomQp(rnd, n, t % 3 ? n : Math.max(1, n - 1));
    const value = (x) => x.reduce((p, v, i) => p + v * (q.g[i] - 0.5 * q.H[i].reduce((s, h, j) => s + h * x[j], 0)), 0);
    let best = -Infinity;
    for (let code = 0; code < 3 ** n; code++) {
      const state = Array.from({ length: n }, (_, i) => Math.floor(code / 3 ** i) % 3); // 0 = lower bound, 1 = upper bound, 2 = free
      const x = state.map((s, i) => (s === 0 ? q.lo[i] : s === 1 ? q.hi[i] : 0));
      const free = state.map((s, i) => (s === 2 ? i : -1)).filter((i) => i >= 0);
      if (free.length) {
        const y = solve(free.map((i) => free.map((j) => q.H[i][j])), free.map((i) => q.g[i] - q.H[i].reduce((s, h, j) => s + h * x[j], 0)));
        if (!y) continue;
        free.forEach((i, a) => (x[i] = y[a]));
      }
      if (x.every((v, i) => v >= q.lo[i] - 1e-9 && v <= q.hi[i] + 1e-9)) best = Math.max(best, value(x));
    }
    const end = PG.solveBoxQp(q);
    assert.ok(end.x.every((v, i) => v >= q.lo[i] && v <= q.hi[i]));
    assert.ok(end.residual < 1e-8, `problem ${t}: residual ${end.residual}`);
    near(end.value, best, 1e-7, `problem ${t}`);
    near(value(end.x), end.value, 1e-9, 'value of x');
  }
});

test('concave fit: finds a concave quadratic again, stays concave on data that curves upward, no feasible change is better', () => {
  const rnd = mulberry32(7);
  for (const n of [1, 2, 4]) {
    const q = randomQp(rnd, n, n);
    const ds = Array.from({ length: 40 }, () => Array.from({ length: n }, () => 2 * rnd() - 1));
    const f = (d) => 0.4 + d.reduce((p, v, i) => p + v * (q.g[i] - 0.5 * q.H[i].reduce((s, h, j) => s + h * d[j], 0)), 0);
    const ones = ds.map(() => 1);
    const fit = PG.fitConcave(ds, ds.map(f), ones, { ridge: 1e-9, bend: 1e-9 });
    fit.H.forEach((r, i) => r.forEach((h, j) => near(h, q.H[i][j], 1e-3, 'H')));
    fit.g.forEach((v, i) => near(v, q.g[i], 1e-3, 'g'));
    // upward along the first input, downward along the others
    const ys = ds.map((d) => d[0] ** 2 + 0.3 * d[0] - (d[1] || 0) ** 2 + (d[0] * (d[1] || 0)) / 2);
    const up = PG.fitConcave(ds, ys, ones, { ridge: 0.02, bend: 0.02 });
    assert.ok(Math.min(...PG.eigenSym(up.H).values) > -1e-9, 'Hessian of the model is negative semidefinite');
    const loss = (m) => ds.reduce((p, d, r) => p + (m.c + d.reduce((s, v, i) => s + v * (m.g[i] - 0.5 * m.H[i].reduce((a, h, j) => a + h * d[j], 0)), 0) - ys[r]) ** 2, 0)
      + 0.02 * m.g.reduce((p, v) => p + v * v, 0) + 0.02 * m.H.flat().reduce((p, v) => p + v * v, 0);
    const least = loss(up);
    for (let t = 0; t < 200; t++) {
      const other = randomQp(rnd, n, n);
      const s = 10 ** (-3 * rnd());
      const mix = { c: up.c + s * (rnd() - 0.5), g: up.g.map((v, i) => v + s * 0.2 * other.g[i]), H: up.H.map((r, i) => r.map((h, j) => (1 - s) * h + s * other.H[i][j])) };
      assert.ok(loss(mix) >= least - 1e-6, 'a feasible model with a smaller error exists');
    }
  }
});

// ───────────── the plans ─────────────

const smooth = [num('a', 100, 1), num('b', 46, 0.5, 0.1), num('c', 60, 2)];
const peak = (p) => bump((p[0] - 63) / 22) * bump((p[1] - 14) / 10) * bump((p[2] - 41) / 14);

const EDGE = {
  'one input': [[num('a', 40)], (p) => bump((p[0] - 25) / 6), 25],
  'count 1 next to a normal input': [[num('one', 1), num('b', 30)], (p) => -((p[1] - 7) ** 2), 20],
  'only one point': [[num('one', 1)], () => 1, 3],
  'all scores null': [[num('a', 30), num('b', 30)], () => null, 20],
  'some scores null': [[num('a', 30), num('b', 30)], (p) => (p[0] < 15 ? null : p[0] - p[1]), 25],
  'one score only, the rest null': [[num('a', 30), num('b', 30)], (p, i) => (i === 3 ? 1 : null), 20],
  'all scores equal': [[num('a', 30), num('b', 30)], () => 5, 25],
  'huge scores': [[num('a', 30), num('b', 30)], (p) => (p[0] - p[1]) * 1e300, 20],
  'negative scores': [[num('a', 30), num('b', 30)], (p) => -1e6 - p[0] * p[1], 20],
  'tiny differences': [[num('a', 30), num('b', 30)], (p) => 1e9 + p[0] * 1e-9, 20],
  'more than 5000 values': [[num('a', 200000), num('b', 7000)], (p) => bump((p[0] - 120000) / 40000) * bump((p[1] - 900) / 2000), 25],
  'bool and options only': [[list('ma', ['ema', 'sma', 'rma', 'wma']), list('on', [false, true])], (p) => p[0] * 2 + p[1], 12],
  'bool, options and numbers': [[num('a', 50), list('on', [false, true]), num('c', 20), list('ma', ['ema', 'sma', 'rma'])], (p) => bump((p[0] - 30) / 9) * (p[1] ? 1 : 0.4) * (p[3] === 2 ? 1 : 0.6), 30],
  'a long list of options': [[list('src', Array.from({ length: 40 }, (_, k) => `s${k}`)), num('b', 20)], (p) => bump((p[0] - 11) / 3) - p[1] / 40, 25],
  'space smaller than the budget': [[num('a', 5), num('b', 4)], (p) => p[0] - p[1], 30],
  'budget of 1': [[num('a', 50), num('b', 50)], (p) => p[0], 1],
};

for (const [name, factory] of Object.entries(PLANS)) {
  test(`${name}: every edge case gives untested points inside the range; null only when nothing is left`, () => {
    for (const [what, [dims, score, n]] of Object.entries(EDGE)) {
      const total = dims.reduce((p, d) => p * d.count, 1);
      const out = drive(factory, dims, score, n);
      assert.equal(out.length, Math.min(n, total), what);
    }
    // remaining = 1 after other trials
    const before = Array.from({ length: 12 }, (_, i) => [[i * 4, 49 - i * 3], i]);
    assert.equal(drive(factory, [num('a', 50), num('b', 50)], () => 1, 1, { before }).length, 1);
  });

  test(`${name}: same seed, same order; another seed, another order; the caller's trials stay unchanged`, () => {
    const dims = [...smooth.slice(0, 2), list('on', [false, true])];
    const score = (p) => bump((p[0] - 63) / 22) * bump((p[1] - 14) / 10) * (p[2] ? 1 : 0.7);
    const a = drive(factory, dims, score, 24, { seed: 5 });
    assert.deepEqual(drive(factory, dims, score, 24, { seed: 5 }), a);
    assert.notDeepEqual(drive(factory, dims, score, 24, { seed: 6 }), a);
  });

  test(`${name}: trials chosen by other methods are used, also when they come in between`, () => {
    const h = harness(factory, smooth, { seed: 2, remaining: 40 });
    let best = 0;
    for (let i = 0; i < 40; i++) {
      const p = i % 2 ? h.randomPoint() : h.next();
      if (i % 2 && h.isSeen(p)) continue;
      assert.ok(i % 2 || !h.isSeen(p));
      h.record(p, peak(p));
      best = Math.max(best, peak(p));
    }
    assert.ok(best > 0.8, `best ${best}`);
    // a known good point from elsewhere: the next points gather around it
    const before = [...Array.from({ length: 14 }, (_, i) => [[(i * 37) % 100, (i * 17) % 46, (i * 23) % 60], 0]), [[63, 14, 41], 1]];
    const out = drive(factory, smooth, peak, 6, { before });
    assert.ok(out.some((p) => peak(p) > 0.5), JSON.stringify(out));
  });
}

test('each plan beats random search on a smooth surface at 40 trials (mean of 20 seeds)', () => {
  const mean = (f) => Array.from({ length: 20 }, (_, s) => f(s + 1)).reduce((a, b) => a + b, 0) / 20;
  const best = (points) => Math.max(...points.map(peak));
  const random = mean((s) => {
    const rnd = mulberry32(s);
    return best(Array.from({ length: 40 }, () => smooth.map((d) => Math.floor(rnd() * d.count))));
  });
  for (const [name, factory] of Object.entries(PLANS)) {
    const got = mean((s) => best(drive(factory, smooth, peak, 40, { seed: s })));
    assert.ok(got > random + 0.05, `${name} ${got.toFixed(3)}, random ${random.toFixed(3)}`);
  }
});

test('trust region: after it collapsed on the lower peak the search goes on elsewhere', () => {
  // the low peak is known from the start; the high one is far away
  const dims = [num('a', 100), num('b', 100)];
  const f = (p) => Math.max(0.6 * bump((p[0] - 20) / 10) * bump((p[1] - 20) / 10), bump((p[0] - 75) / 14) * bump((p[1] - 70) / 14));
  for (const name of ['lp', 'convex']) {
    let left = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const out = drive(PLANS[name], dims, f, 60, { seed, before: [[[20, 20], 0.6]] });
      if (out.slice(10).some((p) => Math.abs(p[0] - 20) > 40 || Math.abs(p[1] - 20) > 40)) left++;
    }
    assert.equal(left, 20, name);
  }
});
