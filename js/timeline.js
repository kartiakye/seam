// Mix timeline maths: when each song plays, at what speed, and where automation lands.
import { resolveCurves, effectOf, chopOf, reverbOf, loopOf, loopBOf, hasGap, evalCurve, stockCurves, STEM_PARAM, loopPlan } from './curves.js';
import { GRID_OK } from './analysis.js';
import { hasPulse, pulseAt } from './pulse.js';

export const RAMP_BEATS = 16;      // after a beat-matched window, ease back to native tempo over 16 beats
export const MAX_STRETCH = 0.10;   // never stretch more than 10%
export const SHORT_FADE = 4;       // seconds, used when two songs can't be beat-matched
export const MAX_TEMPO = 0.20;     // a song's own tempo can be set up to 20% either way

// A song's playback speed: 1 = its own tempo. Set per song (T.rho) by the tempo control or Beat sync.
export const rhoOf = T => T?.rho ?? 1;

// ---------- Beat sync ----------
// The outgoing song eases to the incoming song's tempo just before the mix, as a DJ rides the
// pitch fader; the incoming song always plays at its own speed. When the tempos are far apart
// the beats lock at another ratio: half or double time, or a triplet feel (3 beats against 2,
// 4 against 3). a:b = beats of A for every b beats of B.
export const MAX_GLIDE = 0.16;      // the furthest A ever moves (some ratio is always within this)
const RATIOS = [
  { a: 1, b: 1, cost: 0, name: '' },
  { a: 2, b: 1, cost: 0, name: 'half time' }, { a: 1, b: 2, cost: 0, name: 'double time' },
  { a: 3, b: 2, cost: 0.04, name: 'triplet' }, { a: 2, b: 3, cost: 0.04, name: 'triplet' },
  { a: 4, b: 3, cost: 0.06, name: 'triplet' }, { a: 3, b: 4, cost: 0.06, name: 'triplet' },
];
// The ratio that locks A to B with the least change to A (plain and half/double time preferred),
// and rateA, the speed A has to reach. want: a ratio you chose ('3:2'), used if A can get there.
export function syncMatch(A, B, want = null) {
  if (!gridOk(A) || !gridOk(B)) return { ok: false, why: `${(gridOk(A) ? B : A).name} has no clear beat grid` };
  let best = null;
  for (const q of RATIOS) {
    const rateA = B.bpm * rhoOf(B) * q.a / q.b / A.bpm, gap = rateA / rhoOf(A) - 1;
    if (want === `${q.a}:${q.b}` && Math.abs(gap) <= MAX_TEMPO) return { ok: true, ratio: q, rateA, gap, c: 0 };
    if (Math.abs(gap) > MAX_GLIDE) continue;
    const c = Math.abs(Math.log(1 + gap)) + q.cost;
    if (!best || c < best.c) best = { ok: true, ratio: q, rateA, gap, c };
  }
  return best || { ok: false, why: 'tempos are too far apart' };
}
// The ratios this pair could lock at, closest first.
export const syncRatios = (A, B) => RATIOS.map(q => ({ key: `${q.a}:${q.b}`, name: q.name, gap: B.bpm * rhoOf(B) * q.a / q.b / A.bpm / rhoOf(A) - 1 })).filter(q => Math.abs(q.gap) <= MAX_TEMPO).sort((x, y) => Math.abs(x.gap) - Math.abs(y.gap));
export const EASES = [8, 16, 32, 64, 128];   // beats A can take to get there
// Beats of A the change takes: 4 bars if it's small, up to 16 bars if it's big.
export const glideBeats = gap => (Math.abs(gap) < 1e-4 ? 0 : Math.abs(gap) <= 0.03 ? 16 : Math.abs(gap) <= 0.08 ? 32 : 64);

export const gridOk = T => (T.gridConfidence ?? 1) >= GRID_OK;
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
  if (!gridOk(A) || !gridOk(B)) return { ok: false, why: !gridOk(A) ? `${A.name} has no clear beat grid` : `${B.name} has no clear beat grid` };
  const { r } = pickRate(A.bpm * rateA, B.bpm);
  const gap = Math.abs(r / rhoOf(B) - 1);
  if (gap > MAX_STRETCH || Math.abs(r - 1) > MAX_TEMPO + MAX_STRETCH) return { ok: false, why: `tempos are ${Math.round(gap * 100)}% apart` };
  return { ok: true, r };
}

