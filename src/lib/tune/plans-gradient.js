/**
 * Pine auto-tune: search plans named after gradient / convex optimization methods, written by hand (pure, no dependencies).
 * 回測分數沒有公式、也沒有梯度：每個方法都先用已試過的點擬合一個「有公式」的模型，再把該演算法用在模型上。
 *
 *   adamPlan   - small neural networks trained with Adam; Adam climbs their mean + k * std over the inputs
 *   lbfgsPlan  - Gaussian process; L-BFGS finds its length scales and noise, then the point of highest expected improvement
 *   lpPlan     - linear model in a trust region, maximized by a simplex LP solver (COBYLA style)
 *   convexPlan - concave quadratic model in a trust region, maximized by an active-set convex QP solver
 *
 * Interface as cnnPlan in search.js: xxxPlan({ rnd, dims, sampler, remaining, trials }) -> (isSeen) -> point | null.
 * A point is an array of indexes into dims. Data comes from trials() at every call, so other methods may add trials in between.
 * All randomness comes from rnd: same seed, same proposals. The second argument (opts) overrides the settings of a method.
 */
import { gaussian, standardize } from './surrogate.js';

const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// ───────────────────────── small linear algebra ─────────────────────────

/** In place Cholesky of the n x n row-major matrix a (lower half); false when it is not positive definite. */
function cholesky(a, n) {
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = a[i * n + j];
      for (let k = 0; k < j; k++) s -= a[i * n + k] * a[j * n + k];
      if (i === j) {
        if (!(s > 1e-12)) return false;
        a[i * n + i] = Math.sqrt(s);
      } else a[i * n + j] = s / a[j * n + j];
    }
  }
  return true;
}

/** Solves A x = b for a symmetric positive definite A (not changed); a too weak diagonal is raised until it works. */
function solveSpd(A, b, n) {
  let scale = 0;
  for (let i = 0; i < n; i++) scale = Math.max(scale, Math.abs(A[i * n + i]));
  for (let lift = 0; ; lift = lift ? lift * 100 : 1e-10 * (scale || 1)) {
    const L = Float64Array.from(A);
    for (let i = 0; i < n; i++) L[i * n + i] += lift;
    if (!cholesky(L, n)) continue;
    const x = Float64Array.from(b);
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < i; k++) x[i] -= L[i * n + k] * x[k];
      x[i] /= L[i * n + i];
    }
    for (let i = n - 1; i >= 0; i--) {
      for (let k = i + 1; k < n; k++) x[i] -= L[k * n + i] * x[k];
      x[i] /= L[i * n + i];
    }
    return x;
  }
}

/** Eigenvalues and eigenvectors of a small symmetric matrix (Jacobi rotations). vectors[k] belongs to values[k]. */
export function eigenSym(M) {
  const n = M.length;
  const a = M.map((r) => Array.from(r));
  const v = a.map((_, i) => a.map((__, j) => (i === j ? 1 : 0)));
  for (let sweep = 0; sweep < 30; sweep++) {
    let off = 0;
    let all = 0;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) (all += a[i][j] ** 2), i !== j && (off += a[i][j] ** 2);
    if (off <= 1e-26 * all) break;
    for (let p = 0; p < n; p++) {
      for (let q = p + 1; q < n; q++) {
        if (a[p][q] === 0) continue;
        const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = (theta >= 0 ? 1 : -1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;
        for (let k = 0; k < n; k++) {
          const x = a[k][p];
          const y = a[k][q];
          a[k][p] = c * x - s * y;
          a[k][q] = s * x + c * y;
        }
        for (let k = 0; k < n; k++) {
          const x = a[p][k];
          const y = a[q][k];
          a[p][k] = c * x - s * y;
          a[q][k] = s * x + c * y;
          const u = v[p][k];
          v[p][k] = c * u - s * v[q][k];
          v[q][k] = s * u + c * v[q][k];
        }
      }
    }
  }
  return { values: a.map((r, i) => r[i]), vectors: v };
}

// ───────────────────────── the optimizers ─────────────────────────

/** Adam (Kingma & Ba): returns step(w, grad), which moves w downhill in place. */
export function createAdam(size, lr) {
  const m = new Float64Array(size);
  const v = new Float64Array(size);
  let t = 0;
  return (w, grad) => {
    t++;
    const rate = (lr * Math.sqrt(1 - 0.999 ** t)) / (1 - 0.9 ** t);
    for (let i = 0; i < size; i++) {
      const g = grad[i];
      m[i] = 0.9 * m[i] + 0.1 * g;
      v[i] = 0.999 * v[i] + 0.001 * g * g;
      w[i] -= (rate * m[i]) / (Math.sqrt(v[i]) + 1e-8);
    }
  };
}

/**
 * L-BFGS: minimizes fn(x, grad) (returns the value, fills grad) inside the box lo..hi (optional).
 * Two-loop recursion over the last `memory` steps; variables held by a bound are left out; the backtracking line search
 * runs along the path projected onto the box. Returns { x, f, iters, residual (largest projected gradient entry) }.
 */
export function lbfgs(fn, x0, { lo, hi, maxIter = 200, memory = 7, tol = 1e-8 } = {}) {
  const n = x0.length;
  const low = (i) => (lo ? lo[i] : -Infinity);
  const high = (i) => (hi ? hi[i] : Infinity);
  let x = Float64Array.from(x0, (v, i) => clamp(v, low(i), high(i)));
  let g = new Float64Array(n);
  let f = fn(x, g);
  let pairs = []; // { s, y, rho }, oldest first
  let iters = 0;
  const residual = () => {
    let r = 0;
    for (let i = 0; i < n; i++) r = Math.max(r, Math.abs(clamp(x[i] - g[i], low(i), high(i)) - x[i]));
    return r;
  };
  for (; iters < maxIter && residual() > tol; iters++) {
    const free = Array.from(g, (v, i) => !((x[i] <= low(i) && v > 0) || (x[i] >= high(i) && v < 0)));
    const dot = (a, b) => {
      let s = 0;
      for (let i = 0; i < n; i++) if (free[i]) s += a[i] * b[i];
      return s;
    };
    const d = Float64Array.from(g, (v, i) => (free[i] ? -v : 0));
    const size = Math.sqrt(dot(g, g));
    // two-loop recursion: d = -H * g
    const used = [];
    for (let k = pairs.length - 1; k >= 0; k--) {
      const { s, y } = pairs[k];
      const sy = dot(s, y);
      if (!(sy > 1e-14 * Math.sqrt(dot(s, s) * dot(y, y)))) continue;
      const a = dot(s, d) / sy;
      for (let i = 0; i < n; i++) if (free[i]) d[i] -= a * y[i];
      used.push({ s, y, sy, a });
    }
    if (used.length) {
      const scale = used[0].sy / dot(used[0].y, used[0].y);
      for (let i = 0; i < n; i++) d[i] *= scale;
    }
    for (let k = used.length - 1; k >= 0; k--) {
      const { s, y, sy, a } = used[k];
      const b = dot(y, d) / sy;
      for (let i = 0; i < n; i++) if (free[i]) d[i] += (a - b) * s[i];
    }
    if (!(dot(d, g) < -1e-10 * size * Math.sqrt(dot(d, d)))) {
      for (let i = 0; i < n; i++) d[i] = free[i] ? -g[i] : 0;
      used.length = 0;
      pairs = [];
    }
    let t = used.length ? 1 : Math.min(1, 1 / size);
    let next = null;
    for (let tries = 0; tries < 30; tries++) {
      const xn = Float64Array.from(x, (v, i) => clamp(v + t * d[i], low(i), high(i)));
      const gn = new Float64Array(n);
      const fv = fn(xn, gn);
      let slope = 0;
      for (let i = 0; i < n; i++) slope += g[i] * (xn[i] - x[i]);
      if (fv <= f + 1e-4 * slope && fv <= f) {
        next = { xn, gn, fv };
        break;
      }
      // minimum of the parabola through both values and the slope, kept inside 0.1..0.5 of the step
      const q = fin(fv) ? -slope / (2 * (fv - f - slope)) : 0.1;
      t *= q > 0.1 ? Math.min(0.5, q) : 0.1;
    }
    if (!next) {
      if (!pairs.length) break;
      pairs = []; // the curvature pairs were misleading: once more along the plain gradient
      continue;
    }
    pairs.push({ s: next.xn.map((v, i) => v - x[i]), y: next.gn.map((v, i) => v - g[i]) });
    if (pairs.length > memory) pairs.shift();
    ({ xn: x, gn: g, fv: f } = next);
  }
  return { x, f, iters, residual: residual() };
}

