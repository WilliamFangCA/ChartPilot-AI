/**
 * Pine auto-tune: small 1-D CNN surrogate, written by hand (pure, no dependencies, node-testable).
 *
 * It learns "value set -> objective" from the trials so far, so that the search can guess which untested set is worth
 * a real trial. Input = one channel per tuned input, BINS bins over its range (a Gaussian bump at the value, one-hot for
 * bool / options). Layers: conv over the bins (same padding, leaky ReLU) -> dense (tanh) -> 1 output.
 * An ensemble trained from different random weights gives a mean and a spread (how unsure the model is).
 *
 * All randomness comes from the rnd function passed in (0 <= rnd() < 1), so the same seed gives the same proposals.
 */

export const BINS = 16;
export const FILTERS = 6;
export const KERNEL = 3; // the convolution loops are written out for exactly 3
export const HIDDEN = 16; // a multiple of 4: the dense loops handle 4 units per pass (about twice as fast)
export const NETS = 4;

const LEAK = 0.1;
const BUMP_SIGMA = 1.0; // in bins
const ROW = BINS + 2; // one empty bin on each side, so the convolution needs no edge checks

const fin = (v) => typeof v === 'number' && Number.isFinite(v);

/** Standard normal number from a uniform generator (Box-Muller). */
export function gaussian(rnd) {
  return Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd());
}

/**
 * Encode one point. point = [{ pos: 0..1 } | { index, count }] (one entry per channel) -> Float64Array(channels * (BINS + 2)).
 * More than BINS options do not fit one-hot: they use a bump at their position in the list.
 */
export function encodePoint(point) {
  const x = new Float64Array(point.length * ROW);
  point.forEach((p, c) => {
    const at = c * ROW + 1;
    if (p.count !== undefined && p.count <= BINS) {
      x[at + p.index] = 1;
      return;
    }
    const pos = p.count !== undefined ? p.index / (p.count - 1) : p.pos;
    const mid = Math.min(1, Math.max(0, pos)) * (BINS - 1);
    for (let b = 0; b < BINS; b++) x[at + b] = Math.exp(-((b - mid) ** 2) / (2 * BUMP_SIGMA * BUMP_SIGMA));
  });
  return x;
}

/**
 * One network. All weights live in one flat array `w`: conv kernels, conv bias, dense weights, dense bias, output weights, output bias.
 * forward(x) -> number; backward(dOut, grad) adds d(loss)/d(w) for the last forward() into grad.
 */
export function createNet(channels, rnd) {
  const nConv = FILTERS * channels * KERNEL;
  const oConvB = nConv;
  const oDense = oConvB + FILTERS;
  const flat = FILTERS * BINS;
  const oDenseB = oDense + HIDDEN * flat;
  const oOut = oDenseB + HIDDEN;
  const size = oOut + HIDDEN + 1;
  const w = new Float64Array(size);
  const sConv = Math.sqrt(2 / (channels * KERNEL));
  const sDense = Math.sqrt(2 / (flat + HIDDEN));
  for (let i = 0; i < nConv; i++) w[i] = gaussian(rnd) * sConv;
  for (let i = oDense; i < oDenseB; i++) w[i] = gaussian(rnd) * sDense;
  for (let i = oDenseB; i < oOut; i++) w[i] = gaussian(rnd) * 0.3;
  for (let i = oOut; i < size - 1; i++) w[i] = gaussian(rnd) / Math.sqrt(HIDDEN);

  let x = null;
  const a = new Float64Array(flat); // conv output after the leaky ReLU
  const row = new Float64Array(BINS);
  const slope = new Float64Array(flat);
  const h = new Float64Array(HIDDEN);
  const da = new Float64Array(flat);
  const dh = new Float64Array(HIDDEN);

  function forward(input) {
    x = input;
    for (let f = 0; f < FILTERS; f++) {
      row.fill(w[oConvB + f]);
      for (let c = 0; c < channels; c++) {
        const wc = (f * channels + c) * KERNEL;
        const w0 = w[wc];
        const w1 = w[wc + 1];
        const w2 = w[wc + 2];
        const xc = c * ROW;
        for (let b = 0; b < BINS; b++) row[b] += w0 * input[xc + b] + w1 * input[xc + b + 1] + w2 * input[xc + b + 2];
      }
      const at = f * BINS;
      for (let b = 0; b < BINS; b++) {
        const k = row[b] > 0 ? 1 : LEAK;
        slope[at + b] = k;
        a[at + b] = row[b] * k;
      }
    }
    let out = w[size - 1];
    for (let u = 0; u < HIDDEN; u += 4) {
      const p0 = oDense + u * flat;
      const p1 = p0 + flat;
      const p2 = p1 + flat;
      const p3 = p2 + flat;
      let s0 = w[oDenseB + u];
      let s1 = w[oDenseB + u + 1];
      let s2 = w[oDenseB + u + 2];
      let s3 = w[oDenseB + u + 3];
      for (let i = 0; i < flat; i++) {
        const v = a[i];
        s0 += w[p0 + i] * v;
        s1 += w[p1 + i] * v;
        s2 += w[p2 + i] * v;
        s3 += w[p3 + i] * v;
      }
      h[u] = Math.tanh(s0);
      h[u + 1] = Math.tanh(s1);
      h[u + 2] = Math.tanh(s2);
      h[u + 3] = Math.tanh(s3);
    }
    for (let u = 0; u < HIDDEN; u++) out += w[oOut + u] * h[u];
    return out;
  }

  function backward(dOut, grad) {
    grad[size - 1] += dOut;
    da.fill(0);
    for (let u = 0; u < HIDDEN; u++) {
      grad[oOut + u] += dOut * h[u];
      dh[u] = dOut * w[oOut + u] * (1 - h[u] * h[u]);
      grad[oDenseB + u] += dh[u];
    }
    for (let u = 0; u < HIDDEN; u += 4) {
      const p0 = oDense + u * flat;
      const p1 = p0 + flat;
      const p2 = p1 + flat;
      const p3 = p2 + flat;
      const d0 = dh[u];
      const d1 = dh[u + 1];
      const d2 = dh[u + 2];
      const d3 = dh[u + 3];
      for (let i = 0; i < flat; i++) {
        const v = a[i];
        da[i] = da[i] + d0 * w[p0 + i] + d1 * w[p1 + i] + d2 * w[p2 + i] + d3 * w[p3 + i];
        grad[p0 + i] += d0 * v;
        grad[p1 + i] += d1 * v;
        grad[p2 + i] += d2 * v;
        grad[p3 + i] += d3 * v;
      }
    }
    for (let f = 0; f < FILTERS; f++) {
      const at = f * BINS;
      let sum = 0;
      for (let b = 0; b < BINS; b++) {
        row[b] = da[at + b] * slope[at + b];
        sum += row[b];
      }
      grad[oConvB + f] += sum;
      for (let c = 0; c < channels; c++) {
        const wc = (f * channels + c) * KERNEL;
        const xc = c * ROW;
        let g0 = 0;
        let g1 = 0;
        let g2 = 0;
        for (let b = 0; b < BINS; b++) {
          const d = row[b];
          g0 += d * x[xc + b];
          g1 += d * x[xc + b + 1];
          g2 += d * x[xc + b + 2];
        }
        grad[wc] += g0;
        grad[wc + 1] += g1;
        grad[wc + 2] += g2;
      }
    }
  }

  return { w, size, forward, backward };
}

