// The transition editor canvas: two stacked waveforms on a shared clock (A on top, B below),
// bar grid with downbeats in green, the overlap window, every ingredient's curves in colour,
// and curve editing for the ingredient being customised.
import { posAt, timeAtPos, transitionTiming, gridOk, mixGridOk, rhoOf } from './timeline.js';
import { PEAK_RATE } from './analysis.js';
import { PARAMS, INGREDIENTS, resolveCurves, setCurve, evalCurve, SEGS, BAR_OPTIONS, MAP, cloneTr } from './curves.js';
import { camelotOf } from './auto.js';
import { cuePoints, CUE_COLORS } from './dj.js';

const RULER = 26, LANE = 150, GAP = 18, PAD = 12;
// Waveforms are coloured by frequency, the same on both decks: bass red, mids amber, highs cyan.
// The bass layer sits at the back, the highs in front, so you can see at a glance where the kick
// and bassline drop out, where vocals and leads sit, and where hats and cymbals take over.
export const BAND_COL = { low: '#ff3b5c', mid: '#ffb22e', high: '#46d2ff' };
const GREEN = '#46d37a';
const MAX_FADE = 30; // longest fade, in seconds, for songs without a beat grid
const fmt = s => {
  const sign = s < 0 ? '-' : '';
  s = Math.abs(s);
  const m = Math.floor(s / 60);
  return `${sign}${m}:${(s - m * 60).toFixed(2).padStart(5, '0')}`;
};
export const NUDGE = 0.010;

export class Editor {
  constructor(root, { onChange, onTrackChange, onSeek }) {
    this.root = root;
    this.onChange = onChange;
    this.onTrackChange = onTrackChange;
    this.onSeek = onSeek;
    this.ing = null;        // ingredient being customised, or null
    this.param = null;      // its param being edited
    this.view = { t0: -8, pps: 40 };
    this.playhead = null;
    this.drag = null;
    this.hover = null;
    this.selPt = null;      // {key, side, i}
    this.undo = [];

    this.wrap = root.querySelector('.canvasWrap');
    this.cv = root.querySelector('#edCanvas');
    this.ov = root.querySelector('#edOverlay');
    this.g = this.cv.getContext('2d');
    this.go = this.ov.getContext('2d');
    this.headA = root.querySelector('#headA');
    this.headB = root.querySelector('#headB');
    this.buildHead(this.headA, 'a');
    this.buildHead(this.headB, 'b');

    new ResizeObserver(() => this.resize()).observe(this.wrap);
    this.cv.addEventListener('pointerdown', e => this.down(e));
    this.cv.addEventListener('pointermove', e => this.move(e));
    this.cv.addEventListener('pointerup', e => this.up(e));
    this.cv.addEventListener('pointercancel', e => this.up(e));
    this.cv.addEventListener('dblclick', e => this.dbl(e));
    this.cv.addEventListener('contextmenu', e => this.ctxmenu(e));
    this.cv.addEventListener('wheel', e => this.wheel(e), { passive: false });
    this.cv.addEventListener('pointerleave', () => { this.hover = null; this.draw(); });
  }

