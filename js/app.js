import * as db from './db.js';
import { Engine } from './engine.js';
import { analyze, detectKey, regrid, ANALYSIS_VERSION } from './analysis.js';
import { Editor } from './editor.js';
import {
  PRESETS, INGREDIENTS, ING_KEYS, PARAMS, BAR_OPTIONS, matchPreset, transitionLabel, hasCustomCurves,
  applyPreset, setStyle, cloneTr, validateTransition, migrateTransition,
} from './curves.js';
import { buildTimeline, transitionTiming, beatMatchable, gridOk, mixGridOk, MAX_TEMPO, syncRate, rhoOf, pickRate, posAt, timeAtPos } from './timeline.js';
import { autoTransition, smartReorder, camelotOf, PLACEMENT_V } from './auto.js';
import { planMix, radioTransition, vocalBarsFrom, songMap, pairScore, rulePlan } from './dj.js';
import { lyricSections, sectionsFromLines, LYRIC_V } from './lyricsmap.js';
import { matchSet, energyArc, pairMode } from './setbuilder.js';
import { wordplayPoints, wordplayTransition } from './wordplay.js';
import { train as trainModel, loadModel, saveModel, modelTransition, describeModel, modelOn, setModelOn, modelOrder } from './learn.js';
import { collectExamples, learnStyle, save as saveStyle, forget as forgetStyle, isMine, exampleOf, pin as pinStyle } from './style.js';
import { STEMS, STEM_LABELS } from './stems.js';
import * as audius from './audius.js';
import { Decks } from './decks.js';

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
  play: null,    // { kind: 'preview'|'mix', base?, voices }
  reorderUndo: null,
  djUndo: null,  // transitions before the last AI DJ run
  djRun: null,   // AbortController while the DJ is planning
  lib: null,     // library preview: { id, modes: {drums: 'on'|'mute'|'solo', ...} }
};
// Live decks (scrolling waveforms, beat grid, live loops) shown while a mix or transition plays.
const decks = new Decks(document.getElementById('decks'), {
  onLoop: async (v, beats) => {
    if (S.play?.kind !== 'mix') return { ok: false, why: 'Loops work while the mix plays.' };
    const r = await engine.liveLoop(v, beats);
    if (!r.ok && r.why) toast(r.why);
    return r;
  },
  onExit: () => engine.exitLoop(),
  looping: () => engine.looping,
  loopRange: () => engine.loopRange,
  getStemPeaks: id => engine.ai.peaks(id),
  keyOf: T => camelotOf(T) || '',
  // tempo
  canSync: (v, o) => mixGridOk(v.track) && mixGridOk(o.track) && Math.abs(pickRate(playBpm(o.track), v.track.bpm).r - 1) <= MAX_TEMPO + 1e-9,
  gridOk: T => mixGridOk(T),
  songMap: T => songMap(T),
  syncBlock: (v, o) => {
    const bad = [v.track, o.track].filter(T => !mixGridOk(T));
    if (bad.length) return `Can't sync: ${bad.map(T => T.name).join(' and ')} ${bad.length > 1 ? 'have' : 'has'} no clear beat to lock to.`;
    if (Math.abs(pickRate(playBpm(o.track), v.track.bpm).r - 1) > MAX_TEMPO + 1e-9) return `Can't sync: more than ${Math.round(MAX_TEMPO * 100)}% away, even at half or double time.`;
    return '';
  },
  isSynced: (v, o) => { const q = playBpm(v.track) / playBpm(o.track); return [0.5, 1, 2].some(k => Math.abs(q / k - 1) < 0.001); },
  sync: (v, o) => {
    if (S.mix.sync?.on) S.mix.sync.bpm = Math.round(playBpm(o.track) * 10) / 10;
    else { S.mix.tempo = S.mix.tempo || {}; S.mix.tempo[v.track.id] = Math.round(v.track.bpm * clampRho(pickRate(playBpm(o.track), v.track.bpm).r) * 100) / 100; }
    applyTempo(); deckTempoChanged();
    toast(`${v.track.name} now plays at ${playBpm(v.track).toFixed(1)} BPM, in time with ${o.track.name}.`);
  },
  nudge: (v, d) => {
    if (S.mix.sync?.on) S.mix.sync.bpm = Math.round((syncBpm() + d) * 10) / 10;
    else { S.mix.tempo = S.mix.tempo || {}; S.mix.tempo[v.track.id] = Math.round(v.track.bpm * clampRho((playBpm(v.track) + d) / v.track.bpm) * 100) / 100; }
    applyTempo(); deckTempoChanged();
  },
  autoSyncOn: () => !!S.mix.sync?.on,
  autoSync: (on, cur) => {
    S.mix.sync = { on, bpm: on && cur ? Math.round(playBpm(cur.track) * 10) / 10 : (S.mix.sync?.bpm || syncBpm()) };
    applyTempo(); deckTempoChanged();
    if (on) toast(`Auto sync on: every song follows ${syncBpm().toFixed(1)} BPM, key unchanged.`);
  },
  // stems
  stemLevels: v => engine.deckLevels(v.track.id),
  setStems: (v, levels) => {
    engine.setDeckStems(v.track.id, levels);
    if (engine.ai.enabled) engine.ai.want([v.track], x => engine.getBuffer(x), { front: true });
  },
  // mixing on the decks (the open transition)
  editing: () => !!(S.draft && editor.tr) && S.play?.kind !== 'mix' && S.play?.kind !== 'lib',
  dragStart: () => { editor.pushUndo(); deckDrag = { bars: editor.tr.bars, seconds: editor.tr.seconds }; },
  dragCue: (side, p) => { const T = side === 'a' ? editor.A : editor.B; editor.setCue(side, editor.snap(T, p)); },
  dragLen: (side, ratio) => {
    const tr = editor.tr;
    if (deckDrag.bars != null) {
      const want = deckDrag.bars * ratio;
      const n = BAR_OPTIONS.reduce((a, b) => Math.abs(Math.log(b / want)) < Math.abs(Math.log(a / want)) ? b : a);
      if (n === tr.bars) return;
      tr.bars = n;
    } else {
      const sec = Math.max(1, Math.min(30, Math.round(deckDrag.seconds * ratio * 2) / 2));
      if (sec === tr.seconds) return;
      tr.seconds = sec;
    }
    tr.auto = false;
    editor.changed();
  },
  dragEnd: hit => {
    if (hit) { if (S.play?.kind === 'preview') startPreview(engine.now() - S.play.base); return; }
    if (S.play?.kind === 'mix' && deckScrub != null) { const t = deckScrub; deckScrub = null; startMix(Math.max(0, t), S.play.voices); return; }
    if (S.play?.kind === 'preview' && S.deckCursor != null) startPreview(S.deckCursor - S.play.base);
  },
  scrub: t => {
    if (S.play?.kind === 'mix') { deckScrub = t; return; }
    S.deckCursor = Math.max(-4, t);
  },
  tapAt: t => {
    if (deckScrub != null) { t = deckScrub; deckScrub = null; }
    if (S.play?.kind === 'mix') { startMix(Math.max(0, t), S.play.voices); return; }
    if (!editor.tr) return;
    const base = buildTimeline([editor.A, editor.B], [editor.tr])[1].Ts;
    S.deckCursor = t;
    startPreview(t - base);
  },
  mixState: () => {
    if (!S.draft || !editor.tr || S.play?.kind === 'mix' || S.play?.kind === 'lib') return null;
    const { A, B } = editor, tr = S.draft.tr, m = beatMatchable(A, B);
    const cur = matchPreset(tr.styles);
    return {
      i: S.sel, n: Math.max(1, S.mix.trackIds.length - 1), label: `${A.name} → ${B.name}`,
      previewing: S.play?.kind === 'preview', dirty: !!S.draft.dirty,
      barsOk: m.ok, why: m.ok ? '' : `Short crossfade: ${m.why}`, bars: tr.bars ?? null, barOptions: BAR_OPTIONS,
      styles: [{ key: 'auto', label: 'Auto', on: !!tr.auto, title: "Pick position, length and style from both songs' analysis" },
        ...PRESETS.map(p => ({ key: p.key, label: p.label, stems: !!p.stems, on: !tr.auto && cur?.key === p.key }))],
    };
  },
  mixAction: (a, val) => {
    if (a === 'prev' || a === 'next') { openEditor(S.sel + (a === 'next' ? 1 : -1)); return; }
    if (a === 'preview') { if (S.play?.kind === 'preview') stopPreview(); else startPreview(S.deckCursor != null ? S.deckCursor - buildTimeline([editor.A, editor.B], [editor.tr])[1].Ts : undefined); return; }
    if (a === 'undo') { $('#edUndo').click(); return; }
    if (a === 'save') { $('#edSave').click(); return; }
    if (a === 'bars' && val) { $('#barsSel').value = val; $('#barsSel').dispatchEvent(new Event('change')); return; }
    if (a === 'style') {
      if (val === 'auto') { $('#presets [data-p="auto"]')?.click(); return; }
      editor.pushUndo();
      applyPreset(S.draft.tr, val);
      editor.changed();
    }
  },
  stemQuality: v => {
    const st = engine.ai.status(v.track.id);
    if (st?.state === 'done') return 'AI stems';
    if (st?.state === 'working') return `Quick split · AI ${Math.round(100 * (st.progress || 0))}%`;
    return engine.ai.enabled ? 'Quick split · AI queued' : 'Quick split';
  },
});
let deckDrag = null, deckScrub = null;
// Tempo taps on the decks restart playback from the same spot; wait for a pause in the taps.
let deckTempoTimer = 0;
function deckTempoChanged() { renderStrip(); clearTimeout(deckTempoTimer); deckTempoTimer = setTimeout(tempoChanged, 350); }

