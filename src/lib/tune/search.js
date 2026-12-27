/**
 * Pine auto-tune: search plan and final selection (pure, node-testable).
 *
 * Order (T6): baseline -> AI candidates -> grid of 5 levels per input (seeded random sample when it would use more than
 * half of the remaining budget) -> refine +-1 step around the top 3 by IS score. Identical value sets are never run twice.
 * The grid is the default; opts.method picks another way to spend the trials after the AI candidates:
 *   'montecarlo' = Latin-hypercube samples over every allowed step, then samples closer and closer around the best points
 *   'cnn'        = a few Latin-hypercube samples, then the point a small neural network (surrogate.js) finds most promising
 *   'rnn' 'bayes' 'gbdt'         = the same idea with another model (plans-model.js)
 *   'cmaes' 'ga' 'de' 'pso'      = a small population that moves towards the good points (plans-evolve.js)
 *   'adam' 'lbfgs' 'lp' 'convex' = fit a formula to the tested points, then solve that formula (plans-gradient.js)
 *   'transformer' 'rl'           = trained beforehand on artificial score surfaces, weights shipped (plans-learned.js)
 *   'auto'       = several of them take turns; the ones that keep finding better points get more turns
 * Selection (T7) ranks by IS only; OOS is only a veto / overfit check and is never part of the ranking.
 *
 * input = { name, type: 'int'|'float'|'bool'|'options', min?, max?, step?, defval, options? }
 */

import { normalizeWeights, objective, checkTargets, normalizeTargets } from './score.js';
import { countBeats } from './symbols.js';
import { encodePoint, createEnsemble, standardize, gaussian } from './surrogate.js';
import { rnnPlan, bayesPlan, gbdtPlan } from './plans-model.js';
import { cmaesPlan, gaPlan, dePlan, psoPlan } from './plans-evolve.js';
import { adamPlan, lbfgsPlan, lpPlan, convexPlan } from './plans-gradient.js';
import { transformerPlan, rlPlan } from './plans-learned.js';

export const MAX_TUNE_INPUTS = 4;
export const SEARCH_METHODS = Object.freeze(['grid', 'montecarlo', 'cnn', 'rnn', 'bayes', 'gbdt', 'cmaes', 'ga', 'de', 'pso', 'adam', 'lbfgs', 'lp', 'convex', 'transformer', 'rl', 'auto']);
export const GRID_LEVELS = 5;
export const REFINE_TOP = 3;

const fin = (v) => typeof v === 'number' && Number.isFinite(v);

// ───────────────────────── numbers ─────────────────────────

const clean = (v) => Number(v.toPrecision(12)); // drop float noise (0.1+0.2)
const decimalsOf = (step) => {
  const s = String(step);
  if (s.includes('e-')) return Number(s.split('e-')[1]) + (s.split('e-')[0].split('.')[1] || '').length;
  return (s.split('.')[1] || '').length;
};

/** Numeric range of an int/float input: explicit min/max, else [defval/2, defval*2] (int: >= 1). */
export function rangeOf(input) {
  const isInt = input.type === 'int';
  let lo = Number(input.min);
  let hi = Number(input.max);
  const d = Number(input.defval);
  const hasLo = input.min !== undefined && input.min !== null && fin(lo);
  const hasHi = input.max !== undefined && input.max !== null && fin(hi);
  if (!hasLo || !hasHi) {
    const a = fin(d) ? d / 2 : 0;
    const b = fin(d) ? d * 2 : 1;
    if (!hasLo) lo = Math.min(a, b);
    if (!hasHi) hi = Math.max(a, b);
    if (isInt) {
      if (!hasLo) lo = Math.max(1, Math.round(lo));
      if (!hasHi) hi = Math.max(lo, Math.round(hi));
    }
  }
  if (lo > hi) [lo, hi] = [hi, lo];
  return { lo, hi };
}

/** Step used for rounding levels and for the +-1 step refinement. */
export function stepOf(input) {
  const s = Number(input.step);
  if (fin(s) && s > 0) return s;
  if (input.type === 'int') return 1;
  // 以實際搜尋的範圍決定間距；範圍有縮小時取 1／2／5 開頭的整齊數字
  const full = rangeOf(input);
  const { lo, hi } = gridRangeOf(input);
  const sp = (hi - lo) / 20;
  if (!(sp > 0)) return 1;
  if (lo === full.lo && hi === full.hi) return clean(sp);
  const unit = 10 ** Math.floor(Math.log10(sp));
  return clean(unit * (sp / unit >= 5 ? 5 : sp / unit >= 2 ? 2 : 1));
}