/** Adam optimizer over one flat weight array. */
function createAdam(size, lr) {
  const m = new Float64Array(size);
  const v = new Float64Array(size);
  let t = 0;
  return (w, grad, decay) => {
    t++;
    const step = (lr * Math.sqrt(1 - 0.999 ** t)) / (1 - 0.9 ** t);
    for (let i = 0; i < size; i++) {
      const g = grad[i] + decay * w[i];
      m[i] = 0.9 * m[i] + 0.1 * g;
      v[i] = 0.999 * v[i] + 0.001 * g * g;
      w[i] -= (step * m[i]) / (Math.sqrt(v[i]) + 1e-8);
    }
  };
}

/**
 * Scores -> training targets with mean 0 and spread 1. A null score (too few trades, failed trial) counts as bad as the
 * worst real score; very bad outliers are cut at -3 so that they do not flatten the rest. Constant scores -> all 0.
 */
export function standardize(scores) {
  const ok = scores.filter(fin);
  if (!ok.length) return scores.map(() => 0);
  const worst = Math.min(...ok);
  const ys = scores.map((s) => (fin(s) ? s : worst));
  const mean = ys.reduce((p, c) => p + c, 0) / ys.length;
  const sd = Math.sqrt(ys.reduce((p, c) => p + (c - mean) ** 2, 0) / ys.length);
  if (!(sd > 1e-12 * (1 + Math.abs(mean)))) return ys.map(() => 0);
  return ys.map((y) => Math.max(-3, (y - mean) / sd));
}

/**
 * Ensemble. opts = { channels, rnd, nets?, updates?, batch?, lr?, decay? }.
 * fit(xs, ys): xs = encoded points, ys = standardized scores; trains new networks from scratch on all of them.
 * predict(x) -> { mean, std } in standardized units.
 */
export function createEnsemble({ channels, rnd, nets = NETS, updates = 60, batch = 12, lr = 0.015, decay = 1e-3 }) {
  let members = [];

  function trainOne(xs, ys) {
    const net = createNet(channels, rnd);
    const adam = createAdam(net.size, lr);
    const grad = new Float64Array(net.size);
    const order = xs.map((_, i) => i);
    const size = Math.min(batch, xs.length);
    let at = order.length;
    for (let u = 0; u < updates; u++) {
      grad.fill(0);
      for (let b = 0; b < size; b++) {
        if (at >= order.length) {
          for (let i = order.length - 1; i > 0; i--) {
            const j = Math.floor(rnd() * (i + 1));
            [order[i], order[j]] = [order[j], order[i]];
          }
          at = 0;
        }
        const i = order[at++];
        net.backward((net.forward(xs[i]) - ys[i]) / size, grad);
      }
      adam(net.w, grad, decay);
    }
    return net;
  }

  return {
    fit(xs, ys) {
      members = [];
      for (let i = 0; i < nets; i++) members.push(trainOne(xs, ys));
    },
    predict(x) {
      let sum = 0;
      let sq = 0;
      for (const net of members) {
        const y = net.forward(x);
        sum += y;
        sq += y * y;
      }
      const mean = sum / members.length;
      return { mean, std: Math.sqrt(Math.max(0, sq / members.length - mean * mean)) };
    },
  };
}