// Where the hand-over sits in a window set in seconds, as a fraction of it.
const NUDGED = 0.04;
const HAND = { swapEnd: 127 / 128, swapHalf: 0.5 };
// Song A (side 'a') or B ('b') goes from speed `was` to `now`: keeps a window set in seconds over the
// same part of A, with B's same moment at the hand-over. One set in bars does that by itself.
export function keepPlace(tr, side, was, now, rB) {
  if (tr.bars != null || !(tr.seconds > 0)) return;
  const h = (HAND[tr.styles?.volume] ?? (hasGap(tr) ? 127 / 128 : 0.5)) * tr.seconds;
  if (side === 'b') { tr.bIn += h * (was - now); return; }
  tr.bIn += rB * h * (1 - was / now); tr.seconds *= was / now;
}

// Beat sync's version of transitionTiming, or null if this pair can't be locked (or it's a stop and
// restart, or Tempo match is off). aOut is where A really leaves: A is moved by up to half a
// beat so its beat lands on B's bar line, wherever the two were placed.
function syncTiming(A, B, tr) {
  if (tr.tempoMatch === false || (hasGap(tr) && !(tr.styles.volume in HAND))) return null;
  const s = syncMatch(A, B, tr.ratio);
  if (!s.ok) return null;
  let rA = s.rateA;
  const r = rhoOf(B), beat = 60 / (A.bpm * rA), secs = tr.bars == null;
  const D = secs ? tr.seconds || SHORT_FADE : tr.bars * 4 * beat;
  let aOut = tr.aOut;
  const h = secs ? D * (HAND[tr.styles.volume] ?? 0) : 0, bar = 240 / B.bpm, beatA = 60 / A.bpm;
  aOut += h * (rhoOf(A) - rA);                         // the same moment of A is still the hand-over
  const q = tr.bIn + r * h, t = h + (B.firstBeat + Math.round((q - B.firstBeat) / bar) * bar - q) / r;
  const p = aOut + rA * t;                             // A's position on B's nearest bar line
  const off = A.firstBeat + Math.round((p - A.firstBeat) / beatA) * beatA - p;
  if (secs || Math.abs(off) > NUDGED) aOut += off;     // in bars, a small offset is one you nudged in by ear
  // How many beats A's "1" is from B's (0: they land together). Only where a bar of each lines up.
  const k = Math.round((p + off - A.firstBeat) / beatA), one = ((k % 4) + 4) % 4;
  const ones = s.ratio.name === 'triplet' ? null : one > 2 ? one - 4 : one;
  const f = drumFit(A, B, aOut, tr.bIn, D, rA, r);
  if (f) { rA *= f.stretch; aOut += f.a - f.b * rA / r; }
  return { D, r, R: 0, beat, matched: true, why: null, secs, aOut, tight: !!f, sync: { ...s, rateA: rA, beats: Math.abs(s.gap) < 1e-4 ? glideBeats(rA / rhoOf(A) - 1) : EASES.includes(tr.ease) ? tr.ease : glideBeats(s.gap), ones } };
}

// How far each song's drums sit off its grid as the mix starts, and the small speed change that keeps
// them together to its end. Null unless Seam has heard the drums of both.
function drumFit(A, B, pa, pb, D, rA, r) {
  if (!hasPulse(A) || !hasPulse(B)) return null;
  const a = pulseAt(A, pa), b = pulseAt(B, pb);
  if (D < 4) return { a, b, stretch: 1 };
  const g = (1 + (pulseAt(A, pa + D * rA) - a) / (D * rA)) / (1 + (pulseAt(B, pb + D * r) - b) / (D * r));
  return { a, b, stretch: Math.max(0.99, Math.min(1.01, g)) };
}

