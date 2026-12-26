// Hearing: gives any song a sound fingerprint, energy and mood from its audio, so songs that are
// not in the catalogue can be matched too. A small network (catalogue/ear.json, trained by the
// song recommender to imitate a much bigger one) listens to 90 seconds in a worker.
//
// It must compute exactly what songrec/ear.py does, or the numbers mean nothing. Change both together.
// What it hears in a song (hear) is kept with the track; turning that into a fingerprint (read) is
// redone on every load, because the fingerprint's axes change whenever the catalogue is rebuilt.
import { fft, chromaOf, majorMinor } from './analysis.js';

const SR = 24000, N = 1024, HOP = 480, MELS = 64, FMIN = 30, FMAX = 11000;
const CHUNK = SR * 5, FRAMES = Math.floor((CHUNK - N) / HOP) + 1;
const START = 30, LEN = 90; // seconds: past the intro, as the catalogue's clips are

const bytes = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const floats = s => new Float32Array(bytes(s).buffer);

export class Ear {
  constructor(data) {
    this.id = data.id;
    this.catalogue = data.catalogue; // the catalogue its fingerprints belong to
    this.width = data.width;
    this.blocks = data.blocks;
    this.r = Object.fromEntries(Object.entries(data.readout).map(([k, v]) => [k, floats(v)]));
    this.data = data;
    this.net = null;
  }

  weights() {
    if (this.net) return this.net;
    this.net = {};
    for (const [k, t] of Object.entries(this.data.net)) {
      if (t.f) { this.net[k] = floats(t.f); continue; }
      const q = new Int8Array(bytes(t.q).buffer), s = floats(t.s), row = q.length / s.length;
      const w = this.net[k] = new Float32Array(q.length);
      for (let i = 0; i < q.length; i++) w[i] = q[i] * s[(i / row) | 0];
    }
    return this.net;
  }

  // Everything the readout needs to know about a song, from its mono samples.
  hear(x, sr) {
    const y = resample(x, sr, SR);
    const m = spectrogram(y), chunks = m.length / (MELS * FRAMES);
    const c = chromaOf(resample(y, SR, 11025), 11025), W = this.width, out = new Float32Array(4 * W + 3 * MELS + 2);
    let lev = 0;
    for (let i = 0; i < m.length; i++) lev += m[i];
    lev /= m.length;
    for (let i = 0; i < m.length; i++) m[i] -= lev;

    const feats = [];
    for (let k = 0; k < chunks; k++) feats.push(this.run(m.subarray(k * MELS * FRAMES, (k + 1) * MELS * FRAMES)));
    for (let i = 0; i < 2 * W; i++) {
      let s = 0, v = 0;
      for (const f of feats) s += f[i];
      s /= chunks;
      for (const f of feats) v += (f[i] - s) ** 2;
      out[i] = s;
      out[2 * W + i] = chunks > 1 ? Math.sqrt(v / (chunks - 1)) : 0;
    }

    // Plain numbers about the whole clip: level, spectrum, how much it moves, major or minor.
    let o = 4 * W;
    out[o++] = lev;
    for (let b = 0; b < MELS; b++) {
      let s = 0, ss = 0, d = 0, dd = 0, prev = null, n = 0;
      for (let k = 0; k < chunks; k++) {
        for (let t = 0, a = (k * MELS + b) * FRAMES; t < FRAMES; t++, a++, n++) {
          const v = m[a];
          s += v; ss += v * v;
          if (prev !== null) { d += v - prev; dd += (v - prev) ** 2; }
          prev = v;
        }
      }
      out[o + b] = s / n;
      out[o + MELS + b] = Math.sqrt(Math.max(0, ss / n - (s / n) ** 2));
      out[o + 2 * MELS + b] = Math.sqrt(Math.max(0, dd / (n - 1) - (d / (n - 1)) ** 2));
    }
    out[o + 3 * MELS] = c ? majorMinor(c) : 0;
    return out;
  }

