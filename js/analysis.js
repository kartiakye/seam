// Offline analysis of a decoded song: 3-band waveform peaks, tempo and beat grid, grid
// confidence, per-bar energy and timbre, phrase boundaries, loudness (LUFS) and key.
export const PEAK_RATE = 100;   // waveform buckets per second
export const ANALYSIS_VERSION = 3;
export const GRID_OK = 0.5;     // below this a track has no usable beat grid
const ONSET_RATE = 200;         // onset frames per second (5 ms)

// grid: optional {bpm, firstBeat} to keep a grid the user already corrected.
export function analyze(buffer, grid = null) {
  const sr = buffer.sampleRate;
  const n = buffer.length;
  const c0 = buffer.getChannelData(0);
  const c1 = buffer.numberOfChannels > 1 ? buffer.getChannelData(1) : c0;
  const hop = sr / ONSET_RATE;
  const frames = Math.max(1, Math.floor(n / hop));
  const buckets = Math.ceil(frames / 2);

  const eLow = new Float32Array(frames);
  const eAll = new Float32Array(frames);
  const low = new Float32Array(buckets);
  const mid = new Float32Array(buckets);
  const high = new Float32Array(buckets);

  // Cheap one-pole band split: low < ~180 Hz, high > ~2.5 kHz, mid in between.
  const aL = 1 - Math.exp(-2 * Math.PI * 180 / sr);
  const aH = 1 - Math.exp(-2 * Math.PI * 2500 / sr);
  let l1 = 0, l2 = 0, h = 0, sL = 0, sA = 0, f = 0, next = hop;
  for (let i = 0; i < n; i++) {
    const x = (c0[i] + c1[i]) * 0.5;
    l1 += aL * (x - l1);
    l2 += aL * (l1 - l2);
    h += aH * (x - h);
    const lo = l2, hi = x - h, mi = h - l2;
    sL += lo * lo;
    sA += x * x;
    const b = f >> 1;
    low[b] += lo * lo;
    mid[b] += mi * mi;
    high[b] += hi * hi;
    if (i + 1 >= next) {
      eLow[f] = sL; eAll[f] = sA; sL = 0; sA = 0;
      f++;
      if (f >= frames) break;
      next = (f + 1) * hop;
    }
  }

  // Waveform: RMS per bucket, one shared scale, small boost for mids/highs so they read.
  let m = 1e-9;
  for (let i = 0; i < buckets; i++) {
    low[i] = Math.sqrt(low[i]); mid[i] = Math.sqrt(mid[i]) * 1.5; high[i] = Math.sqrt(high[i]) * 2.4;
    m = Math.max(m, low[i], mid[i], high[i]);
  }
  const q = arr => {
    const out = new Uint8Array(arr.length);
    for (let i = 0; i < arr.length; i++) out[i] = Math.min(255, Math.round(Math.pow(arr[i] / m, 0.75) * 255));
    return out;
  };

  const tempo = detectTempo(eLow, eAll, frames);
  const bpm = grid?.bpm ?? tempo.bpm, firstBeat = grid?.firstBeat ?? tempo.firstBeat;
  const bands = { low, mid, high }; // RMS per bucket, before quantising
  return {
    analysisVersion: ANALYSIS_VERSION,
    duration: buffer.duration,
    bpm,
    firstBeat,
    gridConfidence: gridConfidence(tempo.onset, bpm, firstBeat),
    ...barFeatures(bands, m, tempo.onset, bpm, firstBeat, buffer.duration),
    lufs: loudness(buffer),
    peaks: { low: q(low), mid: q(mid), high: q(high) },
  };
}

// Recompute the grid-dependent fields after the user fixes BPM or the grid phase.
export function regrid(T) {
  const bands = { low: dq(T.peaks.low), mid: dq(T.peaks.mid), high: dq(T.peaks.high) };
  Object.assign(T, barFeatures(bands, 1, null, T.bpm, T.firstBeat, T.duration));
  T.gridConfidence = Math.max(T.gridConfidence ?? 0, GRID_OK); // a hand-fixed grid counts as trusted
  T.gridFixed = true;
  return T;
}
const dq = arr => Float32Array.from(arr, x => Math.pow(x / 255, 1 / 0.75));

