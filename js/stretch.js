// Pitch-locked time-stretch (WSOLA). Renders part of a song at a changing speed without
// changing its key: short overlapping grains are read at the new speed, and each grain is
// nudged by up to 10 ms so its waveform lines up with the previous one.
//
// rate(t) is the song-seconds advanced per output second at output time t (1 = normal).
// Output sample t corresponds to song position p0 + integral of rate, within +-10 ms.
export function wsola(...args) {
  const job = wsolaSteps(...args);
  for (;;) { const r = job.next(); if (r.done) return r.value; }
}
// The same, pausing every few grains so the page can do other things in between (see soft() in engine.js).
export function* wsolaSteps(channels, sr, p0, rate, outDur, plan = null) {
  const N = grainLen(sr), H = N / 2, len = channels[0].length, outLen = Math.ceil(outDur * sr);
  const out = channels.map(() => new Float32Array(outLen)), win = hann(N), pick = grainPicker(channels, sr);
  // Grain k covers output samples [g, g + N) with g = k*H - H, so sample 0 is already at full level.
  let src = p0 * sr - rate(0) * H;   // ideal song position (samples) of the current grain's start
  let prev = null, n = 0;            // where the previous grain was read from
  for (let g = -H; g < outLen; g += H) {
    const best = pick(Math.round(src), prev);
    if (best + N > len) break;
    if (plan) plan.push(g, best);
    for (let ch = 0; ch < channels.length; ch++) {
      const x = channels[ch], y = out[ch];
      const i0 = Math.max(0, -g), i1 = Math.min(N, outLen - g);
      for (let i = i0; i < i1; i++) y[g + i] += x[best + i] * win[i];
    }
    prev = best;
    src += rate(Math.max(0, (g + H + H / 2) / sr)) * H;
    if (++n % 24 === 0) yield;
  }
  return out;
}
const grainLen = sr => 2048 * Math.max(1, Math.round(sr / 44100));   // ~46 ms; grains overlap by half
const hann = N => Float32Array.from({ length: N }, (_, i) => Math.sin(Math.PI * i / N) ** 2); // sums to 1 at 50% overlap

// Where to read the next grain: near `ideal`, where it best carries on from the previous grain.
function grainPicker(channels, sr) {
  const N = grainLen(sr), H = N / 2, TOL = Math.round(0.01 * sr), D = 4;   // search +-10 ms, in coarse steps first
  const len = channels[0].length, m0 = channels[0], m1 = channels[1] || channels[0];
  const mono = i => m0[i] + m1[i];
  const score = (c, target, step) => {
    let s = 0;
    for (let i = 0; i < H; i += step) s += mono(c + i) * mono(target + i);
    return s;
  };
  return (ideal, prev) => {
    let best = ideal;
    if (prev != null) {
      const target = prev + H; // natural continuation of the previous grain
      const lo = Math.max(0, ideal - TOL), hi = Math.min(len - N - 1, ideal + TOL);
      // Coarse search. Steady tones match equally well every pitch period, so among the
      // near-best offsets take the one closest to the ideal position: timing stays tight.
      const cs = [];
      let bs = -Infinity;
      for (let c = lo; c <= hi; c += D) { const v = score(c, target, D); cs.push([c, v]); if (v > bs) bs = v; }
      const good = bs > 0 ? bs * 0.92 : bs;
      let bd = Infinity;
      for (const [c, v] of cs) if (v >= good && Math.abs(c - ideal) < bd) { bd = Math.abs(c - ideal); best = c; }
      const c0 = best;
      bs = -Infinity;
      for (let c = Math.max(lo, c0 - D + 1); c <= Math.min(hi, c0 + D - 1); c++) {
        const s = score(c, target, 1);
        if (s > bs) { bs = s; best = c; }
      }
    }
    return Math.max(0, best);
  };
}

