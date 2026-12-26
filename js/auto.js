// Auto transitions and Smart Reorder, from each song's analysis.
import { DEFAULT_STYLES, presetByKey } from './curves.js';
import { beatMatchable, pickRate, SHORT_FADE, gridOk, keyAt, semisOf } from './timeline.js';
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

// The level of a song's main body (its typical bar energy once it's going).
const bodyCache = new WeakMap();
export function bodyEnergy(T) {
  if (bodyCache.has(T)) return bodyCache.get(T);
  const e = T.bars.energy.filter(x => x > 0.05).sort((x, y) => x - y);
  const v = e.length ? e[Math.floor(e.length * 0.6)] : 0.5;
  bodyCache.set(T, v);
  return v;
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

// Which placement rules a transition was planned with. Bump when they change so stored Auto
// transitions are re-planned (2: Spotify-style window, not A's end into B's start).
export const PLACEMENT_V = 2;

// A small cost for windows that sit right at A's last bar or B's first bars. Only decides between
// candidates that match about equally well; a real fit elsewhere outweighs it.
export function edgeHug(k, lastExit, j, firstB) {
  let c = 0;
  if (k > lastExit - 8) c += 0.3;          // exit inside A's final phrase
  if (j < firstB + 4) c += 0.2;            // B from its very first bars
  return c;
}

// A rough vocal flag: the mid band is clearly louder than is usual for this song.
const medians = new WeakMap();
function vocal(T, f) {
  if (!medians.has(T)) { const m = [...T.bars.mid].sort((a, b) => a - b); medians.set(T, m[m.length >> 1] ?? 0); }
  return f.mi - medians.get(T) > 0.06;
}

// Mean feature vector over bars [i0, i1).
function feats(T, i0, i1) {
  const b = T.bars;
  return {
    e: mean(b.energy, i0, i1), lo: mean(b.low, i0, i1), mi: mean(b.mid, i0, i1), hi: mean(b.high, i0, i1),
    d: b.density?.length ? mean(b.density, i0, i1) : 0,
  };
}

// ---------- Auto transition ----------
// Scores every (exit phrase in A's last quarter, entry downbeat in B's first quarter, length)
// by how well the two overlapping windows match in energy, timbre and onset density, and how
// smoothly energy carries across the join. Then picks a preset from tempo, key and energy.
export function autoTransition(A, B) {
  const m = beatMatchable(A, B);
  if (!m.ok || !A.bars || !B.bars) return shortFade(A, B);

  const barA = 240 / A.bpm, barB = 240 / B.bpm;
  const nA = A.bars.energy.length, nB = B.bars.energy.length;
  const dBpm = Math.abs(m.r - 1);
  const phraseStrength = new Map((A.phrases || []).map(p => [p.bar, p.strength]));
  const lengths = dBpm <= 0.06 ? [8, 4] : [4, 2];
  const mA = musicBars(A), mB = musicBars(B), bodyA = bodyEnergy(A), bodyB = bodyEnergy(B);
  const lastExit = Math.min(nA, mA.last);

  let best = null;
  for (const L of lengths) {
    for (let k = Math.max(L + 4, Math.floor(nA * 0.75)); k <= lastExit; k++) {   // exits in A's last ~25%, while its music plays
      if (k % 4) continue;                       // exits on 4-bar boundaries, phrases (8) preferred
      const ex = firstBeatEnd(A, k);
      if (ex > A.duration - 0.25) continue;
      for (let j = mB.first; j <= Math.max(mB.first, Math.floor(nB * 0.25)); j++) {   // entries in B's first ~25%, once its music starts
        if (j + L > nB) break;
        const fa = feats(A, k - L, k), fb = feats(B, j, j + L);
        const after = feats(B, j + L, j + L + 4), before = feats(A, k - L - 4, k - L);
        let cost = 0;
        cost += 1.2 * Math.abs(fa.e - fb.e);                                     // energy match in the overlap
        cost += 1.0 * (Math.abs(fa.lo - fb.lo) + Math.abs(fa.mi - fb.mi) + Math.abs(fa.hi - fb.hi)); // timbre
        cost += 0.6 * Math.abs(fa.d - fb.d);                                     // onset density
        cost += 0.8 * Math.abs(before.e - after.e);                              // energy carries across the join
        cost += vocal(A, fa) && vocal(B, fb) ? 0.25 * (L / 8) : 0;                // both likely sung: vocals would clash
        cost -= 0.5 * (phraseStrength.get(k) || 0) + (k % 8 === 0 ? 0.08 : 0);  // land on a phrase boundary
        cost += j % 8 === 0 ? 0 : 0.06;                                          // B enters on a phrase start
        cost += 1.6 * Math.max(0, 0.6 - fa.e / bodyA) + 1.2 * Math.max(0, 0.6 - fb.e / bodyB); // cut A's fade, skip B's empty intro
        cost += edgeHug(k, lastExit, j, mB.first);                              // don't hug the edges
        cost += 0.01 * (8 - L);                                                  // 8 bars unless there's a reason
        if (!best || cost < best.cost) best = { cost, L, k, j, fa, fb };
      }
    }
  }
  if (!best) return shortFade(A, B);

  let { L, k, j, fa, fb } = best;
  if (vocal(A, fa) && vocal(B, fb) && L > 4) L = 4;                         // vocal overlap: shorter window
  const aOut = A.firstBeat + (k - L) * barA;
  const bIn = B.firstBeat + j * barB;
  return {
    v: 2, pv: PLACEMENT_V, auto: true, aOut, bIn, bars: L, tempoMatch: true,
    styles: { ...pickPreset(A, B, m.r, fa, fb, phraseStrength.get(k) || 0).styles, loop: 'none' }, curves: {},
  };
}
function firstBeatEnd(A, k) { return A.firstBeat + k * 240 / A.bpm; }

function pickPreset(A, B, r, fa, fb, exitStrength) {
  const dKey = camelotDistance(camelotOf(A), camelotOf(B));
  const close = Math.abs(r - 1) < 0.03;
  const rise = fb.e - fa.e;
  // A real drop: both sides at full energy and A's exit is a big energy change (not a steady loop).
  if (fa.e > 0.85 && fb.e > 0.85 && fa.d > 0.6 && fb.d > 0.6 && exitStrength > 0.25) return presetByKey('drop');
  if (rise > 0.15) return presetByKey('lift');
  if (rise < -0.15) return presetByKey(fb.lo > 0.5 ? 'bloom' : 'thaw');
  if (close && dKey === 0) return presetByKey('smooth');
  if (close && dKey === 1) return presetByKey('blend');
  return presetByKey('smooth');
}

// Songs that can't be beat-matched get a short crossfade. It still follows the same placement:
// A leaves on a bar in its last quarter before its fade-out or final phrase, and B comes in on a
// bar in its first quarter once it's going, rather than A's last second into B's first.
function shortFade(A, B) {
  const ra = audibleRange(A), rb = audibleRange(B);
  const seconds = Math.max(3, Math.min(6, SHORT_FADE));
  let exit = ra.end, entry = rb.start;
  if (A.bars?.energy?.length && A.bpm > 0) {
    const bar = 240 / A.bpm, n = A.bars.energy.length, body = bodyEnergy(A), last = musicBars(A).last;
    let best = null;
    for (let k = Math.ceil(n * 0.75); k <= last; k++) {
      if (k % 4) continue;
      const strong = mean(A.bars.energy, k - 4, k) >= 0.6 * body;
      const c = (strong ? 0 : 1) + edgeHug(k, last, 99, 0) - (k % 8 === 0 ? 0.05 : 0);
      if (!best || c <= best.c) best = { k, c };   // ties: the later bar
    }
    if (best) exit = Math.min(ra.end, A.firstBeat + best.k * bar);
  }
  if (B.bars?.energy?.length && B.bpm > 0) {
    const bar = 240 / B.bpm, n = B.bars.energy.length, body = bodyEnergy(B), first = musicBars(B).first;
    for (let j = first; j <= Math.floor(n * 0.25); j++) {
      if (j % 4 === 0 && mean(B.bars.energy, j, j + 4) >= 0.6 * body) { entry = Math.max(rb.start, B.firstBeat + j * bar); break; }
    }
  }
  return {
    v: 2, pv: PLACEMENT_V, auto: true, bars: null, seconds, tempoMatch: true,
    aOut: Math.max(0, Math.min(A.duration - seconds - 0.1, exit - seconds)),
    bIn: Math.max(0, entry),
    styles: { ...DEFAULT_STYLES, volume: 'smooth', eq: 'none', filter: 'none', effect: 'none', loop: 'none' }, curves: {},
  };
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
