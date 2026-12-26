// Works out the grains of a pitch change off the main thread (see pitchGrains in stretch.js).
import { pitchGrains } from './stretch.js';

self.onmessage = ({ data: { id, mono, sr, semis } }) => {
  try { const grains = pitchGrains(mono, sr, semis); self.postMessage({ id, grains }, [grains.buffer]); }
  catch (e) { self.postMessage({ id, error: String(e?.message || e) }); }
};
