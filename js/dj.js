// The DJ: reads each song's structure, finds the moments a DJ would mix on, and plans every
// transition in the playlist. Rules come from how DJs mix (phrase-aligned cue points, outro over
// intro feel without mixing over dead air, bass swaps, no vocal-on-vocal, echo out on key clashes),
// from cue-point research (Zehren et al. 2020: cue points sit on phrase boundaries where the
// instrumentation changes), and from how Spotify Mix places its window (see candidates()).
// When Claude is available it makes the final call between the rule-scored candidates and
// explains each choice; without it the top-scored rule plan is used.
import { presetByKey, PRESETS } from './curves.js';
import { beatMatchable } from './timeline.js';
import { camelotDistance, camelotOf, autoTransition, bodyEnergy, musicBars, edgeHug, PLACEMENT_V, alignBeats } from './auto.js';
import { styleCost, nearest, describeStyle, pickExample, markUsed } from './style.js';

const mean = (a, i0, i1) => { let s = 0, c = 0; for (let i = Math.max(0, i0); i < Math.min(a.length, i1); i++) { s += a[i]; c++; } return c ? s / c : 0; };
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };
const r2 = x => Math.round(x * 100) / 100;

// What each technique is for, in DJ terms. Keys are Seam presets.
export const TECHNIQUES = {
  smooth: 'Classic club blend: crossfade with a bass swap halfway. Default for an outro over an intro.',
  blend: 'Three-band blend: highs, then mids, then bass handed over in turn. For long overlaps of two similar grooves.',
  lift: 'Filter build: B rises out of a low-pass while A thins out through a high-pass, bass swaps at the end. For moving up in energy.',
  surge: 'Riser: white-noise sweep on A, B slams in at the end. For landing B on a drop or a big energy jump.',
  drop: 'Cut on the one: A plays to the phrase end, B hits at full power. For drop to drop, same energy.',
  bloom: 'B opens up out of a low-pass under A, bass swapped in the middle. For a gentle hand-over into a calmer part.',
  thaw: 'B fades in thin (high-passed) and fills out as A fades. For B starting airy or sparse.',
  stemSwap: "Stem swap: both play, and the drums and bass hand over from A to B on the middle downbeat, so there's only ever one kick and one bassline. The clean default.",
  stemVocal: "Vocal swap: A's vocal stem drops out halfway and B's comes in just after, bass swapped by EQ. For when both songs sing in the window.",
  stemKeySafe: "Key-safe swap: the drums carry the mix while A's bass, vocals and other leave by the middle and B's arrive after, so two keys never sound together. For clashing keys.",
  stemDrums: "B's drums first: B's drums come in under A, then its bass, vocals and the rest as A's drums leave. For mixing into A's breakdown.",
};
const MINE = 'Your style: copies the ingredients (volume, EQ, filter, effect, stems, loop, drawn curves) of one of the user\'s own transitions; say which with "example".';
// With your style the DJ only uses your own ingredients; its built-in techniques are for when it has none.
const techniquesFor = style => style ? { mine: MINE } : TECHNIQUES;

// ---------- structure ----------
const VOCAL_ON = 0.3;   // share of the song's sung vocal level that counts as singing

// Per-bar vocal activity from a song's AI vocal stem peaks (100 per second, 0..255, sqrt-scaled),
// as 0..1 of its typical sung level. Used for vocals in structure() once a song has AI stems.
export function vocalBarsFrom(T, peaks, rate = 100) {
  const n = T.bars?.energy?.length || 0, bar = 240 / T.bpm;
  if (!n || !peaks?.vocals || !(T.bpm > 0)) return null;
  const v = peaks.vocals, out = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, Math.floor((T.firstBeat + i * bar) * rate)), b = Math.min(v.length, Math.ceil((T.firstBeat + (i + 1) * bar) * rate));
    let s = 0;
    for (let j = a; j < b; j++) { const x = v[j] / 255; s += x * x; }  // undo the sqrt scaling
    out[i] = b > a ? s / (b - a) : 0;
  }
  const sorted = out.slice().sort((x, y) => x - y);
  // Its sung level: near the top of the song (many songs only sing in a few sections), with a floor
  // so leakage in an instrumental's vocal stem never counts as singing.
  const ref = Math.max(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))], 0.02);
  return out.map(x => Math.round(Math.min(1, x / ref) * 100) / 100);
}
// Splits a song into sections at 8-bar phrase boundaries where its sound changes, and labels them.
const structCache = new WeakMap();
export function structure(T) {
  const hit = structCache.get(T);
  if (hit && hit.bars === T.bars && hit.vb === T.vocalBars) return hit.secs;
  const b = T.bars;
  const n = b?.energy?.length || 0;
  if (!n) return [];
  const blk = n >= 32 ? 8 : 4;
  const vec = (i0, i1) => ({ e: mean(b.energy, i0, i1), lo: mean(b.low, i0, i1), mi: mean(b.mid, i0, i1), hi: mean(b.high, i0, i1), d: b.density?.length ? mean(b.density, i0, i1) : 0 });
  const dist = (x, y) => 1.5 * Math.abs(x.e - y.e) + Math.abs(x.lo - y.lo) + Math.abs(x.mi - y.mi) + Math.abs(x.hi - y.hi) + 0.5 * Math.abs(x.d - y.d);

  const cuts = [0];
  for (let k = blk; k < n; k += blk) {
    if (dist(vec(k - blk, k), vec(k, Math.min(n, k + blk))) > 0.16) cuts.push(k);
  }
  cuts.push(n);
  const loMed = median(b.low), miMed = median(b.mid);
  const secs = [];
  for (let i = 0; i < cuts.length - 1; i++) {
    const s = cuts[i], e = cuts[i + 1], v = vec(s, e);
    const half = Math.max(1, (e - s) >> 1);
    // Vocals: from the song's AI vocal stem when it has one (T.vocalBars, 0..1 per bar), otherwise
    // guessed from a lift in the mid band.
    const vocal = T.vocalBars?.length ? mean(T.vocalBars, s, e) > VOCAL_ON : v.mi - miMed > 0.06;
    secs.push({ start: s, end: e, ...v, rising: mean(b.energy, s + half, e) - mean(b.energy, s, s + half) > 0.08, bass: v.lo >= loMed * 0.9 && v.e > 0.35, vocal });
  }
  const maxE = Math.max(...secs.map(s => s.e));
  secs.forEach((s, i) => {
    const last = i === secs.length - 1;
    if (i === 0 && s.e < 0.75 * maxE) s.label = 'intro';
    else if (last && s.e < 0.75 * maxE) s.label = 'outro';
    else if (s.e >= 0.8 * maxE && s.bass) s.label = 'drop';
    else if (s.e < 0.6 * maxE && !s.bass) s.label = 'break';
    else if (s.rising && secs[i + 1] && secs[i + 1].e > s.e + 0.1) s.label = 'build';
    else s.label = 'groove';
  });
  structCache.set(T, { bars: T.bars, vb: T.vocalBars, secs });
  return secs;
}
export const sectionAt = (secs, bar) => secs.find(s => bar >= s.start && bar < s.end) || secs[secs.length - 1];

// Share of bars [i0, i1) that fall in sections matching `pred`.
function share(secs, i0, i1, pred) {
  let c = 0;
  for (let k = i0; k < i1; k++) if (pred(sectionAt(secs, k))) c++;
  return i1 > i0 ? c / (i1 - i0) : 0;
}

