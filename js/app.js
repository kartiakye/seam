import * as db from './db.js';
import { pairKey, endsOf, keysOf, changeList, thereAndBack, jump, removable, windowsIn, silentIn } from './windows.js';
import { Engine } from './engine.js';
import { analyze, detectKey, regrid, ANALYSIS_VERSION } from './analysis.js';
import { Editor } from './editor.js';
import {
  PRESETS, INGREDIENTS, ING_KEYS, PARAMS, matchPreset, transitionLabel, hasCustomCurves, hasGap, gapName,
  applyPreset, setStyle, cloneTr, validateTransition, migrateTransition, loopOf, setLoop, effectOf, effectKey, CHOPS, chopOf, setChop, reverbOf, LOOP_LENGTHS, beatsLabel,
} from './curves.js';
import { buildTimeline, transitionTiming, beatMatchable, gridOk, RAMP_BEATS, MAX_TEMPO, rhoOf, syncMatch, keyShift, semisOf, keyName, MAX_PITCH, pickRate, posAt, timeAtPos, syncRatios, EASES, layerVoice, keepPlace, heardPos, unlooped } from './timeline.js';
import { pickTransitions, measure, judge, profile, kind, title, FEATURES } from './picker.js';
import { Taste } from './taste.js';
import { autoTransition, smartReorder, lowToHigh, energyOf, energyLevel, camelotOf, PLACEMENT_V } from './auto.js';
import { DrumBeats } from './drumbeats.js';
import { STEMS, STEM_LABELS } from './stems.js';
import * as audius from './audius.js';
import { pulseOf, needsPulse } from './pulse.js';
import { PHONE } from './device.js';
import { Catalogue, serverUrl, feel, keyWords } from './catalogue.js';

const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtDur = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const fmtClock = s => { s = Math.max(0, s); return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`; };
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36));

const engine = new Engine();
const S = {
  tracks: new Map(),
  mixes: [],
  mix: null,
  sel: null,     // index of the transition open in the editor
  draft: null,   // { k, tr, dirty } the editor works on a copy until Save
  busy: [],      // names being analysed
  lost: new Set(),    // ids of songs whose audio isn't saved here
  unsaved: new Set(), // ids of songs that only last until the page closes
  play: null,    // { kind: 'mix', voices, shuffled } or { kind: 'lib', ... }
  reorderUndo: null,
  cat: null,     // the ideas server, if there is one
  deaf: new Set(), // ids of songs that couldn't be listened to
  ideas: null,   // { at, dir } the mixing ideas panel: ideas for after song `at`
  lib: null,     // library preview: { id, modes: {drums: 'on'|'mute'|'solo', ...} }
};
// Find music (Audius) state: results, per-track download status, and the listen-before-adding player.
const F = { results: [], busy: new Map(), ctl: null, preview: null, previewId: null, lastQuery: null };
const findAudio = new Audio();
findAudio.preload = 'none';


// ---------- persistence ----------
let saveTimer = null;
function saveMix() {
  clearTimeout(saveTimer);
  const mix = S.mix;
  saveTimer = setTimeout(() => db.put('mixes', mix).catch(e => toast('Could not save: ' + e.message)), 250);
}
// AI stems are made once, when a song is added (T.splitDue until then, so closing the page in between loses
// nothing), or when you tap Split on one that has none.
function wantAi() { if (engine.ai.enabled) engine.ai.want([...S.tracks.values()].filter(T => T.splitDue && !S.lost.has(T.id)).sort((a, b) => a.addedAt - b.addedAt), id => engine.peek(id)); }
function splitSong(T) { T.splitDue = true; saveTrack(T); wantAi(); renderLibrary(); }
// Give back the memory of every song but the two that are open.
function freeSongs() { if (!S.play) engine.free([editor.A?.id, editor.B?.id]); }
// Songs without a beat are listened to again (see drumbeats.js).
const drumBeats = new DrumBeats(engine, (T, beat) => {
  if (!S.tracks.has(T.id)) return;
  delete T.drumsTried;
  // A song that already had a beat keeps its tempo if the new one is only half or double it.
  const had = gridOk(T), ratio = beat && beat.bpm / T.bpm, same = had && [0.5, 2].some(k => Math.abs(ratio / k - 1) < 0.005);
  if (beat && !same) {
    // Your own transitions out of this song keep their length in seconds.
    for (const m of S.mixes) for (const [k, tr] of Object.entries(m.trans)) if (!tr.auto && tr.bars != null && k.startsWith(T.id + '>') && Math.abs(ratio - 1) > 0.003) { tr.bars *= ratio; db.put('mixes', m); }
    Object.assign(T, { bpm: beat.bpm, firstBeat: beat.firstBeat });
    regrid(T);
    T.gridConfidence = beat.conf;
    refreshAutos(T.id);
    pulseSongs();
    if (S.draft && !S.draft.dirty && endsOf(S.draft.k).includes(T.id) && S.mix.trans[S.draft.k]) S.draft.tr = cloneTr(S.mix.trans[S.draft.k]);
    if (S.draft) { renderEditor(); editor.fit(); }
  }
  saveTrack(T); renderLibrary(); renderStrip();
});
const findBeats = () => drumBeats.run([...mixTracks(), ...S.tracks.values()]);
// The energy of a song, for a set that builds, and as 1-10 on its card.
const energy = T => energyOf(T, S.cat?.entry(T)?.energy ?? null);
const energy10 = T => energyLevel(energy(T));
function saveTrack(T) { if (S.unsaved.has(T.id)) return; const { rho, stems, semis, ...rest } = T; db.put('tracks', rest).catch(e => toast('Could not save: ' + e.message)); }

// ---------- tempo ----------
// Each mix keeps its own tempo settings: m.tempo = { trackId: bpm } for songs you sped up or
// slowed down (put on each track as T.rho while this mix is open), and m.sync = { on } for Beat
// sync, which eases each song to the next one's tempo just before they mix (see timeline.js).
// The key never changes (pitch-locked stretch). In the same way m.stems = { trackId: { drums: 0, ... } }
// holds the stems switched off on a song's deck, put on the track as T.stems, and m.pitch = { trackId: 1 }
// how many semitones a song is moved up or down (T.semis), at the same speed.
const clampRho = r => Math.max(1 - MAX_TEMPO, Math.min(1 + MAX_TEMPO, r));
const syncOn = (m = S.mix) => !!m?.sync?.on;
function rhoFor(T, m = S.mix) {
  const b = m?.tempo?.[T.id];
  return b ? clampRho(b / T.bpm) : 1;
}
function applyTempo() {
  for (const T of S.tracks.values()) {
    const r = S.mix?.trackIds.includes(T.id) ? rhoFor(T) : 1;
    if (Math.abs(r - 1) > 1e-6) T.rho = r; else delete T.rho;
    const off = S.mix?.stems?.[T.id];
    if (off) T.stems = off; else delete T.stems;
    const p = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, Math.round(S.mix?.pitch?.[T.id] || 0)));
    if (p) T.semis = p; else delete T.semis;
  }
}
const playBpm = T => T.bpm * rhoOf(T);
// After a tempo change: redraw, and if the mix is playing, carry on from the same spot in the
// song that's playing.
function tempoChanged() {
  saveMix();
  clearTimeout(tempoMoving.t);
  renderStrip();
  if (S.draft && editor.tr) { editor.recalc(); editor.refreshHeads(); editor.draw(); renderControls(); }
  retime();
}
// The playing mix carries on at the new tempos, from the same place in the song that's on, without a gap.
async function retime() {
  const now = S.play?.kind === 'mix' && !S.play.shuffled ? engine.now() : null, play = S.play;
  const v = now != null && play.voices.filter(x => !x.layer && x.Ts <= now && now < x.end).pop();
  if (!v) return;
  if (engine.looping && !engine.looping.planned) { S.tempoLate = true; toast('You\'ll hear that once you leave the loop.'); return; }
  const vs = fullTimeline(), at = vs[play.voices.indexOf(v)], to = at?.track.id === v.track.id ? at : vs.find(x => !x.layer && x.track.id === v.track.id);
  if (!to) return;
  if (Math.abs(rhoOf(v.track) - (v.rho ?? 1)) > 1e-6) engine.ride(v.track.id, rhoOf(v.track));   // heard at once
  try {
    if (await engine.swap(vs, splitStatus, { from: v, to }) && S.play === play) play.voices = vs;
  } catch (e) {
    console.warn(e);
    if (S.play === play) startMix(timeAtPos(to, posAt(v, engine.now())), vs);
  }
}
// A tempo slider on the move: song T plays at r times its own speed, and you hear and see it right away.
function tempoMoving(T, r) {
  setTempo(T, r);
  if (S.play?.kind === 'mix' && !S.play.shuffled) engine.ride(T.id, rhoOf(T));
  const b = document.querySelector(`#strip .card[data-i="${S.mix.trackIds.indexOf(T.id)}"] .tempo`);
  if (b) b.outerHTML = tempoBtn(T);
  clearTimeout(tempoMoving.t);
  tempoMoving.t = setTimeout(tempoChanged, 700);       // some browsers don't say when you let go where you started
}

// In-page dialog (the hosted page can't use alert/confirm/prompt).
function ask({ title, body = '', input = null, text = null, ok = 'OK', cancel = 'Cancel', danger = false, extra = null }) {
  const dlg = $('#dlg');
  $('#dlgTitle').textContent = title;
  $('#dlgBody').textContent = body;
  $('#dlgBody').hidden = !body;
  const inp = $('#dlgInput'), ta = $('#dlgText'), ex = $('#dlgExtra');
  inp.hidden = input == null; inp.value = input ?? '';
  ta.hidden = text == null; ta.value = text ?? '';
  ex.hidden = !extra; if (extra) { ex.textContent = extra.label; ex.onclick = () => extra.run(ta, ex); }
  const okBtn = $('#dlgOk');
  okBtn.textContent = ok;
  okBtn.classList.toggle('danger', danger);
  $('#dlgCancel').hidden = text != null;
  $('#dlgCancel').textContent = cancel;
  return new Promise(resolve => {
    const done = v => { dlg.removeEventListener('close', onClose); resolve(v); };
    const onClose = () => done(dlg.returnValue === 'ok' ? (input != null ? inp.value.trim() || null : true) : (input != null ? null : false));
    dlg.addEventListener('close', onClose);
    $('#dlgCancel').onclick = () => dlg.close('cancel');
    $('#dlgForm').onsubmit = e => { e.preventDefault(); dlg.close('ok'); };
    dlg.returnValue = '';
    dlg.showModal();
    if (input != null) { inp.focus(); inp.select(); }
  });
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 3600);
}

// ---------- Deck 3 ----------
// The parts of songs this mix plays on top (see layerVoice in timeline.js).
const layersOf = (m = S.mix) => (m.deck3 ||= []);
const layerList = () => layersOf().map(l => ({ ...l, track: S.tracks.get(l.t) }));
// Hear Deck 3 and stem changes at once, in whatever is playing.
function playLayers() {
  if (S.play?.kind !== 'mix') return;
  if (engine.riding && !S.play.shuffled) { retime(); return; }   // a new tempo is on its way: this goes with it
  const songs = S.play.voices.filter(v => !v.layer);
  for (const v of songs) { v.stems = v.track.stems; v.semis = semisOf(v.track); }
  if (engine.looping && !engine.looping.inMix) { toast('You\'ll hear that once you leave the loop.'); S.layersLate = true; return; }
  S.play.voices = [...songs, ...layerList().map(l => layerVoice(l, songs)).filter(Boolean)];
  engine.swap(S.play.voices, splitStatus).catch(e => console.warn(e));
}
// Turns one stem of song T off or on for this mix. You hear it at once if the mix is playing.
function toggleStem(T, k) {
  const all = S.mix.stems ||= {}, off = { ...all[T.id] };
  if (off[k] === 0) delete off[k]; else off[k] = 0;
  if (Object.keys(off).length) all[T.id] = off; else delete all[T.id];
  applyTempo(); saveMix(); playLayers();
}
// Moves song T up or down by whole semitones for this mix, at the same speed. If it's playing, the new
// pitch takes over as soon as it's ready, without a gap.
function setPitch(T, n) {
  const all = S.mix.pitch ||= {};
  if (n) all[T.id] = n; else delete all[T.id];
  applyTempo(); saveMix(); renderStrip(); playLayers();
  if (S.draft && editor.tr) { editor.refreshHeads(); renderControls(); }
}
function addToDeck3(id) {
  const T = S.tracks.get(id), live = S.play?.kind === 'mix' ? editor.live : null;
  if (!T) return;
  if (!live && !editor.tr) { toast('Put a song in the playlist first. Deck 3 plays on top of it.'); return; }
  const r = editor.makeLayer(T, live ? live.now - live.base + 3 : 0);
  if (!r.ok) { toast(`Can't lock it to the beat: ${r.why}.`); return; }
  const l = r.layer;
  if (live) { // the next bar that is still far enough away to get ready for
    const v = live.vA, bar = 240 / v.track.bpm;
    while (timeAtPos(v, l.at) < live.now + 1.5) l.at += bar;
    const voice = layerVoice({ ...l, track: T }, S.play.voices.filter(x => !x.layer));
    if (!voice) { toast('Not enough of this song left. Try again on the next one.'); return; }
  }
  layersOf().push(l);
  editor.selLayer = l;
  if (editor.tr) editor.layersChanged(); else { saveMix(); renderStrip(); playLayers(); }
  wantAi();
  if (window.innerWidth <= 760) setSide(false, false);
  toast(live ? `${T.name} comes in on the next bar.` : `${T.name} is on Deck 3, vocals only. Drag it where you want it.`);
}

// ---------- drums ----------
// Listens to where each playlist song's drums really land, so Beat sync can line up the drums of two
// songs and not just their grids (see pulse.js). One song at a time, once each.
let pulsing = false;
const noPulse = new Set();
async function pulseSongs() {
  if (pulsing) return;
  pulsing = true;
  try {
    for (;;) {
      const T = [...mixTracks(), ...layerList().map(l => l.track)].find(t => t && needsPulse(t) && gridOk(t) && !noPulse.has(t.id));
      if (!T) break;
      try {
        const buf = await engine.peek(T.id);
        await new Promise(r => setTimeout(r, 30));
        T.pulse = pulseOf(buf, T.bpm, T.firstBeat);
        if (S.tracks.has(T.id)) saveTrack(T);
        if (editor.tr && (editor.A === T || editor.B === T) && !editor.drag) { editor.recalc(); editor.refreshHeads(); editor.draw(); renderControls(); }
      } catch (e) { console.warn('could not hear the drums of', T.name, e); noPulse.add(T.id); }
    }
  } finally { pulsing = false; }
}

// ---------- transitions ----------
// The key of transition i of the open mix.
const keyOf = i => keysOf(S.mix.trackIds)[i];

// The picker (picker.js) makes and scores the options for a pair; taste learns from what you save.
const taste = new Taste(judge, FEATURES.length, (() => { try { return localStorage; } catch (e) { return null; } })());
const levels = T => engine.ai.peaksById.get(T.id) || null;   // how loud each AI stem is, if the song has them
function choicesFor(A, B, before = null) {
  try { return pickTransitions(A, B, { stems: levels, taste, sync: syncOn(), avoid: before?.styles ? kind(before.styles) : null }); }
  catch (e) { console.error('picker:', e); return []; }
}
const autoFor = (A, B, before = null) => choicesFor(A, B, before)[0]?.tr || autoTransition(A, B);

