// Two-deck playback renderer. Nothing is pre-mixed: each song is played live through
//   clips (normal / pitch-locked stretch / loop) [-> per-stem volumes, inside windows that use
//   stems] -> 3-band isolator EQ -> resonant HP + LP
//   -> effect send (outgoing deck) -> dry -> volume -> loudness match -> sum -> limiter.
// All automation is scheduled on the audio clock. The same graph code renders offline for tests.
import * as db from './db.js';
import { posAt, rateAt } from './timeline.js';
import { evalCurve, MAP, PARAMS, STEM_PARAM, usesStems } from './curves.js';
import { wsola, wsolaReplay } from './stretch.js';
import { STEMS } from './stems.js';
import { StemService } from './stemsvc.js';
import { AiStems } from './aistems.js';

export const TARGET_LUFS = -11;
const XF = 0.012;           // clip crossfade, seconds
const LOOP_XF = 0.004;      // loop jump crossfade
const CACHE_SIZE = 5;
const AUTO_RATE = 200;      // automation points per second

export const loudGain = T => (T.lufs == null ? 1 : Math.max(0.35, Math.min(2, Math.pow(10, (TARGET_LUFS - T.lufs) / 20))));

// Value of param `key` for voice v at mix time t (incoming window uses the B curve, outgoing the A curve).
export function paramAt(v, key, t) {
  const u = (seg) => Math.max(0, Math.min(1, (t - seg.start) / seg.dur));
  if (v.out && t >= v.out.start) return evalCurve(v.out.curves[key].a, u(v.out));
  if (v.in) return evalCurve(v.in.curves[key].b, u(v.in));
  return PARAMS[key].neutral;
}

// ---------- buffers that depend on the transition ----------
const stretchCache = new Map();
function stretched(ctx, buf, v) {
  const dur = v.D0 + v.R + 2 * XF;
  const key = `${v.track.id}|${v.p0.toFixed(4)}|${v.r0.toFixed(6)}|${(v.rho ?? 1).toFixed(6)}|${v.D0.toFixed(4)}|${v.R.toFixed(4)}|${buf.sampleRate}`;
  if (stretchCache.has(key)) return stretchCache.get(key);
  const chans = [];
  for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
  const plan = [];
  const out = wsola(chans, buf.sampleRate, v.p0, t => rateAt(v, v.Ts + t), dur, plan);
  const b = ctx.createBuffer(out.length, out[0].length, buf.sampleRate);
  out.forEach((x, c) => b.copyToChannel(x, c));
  const entry = { buf: b, plan, key, stems: new Map() };
  stretchCache.set(key, entry);
  while (stretchCache.size > 6) stretchCache.delete(stretchCache.keys().next().value);
  return entry;
}
const stretchedBuffer = (ctx, buf, v) => stretched(ctx, buf, v).buf;

// A song whose tempo was changed plays, after its intro, at a steady speed rho with its key kept:
// the part it plays from mix time a to its end is rendered once with WSOLA and cached.
const tempoCache = new Map();
export const steadyFrom = v => (Math.abs(v.r0 - (v.rho ?? 1)) > 1e-4 ? v.Ts + v.D0 + v.R : v.Ts);
function tempoed(ctx, buf, v, a = steadyFrom(v)) {
  const rho = v.rho ?? 1, sr = buf.sampleRate;
  const p0 = Math.max(0, posAt(v, a) - 0.05), p1 = Math.min(buf.duration, posAt(v, v.end) + 0.1);
  const key = `${v.track.id}|${rho.toFixed(6)}|${p0.toFixed(3)}|${p1.toFixed(3)}|${sr}`;
  if (tempoCache.has(key)) return tempoCache.get(key);
  const chans = [];
  for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
  const plan = [];
  const out = wsola(chans, sr, p0, () => rho, Math.max(0.05, (p1 - p0) / rho) + 2 * XF, plan);
  const b = ctx.createBuffer(out.length, out[0].length, sr);
  out.forEach((x, c) => b.copyToChannel(x, c));
  const entry = { buf: b, plan, p0, rho, stems: new Map() };
  tempoCache.set(key, entry);
  while (tempoCache.size > 3) tempoCache.delete(tempoCache.keys().next().value);
  return entry;
}
export const prepareTempo = (ctx, buf, v) => { if (Math.abs((v.rho ?? 1) - 1) > 1e-4) tempoed(ctx, buf, v); };

// A stem region of a tempo-changed song: the grains that cover it, replayed on the stem.
// Returns the stem buffer and g0, the output sample (of the tempo buffer) it starts at.
function tempoStem(ctx, entry, st, k) {
  const key = `${st.s0}|${st.s1}|${k}`;
  if (entry.stems.has(key)) return entry.stems.get(key);
  const sb = st.bufs[k], sr = sb.sampleRate, N = 2048 * Math.max(1, Math.round(sr / 44100));
  const sub = [];
  let g0 = null;
  for (let q = 0; q < entry.plan.length; q += 2) {
    const g = entry.plan[q], src = entry.plan[q + 1];
    if (src + N <= st.s0 || src >= st.s1) continue;
    if (g0 == null) g0 = g;
    sub.push(g - g0, src);
  }
  g0 = g0 ?? 0;
  const dur = sub.length ? (sub[sub.length - 2] + N) / sr : 0.05;
  const out = wsolaReplay([sb.getChannelData(0), sb.getChannelData(1)], sr, st.s0, sub, dur);
  const b = ctx.createBuffer(2, out[0].length, sr);
  out.forEach((x, c) => b.copyToChannel(x, c));
  const res = { buf: b, g0 };
  entry.stems.set(key, res);
  return res;
}

// A stem of a stretched intro: the same grains the full mix used, replayed on the stem.
function stretchedStem(ctx, entry, st, k, outDur) {
  const key = `${st.s0}|${st.s1}|${k}`;
  if (entry.stems.has(key)) return entry.stems.get(key);
  const sb = st.bufs[k];
  const out = wsolaReplay([sb.getChannelData(0), sb.getChannelData(1)], sb.sampleRate, st.s0, entry.plan, outDur);
  const b = ctx.createBuffer(2, out[0].length, sb.sampleRate);
  out.forEach((x, c) => b.copyToChannel(x, c));
  entry.stems.set(key, b);
  return b;
}

