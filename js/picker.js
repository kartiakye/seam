// The transition picker. For every pair of songs it makes many different transitions, measures what
// each one would do to these two songs, and scores them. Nothing about the style is decided up front:
// the best three that differ are offered, and Auto takes the first.
//
//   options   where A leaves, where B comes in, how long, and how (volume, EQ, filter, effect, loop, stems)
//   measure   plays the option through on the two songs' bars: do voices clash, is the bass doubled,
//             do the keys rub, is there a hole, is a line cut off, does B land on the start of a part?
//   score     a starting judgement of those measurements, plus a small network that learns from the
//             transitions you save (taste.js)
import { stockCurves, evalCurve, presetByKey, loopOf, windowBeats, ING_KEYS, INGREDIENTS, DEFAULT_STYLES, LP_MAX, HP_MIN, MAP } from './curves.js';
import { transitionTiming, beatMatchable, syncMatch, rhoOf } from './timeline.js';
import { phraseOffset, cuePoints } from './sections.js';
import { camelotDistance, camelotOf, musicBars, bodyEnergy, PLACEMENT_V } from './auto.js';

const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
const mean = (a, i0, i1) => { let s = 0, c = 0; for (let i = Math.max(0, i0); i < Math.min(a.length, i1); i++) { s += a[i]; c++; } return c ? s / c : 0; };
const at = (a, i) => a[clamp(i, 0, a.length - 1) | 0] ?? 0;

// ---------- what the picker knows about one song ----------
// Bar by bar: level, bass, mids, treble. Beat by beat: voice, drums and bass, from the AI stems when
// the song has them. Without them the voice is a guess from the mids (sure: false).
const profiles = new WeakMap();
export function profile(T, stems = null) {
  const hit = profiles.get(T);
  if (hit && hit.bars === T.bars && hit.stems === stems && hit.bpm === T.bpm && hit.first === T.firstBeat) return hit;
  const b = T.bars, n = b.energy.length, body = bodyEnergy(T), beat = 60 / T.bpm;
  const e = b.energy.map(x => clamp(x / body, 0, 1.4));
  const share = k => b[k].map((x, i) => e[i] * Math.sqrt(x));
  const P = { bars: T.bars, stems, bpm: T.bpm, first: T.firstBeat, n, e, low: share('low'), mid: share('mid'), high: share('high'), sure: !!stems, music: musicBars(T), po: phraseOffset(T) };
  if (stems) {
    const beats = k => {
      const x = stems[k], out = [];
      for (let i = 0; i < n * 4; i++) {
        const a = Math.max(0, Math.round((T.firstBeat + i * beat) * 100)), z = Math.round((T.firstBeat + (i + 1) * beat) * 100);
        let s = 0, c = 0;
        for (let j = a; j < z && j < x.length; j++) { s += (x[j] / 255) ** 2; c++; }      // stored as square roots
        out.push(c ? s / c : 0);
      }
      const top = [...out].sort((p, q) => p - q)[Math.floor(out.length * 0.9)] || 1;
      return out.map(v => clamp(v / top));
    };
    P.voice = beats('vocals').map(v => clamp((v - 0.12) / 0.3));   // below that it is bleed or breath
    P.drums = beats('drums');
  } else {
    const med = [...b.mid].sort((p, q) => p - q)[n >> 1] ?? 0;
    P.voice = Array.from({ length: n * 4 }, (_, i) => clamp((b.mid[i >> 2] - med) / 0.12 + 0.35) * clamp(e[i >> 2] * 2) * 0.7);
    P.drums = Array.from({ length: n * 4 }, (_, i) => clamp(b.density?.[i >> 2] ?? e[i >> 2]));
  }
  // How much of a new part starts at each bar: the change in sound, more where a named part begins.
  const cues = new Map(cuePoints(T).map(c => [c.bar, c.label]));
  const vec = (i0, i1) => [1.5 * mean(e, i0, i1), mean(b.low, i0, i1), mean(b.mid, i0, i1), mean(b.high, i0, i1)];
  P.part = Array.from({ length: n + 1 }, (_, k) => {
    if (k < 1 || k >= n) return 1;
    const x = vec(k - 2, k), y = vec(k, k + 2), d = x.reduce((s, v, i) => s + Math.abs(v - y[i]), 0);
    return clamp((cues.has(k) ? 0.6 : 0) + 1.2 * d);
  });
  profiles.set(T, P);
  return P;
}
// Is a sung line running across this beat? 0: nobody sings just before or just after it.
const across = (P, beat) => Math.min(Math.max(at(P.voice, beat - 1), at(P.voice, beat - 2) * 0.7), Math.max(at(P.voice, beat), at(P.voice, beat + 1) * 0.7));

