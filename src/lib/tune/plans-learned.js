/**
 * Pine auto-tune: two search plans that were trained beforehand (pure, no dependencies, node-testable).
 *
 *   transformerPlan - a small attention network that has seen many random score surfaces. It reads the tested points and
 *                     predicts mean and spread at untested ones; proposal = highest Expected Improvement
 *   rlPlan          - a policy trained by reinforcement learning (actor-critic) on many artificial tuning runs. It looks at
 *                     facts about the run so far and picks the next search move
 *
 * 20-80 trials are far too few to train either of them, so the weights are fixed (learned-weights.js, see the header there).
 * Interface as cnnPlan in search.js: xxxPlan({ rnd, dims, sampler, remaining, trials }) -> (isSeen) -> point | null.
 * The state is read from trials() at every call. All randomness comes from rnd: same seed, same proposals.
 * A trial may carry scores: [n1, n2, ...] (one per symbol, null = failed there); both plans also work without it.
 */
import { gaussian } from './surrogate.js';
import { TRANSFORMER, POLICY } from './learned-weights.js';

const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const MAX_DIMS = 4;

// ───────────────────────── weights ─────────────────────────

/** { shapes: [[name, rows, cols, scale], ...], data: base64 of little-endian int16 } -> { name: Float64Array } */
export function decodeWeights({ shapes, data }) {
  const text = atob(data);
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  const view = new DataView(bytes.buffer);
  const out = {};
  let at = 0;
  for (const [name, rows, cols, scale] of shapes) {
    const w = new Float64Array(rows * cols);
    for (let i = 0; i < w.length; i++, at += 2) w[i] = view.getInt16(at, true) * scale;
    out[name] = w;
  }
  if (at !== bytes.length) throw new Error('learned-weights: size mismatch');
  return out;
}

// ───────────────────────── attention network (only the forward pass) ─────────────────────────

/** C(n x p) += A(n x m) * B(m x p), four rows of B per pass. xo = offset, xs = row length of X. */
function mul(C, co, cs, A, ao, as, B, bo, bs, n, m, p) {
  for (let i = 0; i < n; i++) {
    const c = co + i * cs;
    const a = ao + i * as;
    let k = 0;
    for (; k + 3 < m; k += 4) {
      const a0 = A[a + k];
      const a1 = A[a + k + 1];
      const a2 = A[a + k + 2];
      const a3 = A[a + k + 3];
      const b0 = bo + k * bs;
      const b1 = b0 + bs;
      const b2 = b1 + bs;
      const b3 = b2 + bs;
      for (let j = 0; j < p; j++) C[c + j] += a0 * B[b0 + j] + a1 * B[b1 + j] + a2 * B[b2 + j] + a3 * B[b3 + j];
    }
    for (; k < m; k++) {
      const a0 = A[a + k];
      const b0 = bo + k * bs;
      for (let j = 0; j < p; j++) C[c + j] += a0 * B[b0 + j];
    }
  }
}

const BLOCK = 64; // queries per pass
const GMAX = 8;

/**
 * createTransformer(TRANSFORMER) -> { shape, context(points, ys, dims) -> predict }
 * points = index arrays, ys = standardized scores, dims = [{ count, categorical }].
 * predict(queries) -> { mean, std } (Float64Arrays), in the units of ys. The order of the points does not matter.
 *
 * Tested points attend to each other, queries attend to the tested points. Attention logit = q.k / sqrt - sum_d g_d * dist_d^2,
 * where g comes from the asking token itself: the network learns how far to look along each input.
 */