// ---------- candidates ----------
// Where the mix can happen, following how Spotify Mix picks it (patents US10803118 / US10101960,
// see the reproduction spec): A leaves on a phrase boundary in its last ~25%, B comes in on a
// downbeat in its first ~25%, and the overlap ENDS at A's exit, so A stops there. The pair is
// chosen by how well the two windows match (energy, timbre, onset density, vocals) and how
// smoothly energy carries across the join, not by being A's very end and B's very start.
// A's fade-out tail and B's empty lead-in are cut rather than mixed over.

// Every plausible (A exit, B entry, length), scored. Lower score is better.
// radio: leave A at the end of its first chorus (a radio edit), not near the end of the song.
export function candidates(A, B, { max = 6, style = null, radio = false } = {}) {
  const m = beatMatchable(A, B);
  if (!m.ok || !A.bars || !B.bars) return [];
  const SA = structure(A), SB = structure(B);
  const nA = A.bars.energy.length, nB = B.bars.energy.length;
  const dKey = camelotDistance(camelotOf(A), camelotOf(B));
  const stretch = Math.abs(m.r - 1);
  const barA = 240 / A.bpm;
  // Phrase mixing: the overlap is one phrase, 16 or 32 beats (4 or 8 bars). A big tempo gap keeps it to 16.
  let lengths = stretch <= 0.06 ? [8, 4] : [4];
  if (style) { const mine = style.barsSet.filter(L => lengths.includes(L)); if (mine.length) lengths = [...new Set([...mine, ...lengths])]; }
  const bodyA = bodyEnergy(A), bodyB = bodyEnergy(B);
  const mA = musicBars(A), mB = musicBars(B);

  // A's exits: the end of a chorus, on beat 1 of the phrase that follows it, while A's music is
  // still playing. The overlap ends exactly there, so it starts on beat 1 of a phrase too.
  const lastExit = Math.min(nA, mA.last);
  const po = phraseOffset(A);
  let ends = new Set(chorusEnds(A, SA, po).filter(k => k >= Math.floor(nA * 0.2) && k <= lastExit));
  if (radio) ends = new Set(radioExits(A, [...ends], po, lastExit));
  const fromChorus = ends.size > 0;
  if (!fromChorus) { // no clear chorus: phrase boundaries in A's last quarter
    for (let k = po + 4; k <= lastExit; k += 4) if (k >= Math.floor(nA * 0.75)) ends.add(k);
  }
  // B's entries: where its music starts (the intro), or so the mix ends just as B's first verse
  // starts. Never on B's chorus or drop: it plays those after the hand-over.
  const verse = firstVerse(B, SB, mB.first);
  const loud = 0.85 * Math.max(...SB.map(x => x.e));
  const hitsChorus = (j, L) => { for (let b = j; b < j + L; b++) { const x = sectionAt(SB, b); if (x.label === 'drop' || x.e >= loud) return true; } return false; };
  const entriesFor = L => {
    const e = new Set([mB.first]);
    if (verse != null && verse - L >= mB.first) e.add(verse - L);
    const ok = [...e].filter(j => j + L <= nB && !hitsChorus(j, L));
    return ok.length ? ok : [mB.first]; // a song that opens on its hook still comes in from the top
  };

  const out = [];
  for (const L of lengths) for (const k of ends) for (const j of entriesFor(L)) {
    const s = k - L;
    if (s < 4 || j + L > nB) continue;
    if (A.firstBeat + k * barA > A.duration) continue;
    const notes = [];
    let score = 0;
    const eA = mean(A.bars.energy, s, k), eB = mean(B.bars.energy, j, j + L);
    const tA = { lo: mean(A.bars.low, s, k), mi: mean(A.bars.mid, s, k), hi: mean(A.bars.high, s, k), d: A.bars.density?.length ? mean(A.bars.density, s, k) : 0 };
    const tB = { lo: mean(B.bars.low, j, j + L), mi: mean(B.bars.mid, j, j + L), hi: mean(B.bars.high, j, j + L), d: B.bars.density?.length ? mean(B.bars.density, j, j + L) : 0 };
    const eBefore = mean(A.bars.energy, s - 4, s), eAfter = mean(B.bars.energy, j + L, j + L + 8);
    const vocals = Math.min(share(SA, s, k, x => x.vocal), share(SB, j, j + L, x => x.vocal));
    const aDrop = share(SA, s, k, x => x.label === 'drop'), bDrop = share(SB, j, j + L, x => x.label === 'drop');
    const nextB = SB.find(x => x.start === j + L);

    // The two windows should sound alike while they overlap (Spotify's cost matrices).
    // With your style, your habits count for more than these general matching rules.
    const w = style ? 0.35 : 1;
    score += w * 1.2 * Math.abs(eA - eB);
    score += w * 1.0 * (Math.abs(tA.lo - tB.lo) + Math.abs(tA.mi - tB.mi) + Math.abs(tA.hi - tB.hi));
    score += w * 0.6 * Math.abs(tA.d - tB.d);
    // Energy carries across the join: A just before the mix vs B just after it.
    score += w * 0.8 * Math.abs(eBefore - eAfter);
    // Don't mix over A's fade-out or B's near-empty intro: cut them.
    const fadeA = Math.max(0, 0.6 - eA / bodyA), thinB = Math.max(0, 0.6 - eB / bodyB);
    score += 1.6 * fadeA + (eB < 0.15 * bodyB ? 1.2 * thinB : 0); // a quiet intro is fine, near-silence isn't
    if (fadeA > 0.15 || (k < mA.last - 2 && mean(A.bars.energy, k, mA.last) < 0.6 * bodyA)) notes.push("cuts A's outro");
    if (verse != null && j + L === verse) { score -= 0.25; notes.push("B's first verse starts as A leaves"); } else if (j === mB.first) notes.push("B from its intro");
    // Phrase alignment: exit on an 8/16-bar phrase or a section change, B on a phrase start.
    if ((k - po) % 8 === 0) score -= 0.08; // a 32-beat boundary
    if (fromChorus) notes.push("A leaves at the end of its chorus");
    else if (!style) score += 0.3 * (1 - k / nA); // without a chorus to aim for, later is safer
    if (j % 8) score += 0.06;
    // DJ rules on top.
    if (nextB && nextB.e > eB + 0.1 && j + L !== verse) { score -= w * 0.15; notes.push(`B's ${nextB.label} follows`); }
    if (vocals > 0.3) { score += 1.2 * vocals; notes.push('vocals overlap'); }
    if (aDrop > 0.5 && bDrop > 0.5) { score += 0.15 * (L / 8); notes.push('drop over drop'); }
    score += [0, 0.05, 0.25, 0.6, 0.9, 1.2, 1.5][Math.min(6, dKey)] * (L / 8);
    if (dKey >= 3) notes.push(`keys clash (${camelotOf(A)}→${camelotOf(B)})`);
    // Don't hug the edges: Spotify Mix picks the best-matching pair anywhere in A's last quarter
    // and B's first quarter, so when the music matches about as well everywhere, leave A a
    // phrase or more before its last bar and come into B past its first bars.
    if (!style) score += fromChorus ? 0.4 * (1 - k / nA) : edgeHug(k, lastExit, j, -Infinity); // the last chorus by default; your style picks otherwise
    score += 0.03 * (8 - L);
    const c = { s, k, j, L, notes, aSec: sectionAt(SA, s).label, aSecEnd: sectionAt(SA, k - 1).label, bSec: sectionAt(SB, j).label, dKey };
    // Mix points like the ones you chose yourself win.
    if (style) { const st = styleCost(style, c, nA, nB); score += 4 * st; c.like = r2(st); if (st < 0.2) notes.push('like your own mixes'); }
    out.push({ ...c, score: r2(score), nextB: nextB?.label || null, dKey, rise: r2(eAfter - eBefore), loop: false, technique: null });
  }
  out.sort((x, y) => x.score - y.score);
  const picked = [];
  for (const c of out) {
    if (picked.some(p => Math.abs(p.k - c.k) < 4 && Math.abs(p.j - c.j) < 4)) continue;
    c.technique = style ? 'mine' : ruleTechnique(c);
    picked.push(c);
    if (picked.length >= max) break;
  }
  return picked;
}

