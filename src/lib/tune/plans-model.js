/**
 * Pine auto-tune: model-based search plans, written by hand (pure, no dependencies, node-testable).
 *
 *   rnnPlan   - ensemble of small GRU networks, proposal = highest mean + k * std
 *   bayesPlan - Gaussian process (Matern 5/2), proposal = highest Expected Improvement
 *   gbdtPlan  - ensembles of gradient-boosted regression trees, proposal = highest mean + k * std (+ a distance term)
 *
 * Every plan has the interface of cnnPlan in search.js: xxxPlan({ rnd, dims, sampler, remaining, trials }) -> (isSeen) -> point | null.
 * A point is an array of indexes into dims. The state is read from trials() at every call, so other methods may add trials in
 * between. All randomness comes from rnd: same seed, same proposals. The second argument (opts) overrides the settings below.
 */
import { gaussian, standardize } from './surrogate.js';

const fin = (v) => typeof v === 'number' && Number.isFinite(v);

// ───────────────────────── shared by the three plans ─────────────────────────

const LISTED = 2000; // a space up to this size is rated completely
const POOL = 1000; // larger: this many seeded candidates, half random, half near the best points
const CLIMBS = 3; // then walk uphill from the best few candidates
const CLIMB_ROUNDS = 6;

/** Dot product of n values of a (from i) and b (from j), four at a time. */
function dot(a, i, b, j, n) {
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let k = 0;
  for (; k + 3 < n; k += 4) {
    s0 += a[i + k] * b[j + k];
    s1 += a[i + k + 1] * b[j + k + 1];
    s2 += a[i + k + 2] * b[j + k + 2];
    s3 += a[i + k + 3] * b[j + k + 3];
  }
  for (; k < n; k++) s0 += a[i + k] * b[j + k];
  return s0 + s1 + s2 + s3;
}

/** 0..1 position of index k; the only value of a one-value input sits at 0. */
const posOf = (d, k) => (d.count > 1 ? k / (d.count - 1) : 0);

/** Recorded trials -> { points, ys (standardized, null = worst), best (scored points, best first) }. */
function dataOf(dims, seen) {
  const points = seen.map((t) => dims.map((d) => d.indexOf(t.values[d.name])));
  const raw = seen.map((t) => t.isScore);
  const big = raw.reduce((m, s) => (fin(s) ? Math.max(m, Math.abs(s)) : m), 0);
  const scores = big > 1e100 ? raw.map((s) => (fin(s) ? s / big : s)) : raw; // squares of huge scores would overflow
  const best = points
    .map((p, i) => ({ p, s: raw[i] }))
    .filter((r) => fin(r.s))
    .sort((a, b) => b.s - a.s)
    .map((r) => r.p);
  return { points, ys: standardize(scores), best };
}

/** Untested candidates: the whole space when it is small, otherwise random points and points near the best ones. */
function candidates({ dims, sampler }, best, isSeen, poolSize) {
  const out = new Map();
  const add = (p) => {
    if (!isSeen(p)) out.set(p.join(), p);
  };
  if (sampler.total <= LISTED) {
    const p = dims.map(() => 0);
    for (let n = 0; n < sampler.total; n++) {
      add(p.slice());
      for (let i = 0; i < p.length; i++) {
        p[i] = (p[i] + 1) % dims[i].count;
        if (p[i] !== 0) break;
      }
    }
    return [...out.values()];
  }
  for (let n = 0; n < poolSize; n++) {
    if (best.length && n % 2) add(sampler.nearPoint(best[(n >> 1) % Math.min(5, best.length)], n % 4 === 1 ? 0.1 : 0.03));
    else add(sampler.randomPoint());
  }
  return [...out.values()];
}

/** Points that differ from p in one input: one step, about 2 % and about 8 % of the range; every option of a short list. */
function around(dims, p) {
  const out = [];
  dims.forEach((d, i) => {
    const put = (k) => {
      if (k < 0 || k >= d.count || k === p[i]) return;
      const q = p.slice();
      q[i] = k;
      out.push(q);
    };
    if (d.categorical) for (let k = 0; k < Math.min(8, d.count); k++) put(k);
    else for (const s of new Set([1, Math.round(d.count * 0.02) || 1, Math.round(d.count * 0.08) || 1])) (put(p[i] - s), put(p[i] + s));
  });
  return out;
}