export function createTransformer(spec) {
  const { F, d, H, ff, L } = spec.shape;
  const w = decodeWeights(spec);
  const dh = d / H;
  const gw = MAX_DIMS * H;
  const scale = 1 / Math.sqrt(dh);

  const normTo = (src, dst, gain, T) => {
    for (let i = 0; i < T; i++) {
      let s = 0;
      for (let j = 0; j < d; j++) s += src[i * d + j] * src[i * d + j];
      const q = 1 / Math.sqrt(s / d + 1e-6);
      for (let j = 0; j < d; j++) dst[i * d + j] = src[i * d + j] * q * gain[j];
    }
  };
  const fillRows = (dst, bias, T) => {
    for (let i = 0; i < T; i++) dst.set(bias, i * bias.length);
  };

  return {
    shape: spec.shape,
    context(points, ys, dims) {
      const n = points.length;
      const used = Array.from({ length: MAX_DIMS }, (_, e) => (dims[e] && dims[e].count > 1 ? dims[e] : null));
      const top = Math.max(...ys);
      const size = Math.log(n) / 4;
      const cap = Math.max(n, BLOCK);
      const X = new Float64Array(cap * F);
      const D2 = new Float64Array(cap * MAX_DIMS * n);
      const h = new Float64Array(cap * d);
      const N = new Float64Array(cap * d);
      const Q = new Float64Array(cap * d);
      const O = new Float64Array(cap * d);
      const G = new Float64Array(cap * gw);
      const U = new Float64Array(cap * ff);
      const A = new Float64Array(n);
      const out = new Float64Array(cap * 2);
      const cache = []; // per layer: keys (transposed) and values of the tested points

      /** Runs T tokens; ys = null for queries. Tested points fill the cache on the way. */
      const run = (list, scores) => {
        const T = list.length;
        X.fill(0, 0, T * F);
        for (let i = 0; i < T; i++) {
          const o = i * F;
          const y = scores ? scores[i] : 0;
          for (let e = 0; e < MAX_DIMS; e++) {
            const dim = used[e];
            const b = (i * MAX_DIMS + e) * n;
            if (!dim) {
              D2.fill(0, b, b + n);
              continue;
            }
            const k = list[i][e];
            X[o + 8 + e] = 1;
            if (dim.categorical) {
              X[o + 12 + e] = 1;
              for (let j = 0; j < n; j++) D2[b + j] = k === points[j][e] ? 0 : 1;
              continue;
            }
            const span = 1 / (dim.count - 1);
            const x = 2 * k * span - 1;
            X[o + e] = x;
            X[o + 4 + e] = x * x;
            X[o + 16 + e] = x * y;
            for (let j = 0; j < n; j++) D2[b + j] = ((k - points[j][e]) * span) ** 2;
          }
          X[o + 20] = y;
          X[o + 21] = y * y * 0.3;
          X[o + 22] = scores ? y - top : 0;
          X[o + 23] = scores ? 0 : 1;
          X[o + 24] = size;
        }
        fillRows(h, w.be, T);
        mul(h, 0, d, X, 0, F, w.We, 0, d, T, F, d);
        for (let l = 0; l < L; l++) {
          normTo(h, N, w['n1' + l], T);
          if (scores) {
            const K = new Float64Array(n * d);
            const V = new Float64Array(n * d);
            const KT = new Float64Array(n * d);
            mul(K, 0, d, N, 0, d, w['Wk' + l], 0, d, n, d, d);
            mul(V, 0, d, N, 0, d, w['Wv' + l], 0, d, n, d, d);
            for (let i = 0; i < n; i++) for (let j = 0; j < d; j++) KT[j * n + i] = K[i * d + j] * scale;
            cache[l] = { KT, V };
          }
          const { KT, V } = cache[l];
          Q.fill(0, 0, T * d);
          O.fill(0, 0, T * d);
          mul(Q, 0, d, N, 0, d, w['Wq' + l], 0, d, T, d, d);
          fillRows(G, w['bg' + l], T);
          mul(G, 0, gw, N, 0, d, w['Wg' + l], 0, gw, T, d, gw);
          for (let i = 0; i < T * gw; i++) G[i] = -Math.exp(Math.min(GMAX, G[i]));
          for (let i = 0; i < T; i++) {
            for (let q = 0; q < H; q++) {
              A.fill(0);
              mul(A, 0, n, Q, i * d + q * dh, d, KT, q * dh * n, n, 1, dh, n);
              mul(A, 0, n, G, i * gw + q * MAX_DIMS, gw, D2, i * MAX_DIMS * n, n, 1, MAX_DIMS, n);
              let peak = -Infinity;
              for (let j = 0; j < n; j++) if (A[j] > peak) peak = A[j];
              let sum = 0;
              for (let j = 0; j < n; j++) {
                const v = A[j] - peak;
                A[j] = v < -30 ? 0 : Math.exp(v);
                sum += A[j];
              }
              for (let j = 0; j < n; j++) A[j] /= sum;
              mul(O, i * d + q * dh, d, A, 0, n, V, q * dh, d, 1, n, dh);
            }
          }
          mul(h, 0, d, O, 0, d, w['Wo' + l], 0, d, T, d, d);
          normTo(h, N, w['n2' + l], T);
          fillRows(U, w['b1' + l], T);
          mul(U, 0, ff, N, 0, d, w['W1' + l], 0, ff, T, d, ff);
          for (let i = 0; i < T * ff; i++) if (U[i] < 0) U[i] = 0;
          mul(h, 0, d, U, 0, ff, w['W2' + l], 0, d, T, ff, d);
        }
        if (scores) return;
        normTo(h, N, w.nf, T);
        fillRows(out, w.by, T);
        mul(out, 0, 2, N, 0, d, w.Wy, 0, 2, T, d, 2);
      };

      run(points, ys);
      return (queries) => {
        const mean = new Float64Array(queries.length);
        const std = new Float64Array(queries.length);
        for (let from = 0; from < queries.length; from += BLOCK) {
          const part = queries.slice(from, from + BLOCK);
          run(part, null);
          part.forEach((_, i) => {
            mean[from + i] = out[i * 2];
            std[from + i] = Math.exp(3.5 * Math.tanh(out[i * 2 + 1] / 7)); // the output is a log variance with a soft limit of 7
          });
        }
        return { mean, std };
      };
    },
  };
}