// ---------- the AI DJ Mixing System research ----------
// How github.com/kckDeepak/AI-DJ-Mixing-System (MIT) plans a set, rebuilt on Seam's analysis:
// - Transition points are typed moments in A: a breakdown starting, a build before a drop, the end
//   of a verse, the end of a chorus. The overlap STARTS there (B comes in at that point) and A has
//   gone by its end.
// - Each point is scored out of 100 (generate_mixing_plan.score_transition_candidate): base 50;
//   vocals ±20 (A singing over B's opening vocals −20, both instrumental +15, A instrumental +10);
//   energy ±15 (building +15, high into a B with a build +10, dropping −5); keys ±10 (same or
//   neighbouring Camelot +10, clash −10); tempo ±5 (<5 BPM apart +5, >20 −5); type bonus
//   (breakdown start +10, pre-drop +8, verse end +5, chorus end +3).
// - Their hand-marked ground truth puts the mix 51–72% of the way into a song (end of the second
//   verse, end of the first chorus, start of the bridge), so points there score higher.
// - Overlap length (calculate_dynamic_overlap): 8 s, +2 s for tempos 10+ BPM apart, +2 s for
//   matching keys, −2 s for clashing keys, 4–16 s; Seam rounds it to a 2-, 4-, 8- or 16-bar phrase.
// - Clean: key clashes get their 3 s echo out; never two vocals or two basslines at once, which
//   Seam does with stems (vocal swap, drum and bass swap, B's drums first), where they used a
//   high-pass on B's intro.
export const RESEARCH_TYPES = { breakdown_start: 10, pre_drop: 8, verse_end: 5, chorus_end: 3 };
const TYPE_LABEL = { breakdown_start: "A's breakdown starts", pre_drop: "A builds to a drop", verse_end: "A's verse ends", chorus_end: "A's chorus ends" };
const keyScore = d => (d <= 1 ? 1 : d >= 3 ? -1 : 0.5);

export function overlapSeconds(A, B) {
  let sec = 8;
  const gap = Math.abs(A.bpm - B.bpm);
  if (gap > 20) sec += 4; else if (gap > 10) sec += 2;
  const ks = keyScore(camelotDistance(camelotOf(A), camelotOf(B)));
  if (ks < 0) sec -= 2; else if (ks >= 1) sec += 2;
  return Math.max(4, Math.min(16, sec));
}

// The research's typed points in A, on phrase boundaries.
export function researchPoints(A) {
  const SA = structure(A), n = A.bars?.energy?.length || 0;
  if (!SA.length) return [];
  const po = phraseOffset(A);
  const snap = b => Math.round((b - po) / 4) * 4 + po;
  const pts = new Map();
  const add = (b, type) => {
    b = snap(b);
    if (b < 4 || b >= n - 2) return;
    const had = pts.get(b);
    if (!had || RESEARCH_TYPES[type] > RESEARCH_TYPES[had]) pts.set(b, type);
  };
  SA.forEach((x, i) => {
    const prev = SA[i - 1], next = SA[i + 1];
    if (x.label === 'break' && prev && prev.label !== 'break') add(x.start, 'breakdown_start');
    if ((x.label === 'build' || x.rising) && next?.label === 'drop') add(x.start, 'pre_drop');
    if (x.vocal && x.label !== 'drop' && next && (!next.vocal || next.label === 'drop')) add(x.end, 'verse_end');
  });
  for (const k of chorusEnds(A, SA, po)) add(k, 'chorus_end');
  return [...pts].map(([p, type]) => ({ p, type })).sort((a, b) => a.p - b.p);
}

export function researchCandidates(A, B, { max = 6 } = {}) {
  const m = beatMatchable(A, B);
  if (!m.ok || !A.bars || !B.bars) return [];
  // a song with no typed points (a loop, one long groove): the phrase-mixing candidates, made clean
  if (!researchPoints(A).length) return candidates(A, B, { max }).map(c => ({ ...c, technique: c.dKey >= 3 ? 'stemKeySafe' : c.notes.includes('vocals overlap') ? 'stemVocal' : ['lift', 'surge'].includes(c.technique) ? c.technique : 'stemSwap' }));
  const SA = structure(A), SB = structure(B);
  const nA = A.bars.energy.length, nB = B.bars.energy.length;
  const barA = 240 / A.bpm, barB = 240 / B.bpm;
  const dKey = camelotDistance(camelotOf(A), camelotOf(B)), ks = keyScore(dKey);
  const bpmGap = Math.abs(A.bpm - B.bpm);
  const bodyA = bodyEnergy(A), bodyB = bodyEnergy(B);
  const mA = musicBars(A), mB = musicBars(B);
  const maxEA = Math.max(...SA.map(x => x.e));
  // the overlap, as a phrase: 2, 4, 8 or 16 bars nearest their dynamic overlap
  const want = overlapSeconds(A, B) / barA;
  let L = [2, 4, 8, 16].reduce((a, b) => (Math.abs(Math.log(b / want)) < Math.abs(Math.log(a / want)) ? b : a));
  if (Math.abs(m.r - 1) > 0.06) L = Math.min(L, 4);
  if (ks >= 0) L = Math.max(L, 4);
  const lastExit = Math.min(nA, mA.last);
  const bBuilds = SB.some(x => x.label === 'build' || (x.rising && x.label !== 'intro'));
  const verse = firstVerse(B, SB, mB.first);
  const loud = 0.85 * Math.max(...SB.map(x => x.e));
  const hitsChorus = j => { for (let b = j; b < j + L; b++) { const x = sectionAt(SB, b); if (x.label === 'drop' || x.e >= loud) return true; } return false; };
  const entries = [...new Set([mB.first, verse != null && verse - L >= mB.first ? verse - L : null].filter(x => x != null))]
    .filter(j => j + L <= nB && !hitsChorus(j));
  if (!entries.length) entries.push(mB.first);

  const out = [];
  for (const { p, type } of researchPoints(A)) {
    const s = p, k = p + L;
    if (k > lastExit || A.firstBeat + k * barA > A.duration) continue;
    for (const j of entries) {
      const notes = [TYPE_LABEL[type]];
      let score = 50;
      // vocals (±20)
      const firstB = Math.max(1, Math.round(8 / barB));   // their "vocals in B's first 8 s"
      const vocA = share(SA, s, k, x => x.vocal) > 0.3, vocB = share(SB, j, j + Math.min(L, firstB), x => x.vocal) > 0.3;
      if (vocA && vocB) { score -= 20; notes.push('vocals overlap'); }
      else if (!vocA && !vocB) { score += 15; notes.push('clean instrumental blend'); }
      else if (!vocA) score += 10;
      // energy (±15)
      const eA = mean(A.bars.energy, s, k), before = mean(A.bars.energy, s - 2, s), into = mean(A.bars.energy, s, s + 2);
      const building = type === 'pre_drop' || into - before > 0.1;
      const high = eA >= 0.8 * maxEA, dropping = before - into > 0.1;
      if (building) { score += 15; notes.push('energy building'); }
      else if (high && bBuilds) score += 10;
      else if (dropping) score -= 5;
      // keys (±10) and tempo (±5)
      if (ks >= 1) score += 10; else if (ks < 0) { score -= 10; notes.push(`keys clash (${camelotOf(A)}→${camelotOf(B)})`); }
      if (bpmGap < 5) score += 5; else if (bpmGap > 20) score -= 5;
      // type bonus
      score += RESEARCH_TYPES[type];
      // where their DJs mixed: 51–72% into the song
      const pos = s / nA;
      score += pos >= 0.5 && pos <= 0.75 ? 8 : -Math.min(15, 60 * (pos < 0.5 ? 0.5 - pos : pos - 0.75));
      // clean: no mixing over A's fade-out or B's near-silence; similar windows; no drop on drop
      const eB = mean(B.bars.energy, j, j + L);
      if (eA < 0.4 * bodyA) score -= 10;
      if (eB < 0.15 * bodyB) score -= 10;
      score -= 10 * Math.abs(eA / bodyA - eB / bodyB) * 0.5;
      const aDrop = share(SA, s, k, x => x.label === 'drop'), bDrop = share(SB, j, j + L, x => x.label === 'drop');
      if (aDrop > 0.5 && bDrop > 0.5) { score -= 5; notes.push('drop over drop'); }
      if (verse != null && j + L === verse) { score += 2; notes.push("B's first verse starts as A leaves"); } else if (j === mB.first) notes.push('B from its intro');
      const nextB = SB.find(x => x.start >= j + L);
      const c = {
        s, k, j, L, type, notes, dKey, vocA, vocB, building,
        aSec: sectionAt(SA, s).label, aSecEnd: sectionAt(SA, k - 1).label, bSec: sectionAt(SB, j).label, nextB: nextB?.label || null,
        rise: r2(mean(B.bars.energy, j + L, j + L + 8) - mean(A.bars.energy, s - 4, s)), score: Math.round(Math.max(0, Math.min(100, score))), research: true, loop: false,
      };
      c.technique = cleanTechnique(c);
      out.push(c);
    }
  }
  // every typed point fell outside the playable part of A: use the phrase-mixing candidates
  if (!out.length) return candidates(A, B, { max }).map(c => ({ ...c, technique: c.dKey >= 3 ? 'stemKeySafe' : c.notes.includes('vocals overlap') ? 'stemVocal' : ['lift', 'surge'].includes(c.technique) ? c.technique : 'stemSwap' }));
  out.sort((x, y) => y.score - x.score || Math.abs(x.s / nA - 0.62) - Math.abs(y.s / nA - 0.62));
  const picked = [];
  for (const c of out) {
    if (picked.some(q => q.s === c.s && q.j === c.j)) continue;
    picked.push(c);
    if (picked.length >= max) break;
  }
  return picked;
}

