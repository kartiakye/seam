// Finding music on Audius (audius.co), an open music platform whose public API lets apps search,
// browse and stream its tracks. Artists choose whether their tracks are available to apps; the
// ones that are come under Audius's Open Music License. Seam credits the artist on every track
// and links back to it.
//
// Docs: https://docs.audius.co  ·  Streams are MP3, fetched straight into this browser.
const BASE = 'https://api.audius.co/v1';
const APP = 'Seam';

export const GENRES = [
  'Electronic', 'House', 'Deep House', 'Tech House', 'Progressive House', 'Techno', 'Trance', 'Drum & Bass',
  'Dubstep', 'Jungle', 'Future Bass', 'Future House', 'Tropical House', 'Disco', 'Electro', 'Downtempo',
  'Hardstyle', 'Moombahton', 'Jersey Club', 'Trap', 'Hip-Hop/Rap', 'R&B/Soul', 'Pop', 'Hyperpop', 'Dancehall',
  'Afrobeats', 'Latin', 'Reggae', 'Funk', 'Lo-Fi', 'Ambient', 'Alternative', 'Rock', 'Jazz',
];

export function apiKey() { try { return localStorage.getItem('seam.audiusKey') || ''; } catch (e) { return ''; } }
export function setApiKey(k) { try { if (k) localStorage.setItem('seam.audiusKey', k); else localStorage.removeItem('seam.audiusKey'); } catch (e) { /* private mode */ } }

export class AudiusError extends Error {
  constructor(kind, msg) { super(msg); this.kind = kind; } // kind: 'blocked' | 'key' | 'http' | 'empty'
}

function qs(params) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') p.set(k, v);
  p.set('app_name', APP);
  const key = apiKey();
  if (key) p.set('api_key', key);
  return p.toString();
}

async function get(path, params = {}, signal) {
  let res;
  try {
    res = await fetch(`${BASE}${path}?${qs(params)}`, { signal });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new AudiusError('blocked', "Couldn't reach Audius. Check your connection. (The copy of Seam hosted inside Claude can't reach other sites; use the GitHub Pages one.)");
  }
  if (res.status === 401 || res.status === 403) throw new AudiusError('key', 'Audius asked for an API key.');
  if (!res.ok) throw new AudiusError('http', `Audius answered ${res.status}. Try again in a moment.`);
  const j = await res.json();
  return (j.data || []).map(norm).filter(t => t.streamable);
}

// Camelot code for Audius's "A flat minor" style key names, so results can show it like the library.
const PC = { C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, F: 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11 };
const MAJ = ['8B', '3B', '10B', '5B', '12B', '7B', '2B', '9B', '4B', '11B', '6B', '1B'];
const MIN = ['5A', '12A', '7A', '2A', '9A', '4A', '11A', '6A', '1A', '8A', '3A', '10A'];
export function camelotFromName(s) {
  if (!s) return null;
  const m = String(s).trim().match(/^([A-G])\s*(sharp|flat|#|b)?\s*(major|minor|maj|min|m)?$/i);
  if (!m) return null;
  let n = m[1].toUpperCase();
  const acc = (m[2] || '').toLowerCase();
  if (acc === 'sharp' || acc === '#') n += '#'; else if (acc === 'flat' || acc === 'b') n += 'b';
  const pc = PC[n];
  if (pc == null) return null;
  const minor = /^(minor|min|m)$/i.test(m[3] || '');
  return (minor ? MIN : MAJ)[pc];
}

function norm(t) {
  return {
    id: t.id,
    title: t.title || 'Untitled',
    artist: t.user?.name || t.user?.handle || 'Unknown artist',
    duration: t.duration || 0,
    genre: t.genre || '',
    bpm: t.bpm ? Number(t.bpm) : null,
    camelot: camelotFromName(t.musical_key),
    art: t.artwork?.['150x150'] || t.artwork?.['480x480'] || null,
    url: t.permalink ? `https://audius.co${t.permalink}` : null,
    streamable: t.is_streamable !== false && !t.stream_conditions && !t.is_unlisted,
  };
}

export function trending({ genre, time = 'week', limit = 40 } = {}, signal) {
  return get('/tracks/trending', { genre, time, limit }, signal);
}

export function search({ query, genre, bpmMin, bpmMax, limit = 40 } = {}, signal) {
  return get('/tracks/search', {
    query, genre, limit, sort_method: 'relevant',
    bpm_min: bpmMin != null ? Math.floor(bpmMin) : undefined,
    bpm_max: bpmMax != null ? Math.ceil(bpmMax) : undefined,
  }, signal);
}

export function streamUrl(id) {
  return `${BASE}/tracks/${encodeURIComponent(id)}/stream?${qs({ skip_play_count: 'false' })}`;
}

// Downloads a track's MP3 into this browser as a File, reporting progress 0..1.
export async function fetchTrack(t, onProgress, signal) {
  let res;
  try {
    res = await fetch(streamUrl(t.id), { signal });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new AudiusError('blocked', "Couldn't download that track from Audius.");
  }
  if (res.status === 401 || res.status === 403) throw new AudiusError('key', 'Audius asked for an API key.');
  if (!res.ok) throw new AudiusError('http', `Audius answered ${res.status} for that track.`);
  const total = Number(res.headers.get('content-length')) || 0;
  const chunks = [];
  let got = 0;
  if (res.body?.getReader) {
    const rd = res.body.getReader();
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      chunks.push(value); got += value.length;
      onProgress?.(total ? got / total : null, got);
    }
  } else {
    chunks.push(new Uint8Array(await res.arrayBuffer()));
  }
  const type = res.headers.get('content-type') || 'audio/mpeg';
  const safe = `${t.artist} - ${t.title}`.replace(/[\\/:*?"<>|]+/g, ' ').slice(0, 120);
  return new File(chunks, `${safe}.mp3`, { type: type.startsWith('audio/') ? type : 'audio/mpeg' });
}
