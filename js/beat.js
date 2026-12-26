// Finds a song's beat: its tempo, where the beats fall, and how sure that is. Works on a whole song or
// on its drums alone (drumbeat.js). No DOM, so it also runs in a worker.
//
// 1. How suddenly each of 24 bands gets louder, 100 times a second. Bands count alike and every
//    stretch of the song counts alike, so a busy tune or one loud chorus can't hide the beat.
// 2. The tempo whose beat, half-bar and bar all repeat. A tempo that is off by 4:3 or 3:2 repeats too,
//    but only now and then.
// 3. The exact tempo and phase that hold through the whole song, from the phase of the beat in
//    each stretch: a steady song's phases line up, whatever plays over the drums.
import { fft } from './analysis.js';

export const BEAT_V = 1;      // bump when songs without a beat should be listened to again
const RATE = 100;             // onset frames per second
const BANDS = 24, SIZE = 1024;
const WIN = 12, STEP = 4;     // seconds listened to at a time, and between
const LO = 65, HI = 185;      // the tempos considered

// Mono samples at about 11 kHz.
export function monoOf(buffer) {
  const k = Math.max(1, Math.round(buffer.sampleRate / 11025)), n = Math.floor(buffer.length / k), x = new Float32Array(n);
  const a = buffer.getChannelData(0), b = buffer.getChannelData(Math.min(1, buffer.numberOfChannels - 1));
  for (let i = 0; i < n; i++) { let s = 0; for (let j = i * k; j < (i + 1) * k; j++) s += a[j] + b[j]; x[i] = s / (2 * k); }
  return { x, sr: buffer.sampleRate / k };
}

// Onset strength, 100 a second: overall, and of the kick drum's range alone.
export function onsets(x, sr) {
  const hop = sr / RATE, frames = Math.max(0, Math.floor((x.length - SIZE) / hop)), out = new Float32Array(frames), low = new Float32Array(frames), kick = [Math.ceil(35 * SIZE / sr), Math.floor(130 * SIZE / sr)], sub = [0, 0];
  const win = Float64Array.from({ length: SIZE }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / SIZE));
  const mel = f => 2595 * Math.log10(1 + f / 700), top = mel(Math.min(5000, sr / 2)), base = mel(30);
  const bandOf = Int32Array.from({ length: SIZE / 2 }, (_, k) => { const m = (mel(k * sr / SIZE) - base) / (top - base); return m < 0 || m >= 1 ? -1 : Math.floor(m * BANDS); });
  let peak = 1e-9;
  for (let i = 0; i < x.length; i += 7) peak = Math.max(peak, Math.abs(x[i]));
  const re = new Float64Array(SIZE), im = new Float64Array(SIZE), was = [new Float32Array(BANDS), new Float32Array(BANDS)], now = new Float32Array(BANDS);
  // Two frames at a time: a real signal needs only half of a complex transform.
  const split = (f, other) => {
    now.fill(0);
    let e = 0;
    for (let k = 1; k < SIZE / 2; k++) {
      const b = bandOf[k];
      if (b < 0) continue;
      const j = SIZE - k, r = other ? im[k] + im[j] : re[k] + re[j], i = other ? re[j] - re[k] : im[k] - im[j];
      now[b] += r * r + i * i;
      if (k >= kick[0] && k <= kick[1]) e += r * r + i * i;
    }
    let s = 0;
    for (let b = 0; b < BANDS; b++) {
      const v = Math.log1p(100 * Math.sqrt(now[b]) / (peak * 60)), d = v - Math.min(was[0][b], was[1][b]);   // against 20 ms ago
      if (f > 1 && d > 0) s += d;
      was[0][b] = was[1][b]; was[1][b] = v;
    }
    out[f] = s;
    e = Math.log1p(100 * Math.sqrt(e) / (peak * 60));
    if (f > 1) low[f] = Math.max(0, e - Math.min(sub[0], sub[1]));
    sub[0] = sub[1]; sub[1] = e;
  };
  for (let f = 0; f < frames; f += 2) {
    const a = Math.round(f * hop), b = Math.round((f + 1) * hop);
    for (let i = 0; i < SIZE; i++) { re[i] = x[a + i] * win[i]; im[i] = (x[b + i] || 0) * win[i]; }
    fft(re, im);
    split(f, false);
    if (f + 1 < frames) split(f + 1, true);
  }
  return { on: level(out), low: level(low) };
}
// Takes out the slow part, and evens out loud and quiet stretches.
function level(o) {
  const n = o.length, out = new Float32Array(n), S = new Float64Array(n + 1), Q = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) S[i + 1] = S[i] + o[i];
  const mean = (s, i, w) => { const a = Math.max(0, i - w), b = Math.min(n, i + w + 1); return (s[b] - s[a]) / (b - a); };
  for (let i = 0; i < n; i++) out[i] = Math.max(0, o[i] - mean(S, i, 40));
  for (let i = 0; i < n; i++) Q[i + 1] = Q[i] + out[i] * out[i];
  const all = Math.sqrt(Q[n] / Math.max(1, n)) || 1;
  for (let i = 0; i < n; i++) out[i] = Math.min(6, out[i] / Math.max(0.15 * all, Math.sqrt(mean(Q, i, 400))));
  return out;
}

