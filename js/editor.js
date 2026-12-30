// The decks: the one waveform surface. Deck 1 and Deck 2 take the playlist's songs in turn and Deck 3
// plays any song on top. Stopped, it shows the transition you're editing, with its window, curves,
// loop and Deck 3 clips to drag, and the marker where Play starts. While the mix plays it follows
// along, with the playhead in the middle. Above it, each song has its whole waveform to seek in.
import { posAt, timeAtPos, passes, rateAt, transitionTiming, buildTimeline, gridOk, rhoOf, semisOf, keyAt, keyName, MAX_PITCH, layerMatch, MAX_TEMPO, loopNow, loopShift, beatsInto } from './timeline.js';
import { PARAMS, INGREDIENTS, resolveCurves, setCurve, evalCurve, SEGS, MAP, cloneTr, gapName, loopOf, loopPlan, setLoop, loopBOf, setLoopB, MIN_LOOP, MAX_LOOP, setChop, setStyle, effectOf } from './curves.js';
import { cuePoints, CUE_COLORS } from './sections.js';
import { Waves } from './waves.js';

export const RULER = 24, PAD = 16;
const UNSEEN = new Set(Object.values(INGREDIENTS).filter(x => x.hidden).flatMap(x => x.params));   // no panel to edit them in, so no lines
const COLS = ['#ff8da1', '#f5cf63', '#c3a6ff'], LOOP = '#8ec5ff', GOLD = '#8fe0bd';   // as in style.css; GOLD is the mix's mint
const ZOOM = [2, 600];          // pixels per second: zoomed all the way out and in
const fmt = s => { const m = Math.floor(Math.abs(s) / 60); return `${s < 0 ? '-' : ''}${m}:${(Math.abs(s) - m * 60).toFixed(1).padStart(4, '0')}`; };
const mmss = s => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const NUDGE = 0.010;
const FONT = 'system-ui, -apple-system, sans-serif';
const STEM_CHIPS = [['drums', 'Drums'], ['bass', 'Bass'], ['vocals', 'Vocals'], ['other', 'Other']];

const signed = n => (n > 0 ? `+${n}` : `−${-n}`);
export class Editor {
  // hooks: onChange(tr), onTrackChange(T), onSeekMix(t) to play from mix time t, sync(), getStemPeaks(id), and for Deck 3
  // onLayers() after a clip changed, onAddLayer(track id) and library() -> songs to choose from.
  constructor(root, { onChange, onTrackChange, sync = () => false, getStemPeaks = null, onLayers = () => {}, onAddLayer = () => {}, library = () => [], onSeekMix = () => {}, onTempo = () => {}, onTempoDone = () => {}, onTempoBox = () => {}, onStem = () => {}, onPitch = () => {}, windows = () => null, onWindow = () => {} }) {
    Object.assign(this, { root, onChange, onTrackChange, sync, onLayers, onAddLayer, library, onSeekMix, onTempo, onTempoDone, onTempoBox, onStem, onPitch, windows, onWindow });
    this.from = 0;          // the first place in the outgoing song that a window can start
    this.ing = 'volume';    // the tool whose curve is on the waveforms, ready to drag
    this.param = 'vol';     // the curve of it being edited
    this.view = { t0: -8, pps: 40 };
    this.livePps = 0;       // zoom while the mix plays (0: about 10 seconds across)
    this.mark = -4;         // where Play starts, in seconds from the start of the window
    this.ptrs = new Map();  // fingers down, for pinching
    this.live = null;       // what is playing, while the whole mix plays
    this.drag = null; this.hover = null;
    this.selPt = null;      // {key, side, i}
    this.selLayer = null;
    this.layers = [];       // this mix's Deck 3 clips (see layerVoice in timeline.js)
    this.songs = new Map();
    this.undo = [];
    this.deckA = 0;
    this.waves = new Waves(getStemPeaks);
    this.waves.onready = () => this.redraw();

    this.wrap = root.querySelector('.canvasWrap');
    this.cv = root.querySelector('#edCanvas');
    this.ov = root.querySelector('#edOverlay');
    this.g = this.cv.getContext('2d');
    this.go = this.ov.getContext('2d');
    this.panels = [0, 1].map(i => this.buildPanel(root.querySelector(`#deck${i + 1}`), i));
    this.buildOvers(root.querySelector('.overs') || document.createElement('div'));
    this.panel3 = root.querySelector('#deck3');
    this.buildDeck3();

    new ResizeObserver(() => this.resize()).observe(this.wrap);
    this.work = root.closest('.work');
    if (this.work) {                                     // the waveforms take the height that's left
      const ro = new ResizeObserver(() => { const H = this.cssH; this.layout(); if (H !== this.cssH) this.draw(); });
      for (const el of [this.work, root.querySelector('.panels'), root.querySelector('.loopbar'), root.querySelector('.tools'), root.querySelector('.sheet'), this.work.querySelector('.strip'), this.work.querySelector('.ideas')]) if (el) ro.observe(el);
    }
    for (const [ev, f] of [['pointerdown', 'down'], ['pointermove', 'move'], ['pointerup', 'up'], ['pointercancel', 'up'], ['dblclick', 'dbl'], ['contextmenu', 'ctxmenu']]) this.cv.addEventListener(ev, e => this[f](e));
    this.cv.addEventListener('wheel', e => this.wheel(e), { passive: false });
    this.cv.addEventListener('pointerleave', () => { this.hover = null; this._hk = ''; if (!this.live) this.draw(); });
  }

  // ---------- deck panels ----------
  buildPanel(el, i) {
    el.innerHTML = `<div class="dkh"><b class="dnum">${i + 1}</b><span class="tname"></span><span class="role"></span></div>
      <div class="dkm"><span class="tmeta"></span><span class="dbeats" aria-hidden="true"><i></i><i></i><i></i><i></i></span>
        <details class="menu keyset"><summary title="Pitch: move this song up or down, at the same speed"></summary><div class="menu-pop"><b>Pitch</b>
          <div class="row prow"><button data-step="-1" aria-label="One semitone down">−</button><input type="range" class="semis" min="${-MAX_PITCH}" max="${MAX_PITCH}" step="1" value="0" aria-label="Pitch of song ${i + 1}, in semitones"><button data-step="1" aria-label="One semitone up">+</button></div>
          <div class="row pnow"><b class="pval"></b><span class="spacer"></span><button data-step="0">Its own pitch</button></div>
          <span class="muted kinfo"></span></div></details>
        <details class="menu fixgrid"><summary title="Fix this song's beat grid">Grid</summary><div class="menu-pop">
          <label class="bpmf">BPM <input type="number" step="0.01" min="40" max="250" class="bpm"></label>
          <div class="row"><button data-act="half">÷2</button><button data-act="dbl">×2</button></div>
          <span class="muted">Move the bar lines</span>
          <div class="row"><button data-act="gridBeatL">‹ beat</button><button data-act="gridMsL">−5 ms</button><button data-act="gridMsR">+5 ms</button><button data-act="gridBeatR">beat ›</button></div></div></details></div>
      <div class="dkp"><input type="range" class="pitch" min="${-MAX_TEMPO * 100}" max="${MAX_TEMPO * 100}" step="0.1" value="0" aria-label="Tempo of song ${i + 1}"><button class="pct" title="Back to its own tempo"></button></div>
      <div class="dkt chips3">${STEM_CHIPS.map(([k, n]) => `<button data-stem="${k}" aria-pressed="true">${n}</button>`).join('')}</div>
      <div class="dkt"><span class="cuepos muted"></span><span class="spacer"></span>
        <button data-act="nudgeL" title="Nudge this song 10 ms earlier" aria-label="Nudge 10 ms earlier">‹</button><button data-act="nudgeR" title="Nudge this song 10 ms later" aria-label="Nudge 10 ms later">›</button></div>`;
    const side = () => (i === this.deckA ? 'a' : 'b');
    // Tempo works while playing too: you hear and see it as the slider moves.
    const cur = () => { const m = this.live || this; return this.live || this.tr ? (i === m.deckA ? m.A : m.B) : null; };
    const pitch = el.querySelector('.pitch'), tempo = (pct, done) => { const T = cur(); if (!T) return; this.onTempo(T, 1 + pct / 100); if (!this.live) { this.recalc(); this.draw(); } if (done) { this.refreshHeads(); this.onTempoDone(); } else this.tempoHeads(); };
    pitch.addEventListener('input', () => tempo(+pitch.value));
    pitch.addEventListener('change', () => tempo(+pitch.value, true));
    el.querySelector('.pct').addEventListener('click', () => tempo(0, true));
    el.addEventListener('click', e => { const b = e.target.closest('[data-act="tempo"]'); if (b && cur()) this.onTempoBox(cur(), b); });
    // The slider shows the key as it moves; the song changes when you let go.
    const semis = el.querySelector('.semis'), setSemis = n => { const T = cur(); n = Math.max(-MAX_PITCH, Math.min(MAX_PITCH, n)); if (T && n !== semisOf(T)) this.onPitch(T, n); this.refreshHeads(); };
    semis.addEventListener('input', () => { if (cur()) this.pitchHead(el, cur(), +semis.value); });
    semis.addEventListener('change', () => setSemis(+semis.value));
    el.addEventListener('click', e => { const b = e.target.closest('[data-step]'); if (b && cur()) setSemis(+b.dataset.step ? semisOf(cur()) + +b.dataset.step : 0); });
    el.addEventListener('click', e => { const k = e.target.closest('[data-stem]')?.dataset.stem, T = k && cur(); if (T) { this.onStem(T, k); this.redraw(); } });
    el.querySelector('.bpm').addEventListener('change', e => {
      const T = this.track(side()), v = parseFloat(e.target.value);
      if (T && v >= 40 && v <= 250) { T.bpm = v; this.trackChanged(T); }
    });
    el.addEventListener('click', e => { const act = e.target.dataset.act; if (act && !this.live) this.headAction(side(), act); });
    return el;
  }

