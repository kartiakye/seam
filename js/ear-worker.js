// Measures a song's sound off the main thread (see ear.js).
import { measure } from './ear.js';

self.onmessage = ({ data: { id, x, sr } }) => {
  try {
    const r = measure(x, sr);
    self.postMessage({ id, r }, [r.m.buffer]);
  } catch (e) {
    self.postMessage({ id, error: String(e?.message || e) });
  }
};