// How strongly the onsets repeat at each tempo, over the whole song.
function tempos(o) {
  const n = o.length, W = WIN * RATE, maxLag = Math.ceil(4 * 60 * RATE / LO) + 2, ac = new Float64Array(maxLag + 1);
  let used = 0;
  for (let a = 0; a + W <= n || a === 0; a += STEP * RATE) {
    const z = Math.min(n, a + W), v = new Float64Array(maxLag + 1);
    let mean = 0;
    for (let i = a; i < z; i++) mean += o[i];
    mean /= z - a;
    for (let lag = 0; lag <= maxLag; lag += lag ? 1 : 20) {
      let s = 0;
      for (let i = a; i + lag < z; i++) s += (o[i] - mean) * (o[i + lag] - mean);
      v[lag] = s / (z - a - lag);
    }
    if (v[0] > 1e-6) { for (let l = 0; l <= maxLag; l++) ac[l] += v[l] / v[0]; used++; }
    if (z === n) break;
  }
  for (let l = 0; l <= maxLag; l++) ac[l] /= Math.max(1, used);
  const at = x => { const i = Math.floor(x); let b = -1; for (let j = i - 1; j <= i + 2; j++) b = Math.max(b, ac[j] ?? -1); return b; };
  const out = [];
  for (let bpm = LO; bpm <= HI; bpm += 0.5) {
    const P = 60 * RATE / bpm, prior = Math.exp(-0.5 * (Math.log2(bpm / 118) / 0.75) ** 2);
    out.push({ bpm, v: (at(P) + 1.1 * at(2 * P) + 0.5 * at(3 * P) + 1.2 * at(4 * P)) / 3.8 * (0.45 + 0.55 * prior) + 0.02 * prior });
  }
  return out;
}

// The beat's strength and phase in each stretch of the song at one tempo, as complex numbers: once a
// beat, and twice a beat.
const LEN = 8 * RATE;
function phases(o, bpm) {
  const w = 2 * Math.PI * bpm / 60 / RATE, out = [];
  for (let a = 0; a + LEN / 2 <= o.length; a += LEN / 2) {
    const z = Math.min(o.length, a + LEN), r = [0, 0, 0, 0];
    let sum = 1e-9;
    for (let i = a; i < z; i++) {
      const v = o[i];
      if (!v) continue;
      const c = Math.cos(w * i), s = Math.sin(w * i);
      sum += v; r[0] += v * c; r[1] += v * s; r[2] += v * (c * c - s * s); r[3] += v * 2 * c * s;
    }
    out.push({ t: (a + z) / 2 / RATE, r: r.map(v => v / sum), sum });
  }
  return out;
}
// The tempo near bpm at which those phases agree best through the song.
function settle(o, bpm) {
  const z = phases(o, bpm);
  let best = null;
  for (let d = -0.012; d <= 0.012; d += 0.00005) {
    let a = 0, b = 0, c = 0, e = 0;
    for (const { t, r } of z) {
      const p = 2 * Math.PI * d * bpm / 60 * t, k = Math.cos(p), s = Math.sin(p), k2 = k * k - s * s, s2 = 2 * k * s;
      a += r[0] * k - r[1] * s; b += r[0] * s + r[1] * k; c += r[2] * k2 - r[3] * s2; e += r[2] * s2 + r[3] * k2;
    }
    const v = Math.hypot(a, b) + 0.5 * Math.hypot(c, e);
    if (!best || v > best.v) best = { v, bpm: bpm * (1 + d) };
  }
  return best.bpm;
}