export function transitionTiming(A, B, tr, rateA = rhoOf(A), sync = false) {
  const s = sync ? syncTiming(A, B, tr) : null;
  return s || { secs: !beatMatchable(A, B, rateA).ok || tr.bars == null, aOut: tr.aOut, ...plainTiming(A, B, tr, rateA) };
}
function plainTiming(A, B, tr, rateA) {
  const beat = 60 / (A.bpm * rateA);
  const m = beatMatchable(A, B, rateA);
  if (!m.ok || tr.bars == null) {
    return { D: tr.seconds || SHORT_FADE, r: rhoOf(B), R: 0, beat, matched: false, why: m.why || null };
  }
  const D = tr.bars * 4 * beat;
  const rho = rhoOf(B);
  const r = tr.tempoMatch === false ? rho : m.r;
  const f = tr.tempoMatch === false ? null : drumFit(A, B, tr.aOut, tr.bIn, D, rateA, r);
  if (f) f.r = r / f.stretch;
  const rB = f ? f.r : r, R = Math.abs(rB - rho) > 1e-4 ? RAMP_BEATS * beat : 0;
  return { D, r: rB, R, beat, matched: true, why: null, tight: !!f, dB: f ? f.b - f.a * rB / rateA : 0 };   // dB: B comes in this much later in the song, so the drums meet
}

// How far a song's pitch is moved in this mix, in semitones (T.semis, up to MAX_PITCH either way), and
// the key it then plays in. Up a semitone is 7 steps round the Camelot wheel.
export const MAX_PITCH = 12;
// The key a Camelot code stands for: '8B' is C, '8A' is Am. full: 'C major', 'A minor'.
const MAJORS = ['B', 'F♯', 'D♭', 'A♭', 'E♭', 'B♭', 'F', 'C', 'G', 'D', 'A', 'E'], MINORS = ['A♭', 'E♭', 'B♭', 'F', 'C', 'G', 'D', 'A', 'E', 'B', 'F♯', 'C♯'];
export function keyName(camelot, full = false) {
  const m = /^(\d+)([AB])$/.exec(camelot || ''), minor = m?.[2] === 'A', tonic = m && (minor ? MINORS : MAJORS)[m[1] - 1];
  return !tonic ? '' : tonic + (full ? (minor ? ' minor' : ' major') : minor ? 'm' : '');
}
export const semisOf = T => T?.semis || 0;
export function keyAt(camelot, semis) {
  const n = parseInt(camelot, 10);
  return n && semis ? `${((n - 1 + 7 * semis) % 12 + 12) % 12 + 1}${camelot.slice(-1)}` : camelot || null;
}
// Semitones that take A into B's key: the same Camelot number, so the two share every note (a major
// key and its relative minor count as the same). -6 to 6, or null if either key is unknown.
export function keyShift(A, B) {
  const [a, b] = [A, B].map(T => parseInt(keyAt(T?.key?.camelot, semisOf(T)), 10));
  if (!a || !b) return null;
  const s = ((7 * (b - a)) % 12 + 12) % 12;                // up a semitone is 7 steps round the wheel
  return s > 6 ? s - 12 : s;
}
// How far the loop's pitch moves, in semitones: tr.loopKey is a number, or true for B's key.
export function loopShift(A, B, tr) {
  const n = tr?.loopKey === true ? keyShift(A, B) : Math.round(+tr?.loopKey || 0);
  return Math.max(-MAX_PITCH, Math.min(MAX_PITCH, n || 0));
}
// A loop that moves to another pitch: { semis, from, reach, at }, times as fractions of the window. It sets
// off where the loop begins and gets there by `reach`, a little before A has faded to half (or as the loop ends),
// so the change is heard finished. tr.loopMove: 'now' (there from the start), 'step' (a step each time the
// loop comes round, at the times in `at`), or it slides. total: the window in A's beats.
export function loopKeyOf(A, B, tr, curves, loop = null, total = 0) {
  const semis = loopShift(A, B, tr);
  if (!semis) return null;
  const plan = loop && total > 0 ? loopPlan(loop, total).filter(p => p[2] !== Infinity) : [];
  const from = plan.length ? plan[0][0] / total : 0, end = plan.length ? plan.at(-1)[1] / total : 1;
  let u = 1;
  while (u > 0 && evalCurve(curves.vol.a, u) < 0.5) u -= 0.02;
  const reach = tr.loopMove === 'now' ? from : Math.min(end, Math.max(from + 0.3 * (1 - from), Math.min(0.9, u * 0.85)));
  if (tr.loopMove !== 'step') return { semis, from, reach };
  const at = [], rounds = L => { for (const [a, b, len] of plan) for (let x = a, s = L || len; x < b - 1e-6; x += s) if (x / total > from + 1e-6 && x / total <= reach + 1e-6) at.push(x / total); };
  rounds();
  if (!at.length) rounds(1);                               // it hardly comes round: a step on the beat
  return { semis, from, reach, at: at.length ? at : [from] };
}
// Semitones at u of the window. k.prev: what it did before `from`, when the pitch was changed as it played.
export function loopSemis(k, u) {
  if (u < k.from - 1e-9) return k.prev ? loopSemis(k.prev, u) : 0;
  if (k.at) return Math.round(k.semis * k.at.filter(x => x <= u + 1e-9).length / k.at.length);
  return k.reach - k.from < 1e-6 ? k.semis : k.semis * smooth(Math.max(0, Math.min(1, (u - k.from) / (k.reach - k.from))));
}
// v with the loop it is in moved to `semis` from its next beat after mix time `now`, or null.
export function pitchLoop(v, now, semis) {
  const on = loopNow(v, now);
  if (!on || on.exiting) return null;
  const x = beatsIn(v, now) + 0.1, total = beatsIn(v, v.out.start + v.out.dur), from = Math.min(1, (on.x0 + Math.max(0, Math.ceil(x - on.x0))) / total);
  const was = v.out.loopKey || null;
  return { ...v, out: { ...v.out, loopKey: { semis, from, reach: from, ...(was ? { prev: was } : {}) }, before: v.out.before || v.out } };
}

