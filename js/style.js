// Your mixing style, learned from the transitions you made by hand. Every saved transition that
// isn't Auto and wasn't left as the AI DJ planned it is an example. From each one we keep where in
// A you left (share of the song, which section, on a section change or not), where in B you came
// in, how long you mixed and the ingredients you used. The DJ then prefers mix points like yours
// and mixes them the way you did, and Claude sees your examples when it plans.
import { structure, sectionAt } from './dj.js';
import { camelotOf, camelotDistance } from './auto.js';

const r2 = x => Math.round(x * 100) / 100;
const KEY = 'seam.style.v1';
const PIN = 'seam.style.pin'; // your favourite transition: used more often where it fits
const MAX = 40;

// Is this transition one the user made (or edited) by hand?
export const isMine = tr => !!tr && tr.auto === false && !tr.dj && (tr.bars != null || tr.seconds > 0) && !!tr.styles;

// One example from a hand-made transition between tracks A and B.
export function exampleOf(A, B, tr, key = '') {
  if (!isMine(tr) || !A?.bars?.energy?.length || !B?.bars?.energy?.length) return null;
  const nA = A.bars.energy.length, nB = B.bars.energy.length;
  // A fade measured in seconds (songs without a beat grid) is counted in A's bars too.
  const L = tr.bars ?? tr.seconds * A.bpm / 240, k = Math.round((tr.aOut - A.firstBeat) * A.bpm / 240 + L);
  const j = Math.max(0, Math.round((tr.bIn - B.firstBeat) * B.bpm / 240));
  if (k <= 0 || k > nA + 1 || j >= nB) return null;
  const SA = structure(A), SB = structure(B);
  const sec = sectionAt(SA, Math.max(0, k - 1)), next = SA.find(x => x.start >= k);
  const avg = (a, i0, i1) => { let s = 0, c = 0; for (let i = Math.max(0, i0); i < Math.min(a.length, i1); i++) { s += a[i]; c++; } return c ? s / c : 0; };
  const Lb = Math.max(1, Math.round(L));
  return {
    key, a: A.name.slice(0, 60), b: B.name.slice(0, 60),
    exit: r2(k / nA), entry: r2(j / nB), bars: tr.bars ?? null, seconds: tr.bars == null ? tr.seconds : null, aBar: k, bBar: j,
    aSec: sec?.label || '?', bSec: sectionAt(SB, j)?.label || '?',
    onEdge: SA.some(x => x.start === k) || (next && next.start - k <= 1) || false,
    dKey: camelotDistance(camelotOf(A), camelotOf(B)),
    // The situation it was made for, so the DJ can pick the right one of yours for each pair.
    matched: tr.bars != null, bpmGap: r2(Math.abs(A.bpm - B.bpm) / A.bpm),
    rise: r2(avg(B.bars.energy, j + Lb, j + Lb + 8) - avg(A.bars.energy, k - Lb - 4, k - Lb)),
    styles: { ...tr.styles }, curves: tr.curves && Object.keys(tr.curves).length ? structuredClone(tr.curves) : null,
  };
}

// Examples from every mix, merged with the ones remembered from before (so deleting a mix or
// letting the DJ replace a transition doesn't forget what you showed it).
export function collectExamples(mixes, tracks, remembered = load()) {
  const byKey = new Map(remembered.map(e => [e.key, e]));
  for (const m of mixes) for (const [k, tr] of Object.entries(m.trans || {})) {
    const [a, b] = k.split('>');
    const e = exampleOf(tracks.get(a), tracks.get(b), tr, `${m.id}|${k}`);
    if (e) { byKey.delete(e.key); byKey.set(e.key, e); } // newest last
  }
  return [...byKey.values()].slice(-MAX);
}

export function load() {
  try { const v = JSON.parse(localStorage.getItem(KEY) || '[]'); return Array.isArray(v) ? v : []; } catch (e) { return []; }
}
export function save(examples) {
  try { localStorage.setItem(KEY, JSON.stringify(examples.slice(-MAX))); } catch (e) { /* private mode */ }
}
export function forget() { try { localStorage.removeItem(KEY); localStorage.removeItem(PIN); } catch (e) { /* private mode */ } }

const mode = a => {
  const c = new Map();
  for (const x of a) c.set(x, (c.get(x) || 0) + 1);
  return [...c.entries()].sort((x, y) => y[1] - x[1])[0]?.[0];
};

export const loadPin = () => { try { return JSON.parse(localStorage.getItem(PIN) || 'null'); } catch (e) { return null; } };
export function pin(example) { try { localStorage.setItem(PIN, JSON.stringify({ ...example, key: 'pin' })); } catch (e) { /* private mode */ } }