// The onsets folded onto one beat: how much falls at each of 48 moments of it.
const BINS = 48;
function fold(o, P, a = 0, z = o.length) {
  const h = new Float64Array(BINS), c = new Float64Array(BINS);
  for (let i = a; i < z; i++) { const b = Math.floor((i / P % 1) * BINS); h[b] += o[i]; c[b]++; }
  const v = Float64Array.from(h, (x, i) => x / Math.max(1, c[i]));
  return v.map((_, i) => (v[(i + BINS - 1) % BINS] + 2 * v[i] + v[(i + 1) % BINS]) / 4);
}
const top = h => h.reduce((b, v, i) => (v > h[b] ? i : b), 0);

// How well one steady grid at this tempo fits the song.
// hold: the share of the song where the grid holds. Strong off-beats are fine, so the peak may sit half
// a beat away, but not anywhere else. clear: how far the beat stands out from the average moment.
function fit(o, low, bpm) {
  const P = 60 * RATE / bpm, h = fold(o, P), l = fold(low, P);
  const peak = top(h);
  let held = 0, all = 0, clear = 0;
  for (let a = 0; a + LEN / 2 <= o.length; a += LEN / 2) {
    const w = fold(o, P, a, Math.min(o.length, a + LEN)), mean = w.reduce((s, v) => s + v, 0) / BINS;
    if (!(mean > 0.02)) continue;                       // nothing there to keep time by
    const near = m => Math.max(...[-3, -2, -1, 0, 1, 2, 3].map(d => w[(m + d + BINS) % BINS]));
    const best = Math.max(near(peak), near((peak + BINS / 2) % BINS)), c = Math.max(0, best / mean - 1);
    all++; clear += c; if (best >= 0.85 * w[top(w)] && c > 0.35) held++;
  }
  // The loudest moment of a beat may be a hat or a clap between the beats. The kick says which it is.
  let at = peak;
  const kick = m => Math.max(l[(m + BINS - 1) % BINS], l[m], l[(m + 1) % BINS]);
  for (const [d, much] of [[1 / 2, 1.2], [1 / 3, 1.6], [2 / 3, 1.6]]) {
    let m = (peak + Math.round(d * BINS)) % BINS;
    for (const q of [(m + 1) % BINS, (m + BINS - 1) % BINS]) if (h[q] > h[m]) m = q;
    if (kick(m) > much * kick(peak) && kick(m) > kick(at) && h[m] > 0.35 * h[peak]) at = m;
  }
  const y = [h[(at + BINS - 1) % BINS], h[at], h[(at + 1) % BINS]], q = y[0] - 2 * y[1] + y[2];
  const sub = q < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (y[0] - y[2]) / q)) : 0;
  return { bpm, phase: (at + 0.5 + sub) / BINS * P, hold: all ? held / all : 0, clear: all ? clear / all : 0 };
}

const LAG = 0.0693;           // seconds from an onset frame's start to the hit it hears; set from clicks