/**
 * Linear program: maximize c.x subject to A x <= b, x >= 0. Two-phase tableau simplex with Bland's rule (cannot cycle).
 * Returns { status: 'optimal' | 'infeasible' | 'unbounded', x, value }.
 */
export function solveLp({ c, A, b }) {
  const EPS = 1e-10;
  const m = A.length;
  const n = c.length;
  // columns: n variables, m slacks, one artificial variable per row with a negative right side, right side
  const short = b.map((v, i) => (v < 0 ? i : -1)).filter((i) => i >= 0);
  const width = n + m + short.length + 1;
  const basis = [];
  const T = A.map((row, i) => {
    const sign = b[i] < 0 ? -1 : 1;
    const r = new Float64Array(width);
    for (let j = 0; j < n; j++) r[j] = sign * row[j];
    r[n + i] = sign;
    r[width - 1] = sign * b[i];
    const art = short.indexOf(i);
    if (art >= 0) r[n + m + art] = 1;
    basis.push(art >= 0 ? n + m + art : n + i);
    return r;
  });
  const pivot = (row, col, cost) => {
    const p = T[row][col];
    for (let j = 0; j < width; j++) T[row][j] /= p;
    for (const r of [...T, cost]) {
      if (r === T[row] || r[col] === 0) continue;
      const k = r[col];
      for (let j = 0; j < width; j++) r[j] -= k * T[row][j];
    }
    basis[row] = col;
  };
  // cost row = objective minus what the basis already yields; a positive entry can still improve
  const run = (coef, cols) => {
    const cost = new Float64Array(width);
    for (let j = 0; j < coef.length; j++) cost[j] = coef[j];
    T.forEach((r, i) => {
      const k = coef[basis[i]] || 0;
      if (k) for (let j = 0; j < width; j++) cost[j] -= k * r[j];
    });
    for (;;) {
      let col = -1;
      for (let j = 0; j < cols && col < 0; j++) if (cost[j] > EPS) col = j;
      if (col < 0) return { ok: true, value: -cost[width - 1] };
      let row = -1;
      let least = Infinity;
      for (let i = 0; i < m; i++) {
        if (T[i][col] <= EPS) continue;
        const ratio = T[i][width - 1] / T[i][col];
        if (ratio < least - EPS || (ratio <= least + EPS && row >= 0 && basis[i] < basis[row])) {
          least = Math.min(least, ratio);
          row = i;
        }
      }
      if (row < 0) return { ok: false };
      pivot(row, col, cost);
    }
  };
  if (short.length) {
    const phase1 = new Array(width - 1).fill(0);
    for (let k = 0; k < short.length; k++) phase1[n + m + k] = -1;
    if (run(phase1, n + m).value < -1e-8) return { status: 'infeasible', x: null, value: null };
    // an artificial variable may stay in the basis at 0: exchange it for any real column
    for (let i = 0; i < m; i++) {
      if (basis[i] < n + m) continue;
      let col = -1;
      for (let j = 0; j < n + m && col < 0; j++) if (Math.abs(T[i][j]) > EPS) col = j;
      if (col >= 0) pivot(i, col, new Float64Array(width));
    }
  }
  const end = run(Array.from(c), n + m);
  if (!end.ok) return { status: 'unbounded', x: null, value: Infinity };
  const x = new Array(n).fill(0);
  basis.forEach((j, i) => j < n && (x[j] = T[i][width - 1]));
  return { status: 'optimal', x, value: end.value };
}

/**
 * Convex QP: maximize g.x - x'Hx / 2 inside the box lo..hi, H positive semidefinite (rows). Primal active-set method:
 * solve for the free variables, stop at the first bound on the way, release a bound whose multiplier has the wrong sign.
 * Returns { x, value, residual }: residual = largest violation of the KKT conditions, |P(x + gradient) - x|.
 */
export function solveBoxQp({ H, g, lo, hi }) {
  const n = g.length;
  const lift = 1e-10 * (1 + Math.max(0, ...H.map((r, i) => Math.abs(r[i])))); // a flat direction would have no finite maximum
  const x = Array.from(lo, (l, i) => clamp(0, l, hi[i]));
  const held = new Array(n).fill(false);
  const grad = () => g.map((v, i) => v - H[i].reduce((p, h, j) => p + h * x[j], 0));
  for (let round = 0; round < 50 * (n + 1); round++) {
    const dq = grad();
    const free = held.map((h, i) => (h ? -1 : i)).filter((i) => i >= 0);
    const k = free.length;
    const M = new Float64Array(k * k);
    free.forEach((i, a) => free.forEach((j, b) => (M[a * k + b] = H[i][j] + (a === b ? lift : 0))));
    const step = k ? solveSpd(M, free.map((i) => dq[i]), k) : [];
    let part = 1;
    let block = -1;
    free.forEach((i, a) => {
      const room = step[a] > 0 ? (hi[i] - x[i]) / step[a] : step[a] < 0 ? (lo[i] - x[i]) / step[a] : Infinity;
      if (room < part) {
        part = room;
        block = i;
      }
    });
    free.forEach((i, a) => (x[i] = clamp(x[i] + part * step[a], lo[i], hi[i])));
    if (block >= 0) {
      x[block] = step[free.indexOf(block)] > 0 ? hi[block] : lo[block];
      held[block] = true;
      continue;
    }
    const now = grad();
    let worst = -1;
    held.forEach((h, i) => {
      const wrong = h && lo[i] < hi[i] && (x[i] <= lo[i] ? now[i] > 1e-12 : now[i] < -1e-12);
      if (wrong && (worst < 0 || Math.abs(now[i]) > Math.abs(now[worst]))) worst = i;
    });
    if (worst < 0) break;
    held[worst] = false;
  }
  const end = grad();
  let residual = 0;
  for (let i = 0; i < n; i++) residual = Math.max(residual, Math.abs(clamp(x[i] + end[i], lo[i], hi[i]) - x[i]));
  const value = x.reduce((p, v, i) => p + 0.5 * v * (g[i] + end[i]), 0); // g.x - x'Hx/2, because Hx = g - end
  return { x, value, residual };
}

