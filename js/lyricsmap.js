// Song structure from the internet: time-synced lyrics from LRCLIB (lrclib.net, a free, open
// lyrics database with an open API). Seam never shows or keeps the words: it only uses when each
// line is sung and which lines repeat. Lines that come back again and again are the chorus,
// sung lines that don't are verses, a one-off block late in the song is the bridge, and the
// stretches with no singing are the intro, breaks and outro.
// If the file is a different cut (a video rip with an extra intro, say), the lyric times are
// lined up with the song's own vocals (the AI vocal stem when it's there) first.

const API = 'https://lrclib.net/api';
export const LYRIC_V = 3;
const JUNK = /\b(full|video|song|songs|lyrics?|lyrical|official|audio|music|hd|4k|hq|mp3|from|movie|feat\.?|ft\.?|remastered|version|title track)\b/gi;

export function queriesFor(T) {
  const raw = (T.source?.title ? `${T.source.title} ${T.source.artist || ''}` : T.name || '')
    .replace(/\.[a-z0-9]{2,4}$/i, '').replace(/^@\S+\s*[–-]\s*/, '').replace(/\[[^\]]*\]|\([^)]*\)/g, ' ');
  const words = s => s.replace(JUNK, ' ').replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const out = [];
  const add = q => { q = q.trim(); if (q && q.length > 2 && !out.includes(q)) out.push(q); };
  const dash = raw.split(/\s[–—-]\s/);
  if (dash.length > 1) { add(words(`${dash[1]} ${dash[0]}`)); add(words(dash[1])); add(words(dash[0])); }
  const w = words(raw).split(' ');
  add(w.slice(0, 6).join(' '));
  add(w.slice(0, 4).join(' '));
  add(w.slice(0, 3).join(' '));
  add(w.slice(0, 2).join(' '));
  return out;
}

// Words too common to make a wordplay on their own (they can still be part of a two-word match).
const STOP = new Set('a an the i im me my you your u ur we us our he she it its they them and or but so to of in on at for with is are was be been do did just like that this oh ooh ah yeah yea hey la na da uh mm'.split(' '));
export function hash(str) { let h = 0; for (let i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) | 0; return (h >>> 0).toString(36); }

export function parseLrc(text) {
  const lines = [];
  for (const row of String(text || '').split('\n')) {
    const tags = [...row.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    if (!tags.length) continue;
    const words = row.replace(/\[[^\]]*\]/g, '').trim();
    const norm = words.toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]+/gu, '');
    // keep only a short hash of the line (to spot repeats), never the words
    const key = norm.length >= 4 ? hash(norm) : '';
    // for wordplay: hashes of the first and last one or two words, and how many words there are
    const w = words.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').split(/[^\p{L}\p{N}']+/u).map(x => x.replace(/'/g, '')).filter(Boolean);
    const wp = w.length ? { n: w.length, f1: hash(w[0]), f2: w.length > 1 ? hash(w[0] + ' ' + w[1]) : '', l1: hash(w[w.length - 1]), l2: w.length > 1 ? hash(w[w.length - 2] + ' ' + w[w.length - 1]) : '',
      fl: w[0].length, ll: w[w.length - 1].length, fs: STOP.has(w[0]) ? 1 : 0, ls: STOP.has(w[w.length - 1]) ? 1 : 0 } : null;
    for (const t of tags) lines.push({ t: Number(t[1]) * 60 + Number(t[2]), key, ...(wp ? { wp } : {}) });
  }
  return lines.sort((a, b) => a.t - b.t);
}

