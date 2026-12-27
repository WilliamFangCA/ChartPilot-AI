// 族群式最佳化：CMA-ES、基因演算法、差分進化、粒子群。介面與 search.js 的 monteCarloPlan 相同：
//   xxxPlan({ rnd, dims, sampler, remaining, trials }) -> (isSeen) -> point | null
// 狀態一律從 trials() 推得（其他方法的試驗會穿插進來）；分數只看排名，亂數只用 rnd。
// 回傳的函式另有 state()，供測試檢查族群內容。
import { gaussian } from './surrogate.js';

const CFG = {
  cma: { lambda: 4, sigma: 0.15, floor: 0.6, stall: 8 },
  ga: { tournament: 4, mutate0: 0.3, mutate1: 0.03, niche: 0.04 },
  de: { f: 0.6, cr: 0.9, jitter0: 0.06, jitter1: 0.03 },
  pso: { w0: 0.5, w1: 0.3, c: 1.8, vmax: 0.3 },
};

const fin = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const scoreOf = (t) => (fin(t.isScore) ? t.isScore : -Infinity);
const byScore = (a, b) => (a.score === b.score ? 0 : b.score > a.score ? 1 : -1);

// ───────────── shared ─────────────

/** dims 與 [0,1] 連續座標的換算。num = 有得選的數值維度，cat = 類別維度；count 1 的維度固定為 0。 */
function spaceFor(dims) {
  const num = [];
  const cat = [];
  dims.forEach((d, i) => d.count > 1 && (d.categorical ? cat : num).push(i));
  const toX = (p) => p.map((k, i) => (dims[i].count > 1 ? k / (dims[i].count - 1) : 0));
  const toP = (x) => dims.map((d, i) => clamp(Math.round(x[i] * (d.count - 1)) || 0, 0, d.count - 1));
  const read = (t) => {
    const p = dims.map((d) => clamp(Math.round(d.indexOf(t.values[d.name])) || 0, 0, d.count - 1));
    return { p, x: toX(p), key: p.join(), score: scoreOf(t) };
  };
  return { num, cat, free: num.length + cat.length, toX, toP, read };
}

/**
 * 共同外殼：先用一小批均勻散佈的點起步，之後交給 method.propose。
 * method = { add(point, meta), propose(make, ctx) -> point|null, state() }
 * make(draw) 反覆呼叫 draw(attempt) -> { x, meta } 直到得到沒試過的點。
 */
function evolve({ rnd, dims, sampler, remaining, trials }, size, build) {
  const space = spaceFor(dims);
  // 起步點數：隨維度增加，但最多約三分之一的預算
  const start = clamp(size(space.free, remaining), 2, Math.max(2, Math.ceil(remaining * 0.35)));
  const spread = sampler.spread(start);
  const pending = new Map(); // 自己提出、尚未收到分數的點
  const records = [];
  let first = null; // 第一次呼叫時已有的試驗數
  let given = 0;
  const method = build(space);

  // trials() 只會往後加；逐筆餵給方法
  const sync = () => {
    const all = trials();
    if (first === null) first = all.length;
    for (let i = records.length; i < all.length; i++) {
      const r = space.read(all[i]);
      records.push(r);
      method.add(r, pending.get(r.key) || null);
      pending.delete(r.key);
    }
  };

  const next = (isSeen) => {
    sync();
    const scored = records.filter((r) => r.score > -Infinity).sort(byScore);
    if (scored.length < 2 || (given < start && records.length < 2 * start)) {
      given++;
      return spread();
    }
    given++;
    const progress = clamp((records.length - first - start) / Math.max(1, remaining - start - 1), 0, 1);
    const make = (draw, tries = 24) => {
      for (let a = 0; a < tries; a++) {
        const c = draw(a);
        const p = space.toP(c.x);
        if (isSeen(p)) continue;
        pending.set(p.join(), c.meta || {});
        return p;
      }
      return null;
    };
    const p = method.propose(make, { scored, records, progress, left: Math.max(0, remaining - given + 1) });
    if (p) return p;
    // 附近都試過了：在好點周圍逐步放大半徑，最後逐一掃描
    for (let a = 0; a < 30; a++) {
      const q = sampler.nearPoint(scored[a % Math.min(3, scored.length)].p, 0.03 * 1.15 ** a);
      if (!isSeen(q)) return q;
    }
    return sampler.scan();
  };
  next.state = () => ({ start, trials: records.length, ...method.state() });
  return next;
}

