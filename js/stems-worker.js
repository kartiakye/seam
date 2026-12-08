// Runs the stem split off the main thread so playback and the UI stay smooth.
import { splitRegion } from './stems.js';

self.onmessage = e => {
  const { id, L, R, sr, offset, s0, s1 } = e.data;
  try {
    const st = splitRegion(L, R, sr, offset, s0, s1, p => self.postMessage({ id, progress: p }));
    const transfer = [];
    for (const s of Object.values(st)) transfer.push(s.L.buffer, s.R.buffer);
    self.postMessage({ id, stems: st }, transfer);
  } catch (err) {
    self.postMessage({ id, error: String(err?.message || err) });
  }
};