// Find music (Audius) state: results, per-track download status, and the listen-before-adding player.
const F = { results: [], busy: new Map(), ctl: null, preview: null, previewId: null, lastQuery: null };
const findAudio = new Audio();
findAudio.preload = 'none';


// ---------- persistence ----------
let saveTimer = null;
function saveMix() {
  wantAi();
  clearTimeout(saveTimer);
  const mix = S.mix;
  saveTimer = setTimeout(() => db.put('mixes', mix).catch(e => toast('Could not save: ' + e.message)), 250);
}
// AI stems for every song in this playlist, split in the background in playlist order.
function wantAi() { if (engine.ai.enabled) engine.ai.want(S.mix.trackIds.map(id => S.tracks.get(id)), id => engine.getBuffer(id)); }
function saveTrack(T) { const { rho, ...rest } = T; db.put('tracks', rest).catch(e => toast('Could not save: ' + e.message)); }

// ---------- tempo ----------
// Each mix keeps its own tempo settings: m.tempo = { trackId: bpm } for songs you sped up or
// slowed down, and m.sync = { on, bpm } for Beat sync, which plays every song at one tempo
// (half or double time where that's closer). The speed is put on each track as T.rho while
// this mix is open; the key never changes (pitch-locked stretch).
const clampRho = r => Math.max(1 - MAX_TEMPO, Math.min(1 + MAX_TEMPO, r));
function syncBpm(m = S.mix) {
  if (m.sync?.bpm) return m.sync.bpm;
  const T = m.trackIds.map(id => S.tracks.get(id)).find(t => t && gridOk(t));
  return T ? Math.round(T.bpm * 10) / 10 : 120;
}
function rhoFor(T, m = S.mix) {
  if (!m) return 1;
  if (m.sync?.on) return syncRate(T, syncBpm(m));
  const b = m.tempo?.[T.id];
  return b ? clampRho(b / T.bpm) : 1;
}
function applyTempo() {
  for (const T of S.tracks.values()) {
    const r = S.mix?.trackIds.includes(T.id) ? rhoFor(T) : 1;
    if (Math.abs(r - 1) > 1e-6) T.rho = r; else delete T.rho;
  }
}
const playBpm = T => T.bpm * rhoOf(T);
// After a tempo change: redraw, and if the mix is playing, carry on from the same spot in the
// song that's playing.
function tempoChanged() {
  saveMix();
  const now = S.play?.kind === 'mix' ? engine.now() : null;
  const old = S.play?.voices, v = old && now != null ? old.filter(x => x.Ts <= now && now < x.end).pop() : null;
  const at = v ? { i: old.indexOf(v), p: posAt(v, now) } : null;
  renderStrip();
  if (S.draft && editor.tr) { editor.recalc(); editor.refreshHeads(); editor.draw(); renderControls(); }
  if (S.play?.kind === 'preview') { stopAll(); startPreview(); }
  else if (at && !$('#shuffleChk').checked) {
    const vs = fullTimeline(), nv = vs[at.i];
    if (nv) startMix(Math.max(nv.Ts, timeAtPos(nv, at.p)), vs);
  }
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

// ---------- transitions ----------
const pairKey = (a, b) => `${a}>${b}`;

// A pair's automatic transition: the usual placement, or a radio edit when the mix asks for one.
function autoFor(A, B, m = S.mix) { return m?.radio ? radioTransition(A, B) : autoTransition(A, B); }
function transitionAt(i) {
  const ids = S.mix.trackIds;
  const A = S.tracks.get(ids[i]), B = S.tracks.get(ids[i + 1]);
  if (!A || !B) return null;
  const k = pairKey(ids[i], ids[i + 1]);
  if (!S.mix.trans[k]) { S.mix.trans[k] = autoFor(A, B); saveMix(); }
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
  return buildTimeline(tracks, trans, { mixOn: S.mix.mixOn !== false });
}

// Shuffled play: a new order each time, with Auto transitions for every new pair.
function shuffledTimeline() {
  const tracks = mixTracks();
  for (let i = tracks.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [tracks[i], tracks[j]] = [tracks[j], tracks[i]]; }
  const trans = tracks.slice(1).map((B, i) => autoFor(tracks[i], B));
  return buildTimeline(tracks, trans, { mixOn: S.mix.mixOn !== false });
}

// Re-run Auto for saved transitions still marked Auto that involve this track.
function refreshAutos(trackId) {
  for (const m of S.mixes) {
    let changed = false;
    for (const [k, tr] of Object.entries(m.trans)) {
      const [a, b] = k.split('>');
      if (!tr.auto || (a !== trackId && b !== trackId)) continue;
      const A = S.tracks.get(a), B = S.tracks.get(b);
      if (A && B) { m.trans[k] = autoFor(A, B, m); changed = true; }
    }
    if (changed) db.put('mixes', m);
  }
}

// ---------- library ----------
async function analyseBuffer(buf, keep = null) {
  await new Promise(r => setTimeout(r, 0));
  const a = analyze(buf, keep);
  try { a.key = await detectKey(buf); } catch (e) { console.warn('key detection failed', e); a.key = null; }
  return a;
}

// meta: optional per-file extras for the track (a name, and where it came from).
async function addFiles(files, meta = null) {
  const all = [...files];
  const list = all.filter(f => f.type.startsWith('audio/') || /\.(mp3|m4a|aac|wav|flac|ogg|opus|aiff?)$/i.test(f.name));
  const added = [];
  if (!list.length) { toast('No audio files found in that drop.'); return added; }
  for (const f of list) {
    const extra = meta?.[all.indexOf(f)] || {};
    const name = extra.name || f.name.replace(/\.[^.]+$/, '');
    S.busy.push(name); renderLibrary();
    try {
      const buf = await engine.decodeBlob(f);
      const a = await analyseBuffer(buf);
      const id = uid();
      const T = { id, name, addedAt: Date.now(), ...a, ...(extra.source ? { source: extra.source } : {}) };
      await db.put('files', f, id);
      await db.put('tracks', T);
      S.tracks.set(id, T);
      engine.cacheBuffer(id, buf);
      added.push(id);
      toast(`${name}: ${a.bpm.toFixed(1)} BPM · ${a.key?.camelot || 'key ?'}${mixGridOk(a) ? '' : ' · no clear beat grid'}. Finding its verses and choruses while the stems split…`);
      findLyricMap(T);
    } catch (e) {
      console.error(e);
      toast(`Couldn't read ${f.name}. Is it an audio format this browser can play?`);
    }
    S.busy.splice(S.busy.indexOf(name), 1);
    renderLibrary();
  }
  return added;
}

// Songs added before key/loudness analysis existed get it in the background, keeping their grid.
async function upgradeOldTracks() {
  const old = [...S.tracks.values()].filter(T => T.analysisVersion !== ANALYSIS_VERSION);
  for (const T of old) {
    S.busy.push(T.name); renderLibrary();
    try {
      const blob = await db.get('files', T.id);
      if (blob) {
        const buf = await engine.decodeBlob(blob);
        // A grid you fixed by hand is kept. Otherwise the new tempo detection wins if the song
        // keeps to its grid better than to the old one.
        const kept = await analyseBuffer(buf, { bpm: T.bpm, firstBeat: T.firstBeat });
        let a = kept;
        if (!T.gridFixed) {
          const fresh = analyze(buf);
          if (fresh.gridConfidence > kept.gridConfidence + 0.02) a = { ...fresh, key: kept.key };
        }
        Object.assign(T, a);
        delete T.vocalBars;       // per-bar, so redo it on the new grid
        applyTempo();             // Beat sync can only stretch songs with a usable grid
        saveTrack(T);
        refreshAutos(T.id);
        if (engine.ai.has(T.id)) learnVocals(T.id);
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
  S.tracks.delete(id); engine.forget(id);
  for (const m of S.mixes) {
    if (m.trackIds.includes(id)) { m.trackIds = m.trackIds.filter(x => x !== id); await db.put('mixes', m); }
  }
  closeEditor(true);
  renderAll();
}

function keyBadge(T) {
  const c = camelotOf(T);
  return c ? `<span class="key k${c.slice(0, -1)}">${c}</span>` : '<span class="key">—</span>';
}
const gridWarn = T => (mixGridOk(T) ? '' : '<span class="warn" title="No clear beat grid: transitions with this song are short crossfades">!</span>');

function aiBadge(T) {
  const st = engine.ai.status(T.id);
  if (!st) return '';
  if (st.state === 'done') return '<span class="aib done" title="AI stems ready (HTDemucs)">AI stems</span> ';
  if (st.state === 'working') return `<span class="aib work" title="Splitting into AI stems in the background">AI ${Math.round(100 * (st.progress || 0))}%</span> `;
  return '<span class="aib" title="Waiting its turn for AI stems">AI queued</span> ';
}
function renderAiStatus() {
  const el = $('#aiStatus'), m = engine.ai.model, ai = engine.ai;
  $('#aiOn').checked = ai.enabled;
  let t = '';
  if (!ai.enabled) t = 'Off: stems use the quick split.';
  else if (m.state === 'downloading') t = `Downloading the AI stem model, once: ${(m.got / 1e6).toFixed(0)} of ${m.total ? (m.total / 1e6).toFixed(0) : '~172'} MB`;
  else if (m.state === 'starting') t = 'Starting the AI stem model…';
  else if (m.state === 'error') t = `AI stems couldn't start: ${m.error}`;
  else if (ai.current) { const T = S.tracks.get(ai.current.id); t = `Splitting ${T ? T.name : 'a song'}: ${Math.round(100 * (ai.current.progress || 0))}%${m.backend ? ` (${m.backend === 'webgpu' ? 'GPU' : 'CPU'})` : ''}${ai.queue.length ? ` · ${ai.queue.length} more waiting` : ''}`; }
  else t = ai.done.size ? `${ai.done.size} song${ai.done.size > 1 ? 's' : ''} with AI stems. Songs in your playlist are split automatically.` : 'Songs in your playlist are split automatically.';
  el.textContent = t;
  $('#aiRetry').hidden = m.state !== 'error';
}
// Once a song has AI stems, its vocals come from the vocal stem: the DJ then really knows where
// the singing is, and never stacks two vocals.
async function learnVocals(id) {
  const T = S.tracks.get(id);
  if (!T || !T.bars) return;
  const pk = await engine.ai.peaks(id);
  const vb = pk && vocalBarsFrom(T, pk);
  if (!vb) return;
  T.vocalBars = vb;
  saveTrack(T); refreshAutos(id);
  decks?.refreshPeaks?.();
  // line the synced lyrics up with the real vocal stem now that it's here
  if (T.lyricMap && !T.lyricMap.vocalAligned) findLyricMap(T, { force: true, vocal: pk.vocals });
  if (S.draft && editor.tr) renderControls();
  renderStrip();
}
// Song structure from the internet: synced lyrics from LRCLIB give when each line is sung and
// which lines repeat (the chorus), so the cue points name real verses, choruses and the bridge.
// Runs right after a song is analysed, while its stems are still splitting.
const lyricQueue = [];
let lyricBusy = false;
function findLyricMap(T, opts = {}) {
  if (!T || (!opts.force && T.lyricTried)) return;
  lyricQueue.push([T, opts]);
  pumpLyrics();
}
async function pumpLyrics() {
  if (lyricBusy) return;
  lyricBusy = true;
  while (lyricQueue.length) {
    const [T, { vocal: v0, quiet, force } = {}] = lyricQueue.shift();
    if (!force && T.lyricTried) continue;
    let vocal = v0 || null;
    try {
      if (!vocal && engine.ai.has(T.id)) vocal = (await engine.ai.peaks(T.id))?.vocals || null;
      const r = await lyricSections(T, { vocal });
      T.lyricTried = Date.now();
      if (r) {
        T.lyricMap = { ...r, vocalAligned: !!vocal };
        if (!quiet) {
          const parts = songMap(T).sections.map(x => x.name);
          toast(`${T.name.slice(0, 40)}: cue points from synced lyrics (LRCLIB${r.source.offset ? `, lined up ${r.source.offset > 0 ? '+' : ''}${r.source.offset} s` : ''}): ${parts.slice(0, 8).join(', ')}${parts.length > 8 ? '…' : ''}`);
        }
      }
      saveTrack(T);
      decks?.refreshPeaks?.();
    } catch (e) { console.warn('lyrics lookup failed', e); }
    await new Promise(r => setTimeout(r, 400));   // be gentle with the free API
  }
  lyricBusy = false;
}

let aiRender = 0;
engine.ai.on((what, id) => {
  if (what === 'model' || what === 'state') { renderAiStatus(); return; }
  const now = performance.now();
  if (what === 'done' || what === 'failed' || !engine.ai.current || now - aiRender > 500) { aiRender = now; renderAiStatus(); if (!S.lib || S.play?.kind !== 'lib') renderLibrary(); }
  if (what === 'done') { decks?.refreshPeaks?.(); learnVocals(id); }
});

function renderLibrary() {
  const el = $('#libList');
  const tracks = [...S.tracks.values()].sort((a, b) => b.addedAt - a.addedAt);
  const busy = new Set(S.busy);
  const L = S.lib;
  el.innerHTML = S.busy.filter(n => !tracks.some(T => T.name === n)).map(n => `<div class="song busy"><span class="n">${esc(n)}</span><span class="m">Analysing tempo, key & loudness…</span></div>`).join('') +
    tracks.map(T => {
      const open = L?.id === T.id;
      const playing = open && S.play?.kind === 'lib';
      return `<div class="song ${busy.has(T.name) ? 'busy' : ''} ${open ? 'open' : ''}" data-id="${T.id}">
      <span class="n" title="${esc(T.name)}">${esc(T.name)}</span>
      <span class="m">${aiBadge(T)}${T.source?.kind === 'audius' && T.source.url ? `<a href="${esc(T.source.url)}" target="_blank" rel="noopener" class="src">Audius</a> · ` : ''}${T.bpm.toFixed(1)} BPM${gridWarn(T)} · ${keyBadge(T)} · ${fmtDur(T.duration)}${busy.has(T.name) ? ' · analysing…' : ''}</span>
      <span class="acts"><button data-act="stems" class="${open ? 'on' : ''}" title="Listen with stems: mute or solo drums, bass, vocals and other">${playing ? '■' : '▶'} Stems</button><button data-act="add" title="Add to the end of this playlist">+ Add</button><button data-act="del" title="Delete">✕</button></span>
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
  if (engine.ai.enabled) engine.ai.want([T], x => engine.getBuffer(x), { front: true });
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
    toast('Could not play: ' + e.message);
    if (S.play === play) stopAll();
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
  if (act === 'stems') {
    if (S.play?.kind === 'lib' && S.play.id === id) { stopAll(); return; }
    startLibPreview(id);
  } else if (act === 'add') {
    S.mix.trackIds.push(id);
    saveMix(); renderStrip(); renderEditor();
  } else if (act === 'del') {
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
  S.mix = m; S.draft = null; S.sel = null; S.reorderUndo = null; S.djUndo = null;
  try { localStorage.setItem('seam.mix', m.id); } catch (e) { /* private mode */ }
  renderAll();
  offerReplan();
}

// AI DJ plans made before the placement fix still mix A's end into B's start. Offer to re-plan.
const replanAsked = new Set();
async function offerReplan() {
  const m = S.mix;
  if (!m || replanAsked.has(m.id)) return;
  const ids = m.trackIds;
  let old = 0;
  for (let i = 0; i < ids.length - 1; i++) {
    const tr = m.trans[pairKey(ids[i], ids[i + 1])];
    if (tr && tr.dj && tr.pv !== PLACEMENT_V) old++;
  }
  if (!old) return;
  replanAsked.add(m.id);
  const go = await ask({
    title: 'Re-plan with the new mix points?',
    body: `${old} transition${old > 1 ? 's' : ''} in "${m.name}" ${old > 1 ? 'were' : 'was'} planned by the AI DJ before its fix, so ${old > 1 ? 'they still mix' : 'it still mixes'} the end of one song into the start of the next. Re-plan them now? Undo DJ brings them back.`,
    ok: 'Re-plan', cancel: 'Not now',
  });
  if (go && S.mix === m) $('#djBtn').click();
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
    trans: S.mix.trans,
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
    for (const t of data.tracks) {
      const hit = S.tracks.get(t.id) || lib.find(x => x.name === t.name && Math.abs(x.duration - t.duration) < 2);
      if (hit) idMap[t.id] = hit.id; else missing.push(t.name);
    }
    const m = newMix(data.name + ' (imported)');
    m.mixOn = data.mixOn !== false;
    m.trackIds = data.tracks.map(t => idMap[t.id]).filter(Boolean);
    let bad = 0;
    for (const [k, tr0] of Object.entries(data.trans || {})) {
      const [a, b] = k.split('>');
      if (!idMap[a] || !idMap[b]) continue;
      const tr = migrateTransition(tr0);
      if (validateTransition(tr).length) { bad++; continue; } // invalid ones fall back to Auto
      m.trans[pairKey(idMap[a], idMap[b])] = tr;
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
  const on = S.mix.mixOn !== false;
  $('#mixState').textContent = !ids.length ? '' : on ? `${ids.length} songs · mixed` : `${ids.length} songs · Mix is off, songs play back to back`;
  $('#reorderBtn').disabled = ids.length < 3;
  $('#undoReorder').hidden = !S.reorderUndo;
  $('#djBtn').disabled = ids.length < 2 || !!S.djRun;
  $('#wordBtn').disabled = ids.length < 2 || !!S.djRun;
  $('#undoDj').hidden = !S.djUndo || !!S.djRun;
  applyTempo();
  $('#syncOn').checked = !!S.mix.sync?.on;
  $('#radioChk').checked = !!S.mix.radio;
  $('#syncBpm').hidden = !S.mix.sync?.on;
  if (document.activeElement !== $('#syncBpm')) $('#syncBpm').value = syncBpm().toFixed(1);
  if (!ids.length) { el.innerHTML = '<div class="empty" style="padding:20px">Add songs from the library with <b>+ Add</b>.</div>'; return; }
  let html = '';
  ids.forEach((id, i) => {
    const T = S.tracks.get(id);
    if (!T) return;
    const cls = S.sel != null && i === S.sel ? 'selA' : S.sel != null && i === S.sel + 1 ? 'selB' : '';
    html += `<div class="card ${cls}" data-i="${i}">
      <span class="n" title="${esc(T.name)}">${i + 1}. ${esc(T.name)}</span>
      <span class="m">${tempoBtn(T)}${gridWarn(T)} · ${keyBadge(T)} · ${fmtDur(T.duration)}</span>
      <span class="acts"><button data-act="left" ${i === 0 ? 'disabled' : ''} title="Move earlier">◀</button><button data-act="right" ${i === ids.length - 1 ? 'disabled' : ''} title="Move later">▶</button><button data-act="rm" title="Remove from playlist">✕</button></span>
    </div>`;
    if (i < ids.length - 1) {
      const t = transitionAt(i);
      let label = '';
      if (t) {
        const tm = transitionTiming(t.A, t.B, t.tr);
        label = `${t.tr.auto ? 'Auto' : 'Custom'} · ${tm.matched ? `${t.tr.bars} bar${t.tr.bars === 1 ? '' : 's'}` : `${tm.D.toFixed(0)} s fade`}`;
      }
      const why = t?.tr.dj?.why;
      html += `<button class="chip ${i === S.sel ? 'on' : ''} ${on ? '' : 'off'} ${t?.tr.dj ? 'djc' : ''}" data-sel="${i}" title="${esc(why ? `${({ ai: 'AI DJ', model: 'Learned from you', wordplay: 'Wordplay' })[t.tr.dj.by] || 'DJ rules'}: ${why}\nClick to edit.` : 'Edit this transition')}">${t?.tr.dj ? '✦ ' : ''}${esc(label)}</button>`;
    }
  });
  el.innerHTML = html;
}
function tempoBtn(T) {
  const r = rhoOf(T), pct = (r - 1) * 100;
  const reached = gridOk(T) && Math.abs(syncRate(T, syncBpm()) - pickRate(syncBpm(), T.bpm).r) < 1e-6;
  const tip = S.mix.sync?.on ? (reached ? `Beat sync: plays at ${playBpm(T).toFixed(1)} BPM (its own is ${T.bpm.toFixed(1)}). Key unchanged.` : `Beat sync can't take this song to ${syncBpm().toFixed(1)} BPM (${gridOk(T) ? 'more than 20% away' : 'no clear beat grid'}), so it keeps its own tempo.`)
    : `Tempo: its own is ${T.bpm.toFixed(1)} BPM. Click to speed it up or slow it down (key stays the same).`;
  return `<button class="tempo ${Math.abs(pct) > 0.05 ? 'chg' : ''} ${S.mix.sync?.on ? 'synced' : ''}" data-act="tempo" title="${esc(tip)}">${S.mix.sync?.on && reached ? '⇄ ' : ''}${playBpm(T).toFixed(1)} BPM${Math.abs(pct) > 0.05 && !S.mix.sync?.on ? ` <i>${pct > 0 ? '+' : ''}${pct.toFixed(1)}%</i>` : ''}</button>`;
}

// The tempo control for one song: a ±20% fader, a BPM box, Reset, and Sync (to the song before).
function openTempo(i, anchor) {
  const T = S.tracks.get(S.mix.trackIds[i]);
  if (!T) return;
  const pop = $('#tempoPop');
  const prev = i > 0 ? S.tracks.get(S.mix.trackIds[i - 1]) : null;
  const synced = !!S.mix.sync?.on;
  const render = () => {
    const bpm = synced ? syncBpm() : playBpm(T), pct = (rhoOf(T) - 1) * 100;
    pop.innerHTML = `<div class="th"><b>${esc(T.name)}</b><button class="x" data-t="close" title="Close">✕</button></div>
      ${synced ? `<p class="muted">Beat sync is on, so this sets the tempo of every song in the mix.</p>` : `<p class="muted">Own tempo ${T.bpm.toFixed(1)} BPM. The key stays the same.</p>`}
      <div class="tr"><input type="range" id="tpRange" min="${-MAX_TEMPO * 100}" max="${MAX_TEMPO * 100}" step="0.1" value="${synced ? 0 : pct.toFixed(1)}" ${synced ? 'hidden' : ''}>
      <label><input type="number" id="tpBpm" step="0.1" min="40" max="250" value="${bpm.toFixed(1)}"> BPM</label>${synced ? '' : `<span class="pct">${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%</span>`}</div>
      <div class="tb">
        ${synced ? '' : `<button data-t="reset">Reset</button>`}
        ${!synced && prev && gridOk(prev) && gridOk(T) ? `<button data-t="sync" title="Match the tempo of ${esc(prev.name)} (${playBpm(prev).toFixed(1)} BPM), so they mix without stretching">⇄ Sync to previous</button>` : ''}
        ${!synced && gridOk(T) ? `<button data-t="all" class="primary" title="Turn on Beat sync with this song's tempo">Beat sync all to ${playBpm(T).toFixed(1)}</button>` : ''}
      </div>`;
  };
  const setRho = r => {
    S.mix.tempo = S.mix.tempo || {};
    r = clampRho(r);
    if (Math.abs(r - 1) < 1e-4) delete S.mix.tempo[T.id]; else S.mix.tempo[T.id] = Math.round(T.bpm * r * 100) / 100;
    applyTempo();
  };
  render();
  pop.hidden = false;
  const box = anchor.getBoundingClientRect();
  pop.style.left = Math.max(8, Math.min(window.innerWidth - 330, box.left)) + 'px';
  pop.style.top = (box.bottom + 6 + window.scrollY) + 'px';
  pop.oninput = e => {
    if (e.target.id === 'tpRange') {
      setRho(1 + e.target.value / 100);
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
      if (synced) { S.mix.sync.bpm = b; applyTempo(); }
      else setRho(b / T.bpm);
      render(); tempoChanged();
    }
  };
  pop.onclick = e => {
    const t = e.target.closest('[data-t]')?.dataset.t;
    if (t === 'close') { pop.hidden = true; return; }
    if (t === 'reset') setRho(1);
    if (t === 'sync') setRho(pickRate(playBpm(prev), T.bpm).r);
    if (t === 'all') { S.mix.sync = { on: true, bpm: Math.round(playBpm(T) * 10) / 10 }; pop.hidden = true; applyTempo(); tempoChanged(); toast(`Beat sync on: every song plays at ${S.mix.sync.bpm.toFixed(1)} BPM.`); return; }
    if (t) { render(); tempoChanged(); }
  };
}
document.addEventListener('pointerdown', e => {
  const pop = $('#tempoPop');
  if (!pop.hidden && !pop.contains(e.target) && !e.target.closest('[data-act="tempo"]')) pop.hidden = true;
});
$('#syncOn').addEventListener('change', e => {
  S.mix.sync = { ...(S.mix.sync || {}), on: e.target.checked };
  if (e.target.checked && !S.mix.sync.bpm) S.mix.sync.bpm = syncBpm();
  $('#tempoPop').hidden = true;
  applyTempo(); tempoChanged();
  if (e.target.checked) {
    const off = mixTracks().filter(T => Math.abs(syncRate(T, syncBpm()) - pickRate(syncBpm(), T.bpm).r) > 1e-6);
    toast(`Beat sync on: songs play at ${syncBpm().toFixed(1)} BPM, key unchanged.${off.length ? ` ${off.length} song${off.length > 1 ? 's' : ''} can't get there and keep${off.length > 1 ? '' : 's'} ${off.length > 1 ? 'their' : 'its'} own tempo.` : ''}`);
  }
});
$('#syncBpm').addEventListener('change', e => {
  const b = +e.target.value;
  if (!(b >= 40 && b <= 250)) { e.target.value = syncBpm().toFixed(1); return; }
  S.mix.sync = { on: true, bpm: b };
  applyTempo(); tempoChanged();
});

$('#strip').addEventListener('click', async e => {
  const sel = e.target.closest('[data-sel]')?.dataset.sel;
  if (sel != null) { openEditor(+sel); return; }
  if (e.target.closest('[data-act="tempo"]')) { openTempo(+e.target.closest('.card').dataset.i, e.target.closest('[data-act="tempo"]')); return; }
  const act = e.target.dataset.act;
  const card = e.target.closest('.card');
  if (!act || !card) return;
  if (!(await confirmDiscard())) return;
  const i = +card.dataset.i, ids = S.mix.trackIds;
  stopAll();
  if (act === 'left') [ids[i - 1], ids[i]] = [ids[i], ids[i - 1]];
  if (act === 'right') [ids[i + 1], ids[i]] = [ids[i], ids[i + 1]];
  if (act === 'rm') ids.splice(i, 1);
  S.reorderUndo = null; S.djUndo = null;
  closeEditor(true);
  saveMix(); renderStrip(); renderEditor();
});

$('#reorderBtn').addEventListener('click', async () => {
  if (!(await confirmDiscard())) return;
  stopAll();
  const before = S.mix.trackIds.slice();
  const model = modelOn() ? loadModel() : null, byYou = !!model?.nets?.order;
  const next = (byYou ? modelOrder(model, mixTracks()) : smartReorder(mixTracks())).map(T => T.id);
  if (next.join() === before.join()) { toast('This order already flows best.'); return; }
  S.reorderUndo = before;
  S.mix.trackIds = next;
  closeEditor(true);
  saveMix(); renderStrip(); renderEditor();
  toast(byYou ? 'Reordered the way you order songs (learned from your mixes).' : 'Reordered by tempo, key and energy.');
});
$('#arcBtn').addEventListener('click', async () => {
  if (!(await confirmDiscard())) return;
  stopAll();
  const before = S.mix.trackIds.slice();
  const next = energyArc(mixTracks()).map(T => T.id);
  if (next.join() === before.join()) { toast('Already in an energy arc.'); return; }
  S.reorderUndo = before;
  S.mix.trackIds = next;
  closeEditor(true);
  saveMix(); renderStrip(); renderEditor();
  toast('Ordered as an energy arc: warm up, peak in the middle, wind down.');
});

// ---------- radio edits ----------
function setRadio(on) {
  if (!!S.mix.radio === on) return;
  S.mix.radio = on;
  let planned = 0;
  for (const [k, tr] of Object.entries(S.mix.trans)) {
    const [a, b] = k.split('>'), A = S.tracks.get(a), B = S.tracks.get(b);
    if (!A || !B) continue;
    if (tr.auto) S.mix.trans[k] = autoFor(A, B); else planned++;
  }
  if (S.draft) { const t = S.mix.trans[S.draft.k]; if (t?.auto && !S.draft.dirty) { S.draft.tr = cloneTr(t); renderEditor(); } }
  saveMix(); renderStrip();
  toast(on ? `Radio edits on: songs leave after their first chorus.${planned ? ` Tap AI DJ to re-plan the ${planned} transition${planned > 1 ? 's' : ''} it or you set by hand.` : ''}` : 'Radio edits off: songs play out to their last chorus.');
}
$('#radioChk').addEventListener('change', e => setRadio(e.target.checked));

// ---------- build a set from text ----------
let setMatches = [];
const setBusy = new Map(), setBound = new Map();   // phrase -> track found for it on Audius
function renderSetMatches() {
  const text = $('#setText').value;
  setMatches = matchSet(text, [...S.tracks.values()].filter(T => ![...setBound.values()].includes(T.id)))
    .map(m => (!m.T && setBound.has(m.q) && S.tracks.get(setBound.get(m.q)) ? { ...m, T: S.tracks.get(setBound.get(m.q)) } : m));
  $('#setMatches').innerHTML = setMatches.length ? setMatches.map((m, i) => `<div class="sm ${m.T ? 'ok' : 'miss'}">
      <span class="si">${i + 1}</span>
      <span class="sq">${esc(m.q)}</span>
      <span class="sa">${m.T ? `→ ${esc(m.T.name)}` : setBusy.has(m.q) ? esc(setBusy.get(m.q)) : `not in your library <button type="button" data-find="${esc(m.q)}">Find on Audius</button>`}</span>
    </div>`).join('') : '<p class="muted">Songs appear here as you type.</p>';
  const miss = setMatches.filter(m => !m.T).length, got = setMatches.length - miss;
  $('#setOk').disabled = !setMatches.length || setBusy.size > 0;
  $('#setOk').textContent = !setMatches.length ? 'Build' : pairMode(text) ? (miss ? `Find ${miss} on Audius and mix` : 'Find the best mix') : `Build (${got} song${got === 1 ? '' : 's'}${miss ? `, find ${miss} on Audius` : ''})`;
}
let setTimer = 0;
$('#setText').addEventListener('input', () => { clearTimeout(setTimer); setTimer = setTimeout(renderSetMatches, 120); });
$('#setBtn').addEventListener('click', () => {
  try { $('#setText').value = localStorage.getItem('seam.setText') || ''; } catch (e) { /* private mode */ }
  $('#setRadio').checked = !!S.mix.radio;
  renderSetMatches();
  $('#setDlg').showModal();
  $('#setText').focus();
});
$('#setCancel').addEventListener('click', () => $('#setDlg').close());
// Get a song you named that isn't in your library from Audius (free, legal streams).
async function findOnAudius(q) {
  if (setBusy.has(q)) return null;
  setBusy.set(q, 'Searching Audius…'); renderSetMatches();
  try {
    const [t] = await audius.search({ query: q, limit: 5 });
    if (!t) { setBusy.set(q, 'Not found on Audius either'); renderSetMatches(); setTimeout(() => { setBusy.delete(q); renderSetMatches(); }, 2500); return null; }
    setBusy.set(q, `Downloading ${t.title}…`); renderSetMatches();
    const file = await audius.fetchTrack(t, p => { setBusy.set(q, `Downloading ${t.title}${p != null ? ` ${Math.round(p * 100)}%` : '…'}`); const el = [...document.querySelectorAll('#setMatches .sm')].find(x => x.querySelector('.sq')?.textContent === q); if (el) el.querySelector('.sa').textContent = setBusy.get(q); });
    setBusy.set(q, 'Analysing…'); renderSetMatches();
    const [id] = await addFiles([file], [{ name: `${t.artist} – ${t.title}`, source: { kind: 'audius', id: String(t.id), url: t.url, artist: t.artist, title: t.title, genre: t.genre } }]);
    if (id) setBound.set(q, id);
    return id || null;
  } catch (err) {
    toast(err.message || "Couldn't get that from Audius.");
    return null;
  } finally { setBusy.delete(q); renderSetMatches(); }
}
$('#setMatches').addEventListener('click', e => {
  const q = e.target.closest('[data-find]')?.dataset.find;
  if (q) findOnAudius(q);
});
$('#setForm').addEventListener('submit', async e => {
  e.preventDefault();
  const text = $('#setText').value;
  try { localStorage.setItem('seam.setText', text); } catch (err) { /* private mode */ }
  // anything not in the library: fetch it from Audius first
  renderSetMatches();
  const missing = setMatches.filter(m => !m.T).map(m => m.q);
  if (missing.length) {
    $('#setOk').disabled = true; $('#setOk').textContent = 'Getting songs…';
    for (const q of missing) await findOnAudius(q);
    renderSetMatches();
  }
  const ids = setMatches.filter(m => m.T).map(m => m.T.id);
  if (!ids.length) { toast("Couldn't find those songs in your library or on Audius."); return; }
  const pair = pairMode(text);
  $('#setDlg').close();
  if (!(await confirmDiscard())) return;
  stopAll();
  let order = ids, note = '';
  if (pair && ids.length === 2) {
    // "A x B": analyse both ways round and keep the better mix
    const [A, B] = ids.map(id => S.tracks.get(id));
    const ab = pairScore(A, B), ba = pair.fixed ? null : pairScore(B, A);
    if (ba && ba.score > ab.score) order = [B.id, A.id];
    const win = order[0] === A.id ? ab : ba;
    note = pair.fixed ? '' : ` Mixes best as ${S.tracks.get(order[0]).name.slice(0, 30)} → ${S.tracks.get(order[1]).name.slice(0, 30)} (${win.score} vs ${(order[0] === A.id ? ba : ab).score}/100).`;
  } else if ($('#setArc').checked) order = energyArc(order.map(id => S.tracks.get(id))).map(T => T.id);
  const before = S.mix.trackIds.slice();
  S.mix.trackIds = $('#setAppend').checked ? [...before, ...order.filter(id => !before.includes(id))] : order;
  S.reorderUndo = before;
  closeEditor(true);
  setRadio(!!$('#setRadio').checked);
  // plan the new transitions with the AI DJ (32-bar phrases, clean stem moves)
  const tl = S.mix.trackIds.map(id => S.tracks.get(id));
  const pairs = [];
  for (let i = 0; i + 1 < tl.length; i++) {
    const k = `${tl[i].id}>${tl[i + 1].id}`;
    const tr = S.mix.trans[k];
    if (!tr || tr.auto || tr.dj) pairs.push({ i, k, A: tl[i], B: tl[i + 1] });
  }
  if (pairs.length && !S.mix.radio) {
    const model = modelOn() ? loadModel() : null;
    const rest = [];
    for (const p of pairs) { const tr = model && modelTransition(model, p.A, p.B); if (tr) S.mix.trans[p.k] = tr; else rest.push(p); }
    if (rest.length) rulePlan(rest).forEach((tr, n) => { S.mix.trans[rest[n].k] = tr; });
  }
  saveMix(); renderStrip(); renderEditor();
  const first = pair ? S.mix.trackIds.indexOf(order[0]) : 0;
  if (S.mix.trackIds.length >= 2) {
    await openEditor(Math.max(0, first));
    if (pair) {
      const tr = S.mix.trans[`${order[0]}>${order[1]}`];
      toast(`${tr?.dj?.why || 'Mix planned.'}${note} Previewing it now.`);
      startPreview();
      return;
    }
  }
  const missed = setMatches.filter(m => !m.T).length;
  toast(`Set built: ${order.length} song${order.length > 1 ? 's' : ''}${missed ? `, ${missed} not found` : ''}, transitions planned by the AI DJ. Undo reorder puts the old playlist back.`);
});

$('#undoReorder').addEventListener('click', () => {
  if (!S.reorderUndo) return;
  stopAll();
  S.mix.trackIds = S.reorderUndo; S.reorderUndo = null;
  closeEditor(true);
  saveMix(); renderStrip(); renderEditor();
});

// ---------- AI DJ ----------
// Claude, when this page runs inside Claude and the viewer allows it. Elsewhere the DJ rules plan alone.
let samplePromise = null, aiRefused = false;
function getSample() {
  if (aiRefused || !window.claude?.use) return Promise.resolve(null);
  return (samplePromise ||= window.claude.use('sample').catch(() => null));
}
function djStatus(text) {
  $('#djStatus').hidden = !text;
  $('#djStatus').textContent = text || '';
}
$('#djBtn').addEventListener('click', async () => {
  if (S.djRun) return;
  const ids = S.mix.trackIds.slice();
  // Only the two songs you have selected (the open transition); every other transition stays as it is.
  const sel = S.sel;
  if (sel == null || sel >= ids.length - 1) { toast('Tap the transition chip between two songs first. The AI DJ mixes just those two and leaves the rest alone.'); return; }
  if (!(await confirmDiscard())) return;
  stopAll();
  const A0 = S.tracks.get(ids[sel]), B0 = S.tracks.get(ids[sel + 1]);
  if (!A0 || !B0) return;
  const pairs = [{ A: A0, B: B0, k: pairKey(ids[sel], ids[sel + 1]) }];
  // The AI DJ plans every transition with the AI DJ Mixing System research (typed mix points
  // scored out of 100, dynamic overlap, clean stem moves). Your own transitions are still
  // remembered for Forget my style, and Undo DJ brings back anything it replaced.
  saveStyle(collectExamples(S.mixes, S.tracks));
  const style = null;
  const todo = pairs;
  const kept = 0, replaced = pairs.filter(p => isMine(S.mix.trans[p.k])).length;
  const model = modelOn() && !S.mix.radio ? loadModel() : null;
  const learned = new Map();
  if (model) for (const p of todo) { const tr = modelTransition(model, p.A, p.B); if (tr) learned.set(p.k, tr); }
  const ask_ = todo.filter(p => !learned.has(p.k));
  const ctl = new AbortController();
  S.djRun = ctl;
  $('#djStop').hidden = false;
  djStatus('Reading the songs…');
  renderStrip();
  let res;
  try {
    const sample = ask_.length ? await getSample() : null;
    res = !ask_.length ? { plan: [], by: 'model' } : await planMix(ask_, { sample, signal: ctl.signal, style, radio: !!S.mix.radio, onStatus: () => djStatus(`The DJ is planning ${ask_.length} transition${ask_.length > 1 ? 's' : ''}…`) });
  } finally {
    S.djRun = null;
    $('#djStop').hidden = true;
    djStatus('');
  }
  if (res.note === 'cancelled') { renderStrip(); toast('AI DJ stopped. Nothing changed.'); return; }
  if (['not_granted', 'sampling_disabled', 'not_declared', 'capability_disabled'].includes(res.note)) aiRefused = true;
  if (S.mix.trackIds.join() !== ids.join()) { renderStrip(); toast('The playlist changed while the DJ was planning. Try again.'); return; }
  S.djUndo = Object.fromEntries(todo.map(p => [p.k, S.mix.trans[p.k] ? cloneTr(S.mix.trans[p.k]) : null]));
  ask_.forEach((p, i) => { S.mix.trans[p.k] = res.plan[i]; });
  for (const [k, tr] of learned) S.mix.trans[k] = tr;
  closeEditor(true);
  saveMix(); renderStrip(); renderEditor();
  openEditor(sel);
  const n = todo.length, s = n > 1 ? 's' : '';
  const lrn = learned.size ? ` ${learned.size} planned by the nets trained on your mixes.` : '';
  const keep = kept ? ` Kept ${kept} of yours as you made ${kept > 1 ? 'them' : 'it'}.` : '';
  if (res.by === 'model') { toast(`Mixed ${A0.name.slice(0, 30)} → ${B0.name.slice(0, 30)} the way you mix (trained on your mixes).${replaced ? ' Undo DJ brings back what you had.' : ''} Other transitions untouched.`); return; }
  const extra = lrn + keep + (S.mix.radio ? ' Radio edits are on, so songs leave after their first chorus.' : ' Clean moves: one vocal and one bassline at a time.') + (replaced ? ` Replaced ${replaced} you made; Undo DJ brings ${replaced > 1 ? 'them' : 'it'} back.` : '');
  toast((res.by === 'ai' ? `AI DJ planned ${n} transition${s}. Hover a ✦ chip to see why.`
    : res.note === 'no-ai' ? `Planned ${n} transition${s} with the DJ rules. (Claude's AI isn't available on this copy of Seam.)`
      : res.note === 'rate_limited' ? `Claude is busy or you're at your usage limit, so the DJ rules planned ${n} transition${s}.`
        : `Planned ${n} transition${s} with the DJ rules (Claude didn't answer).`) + extra);
});
$('#modelUse').checked = modelOn();
$('#modelUse').addEventListener('change', e => { setModelOn(e.target.checked); toast(e.target.checked ? 'The AI DJ plans with what it learned from your mixes.' : 'The AI DJ plans with its own rules.'); });
$('#trainBtn').addEventListener('click', async e => {
  e.target.closest('details')?.removeAttribute('open');
  if (S.djRun) return;
  // read-only: copies of your mixes are trained on; nothing in them is changed or saved
  const mixes = structuredClone(S.mixes.map(m => ({ id: m.id, trackIds: m.trackIds, trans: m.trans })));
  try {
    djStatus('Training on your transitions…');
    const m = await trainModel(mixes, S.tracks, { onStatus: djStatus });
    saveModel(m);
    djStatus('');
    await ask({ title: '🧠 What the AI DJ learned from you', body: describeModel(m), ok: 'Nice', cancel: 'Close' });
  } catch (err) {
    djStatus('');
    toast(err.message || 'Training failed.');
  }
});
$('#forgetStyle').addEventListener('click', async e => {
  e.target.closest('details')?.removeAttribute('open');
  const n = collectExamples([], S.tracks).length;
  const here = S.mixes.reduce((c, m) => c + Object.values(m.trans).filter(isMine).length, 0);
  if (!(await ask({ title: 'Forget your mixing style?', body: `The DJ has remembered ${n} transition${n === 1 ? '' : 's'} you made. It forgets them, but still learns from the ${here} hand-made transition${here === 1 ? '' : 's'} saved in your mixes until you change those.`, ok: 'Forget', danger: true }))) return;
  forgetStyle();
  toast('Forgot your remembered transitions.');
});
// Wordplay: cut A into B on a word they share (from the synced lyrics). Only the selected pair.
$('#wordBtn').addEventListener('click', async () => {
  if (S.djRun) return;
  const ids = S.mix.trackIds, sel = S.sel;
  if (sel == null || sel >= ids.length - 1) { toast('Tap the transition chip between two songs first, then Wordplay.'); return; }
  const A = S.tracks.get(ids[sel]), B = S.tracks.get(ids[sel + 1]);
  if (!A || !B) return;
  const missing = [A, B].filter(T => !T.lyricMap?.lines?.some(l => l.wp));
  if (missing.length) {
    const tried = missing.filter(T => T.lyricTried && T.lyricMap === undefined && Date.now() - T.lyricTried < 6e5);
    if (tried.length === missing.length) { toast(`No synced lyrics found for ${missing.map(T => T.name.slice(0, 30)).join(' or ')}, so there are no words to play on.`); return; }
    missing.forEach(T => findLyricMap(T, { force: true, quiet: true }));
    toast(`Getting the lyrics for ${missing.map(T => T.name.slice(0, 30)).join(' and ')}… press Wordplay again in a few seconds.`);
    return;
  }
  const pts = wordplayPoints(A, B);
  if (!pts.length) { toast(`No wordplay here: none of ${A.name.slice(0, 30)}'s lines end on a word that ${B.name.slice(0, 30)} starts a line with. Try another pair or order.`); return; }
  if (!(await confirmDiscard())) return;
  stopAll();
  const k = pairKey(ids[sel], ids[sel + 1]);
  S.wordIdx = S.wordIdx || {};
  const prev = S.mix.trans[k];
  const n = prev?.dj?.by === 'wordplay' ? ((S.wordIdx[k] ?? -1) + 1) % pts.length : 0;
  S.wordIdx[k] = n;
  if (prev?.dj?.by !== 'wordplay') S.djUndo = { [k]: prev ? cloneTr(prev) : null };
  S.mix.trans[k] = wordplayTransition(A, B, pts[n], n, pts.length);
  closeEditor(true);
  saveMix(); renderStrip(); renderEditor();
  await openEditor(sel);
  const fmt = t => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  toast(`Wordplay ${n + 1} of ${pts.length}: cuts at ${fmt(pts[n].cutA)} in A (${pts[n].partA || 'a line'}) into ${fmt(pts[n].cutB)} in B (${pts[n].partB || 'a line'}). Previewing.${pts.length > 1 ? ' Press again for the next.' : ''} Undo DJ brings back what you had.`);
  startPreview();
});
$('#djStop').addEventListener('click', () => S.djRun?.abort());
$('#undoDj').addEventListener('click', () => {
  if (!S.djUndo) return;
  stopAll();
  for (const [k, tr] of Object.entries(S.djUndo)) { if (tr) S.mix.trans[k] = tr; else delete S.mix.trans[k]; }
  S.djUndo = null;
  closeEditor(true);
  saveMix(); renderStrip(); renderEditor();
  toast('Back to the transitions you had before.');
});

// ---------- editor ----------
const editor = new Editor($('#editor'), {
  onChange: () => { markDirty(); renderControls(); },
  onTrackChange: T => { regrid(T); saveTrack(T); refreshAutos(T.id); renderLibrary(); renderStrip(); renderControls(); },
  onSeek: t => startPreview(t),
});
$('#editor').addEventListener('lengthchange', () => { markDirty(); renderControls(); });

// The decks are where transitions are edited now: the editor's moves (volume, EQ, filter, effect,
// loop, stems), tempo match and its menu move under the decks' mix bar, and its own waveform
// view goes. Customize opens a curves-only view there to draw a move's curves over the window.
{
  const tools = decks.tools;
  const row = document.createElement('div');
  row.className = 'trow';
  row.append($('#ings'));
  const opts = document.createElement('div');
  opts.className = 'topts';
  opts.append($('#tempoWrap'), $('#noGrid'), $('#syncInfo'), $('#editor .ed-toolbar details.menu'));
  const curves = document.createElement('div');
  curves.className = 'dcurves';
  curves.hidden = true;
  curves.append($('#editor .canvasWrap'));
  tools.append(row, opts, $('#sheet'), $('#curvebar'), curves);
  editor.curvesOnly = true;
  $('#editor').classList.add('ondecks');
}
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
  stopPreview();
  const t = transitionAt(i);
  if (!t) return;
  S.sel = i;
  S.draft = { k: t.k, tr: cloneTr(t.tr), dirty: false };
  editor.setCustomize(null);
  closeSheet();
  renderStrip(); renderEditor();
}

function closeEditor(force = false) {
  if (!force && S.draft?.dirty) return;
  S.sel = null; S.draft = null;
  editor.tr = null;
  stopPreview();
}

function saveDraft() {
  if (!S.draft) return;
  const errs = validateTransition(S.draft.tr);
  if (errs.length) { toast('Not saved: ' + errs.join(', ')); return false; }
  if (S.draft.tr.dj && S.draft.dirty) delete S.draft.tr.dj; // edited by hand: yours now
  S.mix.trans[S.draft.k] = cloneTr(S.draft.tr);
  S.draft.dirty = false;
  saveMix();
  saveStyle(collectExamples(S.mixes, S.tracks)); // the DJ remembers how you mix
  $('#edDirty').hidden = true;
  $('#edSave').disabled = true;
  renderStrip();
  return true;
}

$('#edSave').addEventListener('click', () => { if (saveDraft()) toast('Transition saved.'); });
$('#edClose').addEventListener('click', async () => {
  if (S.draft?.dirty) {
    const discard = await ask({ title: 'Discard changes?', body: 'Your edits to this transition will be lost.', ok: 'Discard', cancel: 'Keep editing', danger: true });
    if (!discard) return;
  }
  closeEditor(true);
  renderStrip(); renderEditor();
});
$('#edUndo').addEventListener('click', () => { if (!editor.popUndo()) toast('Nothing to undo.'); });

function renderEditor() {
  const ids = S.mix.trackIds;
  const ok = S.draft && S.sel != null && S.sel < ids.length - 1 && transitionAt(S.sel)?.k === S.draft.k;
  if (!ok && S.draft) { S.draft = null; S.sel = null; }
  $('#editor').style.display = ok ? '' : 'none';
  $('#emptyEd').style.display = ok ? 'none' : '';
  if (!ok) {
    $('#emptyEd').innerHTML = S.tracks.size < 2
      ? '<b>Add at least two songs</b> to the library: use <b>+ Add songs</b> or drop files here.'
      : ids.length < 2 ? '<b>Put two songs in the playlist</b> with <b>+ Add</b> to get a transition between them.'
        : 'Pick a transition chip between two songs to edit it.';
    return;
  }
  const { A, B } = transitionAt(S.sel);
  $('#edSub').textContent = `${S.sel + 1} → ${S.sel + 2}`;
  const dj = S.draft.tr.dj;
  $('#edWhy').hidden = !dj;
  $('#edWhy').textContent = dj ? `✦ ${dj.by === 'ai' ? 'AI DJ' : 'DJ rules'}: ${dj.why}` : '';
  $('#edDirty').hidden = !S.draft.dirty;
  $('#edSave').disabled = !S.draft.dirty;
  editor.set(A, B, S.draft.tr, { keepView: true });
  renderControls();
}

// Everything around the canvas that depends on the draft.
function renderControls() {
  if (!S.draft || !editor.tr) return;
  const { A, B } = editor;
  const tr = S.draft.tr;
  const tm = transitionTiming(A, B, tr);
  const m = beatMatchable(A, B);

  // No preset buttons: Auto, or build it yourself from the ingredients below.
  $('#presets').innerHTML = `<button data-p="auto" class="${tr.auto ? 'on' : ''}" title="Pick position, length and style from both songs' analysis">Auto</button>` +
    `<span class="custom ${!tr.auto ? 'on' : ''}" title="Your own mix: set each ingredient below, drag the window, draw curves">Custom</span>`;

  $('#barsWrap').hidden = !m.ok;
  $('#tempoWrap').hidden = !m.ok;
  if (m.ok) {
    $('#barsSel').innerHTML = BAR_OPTIONS.map(n => `<option value="${n}">${n} bar${n === 1 ? '' : 's'}</option>`).join('');
    $('#barsSel').value = String(tr.bars ?? 8);
    $('#tempoChk').checked = tr.tempoMatch !== false;
    $('#noGrid').textContent = tr.bars == null ? 'Short crossfade. Pick a length to beat-match.' : '';
  } else {
    $('#noGrid').textContent = `Can't beat-match (${m.why}), so this is a ${tm.D.toFixed(1)} s crossfade. Drag the yellow window to move it, or its edges to make it longer or shorter.`;
  }
  const el = $('#syncInfo');
  if (!tm.matched) el.textContent = '';
  else if (tr.tempoMatch === false) el.textContent = `B plays at its ${rhoOf(B) !== 1 ? 'set' : 'own'} ${playBpm(B).toFixed(1)} BPM`;
  else {
    const pct = (tm.r / rhoOf(B) - 1) * 100;
    el.textContent = Math.abs(pct) < 0.05 ? (rhoOf(A) !== 1 || rhoOf(B) !== 1 ? `Both at ${playBpm(B).toFixed(1)} BPM, no stretch needed` : 'Same tempo, no stretch needed')
      : `B ${playBpm(B).toFixed(1)} → ${(B.bpm * tm.r).toFixed(1)} BPM in the window (${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%), then eases back to its own tempo over ${Math.round(tm.R / tm.beat)} beats. Key unchanged.`;
  }
  if (tm.matched && tr.aligned) el.textContent += ` B's entry nudged ${tr.aligned > 0 ? '+' : ''}${tr.aligned} ms so the kicks line up.`;
  $('#tempoWrap').title = el.textContent || "Stretch B to A's tempo during the window, without changing its key";

  $('#ings').innerHTML = ING_KEYS.map(ing => {
    const I = INGREDIENTS[ing];
    const st = I.styles[tr.styles[ing] ?? 'none'];
    const dis = ing === 'loop' && !tm.matched;
    const edited = I.params.some(k => tr.curves?.[k]);
    return `<button class="ing ${sheetIng === ing ? 'open' : ''} ${editor.ing === ing ? 'editing' : ''}" data-ing="${ing}" ${dis ? 'disabled title="Loops need a beat grid"' : ''} style="--c:${I.color}">
      <span class="dot"></span><span class="il">${I.label}</span><span class="is">${esc(st?.label || '')}${edited ? ' · edited' : ''}</span></button>`;
  }).join('');
  if (sheetIng) renderSheet();
  renderCurveBar();
}

$('#presets').addEventListener('click', e => {
  const k = e.target.dataset.p;
  if (!k || !S.draft) return;
  editor.pushUndo();
  if (k === 'auto') {
    // Auto resets everything, position and length included.
    const fresh = autoFor(editor.A, editor.B);
    for (const key of Object.keys(S.draft.tr)) delete S.draft.tr[key];
    Object.assign(S.draft.tr, fresh);
    editor.fit();
  } else return;
  editor.changed();
});
$('#barsSel').addEventListener('change', e => {
  editor.pushUndo();
  S.draft.tr.bars = +e.target.value; S.draft.tr.auto = false;
  editor.changed(); editor.fit();
});
$('#tempoChk').addEventListener('change', e => {
  editor.pushUndo();
  S.draft.tr.tempoMatch = e.target.checked; S.draft.tr.auto = false;
  editor.changed();
});

// Ingredient sheets: pick a style, or Customize to draw its curves.
let sheetIng = null;
function closeSheet() { sheetIng = null; $('#sheet').hidden = true; }
function renderSheet() {
  const ing = sheetIng;
  const I = INGREDIENTS[ing];
  const cur = S.draft.tr.styles[ing] ?? 'none';
  $('#sheet').hidden = false;
  $('#sheet').style.setProperty('--c', I.color);
  $('#sheet').innerHTML = `<div class="sheethead"><b>${I.label}</b>${ing === 'effect' ? '<span class="muted">Effects apply to the outgoing song (A).</span>' : ''}${ing === 'loop' ? '<span class="muted">Loops A from the start of the window until it ends.</span>' : ''}${ing === 'stems' ? '<span class="muted">Splits both songs into drums, bass, vocals and other inside the window (a quick signal split, so expect some bleed). Customize draws each stem\'s volume.</span>' : ''}<span class="spacer"></span>
    ${I.params.length ? `<button data-cust="${ing}" class="${editor.ing === ing ? 'on' : ''}">${editor.ing === ing ? 'Done customizing' : 'Customize'}</button>` : ''}<button data-closesheet>✕</button></div>
    <div class="styles">${Object.entries(I.styles).map(([k, st]) => `<button data-style="${k}" class="${k === cur ? 'on' : ''}">${esc(st.label)}</button>`).join('')}</div>`;
}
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
  const st = e.target.dataset.style;
  if (st && S.draft) {
    editor.pushUndo();
    setStyle(S.draft.tr, sheetIng, st); // a new style drops that ingredient's hand-drawn curves
    editor.changed();
  }
});

let curvesFor = null;
function renderCurveBar() {
  const bar = $('#curvebar');
  const cv = document.querySelector('.dcurves');
  if (cv && cv.hidden !== !editor.ing) cv.hidden = !editor.ing;
  if (editor.ing && curvesFor !== editor.ing) requestAnimationFrame(() => { editor.resize?.(); editor.fit(); });
  curvesFor = editor.ing;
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

// ---------- playback ----------
// Preview loops the window (with a little pre-roll) until stopped.
function leaveLibPreview() { stopFindPreview(); if (S.play?.kind === 'lib') { engine.stop(); S.play = null; renderLibrary(); } }
async function startPreview(fromRel) {
  if (!editor.tr) return;
  leaveLibPreview();
  const { A, B, tr } = editor;
  const voices = buildTimeline([A, B], [tr]);
  const base = voices[1].Ts;
  const D = voices[1].D0;
  const rel = fromRel ?? -(+$('#prerollSel').value);
  const play = { kind: 'preview', base, voices };
  S.play = play;
  $('#previewBtn').textContent = '■ Stop';
  await engine.play(voices, {
    from: Math.max(0, base + rel), until: base + D + (tr.wordplay ? 6 : 1.5),
    onEnd: () => { if (S.play === play) startPreview(); },
    onStatus: splitStatus,
  });
}
function stopPreview() { if (S.play?.kind === 'preview') stopAll(); }
async function startMix(from = 0, voices = null) {
  leaveLibPreview();
  voices = voices || ($('#shuffleChk').checked ? shuffledTimeline() : fullTimeline());
  if (!voices.length) return toast('Add songs to the playlist first.');
  S.play = { kind: 'mix', voices };
  $('#playMix').textContent = '■ Stop mix';
  await engine.play(voices, { from, onEnd: () => stopAll(), onStatus: splitStatus });
}
function splitStatus(st) { $('#nowPlaying').textContent = st === 'stems' ? 'Splitting stems…' : ''; }
function stopAll() {
  engine.stop();
  engine.clearDeckStems();
  if (F.previewId) { findAudio.pause(); F.previewId = null; renderFind(); }
  const wasLib = S.play?.kind === 'lib';
  S.play = null;
  if (wasLib) { if (S.lib) S.lib.status = ''; renderLibrary(); }
  $('#previewBtn').textContent = '▶ Play';
  $('#playMix').textContent = '▶ Play mix';
  $('#nowPlaying').textContent = '';
  $('#decks').hidden = true;
  editor.setPlayhead(null);
}
// Skip: to the next song's start, or, during a transition, to just after the window.
function skip() {
  if (S.play?.kind !== 'mix') return;
  const now = engine.now();
  const vs = S.play.voices;
  const next = vs.find(v => v.Ts > now || (v.in && now < v.Ts + v.D0));
  if (!next) return stopAll();
  startMix(next.in ? next.Ts + next.D0 : next.Ts, vs);
}
$('#previewBtn').addEventListener('click', () => (S.play?.kind === 'preview' ? stopAll() : startPreview()));
$('#playMix').addEventListener('click', () => (S.play?.kind === 'mix' ? stopAll() : startMix(0)));
$('#skipBtn').addEventListener('click', skip);
$('#pinStyleBtn').addEventListener('click', e => {
  e.target.closest('details')?.removeAttribute('open');
  if (!S.draft) return;
  if (S.draft.dirty && !saveDraft()) return;
  const tr = S.mix.trans[S.draft.k] || S.draft.tr;
  if (tr.auto) { toast('Make this transition your own first (change anything), then pick it.'); return; }
  const ex = exampleOf(editor.A, editor.B, { ...tr, dj: undefined }, 'pin');
  if (!ex) { toast("Couldn't read this transition."); return; }
  pinStyle(ex);
  toast(`Favourite set: ${editor.A.name.slice(0, 30)} → ${editor.B.name.slice(0, 30)}. The AI DJ uses it more where it fits, and your other transitions where they fit better.`);
});
$('#mixHereBtn').addEventListener('click', () => {
  const voices = fullTimeline();
  const v = voices[S.sel + 1];
  if (v) startMix(Math.max(0, v.Ts - (+$('#prerollSel').value)), voices);
});
$('#stopAll').addEventListener('click', stopAll);
$('#master').addEventListener('input', e => engine.setMaster(+e.target.value));

// The decks follow the open transition when nothing is playing: its two songs at the cursor.
let decksSel = null;
function idleDecks() {
  const show = !!(S.draft && editor.tr) && !S.play;
  if ($('#decks').hidden === show) { $('#decks').hidden = !show; if (show) decks.decks.forEach(d => (d.dirtySize = true)); }
  if (!show) return;
  const voices = buildTimeline([editor.A, editor.B], [editor.tr]);
  if (decksSel !== S.draft.k || S.deckCursor == null) {
    decksSel = S.draft.k;
    const D = voices[1].in?.dur || 8;
    S.deckCursor = voices[1].Ts + D / 2;          // the window in the middle, all of it in view
    decks.fitTo(D);
  }
  decks.frame(S.deckCursor, voices, { loopsAllowed: false });
}
function frame() {
  requestAnimationFrame(frame);
  const now = engine.now();
  if (!S.play && !document.hidden) { idleDecks(); return; }
  if (now == null || !S.play) return;
  if (S.play.kind === 'preview') S.deckCursor = now;
  $('#clock').textContent = fmtClock(now);
  const showDecks = S.play.kind === 'mix' || S.play.kind === 'preview';
  if (S.play.kind === 'mix') decksSel = null;
  if ($('#decks').hidden === showDecks) { $('#decks').hidden = !showDecks; if (showDecks) decks.decks.forEach(d => (d.dirtySize = true)); }
  if (showDecks) decks.frame(now, S.play.kind === 'preview' && editor.tr ? buildTimeline([editor.A, editor.B], [editor.tr]) : S.play.voices, { loopsAllowed: S.play.kind === 'mix' });
  if (S.play.kind === 'lib') {
    if (S.lib) {
      S.lib.pos = now;
      const T = S.tracks.get(S.lib.id), f = document.querySelector('.song.open .seek .fill');
      if (T && f) f.style.width = `${(100 * now / T.duration).toFixed(2)}%`;
    }
    return;
  }
  if (S.play.kind === 'preview') {
    editor.setPlayhead(now - S.play.base);
  } else {
    const vs = S.play.voices;
    const live = vs.filter(v => now >= v.Ts && now < v.end).map(v => v.track.name);
    $('#nowPlaying').textContent = live.join('  ⇄  ');
    const vB = S.sel != null && !$('#shuffleChk').checked ? vs[S.sel + 1] : null;
    editor.setPlayhead(vB ? now - vB.Ts : null);
  }
}
requestAnimationFrame(frame);

document.addEventListener('keydown', e => {
  if (e.target.matches('input, select, textarea')) return;
  if (e.code === 'Space') { e.preventDefault(); S.play ? stopAll() : startPreview(); }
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
$('#aiRetry').addEventListener('click', () => { engine.ai.retry(); wantAi(); renderAiStatus(); });
$('#fileInput').addEventListener('change', e => { addFiles(e.target.files); e.target.value = ''; });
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
    const meta = [t.bpm ? `${Math.round(t.bpm)} BPM` : null, t.camelot, fmtDur(t.duration), t.genre].filter(Boolean).join(' · ');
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

async function boot() {
  const [tracks, mixes] = await Promise.all([db.getAll('tracks'), db.getAll('mixes')]);
  for (const T of tracks) S.tracks.set(T.id, T);
  S.mixes = mixes.sort((a, b) => a.createdAt - b.createdAt);
  // Old mixes: move every transition to the ingredient model.
  for (const m of S.mixes) {
    let changed = false;
    for (const [k, tr] of Object.entries(m.trans || {})) {
      if (tr.v !== 2 || !tr.styles?.stems) { m.trans[k] = migrateTransition(tr); changed = true; }
      // Auto transitions planned with the old placement (A's end into B's start): plan them again.
      const t2 = m.trans[k];
      if (t2.auto && t2.pv !== PLACEMENT_V) {
        const [a, b] = k.split('>'), A = S.tracks.get(a), B = S.tracks.get(b);
        if (A && B) { m.trans[k] = autoFor(A, B, m); changed = true; }
      }
    }
    if (m.mixOn == null) { m.mixOn = true; changed = true; }
    if (changed) db.put('mixes', m);
  }
  let last = null;
  try { last = localStorage.getItem('seam.mix'); } catch (e) { /* private mode */ }
  S.mix = S.mixes.find(m => m.id === last) || S.mixes[0] || newMix('My mix');
  S.mix.trackIds = S.mix.trackIds.filter(id => S.tracks.has(id));
  try { await engine.ai.init(); } catch (e) { console.warn('AI stems store unavailable', e); }
  renderAll();
  renderAiStatus();
  for (const T of S.tracks.values()) if (!T.vocalBars && engine.ai.has(T.id)) learnVocals(T.id);
  // lyric maps from an older version: work them out again from the stored line times, or look again
  for (const T of S.tracks.values()) if (T.lyricMap && T.lyricMap.v !== LYRIC_V) {
    if (T.lyricMap.lines && T.lyricMap.lines.some(l => l.wp)) { const sec = sectionsFromLines(T.lyricMap.lines, T.duration); if (sec) { T.lyricMap.sections = sec; T.lyricMap.v = LYRIC_V; saveTrack(T); continue; } }
    delete T.lyricTried; delete T.lyricMap;
  }
  // songs added before cue points came from the lyrics: look them up quietly, playlist first
  for (const id of S.mix.trackIds) findLyricMap(S.tracks.get(id), { quiet: true });
  for (const T of S.tracks.values()) findLyricMap(T, { quiet: true });
  if (S.mix.trackIds.length >= 2) openEditor(0);
  offerReplan();
  wantAi();
  if (!db.persistent) toast('This browser is blocking storage, so songs and mixes last only until you close the page.');
  upgradeOldTracks();
}
boot().catch(e => { console.error(e); toast('Storage error: ' + e.message); });

window.__seam = { S, engine, editor, addFiles, decks };

// ⋯ menus: close on a click outside, after choosing an action, or on Escape.
document.addEventListener('click', e => {
  for (const d of document.querySelectorAll('details.menu[open]')) {
    if (!d.contains(e.target) || e.target.closest('.menu-pop button')) d.open = false;
  }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') for (const d of document.querySelectorAll('details.menu[open]')) d.open = false;
});
