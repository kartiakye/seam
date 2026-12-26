// AI stems: each song in your playlists is split in the background by Meta's HTDemucs model
// (open source, MIT) running in this browser (see aistems-worker.js). The split is kept in this
// browser's storage, so it happens once per song. Until a song's AI stems are ready, playback uses
// the quick signal split in stems.js.
//
// Stored per song at 44.1 kHz, 16-bit: drums, bass and vocals. "Other" is always the song minus
// those three, so the four stems add back up to the original exactly.
import * as db from './db.js';
import { PHONE } from './device.js';

export const MODEL_URL = 'https://huggingface.co/timcsy/demucs-web-onnx/resolve/main/htdemucs_embedded.onnx';
export const MODEL_MB = 172;
export const ORT_URL = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort.webgpu.bundle.min.mjs';
const SR = 44100;
const KEEP_IN_MEMORY = 3;     // songs whose stems stay decoded in memory
const PEAK_RATE = 100;        // waveform peaks per second, per stem
const STORED = ['drums', 'bass', 'vocals'];
export const AI_STEMS = ['drums', 'bass', 'vocals', 'other'];

// Off on phones unless you turn it on: the model needs more memory than most phone browsers allow a page.
const pref = () => { try { return (localStorage.getItem('seam.aiStems') ?? (PHONE ? '0' : '1')) !== '0'; } catch (e) { return !PHONE; } };

export class AiStems {
  constructor() {
    this.enabled = pref();
    this.done = new Set();          // track ids with stored AI stems
    this.peaksById = new Map();     // track id -> {drums, bass, vocals, other} Uint8Array peaks
    this.queue = [];                // [{ T, getBuffer }]
    this.current = null;            // { id, progress }
    this.model = { state: 'idle', got: 0, total: 0, backend: null, error: null }; // idle|downloading|starting|ready|error
    this.mem = new Map();           // track id -> Promise<{len, data: {stem: [Int16 L, Int16 R]}}>
    this.listeners = new Set();
    this.worker = null;
    this.jobs = new Map();
  }