// The three offered for the open pair. They stay put while you try them, until the songs, their stems
// or Beat sync change.
let offered = { key: '', list: [] };
function offers() {
  const { A, B } = editor, key = [S.draft.k, editor.from, syncOn(), A.bpm, B.bpm, A.firstBeat, B.firstBeat, semisOf(A), semisOf(B), !!levels(A), !!levels(B)].join('|');
  if (offered.key !== key) {
    offered = { key, list: A === B ? [] : choicesFor(A, B, S.sel ? S.mix.trans[keyOf(S.sel - 1)] : null).filter(o => o.tr.aOut >= editor.from) };
  }
  return offered.list;
}
const samePlan = (p, q) => Math.abs(p.aOut - q.aOut) < 0.02 && Math.abs(p.bIn - q.bIn) < 0.02 && p.bars === q.bars && ING_KEYS.every(k => (p.styles[k] ?? 'none') === (q.styles[k] ?? 'none')) && !Object.keys(q.curves || {}).length;
// A save says: for these two songs, this one rather than the others offered.
function learnFrom(A, B, tr, k, list, later = false) {
  try {
    const x = measure(A, B, tr, { a: profile(A, levels(A)), b: profile(B, levels(B)), sync: syncOn() });
    taste.add(k, x, list.filter(o => !samePlan(o.tr, tr)).map(o => o.x), later);
  } catch (e) { console.error('taste:', e); }
}
// Once: the transitions you made by hand before the picker existed count as saves too.
async function learnOldSaves() {
  try { if (localStorage.getItem('seam.picks.old')) return; localStorage.setItem('seam.picks.old', '1'); } catch (e) { return; }
  const n = taste.count;
  for (const m of S.mixes) for (const [k, tr] of Object.entries(m.trans)) {
    const [A, B] = endsOf(k).map(id => S.tracks.get(id));
    if (tr.auto || tr.dj || !A || !B || A === B || taste.has(k)) continue;
    for (const T of [A, B]) if (!levels(T) && engine.ai.has(T.id)) try { await engine.ai.peaks(T.id); } catch (e) { /* it guesses the voice instead */ }
    learnFrom(A, B, tr, k, choicesFor(A, B), true);
    await new Promise(r => setTimeout(r, 0));
  }
  if (taste.count > n) { taste.save(); taste.learn(); if (S.draft && editor.tr) renderPicks(); }
}
// AI stem levels are kept on disk; the picker needs those of the playlist's songs in memory.
async function loadLevels() {
  let more = false;
  for (const T of mixTracks()) if (!levels(T) && engine.ai.has(T.id)) try { more = !!(await engine.ai.peaks(T.id)) || more; } catch (e) { /* it guesses the voice instead */ }
  if (more && S.draft && editor.tr) renderPicks();
}

function transitionAt(i) {
  const ids = S.mix.trackIds;
  const A = S.tracks.get(ids[i]), B = S.tracks.get(ids[i + 1]);
  if (!A || !B) return null;
  const k = keyOf(i);
  if (!S.mix.trans[k]) { S.mix.trans[k] = A === B ? jump(A, A.duration / 3, 2 * A.duration / 3) : autoFor(A, B, i ? S.mix.trans[keyOf(i - 1)] : null); saveMix(); }
  return { A, B, tr: S.mix.trans[k], k };
}

function mixTracks() { return S.mix.trackIds.map(id => S.tracks.get(id)).filter(Boolean); }

// The whole mix as it will play. The open draft stands in for its saved transition, so what you
// hear while editing is what you see.
function fullTimeline() {
  const tracks = mixTracks();
  const trans = [];
  for (let i = 0; i < tracks.length - 1; i++) {
    const t = transitionAt(i);
    trans.push(S.draft && S.draft.k === t.k ? S.draft.tr : t.tr);
  }
  return buildTimeline(tracks, trans, { mixOn: S.mix.mixOn !== false, sync: syncOn(), layers: layerList() });
}

// Shuffled play: a new order each time, with Auto transitions for every new pair.
function shuffledTimeline() {
  const tracks = mixTracks();
  for (let i = tracks.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [tracks[i], tracks[j]] = [tracks[j], tracks[i]]; }
  const trans = tracks.slice(1).map((B, i) => autoFor(tracks[i], B));
  return buildTimeline(tracks, trans, { mixOn: S.mix.mixOn !== false, sync: syncOn() });
}

// Re-run Auto for saved transitions still marked Auto that involve this track.
function refreshAutos(trackId) {
  for (const m of S.mixes) {
    let changed = false;
    for (const [k, tr] of Object.entries(m.trans)) {
      const [a, b] = endsOf(k);
      if (!tr.auto || (a !== trackId && b !== trackId)) continue;
      const A = S.tracks.get(a), B = S.tracks.get(b);
      if (A && B) { m.trans[k] = autoFor(A, B); changed = true; }
    }
    if (changed) db.put('mixes', m);
  }
}

// ---------- library ----------
async function analyseBuffer(buf, keep = null) {
  await new Promise(r => setTimeout(r, 0));
  const a = analyze(buf, keep);
  try { a.key = await detectKey(buf); } catch (e) { console.warn('key detection failed', e); a.key = null; }
  a.pulse = pulseOf(buf, a.bpm, a.firstBeat);
  return a;
}

// meta: optional per-file extras for the track (a name, and where it came from).
// Songs whose audio didn't get saved here (S.lost) keep their place in your mixes, and get it back when
// you add the same file again. `into` is the one whose Add audio button was tapped.
function lostTwin(name, buf, into) {
  const fits = T => T && Math.abs(T.duration - buf.duration) < 0.5;
  if (into) return fits(S.tracks.get(into)) ? into : null;
  return [...S.lost].find(id => fits(S.tracks.get(id)) && S.tracks.get(id).name === name) || null;
}
async function saveAudio(id, name, bytes, type) {
  try {
    await db.putFile(id, bytes, type);
    S.unsaved.delete(id);
    return true;
  } catch (e) {
    console.warn('audio not saved', e);
    S.unsaved.add(id);
    toast(e?.name === 'QuotaExceededError' ? `No room left to save ${name} in this browser. It plays until you close the page.` : `This browser wouldn't save ${name}. It plays until you close the page.`);
    return false;
  }
}
async function addFiles(files, meta = null, into = null) {
  const all = [...files];
  const list = all.filter(f => f.type.startsWith('audio/') || /\.(mp3|m4a|mp4|aac|wav|flac|ogg|opus|aiff?)$/i.test(f.name));
  const added = [];
  if (!list.length) { toast('No audio files found there.'); return added; }
  for (const f of list) {
    const extra = meta?.[all.indexOf(f)] || {};
    const name = extra.name || f.name.replace(/\.[^.]+$/, '');
    S.busy.push(name); renderLibrary();
    try {
      // Read the bytes first: phones hand over a file that may still be in iCloud, and Safari can't always store it as it is.
      const bytes = await f.arrayBuffer().catch(() => { throw new Error('unreadable'); });
      const type = f.type || 'audio/mpeg', buf = await engine.decodeBlob(new Blob([bytes], { type }));
      const twin = lostTwin(name, buf, into);
      if (into && !twin) { toast(`${f.name} isn't the same length as ${S.tracks.get(into)?.name}. Pick the file you added before.`); throw new Error('other song'); }
      if (twin) {
        const T = S.tracks.get(twin);
        const kept = await saveAudio(twin, T.name, bytes, type);
        S.lost.delete(twin);
        if (kept) { saveTrack(T); toast(`${T.name} is back.`); }
        S.busy.splice(S.busy.indexOf(name), 1); renderLibrary();
        continue;
      }
      const a = await analyseBuffer(buf);
      const id = uid();
      const T = { id, name, addedAt: Date.now(), ...(engine.ai.enabled ? { splitDue: true } : {}), ...a, ...(extra.source ? { source: extra.source } : {}) };
      const kept = await saveAudio(id, name, bytes, type);
      if (kept) await db.put('tracks', T);
      S.tracks.set(id, T);
      added.push(id);
      if (kept) toast(`${name}: ${a.bpm.toFixed(1)} BPM · ${a.key ? `${keyName(a.key.camelot, true)} (${a.key.camelot})` : 'key ?'}${gridOk(a) ? '' : ' · no clear beat grid'}`);
    } catch (e) {
      console.error(e);
      if (e.message !== 'other song') toast(e.message === 'unreadable' ? `Couldn't open ${f.name}. If it's in iCloud, download it in the Files app first.` : `Couldn't read ${f.name}. Is it an audio format this browser can play?`);
    }
    S.busy.splice(S.busy.indexOf(name), 1);
    renderLibrary();
  }
  wantAi();
  learnSongs();
  renderSpace();
  if (S.draft) editor.renderDeck3();
  return added;
}

// Ask the ideas server about songs it hasn't been asked about. Those it doesn't have in its catalogue are
// measured in the background, once each, so they get sound matches too. The playlist goes first.
// What the server's model heard is kept with the song.
let learning = false;
async function learnSongs() {
  if (learning || !S.cat?.up) return;
  learning = true;
  try {
    for (;;) {
      const all = [...mixTracks(), ...S.tracks.values()];
      if (await S.cat.learn(all)) renderStrip();
      const T = all.find(t => S.cat.unheard(t) && !S.deaf.has(t.id));
      if (!T) break;
      try {
        await S.cat.listen(T, await engine.peek(T.id));
        if (S.tracks.has(T.id)) saveTrack(T);
      } catch (e) {
        if (!S.cat.up) throw e;
        console.warn('could not listen to', T.name, e); S.deaf.add(T.id);
        renderStrip();
      }
    }
  } catch (e) { console.warn('ideas server:', e.message); renderIdeas(); } finally { S.cat.rest(); learning = false; }
}

// Songs added before key/loudness analysis existed get it in the background, keeping their grid.
async function upgradeOldTracks() {
  const old = [...S.tracks.values()].filter(T => T.analysisVersion !== ANALYSIS_VERSION);
  for (const T of old) {
    S.busy.push(T.name); renderLibrary();
    try {
      const blob = await db.getFile(T.id);
      if (blob) {
        const buf = await engine.decodeBlob(blob);
        const a = await analyseBuffer(buf, gridOk(T) || T.gridBy === 'hand' ? { bpm: T.bpm, firstBeat: T.firstBeat, conf: T.gridConfidence } : null);
        Object.assign(T, a);
        saveTrack(T);
      }
    } catch (e) { console.warn('re-analysis failed for', T.name, e); }
    S.busy.splice(S.busy.indexOf(T.name), 1);
    renderLibrary(); renderStrip();
    if (S.draft) renderEditor();
  }
}

async function deleteTrack(id) {
  const T = S.tracks.get(id);
  if (!(await ask({ title: `Delete "${T.name}"?`, body: 'It is removed from the library and from every mix.', ok: 'Delete', danger: true }))) return;
  stopAll();
  await db.del('files', id); await db.del('tracks', id);
  engine.ai.forget(id).catch(() => {});
  S.tracks.delete(id); S.lost.delete(id); S.unsaved.delete(id); engine.forget(id);
  for (const m of S.mixes) {
    if (m.deck3) m.deck3 = m.deck3.filter(l => l.t !== id && l.host !== id);
    if (m.trackIds.includes(id)) { m.trackIds = m.trackIds.filter(x => x !== id); await db.put('mixes', m); }
  }
  closeEditor(true);
  renderAll();
  renderSpace();
}
// Every song, its stems and the playlists made of them. What Seam learned from your saves stays.
async function deleteAll() {
  const n = S.tracks.size;
  if (!(await ask({ title: `Remove all ${n} songs?`, body: 'Their audio, stems and every playlist and transition made with them are deleted from this browser. This can\'t be undone. Your own music files are not touched.', ok: 'Remove all', danger: true }))) return;
  stopAll();
  clearTimeout(saveTimer);
  closeEditor(true);
  await engine.ai.forgetAll();
  for (const s of ['files', 'tracks', 'mixes']) await db.clear(s);
  S.tracks.clear(); S.lost.clear(); S.unsaved.clear(); S.lib = null;
  engine.free();
  S.mixes.length = 0;
  S.mix = newMix('My mix');
  renderAll();
  renderAiStatus();
  renderSpace();
}
// How much of the disk Seam takes here: songs, stems and the AI models.
async function renderSpace() {
  const el = $('#space');
  el.hidden = !S.tracks.size;
  let used = 0;
  try { used = (await navigator.storage.estimate()).usage || 0; } catch (e) { /* not told */ }
  $('#spaceText').textContent = `${S.tracks.size} song${S.tracks.size === 1 ? '' : 's'}${used ? ` · ${used >= 1e9 ? (used / 1e9).toFixed(1) + ' GB' : Math.round(used / 1e6) + ' MB'} on disk` : ''}`;
}

const signed = n => (n > 0 ? `+${n}` : `−${-n}`);
// mix: as it plays in this mix, not the song's own key.
function keyBadge(T, mix = false) {
  const c = mix ? camelotOf(T) : T.key?.camelot, n = mix ? semisOf(T) : 0;
  return c ? `<span class="key k${c.slice(0, -1)}" title="${keyName(c, true)}${n ? `. Pitch ${signed(n)}: its own key is ${keyName(T.key.camelot, true)} (${T.key.camelot})` : ''}">${keyName(c)} ${c}${n ? ` ${signed(n)}` : ''}</span>` : '<span class="key">—</span>';
}
const gridWarn = T => (gridOk(T) ? '' : '<span class="warn" title="No clear beat grid: transitions with this song are short crossfades">!</span>');

function aiBadge(T) {
  const st = engine.ai.status(T.id);
  const split = (label, title) => (engine.ai.enabled && !S.lost.has(T.id) ? `<button class="aib" data-act="split" title="${title}">${label}</button> ` : '');
  if (!st) return split('Split', 'Split this song into AI stems, once');
  if (st.state === 'done') return `<span class="aib done" title="AI stems ready">AI stems</span> ${st.old ? split('Split again', 'These stems were made the older way. Make cleaner ones') : ''}`;
  if (st.state === 'working') return `<span class="aib work" title="Splitting into AI stems in the background">AI ${Math.round(100 * (st.progress || 0))}%</span> `;
  return '<span class="aib" title="Waiting its turn for AI stems">AI queued</span> ';
}
function renderAiStatus() {
  const el = $('#aiStatus'), m = engine.ai.model, ai = engine.ai;
  $('#aiOn').checked = ai.enabled;
  let t = '';
  if (!ai.enabled) t = 'Off: stems use the quick split.';
  else if (m.state === 'downloading') t = `Downloading the AI stem models, once: ${(m.got / 1e6).toFixed(0)} of ${(Math.max(m.total, m.got) / 1e6).toFixed(0)} MB`;
  else if (m.state === 'starting') t = 'Starting the AI stem model…';
  else if (m.state === 'error') t = `AI stems couldn't start: ${m.error}`;
  else if (ai.current) { const T = S.tracks.get(ai.current.id); t = `${ai.has(ai.current.id) ? 'Cleaner stems for' : 'Splitting'} ${T ? T.name : 'a song'}: ${Math.round(100 * (ai.current.progress || 0))}%${m.backend ? ` (${m.backend === 'webgpu' ? 'GPU' : 'CPU'})` : ''}${ai.queue.length ? ` · ${ai.queue.length} more waiting` : ''}`; }
  else t = ai.done.size ? `${ai.done.size} song${ai.done.size > 1 ? 's' : ''} with AI stems. Songs are split once, when you add them.` : 'Songs are split once, when you add them.';
  el.textContent = t;
  $('#aiRetry').hidden = m.state !== 'error';
}
let aiRender = 0;
engine.ai.on((what, id) => {
  if (what === 'model' || what === 'state') { renderAiStatus(); return; }
  if (what === 'rest') { freeSongs(); renderAiStatus(); renderSpace(); return; }
  if (what === 'done' || what === 'failed' || what === 'full') { const T = S.tracks.get(id); if (T?.splitDue) { delete T.splitDue; saveTrack(T); } }
  if (what === 'full') toast('No room left in this browser for more stems. Remove some songs first.');
  const now = performance.now();
  if (what === 'done' || what === 'failed' || what === 'full' || !engine.ai.current || now - aiRender > 500) { aiRender = now; renderAiStatus(); if (!S.lib || S.play?.kind !== 'lib') renderLibrary(); }
  if (what === 'done') { editor.waves.refresh(id); editor.redraw(); findBeats(); loadLevels(); }
});