// The same stretch a little at a time, at a speed you can change as it goes: a tempo slider being
// moved. next(n, rate, extra) gives the next n samples, plus `extra` that the piece after starts with.
export class StretchStream {
  constructor(channels, sr, p0, rate) {
    this.x = channels; this.sr = sr; this.N = grainLen(sr); this.H = this.N / 2;
    this.win = hann(this.N); this.pick = grainPicker(channels, sr);
    this.src = p0 * sr - rate * this.H; this.prev = null;
    this.g = -this.H;                                     // output sample the next grain starts at, from the start of acc
    this.acc = channels.map(() => new Float32Array(this.N * 4));
    this.p = p0;                                          // song position (s) of the next sample out
  }
  next(n, rate, extra = 0) {
    const { N, H, x } = this, need = n + extra;
    if (this.acc[0].length < need + 2 * N) this.acc = this.acc.map(a => { const b = new Float32Array(need + 2 * N); b.set(a); return b; });
    while (this.g < need) {
      const best = this.pick(Math.round(this.src), this.prev);
      if (best + N <= x[0].length) x.forEach((c, ch) => { const y = this.acc[ch]; for (let i = Math.max(0, -this.g); i < N; i++) y[this.g + i] += c[best + i] * this.win[i]; });
      this.prev = best; this.src += rate * H; this.g += H;
    }
    const out = this.acc.map(a => a.slice(0, need));
    for (const a of this.acc) { a.copyWithin(0, n); a.fill(0, a.length - n); }
    this.g -= n;
    this.p = (this.src - this.g * rate) / this.sr;
    return out;
  }
}

// Replays a recorded WSOLA plan (output grain start, source sample) on other audio, such as a
// song's stems: every stem gets the exact grains the full mix got, so the stretched stems still
// add up to the stretched mix. channels start at song sample `offset`.
export function wsolaReplay(channels, sr, offset, plan, outDur) {
  const N = 2048 * Math.max(1, Math.round(sr / 44100));
  const outLen = Math.ceil(outDur * sr);
  const out = channels.map(() => new Float32Array(outLen));
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = Math.sin(Math.PI * i / N) ** 2;
  const len = channels[0].length;
  for (let q = 0; q < plan.length; q += 2) {
    const g = plan[q], src = plan[q + 1] - offset;
    if (g >= outLen) break;
    for (let ch = 0; ch < channels.length; ch++) {
      const x = channels[ch], y = out[ch];
      const i0 = Math.max(0, -g, -src), i1 = Math.min(N, outLen - g, len - src);
      for (let i = i0; i < i1; i++) y[g + i] += x[src + i] * win[i];
    }
  }
  return out;
}