// ───────────────────────── shared by the plans ─────────────────────────


/** 0..1 position of index k; the only value of a one-value input sits at 0. Categorical inputs keep their index. */
const placeOf = (dims, p) => p.map((k, i) => (dims[i].categorical ? k : dims[i].count > 1 ? k / (dims[i].count - 1) : 0));
const pointOf = (dims, x) => dims.map((d, i) => (d.categorical ? x[i] : clamp(Math.round(x[i] * (d.count - 1)), 0, d.count - 1)));

/** Recorded trials -> [{ p (indexes), x (positions), y (standardized score, null = worst), ok (has a score) }]. */
function rowsOf(dims, seen) {
  const raw = seen.map((t) => t.isScore);
  const big = raw.reduce((m, s) => (fin(s) ? Math.max(m, Math.abs(s)) : m), 0);
  const ys = standardize(big > 1e100 ? raw.map((s) => (fin(s) ? s / big : s)) : raw); // squares of huge scores would overflow
  return seen.map((t, i) => {
    const p = dims.map((d) => d.indexOf(t.values[d.name]));
    return { p, x: placeOf(dims, p), y: ys[i], ok: fin(raw[i]) };
  });
}

/** Calls plan(rows, isSeen) once enough trials are known; before that, or without any score, an even spread. */
function withSpread({ dims, sampler, remaining, trials }, start, plan) {
  const first = Math.max(1, Math.min(start, Math.ceil(remaining / 2)));
  const spread = sampler.spread(first);
  return (isSeen) => {
    const seen = trials();
    // 其他方法試過的點也算數；全部沒有分數時模型沒東西可學，繼續平均撒點
    if (seen.length <= first || !seen.some((t) => fin(t.isScore))) return spread();
    return plan(rowsOf(dims, seen), isSeen) || sampler.scan();
  };
}

/**
 * From the continuous optima `ends` to the grid: the untested point with the highest value among the grid corners around each
 * end and, when all of those were tested, among wider and wider neighbors ("next best"). null when nothing near is left.
 */
function toGrid({ dims }, ends, value, isSeen) {
  let top = null;
  let bar = -Infinity;
  const offer = (p) => {
    if (isSeen(p)) return;
    const v = value(placeOf(dims, p));
    if (top && !(v > bar)) return;
    top = p;
    bar = v;
  };
  for (const x of ends) {
    let corners = [[]];
    dims.forEach((d, i) => {
      const k = x[i] * (d.count - 1);
      const list = d.categorical ? [x[i]] : [...new Set([Math.floor(k + 1e-9), Math.ceil(k - 1e-9)].map((v) => clamp(v, 0, d.count - 1)))];
      corners = corners.flatMap((c) => list.map((v) => [...c, v]));
    });
    corners.forEach(offer);
  }
  for (let reach = 1; !top && reach <= 64; reach *= 2) {
    for (const x of ends) {
      const p = pointOf(dims, x);
      dims.forEach((d, i) => {
        const near = d.categorical ? Array.from({ length: Math.min(8, d.count) }, (_, k) => k) : [p[i] - reach, p[i] + reach];
        for (const k of near) if (k >= 0 && k < d.count) offer(p.map((v, j) => (j === i ? k : v)));
        for (let j = 0; j < i; j++) {
          if (d.categorical || dims[j].categorical) continue;
          for (const [a, b] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
            const q = p.slice();
            q[i] = clamp(q[i] + a * reach, 0, d.count - 1);
            q[j] = clamp(q[j] + b * reach, 0, dims[j].count - 1);
            offer(q);
          }
        }
      });
    }
  }
  return top;
}

/**
 * Starting places for a climb: the best `keep` of a seeded pool (random points, points near the best trials) by value, never two
 * alike; every option of a categorical input is tried at the best place, because no gradient leads from one option to another.
 */
function startsFor({ dims, sampler }, rows, value, { pool, keep }) {
  const best = rows.filter((r) => r.ok).sort((a, b) => b.y - a.y).slice(0, 5);
  const list = best.slice(0, 3).map((r) => r.x);
  for (let n = 0; n < pool; n++) {
    list.push(placeOf(dims, n % 2 ? sampler.nearPoint(best[(n >> 1) % best.length].p, n % 4 === 1 ? 0.1 : 0.03) : sampler.randomPoint()));
  }
  const rated = list.map((x) => ({ x, v: value(x) })).sort((a, b) => b.v - a.v);
  dims.forEach((d, i) => {
    if (!d.categorical) return;
    const from = rated[0].x;
    for (let k = 0; k < Math.min(24, d.count); k++) {
      const x = from.map((v, j) => (j === i ? k : v));
      if (k !== from[i]) rated.push({ x, v: value(x) });
    }
    rated.sort((a, b) => b.v - a.v);
  });
  const out = [];
  for (const r of rated) {
    if (out.length >= keep) break;
    if (out.every((q) => dims.some((d, i) => (d.categorical ? q[i] !== r.x[i] : Math.abs(q[i] - r.x[i]) > 0.05)))) out.push(r.x);
  }
  return out;
}

// ───────────────────────── Adam: neural networks ─────────────────────────

/**
 * Small network: inputs -> hidden -> hidden -> 1 number. Activation s / sqrt(1 + s^2): smooth like tanh, so the gradient exists
 * everywhere. hidden must be a multiple of 4: the dense loops handle 4 units per pass (about twice as fast).
 * run(x) -> output; back(up, grad, gx): after run, adds up * d output / d weights to grad (may be null) and
 * up * d output / d input to gx (may be null).
 */
