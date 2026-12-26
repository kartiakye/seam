// The song catalogue: a few thousand songs from the song recommender, each with BPM, key, energy,
// mood and a sound fingerprint (dot product of two = how alike they sound). Seam uses it to suggest
// what to play next and to tell how well two songs in the playlist go together. Songs that are
// not in it are matched by what Seam heard in their audio (ear.js).
// catalogue/catalogue.json is written by the recommender after every run. Without it Seam works
// as before.
import { camelotDistance, camelotOf } from './auto.js';
import { pickRate, gridOk, MAX_STRETCH } from './timeline.js';
import { GRID_OK } from './analysis.js';

const VERSIONS = /\b(remix|live|cover|karaoke|instrumental|acoustic|sped up|slowed|nightcore|mashup|demo|edit)\b/g;
// Song and file names boiled down to comparable words.
export const norm = s => String(s).normalize('NFKD').replace(/[̀-ͯ]/g, '').normalize('NFKC').toLowerCase()
  .replace(/[’'`]/g, '').replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const plain = t => norm(String(t).replace(/[([][^)\]]*[)\]]/g, ' ').replace(/\s-\s.*$/, '')) || norm(t);
const has = (text, words) => words && ` ${text} `.includes(` ${words} `);
const versions = s => (norm(s).match(VERSIONS) || []).sort().join();

// Heard fingerprints overstate a match a little: on songs the listener had never met, the true match
// was 0.83 x the heard one (songrec's `cli ear`).
const HEARD = 0.83;

export class Catalogue {
  constructor(data) {
    this.date = data.date;
    this.id = data.id;
    this.ear = null;
    this.reads = new WeakMap(); // what was heard -> its fingerprint, energy and mood
    this.dims = data.dims;
    const raw = atob(data.sound);
    this.sound = new Int8Array(raw.length);
    for (let i = 0; i < raw.length; i++) this.sound[i] = raw.charCodeAt(i);
    this.songs = data.songs.map((r, i) => ({
      i, title: r[0], artists: r[1], bpm: r[2], grid: r[3], key: r[4], energy: r[5], mood: r[6], url: r[7],
      t: plain(r[0]), as: r[1].split(',').map(norm).filter(Boolean), v: versions(r[0]),
    }));
    this.cache = new Map();
  }

  // The catalogue entry for a song in Seam, from its file name, or null. The title must be there
  // and so must one of its artists; a bare title counts only if no other song has it.
  find(name) {
    if (this.cache.has(name)) return this.cache.get(name);
    const n = norm(String(name).replace(/^\d{1,3}[\s.\-_]+(?=\D)/, '')), v = versions(name);
    let hits = this.songs.filter(s => s.v === v && has(n, s.t) && s.as.some(a => has(n, a) && !(a === s.t && n === a)));
    if (!hits.length) { hits = this.songs.filter(s => s.v === v && s.t === n); if (hits.length > 1) hits = []; }
    const hit = hits.sort((a, b) => b.t.length - a.t.length)[0] || null;
    this.cache.set(name, hit);
    return hit;
  }

  // Use this ear for songs outside the catalogue. Its fingerprints only fit the catalogue it came with.
  useEar(ear) { this.ear = ear && ear.catalogue === this.id ? ear : null; return !!this.ear; }

  // Does this song still need listening to?
  unheard(T) { return !!this.ear && !this.find(T.name) && T.ear?.id !== this.ear.id; }

  // The entry for a song in Seam: the catalogue's, else one made from what was heard in it, else null.
  entry(T) {
    const hit = this.find(T.name);
    if (hit || !this.ear || T.ear?.id !== this.ear.id) return hit;
    if (!this.reads.has(T.ear)) this.reads.set(T.ear, this.ear.read(T.ear.x));
    const r = this.reads.get(T.ear);
    return r && { ...r, T, title: T.name, artists: '', bpm: T.bpm, grid: gridOk(T) ? 1 : 0, key: camelotOf(T) || '', url: '', as: [`library ${T.id}`] };
  }

  // How alike two entries sound: 1 the same, about 0 unrelated.
  match(a, b) { return this.raw(a, b) * (a.vec || b.vec ? HEARD : 1); }
  raw(a, b) {
    if (b.vec && !a.vec) [a, b] = [b, a];
    const x = a.vec || this.sound, x0 = a.vec ? 0 : a.i * this.dims, y = b.vec || this.sound, y0 = b.vec ? 0 : b.i * this.dims;
    let s = 0;
    for (let k = 0; k < this.dims; k++) s += x[x0 + k] * y[y0 + k];
    return s / (a.vec ? 1 : 127) / (b.vec ? 1 : 127);
  }
  // Is a heard song really this catalogue song under another file name?
  // (A different song in the library reached 0.92 at most, bar 1 in 100.)
  same(a, s) {
    if (!a.vec || s.vec || a.key !== s.key) return false;
    return this.raw(a, s) > (Math.abs(a.bpm / s.bpm - 1) < 0.01 ? 0.88 : 0.95);
  }

  // What the catalogue knows about two of your songs next to each other, or null.
  pair(A, B) {
    const a = this.entry(A), b = this.entry(B);
    return a && b ? { sound: this.match(a, b), energy: b.energy - a.energy, mood: b.mood - a.mood, a, b } : null;
  }

  // Songs that would mix well after A (and into `next`, when there is one), from the catalogue and
  // from `library`: your own songs, which count even when the catalogue doesn't have them.
  // dir: 'keep' the energy, 'lift' it or 'cool' it down. skip: songs already in the playlist.
  ideas(A, { next = null, dir = 'keep', skip = [], max = 8, library = [] } = {}) {
    const a = this.entry(A), z = next && this.entry(next);
    const playing = new Set([A, ...skip]), used = new Set(), heard = [];
    for (const T of playing) { const e = this.entry(T); if (e?.vec) heard.push(e); else if (e) used.add(e.i); }
    const mine = new Map(), extra = [];
    for (const T of library) {
      if (playing.has(T)) continue;
      const e = this.entry(T);
      if (e?.vec) extra.push(e); else if (e) mine.set(e.i, T);
    }
    const own = s => s.T || mine.get(s.i) || null;
    const out = [];
    for (const s of [...this.songs, ...extra]) {
      if (used.has(s.i) || heard.some(h => this.same(h, s))) continue;
      const j = joinInfo(A, s);
      let score = -j.cost;
      if (a) {
        const want = a.energy + (dir === 'lift' ? 0.9 : dir === 'cool' ? -0.9 : 0);
        j.sound = this.match(a, s);
        j.energy = s.energy - a.energy;
        if (dir === 'lift' && j.energy < 0.3) continue;
        if (dir === 'cool' && j.energy > -0.3) continue;
        score += j.sound - 0.08 * Math.hypot(s.energy - want, s.mood - a.mood);
      }
      if (next) { // it sits between two songs, so it is only as good as its weaker side
        const side = -joinInfo(next, s).cost + (z ? this.match(z, s) : 0);
        score = z || !a ? Math.min(score, side) : (score + side) / 2;
      }
      out.push({ s, score, ...j });
    }
    out.sort((x, y) => y.score - x.score);
    const perArtist = new Map(), picked = [];
    for (const o of out) {
      const who = o.s.as[0], c = perArtist.get(who) || 0;
      if (c >= 2) continue;
      perArtist.set(who, c + 1);
      picked.push({ ...o, how: technique(o), own: own(o.s) });
      if (picked.length >= max) break;
    }
    // Songs you already have can go straight in, so your two best fits always show.
    const missing = out.filter(o => own(o.s)).slice(0, 2).filter(o => !picked.some(p => p.s === o.s));
    if (missing.length) picked.splice(max - missing.length, missing.length, ...missing.map(o => ({ ...o, how: technique(o), own: own(o.s) })));
    return { known: !!a, heard: !!a?.vec, list: picked };
  }
}

// How A's tempo and key meet a catalogue song's. cost: 0 for a perfect join.
function joinInfo(A, s) {
  const clear = gridOk(A) && s.grid >= GRID_OK; // both have a beat to match
  const r = pickRate(A.bpm, s.bpm).r, gap = Math.abs(r - 1);
  const key = camelotDistance(camelotOf(A), s.key);
  const beat = clear && gap <= MAX_STRETCH;
  const cost = (beat ? 2 * gap : clear ? 0.35 : 0.15) + ([0, 0.02, 0.08][key] ?? 0.15);
  return { beat, stretch: r - 1, key, cost };
}

// The mixing idea in a few words.
export function technique(o) {
  if (!o.beat) return o.key >= 3 ? 'echo out, short fade' : 'short fade';
  if (o.key >= 3) return 'echo out over 4 bars';
  if (o.energy > 0.5) return 'filter build, 8 bars';
  if (o.energy < -0.5) return 'open up from a low-pass, 8 bars';
  if (o.key <= 1 && Math.abs(o.stretch) < 0.03) return 'long three-band blend, 8 bars';
  return `bass-swap blend, ${Math.abs(o.stretch) > 0.06 ? 4 : 8} bars`;
}
export const feel = s => {
  const cut = (x, w) => w[[-1, -0.35, 0.35, 1].filter(c => x > c).length];
  return `${cut(s.energy, ['calm', 'mellow', 'steady', 'lively', 'intense'])}, ${cut(s.mood, ['dark', 'moody', 'balanced', 'warm', 'bright'])}`;
};
export const keyWords = d => (d === 0 ? 'same key' : d === 1 ? 'close key' : d === 2 ? 'key is OK' : 'keys clash');

export async function loadCatalogue(url = new URL('../catalogue/catalogue.json', import.meta.url)) {
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    const d = await r.json();
    return d.v === 1 && d.songs?.length ? new Catalogue(d) : null;
  } catch (e) { return null; } // no catalogue here: Seam works without it
}
