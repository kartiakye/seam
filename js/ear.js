// Hearing: measures the sound of songs that are not in the catalogue, so they can be matched too.
// The model itself runs on the ideas server; it gets these measurements of 90 seconds (how loud each
// of 64 pitch bands is, 50 times a second), never the audio.
//
// It must measure exactly as songrec/ear.py does, or the numbers mean nothing. Change both together.
import { fft, chromaOf, majorMinor } from './analysis.js';

const SR = 24000, N = 1024, HOP = 480, MELS = 64, FMIN = 30, FMAX = 11000;
const CHUNK = SR * 5, FRAMES = Math.floor((CHUNK - N) / HOP) + 1;
const START = 30, LEN = 90; // seconds: past the intro, as the catalogue's clips are
const STEP = 5000;          // whole numbers per unit of log power (the server divides by it)

// Mono samples -> { m: log power, chunks x MELS x FRAMES, major: how major rather than minor it is }
export function measure(x, sr) {
  const y = resample(x, sr, SR), c = chromaOf(resample(y, SR, 11025), 11025);
  return { m: Int16Array.from(spectrogram(y), v => Math.max(-32767, Math.min(32767, Math.round(v * STEP)))), major: c ? majorMinor(c) : 0 };
}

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
// Measures one song at a time in a worker. listen(buffer) resolves to what measure() returns.
export class Listener {
  constructor() { this.worker = null; this.jobs = new Map(); this.n = 0; }
  listen(buffer) {
    if (!this.worker) {
      this.worker = new Worker(new URL('./ear-worker.js', import.meta.url), { type: 'module' });
      this.worker.onmessage = ({ data: { id, r, error } }) => {
        const j = this.jobs.get(id);
        this.jobs.delete(id);
        if (error) j?.reject(new Error(error)); else j?.resolve(r);
      };
      this.worker.onerror = e => { // it couldn't start
        for (const j of this.jobs.values()) j.reject(new Error(e.message || 'the listener stopped'));
        this.jobs.clear(); this.worker = null;
      };
    }
    const id = ++this.n, x = excerpt(buffer);
    return new Promise((resolve, reject) => {
      this.jobs.set(id, { resolve, reject });
      this.worker.postMessage({ id, x, sr: buffer.sampleRate }, [x.buffer]);
    });
  }
  stop() { this.worker?.terminate(); this.worker = null; } // frees its memory; the next song starts it again
}
