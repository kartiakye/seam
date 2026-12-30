// How two songs meet by default, and Smart Reorder, from each song's analysis.
import { DEFAULT_STYLES } from './curves.js';
import { beatMatchable, pickRate, SHORT_FADE, gridOk, keyAt, semisOf, transitionTiming, syncMatch, rhoOf } from './timeline.js';
import { PEAK_RATE } from './analysis.js';

// ---------- keys ----------
export function parseCamelot(c) {
  const m = /^(\d{1,2})([AB])$/.exec(c || '');
  return m ? { n: +m[1], l: m[2] } : null;
}
// 0 same key, 1 neighbour (+-1 on the wheel, or relative major/minor), 2+ further away.
export function camelotDistance(a, b) {
  const x = parseCamelot(a), y = parseCamelot(b);
  if (!x || !y) return 2;
  const d = Math.min(Math.abs(x.n - y.n), 12 - Math.abs(x.n - y.n));
  if (x.l === y.l) return d <= 1 ? d : d + 1;
  return d === 0 ? 1 : d + 2;
}
// The key a song plays in: its own, moved by its pitch setting in this mix.
export const camelotOf = T => keyAt(T.key?.camelot, semisOf(T));

// ---------- helpers ----------
const mean = (a, i0, i1) => { let s = 0, c = 0; for (let i = Math.max(0, i0); i < Math.min(a.length, i1); i++) { s += a[i]; c++; } return c ? s / c : 0; };

// First and last moments a song is clearly audible, from its waveform.
export function audibleRange(T) {
  const { low, mid, high } = T.peaks;
  const n = low.length;
  const lvl = i => Math.max(low[i], mid[i], high[i]);
  let peak = 0;
  for (let i = 0; i < n; i++) peak = Math.max(peak, lvl(i));
  const th = peak * 0.12;
  let s = 0, e = n - 1;
  while (s < n - 1 && lvl(s) < th) s++;
  while (e > 0 && lvl(e) < th) e--;
  return { start: s / PEAK_RATE, end: (e + 1) / PEAK_RATE };
}

// Last bar A's music still reaches, and first bar B's music is audible from.
export function musicBars(T) {
  const bar = 240 / T.bpm, n = T.bars.energy.length;
  const r = audibleRange(T);
  return {
    first: Math.max(0, Math.min(n - 1, Math.ceil((r.start - T.firstBeat) / bar - 0.05))),
    last: Math.max(0, Math.min(n, Math.floor((r.end - T.firstBeat) / bar + 0.05))),
  };
}

// Bump when the way two songs meet by default changes: ones you never touched are then made again
// (3: a plain cut on the beat. Before, Seam chose fades and effects by itself).
export const PLACEMENT_V = 3;

// ---------- how two songs meet until you change it ----------
// A plays to the last bar of its music, and B starts on its first. No fade and no effects: those are
// yours to add. The window before the cut is the room to draw them in.
export function plainJoin(A, B, sync = false) {
  const tr = { v: 2, pv: PLACEMENT_V, auto: true, aOut: 0, bIn: 0, bars: 4, tempoMatch: true,
    styles: { ...DEFAULT_STYLES }, curves: {} };
  const ra = audibleRange(A), rb = audibleRange(B);
  let exit = ra.end, entry = rb.start;
  if (A.bars?.energy?.length && B.bars?.energy?.length && gridOk(A) && gridOk(B)) {
    exit = Math.min(A.duration, A.firstBeat + musicBars(A).last * 240 / A.bpm);
    entry = B.firstBeat + musicBars(B).first * 240 / B.bpm;
  }
  if (!beatMatchable(A, B).ok && !(sync && syncMatch(A, B).ok)) { tr.bars = null; tr.seconds = SHORT_FADE; }
  const t = transitionTiming(A, B, tr, undefined, sync);
  tr.aOut = Math.max(0, exit - t.D * (t.sync ? t.sync.rateA : rhoOf(A)));
  tr.bIn = entry - t.D * t.r;
  return tr;
}

// ---------- Smart Reorder ----------
// Re-sequence so neighbours are close in tempo, key and energy. The first song stays first.
// Greedy nearest-neighbour path, then 2-opt until no swap helps.
export function edgeCost(A, B) {
  const tempo = gridOk(A) && gridOk(B) ? Math.abs(pickRate(A.bpm, B.bpm).r - 1) : 0.15;
  const key = camelotDistance(camelotOf(A), camelotOf(B));
  const eA = A.bars ? mean(A.bars.energy, A.bars.energy.length - 8, A.bars.energy.length) : 0.5;
  const eB = B.bars ? mean(B.bars.energy, 0, 8) : 0.5;
  return 10 * tempo + 0.5 * key + 1 * Math.abs(eA - eB);
}