// How steady and clear the beat grid is, 0..1. Splits the song into 8 s pieces and checks that
// each piece's strongest beat phase sits on the global grid, weighted by how pulsed the onsets are.
function gridConfidence(s, bpm, firstBeat) {
  if (!s || !s.length) return 0;
  const P = 60 * ONSET_RATE / bpm;
  const phi0 = firstBeat * ONSET_RATE;
  const seg = 8 * ONSET_RATE;
  let good = 0, total = 0, onBeat = 0, all = 0, nOn = 0;
  for (let i = 0; i < s.length; i++) all += s[i];
  const meanAll = all / s.length || 1e-9;
  for (let a = 0; a + seg <= s.length; a += seg) {
    let segE = 0;
    for (let i = a; i < a + seg; i++) segE += s[i];
    if (segE / seg < meanAll * 0.25) continue; // near-silent piece
    let bestPhi = 0, bestV = -1, gridV = 0;
    const steps = Math.ceil(P);
    for (let ph = 0; ph < steps; ph++) {
      let sum = 0;
      for (let x = a + ((ph - a) % P + P) % P; x < a + seg; x += P) sum += s[Math.round(x)] || 0;
      if (sum > bestV) { bestV = sum; bestPhi = ph; }
    }
    for (let x = a + ((phi0 - a) % P + P) % P; x < a + seg; x += P) { gridV += s[Math.round(x)] || 0; nOn++; }
    onBeat += gridV;
    let off = Math.abs(((bestPhi - phi0) % P + P) % P);
    off = Math.min(off, P - off) / ONSET_RATE;
    total++;
    if (off < 0.03 || gridV >= bestV * 0.85) good++;
  }
  if (!total) return 0;
  const clarity = (onBeat / Math.max(1, nOn)) / meanAll; // ~1 for no pulse, 3+ for a clear kick
  // A steady grid with a modest pulse (percussion under busy vocals and strings, as in a lot of
  // film and pop music) is still a usable grid; steadiness is what really matters.
  const pulse = Math.max(0, Math.min(1, (clarity - 1.1) / 0.5));
  return Math.round((good / total) * pulse * 100) / 100;
}

// Per-bar energy, band balance and onset density, plus phrase boundaries every 8 bars.
function barFeatures(bands, scale, onset, bpm, firstBeat, duration) {
  const bar = 240 / bpm;
  const n = Math.max(0, Math.floor((duration - firstBeat) / bar));
  const energy = [], lowR = [], highR = [], midR = [], density = [];
  let maxE = 1e-9;
  for (let k = 0; k < n; k++) {
    const i0 = Math.floor((firstBeat + k * bar) * PEAK_RATE), i1 = Math.floor((firstBeat + (k + 1) * bar) * PEAK_RATE);
    let L = 0, M = 0, H = 0, c = 0;
    for (let i = Math.max(0, i0); i < i1 && i < bands.low.length; i++) {
      L += bands.low[i] ** 2; M += (bands.mid[i] / 1.5) ** 2; H += (bands.high[i] / 2.4) ** 2; c++;
    }
    c = Math.max(1, c);
    const E = Math.sqrt((L + M + H) / c);
    energy.push(E); maxE = Math.max(maxE, E);
    const tot = L + M + H + 1e-12;
    lowR.push(L / tot); midR.push(M / tot); highR.push(H / tot);
    if (onset) {
      const o0 = Math.floor((firstBeat + k * bar) * ONSET_RATE), o1 = Math.floor((firstBeat + (k + 1) * bar) * ONSET_RATE);
      let d = 0;
      for (let i = Math.max(0, o0); i < o1 && i < onset.length; i++) d += onset[i];
      density.push(d / Math.max(1, o1 - o0));
    }
  }
  const r3 = a => a.map(x => Math.round(x * 1000) / 1000);
  let dens = density;
  if (dens.length) { const m = Math.max(1e-9, ...dens); dens = dens.map(x => x / m); }
  const en = energy.map(x => x / maxE);
  // Phrase boundaries: every 8 bars, scored by how much the energy changes across them.
  const phrases = [];
  for (let k = 8; k < n; k += 8) {
    const before = avg(en, k - 4, k), after = avg(en, k, k + 4);
    phrases.push({ bar: k, strength: Math.round(Math.abs(after - before) * 1000) / 1000 });
  }
  return { bars: { energy: r3(en), low: r3(lowR), mid: r3(midR), high: r3(highR), density: r3(dens) }, phrases };
}
const avg = (a, i0, i1) => { let s = 0, c = 0; for (let i = Math.max(0, i0); i < Math.min(a.length, i1); i++) { s += a[i]; c++; } return c ? s / c : 0; };