// The song regions a voice needs split into stems: one per window whose stem curves aren't flat.
// Returns [{side, a, b (mix time), s0, s1 (song samples)}].
export function stemRegions(v, sr) {
  const out = [];
  for (const side of ['in', 'out']) {
    const seg = v[side];
    if (!seg || !usesStems(seg.curves, side === 'in' ? 'b' : 'a')) continue;
    const a = seg.start, b = seg.start + seg.dur;
    const pa = posAt(v, a);
    const pb = side === 'out' && seg.loop ? pa + seg.dur * rateAt(v, a) : posAt(v, b);
    out.push({ side, a, b, s0: Math.max(0, Math.floor((pa - 0.08) * sr)), s1: Math.ceil((Math.min(v.track.duration, pb) + 0.12) * sr) });
  }
  return out;
}

// Loop map: from the window start, replay `beats` beats of A until the window ends.
// Loop halving halves the loop each time half of the remaining window has passed.
export function loopBuffer(ctx, buf, p, beatSec, dur, loop) {
  const sr = buf.sampleRate;
  const n = Math.ceil((dur + 2 * XF) * sr);
  const xf = Math.round(LOOP_XF * sr);
  const plan = [];   // [outStart, outEnd, loopLenSamples]
  const minL = beatSec / 4 * sr;
  let a = 0, L = loop.beats * beatSec * sr;
  while (a < n) {
    const last = !loop.halving || L <= minL + 1;
    const span = last ? n - a : Math.max(Math.round(L), Math.round((n - a) / 2));
    plan.push([a, Math.min(n, a + span), Math.max(1, Math.round(L))]);
    a += span; L = Math.max(minL, L / 2);
  }
  const s0 = Math.round(p * sr);
  const out = [];
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const x = buf.getChannelData(c), y = new Float32Array(n);
    let prev = s0 - 1, jumpAt = -Infinity, cont = 0;
    for (const [a0, b0, Ln] of plan) {
      for (let i = a0; i < b0; i++) {
        const src = s0 + (i - a0) % Ln;
        if (src !== prev + 1) { jumpAt = i; cont = prev + 1; }   // a jump back: crossfade from the continuation
        let v = x[src] || 0;
        const k = i - jumpAt;
        if (k < xf) { const w = 0.5 - 0.5 * Math.cos(Math.PI * (k + 1) / (xf + 1)); v = v * w + (x[cont + k] || 0) * (1 - w); } // raised-cosine: no kink
        y[i] = v;
        prev = src;
      }
    }
    out.push(y);
  }
  const b = ctx.createBuffer(out.length, n, sr);
  out.forEach((y, c) => b.copyToChannel(y, c));
  return b;
}

let noiseBuf = null;
function noise(ctx) {
  if (!noiseBuf || noiseBuf.sampleRate !== ctx.sampleRate) {
    const n = ctx.sampleRate * 2;
    noiseBuf = ctx.createBuffer(1, n, ctx.sampleRate);
    const d = noiseBuf.getChannelData(0);
    for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
  }
  return noiseBuf;
}
// Freeverb (Jezar's design) built from Web Audio nodes: 8 damped feedback combs in parallel,
// then 4 allpasses in series, per channel, with the right channel's delays spread slightly.
// Room 0.8, damp 0.5. Unlike a ConvolverNode it renders the same every time, offline too.
const COMBS = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617], APS = [556, 441, 341, 225], SPREAD = 23;
export function freeverb(ctx, { room = 0.8, damp = 0.5 } = {}) {
  const sc = ctx.sampleRate / 44100;
  const fb = room * 0.28 + 0.7, d = damp * 0.4;
  const input = ctx.createGain(); input.gain.value = 0.015 * 2;     // Freeverb's fixed input gain, both channels summed
  const mono = ctx.createGain(); mono.channelCount = 1; mono.channelCountMode = 'explicit'; mono.channelInterpretation = 'speakers';
  input.connect(mono);
  const merge = ctx.createChannelMerger(2);
  const output = ctx.createGain(); output.gain.value = 1.5;        // half Freeverb's wet scale: a wash, not a wall
  for (let ch = 0; ch < 2; ch++) {
    const combSum = ctx.createGain();
    for (const n of COMBS) {
      const dl = ctx.createDelay(1); dl.delayTime.value = (n + ch * SPREAD) * sc / ctx.sampleRate;
      const lp = ctx.createIIRFilter([1 - d], [1, -d]);             // the comb's damping one-pole
      const g = ctx.createGain(); g.gain.value = fb;
      mono.connect(dl); dl.connect(combSum);
      dl.connect(lp).connect(g).connect(dl);
    }
    let node = combSum;
    for (const n of APS) {                                         // Freeverb's allpass, g = 0.5
      const sum = ctx.createGain(), dl = ctx.createDelay(1), fbg = ctx.createGain(), ff = ctx.createGain(), out = ctx.createGain();
      dl.delayTime.value = (n + ch * SPREAD) * sc / ctx.sampleRate;
      fbg.gain.value = 0.5; ff.gain.value = -1;                     // Freeverb: out = delayed - in
      node.connect(sum); sum.connect(dl); dl.connect(fbg).connect(sum);
      dl.connect(out); node.connect(ff).connect(out);
      node = out;
    }
    node.connect(merge, 0, ch);
  }
  merge.connect(output);
  return { input, output };
}