/**
 * The untested point with the highest value; null when there is none.
 * value(p, bar) may return -Infinity without finishing the calculation when p is surely not above bar.
 */
function bestCandidate(ctx, value, best, isSeen, poolSize) {
  const listed = ctx.sampler.total <= LISTED;
  const keep = listed ? 1 : CLIMBS;
  const tops = []; // best first
  for (const p of candidates(ctx, best, isSeen, poolSize)) {
    const bar = tops.length < keep ? -Infinity : tops[keep - 1].v;
    const v = value(p, bar);
    if (tops.length === keep && !(v > bar)) continue;
    let at = tops.length;
    while (at > 0 && v > tops[at - 1].v) at--;
    tops.splice(at, 0, { p, v });
    if (tops.length > keep) tops.pop();
  }
  if (!tops.length) return null;
  if (listed) return tops[0].p;
  for (const r of tops) {
    for (let round = 0; round < CLIMB_ROUNDS; round++) {
      let moved = false;
      for (const q of around(ctx.dims, r.p)) {
        if (isSeen(q)) continue;
        const v = value(q, r.v);
        if (v > r.v) {
          r.p = q;
          r.v = v;
          moved = true;
        }
      }
      if (!moved) break;
    }
  }
  return tops.reduce((x, y) => (y.v > x.v ? y : x)).p;
}

/**
 * Common course of a model plan: an even spread until `start` trials are known, then after every trial fit the model and
 * take the best candidate. fit(points, ys, best) -> value(p, bar), see bestCandidate.
 */
function modelPlan(ctx, { start, pool = POOL }, fit) {
  const { dims, sampler, remaining, trials } = ctx;
  const first = Math.max(1, Math.min(start, Math.ceil(remaining / 2)));
  const spread = sampler.spread(first);
  return (isSeen) => {
    const seen = trials();
    // 其他方法試過的點也算數；全部沒有分數時模型沒東西可學，繼續平均撒點
    if (seen.length <= first || !seen.some((t) => fin(t.isScore))) return spread();
    const { points, ys, best } = dataOf(dims, seen);
    return bestCandidate(ctx, fit(points, ys, best), best, isSeen, pool) || sampler.scan();
  };
}

const startOf = (dims) => Math.max(6, 2 * dims.length + 2);

/** Mean and spread of the member predictions -> mean + kappa * std. */
function upper(members, kappa) {
  let sum = 0;
  let sq = 0;
  for (const y of members) {
    sum += y;
    sq += y * y;
  }
  const mean = sum / members.length;
  return mean + kappa * Math.sqrt(Math.max(0, sq / members.length - mean * mean));
}

// ───────────────────────── RNN (GRU) ─────────────────────────

/**
 * Sequence for the GRU, Float64Array(bins * inputs): it walks along the range, one step per bin. At every step it reads one number
 * per tuned input: the height of a Gaussian bump at the input's value (one-hot for options).
 * The other reading, one step per input, was clearly worse on the development surfaces.
 */
export function encodeSequence(dims, point, bins) {
  const n = dims.length;
  const x = new Float64Array(bins * n);
  dims.forEach((d, c) => {
    if (d.categorical && d.count <= bins) {
      x[point[c] * n + c] = 1;
      return;
    }
    const mid = posOf(d, point[c]) * (bins - 1);
    for (let b = 0; b < bins; b++) x[b * n + c] = Math.exp(-0.5 * (b - mid) ** 2);
  });
  return x;
}

/** Four weight rows at once (rows from p, each: n weights + bias) times the vector x (from at) -> out[o .. o + 3]. */
function rows4(w, p, x, at, n, out, o) {
  const p1 = p + n + 1;
  const p2 = p1 + n + 1;
  const p3 = p2 + n + 1;
  let s0 = w[p + n];
  let s1 = w[p1 + n];
  let s2 = w[p2 + n];
  let s3 = w[p3 + n];
  for (let i = 0; i < n; i++) {
    const v = x[at + i];
    s0 += w[p + i] * v;
    s1 += w[p1 + i] * v;
    s2 += w[p2 + i] * v;
    s3 += w[p3 + i] * v;
  }
  out[o] = s0;
  out[o + 1] = s1;
  out[o + 2] = s2;
  out[o + 3] = s3;
}