export function createMlp(inputs, hidden, rnd, spread = 2.5) {
  const H = hidden;
  const B = inputs * H; // first layer: H x inputs weights, H biases; second: H x H weights, H biases; output: H weights, bias
  const C = B + H;
  const D = C + H * H;
  const E = D + H;
  const w = new Float64Array(E + H + 1);
  for (let i = 0; i < B; i++) w[i] = (gaussian(rnd) * spread) / Math.sqrt(Math.min(inputs, 3));
  for (let i = B; i < C; i++) w[i] = gaussian(rnd) * spread;
  for (let i = C; i < D; i++) w[i] = gaussian(rnd) / Math.sqrt(H);
  for (let i = D; i < E; i++) w[i] = gaussian(rnd) * 0.5;
  for (let i = E; i < E + H; i++) w[i] = gaussian(rnd) / Math.sqrt(H);
  const a = new Float64Array(H);
  const b = new Float64Array(H);
  const slopeA = new Float64Array(H); // derivative of the activation
  const slopeB = new Float64Array(H);
  const da = new Float64Array(H);
  let last = null;
  return {
    w,
    run(x) {
      last = x;
      let out = w[E + H];
      for (let h = 0; h < H; h++) {
        let s = w[B + h];
        for (let i = 0; i < inputs; i++) s += w[h * inputs + i] * x[i];
        const r = 1 / Math.sqrt(1 + s * s);
        a[h] = s * r;
        slopeA[h] = r * r * r;
      }
      for (let h = 0; h < H; h++) {
        let s = w[D + h];
        const row = C + h * H;
        for (let k = 0; k < H; k += 4) s += w[row + k] * a[k] + w[row + k + 1] * a[k + 1] + w[row + k + 2] * a[k + 2] + w[row + k + 3] * a[k + 3];
        const r = 1 / Math.sqrt(1 + s * s);
        b[h] = s * r;
        slopeB[h] = r * r * r;
        out += w[E + h] * b[h];
      }
      return out;
    },
    back(up, grad, gx) {
      da.fill(0);
      if (grad) grad[E + H] += up;
      for (let h = 0; h < H; h++) {
        const d = up * w[E + h] * slopeB[h];
        const row = C + h * H;
        for (let k = 0; k < H; k += 4) {
          da[k] += d * w[row + k];
          da[k + 1] += d * w[row + k + 1];
          da[k + 2] += d * w[row + k + 2];
          da[k + 3] += d * w[row + k + 3];
        }
        if (!grad) continue;
        grad[E + h] += up * b[h];
        grad[D + h] += d;
        for (let k = 0; k < H; k += 4) {
          grad[row + k] += d * a[k];
          grad[row + k + 1] += d * a[k + 1];
          grad[row + k + 2] += d * a[k + 2];
          grad[row + k + 3] += d * a[k + 3];
        }
      }
      for (let h = 0; h < H; h++) {
        const d = da[h] * slopeA[h];
        if (gx) for (let i = 0; i < inputs; i++) gx[i] += d * w[h * inputs + i];
        if (!grad) continue;
        grad[B + h] += d;
        for (let i = 0; i < inputs; i++) grad[h * inputs + i] += d * last[i];
      }
    },
  };
}

/**
 * Networks trained with Adam on (xs, ys), each from its own random start. upper(x, k, gx) -> mean + k * std over the networks;
 * gx (optional) receives its exact gradient with respect to x.
 */
export function trainMlps(xs, ys, rnd, { nets, hidden, updates, batch, lr, decay, spread }) {
  const inputs = xs[0].length;
  const members = [];
  for (let n = 0; n < nets; n++) {
    const net = createMlp(inputs, hidden, rnd, spread);
    const step = createAdam(net.w.length, lr);
    const grad = new Float64Array(net.w.length);
    const order = xs.map((_, i) => i);
    let at = order.length;
    for (let u = 0; u < updates; u++) {
      for (let i = 0; i < grad.length; i++) grad[i] = decay * net.w[i];
      const size = Math.min(batch, xs.length);
      for (let b = 0; b < size; b++) {
        if (at >= order.length) {
          for (let i = order.length - 1; i > 0; i--) {
            const j = Math.floor(rnd() * (i + 1));
            [order[i], order[j]] = [order[j], order[i]];
          }
          at = 0;
        }
        const i = order[at++];
        net.back((net.run(xs[i]) - ys[i]) / size, grad, null);
      }
      step(net.w, grad);
    }
    members.push(net);
  }
  const outs = new Float64Array(nets);
  return {
    upper(x, k, gx) {
      let mean = 0;
      for (let n = 0; n < nets; n++) mean += outs[n] = members[n].run(x);
      mean /= nets;
      let v = 1e-12;
      for (let n = 0; n < nets; n++) v += (outs[n] - mean) ** 2 / nets;
      const std = Math.sqrt(v);
      if (gx) {
        gx.fill(0);
        for (let n = 0; n < nets; n++) members[n].back((1 + (k * (outs[n] - mean)) / std) / nets, null, gx);
      }
      return mean + k * std;
    },
  };
}

const ADAM = { nets: 5, hidden: 8, updates: 100, batch: 16, lr: 0.07, decay: 1e-3, spread: 2.5, kappa: 1.5, pool: 200, keep: 5, steps: 40, rate: 0.03 };

/**
 * 'adam': the formula is an ensemble of small smooth networks fitted to the tested points (trained with Adam). Adam then climbs its
 * mean + k * std over the inputs from several starts, with the exact input gradient, and the end is rounded to the grid.
 */
export function adamPlan(ctx, opts = {}) {
  const { dims, rnd } = ctx;
  const o = { ...ADAM, start: 6, ...opts };
  // network inputs: numbers as -1..1, few options one-hot, many options as the bits of their index
  const slots = [];
  let inputs = 0;
  for (const d of dims) {
    const size = !d.categorical ? 1 : d.count <= 8 ? d.count : Math.ceil(Math.log2(d.count));
    slots.push({ at: inputs, size });
    inputs += size;
  }
  const encode = (x, out = new Float64Array(inputs)) => {
    out.fill(0);
    dims.forEach((d, i) => {
      const { at, size } = slots[i];
      if (!d.categorical) out[at] = d.count > 1 ? 2 * x[i] - 1 : 0;
      else if (d.count <= 8) out[at + x[i]] = 1;
      else for (let b = 0; b < size; b++) out[at + b] = (x[i] >> b) & 1 ? 1 : -1;
    });
    return out;
  };
  const numeric = dims.map((d, i) => i).filter((i) => !dims[i].categorical && dims[i].count > 1);
  return withSpread(ctx, o.start, (rows, isSeen) => {
    const model = trainMlps(rows.map((r) => encode(r.x)), rows.map((r) => r.y), rnd, o);
    const code = new Float64Array(inputs);
    const value = (x) => model.upper(encode(x, code), o.kappa);
    const gx = new Float64Array(inputs);
    const ends = startsFor(ctx, rows, value, o).map((from) => {
      const x = from.slice();
      const z = Float64Array.from(numeric, (i) => x[i]);
      const down = new Float64Array(z.length);
      const step = createAdam(z.length, o.rate);
      let top = { x: from, v: value(from) };
      for (let s = 0; s < o.steps && numeric.length; s++) {
        const v = model.upper(encode(x, code), o.kappa, gx);
        if (v > top.v) top = { x: x.slice(), v };
        numeric.forEach((i, a) => (down[a] = -2 * gx[slots[i].at])); // the 2: input = 2 * position - 1
        step(z, down);
        numeric.forEach((i, a) => (x[i] = z[a] = clamp(z[a], 0, 1)));
      }
      return value(x) > top.v ? x : top.x;
    });
    return toGrid(ctx, ends, value, isSeen);
  });
}

// ───────────────────────── L-BFGS: Gaussian process ─────────────────────────