// A clean move for a research candidate: one vocal and one bassline at a time, with stems.
export function cleanTechnique(c) {
  if (c.dKey >= 3) return 'stemKeySafe';                    // no two keys at once (their echo out, without the echo)
  if (c.vocA && c.vocB) return 'stemVocal';                 // A's vocal hands over to B's
  if (c.type === 'breakdown_start') return 'stemDrums';     // B's drums under A's breakdown, then the rest
  if (c.building && (c.nextB === 'drop' || c.nextB === 'build')) return 'lift'; // filter build into B
  return 'stemSwap';                                        // drums and bass swap on the middle downbeat
}

// Can't beat-match: a stem handover over their dynamic overlap (8 s or so) from A's best point.
// A's drums and bass leave before B's arrive, so two beats never clash; vocals hand over at the
// end. On a key clash A's last notes echo away (their echo out) so the clash never sustains.
function researchFade(A, B, by = 'rules', why = '') {
  const tr = autoTransition(A, B);
  tr.auto = false;
  delete tr.bars;
  tr.seconds = Math.round(overlapSeconds(A, B) * 2) / 2;
  const n = A.bars?.energy?.length || 0;
  if (n && A.bpm > 0) {
    const fit = x => { const pos = x.p / n; return RESEARCH_TYPES[x.type] + (pos >= 0.5 && pos <= 0.75 ? 8 : -Math.min(15, 60 * (pos < 0.5 ? 0.5 - pos : pos - 0.75))); };
    const pts = researchPoints(A).filter(x => x.p / n >= 0.3 && x.p / n <= 0.88 && A.firstBeat + x.p * 240 / A.bpm <= A.duration - tr.seconds - 0.5);
    const best = pts.sort((a, b) => fit(b) - fit(a))[0];
    // no typed point: the phrase nearest 62% of the way in, the middle of their 51-72%
    const p = best ? best.p : Math.round((0.62 * n - phraseOffset(A)) / 4) * 4 + phraseOffset(A);
    tr.aOut = Math.max(0, A.firstBeat + p * 240 / A.bpm);
  }
  tr.aOut = Math.min(tr.aOut, Math.max(0, A.duration - tr.seconds - 0.1));
  if (B.bars?.energy?.length) tr.bIn = Math.max(0, B.firstBeat + musicBars(B).first * 240 / B.bpm);
  tr.styles = { ...presetByKey('stemHandover').styles, loop: 'none' };
  tr.curves = {};
  const m = beatMatchable(A, B);
  const reason = m.ok ? 'No clear mix point in A' : `Can't beat-match (${m.why})`;
  tr.dj = { by, why: why || `${reason}: a ${tr.seconds} s stem handover. A's drums and bass leave before B's come in, then the vocals swap.` };
  return tr;
}

// How much the sound changes at bar b (2 bars before vs 2 bars after).
export function soundChange(T, b) {
  const x = T.bars, w = (i0, i1) => [x.energy, x.low, x.mid, x.high].map(a => mean(a, i0, i1));
  const p = w(b - 2, b), q = w(b, b + 2);
  return 1.5 * Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]) + Math.abs(p[2] - q[2]) + Math.abs(p[3] - q[3]);
}

// Which bar (0-3) the song's 4-bar phrases start on. Phrases begin where the arrangement changes,
// so it's the offset whose phrase starts line up with the biggest changes in sound. Songs with a
// pickup or a short intro bar are off by one to three bars from the beat grid's first bar.
const poCache = new WeakMap();
export function phraseOffset(T) {
  const hit = poCache.get(T);
  if (hit && hit.bars === T.bars) return hit.po;
  const n = T.bars?.energy?.length || 0;
  let best = 0, bs = -Infinity;
  for (let o = 0; o < 4; o++) {
    let sc = 0;
    for (let b = o + 4; b < n - 2; b += 4) sc += soundChange(T, b);
    if (sc > bs + 1e-9) { bs = sc; best = o; }
  }
  poCache.set(T, { bars: T.bars, po: best });
  return best;
}

// How well A mixes into B, 0..100: the best phrase option's score (a stem handover when they
// can't be beat-matched scores lower).
export function pairScore(A, B) {
  const ph = phraseCandidates(A, B, { max: 1 });
  if (ph.length) return { score: ph[0].score, c: ph[0] };
  const rc = researchCandidates(A, B, { max: 1 });
  const clamp = x => Math.round(Math.max(0, Math.min(100, x)));
  if (rc.length) return { score: clamp(rc[0].research ? rc[0].score - 5 : 40 + 5 * rc[0].score), c: rc[0] };
  return { score: 20, c: null };
}