// A voice starts at mix time Ts from song position p0, plays at rate r0 for D0 s, then eases
// (S-curve) to its own speed rho (1 unless its tempo was changed) over R s, then plays at rho.
// With Beat sync it later eases to the next song's tempo: v.G = { t0, p0, R, r1 }, from mix time t0
// (song position p0) over R s, then holds r1 to its end.
const rh = v => v.rho ?? 1;
const eased = (r0, r1, R, tau) => { const u = Math.min(1, tau / R); return r0 * tau + (r1 - r0) * (R * (u * u * u - u * u * u * u / 2) + Math.max(0, tau - R)); };
export function rateAt(v, t) {
  if (v.follow) return v.follow.k * rateAt(v.follow.v, t);
  if (v.G && t > v.G.t0) return rh(v) + (v.G.r1 - rh(v)) * smooth(Math.min(1, (t - v.G.t0) / v.G.R));
  const tau = t - v.Ts;
  if (tau <= v.D0) return v.r0;
  if (tau < v.D0 + v.R) return v.r0 + (rh(v) - v.r0) * smooth((tau - v.D0) / v.R);
  return rh(v);
}

// A song with a loop in it (v.again = { s, e, n }: seconds s to e of the song play n times) is counted as if
// the repeats were written out. That count is u; the place in the song itself is p.
// uAt and timeAtU go by u, posAt and timeAtPos by p. Without a loop they are the same.
const more = v => (v.again ? (v.again.n - 1) * (v.again.e - v.again.s) : 0);
export function srcOf(v, u) {
  const g = v.again;
  if (!g || u < g.e - 1e-9) return u;
  const L = g.e - g.s;
  return u - Math.min(g.n - 1, Math.floor((u - g.s) / L + 1e-9)) * L;
}
// A place inside the loop is where it is first heard, one after it comes after the last repeat.
export const toU = (v, p) => (v.again && p >= v.again.e - 1e-9 ? p + more(v) : p);
export const posAt = (v, t) => srcOf(v, uAt(v, t));
export const timeAtPos = (v, p) => timeAtU(v, toU(v, p));
// The mix times each pass of v's loop starts, and where the last one ends.
export const passes = v => (v.again ? Array.from({ length: v.again.n + 1 }, (_, i) => timeAtU(v, v.again.s + i * (v.again.e - v.again.s))) : []);
// The stretches of the song that make up [u0, u1): [u from, u to, p from].
export function unrolled(v, u0, u1) {
  const g = v.again, out = [];
  if (!g) return [[u0, u1, u0]];
  const L = g.e - g.s, ends = [...Array.from({ length: g.n - 1 }, (_, i) => g.e + i * L), Infinity];
  let u = u0;
  for (const e of ends) { if (e <= u) continue; const to = Math.min(e, u1); if (to > u) out.push([u, to, srcOf(v, u)]); u = to; if (u >= u1) break; }
  return out;
}
// The same moment of a song in two versions of the mix: mix time t in `from`, as a time in `to`.
export const sameMoment = (from, t, to) => (JSON.stringify(from.again) === JSON.stringify(to.again) ? timeAtU(to, uAt(from, t)) : timeAtPos(to, posAt(from, t)));