/** Snap v onto the input's grid (lo + k*step), clamp into [lo,hi], int -> integer. */
export function snapValue(input, v) {
  const { lo, hi } = rangeOf(input);
  const step = stepOf(input);
  let x = Number(v);
  if (!fin(x)) return null;
  x = Math.min(hi, Math.max(lo, x));
  x = lo + Math.round((x - lo) / step) * step;
  if (input.type === 'int') x = Math.round(x);
  else x = Number(x.toFixed(input.step ? Math.min(12, Math.max(decimalsOf(step), decimalsOf(lo))) : 8));
  x = Math.min(hi, Math.max(lo, x));
  return clean(x);
}

/**
 * Range the grid covers. Real indicators often allow far more than makes sense (RSI length 1..2000),
 * so a range reaching past 4x the current value is narrowed to a third .. three times that value.
 * An explicit range from the caller (rangeGiven) is used as it is; AI candidates keep the full range.
 */
export function gridRangeOf(input) {
  const { lo, hi } = rangeOf(input);
  const c = Number(input.value ?? input.defval);
  if (input.rangeGiven || !fin(c) || c === 0) return { lo, hi };
  const far = c > 0 ? hi : -lo;
  if (far <= 4 * Math.abs(c)) return { lo, hi };
  const ends = [c / 3, c * 3].sort((a, b) => a - b);
  const a = Math.max(lo, ends[0]);
  const b = Math.min(hi, ends[1]);
  return a < b ? { lo: a, hi: b } : { lo, hi };
}

/** The levels tried for one input in the grid (sorted, unique). */
export function levelsFor(input) {
  if (input.type === 'bool') return [false, true];
  if (input.type === 'options') return Array.isArray(input.options) ? input.options.slice() : [];
  const { lo, hi } = gridRangeOf(input);
  const raw = [];
  for (let k = 0; k < GRID_LEVELS; k++) raw.push(lo + ((hi - lo) * k) / (GRID_LEVELS - 1));
  const out = [];
  for (const v of raw) {
    const s = snapValue(input, v);
    if (s !== null && !out.includes(s)) out.push(s);
  }
  return out.sort((a, b) => a - b);
}

// ───────────────────────── value sets ─────────────────────────

/** Stable identity of a value set (order of keys does not matter). */
export function valuesKey(values) {
  return JSON.stringify(
    Object.keys(values)
      .sort()
      .map((k) => [k, values[k]])
  );
}

/** Cartesian product of the levels of every input -> array of { name: value }. */
export function buildGrid(inputs) {
  let acc = [{}];
  for (const inp of inputs) {
    const lv = levelsFor(inp);
    if (!lv.length) continue;
    const next = [];
    for (const base of acc) for (const v of lv) next.push({ ...base, [inp.name]: v });
    acc = next;
  }
  return acc;
}