  // The network on one 5 s chunk: MELS x FRAMES in, mean and spread of its features out.
  run(m) {
    const w = this.weights(), W = this.width;
    let x = new Float32Array(MELS * FRAMES), T = FRAMES;
    for (let b = 0; b < MELS; b++) for (let t = 0; t < T; t++) x[b * T + t] = (m[b * T + t] - w.mm[b]) / w.ms[b];
    [x, T] = conv(x, T, MELS, w['i.weight'], w['i.bias'], 5, 2);
    relu(x);
    for (let k = 0; k < this.blocks; k++) {
      if (k === this.blocks >> 1) [x, T] = conv(x, T, W, w['down.weight'], w['down.bias'], 3, 2);
      const p = `m.${k}.`;
      let y = depthwise(norm(x, T, w, p + 'n'), T, w[p + 'd.weight'], w[p + 'd.bias'], 7);
      [y] = conv(y, T, W, w[p + 'a.weight'], w[p + 'a.bias'], 1, 1);
      relu(y);
      [y] = conv(y, T, 2 * W, w[p + 'b.weight'], w[p + 'b.bias'], 1, 1);
      for (let i = 0; i < x.length; i++) x[i] += y[i];
    }
    x = relu(norm(x, T, w, 'o'));
    const out = new Float32Array(2 * W);
    for (let c = 0; c < W; c++) {
      let s = 0, v = 0;
      for (let t = 0; t < T; t++) s += x[c * T + t];
      s /= T;
      for (let t = 0; t < T; t++) v += (x[c * T + t] - s) ** 2;
      out[c] = s;
      out[W + c] = Math.sqrt(v / (T - 1) + 1e-5);
    }
    return out;
  }

  // What was heard -> { vec: unit fingerprint, energy, mood }
  read(x) {
    const { mu, sd, w, b } = this.r, K = b.length, y = Float64Array.from(b);
    if (x.length !== mu.length) return null;
    for (let i = 0; i < x.length; i++) {
      const v = (x[i] - mu[i]) / sd[i];
      for (let k = 0; k < K; k++) y[k] += v * w[i * K + k];
    }
    const vec = Float32Array.from(y.subarray(0, K - 2)), n = Math.hypot(...vec) || 1;
    for (let k = 0; k < vec.length; k++) vec[k] /= n;
    return { vec, energy: y[K - 2], mood: y[K - 1] };
  }
}

// ---------- network layers (x is channels x T) ----------
function conv(x, T, C, w, bias, k, stride) {
  const pad = k >> 1, O = bias.length, U = Math.floor((T + 2 * pad - k) / stride) + 1, y = new Float32Array(O * U);
  for (let o = 0; o < O; o++) {
    const row = y.subarray(o * U, (o + 1) * U).fill(bias[o]);
    for (let c = 0; c < C; c++) {
      const src = c * T;
      for (let j = 0; j < k; j++) {
        const v = w[(o * C + c) * k + j], off = j - pad;
        const u0 = off < 0 ? Math.ceil(-off / stride) : 0, u1 = Math.min(U, Math.floor((T - 1 - off) / stride) + 1);
        for (let u = u0, a = src + u0 * stride + off; u < u1; u++, a += stride) row[u] += v * x[a];
      }
    }
  }
  return [y, U];
}
function depthwise(x, T, w, bias, k) {
  const pad = k >> 1, y = new Float32Array(x.length);
  for (let c = 0; c < bias.length; c++) {
    for (let t = 0; t < T; t++) {
      let s = bias[c];
      for (let j = Math.max(0, pad - t); j < k && t + j - pad < T; j++) s += w[c * k + j] * x[c * T + t + j - pad];
      y[c * T + t] = s;
    }
  }
  return y;
}
function norm(x, T, w, p) {
  const g = w[p + '.weight'], b = w[p + '.bias'], mu = w[p + '.running_mean'], va = w[p + '.running_var'], y = new Float32Array(x.length);
  for (let c = 0; c < g.length; c++) {
    const s = g[c] / Math.sqrt(va[c] + 1e-5), o = b[c] - mu[c] * s;
    for (let t = 0; t < T; t++) y[c * T + t] = x[c * T + t] * s + o;
  }
  return y;
}
function relu(x) { for (let i = 0; i < x.length; i++) if (x[i] < 0) x[i] = 0; return x; }

