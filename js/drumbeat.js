// The beat of a song whose whole mix hides it, from its separated drums (AI stems). Beat sync and
// beat-matched mixes need it. Runs in drumbeat-worker.js; no DOM.
import { detectTempo, gridConfidence, fft, GRID_OK } from './analysis.js';

// The beat, from the drums alone: hand drums and claps confuse the whole mix, the drum stem less so.
// The quick guess stands if it holds all song long; if not, every tempo is tried against the whole song.
function drumGrid(x, sr) {
  const R = 200, h = sr / R, frames = Math.floor(x.length / h), lo = new Float32Array(frames), all = new Float32Array(frames);
  const k = 1 - Math.exp(-2 * Math.PI * 180 / sr);
  let a = 0, b = 0;
  for (let f = 0; f < frames; f++) for (let i = Math.floor(f * h); i < Math.floor((f + 1) * h); i++) { a += k * (x[i] - a); b += k * (a - b); lo[f] += b * b; all[f] += x[i] * x[i]; }
  const t = detectTempo(lo, all, frames), s = t.onset;
  const quick = { bpm: t.bpm, firstBeat: t.firstBeat, conf: gridConfidence(s, t.bpm, t.firstBeat) };
  if (quick.conf >= GRID_OK) return quick;
  let best = null;
  for (let bpm = 70; bpm <= 180; bpm += 0.05) {
    const P = 60 * R / bpm, prior = Math.exp(-0.5 * (Math.log2(bpm / 122) / 0.9) ** 2);
    for (let ph = 0; ph < P; ph += 2) {
      let sum = 0, c = 0;
      for (let q = ph; q < frames; q += P) { sum += s[Math.round(q)] || 0; c++; }
      const v = sum / c * prior;
      if (!best || v > best.v) best = { v, bpm, ph };
    }
  }
  best.conf = gridConfidence(s, best.bpm, best.ph / R);
  return { bpm: Math.round(best.bpm * 100) / 100, firstBeat: best.ph / R, conf: best.conf };
}

// Which beat of the four is the "one": the one where the bass and the chords move most.
function downbeat(x, sr, grid) {
  const N = 2048, win = new Float32Array(N), beat = 60 / grid.bpm, sum = [0, 0, 0, 0], cnt = [0, 0, 0, 0];
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  const re = new Float64Array(N), im = new Float64Array(N);
  for (const [src, lo, hi] of [[x.bass, 40, 300], [x.other, 60, 1200]]) {
    let prev = null;
    for (let b = 0, t = grid.firstBeat % beat; t < src.length / sr - 1; b++, t += beat) {
      const a = Math.round((t + 0.05) * sr), c = new Float64Array(12);
      for (let i = 0; i < N; i++) { re[i] = (src[a + i] || 0) * win[i]; im[i] = 0; }
      fft(re, im);
      for (let k = 1; k < N / 2; k++) {
        const f = k * sr / N;
        if (f >= lo && f <= hi) c[((Math.round(69 + 12 * Math.log2(f / 440)) % 12) + 12) % 12] += Math.hypot(re[k], im[k]);
      }
      const len = Math.hypot(...c);
      if (len > 0.5) { // something is playing
        for (let q = 0; q < 12; q++) c[q] /= len;
        if (prev) { sum[b % 4] += 1 - c.reduce((s, v, q) => s + v * prev[q], 0); cnt[b % 4]++; }
        prev = c;
      } else prev = null;
    }
  }
  const v = sum.map((s, i) => s / Math.max(1, cnt[i])), j = v.indexOf(Math.max(...v));
  return grid.firstBeat % beat + j * beat;
}

// x: { drums, bass, other } as mono samples at sr. Null if the drums have no steady beat either.
export function drumBeat(x, sr) {
  const g = drumGrid(x.drums, sr);
  return g.conf >= GRID_OK ? { bpm: g.bpm, firstBeat: Math.round(downbeat(x, sr, g) * 1000) / 1000, conf: g.conf } : null;
}
