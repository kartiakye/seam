// Signal-based stem split: drums, bass, vocals and other, with no AI model.
//
// Each stereo frame is turned into a spectrum (STFT, 4096-point Hann, 75% overlap). Then:
//   - Harmonic/percussive split (FitzGerald 2010): a sustained note is a horizontal line in the
//     spectrogram, a hit is a vertical one. Median-filtering across time keeps the sustained part,
//     across frequency keeps the hits. Soft masks from the two.
//   - Drums = the percussive part, at every frequency (kick, snare, hats).
//   - Bass = the harmonic part below ~150 Hz.
//   - Vocals = the harmonic part between ~200 Hz and ~7 kHz that sits in the centre of the stereo
//     image (left and right nearly identical), where lead vocals are almost always mixed.
//   - Other = everything left over, computed as mix − drums − bass − vocals, so the four stems
//     always add back up to the original exactly.
// Rough by design: some bleed is expected, and in a mono song every centred, sustained mid-range
// sound counts as "vocals".
//
// Frames sit on a fixed grid of the whole song (multiples of the hop), so any region split here
// matches the same region cut out of a whole-song split. That lets playback split only the parts
// it needs, in chunks, and join them seamlessly.
import { fft } from './analysis.js';

export const STEMS = ['drums', 'bass', 'vocals', 'other'];
export const STEM_LABELS = { drums: 'Drums', bass: 'Bass', vocals: 'Vocals', other: 'Other' };
export const STEM_PAD = 1.0;   // seconds of context needed on each side of a region

const KT = 8, KF = 8;          // median half-widths: 17 frames (~0.4 s) and 17 bins (~180 Hz)
const fftSize = sr => (sr > 60000 ? 8192 : 4096);

function quickMedian(a, n) {
  // median of a[0..n) by quickselect (n is small and odd), in place
  let lo = 0, hi = n - 1;
  const k = n >> 1;
  while (lo < hi) {
    const p = a[(lo + hi) >> 1];
    let i = lo, j = hi;
    while (i <= j) {
      while (a[i] < p) i++;
      while (a[j] > p) j--;
      if (i <= j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; }
    }
    if (k <= j) hi = j; else if (k >= i) lo = i; else break;
  }
  return a[k];
}

const smoothstep = (x, a, b) => { const u = Math.max(0, Math.min(1, (x - a) / (b - a))); return u * u * (3 - 2 * u); };

