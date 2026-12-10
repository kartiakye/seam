// Live decks: two scrolling waveforms with a fixed playhead in the middle, like DJ software.
// Songs alternate between Deck 1 and Deck 2 down the playlist. Each waveform is coloured by
// frequency (bass red, mids green, highs blue, blended per column, brightest at the centre line),
// or, once a song has AI stems, by stem. Beat and bar lines from each song's grid scroll with it,
// so you can see two beat-matched songs lock together through a transition. The mix window,
// any live loop and a bar.beat counter are drawn on top.
import { PEAK_RATE } from './analysis.js';
import { posAt, rateAt } from './timeline.js';

const BAND_RGB = { low: [255, 58, 72], mid: [70, 255, 120], high: [80, 150, 255] };
const STEM_RGB = { bass: [255, 64, 84], drums: [255, 214, 92], vocals: [86, 255, 150], other: [96, 156, 255] };
export const LOOP_SIZES = [1, 2, 4, 8, 16];
const ZOOMS = [6, 10, 16];       // seconds of mix shown across a deck

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mmss = s => { s = Math.max(0, s); return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`; };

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
      <button data-zoom="-1" title="Zoom out" aria-label="Zoom out">−</button><button data-zoom="1" title="Zoom in" aria-label="Zoom in">+</button>`;
    root.appendChild(bar);
    bar.addEventListener('click', e => {
      const v = e.target.closest('[data-view]')?.dataset.view;
      if (v) { this.view = v; for (const b of bar.querySelectorAll('[data-view]')) b.classList.toggle('on', b.dataset.view === v); }
      const z = e.target.closest('[data-zoom]')?.dataset.zoom;
      if (z) this.zoom = Math.max(0, Math.min(ZOOMS.length - 1, this.zoom - Number(z)));
    });
    this.ro = new ResizeObserver(() => { for (const d of this.decks) d.dirtySize = true; });
    for (const d of this.decks) this.ro.observe(d.cv);
  }

  buildDeck(i) {
    const el = document.createElement('div');
    el.className = `deck d${i + 1}`;
    el.innerHTML = `<div class="dhead"><span class="dnum">${i + 1}</span><span class="dtitle"></span><span class="dbeats" aria-hidden="true"><i></i><i></i><i></i><i></i></span><span class="dinfo"></span></div>
      <div class="dwave"><canvas></canvas></div>
      <div class="dctl"><span class="muted">Loop</span>${LOOP_SIZES.map(b => `<button data-loop="${b}" title="Loop ${b} beat${b > 1 ? 's' : ''} from the next beat">${b}</button>`).join('')}<button data-exit title="Leave the loop at the end of this pass and carry on" hidden>Exit loop</button><span class="dmsg muted"></span></div>`;
    this.root.appendChild(el);
    const d = { i, el, cv: el.querySelector('canvas'), title: el.querySelector('.dtitle'), info: el.querySelector('.dinfo'), beats: [...el.querySelectorAll('.dbeats i')], ctl: el.querySelector('.dctl'), msg: el.querySelector('.dmsg'), v: null, dirtySize: true, img: null };
    d.ctl.addEventListener('click', async e => {
      const b = e.target.closest('[data-loop]');
      if (b && d.v) { const r = await this.hooks.onLoop(d.v, Number(b.dataset.loop)); d.msg.textContent = r?.ok ? '' : (r?.why || ''); }
      if (e.target.closest('[data-exit]')) this.hooks.onExit();
    });
    return d;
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
    // the song playing (the earliest still going) and the one after it
    let cur = voices.findIndex(v => now < v.end && now >= v.Ts - 0.01);
    if (cur < 0) cur = voices.findIndex(v => v.Ts > now);
    const show = cur < 0 ? [] : [voices[cur], voices[cur + 1]].filter(Boolean);
    const L = this.hooks.looping();
    for (const d of this.decks) d.v = null;
    for (const v of show) this.decks[voices.indexOf(v) % 2].v = v;
    for (const d of this.decks) this.drawDeck(d, now, voices, L, loopsAllowed);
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
      for (const b of d.ctl.querySelectorAll('button')) b.disabled = true;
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
    // mix windows
    for (const [seg, label] of [[v.in, 'Mix in'], [v.out, 'Mix out']]) {
      if (!seg) continue;
      const xa = X(posAt(v, seg.start)), xb = X(posAt(v, seg.start + seg.dur));
      if (xb < 0 || xa > W) continue;
      g.fillStyle = 'rgba(255, 211, 110, 0.13)'; g.fillRect(xa, 0, xb - xa, H);
      g.fillStyle = '#ffd36e'; g.fillRect(xa, 0, 2 * dpr, H); g.fillRect(xb - 2 * dpr, 0, 2 * dpr, H);
      g.font = `${10 * dpr}px system-ui, sans-serif`; g.fillText(label, xa + 4 * dpr, H - 4 * dpr);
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
    // playhead
    g.fillStyle = '#ffffff'; g.fillRect(Math.round(W / 2) - dpr, 0, 2 * dpr, H);
    g.beginPath(); g.moveTo(W / 2 - 5 * dpr, 0); g.lineTo(W / 2 + 5 * dpr, 0); g.lineTo(W / 2, 6 * dpr); g.fill();
    g.restore();

    // ---- header ----
    const name = T.name;
    if (d.title.textContent !== name) d.title.textContent = name;
    const bpm = T.bpm * rate;
    const key = this.hooks.keyOf(T);
    const info = `${bpm.toFixed(1)} BPM${Math.abs(rate - 1) > 0.002 ? ` (${rate > 1 ? '+' : ''}${((rate - 1) * 100).toFixed(1)}%)` : ''}${key ? ' · ' + key : ''} · ${live ? '−' + mmss((v.end - now)) : 'in ' + mmss(v.Ts - now)}`;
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
    const ex = d.ctl.querySelector('[data-exit]');
    ex.hidden = !mine; ex.disabled = !!L?.exiting; ex.textContent = L?.exiting && mine ? 'Leaving…' : 'Exit loop';
  }
}
