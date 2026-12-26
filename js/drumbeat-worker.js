// Finds a beat in the drums off the main thread (see drumbeat.js).
import { drumBeat } from './drumbeat.js';

self.onmessage = ({ data: { stems, sr } }) => {
  try { self.postMessage({ beat: drumBeat(stems, sr) }); }
  catch (e) { self.postMessage({ error: String(e?.message || e) }); }
};
