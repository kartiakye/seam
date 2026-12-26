// Listens again for the beat of songs an older version of Seam listened to, and looks for one in the
// drums of songs that still seem to have none, once their AI stems are ready.
import { gridOk } from './timeline.js';
import { BEAT_V, monoOf } from './beat.js';

const SR = 11025;

// Song samples as mono at 11 kHz: drums, bass, and what is left of the mix without the vocals.
function mono(stems, len, buffer) {
  const n = Math.floor(len / 4), out = {};
  for (const k of ['vocals', 'drums', 'bass']) {
    const [l, r] = stems[k], x = out[k] = new Float32Array(n);
    for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < 4; j++) s += l[4 * i + j] + r[4 * i + j]; x[i] = s / 262136; }
  }
  const L = buffer.getChannelData(0), R = buffer.getChannelData(Math.min(1, buffer.numberOfChannels - 1)), k = buffer.sampleRate / SR;
  const x = out.other = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    const a = Math.floor(i * k);
    for (let j = 0; j < 4; j++) s += (L[a + j] || 0) + (R[a + j] || 0);
    x[i] = s / 8 - out.vocals[i] - out.drums[i] - out.bass[i];
  }
  delete out.vocals;
  return out;
}

export class DrumBeats {
  // onBeat(T, beat): beat is { bpm, firstBeat, conf }, or null if there is none to be found.
  constructor(engine, onBeat) { this.engine = engine; this.onBeat = onBeat; this.failed = new Set(); this.running = null; }

  run(tracks) { return (this.running = (this.running || Promise.resolve()).then(() => this.work(tracks))); }
  async work(tracks) {
    const whole = T => T.beatV !== BEAT_V, drums = T => !gridOk(T) && T.drumsV !== BEAT_V && this.engine.ai.has(T.id);
    const wants = T => T && T.gridBy !== 'hand' && !this.failed.has(T.id) && (whole(T) || drums(T));
    const todo = [...new Set(tracks)].filter(wants);
    if (!todo.length) return;
    const w = new Worker(new URL('./drumbeat-worker.js', import.meta.url), { type: 'module' });
    try {
      for (const T of todo) {
        try {
          const ask = (stems, sr) => new Promise((resolve, reject) => {
            w.onmessage = ({ data: d }) => (d.error ? reject(new Error(d.error)) : resolve(d.beat));
            w.onerror = e => reject(new Error(e.message || 'the beat finder stopped'));
            w.postMessage({ stems, sr }, Object.values(stems).map(x => x.buffer));
          });
          if (wants(T) && whole(T)) {
            const { x, sr } = monoOf(await this.engine.getBuffer(T.id)), beat = await ask({ song: x }, sr);
            T.beatV = BEAT_V;
            this.onBeat(T, beat);
          }
          if (wants(T) && drums(T)) {
            const { len, data } = await this.engine.ai.load(T.id), beat = await ask(mono(data, len, await this.engine.getBuffer(T.id)), SR);
            T.drumsV = BEAT_V;
            this.onBeat(T, beat);
          }
        } catch (e) { console.warn('could not find the beat of', T.name, e); this.failed.add(T.id); }
      }
    } finally { w.terminate(); }
  }
}
