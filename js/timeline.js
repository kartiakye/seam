// Mix timeline maths: when each song plays, at what speed, and where automation lands.
import { resolveCurves, effectOf, loopOf } from './curves.js';
import { GRID_OK } from './analysis.js';

export const RAMP_BEATS = 16;      // after a beat-matched window, ease back to native tempo over at least 16 beats
export const MAX_STRETCH = 0.33;   // B is sped up or slowed to A's tempo for the window by up to a third (half/double time where closer)
export const MIX_GRID_OK = 0.25;   // a looser grid is still enough to line beats up for one window
// How slowly B eases back to its own tempo after the window: the bigger the stretch, the longer
// the ride back (16 beats for a nudge, up to 64 beats, about half a minute, for a 25%+ jump),
// like a DJ riding the pitch fader back so nobody hears it.
export const rampBeats = gap => Math.round(Math.max(RAMP_BEATS, Math.min(64, 16 + 180 * gap)) / 4) * 4;
export const SHORT_FADE = 4;       // seconds, used when two songs can't be beat-matched
export const MAX_TEMPO = 0.20;     // a song's own tempo can be set up to 20% either way

// A song's playback speed: 1 = its own tempo. Set per song (T.rho) by the tempo control or Beat sync.
export const rhoOf = T => T?.rho ?? 1;

// Speed that puts song T at `bpm` (or half/double of it, whichever is nearest), or 1 if that
// would take it more than MAX_TEMPO from its own tempo or it has no beat grid.
export function syncRate(T, bpm) {
  if (!bpm || !mixGridOk(T)) return 1;
  const { r } = pickRate(bpm, T.bpm);
  return Math.abs(r - 1) <= MAX_TEMPO + 1e-9 ? r : 1;
}

export const gridOk = T => (T.gridConfidence ?? 1) >= GRID_OK;
export const mixGridOk = T => (T.gridConfidence ?? 1) >= MIX_GRID_OK;
const smooth = u => u * u * (3 - 2 * u);

// Playback rate for B so its beats land on A's beats (allows half/double time).
export function pickRate(bpmA, bpmB) {
  let best = 1, bestK = 1, bestErr = Infinity;
  for (const k of [0.5, 1, 2]) {
    const r = bpmA / (bpmB * k);
    const err = Math.abs(Math.log(r));
    if (err < bestErr) { bestErr = err; best = r; bestK = k; }
  }
  return { r: best, k: bestK };
}

// Can these two songs share a beat-locked window at all?
// rateA is A's speed when the window starts; B is stretched relative to the tempo it was set to.
export function beatMatchable(A, B, rateA = rhoOf(A)) {
  if (!mixGridOk(A) || !mixGridOk(B)) return { ok: false, why: !mixGridOk(A) ? `${A.name} has no clear beat grid` : `${B.name} has no clear beat grid` };
  // from the tempo B is set to (its Beat sync or tempo control speed) to A's, half/double where closer
  const rel = pickRate(A.bpm * rateA, B.bpm * rhoOf(B)).r;
  const r = rel * rhoOf(B);
  const gap = Math.abs(rel - 1);
  if (gap > MAX_STRETCH || Math.abs(r - 1) > MAX_TEMPO + MAX_STRETCH) return { ok: false, why: `tempos are ${Math.round(gap * 100)}% apart` };
  return { ok: true, r };
}

export function transitionTiming(A, B, tr, rateA = rhoOf(A)) {
  const beat = 60 / (A.bpm * rateA);
  const m = beatMatchable(A, B, rateA);
  if (!m.ok || tr.bars == null) {
    return { D: tr.seconds || SHORT_FADE, r: 1, R: 0, beat, matched: false, why: m.why || null };
  }
  const D = tr.bars * 4 * beat;
  const rho = rhoOf(B);
  const r = tr.tempoMatch === false ? rho : m.r;
  const R = Math.abs(r - rho) > 1e-4 ? rampBeats(Math.abs(r / rho - 1)) * beat : 0;
  return { D, r, R, beat, matched: true, why: null };
}

// A voice starts at mix time Ts from song position p0, plays at rate r0 for D0 s, then eases
// (S-curve) to its own speed rho (1 unless its tempo was changed) over R s, then plays at rho.
const rh = v => v.rho ?? 1;
export function rateAt(v, t) {
  const tau = t - v.Ts;
  if (tau <= v.D0) return v.r0;
  if (tau < v.D0 + v.R) return v.r0 + (rh(v) - v.r0) * smooth((tau - v.D0) / v.R);
  return rh(v);
}

export function posAt(v, t) {
  let tau = t - v.Ts;
  if (tau <= v.D0) return v.p0 + v.r0 * tau;
  const p1 = v.p0 + v.r0 * v.D0;
  tau -= v.D0;
  if (tau < v.R) {
    const u = tau / v.R;
    return p1 + v.r0 * tau + (rh(v) - v.r0) * v.R * (u * u * u - u * u * u * u / 2);
  }
  return p1 + (v.r0 + rh(v)) / 2 * v.R + rh(v) * (tau - v.R);
}

export function timeAtPos(v, p) {
  const p1 = v.p0 + v.r0 * v.D0;
  if (p <= p1) return v.Ts + (p - v.p0) / v.r0;
  const p2 = p1 + (v.r0 + rh(v)) / 2 * v.R;
  if (p >= p2) return v.Ts + v.D0 + v.R + (p - p2) / rh(v);
  let lo = v.Ts + v.D0, hi = lo + v.R; // monotonic: bisect
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (posAt(v, mid) < p) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}

// tracks: songs in play order; trans[i] joins tracks[i] -> tracks[i+1].
// With mixOn false the songs play back to back with no transitions.
export function buildTimeline(tracks, trans, { mixOn = true } = {}) {
  const voices = [];
  for (let i = 0; i < tracks.length; i++) {
    const T = tracks[i];
    const rho = rhoOf(T);
    if (i === 0) {
      voices.push({ track: T, Ts: 0, p0: 0, r0: rho, rho, D0: 0, R: 0, in: null, out: null, end: null });
      continue;
    }
    const A = voices[i - 1];
    const tr = trans[i - 1];
    if (!mixOn || !tr) {
      const start = timeAtPos(A, A.track.duration);
      voices.push({ track: T, Ts: start, p0: 0, r0: rho, rho, D0: 0, R: 0, in: null, out: null, end: null });
      continue;
    }
    let start = timeAtPos(A, tr.aOut);
    start = Math.max(start, A.Ts + A.D0 + 0.5);
    const rateA = rateAt(A, start);
    const tm = transitionTiming(A.track, T, tr, rateA);
    const seg = { start, dur: tm.D, tr, curves: resolveCurves(tr), fx: effectOf(tr), loop: tm.matched ? loopOf(tr) : null, beat: tm.beat, rateA, matched: tm.matched };
    A.out = seg;
    A.end = start + tm.D;
    voices.push({ track: T, Ts: start, p0: tr.bIn, r0: tm.r, rho, D0: tm.D, R: tm.R, in: seg, out: null, end: null });
  }
  for (const v of voices) {
    const bufEnd = timeAtPos(v, v.track.duration);
    v.end = v.end == null ? bufEnd : Math.min(v.end, bufEnd);
  }
  return voices;
}