// ---------- the deck graph ----------
// Schedules one voice into `out`. toCtx maps mix time -> context time. Returns stoppable nodes.
// stems: regions from stemRegions() with their split ({..., s0, bufs}); inside those windows the
// song plays as four stems, each through its own automated volume.
// live: optional { levels: {stem: 0..1}, nodes: {stem: [GainNode]} } for a deck's live stem levels.
export function scheduleVoice(ctx, out, v, buf, { toCtx, startT, stopT, stems = [], live = null }) {
  if (stopT <= startT) return [];
  const nodes = [];
  // q is linear. Web Audio reads lowpass/highpass Q in dB, so convert (Butterworth 0.707 = -3 dB).
  const bq = (type, f, q = Math.SQRT1_2) => {
    const n = ctx.createBiquadFilter(); n.type = type; n.frequency.value = f;
    n.Q.value = type === 'lowpass' || type === 'highpass' ? 20 * Math.log10(q) : q;
    return n;
  };
  const gain = (g = 1) => { const n = ctx.createGain(); n.gain.value = g; return n; };

  // 3-band Linkwitz-Riley 4th-order isolator (low < 200 Hz < mid < 2.5 kHz < high), flat when all at 1.
  const input = gain();
  const gLow = gain(), gMid = gain(), gHigh = gain();
  const sum = gain();
  input.connect(bq('lowpass', 200)).connect(bq('lowpass', 200)).connect(bq('allpass', 2500)).connect(gLow).connect(sum);
  const rest = bq('highpass', 200); input.connect(rest);
  const rest2 = bq('highpass', 200); rest.connect(rest2);
  rest2.connect(bq('lowpass', 2500)).connect(bq('lowpass', 2500)).connect(gMid).connect(sum);
  rest2.connect(bq('highpass', 2500)).connect(bq('highpass', 2500)).connect(gHigh).connect(sum);

  // Per-stem volumes, only built when a window uses stems.
  const gStem = {};
  if (stems.length) for (const k of STEMS) {
    gStem[k] = gain();
    if (live) { const g = gain(live.levels[k] ?? 1); gStem[k].connect(g).connect(input); (live.nodes[k] ||= []).push(g); }
    else gStem[k].connect(input);
  }

  // Resonant HP then LP.
  const hp = bq('highpass', 20, 1.1), lp = bq('lowpass', 20000, 1.1);
  sum.connect(hp).connect(lp);

  const dry = gain(), vol = gain(), loud = gain(loudGain(v.track));
  lp.connect(dry).connect(vol).connect(loud).connect(out);

  // Effect send (outgoing deck only), pre-fader so "out" styles keep ringing.
  const fx = v.out?.fx;
  let send = null, gate = null;
  if (fx) {
    send = gain(0); gate = gain(1);
    const wetLoud = gain(loudGain(v.track));
    lp.connect(send);
    const beatSec = v.out.beat;
    if (fx.kind === 'reverb') {
      const rv = freeverb(ctx);
      send.connect(rv.input); rv.output.connect(gate);
    } else {
      const taps = fx.kind === 'delay' ? 1 : 6;
      for (let k = 1; k <= taps; k++) {
        const d = ctx.createDelay(8);
        d.delayTime.value = Math.min(7.9, k * fx.beats * beatSec);
        send.connect(d).connect(gain(fx.kind === 'delay' ? 0.7 : 0.7 * Math.pow(0.68, k - 1))).connect(gate);
      }
    }
    gate.connect(wetLoud).connect(out);
    if (!fx.tail) {
      const end = toCtx(v.out.start + v.out.dur);
      gate.gain.setValueAtTime(1, Math.max(ctx.currentTime, end - 0.05));
      gate.gain.linearRampToValueAtTime(0, end);
    }
  }

  // Noise riser over the outgoing deck.
  if (v.out && v.out.curves.noise.a.some(p => p.v > 0)) {
    const ns = ctx.createBufferSource(); ns.buffer = noise(ctx); ns.loop = true;
    const bp = bq('bandpass', 500, 1.4), ng = gain(0);
    ns.connect(bp).connect(ng).connect(out);
    const s = Math.max(v.out.start, startT), e = v.out.start + v.out.dur;
    if (e > s) {
      curve(ng.gain, v, 'noise', MAP.noise, s, Math.min(e, stopT + 0.01));
      curveRaw(bp.frequency, s, Math.min(e, stopT + 0.01), t => 400 * Math.pow(20, Math.min(1, (t - v.out.start) / v.out.dur)));
      ns.start(toCtx(s)); ns.stop(toCtx(Math.min(e, stopT + 0.01)));
      nodes.push(ns);
    }
  }

  function curveRaw(param, a, b, f) {
    const n = Math.max(2, Math.ceil((b - a) * AUTO_RATE));
    const arr = new Float32Array(n);
    for (let i = 0; i < n; i++) arr[i] = f(a + (b - a) * i / (n - 1));
    try { param.setValueCurveAtTime(arr, toCtx(a), b - a); } catch (e) { console.warn('automation skipped', e); }
  }
  function curve(param, vv, key, map, a, b) { curveRaw(param, a, b, t => map(paramAt(vv, key, t))); }

  // Automate every param through each window it takes part in.
  const windows = [];
  if (v.in) windows.push([v.in.start, v.in.start + v.in.dur]);
  if (v.out) windows.push([v.out.start, v.out.start + v.out.dur]);
  const binds = [[vol.gain, 'vol', MAP.gain], [gLow.gain, 'low', MAP.gain], [gMid.gain, 'mid', MAP.gain], [gHigh.gain, 'high', MAP.gain],
    [lp.frequency, 'lp', MAP.lp], [hp.frequency, 'hp', MAP.hp], [dry.gain, 'dry', MAP.gain]];
  if (send) binds.push([send.gain, 'fx', MAP.gain]);
  for (const k of Object.keys(gStem)) binds.push([gStem[k].gain, STEM_PARAM[k], MAP.gain]);
  for (const [param, key, map] of binds) {
    param.value = map(paramAt(v, key, startT));
    let lastEnd = -Infinity;
    for (let [a, b] of windows) {
      a = Math.max(a, startT, lastEnd); b = Math.min(b, stopT + 0.05);
      if (b - a < 0.005) continue;
      curve(param, v, key, map, a, b);
      lastEnd = b;
    }
  }

  // Clips: stretched intro, normal playback, loop map. Each fades a few ms at its edges.
  const clips = [];
  const tJ = steadyFrom(v);
  const sr = buf.sampleRate;
  const rho = v.rho ?? 1;
  // The steady part: the song itself, or (tempo changed) its key-locked tempo buffer.
  const steady = a => {
    if (Math.abs(rho - 1) <= 1e-4) return { buf, a, b: v.end, off: t => posAt(v, t), rate: 1, stem: (st, k) => ({ buf: st.bufs[k], off: t => posAt(v, t) - st.s0 / sr }) };
    const e = tempoed(ctx, buf, v, a);
    const q = t => (posAt(v, t) - e.p0) / rho;
    return { buf: e.buf, a, b: v.end, off: q, rate: 1, tempo: e,
      stem: (st, k) => { const x = tempoStem(ctx, e, st, k); return { buf: x.buf, off: t => q(t) - x.g0 / sr, g0: x.g0 }; } };
  };
  if (tJ > v.Ts && startT < tJ) {
    const entry = stretched(ctx, buf, v);
    clips.push({ buf: entry.buf, a: v.Ts, b: tJ, off: t => t - v.Ts, rate: 1,
      stem: (st, k, b) => ({ buf: stretchedStem(ctx, entry, st, k, b - v.Ts + 2 * XF), off: t => t - v.Ts }) });
  }
  const main = steady(tJ);
  clips.push(main);
  const loop = v.out?.loop;
  if (loop) {
    const ls = v.out.start, le = v.out.start + v.out.dur;
    for (const c of clips) c.b = Math.min(c.b, ls);
    const pl = posAt(v, ls), rl = rateAt(v, ls), beat = 60 / v.track.bpm;
    if (main.tempo && ls >= tJ) {
      // Loop the key-locked audio, so the loop keeps the song's pitch at its new tempo.
      const ql = main.off(ls), bq = beat / rho, ld = v.out.dur;
      clips.push({ buf: loopBuffer(ctx, main.buf, ql, bq, ld, loop), a: ls, b: le, off: t => t - ls, rate: 1,
        stem: (st, k) => { const x = main.stem(st, k); return { buf: loopBuffer(ctx, x.buf, ql - x.g0 / sr, bq, ld, loop), off: t => t - ls }; } });
    } else {
      const ld = v.out.dur * rl;
      const lb = loopBuffer(ctx, buf, pl, beat, ld, loop);
      clips.push({ buf: lb, a: ls, b: le, off: t => (t - ls) * rl, rate: rl,
        stem: (st, k) => ({ buf: loopBuffer(ctx, st.bufs[k], pl - st.s0 / sr, beat, ld, loop), off: t => (t - ls) * rl }) });
    }
  }

  // Cut each clip into pieces: plain audio outside stem windows, four stems inside them.
  const spans = stems.filter(st => st.bufs).map(st => ({ ...st })).sort((x, y) => x.a - y.a);
  const startPiece = (srcBuf, rate, off, x, y, dest) => {
    const a = Math.max(x, startT), b = Math.min(y, stopT);
    if (b - a < 0.002) return;
    const src = ctx.createBufferSource();
    src.buffer = srcBuf;
    src.playbackRate.value = rate;
    const g = gain(0);
    src.connect(g).connect(dest);
    const ta = toCtx(a), tb = toCtx(b);
    const fin = a > x + 1e-3 || x > v.Ts + 1e-3 ? XF : 0.002;
    g.gain.setValueAtTime(0, ta);
    g.gain.linearRampToValueAtTime(1, ta + fin);
    const fout = b >= v.end - 1e-3 ? 0.002 : XF;
    g.gain.setValueAtTime(1, tb);
    g.gain.linearRampToValueAtTime(0, tb + fout);
    src.start(ta, Math.max(0, off(a)));
    src.stop(tb + fout + 0.01);
    nodes.push(src);
  };
  for (const c of clips) {
    let x = c.a;
    for (const st of spans) {
      const sa = Math.max(c.a, st.a), sb = Math.min(c.b, st.b);
      if (sb - sa < 0.002) continue;
      if (sa > x) startPiece(c.buf, c.rate, c.off, x, sa, input);
      for (const k of STEMS) {
        const p = c.stem(st, k, sb);
        startPiece(p.buf, c.rate, p.off, sa, sb, gStem[k]);
      }
      x = sb;
    }
    if (c.b > x) startPiece(c.buf, c.rate, c.off, x, c.b, input);
  }
  return nodes;
}