function renderLibrary() {
  const el = $('#libList');
  const tracks = [...S.tracks.values()].sort((a, b) => b.addedAt - a.addedAt);
  const busy = new Set(S.busy);
  const L = S.lib;
  el.innerHTML = S.busy.filter(n => !tracks.some(T => T.name === n)).map(n => `<div class="song busy"><span class="n">${esc(n)}</span><span class="m">Analysing tempo, key & loudness…</span></div>`).join('') +
    tracks.map(T => {
      const open = L?.id === T.id, lost = S.lost.has(T.id);
      const playing = open && S.play?.kind === 'lib';
      return `<div class="song ${busy.has(T.name) ? 'busy' : ''} ${open ? 'open' : ''}" data-id="${T.id}">
      <span class="n" title="${esc(T.name)}">${esc(T.name)}</span>
      <span class="m">${aiBadge(T)}${T.source?.kind === 'audius' && T.source.url ? `<a href="${esc(T.source.url)}" target="_blank" rel="noopener" class="src">Audius</a> · ` : ''}${T.bpm.toFixed(1)} BPM${gridWarn(T)} · ${keyBadge(T)} · ${fmtDur(T.duration)}${busy.has(T.name) ? ' · analysing…' : lost ? ' · <span class="dirty">audio missing</span>' : ''}</span>
      <span class="acts">${lost ? '<button data-act="audio" class="primary" title="Pick this song\'s file again. It keeps its place in your mixes.">Add audio</button>' : `<button data-act="stems" class="${open ? 'on' : ''}" title="Listen with stems: mute or solo drums, bass, vocals and other">${playing ? '■' : '▶'} Stems</button>`}<button data-act="add" title="Add to the end of this playlist">+ Playlist</button><button data-act="deck3" class="d3" title="Play it on top of the mix, on Deck 3">Deck 3</button><button data-act="del" title="Delete" aria-label="Delete">✕</button></span>
      ${open ? `<div class="stemrow">
        <div class="stemchips">${STEMS.map(k => `<button data-stem="${k}" class="st ${L.modes[k]}" title="Tap: mute, then solo, then back on">${STEM_LABELS[k]}${L.modes[k] === 'solo' ? ' · solo' : ''}</button>`).join('')}</div>
        <div class="seek" data-seek title="Tap to jump"><div class="fill" style="width:${(100 * (L.pos || 0) / T.duration).toFixed(2)}%"></div></div>
        <span class="lstat muted">${esc(L.status || 'Tap a stem to mute it; tap again to solo it.')}</span>
      </div>` : ''}
    </div>`;
    }).join('') +
    (!tracks.length && !S.busy.length ? '<p class="muted">No songs yet.</p>' : '');
  const empty = !tracks.length && !S.busy.length;
  $('#libHint').hidden = !empty; $('#demoBtn').hidden = !empty;
}

// Stem levels from the chip modes: any solo wins, otherwise muted stems are silent.
function stemLevels(modes) {
  const solo = STEMS.some(k => modes[k] === 'solo');
  return Object.fromEntries(STEMS.map(k => [k, solo ? (modes[k] === 'solo' ? 1 : 0) : modes[k] === 'mute' ? 0 : 1]));
}

async function startLibPreview(id, from) {
  const T = S.tracks.get(id);
  if (!T) return;
  if (!S.lib || S.lib.id !== id) S.lib = { id, modes: Object.fromEntries(STEMS.map(k => [k, 'on'])), pos: 0 };
  S.lib.pos = from ?? S.lib.pos ?? 0;
  if (S.lib.pos >= T.duration - 1) S.lib.pos = 0;
  const play = { kind: 'lib', id, from: S.lib.pos };
  S.play = play;
  renderLibrary();
  try {
    const ok = await engine.previewSong(T, {
      from: S.lib.pos, levels: stemLevels(S.lib.modes),
      onStatus: st => { if (S.lib?.id === id) { S.lib.status = st === 'stems' ? 'Splitting stems…' : ''; setLibStatus(); } },
      onEnd: err => { if (S.play === play) { if (err) toast('Stem split failed: ' + (err.message || err)); stopAll(); } },
    });
    if (!ok && S.play === play) S.play = null;
  } catch (e) {
    if (S.play === play) stopAll();
    cantPlay(e, [T]);
  }
  renderLibrary();
}
function setLibStatus() {
  const el = document.querySelector('.song.open .lstat');
  if (el) el.textContent = S.lib?.status || 'Tap a stem to mute it; tap again to solo it.';
}

$('#libList').addEventListener('click', e => {
  const songEl = e.target.closest('.song');
  const id = songEl?.dataset.id;
  if (!id) return;
  const stem = e.target.closest('[data-stem]')?.dataset.stem;
  if (stem && S.lib?.id === id) {
    const m = S.lib.modes;
    m[stem] = m[stem] === 'on' ? 'mute' : m[stem] === 'mute' ? 'solo' : 'on';
    if (m[stem] === 'solo') for (const k of STEMS) if (k !== stem && m[k] === 'solo') m[k] = 'on'; // one solo at a time
    engine.setStemLevels(stemLevels(m));
    renderLibrary();
    return;
  }
  const seek = e.target.closest('[data-seek]');
  if (seek && S.lib?.id === id) {
    const r = seek.getBoundingClientRect();
    const T = S.tracks.get(id);
    startLibPreview(id, Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * T.duration);
    return;
  }
  const act = e.target.dataset.act;
  if (!act) return;
  if (act === 'audio') { S.addInto = id; $('#fileInput').multiple = false; $('#fileInput').click(); return; }
  if (act === 'stems') {
    if (S.play?.kind === 'lib' && S.play.id === id) { stopAll(); return; }
    startLibPreview(id);
  } else if (act === 'add') {
    S.mix.trackIds.push(id);
    saveMix(); renderStrip(); renderEditor(); pulseSongs();
  } else if (act === 'deck3') addToDeck3(id);
  else if (act === 'split') splitSong(S.tracks.get(id));
  else if (act === 'del') {
    if (S.lib?.id === id) { if (S.play?.kind === 'lib') stopAll(); S.lib = null; }
    deleteTrack(id);
  }
});

// ---------- mixes ----------
function newMix(name) {
  const m = { id: uid(), name, trackIds: [], trans: {}, mixOn: true, createdAt: Date.now() };
  S.mixes.push(m);
  db.put('mixes', m);
  return m;
}
async function selectMix(m) {
  if (!(await confirmDiscard())) { renderMixSelect(); return; }
  stopAll();
  S.mix = m; S.draft = null; S.sel = null; lastSel = 0; S.reorderUndo = null;
  try { localStorage.setItem('seam.mix', m.id); } catch (e) { /* private mode */ }
  renderAll();
  pulseSongs();
}

function renderMixSelect() {
  $('#mixSelect').innerHTML = S.mixes.map(m => `<option value="${m.id}" ${m === S.mix ? 'selected' : ''}>${esc(m.name)}</option>`).join('');
  $('#mixOn').checked = S.mix.mixOn !== false;
}
$('#mixSelect').addEventListener('change', e => selectMix(S.mixes.find(m => m.id === e.target.value)));
$('#newMix').addEventListener('click', async () => {
  const name = await ask({ title: 'New mix', input: `Mix ${S.mixes.length + 1}`, ok: 'Create' });
  if (name) selectMix(newMix(name));
});
$('#renameMix').addEventListener('click', async () => {
  const name = await ask({ title: 'Rename mix', input: S.mix.name, ok: 'Rename' });
  if (name) { S.mix.name = name; saveMix(); renderMixSelect(); }
});
$('#deleteMix').addEventListener('click', async () => {
  if (!(await ask({ title: `Delete the mix "${S.mix.name}"?`, body: 'Songs stay in the library.', ok: 'Delete mix', danger: true }))) return;
  await db.del('mixes', S.mix.id);
  S.mixes = S.mixes.filter(m => m !== S.mix);
  S.draft = null;
  selectMix(S.mixes[0] || newMix('My mix'));
});
$('#exportMix').addEventListener('click', () => {
  const data = {
    app: 'seam', version: 2, name: S.mix.name, mixOn: S.mix.mixOn !== false,
    tracks: S.mix.trackIds.map(id => { const T = S.tracks.get(id); return T && { id, name: T.name, bpm: T.bpm, firstBeat: T.firstBeat, duration: T.duration, key: camelotOf(T) }; }).filter(Boolean),
    trans: S.mix.trans, deck3: layersOf(), sync: S.mix.sync, pitch: S.mix.pitch,
  };
  ask({
    title: 'Export mix',
    body: 'Copy this text and save it as a .json file. Use Import to load it back; the songs need to be in the library.',
    text: JSON.stringify(data),
    ok: 'Done',
    extra: {
      label: 'Copy',
      run: (ta, btn) => {
        navigator.clipboard.writeText(ta.value).then(() => { btn.textContent = 'Copied'; })
          .catch(() => { ta.select(); btn.textContent = 'Press ⌘C / Ctrl+C'; });
      },
    },
  });
});
$('#importMix').addEventListener('change', async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (data.app !== 'seam') throw new Error('not a Seam mix file');
    const lib = [...S.tracks.values()];
    const idMap = {};
    const missing = [];
    for (const t of [...data.tracks]) {
      const hit = S.tracks.get(t.id) || lib.find(x => x.name === t.name && Math.abs(x.duration - t.duration) < 2);
      if (hit) idMap[t.id] = hit.id; else missing.push(t.name);
    }
    const m = newMix(data.name + ' (imported)');
    m.mixOn = data.mixOn !== false;
    m.trackIds = data.tracks.map(t => idMap[t.id]).filter(Boolean);
    m.deck3 = (data.deck3 || []).filter(l => idMap[l.host] && S.tracks.has(l.t)).map(l => ({ ...l, host: idMap[l.host] }));
    if (data.sync) m.sync = data.sync;
    if (data.pitch) m.pitch = Object.fromEntries(Object.entries(data.pitch).filter(([id]) => idMap[id]).map(([id, n]) => [idMap[id], n]));
    let bad = 0;
    for (const [k, tr0] of Object.entries(data.trans || {})) {
      const [a, b] = endsOf(k);
      if (!idMap[a] || !idMap[b]) continue;
      const tr = migrateTransition(tr0);
      if (validateTransition(tr).length) { bad++; continue; } // invalid ones fall back to Auto
      m.trans[pairKey(idMap[a], idMap[b]) + (/#\d+$/.exec(k)?.[0] || '')] = tr;
    }
    await db.put('mixes', m);
    S.draft = null;
    selectMix(m);
    if (missing.length) toast(`Add these songs to the library, then import again: ${missing.join(', ')}`);
    else if (bad) toast(`${bad} transition(s) in the file were invalid and were replaced with Auto.`);
  } catch (err) {
    toast("Couldn't import: " + err.message);
  }
});

$('#mixOn').addEventListener('change', e => {
  stopAll();
  S.mix.mixOn = e.target.checked; // the saved transitions stay; turning it back on restores them
  saveMix(); renderStrip();
});

// ---------- playlist ----------
function renderStrip() {
  const el = $('#strip');
  const ids = S.mix.trackIds;
  document.body.classList.toggle('nosongs', !ids.length);
  const on = S.mix.mixOn !== false;
  $('#mixState').textContent = !ids.length ? '' : on ? `${ids.length} songs` : `${ids.length} songs · Mix is off, songs play back to back`;
  const twice = new Set(ids).size < ids.length;
  $('#reorderBtn').disabled = ids.length < 3 || twice;
  if (twice) $('#reorderBtn').title = 'A song comes back in this playlist, so its order is yours to change.'; else $('#reorderBtn').title = REORDER;
  $('#undoReorder').hidden = !S.reorderUndo;
  $('#buildOn').checked = S.mix.build !== false;
  $('#ideasBtn').hidden = !S.cat;
  $('#ideasBtn').disabled = !ids.length;
  learnSongs();
  renderIdeas();
  applyTempo();
  $('#syncOn').checked = syncOn();
  if (!ids.length) { el.innerHTML = '<div class="empty" style="padding:14px">Add songs from the library with <b>+ Playlist</b>.</div>'; return; }
  let html = '';
  ids.forEach((id, i) => {
    const T = S.tracks.get(id);
    if (!T) return;
    const cls = S.sel != null && (i === S.sel || i === S.sel + 1) ? `sel k${i % 2}` : '';
    html += `<div class="card ${cls}" data-i="${i}">
      <span class="n" title="${esc(T.name)}">${i + 1}. ${ids.indexOf(id) < i ? '<i title="This song comes back here">↩</i> ' : ''}${esc(T.name)}</span>
      <span class="m">${tempoBtn(T)}${gridWarn(T)} · ${keyBadge(T, true)} · <button class="energy ${T.energySet ? 'chg' : ''}" data-act="energy" title="${T.energySet ? 'Energy, as you set it' : "Energy, 1 calm to 10 full on: Seam's estimate from the drums, tempo and loudness"}. Click to change it.">⚡${energy10(T)}</button> ${layersOf().some(l => l.host === id) ? ' · <span class="on3" title="Something plays on top of this song">3</span>' : ''}</span>
      <span class="acts"><button data-act="left" ${i === 0 ? 'disabled' : ''} title="Move earlier">◀</button><button data-act="right" ${i === ids.length - 1 ? 'disabled' : ''} title="Move later">▶</button><button data-act="rm" title="Remove from playlist">✕</button></span>
    </div>`;
    if (i < ids.length - 1) {
      const t = transitionAt(i);
      let label = '';
      if (t) {
        const tm = transitionTiming(t.A, t.B, t.tr, undefined, syncOn());
        label = t.A === t.B ? `Jump · ${tm.D < 1.5 ? 'cut' : `${tm.D.toFixed(1)} s`}` : `${tm.sync ? '⇄ ' : ''}${t.tr.auto ? 'Auto' : 'Custom'} · ${!tm.secs ? `${tm.D.toFixed(1)} s` : hasGap(t.tr) ? gapName(t.tr) : `${tm.D.toFixed(1)} s fade`}`;
      }
      html += `<button class="chip ${i === S.sel ? 'on' : ''} ${on ? '' : 'off'} " data-sel="${i}" title="Edit this transition">${esc(label)}</button>`;
    }
  });
  el.innerHTML = html;
}
function tempoBtn(T) {
  const r = rhoOf(T), pct = (r - 1) * 100;
  const tip = `Tempo: its own is ${T.bpm.toFixed(1)} BPM. Click to speed it up or slow it down (key stays the same).`;
  return `<button class="tempo ${Math.abs(pct) > 0.05 ? 'chg' : ''}" data-act="tempo" title="${esc(tip)}">${playBpm(T).toFixed(1)} BPM${Math.abs(pct) > 0.05 ? ` <i>${pct > 0 ? '+' : ''}${pct.toFixed(1)}%</i>` : ''}</button>`;
}