// ---------- ways to mix ----------
const st = (volume, eq = 'none', filter = 'none', effect = 'none', stems = 'none', loop = 'none') => ({ volume, eq, filter, effect, loop, stems });
const preset = k => ({ ...DEFAULT_STYLES, ...presetByKey(k).styles, loop: 'none' });
const LOCKED = [                                    // the two songs play together, on the same beat
  ...['smooth', 'lift', 'blend', 'bloom', 'thaw', 'wash', 'surge', 'trail', 'stemDrums', 'stemVocal', 'stemAcapella', 'stemSwap', 'stemInst'].map(preset),
  st('overlap', 'centerSwap', 'hpOut'), st('fadeInOut', 'quickCut', 'none'), st('overlap', 'endSwap', 'hpOut', 'none', 'none', 'l4'),
  st('fadeInCutOut', 'startSwap', 'hpOut', 'echo', 'none', 'halving'), st('overlap', 'none', 'none', 'none', 'drumsOut'), st('smooth', 'centerSwap', 'lpOut'),
];
const LOOSE = [st('smooth'), st('smooth', 'none', 'lpOut'), st('fadeInCutOut', 'bassFadeOut', 'none', 'echo'), st('smooth', 'startFadeOut', 'none', 'room'), st('fadeInOut', 'bassFadeOut', 'hpOut')];
const CUTS = [...['drop', 'swap', 'pickup', 'restart'].map(preset), st('swapEnd', 'none', 'none', 'echo'), st('swapEnd', 'none', 'hpOut')];
// Where in the window one song hands over to the other, for the ways that switch at one moment.
const HAND = { centerCut: 0.5, swapHalf: 0.5, swapEnd: 1, stopRestart: 1 };
const handOf = styles => HAND[styles.volume] ?? null;
// How far apart two ways of mixing are: the three offered should not be the same idea twice.
export function kind(s) {
  if (handOf(s) != null) return s.volume === 'stopRestart' ? 'break' : 'cut';
  if (s.loop !== 'none') return 'loop';
  if (s.stems !== 'none') return 'stems:' + s.stems;
  if (s.effect !== 'none') return 'tail';
  if (s.filter !== 'none') return 'filter';
  return 'fade';
}

const family = k => (k === 'cut' || k === 'break' ? 'switch' : k.startsWith('stems:') ? 'stems' : k);

// ---------- measuring one option ----------
const N = 16;
const gainLp = [0.75, 0.35, 0.05], gainHp = [0.05, 0.4, 0.9];  // what is left of bass, mids and treble with a filter fully closed
const curveCache = new Map();
// The level of each part of each song at N moments of the window.
function shape(styles, beats) {
  const key = ING_KEYS.map(k => styles[k]).join() + beats;
  let g = curveCache.get(key);
  if (g) return g;
  const c = stockCurves(styles, beats);
  g = { a: [], b: [] };
  for (const s of ['a', 'b']) for (let i = 0; i < N; i++) {
    const u = (i + 0.5) / N, v = k => evalCurve(c[k][s], u);
    const lp = 1 - Math.log(MAP.lp(v('lp')) / 150) / Math.log(LP_MAX / 150), hp = Math.log(MAP.hp(v('hp')) / HP_MIN) / Math.log(2500 / HP_MIN);
    const f = b => (1 - lp * (1 - gainLp[b])) * (1 - hp * (1 - gainHp[b])), vol = v('vol');
    const tone = v('sOther') * 0.6 + v('sVox') * 0.4;
    g[s].push({ vol, low: vol * v('low') * f(0) * (0.65 * v('sBass') + 0.35 * v('sDrums')), mid: vol * v('mid') * f(1) * tone, high: vol * v('high') * f(2) * (0.6 * v('sDrums') + 0.4 * v('sOther')), voice: vol * v('mid') * f(1) * v('sVox'), drums: vol * f(0) * v('sDrums') });
  }
  if (curveCache.size > 600) curveCache.clear();
  curveCache.set(key, g);
  return g;
}

