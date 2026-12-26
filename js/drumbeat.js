// The beat of a song whose whole mix hides it, from its separated drums (AI stems). Beat sync and
// beat-matched mixes need it. Runs in drumbeat-worker.js; no DOM.
import { GRID_OK } from './analysis.js';
import { findBeat } from './beat.js';

// x: { drums, bass, other }, or the whole { song }, as mono samples at sr. Null if there is no steady beat.
// The bar is found in the bass and the chords: hand drums and claps say little about where it starts.
export function drumBeat(x, sr) {
  const g = x.song ? findBeat(x.song, sr) : findBeat(x.drums, sr, Float32Array.from(x.bass, (v, i) => v + (x.other[i] || 0)));
  return g.conf >= GRID_OK ? { ...g, firstBeat: Math.round(g.firstBeat * 1000) / 1000 } : null;
}