// ───────────────────────── reading the trials ─────────────────────────

/** Scores -> mean 0, spread 1; null = as bad as the worst; constant scores -> all 0. Safe for huge numbers. */
function standardized(scores) {
  const big = scores.reduce((m, s) => (fin(s) ? Math.max(m, Math.abs(s)) : m), 0);
  if (!(big > 0)) return scores.map(() => 0);
  const ok = scores.filter(fin).map((s) => s / big);
  const worst = Math.min(...ok);
  const ys = scores.map((s) => (fin(s) ? s / big : worst));
  const mean = ys.reduce((p, c) => p + c, 0) / ys.length;
  const sd = Math.sqrt(ys.reduce((p, c) => p + (c - mean) ** 2, 0) / ys.length);
  if (!(sd > 1e-12)) return ys.map(() => 0);
  return ys.map((y) => Math.max(-3, (y - mean) / sd));
}

const pointsOf = (dims, seen) => seen.map((t) => dims.map((d) => d.indexOf(t.values[d.name])));

const MAX_COLUMNS = 6; // more symbols are averaged in groups, so that a proposal stays fast

/**
 * What the network learns from: [{ rows, ys }], rows = indexes into seen. One entry per symbol when most scored trials carry
 * `scores`, otherwise one entry with isScore.
 */
export function scoreColumns(seen) {
  const all = seen.map((_, i) => i);
  const single = [{ rows: all, ys: standardized(seen.map((t) => t.isScore)) }];
  const scored = seen.filter((t) => fin(t.isScore));
  const has = (t) => Array.isArray(t.scores) && t.scores.length > 1;
  if (!scored.length || scored.filter(has).length * 2 < scored.length) return single;
  const width = Math.max(...scored.filter(has).map((t) => t.scores.length));
  const rows = all.filter((i) => has(seen[i]) || !fin(seen[i].isScore));
  const columns = [];
  for (let s = 0; s < width; s++) {
    const raw = rows.map((i) => (has(seen[i]) ? seen[i].scores[s] : null));
    if (raw.filter(fin).length > 1) columns.push(standardized(raw));
  }
  if (!columns.length) return single;
  const groups = Array.from({ length: Math.min(MAX_COLUMNS, columns.length) }, () => []);
  columns.forEach((c, i) => groups[i % groups.length].push(c));
  return groups.map((g) => ({ rows, ys: rows.map((_, r) => g.reduce((p, c) => p + c[r], 0) / g.length) }));
}

// ───────────────────────── 'transformer' ─────────────────────────

const POOL = 450; // candidates per proposal (a smaller space is rated completely)
const CLIMBS = 3; // then look around the best few candidates
const CLIMB_ROUNDS = 3;

/** Log of the Expected Improvement; far below the best only the order counts. */
function logImprovement(mean, std, best) {
  const z = (mean - best) / std;
  if (z < -5) return Math.log(std) - 0.5 * z * z - 2 * Math.log(-z) - 0.919;
  const t = 1 / (1 + 0.3275911 * Math.abs(z) * Math.SQRT1_2); // Abramowitz-Stegun 7.1.26
  const tail = 0.5 * t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * Math.exp(-0.5 * z * z);
  return Math.log(Math.max(1e-300, std * (z * (z > 0 ? 1 - tail : tail) + 0.3989423 * Math.exp(-0.5 * z * z))));
}