// Plays song T at r times its own speed in this mix. Its transitions keep their place in both songs.
function setTempo(T, r) {
  const was = rhoOf(T);
  S.mix.tempo = S.mix.tempo || {};
  r = clampRho(r);
  if (Math.abs(r - 1) < 1e-4) delete S.mix.tempo[T.id]; else S.mix.tempo[T.id] = Math.round(T.bpm * r * 100) / 100;
  applyTempo();
  const now = rhoOf(T);
  if (now === was) return;
  const drafts = S.draft ? [S.draft.tr, ...editor.undo.map(u => u.tr)].map(tr => [S.draft.k, tr]) : [];
  for (const [k, tr] of [...Object.entries(S.mix.trans), ...drafts]) {
    const [a, b] = endsOf(k);
    if (a === T.id) keepPlace(tr, 'a', was, now, rhoOf(S.tracks.get(b)));
    if (b === T.id) keepPlace(tr, 'b', was, now);
  }
}
// The tempo control for one song: a ±20% fader, a BPM box, Reset, and Sync (to the song before).
function openTempo(i, anchor) {
  const T = S.tracks.get(S.mix.trackIds[i]);
  if (!T) return;
  const pop = $('#tempoPop');
  const prev = i > 0 ? S.tracks.get(S.mix.trackIds[i - 1]) : null;
  const render = () => {
    const bpm = playBpm(T), pct = (rhoOf(T) - 1) * 100;
    pop.innerHTML = `<div class="th"><b>${esc(T.name)}</b><button class="x" data-t="close" title="Close">✕</button></div>
      <p class="muted">Own tempo ${T.bpm.toFixed(1)} BPM. The key stays the same.</p>
      <div class="tr"><input type="range" id="tpRange" min="${-MAX_TEMPO * 100}" max="${MAX_TEMPO * 100}" step="0.1" value="${pct.toFixed(1)}">
      <label><input type="number" id="tpBpm" step="0.1" min="40" max="250" value="${bpm.toFixed(1)}"> BPM</label><span class="pct">${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%</span></div>
      <div class="tb">
        <button data-t="reset">Reset</button>
        ${prev && gridOk(prev) && gridOk(T) ? `<button data-t="sync" title="Match the tempo of ${esc(prev.name)} (${playBpm(prev).toFixed(1)} BPM), so they mix without stretching">⇄ Sync to previous</button>` : ''}
      </div>`;
  };
  const setRho = r => setTempo(T, r);
  render();
  pop.hidden = false;
  const box = anchor.getBoundingClientRect();
  pop.style.left = Math.max(8, Math.min(window.innerWidth - 330, box.left)) + 'px';
  pop.style.top = (box.bottom + 6 + window.scrollY) + 'px';
  pop.oninput = e => {
    if (e.target.id === 'tpRange') {
      tempoMoving(T, 1 + e.target.value / 100);
      if (!editor.live && editor.tr) { editor.recalc(); editor.draw(); }
      editor.tempoHeads();
      pop.querySelector('#tpBpm').value = playBpm(T).toFixed(1);
      const pct = (rhoOf(T) - 1) * 100;
      pop.querySelector('.pct').textContent = `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`;
    }
  };
  pop.onchange = e => {
    if (e.target.id === 'tpRange') tempoChanged();
    if (e.target.id === 'tpBpm') {
      const b = +e.target.value;
      if (!(b >= 40 && b <= 250)) return;
      setRho(b / T.bpm);
      render(); tempoChanged();
    }
  };
  pop.onclick = e => {
    const t = e.target.closest('[data-t]')?.dataset.t;
    if (t === 'close') { pop.hidden = true; return; }
    if (t === 'reset') setRho(1);
    if (t === 'sync') setRho(pickRate(playBpm(prev), T.bpm).r);
    if (t) { render(); tempoChanged(); }
  };
}
document.addEventListener('pointerdown', e => {
  const pop = $('#tempoPop');
  if (!pop.hidden && !pop.contains(e.target) && !e.target.closest('[data-act="tempo"]')) pop.hidden = true;
});
$('#syncOn').addEventListener('change', e => {
  S.mix.sync = { on: e.target.checked };
  $('#tempoPop').hidden = true;
  applyTempo(); tempoChanged();
  if (!e.target.checked) return;
  const ts = mixTracks(), off = [...new Set(ts.slice(1).map((B, i) => syncMatch(ts[i], B)).filter(m => !m.ok).map(m => m.why))];
  toast(`Beat sync on: each song eases to the next one's tempo just before they mix.${off.length ? ` Not where ${off.join(', or ')}: use Grid on its deck to set its beat.` : ''}`);
});

$('#strip').addEventListener('click', async e => {
  const sel = e.target.closest('[data-sel]')?.dataset.sel;
  if (sel != null) {
    await openEditor(+sel);
    if (S.play?.kind === 'mix' && !S.play.shuffled && S.sel === +sel) { const vs = fullTimeline(); startMix(markTime(vs), vs); }   // while playing: hear it
    return;
  }
  if (e.target.closest('[data-act="tempo"]')) { openTempo(+e.target.closest('.card').dataset.i, e.target.closest('[data-act="tempo"]')); return; }
  const act = e.target.dataset.act;
  const card = e.target.closest('.card');
  if (!act || !card) return;
  if (act === 'energy') {
    const T = S.tracks.get(S.mix.trackIds[+card.dataset.i]);
    const v = await ask({ title: `Energy of ${T.name}`, body: 'From 1 (calm) to 10 (full on). Low to high uses it to order the set. Clear the box to go back to Seam\'s estimate.', input: String(energy10(T)), ok: 'Save' });
    if (v === null && $('#dlg').returnValue !== 'ok') return;
    const n = Math.round(Number(v));
    if (v && !(n >= 1 && n <= 10)) { toast('Energy goes from 1 to 10.'); return; }
    if (v) T.energySet = n; else delete T.energySet;
    saveTrack(T); renderStrip();
    return;
  }
  if (!(await confirmDiscard())) return;
  const i = +card.dataset.i, gone = S.mix.trackIds[i];
  stopAll();
  changeList(S.mix, l => {
    if (act === 'left') [l[i - 1], l[i]] = [l[i], l[i - 1]];
    if (act === 'right') [l[i + 1], l[i]] = [l[i], l[i + 1]];
    if (act === 'rm') l.splice(i, 1);
  });
  if (act === 'rm') { if (!S.mix.trackIds.includes(gone)) S.mix.deck3 = layersOf().filter(l => l.host !== gone); }
  S.reorderUndo = null;
  closeEditor(true);
  saveMix(); renderStrip(); renderEditor();
});

// How alike the playlist's songs sound, or null if the ideas server can't say.
async function soundOf() {
  if (!S.cat?.up) return null;
  try { return await S.cat.sounds(mixTracks()); } catch (e) { console.warn('ideas server:', e.message); return null; }
}
$('#buildOn').addEventListener('change', e => { S.mix.build = e.target.checked; saveMix(); });
$('#reorderBtn').addEventListener('click', async () => {
  if (!(await confirmDiscard())) return;
  const mix = S.mix, before = mix.trackIds.slice(), sound = await soundOf();
  if (S.mix !== mix || mix.trackIds.join() !== before.join()) return; // changed while the server was thinking
  stopAll();
  const build = S.mix.build !== false;
  const next = (build ? lowToHigh(mixTracks(), energy, sound) : smartReorder(mixTracks(), sound)).map(T => T.id);
  if (next.join() === before.join()) { toast('This order already flows best.'); return; }
  S.reorderUndo = before;
  S.mix.trackIds = next;
  closeEditor(true);
  saveMix(); renderStrip(); renderEditor();
  toast(build ? 'Reordered from low to high energy.' : sound ? 'Reordered by tempo, key, energy and how alike the songs sound.' : 'Reordered by tempo, key and energy.');
});
$('#undoReorder').addEventListener('click', () => {
  if (!S.reorderUndo) return;
  stopAll();
  S.mix.trackIds = S.reorderUndo; S.reorderUndo = null;
  closeEditor(true);
  saveMix(); renderStrip(); renderEditor();
});

