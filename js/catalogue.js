// Mixing ideas. The song catalogue and the model that listens to songs live on a small server
// (the recommender's ideas-server); Seam sends it what it knows about your songs and gets back
// the few that fit. No audio is sent: names, BPM, key, and measurements of the sound (ear.js).
// Without the server Seam works as before.
import { camelotOf } from './auto.js';
import { Listener } from './ear.js';

// Where the ideas server is. On this computer it is `python serve.py`. Empty: no ideas, and no button.
const LIVE = '';
const LOCAL = 'http://127.0.0.1:8130/api/ideas';
export const serverUrl = (host = location.hostname) => (['localhost', '127.0.0.1'].includes(host) ? LOCAL : LIVE);

const b64 = x => { const b = new Uint8Array(x.buffer, x.byteOffset, x.byteLength); let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(s); };
const floats = s => new Float32Array(Uint8Array.from(atob(s), c => c.charCodeAt(0)).buffer);
const MAX_SONGS = 300; // the server's limit for one question

export class Catalogue {
  constructor(url) {
    this.url = url;
    this.ear = null;          // the id of the server's model, once connected
    this.up = false;
    this.about = new Map();   // song -> what the server knows about it: { heard, energy } or null
    this.listener = null;
  }

  async call(path, body, type = 'application/json') {
    const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 20000);
    try {
      const r = await fetch(this.url + path, { signal: stop.signal, ...(body && { method: 'POST', body, headers: { 'Content-Type': type } }) });
      if (!r.ok) throw new Error(`the ideas server answered ${r.status}`);
      return await r.json();
    } catch (e) { if (!/answered 4/.test(e.message)) this.up = false; throw e; } finally { clearTimeout(timer); }
  }
  async connect() {
    const d = await this.call('');
    if (this.id !== d.id || this.ear !== d.ear) this.about.clear(); // a newer catalogue
    this.id = d.id; this.ear = d.ear; this.up = true;
  }

  // ---------- one song ----------
  hasHeard(T) { return !!this.ear && T.ear?.id === this.ear; }
  tag(T) { return `${T.id}|${T.name}|${this.hasHeard(T)}`; }
  // What the server knows about a song: { heard, energy }, or null.
  entry(T) { return this.about.get(this.tag(T)) || null; }
  // Does this song still need listening to? (Only once the server has said it isn't in the catalogue.)
  unheard(T) { return !!this.ear && this.about.has(this.tag(T)) && !this.entry(T) && !this.hasHeard(T); }
  say(T) {
    return { name: T.name, bpm: T.bpm, grid: T.gridConfidence ?? 1, key: camelotOf(T), ...(this.hasHeard(T) && { ear: this.ear, heard: b64(T.ear.x) }) };
  }

  // Ask about the songs not asked about yet. True if that told us anything new.
  async learn(tracks) {
    const news = [...new Set(tracks)].filter(T => !this.about.has(this.tag(T)));
    for (let i = 0; i < news.length; i += MAX_SONGS) {
      const part = news.slice(i, i + MAX_SONGS), tags = part.map(T => this.tag(T));
      const { songs } = await this.call('?do=know', JSON.stringify({ songs: part.map(T => this.say(T)) }));
      songs.forEach((s, k) => this.about.set(tags[k], s));
    }
    return news.length > 0;
  }

  // Have the server's model listen to a decoded song; what it heard is kept with the song.
  async listen(T, buffer) {
    this.listener ||= new Listener();
    const { m, major } = await this.listener.listen(buffer);
    const d = await this.call(`?do=hear&major=${major}`, m, 'application/octet-stream');
    T.ear = { id: d.ear, x: floats(d.heard) };
    if (d.ear !== this.ear) await this.connect(); // it was updated meanwhile
  }
  rest() { this.listener?.stop(); this.listener = null; } // frees the worker's memory

  // ---------- several songs ----------
  // How alike the songs of a playlist sound: a function of two of them, null where unknown.
  async sounds(tracks) {
    const { sound } = await this.call('?do=know', JSON.stringify({ songs: tracks.map(T => this.say(T)), pairs: true }));
    const at = new Map(tracks.map((T, i) => [T, i]));
    return (A, B) => sound[at.get(A)]?.[at.get(B)] ?? null;
  }

  // Songs that would mix well after A (and into `next`, when there is one), from the catalogue and
  // from `library`: your own songs, which count even when the catalogue doesn't have them.
  // dir: 'keep' the energy, 'lift' it or 'cool' it down. skip: songs already in the playlist.
  async ideas(A, { next = null, dir = 'keep', skip = [], library = [] } = {}) {
    const all = [...new Set([A, ...(next ? [next] : []), ...skip, ...library])].slice(0, MAX_SONGS), at = T => all.indexOf(T);
    const r = await this.call('?do=ideas', JSON.stringify({
      songs: all.map(T => this.say(T)), after: 0, next: next && at(next), dir, skip: skip.map(at).filter(i => i >= 0),
    }));
    return { ...r, list: r.list.map(o => ({ ...o, own: o.own == null ? null : all[o.own] })) };
  }
}

export const feel = s => {
  const cut = (x, w) => w[[-1, -0.35, 0.35, 1].filter(c => x > c).length];
  return `${cut(s.energy, ['calm', 'mellow', 'steady', 'lively', 'intense'])}, ${cut(s.mood, ['dark', 'moody', 'balanced', 'warm', 'bright'])}`;
};
export const keyWords = d => (d === 0 ? 'same key' : d === 1 ? 'close key' : d === 2 ? 'key is OK' : 'keys clash');