// Changes pitch over time without changing speed: semis(t) is the shift in semitones at time t.
// Each grain is read faster or slower, around the same moment of the sound, and lined up with
// the grain before it as in wsola(). plan records the grains, so stems can be given the same ones.
export function pitchGlide(channels, sr, semis, plan = null) {
  const N = 2048 * Math.max(1, Math.round(sr / 44100)), H = N / 2, TOL = Math.round(0.01 * sr), D = 4;
  const len = channels[0].length, m0 = channels[0], m1 = channels[1] || m0;
  const at = p => { const i = Math.round(p); return i < 0 || i >= len ? 0 : m0[i] + m1[i]; };
  const grains = plan || [];
  let prev = null, fp = 1;
  for (let g = -H; g < len; g += H) {
    const f = Math.pow(2, semis(Math.max(0, Math.min(len, g + H)) / sr) / 12);
    const ideal = g + H - f * H;
    let best = ideal;
    if (prev != null) {
      const next = prev + H * fp;                         // natural continuation of the previous grain
      const score = (c, step) => { let s = 0; for (let i = 0; i < H; i += step) s += at(c + i * f) * at(next + i * fp); return s; };
      const cs = [];
      let bs = -Infinity, bd = Infinity;
      for (let o = -TOL; o <= TOL; o += D) { const v = score(ideal + o, D); cs.push([o, v]); if (v > bs) bs = v; }
      const good = bs > 0 ? bs * 0.92 : bs;               // of the near-best, the one that moves the timing least
      for (const [o, v] of cs) if (v >= good && Math.abs(o) < bd) { bd = Math.abs(o); best = ideal + o; }
      const c0 = best;
      bs = -Infinity;
      for (let o = 1 - D; o < D; o++) { const v = score(c0 + o, 2); if (v > bs) { bs = v; best = c0 + o; } }
    }
    grains.push(g, best, f);
    prev = best; fp = f;
  }
  return pitchReplay(channels, sr, grains);
}
// A whole song, `semis` semitones up or down at the same speed: the grains to read it with, as
// [output sample, where to read from, how fast, ...]. Every part of the song (its stems, say) that is
// read with the same grains still adds up to the whole. mono: the song's channels added together.
export function pitchGrains(mono, sr, semis) {
  const N = grainLen(sr), H = N / 2, f = Math.pow(2, semis / 12), n = Math.ceil(mono.length / f), grains = [];
  // Lining grains up is a search, so it runs on a copy already at the new pitch, with room at both ends.
  const y = new Float32Array(n + 3 * N);
  for (let i = 0; i < n; i++) { const p = i * f, k = Math.floor(p), u = p - k; y[i + N] = mono[k] * (1 - u) + (mono[k + 1] || 0) * u; }
  const pick = grainPicker([y], sr);
  let prev = null;
  for (let g = -H; g < mono.length; g += H) {
    prev = pick(Math.round((g + H) / f - H + N), prev);
    grains.push(g, (prev - N) * f, f);
  }
  return Float64Array.from(grains);
}
// x with only the lowest `part` of its frequencies (1 = all of them): a windowed sinc, no delay.
function* lowpass(x, part) {
  const M = 48, c = part * 0.94, h = new Float32Array(M + 1), n = x.length, y = new Float32Array(n);
  let sum = 0;
  for (let k = 0; k <= M; k++) {
    const w = 0.42 + 0.5 * Math.cos(Math.PI * k / (M + 1)) + 0.08 * Math.cos(2 * Math.PI * k / (M + 1));
    h[k] = w * (k ? Math.sin(Math.PI * c * k) / (Math.PI * k) : c); sum += k ? 2 * h[k] : h[k];
  }
  for (let k = 0; k <= M; k++) h[k] /= sum;
  for (let i = 0; i < n; i++) {
    let v = h[0] * x[i];
    if (i >= M && i + M < n) for (let k = 1; k <= M; k++) v += h[k] * (x[i - k] + x[i + k]);
    else for (let k = 1; k <= M; k++) v += h[k] * ((i >= k ? x[i - k] : 0) + (i + k < n ? x[i + k] : 0));
    y[i] = v;
    if (i % 65536 === 65535) yield;
  }
  return y;
}
// Plays output samples [s0, s0 + y.length) of those grains into y. x: the song, from song sample x0 on.
export function* pitchSteps(x, x0, sr, grains, y, s0 = 0) {
  // Read faster, the top of the sound would fold back down as noise, so it is taken off first.
  if (grains.length > 2 && grains[2] > 1) x = yield* lowpass(x, 1 / grains[2]);
  const N = grainLen(sr), H = N / 2, win = hann(N), n = x.length, X = i => (i < 0 || i >= n ? 0 : x[i]);
  for (let q = Math.max(0, Math.floor(s0 / H) - 1) * 3, c = 0; q < grains.length; q += 3) {
    const g = grains[q] - s0, src = grains[q + 1] - x0, f = grains[q + 2];
    if (g >= y.length) break;
    for (let i = Math.max(0, -g), e = Math.min(N, y.length - g); i < e; i++) {
      const p = src + i * f, k = Math.floor(p), u = p - k, a = X(k - 1), b = X(k), d = X(k + 1), h = X(k + 2);
      y[g + i] += (b + 0.5 * u * (d - a + u * (2 * a - 5 * b + 4 * d - h + u * (3 * (b - d) + h - a)))) * win[i];   // cubic
    }
    if (++c % 24 === 0) yield;
  }
}
export function pitchReplay(channels, sr, plan) {
  const N = 2048 * Math.max(1, Math.round(sr / 44100));
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = Math.sin(Math.PI * i / N) ** 2;
  // Read faster, the top of the sound would fold back down as noise: those grains read a copy without it.
  let top = 1;
  for (let q = 2; q < plan.length; q += 3) top = Math.max(top, plan[q]);
  return channels.map(raw => {
    const n = raw.length, y = new Float32Array(n);
    let dull = null;
    if (top > 1.03) for (const it = lowpass(raw, 1 / top); !dull;) { const s = it.next(); if (s.done) dull = s.value; }
    for (let q = 0; q < plan.length; q += 3) {
      const g = plan[q], src = plan[q + 1], f = plan[q + 2], x = dull && f > (1 + top) / 2 ? dull : raw, X = i => (i < 0 || i >= n ? 0 : x[i]);
      for (let i = Math.max(0, -g), e = Math.min(N, n - g); i < e; i++) {
        const p = src + i * f, k = Math.floor(p), u = p - k;
        let v;
        if (u < 1e-6) v = X(k);
        else { // cubic interpolation
          const a = X(k - 1), b = X(k), c = X(k + 1), d = X(k + 2);
          v = b + 0.5 * u * (c - a + u * (2 * a - 5 * b + 4 * c - d + u * (3 * (b - c) + d - a)));
        }
        y[g + i] += v * win[i];
      }
    }
    return y;
  });
}
