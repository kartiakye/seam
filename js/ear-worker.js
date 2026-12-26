// Runs the listening network off the main thread (see ear.js).
import { Ear } from './ear.js';

let ear = null;
self.onmessage = ({ data: m }) => {
  if (m.data) { ear = new Ear(m.data); return; }
  try {
    const x = ear.hear(m.x, m.sr);
    self.postMessage({ id: m.id, x }, [x.buffer]);
  } catch (e) {
    self.postMessage({ id: m.id, error: String(e?.message || e) });
  }
};
