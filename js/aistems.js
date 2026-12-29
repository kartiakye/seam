// AI stems: each song you add is split once, in the background, by AI models running in this
// browser (see aistems-worker.js): a voice model, then Meta's HTDemucs for the rest. The split is kept in this
// browser's storage, so it happens once per song. Until a song's AI stems are ready, playback uses
// the quick signal split in stems.js. When the last song is done the models are shut down, so they take
// no memory while you mix.
//
// Stored per song at 44.1 kHz, 16-bit: drums, bass and vocals. "Other" is always the song minus
// those three, so the four stems add back up to the original exactly.
import * as db from './db.js';
import { PHONE } from './device.js';

export const MODEL_URL = 'https://huggingface.co/timcsy/demucs-web-onnx/resolve/main/htdemucs_embedded.onnx';
// Mel-Band RoFormer Duality, the student model by Musetric (Apache-2.0), at a fixed version.
const VOICE = 'https://huggingface.co/musetric/mel-band-roformer-duality-student-onnx/resolve/741b477ba585290d0a5ca6310ad44230be544c62/duality_student_core_t1100.onnx';
export const VOICE_MODEL = { graph: { url: VOICE, size: 5539495 }, data: { url: VOICE + '.data', name: 'duality_student_core_t1100.onnx.data', size: 213244940 } };
const MODEL_SIZE = 180534758;
export const ORT_URL = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.bundle.min.mjs';
// The Mac app fetches the same models, keeps them on disk and runs them itself (mac/main.swift).
const APP = globalThis.location?.protocol === 'seam:';
const via = url => (APP ? `seam://app/_kept/${url.slice(8)}` : url);
const SPLIT_V = 2;            // how songs are split: 1 = HTDemucs alone, 2 = the voice model first
// The voice model needs a graphics chip that can do 16-bit sums, and more memory than phones give a page.
async function canVoice() {
  if (APP) return true;
  if (PHONE || !navigator.gpu) return false;
  try { return !!(await navigator.gpu.requestAdapter())?.features.has('shader-f16'); } catch (e) { return false; }
}
const SR = 44100;
const KEEP_IN_MEMORY = 2;     // songs whose stems stay in memory (about 130 MB each)
const KEEP_MS = 30000;        // and for how long after they were last used
const REST_MS = 3000;         // the models are shut down this long after the last song
const PEAK_RATE = 100;        // waveform peaks per second, per stem
const STORED = ['drums', 'bass', 'vocals'];
export const AI_STEMS = ['drums', 'bass', 'vocals', 'other'];

// Off on phones unless you turn it on: the model needs more memory than most phone browsers allow a page.
const pref = () => { try { return (localStorage.getItem('seam.aiStems') ?? (PHONE ? '0' : '1')) !== '0'; } catch (e) { return !PHONE; } };

export class AiStems {
  constructor() {
    this.enabled = pref();
    this.done = new Set();          // track ids with stored AI stems
    this.old = new Set();           // those of them split the older way: split again when there's time
    this.voice = false;             // is the voice model used here?
    this.peaksById = new Map();     // track id -> {drums, bass, vocals, other} Uint8Array peaks
    this.queue = [];                // [{ T, getBuffer }]
    this.current = null;            // { id, progress }
    this.model = { state: 'idle', got: 0, total: 0, backend: null, error: null }; // idle|downloading|starting|ready|error
    this.mem = new Map();           // track id -> Promise<{len, data: {stem: [Int16 L, Int16 R]}}>
    this.listeners = new Set();
    this.worker = null;
    this.jobs = new Map();
    this.dropped = new Set();       // songs deleted while they were being split
  }