// ---------- live engine ----------
export class Engine {
  constructor() {
    this.ctx = null;
    this.cache = new Map();
    this.session = null;
    this.masterLevel = 0.9;
    this.deckStems = new Map();   // track id -> live stem levels set on its deck
    this.ai = new AiStems();
    this.stems = new StemService(this.ai);
    this.ai.on((what, id) => { if (what === 'done') this.stems.drop(id); });
  }

  // Split the windows of this voice that use stems. A failed split plays without stems.
  prepareStems(v, buf, onProgress = null) {
    const regs = stemRegions(v, buf.sampleRate);
    return Promise.all(regs.map(r => this.stems.get(this.ctx, v.track.id, buf, r.s0, r.s1, onProgress)
      .then(x => ({ ...r, bufs: x.bufs }))
      .catch(e => { console.warn('Stem split failed', e); return null; })))
      .then(list => list.filter(Boolean));
  }

  ensure() {
    if (!this.ctx) {
      const ctx = this.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
      this.master = ctx.createGain();
      this.master.gain.value = this.masterLevel;
      this.master.connect(limiter(ctx)).connect(ctx.destination);
    }
    return this.ctx;
  }

  async resume() {
    this.ensure();
    if (this.ctx.state !== 'running') await this.ctx.resume();
  }

  setMaster(v) {
    this.masterLevel = v;
    if (this.master) this.master.gain.setTargetAtTime(v, this.ctx.currentTime, 0.02);
  }

  async decodeBlob(blob) {
    const ctx = this.ensure();
    return ctx.decodeAudioData(await blob.arrayBuffer());
  }

  cacheBuffer(id, buf) {
    this.cache.delete(id);
    this.cache.set(id, Promise.resolve(buf));
    this.trim();
  }

  getBuffer(id) {
    if (this.cache.has(id)) {
      const p = this.cache.get(id);
      this.cache.delete(id); this.cache.set(id, p);
      return p;
    }
    const p = db.get('files', id).then(blob => {
      if (!blob) throw new Error('Audio file missing');
      return this.decodeBlob(blob);
    });
    p.catch(() => this.cache.delete(id));
    this.cache.set(id, p);
    this.trim();
    return p;
  }

  trim() {
    while (this.cache.size > CACHE_SIZE) this.cache.delete(this.cache.keys().next().value);
  }

  forget(id) { this.cache.delete(id); }

  now() {
    const s = this.session;
    if (!s) return null;
    const c = this.ctx.currentTime, L = s.loop;
    if (L && c >= L.cb) return L.tb + ((c - L.cb) % L.Lout);  // going round a live loop
    return s.s + (c - s.t0);
  }

  get playing() { return !!this.session; }

  // voices from buildTimeline; play mix time [from, until).
  async play(voices, { from = 0, until = null, onEnd = null, tag = null, onStatus = null } = {}) {
    this.stop();
    await this.resume();
    const token = {};
    this.pending = token;
    const prep = await this.prepare(voices, from, onStatus);
    if (this.pending !== token) return false;
    this.startSession(voices, prep, { from, until, onEnd, tag });
    return true;
  }

  // Pre-load (and pre-stretch, and split stems for) everything that starts in the next 20 s.
  async prepare(voices, from, onStatus = null) {
    const first = voices.filter(v => v.end > from && v.Ts < from + 20);
    const bufs = await Promise.all(first.map(v => this.getBuffer(v.track.id)));
    const needStems = first.some((v, i) => stemRegions(v, bufs[i].sampleRate).length);
    if (needStems) onStatus?.('stems');
    const stemSets = await Promise.all(first.map((v, i) => this.prepareStems(v, bufs[i])));
    if (needStems) onStatus?.(null);
    await new Promise(r => setTimeout(r, 0));
    first.forEach((v, i) => { if (steadyFrom(v) > v.Ts) stretchedBuffer(this.ctx, bufs[i], v); prepareTempo(this.ctx, bufs[i], v); });
    return { first, stemSets };
  }