/** The reverse of rows4: adds d[u .. u + 3] * x to the gradients of four rows, and d * weights to back (gradient of x). */
function back4(w, grad, p, x, at, n, d, u, back) {
  const p1 = p + n + 1;
  const p2 = p1 + n + 1;
  const p3 = p2 + n + 1;
  const d0 = d[u];
  const d1 = d[u + 1];
  const d2 = d[u + 2];
  const d3 = d[u + 3];
  for (let i = 0; i < n; i++) {
    const v = x[at + i];
    grad[p + i] += d0 * v;
    grad[p1 + i] += d1 * v;
    grad[p2 + i] += d2 * v;
    grad[p3 + i] += d3 * v;
    back[i] += d0 * w[p + i] + d1 * w[p1 + i] + d2 * w[p2 + i] + d3 * w[p3 + i];
  }
  grad[p + n] += d0;
  grad[p1 + n] += d1;
  grad[p2 + n] += d2;
  grad[p3 + n] += d3;
}

/**
 * One GRU (hidden = a multiple of 4) with a linear output on the last hidden state. All weights in one flat array w: for each gate (update z, reset r,
 * candidate c) H rows of [input weights, hidden weights, bias], then the output weights and bias.
 *   z = sig(Wz x + Uz h + bz), r = sig(Wr x + Ur h + br), c = tanh(Wc x + Uc (r * h) + bc), h' = (1 - z) h + z c
 * forward(x) -> number; backward(dOut, grad) adds d(loss)/d(w) of the last forward() (backpropagation through time).
 */
export function createGru(inputs, hidden, rnd) {
  const H = hidden;
  const row = inputs + H + 1;
  const oR = H * row;
  const oC = 2 * oR;
  const oOut = 3 * oR;
  const size = oOut + H + 1;
  const w = new Float64Array(size);
  const scale = 1 / Math.sqrt(inputs + H);
  for (let i = 0; i < oOut; i++) w[i] = gaussian(rnd) * scale * ((i % row) < inputs ? 1.5 : 1);
  for (let i = oOut; i < size - 1; i++) w[i] = gaussian(rnd) / Math.sqrt(H);

  // per step, kept for the backward pass: input + state (what the gates read), input + reset state (candidate), z, r, c
  const width = inputs + H;
  let steps = 0;
  let cap = 0;
  let xh, xr, zs, rs, cs;
  const h = new Float64Array(H);
  const dh = new Float64Array(H);
  const dc = new Float64Array(H);
  const dz = new Float64Array(H);
  const dr = new Float64Array(H);
  const backR = new Float64Array(width); // d(loss) / d(xr) and d(xh) of one step
  const backH = new Float64Array(width);
  const sig = (v) => 1 / (1 + Math.exp(-v));

  function forward(seq) {
    steps = seq.length / inputs;
    if (steps > cap) {
      cap = steps;
      xh = new Float64Array(cap * width);
      xr = new Float64Array(cap * width);
      zs = new Float64Array(cap * H);
      rs = new Float64Array(cap * H);
      cs = new Float64Array(cap * H);
    }
    h.fill(0);
    for (let t = 0; t < steps; t++) {
      const at = t * width;
      const s = t * H;
      for (let i = 0; i < inputs; i++) xh[at + i] = xr[at + i] = seq[t * inputs + i];
      for (let j = 0; j < H; j++) xh[at + inputs + j] = h[j];
      for (let u = 0; u < H; u += 4) {
        rows4(w, u * row, xh, at, width, zs, s + u);
        rows4(w, oR + u * row, xh, at, width, rs, s + u);
      }
      for (let u = 0; u < H; u++) {
        zs[s + u] = sig(zs[s + u]);
        rs[s + u] = sig(rs[s + u]);
        xr[at + inputs + u] = rs[s + u] * h[u];
      }
      for (let u = 0; u < H; u += 4) rows4(w, oC + u * row, xr, at, width, cs, s + u);
      for (let u = 0; u < H; u++) {
        cs[s + u] = 2 * sig(2 * cs[s + u]) - 1; // = tanh, one exp() is faster
        h[u] += zs[s + u] * (cs[s + u] - h[u]);
      }
    }
    return w[size - 1] + dot(w, oOut, h, 0, H);
  }

  function backward(dOut, grad) {
    grad[size - 1] += dOut;
    for (let u = 0; u < H; u++) {
      grad[oOut + u] += dOut * h[u];
      dh[u] = dOut * w[oOut + u];
    }
    for (let t = steps - 1; t >= 0; t--) {
      const at = t * width;
      const s = t * H;
      backR.fill(0);
      backH.fill(0);
      for (let u = 0; u < H; u++) dc[u] = dh[u] * zs[s + u] * (1 - cs[s + u] * cs[s + u]);
      for (let u = 0; u < H; u += 4) back4(w, grad, oC + u * row, xr, at, width, dc, u, backR);
      for (let u = 0; u < H; u++) {
        const z = zs[s + u];
        const r = rs[s + u];
        const old = xh[at + inputs + u]; // the state before this step
        const dReset = backR[inputs + u];
        dz[u] = dh[u] * (cs[s + u] - old) * z * (1 - z);
        dr[u] = dReset * old * r * (1 - r);
        dh[u] = dh[u] * (1 - z) + dReset * r;
      }
      for (let u = 0; u < H; u += 4) {
        back4(w, grad, u * row, xh, at, width, dz, u, backH);
        back4(w, grad, oR + u * row, xh, at, width, dr, u, backH);
      }
      for (let u = 0; u < H; u++) dh[u] += backH[inputs + u];
    }
  }

  return { w, size, forward, backward };
}