export function uAt(v, t) {
  if (v.follow) return v.p0 + v.follow.k * (uAt(v.follow.v, t) - v.follow.at);
  if (v.G && t > v.G.t0) return v.G.p0 + eased(rh(v), v.G.r1, v.G.R, t - v.G.t0);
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

export function timeAtU(v, p) {
  if (v.follow) return timeAtU(v.follow.v, v.follow.at + (p - v.p0) / v.follow.k);
  if (v.G && p > v.G.p0) {
    const { t0, R, r1 } = v.G, pe = uAt(v, t0 + R);
    if (p >= pe) return t0 + R + (p - pe) / r1;
    let lo = t0, hi = t0 + R;
    for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (uAt(v, mid) < p) lo = mid; else hi = mid; }
    return (lo + hi) / 2;
  }
  const p1 = v.p0 + v.r0 * v.D0;
  if (p <= p1) return v.Ts + (p - v.p0) / v.r0;
  const p2 = p1 + (v.r0 + rh(v)) / 2 * v.R;
  if (p >= p2) return v.Ts + v.D0 + v.R + (p - p2) / rh(v);
  let lo = v.Ts + v.D0, hi = lo + v.R; // monotonic: bisect
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (uAt(v, mid) < p) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}

// ---------- loops tapped in during a mix ----------
// Beats into v's way out at mix time t, and what of v is heard there: beats of the song from the window's start.
const beatsIn = (v, t) => (t - v.out.start) * v.out.rateA * v.track.bpm / 60;
const heardAt = (plan, x) => { const [a, , L, src] = plan.findLast(p => p[0] <= x + 1e-9) || plan[0]; return src + (L === Infinity ? x - a : (x - a) % L); };
const inWindow = (v, t) => !!v.out && t >= v.out.start && t < v.out.start + v.out.dur;
// The song position heard at mix time t, loops in the window included.
export function heardPos(v, t) {
  if (!inWindow(v, t) || !v.out.loop) return posAt(v, t);
  return srcOf(v, uAt(v, v.out.start) + heardAt(loopPlan(v.out.loop, beatsIn(v, v.out.start + v.out.dur)), beatsIn(v, t)) * 60 / v.track.bpm);
}
// The loop v is in at mix time t, or null: one tapped in, or the one planned for the mix. x0 is where it
// began (beats into the window), src the beat of the song it starts on.
export function loopNow(v, t) {
  if (!inWindow(v, t) || !v.out.loop) return null;
  const L = v.out.live;
  if (L && !(L.exiting && t >= L.until)) return L;
  const p = L ? null : loopPlan(v.out.loop, beatsIn(v, v.out.start + v.out.dur)).findLast(p => p[0] <= beatsIn(v, t) + 1e-9);
  return p && p[2] !== Infinity ? { x0: p[0], beats: p[2], src: p[3], planned: true } : null;
}
export const beatsInto = beatsIn;
// v with its outgoing song looping live from the next beat after mix time `now`, or with the loop it is in
// changed or left. The mix itself runs on: the next song keeps coming in, and v's own fade, EQ and effects
// carry on. beats, pb and shift as in Engine.liveLoop. Gives { v } or { why }.
export function mixLoop(v, now, { beats = null, pb = null, shift = 0, exit = false } = {}) {
  const seg = v.out, bpm = v.track.bpm, total = beatsIn(v, seg.start + seg.dur), p0 = uAt(v, seg.start);
  const plan = seg.loop ? loopPlan(seg.loop, total) : [[0, total, Infinity, 0]], on = loopNow(v, now), was = on?.exiting ? null : on;
  const grid = (((v.track.firstBeat - srcOf(v, p0)) * bpm / 60) % 1 + 1) % 1, near = Math.max(0, beatsIn(v, now));
  const from = (x, ...then) => [...plan.filter(p => p[0] < x - 1e-6).map(p => [p[0], Math.min(p[1], x), p[2], p[3]]), ...then.filter(p => p[1] - p[0] > 1e-6)];
  const made = (list, live) => ({ v: { ...v, out: { ...seg, loop: { plan: list }, live, before: seg.before || seg } } });
  if (exit) {
    if (!was) return { why: '' };
    const x = was.x0 + Math.max(1, Math.ceil((near + 0.15 * v.out.rateA * bpm / 60 - was.x0) / was.beats)) * was.beats;
    return made(x < total ? from(x, [x, total, Infinity, was.src + was.beats]) : plan, { x0: was.x0, src: was.src, beats: was.beats, exiting: true, until: seg.start + seg.dur * Math.min(1, x / total) });
  }
  const x = Math.max(0, grid + Math.ceil(near + 0.08 - grid));
  if (x > total - 0.25) return { why: 'This mix is nearly over. Loop the next song instead.' };
  const len = beats ?? was?.beats ?? 4, fit = Math.max(0, total - Math.min(len, total - x));
  const src = Math.max(0, Math.min(fit, pb != null ? (toU(v, pb) - p0) * bpm / 60 : was ? was.src + shift : heardAt(plan, x)));
  const x0 = was ? was.x0 : x, phase = (x - x0) % len, join = phase > 1e-6 && len - phase > 1e-6 ? Math.min(total, x + len - phase) : x;
  return made(from(x, [x, join, Infinity, src + phase], [join, total, len, src]), { x0, src, beats: len });
}
// v as it was before any loop was tapped in.
export const unlooped = v => (v.out?.before ? { ...v, out: v.out.before } : v);

