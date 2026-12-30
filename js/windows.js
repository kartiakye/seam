// Several windows between the same songs, and jumps inside one. A playlist can hold a song more than
// once: A, B, A, B goes from A to B, back to A and into B again, and A, A, B jumps from one part of A to
// another first. Each step is a transition like any other, kept under 'A>B', and 'A>B#2' the next time
// the same two meet.
import { posAt, gridOk, transitionTiming, rhoOf } from './timeline.js';
import { DEFAULT_STYLES } from './curves.js';

export const pairKey = (a, b) => `${a}>${b}`;
// The two songs of a key.
export const endsOf = k => k.replace(/#\d+$/, '').split('>');
// The key of every transition of a playlist, in order.
export function keysOf(ids) {
  const n = new Map();
  return ids.slice(1).map((b, i) => {
    const k = pairKey(ids[i], b), c = (n.get(k) || 0) + 1;
    n.set(k, c);
    return c > 1 ? `${k}#${c}` : k;
  });
}
// Changes the order of mix.trackIds by editing a list of { id, tr }, tr being the way out of that song.
// Each transition stays with its song for as long as the same song follows it.
export function changeList(mix, edit) {
  const ids = mix.trackIds, keys = keysOf(ids), list = ids.map((id, i) => ({ id, next: ids[i + 1], tr: mix.trans[keys[i]] }));
  edit(list);
  mix.trackIds = list.map(x => x.id);
  const now = keysOf(mix.trackIds);
  for (const k of Object.keys(mix.trans)) if (k.includes('#')) delete mix.trans[k];
  list.forEach((x, i) => { if (x.tr && i < now.length && list[i + 1].id === x.next) mix.trans[now[i]] = x.tr; });
}

const beatOf = T => 60 / T.bpm;
// The bar line of T nearest to p.
const onBar = (T, p) => { const bar = 4 * beatOf(T); return gridOk(T) ? T.firstBeat + Math.round((p - T.firstBeat) / bar) * bar : p; };
const make = (aOut, bIn, bars, styles) => ({ v: 2, pv: 2, auto: false, aOut, bIn, bars, tempoMatch: true, styles: { ...DEFAULT_STYLES, cut: 'none', reverb: 'none', ...styles }, curves: {} });
const PLAY = 8, LEN = 4;   // bars a song plays between two windows, and how long a new window is

// After tr (A into B): back to A where it was left, and into B again where that was left. Gives the two
// transitions, or { why }. ends: where B starts mixing out again, if it does.
export function thereAndBack(A, B, tr, sync = false) {
  const t = transitionTiming(A, B, tr, rhoOf(A), sync), len = T => LEN * 4 * beatOf(T), stay = T => PLAY * 4 * beatOf(T);
  const place = (T, p) => {                         // p, or earlier if the song is nearly over
    const last = T.duration - stay(T) - 2 * len(T) - 1;
    return last < 0 ? null : Math.max(0, onBar(T, Math.min(p, last)));
  };
  const b1 = place(B, tr.bIn + t.D * t.r), a1 = place(A, tr.aOut + t.D * rhoOf(A));
  if (b1 == null || a1 == null) return { why: `${(b1 == null ? B : A).name} is too short for another window` };
  // Plain cuts: each song lands, as its window ends, on the bar where it was left.
  const bOut = onBar(B, b1 + stay(B)), aOut = onBar(A, a1 + stay(A));
  return { back: make(bOut, a1 - len(A), LEN), again: make(aOut, onBar(B, bOut + len(B)) - len(B), LEN) };
}
// A cut on the beat from one part of T to another. It lasts one beat, and lands on `to` as that beat ends.
export function jump(T, from, to) {
  if (!gridOk(T)) { const at = p => Math.max(1, Math.min(T.duration - 2, p)) - 0.5; return { ...make(at(from), at(to), null, {}), seconds: 0.5 }; }   // no beat to cut on
  const beat = beatOf(T), lo = beat, hi = T.duration - 2 * beat, at = p => Math.max(lo, Math.min(hi, onBar(T, p)));
  return make(at(from) - beat, at(to) - beat, 0.25);
}
// Where window i of a playlist can be taken out: [first song to remove, how many], or null if its songs
// meet only once.
export function removable(ids, i) {
  if (ids[i] === ids[i + 1]) return [i, 1];
  if (i > 0 && ids[i - 1] === ids[i + 1]) return [i, 2];
  if (ids[i + 2] === ids[i]) return [i, 2];
  return null;
}

// Where each window sits in song `id`, from the voices of the whole mix: { i, side, s, e }, i being the
// transition it belongs to.
export function windowsIn(voices, id) {
  const out = [];
  voices.filter(v => !v.layer).forEach((v, i) => {
    if (v.track.id !== id) return;
    if (v.in) out.push({ i: i - 1, side: 'b', s: v.p0, e: posAt(v, v.in.start + v.in.dur) });
    if (v.out) out.push({ i, side: 'a', s: posAt(v, v.out.start), e: posAt(v, v.out.start + v.out.dur) });
  });
  return out;
}
// The parts of song `id` that this mix leaves out, as [from, to].
export function silentIn(voices, T) {
  const on = voices.filter(v => !v.layer && v.track.id === T.id).map(v => [v.p0, posAt(v, v.end)]).sort((a, b) => a[0] - b[0]), off = [];
  let p = 0;
  for (const [a, b] of on) { if (a > p) off.push([p, a]); p = Math.max(p, b); }
  off.push([p, T.duration]);
  return off;
}