/** Train one GRU on (xs, ys) with Adam, seeded minibatches. */
function trainGru(xs, ys, inputs, rnd, { hidden, updates, batch, lr, decay }) {
  const net = createGru(inputs, hidden, rnd);
  const { w, size } = net;
  const grad = new Float64Array(size);
  const m = new Float64Array(size);
  const v = new Float64Array(size);
  const order = xs.map((_, i) => i);
  const take = Math.min(batch, xs.length);
  let at = order.length;
  for (let u = 1; u <= updates; u++) {
    grad.fill(0);
    for (let b = 0; b < take; b++) {
      if (at >= order.length) {
        for (let i = order.length - 1; i > 0; i--) {
          const j = Math.floor(rnd() * (i + 1));
          [order[i], order[j]] = [order[j], order[i]];
        }
        at = 0;
      }
      const i = order[at++];
      net.backward((net.forward(xs[i]) - ys[i]) / take, grad);
    }
    const step = (lr * Math.sqrt(1 - 0.999 ** u)) / (1 - 0.9 ** u);
    for (let i = 0; i < size; i++) {
      const g = grad[i] + decay * w[i];
      m[i] = 0.9 * m[i] + 0.1 * g;
      v[i] = 0.999 * v[i] + 0.001 * g * g;
      w[i] -= (step * m[i]) / (Math.sqrt(v[i]) + 1e-8);
    }
  }
  return net;
}

const RNN = { bins: 8, hidden: 8, nets: 4, updates: 60, batch: 12, lr: 0.04, decay: 1e-3, kappa: 2 };

/** 'rnn': an ensemble of GRUs, trained again from scratch after every trial. */
export function rnnPlan(ctx, opts = {}) {
  const { dims, rnd } = ctx;
  const o = { ...RNN, start: startOf(dims), ...opts };
  const encode = (p) => encodeSequence(dims, p, o.bins);
  return modelPlan(ctx, o, (points, ys) => {
    const xs = points.map(encode);
    const nets = Array.from({ length: o.nets }, () => trainGru(xs, ys, dims.length, rnd, o));
    return (p) => {
      const x = encode(p);
      return upper(nets.map((net) => net.forward(x)), o.kappa);
    };
  });
}

// ───────────────────────── Bayesian optimization (Gaussian process) ─────────────────────────

/** In place Cholesky of the n x n row-major matrix a (lower half is used); false when it is not positive definite. */
function cholesky(a, n) {
  for (let i = 0; i < n; i++) {
    const ri = i * n;
    for (let j = 0; j <= i; j++) {
      const rj = j * n;
      const s = a[ri + j] - dot(a, ri, a, rj, j);
      if (i === j) {
        if (!(s > 1e-12)) return false;
        a[ri + i] = Math.sqrt(s);
      } else a[ri + j] = s / a[rj + j];
    }
  }
  return true;
}

/** Squared distance of every pair (j < i) in every dimension, stored one after another; categorical = 0/1. Shared by all fits. */
export function pairDistances(xs, categorical = []) {
  const n = xs.length;
  const nD = n ? xs[0].length : 0;
  const out = new Float64Array(((n * (n - 1)) / 2) * nD);
  let at = 0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < i; j++) {
      for (let c = 0; c < nD; c++) {
        const d = xs[i][c] - xs[j][c];
        out[at++] = categorical[c] && d !== 0 ? 1 : d * d;
      }
    }
  }
  return out;
}