/** Untested candidates: the whole space when it is small, otherwise random points and points near the best ones. */
function candidates({ dims, sampler }, best, isSeen, size) {
  const out = new Map();
  const add = (p) => {
    if (!isSeen(p)) out.set(p.join(), p);
  };
  if (sampler.total <= size) {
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
  for (let n = 0; n < size; n++) {
    if (best.length && n % 2) add(sampler.nearPoint(best[(n >> 1) % Math.min(5, best.length)], n % 4 === 1 ? 0.1 : 0.03));
    else add(sampler.randomPoint());
  }
  return [...out.values()];
}

/** Points that differ from p in one input: one step, about 2 % and about 7 % of the range; a few other options. */
function around(dims, p) {
  const out = [];
  dims.forEach((d, i) => {
    const steps = d.categorical ? Array.from({ length: Math.min(6, d.count) }, (_, k) => k - p[i]) : [1, 0.02 * d.count, 0.07 * d.count].flatMap((s) => [Math.ceil(s), -Math.ceil(s)]);
    for (const s of new Set(steps)) {
      if (!s || p[i] + s < 0 || p[i] + s >= d.count) continue;
      const q = p.slice();
      q[i] += s;
      out.push(q);
    }
  });
  return out;
}

let network = null; // decoded on first use

/** 'transformer': an even spread until `start` trials are known, then the candidate with the highest Expected Improvement. */
export function transformerPlan(ctx, opts = {}) {
  const { dims, sampler, remaining, trials } = ctx;
  const o = { pool: POOL, start: 4, ...opts };
  const first = Math.max(1, Math.min(o.start, Math.ceil(remaining / 2)));
  const spread = sampler.spread(first);
  return (isSeen) => {
    const seen = trials();
    // 全部沒有分數時沒東西可參考，繼續平均撒點
    if (seen.length <= first || !seen.some((t) => fin(t.isScore))) return spread();
    network ||= createTransformer(TRANSFORMER);
    const points = pointsOf(dims, seen);
    const columns = scoreColumns(seen);
    const models = columns.map((c) => network.context(c.rows.map((r) => points[r]), c.ys, dims));
    const S = models.length;
    // 各商品的誤差只有一部分互相獨立，所以平均後的不確定度只縮小一些
    const shrink = Math.sqrt((1 + (S - 1) * 0.5) / S);
    const predict = (list) => {
      const mean = new Float64Array(list.length);
      const std = new Float64Array(list.length);
      for (const model of models) {
        const r = model(list);
        for (let i = 0; i < list.length; i++) {
          mean[i] += r.mean[i] / S;
          std[i] += (r.std[i] * shrink) / S;
        }
      }
      return { mean, std };
    };
    // 分數有雜訊：以模型在已試點上的估計當「目前最好」，不用運氣好的那一次
    const best = Math.max(...predict(points).mean);
    const rate = (list) => {
      const { mean, std } = predict(list);
      return list.map((p, i) => ({ p, v: logImprovement(mean[i], std[i], best) }));
    };
    const ranked = seen.map((t, i) => ({ s: t.isScore, p: points[i] })).filter((r) => fin(r.s)).sort((a, b) => b.s - a.s).map((r) => r.p);
    const size = Math.max(100, Math.round(o.pool / S));
    let tops = rate(candidates(ctx, ranked, isSeen, size)).sort((a, b) => b.v - a.v).slice(0, CLIMBS);
    if (!tops.length) return sampler.scan();
    if (sampler.total <= size) return tops[0].p;
    const known = new Set();
    for (let round = 0; round < CLIMB_ROUNDS; round++) {
      const next = [];
      for (const t of tops) {
        for (const q of around(dims, t.p)) {
          const key = q.join();
          if (known.has(key) || isSeen(q)) continue;
          known.add(key);
          next.push(q);
        }
      }
      if (!next.length) break;
      const bar = tops[0].v;
      tops = [...tops, ...rate(next)].sort((a, b) => b.v - a.v).slice(0, CLIMBS);
      if (!(tops[0].v > bar)) break;
    }
    return tops[0].p;
  };
}

// ───────────────────────── 'rl' ─────────────────────────

/** What the policy may do. The order is fixed: it belongs to the trained weights. */
export const MOVES = Object.freeze([
  'newArea', 'near20', 'near7', 'near2', 'nearTop', 'mix', 'line', 'oneNear', 'oneAny', 'quadratic', 'modelWide', 'modelNarrow',
]);
export const FACTS = 16;

/** 0..1 position of an index; options keep their index (only equal or different counts there). */
const unitOf = (dims, p) => p.map((k, i) => (dims[i].categorical ? k : dims[i].count > 1 ? k / (dims[i].count - 1) : 0));

/** Squared distance of two unit positions; two different options are 0.5 apart. */
function dist2(dims, a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) {
    if (!dims[i].categorical) s += (a[i] - b[i]) * (a[i] - b[i]);
    else if (a[i] !== b[i]) s += 0.25;
  }
  return s;
}