  // at: the context time mix time `from` plays at (default: right away).
  startSession(voices, prep, { from, until = null, onEnd = null, tag = null, at = null }) {
    const ctx = this.ctx;
    const bus = ctx.createGain();
    bus.connect(this.master);
    const sess = {
      voices, s: from, t0: at ?? ctx.currentTime + 0.12, until, onEnd, tag, bus,
      started: new Set(), loading: new Set(), nodes: [],
      stemsFor: new Map(prep.first.map((v, i) => [v, prep.stemSets[i]])),
    };
    this.session = sess;
    this.tick();
    sess.timer = setInterval(() => this.tick(), 250);
    return sess;
  }

  // ---------- live loops ----------
  // Loops `beats` beats of voice v from its next beat, like a DJ's loop button. The mix clock
  // holds still while it loops (now() goes round the loop); exitLoop() carries on from the loop's
  // end at the end of a loop pass. Only while v is the only song playing.
  async liveLoop(v, beats) {
    const sess = this.session;
    if (!sess || sess.preview || !v?.track?.bpm) return { ok: false, why: 'Play the mix first.' };
    const buf = await this.getBuffer(v.track.id);
    if (this.session !== sess) return { ok: false };
    const ctx = this.ctx;
    const beat = 60 / v.track.bpm;                      // song seconds per beat
    const cur = sess.loop;
    if (cur && cur.v === v) {
      // Resize: same loop start; switch on the next beat of the loop as it plays.
      const Lsrc = beats * beat, Lout = Lsrc / cur.rho;
      const c = ctx.currentTime + 0.03;
      const beatOut = beat / cur.rho;
      const k = Math.ceil((c - cur.cb) / beatOut);       // beats since the loop began
      const sw = cur.cb + k * beatOut;
      const phase = (k % beats) * beatOut;
      const part = this.loopPart(cur, Lsrc, cur.st);
      this.swapLoopPart(sess, cur, part, sw, phase);
      Object.assign(cur, { beats, Lsrc, Lout, cb: sw - phase });
      return { ok: true, beats };
    }
    if (cur) return { ok: false, why: 'Exit the loop on the other song first.' };
    const nowMix = this.now();
    const rho = rateAt(v, nowMix);
    const Lsrc = beats * beat, Lout = Lsrc / rho;
    if (rho <= 0 || nowMix < v.Ts || nowMix >= v.end) return { ok: false, why: 'That song isn\'t playing.' };
    const pNow = posAt(v, nowMix);
    const pb = v.track.firstBeat + Math.ceil((pNow - v.track.firstBeat) / beat + 0.08) * beat;
    const tb = nowMix + (pb - pNow) / rho;
    if (sess.voices.some(o => o !== v && o.Ts < tb + Lout && o.end > tb - 0.05)) return { ok: false, why: 'Loops work while one song plays on its own, not during a transition.' };
    if (pb + Lsrc > buf.duration - 0.05) return { ok: false, why: 'Too close to the end of the song.' };
    const cb = sess.t0 + (tb - sess.s);
    const L = { v, pb, tb, cb, beats, Lsrc, Lout, rho, buf, beat, st: null, part: null };
    // The deck's stems may already be split for this spot (they are, when it plays as stems).
    if (this.deckStemsOn(v.track.id)) L.st = await this.loopStemsReady(L, 0.25);
    if (this.session !== sess || sess.loop) return { ok: false };
    const part = this.loopPart(L, Lsrc, L.st);
    // The scheduled mix fades out at the loop start and the loop takes over (same audio there).
    sess.bus.gain.setValueAtTime(1, cb); sess.bus.gain.linearRampToValueAtTime(0, cb + 0.004);
    for (const n of sess.nodes) { try { n.stop(cb + 0.02); } catch (e) { /* not started */ } }
    for (const sn of part.srcs) sn.start(cb);
    part.gain.gain.setValueAtTime(0, cb); part.gain.gain.linearRampToValueAtTime(1, cb + 0.004);
    L.part = part;
    sess.loop = L;
    // Stems wanted but not split yet: switch the loop over to stems once they are.
    if (this.deckStemsOn(v.track.id) && !L.st) this.upgradeLoop(sess, L);
    return { ok: true, beats, at: cb };
  }

  // Stems for the loop's spot (room for the largest loop), or null if not ready within `wait` s.
  loopStemsReady(L, wait = Infinity) {
    const sr = L.buf.sampleRate;
    const s0 = Math.max(0, Math.floor((L.pb - 0.3) * sr)), s1 = Math.min(L.buf.length, Math.ceil((L.pb + 16 * L.beat + 0.6) * sr));
    const job = this.stems.get(this.ctx, L.v.track.id, L.buf, s0, s1).then(st => ({ s0: st.s0, bufs: st.bufs })).catch(() => null);
    if (!isFinite(wait)) return job;
    return Promise.race([job, new Promise(r => setTimeout(() => r(null), wait * 1000))]);
  }

  // Swap a playing loop to its stems at the next loop pass (they add up to the same audio).
  async upgradeLoop(sess, L) {
    if (L.upgrading || L.st) return;
    L.upgrading = true;
    const st = await this.loopStemsReady(L);
    L.upgrading = false;
    if (!st || this.session !== sess || sess.loop !== L || L.exiting) return;
    L.st = st;
    const c = this.ctx.currentTime + 0.05;
    const at = L.cb + Math.max(0, Math.ceil((c - L.cb) / L.Lout)) * L.Lout;
    this.swapLoopPart(sess, L, this.loopPart(L, L.Lsrc, st), at, 0);
  }

  swapLoopPart(sess, L, part, at, phase) {
    for (const sn of part.srcs) sn.start(at, phase);
    part.gain.gain.setValueAtTime(0, at); part.gain.gain.linearRampToValueAtTime(1, at + 0.004);
    const old = L.part;
    old.gain.gain.setValueAtTime(1, at); old.gain.gain.linearRampToValueAtTime(0, at + 0.004);
    for (const sn of old.srcs) { try { sn.stop(at + 0.02); } catch (e) { /* stopped */ } }
    L.part = part;
  }