/**
 * Gaussian process with a Matern 5/2 kernel. xs = points as number arrays, categorical[i] = 0/1 distance for that dimension.
 * scales = length scale per dimension, noise = share of the signal variance. The signal variance itself has a closed form.
 * Returns { predict(x, skip?) -> { mean, std } (without the noise), fitness (log marginal likelihood) }.
 * skip(mean, maxStd) = true: the caller does not need this point, predict gives null and saves the costly part (the std).
 */
export function fitGp(xs, ys, { scales, noise, categorical = [], pairs = pairDistances(xs, categorical) }) {
  const n = xs.length;
  const nD = scales.length;
  const inv = Float64Array.from(scales, (s) => 5 / (s * s));
  const base = new Float64Array(n * n);
  for (let i = 0, at = 0; i < n; i++) {
    for (let j = 0; j < i; j++) {
      let r2 = 0;
      for (let c = 0; c < nD; c++) r2 += pairs[at++] * inv[c];
      const r = Math.sqrt(r2);
      base[i * n + j] = (1 + r + r2 / 3) * Math.exp(-r);
    }
  }
  let L = null;
  for (let jitter = 1e-10; jitter < 1; jitter *= 100) {
    L = base.slice();
    for (let i = 0; i < n; i++) L[i * n + i] = 1 + noise + jitter;
    if (cholesky(L, n)) break;
  }
  const alpha = Float64Array.from(ys);
  let logDet = 0;
  let fit = 0;
  for (let i = 0; i < n; i++) {
    alpha[i] = (alpha[i] - dot(L, i * n, alpha, 0, i)) / L[i * n + i];
    fit += alpha[i] * alpha[i];
    logDet += Math.log(L[i * n + i]);
  }
  const signal = (fit + 1) / (n + 1); // the +1: a weak prior around variance 1, so that constant scores do not give 0
  for (let i = n - 1; i >= 0; i--) {
    for (let k = i + 1; k < n; k++) alpha[i] -= L[k * n + i] * alpha[k];
    alpha[i] /= L[i * n + i];
  }
  const flat = new Float64Array(n * nD);
  xs.forEach((x, i) => flat.set(x, i * nD));
  const v = new Float64Array(n);
  const near = new Float64Array(n);
  return {
    fitness: -0.5 * (n + 1) * Math.log(signal) - logDet,
    predict(x, skip) {
      let mean = 0;
      let closest = 0;
      for (let i = 0; i < n; i++) {
        let r2 = 0;
        for (let c = 0; c < nD; c++) {
          const d = x[c] - flat[i * nD + c];
          if (d !== 0) r2 += categorical[c] ? inv[c] : d * d * inv[c];
        }
        const r = Math.sqrt(r2);
        const k = (1 + r + r2 / 3) * Math.exp(-r);
        near[i] = k;
        mean += k * alpha[i];
        if (k > closest) closest = k;
      }
      // one known point alone already limits the variance to this; the others can only lower it
      if (skip && skip(mean, Math.sqrt(Math.max(0, 1 - (closest * closest) / L[0] ** 2) * signal))) return null;
      let left = 1;
      for (let i = 0; i < n; i++) {
        const s = (near[i] - dot(L, i * n, v, 0, i)) / L[i * n + i];
        v[i] = s;
        left -= s * s;
      }
      return { mean, std: Math.sqrt(Math.max(0, left) * signal) };
    },
  };
}

/** Log of the Expected Improvement (standard units); far below the best only the order counts. */
export function logImprovement(mean, std, best) {
  if (!(std > 1e-9)) return -1e9 + (mean - best);
  const z = (mean - best) / std;
  if (z < -6) return Math.log(std) - 0.5 * z * z - 2 * Math.log(-z) - 0.919; // tail of the normal distribution
  // Abramowitz-Stegun 7.1.26
  const t = 1 / (1 + 0.3275911 * Math.abs(z) * Math.SQRT1_2);
  const tail = 0.5 * t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * Math.exp(-0.5 * z * z);
  const cdf = z > 0 ? 1 - tail : tail;
  return Math.log(Math.max(1e-300, std * (z * cdf + Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI))));
}