/** Everything a move or the policy needs to know: points, unit positions, standardized scores, scored rows (best first). */
export function runState(dims, points, scores) {
  const ys = standardized(scores);
  const order = scores.map((_, i) => i).filter((i) => fin(scores[i])).sort((a, b) => scores[b] - scores[a]);
  return { points, units: points.map((p) => unitOf(dims, p)), scores, ys, order };
}

/** The policy's view of a run: FACTS numbers of about -1..1. total = all trials of the run, done and still to come. */
export function factsOf(dims, state, total) {
  const { units, scores, ys, order } = state;
  const n = scores.length;
  const x = new Float64Array(FACTS);
  const top = order[0];
  let best = -Infinity;
  let last = 0;
  let wins = 0;
  scores.forEach((s, i) => {
    if (!fin(s) || s <= best) return;
    best = s;
    last = i;
    if (i >= n - 8 && i > 0) wins++;
  });
  const since = n - 1 - last;
  const dist = units.map((u) => Math.sqrt(dist2(dims, u, units[top])));
  let nearest = 1;
  let close = 0;
  let rough = 0;
  for (let i = 0; i < n; i++) {
    if (i !== top) nearest = Math.min(nearest, dist[i]);
    if (dist[i] < 0.1) close++;
    let at = -1;
    let d = Infinity;
    for (let j = 0; j < n; j++) {
      const q = j === i ? Infinity : dist2(dims, units[i], units[j]);
      if (q < d) {
        d = q;
        at = j;
      }
    }
    if (at >= 0) rough += Math.abs(ys[i] - ys[at]) / (0.2 + Math.sqrt(d));
  }
  const five = order.slice(1, 5);
  x[0] = 2 * Math.min(1, n / total) - 1;
  x[1] = Math.log(1 + Math.max(0, total - n)) / 3 - 0.7;
  x[2] = since / total;
  x[3] = Math.exp(-since / 4);
  x[4] = ys[top] / 2 - 1;
  x[5] = order.length > 1 ? Math.min(2, ys[top] - ys[order[1]]) : 0;
  x[6] = five.length ? five.reduce((s, i) => s + dist[i], 0) / five.length : 1;
  x[7] = Math.log(nearest + 0.003) / 3 + 1;
  x[8] = close / n;
  x[9] = Math.log(0.1 + rough / n) / 2;
  x[10] = wins / 4;
  x[11] = 1 - order.length / n;
  x[12] = dims.length / 2 - 1.25;
  x[13] = dims.filter((d) => d.categorical).length / dims.length;
  x[14] = dims.reduce((s, d) => s + Math.log(d.count), 0) / 10 - 1;
  x[15] = ys.slice(-5).reduce((s, y) => s + y, 0) / Math.min(5, n);
  return x;
}

/** Solves A x = b for a symmetric positive A (n x n, row by row); returns { L, x }. L is the Cholesky factor. */
function solve(A, b, n) {
  const L = Float64Array.from(A);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j <= i; j++) {
      let s = L[i * n + j];
      for (let k = 0; k < j; k++) s -= L[i * n + k] * L[j * n + k];
      L[i * n + j] = i === j ? Math.sqrt(Math.max(1e-10, s)) : s / L[j * n + j];
    }
  }
  const x = Float64Array.from(b);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < i; k++) x[i] -= L[i * n + k] * x[k];
    x[i] /= L[i * n + i];
  }
  for (let i = n - 1; i >= 0; i--) {
    for (let k = i + 1; k < n; k++) x[i] -= L[k * n + i] * x[k];
    x[i] /= L[i * n + i];
  }
  return { L, x };
}