  async init() {
    for (const k of await db.keys('aistems')) {
      const [id, part] = String(k).split('|');
      if (part === 'meta') this.done.add(id);
    }
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(what, id) { for (const fn of this.listeners) { try { fn(what, id); } catch (e) { console.error(e); } } }

  setEnabled(on) {
    this.enabled = on;
    try { localStorage.setItem('seam.aiStems', on ? '1' : '0'); } catch (e) { /* private mode */ }
    if (on) this.pump();
    this.emit('state');
  }

  has(id) { return this.done.has(id); }
  status(id) {
    if (this.done.has(id)) return { state: 'done' };
    if (this.current?.id === id) return { state: 'working', progress: this.current.progress };
    if (this.queue.some(j => j.T.id === id)) return { state: 'queued' };
    return null;
  }

  // Split these songs in the background, in this order (songs already split are skipped).
  want(tracks, getBuffer, { front = false } = {}) {
    const add = tracks.filter(T => T && !this.done.has(T.id) && this.current?.id !== T.id);
    for (const T of add) {
      const i = this.queue.findIndex(j => j.T.id === T.id);
      if (i >= 0) { if (!front) continue; this.queue.splice(i, 1); }
      const job = { T, getBuffer };
      if (front) this.queue.unshift(job); else this.queue.push(job);
    }
    if (add.length) this.emit('queue');
    this.pump();
  }

  ensureWorker() {
    if (this.worker) return this.worker;
    const w = this.worker = new Worker(new URL('./aistems-worker.js', import.meta.url), { type: 'module' });
    w.onmessage = e => {
      const m = e.data;
      if (m.type === 'download') { this.model.state = m.cached ? 'starting' : 'downloading'; this.model.got = m.got; this.model.total = m.total; this.emit('model'); }
      else if (m.type === 'status') { this.model.state = m.status; this.emit('model'); }
      else if (m.type === 'ready') { this.model.state = 'ready'; this.model.backend = m.backend; this.emit('model'); this.loadWait?.resolve(); }
      else if (m.type === 'progress') { if (this.current?.id === m.id) { this.current.progress = m.progress; this.emit('progress', m.id); } }
      else if (m.type === 'done') { const j = this.jobs.get(m.id); this.jobs.delete(m.id); j?.resolve(m.stems); }
      else if (m.type === 'error') {
        if (m.stage === 'load') { this.model.state = 'error'; this.model.error = m.message; this.emit('model'); this.loadWait?.reject(new Error(m.message)); }
        else { const j = this.jobs.get(m.id); this.jobs.delete(m.id); j?.reject(new Error(m.message)); }
      }
    };
    w.onerror = e => {
      this.model.state = 'error'; this.model.error = e.message || 'The AI stem worker failed to start.';
      this.emit('model'); this.loadWait?.reject(new Error(this.model.error));
      for (const j of this.jobs.values()) j.reject(new Error(this.model.error));
      this.jobs.clear();
    };
    return w;
  }

  loadModel() {
    if (this.model.state === 'ready') return Promise.resolve();
    if (this.loadP) return this.loadP;
    this.loadP = new Promise((resolve, reject) => { this.loadWait = { resolve, reject }; });
    this.loadP.catch(() => { this.loadP = null; });
    this.model.state = 'downloading'; this.model.error = null; this.emit('model');
    this.ensureWorker().postMessage({ type: 'load', modelUrl: MODEL_URL, ortUrl: ORT_URL });
    return this.loadP;
  }

  retry() { if (this.model.state === 'error') { this.model.state = 'idle'; this.worker?.terminate(); this.worker = null; this.pump(); } }

  async pump() {
    if (this.current || !this.enabled || !this.queue.length || this.model.state === 'error') return;
    const job = this.queue.shift();
    const T = job.T;
    this.current = { id: T.id, progress: 0 };
    this.emit('progress', T.id);
    try {
      await this.loadModel();
      const buf = await job.getBuffer(T.id);
      const [L, R] = await to44k(buf);
      const id = `${T.id}`;
      const stems = await new Promise((resolve, reject) => {
        this.jobs.set(id, { resolve, reject });
        const l = L.slice(), r = R.slice();
        this.worker.postMessage({ type: 'separate', id, L: l, R: r }, [l.buffer, r.buffer]);
      });
      await this.store(T.id, L, R, stems);
      this.done.add(T.id);
      this.emit('done', T.id);
    } catch (e) {
      console.warn('AI stems failed for', T.name, e);
      if (this.model.state !== 'error') this.emit('failed', T.id);
    } finally {
      this.current = null;
      this.emit('progress', T.id);
      setTimeout(() => this.pump(), 50);
    }
  }

  async store(id, L, R, stems) {
    const len = L.length;
    const data = {};
    for (const k of STORED) {
      const s = stems[k];
      data[k] = [toI16(s.L, len), toI16(s.R, len)];
      await db.put('aistems', { sr: SR, len, L: data[k][0], R: data[k][1] }, `${id}|${k}`);
    }
    const peaks = stemPeaks(L, R, stems, len);
    await db.put('aistems', { v: 1, sr: SR, len, peaks, backend: this.model.backend, at: Date.now() }, `${id}|meta`);
    this.peaksById.set(id, peaks);
    this.remember(id, Promise.resolve({ len, data }));
  }

  remember(id, p) {
    this.mem.delete(id); this.mem.set(id, p);
    while (this.mem.size > KEEP_IN_MEMORY) this.mem.delete(this.mem.keys().next().value);
  }

  load(id) {
    if (this.mem.has(id)) { const p = this.mem.get(id); this.remember(id, p); return p; }
    const p = (async () => {
      const data = {};
      let len = 0;
      for (const k of STORED) {
        const r = await db.get('aistems', `${id}|${k}`);
        if (!r) throw new Error('AI stems missing');
        data[k] = [r.L, r.R]; len = r.len;
      }
      return { len, data };
    })();
    p.catch(() => { this.mem.delete(id); this.done.delete(id); });
    this.remember(id, p);
    return p;
  }

  async peaks(id) {
    if (this.peaksById.has(id)) return this.peaksById.get(id);
    if (!this.done.has(id)) return null;
    const meta = await db.get('aistems', `${id}|meta`);
    if (meta?.peaks) this.peaksById.set(id, meta.peaks);
    return meta?.peaks || null;
  }

  // Drums, bass and vocals for song samples [s0, s1) at sample rate sr, as {stem: {L, R}} Float32.
  async region(id, s0, s1, sr) {
    const { len, data } = await this.load(id);
    const n = s1 - s0, out = {};
    const k = SR / sr;
    for (const st of STORED) {
      const [iL, iR] = data[st];
      const oL = new Float32Array(n), oR = new Float32Array(n);
      for (let t = 0; t < n; t++) {
        const x = (s0 + t) * k, j = Math.floor(x), f = x - j;
        if (j < 0 || j >= len) continue;
        const j2 = Math.min(len - 1, j + 1);
        oL[t] = (iL[j] + (iL[j2] - iL[j]) * f) / 32767;
        oR[t] = (iR[j] + (iR[j2] - iR[j]) * f) / 32767;
      }
      out[st] = { L: oL, R: oR };
    }
    return out;
  }

  async forget(id) {
    this.done.delete(id); this.mem.delete(id); this.peaksById.delete(id);
    this.queue = this.queue.filter(j => j.T.id !== id);
    for (const k of [...STORED, 'meta']) await db.del('aistems', `${id}|${k}`);
    this.emit('state');
  }
}

function toI16(x, len) {
  const o = new Int16Array(len);
  for (let i = 0; i < len; i++) { const v = x[i] || 0; o[i] = v >= 1 ? 32767 : v <= -1 ? -32767 : Math.round(v * 32767); }
  return o;
}

// The model wants 44.1 kHz stereo. Browsers decode at the audio device's rate (often 48 kHz).
export async function to44k(buf) {
  const ch = i => buf.getChannelData(Math.min(i, buf.numberOfChannels - 1));
  if (buf.sampleRate === SR) return [ch(0), ch(1)];
  const len = Math.ceil(buf.duration * SR);
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const oc = new OAC(2, len, SR);
  const src = oc.createBufferSource();
  src.buffer = buf; src.connect(oc.destination); src.start();
  const r = await oc.startRendering();
  return [r.getChannelData(0), r.getChannelData(1)];
}

// Waveform peaks per stem, 100 per second, 0..255 (square-root scaled so quiet parts still show).
export function stemPeaks(L, R, stems, len) {
  const hop = SR / PEAK_RATE, n = Math.ceil(len / hop);
  const res = Object.fromEntries(AI_STEMS.map(k => [k, new Uint8Array(n)]));
  for (let p = 0; p < n; p++) {
    const a = Math.floor(p * hop), b = Math.min(len, Math.floor((p + 1) * hop));
    const mx = { drums: 0, bass: 0, vocals: 0, other: 0 };
    for (let i = a; i < b; i++) {
      let sumL = 0, sumR = 0;
      for (const k of STORED) {
        const l = stems[k].L[i] || 0, r = stems[k].R[i] || 0;
        sumL += l; sumR += r;
        const v = Math.max(Math.abs(l), Math.abs(r));
        if (v > mx[k]) mx[k] = v;
      }
      const o = Math.max(Math.abs(L[i] - sumL), Math.abs(R[i] - sumR));
      if (o > mx.other) mx.other = o;
    }
    for (const k of AI_STEMS) res[k][p] = Math.min(255, Math.round(Math.sqrt(Math.min(1, mx[k])) * 255));
  }
  return res;
}