/**
 * Log marginal likelihood (constants left out) of a Matern 5/2 process, signal variance in closed form.
 * theta = log length scale per dimension, then log noise (share of the signal variance). grad (optional) receives the gradient.
 * Returns { fitness, L, K1 (inverse, only with grad or full), alpha, signal } or null when the matrix is not positive definite.
 */
export function gpLikelihood(xs, ys, categorical, theta, grad = null, full = false) {
  const n = xs.length;
  const nD = categorical.length;
  const inv = Float64Array.from({ length: nD }, (_, c) => 5 * Math.exp(-2 * theta[c]));
  const noise = Math.exp(theta[nD]);
  const L = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < i; j++) {
      let r2 = 0;
      for (let c = 0; c < nD; c++) {
        const d = xs[i][c] - xs[j][c];
        if (d !== 0) r2 += categorical[c] ? inv[c] : d * d * inv[c];
      }
      const r = Math.sqrt(r2);
      L[i * n + j] = (1 + r + r2 / 3) * Math.exp(-r);
    }
    L[i * n + i] = 1 + noise + 1e-9;
  }
  if (!cholesky(L, n)) return null;
  const alpha = Float64Array.from(ys);
  let logDet = 0;
  let fit = 0;
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < i; k++) alpha[i] -= L[i * n + k] * alpha[k];
    alpha[i] /= L[i * n + i];
    fit += alpha[i] * alpha[i];
    logDet += Math.log(L[i * n + i]);
  }
  const signal = (fit + 1) / (n + 1); // the +1: a weak prior around variance 1, so that constant scores do not give 0
  for (let i = n - 1; i >= 0; i--) {
    alpha[i] /= L[i * n + i];
    for (let k = 0; k < i; k++) alpha[k] -= L[i * n + k] * alpha[i];
  }
  const out = { fitness: -0.5 * (n + 1) * Math.log(signal) - logDet, L, alpha, signal, K1: null };
  if (!grad && !full) return out;
  // K1 = inverse of L L': first the inverse of L (rows of M), then M'M
  const M = new Float64Array(n * n);
  const K1 = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    const ri = i * n;
    for (let k = 0; k < i; k++) {
      const l = L[ri + k];
      for (let j = 0, rk = k * n; j <= k; j++) M[ri + j] -= l * M[rk + j];
    }
    const d = 1 / L[ri + i];
    for (let j = 0; j < i; j++) M[ri + j] *= d;
    M[ri + i] = d;
    for (let a = 0; a <= i; a++) {
      const m = M[ri + a];
      for (let b = 0, ra = a * n; b <= a; b++) K1[ra + b] += m * M[ri + b];
    }
  }
  for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) K1[j * n + i] = K1[i * n + j];
  out.K1 = K1;
  if (!grad) return out;
  grad.fill(0);
  let trace = 0;
  let size = 0;
  for (let i = 0; i < n; i++) {
    trace += K1[i * n + i];
    size += alpha[i] * alpha[i];
    for (let j = 0; j < i; j++) {
      let r2 = 0;
      for (let c = 0; c < nD; c++) {
        const d = xs[i][c] - xs[j][c];
        if (d !== 0) r2 += categorical[c] ? inv[c] : d * d * inv[c];
      }
      const r = Math.sqrt(r2);
      // d fitness / d K_ij times d K_ij / d log scale; pairs count twice, which cancels the 1/2
      const k = ((alpha[i] * alpha[j]) / signal - K1[i * n + j]) * ((1 + r) / 3) * Math.exp(-r);
      for (let c = 0; c < nD; c++) {
        const d = xs[i][c] - xs[j][c];
        if (d !== 0) grad[c] += k * (categorical[c] ? inv[c] : d * d * inv[c]);
      }
    }
  }
  grad[nD] = 0.5 * noise * (size / signal - trace);
  return out;
}

/** Gaussian process whose length scales and noise are the most likely ones, found by L-BFGS from each of the given starts. */
export function fitSmoothGp(xs, ys, categorical, { starts, mids, widths, lo, hi, iters }) {
  let top = null;
  for (const from of starts) {
    const end = lbfgs(
      (theta, g) => {
        const m = gpLikelihood(xs, ys, categorical, theta, g);
        if (!m) return Infinity;
        let f = -m.fitness;
        for (let c = 0; c < theta.length; c++) {
          // prior: with few trials the likelihood alone picks extreme length scales
          const z = (theta[c] - mids[c]) / widths[c];
          f += 0.5 * z * z;
          g[c] = -g[c] + z / widths[c];
        }
        return f;
      },
      from,
      { lo, hi, maxIter: iters, tol: 1e-3 }
    );
    if (fin(end.f) && (!top || end.f < top.f)) top = end;
  }
  const theta = top ? top.x : Float64Array.from(mids);
  const { alpha, K1, signal } = gpLikelihood(xs, ys, categorical, theta, null, true);
  const n = xs.length;
  const nD = categorical.length;
  const inv = Float64Array.from({ length: nD }, (_, c) => 5 * Math.exp(-2 * theta[c]));
  const k = new Float64Array(n);
  const slope = new Float64Array(n);
  return {
    theta,
    /** -> { mean, std } without the noise; gm, gs (optional) receive their gradients (0 for categorical dimensions). */
    predict(x, gm, gs) {
      let mean = 0;
      for (let i = 0; i < n; i++) {
        let r2 = 0;
        for (let c = 0; c < nD; c++) {
          const d = x[c] - xs[i][c];
          if (d !== 0) r2 += categorical[c] ? inv[c] : d * d * inv[c];
        }
        const r = Math.sqrt(r2);
        const e = Math.exp(-r);
        k[i] = (1 + r + r2 / 3) * e;
        slope[i] = (-(1 + r) / 3) * e; // d k / d x_c = slope * inv_c * (x_c - xs_c)
        mean += k[i] * alpha[i];
      }
      if (gm) (gm.fill(0), gs.fill(0));
      let left = 1;
      for (let i = 0; i < n; i++) {
        let s = 0;
        for (let j = 0, ri = i * n; j < n; j++) s += K1[ri + j] * k[j];
        left -= k[i] * s;
        if (!gm) continue;
        for (let c = 0; c < nD; c++) {
          if (categorical[c]) continue;
          const d = slope[i] * inv[c] * (x[c] - xs[i][c]);
          gm[c] += alpha[i] * d;
          gs[c] -= s * d;
        }
      }
      const std = Math.sqrt(Math.max(1e-12, left) * signal);
      if (gs) for (let c = 0; c < nD; c++) gs[c] *= signal / std;
      return { mean, std };
    },
  };
}