// Sets voice v to reach speed s.rateA by song position `at`, easing over s.beats of its beats, or
// over what it has played on its own if that's less. False if there isn't even a bar to do it in.
function glide(v, at, s) {
  at = toU(v, at);
  const r0 = rh(v), beat = 60 / v.track.bpm, free = at - uAt(v, v.Ts + v.D0 + v.R);
  if (!s.beats) return free > 0;
  const span = Math.min(s.beats * beat, free);
  if (span < 4 * beat) return false;
  v.G = { t0: timeAtU(v, at - span), p0: at - span, R: 2 * span / (r0 + s.rateA), r1: s.rateA };
  return true;
}

// The loop l of an incoming song v as { s, e, n }, or null if the song comes in after it.
function againOf(v, l) {
  if (!l) return null;
  const s = l.s, e = Math.min(l.s + l.len, v.track.duration - 0.02), L = e - s;
  if (L < 0.02 || e <= v.p0 + 0.005) return null;
  const n = l.times ?? Math.max(2, Math.ceil((v.p0 + v.r0 * v.D0 - s) / L - 1e-6));   // until the mix ends: the pass it is in then is finished
  return n > 1 ? { s, e, n } : null;
}

// tracks: songs in play order; trans[i] joins tracks[i] -> tracks[i+1].
// With mixOn false the songs play back to back with no transitions.
// layers: what Deck 3 plays on top (see layerVoice), as { ...layer, track }. They come last in the list.
export function buildTimeline(tracks, trans, { mixOn = true, sync = false, layers = [] } = {}) {
  const voices = [];
  for (let i = 0; i < tracks.length; i++) {
    const T = tracks[i];
    const rho = rhoOf(T);
    if (i === 0) {
      voices.push({ track: T, stems: T.stems, semis: semisOf(T), Ts: 0, p0: 0, r0: rho, rho, D0: 0, R: 0, in: null, out: null, end: null });
      continue;
    }
    const A = voices[i - 1];
    const tr = trans[i - 1];
    if (!mixOn || !tr) {
      const start = timeAtPos(A, A.track.duration);
      voices.push({ track: T, stems: T.stems, semis: semisOf(T), Ts: start, p0: 0, r0: rho, rho, D0: 0, R: 0, in: null, out: null, end: null });
      continue;
    }
    let tm = sync ? transitionTiming(A.track, T, tr, rhoOf(A.track), true) : null, start, rateA;
    if (tm?.sync && glide(A, tm.aOut, tm.sync)) { start = timeAtPos(A, tm.aOut); rateA = tm.sync.rateA; }
    else {
      start = Math.max(timeAtPos(A, tr.aOut), A.Ts + A.D0 + 0.5);
      rateA = rateAt(A, start);
      tm = transitionTiming(A.track, T, tr, rateA);
    }
    const seg = { start, dur: tm.D, tr, curves: resolveCurves(tr), fx: effectOf(tr), chop: chopOf(tr), rev: reverbOf(tr), loop: A.track.bpm > 0 ? loopOf(tr) : null, beat: tm.beat, rateA, matched: tm.matched, sync: !!tm.sync };
    if (seg.loop) seg.loopKey = loopKeyOf(A.track, T, tr, seg.curves, seg.loop, tm.D * rateA * A.track.bpm / 60);
    A.out = seg;
    A.end = start + tm.D;
    // A window that opens before B's file does: B starts later.
    const bIn = tr.bIn + (tm.dB || 0), wait = tr.bIn < 0 ? Math.min(tm.D, Math.max(0, -bIn / tm.r)) : 0;
    const v = { track: T, stems: T.stems, semis: semisOf(T), Ts: start + wait, p0: Math.max(0, bIn), r0: tm.r, rho, D0: tm.D - wait, R: tm.R, in: seg, out: null, end: null };
    v.again = againOf(v, loopBOf(tr));
    voices.push(v);
  }
  for (const v of voices) {
    const bufEnd = timeAtPos(v, v.track.duration);
    v.end = v.end == null ? bufEnd : Math.min(v.end, bufEnd);
  }
  return [...voices, ...layers.map(l => layerVoice(l, voices)).filter(Boolean)];
}