/** 類別值：依前段（elite）出現次數抽樣，保留一點機率給沒出現過的值。 */
function drawCategory(rnd, elite, i, count) {
  if (rnd() < 0.1) return Math.floor(rnd() * count);
  const prior = 1 / count;
  let u = rnd() * (elite.length + prior * count);
  for (let k = 0; k < count; k++) {
    u -= prior + elite.filter((e) => e.p[i] === k).length;
    if (u <= 0) return k;
  }
  return count - 1;
}

const catX = (k, count) => k / (count - 1);
const reflect = (v) => {
  const m = Math.abs(v) % 2;
  return m > 1 ? 2 - m : m;
};

// ───────────── CMA-ES ─────────────

/** 對稱矩陣的特徵分解（Jacobi，n <= 4）。回傳 { val, vec }，vec 的欄是特徵向量。 */
function eigen(m) {
  const n = m.length;
  const a = m.map((r) => r.slice());
  const v = m.map((r, i) => r.map((_, j) => (i === j ? 1 : 0)));
  for (let sweep = 0; sweep < 30; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += a[p][q] * a[p][q];
    if (off < 1e-20) break;
    for (let p = 0; p < n; p++)
      for (let q = p + 1; q < n; q++) {
        if (Math.abs(a[p][q]) < 1e-15) continue;
        const th = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = (th < 0 ? -1 : 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;
        for (const r of [a, v])
          for (let k = 0; k < n; k++) {
            const x = r[k][p];
            const y = r[k][q];
            r[k][p] = c * x - s * y;
            r[k][q] = s * x + c * y;
          }
        for (let k = 0; k < n; k++) {
          const x = a[p][k];
          const y = a[q][k];
          a[p][k] = c * x - s * y;
          a[q][k] = s * x + c * y;
        }
      }
  }
  return { val: a.map((r, i) => Math.max(1e-12, r[i])), vec: v };
}

/**
 * 'cmaes': (mu/mu_w, lambda) CMA-ES on the numeric dims in [0,1]. A generation is the last lambda records of any
 * source (foreign points are injected with a clipped step). Step size has a floor of a fraction of one grid step.
 */
export function cmaesPlan(ctx) {
  const { rnd, dims } = ctx;
  return evolve(ctx, (free) => 10 + free, ({ num, cat, toX }) => {
    const n = num.length;
    const { lambda } = CFG.cma; // 預算只有數十次：每代固定很小
    const mu = Math.floor(lambda / 2);
    const floor = num.map((i) => Math.min(0.2, CFG.cma.floor / (dims[i].count - 1)));
    const chi = Math.sqrt(n) * (1 - 1 / (4 * n || 1) + 1 / (21 * n * n || 1));
    const identity = () => num.map((_, i) => num.map((__, j) => (i === j ? 1 : 0)));
    let mean = null;
    let sigma = CFG.cma.sigma;
    let C = identity();
    let E = eigen(C);
    let pc = num.map(() => 0);
    let ps = num.map(() => 0);
    let batch = [];
    let generation = 0;
    let restarts = 0;
    let runBest = -Infinity;
    let stall = 0;
    let leader = null; // 這一輪的最佳點，每代都一起參與更新（elitism）

    const reset = (at) => {
      mean = at;
      sigma = CFG.cma.sigma;
      C = identity();
      E = eigen(C);
      pc = num.map(() => 0);
      ps = num.map(() => 0);
      batch = [];
      runBest = -Infinity;
      stall = 0;
      leader = null;
    };

    const update = () => {
      const ranked = batch.filter((r) => r.score > -Infinity).sort(byScore);
      const best = ranked[0]?.score ?? -Infinity;
      if (leader && !ranked.includes(leader)) ranked.push(leader), ranked.sort(byScore);
      batch = [];
      generation++;
      if (best > runBest) {
        runBest = best;
        stall = 0;
      } else stall++;
      if (!ranked.length) {
        sigma = Math.min(0.6, sigma * 1.3); // 整代失敗：往外找
        return;
      }
      if (!n) return;
      const top = ranked.slice(0, mu);
      const raw = top.map((_, k) => Math.log(mu + 0.5) - Math.log(k + 1));
      const sum = raw.reduce((s, w) => s + w, 0);
      const w = raw.map((v) => v / sum);
      const me = 1 / w.reduce((s, v) => s + v * v, 0);
      const cs = (me + 2) / (n + me + 5);
      const ds = 1 + 2 * Math.max(0, Math.sqrt((me - 1) / (n + 1)) - 1) + cs;
      const cc = (4 + me / n) / (n + 4 + (2 * me) / n);
      const c1 = 2 / ((n + 1.3) ** 2 + me);
      const cm = Math.min(1 - c1, (2 * (me - 2 + 1 / me)) / ((n + 2) ** 2 + me));
      // C^-1/2 · y
      const white = (y) => {
        const z = num.map((_, j) => y.reduce((s, v, i) => s + v * E.vec[i][j], 0) / Math.sqrt(E.val[j]));
        return num.map((_, i) => z.reduce((s, v, j) => s + v * E.vec[i][j], 0));
      };
      const clip = Math.sqrt(n) + (2 * n) / (n + 2);
      const ys = top.map((r) => {
        const y = num.map((i, a) => (r.x[i] - mean[a]) / sigma);
        const len = Math.hypot(...white(y));
        return len > clip ? y.map((v) => (v * clip) / len) : y;
      });
      const yw = num.map((_, a) => ys.reduce((s, y, k) => s + w[k] * y[a], 0));
      mean = mean.map((m, a) => clamp(m + sigma * yw[a], 0, 1));
      const zw = white(yw);
      ps = ps.map((v, a) => (1 - cs) * v + Math.sqrt(cs * (2 - cs) * me) * zw[a]);
      const norm = Math.hypot(...ps);
      const hs = norm / Math.sqrt(1 - (1 - cs) ** (2 * generation)) < (1.4 + 2 / (n + 1)) * chi ? 1 : 0;
      pc = pc.map((v, a) => (1 - cc) * v + hs * Math.sqrt(cc * (2 - cc) * me) * yw[a]);
      C = C.map((row, i) =>
        row.map(
          (v, j) =>
            (1 - c1 - cm) * v +
            c1 * (pc[i] * pc[j] + (1 - hs) * cc * (2 - cc) * v) +
            cm * ys.reduce((s, y, k) => s + w[k] * y[i] * y[j], 0),
        ),
      );
      sigma = clamp(sigma * Math.exp((cs / ds) * (norm / chi - 1)), 1e-3, 0.6);
      floor.forEach((f, a) => {
        if (sigma * Math.sqrt(C[a][a]) < f) C[a][a] = (f / sigma) ** 2;
      });
      E = eigen(C);
    };

    const converged = () => n > 0 && num.every((_, a) => sigma * Math.sqrt(C[a][a]) <= floor[a] * 1.6);

    return {
      add(r) {
        if (!mean) return;
        batch.push(r);
        if (batch.length >= lambda) update();
        if (r.score > (leader ? leader.score : -Infinity)) leader = r;
      },
      propose(make, { scored, records, left }) {
        if (!mean) {
          reset(num.map((i) => scored[0].x[i]));
          leader = scored[0];
        } else if (n && left >= 2 * lambda && (stall >= CFG.cma.stall || (stall >= 1 && converged()))) {
          // 重新開始：從隨機候選中挑離所有試過的點最遠者
          let at = null;
          let far = -1;
          for (let c = 0; c < 20; c++) {
            const m = num.map(() => rnd());
            const d = Math.min(...records.map((r) => num.reduce((s, i, a) => s + (r.x[i] - m[a]) ** 2, 0)));
            if (d > far) [at, far] = [m, d];
          }
          reset(at);
          restarts++;
        }
        const elite = scored.slice(0, Math.max(3, Math.ceil(scored.length / 4)));
        return make((attempt) => {
          const x = toX(scored[0].p);
          const grow = 1.12 ** attempt;
          const z = num.map((_, j) => gaussian(rnd) * Math.sqrt(E.val[j]));
          num.forEach((i, a) => {
            x[i] = clamp(mean[a] + sigma * grow * z.reduce((s, v, j) => s + v * E.vec[a][j], 0), 0, 1);
          });
          for (const i of cat) x[i] = catX(drawCategory(rnd, elite, i, dims[i].count), dims[i].count);
          return { x };
        });
      },
      state: () => ({ mean: mean && mean.slice(), sigma, cov: C.map((r) => r.slice()), generation, restarts, lambda }),
    };
  });
}

// ───────────── genetic algorithm ─────────────

/** 'ga': steady state. Parents = best distinct points of all trials (elitism), tournament, blend crossover, mutation. */
export function gaPlan(ctx) {
  const { rnd, dims } = ctx;
  return evolve(ctx, (free) => 3 + free, ({ num, cat, free, toX }) => {
    const size = clamp(2 + free, 4, 8);
    let population = [];

    const apart = (a, b) =>
      Math.max(0, ...num.map((i) => Math.abs(a.x[i] - b.x[i])), ...cat.map((i) => (a.p[i] === b.p[i] ? 0 : 1)));

    const select = (scored, gap) => {
      const out = [];
      for (const r of scored) {
        if (out.length >= size) break;
        if (out.every((m) => apart(m, r) > gap)) out.push(r);
      }
      for (const r of scored) {
        if (out.length >= Math.min(size, 4)) break;
        if (!out.includes(r)) out.push(r);
      }
      return out;
    };

    const tournament = () => {
      let best = population.length - 1;
      for (let t = 0; t < CFG.ga.tournament; t++) best = Math.min(best, Math.floor(rnd() * population.length));
      return population[best]; // population 已依分數排序
    };

    return {
      add() {},
      propose(make, { scored, progress }) {
        population = select(scored, CFG.ga.niche * (1 - progress));
        const { mutate0, mutate1 } = CFG.ga;
        const step = mutate0 * (mutate1 / mutate0) ** progress;
        return make((attempt) => {
          const a = tournament();
          let b = tournament();
          if (b === a) b = population[Math.floor(rnd() * population.length)];
          const x = toX(a.p);
          for (const i of num) x[i] = a.x[i] + (rnd() * 1.5 - 0.25) * (b.x[i] - a.x[i]);
          for (const i of cat) x[i] = rnd() < 0.5 ? a.x[i] : b.x[i];
          const forced = [...num, ...cat][Math.floor(rnd() * free)];
          for (const i of num) {
            if (i !== forced && rnd() >= 1 / free) continue;
            x[i] += gaussian(rnd) * Math.max(step, 0.7 / (dims[i].count - 1)) * 1.12 ** attempt;
          }
          for (const i of cat) {
            if (rnd() < 0.2 - 0.12 * progress || (attempt > 3 && i === forced)) x[i] = catX(Math.floor(rnd() * dims[i].count), dims[i].count);
          }
          for (const i of num) x[i] = reflect(x[i]);
          return { x };
        });
      },
      state: () => ({ population: population.map((r) => ({ point: r.p, score: r.score })) }),
    };
  });
}

// ───────────── differential evolution ─────────────

/**
 * 'de': steady state current-to-best/1/bin. A child that beats its target takes the slot; a point from elsewhere
 * takes the worst slot when it is better.
 */
export function dePlan(ctx) {
  const { rnd, dims } = ctx;
  return evolve(ctx, (free) => 4 + free, ({ num, cat, free, toX }) => {
    const size = clamp(3 + free, 4, 7);
    const slots = [];
    let turn = 0;
    const worst = () => slots.reduce((w, s, i) => (s.score < slots[w].score ? i : w), 0);

    return {
      add(r, meta) {
        if (slots.length < size) {
          slots.push(r);
          return;
        }
        const own = meta && meta.slot !== undefined;
        const at = own ? meta.slot : worst();
        if (own ? r.score >= slots[at].score && r.score > -Infinity : r.score > slots[at].score) slots[at] = r;
      },
      propose(make, { scored, progress }) {
        const slot = turn++ % slots.length;
        const { f, cr, jitter0, jitter1 } = CFG.de;
        const noise = jitter0 * (jitter1 / jitter0) ** progress;
        const best = scored[0];
        return make((attempt) => {
          const target = slots[slot];
          const others = slots.filter((_, i) => i !== slot);
          const a = others[Math.floor(rnd() * others.length)];
          const rest = others.filter((s) => s !== a);
          const b = rest[Math.floor(rnd() * rest.length)] || target;
          const scale = f * (0.5 + rnd());
          const x = toX(target.p);
          const forced = [...num, ...cat][Math.floor(rnd() * free)];
          for (const i of num) {
            if (i !== forced && rnd() >= cr) continue;
            x[i] = target.x[i] + scale * (best.x[i] - target.x[i]) + scale * (a.x[i] - b.x[i]);
            x[i] += gaussian(rnd) * Math.max(noise, 0.5 / (dims[i].count - 1)) * 1.12 ** attempt;
          }
          for (const i of cat) {
            const u = rnd();
            if (u < 0.15 || (attempt > 3 && i === forced)) x[i] = catX(Math.floor(rnd() * dims[i].count), dims[i].count);
            else x[i] = (u < 0.65 ? best : u < 0.8 ? a : target).x[i];
          }
          for (const i of num) x[i] = reflect(x[i]);
          return { x, meta: { slot } };
        });
      },
      state: () => ({ population: slots.map((r) => ({ point: r.p, score: r.score })) }),
    };
  });
}

// ───────────── particle swarm ─────────────

/** 'pso': asynchronous swarm, one particle per proposal; velocity limit, inertia falling over the budget. */
export function psoPlan(ctx) {
  const { rnd, dims } = ctx;
  return evolve(ctx, (free) => 3 + free, ({ num, cat, free, toX }) => {
    const size = clamp(2 + free, 3, 6);
    let swarm = null;
    let turn = 0;

    const particle = (r) => ({
      x: r.x.slice(),
      v: r.x.map(() => (rnd() - 0.5) * CFG.pso.vmax),
      best: r,
    });

    return {
      add(r, meta) {
        if (!swarm) return;
        if (meta && meta.particle !== undefined) {
          const q = swarm[meta.particle];
          if (r.score >= q.best.score) q.best = r;
          return;
        }
        if (swarm.length < size && r.score > -Infinity) {
          swarm.push(particle(r)); // 起步時有分數的點不夠：由別處來的點補滿
          return;
        }
        const w = swarm.reduce((a, q, i) => (q.best.score < swarm[a].best.score ? i : a), 0);
        if (r.score > swarm[w].best.score) swarm[w].best = r;
      },
      propose(make, { scored, progress }) {
        if (!swarm) swarm = scored.slice(0, size).map(particle);
        const at = turn++ % swarm.length;
        const q = swarm[at];
        const { w0, w1, c, vmax } = CFG.pso;
        const w = w0 + (w1 - w0) * progress;
        const limit = vmax * (1 - 0.6 * progress);
        const g = scored[0];
        let moved = null;
        const p = make((attempt) => {
          const x = toX(g.p);
          const v = q.v.slice();
          for (const i of num) {
            v[i] = w * q.v[i] + c * rnd() * (q.best.x[i] - q.x[i]) + c * rnd() * (g.x[i] - q.x[i]);
            v[i] = clamp(v[i], -limit, limit);
            // 抖動避免全群停在同一格
            const jitter = gaussian(rnd) * Math.max(0.02 * (1 - progress), 0.5 / (dims[i].count - 1)) * 1.12 ** attempt;
            x[i] = reflect(q.x[i] + v[i] + jitter);
          }
          for (const i of cat) {
            const u = rnd();
            if (u < 0.15 || (attempt > 3 && rnd() < 1 / free)) x[i] = catX(Math.floor(rnd() * dims[i].count), dims[i].count);
            else x[i] = (u < 0.65 ? g : q.best).x[i];
          }
          moved = { x, v };
          return { x, meta: { particle: at } };
        });
        if (p) Object.assign(q, moved);
        return p;
      },
      state: () => ({
        swarm: (swarm || []).map((q) => ({ x: q.x.slice(), v: q.v.slice(), best: { point: q.best.p, score: q.best.score } })),
      }),
    };
  });
}