const BAYES = { draws: 14, rounds: 1, mid: 0.3, width: 0.8, noises: [1e-4, 1e-3, 1e-2, 0.05, 0.2] };

/** 'bayes': Gaussian process; length scales and noise = the most likely set out of a seeded handful, then improved one by one. */
export function bayesPlan(ctx, opts = {}) {
  const { dims, rnd } = ctx;
  const o = { ...BAYES, start: startOf(dims), ...opts };
  const categorical = dims.map((d) => d.categorical);
  const mids = dims.map((d) => Math.log(d.categorical ? 1 : o.mid));
  const encode = (p) => p.map((k, i) => (categorical[i] ? k : posOf(dims[i], k)));
  return modelPlan(ctx, o, (points, ys) => {
    const xs = points.map(encode);
    const pairs = pairDistances(xs, categorical);
    let top = null;
    const tryOne = (logs, noise) => {
      const gp = fitGp(xs, ys, { scales: logs.map(Math.exp), noise, categorical, pairs });
      // prior: with few trials the likelihood alone picks extreme length scales
      const rating = gp.fitness - 0.5 * logs.reduce((p, l, i) => p + ((l - mids[i]) / o.width) ** 2, 0);
      if (!top || rating > top.rating) top = { gp, logs, noise, rating };
    };
    for (let k = 0; k < o.draws; k++) {
      tryOne(mids.map((m) => m + (k ? gaussian(rnd) * o.width : 0)), o.noises[Math.floor(rnd() * o.noises.length)]);
    }
    for (let round = 0; round < o.rounds; round++) {
      const step = 0.5 / (round + 1);
      for (let i = 0; i < dims.length; i++) {
        for (const s of [-step, step]) tryOne(top.logs.map((l, j) => (j === i ? l + s : l)), top.noise);
      }
      for (const noise of o.noises) if (noise !== top.noise) tryOne(top.logs, noise);
    }
    const { gp } = top;
    // 分數有雜訊：以模型在已試點上的估計當「目前最好」，不用運氣好的那一次
    const best = Math.max(...xs.map((x) => gp.predict(x).mean));
    return (p, bar) => {
      const at = gp.predict(encode(p), (mean, maxStd) => logImprovement(mean, maxStd, best) <= bar);
      return at ? logImprovement(at.mean, at.std, best) : -Infinity;
    };
  });
}

// ───────────────────────── gradient-boosted trees ─────────────────────────

/**
 * Boosted regression trees. xs = feature arrays, ys = numbers. Returns predict(x) -> number.
 * Each tree is stored complete: 2^depth - 1 splits and 2^depth leaves; a node that cannot be split sends everything left.
 */