const matern = (d2, length) => {
  const r = Math.sqrt(5 * d2) / length;
  return (1 + r + (r * r) / 3) * Math.exp(-r);
};
const MODEL_NOISE = 0.05;
const MODEL_POOL = 160;

/** makeMove(k, state, isSeen) -> untested point (null only when all are tested). k = index into MOVES. */
export function createMoves({ dims, sampler, rnd }) {
  const clampTo = (d, v) => Math.min(d.count - 1, Math.max(0, Math.round(v)));
  const pickTop = (s, n) => s.points[s.order[Math.floor(rnd() * Math.min(n, s.order.length))]];

  /** Smoothing model with one fixed length: the untested candidate with the highest Expected Improvement. */
  const model = (s, isSeen, length) => {
    const n = s.units.length;
    const K = new Float64Array(n * n);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j <= i; j++) K[i * n + j] = K[j * n + i] = matern(dist2(dims, s.units[i], s.units[j]), length) + (i === j ? MODEL_NOISE : 0);
    }
    const { L, x: alpha } = solve(K, s.ys, n);
    // K * alpha = ys, so the model's own value at a tested point is ys - noise * alpha
    let best = -Infinity;
    for (let i = 0; i < n; i++) best = Math.max(best, s.ys[i] - MODEL_NOISE * alpha[i]);
    const v = new Float64Array(n);
    // the variance only shrinks while it is added up: stop as soon as the candidate cannot pass `bar`
    const rate = (p, bar) => {
      const u = unitOf(dims, p);
      let mean = 0;
      for (let i = 0; i < n; i++) {
        v[i] = matern(dist2(dims, u, s.units[i]), length);
        mean += v[i] * alpha[i];
      }
      let rest = 1;
      for (let i = 0; i < n; i++) {
        if (i % 16 === 0 && logImprovement(mean, Math.sqrt(Math.max(1e-6, rest)), best) <= bar) return -Infinity;
        const row = i * n;
        let q = v[i];
        for (let k = 0; k < i; k++) q -= L[row + k] * v[k];
        v[i] = q / L[row + i];
        rest -= v[i] * v[i];
      }
      return logImprovement(mean, Math.sqrt(Math.max(1e-6, rest)), best);
    };
    let top = null;
    let high = -Infinity;
    const test = (p) => {
      if (isSeen(p)) return;
      const r = rate(p, high);
      if (r > high) {
        high = r;
        top = p;
      }
    };
    for (const p of candidates({ dims, sampler }, s.order.slice(0, 5).map((i) => s.points[i]), isSeen, MODEL_POOL)) test(p);
    if (top && sampler.total > MODEL_POOL) for (let round = 0; round < 2; round++) around(dims, top).forEach(test);
    return top;
  };

  /** Top of a parabola per input, fitted to all points, the near ones counting more; at most 0.25 away from the best. */
  const quadratic = (s) => {
    const free = dims.map((_, i) => i).filter((i) => !dims[i].categorical && dims[i].count > 2);
    const at = s.order[0];
    const m = 1 + 2 * free.length;
    if (!free.length || s.units.length < m) return null;
    const A = new Float64Array(m * m);
    const b = new Float64Array(m);
    const row = new Float64Array(m);
    s.units.forEach((u, r) => {
      const w = Math.exp(-dist2(dims, u, s.units[at]) / 0.08);
      row[0] = 1;
      free.forEach((i, e) => {
        const x = u[i] - s.units[at][i];
        row[1 + 2 * e] = x;
        row[2 + 2 * e] = x * x;
      });
      for (let i = 0; i < m; i++) {
        b[i] += w * row[i] * s.ys[r];
        for (let j = 0; j < m; j++) A[i * m + j] += w * row[i] * row[j];
      }
    });
    for (let i = 0; i < m; i++) A[i * m + i] += 1e-3;
    const { x } = solve(A, b, m);
    const p = s.points[at].slice();
    free.forEach((i, e) => {
      const slope = x[1 + 2 * e];
      const curve = x[2 + 2 * e];
      const go = curve < -1e-3 ? -slope / (2 * curve) : 0.1 * Math.sign(slope);
      p[i] = clampTo(dims[i], p[i] + Math.max(-0.25, Math.min(0.25, go)) * (dims[i].count - 1));
    });
    return p;
  };

  const one = (s, k, isSeen) => {
    const best = s.points[s.order[0]];
    switch (MOVES[k]) {
      case 'newArea': {
        let far = null;
        let most = -1;
        for (let t = 0; t < 24; t++) {
          const p = sampler.randomPoint();
          const u = unitOf(dims, p);
          let d = Infinity;
          for (const v of s.units) d = Math.min(d, dist2(dims, u, v));
          if (d > most) {
            most = d;
            far = p;
          }
        }
        return far;
      }
      case 'near20': return sampler.nearPoint(best, 0.2);
      case 'near7': return sampler.nearPoint(best, 0.07);
      case 'near2': return sampler.nearPoint(best, 0.02);
      case 'nearTop': return sampler.nearPoint(pickTop(s, 5), 0.08);
      case 'mix': {
        const other = pickTop(s, 4);
        const t = rnd();
        return best.map((v, i) => (dims[i].categorical ? (rnd() < 0.5 ? v : other[i]) : clampTo(dims[i], v + (rnd() < 0.5 ? t : rnd()) * (other[i] - v) + gaussian(rnd))));
      }
      case 'line': {
        const from = pickTop(s, 6);
        const t = 0.2 + rnd();
        return best.map((v, i) => (dims[i].categorical ? v : clampTo(dims[i], v + t * (v - from[i]) + gaussian(rnd))));
      }
      case 'oneNear':
      case 'oneAny': {
        const i = Math.floor(rnd() * dims.length);
        const q = MOVES[k] === 'oneNear' && !dims[i].categorical ? sampler.nearPoint(best, 0.15) : sampler.randomPoint();
        return best.map((v, j) => (j === i ? q[j] : v));
      }
      case 'quadratic': return quadratic(s);
      case 'modelWide': return model(s, isSeen, 0.6);
      default: return model(s, isSeen, 0.2);
    }
  };

  return (k, s, isSeen) => {
    const p = one(s, k, isSeen);
    if (p && !isSeen(p)) return p;
    // 這一步沒有新的點：從它（或目前最好的點）附近慢慢往外找
    let radius = 0.01;
    for (let t = 0; t < 20; t++, radius *= 1.3) {
      const q = sampler.nearPoint(p || s.points[s.order[0]], radius);
      if (!isSeen(q)) return q;
    }
    return sampler.scan();
  };
}

