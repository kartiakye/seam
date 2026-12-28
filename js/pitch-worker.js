// The slow parts of a pitch change, off the main thread (see pitchGrains and pitchSteps in stretch.js):
// working out a song's grains, or playing one channel of it (or of a stem) with them.
import { pitchGrains, pitchSteps } from './stretch.js';

self.onmessage = ({ data: m }) => {
  try {
    if (m.mono) { const grains = pitchGrains(m.mono, m.sr, m.semis); self.postMessage({ grains }, [grains.buffer]); return; }
    const y = new Float32Array(m.n);
    for (const _ of pitchSteps(m.x, m.x0, m.sr, m.grains, y, m.s0)); // eslint-disable-line no-unused-vars
    self.postMessage({ y }, [y.buffer]);
  } catch (e) { self.postMessage({ error: String(e?.message || e) }); }
};
