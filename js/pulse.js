// Where a song's drums really land. A beat grid is one steady tempo, but played or edited music sits
// a little ahead of or behind it, by an amount that drifts along the song. Beat sync uses these
// offsets to put the two songs' drums on top of each other, not just their grids.
const RATE = 500;           // onset frames per second
const SPAN = 32, HOP = 16;  // beats listened to at a time, and the step between
const REACH = 0.07;         // look at most 70 ms (or a fifth of a beat) either side of the grid
export const PULSE_V = 1;

// How suddenly the sound gets louder, 500 times a second, in the kick and hi-hat ranges.
function onsets(buffer) {
  const sr = buffer.sampleRate, n = buffer.length, hop = sr / RATE, frames = Math.floor(n / hop);
  const a = buffer.getChannelData(0), b = buffer.getChannelData(Math.min(1, buffer.numberOfChannels - 1));
  const kL = 1 - Math.exp(-2 * Math.PI * 160 / sr), kH = 1 - Math.exp(-2 * Math.PI * 5000 / sr);
  const low = new Float32Array(frames), high = new Float32Array(frames);
  let l1 = 0, l2 = 0, h = 0, i = 0;
  for (let f = 0; f < frames; f++) {
    const end = Math.min(n, Math.round((f + 1) * hop));
    let sl = 0, sh = 0;
    for (; i < end; i++) {
      const x = (a[i] + b[i]) * 0.5;
      l1 += kL * (x - l1); l2 += kL * (l1 - l2); h += kH * (x - h);
      sl += l2 * l2; sh += (x - h) * (x - h);
    }
    low[f] = sl; high[f] = sh;
  }
  const out = new Float32Array(frames);
  for (const [e, w] of [[low, 1], [high, 0.6]]) {
    let m = 1e-12;
    for (const v of e) if (v > m) m = v;
    let p = Math.log1p(1000 * e[0] / m);
    for (let f = 1; f < frames; f++) { const v = Math.log1p(1000 * e[f] / m); if (v > p) out[f] += w * (v - p); p = v; }
  }
  return out;
}

// { v, bpm, firstBeat, ms: [offset every 16 beats] }, or ms null if the drums are too unclear to tell.
export function pulseOf(buffer, bpm, firstBeat) {
  const o = onsets(buffer), beat = 60 * RATE / bpm, f0 = firstBeat * RATE;
  const reach = Math.floor(Math.min(REACH * RATE, beat / 5)), n = Math.max(1, Math.floor((o.length - f0) / beat / HOP));
  const at = x => { const i = Math.round(x); return (o[i - 1] || 0) * 0.5 + (o[i] || 0) + (o[i + 1] || 0) * 0.5; };
  const raw = [];
  for (let w = 0; w < n; w++) {
    const s = new Float32Array(2 * reach + 1), k0 = w * HOP - (SPAN - HOP) / 2;
    for (let d = -reach; d <= reach; d++) for (let k = k0; k < k0 + SPAN; k++) s[d + reach] += at(f0 + k * beat + d);
    let i = 0, sum = 0;
    for (let j = 0; j < s.length; j++) { sum += s[j]; if (s[j] > s[i]) i = j; }
    let all = 0, c = 0;                                        // a clear pulse stands well above the average moment
    for (let x = Math.max(0, f0 + k0 * beat); x < Math.min(o.length, f0 + (k0 + SPAN) * beat); x += 3) { all += at(x); c++; }
    const clear = c && s[i] / SPAN > 2.2 * all / c && i > 0 && i < s.length - 1;
    const p = clear ? 0.5 * (s[i - 1] - s[i + 1]) / (s[i - 1] - 2 * s[i] + s[i + 1] || 1) : 0;
    raw.push(clear ? (i - reach + p) * 1000 / RATE : null);
  }
  const known = raw.map((x, i) => [i, x]).filter(x => x[1] != null);
  if (known.length < Math.max(2, n * 0.25)) return { v: PULSE_V, bpm, firstBeat, ms: null };
  const mid = raw.map((_, i) => {                              // median of the nearest five: one odd bar can't pull it
    const near = known.slice().sort((p, q) => Math.abs(p[0] - i) - Math.abs(q[0] - i)).slice(0, 5).map(x => x[1]).sort((p, q) => p - q);
    return near[near.length >> 1];
  });
  return { v: PULSE_V, bpm, firstBeat, ms: mid.map((x, i) => Math.round(10 * (x + (mid[i - 1] ?? x) + (mid[i + 1] ?? x)) / 3) / 10) };
}

export const hasPulse = T => T.gridBy !== 'hand' && T.pulse?.v === PULSE_V && !!T.pulse.ms && T.pulse.bpm === T.bpm && T.pulse.firstBeat === T.firstBeat;
export const needsPulse = T => T.gridBy !== 'hand' && !(T.pulse?.v === PULSE_V && T.pulse.bpm === T.bpm && T.pulse.firstBeat === T.firstBeat);
// Seconds the drums are behind (+) or ahead of (-) the grid around song position p.
export function pulseAt(T, p) {
  if (!hasPulse(T)) return 0;
  const ms = T.pulse.ms, x = Math.max(0, Math.min(ms.length - 1, (p - T.firstBeat) * T.bpm / 60 / HOP - 0.5)), i = Math.floor(x);
  return (ms[i] + (ms[Math.min(ms.length - 1, i + 1)] - ms[i]) * (x - i)) / 1000;
}
