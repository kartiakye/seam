// Wordplay transitions: the kind that go viral as "unexpected" DJ transitions. Song A sings a
// line that ends on a word (or two), and song B starts one of its own lines with the same word,
// so the DJ cuts from A to B right on that word and the sentence carries on in the new song.
//
// Seam finds them in the synced lyrics from LRCLIB. It never keeps the words: each line only has
// short hashes of its first and last one or two words, so matching works on hashes.
// Where in the line a word is sung is estimated from the line's length and its word count, then
// nudged onto the nearest beat; you can fine-tune the cut in the editor.
import { beatMatchable, rhoOf } from './timeline.js';
import { songMap } from './dj.js';

const lyricLines = T => (T?.lyricMap?.lines || []).filter(l => l.t >= 0 && l.t < (T.duration || Infinity));

// When the last word of line i is sung (start of the word), in seconds of the song.
function lastWordAt(lines, i, dur) {
  const l = lines[i], next = lines.slice(i + 1).find(x => x.t > l.t + 0.2);
  const n = l.wp.n;
  // how long the line is sung: up to the next line, but not much longer than its words need
  const span = Math.max(0.6, Math.min((next ? next.t : dur) - l.t - 0.15, 0.42 * n + 0.9));
  return l.t + span * (n - 1) / n;
}

// Every wordplay between A and B, best first.
export function wordplayPoints(A, B, { max = 8 } = {}) {
  const LA = lyricLines(A), LB = lyricLines(B);
  if (!LA.some(l => l.wp) || !LB.some(l => l.wp)) return [];
  const secA = songMap(A).sections, secB = songMap(B).sections;
  const partAt = (secs, t) => secs.find(s => t >= s.start && t < s.end)?.type || '';
  const out = [];
  LA.forEach((la, i) => {
    const a = la.wp;
    if (!a || la.t < A.duration * 0.3 || la.t > A.duration - 8) return;   // leave once A has played a while
    LB.forEach(lb => {
      const b = lb.wp;
      if (!b || lb.t > B.duration * 0.6) return;                          // come into B's early part
      let words = 0;
      if (a.l2 && a.l2 === b.f2) words = 2;
      else if (a.l1 === b.f1 && !a.ls && a.ll >= 3) words = 1;
      if (!words) return;
      const cutA = lastWordAt(LA, i, A.duration) - (words === 2 ? 0.45 : 0);  // two words start a word earlier
      const pa = partAt(secA, la.t), pb = partAt(secB, lb.t);
      let score = words === 2 ? 60 : 40;
      score += Math.min(10, a.ll + (words === 2 ? 4 : 0));        // longer words are easier to hear
      if (pa === 'Chorus') score += 12;                            // the crowd knows the chorus line
      if (pb === 'Chorus') score += 10; else if (pb === 'Verse') score += 6;
      if (la.key && LA.filter(x => x.key === la.key).length > 1) score += 4; // a hook line
      score -= Math.abs(la.t / A.duration - 0.65) * 20;            // around two thirds into A
      score -= (lb.t / B.duration) * 10;                           // early in B
      out.push({ cutA, cutB: lb.t, words, partA: pa, partB: pb, score: Math.round(score) });
    });
  });
  // one per B line and per A moment
  out.sort((x, y) => y.score - x.score);
  const seen = new Set(), res = [];
  for (const c of out) {
    const k = `${Math.round(c.cutA)}|${Math.round(c.cutB)}`;
    if (seen.has(k)) continue;
    seen.add(k); res.push(c);
    if (res.length >= max) break;
  }
  return res;
}

// Snap a time onto the nearest beat of a song's grid (within a third of a beat), else leave it.
function snapBeat(T, t) {
  if (!(T.bpm > 0)) return t;
  const beat = 60 / T.bpm, k = Math.round((t - T.firstBeat) / beat), s = T.firstBeat + k * beat;
  return Math.abs(s - t) < beat / 3 ? s : t;
}

// The transition for one wordplay: a hard cut in the middle of a one-bar window (beat-matched)
// or a 0.4 s window (when the tempos are too far apart), so B lands on the shared word.
export function wordplayTransition(A, B, c, n = 0, total = 1) {
  const m = beatMatchable(A, B);
  const why = `Wordplay: A's ${c.partA || 'line'} ends on ${c.words === 2 ? 'two words' : 'a word'} that B's ${c.partB || 'line'} starts with, so it cuts right there.${total > 1 ? ` (${n + 1} of ${total}; press Wordplay again for the next.)` : ''}`;
  const tr = { v: 2, auto: false, tempoMatch: true, styles: { volume: 'centerCut', eq: 'none', filter: 'none', effect: 'none', loop: 'none', stems: 'none' }, curves: {}, dj: { by: 'wordplay', why: why.slice(0, 200) }, wordplay: { cutA: c.cutA, cutB: c.cutB, words: c.words } };
  const cutA = snapBeat(A, c.cutA);
  if (m.ok) {
    const rA = rhoOf(A), beat = 60 / (A.bpm * rA), D = 4 * beat;
    const r = m.r;
    tr.bars = 1;
    tr.aOut = Math.max(0, cutA - (D / 2) * rA);         // A's position when the window starts
    tr.bIn = Math.max(0, c.cutB - (D / 2) * r);         // so B reaches the word at the cut
  } else {
    tr.bars = null; tr.seconds = 0.4;
    tr.aOut = Math.max(0, cutA - 0.2);
    tr.bIn = Math.max(0, c.cutB - 0.2 * rhoOf(B));
  }
  return tr;
}