// ---------- mixing ideas ----------
// What to play after a song (or between two), from the ideas server. Ideas you already have in the
// library go straight into the playlist; the others link to where you can hear them.
const DIRS = [['keep', 'Keep the energy'], ['lift', 'Lift it'], ['cool', 'Cool it down']];
function renderIdeas() {
  const el = $('#ideas'), ids = S.mix.trackIds;
  $('#ideasBtn').classList.toggle('on', !!S.ideas);
  el.hidden = !S.ideas || !S.cat || !ids.length;
  if (el.hidden) return;
  const at = S.ideas.at = Math.min(S.ideas.at, ids.length - 1);
  const A = S.tracks.get(ids[at]), next = S.tracks.get(ids[at + 1]) || null;
  if (!A) { el.hidden = true; return; }
  // The answer is kept until something it depends on changes.
  const q = { next, dir: S.ideas.dir, skip: mixTracks(), library: [...S.tracks.values()] };
  const ask = JSON.stringify([A.id, next?.id, q.dir, ids, [A, ...q.library].map(T => [S.cat.tag(T), T.bpm, T.gridConfidence, camelotOf(T)])]);
  if (S.ideas.ask !== ask) {
    const mine = S.ideas;
    mine.ask = ask; mine.failed = false;
    (S.cat.up ? Promise.resolve() : S.cat.connect().then(() => { learnSongs(); })).then(() => S.cat.ideas(A, q))
      .then(r => { if (mine.ask === ask) mine.got = r; }, e => { console.warn('ideas server:', e.message); if (mine.ask === ask) mine.failed = true; })
      .then(() => { if (S.ideas === mine && mine.ask === ask) renderIdeas(); });
  }
  const { known, heard, list } = S.ideas.got || { list: null };
  const waiting = list && !known && S.cat.unheard(A) && !S.deaf.has(A.id);
  const opts = ids.map((id, i) => `<option value="${i}" ${i === at ? 'selected' : ''}>${i + 1}. ${esc(S.tracks.get(id)?.name || '')}</option>`).join('');
  el.innerHTML = `<div class="ih"><label>After <select id="ideasAt">${opts}</select></label>
      ${next ? `<span class="muted">and into ${esc(next.name)}</span>` : ''}
      ${known ? `<span class="seg" role="group" aria-label="Energy">${DIRS.map(([k, l]) => `<button data-dir="${k}" class="${S.ideas.dir === k ? 'on' : ''}" aria-pressed="${S.ideas.dir === k}">${l}</button>`).join('')}</span>` : ''}
      <span class="spacer"></span><button data-close title="Close" aria-label="Close ideas">✕</button></div>
    ${S.ideas.failed || !list ? '' : heard ? '<p class="muted heard">Matched by listening to it, as its name isn\'t in the catalogue.</p>'
      : waiting ? '<p class="note" role="status">Listening to this song… Until then these match its tempo and key only.</p>'
      : known ? '' : `<p class="note">Seam couldn't listen to this song, so these match its tempo and key only, not its sound. Naming the file "Artist - Title" helps Seam find it in the catalogue.</p>`}
    ${S.ideas.failed ? '<p class="note" role="alert">Couldn\'t reach the ideas server. <button data-retry>Try again</button></p>' : !list ? '<p class="muted" role="status">Finding songs that fit…</p>' : list.length ? `<ol class="il">${list.map(o => {
      const pct = o.stretch * 100;
      const tempo = o.beat ? `${o.bpm.toFixed(1)} BPM${Math.abs(pct) >= 0.1 ? ` (${pct > 0 ? '+' : ''}${pct.toFixed(1)}%)` : ''}` : 'no beat match';
      return `<li><div class="it"><b title="${esc(o.title)}">${esc(o.title)}</b><span class="muted" title="${esc(o.artists)}">${esc(o.artists || 'From your library')}</span></div>
        <div class="iw"><span>${esc(o.how[0].toUpperCase() + o.how.slice(1))}</span><span class="muted">${tempo} · <span class="key k${esc(o.camelot.slice(0, -1))}">${esc(o.camelot ? `${keyName(o.camelot)} ${o.camelot}` : '—')}</span> ${keyWords(o.key)} · ${feel(o)}${o.sound != null ? ` · ${Math.round(100 * Math.max(0, o.sound))}% sound match` : ''}</span></div>
        ${o.own ? `<button class="primary" data-own="${o.own.id}" title="It's in your library: put it here in the playlist">+ Add here</button>` : o.url ? `<a class="btn" href="${esc(o.url)}" target="_blank" rel="noopener" title="Hear it. To mix it, add its audio file to the library.">Listen ↗</a>` : ''}</li>`;
    }).join('')}</ol>` : '<p class="muted">Nothing in the catalogue fits that. Try another energy.</p>'}`;
}
$('#ideasBtn').addEventListener('click', () => {
  S.ideas = S.ideas ? null : { at: S.sel != null ? S.sel : S.mix.trackIds.length - 1, dir: 'keep' };
  renderIdeas();
});
$('#ideas').addEventListener('change', e => { if (e.target.id === 'ideasAt') { S.ideas.at = +e.target.value; S.ideas.got = null; renderIdeas(); } });
$('#ideas').addEventListener('click', async e => {
  if (e.target.closest('[data-close]')) { S.ideas = null; renderIdeas(); return; }
  if (e.target.closest('[data-retry]')) { S.ideas.ask = null; renderIdeas(); return; }
  const dir = e.target.closest('[data-dir]')?.dataset.dir;
  if (dir) { S.ideas.dir = dir; renderIdeas(); return; }
  const own = e.target.closest('[data-own]')?.dataset.own;
  if (!own || !(await confirmDiscard())) return;
  stopAll();
  changeList(S.mix, l => l.splice(S.ideas.at + 1, 0, { id: own }));
  S.reorderUndo = null;
  S.ideas.at++;
  closeEditor(true);
  saveMix(); renderStrip(); renderEditor();
});

// ---------- editor ----------
const editor = new Editor($('#editor'), {
  sync: () => syncOn(),
  onChange: () => { markDirty(); renderControls(); },
  onTrackChange: T => { if (T.rho) setTempo(T, T.rho); regrid(T); T.gridBy = 'hand'; delete T.pulse; saveTrack(T); refreshAutos(T.id); renderLibrary(); renderStrip(); renderControls(); },
  onSeekMix: t => seekMix(t),
  onTempo: (T, r) => tempoMoving(T, r),
  onTempoDone: () => tempoChanged(),
  onStem: (T, k) => toggleStem(T, k),
  onPitch: (T, n) => setPitch(T, n),
  // This mix's windows in a song, for the whole-song waveforms.
  windows: () => {
    if (S.mix.mixOn === false || S.mix.trackIds.length < 3) return null;
    const vs = S.play?.kind === 'mix' && editor.live ? S.play.voices : fullTimeline(), open = editor.live ? vs.indexOf(editor.live.vA) : S.sel;
    return T => ({ open, list: windowsIn(vs, T.id), off: S.mix.trackIds.filter(id => id === T.id).length > 1 ? silentIn(vs, T) : null });
  },
  onWindow: i => openEditor(i),
  onTempoBox: (T, at) => openTempo(S.mix.trackIds.indexOf(T.id), at),
  getStemPeaks: id => engine.ai.peaks(id),
  library: () => [...S.tracks.values()].sort((a, b) => a.name.localeCompare(b.name)),
  onAddLayer: id => addToDeck3(id),
  onLayers: () => { S.mix.deck3 = editor.layers; saveMix(); renderStrip(); playLayers(); },
});
editor.liveLoop = () => engine.loopRange;
$('#editor').addEventListener('lengthchange', () => { markDirty(); renderControls(); });
$('#editor').addEventListener('selpoint', () => renderCurveBar());

function markDirty() {
  if (!S.draft) return;
  S.draft.dirty = true;
  $('#edDirty').hidden = false;
  $('#edSave').disabled = false;
}

async function confirmDiscard() {
  if (!S.draft?.dirty) return true;
  const save = await ask({ title: 'Save your changes to this transition?', body: 'You have edits that are not saved yet.', ok: 'Save', cancel: 'Discard' });
  if (save) saveDraft(); else S.draft.dirty = false;
  return true;
}

async function openEditor(i) {
  if (S.sel === i && S.draft) return;
  if (!(await confirmDiscard())) return;
  const t = transitionAt(i);
  if (!t) return;
  S.sel = i;
  S.draft = { k: t.k, tr: cloneTr(t.tr), dirty: false };
  editor.setCustomize(null);
  closeSheet();
  renderStrip(); renderEditor();
  const strip = $('#strip'), chip = strip.querySelector('.chip.on');
  if (chip) strip.scrollLeft += chip.getBoundingClientRect().left + chip.offsetWidth / 2 - strip.getBoundingClientRect().left - strip.clientWidth / 2;
}

// ---------- more windows, and jumps ----------
const REORDER = $('#reorderBtn').title;
function renderWindowMenu() {
  const { A, B } = editor, el = $('#winMenu .menu-pop'), one = A === B, x = n => esc(n.length > 24 ? n.slice(0, 22).trim() + '…' : n);
  el.innerHTML = `${one ? '' : `<button data-win="back"><b>Another window</b><span>Back to ${x(A.name)}, then into ${x(B.name)} again</span></button>`}
    <button data-win="jumpA"><b>Jump inside ${x(A.name)}</b><span>Cut from one part of it to another, on the beat</span></button>
    ${one ? '' : `<button data-win="jumpB"><b>Jump inside ${x(B.name)}</b><span>Cut from one part of it to another, on the beat</span></button>`}
    ${removable(S.mix.trackIds, S.sel) ? `<hr><button data-win="rm" class="danger-t"><b>Remove this ${one ? 'jump' : 'window'}</b></button>` : ''}`;
}
$('#winMenu').addEventListener('click', async e => {
  const act = e.target.closest('[data-win]')?.dataset.win, i = S.sel;
  if (!act || !S.draft) return;
  $('#winMenu').open = false;
  const { A, B } = editor, tr = S.draft.tr, ids = S.mix.trackIds, tm = editor.timing;
  if (act === 'rm' && !(await ask({ title: `Remove this ${A === B ? 'jump' : 'window'}?`, body: 'Its settings go with it. The songs and your other windows stay.', ok: 'Remove' }))) return;
  const [at, n] = (act === 'rm' && removable(ids, i)) || [];
  let add = null;
  if (act === 'back') { add = thereAndBack(A, B, tr, syncOn()); if (add.why) { toast(`${add.why}.`); return; } }
  if (S.draft.dirty && act !== 'rm' && !saveDraft()) return;
  S.draft.dirty = false;
  stopAll();
  let open = i;
  changeList(S.mix, l => {
    if (act === 'rm') { l.splice(at, n); open = Math.max(0, Math.min(at, l.length - 2)); }
    else if (act === 'back') { l.splice(i + 1, 0, { id: B.id, next: A.id, tr: add.back }, { id: A.id, next: B.id, tr: add.again }); open = i + 1; }
    else if (act === 'jumpA') {                     // from the marker, if it is on this song before it leaves
      const bar = 240 / A.bpm, end = tr.aOut - 4 * bar, mark = editor.mark < 0 ? posAt(editor.vA, editor.base + editor.mark) : 0;
      const from = mark > editor.from + 2 * bar && mark < end ? mark : Math.max(editor.from + 4 * bar, end - 16 * bar);
      l.splice(i, 0, { ...l[i], tr: jump(A, from, Math.max(from, end)), next: A.id });
    } else {                                        // 8 bars after it came in, on by 8 bars
      const bar = 240 / B.bpm, p = tr.bIn + tm.D * tm.r + 8 * bar;
      l.splice(i + 1, 0, { id: B.id, next: B.id, tr: jump(B, p, p + 8 * bar) }); open = i + 1;
    }
  });
  S.reorderUndo = null;
  closeEditor(true);
  saveMix(); renderStrip();
  if (S.mix.trackIds.length > 1) await openEditor(open);
  renderEditor(); editor.fit();
  if (act !== 'rm') toast(act === 'back' ? 'Two windows added. Drag them on the waveforms on top.' : 'Jump added. Drag its yellow marks on top to set where the song leaves and where it lands.');
});

let lastSel = 0; // the transition to show again after the playlist changed
function closeEditor(force = false) {
  if (!force && S.draft?.dirty) return;
  if (S.sel != null) lastSel = S.sel;
  S.sel = null; S.draft = null;
  editor.clear();
}

function saveDraft() {
  if (!S.draft) return;
  const errs = validateTransition(S.draft.tr);
  if (errs.length) { toast('Not saved: ' + errs.join(', ')); return false; }
  if (S.draft.tr.dj && S.draft.dirty) delete S.draft.tr.dj; // edited by hand: yours now
  if (S.draft.dirty && editor.tr && editor.A !== editor.B && !/#/.test(S.draft.k)) learnFrom(editor.A, editor.B, S.draft.tr, S.draft.k, offers());
  S.mix.trans[S.draft.k] = cloneTr(S.draft.tr);
  S.draft.dirty = false;
  saveMix();
  $('#edDirty').hidden = true;
  $('#edSave').disabled = true;
  renderPicks();
  renderStrip();
  return true;
}

$('#edSave').addEventListener('click', () => { if (saveDraft()) toast('Transition saved.'); });
$('#edUndo').addEventListener('click', () => { if (!editor.popUndo()) toast('Nothing to undo.'); });

function renderEditor() {
  const ids = S.mix.trackIds;
  const ok = S.draft && S.sel != null && S.sel < ids.length - 1 && transitionAt(S.sel)?.k === S.draft.k;
  if (!ok && S.draft) { S.draft = null; S.sel = null; }
  if (!ok && ids.length > 1) { openEditor(Math.min(lastSel, ids.length - 2)); return; } // the decks always show a transition
  $('#editor').style.display = ok || ids.length ? '' : 'none';
  $('#editor').classList.toggle('solo', !ok);
  $('#emptyEd').style.display = ok ? 'none' : '';
  if (!ok) {
    $('#emptyEd').innerHTML = S.tracks.size < 2
      ? '<b>Add at least two songs</b> to the library: use <b>+ Add songs</b> or drop files here.'
      : ids.length < 2 ? '<b>Put two songs in the playlist</b> with <b>+ Playlist</b> to get a transition between them.'
        : '';
    return;
  }
  const { A, B } = transitionAt(S.sel);
  $('#edSub').textContent = A === B ? `Jump inside song ${S.sel + 1}` : `Song ${S.sel + 1} → ${S.sel + 2}`;
  $('#edDirty').hidden = !S.draft.dirty;
  $('#edSave').disabled = !S.draft.dirty;
  // A song that came in just before can only leave once its own window is over.
  const was = S.sel ? transitionAt(S.sel - 1) : null, wt = was && transitionTiming(was.A, was.B, was.tr, undefined, syncOn());
  const from = was && new Set(ids).size < ids.length ? was.tr.bIn + wt.D * wt.r + 0.5 : 0;
  editor.set(A, B, S.draft.tr, { keepView: true, deck: S.sel % 2, layers: layersOf(), songs: S.tracks, from });
  renderWindowMenu();
  renderControls();
}

// Everything around the canvas that depends on the draft.
function renderControls() {
  if (!S.draft || !editor.tr) return;
  const { A, B } = editor;
  const tr = S.draft.tr;
  const tm = transitionTiming(A, B, tr, undefined, syncOn());
  const plain = beatMatchable(A, B), m = syncOn() && !plain.ok && tr.tempoMatch !== false ? syncMatch(A, B) : plain;

  // No preset buttons: Auto, or build it yourself from the ingredients below.
  $('#presets').hidden = !!removable(S.mix.trackIds, S.sel);   // Auto doesn't know about your other windows
  $('#presets').innerHTML = `<button data-p="auto" class="${tr.auto ? 'on' : ''}" title="Pick position, length and style from both songs' analysis">Auto</button>` +
    `<span class="custom ${!tr.auto ? 'on' : ''}" title="Your own mix: set each ingredient below, drag the window, draw curves">Custom</span>`;

  renderPicks();
  $('#noGrid').textContent = m.ok ? '' : 'No beat-match';
  $('#noGrid').title = m.ok ? '' : m.why;
  const lock = lockState(A, B, tr, tm);
  $('#ings').innerHTML = `<button class="ing ${sheetIng === 'beat' ? 'open' : ''}" data-ing="beat" style="--c:#ffd36e"><span class="il">Beat</span><span class="is"><span class="lock ${lock.state}">${esc(lock.short)}</span></span></button>` + ING_KEYS.filter(k => !INGREDIENTS[k].hidden).map(ing => {
    const I = INGREDIENTS[ing], key = tr.styles[ing] ?? 'none', st = I.styles[key];
    const edited = I.params.some(k => tr.curves?.[k]);
    const loop = ing === 'loop' && loopOf(tr);
    const label = loop ? `${loop.halving ? 'Halving from ' : ''}${beatsLabel(loop.beats)} beat${loop.beats === 1 ? '' : 's'}${loop.times ? ` ×${loop.times}` : ''}${tr.loopKey && keyShift(A, B) ? ` → ${camelotOf(B)}` : ''}` : ing === 'cut' && chopOf(tr) ? chopSides(chopOf(tr)) : st?.label || '';
    return `<button class="ing ${sheetIng === ing ? 'open' : ''} ${key !== 'none' ? 'set' : ''}" data-ing="${ing}" style="--c:${I.color}">
      <span class="il">${I.label}${edited ? ' · drawn' : ''}</span><span class="is">${esc(label)}</span></button>`;
  }).join('');
  $('.canvasWrap').classList.toggle('curves', !!editor.ing);
  if (sheetIng) renderSheet();
  renderLoopBar();
  renderCurveBar();
}

// The three ways the picker would join these two songs, best first.
function renderPicks() {
  const list = offers(), tr = S.draft.tr, n = taste.count;
  $('#picks').hidden = !list.length;
  if (!list.length) return;
  $('#picks').innerHTML = `<div class="pickh"><span>For these two songs</span><span class="small">${n ? `${taste.weight ? 'Learned from' : 'Learning from'} ${n} save${n > 1 ? 's' : ''} <button data-forget title="Forget what your saves taught the picker">Forget</button>` : 'Save the ones you like and it learns your taste'}</span></div>` +
    list.map((o, i) => {
      const tm = transitionTiming(editor.A, editor.B, o.tr, undefined, syncOn());
      return `<button class="pick ${samePlan(o.tr, tr) ? 'on' : ''}" data-pick="${i}"><b>${esc(title(o.tr))}</b><span class="when">${fmtDur(o.tr.aOut)} → ${fmtDur(Math.max(0, o.tr.bIn))} · ${tm.D.toFixed(tm.D < 10 ? 1 : 0)} s</span><span class="why">${esc(o.why)}</span></button>`;
    }).join('');
}
$('#picks').addEventListener('click', e => {
  if (!S.draft) return;
  const f = e.target.closest('[data-forget]');
  if (f) {
    if (!f.dataset.sure) { f.dataset.sure = '1'; f.textContent = 'Forget all?'; return; }
    taste.forget(); offered.key = ''; renderPicks(); toast('Forgotten. The picker starts from its own judgement again.');
    return;
  }
  const o = offers()[e.target.closest('[data-pick]')?.dataset.pick];
  if (o) usePlan({ ...cloneTr(o.tr), auto: false });
});
function usePlan(tr) {
  editor.pushUndo();
  for (const key of Object.keys(S.draft.tr)) delete S.draft.tr[key];
  Object.assign(S.draft.tr, tr);
  editor.fit();
  editor.changed();
}

// How the two songs' beats meet in this transition, in a few words and in full.
function lockState(A, B, tr, tm) {
  const s = tm.sync, a = playBpm(A), b = playBpm(B), pct = x => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
  if (!tm.matched) {
    if (hasGap(tr)) return { state: 'no', short: 'Clean break', full: 'One song stops, then the other starts, so there are no beats to line up. Pick another Volume style to overlap them.' };
    return { state: 'no', short: 'Not locked', full: `Not beat-matched: ${tm.why || 'this is a plain fade'}.` };
  }
  if (tr.tempoMatch === false) return { state: 'no', short: 'Off', full: 'Tempo match is off, so each song keeps its own tempo.' };
  const drums = tm.tight ? ' The drums themselves are lined up, not just the grids.' : '';
  if (!s) return { state: 'ok', short: 'Locked', full: `The next song is stretched ${pct(tm.r / rhoOf(B) - 1)} to match, then eases back over ${RAMP_BEATS / 4} bars. Turn Beat sync on to move the outgoing song instead.${drums}` };
  const off = s.ones || 0, gap = Math.abs(off), ratio = s.ratio.name ? `, ${s.ratio.a} beats to ${s.ratio.b} (${s.ratio.name})` : '';
  return {
    state: off ? 'near' : 'ok', off,
    short: off ? `1s are ${gap} beat${gap > 1 ? 's' : ''} apart` : s.ratio.name ? `Locked, ${s.ratio.name}` : 'Locked on the 1',
    full: `The outgoing song ${s.beats ? `eases from ${a.toFixed(1)} to ${(A.bpm * s.rateA).toFixed(1)} BPM (${pct(s.gap)}) over the ${s.beats / 4} bars before the mix` : 'is already at the right tempo'}${ratio}. The next one plays at its own ${b.toFixed(1)}. Keys don't change.${drums}`,
  };
}