// ---------- Deck 3 ----------
// A part of any song played on top of the mix, locked beat for beat to the song it sits on:
// { id, t: track id, host: track id of the song under it, at: song position in the host, from: where in
//   its own song it starts, beats: length in host beats, gain, fade: beats, stems: {drums: 0 or 1, ...} }.
// It follows the host's every tempo change, so it stays locked through Beat sync.
export function layerMatch(host, T) {
  if (!gridOk(host) || !gridOk(T)) return { ok: false, why: `${(gridOk(host) ? T : host).name} has no clear beat grid` };
  const { r } = pickRate(host.bpm, T.bpm), gap = r * rhoOf(host) - 1;
  return Math.abs(gap) > MAX_TEMPO ? { ok: false, why: `tempos are ${Math.round(Math.abs(gap) * 100)}% apart` } : { ok: true, k: r, gap };
}
export function layerVoice(l, voices) {
  // A song that comes back plays the clip in the part it belongs to.
  const has = v => l.at >= posAt(v, v.Ts) - 1e-6 && l.at < posAt(v, v.end), same = voices.map((v, i) => (v.track.id === l.host ? i : -1)).filter(i => i >= 0);
  const i = same.find(i => has(voices[i])) ?? same[0], H = voices[i];
  if (!H || !l.track) return null;
  const m = layerMatch(H.track, l.track);
  if (!m.ok) return null;
  const beat = 60 / H.track.bpm, Ts = timeAtPos(H, l.at), next = voices[i + 1];
  // Past the host's end it only stays locked if Beat sync tied the next song to the host.
  const lim = H.out ? (H.out.sync ? next?.G?.t0 ?? next?.end ?? H.end : H.end) : H.end;
  const u = toU(H, l.at), end = Math.min(timeAtU(H, u + l.beats * beat), timeAtU(H, u + (l.track.duration - l.from) / m.k), lim), dur = end - Ts;
  if (!(dur > 0.2) || Ts < H.Ts - 1e-6) return null;
  const g = Math.max(0, Math.min(1, l.gain ?? 0.8)), f = Math.min(0.45, Math.max(0.004, (l.fade ?? 1) * beat) / dur);
  const curves = stockCurves({}), dA = hasPulse(H.track) && hasPulse(l.track) ? pulseAt(l.track, l.from) - pulseAt(H.track, l.at) * m.k : 0;
  curves.vol = { a: [{ t: 0, v: g }, { t: 1, v: g }], b: [{ t: 0, v: 0 }, { t: f, v: g }, { t: 1 - f, v: g }, { t: 1, v: 0 }] };
  for (const [k, p] of Object.entries(STEM_PARAM)) { const v = l.stems?.[k] ?? 1; curves[p] = { a: curves[p].a, b: [{ t: 0, v }, { t: 1, v }] }; }
  return { track: l.track, semis: semisOf(l.track), Ts, p0: Math.max(0, l.from + dA), r0: m.k * rateAt(H, Ts), rho: 1, D0: dur, R: 0, follow: { v: H, k: m.k, at: uAt(H, Ts) },
    in: { start: Ts, dur, curves, beat }, out: null, end, layer: l };
}