  async init() {
    for (const k of await db.keys('aistems')) {
      const [id, part] = String(k).split('|');
      if (part !== 'meta') continue;
      this.done.add(id);
      if (((await db.get('aistems', k))?.v || 1) < SPLIT_V) this.old.add(id);
    }
    this.voice = await canVoice();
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
  redo(id) { return this.voice && this.old.has(id); }
  status(id) {
    if (this.current?.id === id) return { state: 'working', progress: this.current.progress };
    if (this.done.has(id)) return { state: 'done', old: this.redo(id) };
    if (this.queue.some(j => j.T.id === id)) return { state: 'queued' };
    return null;
  }

  // Split these songs in the background, in this order (songs already split are skipped). Songs split
  // the older way come after those with no stems at all, and play from the stems they have until then.
  want(tracks, getBuffer, { front = false } = {}) {
    const add = tracks.filter(T => T && (!this.done.has(T.id) || this.redo(T.id)) && this.current?.id !== T.id);
    for (const T of add) {
      const i = this.queue.findIndex(j => j.T.id === T.id);
      if (i >= 0) { if (!front) continue; this.queue.splice(i, 1); }
      const job = { T, getBuffer };
      if (front) this.queue.unshift(job); else this.queue.push(job);
    }
    this.queue.sort((a, b) => this.done.has(a.T.id) - this.done.has(b.T.id));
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
      else if (m.type === 'ready') { this.model.state = 'ready'; this.model.backend = m.backend; if (!m.voice) this.voice = false; this.emit('model'); this.loadWait?.resolve(); }
      else if (m.type === 'progress') { if (this.current?.id === m.id) { this.current.progress = m.progress; this.emit('progress', m.id); } }
      else if (m.type === 'done') { const j = this.jobs.get(m.id); this.jobs.delete(m.id); j?.resolve({ stems: m.stems, v: m.v }); }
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
    this.ensureWorker().postMessage({ type: 'load', modelUrl: via(MODEL_URL), modelSize: MODEL_SIZE, ortUrl: ORT_URL, voiceModel: this.voice ? { graph: { ...VOICE_MODEL.graph, url: via(VOICE_MODEL.graph.url) }, data: { ...VOICE_MODEL.data, url: via(VOICE_MODEL.data.url) } } : null });
    return this.loadP;
  }

  // Shut the models down and give their memory back. They are kept on disk, and start again when needed.
  rest() {
    clearTimeout(this.restT);
    this.worker?.terminate(); this.worker = null;
    const stop = new Error('stopped');
    this.loadWait?.reject(stop); this.loadWait = null; this.loadP = null;
    for (const j of this.jobs.values()) j.reject(stop);
    this.jobs.clear();
    if (this.model.state !== 'error') this.model.state = 'idle';
    this.mem.clear();
    this.emit('rest');
  }

  retry() { if (this.model.state === 'error') { this.model.state = 'idle'; this.rest(); this.pump(); } }

  async pump() {
    if (this.current || !this.enabled || !this.queue.length || this.model.state === 'error') return;
    clearTimeout(this.restT);
    const job = this.queue.shift();
    const T = job.T;
    if (this.done.has(T.id) && !this.redo(T.id)) { this.pump(); return; }
    this.current = { id: T.id, progress: 0 };
    this.emit('progress', T.id);
    try {
      await this.loadModel();
      if (this.done.has(T.id) && !this.redo(T.id)) return;           // the voice model didn't start: what it has is as good
      const buf = await job.getBuffer(T.id);
      const [L, R] = await to44k(buf);
      const id = `${T.id}`;
      const { stems, v } = await new Promise((resolve, reject) => {
        this.jobs.set(id, { resolve, reject });
        const l = L.slice(), r = R.slice();
        this.worker.postMessage({ type: 'separate', id, L: l, R: r }, [l.buffer, r.buffer]);
      });
      try { await this.store(T.id, L, R, stems, v); } catch (e) { await this.erase(T.id); this.done.delete(T.id); throw e; }
      if (this.dropped.has(T.id)) { await this.erase(T.id); return; }
      this.done.add(T.id); if (v >= SPLIT_V) this.old.delete(T.id); else this.old.add(T.id);
      this.emit('done', T.id);
    } catch (e) {
      if (this.dropped.has(T.id)) return;
      console.warn('AI stems failed for', T.name, e);
      if (this.done.has(T.id)) this.old.delete(T.id);                // not again in this visit
      if (this.model.state !== 'error') this.emit(e?.name === 'QuotaExceededError' ? 'full' : 'failed', T.id);
    } finally {
      this.current = null; this.dropped.delete(T.id);
      if (!this.queue.length && this.worker) this.restT = setTimeout(() => { if (!this.current && !this.queue.length) this.rest(); }, REST_MS);
      this.emit('progress', T.id);
      setTimeout(() => this.pump(), 50);
    }
  }

  async store(id, L, R, stems, v = 1) {
    const len = L.length;
    const data = {};
    for (const k of STORED) {
      const s = stems[k];
      data[k] = [toI16(s.L, len), toI16(s.R, len)];
      await db.put('aistems', { sr: SR, len, L: data[k][0], R: data[k][1] }, `${id}|${k}`);
    }
    const peaks = stemPeaks(L, R, stems, len);
    await db.put('aistems', { v, sr: SR, len, peaks, backend: this.model.backend, at: Date.now() }, `${id}|meta`);
    this.peaksById.set(id, peaks);
    this.mem.delete(id);
  }

  remember(id, p) {
    this.mem.delete(id); this.mem.set(id, p);
    while (this.mem.size > KEEP_IN_MEMORY) this.mem.delete(this.mem.keys().next().value);
    clearTimeout(this.memT); this.memT = setTimeout(() => this.mem.clear(), KEEP_MS);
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
    this.done.delete(id); this.old.delete(id); this.mem.delete(id); this.peaksById.delete(id);
    this.queue = this.queue.filter(j => j.T.id !== id);
    if (this.current?.id === id) { this.dropped.add(id); this.rest(); }
    await this.erase(id);
    this.emit('state');
  }
  async erase(id) { for (const k of [...STORED, 'meta']) await db.del('aistems', `${id}|${k}`); }
  // Every song's stems, and what is waiting.
  async forgetAll() {
    this.queue = [];
    if (this.current) this.dropped.add(this.current.id);
    this.rest();
    this.done.clear(); this.old.clear(); this.peaksById.clear();
    await db.clear('aistems');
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