// ---------- 32-bar phrases ----------
// Pop and dance music is built in 32-bar phrases (made of 8- and 16-bar halves). Which bar they
// start on is the 4-bar phrase offset plus whichever multiple of 4 makes the phrase starts line
// up with the biggest changes in sound (a new section), with the 16-bar halves counting a bit.
const p32Cache = new WeakMap();
export function phrase32(T) {
  const hit = p32Cache.get(T);
  if (hit && hit.bars === T.bars) return hit.o;
  const n = T.bars?.energy?.length || 0, po = phraseOffset(T);
  let best = po, bs = -Infinity;
  for (let o = po; o < po + 32; o += 4) {
    let sc = 0, c = 0;
    for (let b = o; b < n - 2; b += 16) { if (b >= 2) { sc += soundChange(T, b) * ((b - o) % 32 === 0 ? 1 : 0.5); c++; } }
    sc = c ? sc / c : 0;
    if (sc > bs + 1e-9) { bs = sc; best = o; }
  }
  best = best % 32;
  p32Cache.set(T, { bars: T.bars, o: best });
  return best;
}

// The AI DJ's mix points: A's window is the last bars of one of its 32-bar phrases, B comes in
// on beat 1 of its first phrase, so when A's phrase ends, B's second phrase begins. The window is
// 16 bars (32 when both sides are instrumental and B's intro is long). Each option is scored with
// the AI DJ Mixing System research factors (vocals, energy, key, tempo, where in the song).
export function phraseCandidates(A, B, { max = 6 } = {}) {
  const m = beatMatchable(A, B);
  if (!m.ok || !A.bars || !B.bars) return [];
  const SA = structure(A), SB = structure(B);
  const nA = A.bars.energy.length, nB = B.bars.energy.length;
  const oA = phrase32(A), oB = phrase32(B);
  const mA = musicBars(A), mB = musicBars(B);
  const lastExit = Math.min(nA, mA.last + 2);
  const dKey = camelotDistance(camelotOf(A), camelotOf(B)), ks = keyScore(dKey);
  const bpmGap = Math.abs(A.bpm - B.bpm);
  const bodyA = bodyEnergy(A), bodyB = bodyEnergy(B);
  // B's first phrase: the first phrase start (on its 16-bar grid) at or just before the music starts
  let j = oB % 16;
  while (j + 16 <= mB.first) j += 16;
  if (j > mB.first + 2) j = Math.max(0, j - 16);
  const barB = 240 / B.bpm;
  const firstB = Math.max(1, Math.round(8 / barB));
  const out = [];
  for (let k = oA + 32; k <= lastExit; k += 32) {
    for (const L of [16, 32]) {
      const s = k - L;
      if (s < 8 || j + L > nB || A.firstBeat + k * 240 / A.bpm > A.duration + 0.5) continue;
      const vocA = share(SA, s, k, x => x.vocal) > 0.3, vocB = share(SB, j, j + Math.min(L, firstB * 2), x => x.vocal) > 0.3;
      const notes = [`A's 32-bar phrase ends at bar ${k}`, `B's first phrase from bar ${j}`];
      let score = 50;
      if (vocA && vocB) { score -= 20; notes.push('vocals overlap'); } else if (!vocA && !vocB) { score += 15; notes.push('clean instrumental blend'); } else if (!vocA) score += 10;
      if (ks >= 1) score += 10; else if (ks < 0) { score -= 10; notes.push(`keys clash (${camelotOf(A)}→${camelotOf(B)})`); }
      if (bpmGap < 5) score += 5; else if (bpmGap > 20) score -= 5;
      const eA = mean(A.bars.energy, s, k), eB = mean(B.bars.energy, j, j + L);
      if (eA < 0.4 * bodyA) score -= 8;
      if (eB < 0.15 * bodyB) score -= 10;
      // a 32-bar window only when it stays clean all the way: both instrumental, B's intro long and calm
      if (L === 32) { if (vocA || vocB || share(SB, j, j + 32, x => x.label === 'drop') > 0.2) continue; score += 3; }
      // where DJs leave a song: well into it, in its second half (their 51-72%, up to the outro)
      const pos = k / nA;
      score += pos >= 0.55 && pos <= 0.9 ? 8 : -Math.min(15, 50 * (pos < 0.55 ? 0.55 - pos : pos - 0.9));
      // the phrase after k in A is a new part (a chorus ending into something else): better
      score += Math.min(6, 12 * soundChange(A, k));
      const nextB = SB.find(x => x.start >= j + L);
      const c = { s, k, j, L, dKey, vocA, vocB, building: false, type: 'phrase', notes, aSec: sectionAt(SA, s).label, bSec: sectionAt(SB, j).label, nextB: nextB?.label || null,
        rise: r2(mean(B.bars.energy, j + L, j + L + 8) - mean(A.bars.energy, s - 4, s)), score: Math.round(Math.max(0, Math.min(100, score))), research: true, phrase: true, loop: false };
      c.technique = cleanTechnique(c);
      out.push(c);
    }
  }
  out.sort((x, y) => y.score - x.score || y.L - x.L);
  return out.slice(0, max);
}

// Bars where a chorus ends (the loud part of the song, with its bass in), each moved onto the
// phrase boundary nearby where the sound changes most. That bar is beat 1 of the next phrase.
export function chorusEnds(T, S = structure(T), po = phraseOffset(T)) {
  if (!S.length) return [];
  const n = T.bars.energy.length;
  const maxE = Math.max(...S.map(x => x.e));
  const loud = x => x.label === 'drop' || (x.e >= 0.8 * maxE && x.bass);
  const out = new Set();
  S.forEach((x, i) => {
    const nx = S[i + 1];
    if (!nx || !loud(x) || (loud(nx) && nx.e >= x.e - 0.1)) return; // a chorus ends where something quieter follows
    let best = null, bd = -Infinity;
    for (let b = x.end - 6; b <= x.end + 6; b++) {
      if (b <= x.start || b > n || (b - po) % 4 !== 0) continue;
      const d = soundChange(T, b) - 0.01 * Math.abs(b - x.end);
      if (d > bd) { bd = d; best = b; }
    }
    if (best != null) out.add(best);
  });
  return [...out].sort((a, b) => a - b);
}