  // ---------- the whole songs, on top ----------
  buildOvers(host) {
    this.overs = [0, 1].map(i => {
      const el = document.createElement('div');
      el.className = `over d${i + 1}`;
      el.innerHTML = `<b class="dnum">${i + 1}</b><span class="oname"></span><div class="ow"><canvas class="mini" title="The whole song. Click or drag to choose where to play from. Drag the green window to move it."></canvas><i class="mk" hidden></i><i class="wedge l" title="Drag to change where the mix starts" hidden></i><i class="wedge r" title="Drag to change where the mix ends" hidden></i><i class="grip" title="Drag to move the window, at the same length (Alt: freely)" hidden></i></div><span class="otime"></span>`;
      host.appendChild(el);
      const o = { el, cv: el.querySelector('canvas'), mk: el.querySelector('.mk'), name: el.querySelector('.oname'), time: el.querySelector('.otime'), to: null, edges: [...el.querySelectorAll('.wedge')], grip: el.querySelector('.grip'), others: [] };
      const side = () => (i === (this.live || this).deckA ? 'a' : 'b');
      const pick = e => {
        const m = this.live || this, v = side() === 'a' ? m.vA : m.vB, r = o.cv.getBoundingClientRect();
        if (!v || !(this.live || this.tr)) return;
        const p = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * v.track.duration;
        // Only part of the song plays in this mix: before it, go to where it comes in; after it, to where it starts mixing out.
        const t = timeAtPos(v, p);
        o.to = (t < v.Ts ? v.Ts : t < v.end ? t : v.out ? v.out.start : v.end - 0.5) - m.base;
        if (this.live) this.placeMark(o, posAt(v, o.to + m.base), v.track); else this.setMark(o.to, true);
      };
      // Another window of this song under the pointer, or true for the open one.
      const under = e => {
        if (this.live || !this.tr || !this.timing.D) return null;
        const r = o.cv.getBoundingClientRect(), x = e.clientX - r.left, X = p => p / this.track(side()).duration * r.width, near = e.pointerType === 'touch' ? 10 : 4;
        const on = (s, w, n) => { const a = X(s), b = X(w); return x >= Math.min(a, (a + b) / 2 - n) && x <= Math.max(b, (a + b) / 2 + n); };
        return on(this.pos(this, side(), 0), this.pos(this, side(), this.timing.D), 0) || o.others.find(w => on(w.s, w.e, near)) || null;
      };
      // Dragging the window itself moves it along this song, at the same length. It goes by whole bars, so
      // the two songs keep lining up the way they did (Alt: freely).
      const move = h => {
        let d = null;
        const end = e => {
          if (!d) return;
          const { moved } = d;
          d = this.grow = null; o.grip.classList.remove('on');
          if (!moved) { this.undo.pop(); this.placeMarks(); if (e.type === 'pointerup') pick(e); return; }
          this.changed();
        };
        h.addEventListener('pointerdown', e => {
          if (e.button !== 0 || this.live || !this.tr || this.grow || under(e) !== true && h !== o.grip) return;
          h.setPointerCapture(e.pointerId); e.preventDefault();
          this.pushUndo();
          d = this.grow = { move: true, side: side(), x0: e.clientX, p0: side() === 'a' ? this.tr.aOut : this.tr.bIn, moved: false };
          o.grip.classList.add('on'); this.placeMarks();
        });
        h.addEventListener('pointermove', e => {
          if (!d) return;
          const dx = e.clientX - d.x0;
          d.moved ||= Math.abs(dx) > 2;
          if (d.moved) this.moveWindow(d.side, d.p0, dx * this.track(d.side).duration / o.cv.clientWidth, e.altKey);
        });
        h.addEventListener('pointerup', end); h.addEventListener('pointercancel', end);
      };
      move(o.cv); move(o.grip);
      let other = null;
      o.cv.addEventListener('pointerdown', e => { if (this.grow) return; other = under(e); if (other) return; o.cv.setPointerCapture(e.pointerId); o.drag = true; pick(e); });
      o.cv.addEventListener('pointerup', e => { const w = other; other = null; if (w && w !== true && under(e) === w) this.onWindow(w.i); });
      o.cv.addEventListener('pointermove', e => {
        if (o.drag) { pick(e); return; }
        const w = this.grow ? true : under(e);
        o.cv.style.cursor = w === true ? 'grab' : '';
        o.cv.title = w === true ? 'Drag to move the window' : w ? `Window ${w.i + 1}. Click to open it.` : 'The whole song. Click or drag to choose where to play from.';
      });
      o.cv.addEventListener('pointerup', () => { if (o.drag && this.live && o.to != null) this.onSeekMix(this.live.base + o.to); o.drag = false; o.to = null; });
      o.cv.addEventListener('pointercancel', () => { o.drag = false; o.to = null; });
      // The window's edges. A pixel here is most of a second, so they move by whole beats (Alt: freely).
      o.edges.forEach((h, k) => {
        let d = null;
        h.addEventListener('pointerdown', e => {
          if (e.button !== 0 || this.live || !this.tr || this.grow) return;
          h.setPointerCapture(e.pointerId); e.preventDefault();
          this.pushUndo();
          const a = side() === 'a';
          d = this.grow = { x0: e.clientX, perPx: this.track(side()).duration / o.cv.clientWidth / (a ? this.ra : this.timing.r), aOut0: this.tr.aOut, bIn0: this.tr.bIn, t00: this.view.t0, D0: this.timing.D, mark0: this.mark, moved: false };
          h.classList.add('on'); this.placeMarks();
        });
        h.addEventListener('pointermove', e => {
          if (!d) return;
          const dx = e.clientX - d.x0, { beat, secs } = this.timing;
          d.moved ||= Math.abs(dx) > 2;
          if (!d.moved) return;
          let dt = dx * d.perPx;
          if (!e.altKey && !secs) dt = Math.round(dt / beat) * beat;
          this.dragEdge(d, k === 0, dt);
          this.recalc(); this.refreshHeads(); this.draw();
          this.root.dispatchEvent(new CustomEvent('lengthchange'));
        });
        const done = e => {
          if (!d) return;
          const { moved } = d;
          d = this.grow = null; h.classList.remove('on');
          if (!moved) { this.undo.pop(); this.placeMarks(); if (e.type === 'pointerup') pick(e); return; }   // a click places the marker
          if (this.x(0) < 0 || this.x(this.timing.D) > this.cssW) this.fit();     // keep the whole window in sight below
          this.changed();
        };
        h.addEventListener('pointerup', done); h.addEventListener('pointercancel', done);
      });
      return o;
    });
  }
  placeMark(o, p, T) {
    const on = p != null && p >= 0 && p <= T.duration, text = this.grow?.move ? `${this.grow.side === 'a' ? 'out' : 'in'} ${mmss(Math.max(0, this.grow.side === 'a' ? this.tr.aOut : this.tr.bIn))}` : this.grow ? `${this.timing.D.toFixed(1)} s mix` : T ? `${on ? mmss(p) + ' / ' : ''}${mmss(T.duration)}` : '';
    if (o.mk.hidden === on) o.mk.hidden = !on;
    if (on) o.mk.style.left = `${(100 * p / T.duration).toFixed(3)}%`;
    if (o.time.textContent !== text) o.time.textContent = text;
  }
  // The marker (or, while playing, the playhead) on both whole songs.
  placeMarks() {
    const m = this.live || this, any = this.live || this.tr;
    this.overs?.forEach((o, i) => {
      if (o.drag && this.live) return;
      const v = any && (i === m.deckA ? m.vA : m.vB), t = this.live ? m.now : m.base + this.mark;
      this.placeMark(o, v && t >= v.Ts - 1e-6 && t < v.end ? posAt(v, t) : null, v?.track);
    });
  }
  // Put the marker at view time t. show: scroll it into view if it's outside.
  setMark(t, show = false) {
    if (!this.tr) return;
    this.mark = Math.max(this.vA.Ts - this.base, Math.min(this.vB.end - this.base - 0.5, t));
    const x = this.x(this.mark);
    if (show && !this.live && (x < 0 || x > this.cssW)) { this.view.t0 = this.mark - this.cssW / 2 / this.view.pps; this.draw(); }
    this.drawOverlay(); this.placeMarks();
  }
  redraw() { this.draw(); this.refreshHeads(); if (this.selLayer) this.renderDeck3(); }
  dragMini(mini, track, set) {
    const pick = e => {
      const T = track(), r = mini.getBoundingClientRect();
      if (T && this.tr && !this.live) set(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * T.duration);
    };
    mini.addEventListener('pointerdown', e => { mini.setPointerCapture(e.pointerId); this.pushUndo(); mini._drag = true; pick(e); });
    mini.addEventListener('pointermove', e => { if (mini._drag) pick(e); });
    for (const ev of ['pointerup', 'pointercancel']) mini.addEventListener(ev, () => { mini._drag = false; });
  }

  buildDeck3() {
    const el = this.panel3;
    el.addEventListener('click', e => {
      const l = this.selLayer, st = e.target.closest('[data-l3]')?.dataset.l3;
      if (st && l) { this.pushUndo(); l.stems = { drums: 1, bass: 1, vocals: 1, other: 1, ...l.stems }; l.stems[st] = l.stems[st] ? 0 : 1; this.layersChanged(); }
      if (e.target.closest('[data-l3del]') && l) { this.pushUndo(); this.layers.splice(this.layers.indexOf(l), 1); this.selLayer = null; this.layersChanged(); }
    });
    el.addEventListener('change', e => {
      if (e.target.matches('.add3')) { const id = e.target.value; e.target.value = ''; if (id) this.onAddLayer(id); }
      if (e.target.matches('.fade3') && this.selLayer) { this.pushUndo(); this.selLayer.fade = +e.target.value; this.layersChanged(); }
      if (e.target.matches('.vol3') && this.selLayer) this.layersChanged();
    });
    el.addEventListener('input', e => { if (e.target.matches('.vol3') && this.selLayer) this.selLayer.gain = +e.target.value; });
  }
  renderDeck3() {
    const el = this.panel3, l = this.selLayer, T = l && this.songs.get(l.t), pick = text => `<select class="add3" aria-label="Song for Deck 3"><option value="">${text}</option>${this.library().map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')}</select>`;
    el.classList.toggle('empty3', !T);
    if (!T) { el.innerHTML = `<div class="dkh"><b class="dnum">3</b>${pick('+ Play a song on top…')}</div>`; return; }
    el.innerHTML = `<div class="dkh"><b class="dnum">3</b><span class="tname" title="${esc(T.name)}">${esc(T.name)}</span>${pick('+')}<button data-l3del title="Take this off Deck 3" aria-label="Take off Deck 3">✕</button></div>
      <canvas class="mini" title="The whole song. Click to choose which part plays."></canvas>
      <div class="dkt chips3">${STEM_CHIPS.map(([k, n]) => `<button data-l3="${k}" class="${(l.stems?.[k] ?? 1) ? 'on' : ''}" aria-pressed="${!!(l.stems?.[k] ?? 1)}" title="${n} on or off">${n}</button>`).join('')}</div>
      <div class="dkt"><input class="vol3" type="range" min="0" max="1" step="0.01" value="${l.gain ?? 0.8}" title="Volume" aria-label="Deck 3 volume"><select class="fade3" title="Fade in and out" aria-label="Fade">${[[0, 'Cut'], [1, '1-beat fade'], [4, '1-bar fade'], [8, '2-bar fade']].map(([v, n]) => `<option value="${v}" ${v === (l.fade ?? 1) ? 'selected' : ''}>${n}</option>`).join('')}</select></div>`;
    const mini = el.querySelector('.mini');
    this.dragMini(mini, () => T, p => { l.from = Math.max(0, this.snap(T, p, 4)); this.recalc(); this.draw(); this.drawMini(mini, T, l.from, l.from + this.layerLen(l)); });
    mini.addEventListener('pointerup', () => this.layersChanged());
    this.drawMini(mini, T, l.from, l.from + this.layerLen(l));
  }
  layerLen(l) { const H = this.songs.get(l.host), T = this.songs.get(l.t); return H && T ? l.beats * 60 / H.bpm * (layerMatch(H, T).k || 1) : 0; }
  layersChanged() { this.recalc(); this.renderDeck3(); this.layout(); this.draw(); this.onLayers(); }