  // Looping sources for [pb, pb + Lsrc): the whole song, or with st its four stems, each through
  // a volume set to the deck's stem levels (setDeckStems changes them live).
  loopPart(L, Lsrc, st) {
    const ctx = this.ctx;
    const gain = ctx.createGain(); gain.gain.value = 0;
    const loud = ctx.createGain(); loud.gain.value = loudGain(L.v.track);
    gain.connect(loud).connect(this.master);
    const sess = this.session;
    sess.loopNodes = [...(sess.loopNodes || []), gain, loud];
    const mk = (b, dest) => { const sn = ctx.createBufferSource(); sn.buffer = b; sn.loop = true; sn.connect(dest); sess.nodes.push(sn); return sn; };
    if (!st) return { srcs: [mk(this.loopAudio(L.buf, L.pb, Lsrc, L.rho), gain)], gain, stemGains: null };
    const lbs = this.loopAudioStems(L.buf, st, L.pb, Lsrc, L.rho);
    const lv = this.deckLevels(L.v.track.id), stemGains = {}, srcs = [];
    for (const k of STEMS) {
      const g = ctx.createGain(); g.gain.value = lv[k]; g.connect(gain);
      stemGains[k] = g; sess.loopNodes.push(g);
      srcs.push(mk(lbs[k], g));
    }
    return { srcs, gain, stemGains };
  }

  // The loop's audio: [pb, pb + Lsrc) of the song at tempo rho (key kept), with its end
  // crossfaded into its start so it repeats without a click.
  loopAudio(buf, pb, Lsrc, rho) {
    const sr = buf.sampleRate, chans = [];
    for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
    const Lout = Lsrc / rho, n = Math.round(Lout * sr), xf = Math.min(Math.round(0.006 * sr), n >> 2);
    let out;
    if (Math.abs(rho - 1) < 1e-4) {
      const a = Math.round(pb * sr);
      out = chans.map(x => { const y = new Float32Array(n + xf); y.set(x.subarray(a, a + n + xf)); return y; });
    } else {
      out = wsola(chans, sr, pb, () => rho, Lout + xf / sr + 0.01);
    }
    return this.loopFinish(out, n, xf, sr);
  }

  // The same loop for each stem: the same samples, or the same stretch grains as the song got,
  // so the four stem loops add up to the song's loop.
  loopAudioStems(buf, st, pb, Lsrc, rho) {
    const sr = buf.sampleRate;
    const Lout = Lsrc / rho, n = Math.round(Lout * sr), xf = Math.min(Math.round(0.006 * sr), n >> 2);
    let plan = null;
    if (Math.abs(rho - 1) >= 1e-4) {
      const chans = [];
      for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
      plan = [];
      wsola(chans, sr, pb, () => rho, Lout + xf / sr + 0.01, plan);
    }
    const res = {};
    for (const k of STEMS) {
      const sb = st.bufs[k], ch = [sb.getChannelData(0), sb.getChannelData(1)];
      let out;
      if (!plan) {
        const a = Math.round(pb * sr) - st.s0;
        out = ch.map(x => { const y = new Float32Array(n + xf); y.set(x.subarray(Math.max(0, a), Math.max(0, a) + n + xf)); return y; });
      } else out = wsolaReplay(ch, sr, st.s0, plan, Lout + xf / sr + 0.01);
      res[k] = this.loopFinish(out, n, xf, sr);
    }
    return res;
  }

  loopFinish(out, n, xf, sr) {
    const b = this.ctx.createBuffer(out.length, n, sr);
    out.forEach((y, c) => {
      const z = y.slice(0, n);
      for (let i = 0; i < xf; i++) { const w = i / xf; z[i] = z[i] * w + (y[n + i] || 0) * (1 - w); } // tail flows into head
      b.copyToChannel(z, c);
    });
    return b;
  }

  // Leave the loop at the end of a loop pass and carry on from the loop's end.
  async exitLoop() {
    const sess = this.session, L = sess?.loop;
    if (!L || L.exiting) return false;
    L.exiting = true;
    const from = L.tb + L.Lout;                          // mix time right after the loop
    const prep = await this.prepare(sess.voices, from);
    if (this.session !== sess) return false;
    const c = this.ctx.currentTime + 0.08;
    const k = Math.max(1, Math.ceil((c - L.cb) / L.Lout));
    const at = L.cb + k * L.Lout;                        // a loop boundary still ahead
    clearInterval(sess.timer);
    L.part.gain.gain.setValueAtTime(1, at); L.part.gain.gain.linearRampToValueAtTime(0, at + 0.004);
    for (const sn of L.part.srcs) { try { sn.stop(at + 0.02); } catch (e) { /* stopped */ } }
    const old = sess;
    setTimeout(() => { for (const n of old.nodes) { try { n.stop(); } catch (e) { /* done */ } } old.bus.disconnect(); for (const g of old.loopNodes || []) g.disconnect(); }, Math.max(0, (at - this.ctx.currentTime) * 1000) + 200);
    const next = this.startSession(sess.voices, prep, { from, until: sess.until, onEnd: sess.onEnd, tag: sess.tag, at });
    next.bus.gain.setValueAtTime(0, at); next.bus.gain.linearRampToValueAtTime(1, at + 0.004);
    return true;
  }

  get looping() { const L = this.session?.loop; return L ? { v: L.v, beats: L.beats, exiting: !!L.exiting } : null; }
  get loopRange() { const L = this.session?.loop; return L ? { pb: L.pb, Lsrc: L.Lsrc, beats: L.beats } : null; }

  stop() {
    this.pending = null;
    const sess = this.session;
    if (!sess) return;
    this.session = null;
    clearInterval(sess.timer);
    const t = this.ctx.currentTime;
    sess.bus.gain.setTargetAtTime(0, t, 0.015);
    if (sess.loop?.part) sess.loop.part.gain.gain.setTargetAtTime(0, t, 0.015);
    setTimeout(() => {
      for (const s of sess.nodes) { try { s.stop(); } catch (e) { /* already stopped */ } }
      sess.bus.disconnect();
      for (const g of sess.loopNodes || []) g.disconnect();
    }, 150);
  }