// The measurements, in this order. bad: the higher, the worse. Each is about 0 to 1.
export const FEATURES = ['voices', 'bass', 'key', 'hole', 'crowd', 'cutA', 'cutB', 'exitPart', 'entryPart', 'landPart', 'jump', 'clash', 'abrupt', 'early', 'late', 'stretch', 'tail',
  'length', 'loop', 'stems', 'filter', 'effect', 'gap', 'rough', 'pairKey', 'pairTempo', 'pairEnergy', 'pairVoice', 'pairSound', 'loose'];
const WEIGHT = {
  voices: -2.6, bass: -1.5, key: -1.8, hole: -1.6, crowd: -0.7, cutA: -2.0, cutB: -1.5, exitPart: 0.7, entryPart: 0.45, landPart: 0.7, jump: -0.7, clash: -1.2, early: -0.25, late: -0.3,
  stretch: -0.6, tail: -1.0, loop: -0.12, stems: -0.06, filter: -0.1, effect: -0.08, gap: -0.15, rough: -0.5, loose: -0.9,
};
const lerpAt = (a, x) => { const i = Math.floor(x), f = x - i; return at(a, i) * (1 - f) + at(a, i + 1) * f; };

export function measure(A, B, tr, { a, b, sync = false, sound = null, timing = null }) {
  const tm = timing || transitionTiming(A, B, tr, undefined, sync), D = tm.D, s = tr.styles, g = shape(s, windowBeats(tr)), hand = handOf(s);
  const barA = 240 / A.bpm, barB = 240 / B.bpm, rA = tm.sync ? tm.sync.rateA : rhoOf(A), loop = loopOf(tr);
  const pa = (tr.aOut - A.firstBeat) / barA, pb = (tr.bIn - B.firstBeat) / barB, da = D * rA / barA, dbar = D * tm.r / barB;
  const keyGap = clamp((camelotDistance(camelotOf(A), camelotOf(B)) - 1) / 3), f = Object.fromEntries(FEATURES.map(k => [k, 0]));
  let bothUp = 0, cross = 0;
  for (let i = 0; i < N; i++) {
    const u = (i + 0.5) / N;
    let xa = pa + u * da;
    if (loop) xa = pa + (u * da * 4 % loop.beats) / 4;
    const xb = pb + u * dbar, ga = g.a[i], gb = g.b[i], onB = xb >= 0, ia = Math.floor(xa), ib = Math.floor(xb);
    const L = [at(a.low, ia) * ga.low, onB ? at(b.low, ib) * gb.low : 0], M = [at(a.mid, ia) * ga.mid, onB ? at(b.mid, ib) * gb.mid : 0], H = [at(a.high, ia) * ga.high, onB ? at(b.high, ib) * gb.high : 0];
    const V = [at(a.voice, Math.floor(xa * 4)) * ga.voice, onB ? at(b.voice, Math.floor(xb * 4)) * gb.voice : 0];
    f.voices += Math.min(V[0], V[1]) / N;
    f.bass += Math.min(L[0], L[1]) / N;
    f.key += keyGap * Math.min(1, 2.5 * Math.min(M[0] + 0.5 * L[0], M[1] + 0.5 * L[1])) / N;
    const now = Math.hypot(L[0] + L[1], M[0] + M[1], H[0] + H[1]), eA = at(a.e, ia), eB = onB ? at(b.e, ib) : 0;
    const want = Math.min(1, eA * (1 - u) + (onB ? eB : 1) * u);
    f.hole += clamp(want - now - 0.2) / N;
    f.crowd += clamp(now - Math.max(eA, eB, 0.6) - 0.1) / N;
    const o = Math.min(ga.vol, gb.vol);
    bothUp += o / N; if (o > 0.15) cross += 1 / N;
  }
  // The moment each song's voice leaves and arrives: fading through a line is softer than cutting it.
  const half = (side, down) => { for (let i = 0; i < N; i++) if (down ? g[side][i].voice < 0.5 : g[side][i].voice >= 0.5) return i / N; return 1; };
  const h = hand ?? half('a', true), hb = hand ?? half('b', false), soft = hand != null ? 1 : clamp(2.2 / Math.max(1, da * cross));
  const outBar = pa + (loop ? 0 : h * da), inBar = pb + hb * dbar;
  f.cutA = across(a, Math.round((hand != null ? outBar : pa + (loop ? 0 : da)) * 4)) * soft;
  f.cutB = across(b, Math.round((hand != null ? inBar : pb + hb * dbar) * 4)) * soft;
  if (hasBreak(s)) f.cutA *= 0.5;                       // a stop is heard as meant, and the room rings on
  const partAt = (P, x) => (Math.abs(x - Math.round(x)) < 0.13 ? at(P.part, Math.round(x)) : 0);
  f.exitPart = partAt(a, hand != null ? pa + hand * da : pa + da);
  f.entryPart = partAt(b, hand != null ? pb + hand * dbar : pb);
  f.landPart = hand != null ? f.entryPart : partAt(b, pb + dbar);
  const landed = hand != null ? inBar : pb + dbar, left = hand != null ? outBar : pa;
  const before = [a.e, a.low, a.mid, a.high].map(x => mean(x, Math.floor(left) - 2, Math.floor(left))), after = [b.e, b.low, b.mid, b.high].map(x => mean(x, Math.round(landed), Math.round(landed) + 4));
  f.jump = clamp(Math.abs(before[0] - after[0]) + (after[0] < before[0] ? 0.3 * (before[0] - after[0]) : 0));
  const timbre = clamp(1.2 * (Math.abs(before[1] - after[1]) + Math.abs(before[2] - after[2]) + Math.abs(before[3] - after[3])));
  f.abrupt = 1 - clamp(cross * da / 8);
  f.clash = f.abrupt * clamp(0.6 * timbre + 0.4 * keyGap);     // unlike songs need time, or a clean break
  if (hasBreak(s)) f.clash *= 0.4;
  f.early = clamp((0.75 - outBar / Math.max(1, a.music.last)) / 0.5);
  f.late = clamp((landed - b.music.first) / Math.max(1, b.n) - 0.12, 0, 0.5) * 2;
  const st0 = tm.sync ? tm.sync.gap : tm.r / rhoOf(B) - 1;
  f.stretch = tm.matched ? clamp(Math.abs(st0) / 0.1) : 0;
  f.tail = 1 - clamp(mean(a.e, Math.floor(outBar) - 2, Math.floor(outBar)) / 0.6);                    // leaving out of A's fade
  f.length = clamp(Math.log2(Math.max(1, da)) / 4);
  f.loop = loop ? 1 : 0; f.stems = s.stems !== 'none' ? 1 : 0; f.filter = s.filter !== 'none' ? 1 : 0; f.effect = s.effect !== 'none' ? 1 : 0; f.gap = hasBreak(s) ? 1 : 0;
  f.rough = f.stems && !(a.sure && b.sure) ? 1 : 0;                                                   // only the quick split is there
  f.loose = tm.matched && tr.bars != null ? 0 : clamp(bothUp * 2.5) * clamp(Math.min(mean(a.drums, Math.floor(pa * 4), Math.ceil((pa + da) * 4)), mean(b.drums, Math.max(0, Math.floor(pb * 4)), Math.ceil((pb + dbar) * 4))) * 1.5); // drums over drums, not in time
  f.pairKey = keyGap; f.pairTempo = f.stretch; f.pairEnergy = clamp(0.5 + 0.5 * (after[0] - before[0]));
  f.pairVoice = Math.min(mean(a.voice, Math.floor(pa * 4), Math.ceil((pa + da) * 4)), mean(b.voice, Math.max(0, Math.floor(pb * 4)), Math.ceil((pb + dbar) * 4)));
  f.pairSound = sound == null ? 0.3 : clamp(sound);
  return FEATURES.map(k => (Number.isFinite(f[k]) ? Math.round(f[k] * 1000) / 1000 : 0));
}
const hasBreak = s => s.volume === 'stopRestart';
const W = FEATURES.map(k => WEIGHT[k] || 0);
export const judge = x => x.reduce((s, v, i) => s + v * W[i], 0);

