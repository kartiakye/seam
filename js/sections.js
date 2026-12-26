// The parts of a song (intro, verse, chorus, drop...), for the flags on the waveforms.
const mean = (a, i0, i1) => { let s = 0, c = 0; for (let i = Math.max(0, i0); i < Math.min(a.length, i1); i++) { s += a[i]; c++; } return c ? s / c : 0; };
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };

// Splits a song into sections at 8-bar phrase boundaries where its sound changes, and labels them.
const structCache = new WeakMap();
export function structure(T) {
  const hit = structCache.get(T);
  if (hit && hit.bars === T.bars) return hit.secs;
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
    secs.push({ start: s, end: e, ...v, rising: mean(b.energy, s + half, e) - mean(b.energy, s, s + half) > 0.08, bass: v.lo >= loMed * 0.9 && v.e > 0.35, vocal: v.mi - miMed > 0.06 });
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
  structCache.set(T, { bars: T.bars, secs });
  return secs;
}

// How much the sound changes at bar b (2 bars before vs 2 bars after).
function soundChange(T, b) {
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