$('#presets').addEventListener('click', e => {
  const k = e.target.dataset.p;
  if (!k || !S.draft) return;
  // Auto is the picker's first choice, position and length included.
  if (k === 'auto') usePlan(cloneTr(offers()[0]?.tr || autoTransition(editor.A, editor.B)));
});

// Ingredient sheets: pick a style, or Customize to draw its curves.
let sheetIng = null;
function closeSheet() { sheetIng = null; $('#sheet').hidden = true; }
const NOTE = { cut: 'Cuts each song in and out on the beat, inside the mix. Dark stripes on the waveform are the gaps.', reverb: 'Pick a shape, or Customize to draw how much on each waveform.', effect: 'On the outgoing song. Only its last beat rings on, with no bass in it.', loop: 'Repeats part of the outgoing song. Drag the green window on the waveform too.', stems: "Mix the two songs' drums, bass, vocals and other parts separately." };
function renderSheet() {
  const ing = sheetIng, el = $('#sheet'), tr = S.draft.tr;
  el.hidden = false;
  if (ing === 'beat') {
    el.style.setProperty('--c', '#ffd36e');
    el.innerHTML = `<div class="sheethead"><b>Beat</b><span class="spacer"></span><button data-closesheet aria-label="Close">✕</button></div>${beatSheet()}`;
    return;
  }
  const I = INGREDIENTS[ing], cur = ing === 'effect' ? effectKey(tr.styles.effect) : tr.styles[ing] ?? 'none';
  el.style.setProperty('--c', I.color);
  el.innerHTML = `<div class="sheethead"><b>${I.label}</b><span class="muted small">${NOTE[ing] || ''}</span><span class="spacer"></span>
    ${I.params.length && (!['effect', 'cut'].includes(ing) || cur !== 'none') ? `<button data-cust="${ing}" class="${editor.ing === ing ? 'on' : ''}">${editor.ing === ing ? 'Done' : 'Customize'}</button>` : ''}<button data-closesheet aria-label="Close">✕</button></div>
    ${ing === 'loop' ? loopSheet() : ing === 'cut' ? chopSheet() : `<div class="styles">${Object.entries(I.styles).filter(([, st]) => !st.was).map(([k, st]) => `<button data-style="${k}" class="${k === cur ? 'on' : ''}">${esc(st.label)}</button>`).join('')}</div>`}${ing === 'effect' ? effectRow() : ing === 'reverb' && Math.max(...['a', 'b'].flatMap(s => editor.curves.rev[s].map(p => p.v))) > 0 ? reverbRow() : ing === 'volume' ? bassRow() : ''}`;
}
const btn = (attr, v, label, on, title = '') => `<button data-${attr}="${v}" class="${on ? 'on' : ''}" ${title ? `title="${title}"` : ''}>${label}</button>`;
function beatSheet() {
  const { A, B } = editor, tr = S.draft.tr, tm = editor.timing, lock = lockState(A, B, tr, tm), on = syncOn() && !hasGap(tr) && syncMatch(A, B).ok;
  const ratios = on ? syncRatios(A, B) : [], names = { '1:1': 'Beat for beat', '2:1': 'Half time', '1:2': 'Double time', '3:2': '3 beats to 2', '2:3': '2 beats to 3', '4:3': '4 beats to 3', '3:4': '3 beats to 4' };
  return `<div class="lock ${lock.state}">${esc(lock.full)}</div>
    ${lock.off ? `<div class="srow"><button data-ones="${lock.off}" class="on">Line up the 1s</button><span class="muted">Moves where the outgoing song leaves by ${Math.abs(lock.off)} beat${Math.abs(lock.off) > 1 ? 's' : ''}, so both songs' bars start together.</span></div>` : ''}
    ${!tm.matched && tr.bars == null && !hasGap(tr) && beatMatchable(A, B).ok ? '<div class="srow"><button data-lockbeats class="on">Lock the beats</button><span class="muted">Stretches the next song so its beats land on this one\'s.</span></div>' : ''}
    ${on ? `<div class="srow"><span class="lab">Lock</span>${btn('ratio', '', 'Best fit', !tr.ratio)}${ratios.map(q => btn('ratio', q.key, `${names[q.key]} <span class="small">${q.gap >= 0 ? '+' : ''}${(q.gap * 100).toFixed(0)}%</span>`, tr.ratio === q.key)).join('')}</div>
    <div class="srow"><span class="lab">Ease over</span>${btn('ease', '', 'Best fit', !tr.ease)}${EASES.map(b => btn('ease', b, `${b / 4} bars`, tr.ease === b)).join('')}</div>` : ''}
    ${tm.matched || tr.tempoMatch === false ? `<div class="srow"><span class="lab">By ear</span><button data-fine="-0.005">Out 5 ms earlier</button><button data-fine="0.005">Out 5 ms later</button><label class="chk"><input type="checkbox" id="tempoChk" ${tr.tempoMatch !== false ? 'checked' : ''}> Match tempo</label></div>` : ''}`;
}
function loopSheet() {
  const tr = S.draft.tr, l = loopOf(tr), W = editor.timing.D / editor.timing.beat;
  return `<div class="srow"><span class="lab">Length</span>${btn('len', 0, 'Off', !l)}${LOOP_LENGTHS.map(b => btn('len', b, beatsLabel(b), l?.beats === b, `${beatsLabel(b)} beat${b === 1 ? '' : 's'}`)).join('')}${l ? `<button data-len="${l.beats / 2}" ${l.beats <= 0.125 ? 'disabled' : ''} title="Half as long">÷2</button><button data-len="${l.beats * 2}" ${l.beats >= 64 ? 'disabled' : ''} title="Twice as long">×2</button>${LOOP_LENGTHS.includes(l.beats) ? '' : `<span class="val">${beatsLabel(l.beats)} beats</span>`}` : ''}</div>
    ${l ? `<div class="srow"><span class="lab">Starts</span><button data-start="-1" ${l.start > 0 ? '' : 'disabled'} title="One beat earlier">‹</button><span class="val">${l.start ? `beat ${beatsLabel(l.start + 1)}` : 'with the mix'}</span><button data-start="1" ${(l.start || 0) + l.beats < W ? '' : 'disabled'} title="One beat later">›</button></div>
    <div class="srow"><span class="lab">Repeats</span><select id="loopTimes" aria-label="Repeats"><option value="">Until the mix ends</option>${[2, 3, 4, 6, 8, 16].map(n => `<option value="${n}" ${l.times === n ? 'selected' : ''}>${n} times, then plays on</option>`).join('')}</select>
      <label class="chk"><input type="checkbox" id="loopHalve" ${l.halving ? 'checked' : ''}> Get shorter as it goes</label></div>${loopKeyRow()}` : ''}`;
}
// The two songs in deck order, with the number and name each deck shows.
const deckSides = () => (editor.deckA ? ['b', 'a'] : ['a', 'b']).map((s, i) => ({ s, n: i + 1, T: s === 'a' ? editor.A : editor.B }));
const chopName = b => (b ? `${beatsLabel(b)} beat` : 'Off');
const chopSides = c => deckSides().map(({ s, n }) => `${n}: ${c[s] ? beatsLabel(c[s]) : 'off'}`).join(' · ');
function chopSheet() {
  const c = chopOf(S.draft.tr) || { a: 0, b: 0 };
  return deckSides().map(({ s, n, T }) => `<div class="srow chop d${n}"><span class="lab" title="${esc(T.name)}"><b class="dnum">${n}</b> ${esc(T.name)}</span>
    <input type="range" data-chop="${s}" min="0" max="${CHOPS.length - 1}" step="1" value="${Math.max(0, CHOPS.indexOf(c[s]))}" aria-label="Chops on song ${n}" aria-valuetext="${chopName(c[s])}"><span class="val">${chopName(c[s])}</span></div>`).join('');
}
const tailText = size => `rings ${reverbOf({ reverb: { size } }).tail.toFixed(1)} s`;
function reverbRow() {
  const { size } = reverbOf(S.draft.tr);
  return `<div class="srow"><span class="lab">Room size</span><input type="range" id="revSize" min="0" max="1" step="0.05" value="${size}" aria-label="Room size"><span class="val">${tailText(size)}</span></div>`;
}
const swapsBass = tr => tr.styles.eq !== 'none' || ['low', 'mid', 'high'].some(k => tr.curves?.[k]);
function bassRow() {
  return `<div class="srow"><label class="chk"><input type="checkbox" id="bassChk" ${swapsBass(S.draft.tr) ? 'checked' : ''}> Hand the bass over</label><span class="muted">One song's bass at a time, so they don't turn to mud.</span></div>`;
}
function effectRow() {
  const fx = effectOf(S.draft.tr);
  if (!fx) return '';
  return `<div class="srow"><span class="lab">Amount</span><input type="range" id="fxAmount" min="0" max="1" step="0.05" value="${fx.amount}" aria-label="Amount"><span class="val">${Math.round(fx.amount * 100)}%</span></div>
    ${fx.kind === 'room' ? '' : `<div class="srow"><span class="lab">Every</span>${[0.25, 0.5, 0.75, 1].map(b => btn('fxbeats', b, `${beatsLabel(b)} beat`, fx.beats === b)).join('')}</div>`}`;
}
// Loop: glide to the incoming song's key.
function loopKeyRow() {
  const { A, B } = editor, n = keyShift(A, B), a = camelotOf(A), b = camelotOf(B);
  const info = n == null ? "Seam doesn't know the key of both songs." : !n ? `A (${a}) and B (${b}) already share a key, so there's nothing to change.`
    : `${a} → ${b}: the loop slides ${n > 0 ? 'up' : 'down'} ${Math.abs(n)} semitone${Math.abs(n) > 1 ? 's' : ''}, then holds. Same tempo.${Math.abs(n) > 3 ? " That's a big change, so voices may sound unnatural." : ''} If Stems is on, the drums keep their pitch.`;
  return `<div class="srow"><span class="lab">Key</span><label class="chk"><input type="checkbox" id="loopKeyChk" ${S.draft.tr.loopKey ? 'checked' : ''} ${n ? '' : 'disabled'}> Slide into the next song's key</label><span class="muted">${esc(info)}</span></div>`;
}
$('#sheet').addEventListener('change', e => {
  const tr = S.draft?.tr, { id, checked, value } = e.target, chop = e.target.dataset.chop;
  if (!tr || !chop && !['bassChk', 'revSize', 'loopKeyChk', 'tempoChk', 'loopTimes', 'loopHalve', 'fxAmount'].includes(id)) return;
  editor.pushUndo();
  if (id === 'loopKeyChk') { if (checked) tr.loopKey = true; else delete tr.loopKey; }
  if (id === 'tempoChk') tr.tempoMatch = checked;
  if (id === 'loopTimes') setLoop(tr, { ...loopOf(tr), times: +value || null });
  if (id === 'loopHalve') setLoop(tr, { ...loopOf(tr), halving: checked });
  if (chop) setChop(tr, chop, CHOPS[+value]);
  if (id === 'revSize') tr.reverb = { size: +value };
  if (id === 'bassChk') setStyle(tr, 'eq', checked ? 'centerSwap' : 'none');
  if (id === 'fxAmount') tr.fx = { ...tr.fx, amount: +value };
  tr.auto = false;
  editor.changed();
  if (chop) $(`#sheet [data-chop=${chop}]`)?.focus();       // the sheet was redrawn: arrow keys go on working
});
$('#sheet').addEventListener('input', e => {
  const { id, value, dataset } = e.target, val = e.target.nextElementSibling;
  if (dataset.chop) val.textContent = chopName(CHOPS[+value]);
  if (id === 'revSize') val.textContent = tailText(+value);
});
$('#ings').addEventListener('click', e => {
  const b = e.target.closest('[data-ing]');
  if (!b || b.disabled) return;
  sheetIng = sheetIng === b.dataset.ing ? null : b.dataset.ing;
  if (!sheetIng) $('#sheet').hidden = true;
  renderControls();
});
$('#sheet').addEventListener('click', e => {
  if (e.target.closest('[data-closesheet]')) { closeSheet(); renderControls(); return; }
  const cust = e.target.dataset.cust;
  if (cust) { editor.setCustomize(editor.ing === cust ? null : cust); renderControls(); return; }
  const tr = S.draft?.tr, b = e.target.closest('button'), d = b?.dataset || {};
  const edit = f => { editor.pushUndo(); f(); tr.auto = false; editor.changed(); };
  if (tr && 'lockbeats' in d) edit(() => { tr.bars = editor.timing.D / (4 * editor.timing.beat); delete tr.seconds; });
  if (tr && 'ones' in d) edit(() => { tr.aOut = Math.max(0, tr.aOut - d.ones * 60 / editor.A.bpm); });
  if (tr && 'ratio' in d) edit(() => { if (d.ratio) tr.ratio = d.ratio; else delete tr.ratio; });
  if (tr && 'ease' in d) edit(() => { if (d.ease) tr.ease = +d.ease; else delete tr.ease; });
  if (tr && 'fine' in d) edit(() => { tr.aOut = Math.max(0, tr.aOut - d.fine * editor.ra); });
  if (tr && 'len' in d) edit(() => setLoop(tr, +d.len ? { ...loopOf(tr), beats: +d.len } : null));
  if (tr && 'start' in d) edit(() => setLoop(tr, { ...loopOf(tr), start: Math.max(0, (loopOf(tr).start || 0) + +d.start) }));
  if (tr && 'fxbeats' in d) edit(() => { tr.fx = { ...tr.fx, beats: +d.fxbeats }; });
  const st = d.style;
  if (st && S.draft) {
    editor.pushUndo();
    setStyle(S.draft.tr, sheetIng, st); // a new style drops that ingredient's hand-drawn curves
    if (editor.ing === sheetIng) editor.setCustomize(sheetIng);
    editor.changed();
  }
});

function renderCurveBar() {
  const bar = $('#curvebar');
  if (!editor.ing) { bar.hidden = true; return; }
  const I = INGREDIENTS[editor.ing];
  const seg = editor.selSeg();
  bar.hidden = false;
  bar.style.setProperty('--c', I.color);
  bar.innerHTML = `<span class="muted">Customize ${I.label}:</span>` +
    I.params.map(k => `<button data-param="${k}" class="${editor.param === k ? 'on' : ''}">${PARAMS[k].label}${PARAMS[k].decks === 'a' ? ' (A)' : ''}</button>`).join('') +
    `<span class="spacer"></span>` +
    (editor.selPt ? `<button data-seg ${seg ? '' : 'disabled'}>Segment: ${seg === 'eased' ? 'eased → make straight' : 'straight → make eased'}</button><button data-delpt>Delete point</button>` : '<span class="muted">Click a point to select it</span>') +
    `<button data-resetcurve title="Back to the style's own curves">Reset curves</button><button data-done>Done</button>`;
}
$('#curvebar').addEventListener('click', e => {
  const t = e.target;
  if (t.dataset.param) { editor.setParam(t.dataset.param); renderCurveBar(); }
  else if ('seg' in t.dataset) { editor.toggleSeg(); }
  else if ('delpt' in t.dataset) { editor.deleteSelected(); }
  else if ('resetcurve' in t.dataset) {
    editor.pushUndo();
    for (const k of INGREDIENTS[editor.ing].params) delete S.draft.tr.curves?.[k];
    editor.changed();
  } else if ('done' in t.dataset) { editor.setCustomize(null); renderControls(); }
});