// ---------- cue points ----------
// Named cue points at the start of each part of a song: Intro, Verse, Chorus, Drop, Bridge,
// Instrumental, Outro. Parts come from structure(); each start is moved onto the phrase boundary
// nearby where the sound changes most, so the cue sits on beat 1 of the part's first phrase.
//   loud with bass: Chorus if it has vocals, Drop if not
//   mid energy:     Verse with vocals, Instrumental (a solo or riff) without
//   quiet:          Bridge between two choruses/drops, else Instrumental
//   first quiet part Intro, last quiet part Outro
// Vocals are judged from the mid band, so it is a good guess, not a transcription.
export const CUE_COLORS = { Intro: '#8a94a6', Verse: '#46d37a', Chorus: '#ff5d8f', Drop: '#ff3b5c', Bridge: '#b48cff', Instrumental: '#ffb22e', Outro: '#8a94a6' };
const cueCache = new WeakMap();
export function cuePoints(T) {
  const key = `${T.bpm}|${T.firstBeat}`, hit = cueCache.get(T);
  if (hit && hit.key === key && hit.bars === T.bars) return hit.out; // re-found after a grid fix
  const S = structure(T);
  if (!S.length) return [];
  const n = T.bars.energy.length, po = phraseOffset(T), bar = 240 / T.bpm;
  const maxE = Math.max(...S.map(x => x.e));
  // The chorus is the loudest part: within 10% of the loudest section, with its bass in. Parts a
  // notch quieter (a verse with drums) stay verses.
  const loud = x => x.e >= 0.9 * maxE && (x.bass || x.label === 'drop');
  const lastLoud = S.reduce((m, x, i) => (loud(x) ? i : m), -1), firstLoud = S.findIndex(loud);
  const named = S.map((x, i) => {
    let name;
    if (i === 0 && !loud(x)) name = 'Intro';
    else if (x.label === 'intro' && i < firstLoud) name = 'Intro';
    else if (i > lastLoud && lastLoud >= 0 && x.e < 0.85 * maxE) name = 'Outro'; // after the last chorus, quieter
    else if (x.label === 'outro') name = 'Outro';
    else if (loud(x)) name = x.vocal ? 'Chorus' : 'Drop';
    else if (x.label === 'break') name = S.slice(0, i).some(loud) && S.slice(i + 1).some(loud) ? 'Bridge' : 'Instrumental';
    else name = x.vocal ? 'Verse' : 'Instrumental';
    return { start: x.start, name };
  }); // same-named neighbours are merged after placing, so a real change inside them isn't lost
  const placed = named.map((x, i) => {
    let b = x.start, bd = Infinity;
    if (i > 0) { // onto the phrase boundary nearby with the biggest change in sound
      bd = -Infinity;
      for (let c = x.start - 6; c <= x.start + 6; c++) {
        if (c <= named[i - 1].start || c >= n || (c - po) % 4 !== 0) continue;
        const d = soundChange(T, c) - 0.01 * Math.abs(c - x.start);
        if (d > bd) { bd = d; b = c; }
      }
    }
    return { bar: b, change: bd, label: x.name };
  });
  // A part whose start shows no real change in sound is a split of the part before it: drop it.
  const out = [];
  for (const c of placed) {
    if (out.length && (c.change < 0.08 || c.bar <= out[out.length - 1].bar)) continue;
    if (out.length && out[out.length - 1].label === c.label) continue;
    out.push({ bar: c.bar, time: Math.max(0, T.firstBeat + c.bar * bar), label: c.label });
  }
  cueCache.set(T, { key, bars: T.bars, out });
  return out;
}

// ---------- song map: numbered sections with start and end cues ----------
// The parts from cuePoints(), numbered (Verse 1, Chorus 2, ...), each with its end, and each
// boundary pulled onto the song's 8-bar grid (from its 32-bar phrases) when a change in sound is
// nearly as strong there, since songs are written in 8-bar blocks. Re-found when the vocal bars
// from the AI vocal stem arrive. Markers: a start cue for every part, and an end cue for the
// intro and each chorus (where DJs mix in and out).
const SEC_ABBR = { Intro: 'Intro', Verse: 'Verse', Chorus: 'Chorus', Drop: 'Drop', Bridge: 'Bridge', Instrumental: 'Break', Outro: 'Outro' };
const mapCache = new WeakMap();
export function songMap(T) {
  if (!T?.bars?.energy?.length || !(T.bpm > 0)) return { sections: [], markers: [] };
  const key = `${T.bpm}|${T.firstBeat}|${T.vocalBars ? T.vocalBars.length + ':' + T.vocalBars[0] : ''}|${T.lyricMap ? T.lyricMap.source?.id + ':' + T.lyricMap.source?.offset : ''}`;
  const hit = mapCache.get(T);
  if (hit && hit.key === key && hit.bars === T.bars) return hit.out;
  const n = T.bars.energy.length, bar = 240 / T.bpm, o32 = phrase32(T);
  const cues = cuePoints(T);
  const snap = b => {
    if (b <= 0) return 0;
    const g = Math.round((b - o32) / 8) * 8 + o32;
    if (g === b || Math.abs(g - b) > 2 || g <= 0 || g >= n) return b;
    return soundChange(T, g) >= 0.75 * soundChange(T, b) ? g : b;
  };
  let starts;
  if (T.lyricMap?.sections?.length) {
    // sections from the synced lyrics (when each line is sung, which lines repeat), each start
    // moved onto the downbeat nearby where the band changes most (lyrics start on a pickup or
    // just after the bar line)
    const near = t => {
      const b0 = Math.round((t - T.firstBeat) / bar);
      let best = b0, bd = -Infinity;
      for (let b = b0 - 2; b <= b0 + 1; b++) {
        if (b < 0 || b >= n) continue;
        const d = soundChange(T, b) + ((b - o32) % 8 === 0 ? 0.04 : (b - o32) % 4 === 0 ? 0.02 : 0) - 0.015 * Math.abs(b - b0);
        if (d > bd) { bd = d; best = b; }
      }
      return Math.max(0, best);
    };
    starts = T.lyricMap.sections.map((x, i) => ({ label: x.type, bar: i === 0 ? 0 : near(x.start) }))
      .filter((x, i, a) => i === 0 || x.bar > a[i - 1].bar)
      .filter((x, i, a) => i === 0 || x.label !== a[i - 1].label);   // back-to-back parts of the same kind are one part
  } else starts = cues.map(c => ({ label: c.label, bar: snap(c.bar) }));
  if (starts.length && starts[0].bar > 0 && starts[0].label !== 'Intro') starts.unshift({ label: 'Intro', bar: 0 });
  const count = {};
  const sections = [];
  starts.forEach((c, i) => {
    const end = i + 1 < starts.length ? starts[i + 1].bar : n;
    if (end <= c.bar) return;
    const base = SEC_ABBR[c.label] || c.label;
    count[base] = (count[base] || 0) + 1;
    sections.push({ type: c.label, label: base, n: count[base], startBar: c.bar, endBar: end,
      start: Math.max(0, T.firstBeat + c.bar * bar), end: Math.min(T.duration, T.firstBeat + end * bar), color: CUE_COLORS[c.label] || '#ccc' });
  });
  // numbers only where a part comes back (Verse 1, Verse 2); a single Intro/Outro/Bridge stays plain
  for (const x of sections) if (count[x.label] > 1) x.name = `${x.label} ${x.n}`; else x.name = x.label;
  const markers = [];
  for (const x of sections) {
    markers.push({ time: x.start, bar: x.startBar, label: x.name, color: x.color, kind: 'start' });
    if (x.type === 'Intro' || x.type === 'Chorus' || x.type === 'Drop')
      markers.push({ time: x.end, bar: x.endBar, label: `${x.name} end`, color: x.color, kind: 'end' });
  }
  const out = { sections, markers };
  mapCache.set(T, { key, bars: T.bars, out });
  return out;
}

// Bar where B's first verse starts: the first vocal section after the opening one, snapped to the
// bar nearby where the sound changes most. Falls back to the end of the intro.
export function firstVerse(B, SB = structure(B), first = 0) {
  const i0 = SB.findIndex(x => x.end > first);
  if (i0 < 0) return null;
  if (SB[i0].vocal && SB[i0].label !== 'intro') return null; // starts straight on the verse: the intro entry covers it
  let v = SB.find((x, i) => i > i0 && x.vocal && x.label !== 'drop') || SB[i0 + 1];
  if (!v) return null;
  const b_ = B.bars;
  const win = (i0, i1) => [b_.energy, b_.low, b_.mid, b_.high].map(a => mean(a, i0, i1));
  const change = b => { const x = win(b - 2, b), y = win(b, b + 2); return 1.5 * Math.abs(x[0] - y[0]) + Math.abs(x[1] - y[1]) + Math.abs(x[2] - y[2]) + Math.abs(x[3] - y[3]); };
  let best = v.start, bd = 0.1; // move off the block edge only for a clear change in sound
  // Sections are found in 8-bar blocks, so the verse can start anywhere near the block edge.
  for (let b = Math.max(first + 1, v.start - 4); b <= Math.min(b_.energy.length - 2, v.start + 7, v.end - 1); b++) {
    const d = change(b);
    if (d > bd + 1e-9) { bd = d; best = b; }
  }
  return best;
}