// ---------- sound in ----------
// log10 mel power of each 5 s chunk: chunks x MELS x FRAMES.
function spectrogram(y) {
  if (y.length < CHUNK) { const z = new Float32Array(CHUNK); z.set(y); y = z; }
  const chunks = Math.floor(y.length / CHUNK), out = new Float32Array(chunks * MELS * FRAMES), bank = melBank();
  const re = new Float64Array(N), im = new Float64Array(N), win = Float64Array.from(re, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
  for (let k = 0; k < chunks; k++) {
    for (let t = 0; t < FRAMES; t++) {
      const a = k * CHUNK + t * HOP;
      for (let i = 0; i < N; i++) { re[i] = y[a + i] * win[i]; im[i] = 0; }
      fft(re, im);
      for (let b = 0; b < MELS; b++) {
        const { from, w } = bank[b];
        let s = 0;
        for (let i = 0; i < w.length; i++) { const f = from + i; s += w[i] * (re[f] * re[f] + im[f] * im[f]); }
        out[(k * MELS + b) * FRAMES + t] = Math.log10(s + 1e-6);
      }
    }
  }
  return out;
}

function melBank() {
  const mel = f => 2595 * Math.log10(1 + f / 700), hz = m => 700 * (10 ** (m / 2595) - 1), step = SR / N;
  const e = Array.from({ length: MELS + 2 }, (_, i) => hz(mel(FMIN) + (mel(FMAX) - mel(FMIN)) * i / (MELS + 1)));
  return Array.from({ length: MELS }, (_, b) => {
    const from = Math.floor(e[b] / step) + 1, w = [];
    for (let k = from; k * step < e[b + 2]; k++) w.push(Math.min((k * step - e[b]) / (e[b + 1] - e[b]), (e[b + 2] - k * step) / (e[b + 2] - e[b + 1])));
    if (!w.length) return { from: Math.floor(e[b + 1] / step + 0.5), w: [1] }; // narrower than one bin
    const s = w.reduce((x, y) => x + y, 0);
    return { from, w: w.map(v => v / s) };
  });
}

// Windowed-sinc resampling. (An OfflineAudioContext only interpolates in some browsers, which folds
// the top octave back into the range the network listens to.)
export function resample(x, from, to) {
  if (from === to) return x;
  let a = Math.round(from), b = Math.round(to);
  while (b) [a, b] = [b, a % b];
  const up = Math.round(to) / a, down = Math.round(from) / a; // output i sits at input i * down / up
  const cut = Math.min(1, to / from) * 0.97, half = Math.ceil(16 / cut), taps = 2 * half;
  const table = new Float32Array(up * taps);
  for (let p = 0; p < up; p++) {
    let s = 0;
    for (let j = 0; j < taps; j++) {
      const d = j - half + 1 - p / up, u = d / half;
      const sinc = d === 0 ? 1 : Math.sin(Math.PI * d * cut) / (Math.PI * d * cut);
      s += table[p * taps + j] = Math.abs(u) >= 1 ? 0 : sinc * (0.42 + 0.5 * Math.cos(Math.PI * u) + 0.08 * Math.cos(2 * Math.PI * u));
    }
    for (let j = 0; j < taps; j++) table[p * taps + j] /= s;
  }
  const n = Math.floor(x.length * up / down), y = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const at = i * down, c = Math.floor(at / up), row = (at % up) * taps, a0 = c - half + 1;
    let s = 0;
    for (let j = Math.max(0, -a0), J = Math.min(taps, x.length - a0); j < J; j++) s += table[row + j] * x[a0 + j];
    y[i] = s;
  }
  return y;
}

// The stretch of a decoded song to listen to, in mono: 0:30 to 2:00, or the start of a short one.
export function excerpt(buffer) {
  const sr = buffer.sampleRate, from = buffer.duration - START < LEN * 0.6 ? 0 : START * sr;
  const L = buffer.getChannelData(0), R = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : L;
  const x = new Float32Array(Math.min(LEN * sr, buffer.length - from));
  for (let i = 0; i < x.length; i++) x[i] = (L[from + i] + R[from + i]) / 2;
  return x;
}

// ---------- off the main thread ----------
// Listens to one song at a time in a worker. listen(buffer) resolves to what hear() returns.
export class Listener {
  constructor(ear) { this.ear = ear; this.worker = null; this.jobs = new Map(); this.n = 0; }
  listen(buffer) {
    if (!this.worker) {
      this.worker = new Worker(new URL('./ear-worker.js', import.meta.url), { type: 'module' });
      this.worker.onmessage = ({ data: { id, x, error } }) => {
        const j = this.jobs.get(id);
        this.jobs.delete(id);
        if (error) j?.reject(new Error(error)); else j?.resolve(x);
      };
      this.worker.onerror = e => { // it couldn't start
        for (const j of this.jobs.values()) j.reject(new Error(e.message || 'the listener stopped'));
        this.jobs.clear(); this.worker = null;
      };
      this.worker.postMessage({ data: this.ear.data });
    }
    const id = ++this.n, x = excerpt(buffer);
    return new Promise((resolve, reject) => {
      this.jobs.set(id, { resolve, reject });
      this.worker.postMessage({ id, x, sr: buffer.sampleRate }, [x.buffer]);
    });
  }
  stop() { this.worker?.terminate(); this.worker = null; } // frees its memory; the next song starts it again
}

export async function loadEar(url = new URL('../catalogue/ear.json', import.meta.url)) {
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    const d = await r.json();
    return d.v === 1 ? new Ear(d) : null;
  } catch (e) { return null; } // no ear here: only catalogue songs get a sound match
}