export function fitBoost(xs, ys, rnd, { trees = 30, depth = 3, shrink = 0.15, bag = 0.7, ridge = 0.5 } = {}) {
  const n = xs.length;
  const nF = n ? xs[0].length : 0;
  const nodes = (1 << depth) - 1;
  const feature = new Int32Array(trees * nodes);
  const cut = new Float64Array(trees * nodes).fill(Infinity);
  const leaf = new Float64Array(trees * (nodes + 1));
  const mean = n ? ys.reduce((p, c) => p + c, 0) / n : 0;
  const rest = Float64Array.from(ys, (y) => y - mean);
  const cols = Array.from({ length: nF }, (_, f) => Float64Array.from(xs, (x) => x[f]));
  const sorted = cols.map((col) => Int32Array.from(xs.keys()).sort((a, b) => col[a] - col[b]));
  const node = new Int32Array(n); // node of each row inside the tree being built
  const bagged = new Uint8Array(n);
  const every = 2 * nodes + 1;
  const sum = new Float64Array(every);
  const cnt = new Float64Array(every);
  const left = new Float64Array(every);
  const nl = new Float64Array(every);
  const prev = new Float64Array(every);
  const gain = new Float64Array(every);
  const from = new Float64Array(every);
  const to = new Float64Array(every);
  const pick = new Int32Array(every);
  for (let t = 0; t < trees; t++) {
    node.fill(0);
    let used = 0;
    for (let i = 0; i < n; i++) used += bagged[i] = rnd() < bag ? 1 : 0;
    if (used < 2) bagged.fill(1);
    sum.fill(0);
    cnt.fill(0);
    for (let i = 0; i < n; i++) if (bagged[i]) ((sum[0] += rest[i]), cnt[0]++);
    for (let first = 0; first < nodes; first = 2 * first + 1) {
      const end = 2 * first + 1; // this level = nodes first .. end - 1
      gain.fill(1e-12, first, end);
      pick.fill(-1, first, end);
      for (let f = 0; f < nF; f++) {
        const col = cols[f];
        const rows = sorted[f];
        left.fill(0, first, end);
        nl.fill(0, first, end);
        for (let k = 0; k < n; k++) {
          const i = rows[k];
          if (!bagged[i]) continue;
          const at = node[i];
          const v = col[i];
          if (nl[at] && v > prev[at]) {
            const right = sum[at] - left[at];
            const g = (left[at] * left[at]) / (nl[at] + ridge) + (right * right) / (cnt[at] - nl[at] + ridge) - (sum[at] * sum[at]) / (cnt[at] + ridge);
            if (g > gain[at]) {
              gain[at] = g;
              pick[at] = f;
              from[at] = prev[at];
              to[at] = v;
            }
          }
          left[at] += rest[i];
          nl[at]++;
          prev[at] = v;
        }
      }
      for (let at = first; at < end; at++) {
        if (pick[at] < 0) continue;
        // 切點在兩個相鄰值之間隨機取：多個模型平均後曲線較平滑，沒試過的空隙也會有分歧
        feature[t * nodes + at] = pick[at];
        cut[t * nodes + at] = from[at] + (to[at] - from[at]) * (0.05 + 0.9 * rnd());
      }
      for (let i = 0; i < n; i++) {
        const at = node[i];
        const to2 = 2 * at + (pick[at] >= 0 && cols[pick[at]][i] > cut[t * nodes + at] ? 2 : 1);
        node[i] = to2;
        if (bagged[i]) ((sum[to2] += rest[i]), cnt[to2]++);
      }
    }
    for (let k = 0; k <= nodes; k++) leaf[t * (nodes + 1) + k] = cnt[nodes + k] ? (shrink * sum[nodes + k]) / (cnt[nodes + k] + ridge) : 0;
    for (let i = 0; i < n; i++) rest[i] -= leaf[t * (nodes + 1) + node[i] - nodes];
  }
  return (x) => {
    let out = mean;
    for (let t = 0; t < trees; t++) {
      const row = t * nodes;
      let at = 0;
      while (at < nodes) at = 2 * at + (x[feature[row + at]] > cut[row + at] ? 2 : 1);
      out += leaf[row + t + at - nodes];
    }
    return out;
  };
}

// gap: trees are flat between and beyond the known points, so their disagreement alone does not lead to empty areas
const GBDT = { models: 6, trees: 30, depth: 3, shrink: 0.15, bag: 0.7, ridge: 0.5, kappa: 1, gap: 1.5 };

/** 'gbdt': several boosted models from different row samples; uncertainty = their disagreement + the distance to the closest known point. */
export function gbdtPlan(ctx, opts = {}) {
  const { dims, rnd } = ctx;
  const o = { ...GBDT, start: startOf(dims), ...opts };
  const numeric = dims.map((d, i) => i).filter((i) => !dims[i].categorical && dims[i].count > 1);
  const encode = (p) => {
    const x = [];
    dims.forEach((d, i) => {
      if (d.categorical && d.count <= 16) for (let k = 0; k < d.count; k++) x.push(p[i] === k ? 1 : 0);
      else x.push(posOf(d, p[i]));
    });
    // sums and differences of two inputs: one split can then follow a ridge such as fast / slow length
    numeric.forEach((i, a) => numeric.slice(a + 1).forEach((j) => x.push(posOf(dims[i], p[i]) + posOf(dims[j], p[j]), posOf(dims[i], p[i]) - posOf(dims[j], p[j]))));
    return x;
  };
  const apart = (a, b) => {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += dims[i].categorical ? (a[i] === b[i] ? 0 : 1) : (posOf(dims[i], a[i]) - posOf(dims[i], b[i])) ** 2;
    return s;
  };
  return modelPlan(ctx, o, (points, ys) => {
    const xs = points.map(encode);
    const models = Array.from({ length: o.models }, () => fitBoost(xs, ys, rnd, o));
    return (p) => {
      const x = encode(p);
      let near = Infinity;
      for (const q of points) near = Math.min(near, apart(p, q));
      return upper(models.map((m) => m(x)), o.kappa) + o.gap * Math.min(1, Math.sqrt(near) / 0.3);
    };
  });
}