  tick() {
    const sess = this.session;
    if (!sess || sess.loop) return;   // a live loop holds the mix where it is
    const now = this.now();
    const tail = v => (v.out?.fx?.tail ? 4 : 0);
    const endAll = sess.until ?? Math.max(...sess.voices.map(v => v.end + tail(v))) + 1;
    if (now >= endAll) {
      const cb = sess.onEnd;
      this.stop();
      if (cb) cb();
      return;
    }
    if (sess.preview) { this.previewTick(sess, now); return; }
    for (const v of sess.voices) {
      if (sess.started.has(v) || sess.loading.has(v)) continue;
      if (v.end <= now || (sess.until != null && v.Ts >= sess.until)) { sess.started.add(v); continue; }
      if (this.deckStemsOn(v.track.id) && v.Ts - now < 40) { sess.started.add(v); this.startChunks(sess, v, Math.max(sess.s, v.Ts)); continue; }
      if (v.Ts - now < 40) {  // pre-buffer well ahead of the window
        sess.loading.add(v);
        this.getBuffer(v.track.id).then(async buf => {
          const stems = sess.stemsFor.get(v) || await this.prepareStems(v, buf);
          if (this.session !== sess) return;
          sess.loading.delete(v); sess.started.add(v);
          if (sess.chunks?.has(v)) return;      // switched to live stems while loading
          const startT = Math.max(sess.s, v.Ts, this.now() + 0.05);
          const stopT = sess.until != null ? Math.min(v.end, sess.until) : v.end;
          const toCtx = t => sess.t0 + (t - sess.s);
          const vbus = this.ctx.createGain(); vbus.connect(sess.bus);
          const nodes = scheduleVoice(this.ctx, vbus, v, buf, { toCtx, startT, stopT, stems });
          (sess.vbus ||= new Map()).set(v, { bus: vbus, nodes });
          sess.nodes.push(...nodes);
        }).catch(err => {
          console.error(err);
          sess.loading.delete(v); sess.started.add(v);
        });
      }
    }
    for (const [v, c] of sess.chunks || []) this.chunkTick(sess, v, c, now);
  }

  // ---------- live deck stems ----------
  // A deck's stem levels (tap a stem pad to mute it). A song with levels set plays as four stems
  // the whole way through, split a few seconds ahead in chunks that join seamlessly, each stem
  // through a live volume, on top of any stem moves in its transitions.
  deckStemsOn(id) { const l = this.deckStems.get(id); return !!l && Object.values(l).some(x => Math.abs(x - 1) > 1e-6); }
  deckLevels(id) { return { drums: 1, bass: 1, vocals: 1, other: 1, ...(this.deckStems.get(id) || {}) }; }
  clearDeckStems() { this.deckStems.clear(); }

  setDeckStems(id, levels) {
    this.deckStems.set(id, { ...this.deckLevels(id), ...levels });
    const sess = this.session;
    if (!sess || sess.preview) return;
    const L = this.deckLevels(id), t = this.ctx.currentTime;
    const lp = sess.loop;
    if (lp && lp.v.track.id === id) {
      if (lp.part?.stemGains) for (const k of STEMS) lp.part.stemGains[k].gain.setTargetAtTime(L[k], t, 0.012);
      else if (this.deckStemsOn(id)) this.upgradeLoop(sess, lp);
    }
    for (const v of sess.voices) {
      if (v.track.id !== id) continue;
      const c = sess.chunks?.get(v);
      if (c) { Object.assign(c.live.levels, L); for (const k of STEMS) for (const g of c.live.nodes[k] || []) g.gain.setTargetAtTime(L[k], t, 0.012); continue; }
      const now = this.now();
      if (!this.deckStemsOn(id) || v.end <= now) continue;
      if (sess.vbus?.has(v) && !sess.switching?.has(v)) this.switchToChunks(sess, v);
    }
  }

  // A deck already playing as one piece: hand over to stems a moment from now.
  async switchToChunks(sess, v) {
    (sess.switching ||= new Set()).add(v);
    try {
      const buf = await this.getBuffer(v.track.id);
      let tc = Math.max(v.Ts, this.now() + 0.25);
      let span = await this.chunkSpan(v, buf, tc, this.chunkEnd(sess, v, tc));
      if (this.session !== sess || sess.loop) return;
      if (this.now() + 0.06 > tc) {                 // the split took longer than the lead: go again
        tc = Math.max(v.Ts, this.now() + 0.15);
        span = await this.chunkSpan(v, buf, tc, this.chunkEnd(sess, v, tc));
        if (this.session !== sess || sess.loop || this.now() + 0.04 > tc) return;
      }
      const old = sess.vbus.get(v), at = sess.t0 + (tc - sess.s);
      old.bus.gain.setValueAtTime(1, at); old.bus.gain.linearRampToValueAtTime(0, at + 0.012);
      for (const n of old.nodes) { try { n.stop(at + 0.03); } catch (e) { /* not started */ } }
      sess.vbus.delete(v);
      const c = this.startChunks(sess, v, tc);
      this.scheduleChunk(sess, v, c, buf, span, { fadeIn: at });
    } finally { sess.switching.delete(v); }
  }

  startChunks(sess, v, from) {
    const vbus = this.ctx.createGain(); vbus.connect(sess.bus);
    const c = { next: from, loading: false, vbus, live: { levels: this.deckLevels(v.track.id), nodes: {} } };
    (sess.chunks ||= new Map()).set(v, c);
    return c;
  }

  // Chunks are ~8 s, but never end inside a transition window (so its effects stay whole).
  chunkEnd(sess, v, a) {
    const stop = sess.until != null ? Math.min(v.end, sess.until) : v.end;
    let b = Math.min(stop, a + 8);
    for (const seg of [v.in, v.out]) if (seg && seg.start < b && seg.start + seg.dur > b) b = Math.min(stop, seg.start + seg.dur);
    return b;
  }

  async chunkSpan(v, buf, a, b) {
    const sr = buf.sampleRate;
    let lo = posAt(v, a), hi = posAt(v, b);
    const seg = v.out;
    if (seg?.loop && seg.start < b && seg.start + seg.dur > a) {
      const pl = posAt(v, seg.start);
      lo = Math.min(lo, pl); hi = Math.max(hi, pl + seg.dur * Math.max(1, rateAt(v, seg.start)) + 0.5);
    }
    const s0 = Math.max(0, Math.floor((Math.min(lo, hi) - 0.2) * sr)), s1 = Math.min(buf.length, Math.ceil((Math.max(lo, hi) + 0.3) * sr));
    const st = await this.stems.get(this.ctx, v.track.id, buf, s0, s1);
    return { a, b, s0: st.s0, s1: st.s1, bufs: st.bufs };
  }

  chunkTick(sess, v, c, now) {
    const stop = sess.until != null ? Math.min(v.end, sess.until) : v.end;
    if (c.loading || c.next >= stop - 0.01 || c.next - now > 15) return;
    c.loading = true;
    const a = c.next, b = this.chunkEnd(sess, v, a);
    this.getBuffer(v.track.id).then(async buf => {
      const span = await this.chunkSpan(v, buf, a, b);
      if (this.session !== sess || sess.chunks?.get(v) !== c) return;
      this.scheduleChunk(sess, v, c, buf, span);
    }).catch(err => { console.error('Deck stems chunk failed', err); c.loading = false; c.next = b; });
  }

