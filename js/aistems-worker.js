// AI stem separation off the main thread: Meta's HTDemucs (MIT) as ONNX, run with ONNX Runtime Web
// on WebGPU where the browser has it, otherwise on WebAssembly. The model (~172 MB) downloads once
// and is kept in the browser's Cache Storage.
import { DemucsProcessor } from './vendor/demucs/processor.js';

let proc = null, loading = null, backend = null;

async function cachedModel(url, onProgress) {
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
  const blob = new Blob(parts);
  if (cache) { try { await cache.put(url, new Response(blob)); } catch (e) { console.warn('Could not keep the model for next time', e); } }
  return blob.arrayBuffer();
}

async function load({ modelUrl, ortUrl }) {
  const ort = await import(ortUrl);
  ort.env.wasm.wasmPaths = ortUrl.replace(/[^/]+$/, '');
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
  const model = await cachedModel(modelUrl, (got, total, cached) => postMessage({ type: 'download', got, total, cached }));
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
  postMessage({ type: 'ready', backend });
}

self.onmessage = async e => {
  const m = e.data;
  try {
    if (m.type === 'load') {
      loading = loading || load(m);
      await loading;
    } else if (m.type === 'separate') {
      if (!proc) await loading;
      proc.onProgress = ({ progress }) => postMessage({ type: 'progress', id: m.id, progress });
      const st = await proc.separate(m.L, m.R);
      const out = {}, transfer = [];
      for (const k of ['drums', 'bass', 'vocals']) { out[k] = { L: st[k].left, R: st[k].right }; transfer.push(st[k].left.buffer, st[k].right.buffer); }
      postMessage({ type: 'done', id: m.id, stems: out }, transfer);
    }
  } catch (err) {
    loading = m.type === 'load' ? null : loading;
    postMessage({ type: 'error', id: m.id, stage: m.type, message: String(err?.message || err) });
  }
};