// sound(A, B): optional, how alike two songs sound (1 same, 0 unrelated), or null if unknown.
export function smartReorder(tracks, sound = null) {
  const n = tracks.length;
  if (n < 3) return tracks.slice();
  const C = tracks.map(a => tracks.map(b => (a === b ? 0 : edgeCost(a, b) + soundCost(sound, a, b))));
  const order = [0];
  const left = new Set(tracks.map((_, i) => i).slice(1));
  while (left.size) {
    const last = order[order.length - 1];
    let pick = null;
    for (const i of left) if (pick == null || C[last][i] < C[last][pick]) pick = i;
    order.push(pick); left.delete(pick);
  }
  const cost = o => o.slice(1).reduce((s, x, i) => s + C[o[i]][x], 0);
  let improved = true, guard = 0;
  while (improved && guard++ < 200) {
    improved = false;
    for (let i = 1; i < n - 1; i++) {
      for (let k = i + 1; k < n; k++) {
        const cand = [...order.slice(0, i), ...order.slice(i, k + 1).reverse(), ...order.slice(k + 1)];
        if (cost(cand) < cost(order) - 1e-9) { order.splice(0, n, ...cand); improved = true; }
      }
    }
  }
  return order.map(i => tracks[i]);
}
// How much energy a song has: about 0 for an average one, up to +3 for a floor-filler, down to -3 for a
// ballad. Two rough measures averaged: how hard its drums drive (T.drive, which only songs
// added to earlier versions have) and the catalogue's, or what Seam heard (loud, busy, bright). known: that
// second one, or null.
export function energyOf(T, known = null) {
  if (T.energySet) return (T.energySet - 5.5) / 1.8; // you said so yourself
  const drive = T.drive ?? null;
  if (drive != null && known != null) return known + drive / 2;
  if (known != null) return 1.5 * known;
  if (drive != null) return drive;
  const quick = T.bars?.density?.length ? 3 * (mean(T.bars.density, 0, T.bars.density.length) - 0.68) : 0;
  return quick + 0.8 * Math.max(-1.5, Math.min(1.5, Math.log2((T.bpm || 118) / 118) / 0.3));
}

// A set that builds: from the calmest song to the one with the most energy. Songs of about the same
// energy may trade places to sit next to one they fit better in tempo, key and sound.
// energyLevel is that energy as 1 (calm) to 10 (full on); it never goes down along the set.
export const energyLevel = e => Math.max(1, Math.min(10, Math.round(5.5 + 1.8 * e)));
export function lowToHigh(tracks, energy, sound = null) {
  const list = tracks.map(T => ({ T, e: energy(T) })).sort((a, b) => a.e - b.e);
  const edge = (a, b) => {
    const tempo = gridOk(a.T) && gridOk(b.T) ? Math.min(1, 10 * Math.abs(pickRate(a.T.bpm, b.T.bpm).r - 1)) : 1; // out of reach is out of reach
    return 0.6 * tempo + 0.15 * Math.min(4, camelotDistance(camelotOf(a.T), camelotOf(b.T))) + 0.5 * soundCost(sound, a.T, b.T);
  };
  const cost = o => o.slice(1).reduce((s, x, i) => s + edge(o[i], x), 0);
  const builds = o => o.every((x, i) => !i || energyLevel(x.e) >= energyLevel(o[i - 1].e));
  let best = list, c = cost(best);
  for (let pass = 0, moved = true; moved && pass < 20; pass++) {
    moved = false;
    for (let i = 0; i < best.length - 1; i++) for (let k = i + 1; k < Math.min(best.length, i + 5); k++) {
      const o = best.slice();
      [o[i], o[k]] = [o[k], o[i]];
      const v = builds(o) ? cost(o) : Infinity;
      if (v < c - 1e-9) { best = o; c = v; moved = true; }
    }
  }
  return best.map(x => x.T);
}

// Unknown pairs cost what an average pair does, so they are neither pulled in nor pushed away.
const soundCost = (sound, a, b) => (sound ? 1 - Math.max(0, sound(a, b) ?? 0.1) : 0);
export const pathCost = tracks => tracks.slice(1).reduce((s, T, i) => s + edgeCost(tracks[i], T), 0);