  scheduleChunk(sess, v, c, buf, span, { fadeIn = null } = {}) {
    const toCtx = t => sess.t0 + (t - sess.s);
    const startT = Math.max(span.a, this.now() + 0.03);      // a late chunk joins mid-way
    if (fadeIn != null) { c.vbus.gain.setValueAtTime(0, fadeIn); c.vbus.gain.linearRampToValueAtTime(1, fadeIn + 0.012); }
    const nodes = scheduleVoice(this.ctx, c.vbus, v, buf, { toCtx, startT, stopT: span.b, stems: [span], live: c.live });
    sess.nodes.push(...nodes);
    c.next = span.b; c.loading = false;
  }
}

// ---------- library preview with stem mutes ----------
// Plays one song from `from` as four stems, splitting a few seconds ahead as it goes.
// levels: {drums, bass, vocals, other} each 0..1; change them live with setStemLevels.
const CHUNK = 8;           // seconds split at a time
const CHUNK_XF = 0.005;    // chunks overlap and crossfade by 5 ms (they match sample for sample)
Engine.prototype.previewSong = async function (track, { from = 0, levels = {}, onEnd = null, onStatus = null } = {}) {
  this.stop();
  await this.resume();
  const token = {};
  this.pending = token;
  const buf = await this.getBuffer(track.id);
  if (this.pending !== token) return false;
  const sr = buf.sampleRate, dur = buf.length / sr;
  from = Math.max(0, Math.min(from, dur - 0.5));
  onStatus?.('stems');
  const firstChunk = this.previewChunk(track, buf, from);
  try { await firstChunk; } catch (e) { onStatus?.(null); throw e; }
  onStatus?.(null);
  if (this.pending !== token) return false;
  const ctx = this.ctx;
  const bus = ctx.createGain();
  bus.connect(this.master);
  const loud = ctx.createGain(); loud.gain.value = loudGain(track); loud.connect(bus);
  const gains = {};
  for (const k of STEMS) { gains[k] = ctx.createGain(); gains[k].gain.value = levels[k] ?? 1; gains[k].connect(loud); }
  const sess = {
    voices: [], s: from, t0: ctx.currentTime + 0.12, until: dur, onEnd, tag: 'preview', bus,
    started: new Set(), loading: new Set(), nodes: [], stemsFor: new Map(),
    preview: { track, buf, gains, next: from, loading: false, first: firstChunk, dur },
  };
  this.session = sess;
  this.tick();
  sess.timer = setInterval(() => this.tick(), 250);
  return true;
};
Engine.prototype.previewChunk = function (track, buf, p) {
  const sr = buf.sampleRate;
  const s0 = Math.round(p * sr), s1 = Math.min(buf.length, Math.round((p + CHUNK + CHUNK_XF) * sr));
  return this.stems.get(this.ctx, track.id, buf, s0, s1);
};
Engine.prototype.previewTick = function (sess, now) {
  const P = sess.preview;
  if (P.loading || P.next >= P.dur - 0.01 || P.next - now > 6) return;
  P.loading = true;
  const p = P.next;
  const job = P.first || this.previewChunk(P.track, P.buf, p);
  P.first = null;
  job.then(st => {
    if (this.session !== sess) return;
    P.loading = false;
    const ctx = this.ctx, sr = P.buf.sampleRate;
    const at = Math.max(p, now);                 // a late chunk joins mid-way
    const ta = sess.t0 + (at - sess.s), off = at - p;
    const len = (st.s1 - st.s0) / sr;
    const firstOne = p === sess.s, lastOne = p + CHUNK >= P.dur - 0.01;
    for (const k of STEMS) {
      const src = ctx.createBufferSource(); src.buffer = st.bufs[k];
      const g = ctx.createGain(); g.gain.value = 0;
      src.connect(g).connect(P.gains[k]);
      const fin = firstOne || at > p ? 0.003 : CHUNK_XF;
      g.gain.setValueAtTime(0, ta); g.gain.linearRampToValueAtTime(1, ta + fin);
      const te = sess.t0 + (p + len - sess.s);
      if (!lastOne) { g.gain.setValueAtTime(1, te - CHUNK_XF); g.gain.linearRampToValueAtTime(0, te); }
      src.start(ta, off); src.stop(te + 0.01);
      sess.nodes.push(src);
    }
    P.next = p + CHUNK;
  }).catch(err => {
    console.error(err);
    if (this.session === sess) { const cb = sess.onEnd; this.stop(); cb?.(err); }
  });
};
Engine.prototype.setStemLevels = function (levels) {
  const P = this.session?.preview;
  if (!P) return;
  for (const k of STEMS) P.gains[k].gain.setTargetAtTime(levels[k] ?? 1, this.ctx.currentTime, 0.015);
};

// About -1 dBFS brick-wall limiting on the summed decks.
export function limiter(ctx) {
  const c = ctx.createDynamicsCompressor();
  c.threshold.value = -1; c.knee.value = 0; c.ratio.value = 20;
  c.attack.value = 0.001; c.release.value = 0.12;
  return c;
}

// Render mix time [from, from + dur) offline. buffers: Map(trackId -> AudioBuffer).
// stems: optional Map(voice -> regions with their split), as Engine.prepareStems gives.
// chunks: optional Map(voice -> { spans: [{a, b, s0, bufs}], levels }) to render a voice the way a
// deck with live stem levels plays: one scheduleVoice per chunk, through live stem volumes.
export async function renderOffline(voices, buffers, { from = 0, dur, sampleRate = 44100, useLimiter = false, stems = null, chunks = null } = {}) {
  const ctx = new OfflineAudioContext(2, Math.ceil(dur * sampleRate), sampleRate);
  const out = ctx.createGain();
  if (useLimiter) out.connect(limiter(ctx)).connect(ctx.destination); else out.connect(ctx.destination);
  const toCtx = t => t - from;
  for (const v of voices) {
    if (v.end <= from || v.Ts >= from + dur) continue;
    const ch = chunks?.get(v);
    if (ch) {
      const live = { levels: { drums: 1, bass: 1, vocals: 1, other: 1, ...ch.levels }, nodes: {} };
      for (const sp of ch.spans) {
        const a = Math.max(from, sp.a), b = Math.min(from + dur, sp.b);
        if (b > a) scheduleVoice(ctx, out, v, buffers.get(v.track.id), { toCtx, startT: a, stopT: b, stems: [sp], live });
      }
      continue;
    }
    scheduleVoice(ctx, out, v, buffers.get(v.track.id), { toCtx, startT: Math.max(from, v.Ts), stopT: Math.min(v.end, from + dur), stems: stems?.get(v) || [] });
  }
  return ctx.startRendering();
}