/** createPolicy(weights) -> (facts) -> probability of each move. Two tanh layers. */
export function createPolicy(w) {
  const layer = (x, W, b) => {
    const y = Float64Array.from(b);
    for (let i = 0; i < x.length; i++) for (let j = 0; j < y.length; j++) y[j] += x[i] * W[i * y.length + j];
    return y;
  };
  return (facts) => {
    const y = layer(layer(layer(facts, w.W1, w.b1).map(Math.tanh), w.W2, w.b2).map(Math.tanh), w.W3, w.b3);
    const top = Math.max(...y);
    const e = y.map((v) => Math.exp(v - top));
    const sum = e.reduce((s, v) => s + v, 0);
    return e.map((v) => v / sum);
  };
}

let policy = null; // decoded on first use

/** 'rl': an even spread until `start` trials are known, then the trained policy draws the next move. */
export function rlPlan(ctx, opts = {}) {
  const { dims, sampler, remaining, trials, rnd } = ctx;
  const o = { start: dims.length + 3, sharpen: 1, ...opts };
  const first = Math.max(1, Math.min(o.start, Math.ceil(remaining / 2)));
  const total = trials().length + remaining;
  const spread = sampler.spread(first);
  const move = createMoves(ctx);
  return (isSeen) => {
    const seen = trials();
    if (seen.length <= first || !seen.some((t) => fin(t.isScore))) return spread();
    policy ||= createPolicy(decodeWeights(POLICY));
    const state = runState(dims, pointsOf(dims, seen), seen.map((t) => t.isScore));
    const probs = policy(factsOf(dims, state, Math.max(total, seen.length + 1))).map((p) => p ** o.sharpen);
    let x = rnd() * probs.reduce((s, p) => s + p, 0);
    let k = 0;
    while (k < probs.length - 1 && (x -= probs[k]) >= 0) k++;
    return move(k, state, isSeen);
  };
}