$('#fitBtn').addEventListener('click', () => editor.fit());
$('#zoomIn').addEventListener('click', () => editor.zoom(1.5));
$('#zoomOut').addEventListener('click', () => editor.zoom(1 / 1.5));
$('#zoomR').addEventListener('input', e => editor.setZoomLevel(+e.target.value));
editor.onView = () => { const r = $('#zoomR'), v = editor.zoomLevel.toFixed(3); if (r.dataset.v !== v) { r.dataset.v = v; r.value = v; } };
function setWave(mode) {
  editor.waves.mode = mode;
  for (const b of $('#waveSeg').children) { b.classList.toggle('on', b.dataset.wave === mode); b.setAttribute('aria-pressed', String(b.dataset.wave === mode)); }
  editor.redraw();
}
$('#waveSeg').addEventListener('click', e => {
  const mode = e.target.closest('[data-wave]')?.dataset.wave;
  if (!mode) return;
  setWave(mode);
  try { localStorage.setItem('seam.wave', mode); } catch (err) { /* private mode */ }
});
{ let mode = 'stems'; try { mode = localStorage.getItem('seam.wave') || mode; } catch (e) { /* private mode */ } setWave(mode); }

// ---------- playback ----------
function leaveLibPreview() { stopFindPreview(); if (S.play?.kind === 'lib') { engine.stop(); S.play = null; renderLibrary(); } }
// Play starts at the marker and carries on through the set. With Shuffle on there is no marker in the
// new order, so it starts at the top.
function playFromMark() {
  if ($('#shuffleChk').checked || !editor.tr) return startMix(0);
  const voices = fullTimeline();
  return startMix(markTime(voices), voices);
}
// The marker is kept in seconds from the start of the edited transition. On the whole set's clock the
// songs may have come in elsewhere, so outside the window it goes by the place in the song.
function markTime(voices) {
  const vA = voices[S.sel], vB = voices[S.sel + 1], t = editor.mark, D = editor.timing.D;
  if (vA.out && t >= 0 && t <= D) return vA.out.start + t;
  const [v, own] = t <= 0 ? [vA, editor.vA] : [vB, editor.vB];
  return Math.max(v.Ts, timeAtPos(v, posAt(own, editor.base + t)));
}
// Go to mix time t while playing, and leave the marker there for the next Play.
async function seekMix(t) {
  if (S.play?.kind !== 'mix') return;
  const { shuffled } = S.play, voices = S.play.voices.map(unlooped), vs = voices.filter(v => !v.layer);
  t = Math.max(0, t);
  startMix(t, voices, shuffled);
  if (shuffled || vs.length < 2) return;
  let i = vs.findIndex(v => t < v.end);
  i = Math.min(i < 0 ? vs.length : i, vs.length - 2);
  if (i !== S.sel) { if (S.draft?.dirty) return; await openEditor(i); }
  if (S.sel !== i || !editor.tr) return;
  const { out } = vs[i], rel = out ? t - out.start : -1;
  if (out && rel >= 0 && rel <= out.dur) editor.setMark(rel);
  else if (t < vs[i].end && rel < 0) editor.setMark(timeAtPos(editor.vA, posAt(vs[i], t)) - editor.base);
  else editor.setMark(timeAtPos(editor.vB, posAt(vs[i + 1], t)) - editor.base);
}
async function startMix(from = 0, voices = null, shuffled = !voices && $('#shuffleChk').checked) {
  const hold = S.play?.kind === 'mix' && engine.playing, was = S.play;   // a seek: the music goes on until the new place is ready
  leaveLibPreview();
  voices = voices || (shuffled ? shuffledTimeline() : fullTimeline());
  if (!voices.length) return toast('Add songs to the playlist first.');
  const gone = voices.map(v => v.track).filter(T => S.lost.has(T.id));
  if (gone.length) { stopAll(); return cantPlay({ missing: gone[0].id }, gone); }
  const play = { kind: 'mix', voices, shuffled };
  S.play = hold ? Object.assign(was, { next: play }) : play;
  $('#playBtn').textContent = '■ Stop';
  try {
    if (!(await engine.play(voices, { from, hold, onEnd: () => stopAll(), onStatus: splitStatus }))) return;
    S.play = play;
  } catch (e) {
    console.warn(e);
    if (S.play !== play && S.play?.next !== play) return;
    stopAll();
    cantPlay(e, voices.map(v => v.track).filter(T => T.id === e.missing));
  }
}
// Says why a song won't play. If its audio is gone, the library opens on it, with its Add audio button.
function cantPlay(e, songs) {
  if (!e.missing) { toast(`Couldn't play: ${e.message}.`); return; }
  for (const T of songs) S.lost.add(T.id);
  const names = [...new Set(songs.map(T => T.name))];
  renderLibrary(); setSide(true, false); $('#tabLib').click();
  document.querySelector(`.song[data-id="${e.missing}"]`)?.scrollIntoView({ block: 'center' });
  toast(`${names.length > 1 ? `${names.length} songs aren't` : `${names[0]} isn't`} fully saved here. Tap Add audio and pick the file again. Your mix stays as it is.`);
}
// Says what it is waiting for, if that takes long enough to notice.
let waitT = null, waiting = '';
function splitStatus(st) {
  clearTimeout(waitT);
  const show = text => { waiting = text; $('#nowPlaying').textContent = text; };
  if (st) waitT = setTimeout(() => show({ stems: 'Splitting stems…', load: 'Loading stems…', pitch: 'Changing the pitch…' }[st]), 300);
  else if (waiting) show('');
}
let freeT = null;
function stopAll() {
  engine.stop();
  clearTimeout(freeT); freeT = setTimeout(freeSongs, 20000);
  if (F.previewId) { findAudio.pause(); F.previewId = null; renderFind(); }
  const wasLib = S.play?.kind === 'lib';
  S.play = null;
  if (wasLib) { if (S.lib) S.lib.status = ''; renderLibrary(); }
  $('#playBtn').textContent = '▶ Play';
  splitStatus(null); $('#nowPlaying').textContent = '';
  S.loopIn = null; S.layersLate = S.tempoLate = false;
  editor.follow([], null);
  renderLoopBar();
}
// Skip: to the next song's start, or, during a transition, to just after the window.
function skip() {
  if (S.play?.kind !== 'mix') return;
  const now = engine.now();
  const vs = S.play.voices.filter(v => !v.layer);
  const next = vs.find(v => v.Ts > now || (v.in && now < v.Ts + v.D0));
  if (!next) return stopAll();
  seekMix(next.in ? next.Ts + next.D0 : next.Ts);
}
$('#playBtn').addEventListener('click', () => (S.play?.kind === 'mix' ? stopAll() : playFromMark()));
$('#startBtn').addEventListener('click', async () => {
  if (S.play?.kind === 'mix') { seekMix(0); return; }
  if (S.mix.trackIds.length > 1) { await openEditor(0); editor.setMark(-Infinity, true); }
});
$('#skipBtn').addEventListener('click', skip);
$('#master').addEventListener('input', e => engine.setMaster(+e.target.value));

function frame() {
  requestAnimationFrame(frame);
  const now = engine.now();
  if (now == null || !S.play) return;
  $('#clock').textContent = fmtClock(now);
  if (S.play.kind === 'lib') {
    if (S.lib) {
      S.lib.pos = now;
      const T = S.tracks.get(S.lib.id), f = document.querySelector('.song.open .seek .fill');
      if (T && f) f.style.width = `${(100 * now / T.duration).toFixed(2)}%`;
    }
    return;
  }
  // What you changed during a loop is heard once it's over.
  if ((S.tempoLate || S.layersLate) && (!engine.looping || engine.looping.planned)) { const t = S.tempoLate; S.layersLate = S.tempoLate = false; if (t) retime(); else playLayers(); }
  editor.follow(S.play.voices, now);
  renderLoopBar();
  if (!waiting) $('#nowPlaying').textContent = S.play.voices.filter(v => now >= v.Ts && now < v.end).map(v => v.track.name).join('  ⇄  ');
}
requestAnimationFrame(frame);

// ---------- loops ----------
// Stopped: the loop of the transition on screen, saved with it. While the mix plays: loop the song that's on,
// any length, and move or resize it as it goes round. During a transition it's the outgoing song, and the
// next one keeps coming in.
let loopBarKey = '';
function renderLoopBar() {
  const el = $('#loopbar'), playing = S.play?.kind === 'mix', live = playing && editor.live, edit = !playing && S.draft && editor.tr;
  if (playing && !live) return;                          // about to start
  el.hidden = !live && !edit;
  if (el.hidden) { loopBarKey = ''; return; }
  const P = edit && loopOf(S.draft.tr), L = edit ? P : engine.looping, v = live?.vA;
  const under = live && S.play.voices.some(o => o.layer && live.now >= o.Ts - 0.5 && live.now < o.end), ok = !!edit || !!L || !under || !!v.out && live.now >= v.out.start;
  const key = [!!edit, L?.beats, L?.exiting, ok, S.loopIn?.p].join();
  if (key === loopBarKey) return;
  loopBarKey = key;
  const off = ok && !L?.exiting ? '' : 'disabled', b = (l, t, title, cls = '') => `<button data-l="${l}" class="${cls}" title="${title}" ${off}>${t}</button>`;
  el.innerHTML = `<b>Loop</b>${LOOP_LENGTHS.map(n => b(n, beatsLabel(n), `Loop ${beatsLabel(n)} beat${n === 1 ? '' : 's'}${edit && !L ? ' from the marker, or from where the mix starts' : ''}`, L?.beats === n ? 'on' : '')).join('')}${edit ? '' : `<span class="gap"></span>${b('in', 'In', 'Start a loop of your own here', S.loopIn ? 'armed' : '')}${b('out', 'Out', 'End it here and loop it')}`}
    ${L ? `<span class="gap"></span>${b('half', '÷2', 'Half as long')}${b('dbl', '×2', 'Twice as long')}${b('back', '‹', 'Move the loop a beat earlier')}${b('fwd', '›', 'Move the loop a beat later')}${edit ? b('exit', 'Remove', 'No loop in this transition') : `<button data-l="exit" class="primary" ${L.exiting ? 'disabled' : ''}>${L.exiting ? 'Leaving…' : 'Exit'}</button>`}${LOOP_LENGTHS.includes(L.beats) ? '' : `<span class="muted">${beatsLabel(L.beats)} beats</span>`}` : ok ? '' : '<span class="muted small">Ready when one song plays on its own</span>'}`;
}
function loopEdit(what) {
  const tr = S.draft?.tr, l = tr && loopOf(tr);
  if (!tr || !editor.tr || (!l && !(+what))) return;
  const W = editor.timing.D / editor.timing.beat, at = editor.mark / editor.timing.beat, start = l?.start || 0;
  const next = what === 'exit' ? null : what === 'half' ? { ...l, beats: Math.max(0.125, l.beats / 2) } : what === 'dbl' ? { ...l, beats: Math.min(64, l.beats * 2) }
    : what === 'back' ? { ...l, start: Math.max(0, start - 1) } : what === 'fwd' ? { ...l, start: Math.max(start, Math.min(W - Math.min(l.beats, W), start + 1)) }
      : l ? { ...l, beats: +what } : { beats: +what, start: at > 0 && at < W - 0.25 ? editor.loopStart(at) : 0 };
  editor.pushUndo();
  setLoop(tr, next);
  editor.changed();
}
editor.liveBeats = () => { const L = engine.looping; return L && !L.exiting ? L.beats : 0; };
editor.onLiveLoop = change => loopDo(change);
async function loopDo(what) {
  if (S.play?.kind !== 'mix') { loopEdit(what); return; }
  const v = editor.live?.vA, T = v?.track, L = engine.looping;
  if (!v) return;
  const beat = 60 / T.bpm, here = T.firstBeat + Math.round((heardPos(v, engine.now()) - T.firstBeat) / beat) * beat, play = S.play;
  let r;
  if (typeof what === 'object') r = await engine.liveLoop(v, what);   // dragged on the waveform
  else if (what === 'exit') { const vs = await engine.exitLoop(); if (Array.isArray(vs) && S.play === play) play.voices = vs; return; }
  else if (what === 'in') { S.loopIn = S.loopIn ? null : { v, p: here }; return; }
  else if (what === 'out') {
    if (S.loopIn?.v.track !== v.track) { toast('Tap In where the loop should start, then Out where it should end.'); return; }
    const beats = Math.round((here - S.loopIn.p) / beat), pb = S.loopIn.p;
    S.loopIn = null;
    if (beats < 1) { toast('Out has to come after In.'); return; }
    r = await engine.liveLoop(v, { beats: Math.min(64, beats), pb });
  } else if (what === 'half') r = await engine.liveLoop(v, { beats: Math.max(0.125, L.beats / 2) });
  else if (what === 'dbl') r = await engine.liveLoop(v, { beats: Math.min(64, L.beats * 2) });
  else if (what === 'back' || what === 'fwd') r = await engine.liveLoop(v, { shift: what === 'back' ? -1 : 1 });
  else r = await engine.liveLoop(v, { beats: +what });
  if (r?.voices && S.play === play) play.voices = r.voices;
  if (r && !r.ok && r.why) toast(r.why);
}
$('#loopbar').addEventListener('click', e => { const w = e.target.closest('[data-l]')?.dataset.l; if (w) loopDo(w); });

// ---------- phone: one screen at a time ----------
// On a phone the decks, the mixing controls and the playlist each get the whole screen, so none of
// them has to be scrolled to. Wider screens show all of it at once.
function setTab(tab) {
  document.body.dataset.tab = tab;
  for (const b of document.querySelectorAll('#ptabs button')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
  $('.work').scrollTop = 0;
  editor.resize();
}
$('#ptabs').addEventListener('click', e => { const t = e.target.closest('[data-tab]')?.dataset.tab; if (t) setTab(t); });
$('#strip').addEventListener('click', e => { if (e.target.closest('[data-sel]') && window.innerWidth <= 760) setTab('decks'); });
setTab('decks');

// ---------- sidebar ----------
function setSide(on, keep = true) {
  document.body.classList.toggle('side-off', !on);
  $('#sideBtn').setAttribute('aria-expanded', String(on));
  if (keep) try { localStorage.setItem('seam.side', on ? '1' : '0'); } catch (e) { /* private mode */ }
}
{
  let on = window.innerWidth > 760;                    // on a phone it opens over the page, so it starts closed
  try { if (on) on = localStorage.getItem('seam.side') !== '0'; } catch (e) { /* private mode */ }
  setSide(on, false);
  requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.add('moves')));   // no sliding while the page opens
}
$('#sideBtn').addEventListener('click', () => setSide(document.body.classList.contains('side-off'), window.innerWidth > 760));
$('#scrim').addEventListener('click', () => setSide(false, false));
if (PHONE) $('#folderBtn').hidden = true;              // phones can't pick folders