// L, R: channel samples that start at song sample `offset`. Returns {drums, bass, vocals, other},
// each {L, R} Float32Array for song samples [s0, s1). Needs ~STEM_PAD s of audio either side of
// the region where the song has it.
export function splitRegion(L, R, sr, offset, s0, s1, onProgress = null) {
  R = R || L;
  const N = fftSize(sr), H = N / 4, nb = N / 2 + 1;
  const len = L.length;
  const at = (x, i) => { const j = i - offset; return j >= 0 && j < len ? x[j] : 0; };

  // Frames k cover song samples [k*H - N/2, k*H + N/2).
  const pad = Math.round(STEM_PAD * sr);
  const kA = Math.floor(Math.max(offset, s0 - pad) / H), kB = Math.ceil(Math.min(offset + len, s1 + pad) / H);
  const nF = Math.max(0, kB - kA + 1);

  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N); // periodic Hann
  const norm = 1 / 1.5;                                                         // sum of Hann² at 75% overlap

  const re = new Float32Array(N), im = new Float32Array(N);
  const loadFrame = k => {
    const base = k * H - N / 2;
    for (let i = 0; i < N; i++) { re[i] = at(L, base + i) * win[i]; im[i] = at(R, base + i) * win[i]; }
    fft(re, im); // spectrum of l + i·r
  };

  // Pass 1: magnitude and centredness per bin.
  const M = new Float32Array(nF * nb), C = new Float32Array(nF * nb);
  for (let f = 0; f < nF; f++) {
    loadFrame(kA + f);
    for (let b = 0; b < nb; b++) {
      const c = (N - b) % N;
      const lr = (re[b] + re[c]) / 2, li = (im[b] - im[c]) / 2;   // L = (Z[b] + conj Z[N-b]) / 2
      const rr = (im[b] + im[c]) / 2, ri = (re[c] - re[b]) / 2;   // R = (Z[b] - conj Z[N-b]) / 2i
      const pl = lr * lr + li * li, pr = rr * rr + ri * ri;
      M[f * nb + b] = Math.sqrt(pl + pr);
      C[f * nb + b] = pl + pr > 1e-12 ? Math.max(0, (2 * (lr * rr + li * ri)) / (pl + pr)) : 0;
    }
    if (onProgress && f % 64 === 0) onProgress(0.4 * f / nF);
  }

  // Pass 2: masks per frame, then resynthesise three stems (other = remainder).
  const hz = b => b * sr / N;
  const lowW = new Float32Array(nb), bandW = new Float32Array(nb);
  for (let b = 0; b < nb; b++) {
    const f = hz(b);
    lowW[b] = 1 - smoothstep(f, 110, 220);
    bandW[b] = smoothstep(f, 180, 300) * (1 - smoothstep(f, 5000, 9000));
  }
  const n = s1 - s0;
  const out = { drums: [new Float32Array(n), new Float32Array(n)], bass: [new Float32Array(n), new Float32Array(n)], vocals: [new Float32Array(n), new Float32Array(n)] };
  const tmp = new Float32Array(2 * KT + 2 * KF + 2);
  const mD = new Float32Array(nb), mB = new Float32Array(nb), mV = new Float32Array(nb);
  const yr = new Float32Array(N), yi = new Float32Array(N);
  for (let f = 0; f < nF; f++) {
    const k = kA + f, base = k * H - N / 2;
    if (base + N <= s0 || base >= s1) continue;  // frame doesn't touch the output region
    for (let b = 0; b < nb; b++) {
      let c = 0;
      for (let g = Math.max(0, f - KT); g <= Math.min(nF - 1, f + KT); g++) tmp[c++] = M[g * nb + b];
      const h = quickMedian(tmp, c);
      c = 0;
      for (let q = Math.max(0, b - KF); q <= Math.min(nb - 1, b + KF); q++) tmp[c++] = M[f * nb + q];
      const p = quickMedian(tmp, c);
      const h2 = h * h, p2 = p * p, den = h2 + p2;
      const P = den > 1e-20 ? p2 / den : 0.5, Hm = 1 - P;
      const cen = C[f * nb + b], cen4 = cen * cen * cen * cen;
      mD[b] = P;
      mB[b] = Hm * lowW[b];
      mV[b] = Hm * (1 - lowW[b]) * bandW[b] * cen4;
    }
    loadFrame(k);
    for (const [name, m] of [['drums', mD], ['bass', mB], ['vocals', mV]]) {
      for (let j = 0; j < N; j++) { const b = j <= N / 2 ? j : N - j; yr[j] = re[j] * m[b]; yi[j] = -im[j] * m[b]; }
      fft(yr, yi); // conj(fft(conj Y)) / N = ifft(Y) = l_s + i·r_s
      const [oL, oR] = out[name];
      for (let i = 0; i < N; i++) {
        const t = base + i - s0;
        if (t < 0 || t >= n) continue;
        const w = win[i] * norm / N;
        oL[t] += yr[i] * w;
        oR[t] -= yi[i] * w;
      }
    }
    if (onProgress && f % 64 === 0) onProgress(0.4 + 0.6 * f / nF);
  }
  const oL = new Float32Array(n), oR = new Float32Array(n);
  for (let t = 0; t < n; t++) {
    oL[t] = at(L, s0 + t) - out.drums[0][t] - out.bass[0][t] - out.vocals[0][t];
    oR[t] = at(R, s0 + t) - out.drums[1][t] - out.bass[1][t] - out.vocals[1][t];
  }
  const res = { other: { L: oL, R: oR } };
  for (const s of ['drums', 'bass', 'vocals']) res[s] = { L: out[s][0], R: out[s][1] };
  return res;
}

// What to send to splitRegion for song samples [s0, s1): the padded slice of the channels.
export function regionSlice(chans, sr, s0, s1) {
  const pad = Math.round(STEM_PAD * sr) + fftSize(sr);
  const a = Math.max(0, s0 - pad), b = Math.min(chans[0].length, s1 + pad);
  return { offset: a, L: chans[0].slice(a, b), R: (chans[1] || chans[0]).slice(a, b) };
}