// The technique a DJ would reach for in this situation.
export function ruleTechnique(c) {
  if (c.dKey >= 3) return 'stemKeySafe';
  if (c.notes.includes('vocals overlap')) return 'stemVocal';
  if (c.aSec === 'drop' && c.bSec === 'drop') return 'drop';
  if ((c.nextB === 'drop' || c.nextB === 'build') && c.rise > 0.2) return 'surge';
  if (c.rise > 0.12) return 'lift';
  if (c.rise < -0.2) return c.bSec === 'break' || c.bSec === 'intro' ? 'thaw' : 'bloom';
  if (c.aSec === 'outro' && c.bSec === 'intro' && c.L >= 16) return 'blend';
  return 'smooth';
}

// Radio edit exits: the end of A's first chorus (once a third of a minute in), or with no clear
// chorus, the phrase boundary nearest 45% of the way through.
function radioExits(A, ends, po, lastExit) {
  const barA = 240 / A.bpm, nA = A.bars.energy.length;
  const first = ends.filter(k => A.firstBeat + k * barA >= 30).sort((a, b) => a - b)[0];
  if (first != null) return [first];
  let k = Math.round((nA * 0.45 - po) / 4) * 4 + po;
  return [Math.max(po + 8, Math.min(lastExit, k))];
}

// A whole radio-edit transition for one pair: A leaves after its first chorus and echoes out
// unless the two blend cleanly. Kept as Auto, so it follows the songs if they're re-analysed.
export function radioTransition(A, B) {
  const cs = candidates(A, B, { max: 1, radio: true });
  let tr;
  if (cs.length) {
    const c = cs[0];
    const tech = c.dKey >= 3 ? 'stemKeySafe' : c.notes.includes('vocals overlap') ? 'stemVocal' : c.technique;
    tr = toTransition(A, B, c, tech, `Radio edit: leave after A's first chorus. ${ruleWhy(c, null)}`, 'rules');
  } else {
    tr = autoTransition(A, B);
    if (A.bars?.energy?.length && A.bpm > 0) {
      const nA = A.bars.energy.length;
      const [k] = radioExits(A, chorusEnds(A).filter(x => x >= nA * 0.2), phraseOffset(A), nA);
      tr.seconds = 3; // their echo-out is 3 s
      tr.aOut = Math.max(0, Math.min(A.duration - 3.1, A.firstBeat + k * 240 / A.bpm - 3));
    }
    tr.styles = { ...presetByKey('stemHandover').styles, loop: 'none' };
    tr.dj = { by: 'rules', why: "Radio edit: A echoes out after its first chorus and B starts." };
  }
  tr.auto = true;
  tr.radio = true;
  return tr;
}

// A Seam transition from a candidate and a technique.
export function toTransition(A, B, c, technique, why, by, style = null, chosen = null) {
  const ex = technique === 'mine' && style ? chosen || nearest(style, c, A.bars.energy.length, B.bars.energy.length, A, B) : null;
  markUsed(style, ex);
  const p = presetByKey(technique) || presetByKey('smooth');
  const L = ex || c.phrase ? c.L : c.dKey >= 3 || technique === 'drop' ? Math.min(c.L, technique === 'drop' ? 8 : 4) : c.L;
  const s = c.k - L;
  const dj = { by, why: String(why || '').slice(0, 200) };
  if (ex) dj.like = `${ex.a} → ${ex.b}`.slice(0, 120);
  return alignBeats(A, B, {
    v: 2, pv: PLACEMENT_V, auto: false, aOut: A.firstBeat + s * 240 / A.bpm, bIn: B.firstBeat + c.j * 240 / B.bpm, bars: L, tempoMatch: true,
    styles: ex ? { loop: 'none', ...ex.styles } : { ...p.styles, loop: c.loop ? 'l8' : 'none' },
    curves: ex?.curves ? structuredClone(ex.curves) : {}, dj,
  });
}

// A fade between songs that can't be beat-matched, placed the way you mix: A leaves as a chorus
// ends (the one nearest where you usually leave), and the fade ends just as B's first verse starts.
function placeFade(A, B, tr, secs, style, ex) {
  secs = Math.max(1, Math.min(30, secs || 4));
  tr.seconds = secs;
  const barA = 240 / A.bpm, barB = 240 / B.bpm;
  const nA = A.bars?.energy?.length || 0;
  const ends = nA ? chorusEnds(A).filter(k => k >= nA * 0.2 && A.firstBeat + k * barA <= A.duration - 0.5) : [];
  if (ends.length) {
    const want = ex?.exit ?? 1;
    const k = ends.reduce((b, x) => (Math.abs(x / nA - want) < Math.abs(b / nA - want) ? x : b), ends[0]);
    tr.aOut = Math.max(0, A.firstBeat + k * barA - secs);
  }
  tr.aOut = Math.min(tr.aOut, Math.max(0, A.duration - secs - 0.1));
  if (B.bars?.energy?.length) {
    const v = firstVerse(B, structure(B), musicBars(B).first);
    if (v != null) tr.bIn = Math.max(0, B.firstBeat + v * barB - secs);
  }
}

// Pairs that can't be beat-matched: a short fade, washed or echoed out.
function unmatched(A, B, technique = 'stemHandover', why, by = 'rules', style = null, chosen = null) {
  const tr = autoTransition(A, B); // short fade from the audible ends
  tr.auto = false;
  const ex = style ? chosen || pickExample(style, { matched: false, dKey: camelotDistance(camelotOf(A), camelotOf(B)), bpmGap: Math.abs(A.bpm - B.bpm) / A.bpm }) : null;
  markUsed(style, ex);
  if (ex) {
    placeFade(A, B, tr, ex.seconds || tr.seconds, style, ex);
    tr.styles = { ...ex.styles, loop: 'none' }; // your sound, as a fade
    if (ex.curves) tr.curves = structuredClone(ex.curves);
    tr.dj = { by, why: why || `Can't beat-match, so a fade like your ${short(ex.a)} → ${short(ex.b)} transition.`, like: `${ex.a} → ${ex.b}`.slice(0, 120) };
    return tr;
  }
  const p = presetByKey('stemHandover');
  tr.styles = { ...p.styles, loop: 'none' };
  tr.dj = { by, why: why || 'Tempos too far apart to beat-match, so a stem handover: A\'s drums and bass leave before B\'s arrive.' };
  return tr;
}

const short = n => n.split(' - ').pop().slice(0, 30);
function ruleWhy(c, ex) {
  if (c.phrase) return `${c.notes[0]}; ${c.notes[1]}: ${c.L} bars (score ${c.score}/100${c.notes.length > 2 ? '; ' + c.notes.slice(2).join(', ') : ''}). ${TECHNIQUES[c.technique].split(':')[0]}.`;
  if (c.research) return `${c.notes[0]}: ${c.L} bars into B's ${c.bSec} (score ${c.score}/100${c.notes.length > 1 ? '; ' + c.notes.slice(1).join(', ') : ''}). ${TECHNIQUES[c.technique].split(':')[0]}.`;
  const parts = [`Mix ${c.L} bars from A's ${c.aSec} into B's ${c.bSec}`];
  if (c.notes.length) parts.push(c.notes.join(', '));
  if (ex) return parts.join('; ') + `. Mixed like your ${short(ex.a)} → ${short(ex.b)} transition.`;
  return parts.join('; ') + `. ${TECHNIQUES[c.technique].split(':')[0]}.`;
}