/** Standard normal distribution function (Hart 1968, double precision for |z| < 7). */
export function normalCdf(z) {
  const a = Math.abs(z);
  if (a > 37) return z > 0 ? 1 : 0;
  const e = Math.exp(-0.5 * a * a);
  let tail;
  if (a < 7.07106781186547) {
    const up = ((((((0.0352624965998911 * a + 0.700383064443688) * a + 6.37396220353165) * a + 33.912866078383) * a + 112.079291497871) * a + 221.213596169931) * a + 220.206867912376);
    const down = (((((((0.0883883476483184 * a + 1.75566716318264) * a + 16.064177579207) * a + 86.7807322029461) * a + 296.564248779674) * a + 637.333633378831) * a + 793.826512519948) * a + 440.413735824752);
    tail = (e * up) / down;
  } else tail = e / (a + 1 / (a + 2 / (a + 3 / (a + 4 / (a + 0.65))))) / 2.506628274631;
  return z > 0 ? 1 - tail : tail;
}

/** Log expected improvement over `best`: { v, dm, ds } = value and its derivatives with respect to mean and std. */
export function logEi(mean, std, best) {
  const z = (mean - best) / std;
  let logH; // h(z) = z * cdf + pdf, EI = std * h
  let slope; // d log h / d z = cdf / h
  if (z > -6) {
    const cdf = normalCdf(z);
    const h = z * cdf + Math.exp(-0.5 * z * z) / 2.5066282746310002;
    logH = Math.log(h);
    slope = cdf / h;
  } else {
    // tail series: h = pdf / z^2 * (1 - 3/z^2 + 15/z^4 - 105/z^6 + ...)
    const q = 1 / (z * z);
    const s = 1 - q * (3 - q * (15 - q * (105 - q * 945)));
    logH = -0.5 * z * z - 0.9189385332046727 + Math.log(q * s);
    slope = -z - 2 / z + ((q / z) * (6 - q * (60 - q * (630 - q * 7560)))) / s;
  }
  return { v: Math.log(std) + logH, dm: slope / std, ds: (1 - z * slope) / std };
}

const LBFGS = { mid: 0.3, width: 0.5, noise: 0.01, iters: 15, pool: 200, keep: 5, climb: 25 };

/**
 * 'lbfgs': the formula is a Gaussian process fitted to the tested points. L-BFGS is used twice: for the likelihood over length
 * scales and noise, and for the log expected improvement over the inputs (exact gradients, box 0..1); the end is rounded to the grid.
 */
export function lbfgsPlan(ctx, opts = {}) {
  const { dims } = ctx;
  const o = { ...LBFGS, start: 6, ...opts };
  const categorical = dims.map((d) => d.categorical);
  const numeric = dims.map((d, i) => i).filter((i) => !categorical[i] && dims[i].count > 1);
  const mids = [...dims.map((d) => Math.log(d.categorical ? 1 : o.mid)), Math.log(o.noise)];
  const fitOpts = {
    mids,
    widths: [...dims.map(() => o.width), 2],
    lo: [...dims.map(() => Math.log(0.02)), Math.log(1e-5)],
    hi: [...dims.map(() => Math.log(10)), 0],
    iters: o.iters,
  };
  let known = null; // last result: only a second starting place for the next fit
  return withSpread(ctx, o.start, (rows, isSeen) => {
    const gp = fitSmoothGp(rows.map((r) => r.x), rows.map((r) => r.y), categorical, { ...fitOpts, starts: known ? [known, mids] : [mids] });
    known = gp.theta;
    // 分數有雜訊：以模型在已試點上的估計當「目前最好」，不用運氣好的那一次
    const best = Math.max(...rows.map((r) => gp.predict(r.x).mean));
    const value = (x) => {
      const { mean, std } = gp.predict(x);
      return logEi(mean, std, best).v;
    };
    const gm = new Float64Array(dims.length);
    const gs = new Float64Array(dims.length);
    const ends = startsFor(ctx, rows, value, o).map((from) => {
      if (!numeric.length) return from;
      const x = from.slice();
      const down = (z, g) => {
        numeric.forEach((i, a) => (x[i] = z[a]));
        const { mean, std } = gp.predict(x, gm, gs);
        const { v, dm, ds } = logEi(mean, std, best);
        numeric.forEach((i, a) => (g[a] = -(dm * gm[i] + ds * gs[i])));
        return -v;
      };
      const end = lbfgs(down, numeric.map((i) => from[i]), { lo: numeric.map(() => 0), hi: numeric.map(() => 1), maxIter: o.climb, tol: 1e-4 });
      return from.map((v, i) => (numeric.includes(i) ? end.x[numeric.indexOf(i)] : v));
    });
    return toGrid(ctx, ends, value, isSeen);
  });
}

// ───────────────────────── trust region (shared by lpPlan and convexPlan) ─────────────────────────

/**
 * Weighted data for a local model around `center`: the offset of every number in units of the region's radius, the weight of
 * every trial (falling with the distance; the bell widens until about `need` trials count) and the indicator columns that give
 * each other value of a categorical input its own level (the slopes come from the numbers only).
 */
function localRows({ dims }, rows, center, numeric, radius, need) {
  const far = rows.map((r) => ({
    r,
    d: numeric.map((i) => (r.x[i] - center.x[i]) / radius),
    off: dims.reduce((n, d, i) => n + (d.categorical && r.p[i] !== center.p[i] ? 1 : 0), 0),
  }));
  let width = 1;
  let list = [];
  for (let round = 0; round < 40; round++) {
    list = far.map((q) => ({ ...q, w: Math.exp(-0.5 * q.d.reduce((s, v) => s + v * v, 0) / (width * width * Math.max(1, numeric.length / 2))) * 0.3 ** q.off }));
    if (list.reduce((s, q) => s + q.w, 0) >= Math.min(need, 0.6 * rows.length)) break;
    width *= 1.25;
  }
  list = list.filter((q) => q.w > 1e-3);
  const others = [];
  dims.forEach((d, i) => {
    if (!d.categorical) return;
    const values = new Set(list.map((q) => q.r.p[i]));
    values.delete(center.p[i]);
    for (const k of [...values].sort((a, b) => a - b).slice(0, 6)) others.push([i, k]);
  });
  return { list, flags: list.map((q) => others.map(([i, k]) => (q.r.p[i] === k ? 1 : 0))) };
}

/** Normal equations of a weighted ridge regression: { G (row-major), h } for rows of features, targets and weights. */
function normalEquations(features, ys, ws, ridge) {
  const n = features[0].length;
  const G = new Float64Array(n * n);
  const h = new Float64Array(n);
  features.forEach((f, r) => {
    for (let i = 0; i < n; i++) {
      const a = ws[r] * f[i];
      h[i] += a * ys[r];
      for (let j = 0; j < n; j++) G[i * n + j] += a * f[j];
    }
  });
  for (let i = 0; i < n; i++) G[i * n + i] += ridge[i];
  return { G, h, n };
}

const TRUST = { radius: 0.2, least: 0.015, grow: 1.6, shrink: 0.7, zone: 0.1, apart: 0.2, poll: 5, fresh: 1, flat: 0.02 };

