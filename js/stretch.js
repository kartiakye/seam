// Pitch-locked time-stretch (WSOLA). Renders part of a song at a changing speed without
// changing its key: short overlapping grains are read at the new speed, and each grain is
// nudged by up to 10 ms so its waveform lines up with the previous one.
//
// rate(t) is the song-seconds advanced per output second at output time t (1 = normal).
// Output sample t corresponds to song position p0 + integral of rate, within +-10 ms.
export function wsola(channels, sr, p0, rate, outDur, plan = null) {
  const N = 2048 * Math.max(1, Math.round(sr / 44100));   // grain length (~46 ms)
  const H = N / 2;                                          // output hop
  const TOL = Math.round(0.01 * sr);                        // search +-10 ms
  const D = 4;                                              // coarse search step
  const len = channels[0].length;
  const outLen = Math.ceil(outDur * sr);
  const out = channels.map(() => new Float32Array(outLen));
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = Math.sin(Math.PI * i / N) ** 2; // Hann: sums to 1 at 50% overlap
  const m0 = channels[0], m1 = channels[1] || channels[0];
  const mono = i => m0[i] + m1[i];
  const score = (c, target, step) => {
    let s = 0;
    for (let i = 0; i < H; i += step) s += mono(c + i) * mono(target + i);
    return s;
  };

  // Grain k covers output samples [g, g + N) with g = k*H - H, so sample 0 is already at full level.
  let src = p0 * sr - rate(0) * H;   // ideal song position (samples) of the current grain's start
  let prev = null;          // where the previous grain was read from
  for (let g = -H; g < outLen; g += H) {
    const ideal = Math.round(src);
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
    best = Math.max(0, best);
    if (best + N > len) break;
    if (plan) plan.push(g, best);
    for (let ch = 0; ch < channels.length; ch++) {
      const x = channels[ch], y = out[ch];
      const i0 = Math.max(0, -g), i1 = Math.min(N, outLen - g);
      for (let i = i0; i < i1; i++) y[g + i] += x[best + i] * win[i];
    }
    prev = best;
    src += rate(Math.max(0, (g + H + H / 2) / sr)) * H;
  }
  return out;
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
export function pitchReplay(channels, sr, plan) {
  const N = 2048 * Math.max(1, Math.round(sr / 44100));
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = Math.sin(Math.PI * i / N) ** 2;
  return channels.map(x => {
    const n = x.length, y = new Float32Array(n), X = i => (i < 0 || i >= n ? 0 : x[i]);
    for (let q = 0; q < plan.length; q += 3) {
      const g = plan[q], src = plan[q + 1], f = plan[q + 2];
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
