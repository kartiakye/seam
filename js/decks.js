// Live decks: two scrolling waveforms with a fixed playhead in the middle, like DJ software.
// Songs alternate between Deck 1 and Deck 2 down the playlist. Each waveform is coloured by
// frequency (bass red, mids green, highs blue, blended per column, brightest at the centre line),
// or, once a song has AI stems, by stem. Beat and bar lines from each song's grid scroll with it,
// so you can see two beat-matched songs lock together through a transition. The mix window,
// any live loop and a bar.beat counter are drawn on top.
//
// The decks are also where you mix: with a transition open they show its two songs lined up at
// the cursor. Drag a deck's yellow window to move where A leaves or where B comes in (snapped to
// the beat), drag the window's right edge to make it longer or shorter, drag elsewhere to scrub,
// and tap to play from that spot. The bar above the decks picks the transition, its length and
// style, previews it, and saves.
//
// Above them, a small overview shows both whole songs: tap anywhere to play from there, drag to
// scrub. Below the mix bar sit the transition's moves (volume, EQ, filter, effects, loop, stems):
// pick a style for each, or Customize to draw its curves over the window.
//
// Each deck also has: SYNC (match this song's tempo to the other deck's, key kept), tempo nudge,
// live loops, and four stem pads (tap to mute, drag across to set a level; Acapella and
// Instrumental shortcuts). Stem levels can be set on the next song before it comes in.
import { PEAK_RATE } from './analysis.js';
import { posAt, rateAt } from './timeline.js';