/**
 * Course of a trust-region method. Around the best trial (the center) lies a box of `radius`; propose() fits its model there and
 * solves for the best place inside. A better result moves the center and may widen the region, a worse one shrinks it. Once the
 * region has collapsed, its surroundings are closed and the search starts again elsewhere: at the best trial that has no better one
 * within `apart`, because the best trial outside the closed zone is mostly the slope of the same peak. Categorical inputs stay fixed inside a
 * region; their other values are tried at the center, the one with the best mean score first.
 * propose({ center, rows, numeric, radius, lo, hi }) -> { d (offset in units of the radius), value(d) } or null.
 */
function trustPlan(ctx, o, propose) {
  const { dims, sampler } = ctx;
  const numeric = dims.map((d, i) => i).filter((i) => !dims[i].categorical && dims[i].count > 1);
  const cats = dims.map((d, i) => i).filter((i) => dims[i].categorical && dims[i].count > 1);
  const closed = []; // centers of collapsed regions
  let run = null; // { radius, last: { key, kind, edge }, polled }
  let fresh = 0; // points still to be spread before a restart
  let spread = null;

  const distance = (a, b) => (cats.some((i) => a[i] !== b[i]) ? Infinity : numeric.reduce((m, i) => Math.max(m, Math.abs(a[i] - b[i])), 0));
  const open = (r) => r.ok && !closed.some((c) => distance(c, r.x) <= o.zone);
  const meanOf = (rows, i, k) => {
    const ys = rows.filter((r) => r.p[i] === k).map((r) => r.y);
    return ys.length ? ys.reduce((a, b) => a + b, 0) / ys.length : 0; // never tried: as good as the average
  };

  return withSpread(ctx, o.start, (rows, isSeen) => {
    const bestOpen = () => rows.filter((r) => open(r) && !(closed.length && rows.some((b) => b.y > r.y && distance(b.x, r.x) <= o.apart)))
      .reduce((a, r) => (!a || r.y > a.y ? r : a), null);
    // result of our last proposal, if it was tried: the radius follows from it
    if (run && run.last) {
      const { key, kind, edge, y0 } = run.last;
      const hit = rows.find((r) => r.p.join() === key);
      const old = rows.find((r) => r.p.join() === y0);
      if (hit && old && kind === 'step') {
        if (hit.ok && hit.y > old.y) run.radius = edge ? Math.min(0.5, run.radius * o.grow) : run.radius;
        else run.radius *= o.shrink;
      }
      run.last = null;
    }
    const closeRun = (center) => {
      closed.push(center.x);
      run = null;
      fresh = o.fresh;
      spread = null;
    };

    for (let guard = 0; guard < 6; guard++) {
      if (!run && fresh > 0 && closed.length) {
        // 重新開始前先補幾個平均分布的新點，才不會只在舊區域旁邊打轉
        spread ||= sampler.spread(o.fresh);
        fresh--;
        const p = spread();
        if (p) return p;
      }
      const center = bestOpen();
      if (!center) return (spread ||= sampler.spread(o.fresh))() || sampler.scan();
      run ||= { radius: o.radius, last: null, polled: new Set() };
      const send = (p, kind, edge = false) => {
        run.last = { key: p.join(), kind, edge, y0: center.p.join() };
        return p;
      };

      // other values of the categorical inputs at the center
      if (cats.length && (run.radius < o.radius || !numeric.length)) {
        const options = [];
        for (const i of cats) {
          for (let k = 0; k < dims[i].count; k++) {
            const p = center.p.map((v, j) => (j === i ? k : v));
            if (k === center.p[i] || run.polled.has(`${i}:${k}`) || isSeen(p)) continue;
            const near = rows.some((r) => r.p[i] === k && distance(r.x.map((v, j) => (j === i ? center.x[i] : v)), center.x) <= run.radius);
            if (!near) options.push({ i, k, p, v: meanOf(rows, i, k) });
          }
        }
        const next = options.sort((a, b) => b.v - a.v)[0];
        if (next && run.polled.size < o.poll * cats.length) {
          run.polled.add(`${next.i}:${next.k}`);
          return send(next.p, 'poll');
        }
      }

      const finest = numeric.reduce((m, i) => Math.min(m, 1 / (dims[i].count - 1)), 1);
      if (!numeric.length || run.radius < Math.max(o.least, 0.6 * finest)) {
        closeRun(center);
        continue;
      }
      // every number can move at least one step, also when the region is narrower than that
      const reach = numeric.map((i) => Math.max(run.radius, 1.001 / (dims[i].count - 1)));
      const lo = numeric.map((i, a) => Math.max(-reach[a], -center.x[i]) / run.radius);
      const hi = numeric.map((i, a) => Math.min(reach[a], 1 - center.x[i]) / run.radius);
      const model = propose({ center, rows, numeric, radius: run.radius, lo, hi });
      const place = (d) => {
        const x = center.x.slice();
        numeric.forEach((i, a) => (x[i] = clamp(center.x[i] + d[a] * run.radius, 0, 1)));
        return x;
      };
      const offset = (p) => {
        const x = placeOf(dims, p);
        return numeric.map((i) => (x[i] - center.x[i]) / run.radius);
      };
      const inside = (d) => d.every((v, a) => v >= lo[a] - 1e-6 && v <= hi[a] + 1e-6);
      // the wanted point, or the best untested one of the region by the model
      let p = pointOf(dims, place(model.d));
      if (isSeen(p)) {
        const list = [];
        const add = (q) => {
          const d = offset(q);
          if (inside(d) && !isSeen(q)) list.push({ q, v: model.value(d) });
        };
        const from = p;
        for (const i of numeric) for (const s of [-2, -1, 1, 2]) if (from[i] + s >= 0 && from[i] + s < dims[i].count) add(from.map((v, j) => (j === i ? v + s : v)));
        for (let n = 0; n < 40; n++) add(pointOf(dims, place(numeric.map((_, a) => lo[a] + ctx.rnd() * (hi[a] - lo[a])))));
        p = list.length ? list.reduce((a, b) => (b.v > a.v ? b : a)).q : null;
      }
      if (p) {
        const d = offset(p);
        return send(p, model.kind || 'step', d.some((v, a) => Math.abs(v) > 0.8 * reach[a] / run.radius));
      }
      closeRun(center); // nothing untested left in the region
    }
    return null;
  });
}

/**
 * Geometry check of a local model: when the trials around the center hardly vary in one direction, the slope there is a guess.
 * Returns that direction at full length (1 = radius, inside lo..hi, the side where the model is higher), otherwise null.
 */
function weakDirection(local, lo, hi, flat, value) {
  const n = lo.length;
  const C = Array.from({ length: n }, () => new Array(n).fill(0));
  let total = 0;
  for (const { d, w } of local.list) {
    total += w;
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) C[i][j] += w * d[i] * d[j];
  }
  const { values, vectors } = eigenSym(C);
  let k = 0;
  for (let i = 1; i < n; i++) if (values[i] < values[k]) k = i;
  if (values[k] / total >= flat) return null;
  const top = Math.max(...vectors[k].map(Math.abs));
  const ends = [1, -1].map((s) => vectors[k].map((v, i) => clamp((s * v) / top, lo[i], hi[i])));
  const long = ends.map((d) => Math.max(...d.map(Math.abs)));
  if (Math.min(...long) < 0.5) return ends[long[0] >= long[1] ? 0 : 1];
  return value(ends[0]) >= value(ends[1]) ? ends[0] : ends[1];
}