// ---------- making the options ----------
// Every fourth bar, and any other bar where a part clearly starts.
const phraseBars = (P, from, to) => { const out = []; for (let k = Math.ceil(from); k <= to; k++) if ((((k - P.po) % 4) + 4) % 4 === 0 || P.part[k] > 0.8) out.push(k); return out; };

// The best three transitions for this pair, best first: [{ tr, x: measurements, score, why }].
// avoid: the kind used just before in the mix, so a set doesn't repeat one move.
// stems(T): the song's AI stem levels, or null. taste: what was learned from your saves, or null.
export function pickTransitions(A, B, { stems = () => null, taste = null, sync = false, sound = null, avoid = null, count = 3 } = {}) {
  if (!A?.bars?.energy?.length || !B?.bars?.energy?.length || !(A.bpm > 0 && B.bpm > 0) || !A.peaks || !B.peaks) return [];
  const a = profile(A, stems(A)), b = profile(B, stems(B)), barA = 240 / A.bpm, barB = 240 / B.bpm;
  if (a.n < 12 || b.n < 12) return [];
  const locked = beatMatchable(A, B).ok || (sync && syncMatch(A, B).ok), env = { a, b, sync, sound };
  const rate = x => judge(x) + (taste ? taste.score(x) : 0);
  const exits = phraseBars(a, Math.max(8, a.n * 0.22), Math.min(a.music.last, a.n)), entries = phraseBars(b, b.music.first, Math.max(b.music.first + 3, b.n * 0.4));
  const make = (k, j, L, styles) => {
    const hand = handOf(styles), bars = locked ? L : null, secs = L * barA / rhoOf(A);
    const tr = { v: 2, pv: PLACEMENT_V, auto: true, aOut: 0, bIn: 0, bars, tempoMatch: true, styles, curves: {} };
    if (!locked) tr.seconds = clamp(secs, 2, 6);
    const tm = transitionTiming(A, B, tr, undefined, sync), rA = tm.sync ? tm.sync.rateA : rhoOf(A);
    tr.aOut = A.firstBeat + k * barA - (hand ?? 1) * tm.D * rA;
    tr.bIn = B.firstBeat + j * barB - (hand ?? 0) * tm.D * tm.r;
    if (tr.aOut < 0 || tr.aOut + tm.D * rA > A.duration || tr.bIn + tm.D * tm.r > B.duration) return null;
    return { tr, tm: { ...tm, aOut: tr.aOut }, k, j, L };
  };
  const rated = (o, styles) => {
    if (styles) o = { ...o, tr: { ...o.tr, styles } };
    o.x = measure(A, B, o.tr, { ...env, timing: o.tm }); o.score = rate(o.x);
    return o;
  };
  // First where, tried with one plain way of each sort. Then how, on the best places.
  const places = (probe, lengths) => {
    const all = [];
    for (const k of exits) for (const j of entries) for (const L of lengths) { const o = make(k, j, L, probe); if (o) all.push(rated(o)); }
    all.sort((p, q) => q.score - p.score);
    const out = [], seen = {};                      // not all of them around the same exit
    for (const o of all) { const key = `${o.k}|${o.L}`; if ((seen[key] = (seen[key] || 0) + 1) <= 2) out.push(o); if (out.length >= 14) break; }
    return out;
  };
  const all = [];
  for (const [probe, lengths, ways] of locked ? [[LOCKED[0], [4, 8, 16], LOCKED], [LOCKED[8], [4, 8], LOCKED], [CUTS[1], [2], CUTS]] : [[LOOSE[0], [2, 3], LOOSE], [CUTS[1], [2], CUTS]])
    for (const o of places(probe, lengths)) for (const s of ways) { const m = make(o.k, o.j, o.L, s); if (m) all.push(rated(m)); }
  if (!all.length) return [];
  all.sort((p, q) => q.score - p.score);
  // Then fine-tune the best of each kind, one ingredient at a time, for these two songs.
  const best = new Map();
  for (const o of all) { const t = kind(o.tr.styles); if (!best.has(t)) best.set(t, o); }
  const tuned = [...best.values()].slice(0, 6).map(o => {
    for (const ing of ['eq', 'filter', 'effect']) for (const s of Object.keys(INGREDIENTS[ing].styles)) {
      if (INGREDIENTS[ing].styles[s].was || s === 'gate' || s === 'noiseOut') continue;
      const styles = { ...o.tr.styles, [ing]: s };
      if (kind(styles) !== kind(o.tr.styles)) continue;
      const t = rated(o, styles);
      if (t.score > o.score + 0.08) o = t;              // only what these two songs really gain from
    }
    return o;
  }).sort((p, q) => q.score - p.score);
  // The three should differ: a second one of the same family has to be clearly better than the rest.
  const out = [], left = tuned.map(o => ({ o, v: o.score - (kind(o.tr.styles) === avoid ? 0.2 : 0), f: family(kind(o.tr.styles)) }));
  while (out.length < count && left.length) {
    left.sort((p, q) => q.v - p.v);
    const { o, f } = left.shift();
    out.push(o);
    for (const q of left) if (q.f === f) q.v -= 0.35;
  }
  return out.map(o => ({ tr: o.tr, x: o.x, score: Math.round(o.score * 1000) / 1000, kind: kind(o.tr.styles), why: why(o) }));
}