document.addEventListener('keydown', e => {
  if (e.target.matches('input, select, textarea')) return;
  if (e.key === '[') { e.preventDefault(); $('#sideBtn').click(); }
  if (e.key.toLowerCase() === 'l' && !e.metaKey && !e.ctrlKey) loopDo((S.play?.kind === 'mix' ? engine.looping : S.draft && loopOf(S.draft.tr)) ? 'exit' : '4');
  if (e.code === 'Space') { e.preventDefault(); S.play ? stopAll() : playFromMark(); }
  if ((e.key === '+' || e.key === '=' || e.key === '-') && !e.metaKey && !e.ctrlKey) { e.preventDefault(); editor.zoom(e.key === '-' ? 1 / 1.4 : 1.4); }
  if (e.code === 'Escape') stopAll();
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && S.draft) { e.preventDefault(); editor.popUndo(); }
  if ((e.key === 'Delete' || e.key === 'Backspace') && editor.selPt) { e.preventDefault(); editor.deleteSelected(); }
});
window.addEventListener('beforeunload', e => { if (S.draft?.dirty) { e.preventDefault(); e.returnValue = ''; } });

// ---------- drag & drop ----------
let dragDepth = 0;
window.addEventListener('dragenter', e => { if (e.dataTransfer?.types.includes('Files')) { dragDepth++; document.body.classList.add('dragging'); } });
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) document.body.classList.remove('dragging'); });
window.addEventListener('dragover', e => e.preventDefault());
window.addEventListener('drop', e => {
  e.preventDefault(); dragDepth = 0; document.body.classList.remove('dragging');
  const entries = [...(e.dataTransfer?.items || [])].map(it => it.webkitGetAsEntry?.()).filter(Boolean);
  if (entries.some(en => en.isDirectory)) filesFromEntries(entries).then(fs => addFiles(fs.sort((a, b) => a.name.localeCompare(b.name))));
  else if (e.dataTransfer?.files?.length) addFiles(e.dataTransfer.files);
});
// Every file inside dropped folders (and loose files dropped with them).
async function filesFromEntries(entries) {
  const out = [];
  const walk = async en => {
    if (en.isFile) out.push(await new Promise((res, rej) => en.file(res, rej)));
    else if (en.isDirectory) {
      const rd = en.createReader();
      for (;;) {
        const batch = await new Promise((res, rej) => rd.readEntries(res, rej));
        if (!batch.length) break;
        for (const c of batch) await walk(c);
      }
    }
  };
  for (const en of entries) { try { await walk(en); } catch (err) { console.warn('skipped', en.name, err); } }
  return out;
}
$('#demoBtn').addEventListener('click', async () => {
  const names = ['Demo loop A (124 BPM).wav', 'Demo loop B (128 BPM).wav'];
  try {
    const files = [];
    for (const n of names) {
      const res = await fetch('demo/' + encodeURIComponent(n));
      if (!res.ok) throw new Error(res.status);
      files.push(new File([await res.blob()], n, { type: 'audio/wav' }));
    }
    const ids = await addFiles(files);
    if (S.mix.trackIds.length === 0 && ids.length === 2) { S.mix.trackIds.push(...ids); saveMix(); renderStrip(); openEditor(0); }
  } catch (e) {
    toast("Couldn't load the demo loops.");
  }
});
$('#aiOn').addEventListener('change', e => { engine.ai.setEnabled(e.target.checked); if (e.target.checked) wantAi(); renderAiStatus(); renderLibrary(); });
$('#clearAll').addEventListener('click', deleteAll);
$('#aiRetry').addEventListener('click', () => { engine.ai.retry(); wantAi(); renderAiStatus(); });
$('#fileInput').addEventListener('change', e => { addFiles(e.target.files, null, S.addInto); e.target.value = ''; S.addInto = null; e.target.multiple = true; });
$('#fileInput').addEventListener('cancel', e => { S.addInto = null; e.target.multiple = true; });
$('.libhead .btn').addEventListener('click', e => { if (e.target.id !== 'fileInput') { S.addInto = null; $('#fileInput').multiple = true; } });
$('#folderInput').addEventListener('change', e => {
  const files = [...e.target.files].sort((a, b) => (a.webkitRelativePath || a.name).localeCompare(b.webkitRelativePath || b.name));
  e.target.value = '';
  if (files.length) addFiles(files);
});

// ---------- find music (Audius) ----------
findAudio.addEventListener('ended', () => { F.previewId = null; renderFind(); });
findAudio.addEventListener('error', () => { if (F.previewId) { toast("Couldn't play that preview."); F.previewId = null; renderFind(); } });
function stopFindPreview() { if (F.previewId) { findAudio.pause(); F.previewId = null; renderFind(); } }

$('#findGenre').innerHTML += audius.GENRES.map(g => `<option>${esc(g)}</option>`).join('');
function showTab(find) {
  $('#tabLib').classList.toggle('on', !find); $('#tabLib').setAttribute('aria-selected', String(!find));
  $('#tabFind').classList.toggle('on', find); $('#tabFind').setAttribute('aria-selected', String(find));
  $('#libPane').hidden = find; $('#findPane').hidden = !find;
  $('.library').classList.toggle('finding', find);
  if (find && !F.results.length && !F.ctl) runFind();
  if (!find) stopFindPreview();
}
$('#tabLib').addEventListener('click', () => showTab(false));
$('#tabFind').addEventListener('click', () => showTab(true));

// Tempo of the song the next one would follow: the last one in the playlist.
function playlistTempo() {
  const ids = S.mix.trackIds;
  const T = ids.length ? S.tracks.get(ids[ids.length - 1]) : null;
  return T && gridOk(T) ? T.bpm : null;
}
const nearTempo = (bpm, ref) => [1, 2, 0.5].some(m => Math.abs(bpm * m / ref - 1) <= 0.06);

async function runFind() {
  F.ctl?.abort();
  const ctl = new AbortController();
  F.ctl = ctl;
  const query = $('#findQ').value.trim(), genre = $('#findGenre').value, time = $('#findTime').value;
  const ref = $('#findTempo').checked ? playlistTempo() : null;
  if ($('#findTempo').checked && !ref) toast('Add a song with a clear beat to the playlist first; showing everything for now.');
  $('#findStatus').textContent = query ? `Searching for “${query}”…` : `Loading ${genre || 'all'} trending…`;
  try {
    let list = query
      ? await audius.search({ query, genre, bpmMin: ref ? ref * 0.94 : null, bpmMax: ref ? ref * 1.06 : null, limit: 50 }, ctl.signal)
      : await audius.trending({ genre, time, limit: 100 }, ctl.signal);
    if (ref) list = list.filter(t => t.bpm == null || nearTempo(t.bpm, ref)); // Audius doesn't know every track's tempo
    if (F.ctl !== ctl) return;
    F.results = list;
    $('#findStatus').textContent = list.length
      ? `${list.length} song${list.length > 1 ? 's' : ''}${query ? '' : ` trending${genre ? ' in ' + genre : ''}`}${ref ? ` near ${ref.toFixed(0)} BPM` : ''}`
      : 'Nothing found. Try another search or genre.';
  } catch (e) {
    if (e.name === 'AbortError') return;
    F.results = [];
    $('#findStatus').textContent = e.message;
    if (e.kind === 'key') askAudiusKey();
  } finally {
    if (F.ctl === ctl) F.ctl = null;
  }
  renderFind();
}
$('#findForm').addEventListener('submit', e => { e.preventDefault(); $('#findQ').blur(); runFind(); });
for (const id of ['#findGenre', '#findTime', '#findTempo']) $(id).addEventListener('change', runFind);

async function askAudiusKey() {
  const k = await ask({
    title: 'Audius API key',
    body: 'Seam works with Audius without a key. If Audius starts asking for one, make a free key in your Audius account settings (audius.co/settings, under Developer apps) and paste it here. It stays in this browser.',
    input: audius.apiKey(), ok: 'Save',
  });
  if (k === null) return;
  audius.setApiKey(k.trim());
  runFind();
}
$('#findKey').addEventListener('click', askAudiusKey);

const inLibrary = t => [...S.tracks.values()].find(T => T.source?.kind === 'audius' && String(T.source.id) === String(t.id));

function renderFind() {
  const el = $('#findList');
  $('#findAddAll').hidden = !F.results.some(t => !inLibrary(t));
  el.innerHTML = F.results.map(t => {
    const have = inLibrary(t), busy = F.busy.get(String(t.id));
    const inMix = have && S.mix.trackIds.includes(have.id);
    const meta = [t.bpm ? `${Math.round(t.bpm)} BPM` : null, t.camelot && `${keyName(t.camelot)} ${t.camelot}`, fmtDur(t.duration), t.genre].filter(Boolean).join(' · ');
    return `<div class="song find" data-fid="${esc(t.id)}">
      ${t.art ? `<img class="art" src="${esc(t.art)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.style.visibility='hidden'">` : '<span class="art"></span>'}
      <span class="n"><a href="${esc(t.url || 'https://audius.co')}" target="_blank" rel="noopener" title="Open on Audius">${esc(t.title)}</a></span>
      <span class="m">${esc(t.artist)}${meta ? ' · ' + esc(meta) : ''}</span>
      <span class="acts">
        <button data-f="play" title="Listen">${F.previewId === String(t.id) ? '■' : '▶'}</button>
        ${busy ? `<span class="fbusy">${esc(busy)}</span>`
          : inMix ? '<span class="fdone">In playlist</span>'
            : `<button data-f="add" class="primary" title="Download into this browser and add to the end of the playlist">${have ? '+ Playlist' : '+ Add'}</button>`}
      </span>
    </div>`;
  }).join('');
}

async function addFromAudius(t) {
  const key = String(t.id);
  if (F.busy.has(key)) return null;
  const have = inLibrary(t);
  if (have) {
    if (!S.mix.trackIds.includes(have.id)) { S.mix.trackIds.push(have.id); saveMix(); renderStrip(); }
    renderFind();
    return have.id;
  }
  F.busy.set(key, 'Downloading…'); renderFind();
  try {
    const file = await audius.fetchTrack(t, (p, got) => {
      F.busy.set(key, p != null ? `Downloading ${Math.round(p * 100)}%` : `Downloading ${(got / 1e6).toFixed(1)} MB`);
      const b = document.querySelector(`[data-fid="${CSS.escape(key)}"] .fbusy`);
      if (b) b.textContent = F.busy.get(key);
    });
    F.busy.set(key, 'Analysing…'); renderFind();
    const name = `${t.artist} – ${t.title}`;
    const [id] = await addFiles([file], [{ name, source: { kind: 'audius', id: key, url: t.url, artist: t.artist, title: t.title } }]);
    if (id) {
      S.mix.trackIds.push(id);
      if (S.mix.trackIds.length === 2 && !S.draft) openEditor(0);
      saveMix(); renderStrip();
    }
    return id || null;
  } catch (e) {
    toast(e.message || "Couldn't add that track.");
    if (e.kind === 'key') askAudiusKey();
    return null;
  } finally {
    F.busy.delete(key);
    renderFind();
  }
}

$('#findList').addEventListener('click', e => {
  const row = e.target.closest('[data-fid]');
  const act = e.target.closest('[data-f]')?.dataset.f;
  if (!row || !act) return;
  const t = F.results.find(x => String(x.id) === row.dataset.fid);
  if (!t) return;
  if (act === 'add') addFromAudius(t);
  else if (act === 'play') {
    if (F.previewId === String(t.id)) { stopFindPreview(); return; }
    stopAll();
    F.previewId = String(t.id);
    findAudio.src = audius.streamUrl(t.id);
    findAudio.currentTime = 0;
    findAudio.play().catch(() => { toast("Couldn't play that preview."); F.previewId = null; renderFind(); });
    renderFind();
  }
});
$('#findAddAll').addEventListener('click', async () => {
  const todo = F.results.filter(t => !inLibrary(t) && !F.busy.has(String(t.id))).slice(0, 5);
  for (const t of todo) await addFromAudius(t); // one at a time: each is analysed as it lands
});

// ---------- boot ----------
function renderAll() { renderMixSelect(); renderLibrary(); renderStrip(); renderEditor(); }

// Clears what the AI DJ kept in this browser: its map of every song and the style it had learned. The
// drive it measured stays, as the energy on the cards goes by it.
function forgetDj(tracks) {
  for (const T of tracks) if (T.map) {
    if (T.map.drive != null) T.drive = T.map.drive;
    delete T.map;
    saveTrack(T);
  }
  try { localStorage.removeItem('seam.style.v1'); localStorage.removeItem('seam.style.pin'); } catch (e) { /* private mode */ }
}

async function boot() {
  const [tracks, mixes] = await Promise.all([db.getAll('tracks'), db.getAll('mixes')]);
  for (const T of tracks) S.tracks.set(T.id, T);
  forgetDj(tracks);
  try { const have = await db.fileIds(); for (const T of tracks) if (!have.has(T.id)) S.lost.add(T.id); } catch (e) { console.warn('could not check the songs\' audio', e); }
  S.mixes = mixes.sort((a, b) => a.createdAt - b.createdAt);
  // Old mixes: move every transition to the ingredient model.
  for (const m of S.mixes) {
    let changed = false;
    for (const [k, tr] of Object.entries(m.trans || {})) {
      if (tr.v !== 2 || !tr.styles?.stems) { m.trans[k] = migrateTransition(tr); changed = true; }
      // Auto transitions planned with the old placement (A's end into B's start): plan them again.
      const t2 = m.trans[k];
      if (t2.dj && t2.dj !== true) { t2.dj = true; changed = true; } // planned by the old AI DJ, not by you: the mark stays, its notes go
      if (t2.auto && t2.pv !== PLACEMENT_V) {
        const [a, b] = endsOf(k), A = S.tracks.get(a), B = S.tracks.get(b);
        if (A && B) { m.trans[k] = autoFor(A, B); changed = true; }
      }
    }
    if (m.mixOn == null) { m.mixOn = true; changed = true; }
    if (changed) db.put('mixes', m);
  }
  let last = null;
  try { last = localStorage.getItem('seam.mix'); } catch (e) { /* private mode */ }
  S.mix = S.mixes.find(m => m.id === last) || S.mixes[0] || newMix('My mix');
  S.mix.trackIds = S.mix.trackIds.filter(id => S.tracks.has(id));
  try { await engine.ai.init(); await loadLevels(); } catch (e) { console.warn('AI stems store unavailable', e); }
  renderAll();
  renderAiStatus();
  renderSpace();
  if (!S.tracks.size && window.innerWidth <= 760) setSide(true, false);
  wantAi();
  findBeats();
  pulseSongs();
  if (!db.persistent) toast('This browser is blocking storage, so songs and mixes last only until you close the page.');
  upgradeOldTracks();
  learnOldSaves();
  if (!serverUrl()) return;
  S.cat = new Catalogue(serverUrl());
  renderStrip();
  try { await S.cat.connect(); learnSongs(); } catch (e) { console.warn('ideas server:', e.message); } // Ideas offers to try again
}
boot().catch(e => { console.error(e); toast('Storage error: ' + e.message); });

window.__seam = { S, engine, editor, addFiles, addToDeck3, loopDo };

// ⋯ menus: close on a click outside, after choosing an action, or on Escape.
document.addEventListener('click', e => {
  for (const d of document.querySelectorAll('details.menu[open]')) {
    if (!d.contains(e.target) || e.target.closest('.menu:not(.keyset) .menu-pop button')) d.open = false;
  }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') for (const d of document.querySelectorAll('details.menu[open]')) d.open = false;
});