// Sections (in the lyrics' own time) from the line times and the repeats.
export function sectionsFromLines(lines, duration) {
  const sung = lines.filter(l => l.key);
  if (sung.length < 6) return null;
  // a line is part of the chorus if it comes back later in the song (not just sung twice in a
  // row, which verses in a lot of film songs do)
  const times = new Map();
  for (const l of sung) { if (!times.has(l.key)) times.set(l.key, []); times.get(l.key).push(l.t); }
  const rep = sung.map(l => times.get(l.key).some(t => Math.abs(t - l.t) > 25));
  const gaps = sung.slice(1).map((l, i) => l.t - sung[i].t).sort((a, b) => a - b);
  const med = gaps[Math.floor(gaps.length / 2)] || 4;
  const breakGap = Math.max(9, med * 2.6);
  // blocks: runs of lines with the same repeat status and no long gap
  const blocks = [];
  sung.forEach((l, i) => {
    const prev = sung[i - 1];
    const last = blocks[blocks.length - 1];
    const gap = prev ? l.t - prev.t : Infinity;
    if (last && gap < breakGap && last.rep === rep[i]) { last.lines.push(l); last.end = l.t; }
    else blocks.push({ rep: rep[i], lines: [l], start: l.t, end: l.t });
  });
  // a one-line block between two of the other kind belongs to them (an ad-lib in a chorus)
  for (let i = 1; i < blocks.length - 1; i++) {
    const b = blocks[i];
    if (b.lines.length === 1 && blocks[i - 1].rep === blocks[i + 1].rep && b.start - blocks[i - 1].end < breakGap && blocks[i + 1].start - b.end < breakGap) b.rep = blocks[i - 1].rep;
  }
  const merged = [];
  for (const b of blocks) {
    const last = merged[merged.length - 1];
    if (last && last.rep === b.rep && b.start - last.end < breakGap) { last.lines.push(...b.lines); last.end = b.end; }
    else merged.push({ ...b, lines: [...b.lines] });
  }
  const lineLen = Math.min(6, Math.max(2, med));
  const out = [];
  const firstT = merged[0].start;
  if (firstT > 4) out.push({ type: 'Intro', start: 0, end: firstT });
  let choruses = 0;
  merged.forEach((b, i) => {
    const next = merged[i + 1];
    const endSung = b.end + lineLen;
    let type = b.rep ? 'Chorus' : 'Verse';
    if (b.rep) choruses++;
    // the bridge: a one-off sung part after the second chorus, before a last chorus
    if (!b.rep && choruses >= 2 && next && next.rep && !merged.slice(i + 2).some(x => !x.rep)) type = 'Bridge';
    const start = out.length && out[out.length - 1].end > b.start ? out[out.length - 1].end : b.start;
    if (next && next.start - endSung > breakGap) {
      out.push({ type, start, end: endSung });
      out.push({ type: 'Instrumental', start: endSung, end: next.start });
    } else out.push({ type, start, end: next ? next.start : endSung });
  });
  const lastEnd = out[out.length - 1].end;
  if (duration - lastEnd > 6) out.push({ type: 'Outro', start: lastEnd, end: duration });
  else out[out.length - 1].end = duration;
  // the start of the song's first chorus-like hook before any verse is still a chorus; fine.
  return out.filter(s => s.end - s.start > 1.5);
}

// Line up lyric times with the song's vocals: the offset (seconds) at which line starts land on
// singing. vocal: per-10ms activity (Uint8/Float), rate 100/s.
export function alignOffset(lines, vocal, range) {
  if (!vocal || !vocal.length) return { offset: 0, conf: 0 };
  const n = vocal.length;
  let mx = 0; for (let i = 0; i < n; i++) if (vocal[i] > mx) mx = vocal[i];
  if (!mx) return { offset: 0, conf: 0 };
  // smoothed over 0.5 s
  const sm = new Float32Array(n); let acc = 0;
  for (let i = 0; i < n; i++) { acc += vocal[i] / mx; if (i >= 50) acc -= vocal[i - 50] / mx; sm[i] = acc / Math.min(i + 1, 50); }
  const at = t => { const i = Math.round(t * 100); return i >= 0 && i < n ? sm[i] : 0; };
  const pts = lines.filter(l => l.key).map(l => l.t);
  let best = 0, bs = -1, base = 0;
  for (let off = -range; off <= range; off += 0.1) {
    let s = 0; for (const t of pts) s += at(t + 0.6 + off);
    s /= pts.length;
    if (Math.abs(off) < 0.05) base = s;
    if (s > bs) { bs = s; best = off; }
  }
  return { offset: Math.round(best * 10) / 10, conf: bs, base };
}

// Find the song on LRCLIB and work out its sections, in the file's time.
export async function lyricSections(T, { vocal = null, signal } = {}) {
  const dur = T.duration;
  let pick = null;
  for (const q of queriesFor(T)) {
    let list;
    try {
      const r = await fetch(`${API}/search?q=${encodeURIComponent(q)}`, { signal });
      if (!r.ok) continue;
      list = await r.json();
    } catch (e) { if (signal?.aborted) throw e; continue; }
    const synced = list.filter(x => x.syncedLyrics && x.duration > 30);
    if (!synced.length) continue;
    synced.sort((a, b) => Math.abs(a.duration - dur) - Math.abs(b.duration - dur));
    const c = synced[0];
    if (Math.abs(c.duration - dur) <= 30) { pick = { ...c, q }; break; }
  }
  if (!pick) return null;
  const lines = parseLrc(pick.syncedLyrics);
  const diff = dur - pick.duration;
  let offset = 0, conf = null;
  if (Math.abs(diff) > 1.5 || vocal) {
    const a = alignOffset(lines, vocal, Math.min(35, Math.abs(diff) + 6));
    if (vocal && a.conf > (a.base || 0) + 0.03) offset = a.offset;
    else if (Math.abs(diff) > 1.5) offset = Math.max(0, diff);   // an extra intro is the usual reason
    conf = a.conf;
  }
  const shifted = lines.map(l => ({ ...l, t: l.t + offset }));
  const sections = sectionsFromLines(shifted, dur);
  if (!sections) return null;
  return { v: LYRIC_V, lines: shifted.map(l => ({ t: Math.round(l.t * 100) / 100, key: l.key, ...(l.wp ? { wp: l.wp } : {}) })), sections, source: { site: 'LRCLIB', id: pick.id, track: pick.trackName, artist: pick.artistName, duration: pick.duration, offset, conf } };
}
