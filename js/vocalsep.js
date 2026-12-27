// The voice of a song, from a model that does nothing else: Mel-Band RoFormer (see aistems.js for
// which one and its licence). The model gets the song's spectrum in pieces of 11 seconds and answers
// with a complex mask: how much of each frequency, at each moment, is voice. This file is the part
// around it: spectrum, mask, back to sound, and joining the pieces.
export const FFT = 2048, HOP = 441, FRAMES = 1100, BINS = FFT / 2 + 1;
export const PIECE = (FRAMES - 1) * HOP;           // samples of song in one piece (11 s at 44.1 kHz)
const STEP = 8 * 44100;                            // a new piece every 8 s, so they overlap by 3
const BITS = Math.log2(FFT);
const REV = Uint16Array.from({ length: FFT }, (_, i) => { let r = 0; for (let b = 0; b < BITS; b++) r |= ((i >> b) & 1) << (BITS - 1 - b); return r; });
const COS = Float64Array.from({ length: FFT / 2 }, (_, k) => Math.cos(2 * Math.PI * k / FFT)), SIN = Float64Array.from({ length: FFT / 2 }, (_, k) => Math.sin(2 * Math.PI * k / FFT));
const WIN = Float32Array.from({ length: FFT }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / FFT));

// In place, complex. dir: -1 there, 1 back (not scaled).
function fft(re, im, dir) {
  for (let i = 0; i < FFT; i++) { const j = REV[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let half = 1; half < FFT; half *= 2) {
    const step = FFT / 2 / half;
    for (let j = 0; j < half; j++) {
      const c = COS[j * step], s = dir * SIN[j * step];
      for (let a = j; a < FFT; a += 2 * half) {
        const b = a + half, x = re[b] * c - im[b] * s, y = re[b] * s + im[b] * c;
        re[b] = re[a] - x; im[b] = im[a] - y; re[a] += x; im[a] += y;
      }
    }
  }
}
// Left and right (PIECE samples each) as the model reads them: [bin and side][frame][real, imaginary].
export function spectrum(L, R, out = new Float32Array(2 * BINS * FRAMES * 2)) {
  const re = new Float64Array(FFT), im = new Float64Array(FFT), n = PIECE, half = FFT / 2;
  for (let f = 0; f < FRAMES; f++) {
    for (let i = 0; i < FFT; i++) { let p = f * HOP - half + i; if (p < 0) p = -p; else if (p >= n) p = 2 * (n - 1) - p; re[i] = L[p] * WIN[i]; im[i] = R[p] * WIN[i]; }
    fft(re, im, -1);                               // both sides at once: left in the real part, right in the other
    for (let k = 0; k < BINS; k++) {
      const m = (FFT - k) % FFT, l = 2 * (2 * k * FRAMES + f), r = l + 2 * FRAMES;
      out[l] = (re[k] + re[m]) / 2; out[l + 1] = (im[k] - im[m]) / 2;
      out[r] = (im[k] + im[m]) / 2; out[r + 1] = (re[m] - re[k]) / 2;
    }
  }
  return out;
}
// The spectrum with the mask on it, back to sound: [left, right], PIECE samples each.
export function unspectrum(S, M = null) {
  const re = new Float64Array(FFT), im = new Float64Array(FFT), half = FFT / 2, len = PIECE + FFT;
  const L = new Float32Array(len), R = new Float32Array(len), W = new Float32Array(len);
  for (let f = 0; f < FRAMES; f++) {
    for (let k = 0; k < BINS; k++) {
      const l = 2 * (2 * k * FRAMES + f), r = l + 2 * FRAMES;
      let a = S[l], b = S[l + 1], c = S[r], d = S[r + 1];
      if (M) { const p = M[l], q = M[l + 1], u = M[r], v = M[r + 1]; [a, b, c, d] = [a * p - b * q, a * q + b * p, c * u - d * v, c * v + d * u]; }
      if (k === 0 || k === half) b = d = 0;
      re[k] = a - d; im[k] = b + c;
      if (k && k < half) { re[FFT - k] = a + d; im[FFT - k] = c - b; }
    }
    fft(re, im, 1);
    for (let i = 0, p = f * HOP; i < FFT; i++, p++) { L[p] += re[i] / FFT * WIN[i]; R[p] += im[i] / FFT * WIN[i]; W[p] += WIN[i] * WIN[i]; }
  }
  const cut = x => { const y = new Float32Array(PIECE); for (let i = 0; i < PIECE; i++) y[i] = x[i + half] / Math.max(1e-8, W[i + half]); return y; };
  return [cut(L), cut(R)];
}
// The voice in a whole song at 44.1 kHz. model: async spectrum -> mask.
export async function voiceOf(L, R, model, onProgress = () => {}) {
  const n = L.length, out = { L: new Float32Array(n), R: new Float32Array(n) }, W = new Float32Array(n), S = new Float32Array(2 * BINS * FRAMES * 2);
  const starts = [0];
  while (starts.at(-1) + PIECE < n) starts.push(Math.min(starts.at(-1) + STEP, n - PIECE));
  const w = Float32Array.from({ length: PIECE }, (_, i) => 0.02 + Math.sin(Math.PI * (i + 0.5) / PIECE) ** 2);
  const l = new Float32Array(PIECE), r = new Float32Array(PIECE);
  for (const [i, s] of starts.entries()) {
    const m = Math.min(PIECE, n - s);
    l.fill(0); r.fill(0); l.set(L.subarray(s, s + m)); r.set(R.subarray(s, s + m));
    spectrum(l, r, S);
    const [a, b] = unspectrum(S, await model(S));
    for (let j = 0; j < m; j++) { out.L[s + j] += a[j] * w[j]; out.R[s + j] += b[j] * w[j]; W[s + j] += w[j]; }
    onProgress((i + 1) / starts.length);
  }
  for (let j = 0; j < n; j++) { out.L[j] /= W[j]; out.R[j] /= W[j]; }
  return out;
}