export function mulberry32(seed) {
  let a = Number(seed) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Seeded sample of k distinct items (partial Fisher-Yates); same seed + same input -> same output. */
export function sampleSeeded(items, k, seed = 1) {
  const arr = items.slice();
  const rnd = mulberry32(seed);
  const m = Math.max(0, Math.min(k, arr.length));
  for (let i = 0; i < m; i++) {
    const j = i + Math.floor(rnd() * (arr.length - i));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.slice(0, m);
}

/** Neighbours of a value set: every input moved by +-1 step (bool flips, options move by index); other inputs unchanged. */
export function neighbors(inputs, values) {
  const out = [];
  for (const inp of inputs) {
    const cur = values[inp.name];
    const push = (v) => {
      if (v !== undefined && v !== null && v !== cur) out.push({ ...values, [inp.name]: v });
    };
    if (inp.type === 'bool') {
      push(!cur);
    } else if (inp.type === 'options') {
      const opts = Array.isArray(inp.options) ? inp.options : [];
      const i = opts.indexOf(cur);
      if (i >= 0) {
        push(opts[i - 1]);
        push(opts[i + 1]);
      }
    } else if (fin(cur)) {
      const step = stepOf(inp);
      for (const dir of [-1, 1]) {
        const v = snapValue(inp, cur + dir * step);
        if (v !== null && v !== cur) out.push({ ...values, [inp.name]: v });
      }
    }
  }
  return out;
}

/** Candidates from the AI/UI: keep known inputs only, snap numbers into range, fill gaps from baseline. Bad ones are dropped. */
export function sanitizeCandidates(inputs, baseline, candidates) {
  const out = [];
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (!c || typeof c !== 'object') continue;
    const v = { ...baseline };
    let ok = true;
    for (const inp of inputs) {
      if (!(inp.name in c)) continue;
      const raw = c[inp.name];
      if (inp.type === 'bool') {
        if (typeof raw !== 'boolean') ok = false;
        else v[inp.name] = raw;
      } else if (inp.type === 'options') {
        if (!Array.isArray(inp.options) || !inp.options.includes(raw)) ok = false;
        else v[inp.name] = raw;
      } else {
        const s = typeof raw === 'number' ? snapValue(inp, raw) : null;
        if (s === null) ok = false;
        else v[inp.name] = s;
      }
    }
    if (ok) out.push(v);
  }
  return out;
}

// ───────────────────────── value space of the 'montecarlo' and 'cnn' methods ─────────────────────────

const MAX_LISTED = 5000;

/**
 * Every value each input may take: all steps inside gridRangeOf (not only the 5 grid levels), all options, both bools.
 * Returns [{ name, count, at(k) -> value, indexOf(value) -> nearest k, categorical }]; inputs without any value are left out.
 */
export function spaceOf(inputs) {
  const dims = [];
  for (const inp of inputs) {
    if (inp.type === 'bool' || inp.type === 'options') {
      const list = [...new Set(levelsFor(inp))];
      if (list.length) dims.push({ name: inp.name, count: list.length, at: (k) => list[k], indexOf: (v) => Math.max(0, list.indexOf(v)), categorical: true });
      continue;
    }
    const { lo } = rangeOf(inp);
    const step = stepOf(inp);
    const range = gridRangeOf(inp);
    const first = Math.ceil((range.lo - lo) / step - 1e-9);
    const steps = Math.floor((range.hi - lo) / step + 1e-9) - first + 1;
    const near = (k, count) => (fin(k) ? Math.min(count - 1, Math.max(0, Math.round(k))) : 0);
    if (steps > MAX_LISTED) {
      const at = (k) => snapValue(inp, lo + (first + k) * step);
      dims.push({ name: inp.name, count: steps, at, indexOf: (v) => near((v - lo) / step - first, steps), categorical: false });
      continue;
    }
    const set = new Set();
    for (let k = 0; k < steps; k++) set.add(snapValue(inp, lo + (first + k) * step));
    // 範圍上限不在步距上時，上限本身也可以用（與格點搜尋相同）
    const end = snapValue(inp, range.hi);
    if (end !== null && end <= range.hi) set.add(end);
    set.delete(null);
    const list = (set.size ? [...set] : levelsFor(inp)).sort((a, b) => a - b);
    if (!list.length) continue;
    const span = list[list.length - 1] - list[0];
    const indexOf = (v) => {
      if (!(span > 0)) return 0;
      let k = near(((v - list[0]) / span) * (list.length - 1), list.length);
      while (k > 0 && Math.abs(list[k - 1] - v) < Math.abs(list[k] - v)) k--;
      while (k < list.length - 1 && Math.abs(list[k + 1] - v) < Math.abs(list[k] - v)) k++;
      return k;
    };
    dims.push({ name: inp.name, count: list.length, at: (k) => list[k], indexOf, categorical: false });
  }
  return dims;
}

/** Latin hypercube: n points (arrays of indexes, one per dimension); each dimension is covered evenly. */
export function latinHypercube(dims, n, rnd) {
  const cols = dims.map((d) => {
    const strata = sampleSeeded(Array.from({ length: n }, (_, i) => i), n, Math.floor(rnd() * 4294967296));
    return strata.map((i) => Math.min(d.count - 1, Math.floor(((i + rnd()) / n) * d.count)));
  });
  return Array.from({ length: n }, (_, i) => cols.map((c) => c[i]));
}

/** What both methods need: untested points from different sources. A point is an array of indexes into dims. */
function createSampler(dims, rnd, isSeen) {
  const total = dims.reduce((p, d) => p * d.count, 1);
  const same = (a, b) => a.every((k, i) => k === b[i]);
  const randomPoint = () => dims.map((d) => Math.floor(rnd() * d.count));

  /** A point near `from`; radius is a share of each range. */
  const nearPoint = (from, radius) =>
    from.map((k, i) => {
      const d = dims[i];
      if (d.categorical) return rnd() < Math.max(0.1, radius) ? Math.floor(rnd() * d.count) : k;
      const v = Math.round(k + gaussian(rnd) * Math.max(0.7, radius * d.count));
      return Math.min(d.count - 1, Math.max(0, v));
    });

  /** The next untested point when counting on from a random one; null only when every point was tested. */
  const scan = () => {
    const start = randomPoint();
    const p = start.slice();
    do {
      if (!isSeen(p)) return p;
      for (let i = 0; i < p.length; i++) {
        p[i] = (p[i] + 1) % dims[i].count;
        if (p[i] !== 0) break;
      }
    } while (!same(p, start));
    return null;
  };

  /** Hands out untested Latin-hypercube points; draws again when some of them were tested already. */
  const spread = (n) => {
    let queue = latinHypercube(dims, n, rnd);
    let given = 0;
    return () => {
      for (let round = 0; round < 6; round++) {
        while (queue.length) {
          const p = queue.shift();
          if (!isSeen(p)) {
            given++;
            return p;
          }
        }
        queue = latinHypercube(dims, Math.max(1, n - given), rnd);
      }
      return scan();
    };
  };

  return { total, randomPoint, nearPoint, scan, spread };
}

/** Tested points with a score, best first, as index arrays. */
function rankedPoints(dims, trials) {
  return trials
    .filter((t) => fin(t.isScore))
    .sort((a, b) => b.isScore - a.isScore)
    .map((t) => dims.map((d) => d.indexOf(t.values[d.name])));
}

const MC_EXPLORE = 0.6;
const MC_TOP = 5;

/** 'montecarlo': 60 % spread evenly, the rest around the best points with a radius shrinking from 20 % to 2 % of the range. */
function monteCarloPlan({ rnd, dims, sampler, remaining, trials }) {
  const explore = Math.max(1, Math.round(remaining * MC_EXPLORE));
  const spread = sampler.spread(explore);
  let given = 0;
  return (isSeen) => {
    const k = given++;
    const best = k < explore ? [] : rankedPoints(dims, trials()).slice(0, MC_TOP);
    if (!best.length) return spread();
    let radius = 0.2 * 0.1 ** Math.min(1, (k - explore) / Math.max(1, remaining - explore - 1));
    for (let tries = 0; tries < 40; tries++) {
      // rnd^2：排名越前面越常被選為中心
      const p = sampler.nearPoint(best[Math.floor(rnd() ** 2 * best.length)], radius);
      if (!isSeen(p)) return p;
      radius *= 1.1;
    }
    return sampler.scan();
  };
}

const CNN_LISTED = 2000; // a space up to this size is rated completely
const CNN_POOL = 1000; // larger: this many seeded candidates, half random, half near the best points
const CNN_KAPPA = 2.0; // weight of the uncertainty: with few trials, looking around pays more than trusting the model

/** 'cnn': a small even spread first, then after every trial retrain the ensemble and take the best mean + k * std. */
function cnnPlan({ rnd, dims, sampler, trials, warm = false }) {
  const start = warm ? 0 : Math.max(6, 2 * dims.length + 2);
  const spread = sampler.spread(start);
  const encode = (p) => encodePoint(dims.map((d, i) => (d.categorical ? { index: p[i], count: d.count } : { pos: d.count > 1 ? p[i] / (d.count - 1) : 0.5 })));
  const model = createEnsemble({ channels: dims.length, rnd });
  let given = 0;

  const pool = (isSeen) => {
    const out = new Map();
    const add = (p) => {
      if (!isSeen(p)) out.set(p.join(), p);
    };
    if (sampler.total <= CNN_LISTED) {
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
    const best = rankedPoints(dims, trials()).slice(0, 5);
    for (let n = 0; n < CNN_POOL; n++) {
      if (best.length && n % 2) add(sampler.nearPoint(best[(n >> 1) % best.length], n % 4 === 1 ? 0.1 : 0.03));
      else add(sampler.randomPoint());
    }
    return [...out.values()];
  };

  return (isSeen) => {
    if (given++ < start) return spread();
    const seen = trials();
    if (!seen.some((t) => fin(t.isScore))) return sampler.scan();
    model.fit(
      seen.map((t) => encode(dims.map((d) => d.indexOf(t.values[d.name])))),
      standardize(seen.map((t) => t.isScore))
    );
    let best = null;
    let top = -Infinity;
    for (const p of pool(isSeen)) {
      const { mean, std } = model.predict(encode(p));
      const value = mean + CNN_KAPPA * std;
      if (value > top) {
        top = value;
        best = p;
      }
    }
    return best || sampler.scan();
  };
}

const AUTO_ARMS = ['bayes', 'cnn', 'gbdt', 'montecarlo'];

/** 'auto': one even spread for all, then the methods take turns; the more often a method found a new best, the more turns. */
function autoPlan(ctx) {
  const { dims, sampler, trials } = ctx;
  const start = Math.max(6, 2 * dims.length + 2);
  const spread = sampler.spread(start);
  const valuesOf = (p) => Object.fromEntries(dims.map((d, i) => [d.name, d.at(p[i])]));
  const arms = AUTO_ARMS.map((name) => ({ name, plan: PLANS[name]({ ...ctx, warm: true }), turns: 0, wins: 0 }));
  let given = 0;
  let last = null; // { arm, key, best }: whose point is being tried, and the best score before it

  const settle = () => {
    if (!last) return;
    const hit = trials().find((t) => valuesKey(Object.fromEntries(dims.map((d) => [d.name, t.values[d.name]]))) === last.key);
    if (hit && fin(hit.isScore) && hit.isScore > last.best) last.arm.wins++;
    last = null;
  };

  const plan = (isSeen) => {
    settle();
    if (given++ < start) {
      plan.phase = 'auto';
      return spread();
    }
    const total = arms.reduce((n, a) => n + a.turns, 0);
    const value = (a) => (a.turns ? (a.wins + 0.5) / (a.turns + 1) + 0.5 * Math.sqrt(Math.log(total + 1) / a.turns) : Infinity);
    const arm = arms.reduce((x, a) => (value(a) > value(x) ? a : x));
    const p = arm.plan(isSeen);
    if (!p) return null;
    arm.turns++;
    plan.phase = arm.name;
    last = { arm, key: valuesKey(valuesOf(p)), best: Math.max(...trials().map((t) => (fin(t.isScore) ? t.isScore : -Infinity))) };
    return p;
  };
  return plan;
}

const PLANS = {
  montecarlo: monteCarloPlan, cnn: cnnPlan, rnn: rnnPlan, bayes: bayesPlan, gbdt: gbdtPlan,
  cmaes: cmaesPlan, ga: gaPlan, de: dePlan, pso: psoPlan,
  adam: adamPlan, lbfgs: lbfgsPlan, lp: lpPlan, convex: convexPlan,
  transformer: transformerPlan, rl: rlPlan, auto: autoPlan,
};

// ───────────────────────── search plan ─────────────────────────

/**
 * Stateful plan. Usage: loop { const t = s.next(); if (!t) break; run trial; s.record(t.values, isScoreOrNull); }
 * record() must be called before the next next() so that refinement sees the scores.
 * The recorded number only has to be "higher is better": the IS score, or objective() when the user set targets.
 * opts = { inputs, baseline (values now on the chart), candidates?, maxTrials, seed?, topK?, method? }
 * method = 'grid' (default, also for unknown names) or another of SEARCH_METHODS. The phase of a trial is the method's name ('mc' for
 * 'montecarlo'); with 'auto' it is the method whose turn it was, 'auto' during the first spread.
 */
export function createSearch(opts) {
  const inputs = (opts.inputs || []).slice(0, MAX_TUNE_INPUTS);
  const baseline = { ...opts.baseline };
  const maxTrials = Math.max(0, Math.floor(Number(opts.maxTrials) || 0));
  const seed = opts.seed ?? 1;
  const topK = opts.topK ?? REFINE_TOP;
  const method = SEARCH_METHODS.includes(opts.method) ? opts.method : 'grid';
  const seen = new Set();
  const scores = new Map(); // key -> { values, isScore }
  let issued = 0;
  let skipped = 0;
  let phase = 'baseline';
  let queue = [baseline];
  let pendingPhase = 'baseline';
  let gridInfo = null;
  let propose = null; // 'montecarlo' / 'cnn': () -> next value set, null when everything was tried

  const startPlan = () => {
    const dims = spaceOf(inputs);
    const rnd = mulberry32(seed);
    const valuesOf = (p) => {
      const v = { ...baseline };
      dims.forEach((d, i) => (v[d.name] = d.at(p[i])));
      return v;
    };
    const isSeen = (p) => seen.has(valuesKey(valuesOf(p)));
    const plan = PLANS[method]({
      rnd,
      dims,
      sampler: createSampler(dims, rnd, isSeen),
      remaining: maxTrials - issued,
      trials: () => [...scores.values()],
    });
    return () => {
      const p = plan(isSeen);
      if (plan.phase) phase = plan.phase;
      return p && valuesOf(p);
    };
  };

  const fresh = (values) => {
    const k = valuesKey(values);
    if (seen.has(k)) {
      skipped++;
      return false;
    }
    return true;
  };

  const fill = () => {
    // advance until the queue holds something or the plan is exhausted
    for (;;) {
      if (queue.length) return true;
      if (phase === 'baseline') {
        phase = 'candidates';
        queue = sanitizeCandidates(inputs, baseline, opts.candidates);
      } else if (method !== 'grid') {
        if (!propose) {
          phase = method === 'montecarlo' ? 'mc' : method;
          propose = startPlan();
        }
        const v = propose();
        if (!v) return false;
        queue = [v];
      } else if (phase === 'candidates') {
        phase = 'grid';
        const remaining = maxTrials - issued;
        // grid points carry the baseline values of every other input, so each trial is a complete value set
        const all = buildGrid(inputs).map((v) => ({ ...baseline, ...v })).filter((v) => !seen.has(valuesKey(v)));
        let pick = all;
        let sampled = false;
        if (remaining > 0 && all.length > remaining / 2) {
          pick = sampleSeeded(all, Math.max(1, Math.floor(remaining / 2)), seed);
          sampled = true;
        }
        gridInfo = { size: all.length, used: pick.length, sampled };
        queue = pick;
      } else {
        phase = 'refine';
        const ranked = [...scores.values()]
          .filter((r) => fin(r.isScore))
          .sort((a, b) => b.isScore - a.isScore)
          .slice(0, topK);
        const nb = [];
        const dedupe = new Set();
        for (const r of ranked) {
          for (const v of neighbors(inputs, r.values)) {
            const k = valuesKey(v);
            if (seen.has(k) || dedupe.has(k)) continue;
            dedupe.add(k);
            nb.push(v);
          }
        }
        if (!nb.length) return false;
        queue = nb;
      }
    }
  };

  return {
    next() {
      while (issued < maxTrials) {
        if (!queue.length && !fill()) return null;
        const values = queue.shift();
        if (!fresh(values)) continue;
        seen.add(valuesKey(values));
        issued++;
        pendingPhase = phase;
        return { values: { ...values }, phase, index: issued };
      }
      return null;
    },
    /** symbolScores: with several symbols, one in-sample score (or null) per symbol; passed on as `scores` in trials() */
    record(values, isScore, symbolScores) {
      scores.set(valuesKey(values), {
        values: { ...values },
        isScore: fin(isScore) ? isScore : null,
        ...(Array.isArray(symbolScores) && { scores: symbolScores.slice() }),
      });
    },
    get issued() {
      return issued;
    },
    get skippedDuplicates() {
      return skipped;
    },
    get gridInfo() {
      return gridInfo;
    },
    get phase() {
      return pendingPhase;
    },
  };
}

// ───────────────────────── selection (T7) ─────────────────────────

/**
 * records: [{ values, is:{score,n,pf,net,dd}, oos:{...} }]; baseline: the record of the original values.
 * Rank by IS score only. Recommend the best candidate only when its IS > baseline IS AND its OOS >= baseline OOS
 * (all four scores non-null); otherwise keep the original.
 * overfit: OOS PF < 1 (PF null = no losing trade = fine), or OOS net < 0.5 * a positive IS net, or an OOS score lower than the
 * IS score by more than half of its size. Net profit grows with the length of the segment, so with opts.isRatio the OOS net is
 * first scaled to the in-sample length, also inside the score (opts.scoreWeights: weights of the scores).
 * Records with perSymbol (several symbols): a recommendation also needs more than half of the symbols to beat their own baseline OOS.
 * Returns { recommend, keepOriginal, choice (record to apply), best (best IS candidate, may equal baseline), overfit, reason }.
 *
 * With opts.targets (see normalizeTargets) candidates are ranked by objective() instead, and a recommendation also needs
 * all targets met in sample and all but minTrades met out of sample. The result then also has
 * targets: { is, oos } = checkTargets() of `best` (null without a candidate). opts.weights: score weights for the ranking, default = the scores as recorded.
 */
export function select(records, baseline, opts = {}) {
  const MOST_SYMBOLS = 'best candidate does not beat the baseline out of sample on more than half of the symbols';
  const list = (Array.isArray(records) ? records : []).filter((r) => r && r.is && fin(r.is.score));
  const baseKey = baseline ? valuesKey(baseline.values) : null;
  const cands = list.filter((r) => valuesKey(r.values) !== baseKey);
  const targets = normalizeTargets(opts.targets);
  const hasTargets = Object.keys(targets).length > 0;
  if (hasTargets) {
    const rank = new Map(cands.map((r) => [r, objective(r.is, { targets, weights: opts.weights }) ?? -Infinity]));
    cands.sort((a, b) => rank.get(b) - rank.get(a) || 0);
  } else cands.sort((a, b) => b.is.score - a.is.score); // stable: ties keep trial order
  const best = cands[0] || null;
  const goals = hasTargets && best ? { is: checkTargets(best.is, targets), oos: checkTargets(best.oos, targets, 'oos', opts.isRatio) } : null;
  const extra = hasTargets ? { targets: goals } : {};
  const longer = fin(opts.isRatio) && opts.isRatio > 0 && opts.isRatio < 1 ? opts.isRatio / (1 - opts.isRatio) : 1;
  const netWeight = normalizeWeights(opts.scoreWeights).net;
  const overfitOf = (r) => {
    if (!r || !r.oos) return false;
    const o = r.oos;
    const i = r.is?.score;
    const ratio = opts.overfitRatio ?? 0.5;
    if (fin(o.pf) && o.pf < 1) return true;
    if (!fin(o.score)) return false; // 交易太少，看不出落差
    if (fin(r.is?.net) && r.is.net > 0 && fin(o.net) && o.net * longer < ratio * r.is.net) return true;
    const score = fin(o.net) ? o.score + netWeight * o.net * (longer - 1) : o.score;
    // 和樣本內分數的大小比，分數是負的也適用；接近 0 時用下限，微小差異不算落差
    return fin(i) && i - score > (1 - ratio) * Math.max(Math.abs(i), 0.1);
  };
  const keep = (reason) => ({
    recommend: false,
    keepOriginal: true,
    choice: baseline || null,
    best,
    overfit: overfitOf(best),
    reason,
    ...extra,
  });
  if (!baseline || !baseline.is || !fin(baseline.is.score)) return keep('baseline IS score unavailable');
  if (!best) return keep('no scored candidate');
  if (goals && !goals.is.all) return keep('no candidate meets the targets in sample');
  // 目標優先於分數：組合在樣本內外都達標、原始設定沒有全達標時，分數較低也算勝出
  const wins =
    Boolean(goals) && goals.is.all && goals.oos.all &&
    !(checkTargets(baseline.is, targets).all && checkTargets(baseline.oos, targets, 'oos', opts.isRatio).all);
  if (!wins && !(best.is.score > baseline.is.score)) return keep('best IS score does not beat the baseline');
  const bo = baseline.oos?.score;
  const co = best.oos?.score;
  if (!fin(bo) || !fin(co)) return keep('OOS score missing (too few OOS trades) for the baseline or the best candidate');
  if (goals && !goals.oos.all) return keep('targets met in sample but not out of sample');
  // 多商品：平均變好可能只靠一個商品，要過半的商品各自勝過自己的原始設定
  const { beat, total } = countBeats(best.perSymbol, baseline.perSymbol);
  const mostBeat = !total || beat * 2 > total;
  if (wins && !mostBeat) return keep(MOST_SYMBOLS);
  if (wins) return { recommend: true, keepOriginal: false, choice: best, best, overfit: overfitOf(best), reason: 'targets met, the baseline misses them', ...extra };
  if (!(co >= bo)) return keep('best candidate OOS score is below the baseline OOS score');
  if (!mostBeat) return keep(MOST_SYMBOLS);
  return { recommend: true, keepOriginal: false, choice: best, best, overfit: overfitOf(best), reason: 'IS improved and OOS not worse than the baseline', ...extra };
}