/**
 * 'lp': the formula is a linear model fitted to the trials around the best point (COBYLA style: no gradient, linear models,
 * a trust region that shrinks). The next point is the solution of a linear program, found with the simplex method: maximize the
 * slope subject to the input limits, the region's box, and a limit on the sum of all moves (keeps the corner from being too far).
 */
export function lpPlan(ctx, opts = {}) {
  const o = { ...TRUST, sum: 0.75, ridge: 0.02, need: 0.6, start: 6, ...opts };
  return trustPlan(ctx, o, ({ center, rows, numeric, radius, lo, hi }) => {
    const n = numeric.length;
    const local = localRows(ctx, rows, center, numeric, radius, o.need * (n + 2));
    const features = local.list.map((q, i) => [1, ...q.d, ...local.flags[i]]);
    const ridge = features[0].map((_, i) => (i === 0 ? 1e-9 : o.ridge));
    const { G, h, n: size } = normalEquations(features, local.list.map((q) => q.r.y), local.list.map((q) => q.w), ridge);
    const slope = Array.from(solveSpd(G, h, size).slice(1, n + 1));
    const value = (d) => d.reduce((p, v, i) => p + v * slope[i], 0);
    const weak = weakDirection(local, lo, hi, o.flat, value);
    if (weak) return { d: weak, value, kind: 'geometry' };
    // d = up - down with up, down >= 0
    const unit = (i, v) => Array.from({ length: 2 * n }, (_, j) => (j === i ? v : 0));
    const lp = solveLp({
      c: [...slope, ...slope.map((s) => -s)],
      A: [...hi.map((_, i) => unit(i, 1)), ...lo.map((_, i) => unit(n + i, 1)), new Array(2 * n).fill(1)],
      b: [...hi, ...lo.map((v) => -v), Math.max(1, o.sum * n)],
    });
    return { d: slope.map((_, i) => lp.x[i] - lp.x[n + i]), value };
  });
}

// ───────────────────────── concave quadratic model ─────────────────────────

/**
 * Least squares fit of y = c + g.d - d'Hd / 2 (+ flags) with H positive semidefinite, which makes the model concave. This is a
 * convex problem itself: accelerated projected gradient, the projection cuts the negative eigenvalues of H.
 * Returns { c, g, H (rows) }.
 */
export function fitConcave(ds, ys, ws, { flags = ds.map(() => []), ridge = 0.02, bend = 0.02, rounds = 200 } = {}) {
  const n = ds[0].length;
  const pairs = [];
  for (let i = 0; i < n; i++) for (let j = i; j < n; j++) pairs.push([i, j]);
  // off-diagonal entries carry sqrt(2), so that the projection is the nearest point also in these coordinates
  const features = ds.map((d, r) => [1, ...d, ...pairs.map(([i, j]) => (i === j ? -0.5 * d[i] * d[i] : -d[i] * d[j] * Math.SQRT1_2)), ...flags[r]]);
  const at = n + 1;
  const { G, h, n: size } = normalEquations(features, ys, ws, features[0].map((_, i) => (i === 0 ? 1e-9 : i >= at && i < at + pairs.length ? bend : ridge)));
  const matrix = (t) => {
    const H = Array.from({ length: n }, () => new Array(n).fill(0));
    pairs.forEach(([i, j], k) => (H[i][j] = H[j][i] = i === j ? t[at + k] : t[at + k] * Math.SQRT1_2));
    return H;
  };
  const project = (t) => {
    const { values, vectors } = eigenSym(matrix(t));
    if (values.every((v) => v >= 0)) return false;
    pairs.forEach(([i, j], k) => {
      let s = 0;
      for (let e = 0; e < n; e++) if (values[e] > 0) s += values[e] * vectors[e][i] * vectors[e][j];
      t[at + k] = i === j ? s : s * Math.SQRT2;
    });
    return true;
  };
  let t = solveSpd(G, h, size);
  if (project(t)) {
    let L = 0; // largest row sum: an upper limit of the largest eigenvalue
    for (let i = 0; i < size; i++) {
      let s = 0;
      for (let j = 0; j < size; j++) s += Math.abs(G[i * size + j]);
      L = Math.max(L, s);
    }
    let z = t.slice();
    let speed = 1;
    for (let round = 0; round < rounds; round++) {
      const next = new Float64Array(size);
      for (let i = 0; i < size; i++) {
        let s = -h[i];
        for (let j = 0; j < size; j++) s += G[i * size + j] * z[j];
        next[i] = z[i] - s / L;
      }
      project(next);
      const faster = (1 + Math.sqrt(1 + 4 * speed * speed)) / 2;
      let moved = 0;
      let back = 0;
      for (let i = 0; i < size; i++) {
        moved = Math.max(moved, Math.abs(next[i] - t[i]));
        back += (z[i] - next[i]) * (next[i] - t[i]);
      }
      const push = back > 0 ? 0 : (speed - 1) / faster; // restart the momentum when it points uphill
      z = next.map((v, i) => v + push * (v - t[i]));
      speed = back > 0 ? 1 : faster;
      t = next;
      if (moved < 1e-9) break;
    }
  }
  return { c: t[0], g: Array.from(t.slice(1, n + 1)), H: matrix(t) };
}

/**
 * 'convex': the formula is a concave quadratic (Hessian forced negative semidefinite) fitted to the trials around the best point.
 * Its maximum inside the input limits and the trust region is a convex problem with one answer, found by the active-set solver;
 * the answer only counts when its KKT residual is below KKT_LIMIT.
 */
const KKT_LIMIT = 1e-6;
export function convexPlan(ctx, opts = {}) {
  const o = { ...TRUST, need: 0.6, ridge: 0.02, bend: 0.02, start: 6, ...opts };
  return trustPlan(ctx, o, ({ center, rows, numeric, radius, lo, hi }) => {
    const n = numeric.length;
    const local = localRows(ctx, rows, center, numeric, radius, o.need * ((n + 1) * (n + 2)) / 2);
    const { g, H } = fitConcave(local.list.map((q) => q.d), local.list.map((q) => q.r.y), local.list.map((q) => q.w), { flags: local.flags, ridge: o.ridge, bend: o.bend });
    const value = (d) => d.reduce((p, v, i) => p + v * (g[i] - 0.5 * H[i].reduce((s, a, j) => s + a * d[j], 0)), 0);
    const weak = weakDirection(local, lo, hi, o.flat, value);
    if (weak) return { d: weak, value, kind: 'geometry' };
    const best = solveBoxQp({ H, g, lo, hi });
    // not solved to the limit (never seen in the tests): follow the slope instead of trusting the answer
    return best.residual <= KKT_LIMIT ? { d: best.x, value } : { d: g.map((v, i) => (v > 0 ? hi[i] : v < 0 ? lo[i] : 0)), value };
  });
}