  // ---------- setup ----------
  buildHead(el, side) {
    el.innerHTML = `
      <span class="badge ${side}">${side === 'a' ? 'A · OUT' : 'B · IN'}</span>
      <span class="tname"></span>
      <span class="tmeta"></span>
      ${side === 'a' ? '<span class="bandkey" title="Waveform colours"><i class="lo"></i>Low<i class="mi"></i>Mid<i class="hi"></i>High</span>' : ''}
      <span class="grp" title="Nudge this song by 10 ms"><button data-act="nudgeL">◀ 10 ms</button><button data-act="nudgeR">10 ms ▶</button></span>
      <details class="fixgrid"><summary>Fix grid</summary>
        <label class="bpmf">BPM <input type="number" step="0.01" min="40" max="250" class="bpm"></label>
        <button data-act="half" title="Halve tempo">÷2</button><button data-act="dbl" title="Double tempo">×2</button>
        <span class="grp" title="Shift this song's bar lines">Grid <button data-act="gridBeatL">◀ beat</button><button data-act="gridMsL">−5 ms</button><button data-act="gridMsR">+5 ms</button><button data-act="gridBeatR">beat ▶</button></span>
      </details>
      <span class="cuepos muted"></span>
      <canvas class="mini" title="Whole song. Click or drag to move the transition"></canvas>`;
    el.querySelector('.bpm').addEventListener('change', e => {
      const T = this.track(side);
      const v = parseFloat(e.target.value);
      if (T && v >= 40 && v <= 250) { T.bpm = v; this.trackChanged(T); }
    });
    el.addEventListener('click', e => {
      const act = e.target.dataset.act;
      if (act) this.headAction(side, act);
    });
    const mini = el.querySelector('.mini');
    const miniPick = e => {
      const T = this.track(side);
      if (!T || !this.tr) return;
      const rect = mini.getBoundingClientRect();
      const p = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)) * T.duration;
      this.setCue(side, this.snap(T, p));
    };
    mini.addEventListener('pointerdown', e => { mini.setPointerCapture(e.pointerId); this.pushUndo(); miniPick(e); mini._drag = true; });
    mini.addEventListener('pointermove', e => { if (mini._drag) miniPick(e); });
    mini.addEventListener('pointerup', () => { mini._drag = false; });
  }

  track(side) { return side === 'a' ? this.A : this.B; }

  headAction(side, act) {
    const T = this.track(side);
    if (!T || !this.tr) return;
    const beat = 60 / T.bpm;
    const cue = side === 'a' ? this.tr.aOut : this.tr.bIn;
    switch (act) {
      case 'half': T.bpm = Math.round(T.bpm * 50) / 100; return this.trackChanged(T);
      case 'dbl': T.bpm = Math.round(T.bpm * 200) / 100; return this.trackChanged(T);
      case 'gridBeatL': T.firstBeat -= beat; break;
      case 'gridBeatR': T.firstBeat += beat; break;
      case 'gridMsL': T.firstBeat -= 0.005; break;
      case 'gridMsR': T.firstBeat += 0.005; break;
      // Moving a waveform left means later audio lines up with the window, like dragging it.
      case 'nudgeL': this.pushUndo(); return this.setCue(side, cue + NUDGE);
      case 'nudgeR': this.pushUndo(); return this.setCue(side, cue - NUDGE);
      default: return;
    }
    const bar = 4 * beat;
    T.firstBeat = ((T.firstBeat % bar) + bar) % bar;
    this.trackChanged(T);
  }

  trackChanged(T) {
    this.recalc();
    this.onTrackChange(T);
    this.refreshHeads();
    this.draw();
  }

  // Valid window positions: not at the very start of A, and B's window must fit in B.
  bounds(side) {
    const { D, r, R } = this.timing;
    if (side === 'a') return [Math.min(4, this.A.duration * 0.05), Math.max(0, this.A.duration - D * (this.ra || 1) - 0.05)];
    return [0, Math.max(0, this.B.duration - (D * r + R) - 1)];
  }

  setCue(side, p) {
    const [lo, hi] = this.bounds(side);
    p = Math.max(lo, Math.min(hi, p));
    if (side === 'a') this.tr.aOut = p; else this.tr.bIn = p;
    this.tr.auto = false;
    this.changed();
  }

  changed() {
    this.recalc();
    this.refreshHeads();
    this.draw();
    this.onChange(this.tr);
  }

  set(A, B, tr, { keepView = false } = {}) {
    const same = this.tr === tr;
    this.A = A; this.B = B; this.tr = tr;
    if (!same) { this.undo = []; this.selPt = null; }
    this.recalc();
    if (!keepView || !same) this.fit();
    this.refreshHeads();
    this.draw();
  }

  setCustomize(ing) {
    this.ing = ing;
    const ps = ing ? INGREDIENTS[ing].params : [];
    this.param = ps.includes(this.param) ? this.param : ps[0] || null;
    this.selPt = null;
    this.draw();
  }
  setParam(k) { this.param = k; this.selPt = null; this.draw(); }

  pushUndo() {
    if (!this.tr) return;
    this.undo.push(cloneTr(this.tr));
    if (this.undo.length > 60) this.undo.shift();
  }
  popUndo() {
    const prev = this.undo.pop();
    if (!prev || !this.tr) return false;
    for (const k of Object.keys(this.tr)) delete this.tr[k];
    Object.assign(this.tr, prev);
    this.selPt = null;
    this.changed();
    return true;
  }

  recalc() {
    if (!this.tr) return;
    this.timing = transitionTiming(this.A, this.B, this.tr);
    const { D, r, R } = this.timing;
    this.ra = rhoOf(this.A); // A's speed (1 unless its tempo was changed): song seconds per view second
    this.vB = { Ts: 0, p0: this.tr.bIn, r0: r, rho: rhoOf(this.B), D0: D, R };
    this.curves = resolveCurves(this.tr);
  }

  fit() {
    if (!this.tr) return;
    const D = this.timing.D;
    const pad = Math.max(2, 8 * this.timing.beat); // about 2 bars either side
    const w = Math.max(200, this.cssW || 800);
    this.view.pps = w / (D + 2 * pad);
    this.view.t0 = -pad;
    this.draw();
  }

  refreshHeads() {
    for (const side of ['a', 'b']) {
      const el = side === 'a' ? this.headA : this.headB;
      const T = this.track(side);
      if (!T) continue;
      el.querySelector('.tname').textContent = T.name;
      const warn = mixGridOk(T) ? '' : '<span class="warn" title="No clear beat grid: this song gets a short crossfade, not a beat-matched one">!</span>';
      el.querySelector('.tmeta').innerHTML = `${rhoOf(T) !== 1 ? `<span title="Its own tempo is ${T.bpm.toFixed(1)} BPM; the playlist plays it at ${(T.bpm * rhoOf(T)).toFixed(1)}">${T.bpm.toFixed(1)} → ${(T.bpm * rhoOf(T)).toFixed(1)}</span>` : T.bpm.toFixed(1)} BPM${warn} · ${camelotOf(T) || '—'}`;
      const inp = el.querySelector('.bpm');
      if (document.activeElement !== inp) inp.value = T.bpm.toFixed(2);
      const cue = side === 'a' ? this.tr.aOut : this.tr.bIn;
      const beat = 60 / T.bpm;
      const barN = Math.floor((cue - T.firstBeat) / (4 * beat) + 1e-6) + 1;
      const beatN = Math.floor((((cue - T.firstBeat) / beat) % 4 + 4) % 4 + 1e-6) + 1;
      el.querySelector('.cuepos').textContent = `${side === 'a' ? 'out' : 'in'} at ${fmt(cue)} · bar ${barN}.${beatN}`;
      this.drawMini(el.querySelector('.mini'), T, side);
    }
  }

  // ---------- coordinates ----------
  x(t) { return (t - this.view.t0) * this.view.pps; }
  tAt(x) { return this.view.t0 + x / this.view.pps; }
  laneTop(side) { return side === 'a' ? RULER : RULER + LANE + GAP; }
  posA(t) { return this.tr.aOut + this.ra * t; }
  posB(t) { return t < 0 ? this.tr.bIn + this.timing.r * t : posAt(this.vB, t); }
  tOfB(q) { return q < this.tr.bIn ? (q - this.tr.bIn) / this.timing.r : timeAtPos(this.vB, q); }
  vY(side, v) { const top = this.laneTop(side); return top + PAD + (1 - v) * (LANE - 2 * PAD); }
  yV(side, y) { const top = this.laneTop(side); return 1 - (y - top - PAD) / (LANE - 2 * PAD); }

  snap(T, p) {
    if (!mixGridOk(T)) return p;
    const beat = 60 / T.bpm;
    return T.firstBeat + Math.round((p - T.firstBeat) / beat) * beat;
  }

  // ---------- drawing ----------
  resize() {
    const dpr = window.devicePixelRatio || 1;
    const w = this.wrap.clientWidth;
    const h = RULER + LANE * 2 + GAP;
    const firstSize = !this.cssW;
    this.cssW = w; this.cssH = h;
    for (const c of [this.cv, this.ov]) {
      c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
      c.style.width = w + 'px'; c.style.height = h + 'px';
    }
    this.g.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.go.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (firstSize && this.tr) this.fit();
    if (this.tr) this.refreshHeads();
    this.draw();
  }

  draw() {
    const g = this.g;
    if (!this.cssW) return;
    const W = this.cssW, H = this.cssH;
    g.clearRect(0, 0, W, H);
    if (!this.tr) return;
    const { D } = this.timing;

    for (const side of ['a', 'b']) { g.fillStyle = '#16181c'; g.fillRect(0, this.laneTop(side), W, LANE); }

    const x0 = this.x(0), x1 = this.x(D);
    g.fillStyle = this.hover?.kind === 'win' || this.drag?.kind === 'win' ? 'rgba(255,214,120,0.12)' : 'rgba(255,214,120,0.06)';
    g.fillRect(x0, RULER, x1 - x0, H - RULER);

    this.cueHits = [];
    if (!this.curvesOnly) {   // on the decks the songs' waveforms are up there: this view is just the curves
      this.drawGrid('a');
      this.drawGrid('b');
      this.drawWave('a');
      this.drawWave('b');
      this.drawCues('a');
      this.drawCues('b');
      this.drawLoop();
    } else {
      g.fillStyle = 'rgba(255,255,255,0.45)'; g.font = '600 10px system-ui, sans-serif'; g.textBaseline = 'top'; g.textAlign = 'right';
      g.fillText('Song A (going out)', W - 8, this.laneTop('a') + 6); g.fillText('Song B (coming in)', W - 8, this.laneTop('b') + 6);
      g.textAlign = 'left';
    }
    this.drawRuler();
    if (this.drag?.kind === 'pan') this.drawBeatTicks();

    g.strokeStyle = 'rgba(255,214,120,0.75)';
    g.lineWidth = 1.5;
    g.beginPath(); g.moveTo(x0, RULER); g.lineTo(x0, H); g.moveTo(x1, RULER); g.lineTo(x1, H); g.stroke();
    const hy = RULER + LANE + GAP / 2;
    {
      g.fillStyle = this.hover?.kind === 'edge' || this.drag?.kind === 'edge' ? '#ffe08a' : '#ffd36e';
      roundRect(g, x1 - 5, hy - 16, 10, 32, 4); g.fill();
      g.fillStyle = this.hover?.kind === 'edgeL' || this.drag?.kind === 'edgeL' ? '#ffe08a' : '#ffd36e';
      roundRect(g, x0 - 5, hy - 16, 10, 32, 4); g.fill();
      g.fillStyle = '#5a4615';
      for (const hx of [x0, x1]) for (let i = -1; i <= 1; i++) g.fillRect(hx - 2.5, hy + i * 6 - 0.5, 5, 1);
    }
    g.fillStyle = '#ffd36e';
    g.font = '600 11px system-ui, sans-serif';
    g.textBaseline = 'middle';
    const label = this.timing.matched ? `${this.tr.bars} bar${this.tr.bars === 1 ? '' : 's'} · ${D.toFixed(1)} s` : `crossfade · ${D.toFixed(1)} s`;
    const lw = g.measureText(label).width;
    g.fillText(label, Math.min(Math.max(x0 + 10, 4), W - lw - 8), hy);

    this.drawCurves();
    this.drawOverlay();
  }

  drawRuler() {
    const g = this.g, W = this.cssW;
    g.fillStyle = '#101114';
    g.fillRect(0, 0, W, RULER);
    const barLen = this.timing.beat * 4;
    const tl = this.tAt(0), tr = this.tAt(W);
    let step = 1;
    while (barLen * step * this.view.pps < 46) step *= 2;
    g.font = '10px system-ui, sans-serif';
    g.textBaseline = 'middle';
    for (let k = Math.floor(tl / (barLen * step)); k * barLen * step <= tr; k++) {
      const t = k * barLen * step;
      const x = this.x(t);
      g.fillStyle = k === 0 ? '#ffd36e' : '#5f6670';
      g.fillRect(x, RULER - 8, 1, 8);
      const bars = k * step;
      g.fillText(k === 0 ? 'in' : (bars > 0 ? '+' : '') + bars, x + 3, 9);
    }
  }

  drawWave(side) {
    const g = this.g, W = this.cssW;
    const T = this.track(side);
    const pk = T.peaks;
    const len = pk.low.length;
    const top = this.laneTop(side), mid = top + LANE / 2, half = LANE / 2 - 4;
    const { D } = this.timing;
    const pos = side === 'a' ? t => this.posA(t) : t => this.posB(t);
    const loopOn = side === 'a' && this.loopInfo();
    const bands = [['low', BAND_COL.low, 1], ['mid', BAND_COL.mid, 0.8], ['high', BAND_COL.high, 0.6]];
    for (const [band, color, scale] of bands) {
      const arr = pk[band];
      for (let pass = 0; pass < 2; pass++) {
        const active = pass === 1;
        g.fillStyle = color;
        g.globalAlpha = active ? 1 : 0.22;
        for (let x = 0; x < W; x++) {
          const t0 = this.tAt(x), t1 = this.tAt(x + 1);
          const inLoop = loopOn && t0 >= 0 && t0 < D;
          const isActive = inLoop ? false : side === 'a' ? t0 < D : t1 > 0; // a looped region is drawn dimmed
          if (isActive !== active) continue;
          let p0 = pos(t0), p1 = pos(t1);
          if (inLoop) { p0 = this.loopPos(t0); p1 = p0 + (t1 - t0); }
          let i0 = Math.floor(p0 * PEAK_RATE), i1 = Math.max(i0 + 1, Math.ceil(p1 * PEAK_RATE));
          if (i1 <= 0 || i0 >= len) continue;
          i0 = Math.max(0, i0); i1 = Math.min(len, i1);
          let m = 0;
          for (let i = i0; i < i1; i++) if (arr[i] > m) m = arr[i];
          const hgt = (m / 255) * half * scale;
          if (hgt > 0.3) g.fillRect(x, mid - hgt, 1, hgt * 2);
        }
      }
    }
    g.globalAlpha = 1;
  }

  // View time at which a song position plays (inverse of posA / posB).
  viewT(side, p) {
    if (side === 'a') return (p - this.tr.aOut) / this.ra;
    return p < this.tr.bIn ? (p - this.tr.bIn) / this.timing.r : timeAtPos(this.vB, p);
  }

  // Cue points: a line at the start of each part of the song and a flag with its name.
  // Clicking a flag makes the mix end right there (A leaves as that part starts; for B, that
  // part starts just as A leaves).
  drawCues(side) {
    const T = this.track(side);
    if (!T?.bars) return;
    const g = this.g, W = this.cssW, top = this.laneTop(side);
    g.font = '600 10px system-ui, sans-serif';
    g.textBaseline = 'middle';
    for (const c of cuePoints(T)) {
      const x = this.x(this.viewT(side, c.time));
      if (x < -60 || x > W + 2) continue;
      const col = CUE_COLORS[c.label] || '#ccc';
      g.globalAlpha = 0.55;
      g.fillStyle = col;
      g.fillRect(x - 0.5, top, 1, LANE);
      g.globalAlpha = 1;
      const w = g.measureText(c.label).width + 10, y = top + 3;
      const hov = this.hover?.kind === 'cue' && this.hover.side === side && this.hover.time === c.time;
      roundRect(g, x, y, w, 14, 3);
      g.fillStyle = hov ? '#ffffff' : col; g.fill();
      g.fillStyle = '#111317';
      g.fillText(c.label, x + 5, y + 7.5);
      this.cueHits.push({ side, time: c.time, label: c.label, x0: x, x1: x + w, y0: y, y1: y + 14 });
    }
  }

  // Make the mix end at a cue point.
  mixAtCue(side, time) {
    const { D, r } = this.timing;
    this.pushUndo();
    this.setCue(side, side === 'a' ? time - D * this.ra : time - D * r);
  }

  loopInfo() {
    if (!this.timing.matched) return null;
    return INGREDIENTS.loop.styles[this.tr.styles.loop]?.loop || null;
  }
  // The loop plan, same as the engine's: [start, end, loopLength] in window seconds.
  loopPlan() {
    const lp = this.loopInfo();
    const beat = this.timing.beat, D = this.timing.D, minL = beat / 4;
    const plan = [];
    let a = 0, L = lp.beats * beat;
    while (a < D) {
      const last = !lp.halving || L <= minL + 1e-9;
      const span = last ? D - a : Math.max(L, (D - a) / 2);
      plan.push([a, Math.min(D, a + span), L]);
      a += span; L = Math.max(minL, L / 2);
    }
    return plan;
  }
  loopPos(t) {
    for (const [a, b, L] of this.loopPlan()) if (t < b) return this.tr.aOut + this.ra * ((t - a) % L);
    return this.tr.aOut;
  }
  drawLoop() {
    if (!this.loopInfo()) return;
    const g = this.g, top = this.laneTop('a');
    g.font = '600 11px system-ui, sans-serif';
    g.textBaseline = 'top';
    for (const [a, b, L] of this.loopPlan()) {
      for (let s = a; s < b - 1e-6; s += L) {
        const x = this.x(s);
        g.fillStyle = 'rgba(143,214,160,0.6)';
        g.fillRect(x, top, 1, LANE);
        if (s > 0 && L * this.view.pps > 18) g.fillText('↺', x + 3, top + LANE - 16);
      }
    }
  }

  drawGrid(side) {
    const g = this.g, W = this.cssW;
    const T = this.track(side);
    if (!mixGridOk(T)) return;
    const beat = 60 / T.bpm;
    const top = this.laneTop(side);
    const pos = side === 'a' ? t => this.posA(t) : t => this.posB(t);
    const toT = side === 'a' ? q => (q - this.tr.aOut) / this.ra : q => this.tOfB(q);
    const p0 = pos(this.tAt(0)), p1 = pos(this.tAt(W));
    const k0 = Math.ceil((p0 - T.firstBeat) / beat), k1 = Math.floor((p1 - T.firstBeat) / beat);
    if (k1 - k0 > W / 2) return;
    for (let k = k0; k <= k1; k++) {
      if (((k % 4) + 4) % 4 !== 0) continue;        // bars only; beats appear while dragging
      const x = Math.round(this.x(toT(T.firstBeat + k * beat))) + 0.5;
      g.fillStyle = 'rgba(170,176,188,0.28)';
      g.fillRect(x - 0.5, top, 1, LANE);
      g.fillStyle = GREEN;                          // downbeat marker
      g.beginPath();
      const y = side === 'a' ? top : top + LANE;
      const d = side === 'a' ? 6 : -6;
      g.moveTo(x - 4, y); g.lineTo(x + 4, y); g.lineTo(x, y + d); g.fill();
    }
  }

  drawBeatTicks() {
    const g = this.g, W = this.cssW;
    const y0 = RULER + LANE;
    for (const side of ['a', 'b']) {
      const T = this.track(side);
      if (!mixGridOk(T)) continue;
      const beat = 60 / T.bpm;
      const pos = side === 'a' ? t => this.posA(t) : t => this.posB(t);
      const toT = side === 'a' ? q => (q - this.tr.aOut) / this.ra : q => this.tOfB(q);
      const k0 = Math.ceil((pos(this.tAt(0)) - T.firstBeat) / beat), k1 = Math.floor((pos(this.tAt(W)) - T.firstBeat) / beat);
      if (k1 - k0 > W / 3) continue;
      g.fillStyle = side === 'a' ? 'rgba(255,170,130,0.9)' : 'rgba(130,210,255,0.9)';
      for (let k = k0; k <= k1; k++) {
        const x = Math.round(this.x(toT(T.firstBeat + k * beat)));
        g.fillRect(x, side === 'a' ? y0 : y0 + GAP / 2, 1, GAP / 2);
      }
    }
  }

  // Every non-neutral curve, coloured by ingredient. The one being edited is bold, with points.
  drawCurves() {
    const g = this.g, W = this.cssW;
    const { D } = this.timing;
    const X = t => this.x(t * D);
    for (const side of ['a', 'b']) {
      for (const [key, P] of Object.entries(PARAMS)) {
        if (!P.decks.includes(side)) continue;
        const pts = this.curves[key][side];
        const editing = this.ing && this.param === key;
        const neutral = pts.every(p => Math.abs(p.v - P.neutral) < 1e-6);
        if (neutral && !editing) continue;
        g.save();
        g.strokeStyle = P.color;
        g.lineWidth = editing ? 2.4 : 1.6;
        g.globalAlpha = editing ? 1 : this.ing ? 0.3 : 0.85;
        if (key === 'mid' || key === 'hp') g.setLineDash([6, 3]);
        if (key === 'high' || key === 'dry') g.setLineDash([2, 3]);
        g.beginPath();
        const n = Math.max(32, Math.ceil((X(1) - X(0)) / 2));
        for (let i = 0; i <= n; i++) {
          const t = i / n, x = X(t), y = this.vY(side, evalCurve(pts, t));
          i ? g.lineTo(x, y) : g.moveTo(x, y);
        }
        g.stroke();
        if (editing) {
          g.setLineDash([4, 5]); g.globalAlpha = 0.45; g.lineWidth = 1.2;
          g.beginPath();
          if (side === 'a') { g.moveTo(0, this.vY(side, pts[0].v)); g.lineTo(X(0), this.vY(side, pts[0].v)); }
          else { g.moveTo(X(1), this.vY(side, pts[pts.length - 1].v)); g.lineTo(W, this.vY(side, pts[pts.length - 1].v)); }
          g.stroke();
          g.setLineDash([]); g.globalAlpha = 1;
          pts.forEach((p, i) => {
            const hot = (this.hover?.kind === 'pt' && this.hover.side === side && this.hover.i === i) ||
              (this.drag?.kind === 'pt' && this.drag.side === side && this.drag.i === i);
            const sel = this.selPt && this.selPt.side === side && this.selPt.i === i && this.selPt.key === key;
            g.beginPath();
            g.arc(X(p.t), this.vY(side, p.v), hot || sel ? 6.5 : 4.5, 0, Math.PI * 2);
            g.fillStyle = hot || sel ? '#fff' : P.color;
            g.fill();
            g.strokeStyle = '#0d0e10'; g.lineWidth = 1.5; g.stroke();
          });
          if (this.drag?.kind === 'pt' && this.drag.side === side) {
            const p = pts[this.drag.i];
            g.font = '600 10px system-ui, sans-serif'; g.fillStyle = '#fff'; g.textBaseline = 'top';
            g.fillText(valueLabel(key, p.v), X(p.t) + 9, this.vY(side, p.v) - 16);
          }
        }
        g.restore();
      }
      if (this.ing && this.param) {
        g.font = '600 10px system-ui, sans-serif';
        g.fillStyle = 'rgba(255,255,255,0.5)';
        g.textBaseline = 'top';
        const P = PARAMS[this.param];
        g.fillText(P.decks.includes(side) ? `EDITING ${P.label.toUpperCase()}` : `${P.label.toUpperCase()} IS A-ONLY`, 8, this.laneTop(side) + 6);
      }
    }
  }

  drawMini(cv, T, side) {
    const dpr = window.devicePixelRatio || 1;
    const w = cv.clientWidth || 200, h = cv.clientHeight || 26;
    cv.width = w * dpr; cv.height = h * dpr;
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    const pk = T.peaks, len = pk.low.length;
    g.globalAlpha = 0.75;
    for (const [band, scale] of [['low', 1], ['mid', 0.8], ['high', 0.6]]) {
      const arr = pk[band];
      g.fillStyle = BAND_COL[band];
      for (let x = 0; x < w; x++) {
        const i0 = Math.floor(x / w * len), i1 = Math.max(i0 + 1, Math.floor((x + 1) / w * len));
        let m = 0;
        for (let i = i0; i < i1; i++) if (arr[i] > m) m = arr[i];
        const hh = m / 255 * (h / 2 - 1) * scale;
        if (hh > 0.3) g.fillRect(x, h / 2 - hh, 1, hh * 2);
      }
    }
    g.globalAlpha = 1;
    if (T.bars) for (const c of cuePoints(T)) {
      g.fillStyle = CUE_COLORS[c.label] || '#ccc';
      g.fillRect(c.time / T.duration * w - 0.5, 0, 1.5, h);
    }
    if (!this.tr || !this.timing) return;
    const { D } = this.timing;
    const s = side === 'a' ? this.tr.aOut : this.tr.bIn;
    const e = side === 'a' ? this.tr.aOut + D * this.ra : this.posB(D);
    g.fillStyle = 'rgba(255,214,120,0.35)';
    g.fillRect(s / T.duration * w, 0, Math.max(2, (e - s) / T.duration * w), h);
    g.fillStyle = '#ffd36e';
    g.fillRect(s / T.duration * w, 0, 1.5, h);
  }

  setPlayhead(t) {
    if (t === this.playhead) return;
    this.playhead = t;
    this.drawOverlay();
  }

  drawOverlay() {
    const g = this.go;
    if (!this.cssW) return;
    g.clearRect(0, 0, this.cssW, this.cssH);
    if (this.playhead == null || !this.tr) return;
    const x = this.x(this.playhead);
    if (x < 0 || x > this.cssW) return;
    g.fillStyle = '#ffffff';
    g.fillRect(x - 0.75, 0, 1.5, this.cssH);
    g.beginPath(); g.moveTo(x - 5, 0); g.lineTo(x + 5, 0); g.lineTo(x, 7); g.fill();
  }

  // ---------- interaction ----------
  local(e) {
    const r = this.cv.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  sideAt(y) {
    if (y >= RULER && y < RULER + LANE) return 'a';
    if (y >= RULER + LANE + GAP && y < RULER + 2 * LANE + GAP) return 'b';
    return null;
  }

  editPts(side) {
    if (!this.ing || !this.param || !PARAMS[this.param].decks.includes(side)) return null;
    return this.curves[this.param][side];
  }

  hit(x, y) {
    if (!this.tr) return null;
    const { D } = this.timing;
    for (const side of ['a', 'b']) {
      const pts = this.editPts(side);
      if (!pts) continue;
      for (let i = pts.length - 1; i >= 0; i--) {
        const px = this.x(pts[i].t * D), py = this.vY(side, pts[i].v);
        if (Math.hypot(px - x, py - y) < 9) return { kind: 'pt', side, i };
      }
    }
    // Cue flags come after curve points, so a point under a flag can still be dragged.
    for (const c of this.cueHits || []) if (x >= c.x0 && x <= c.x1 && y >= c.y0 && y <= c.y1) return { kind: 'cue', side: c.side, time: c.time, label: c.label };
    if (y > RULER && Math.abs(x - this.x(D)) < 7) return { kind: 'edge' };
    if (y > RULER && Math.abs(x - this.x(0)) < 7) return { kind: 'edgeL' };
    if (y < RULER) return { kind: 'ruler' };
    const side = this.sideAt(y);
    // Inside the yellow window: move the window over that song. Outside: drag the song itself.
    if (side && x > this.x(0) && x < this.x(D)) return { kind: 'win', side };
    if (side) return { kind: 'pan', side };
    return null;
  }

  // Make the edited curve an override the user owns, then return it.
  ownPts(side) {
    const key = this.param;
    if (!this.tr.curves?.[key]?.[side]) setCurve(this.tr, key, side, this.curves[key][side].map(p => ({ ...p })));
    this.tr.auto = false;
    this.curves = resolveCurves(this.tr);
    return this.tr.curves[key][side];
  }

  down(e) {
    if (e.button !== 0) return;
    const { x, y } = this.local(e);
    const h = this.hit(x, y);
    if (!h) return;
    this.cv.setPointerCapture(e.pointerId);
    if (h.kind === 'ruler') { this.onSeek(this.tAt(x)); return; }
    if (h.kind === 'cue') { this.mixAtCue(h.side, h.time); return; }
    this.pushUndo();
    if (h.kind === 'pt') this.selPt = { key: this.param, side: h.side, i: h.i };
    this.drag = { ...h, x0: x, y0: y, aOut0: this.tr.aOut, bIn0: this.tr.bIn, t00: this.view.t0, D0: this.timing.D, moved: false };
    this.root.dispatchEvent(new CustomEvent('selpoint'));
    this.draw();
  }

  move(e) {
    const { x, y } = this.local(e);
    if (!this.drag) {
      const h = this.hit(x, y);
      const key = h ? h.kind + (h.side || '') + (h.i ?? '') + (h.time ?? '') : '';
      if (key !== this._hk) {
        this._hk = key; this.hover = h; this.draw();
        this.cv.title = h?.kind === 'cue' ? (h.side === 'a' ? `Mix out here: song A leaves as its ${h.label.toLowerCase()} starts` : `Mix in here: song B's ${h.label.toLowerCase()} starts as A leaves`) : '';
      }
      this.cv.style.cursor = !h ? 'default' : h.kind === 'pt' ? 'grab' : h.kind === 'edge' || h.kind === 'edgeL' ? 'ew-resize' : h.kind === 'win' ? 'move' : h.kind === 'ruler' || h.kind === 'cue' ? 'pointer' : 'grab';
      return;
    }
    const d = this.drag;
    const dx = x - d.x0;
    d.moved = d.moved || Math.abs(dx) > 2 || Math.abs(y - d.y0) > 2;
    const free = e.altKey;
    const { D } = this.timing;
    if (d.kind === 'pan') {
      this.cv.style.cursor = 'grabbing';
      const side = d.side;
      const T = this.track(side);
      let p = side === 'a' ? d.aOut0 - dx / this.view.pps * this.ra : d.bIn0 - dx / this.view.pps * this.timing.r;
      if (!free) p = this.snap(T, p);
      const [lo, hi] = this.bounds(side);
      p = Math.max(lo, Math.min(hi, p));
      if (side === 'a') this.tr.aOut = p; else this.tr.bIn = p;
      this.tr.auto = false;
      this.recalc(); this.refreshHeads(); this.draw();
    } else if (d.kind === 'win') {
      // The window follows the pointer; the song under it stays where it is on screen.
      this.cv.style.cursor = 'move';
      const side = d.side, T = this.track(side), r = this.timing.r;
      let p = side === 'a' ? d.aOut0 + dx / this.view.pps * this.ra : d.bIn0 + dx / this.view.pps * r;
      if (!free) p = this.snap(T, p);
      const [lo, hi] = this.bounds(side);
      p = Math.max(lo, Math.min(hi, p));
      if (side === 'a') this.tr.aOut = p; else this.tr.bIn = p;
      this.view.t0 = d.t00 - (side === 'a' ? (p - d.aOut0) / this.ra : (p - d.bIn0) / r);
      this.tr.auto = false;
      this.recalc(); this.refreshHeads(); this.draw();
    } else if ((d.kind === 'edge' || d.kind === 'edgeL') && !this.timing.matched) {
      // No beat grid: the length is in seconds (half-second steps, 1 to 30 s).
      const raw = d.kind === 'edge' ? this.tAt(x) : d.D0 - (d.t00 + x / this.view.pps); // measured in the view as it was when the drag began
      let secs = Math.max(1, Math.min(MAX_FADE, Math.round(raw * 2) / 2));
      const [lo] = this.bounds('a');
      if (d.kind === 'edge') secs = Math.min(secs, (this.A.duration - 0.05 - this.tr.aOut) / this.ra);
      else secs = Math.min(secs, (d.aOut0 - lo) / this.ra + d.D0);
      if (secs >= 1 && Math.abs(secs - this.timing.D) > 1e-6) {
        this.tr.seconds = secs; this.tr.auto = false;
        if (d.kind === 'edgeL') { this.tr.aOut = d.aOut0 + (d.D0 - secs) * this.ra; this.view.t0 = d.t00 - (this.tr.aOut - d.aOut0) / this.ra; }
        this.recalc(); this.refreshHeads(); this.draw();
        this.root.dispatchEvent(new CustomEvent('lengthchange'));
      }
    } else if (d.kind === 'edgeL') {
      // Left edge: change the length, keeping where A stops (the window's end) in place.
      const beats = (d.D0 - (d.t00 + x / this.view.pps)) / this.timing.beat;
      const bars = BAR_OPTIONS.reduce((b, n) => (Math.abs(n * 4 - beats) < Math.abs(b * 4 - beats) ? n : b), BAR_OPTIONS[0]);
      if (bars !== this.tr.bars) {
        const prev = { bars: this.tr.bars, aOut: this.tr.aOut };
        this.tr.bars = bars;
        this.recalc();
        const aOut = d.aOut0 + (d.D0 - this.timing.D) * this.ra;
        const [lo, hi] = this.bounds('a');
        if (aOut < lo || aOut > hi) { Object.assign(this.tr, prev); this.recalc(); return; } // no room before A's start
        this.tr.aOut = aOut; this.tr.auto = false;
        this.view.t0 = d.t00 - (aOut - d.aOut0) / this.ra;
        this.recalc(); this.refreshHeads(); this.draw();
        this.root.dispatchEvent(new CustomEvent('lengthchange'));
      }
    } else if (d.kind === 'edge') {
      const beats = this.tAt(x) / this.timing.beat;
      const bars = BAR_OPTIONS.reduce((b, n) => (Math.abs(n * 4 - beats) < Math.abs(b * 4 - beats) ? n : b), BAR_OPTIONS[0]);
      if (bars !== this.tr.bars) {
        this.tr.bars = bars; this.tr.auto = false;
        this.recalc(); this.refreshHeads(); this.draw();
        this.root.dispatchEvent(new CustomEvent('lengthchange'));
      }
    } else if (d.kind === 'pt') {
      if (!d.owned) { this.ownPts(d.side); d.owned = true; }
      const pts = this.tr.curves[this.param][d.side];
      const p = pts[d.i];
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

  // Snap a window position to beats and the midpoint.
  snapT(t) {
    const { D, beat, matched } = this.timing;
    const cands = [0.5];
    if (matched) { const nb = Math.round(D / beat); for (let k = 0; k <= nb; k++) cands.push(k / nb); }
    const tol = 6 / (D * this.view.pps);
    let best = t, bd = tol;
    for (const c of cands) if (Math.abs(c - t) < bd) { bd = Math.abs(c - t); best = c; }
    return best;
  }

  up() {
    if (!this.drag) return;
    const d = this.drag;
    this.drag = null;
    this.cv.style.cursor = 'default';
    if (d.moved) this.changed(); // commit on release, so points never snap back
    else { this.undo.pop(); this.draw(); }
  }

  dbl(e) {
    const { x, y } = this.local(e);
    const h = this.hit(x, y);
    if (h?.kind === 'pt') return this.removePoint(h);
    const side = this.sideAt(y);
    if (!side || !this.editPts(side)) return;
    let t = this.tAt(x) / this.timing.D;
    if (t <= 0 || t >= 1) return;
    if (!e.altKey) t = this.snapT(t);
    this.pushUndo();
    const pts = this.ownPts(side);
    const v = Math.max(0, Math.min(1, this.yV(side, y)));
    const i = pts.findIndex(p => p.t > t);
    pts.splice(i, 0, { t, v, ...(pts[i - 1]?.seg ? { seg: pts[i - 1].seg } : {}) });
    this.selPt = { key: this.param, side, i };
    this.changed();
  }

  ctxmenu(e) {
    const { x, y } = this.local(e);
    const h = this.hit(x, y);
    if (h?.kind === 'pt') { e.preventDefault(); this.removePoint(h); }
  }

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
    const s = this.selPt;
    if (!s) return;
    const pts = this.editPts(s.side);
    if (!pts || s.i >= pts.length - 1) return;
    this.pushUndo();
    const p = this.ownPts(s.side)[s.i];
    if (p.seg && p.seg !== 'linear') delete p.seg; else p.seg = 'eased';
    this.changed();
  }
  selSeg() {
    const s = this.selPt;
    if (!s) return null;
    const pts = this.editPts(s.side);
    if (!pts || s.i >= pts.length - 1) return null;
    return pts[s.i].seg && SEGS[pts[s.i].seg] && pts[s.i].seg !== 'linear' ? 'eased' : 'straight';
  }

  wheel(e) {
    e.preventDefault();
    const { x } = this.local(e);
    if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey) {
      this.view.t0 += (e.deltaX || e.deltaY) / this.view.pps;
    } else {
      const t = this.tAt(x);
      const f = Math.exp(-e.deltaY * 0.0018);
      this.view.pps = Math.max(2, Math.min(2000, this.view.pps * f));
      this.view.t0 = t - x / this.view.pps;
    }
    this.draw();
  }

  zoom(f) {
    const cx = this.cssW / 2, t = this.tAt(cx);
    this.view.pps = Math.max(2, Math.min(2000, this.view.pps * f));
    this.view.t0 = t - cx / this.view.pps;
    this.draw();
  }
}

function valueLabel(key, v) {
  if (key === 'lp') return v >= 0.999 ? 'open' : `low-pass ${Math.round(MAP.lp(v))} Hz`;
  if (key === 'hp') return v <= 0.001 ? 'open' : `high-pass ${Math.round(MAP.hp(v))} Hz`;
  if (v <= 0.001) return key === 'vol' || key === 'fx' || key === 'noise' ? 'off' : 'kill';
  return `${Math.round(v * 100)}% (${(20 * Math.log10(v)).toFixed(1)} dB)`;
}

function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}