// Which beat of the four is the "one": where the bass and the chords move most, helped by the kick.
function downbeat(x, sr, low, first, bpm) {
  const N = 2048, beat = 60 / bpm, sum = [0, 0, 0, 0], kick = [0, 0, 0, 0], cnt = [0, 0, 0, 0], re = new Float64Array(N), im = new Float64Array(N);
  let prev = null;
  for (let b = 0, t = first; t < x.length / sr - 1; b++, t += beat) {
    const a = Math.round((t + 0.05) * sr), c = new Float64Array(24);
    for (let i = 0; i < N; i++) { re[i] = (x[a + i] || 0) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / N)); im[i] = 0; }
    fft(re, im);
    for (let k = 1; k < N / 2; k++) {
      const f = k * sr / N;
      if (f >= 40 && f <= 1200) c[(((Math.round(69 + 12 * Math.log2(f / 440)) % 12) + 12) % 12) + (f < 200 ? 0 : 12)] += Math.sqrt(Math.hypot(re[k], im[k]));
    }
    const len = Math.hypot(...c);
    if (len > 0.5) {
      for (let q = 0; q < 24; q++) c[q] /= len;
      if (prev) { sum[b % 4] += 1 - c.reduce((s, v, q) => s + v * prev[q], 0); cnt[b % 4]++; }
      prev = c;
    } else prev = null;
    const f = Math.round((t - LAG) * RATE);
    kick[b % 4] += Math.max(low[f - 2] || 0, low[f - 1] || 0, low[f] || 0, low[f + 1] || 0, low[f + 2] || 0);
  }
  const share = v => { const m = v.reduce((s, q) => s + q, 0) / 4 || 1; return v.map(q => q / m); };
  const move = share(sum.map((s, i) => s / Math.max(1, cnt[i]))), k = share(kick), v = move.map((m, i) => m + 0.5 * k[i]);
  return v.indexOf(Math.max(...v));
}

// A song's beat: { bpm, firstBeat, conf }. From 0.5 up (GRID_OK) it is a beat to mix by. tune: the
// samples to find the bar in, if not the same (the whole song, when x is only its drums).
export function findBeat(x, sr, tune = x, debug = false) {
  const { on, low } = onsets(x, sr), n = on.length, none = { bpm: 120, firstBeat: 0, conf: 0 };
  if (n < 4 * RATE || !on.some(v => v > 0)) return none;
  const T = tempos(on), rep = b => T[Math.max(0, Math.min(T.length - 1, Math.round((b - LO) / 0.5)))].v;
  const peaks = T.filter((q, i) => q.v >= (T[i - 1]?.v ?? 0) && q.v >= (T[i + 1]?.v ?? 0)).sort((a, b) => b.v - a.v).slice(0, 5);
  const tries = [];
  for (const q of peaks) {
    const b = settle(on, q.bpm);
    for (const c of [b, 2 * b, b / 2]) if (c >= LO && c <= HI && !tries.some(t => Math.abs(t / c - 1) < 0.0005)) tries.push(c);
  }
  const tried = tries.map(b => { const f = fit(on, low, b), r = rep(b); return { ...f, rep: r, v: r * (0.3 + 0.7 * f.hold) * Math.min(1, f.clear / 3.5) }; }).sort((p, q) => q.v - p.v);
  const g = tried[0];
  if (!g) return none;
  let bpm = Math.round(g.bpm * 100) / 100;
  if (Math.abs(g.bpm - Math.round(g.bpm)) < 0.03) bpm = Math.round(g.bpm);                     // made on a computer
  const conf = Math.round(g.hold * Math.max(0, Math.min(1, (g.clear - 1) / 1.5)) * 100) / 100;
  // A rounded tempo turns about the middle of the song, so the beats stay where they were heard there.
  const mid = Math.round((n / 2 - g.phase) / (6000 / g.bpm)), P = 60 / bpm;
  let first = (g.phase + mid * 6000 / g.bpm) / RATE + LAG - mid * P;
  first = ((first % P) + P) % P;
  first += downbeat(tune, sr, low, first, bpm) * P;
  const out = { bpm, firstBeat: first, conf };
  return debug ? { ...out, tried } : out;
}
