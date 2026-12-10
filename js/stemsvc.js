// Splits song regions into stems on demand, in a worker, and keeps recent results.
// Only the parts playback needs are split: a transition window, or the next few seconds of a
// library preview. Results are AudioBuffers keyed by song and sample range.
// When a song has AI stems (aistems.js), those are used instead of the quick signal split.
import { splitRegion, regionSlice, STEMS } from './stems.js';

const KEEP = 24;   // regions kept in memory

export class StemService {
  constructor(ai = null) {
    this.ai = ai;             // AiStems, if available
    this.cache = new Map();   // key -> Promise<{s0, s1, bufs, ai}>
    this.worker = null;
    this.noWorker = false;
    this.jobs = new Map();
    this.seq = 0;
  }

  // Stems of track `id` (decoded as `buf`) for song samples [s0, s1). Resolves to
  // { s0, s1, bufs: {drums, bass, vocals, other} } with stereo AudioBuffers of length s1 - s0.
  get(ctx, id, buf, s0, s1, onProgress = null) {
    s0 = Math.max(0, Math.floor(s0)); s1 = Math.min(buf.length, Math.ceil(s1));
    const useAi = !!this.ai?.has(id);
    const key = `${useAi ? 'ai' : 'sig'}|${id}|${buf.sampleRate}|${s0}|${s1}`;
    if (this.cache.has(key)) {
      const p = this.cache.get(key);
      this.cache.delete(key); this.cache.set(key, p);
      return p;
    }
    const chans = [buf.getChannelData(0), buf.getChannelData(buf.numberOfChannels > 1 ? 1 : 0)];
    const split = useAi
      ? this.ai.region(id, s0, s1, buf.sampleRate).then(st => {
        // other = the song minus the AI's drums, bass and vocals: the four always add up exactly
        const n = s1 - s0, oL = new Float32Array(n), oR = new Float32Array(n);
        for (let t = 0; t < n; t++) {
          oL[t] = chans[0][s0 + t] - st.drums.L[t] - st.bass.L[t] - st.vocals.L[t];
          oR[t] = chans[1][s0 + t] - st.drums.R[t] - st.bass.R[t] - st.vocals.R[t];
        }
        return { ...st, other: { L: oL, R: oR } };
      }).catch(e => {
        console.warn('AI stems unavailable, using the quick split', e);
        const sl = regionSlice(chans, buf.sampleRate, s0, s1);
        return this.run({ L: sl.L, R: sl.R, sr: buf.sampleRate, offset: sl.offset, s0, s1 }, onProgress);
      })
      : (() => { const sl = regionSlice(chans, buf.sampleRate, s0, s1); return this.run({ L: sl.L, R: sl.R, sr: buf.sampleRate, offset: sl.offset, s0, s1 }, onProgress); })();
    const p = split.then(st => {
      const bufs = {};
      for (const k of STEMS) {
        const b = ctx.createBuffer(2, s1 - s0, buf.sampleRate);
        b.copyToChannel(st[k].L, 0); b.copyToChannel(st[k].R, 1);
        bufs[k] = b;
      }
      return { s0, s1, bufs, ai: useAi };
    });
    p.catch(() => this.cache.delete(key));
    this.cache.set(key, p);
    while (this.cache.size > KEEP) this.cache.delete(this.cache.keys().next().value);
    return p;
  }

  // Forget cached regions of a song (its AI stems just became ready).
  drop(id) { for (const k of [...this.cache.keys()]) if (k.split('|')[1] === String(id)) this.cache.delete(k); }

  // Already split? (synchronous peek, for the offline renderer and tests)
  has(id, buf, s0, s1) {
    const r = `${id}|${buf.sampleRate}|${Math.max(0, Math.floor(s0))}|${Math.min(buf.length, Math.ceil(s1))}`;
    return this.cache.has('ai|' + r) || this.cache.has('sig|' + r);
  }

  run(job, onProgress) {
    if (!this.worker && !this.noWorker) {
      try {
        this.worker = new Worker(new URL('./stems-worker.js', import.meta.url), { type: 'module' });
        this.worker.onmessage = e => {
          const j = this.jobs.get(e.data.id);
          if (!j) return;
          if (e.data.progress != null) { j.onProgress?.(e.data.progress); return; }
          this.jobs.delete(e.data.id);
          if (e.data.error) j.reject(new Error(e.data.error)); else j.resolve(e.data.stems);
        };
        this.worker.onerror = e => {
          console.warn('Stem worker failed, splitting on the main thread', e.message);
          this.noWorker = true; this.worker = null;
          const pending = [...this.jobs.values()];
          this.jobs.clear();
          for (const j of pending) this.runHere(j.job, j.onProgress).then(j.resolve, j.reject);
        };
      } catch (e) { this.noWorker = true; }
    }
    if (this.noWorker) return this.runHere(job, onProgress);
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.jobs.set(id, { resolve, reject, onProgress, job });
      this.worker.postMessage({ id, ...job }); // copies: the job keeps its arrays for a retry
    });
  }

  async runHere(job, onProgress) {
    await new Promise(r => setTimeout(r, 0));
    return splitRegion(job.L, job.R, job.sr, job.offset, job.s0, job.s1, onProgress);
  }
}