const BAND_RGB = { low: [255, 58, 72], mid: [70, 255, 120], high: [80, 150, 255] };
const STEM_RGB = { bass: [255, 64, 84], drums: [255, 214, 92], vocals: [86, 255, 150], other: [96, 156, 255] };
export const LOOP_SIZES = [1, 2, 4, 8, 16];
const PADS = [['drums', 'Drums'], ['bass', 'Bass'], ['vocals', 'Vocals'], ['other', 'Other']];
const ZOOMS = [6, 10, 16, 24, 40, 64];   // seconds of mix shown across a deck

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mmss = s => { s = Math.max(0, s); return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`; };

// Mix time at which voice v plays song position p (clamped to the part of the song the mix plays).
export function songToMix(v, p) {
  let lo = v.Ts, hi = v.end - 0.02;
  if (p <= posAt(v, lo)) return lo;
  if (p >= posAt(v, hi)) return hi;
  for (let k = 0; k < 40; k++) { const m = (lo + hi) / 2; if (posAt(v, m) < p) lo = m; else hi = m; }
  return (lo + hi) / 2;
}

export class Decks {
  // hooks: { onLoop(v, beats), onExit(), getStemPeaks(id) -> Promise<peaks|null>, keyOf(T), looping() }
  constructor(root, hooks) {
    this.root = root;
    this.hooks = hooks;
    this.zoom = 1;
    this.view = 'colour';
    this.stemPeaks = new Map();   // id -> peaks | 'loading' | null
    this.decks = [0, 1].map(i => this.buildDeck(i));
    const bar = document.createElement('div');
    bar.className = 'dbar';
    bar.innerHTML = `<span class="muted">Decks</span>
      <span class="seg" role="group" aria-label="Waveform colours"><button data-view="colour" class="on" title="Colour by frequency: bass red, mids green, highs blue">Frequency</button><button data-view="stems" title="Colour by stem once a song has AI stems: drums yellow, bass red, vocals green, other blue">Stems</button></span>
      <span class="spacer"></span>
      <label class="switch autosync" title="Every next song follows the tempo of the song playing now (half or double time where closer). Key unchanged."><input type="checkbox" data-autosync><span></span>Auto sync</label>
      <button data-zoom="-1" title="Zoom out" aria-label="Zoom out">−</button><button data-zoom="1" title="Zoom in" aria-label="Zoom in">+</button>`;
    root.appendChild(bar);
    this.bar = bar;
    const mix = document.createElement('div');
    mix.className = 'dmix';
    root.insertBefore(mix, root.firstChild);
    this.mix = mix;
    // transition tools (volume, EQ, filter, effect, loop and stem moves, and their curves) sit
    // under the mix bar; app.js moves the editor's controls in here
    const tools = document.createElement('div');
    tools.className = 'dtools';
    tools.hidden = true;
    mix.after(tools);
    this.tools = tools;
    // overview: both whole songs, small, at the very top, to jump anywhere fast
    const over = document.createElement('div');
    over.className = 'dover';
    over.innerHTML = [0, 1].map(i => `<div class="orow o${i + 1}"><span class="onum">${i + 1}</span><canvas></canvas><span class="otime"></span></div>`).join('');
    root.insertBefore(over, root.firstChild);
    // minimise: just the overview and the transition's name and Preview, so the playlist has room
    const mini = document.createElement('button');
    mini.className = 'dmini';
    over.prepend(mini);
    const setMini = on => {
      root.classList.toggle('mini', on);
      mini.textContent = on ? '▾ Show decks' : '▴ Minimise';
      mini.title = on ? 'Show the decks, transition moves and stem pads' : 'Shrink the decks to the overview so the playlist has room';
      try { localStorage.setItem('seam.decksMini', on ? '1' : ''); } catch (e) { /* private mode */ }
      for (const d of this.decks || []) d.dirtySize = true;
    };
    let startMini = false;
    try {
      const saved = localStorage.getItem('seam.decksMini');
      // phones start minimised so the playlist is on screen; after that, your choice is kept
      startMini = saved == null ? window.matchMedia('(max-width: 760px)').matches : saved === '1';
    } catch (e) { /* private mode */ }
    mini.addEventListener('click', () => setMini(!root.classList.contains('mini')));
    this.setMini = setMini;
    queueMicrotask(() => setMini(startMini));
    this.over = [...over.querySelectorAll('.orow')].map(el => ({ el, cv: el.querySelector('canvas'), time: el.querySelector('.otime'), img: null, key: '' }));
    mix.addEventListener('click', e => {
      const b = e.target.closest('[data-m]');
      if (b && !b.disabled) this.hooks.mixAction(b.dataset.m, b.dataset.v);
    });
    mix.addEventListener('change', e => { if (e.target.dataset.m) this.hooks.mixAction(e.target.dataset.m, e.target.value); });
    bar.querySelector('[data-autosync]').addEventListener('change', e => this.hooks.autoSync(e.target.checked, this.current));
    bar.addEventListener('click', e => {
      const v = e.target.closest('[data-view]')?.dataset.view;
      if (v) { this.view = v; for (const b of bar.querySelectorAll('[data-view]')) b.classList.toggle('on', b.dataset.view === v); }
      const z = e.target.closest('[data-zoom]')?.dataset.zoom;
      if (z) this.zoom = Math.max(0, Math.min(ZOOMS.length - 1, this.zoom - Number(z)));
    });
    this.ro = new ResizeObserver(() => { for (const d of this.decks) d.dirtySize = true; for (const o of this.over) o.key = ''; });
    for (const d of this.decks) this.ro.observe(d.cv);
    for (const o of this.over) this.ro.observe(o.cv);
    this.over.forEach((o, i) => this.wireOverview(o, this.decks[i]));
  }

  buildDeck(i) {
    const el = document.createElement('div');
    el.className = `deck d${i + 1}`;
    el.innerHTML = `<div class="dhead"><span class="dnum">${i + 1}</span><span class="dtitle"></span><span class="dbeats" aria-hidden="true"><i></i><i></i><i></i><i></i></span><span class="dinfo"></span></div>
      <div class="dwave"><canvas></canvas></div>
      <div class="dctl">
        <button data-sync class="sync" title="Match this song's tempo to the other deck (half or double time where closer). Key unchanged.">SYNC</button>
        <span class="nudge"><button data-nudge="-0.5" title="Slow this song down 0.5 BPM" aria-label="Slower">−</button><button data-nudge="0.5" title="Speed this song up 0.5 BPM" aria-label="Faster">+</button></span>
        <span class="sep"></span>
        <span class="muted">Loop</span>${LOOP_SIZES.map(b => `<button data-loop="${b}" title="Loop ${b} beat${b > 1 ? 's' : ''} from the next beat">${b}</button>`).join('')}<button data-exit title="Leave the loop at the end of this pass and carry on" hidden>Exit loop</button><span class="dmsg muted"></span>
      </div>
      <div class="dstems">
        ${PADS.map(([k, l]) => `<button class="pad p-${k}" data-pad="${k}" title="${l}: tap to mute or unmute, drag across to set its level"><span class="lvl"></span><b>${l}</b><i></i></button>`).join('')}
        <span class="quick"><button data-q="acapella" title="Vocals only">Acapella</button><button data-q="instr" title="Everything but the vocals">Instr.</button><button data-q="all" title="All stems back up">All</button></span>
        <span class="sq muted"></span>
      </div>`;
    this.root.appendChild(el);
    const d = { i, el, cv: el.querySelector('canvas'), title: el.querySelector('.dtitle'), info: el.querySelector('.dinfo'), beats: [...el.querySelectorAll('.dbeats i')], ctl: el.querySelector('.dctl'), msg: el.querySelector('.dmsg'), stems: el.querySelector('.dstems'), sq: el.querySelector('.sq'), v: null, dirtySize: true, img: null, other: null };
    this.wirePads(d);
    this.wireWave(d);
    d.ctl.addEventListener('click', async e => {
      if (e.target.closest('[data-sync]') && d.v && d.other) { this.hooks.sync(d.v, d.other); return; }
      const nz = e.target.closest('[data-nudge]');
      if (nz && d.v) { this.hooks.nudge(d.v, Number(nz.dataset.nudge)); return; }
      const b = e.target.closest('[data-loop]');
      if (b && d.v) { const r = await this.hooks.onLoop(d.v, Number(b.dataset.loop)); d.msg.textContent = r?.ok ? '' : (r?.why || ''); }
      if (e.target.closest('[data-exit]')) this.hooks.onExit();
    });
    return d;
  }

  // Waveform: drag a window to move it, its right edge to resize it, elsewhere to scrub; tap to play.
  wireWave(d) {
    const cv = d.cv;
    let g = null;
    const devX = e => { const r = cv.getBoundingClientRect(); return (e.clientX - r.left) * (d.dpr || 1); };
    const hitAt = x => {
      if (!this.hooks.editing() || !d.bands) return null;
      const grip = 12 * (d.dpr || 1);
      for (const b of d.bands) if (Math.abs(x - b.xb) <= grip) return { ...b, kind: 'resize' };
      for (const b of d.bands) if (x > b.xa && x < b.xb) return { ...b, kind: 'move' };
      return null;
    };
    cv.addEventListener('pointermove', e => {
      if (!g) { const h = hitAt(devX(e)); cv.style.cursor = h ? (h.kind === 'resize' ? 'ew-resize' : 'grab') : 'pointer'; return; }
      const dx = devX(e) - g.x0;
      if (!g.moved && Math.abs(dx) < 4 * (d.dpr || 1)) return;
      if (!g.moved) { g.moved = true; if (g.hit) this.hooks.dragStart(g.hit.side); }
      const V = g.view;
      if (g.hit?.kind === 'move') this.hooks.dragCue(g.hit.side, g.hit.cue + dx * V.spp);
      else if (g.hit?.kind === 'resize') this.hooks.dragLen(g.hit.side, Math.max(0.05, (g.hit.xb - g.hit.xa + dx) / (g.hit.xb - g.hit.xa)));
      else this.hooks.scrub(V.now - dx * V.spp / V.rate);
    });
    cv.addEventListener('pointerdown', e => {
      if (!d.v || !d.view) return;
      cv.setPointerCapture?.(e.pointerId);
      const x = devX(e);
      g = { x0: x, hit: hitAt(x), view: { ...d.view }, moved: false };
      if (g.hit?.kind === 'move') cv.style.cursor = 'grabbing';
    });
    const end = e => {
      if (!g) return;
      const G = g; g = null;
      if (G.moved) { this.hooks.dragEnd(!!G.hit); return; }
      const V = G.view;
      this.hooks.tapAt(V.now + (G.x0 - V.W / 2) * V.spp / V.rate);
    };
    cv.addEventListener('pointerup', end);
    cv.addEventListener('pointercancel', () => { g = null; });
  }

  // Overview: tap a spot to play from there; drag to scrub. Times outside the part of the song
  // the mix reaches are clamped to where it comes in or goes out.
  wireOverview(o, d) {
    let g = null;
    const timeAt = e => {
      const v = d.v, r = o.cv.getBoundingClientRect();
      if (!v || !r.width) return null;
      const p = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * v.track.duration;
      return songToMix(v, p);
    };
    o.cv.addEventListener('pointerdown', e => {
      if (!d.v) return;
      o.cv.setPointerCapture?.(e.pointerId);
      g = { x: e.clientX, moved: false };
    });
    o.cv.addEventListener('pointermove', e => {
      if (!g) return;
      if (!g.moved && Math.abs(e.clientX - g.x) < 4) return;
      g.moved = true;
      const t = timeAt(e);
      if (t != null) this.hooks.scrub(t);
    });
    o.cv.addEventListener('pointerup', e => {
      if (!g) return;
      const G = g; g = null;
      if (G.moved) { this.hooks.dragEnd(false); return; }
      const t = timeAt(e);
      if (t != null) this.hooks.tapAt(t);
    });
    o.cv.addEventListener('pointercancel', () => { g = null; });
    o.cv.addEventListener('mousemove', e => {
      const v = d.v, r = o.cv.getBoundingClientRect();
      if (!v || !r.width) return;
      const t = (e.clientX - r.left) / r.width * v.track.duration;
      const x = this.hooks.songMap?.(v.track)?.sections?.find(s => t >= s.start && t < s.end);
      o.cv.title = x ? `${x.name}: ${mmss(x.start)}–${mmss(x.end)} (bars ${x.startBar + 1}–${x.endBar})` : '';
    });
  }

  drawOverview(o, d, now) {
    const v = d.v;
    o.el.classList.toggle('idle', !v);
    const r = o.cv.getBoundingClientRect(), dpr = Math.min(2, window.devicePixelRatio || 1);
    const W = Math.max(50, Math.round(r.width * dpr)), H = Math.max(16, Math.round(r.height * dpr));
    if (o.cv.width !== W || o.cv.height !== H) { o.cv.width = W; o.cv.height = H; o.key = ''; }
    const g = o.cv.getContext('2d');
    if (!v) { g.clearRect(0, 0, W, H); if (o.time.textContent) o.time.textContent = ''; return; }
    const T = v.track, dur = T.duration;
    const key = `${T.id}|${W}|${H}`;
    if (o.key !== key) {       // the whole song's waveform, coloured by frequency, drawn once
      o.key = key;
      o.img = document.createElement('canvas'); o.img.width = W; o.img.height = H;
      const c = o.img.getContext('2d'), pk = T.peaks, n = pk.low.length, mid = H / 2;
      for (let x = 0; x < W; x++) {
        const i0 = Math.floor(x / W * n), i1 = Math.max(i0 + 1, Math.floor((x + 1) / W * n));
        let l = 0, m = 0, h = 0;
        for (let i = i0; i < i1 && i < n; i++) { if (pk.low[i] > l) l = pk.low[i]; if (pk.mid[i] > m) m = pk.mid[i]; if (pk.high[i] > h) h = pk.high[i]; }
        l /= 255; m /= 255; h /= 255;
        const amp = Math.max(l, m * 0.95, h * 0.85);
        if (amp < 0.01) continue;
        const wl = l * l, wm = m * m, wh = h * h, ws = wl + wm + wh || 1;
        const col = k => Math.round((BAND_RGB.low[k] * wl + BAND_RGB.mid[k] * wm + BAND_RGB.high[k] * wh) / ws * (0.6 + 0.4 * amp));
        c.fillStyle = `rgb(${col(0)},${col(1)},${col(2)})`;
        const hh = Math.max(1, amp * (mid - 1));
        c.fillRect(x, mid - hh, 1, hh * 2);
      }
    }
    g.clearRect(0, 0, W, H);
    g.drawImage(o.img, 0, 0);
    const X = p => p / dur * W;
    // the parts of the song the mix never plays are dimmed
    const pa = posAt(v, v.Ts), pb = posAt(v, v.end);
    g.fillStyle = 'rgba(12, 13, 16, 0.72)';
    if (pa > 0.05) g.fillRect(0, 0, X(pa), H);
    if (pb < dur - 0.05) g.fillRect(X(pb), 0, W - X(pb), H);
    for (const seg of [v.in, v.out]) {
      if (!seg) continue;
      const xa = X(posAt(v, seg.start)), xb = X(posAt(v, seg.start + seg.dur));
      g.fillStyle = 'rgba(255, 211, 110, 0.25)'; g.fillRect(xa, 0, Math.max(2, xb - xa), H);
      g.fillStyle = '#ffd36e'; g.fillRect(xa, 0, dpr, H); g.fillRect(xb - dpr, 0, dpr, H);
    }
    // the song map: a coloured band per part along the bottom, a line and a name at each part's
    // start, a tick at the end of the intro and of each chorus
    const map = this.hooks.songMap?.(T);
    if (map?.sections?.length) {
      const bh = Math.max(3, Math.round(4 * dpr));
      g.font = `700 ${Math.max(9, Math.round(H * 0.34))}px system-ui, sans-serif`;
      g.textBaseline = 'top';
      map.sections.forEach((x, i) => {
        const xa = X(x.start), xb = X(x.end);
        g.fillStyle = x.color; g.globalAlpha = 0.9;
        g.fillRect(xa, H - bh, Math.max(1, xb - xa - dpr), bh);
        g.globalAlpha = 1;
        g.fillRect(Math.round(xa), 0, Math.max(1, dpr), H);
        // the name, if it fits before the next part
        const label = x.name, tw = g.measureText(label).width;
        if (xb - xa > tw + 6 * dpr) {
          g.fillStyle = 'rgba(11,12,16,0.65)'; g.fillRect(xa + dpr, dpr, tw + 4 * dpr, Math.round(H * 0.42));
          g.fillStyle = x.color; g.fillText(label, xa + 3 * dpr, 2 * dpr);
        } else if (xb - xa > 10 * dpr) {
          const short = label.replace(/^(Verse|Chorus|Bridge|Break|Intro|Outro|Drop)\s?/, (m0, w) => w[0]).replace(/\s/g, '');
          g.fillStyle = x.color; g.fillText(short, xa + 2 * dpr, 2 * dpr);
        }
      });
      for (const m of map.markers) if (m.kind === 'end') {
        const xe = X(m.time); g.fillStyle = m.color;
        g.beginPath(); g.moveTo(xe, H - bh); g.lineTo(xe - 4 * dpr, H - bh - 5 * dpr); g.lineTo(xe, H - bh - 5 * dpr); g.fill();
      }
      g.textBaseline = 'alphabetic';
    }
    const pNow = posAt(v, Math.max(v.Ts, Math.min(v.end, now)));
    g.fillStyle = '#fff'; g.fillRect(Math.round(X(pNow)) - dpr, 0, 2 * dpr, H);
    const t = `${mmss(pNow)} / ${mmss(dur)}`;
    if (o.time.textContent !== t) o.time.textContent = t;
  }

  renderMix() {
    const st = this.hooks.mixState();
    const sig = JSON.stringify(st);
    if (sig === this.mixSig) return;
    this.mixSig = sig;
    this.mix.hidden = !st;
    this.tools.hidden = !st;
    if (!st) { this.mix.innerHTML = ''; return; }
    const opt = (v, l, on) => `<option value="${v}"${on ? ' selected' : ''}>${esc(l)}</option>`;
    this.mix.innerHTML = `<div class="mrow">
        <button data-m="prev" ${st.i > 0 ? '' : 'disabled'} title="Previous transition" aria-label="Previous transition">‹</button>
        <span class="mname" title="${esc(st.label)}"><b>Transition ${st.i + 1} of ${st.n}</b> ${esc(st.label)}</span>
        <button data-m="next" ${st.i < st.n - 1 ? '' : 'disabled'} title="Next transition" aria-label="Next transition">›</button>
        <span class="spacer"></span>
        <button data-m="preview" class="primary">${st.previewing ? '■ Stop' : '▶ Preview'}</button>
      </div>
      <div class="mrow">
        ${st.barsOk ? `<label class="mlen">Length <select data-m="bars">${st.barOptions.map(n => opt(n, `${n} bar${n === 1 ? '' : 's'}`, n === st.bars)).join('')}${st.bars == null ? opt('', 'Short fade', true) : ''}</select></label>` : `<span class="muted mlen">${esc(st.why)}</span>`}
        <span class="mstyles">${st.styles.map(x => `<button data-m="style" data-v="${x.key}" class="${x.on ? 'on' : ''} ${x.stems ? 'stem' : ''}" title="${esc(x.title || x.label)}">${esc(x.label)}</button>`).join('')}</span>
        <button data-m="undo" title="Undo">Undo</button>
        <button data-m="save" class="${st.dirty ? 'primary' : ''}" ${st.dirty ? '' : 'disabled'}>${st.dirty ? 'Save' : 'Saved'}</button>
      </div>
      <p class="mhint muted">Drag a yellow window to move it, its right edge to change its length. Drag elsewhere to scrub; tap to play from there.</p>`;
  }

  // Stem pads: tap toggles mute (back to the level it had), drag across sets the level.
  wirePads(d) {
    let drag = null;
    const levelAt = (pad, x) => { const r = pad.getBoundingClientRect(); return Math.max(0, Math.min(1, (x - r.left) / r.width)); };
    d.stems.addEventListener('pointerdown', e => {
      const pad = e.target.closest('[data-pad]');
      if (!pad || !d.v) return;
      drag = { pad, k: pad.dataset.pad, x: e.clientX, moved: false };
      pad.setPointerCapture?.(e.pointerId);
    });
    d.stems.addEventListener('pointermove', e => {
      if (!drag || !d.v) return;
      if (!drag.moved && Math.abs(e.clientX - drag.x) < 8) return;
      drag.moved = true;
      this.hooks.setStems(d.v, { [drag.k]: levelAt(drag.pad, e.clientX) });
    });
    const end = () => {
      if (!drag || !d.v) { drag = null; return; }
      if (!drag.moved) {
        const L = this.hooks.stemLevels(d.v), k = drag.k;
        d.keep = d.keep || {};
        if (L[k] > 0.02) { d.keep[k] = L[k]; this.hooks.setStems(d.v, { [k]: 0 }); }
        else this.hooks.setStems(d.v, { [k]: d.keep[k] || 1 });
      }
      drag = null;
    };
    d.stems.addEventListener('pointerup', end);
    d.stems.addEventListener('pointercancel', () => { drag = null; });
    d.stems.addEventListener('click', e => {
      const q = e.target.closest('[data-q]')?.dataset.q;
      if (!q || !d.v) return;
      const set = q === 'acapella' ? { drums: 0, bass: 0, vocals: 1, other: 0 } : q === 'instr' ? { drums: 1, bass: 1, vocals: 0, other: 1 } : { drums: 1, bass: 1, vocals: 1, other: 1 };
      this.hooks.setStems(d.v, set);
    });
  }

  // Zoom out far enough to show `secs` of mix with some room either side.
  fitTo(secs) {
    const i = ZOOMS.findIndex(z => z >= secs * 1.3);
    this.zoom = i < 0 ? ZOOMS.length - 1 : Math.max(1, i);
  }

  refreshPeaks() { for (const [k, v] of this.stemPeaks) if (!v) this.stemPeaks.delete(k); }

  peaksFor(T) {
    if (!this.stemPeaks.has(T.id)) {
      this.stemPeaks.set(T.id, 'loading');
      this.hooks.getStemPeaks(T.id).then(p => this.stemPeaks.set(T.id, p || null)).catch(() => this.stemPeaks.set(T.id, null));
    }
    const p = this.stemPeaks.get(T.id);
    return p && p !== 'loading' ? p : null;
  }

  // Draw both decks at mix time `now` for the playing voices.
  frame(now, voices, { loopsAllowed = true } = {}) {
    this.renderMix();
    // the song playing (the earliest still going) and the one after it
    let cur = voices.findIndex(v => now < v.end && now >= v.Ts - 0.01);
    if (cur < 0) cur = voices.findIndex(v => v.Ts > now);
    const show = cur < 0 ? [] : [voices[cur], voices[cur + 1]].filter(Boolean);
    const L = this.hooks.looping();
    for (const d of this.decks) d.v = null;
    for (const v of show) this.decks[voices.indexOf(v) % 2].v = v;
    for (const d of this.decks) d.other = this.decks[1 - d.i].v;
    this.current = show[0] || null;
    const as = this.bar.querySelector('[data-autosync]');
    if (as.checked !== this.hooks.autoSyncOn()) as.checked = this.hooks.autoSyncOn();
    for (const d of this.decks) this.drawDeck(d, now, voices, L, loopsAllowed);
    this.over.forEach((o, i) => this.drawOverview(o, this.decks[i], now));
  }

  drawDeck(d, now, voices, L, loopsAllowed) {
    const v = d.v;
    d.el.classList.toggle('idle', !v);
    if (d.dirtySize) {
      const r = d.cv.getBoundingClientRect(), dpr = Math.min(2, window.devicePixelRatio || 1);
      d.W = Math.max(50, Math.round(r.width * dpr)); d.H = Math.max(30, Math.round(r.height * dpr)); d.dpr = dpr;
      d.cv.width = d.W; d.cv.height = d.H;
      d.img = null; d.dirtySize = false;
    }
    const g = d.cv.getContext('2d');
    const W = d.W, H = d.H;
    if (!v) {
      g.clearRect(0, 0, W, H);
      d.title.textContent = 'Empty'; d.info.textContent = ''; d.beats.forEach(b => b.className = '');
      for (const b of d.el.querySelectorAll('.dctl button, .dstems button')) b.disabled = true;
      d.sq.textContent = '';
      return;
    }
    const T = v.track;
    const live = now >= v.Ts && now < v.end;
    const rate = rateAt(v, Math.max(v.Ts, Math.min(v.end - 0.01, now))) || 1;
    // a song waiting its turn sits parked at the point it will come in from, like a cued deck
    const pNow = posAt(v, Math.max(v.Ts, now));
    const secs = ZOOMS[this.zoom];
    const spp = (secs / W) * rate;                      // song seconds per device pixel
    const p0 = pNow - (W / 2) * spp;
    const stems = this.view === 'stems' ? this.peaksFor(T) : null;

    // ---- waveform pixels ----
    if (!d.img || d.img.width !== W || d.img.height !== H) d.img = g.createImageData(W, H);
    const px = d.img.data;
    px.fill(0);
    const mid = H / 2, half = H / 2 - 2 * (d.dpr || 1);
    const pk = T.peaks, n = pk.low.length;
    const put = (x, hgt, r, gg, b, add) => {
      const top = Math.max(0, Math.floor(mid - hgt)), bot = Math.min(H - 1, Math.ceil(mid + hgt));
      for (let y = top; y <= bot; y++) {
        const k = 1 - 0.5 * Math.abs(y - mid) / (hgt + 1);   // brightest at the centre line
        const o = (y * W + x) * 4;
        if (add) { px[o] = Math.min(255, px[o] + r * k); px[o + 1] = Math.min(255, px[o + 1] + gg * k); px[o + 2] = Math.min(255, px[o + 2] + b * k); }
        else { px[o] = r * k; px[o + 1] = gg * k; px[o + 2] = b * k; }
        px[o + 3] = 255;
      }
    };
    for (let x = 0; x < W; x++) {
      const a = p0 + x * spp, b = a + spp;
      if (b < 0 || a > T.duration) continue;
      let i0 = Math.max(0, Math.floor(a * PEAK_RATE)), i1 = Math.min(n, Math.max(i0 + 1, Math.ceil(b * PEAK_RATE)));
      if (stems) {
        for (const k of ['bass', 'other', 'drums', 'vocals']) {
          const arr = stems[k]; let m = 0;
          for (let i = i0; i < i1 && i < arr.length; i++) if (arr[i] > m) m = arr[i];
          const [r, gg, bb] = STEM_RGB[k];
          if (m > 3) put(x, (m / 255) * half, r * 0.7, gg * 0.7, bb * 0.7, true);
        }
      } else {
        let l = 0, m = 0, h = 0;
        for (let i = i0; i < i1; i++) { if (pk.low[i] > l) l = pk.low[i]; if (pk.mid[i] > m) m = pk.mid[i]; if (pk.high[i] > h) h = pk.high[i]; }
        l /= 255; m /= 255; h /= 255;
        const amp = Math.max(l, m * 0.95, h * 0.85);
        if (amp < 0.01) continue;
        const wl = l * l, wm = m * m, wh = h * h, ws = wl + wm + wh || 1;
        const col = c => (BAND_RGB.low[c] * wl + BAND_RGB.mid[c] * wm + BAND_RGB.high[c] * wh) / ws;
        const lift = 0.55 + 0.45 * amp;
        put(x, amp * half, col(0) * lift, col(1) * lift, col(2) * lift, false);
        if (h > 0.55) put(x, h * half * 0.35, 90, 90, 90, true); // hats and transients glint white
      }
    }
    if (!live) for (let i = 3; i < px.length; i += 4) px[i] = px[i] ? 150 : 0;   // waiting songs are dimmed
    g.putImageData(d.img, 0, 0);

    // ---- overlays ----
    const X = p => (p - p0) / spp;                     // device x of a song position
    const dpr = d.dpr || 1;
    g.save();
    // mix windows (with grips to drag when editing)
    const editing = this.hooks.editing();
    d.view = { p0, spp, W, rate, now, dpr };
    d.bands = [];
    for (const [seg, label, side] of [[v.in, 'Mix in', 'b'], [v.out, 'Mix out', 'a']]) {
      if (!seg) continue;
      const cue = posAt(v, seg.start), xa = X(cue), xb = X(posAt(v, seg.start + seg.dur));
      d.bands.push({ side, xa, xb, cue });
      if (xb < 0 || xa > W) continue;
      g.fillStyle = editing ? 'rgba(255, 211, 110, 0.18)' : 'rgba(255, 211, 110, 0.13)'; g.fillRect(xa, 0, xb - xa, H);
      g.fillStyle = '#ffd36e'; g.fillRect(xa, 0, 2 * dpr, H); g.fillRect(xb - 2 * dpr, 0, 2 * dpr, H);
      g.font = `${10 * dpr}px system-ui, sans-serif`; g.fillText(label, xa + 4 * dpr, H - 4 * dpr);
      if (editing) {
        g.fillStyle = '#ffd36e';
        const gh = 22 * dpr, gy = (H - gh) / 2;
        g.fillRect(xb - 5 * dpr, gy, 5 * dpr, gh);
        g.fillStyle = '#1b1300';
        for (let k = 0; k < 3; k++) g.fillRect(xb - 4 * dpr, gy + 6 * dpr + k * 4 * dpr, 3 * dpr, dpr);
      }
    }
    // live loop
    if (L && L.v === v) {
      const S = this.hooks.loopRange?.();
      if (S) {
        const xa = X(S.pb), xb = X(S.pb + S.Lsrc);
        g.fillStyle = 'rgba(54, 214, 195, 0.22)'; g.fillRect(xa, 0, xb - xa, H);
        g.fillStyle = '#36d6c3'; g.fillRect(xa, 0, 2 * dpr, H); g.fillRect(xb - 2 * dpr, 0, 2 * dpr, H);
        g.font = `600 ${10 * dpr}px system-ui, sans-serif`; g.fillText(`LOOP ${S.beats}`, xa + 4 * dpr, 12 * dpr);
      }
    }
    // beat grid
    const beat = T.bpm > 0 ? 60 / T.bpm : 0;
    if (beat > 0 && beat / spp > 3) {
      const k0 = Math.ceil((p0 - T.firstBeat) / beat), k1 = Math.floor((p0 + W * spp - T.firstBeat) / beat);
      g.font = `${9 * dpr}px system-ui, sans-serif`;
      for (let k = k0; k <= k1; k++) {
        const x = Math.round(X(T.firstBeat + k * beat));
        const bar = ((k % 4) + 4) % 4 === 0, phrase = ((k % 32) + 32) % 32 === 0;
        g.fillStyle = phrase ? 'rgba(255,255,255,0.75)' : bar ? 'rgba(255,255,255,0.45)' : 'rgba(255,255,255,0.16)';
        const hh = bar ? H : H * 0.22;
        g.fillRect(x, 0, Math.max(1, dpr * (bar ? 1.5 : 1)), hh * (bar ? 1 : 1)); if (!bar) g.fillRect(x, H - hh, Math.max(1, dpr), hh);
        if (bar && k >= 0) { g.fillStyle = 'rgba(255,255,255,0.7)'; g.fillText(String(k / 4 + 1), x + 3 * dpr, 10 * dpr); }
      }
    }
    // song-map cue points: a coloured flag at each part's start (and the intro's/choruses' ends)
    const map = this.hooks.songMap?.(T);
    if (map?.markers?.length) {
      g.font = `600 ${10 * dpr}px system-ui, sans-serif`;
      for (const m of map.markers) {
        const x = Math.round(X(m.time));
        if (x < -200 * dpr || x > W + 2) continue;
        g.fillStyle = m.color;
        g.globalAlpha = m.kind === 'end' ? 0.7 : 1;
        g.fillRect(x - (m.kind === 'end' ? dpr : 0), 0, 2 * dpr, H);
        const tw = g.measureText(m.label).width + 8 * dpr, y = m.kind === 'end' ? H - 15 * dpr : 13 * dpr;
        const tx = m.kind === 'end' ? x - tw - 1 * dpr : x + 2 * dpr;
        g.fillRect(tx, y, tw, 14 * dpr);
        g.globalAlpha = 1;
        g.fillStyle = '#0b0c10';
        g.fillText(m.label, tx + 4 * dpr, y + 10.5 * dpr);
      }
    }
    // playhead
    g.fillStyle = '#ffffff'; g.fillRect(Math.round(W / 2) - dpr, 0, 2 * dpr, H);
    g.beginPath(); g.moveTo(W / 2 - 5 * dpr, 0); g.lineTo(W / 2 + 5 * dpr, 0); g.lineTo(W / 2, 6 * dpr); g.fill();
    g.restore();

    // ---- header ----
    const name = T.name;
    if (d.title.textContent !== name) d.title.textContent = name;
    const bpm = T.bpm * rate;
    const key = this.hooks.keyOf(T);
    const info = `${this.hooks.gridOk(T) ? '' : 'no clear beat · '}${bpm.toFixed(1)} BPM${Math.abs(rate - 1) > 0.002 ? ` (${rate > 1 ? '+' : ''}${((rate - 1) * 100).toFixed(1)}%)` : ''}${key ? ' · ' + key : ''} · ${live ? '−' + mmss((v.end - now)) : 'in ' + mmss(v.Ts - now)}`;
    if (d.info.textContent !== info) d.info.textContent = info;
    const bi = beat > 0 ? Math.floor((pNow - T.firstBeat) / beat + 1e-6) : -1;
    d.beats.forEach((b, j) => { b.className = live && bi >= 0 && ((bi % 4) + 4) % 4 === j ? (j === 0 ? 'on one' : 'on') : ''; });
    // loop buttons: only for the song playing on its own
    const alone = live && !voices.some(o => o !== v && now >= o.Ts - 0.5 && now < o.end);
    const mine = L && L.v === v;
    for (const b of d.ctl.querySelectorAll('[data-loop]')) {
      b.disabled = !loopsAllowed || !(alone || mine) || (L && !mine);
      b.classList.toggle('on', !!(mine && Number(b.dataset.loop) === L.beats));
    }
    // sync + nudge
    const sb = d.ctl.querySelector('[data-sync]');
    sb.disabled = !d.other || !this.hooks.canSync(v, d.other);
    const why = !d.other ? 'Nothing on the other deck to sync to.' : this.hooks.syncBlock(v, d.other);
    sb.title = why || "Match this song's tempo to the other deck (half or double time where closer). Key unchanged.";
    d.ctl.title = why || '';
    if (why && d.msg.dataset.auto !== why) { d.msg.textContent = d.other ? why : ''; d.msg.dataset.auto = why; }
    else if (!why && d.msg.dataset.auto) { d.msg.textContent = ''; delete d.msg.dataset.auto; }
    sb.classList.toggle('on', !!d.other && this.hooks.isSynced(v, d.other));
    for (const b of d.ctl.querySelectorAll('[data-nudge]')) b.disabled = !this.hooks.canSync(v, v);
    // stem pads
    const SL = this.hooks.stemLevels(v);
    for (const b of d.stems.querySelectorAll('[data-pad]')) {
      const lv = SL[b.dataset.pad];
      b.disabled = false;
      b.classList.toggle('off', lv <= 0.02);
      const w = `${Math.round(lv * 100)}%`;
      const bar = b.querySelector('.lvl');
      if (bar.style.width !== w) bar.style.width = w;
      const t = lv <= 0.02 ? 'off' : lv >= 0.98 ? '' : `${Math.round(lv * 100)}%`;
      const ii = b.querySelector('i');
      if (ii.textContent !== t) ii.textContent = t;
    }
    for (const b of d.stems.querySelectorAll('[data-q]')) b.disabled = false;
    const qa = Object.values(SL).every(x => x > 0.98);
    d.stems.querySelector('[data-q="all"]').classList.toggle('on', qa);
    d.stems.querySelector('[data-q="acapella"]').classList.toggle('on', SL.vocals > 0.98 && SL.drums < 0.02 && SL.bass < 0.02 && SL.other < 0.02);
    d.stems.querySelector('[data-q="instr"]').classList.toggle('on', SL.vocals < 0.02 && SL.drums > 0.98 && SL.bass > 0.98 && SL.other > 0.98);
    const sq = this.hooks.stemQuality(v);
    if (d.sq.textContent !== sq) { d.sq.textContent = sq; d.stems.title = `Stems: ${sq}`; }
    const ex = d.ctl.querySelector('[data-exit]');
    ex.hidden = !mine; ex.disabled = !!L?.exiting; ex.textContent = L?.exiting && mine ? 'Leaving…' : 'Exit loop';
  }
}