// Integrated loudness, ITU-R BS.1770 style: K-weighting, 400 ms blocks, -70 LUFS and -10 LU gates.
export function loudness(buffer) {
  const sr = buffer.sampleRate;
  const chans = [];
  for (let c = 0; c < Math.min(2, buffer.numberOfChannels); c++) chans.push(buffer.getChannelData(c));
  const shelf = rbj('highshelf', sr, 1681.97, 0.7071, 4);
  const hpf = rbj('highpass', sr, 38.13, 0.5, 0);
  const block = Math.round(0.4 * sr), hop = Math.round(0.1 * sr);
  const nb = Math.max(0, Math.floor((buffer.length - block) / hop) + 1);
  const sq = new Float64Array(Math.ceil(buffer.length / hop) + 1); // energy per 100 ms
  for (const x of chans) {
    let a1 = 0, a2 = 0, b1 = 0, b2 = 0, c1 = 0, c2 = 0, d1 = 0, d2 = 0;
    for (let i = 0; i < x.length; i++) {
      const v = x[i];
      const y = shelf.b0 * v + shelf.b1 * a1 + shelf.b2 * a2 - shelf.a1 * b1 - shelf.a2 * b2;
      a2 = a1; a1 = v; b2 = b1; b1 = y;
      const z = hpf.b0 * y + hpf.b1 * c1 + hpf.b2 * c2 - hpf.a1 * d1 - hpf.a2 * d2;
      c2 = c1; c1 = y; d2 = d1; d1 = z;
      sq[Math.floor(i / hop)] += z * z;
    }
  }
  const blocks = [];
  for (let b = 0; b < nb; b++) {
    let e = 0;
    for (let j = 0; j < 4; j++) e += sq[b + j] || 0;
    blocks.push(e / block);
  }
  const L = e => -0.691 + 10 * Math.log10(e + 1e-12);
  let g = blocks.filter(e => L(e) > -70);
  if (!g.length) return -70;
  const rel = L(g.reduce((a, b) => a + b, 0) / g.length) - 10;
  g = g.filter(e => L(e) > rel);
  return Math.round(L(g.reduce((a, b) => a + b, 0) / g.length) * 10) / 10;
}

function rbj(type, sr, f, q, gainDb) {
  const A = Math.pow(10, gainDb / 40), w = 2 * Math.PI * f / sr, cw = Math.cos(w), sw = Math.sin(w), al = sw / (2 * q);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'highshelf') {
    const s = 2 * Math.sqrt(A) * al;
    b0 = A * ((A + 1) + (A - 1) * cw + s); b1 = -2 * A * ((A - 1) + (A + 1) * cw); b2 = A * ((A + 1) + (A - 1) * cw - s);
    a0 = (A + 1) - (A - 1) * cw + s; a1 = 2 * ((A - 1) - (A + 1) * cw); a2 = (A + 1) - (A - 1) * cw - s;
  } else {
    b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2; a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al;
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

// ---------- key ----------
// Chroma from an 11 kHz mono render, matched against Krumhansl-Kessler key profiles.
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

export async function detectKey(buffer) {
  const SR = 11025;
  const len = Math.ceil(buffer.duration * SR);
  if (len < 4096) return null;
  const off = new OfflineAudioContext(1, len, SR);
  const src = off.createBufferSource();
  src.buffer = buffer;
  src.connect(off.destination);
  src.start();
  const x = (await off.startRendering()).getChannelData(0);
  return keyFromSamples(x, SR);
}

export function keyFromSamples(x, SR) {
  const N = 4096, hop = 4096;
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N);
  const chroma = new Float64Array(12);
  const binPc = new Int8Array(N / 2).fill(-1);
  const binW = new Float32Array(N / 2);
  for (let k = 1; k < N / 2; k++) {
    const f = k * SR / N;
    if (f < 60 || f > 2100) continue;
    const midi = 69 + 12 * Math.log2(f / 440);
    const near = Math.round(midi);
    binPc[k] = ((near % 12) + 12) % 12;
    binW[k] = Math.max(0, 1 - 2 * Math.abs(midi - near)); // favour bins close to a semitone centre
  }
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let a = 0; a + N <= x.length; a += hop) {
    for (let i = 0; i < N; i++) { re[i] = x[a + i] * win[i]; im[i] = 0; }
    fft(re, im);
    const frame = new Float64Array(12);
    let tot = 0;
    for (let k = 1; k < N / 2; k++) {
      if (binPc[k] < 0) continue;
      const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]) * binW[k];
      frame[binPc[k]] += m; tot += m;
    }
    if (tot < 1e-6) continue;
    for (let c = 0; c < 12; c++) chroma[c] += Math.sqrt(frame[c] / tot); // compress so loud frames don't dominate
  }
  let best = null;
  for (let tonic = 0; tonic < 12; tonic++) {
    for (const [mode, prof] of [['major', MAJOR], ['minor', MINOR]]) {
      const r = corr(chroma, i => prof[(i - tonic + 12) % 12]);
      if (!best || r > best.r) best = { tonic, mode, r };
    }
  }
  if (!best || !Number.isFinite(best.r)) return null;
  return { tonic: best.tonic, mode: best.mode, name: NAMES[best.tonic] + (best.mode === 'minor' ? 'm' : ''), camelot: camelot(best.tonic, best.mode), strength: Math.round(best.r * 100) / 100 };
}