  // A clip of song T at view time t: on the song that leads there, from T's first chorus or drop,
  // vocals only (the other parts are a tap away).
  makeLayer(T, t = 0) {
    const m = this.live || this, side = m.B && t >= m.timing.D ? 'b' : 'a', H = side === 'a' ? m.A : m.B;
    const fit = layerMatch(H, T);
    if (!fit.ok) return fit;
    const cue = T.bars ? cuePoints(T).find(c => c.label === 'Chorus' || c.label === 'Drop') : null;
    const at = this.snap(H, this.pos(m, side, t), 4);
    return { ok: true, layer: { id: Math.random().toString(36).slice(2), t: T.id, host: H.id, at, from: Math.max(0, cue ? this.snap(T, cue.time, 4) : T.firstBeat), beats: 32, gain: 0.8, fade: 1, stems: { drums: 0, bass: 0, vocals: 1, other: 0 } } };
  }

  track(side) { return side === 'a' ? this.A : this.B; }

  headAction(side, act) {
    const T = this.track(side);
    if (!T || !this.tr) return;
    const beat = 60 / T.bpm, cue = side === 'a' ? this.tr.aOut : this.tr.bIn;
    switch (act) {
      case 'half': T.bpm = Math.round(T.bpm * 50) / 100; return this.trackChanged(T);
      case 'dbl': T.bpm = Math.round(T.bpm * 200) / 100; return this.trackChanged(T);
      case 'gridBeatL': T.firstBeat -= beat; break;
      case 'gridBeatR': T.firstBeat += beat; break;
      case 'gridMsL': T.firstBeat -= 0.005; break;
      case 'gridMsR': T.firstBeat += 0.005; break;
      // Earlier means later audio lines up with the window, like dragging the waveform left.
      case 'nudgeL': this.pushUndo(); return this.setCue(side, cue + NUDGE);
      case 'nudgeR': this.pushUndo(); return this.setCue(side, cue - NUDGE);
      default: return;
    }
    const bar = 4 * beat;
    T.firstBeat = ((T.firstBeat % bar) + bar) % bar;
    this.trackChanged(T);
  }
  trackChanged(T) { this.recalc(); this.onTrackChange(T); this.refreshHeads(); this.draw(); }

  // Valid window positions: not at the very start of A, and B's window must fit in B. Below 0, B starts
  // partway through the window.
  bounds(side) {
    const { D, r, R } = this.timing;
    if (side === 'a') return [Math.max(this.from, Math.min(4, this.A.duration * 0.05)), Math.max(0, this.A.duration - D * (this.ra || 1) - 0.05)];
    return [-D * r, Math.max(0, this.B.duration - (D * r + R) - 1)];
  }
  // The window goes `by` seconds along the song on that side, from p0.
  moveWindow(side, p0, by, free = false) {
    const T = this.track(side), [lo, hi] = this.bounds(side), bar = 240 / T.bpm;
    let p = p0 + by;
    if (free || !gridOk(T)) p = Math.max(lo, Math.min(hi, p));
    else p = p0 + bar * Math.max(Math.ceil((lo - p0) / bar - 1e-6), Math.min(Math.floor((hi - p0) / bar + 1e-6), Math.round(by / bar)));
    if (side === 'a') this.tr.aOut = p; else this.tr.bIn = p;
    this.tr.auto = false;
    this.recalc(); this.refreshHeads(); this.draw();
  }
  setCue(side, p) {
    const [lo, hi] = this.bounds(side);
    p = Math.max(lo, Math.min(hi, p));
    if (side === 'a') this.tr.aOut = p; else this.tr.bIn = p;
    this.tr.auto = false;
    this.changed();
  }
  changed() { this.recalc(); this.refreshHeads(); this.draw(); this.onChange(this.tr); }

  // deck: which deck A is on (0 or 1). layers and songs: this mix's Deck 3 clips and every song by id.
  set(A, B, tr, { keepView = false, deck = 0, layers = this.layers, songs = this.songs, from = 0 } = {}) {
    const same = this.tr === tr;
    Object.assign(this, { A, B, tr, deckA: deck, layers, songs, from });
    if (!same) { this.undo = []; this.selPt = null; this.selLayer = null; }
    this.recalc();
    this.setMark(same ? this.mark : -4);
    if (!this.selLayer) this.selLayer = this.vL[0]?.layer || null;
    this.layout();
    if (!keepView || !same) this.fit();
    this.refreshHeads(); this.renderDeck3();
    this.draw();
  }
  clear() { this.tr = null; this.selLayer = null; this.vL = []; this.renderDeck3(); this.refreshHeads(); this.layout(); this.draw(); }

  setTool(ing) {
    const ps = INGREDIENTS[ing]?.params || [];
    this.ing = ps.length ? ing : null;
    this.param = ps.includes(this.param) ? this.param : ps[0] || null;
    this.selPt = null;
    this.draw();
  }
  setParam(k) { this.param = k; this.selPt = null; this.draw(); }

  pushUndo() {
    if (!this.tr) return;
    this.undo.push({ tr: cloneTr(this.tr), layers: cloneTr(this.layers) });
    if (this.undo.length > 60) this.undo.shift();
  }
  popUndo() {
    const prev = this.undo.pop();
    if (!prev || !this.tr) return false;
    const sel = this.selLayer?.id, moved = JSON.stringify(prev.layers) !== JSON.stringify(this.layers), edited = JSON.stringify(prev.tr) !== JSON.stringify(this.tr);
    for (const k of Object.keys(this.tr)) delete this.tr[k];
    Object.assign(this.tr, prev.tr);
    this.layers.splice(0, Infinity, ...prev.layers);
    this.selPt = null; this.selLayer = this.layers.find(l => l.id === sel) || null;
    if (moved) this.layersChanged();
    if (edited) this.changed();
    return true;
  }

  // The two songs exactly as they will play, on a clock whose 0 is the start of the window.
  recalc() {
    if (!this.tr) return;
    const sync = this.sync(), list = this.layers.map(l => ({ ...l, src: l, track: this.songs.get(l.t) }));
    const vs = buildTimeline([this.A, this.B], [this.tr], { sync, layers: list }), out = vs[0].out;
    this.vA = vs[0]; this.vB = vs[1]; this.vL = vs.slice(2).map(v => ({ ...v, layer: v.layer.src }));
    this.base = out.start;
    this.timing = transitionTiming(this.A, this.B, this.tr, out.sync ? rhoOf(this.A) : out.rateA, out.sync);
    this.ra = out.rateA;                       // A's speed in the window
    this.aS = posAt(vs[0], out.start);         // where A really leaves: Beat sync may shift it a little
    this.curves = resolveCurves(this.tr);
    this.placeMarks();
  }

  // What the decks show while the mix plays: the song playing and the next one.
  follow(voices, now) {
    if (now == null) { if (this.live) { this.live = null; this.drag = null; this.refreshHeads(); this.layout(); this.renderDeck3(); this.draw(); } return; }
    const songs = voices.filter(v => !v.layer);
    let i = songs.findIndex(v => now < v.end);
    if (i < 0) i = songs.length - 1;
    const vA = songs[i], vB = songs[i + 1] || null, out = vA.out;
    if (!this.live || this.live.vA !== vA) {
      const first = !this.live;
      this.live = {
        A: vA.track, B: vB?.track || null, vA, vB, tr: out?.tr || null, base: out ? out.start : vB ? vB.Ts : vA.end, deckA: i % 2, ra: out?.rateA ?? vA.rho,
        aS: out ? posAt(vA, out.start) : 0, curves: out?.curves || null, timing: { D: out?.dur || 0, r: vB?.r0 || 1, beat: out?.beat || 60 / vA.track.bpm, matched: !!out?.loop, secs: out?.tr.bars == null },
      };
      if (first) { this.hover = null; this.drag = null; }
      this.refreshHeads(); this.layout();
    }
    const near = voices.filter(v => v.layer && v.end > now - 5 && v.Ts < now + 30), was = this.live.vL?.map(v => v.layer.id).join();
    this.live.vL = near;
    if (was !== near.map(v => v.layer.id).join()) {      // the clip on now, or the next one, is the one the panel changes
      const v = near.find(v => v.end > now), l = v && this.layers.find(l => l.id === v.layer.id);
      if (l && l !== this.selLayer) { this.selLayer = l; this.renderDeck3(); }
      this.layout();
    }
    this.live.now = now;
    this.draw();
    this.liveHeads(); this.placeMarks();
  }

  fit() {
    if (this.live) { this.livePps = 0; this.draw(); return; }
    if (!this.tr) return;
    const D = this.timing.D, pad = Math.max(4.6, 8 * this.timing.beat);  // about 2 bars either side, and the marker
    this.view.pps = Math.max(200, this.cssW || 800) / (D + 2 * pad);
    this.view.t0 = -pad;
    this.draw();
  }

