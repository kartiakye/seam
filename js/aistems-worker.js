// AI stem separation off the main thread, with ONNX Runtime Web. In two steps where the graphics chip
// allows it: a model that only knows voices takes the voice out (vocalsep.js), then Meta's HTDemucs
// splits what is left into drums, bass and the rest, with no voice there to leak into them. Without
// that, HTDemucs does it all, on WebAssembly if need be. Models download once and stay in the
// browser's Cache Storage.
import { voiceOf } from './vocalsep.js';
import { DemucsProcessor } from './vendor/demucs/processor.js';

let proc = null, voice = null, loading = null, backend = null;

async function cachedModel(url, onProgress, size = 0) {
  let cache = null;
  try { cache = await caches.open('seam-models-v1'); } catch (e) { /* no Cache Storage: download each visit */ }
  const hit = cache && await cache.match(url);
  if (hit) { onProgress(1, 1, true); return hit.arrayBuffer(); }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Model download failed (${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  const rd = res.body.getReader();
  const parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    parts.push(value); got += value.length;
    onProgress(got, total, false);
  }
  if (size && got !== size) throw new Error('The model download is incomplete');
  const blob = new Blob(parts);
  if (cache) { try { await cache.put(url, new Response(blob)); } catch (e) { console.warn('Could not keep the model for next time', e); } }
  return blob.arrayBuffer();
}

// How many bytes of these files ({ url: size }) are still to come.
async function missing(files) {
  let n = 0;
  try { const c = await caches.open('seam-models-v1'); for (const [url, size] of Object.entries(files)) if (!(await c.match(url))) n += size; } catch (e) { n = Object.values(files).reduce((a, b) => a + b, 0); }
  return n;
}

// In the Mac app: the same models and steps, but the app itself does it all (mac/split.swift), which is faster
// and leaves this page's memory alone.
const IN_APP = location.protocol === 'seam:';
async function loadInApp({ modelUrl, modelSize, voiceModel }) {
  const files = [[modelUrl, modelSize], [voiceModel.graph.url, voiceModel.graph.size], [voiceModel.data.url, voiceModel.data.size]], todo = [];
  for (const [url, size] of files) if (!(await fetch(url, { method: 'HEAD' })).ok) todo.push([url, size]);
  const total = todo.reduce((n, [, size]) => n + size, 0);
  let got = 0;
  for (const [url] of todo) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Model download failed (${res.status})`);
    for (const rd = res.body.getReader();;) { const { done, value } = await rd.read(); if (done) break; got += value.length; postMessage({ type: 'download', got, total, cached: false }); }
  }
  backend = 'mac';
  postMessage({ type: 'ready', backend, voice: true });
}
async function splitInApp({ id, L, R }) {
  const n = L.length, song = new Float32Array(2 * n);
  song.set(L); song.set(R, n);
  const res = await fetch('/_split', { method: 'POST', body: song.buffer });
  if (!res.ok) throw new Error(`the app answered ${res.status}`);
  // Numbers: progress, then 2 and the stems, or -1 and what went wrong (see mac/main.swift).
  const all = new Uint8Array(6 * n * 4), rest = [], rd = res.body.getReader();
  let state = 0, at = 0, few = new Uint8Array(0);
  for (;;) {
    let { done, value: v } = await rd.read();
    if (done) break;
    if (!state) {
      if (few.length) { const j = new Uint8Array(few.length + v.length); j.set(few); j.set(v, few.length); v = j; few = new Uint8Array(0); }
      let i = 0;
      while (!state && i + 4 <= v.length) { const x = new DataView(v.buffer, v.byteOffset + i, 4).getFloat32(0, true); i += 4; if (x > 1 || x < 0) state = x; else postMessage({ type: 'progress', id, progress: x }); }
      v = v.slice(i);
      if (!state) { few = v; continue; }
    }
    if (state < 0) rest.push(v); else { all.set(v, at); at += v.length; }
  }
  if (state < 0) throw new Error(await new Blob(rest).text());
  if (at !== all.length) throw new Error('the split was cut short');
  const part = i => new Float32Array(all.buffer.slice(i * n * 4, (i + 1) * n * 4));
  const out = Object.fromEntries(['drums', 'bass', 'vocals'].map((k, i) => [k, { L: part(2 * i), R: part(2 * i + 1) }]));
  postMessage({ type: 'done', id, stems: out, v: 2 }, Object.values(out).flatMap(s => [s.L.buffer, s.R.buffer]));
}

async function load({ modelUrl, modelSize, ortUrl, voiceModel }) {
  const ort = await import(ortUrl);
  ort.env.wasm.wasmPaths = ortUrl.replace(/[^/]+$/, '');
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
  // One download bar for all the files that aren't here yet.
  const total = await missing({ [modelUrl]: modelSize, ...(voiceModel && { [voiceModel.graph.url]: voiceModel.graph.size, [voiceModel.data.url]: voiceModel.data.size }) });
  const got = {}, seen = url => (n, all, cached) => { got[url] = cached ? 0 : n; postMessage({ type: 'download', got: Object.values(got).reduce((a, b) => a + b, 0), total: total || all, cached }); };
  if (voiceModel) {
    try {
      const [graph, data] = await Promise.all([voiceModel.graph, voiceModel.data].map(f => cachedModel(f.url, seen(f.url), f.size)));
      const s = await ort.InferenceSession.create(graph, { executionProviders: [{ name: 'webgpu', storageBufferCacheMode: 'simple' }], graphOptimizationLevel: 'all', externalData: [{ path: voiceModel.data.name, data }] });
      voice = async S => { const r = await s.run({ stft_repr: new ort.Tensor('float32', S, [1, 2050, 1100, 2]) }), m = r.masks.data; r.masks.dispose(); return m; };
    } catch (e) { console.warn('The voice model is not available, so one model splits everything', e); voice = null; }
  }
  const model = await cachedModel(modelUrl, seen(modelUrl));
  postMessage({ type: 'status', status: 'starting' });
  const tryWith = async eps => {
    const p = new DemucsProcessor({ ort, sessionOptions: { executionProviders: eps, graphOptimizationLevel: 'basic' } });
    await p.loadModel(model.slice(0)); // a copy: a failed WebGPU attempt may detach it
    return p;
  };
  if (navigator.gpu) {
    try { proc = await tryWith(['webgpu']); backend = 'webgpu'; } catch (e) { console.warn('WebGPU session failed, using WebAssembly', e); }
  }
  if (!proc) { proc = await tryWith(['wasm']); backend = 'wasm'; }
  postMessage({ type: 'ready', backend, voice: !!voice });
}

self.onmessage = async e => {
  const m = e.data;
  try {
    if (m.type === 'load') {
      loading = loading || (IN_APP ? loadInApp : load)(m);
      await loading;
    } else if (m.type === 'separate') {
      if (IN_APP) { await loading; return await splitInApp(m); }
      if (!proc) await loading;
      const tell = (from, to) => p => postMessage({ type: 'progress', id: m.id, progress: from + (to - from) * p });
      let v = null;
      if (voice) {
        v = await voiceOf(m.L, m.R, voice, tell(0, 0.35));
        for (const c of ['L', 'R']) for (let i = 0; i < v[c].length; i++) m[c][i] -= v[c][i];   // the song without its voice
      }
      const on = tell(v ? 0.35 : 0, 1);
      proc.onProgress = ({ progress }) => on(progress);
      const st = await proc.separate(m.L, m.R);
      const out = {}, transfer = [];
      for (const k of ['drums', 'bass', 'vocals']) { out[k] = k === 'vocals' && v ? v : { L: st[k].left, R: st[k].right }; transfer.push(out[k].L.buffer, out[k].R.buffer); }
      postMessage({ type: 'done', id: m.id, stems: out, v: v ? 2 : 1 }, transfer);
    }
  } catch (err) {
    loading = m.type === 'load' ? null : loading;
    postMessage({ type: 'error', id: m.id, stage: m.type, message: String(err?.message || err) });
  }
};