// ---------- the whole playlist ----------
// pairs: [{A, B}]. Returns one transition per pair, with dj.by = 'ai' or 'rules'.
export function rulePlan(pairs, style = null, { radio = false } = {}) {
  style?.used?.clear(); // variety is counted per playlist
  return pairs.map(({ A, B }) => {
    const research = !style && !radio;
    let cs = research ? phraseCandidates(A, B, { max: 1 }) : candidates(A, B, { max: 1, style, radio });
    if (research && !cs.length) cs = researchCandidates(A, B, { max: 1 });
    if (!cs.length) return research ? researchFade(A, B) : unmatched(A, B, 'stemHandover', '', 'rules', style);
    const c = cs[0];
    const ex = c.technique === 'mine' && style ? nearest(style, c, A.bars.energy.length, B.bars.energy.length, A, B) : null;
    return toTransition(A, B, c, c.technique, ruleWhy(c, ex), 'rules', style, ex);
  });
}

function songCard(T) {
  return {
    name: T.name.slice(0, 60), bpm: r2(T.bpm), key: camelotOf(T) || '?', bars: T.bars?.energy?.length || 0,
    sections: structure(T).map(s => `${s.start}-${s.end} ${s.label} e${r2(s.e)}${s.bass ? ' bass' : ''}${s.vocal ? ' vocal' : ''}`),
  };
}

export function buildPrompt(pairs, cands, style = null, research = false) {
  const data = pairs.map(({ A, B }, i) => ({
    i, A: songCard(A), B: songCard(B),
    beatmatch: cands[i].length > 0,
    options: cands[i].map((c, n) => ({ n, A_window_bars: `${c.s}-${c.k}`, B_entry_bar: c.j, length: c.L, A_section: c.aSec, B_section: c.bSec, B_next: c.nextB, key_distance: c.dKey, energy_change: c.rise, ...(c.research ? { point: c.type, score_of_100: c.score, a_vocals: c.vocA, b_vocals: c.vocB } : { rule_score: c.score }), ...(style ? { unlike_user: c.like } : {}), notes: c.notes, rule_technique: c.technique })),
  }));
  if (research) return `You are a professional DJ planning every transition in a playlist, the way the AI DJ Mixing System research does it. Songs play in this order; each item joins song A into song B.
How you mix: the transition starts at a typed point in A (a breakdown starting, a build before a drop, the end of a verse, the end of a chorus; their DJs mixed 51-72% of the way into a song), B comes in there, and A is gone by the end of the overlap (a 2-16 bar phrase). Every option is already scored out of 100 by their rules (vocals ±20, energy ±15, keys ±10, tempo ±5, point type +3 to +10); higher is better, but you decide. Keep it clean: never two vocals or two basslines at once (use the stem moves), use the key-safe stem swap on a key clash (never echo or reverb), and shape the set's energy so it flows. Vary techniques where it still sounds clean.
Each song lists sections as "startBar-endBar label energy(0-1) [bass] [vocal]".
Techniques (use these exact keys):
${Object.entries(TECHNIQUES).map(([k, v]) => `- ${k}: ${v}`).join('\n')}
Never use echo or reverb exits. For pairs with beatmatch false there are no options: use the technique "stemSwap" (Seam makes it a stem handover over their dynamic overlap: drums and bass leave before B's arrive, then the vocals swap).

Data:
${JSON.stringify(data)}

Reply with only a JSON array, one object per pair in order: {"i": pair index, "option": option n (or null when beatmatch is false), "technique": key, "why": one short sentence a DJ would say, max 20 words}.`;
  return `You are a professional club DJ planning every transition in a playlist. Songs play in this order; each item joins song A into song B.
How you mix (phrase mixing): A leaves at the end of a chorus, on beat 1 of the next 16- or 32-beat phrase, and stops there; the overlap is exactly one phrase (16 or 32 beats), so it starts on beat 1 of a phrase too (every option already does this); B comes in at its intro, or so the mix ends just as B's first verse starts (every option already does one of these; never bring B in on its chorus or drop); pick the pair where the two overlapping windows sound most alike and energy carries smoothly across the join; never stack two vocals; swap bass rather than doubling it; on key clashes use the key-safe stem swap (never echo or reverb); shape the set's energy so it flows, and vary techniques so the mix doesn't repeat the same move every time.
Each song lists sections as "startBar-endBar label energy(0-1) [bass] [vocal]" ("drop" means the chorus or drop: the loudest part, with bass). Each pair lists candidate mix points already found on phrase boundaries (A_window_bars ends where A stops) (lower rule_score = better by simple rules, but you decide).
${style ? `
MOST IMPORTANT: the user mixed these transitions by hand. Mix every pair the way they would, using the technique "mine" with one of their transitions as "example" (its number). Pick, for each pair, the example made for the most similar situation: beat-matched or not, energy going up or down across the join, key distance, the sections A leaves and B enters. Use DIFFERENT examples across the playlist where they fit, so the set doesn't repeat one move; their favourite is a good default when it fits. Options with a lower unlike_user mix closer to where they mix.
The user's transitions:
${describeStyle(style)}
` : ''}Techniques (use these exact keys):
${Object.entries(techniquesFor(style)).map(([k, v]) => `- ${k}: ${v}`).join('\n')}
For pairs with beatmatch false there are no options: ${style ? 'use the technique "mine"' : 'use the technique "stemSwap" (a stem handover)'}.

Data:
${JSON.stringify(data)}

Reply with only a JSON array, one object per pair in order: {"i": pair index, "option": option n (or null when beatmatch is false), "technique": key,${style ? ' "example": number of the user\'s transition to copy,' : ''} "why": one short sentence a DJ would say, max 20 words}.`;
}

// Ask Claude to choose. Falls back to the rules for any pair it gets wrong or if it isn't there.
export async function planMix(pairs, { sample = null, signal, onStatus = () => {}, style = null, radio = false } = {}) {
  const research = !style && !radio;
  const cands = pairs.map(({ A, B }) => (research ? (phraseCandidates(A, B).length ? phraseCandidates(A, B) : researchCandidates(A, B)) : candidates(A, B, { style, radio })));
  const rules = rulePlan(pairs, style, { radio });
  if (!sample || !pairs.length) return { plan: rules, by: 'rules', note: sample ? '' : 'no-ai' };
  onStatus('thinking');
  let reply;
  try {
    reply = await sample.json(buildPrompt(pairs, cands, style, research), { signal, modelTier: 'default' });
  } catch (e) {
    return { plan: rules, by: 'rules', note: e?.code || 'error', error: e };
  }
  const plan = rules.slice();
  let used = 0;
  style?.used?.clear();
  const exampleOf = r => style && Number.isInteger(Number(r.example)) ? style.examples.find(e => e.n === Number(r.example)) || null : null;
  if (Array.isArray(reply)) for (const r of reply) {
    const i = Number(r?.i);
    if (!Number.isInteger(i) || i < 0 || i >= pairs.length) continue;
    const tech = String(r.technique || '');
    if (!techniquesFor(style)[tech]) continue;
    const { A, B } = pairs[i];
    const cs = cands[i];
    if (!cs.length) {
      if (style && tech !== 'mine') continue;
      plan[i] = research ? researchFade(A, B, 'ai', r.why) : unmatched(A, B, tech, r.why, 'ai', style, exampleOf(r)); used++;
      continue;
    }
    const c = cs[Number(r.option)];
    if (!c) continue;
    plan[i] = toTransition(A, B, c, tech, r.why, 'ai', style, exampleOf(r)); used++;
  }
  return { plan, by: used ? 'ai' : 'rules', used, note: used ? '' : 'bad-reply' };
}

export const techniqueLabel = k => k === 'mine' ? 'Your style' : PRESETS.find(p => p.key === k)?.label || k;