  refreshHeads() {
    const m = this.live || this, W = this.tr || this.live ? this.windows() : null;
    this.panels.forEach((el, i) => {
      const side = i === m.deckA ? 'a' : 'b', T = this.tr || this.live ? (side === 'a' ? m.A : m.B) : null, q = s => el.querySelector(s);
      el.classList.toggle('idle', !T);
      q('.tname').textContent = T?.name || 'Empty'; q('.tname').title = T?.name || '';
      const o = this.overs[i], mini = o.cv;
      o.el.classList.toggle('idle', !T); if (!T) for (const h of [...o.edges, o.grip]) h.hidden = true;
      o.name.textContent = o.name.title = T?.name || '';
      q('.role').textContent = !T ? '' : this.live ? (side === 'a' ? 'Now' : 'Next') : side === 'a' ? 'Out' : 'In';
      for (const b of q('.dbeats').children) b.className = '';
      const pct = (rhoOf(T) - 1) * 100, chg = Math.abs(pct) > 0.05;
      q('.pitch').disabled = !T; q('.pitch').value = pct.toFixed(1); q('.pitch').title = T ? `Tempo: its own is ${T.bpm.toFixed(1)} BPM. The key stays the same.` : '';
      q('.pct').textContent = `${chg && pct > 0 ? '+' : ''}${chg ? pct.toFixed(1) : '0'}%`; q('.pct').disabled = !chg; el.classList.toggle('chg', chg);
      for (const b of el.querySelectorAll('[data-stem]')) {
        const on = !!T && (T.stems?.[b.dataset.stem] ?? 1) !== 0;
        b.disabled = !T; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on);
        b.title = `${b.textContent} ${on ? 'on' : 'off'} for this song in this mix`;
      }
      const own = T?.key?.camelot, plays = keyAt(own, semisOf(T)), semi = semisOf(T);
      q('.keyset summary').innerHTML = !T ? '—' : `<b>${keyName(plays) || 'Pitch'}</b>${plays || semi ? ` <span class="ps">${plays || ''}${semi ? ` ${signed(semi)}` : ''}</span>` : ''}`;
      q('.keyset').classList.toggle('set', !!semi); q('.keyset').inert = !T;
      if (T) { if (document.activeElement !== q('.semis') || +q('.semis').value !== semi) q('.semis').value = semi; this.pitchHead(el, T, semi); }
      if (!T) { q('.tmeta').textContent = ''; q('.cuepos').textContent = ''; mini.getContext('2d').clearRect(0, 0, mini.width, mini.height); return; }
      const rho = rhoOf(T), beat = 60 / T.bpm;
      q('.tmeta').innerHTML = `<button data-act="tempo" title="Type an exact tempo"><b>${(T.bpm * rho).toFixed(1)}</b></button>${gridOk(T) ? '' : '<span class="warn" title="No clear beat grid: this song gets a short crossfade, not a beat-matched one">!</span>'}`;
      const inp = q('.bpm');
      if (document.activeElement !== inp) inp.value = T.bpm.toFixed(2);
      const { D } = m.timing;
      const v = side === 'a' ? m.vA : m.vB, s = D ? this.pos(m, side, 0) : null, w = W?.(T), off = w?.off || [[0, posAt(v, v.Ts)], [posAt(v, v.end), T.duration]];
      o.others = w ? w.list.filter(x => x.i !== w.open || x.side !== side) : [];
      this.drawMini(mini, T, s, D ? this.pos(m, side, D) : null, off, T.stems, o.others);
      o.grip.hidden = !!this.live || !D;
      if (!o.grip.hidden) { const a = Math.max(0, Math.min(1, s / T.duration)), b = Math.max(0, Math.min(1, this.pos(m, side, D) / T.duration)); o.grip.style.left = `${(50 * (a + b)).toFixed(3)}%`; o.grip.style.width = `max(24px, ${(100 * (b - a)).toFixed(3)}%)`; }
      o.edges.forEach((h, k) => {
        h.hidden = !!this.live || !D;
        if (!h.hidden) h.style.left = `${(100 * Math.max(0, Math.min(1, this.pos(m, side, k * D) / T.duration))).toFixed(3)}%`;
      });
      if (this.live) { q('.cuepos').textContent = ''; return; }
      const cue = side === 'a' ? this.tr.aOut : this.tr.bIn, n = (cue - T.firstBeat) / beat + 1e-6;
      q('.cuepos').innerHTML = cue < 0 ? `starts ${(-cue / this.timing.r).toFixed(1)} s in` : `${fmt(cue)} · <span class="long">bar </span>${Math.floor(n / 4) + 1}.${Math.floor(((n % 4) + 4) % 4) + 1}`;
    });
    this.placeMarks();
  }
  // The Pitch menu's words for song T moved n semitones.
  pitchHead(el, T, n) {
    const own = T.key?.camelot, to = keyAt(own, n), name = k => `${keyName(k, true)} (${k})`, far = Math.abs(n) > 4;
    el.querySelector('.pval').textContent = n ? `${signed(n)} semitone${Math.abs(n) === 1 ? '' : 's'}` : 'Its own pitch';
    el.querySelector('.pnow button').hidden = !n;
    el.querySelector('.kinfo').textContent = `${!own ? '' : n ? `${name(own)} plays as ${name(to)}. ` : `${name(own)}. `}The speed stays the same.${far ? ' A move this big changes how voices sound.' : ''}`;
    for (const b of el.querySelectorAll('.prow [data-step]')) b.disabled = Math.abs(n + +b.dataset.step) > MAX_PITCH;
  }
  // Just the tempo numbers, while a slider moves.
  tempoHeads() {
    const m = this.live || this;
    this.panels.forEach((el, i) => {
      const T = this.tr || this.live ? (i === m.deckA ? m.A : m.B) : null;
      if (!T) return;
      const pct = (rhoOf(T) - 1) * 100, chg = Math.abs(pct) > 0.05, p = el.querySelector('.pct'), s = el.querySelector('.pitch');
      p.textContent = `${chg && pct > 0 ? '+' : ''}${chg ? pct.toFixed(1) : '0'}%`; p.disabled = !chg; el.classList.toggle('chg', chg);
      if (document.activeElement !== s) s.value = pct.toFixed(1);
      if (!this.live) el.querySelector('.tmeta b').textContent = (T.bpm * rhoOf(T)).toFixed(1);
    });
    if (this.live) this.liveHeads();
  }
  // Tempo, time left and beat lights, while playing.
  liveHeads() {
    const m = this.live;
    this.panels.forEach((el, i) => {
      const v = i === m.deckA ? m.vA : m.vB;
      if (!v) return;
      const on = m.now >= v.Ts && m.now < v.end, rate = rateAt(v, Math.max(v.Ts, m.now)), text = on ? `−${mmss(v.end - m.now)}` : `in ${mmss(v.Ts - m.now)}`;
      const c = el.querySelector('.cuepos'), b = el.querySelector('.tmeta b'), bpm = (v.track.bpm * rate * rhoOf(v.track) / (v.rho ?? 1)).toFixed(1);   // where the slider is, also before the mix has caught up
      if (c.textContent !== text) c.textContent = text;
      if (b.textContent !== bpm) b.textContent = bpm;
      const k = on && gridOk(v.track) ? ((Math.floor((posAt(v, m.now) - v.track.firstBeat) * v.track.bpm / 60 + 1e-6) % 4) + 4) % 4 : -1;
      [...el.querySelector('.dbeats').children].forEach((d, j) => { const cls = j === k ? (j ? 'on' : 'on one') : ''; if (d.className !== cls) d.className = cls; });
    });
  }

  // ---------- layout and coordinates ----------
  layout() {
    const phone = window.innerWidth <= 760, m = this.live || this, on3 = !!m.vL?.length, g = 6, h3 = phone ? (on3 ? 52 : 0) : on3 ? 118 : 34;
    const rest = RULER + g + (h3 ? h3 + g : 0), h = phone ? this.phoneLane(rest) : this.deskLane(rest);
    this.lanes = [[RULER, h], [RULER + h + g, h], [RULER + 2 * (h + g), h3]];
    const H = h3 ? this.lanes[2][0] + h3 : this.lanes[1][0] + h;
    this.panels.concat(this.panel3).forEach((el, i) => { el.style.height = phone ? '' : this.lanes[i][1] + 'px'; });
    this.phone = phone;
    if (H !== this.cssH) this.size(this.cssW, H);
  }
  // On a wide screen they fill what's left under the tools, so nothing you need is further down the page.
  deskLane(rest) {
    if (!this.work || !this.work.clientHeight) return 142;
    const top = this.wrap.getBoundingClientRect().top - this.work.getBoundingClientRect().top + this.work.scrollTop;
    return Math.max(142, Math.min(230, Math.floor((this.work.clientHeight - top - rest - 58) / 2)));
  }
  // How tall each song's waveform can be on a phone, so that the decks fill the screen and no more.
  phoneLane(rest) {
    if (!this.work || document.body.dataset.tab === 'list') return 64;
    const st = getComputedStyle(this.work), room = this.work.clientHeight - parseFloat(st.paddingTop) - parseFloat(st.paddingBottom);
    const others = this.root.offsetHeight - this.wrap.offsetHeight;
    return Math.max(38, Math.min(document.body.dataset.tab === 'mix' ? 190 : 130, Math.floor((room - others - rest) / 2)));
  }
  size(w, h) {
    this.cssW = w; this.cssH = h;
    if (!w || !h) return;
    const dpr = this.dpr = Math.min(3, window.devicePixelRatio || 1);
    for (const c of [this.cv, this.ov]) {
      c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
      c.style.width = w + 'px'; c.style.height = h + 'px';
      c.getContext('2d').setTransform(dpr, 0, 0, dpr, 0, 0);
    }
  }
  resize() {
    const first = !this.cssW;
    this.size(this.wrap.clientWidth, this.cssH);
    this.layout();
    if (first && this.tr) this.fit();
    if (this.tr || this.live) this.refreshHeads();
    if (this.selLayer) this.renderDeck3();
    this.draw();
  }
  x(t) { return (t - this.view.t0) * this.view.pps; }
  tAt(x) { return this.view.t0 + x / this.view.pps; }
  laneOf(side) { const m = this.live || this; return this.lanes[side === 'c' ? 2 : side === 'a' ? m.deckA : 1 - m.deckA]; }
  // Song position of side 'a' or 'b' at view time t, and back.
  pos(m, side, t) { return posAt(side === 'a' ? m.vA : m.vB, t + m.base); }
  viewT(m, side, p) { return timeAtPos(side === 'a' ? m.vA : m.vB, p) - m.base; }
  vY(side, v) { const [top, h] = this.laneOf(side); return top + PAD + (1 - v) * (h - 2 * PAD); }
  yV(side, y) { const [top, h] = this.laneOf(side); return 1 - (y - top - PAD) / (h - 2 * PAD); }
  snap(T, p, beats = 1) {
    if (!gridOk(T)) return p;
    const step = beats * 60 / T.bpm;
    return T.firstBeat + Math.round((p - T.firstBeat) / step) * step;
  }

  // ---------- drawing ----------
  draw() {
    const g = this.g, W = this.cssW, H = this.cssH, m = this.live || this;
    if (!W || !H || !this.lanes) return;
    g.clearRect(0, 0, W, H);
    const saved = this.view;
    if (this.live) { const pps = this.pps; this.view = { pps, t0: m.now - m.base - W / 2 / pps }; }
    this.lanes.forEach(([top, h]) => { g.fillStyle = '#070d0b'; round(g, 0, top, W, h, 12); g.fill(); });
    this.cueHits = []; this.loopHits = [];
    if (this.tr || this.live) {
      const { D } = m.timing, x0 = this.x(0), x1 = this.x(D), both = Math.min(...this.lanes.slice(0, 2).map(l => l[0])), low = this.lanes[1][0] + this.lanes[1][1];
      if (D) { g.fillStyle = this.hover?.kind === 'win' || this.drag?.kind === 'win' ? 'rgba(143,224,189,0.13)' : 'rgba(143,224,189,0.07)'; g.fillRect(x0, both, x1 - x0, low - both); }
      for (const side of m.B ? ['a', 'b'] : ['a']) { this.drawWave(m, side); this.drawChops(m, side); this.drawGrid(m, side); }
      this.drawDeck3(m);
      if (!this.live) for (const side of ['a', 'b']) this.drawCues(m, side);
      if (D) {
        this.drawLoop(m);
        g.fillStyle = GOLD; g.globalAlpha = 0.8;
        g.fillRect(x0 - 0.75, both, 1.5, low - both); g.fillRect(x1 - 0.75, both, 1.5, low - both);
        g.globalAlpha = 1;
        if (!this.live) this.drawHandles(x0, x1);
        if (m.curves) this.drawCurves(m);
      }
      for (const side of m.B ? ['a', 'b'] : ['a']) this.drawAgain(m, side);
      this.drawRuler(m);
      if (this.live) { this.drawLiveLoop(m); this.drawNext(m); }
      if (this.phone) this.drawNames(m);
    }
    this.view = saved;
    this.drawOverlay();
    this.onView?.();
  }

  drawHandles(x0, x1) {
    const g = this.g, hy = this.lanes[1][0] - 3;
    for (const [x, k] of [[x0, 'edgeL'], [x1, 'edge']]) {
      g.fillStyle = this.hover?.kind === k || this.drag?.kind === k ? '#d6ffea' : GOLD;
      round(g, x - 5, hy - 10, 10, 20, 5); g.fill();
      g.fillStyle = '#1d5a41'; for (let i = -1; i <= 1; i++) g.fillRect(x - 2.5, hy + i * 4 - 0.5, 5, 1);
    }
  }
  drawNames(m) {
    const g = this.g;
    g.font = `600 11px ${FONT}`; g.textBaseline = 'bottom';
    for (const side of ['a', 'b']) {
      const T = side === 'a' ? m.A : m.B, [top, h] = this.laneOf(side), i = side === 'a' ? m.deckA : 1 - m.deckA;
      if (!T) continue;
      const s = `${i + 1}  ${T.name}`.slice(0, 40), w = g.measureText(s).width;
      g.fillStyle = 'rgba(8,9,11,0.75)'; round(g, 4, top + h - 19, w + 12, 16, 4); g.fill();
      g.fillStyle = COLS[i]; g.fillText(s, 10, top + h - 5);
    }
  }
  drawNext(m) {
    if (!m.B) return;
    const [top, h] = this.laneOf('b'), wait = m.base - m.now, g = this.g;
    if (wait * this.view.pps < this.cssW / 2) return;
    g.font = `500 12px ${FONT}`; g.textBaseline = 'middle'; g.textAlign = 'center'; g.fillStyle = '#a4b3a9';
    g.fillText(`Next: ${m.B.name.slice(0, this.phone ? 28 : 46)}, in ${mmss(wait)}`, this.cssW / 2, this.phone ? top + (h - 19) / 2 : top + h / 2);
    g.textAlign = 'left';
  }

  drawRuler(m) {
    const g = this.g, W = this.cssW, bar = m.timing.beat * 4;
    let step = 1;
    while (bar * step * this.view.pps < 46) step *= 2;
    g.font = `10px ${FONT}`; g.textBaseline = 'middle';
    for (let k = Math.floor(this.tAt(0) / (bar * step)); k * bar * step <= this.tAt(W); k++) {
      const x = this.x(k * bar * step), n = k * step;
      g.fillStyle = k ? '#8b9a91' : GOLD;
      g.fillRect(x, RULER - 6, 1, 6);
      g.fillText(k ? `${n > 0 ? '+' : ''}${n}` : 'mix', x + 3, 10);
    }
    if (this.live || !m.timing.D) return;
    const label = m.timing.secs ? `${gapName(m.tr) || 'Fade'} · ${m.timing.D.toFixed(1)} s` : `${m.timing.D.toFixed(1)} s`;
    g.font = `600 11px ${FONT}`;
    const w = g.measureText(label).width + 14, x = Math.max(4, Math.min(W - w - 4, (this.x(0) + this.x(m.timing.D)) / 2 - w / 2));
    g.fillStyle = GOLD; round(g, x, 3, w, 16, 8); g.fill();
    g.fillStyle = '#0c2219'; g.fillText(label, x + 7, 11.5);
  }

  // The song as it plays: cut wherever its speed changes, so each piece is a straight stretch.
  drawWave(m, side) {
    const v = side === 'a' ? m.vA : m.vB, T = v.track, { D, beat } = m.timing, [top, h] = this.laneOf(side), tl = this.tAt(0), tr = this.tAt(this.cssW);
    const loop = side === 'a' && this.loopInfo(m), cuts = [tl, tr, 0, D, v.Ts + v.D0 - m.base];
    const ease = (a, len) => { const n = Math.max(1, Math.min(60, Math.ceil(len * this.view.pps / 24))); for (let i = 0; i <= n; i++) cuts.push(a + len * i / n); };
    if (v.R) ease(v.Ts + v.D0 - m.base, v.R);
    if (v.G) ease(v.G.t0 - m.base, v.G.R);
    const turns = passes(v).map(t => t - m.base);
    cuts.push(...turns);
    const ts = cuts.filter(t => t >= tl && t <= tr).sort((a, b) => a - b);
    for (let i = 1; i < ts.length; i++) {
      const [a, b] = [ts[i - 1], ts[i]];
      if (b - a < 1e-6) continue;
      const mid = (a + b) / 2, on = side === 'a' ? mid < D || !D : mid > 0;
      if (loop && mid > 0 && mid < D) continue;
      if (this.live && !on) continue;
      this.g.globalAlpha = (on ? 1 : 0.2) * (turns.length && mid > turns[1] && mid < turns.at(-1) ? 0.6 : 1);   // repeats are fainter
      this.waves.draw(this.g, T, this.pos(m, side, a + 1e-6), this.pos(m, side, b - 1e-6), this.x(a), this.x(b), top + 2, h - 4, this.dpr, T.stems);
    }
    if (loop) for (const [a, b, L, src] of loopPlan(loop, D / beat)) {
      for (let s = a, n = 0; s < b - 1e-6; s += L, n++) {
        const e = Math.min(b, s + L), p = m.aS + m.ra * beat * src;
        this.g.globalAlpha = n ? 0.6 : 1;
        this.waves.draw(this.g, T, p, p + m.ra * beat * (e - s), this.x(s * beat), this.x(e * beat), top + 2, h - 4, this.dpr, T.stems);
        if (L === Infinity) break;
      }
    }
    this.g.globalAlpha = 1;
  }

  drawGrid(m, side) {
    const g = this.g, T = side === 'a' ? m.A : m.B, [top, h] = this.laneOf(side);
    if (!gridOk(T)) return;
    const beat = 60 / T.bpm, k0 = Math.ceil((this.pos(m, side, this.tAt(0)) - T.firstBeat) / beat), k1 = Math.floor((this.pos(m, side, this.tAt(this.cssW)) - T.firstBeat) / beat);
    if (k1 - k0 > this.cssW / 2) return;
    const beats = this.cssW / (k1 - k0 + 1) > 7;
    for (let k = k0; k <= k1; k++) {
      const one = ((k % 4) + 4) % 4 === 0;
      if (!one && !beats) continue;
      const x = Math.round(this.x(this.viewT(m, side, T.firstBeat + k * beat)));
      g.fillStyle = one ? 'rgba(255,255,255,0.42)' : 'rgba(255,255,255,0.2)';
      if (one) { g.fillRect(x, top, 1, h); g.fillStyle = '#fff'; const y = side === 'a' === (m.deckA === 0) ? top + h - 4 : top; g.fillRect(x - 1.5, y, 4, 4); }
      else { g.fillRect(x, top, 1, 7); g.fillRect(x, top + h - 7, 1, 7); }
    }
  }

  drawDeck3(m) {
    const g = this.g, [top, h] = this.lanes[2];
    if (!m.vL.length) {
      if (this.phone) return;
      g.font = `12px ${FONT}`; g.textBaseline = 'middle'; g.fillStyle = '#8b9a91';
      g.fillText('Deck 3 is free: put any song on top, locked to the beat', 12, top + h / 2);
      return;
    }
    for (const v of m.vL) {
      const a = v.Ts - m.base, b = v.end - m.base, x0 = this.x(a), x1 = this.x(b), sel = !this.live && v.layer === this.selLayer, st = v.layer.stems || {};
      if (x1 < 0 || x0 > this.cssW) continue;
      g.save();
      round(g, x0, top, x1 - x0, h, 6); g.clip();
      g.fillStyle = 'rgba(195,166,255,0.12)'; g.fillRect(x0, top, x1 - x0, h);
      const lo = Math.max(a, this.tAt(0)), hi = Math.min(b, this.tAt(this.cssW)), n = v.follow.v.G ? 24 : 1;
      for (let i = 0; i < n; i++) { const s = lo + (hi - lo) * i / n, e = lo + (hi - lo) * (i + 1) / n; this.waves.draw(g, v.track, posAt(v, s + m.base), posAt(v, e + m.base), this.x(s), this.x(e), top + 2, h - 4, this.dpr, st); }
      g.restore();
      g.strokeStyle = sel ? COLS[2] : 'rgba(195,166,255,0.5)'; g.lineWidth = sel ? 2 : 1;
      round(g, x0 + 1, top + 1, x1 - x0 - 2, h - 2, 6); g.stroke();
      const on = STEM_CHIPS.filter(([k]) => st[k] ?? 1), text = `${v.track.name.slice(0, 32)} · ${on.length === 4 ? 'all' : on.map(c => c[1].toLowerCase()).join(' + ') || 'muted'}`;
      g.font = `600 11px ${FONT}`; g.textBaseline = 'middle';
      const w = Math.min(g.measureText(text).width + 12, x1 - x0 - 8), lx = Math.max(x0 + 4, 4);
      if (w > 30) { g.save(); round(g, lx, top + 4, w, 17, 4); g.fillStyle = 'rgba(20,14,34,0.85)'; g.fill(); g.clip(); g.fillStyle = '#d9c8ff'; g.fillText(text, lx + 6, top + 13); g.restore(); }
      if (sel) { g.fillStyle = COLS[2]; for (const x of [x0, x1]) { round(g, x - 4, top + h / 2 - 14, 8, 28, 4); g.fill(); } }
    }
  }

  // Cue points: a line at the start of each part of the song and a flag with its name. Clicking a flag
  // makes the mix end right there (A leaves as that part starts; for B, that part starts as A leaves).
  drawCues(m, side) {
    const T = this.track(side), [top, h] = this.laneOf(side), g = this.g;
    if (!T?.bars) return;
    g.font = `600 10px ${FONT}`; g.textBaseline = 'middle';
    for (const c of cuePoints(T)) {
      const x = this.x(this.viewT(m, side, c.time));
      if (x < -60 || x > this.cssW + 2) continue;
      const w = g.measureText(c.label).width + 10, y = top + 3, hov = this.hover?.kind === 'cue' && this.hover.side === side && this.hover.time === c.time;
      g.fillStyle = CUE_COLORS[c.label] || '#ccc';
      g.globalAlpha = 0.5; g.fillRect(x - 0.5, top, 1, h); g.globalAlpha = 1;
      if (hov) g.fillStyle = '#fff';
      round(g, x, y, w, 14, 3); g.fill();
      g.fillStyle = '#111317'; g.fillText(c.label, x + 5, y + 7.5);
      this.cueHits.push({ side, time: c.time, label: c.label, x0: x, x1: x + w, y0: y, y1: y + 14 });
    }
  }
  mixAtCue(side, time) {
    const { D, r } = this.timing;
    this.pushUndo();
    this.setCue(side, side === 'a' ? time - D * this.ra - (this.aS - this.tr.aOut) : time - D * r);
  }

  loopInfo(m = this) { return m === this.live ? m.vA.out?.loop : m.tr && m.A?.bpm > 0 ? loopOf(m.tr) : null; }
  // The loop a song came in with: its first pass as a window to drag, and a line at every repeat.
  drawAgain(m, side) {
    const v = side === 'a' ? m.vA : m.vB, l = side === 'b' && !this.live && loopBOf(m.tr);
    if (!v?.again && !l) return;
    const g = this.g, [top, h] = this.laneOf(side), at = v.again ? passes(v).map(t => t - m.base) : [l.s, l.s + l.len].map(p => this.viewT(m, 'b', p));
    g.fillStyle = 'rgba(142,197,255,0.6)';
    if ((at[1] - at[0]) * this.view.pps > 3) for (const t of at.slice(2)) g.fillRect(this.x(t), top, 1, h);
    const k = this.live ? Math.max(0, Math.min(at.length - 2, at.findLastIndex(t => t <= m.now - m.base))) : 0;
    this.loopBox(at[k], at[k + 1], v.again ? v.again.e - v.again.s : l.len, v.again?.n || 1, !!l, 0, side);
  }
  // The loop as a window over the outgoing song: drag its sides for the length, the rest to choose what
  // repeats. While playing it's the pass you hear; `drag` shows the change until you let go.
  drawLoop(m) {
    const loop = this.loopInfo(m);
    if (!loop) return;
    const g = this.g, [top, h] = this.laneOf('a'), { D, beat } = m.timing, plan = loopPlan(loop, D / beat).filter(p => p[2] !== Infinity);
    for (const [a, b, L] of plan) if (L * beat * this.view.pps > 3) for (let s = a + L; s < b - 1e-6; s += L) { g.fillStyle = 'rgba(142,197,255,0.6)'; g.fillRect(this.x(s * beat), top, 1, h); }
    if (!this.live) { if (plan[0]) this.loopBox(plan[0][0] * beat, Math.min(plan[0][1], plan[0][0] + plan[0][2]) * beat, plan[0][2] * 60 / m.A.bpm, loop.times, true, loopShift(m.A, m.B, m.tr)); return; }
    const t = beatsInto(m.vA, m.now), on = loopNow(m.vA, m.now), p = plan.find(p => p[1] > t);
    if (!p) return;
    const a = p[0] + Math.max(0, Math.floor((t - p[0]) / p[2])) * p[2], d = this.liveDrag();
    this.loopBox((a + (d?.shift || 0)) * beat, (a + (d ? d.shift + d.beats : Math.min(p[2], p[1] - a))) * beat, (d?.beats ?? p[2]) * 60 / m.A.bpm, null, !!on && !on.exiting, m.vA.out.loopKey?.semis);
  }
  drawLiveLoop(m) {
    const L = this.liveLoop?.();
    if (!L || L.v.track !== m.vA.track) return;
    const d = this.liveDrag(), beat = L.Lsrc / L.beats, p = L.pb + (d?.shift || 0) * beat, n = d?.beats ?? L.beats;
    this.loopBox(this.viewT(m, 'a', p), this.viewT(m, 'a', p) + n * beat / rateAt(m.vA, m.now), n * beat, null, true, L.semis);
  }
  liveDrag() { return this.drag?.loop && this.drag.moved ? this.drag.loop : null; }
  // secs: its length, in seconds of the song.
  loopBox(t0, t1, secs, times, grab, semis = 0, side = 'a') {
    const g = this.g, [top, h] = this.laneOf(side), x0 = this.x(t0), x1 = this.x(t1), hot = k => [this.hover, this.drag].some(q => q?.kind === k && (q.side || 'a') === side), lh = h < 80 ? 14 : 18, ly = this.phone ? top : top + h - lh;   // on a phone the song's name is at the bottom
    g.fillStyle = `rgba(142,197,255,${hot('loopM') ? 0.26 : 0.18})`; g.fillRect(x0, top, x1 - x0, h);
    g.strokeStyle = LOOP; g.lineWidth = 1.5; g.strokeRect(x0 + 0.75, top + 0.75, Math.max(1, x1 - x0 - 1.5), h - 1.5);
    g.font = `700 11px ${FONT}`; g.textBaseline = 'middle';
    const text = `LOOP ${secs.toFixed(2)} s${times ? ` ×${times}` : ''}${semis ? `  ${signed(semis)}` : ''}`, w = Math.max(x1 - x0, g.measureText(text).width + 14);
    g.fillStyle = LOOP; round(g, x0, ly, w, lh, 5); g.fill();
    g.fillStyle = '#0b1a2b'; g.fillText(text, x0 + 7, ly + lh / 2 + 0.5);
    if (!grab) return;
    const hy = (ly === top ? top + lh : top) + (h - lh) / 2, hh = Math.min(15, (h - lh) / 2 - 2);
    for (const [x, k] of [[x0, 'loopL'], [x1, 'loopR']]) {
      g.fillStyle = hot(k) ? '#dcedff' : LOOP; round(g, x - 5, hy - hh, 10, 2 * hh, 5); g.fill();
      g.fillStyle = '#0b1a2b'; for (let i = -1; i <= 1; i++) g.fillRect(x - 2.5, hy + i * 6 - 0.5, 5, 1);
    }
    this.loopHits.push({ side, x0, x1, lx1: x0 + w, ly, lh, top, h });
  }
  // A loop goes wherever you drag it. With Alt it snaps to the song's beats.
  // The outgoing song's, in beats from the start of the mix:
  loopStart(x, snap) {
    if (!snap) return Math.max(0, x);
    const one = ((this.A.firstBeat - this.aS) * this.A.bpm / 60) % 1;
    return Math.max(0, Math.round(x - one) + one);
  }
  loopLen(b, snap) { return Math.max(0.125, Math.min(64, snap ? Math.max(1, Math.round(b)) : b)); }
  // The incoming song's, in seconds of that song. d: the drag, by: how far.
  dragLoopB(d, by, snap) {
    const T = this.B, l = d.loop0, lo = this.vB.p0, hi = T.duration - 0.05, at = p => (snap ? this.snap(T, p) : p);
    let s = l.s, e = l.s + l.len;
    if (d.kind === 'loopM') { s = Math.max(lo, Math.min(hi - l.len, at(s + by))); e = s + l.len; }
    else if (d.kind === 'loopR') e = Math.max(s + MIN_LOOP, Math.min(hi, s + MAX_LOOP, at(e + by)));
    else s = Math.min(e - MIN_LOOP, Math.max(lo, e - MAX_LOOP, at(s + by)));
    setLoopB(this.tr, { ...l, s, len: e - s });
  }

  // Where a song is chopped out: its waveform goes dark there, as far as the cuts go.
  drawChops(m, side) {
    const seg = side === 'a' ? m.vA?.out : m.vB?.in, beats = seg?.chop?.[side];
    if (!beats) return;
    const g = this.g, [top, h] = this.laneOf(side), step = beats * seg.beat, w = step * this.view.pps / 2, pts = seg.curves.cut[side];
    g.fillStyle = '#070d0b';
    if (w < 1.5) return;                                // zoomed out too far to show them
    const n = Math.ceil(seg.dur / step - 1e-6), i0 = Math.max(0, Math.floor(this.tAt(0) / step)), i1 = Math.min(n, Math.ceil(this.tAt(this.cssW) / step));
    for (let i = i0; i < i1; i++) {
      const t = (i + 0.5) * step;
      g.globalAlpha = 0.85 * evalCurve(pts, t / seg.dur);
      g.fillRect(this.x(t), top, Math.min(w, this.x(seg.dur) - this.x(t)), h);
    }
    g.globalAlpha = 1;
  }

  // Every non-neutral curve, in its song's colour. The one being edited is bold and filled, with points.
  drawCurves(m) {
    const g = this.g, W = this.cssW, { D } = m.timing, X = t => this.x(t * D), edit = this.live ? null : this.ing;
    for (const side of ['a', 'b']) {
      const color = COLS[side === 'a' ? m.deckA || 0 : 1 - (m.deckA || 0)];
      for (const [key, P] of Object.entries(PARAMS)) {
        if (!P.decks.includes(side)) continue;
        const pts = m.curves[key][side], editing = edit && this.param === key;
        if (!editing && (UNSEEN.has(key) || pts.every(p => Math.abs(p.v - P.neutral) < 1e-6))) continue;
        g.save();
        g.strokeStyle = color; g.lineWidth = editing ? 3 : 1.6; g.globalAlpha = editing ? 1 : edit ? 0.35 : 0.9;
        if (key === 'mid' || key === 'hp') g.setLineDash([6, 3]);
        if (key === 'high' || key === 'dry') g.setLineDash([2, 3]);
        g.beginPath();
        const n = Math.max(32, Math.min(400, Math.ceil((X(1) - X(0)) / 2)));
        for (let i = 0; i <= n; i++) g[i ? 'lineTo' : 'moveTo'](X(i / n), this.vY(side, evalCurve(pts, i / n)));
        g.stroke();
        if (editing) {
          const foot = this.vY(side, 0) + PAD; g.lineTo(X(1), foot); g.lineTo(X(0), foot); g.closePath();
          g.fillStyle = color; g.globalAlpha = 0.16; g.fill();
          g.setLineDash([4, 5]); g.globalAlpha = 0.45; g.lineWidth = 1.2;
          g.beginPath();
          const [xa, xb, v] = side === 'a' ? [0, X(0), pts[0].v] : [X(1), W, pts.at(-1).v];
          g.moveTo(xa, this.vY(side, v)); g.lineTo(xb, this.vY(side, v)); g.stroke();
          g.setLineDash([]); g.globalAlpha = 1;
          pts.forEach((p, i) => {
            const is = o => o?.kind === 'pt' && o.side === side && o.i === i;
            const big = is(this.hover) || is(this.drag) || (this.selPt?.side === side && this.selPt.i === i && this.selPt.key === key);
            g.beginPath(); g.arc(X(p.t), this.vY(side, p.v), big ? 8 : 6, 0, Math.PI * 2);
            g.fillStyle = big ? color : '#fff'; g.fill();
            g.strokeStyle = big ? '#fff' : color; g.lineWidth = 2.5; g.stroke();
          });
          if (this.drag?.kind === 'pt' && this.drag.side === side) {
            const p = pts[this.drag.i];
            g.font = `600 11px ${FONT}`; g.fillStyle = '#fff'; g.textBaseline = 'top';
            g.fillText(valueLabel(key, p.v), X(p.t) + 9, this.vY(side, p.v) - 16);
          }
        }
        g.restore();
      }
      if (edit && this.param && !PARAMS[this.param].decks.includes(side)) {
        g.font = `600 10px ${FONT}`; g.fillStyle = 'rgba(255,255,255,0.5)'; g.textBaseline = 'top';
        g.fillText(`${PARAMS[this.param].label} is for the outgoing song only`, 8, this.laneOf(side)[0] + 6);
      }
    }
  }

  // The whole song. [s, e] is the mix, off the parts that this mix doesn't play.
  drawMini(cv, T, s = null, e = null, off = [], on = null, others = []) {
    const w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return;
    const dpr = window.devicePixelRatio || 1;
    cv.width = w * dpr; cv.height = h * dpr;
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.waves.draw(g, T, 0, T.duration, 0, w, 1, h - 2, dpr, on);
    g.fillStyle = 'rgba(7,13,11,0.72)';
    for (const [a, b] of off) if (b - a > 0.05) g.fillRect(a / T.duration * w, 0, (b - a) / T.duration * w, h);
    if (T.bars) for (const c of cuePoints(T)) { g.fillStyle = CUE_COLORS[c.label] || '#ccc'; g.fillRect(c.time / T.duration * w - 0.5, 0, 1, 3); }
    // This song's other windows: pale, with their number.
    for (const o of others) {
      const a = o.s / T.duration * w, n = Math.max(3, (o.e - o.s) / T.duration * w);
      g.fillStyle = 'rgba(143,224,189,0.16)'; g.fillRect(a, 0, n, h);
      g.strokeStyle = 'rgba(143,224,189,0.75)'; g.lineWidth = 1; g.strokeRect(a + 0.5, 0.5, n - 1, h - 1);
      if (h < 30) continue;
      g.font = `700 10px ${FONT}`; g.textBaseline = 'bottom'; g.fillStyle = GOLD; const text = String(o.i + 1), tw = g.measureText(text).width, x = n > tw + 8 ? a + 4 : a + n + 3;
      g.fillStyle = 'rgba(8,9,13,0.8)'; g.fillRect(x - 2, h - 14, tw + 4, 12); g.fillStyle = GOLD; g.fillText(text, x, h - 2);
    }
    if (s == null) return;
    g.fillStyle = 'rgba(143,224,189,0.35)'; g.fillRect(s / T.duration * w, 0, Math.max(2, (e - s) / T.duration * w), h);
    g.fillStyle = GOLD; g.fillRect(s / T.duration * w, 0, 1.5, h);
  }

  drawOverlay() {
    const g = this.go, W = this.cssW, none = !this.live && !this.tr;
    if (!W) return;
    g.clearRect(0, 0, W, this.cssH);
    const x = none ? -1 : this.live ? W / 2 : this.x(this.mark);
    if (x < 0 || x > W) return;
    g.fillStyle = '#fff';
    g.fillRect(x - 1, 0, 2, this.cssH);
    g.beginPath(); g.moveTo(x - 7, 0); g.lineTo(x + 7, 0); g.lineTo(x + 7, 7); g.lineTo(x, 14); g.lineTo(x - 7, 7); g.fill();
  }

  // ---------- interaction ----------
  local(e) { const r = this.cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }
  sideAt(y) { return ['a', 'b'].find(s => { const [top, h] = this.laneOf(s); return y >= top && y < top + h; }) || null; }
  editPts(side) { return this.ing && this.param && PARAMS[this.param].decks.includes(side) ? this.curves[this.param][side] : null; }

  hit(x, y, touch = false) {
    if (this.live) return this.hitLoop(x, y, touch);
    if (!this.tr) return null;
    const { D } = this.timing, near = touch ? 16 : 7, [t3, h3] = this.lanes[2];
    if (y < RULER) return { kind: 'ruler' };
    // The green handles on the seam come first: no curve reaches them.
    const edge = Math.abs(x - this.x(D)) < near ? 'edge' : Math.abs(x - this.x(0)) < near ? 'edgeL' : null, mid = (this.lanes[0][0] + this.lanes[0][1] + this.lanes[1][0]) / 2;
    if (edge && Math.abs(y - mid) <= 11) return { kind: edge };
    for (const side of ['a', 'b']) {
      const pts = this.editPts(side) || [];
      for (let i = pts.length - 1; i >= 0; i--) if (Math.hypot(this.x(pts[i].t * D) - x, this.vY(side, pts[i].v) - y) < (touch ? 18 : 9)) return { kind: 'pt', side, i };
    }
    if (y >= t3 && y < t3 + h3) {
      const span = v => [this.x(v.Ts - this.base), this.x(v.end - this.base)];
      for (const v of this.vL) {
        const [a, b] = span(v);
        if (Math.abs(x - a) < near) return { kind: 'layL', v, i: v.layer.id };
        if (Math.abs(x - b) < near) return { kind: 'layR', v, i: v.layer.id };
        if (x > a && x < b) return { kind: 'lay', v, i: v.layer.id };
      }
      return null;
    }
    // Cue flags come after curve points, so a point under a flag can still be dragged.
    for (const c of this.cueHits || []) if (x >= c.x0 && x <= c.x1 && y >= c.y0 && y <= c.y1) return { kind: 'cue', side: c.side, time: c.time, label: c.label };
    const loop = this.hitLoop(x, y, touch), side = this.sideAt(y);
    if (loop && loop.kind !== 'loopM') return loop;
    if (edge) return { kind: edge };
    // The line itself: press it anywhere to bend it there.
    const line = side && this.editPts(side), t = this.tAt(x) / D;
    if (line && t > 0.002 && t < 0.998 && Math.abs(this.vY(side, evalCurve(line, t)) - y) < (touch ? 18 : 13)) return { kind: 'line', side };
    if (loop) return loop;
    // Inside the green window: move the window over that song. Outside: drag the song itself.
    return side ? { kind: x > this.x(0) && x < this.x(D) ? 'win' : 'pan', side } : null;
  }

  hitLoop(x, y, touch) {
    const L = this.loopHits?.find(q => y >= q.top && y < q.top + q.h), near = touch ? 18 : 8;
    if (!L) return null;
    const { side } = L, a = Math.abs(x - L.x0), b = Math.abs(x - L.x1), w = L.x1 - L.x0;
    // On a narrow box the sides are grabbed from outside, so its middle can still be.
    const reach = (d, inside) => d < (inside ? Math.min(near, w / 3) : near);
    if (b <= a && reach(b, x < L.x1)) return { kind: 'loopR', side };
    if (reach(a, x > L.x0)) return { kind: 'loopL', side };
    return x > L.x0 && (x < L.x1 || (y >= L.ly && y <= L.ly + L.lh && x <= L.lx1)) ? { kind: 'loopM', side } : null;
  }

  // Make the edited curve an override the user owns, then return it.
  ownPts(side) {
    const key = this.param;
    if ((key === 'fx' || key === 'dry') && !effectOf(this.tr)) setStyle(this.tr, 'effect', 'echo');                 // and its effect
    if (key === 'cut' && !this.vA.out.chop?.[side]) setChop(this.tr, side, 0.5);   // drawing on a song turns its chops on
    if (!this.tr.curves?.[key]?.[side]) setCurve(this.tr, key, side, this.curves[key][side].map(p => ({ ...p })));
    this.tr.auto = false;
    this.curves = resolveCurves(this.tr);
    return this.tr.curves[key][side];
  }

  down(e) {
    if (e.button !== 0) return;
    const { x, y } = this.local(e);
    this.cv.setPointerCapture(e.pointerId);
    if (e.pointerType === 'touch') { this.ptrs.set(e.pointerId, x); if (this.ptrs.size > 1) { this.dropDrag(); this.pinch = this.spread(); return; } }
    const h = this.hit(x, y, e.pointerType === 'touch');
    if (this.live) {
      const beats = h && this.liveBeats?.();
      this.drag = beats ? { kind: h.kind, x0: x, y0: y, v: null, T: this.live.A, beats, loop: { beats, shift: 0 }, moved: false } : { kind: 'seek', x0: x, y0: y };
      return;
    }
    if (!h) { this.setMark(this.tAt(x)); return; }
    if (h.kind === 'ruler') { this.drag = { kind: 'ruler' }; this.setMark(this.tAt(x)); return; }
    if (h.kind === 'cue') { this.mixAtCue(h.side, h.time); return; }
    this.pushUndo();
    if (h.kind === 'line') Object.assign(h, { kind: 'pt', i: this.addPoint(h.side, this.tAt(x) / this.timing.D, null, e.altKey), owned: true, added: true });
    if (h.kind === 'pt') this.selPt = { key: this.param, side: h.side, i: h.i };
    this.drag = { ...h, x0: x, y0: y, aOut0: this.tr.aOut, bIn0: this.tr.bIn, t00: this.view.t0, D0: this.timing.D, mark0: this.mark, loop0: h.side === 'b' ? loopBOf(this.tr) : this.loopInfo(), moved: false };
    if (h.v) { this.drag.l0 = { ...h.v.layer }; this.drag.ts0 = h.v.Ts - this.base; if (this.selLayer !== h.v.layer) { this.selLayer = h.v.layer; this.renderDeck3(); } }
    this.root.dispatchEvent(new CustomEvent('selpoint'));
    this.draw();
  }

  move(e) {
    const { x, y } = this.local(e);
    if (this.ptrs.has(e.pointerId)) {
      this.ptrs.set(e.pointerId, x);
      if (this.ptrs.size > 1) {               // pinch: zoom by how the fingers spread, pan with their middle
        const p = this.spread(), was = this.pinch;
        if (was && !this.live) this.view.t0 -= (p.x - was.x) / this.view.pps;
        if (was) this.zoomAt(p.w / was.w, p.x);
        this.pinch = p; this.draw();
        return;
      }
      if (this.pinch) return;                 // one finger left over from a pinch
    }
    if (this.drag?.kind === 'ruler') { this.setMark(this.tAt(x)); return; }
    if (this.drag?.kind === 'seek') { if (Math.hypot(x - this.drag.x0, y - this.drag.y0) > 6) this.drag = null; return; }
    if (!this.drag) {
      const h = this.hit(x, y), key = h ? h.kind + (h.side || '') + (h.i ?? '') + (h.time ?? '') : '';
      if (key !== this._hk) {
        this._hk = key; this.hover = h; if (!this.live) this.draw();
        this.cv.title = { cue: h?.side === 'a' ? `Mix out here: this song leaves as its ${h?.label?.toLowerCase()} starts` : `Mix in here: this song's ${h?.label?.toLowerCase()} starts as the other leaves`, edge: 'Drag to any length', edgeL: 'Drag to any length', loopR: 'Drag to any length. Hold Alt to snap to beats', loopL: 'Drag to any length. Hold Alt to snap to beats', loopM: 'Drag to choose what loops. Hold Alt to snap to beats', line: 'Drag to bend the curve here', pt: 'Drag it. Double-click to remove it', lay: 'Drag to move this clip' }[h?.kind] || '';
      }
      this.cv.style.cursor = { pt: 'grab', line: 'crosshair', edge: 'ew-resize', edgeL: 'ew-resize', loopR: 'ew-resize', loopL: 'ew-resize', layL: 'ew-resize', layR: 'ew-resize', win: 'move', ruler: 'ew-resize', cue: 'pointer', pan: 'grab', loopM: 'grab', lay: 'grab' }[h?.kind] || 'default';
      return;
    }
    const d = this.drag, dx = x - d.x0, free = e.altKey, { D, beat } = this.timing, dt = dx / this.view.pps;
    d.moved = d.moved || Math.abs(dx) > 2 || Math.abs(y - d.y0) > 2;
    if (!d.moved) return;
    if (d.loop) {                                          // a loop that's playing: it changes when you let go
      if (!this.live) return;
      const n = dx / this.pps / this.live.timing.beat;
      if (d.kind === 'loopR') d.loop = { beats: this.loopLen(d.beats + n, free), shift: 0 };
      else if (d.kind === 'loopM') d.loop = { beats: d.beats, shift: free ? Math.round(n) : n };
      else { const beats = this.loopLen(d.beats - n, free); d.loop = { beats, shift: d.beats - beats }; }
      this.draw();
      return;
    }
    const redo = (len = false) => { this.recalc(); this.refreshHeads(); this.draw(); if (len) this.root.dispatchEvent(new CustomEvent('lengthchange')); };
    if (d.kind === 'pan' || d.kind === 'win') {
      // pan: the song follows the pointer under a fixed window. win: the window follows it over a song that stays put.
      const { side } = d, way = d.kind === 'win' ? 1 : -1, rate = side === 'a' ? this.ra : this.timing.r, p0 = side === 'a' ? d.aOut0 : d.bIn0, [lo, hi] = this.bounds(side);
      let p = p0 + way * dt * rate;
      if (!free) p = this.snap(this.track(side), p);
      p = Math.max(lo, Math.min(hi, p));
      if (side === 'a') this.tr.aOut = p; else this.tr.bIn = p;
      if (d.kind === 'win') this.view.t0 = d.t00 - (p - p0) / rate;
      this.tr.auto = false;
      redo();
    } else if (d.kind.startsWith('loop') && d.side === 'b') {
      this.dragLoopB(d, dt * rateAt(this.vB, Math.max(this.vB.Ts, timeAtPos(this.vB, d.loop0.s))), free); redo(true);
    } else if (d.kind === 'loopR') {
      const beats = this.loopLen(this.tAt(x) / beat - (d.loop0.start || 0), free);
      if (beats !== this.loopInfo()?.beats) { setLoop(this.tr, { ...d.loop0, beats }); redo(true); }
    } else if (d.kind === 'loopM') {
      const start = Math.max(0, Math.min(D / beat - Math.min(d.loop0.beats, D / beat), this.loopStart((d.loop0.start || 0) + dt / beat, free)));
      if (start !== (this.loopInfo()?.start || 0)) { setLoop(this.tr, { ...d.loop0, start }); redo(true); }
    } else if (d.kind === 'loopL') {
      const end = (d.loop0.start || 0) + d.loop0.beats, start = Math.min(end - 0.125, Math.max(end - 64, this.loopStart(this.tAt(x) / beat, free))), beats = end - start;
      if (start !== (this.loopInfo()?.start || 0)) { setLoop(this.tr, { ...d.loop0, start, beats }); redo(true); }
    } else if (d.v) this.dragLayer(d, dt, free);
    else if (d.kind === 'edge' || d.kind === 'edgeL') {
      this.dragEdge(d, d.kind === 'edgeL', dt);
      redo(true);
    } else if (d.kind === 'pt') {
      if (!d.owned) { this.ownPts(d.side); d.owned = true; }
      const pts = this.tr.curves[this.param][d.side], p = pts[d.i];
      p.v = Math.max(0, Math.min(1, this.yV(d.side, y)));
      if (d.i > 0 && d.i < pts.length - 1) {
        let t = this.tAt(x) / D;
        if (!free) t = this.snapT(t);
        p.t = Math.max(pts[d.i - 1].t + 0.001, Math.min(pts[d.i + 1].t - 0.001, t));
      }
      this.curves = resolveCurves(this.tr);
      this.draw();
    }
  }

  // Moves one edge of the window by dt seconds from where drag d began. Any length at all. Both songs stay
  // where they are, so beats that were lined up still are.
  dragEdge(d, left, dt) {
    const { r, R, secs, beat } = this.timing;
    const most = left ? d.D0 + (d.aOut0 - this.bounds('a')[0]) / this.ra
      : Math.min((this.A.duration - 0.05 - this.aS) / this.ra, (this.B.duration - 1 - R - d.bIn0) / r);
    const len = Math.max(secs ? 0.5 : beat, Math.min(most, d.D0 + (left ? -dt : dt))), by = left ? d.D0 - len : 0;   // by: how far the start moves
    if (secs) this.tr.seconds = len; else this.tr.bars = len / (4 * beat);
    this.tr.aOut = d.aOut0 + by * this.ra; this.tr.bIn = d.bIn0 + by * r;
    this.view.t0 = d.t00 - by; this.mark = d.mark0 - by;
    this.tr.auto = false;
  }

  // Deck 3 clips snap to the beats of the song under them, and move to the next song's beats when
  // dragged past the mix.
  dragLayer(d, dt, free) {
    const l = d.v.layer, l0 = d.l0, H = this.songs.get(l0.host), beat = 60 / H.bpm, rate = rateAt(d.v.follow.v, d.v.Ts), step = free ? 0.25 : 1;
    if (d.kind === 'lay') {
      const t = d.ts0 + dt, side = t >= this.timing.D ? 'b' : 'a', T = this.track(side), p = this.pos(this, side, t);
      Object.assign(l, { host: T.id, at: Math.max(0, free ? p : this.snap(T, p)) });
    } else if (d.kind === 'layR') l.beats = Math.max(1, Math.min(256, Math.round((l0.beats + dt * rate / beat) / step) * step));
    else {
      const n = Math.max(-Math.floor(Math.min(l0.at / beat, l0.from / (beat * d.v.follow.k))), Math.min(l0.beats - 1, Math.round(dt * rate / beat / step) * step));
      Object.assign(l, { at: l0.at + n * beat, from: l0.from + n * beat * d.v.follow.k, beats: l0.beats - n });
    }
    this.recalc(); this.draw();
  }

  // Snap a window position to beats and the midpoint.
  snapT(t) {
    const { D, beat, matched } = this.timing, cands = [0.5];
    if (matched) { const nb = Math.round(D / beat); for (let k = 0; k <= nb; k++) cands.push(k / nb); }
    let best = t, bd = 6 / (D * this.view.pps);
    for (const c of cands) if (Math.abs(c - t) < bd) { bd = Math.abs(c - t); best = c; }
    return best;
  }

  spread() { const [a, b] = [...this.ptrs.values()]; return { w: Math.max(20, Math.abs(a - b)), x: (a + b) / 2 }; }
  // A second finger came down: put back what the first one moved.
  dropDrag() {
    const d = this.drag;
    this.drag = null;
    if (!d || d.loop || d.kind === 'ruler' || d.kind === 'seek') return;
    const prev = this.undo.pop();
    if (!d.moved || !prev) return;
    for (const k of Object.keys(this.tr)) delete this.tr[k];
    Object.assign(this.tr, prev.tr);
    this.layers.splice(0, Infinity, ...prev.layers);
    if (this.selLayer) this.selLayer = this.layers.find(l => l.id === this.selLayer.id) || null;
    this.view.t0 = d.t00;
    this.recalc(); this.refreshHeads(); this.renderDeck3();
  }

  up(e) {
    this.ptrs.delete(e.pointerId);
    if (!this.ptrs.size) this.pinch = null;
    if (!this.drag) return;
    const d = this.drag;
    this.drag = null;
    if (d.kind === 'ruler') return;
    if (d.loop && d.moved) {
      if (e.type === 'pointerup' && this.live?.A === d.T && (d.loop.beats !== d.beats || d.loop.shift)) this.onLiveLoop?.(d.loop);
      return;
    }
    if (d.loop || d.kind === 'seek') { if (this.live && e.type === 'pointerup') this.onSeekMix(this.live.now + (d.x0 - this.cssW / 2) / this.pps); return; }
    this.cv.style.cursor = 'default';
    if (!d.moved && d.added) { this.changed(); this.root.dispatchEvent(new CustomEvent('selpoint')); }
    else if (!d.moved) { this.undo.pop(); this.draw(); if (d.kind === 'pan' || d.kind === 'win') this.setMark(this.tAt(d.x0)); }   // a click places the marker
    else if (d.v) this.layersChanged();
    else this.changed(); // commit on release, so points never snap back
  }

  dbl(e) {
    const { x, y } = this.local(e), h = this.hit(x, y);
    if (h?.kind === 'pt') return this.removePoint(h);
    const side = this.sideAt(y);
    if (this.live || !side || !this.editPts(side)) return;
    const t = this.tAt(x) / this.timing.D;
    if (t <= 0 || t >= 1) return;
    this.pushUndo();
    this.selPt = { key: this.param, side, i: this.addPoint(side, t, Math.max(0, Math.min(1, this.yV(side, y))), e.altKey) };
    this.changed();
  }
  // A new point on the edited curve at t, on the line itself unless v is given. Gives its place in the list.
  addPoint(side, t, v = null, free = false) {
    const pts = this.ownPts(side), s = free ? t : this.snapT(t);
    if (!pts.some(p => Math.abs(p.t - s) < 0.002)) t = s;
    const i = pts.findIndex(p => p.t > t), at = v ?? evalCurve(pts, t);
    if (pts.length === 2) pts[0].seg = 'smooth';
    for (const p of pts) if (p.seg && p.seg !== 'linear') p.seg = 'smooth';     // one line that bends, with no corners
    const seg = pts[i - 1]?.seg;
    pts.splice(i, 0, { t, v: at, ...(seg ? { seg } : {}) });
    this.curves = resolveCurves(this.tr);
    return i;
  }
  ctxmenu(e) { const { x, y } = this.local(e), h = this.hit(x, y); if (h?.kind === 'pt') { e.preventDefault(); this.removePoint(h); } }
  removePoint(h) {
    const pts = this.editPts(h.side);
    if (!pts || h.i === 0 || h.i === pts.length - 1) return;
    this.pushUndo();
    this.ownPts(h.side).splice(h.i, 1);
    this.hover = null; this.selPt = null;
    this.changed();
  }
  deleteSelected() { if (this.selPt) this.removePoint({ side: this.selPt.side, i: this.selPt.i }); }

  // Toggle the segment after the selected point between eased and straight.
  toggleSeg() {
    const s = this.selPt, pts = s && this.editPts(s.side);
    if (!pts || s.i >= pts.length - 1) return;
    this.pushUndo();
    const p = this.ownPts(s.side)[s.i];
    if (p.seg && p.seg !== 'linear') delete p.seg; else p.seg = 'smooth';
    this.changed();
  }
  selSeg() {
    const s = this.selPt, pts = s && this.editPts(s.side);
    if (!pts || s.i >= pts.length - 1) return null;
    return SEGS[pts[s.i].seg] && pts[s.i].seg !== 'linear' ? 'eased' : 'straight';
  }

  wheel(e) {
    const side = Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey;
    // Plain scrolling moves the page; zoom with a pinch or Cmd/Ctrl, pan sideways.
    if ((this.live && side) || (!side && !e.ctrlKey && !e.metaKey)) return;
    e.preventDefault();
    if (side) this.view.t0 += (e.deltaX || e.deltaY) / this.view.pps;
    else this.zoomAt(Math.exp(-e.deltaY * 0.008), this.local(e).x);
    this.draw();
  }
  zoomAt(f, x) {
    const pps = Math.max(ZOOM[0], Math.min(ZOOM[1], this.pps * f));
    if (this.live) { this.livePps = pps; return; }     // the playhead stays in the middle
    const t = this.tAt(x);
    this.view.pps = pps;
    this.view.t0 = t - x / pps;
  }
  zoom(f) { this.zoomAt(f, this.cssW / 2); this.draw(); }
  get pps() { return this.live ? this.livePps || (this.cssW || 800) / 10 : this.view.pps; }
  // The zoom as 0 (all the way out) to 1 (all the way in), for the slider.
  get zoomLevel() { return Math.log(this.pps / ZOOM[0]) / Math.log(ZOOM[1] / ZOOM[0]); }
  setZoomLevel(v) { this.zoom(ZOOM[0] * (ZOOM[1] / ZOOM[0]) ** v / this.pps); }
}

function valueLabel(key, v) {
  if (key === 'lp') return v >= 0.999 ? 'open' : `low-pass ${Math.round(MAP.lp(v))} Hz`;
  if (key === 'hp') return v <= 0.001 ? 'open' : `high-pass ${Math.round(MAP.hp(v))} Hz`;
  if (key === 'cut' || key === 'rev') return v <= 0.001 ? 'off' : `${Math.round(v * 100)}%`;
  if (v <= 0.001) return key === 'vol' || key === 'fx' || key === 'noise' ? 'off' : 'kill';
  return `${Math.round(v * 100)}% (${(20 * Math.log10(v)).toFixed(1)} dB)`;
}
function round(g, x, y, w, h, r) {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  g.beginPath();
  g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}