// A style profile, or null with no examples. Your favourite is one of the examples, marked.
export function learnStyle(examples, pinned = loadPin()) {
  const same = (e, p) => p && e.a === p.a && e.b === p.b;
  examples = (examples || []).map(e => ({ ...e, fav: same(e, pinned) }));
  if (pinned && !examples.some(e => e.fav)) examples.push({ ...pinned, fav: true });
  examples.forEach((e, n) => { e.n = n; });
  if (!examples.length) return null;
  const withBars = examples.filter(e => e.bars != null);
  const bars = mode(withBars.map(e => e.bars)) ?? 4;
  return {
    n: examples.length, examples, bars, used: new Map(),
    barsSet: withBars.length ? [...new Set(withBars.map(e => e.bars))] : [4],
    exitMin: Math.min(...examples.map(e => e.exit)), exitMax: Math.max(...examples.map(e => e.exit)),
    entryMax: Math.max(...examples.map(e => e.entry)),
    onEdge: examples.filter(e => e.onEdge).length / examples.length,
  };
}

// How unlike your examples a candidate mix point is (0 = just like one of them).
export function styleCost(style, c, nA, nB) {
  if (!style) return 0;
  const exit = c.k / nA, entry = c.j / nB;
  let best = Infinity;
  for (const e of style.examples) {
    let d = 2.0 * Math.abs(exit - e.exit) + 1.5 * Math.abs(entry - e.entry);
    if (e.aSec !== c.aSecEnd) d += 0.15;
    if (e.bSec !== c.bSec) d += 0.1;
    best = Math.min(best, d);
  }
  if (!style.barsSet.includes(c.L)) best += 0.25;
  return best;
}

// Which of your transitions fits this pair best. ctx describes the pair: matched (beat-matched or a
// fade), rise (energy change across the join), dKey, bpmGap, and where it mixes (exit, entry, aSec,
// bSec, L) when known. Your favourite gets a small edge, and transitions already used in this
// playlist get a growing penalty so the set doesn't repeat one move.
export function fit(e, ctx) {
  let d = 0;
  if (ctx.matched != null && (e.matched ?? e.bars != null) !== ctx.matched) d += 0.5;
  if (ctx.rise != null && e.rise != null) d += 1.2 * Math.abs(ctx.rise - e.rise);
  if (ctx.dKey != null) d += 0.12 * Math.abs((e.dKey ?? 0) - ctx.dKey);
  if (ctx.bpmGap != null && e.bpmGap != null) d += 2 * Math.abs(ctx.bpmGap - e.bpmGap);
  if (ctx.exit != null) d += 0.6 * Math.abs(ctx.exit - e.exit);
  if (ctx.entry != null) d += 0.4 * Math.abs(ctx.entry - e.entry);
  if (ctx.aSec && e.aSec !== ctx.aSec) d += 0.2;
  if (ctx.bSec && e.bSec !== ctx.bSec) d += 0.15;
  if (ctx.L != null && e.bars != null && e.bars !== ctx.L) d += 0.1;
  return d;
}
export function pickExample(style, ctx) {
  let best = null, bd = Infinity;
  for (const e of style.examples) {
    const d = fit(e, ctx) - (e.fav ? 0.15 : 0) + 0.35 * (style.used?.get(e.key) || 0);
    if (d < bd) { bd = d; best = e; }
  }
  return best;
}
export function markUsed(style, e) { if (style?.used && e) style.used.set(e.key, (style.used.get(e.key) || 0) + 1); }
export function nearest(style, c, nA, nB, A, B) {
  return pickExample(style, { matched: true, rise: c.rise, dKey: c.dKey, bpmGap: A && B ? Math.abs(A.bpm - B.bpm) / A.bpm : null, exit: c.k / nA, entry: c.j / nB, aSec: c.aSecEnd, bSec: c.bSec, L: c.L });
}

const INGR = { volume: 'volume', eq: 'EQ', filter: 'filter', effect: 'effect', stems: 'stems', loop: 'loop' };
// Your examples, written for Claude.
export function describeStyle(style) {
  if (!style) return '';
  return style.examples.slice(-16).map(e => {
    const ing = Object.entries(e.styles).filter(([k, v]) => INGR[k] && v && v !== 'none').map(([k, v]) => `${INGR[k]} ${v}`).join(', ') || 'plain cut';
    return `[${e.n}]${e.fav ? ' (favourite)' : ''} "${e.a}" → "${e.b}": ${e.bars != null ? `${e.bars} bars` : `${e.seconds} s fade`}; A leaves at bar ${e.aBar} (${Math.round(e.exit * 100)}% in, end of its ${e.aSec}${e.onEdge ? ', on a section change' : ''}); B comes in at bar ${e.bBar} (${Math.round(e.entry * 100)}% in, its ${e.bSec}); energy change ${e.rise ?? '?'}, key distance ${e.dKey}, ${e.matched === false ? 'not beat-matched' : 'beat-matched'}; ${ing}${e.curves ? '; hand-drawn curves' : ''}`;
  }).join('\n');
}