export function camelot(tonic, mode) {
  const n = mode === 'major' ? ((tonic * 7 + 7) % 12) + 1 : ((tonic * 7 + 4) % 12) + 1;
  return n + (mode === 'major' ? 'B' : 'A');
}

function corr(c, prof) {
  let mx = 0, my = 0;
  for (let i = 0; i < 12; i++) { mx += c[i]; my += prof(i); }
  mx /= 12; my /= 12;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < 12; i++) { const a = c[i] - mx, b = prof(i) - my; sxy += a * b; sxx += a * a; syy += b * b; }
  return sxy / Math.sqrt(sxx * syy + 1e-12);
}

export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < len / 2; j++) {
        const a = i + j, b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

function detectTempo(eLow, eAll, frames) {
  let mL = 1e-12, mA = 1e-12;
  for (let i = 0; i < frames; i++) { mL = Math.max(mL, eLow[i]); mA = Math.max(mA, eAll[i]); }
  const cL = 1000 / mL, cA = 1000 / mA;

  // Spectral-flux-like onset strength (log energy rise), kick-weighted.
  const raw = new Float32Array(frames);
  let pL = Math.log1p(cL * eLow[0]), pA = Math.log1p(cA * eAll[0]);
  for (let i = 1; i < frames; i++) {
    const vL = Math.log1p(cL * eLow[i]), vA = Math.log1p(cA * eAll[i]);
    raw[i] = Math.max(0, vL - pL) + 0.5 * Math.max(0, vA - pA);
    pL = vL; pA = vA;
  }
  // Remove slow trend (0.5 s moving mean), then light smoothing.
  const o = new Float32Array(frames);
  const W = 50;
  let acc = 0;
  for (let i = 0; i < frames; i++) {
    acc += raw[i];
    if (i >= 2 * W) acc -= raw[i - 2 * W];
    const center = i - W;
    if (center >= 0) o[center] = Math.max(0, raw[center] - acc / (2 * W));
  }
  const s = new Float32Array(frames);
  for (let i = 1; i < frames - 1; i++) s[i] = 0.25 * o[i - 1] + 0.5 * o[i] + 0.25 * o[i + 1];

  // For tempo, a 25 ms moving average removes fast ripple (e.g. two sustained notes beating
  // at 40 Hz) that would otherwise look like a pulse. The sharper s is kept for the phase.
  const st = new Float32Array(frames);
  for (let i = 2; i < frames - 2; i++) st[i] = (s[i - 2] + s[i - 1] + s[i] + s[i + 1] + s[i + 2]) / 5;
  let energy = 0;
  for (let i = 0; i < frames; i++) energy += s[i];
  if (energy < 1e-6 || frames < ONSET_RATE * 4) return { bpm: 120, firstBeat: 0, onset: s };

  // Coarse: autocorrelation over 60–200 BPM with a soft prior around 122 BPM.
  const minLag = Math.round(60 * ONSET_RATE / 200), maxLag = Math.round(60 * ONSET_RATE / 60);
  const limit = Math.min(frames, ONSET_RATE * 150);
  const ac = new Float32Array(maxLag + 2);
  for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
    let sum = 0;
    for (let i = 0; i + lag < limit; i++) sum += st[i] * st[i + lag];
    ac[lag] = sum;
  }
  // Tempo candidates: the strongest autocorrelation peaks (with a soft prior around 122 BPM),
  // plus their half, double, 2/3 and 3/2 relatives, each refined by a comb over the whole song.
  // The winner is the one whose grid the song keeps to best (gridConfidence), not just the
  // loudest peak: songs with busy percussion (tabla, dhol, shakers) often have a stronger
  // peak at a subdivision than at the beat.
  const peaks = [];
  for (let lag = minLag; lag <= maxLag; lag++) {
    if (ac[lag] >= ac[lag - 1] && ac[lag] >= ac[lag + 1]) {
      const bpm = 60 * ONSET_RATE / lag, z = Math.log2(bpm / 122) / 0.9;
      peaks.push({ lag, score: ac[lag] * Math.exp(-0.5 * z * z) });
    }
  }
  peaks.sort((x, y) => y.score - x.score);
  const refine = L => {
    const a = ac[L - 1], b = ac[L], c = ac[L + 1], den = a - 2 * b + c;
    return L + (den < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den)) : 0);
  };
  const seeds = new Set();
  for (const pk of peaks.slice(0, 5)) {
    const b0 = 60 * ONSET_RATE / refine(pk.lag);
    for (const k of [1, 2, 0.5, 1.5, 2 / 3]) { const v = b0 * k; if (v >= 70 && v <= 190) seeds.add(Math.round(v * 10) / 10); }
  }
  if (!seeds.size) seeds.add(120);

  // Fine: comb over the whole song, pick tempo whose beats line up best.
  const comb = (bpm) => {
    const P = 60 * ONSET_RATE / bpm;
    let bestPhi = 0, bestVal = -Infinity;
    for (let phi = 0; phi < P; phi += 1) {
      let sum = 0, count = 0;
      for (let x = phi; x < frames; x += P) { sum += s[Math.round(x)] || 0; count++; }
      const v = sum / count;
      if (v > bestVal) { bestVal = v; bestPhi = phi; }
    }
    return { val: bestVal, phi: bestPhi, P };
  };
  const fine = b0 => {
    let bb = b0, bc = comb(b0);
    for (let x = b0 * 0.985; x <= b0 * 1.015; x += 0.1) { const r = comb(x); if (r.val > bc.val) { bc = r; bb = x; } }
    const c0 = bb;
    for (let x = c0 - 0.1; x <= c0 + 0.1; x += 0.02) { const r = comb(x); if (r.val > bc.val) { bc = r; bb = x; } }
    return { bpm: bb, phi: bc.phi };
  };
  const top = peaks.length ? 60 * ONSET_RATE / refine(peaks[0].lag) : 120;
  let pick = null;
  for (const b0 of seeds) {
    const f = fine(b0);
    const conf = gridConfidence(s, f.bpm, f.phi / ONSET_RATE);
    // a mild preference for the strongest peak and for the usual 85-150 BPM range
    const prior = (Math.abs(Math.log2(f.bpm / top)) < 0.02 ? 0.04 : 0) + (f.bpm >= 85 && f.bpm <= 150 ? 0.03 : 0);
    const score = conf + prior;
    if (!pick || score > pick.score + 1e-9) pick = { ...f, score, conf };
  }
  let bpm = pick.bpm;
  const rounded = Math.round(bpm);
  if (Math.abs(bpm - rounded) < 0.12) bpm = rounded;
  else bpm = Math.round(bpm * 100) / 100;

  // Phase at sub-frame resolution.
  const P = 60 * ONSET_RATE / bpm;
  let phi = comb(bpm).phi, bestV = -Infinity, bestPhi = phi;
  for (let d = -1; d <= 1; d += 0.125) {
    const p = phi + d;
    let sum = 0, count = 0;
    for (let x = p; x < frames; x += P) { const xi = Math.round(x); if (xi >= 0) { sum += s[xi] || 0; count++; } }
    const v = sum / Math.max(1, count);
    if (v > bestV) { bestV = v; bestPhi = p; }
  }
  phi = ((bestPhi % P) + P) % P;

  // Guess the downbeat: the beat-of-four with the strongest onsets.
  let bar = 0, barV = -Infinity;
  for (let j = 0; j < 4; j++) {
    let sum = 0;
    for (let x = phi + j * P; x < frames; x += 4 * P) sum += s[Math.round(x)] || 0;
    if (sum > barV) { barV = sum; bar = j; }
  }
  return { bpm, firstBeat: (phi + bar * P) / ONSET_RATE, onset: s };
}
