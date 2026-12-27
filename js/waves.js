// Song waveforms, in one of two colourings. Frequency: each moment takes one colour blended from how
// strong its bass (red), mids (green) and highs (blue) are. Stems: drums yellow, bass red, vocals
// green and the rest blue, glowing through each other, once a song has AI stems. Both are brightest at
// the centre line. Drawn once into strips (at several levels of detail) and then only stretched into
// place, so scrolling and zooming are cheap.
import { PEAK_RATE } from './analysis.js';

const BAND_RGB = [[255, 58, 72], [70, 255, 120], [80, 150, 255]];   // low, mid, high
const STEM_RGB = { bass: [255, 64, 84], drums: [255, 214, 92], vocals: [86, 255, 150], other: [96, 156, 255] };
const STEMS = ['bass', 'other', 'drums', 'vocals'];
const W = 1024, H = 192, KEEP = 80;   // strip size in pixels, strips kept

export class Waves {
  // getStemPeaks(id) -> Promise<{drums, bass, vocals, other} | null>
  constructor(getStemPeaks) { this.get = getStemPeaks; this.mode = 'stems'; this.peaks = new Map(); this.strips = new Map(); this.onready = null; }

  // Look again for songs whose stems weren't ready, and for song `id`, which has just been split.
  refresh(id = null) {
    this.peaks.delete(id);
    for (const k of [...this.strips.keys()]) if (k.startsWith(`${id}|s`)) this.strips.delete(k);
    for (const [k, v] of this.peaks) if (!v) this.peaks.delete(k);
  }

  stemPeaks(T) {
    if (!this.peaks.has(T.id)) {
      this.peaks.set(T.id, 'loading');
      Promise.resolve(this.get?.(T.id)).catch(() => null).then(p => { this.peaks.set(T.id, p || null); if (p) this.onready?.(); });
    }
    const p = this.peaks.get(T.id);
    return p && p !== 'loading' ? p : null;
  }

  // stems: the stems to draw, or null for the frequency colours.
  strip(T, stems, mip, n) {
    const key = `${T.id}|${stems ? 's' + stems.join() : 'f'}|${mip}|${n}`;
    let c = this.strips.get(key);
    if (c) { this.strips.delete(key); this.strips.set(key, c); return c; }
    c = document.createElement('canvas'); c.width = W; c.height = H;
    const g = c.getContext('2d'), mid = H / 2, half = mid - 2, img = g.createImageData(W, H), px = img.data;
    const put = (x, hgt, r, gg, b) => {                  // adds light, so what overlaps glows brighter
      for (let y = Math.max(0, Math.floor(mid - hgt)), end = Math.min(H - 1, Math.ceil(mid + hgt)); y <= end; y++) {
        const k = 1 - 0.5 * Math.abs(y - mid) / (hgt + 1), o = (y * W + x) * 4;
        px[o] += r * k; px[o + 1] += gg * k; px[o + 2] += b * k; px[o + 3] = 255;   // a clamped array: stops at 255
      }
    };
    const top = (arr, i0) => { let m = 0; for (let i = i0; i < i0 + mip && i < arr.length; i++) if (arr[i] > m) m = arr[i]; return m / 255; };
    const sp = stems && this.peaks.get(T.id);
    for (let x = 0; x < W; x++) {
      const i0 = (n * W + x) * mip;
      if (stems) {
        for (const k of stems) { const m = top(sp[k], i0), [r, gg, b] = STEM_RGB[k]; if (m > 0.012) put(x, m * half, r * 0.7, gg * 0.7, b * 0.7); }
        continue;
      }
      const v = [top(T.peaks.low, i0), top(T.peaks.mid, i0), top(T.peaks.high, i0)], amp = Math.max(v[0], v[1] * 0.95, v[2] * 0.85);
      if (amp < 0.01) continue;
      const w = v.map(a => a * a), sum = w[0] + w[1] + w[2] || 1, lift = 0.55 + 0.45 * amp;
      const col = i => (BAND_RGB[0][i] * w[0] + BAND_RGB[1][i] * w[1] + BAND_RGB[2][i] * w[2]) / sum * lift;
      put(x, amp * half, col(0), col(1), col(2));
      if (v[2] > 0.55) put(x, v[2] * half * 0.35, 90, 90, 90);   // hats and transients glint white
    }
    g.putImageData(img, 0, 0);
    this.strips.set(key, c);
    while (this.strips.size > KEEP) this.strips.delete(this.strips.keys().next().value);
    return c;
  }

  // Draws song seconds [p0, p1] of T between x0 and x1.
  // on: which stems to show, as { drums: 0 or 1, ... } (all of them if left out). A song with some
  // stems off is drawn by stem in either colouring, so you see what plays.
  draw(g, T, p0, p1, x0, x1, top, height, dpr = 1, on = null) {
    const end = Math.min(p1, T.duration), start = Math.max(0, p0);
    if (!(end > start) || !(x1 > x0) || !T.peaks) return;
    const shown = STEMS.filter(k => on?.[k] ?? 1), stems = (this.mode === 'stems' || shown.length < 4) && this.stemPeaks(T) ? shown : null;
    const per = (p1 - p0) / (x1 - x0);           // song seconds per x
    let mip = 1;
    while (mip < 32 && per * PEAK_RATE / dpr >= mip * 1.7) mip *= 2;
    const len = W * mip / PEAK_RATE, X = p => x0 + (p - p0) / per;
    for (let n = Math.floor(start / len); n * len < end; n++) {
      const a = Math.max(start, n * len), b = Math.min(end, (n + 1) * len);
      g.drawImage(this.strip(T, stems, mip, n), (a - n * len) / len * W, 0, Math.max(0.01, (b - a) / len * W), H, X(a), top, X(b) - X(a), height);
    }
  }
}