// ---------- in words ----------
const NAME = { cut: 'Cut on the phrase', break: 'Stop, then drop in', loop: 'Loop out', tail: 'Echo out', filter: 'Filter blend', fade: 'Blend' };
const STEM = { drumsFirst: 'Drums first', vocalSwap: 'Vocal swap', acapellaOut: 'Voice over the next song', rhythmSwap: 'Drums and bass swap', instrumentalIn: 'Instrumental in', drumsOut: 'Drums out', bassSwap: 'Bass swap' };
export function title(tr) {
  const s = tr.styles, k = kind(s);
  if (k === 'tail' && s.effect === 'room') return 'Fade with a short room';
  return k.startsWith('stems:') ? STEM[s.stems] : NAME[k];
}
// Why this one, from what stood out in the measurements of these two songs.
function why(o) {
  const f = Object.fromEntries(FEATURES.map((k, i) => [k, o.x[i]])), s = o.tr.styles, out = [], hand = handOf(s) != null;
  if (f.pairVoice > 0.25 && f.voices < 0.08) out.push('keeps the two voices apart');
  if (hand && f.exitPart > 0.5 && f.cutA < 0.2) out.push('leaves as a part ends');
  if (f.landPart > 0.55) out.push(hand ? 'lands on the start of a new part' : 'the next part starts as the mix ends');
  if (f.pairEnergy > 0.65) out.push('lifts the energy');
  else if (f.pairEnergy < 0.35) out.push('eases the energy down');
  if (!hand && f.bass < 0.08) out.push('one bass at a time');
  if (!hand && f.pairKey > 0.3 && f.key < 0.12) out.push('hides the key clash');
  if (!hand && f.pairKey < 0.05 && f.length >= 0.7) out.push('the keys fit, so it can take its time');
  if (!out.length) out.push(f.cutA < 0.2 ? 'no sung line is cut off' : 'the closest fit in level and sound');
  return out.slice(0, 2).join(', ');
}
