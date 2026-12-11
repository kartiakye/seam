// Build a set from plain English, the way the AI DJ Mixing System
// (github.com/kckDeepak/AI-DJ-Mixing-System, MIT) takes "start with love me jeje, then sensational,
// work me out, and finally outside". That project asks GPT-4o; Seam matches the words against your
// library itself, so it works anywhere, with no key and nothing sent off the device.
//
// Also: an energy arc for the order (warm up, peak in the middle, wind down), from the same project.

// "start with A, then B and finally C" -> ["A", "B", "C"]
// "A x B", "A vs B", "A into B": two songs to mix together
const PAIR = /\s+(?:x|vs\.?|versus|into|mixed with|mix with)\s+/i;
export function pairMode(text) {
  const t = String(text || '');
  if (!PAIR.test(t)) return null;
  const parts = splitRequest(t);
  if (parts.length !== 2) return null;
  return { fixed: /\s+into\s+/i.test(t) };     // "into" keeps the order; x/vs lets Seam pick it
}

export function splitRequest(text) {
  return String(text || '')
    .replace(/→|->|=>/g, ',')
    .replace(new RegExp(PAIR.source, 'gi'), ',')
    .split(/[\n,;]+|\b(?:and then|followed by|after that|then|next|and finally|finally|and end with|end with|close with)\b/i)
    .map(s => s.replace(/^\s*(?:and\s+)?(?:start(?:ing)? with|open(?:ing)? with|begin(?:ning)? with|kick off with|play|put on|add|followed by|then|and|finally|last(?:ly)?|end(?:ing)? with|close with|the song|the track)\s+/i, '')
      .replace(/^\s*(?:and\s+)?(?:start(?:ing)? with|open(?:ing)? with|play)\s+/i, '')
      .replace(/[.!?"'“”‘’]+/g, ' ').trim())
    .filter(s => s.replace(/\W/g, '').length >= 2);
}

const NOISE = new Set(['official', 'video', 'audio', 'lyrics', 'lyric', 'music', 'song', 'full', 'hd', '4k', 'hq', 'visualizer', 'version', 'ft', 'feat', 'featuring', 'the', 'a', 'an', 'by', 'and', 'of', 'mp3', 'm4a', 'wav', 'flac', 'remastered', 'clip', 'movie', 'with', 'x']);
export function words(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/\[[^\]]*\]|\([^)]*(?:official|lyrics?|video|audio)[^)]*\)/g, ' ')
    .replace(/\b([a-z])\.(?=[a-z]\b)/g, '$1')          // D.K. -> dk
    .replace(/[^a-z0-9]+/g, ' ').split(' ').filter(w => w && !NOISE.has(w));
}

function near(a, b) {
  if (a === b) return 1;
  if (b.startsWith(a) && a.length >= 3) return 0.9;
  if (a.length >= 4 && b.length >= 4) {      // one typo
    if (Math.abs(a.length - b.length) > 1) return 0;
    let i = 0, j = 0, e = 0;
    while (i < a.length && j < b.length) {
      if (a[i] === b[j]) { i++; j++; continue; }
      if (++e > 1) return 0;
      if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; }
    }
    return 0.8;
  }
  return 0;
}

// How well a phrase names a song: 0..1. Most of the phrase's words have to be in the title.
export function matchScore(phrase, name) {
  const p = words(phrase), t = words(name);
  if (!p.length || !t.length) return 0;
  let got = 0;
  for (const w of p) got += Math.max(0, ...t.map(x => near(w, x)));
  const cover = got / p.length;                     // the phrase is in the title
  const spec = Math.min(1, got / Math.min(t.length, 4)); // and says enough of it
  return cover * (0.8 + 0.2 * spec);
}

// Each phrase -> the best song in the library (each song used once), or no match.
export function matchSet(text, tracks, min = 0.6) {
  const used = new Set();
  return splitRequest(text).map(q => {
    let best = null, bs = 0;
    for (const T of tracks) {
      if (used.has(T.id)) continue;
      const s = matchScore(q, T.name);
      if (s > bs) { bs = s; best = T; }
    }
    if (best && bs >= min) { used.add(best.id); return { q, T: best, score: bs }; }
    return { q, T: null, score: bs };
  });
}

// A song's overall energy, comparable between songs: tempo, loudness and how busy it is.
export function songEnergy(T) {
  const b = T.bars || {};
  const mean = a => (a?.length ? a.reduce((x, y) => x + y, 0) / a.length : 0.5);
  const bpm = T.bpm > 0 ? T.bpm : 110;
  const tempo = Math.max(0, Math.min(1, (bpm - 75) / 75));          // 75..150 BPM
  const loud = T.lufs != null ? Math.max(0, Math.min(1, (T.lufs + 20) / 14)) : 0.6; // -20..-6 LUFS
  return 0.45 * tempo + 0.3 * loud + 0.25 * mean(b.density);
}

// Order for an energy arc: start moderate, build to the most energetic songs in the middle,
// wind down at the end.
export function energyArc(tracks) {
  if (tracks.length <= 3) return tracks.slice();
  const sorted = tracks.slice().sort((a, b) => songEnergy(a) - songEnergy(b));
  const n = sorted.length, up = [], down = [];
  // highest in the middle: alternate the climb and the wind-down from the top
  for (let i = n - 1; i >= 0; i--) ((n - 1 - i) % 2 === 0 ? up : down).push(sorted[i]);
  return [...up.reverse(), ...down];
}
