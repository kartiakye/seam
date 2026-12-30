// Playback renderer. Nothing is pre-mixed: each song is played live through
//   clips (normal / pitch-locked stretch / loop) [-> per-stem volumes, inside windows that use
//   stems] -> 3-band isolator EQ -> resonant HP + LP
//   -> effect send (outgoing deck) -> dry -> chop -> reverb send -> volume -> loudness match -> sum -> limiter.
// All automation is scheduled on the audio clock. The same graph code renders offline for tests.
import * as db from './db.js';
import { PHONE } from './device.js';
// The engine counts places in a song with its loop written out (u), and plays from such a copy of it.
import { uAt as posAt, rateAt, timeAtU as timeAtPos, srcOf, toU, unrolled, loopSemis, mixLoop, pitchLoop, loopNow } from './timeline.js';
import { evalCurve, MAP, PARAMS, STEM_PARAM, usesStems, loopPlan, chopGate } from './curves.js';
import { wsola, wsolaSteps, wsolaReplay, pitchGlide, pitchReplay, pitchGrains, pitchSteps, StretchStream } from './stretch.js';
import { STEMS } from './stems.js';
import { StemService } from './stemsvc.js';
import { AiStems } from './aistems.js';

export const TARGET_LUFS = -11;
const XF = 0.012;           // clip crossfade, seconds
const CLEAN_XF = 0.02;      // in and out of the EQ around a transition
const LOOP_XF = 0.004;      // loop jump crossfade
// Decoded songs kept in memory, about 85 MB each: phones close a page that keeps too many.
const CACHE_SIZE = 3;             // decoded songs, about 90 MB each
const MUTED_SIZE = 2;   // songs with some stems off, as big again
const LOOPED_SIZE = 2;   // songs with a loop written out, the same
const PITCHED_SIZE = 2;  // songs at another pitch, the same
const PITCHED_STEMS = (PHONE ? 96 : 200) * 1e6;   // bytes of stems at another pitch (always the last two stretches)
const GRAINS_SIZE = 12;   // how songs are read at another pitch: well under 1 MB each, and the slow part to work out
const STEM_ROOM = 6;      // seconds of AI stems read either side of a window, so that it can be moved a little at once
const AUTO_RATE = 200;      // automation points per second
const REV_LEVEL = 2.4;       // reverb fully up: about as loud as the song

export const loudGain = T => (T.lufs == null ? 1 : Math.max(0.35, Math.min(1, Math.pow(10, (TARGET_LUFS - T.lufs) / 20))));

// The stems switched off on this song's deck.
const offStems = v => STEMS.filter(k => (v.stems?.[k] ?? 1) === 0);

// Value of param `key` for voice v at mix time t (incoming window uses the B curve, outgoing the A curve).
export function paramAt(v, key, t) {
  const u = (seg) => Math.max(0, Math.min(1, (t - seg.start) / seg.dur));
  if (v.out && t >= v.out.start) return evalCurve(v.out.curves[key].a, u(v.out));
  if (v.in) return evalCurve(v.in.curves[key].b, u(v.in));
  return PARAMS[key].neutral;
}

// ---------- buffers that depend on the transition ----------
// Copies of songs at another speed, and of their stems. They are only kept so that Play, a loop or a
// moved window needn't make them again: what is playing holds on to its own. Each is as big as the part
// of the song it covers, so each is marked with the last playback that used it, and older ones go.
const stretchCache = new Map(), tempoCache = new Map(), glideCache = new Map(), COPIES = [stretchCache, tempoCache, glideCache];
let turn = 0;               // counts playbacks being prepared
const used = (cache, key) => { const e = cache.get(key); if (e) e.turn = turn; return e; };
const keepCopy = (cache, key, e, max = Infinity) => {
  e.turn = turn; cache.set(key, e);
  while (cache.size > max) cache.delete(cache.keys().next().value);
  return e;
};
// Forget the copies, and the stems in them, that `stale(entry)` picks.
function dropCopies(stale) {
  for (const cache of COPIES) for (const [key, e] of cache) {
    if (stale(e)) { cache.delete(key); continue; }
    for (const [k, x] of e.stems) if (stale({ id: e.id, turn: x.turn })) e.stems.delete(k);
  }
}
// How much they hold: { n, bytes }.
export function copiesHeld() {
  const size = b => b.length * b.numberOfChannels * 4;
  let n = 0, bytes = 0;
  for (const cache of COPIES) for (const e of cache.values()) for (const b of [e.buf, ...[...e.stems.values()].map(x => x.buf)]) { n++; bytes += size(b); }
  return { n, bytes };
}
function* stretchedSteps(ctx, buf, v) {
  const dur = v.D0 + v.R + 2 * XF;
  const key = `${buf.seamKey ?? v.track.id}|${v.p0.toFixed(4)}|${v.r0.toFixed(6)}|${(v.rho ?? 1).toFixed(6)}|${v.D0.toFixed(4)}|${v.R.toFixed(4)}|${buf.sampleRate}${v.follow ? [0.25, 0.5, 0.75, 1].map(u => '|' + posAt(v, v.Ts + u * v.D0).toFixed(3)).join('') : ''}`;
  const have = used(stretchCache, key);
  if (have) return have;
  const chans = [];
  for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
  const plan = [];
  const out = yield* wsolaSteps(chans, buf.sampleRate, v.p0, t => rateAt(v, v.Ts + t), dur, plan);
  const b = ctx.createBuffer(out.length, out[0].length, buf.sampleRate);
  out.forEach((x, c) => b.copyToChannel(x, c));
  const entry = { id: v.track.id, buf: b, plan, key, stems: new Map() };
  return keepCopy(stretchCache, key, entry, 8);
}

// A song whose tempo was changed plays, after its intro, at a steady speed rho with its key kept:
// the part it plays from mix time a to its end is rendered once with WSOLA and cached.
export const steadyFrom = v => (v.follow ? v.end : Math.abs(v.r0 - (v.rho ?? 1)) > 1e-4 ? v.Ts + v.D0 + v.R : v.Ts);
function* tempoedSteps(ctx, buf, v, a = steadyFrom(v)) {
  const rho = v.rho ?? 1, sr = buf.sampleRate;
  const p0 = Math.max(0, posAt(v, a) - 0.05), p1 = Math.min(buf.duration, posAt(v, steadyTo(v)) + 0.1);
  const key = `${buf.seamKey ?? v.track.id}|${rho.toFixed(6)}|${p0.toFixed(3)}|${p1.toFixed(3)}|${sr}`;
  const have = used(tempoCache, key);
  if (have) return have;
  const chans = [];
  for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
  const plan = [];
  const out = yield* wsolaSteps(chans, sr, p0, () => rho, Math.max(0.05, (p1 - p0) / rho) + 2 * XF, plan);
  const b = ctx.createBuffer(out.length, out[0].length, sr);
  out.forEach((x, c) => b.copyToChannel(x, c));
  const entry = { id: v.track.id, buf: b, plan, p0, rho, stems: new Map() };
  return keepCopy(tempoCache, key, entry, 6);
}
const finish = job => { for (;;) { const r = job.next(); if (r.done) return r.value; } };
const tempoed = (...a) => finish(tempoedSteps(...a)), glided = (...a) => finish(glidedSteps(...a)), stretched = (...a) => finish(stretchedSteps(...a));
// Lets the page do whatever is waiting. A message, because timers are held back in hidden pages.
const breath = () => new Promise(f => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); f(); }; c.port2.postMessage(0); });
// Does a job in slices of a few ms, so the page keeps moving and the music keeps playing. Gives up when alive() says no.
async function soft(job, alive) {
  for (let t = performance.now(); ;) {
    const r = job.next();
    if (r.done) return true;
    if (performance.now() - t < 8) continue;
    await breath();
    if (!alive()) return false;
    t = performance.now();
  }
}
// Everything voice v needs stretched, made ahead of time and kept for scheduleVoice.
async function stretchAhead(ctx, buf, v, alive = () => true) {
  if (steadyFrom(v) > v.Ts && !(await soft(stretchedSteps(ctx, buf, v), alive))) return;
  if (Math.abs((v.rho ?? 1) - 1) > 1e-4 && !(await soft(tempoedSteps(ctx, buf, v), alive))) return;
  if (v.G) await soft(glidedSteps(ctx, buf, v), alive);
}

// Beat sync: the end of a song, from where it starts easing to the next song's tempo, with its key kept.
function* glidedSteps(ctx, buf, v) {
  const { t0, p0, R, r1 } = v.G, dur = v.end - t0 + 2 * XF;
  const key = `${buf.seamKey ?? v.track.id}|${p0.toFixed(4)}|${(v.rho ?? 1).toFixed(6)}|${r1.toFixed(6)}|${R.toFixed(4)}|${dur.toFixed(3)}|${buf.sampleRate}`;
  const have = used(glideCache, key);
  if (have) return have;
  const chans = [], plan = [];
  for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
  const out = yield* wsolaSteps(chans, buf.sampleRate, p0, t => rateAt(v, t0 + Math.max(1e-9, t)), dur, plan);
  const b = ctx.createBuffer(out.length, out[0].length, buf.sampleRate);
  out.forEach((x, c) => b.copyToChannel(x, c));
  const entry = { id: v.track.id, buf: b, plan, key, stems: new Map() };
  return keepCopy(glideCache, key, entry, 6);
}
const steadyTo = v => v.G?.t0 ?? v.end;

// A stem region of a tempo-changed song: the grains that cover it, replayed on the stem.
// Returns the stem buffer and g0, the output sample (of the tempo buffer) it starts at.
function tempoStem(ctx, entry, st, k) {
  const key = `${st.s0}|${st.s1}|${k}`;
  const have = used(entry.stems, key);
  if (have) return have;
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
  return keepCopy(entry.stems, key, { buf: b, g0 });
}

// A stem of a stretched intro: the same grains the full mix used, replayed on the stem.
function stretchedStem(ctx, entry, st, k, outDur) {
  const key = `${st.s0}|${st.s1}|${k}`;
  const have = used(entry.stems, key);
  if (have) return have.buf;
  const sb = st.bufs[k];
  const out = wsolaReplay([sb.getChannelData(0), sb.getChannelData(1)], sb.sampleRate, st.s0, entry.plan, outDur);
  const b = ctx.createBuffer(2, out[0].length, sb.sampleRate);
  out.forEach((x, c) => b.copyToChannel(x, c));
  return keepCopy(entry.stems, key, { buf: b }).buf;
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
    out.push({ side, a, b, s0: Math.max(0, Math.floor((pa - 0.08) * sr)), s1: Math.ceil((Math.min(toU(v, v.track.duration), pb) + 0.12) * sr) });
  }
  return out;
}

// Samples [u0, u1) of voice v with its loop written out. bufs hold the song from sample s0 on. Where it
// jumps back it fades over from what would have come next, so there's no click.
function writeOut(ctx, buf, s0, v, u0, u1) {
  const sr = buf.sampleRate, xf = Math.round(LOOP_XF * sr), out = ctx.createBuffer(buf.numberOfChannels, Math.max(1, u1 - u0), sr);
  const parts = unrolled(v, u0 / sr, u1 / sr).map(([a, b, p]) => [Math.round(a * sr) - u0, Math.round(b * sr) - u0, Math.round(p * sr) - s0]);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const x = buf.getChannelData(c), y = out.getChannelData(c);
    parts.forEach(([a, b, p], i) => {
      const from = Math.max(0, -p), n = Math.min(b - a, x.length - p, y.length - a);
      if (n > from) y.set(x.subarray(p + from, p + n), a + from);
      if (!i) return;
      const on = parts[i - 1][2] + parts[i - 1][1] - parts[i - 1][0], m = Math.min(xf, b - a, y.length - a);
      for (let k = 0; k < m; k++) { const w = 0.5 - 0.5 * Math.cos(Math.PI * (k + 1) / (m + 1)); y[a + k] = y[a + k] * w + (x[on + k] || 0) * (1 - w); }
    });
  }
  return out;
}
const againKey = v => `|again ${v.again.s.toFixed(4)} ${v.again.e.toFixed(4)} ${v.again.n}`;
function withRepeats(ctx, buf, v) {
  const out = writeOut(ctx, buf, 0, v, 0, Math.round(toU(v, buf.duration) * buf.sampleRate));
  return Object.assign(out, { seamKey: (buf.seamKey ?? v.track.id) + againKey(v), plain: buf });
}

// What A plays through its window when it loops (see loopPlan in curves.js), from song position p.
export function loopBuffer(ctx, buf, p, beatSec, dur, loop) {
  const sr = buf.sampleRate, bs = beatSec * sr;
  const n = Math.ceil((dur + 2 * XF) * sr);
  const xf = Math.round(LOOP_XF * sr);
  const plan = loopPlan(loop, n / bs).map(([a, b, L, src]) => [Math.round(a * bs), Math.min(n, Math.round(b * bs)), L === Infinity ? Infinity : Math.max(1, Math.round(L * bs)), Math.round(src * bs)]);
  plan.at(-1)[1] = n;
  const s0 = Math.round(p * sr);
  const out = [];
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const x = buf.getChannelData(c), y = new Float32Array(n);
    let prev = s0 - 1, jumpAt = -Infinity, cont = 0;
    for (const [a0, b0, Ln, from] of plan) {
      for (let i = a0; i < b0; i++) {
        const src = s0 + from + (i - a0) % Ln;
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

// A loop whose pitch moves (see loopKeyOf in timeline.js), kept with the audio it was made from. `mix` is
// the whole song's loop when buf is one of its stems, which then gets the same grains.
const keyCache = new WeakMap();
function keyedLoop(ctx, buf, p, beatSec, dur, loop, k, mix = null) {
  const key = [p.toFixed(5), beatSec.toFixed(6), dur.toFixed(4), JSON.stringify(loop), JSON.stringify(k)].join('|');
  let m = keyCache.get(buf);
  if (!m) keyCache.set(buf, m = new Map());
  if (m.has(key)) return m.get(key);
  const b = loopBuffer(ctx, buf, p, beatSec, dur, loop), plan = mix?.plan || [];
  const chans = [];
  for (let c = 0; c < b.numberOfChannels; c++) chans.push(b.getChannelData(c));
  const out = mix ? pitchReplay(chans, b.sampleRate, plan) : pitchGlide(chans, b.sampleRate, t => loopSemis(k, t / dur), plan);
  out.forEach((y, c) => b.copyToChannel(y, c));
  const e = { buf: b, plan };
  m.set(key, e);
  while (m.size > 3) m.delete(m.keys().next().value);
  return e;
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
  const output = ctx.createGain(); output.gain.value = 1.5;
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
// buf: the song, without the stems that are off on its deck (see Engine.voiceBuffer).
// stems: regions from stemRegions() with their split ({..., s0, bufs}); inside those windows the
// song plays as four stems, each through its own automated volume.
export function scheduleVoice(ctx, out, v, buf, { toCtx, startT, stopT, stems = [] }) {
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
  if (stems.length) for (const k of STEMS) { gStem[k] = gain(); gStem[k].connect(input); }

  // Resonant HP then LP.
  const hp = bq('highpass', 20, 1.1), lp = bq('lowpass', 20000, 1.1);
  sum.connect(hp).connect(lp);

  const dry = gain(), vol = gain(), loud = gain(loudGain(v.track));
  const gateG = gain(), chopG = gain(), duck = gain();   // duck: the dry song steps back a little as its reverb comes up
  // Outside its transitions a song skips the EQ and filters, so it plays exactly as it was uploaded.
  const eqd = gain(), clean = gain();
  input.connect(clean).connect(vol);
  lp.connect(dry).connect(eqd).connect(gateG).connect(chopG).connect(duck).connect(vol).connect(loud).connect(out);

  // Effects (outgoing deck only). Echo and Room are sends with no bass and little treble, taken before
  // the fader so the last beat rings on; the gate chops the song itself.
  const fx = v.out?.fx;
  let send = null;
  if (fx && fx.kind !== 'gate') {
    send = gain(0);
    const wet = gain(loudGain(v.track)), thin = bq('highpass', 380), thin2 = bq('highpass', 380), soft = bq('lowpass', 4200);
    lp.connect(send).connect(thin).connect(thin2).connect(soft);
    if (fx.kind === 'room') {
      const rv = freeverb(ctx, { room: 0.3, damp: 0.9 });
      soft.connect(rv.input); rv.output.connect(gain(3 * fx.amount)).connect(wet);
    } else {
      for (let k = 1; k <= 3; k++) {
        const d = ctx.createDelay(4); d.channelCount = 2; d.channelCountMode = 'explicit';   // Safari empties a delay when its input goes from stereo to mono, as when the song stops
        d.delayTime.value = Math.min(3.9, k * fx.beats * v.out.beat);
        soft.connect(d).connect(gain(0.9 * fx.amount * Math.pow(0.42, k - 1))).connect(wet);
      }
    }
    wet.connect(out);
    // Safari throws away effects still ringing once the song before them is over: a silent source holds on to them.
    const hold = ctx.createConstantSource(); hold.offset.value = 0;
    hold.connect(soft); hold.start(toCtx(startT)); hold.stop(toCtx(stopT + 4)); nodes.push(hold);
  }

  // Reverb, on either song, after its fader: it follows the song's level and rings on when the song stops.
  // Each window has a room of its own, since each can be set to another size.
  const segs = [[v.in, 'b'], [v.out, 'a']].filter(([s]) => s), rooms = [];
  let revVol = null;
  for (const [seg, side] of segs) {
    if (!seg.curves.rev[side].some(p => p.v > 0)) continue;
    if (!revVol) { revVol = gain(); chopG.connect(revVol); }
    const g = gain(0), rv = freeverb(ctx, { room: seg.rev.room, damp: 0.5 });
    revVol.connect(g).connect(bq('highpass', 220)).connect(bq('lowpass', 7500)).connect(rv.input);
    rv.output.connect(gain(REV_LEVEL * Math.sqrt(1 - seg.rev.fb ** 2) * loudGain(v.track))).connect(out);
    rooms.push([seg, side, g]);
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

  function curveRaw(param, a, b, f, rate = AUTO_RATE) {
    const n = Math.max(2, Math.ceil((b - a) * rate));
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
  if (rooms.length) binds.push([duck.gain, 'rev', x => 1 - 0.5 * MAP.gain(x)], [revVol.gain, 'vol', MAP.gain]);
  if (send) binds.push([send.gain, 'fx', MAP.gain]);
  for (const k of Object.keys(gStem)) binds.push([gStem[k].gain, STEM_PARAM[k], x => MAP.gain(x) * (v.stems?.[k] ?? 1)]);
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

  // Swap between the two just outside each window, so the windows themselves are all EQ.
  const touched = t => Math.max(0, ...windows.map(([a, b]) => Math.min(1, Math.max(0, Math.min(t - (a - 2 * CLEAN_XF), b + 2 * CLEAN_XF - t) / CLEAN_XF))));
  eqd.gain.value = touched(startT); clean.gain.value = 1 - eqd.gain.value;
  for (const t of windows.flatMap(([a, b]) => [a - 2 * CLEAN_XF, a - CLEAN_XF, b + CLEAN_XF, b + 2 * CLEAN_XF]).sort((x, y) => x - y)) {
    if (t <= startT) continue;
    if (!touched.set) { touched.set = true; eqd.gain.setValueAtTime(touched(startT), toCtx(startT)); clean.gain.setValueAtTime(1 - touched(startT), toCtx(startT)); }
    eqd.gain.linearRampToValueAtTime(touched(t), toCtx(t)); clean.gain.linearRampToValueAtTime(1 - touched(t), toCtx(t));
  }

  // Beat gate: every other step ducked, deeper as the effect comes in. 8 ms edges, so it doesn't click.
  if (fx?.kind === 'gate') {
    const step = fx.beats * v.out.beat, a = Math.max(v.out.start, startT), b = Math.min(v.out.start + v.out.dur, stopT + 0.05);
    const chop = t => { const x = ((t - v.out.start) / step) % 1, e = 0.008 / step; return Math.min(1, Math.max(0, (x - 0.5) / e)) * Math.min(1, Math.max(0, (1 - x) / e)); };
    const deep = Math.min(1, fx.amount * 2);
    if (b - a > 0.01) curveRaw(gateG.gain, a, b, t => 1 - deep * MAP.gain(paramAt(v, 'fx', t)) * chop(t));
  }

  // Chops, and each window's reverb send. Both only inside the window they belong to.
  const inWindow = (param, seg, rest, f, rate) => {
    const a = Math.max(seg.start, startT), b = Math.min(seg.start + seg.dur, stopT + 0.05);
    if (b - a < 0.01) return;
    curveRaw(param, a, b, f, rate);
    param.setValueAtTime(rest, toCtx(b) + 0.001);
  };
  for (const [seg, side] of segs) {
    const beats = seg.chop?.[side];
    if (!beats) continue;
    const step = beats * seg.beat, e = Math.min(0.2, 0.006 / step), pts = seg.curves.cut[side];
    inWindow(chopG.gain, seg, 1, t => { const x = (t - seg.start) / step + 1e-6; return 1 - evalCurve(pts, (t - seg.start) / seg.dur) * (1 - chopGate(x % 1, e)); }, 1000);
  }
  for (const [seg, side, g] of rooms) inWindow(g.gain, seg, 0, t => evalCurve(seg.curves.rev[side], (t - seg.start) / seg.dur));

  // Clips: stretched intro, normal playback, loop map. Each fades a few ms at its edges.
  const clips = [];
  const tJ = steadyFrom(v);
  const sr = buf.sampleRate;
  const rho = v.rho ?? 1;
  // The steady part: the song itself, or (tempo changed) its key-locked tempo buffer.
  const steady = a => {
    if (Math.abs(rho - 1) <= 1e-4) return { buf, a, b: steadyTo(v), off: t => posAt(v, t), rate: 1, stem: (st, k) => ({ buf: st.bufs[k], off: t => posAt(v, t) - st.s0 / sr }) };
    const e = tempoed(ctx, buf, v, a);
    const q = t => (posAt(v, t) - e.p0) / rho;
    return { buf: e.buf, a, b: steadyTo(v), off: q, rate: 1, tempo: e,
      stem: (st, k) => { const x = tempoStem(ctx, e, st, k); return { buf: x.buf, off: t => q(t) - x.g0 / sr, g0: x.g0 }; } };
  };
  if (tJ > v.Ts && startT < tJ) {
    const entry = stretched(ctx, buf, v);
    clips.push({ buf: entry.buf, a: v.Ts, b: tJ, off: t => t - v.Ts, rate: 1,
      stem: (st, k, b) => ({ buf: stretchedStem(ctx, entry, st, k, b - v.Ts + 2 * XF), off: t => t - v.Ts }) });
  }
  const main = steady(tJ);
  if (!v.G || startT < v.G.t0) clips.push(main);
  // Beat sync: the part that eases to the next song's tempo, and plays on at it.
  let ease = null;
  if (v.G && stopT > v.G.t0) {
    const entry = glided(ctx, buf, v), t0 = v.G.t0;
    ease = { buf: entry.buf, a: t0, b: v.end, off: t => t - t0, rate: 1,
      stem: (st, k) => ({ buf: stretchedStem(ctx, entry, st, k, v.end - t0 + 2 * XF), off: t => t - t0 }) };
    clips.push(ease);
  }
  const loop = v.out?.loop;
  if (loop) {
    const ls = v.out.start, le = v.out.start + v.out.dur;
    for (const c of clips) c.b = Math.min(c.b, ls);
    const pl = posAt(v, ls), rl = rateAt(v, ls), beat = 60 / v.track.bpm;
    const lock = ease || (main.tempo && ls >= tJ ? main : null);
    // Move its pitch, if asked. Split drums stay as they are: only the notes move.
    const K = v.out.loopKey;
    const lap = (b, p, bs, ld) => { const e = K && keyedLoop(ctx, b, p, bs, ld, loop, K); return e || { buf: loopBuffer(ctx, b, p, bs, ld, loop) }; };
    const lapStem = (k, mix, b, p, bs, ld) => (K && k !== 'drums' ? keyedLoop(ctx, b, p, bs, ld, loop, K, mix).buf : loopBuffer(ctx, b, p, bs, ld, loop));
    if (lock) {
      // Loop the key-locked audio, so the loop keeps the song's pitch at its new tempo.
      const ql = lock.off(ls), bq = beat / rl, ld = v.out.dur;
      const full = lap(lock.buf, ql, bq, ld);
      clips.push({ buf: full.buf, a: ls, b: le, off: t => t - ls, rate: 1,
        stem: (st, k) => { const x = lock.stem(st, k); return { buf: lapStem(k, full, x.buf, ql - (x.g0 || 0) / sr, bq, ld), off: t => t - ls }; } });
    } else {
      const ld = v.out.dur * rl;
      const full = lap(buf, pl, beat, ld);
      clips.push({ buf: full.buf, a: ls, b: le, off: t => (t - ls) * rl, rate: rl,
        stem: (st, k) => ({ buf: lapStem(k, full, st.bufs[k], pl - st.s0 / sr, beat, ld), off: t => (t - ls) * rl }) });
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
    const tb = toCtx(b);
    let ta = toCtx(a), from = Math.max(0, off(a));
    if (rate === 1) {   // start on a whole sample: in between, the browser would blend neighbours and dull the treble
      const n = Math.ceil(ta * sr - 1e-6) / sr;
      from = Math.round((from + n - ta) * sr) / sr; ta = n;
    }
    const fin = a > x + 1e-3 || x > v.Ts + 1e-3 ? XF : 0.002;
    g.gain.setValueAtTime(0, ta);
    g.gain.linearRampToValueAtTime(1, ta + fin);
    const fout = b >= v.end - 1e-3 ? 0.002 : XF;
    g.gain.setValueAtTime(1, tb);
    g.gain.linearRampToValueAtTime(0, tb + fout);
    src.start(ta, from);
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
const RIDE_XF = 0.02;
// Where in its song a ride is at context time c.
function rideAt(R, c) {
  const s = R.segs.findLast(x => x.at <= c) || R.segs[0];
  return s.p0 + (s.p1 - s.p0) * Math.max(0, Math.min(1, (c - s.at) / (s.end - s.at)));
}
export class Engine {
  constructor() {
    this.ctx = null;
    this.cache = new Map();
    this.session = null;
    this.masterLevel = 0.9;
    this.ai = new AiStems();
    this.stems = new StemService(this.ai);
    this.pitched = new Map(); // songs at another pitch: 'what it was made from|semitones' -> buf (a promise)
    this.pitchedStems = new Map(); // 'id|semitones|...' -> { id, semis, s0, s1, p }, p a promise of their buffers
    this.grains = new Map();  // 'id|semitones' -> its grains (a promise)
    this.looped = new Map();  // songs with their loop written out: key -> buf
    this.muted = new Map();   // songs with some stems off: 'id|stems' -> { a, b, buf (a promise) }
    this.ai.on((what, id) => { if (what === 'done') { this.stems.drop(id); this.dropPitchedStems(id); this.dropMuted(id); } });
  }

  // Split the windows of this voice that use stems. A failed split plays without stems.
  prepareStems(v, buf, onProgress = null) {
    const regs = stemRegions(v, buf.sampleRate), id = v.track.id, room = this.ai.has(id) ? Math.round(STEM_ROOM * buf.sampleRate) : 0;
    const song = buf.plain || buf;                          // the song without its repeats
    const get = async r => {
      if (song.grains) return this.pitchStems(v, song, r, room, onProgress);
      return this.stems.covering(id, song, r.s0, r.s1) || this.stems.get(this.ctx, id, await this.getBuffer(id), r.s0 - room, r.s1 + room, onProgress);
    };
    if (v.again) {                                          // split the part of the song it is made of, then write the repeats out
      const sr = buf.sampleRate, wide = async r => {
        const s1 = Math.min(buf.length, r.s1), parts = unrolled(v, r.s0 / sr, s1 / sr), pad = Math.round(0.02 * sr);
        const lo = Math.max(0, Math.floor(Math.min(...parts.map(p => p[2])) * sr) - pad), hi = Math.min(song.length, Math.ceil(Math.max(...parts.map(p => p[2] + p[1] - p[0])) * sr) + pad);
        const x = await get({ ...r, s0: lo, s1: hi });
        return { s0: r.s0, s1, bufs: Object.fromEntries(STEMS.map(k => [k, writeOut(this.ctx, x.bufs[k], x.s0, v, r.s0, s1)])) };
      };
      return Promise.all(regs.map(r => wide(r).then(x => ({ ...r, ...x })).catch(e => { console.warn('Stem split failed', e); return null; }))).then(list => list.filter(Boolean));
    }
    return Promise.all(regs.map(r => get(r).then(x => ({ ...r, s0: x.s0, s1: x.s1, bufs: x.bufs }))
      .catch(e => { console.warn('Stem split failed', e); return null; })))
      .then(list => list.filter(Boolean));
  }

  ensure() {
    if (!this.ctx) {
      try { navigator.audioSession.type = 'playback'; } catch (e) { /* only on iPhone: play even with the ringer switched off */ }
      const ctx = this.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
      this.master = ctx.createGain();
      this.master.gain.value = this.masterLevel;
      this.master.connect(limiter(ctx));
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
    const p = db.getFile(id).then(blob => {
      if (!blob) throw Object.assign(new Error('its audio isn\'t saved here'), { missing: id });
      return this.decodeBlob(blob);
    }, e => { console.warn(e); throw new Error('this browser won\'t open its storage. Reload the page and try again'); });
    p.catch(() => this.cache.delete(id));
    this.cache.set(id, p);
    this.trim();
    return p;
  }

  // The same for work in the background: a song that isn't in memory already isn't kept there after.
  async peek(id) {
    if (this.cache.has(id)) return this.cache.get(id);
    const blob = await db.getFile(id);
    if (!blob) throw new Error('its audio isn\'t saved here');
    return this.decodeBlob(blob);
  }
  // Let go of every song but these, and of every copy at another speed. What is playing goes on.
  free(keep = []) {
    dropCopies(() => true);
    const ids = new Set([...this.cache.keys(), ...[...this.pitched.keys(), ...this.muted.keys(), ...this.looped.keys()].map(k => k.split('|')[0]), ...[...this.pitchedStems.values()].map(x => x.id), ...[...this.stems.cache.keys()].map(k => k.split('|')[1])]);
    for (const id of ids) if (!keep.includes(id)) { this.forget(id); this.stems.drop(id); }
  }

  trim() {
    while (this.cache.size > CACHE_SIZE) this.cache.delete(this.cache.keys().next().value);
  }

  forget(id) { this.cache.delete(id); dropCopies(e => e.id === id); for (const k of [...this.pitched.keys()]) if (k.startsWith(id + '|')) this.pitched.delete(k); this.dropPitchedStems(id); this.dropMuted(id); }
  dropPitchedStems(id) { for (const [k, x] of [...this.pitchedStems]) if (x.id === id) this.pitchedStems.delete(k); }
  // Also what was made from them at another pitch.
  dropMuted(id) {
    for (const k of [...this.looped.keys()]) if (k.startsWith(id + '|')) this.looped.delete(k);
    for (const k of [...this.muted.keys()]) if (k.startsWith(id + '|')) this.muted.delete(k);
    for (const k of [...this.pitched.keys()]) if (k.startsWith(id + '|') && !k.startsWith(id + '|p')) this.pitched.delete(k);
  }

  // A song (or what is left of it with stems off) `semis` semitones higher or lower, at the same speed and
  // with everything where it was. The grains are kept with it, so its stems can be moved alike.
  shiftPitch(buf, id, semis) {
    const name = `${buf.seamKey ?? id}|p${semis}`, was = this.pitched.get(name);
    this.pitched.delete(name);
    const p = was || (async () => {
      const sr = buf.sampleRate, n = buf.length, out = this.ctx.createBuffer(buf.numberOfChannels, n, sr);
      const grains = await this.grainsOf(buf, id, semis);
      const chans = Array.from({ length: buf.numberOfChannels }, (_, c) => this.playGrains(buf.getChannelData(c), 0, sr, grains, n));
      (await Promise.all(chans)).forEach((y, c) => out.copyToChannel(y, c));
      return Object.assign(out, { grains, seamKey: name });
    })();
    if (!was) p.catch(() => { if (this.pitched.get(name) === p) this.pitched.delete(name); });
    this.pitched.set(name, p);
    while (this.pitched.size > PITCHED_SIZE) this.pitched.delete(this.pitched.keys().next().value);
    return p;
  }
  // A song has one set of grains for each pitch, with or without some of its stems.
  grainsOf(buf, id, semis) {
    const key = `${id}|${semis}`, was = this.grains.get(key);
    this.grains.delete(key);
    const g = was || (async () => {
      const song = buf.seamKey ? await this.getBuffer(id) : buf, sr = song.sampleRate, n = song.length, L = song.getChannelData(0), mono = new Float32Array(n);
      const R = song.numberOfChannels > 1 ? song.getChannelData(1) : L;
      for (let i = 0; i < n; i++) mono[i] = L[i] + R[i];
      return (await this.pitchJob({ mono, sr, semis }))?.grains ?? pitchGrains(mono, sr, semis);
    })();
    if (!was) g.catch(() => { if (this.grains.get(key) === g) this.grains.delete(key); });
    this.grains.set(key, g);
    while (this.grains.size > GRAINS_SIZE) this.grains.delete(this.grains.keys().next().value);
    return g;
  }
  // Output samples [s0, s0 + n) of one channel read with those grains. x starts at song sample x0.
  async playGrains(x, x0, sr, grains, n, s0 = 0) {
    const done = await this.pitchJob({ x, x0, sr, grains, n, s0 });
    if (done) return done.y;
    const y = new Float32Array(n);
    await soft(pitchSteps(x, x0, sr, grains, y, s0), () => true);
    return y;
  }
  // In a worker, a few at a time. Null if there is none: then it's done here.
  async pitchJob(msg) {
    const L = this.lanes ||= { free: PHONE ? 1 : 4, wait: [] };
    if (L.free) L.free--; else await new Promise(f => L.wait.push(f));
    let w = null;
    try {
      return await new Promise(done => {
        w = new Worker(new URL('./pitch-worker.js', import.meta.url), { type: 'module' });
        w.onmessage = ({ data }) => done(data.error ? null : data);
        w.onerror = () => done(null);
        w.postMessage(msg);
      });
    } catch (e) { return null; }
    finally { w?.terminate(); const next = L.wait.shift(); if (next) next(); else L.free++; }
  }
  // The stems of region r at the pitch of buf, with `room` samples to spare either side. A little more of
  // each is read, for the grains at the edges.
  pitchStems(v, buf, r, room, onProgress) {
    const id = v.track.id, sr = buf.sampleRate, s1 = Math.min(buf.length, r.s1), P = this.pitchedStems;
    for (const [k, x] of P) if (x.id === id && x.semis === v.semis && x.s0 <= r.s0 && x.s1 >= s1) { P.delete(k); P.set(k, x); return x.p; }
    const a = Math.max(0, r.s0 - room), b = Math.min(buf.length, s1 + room), key = `${id}|${v.semis}|${a}|${b}`, more = Math.round(0.1 * sr);
    const p = (async () => {
      const song = await this.getBuffer(id), had = this.stems.has(id, song, a - more, b + more);
      const wide = await this.stems.get(this.ctx, id, song, a - more, b + more, onProgress), bufs = {};
      if (!had) this.stems.release(id, song, a - more, b + more);   // only these copies are played
      await Promise.all(STEMS.map(async k => {
        const y = bufs[k] = this.ctx.createBuffer(2, b - a, sr);
        const chans = await Promise.all([0, 1].map(c => this.playGrains(wide.bufs[k].getChannelData(c), wide.s0, sr, buf.grains, b - a, a)));
        chans.forEach((x, c) => y.copyToChannel(x, c));
      }));
      return { s0: a, s1: b, bufs };
    })();
    p.catch(() => P.delete(key));
    P.set(key, { id, semis: v.semis, s0: a, s1: b, p });
    const size = x => (x.s1 - x.s0) * 32;
    let held = [...P.values()].reduce((n, x) => n + size(x), 0);
    for (const [k, x] of [...P].slice(0, -2)) { if (held <= PITCHED_STEMS) break; P.delete(k); held -= size(x); }
    return p;
  }

  // What voice v plays from: its song, at the pitch it is set to.
  async voiceBuffer(v) {
    const buf = await this.pitchedBuffer(v);
    if (!v.again) return buf;
    const key = (buf.seamKey ?? v.track.id) + againKey(v), was = this.looped.get(key);
    this.looped.delete(key);
    const out = was?.plain === buf ? was : withRepeats(this.ctx, buf, v);
    this.looped.set(key, out);
    while (this.looped.size > LOOPED_SIZE) this.looped.delete(this.looped.keys().next().value);
    return out;
  }
  async pitchedBuffer(v) {
    const buf = await this.songBuffer(v);
    if (!v.semis) return buf;
    return this.shiftPitch(buf, v.track.id, v.semis).catch(e => { console.warn('could not change the pitch of', v.track.name, e); return buf; });
  }
  // Its song, or with stems off on its deck, the song without them. With the
  // quick split, only the part this mix plays is made. If that fails, the whole song plays.
  async songBuffer(v) {
    const buf = await this.getBuffer(v.track.id), off = offStems(v);
    if (!off.length) return buf;
    const id = v.track.id, name = `${id}|${off.join()}`, was = this.muted.get(name), sr = buf.sampleRate;
    const last = Math.max(srcOf(v, posAt(v, v.end)), v.again?.e ?? 0, v.out ? srcOf(v, posAt(v, v.out.start) + v.out.dur * rateAt(v, v.out.start)) : 0);
    let a = Math.max(0, Math.floor((Math.min(posAt(v, v.Ts), v.again?.s ?? Infinity) - 2) * sr)), b = Math.min(buf.length, Math.ceil((last + 2) * sr));
    if (this.ai.has(id)) { a = 0; b = buf.length; }        // quick with AI stems, and then moving a window changes nothing
    if (was && was.a <= a && was.b >= b) { this.muted.delete(name); this.muted.set(name, was); }
    else {
      if (was) { a = Math.min(a, was.a); b = Math.max(b, was.b); }
      const e = { a, b, buf: this.stems.without(id, buf, off, a, b).then(chans => {
        const m = this.ctx.createBuffer(2, buf.length, sr);
        chans.forEach((x, c) => m.copyToChannel(x, c));
        m.seamKey = `${name}|${++this.mutedSeq}`;
        return m;
      }) };
      e.buf.catch(() => { if (this.muted.get(name) === e) this.muted.delete(name); });
      this.muted.delete(name); this.muted.set(name, e);
      while (this.muted.size > MUTED_SIZE) this.muted.delete(this.muted.keys().next().value);
    }
    return this.muted.get(name).buf.catch(err => { console.warn('could not take stems out of', v.track.name, err); return buf; });
  }
  mutedSeq = 0;

  now() {
    const s = this.session;
    if (!s) return null;
    const c = this.ctx.currentTime, L = s.loop;
    if (s.ride?.segs.length && c >= s.ride.segs[0].at) return timeAtPos(s.ride.v, rideAt(s.ride, c));
    if (L && c >= L.sw) return L.tb + ((c - L.cb) % L.Lout);  // going round a live loop
    return s.s + (c - s.t0);
  }

  get playing() { return !!this.session; }

  // voices from buildTimeline; play mix time [from, until).
  // hold: what is playing goes on until the new place is ready, instead of a silence.
  async play(voices, { from = 0, until = null, onEnd = null, tag = null, onStatus = null, hold = false } = {}) {
    if (!hold) this.stop();
    await this.resume();
    const token = {};
    this.pending = token;
    let prep;
    this.holding = hold ? token : null;
    try { prep = await this.prepare(voices, from, onStatus, () => this.pending === token); }
    catch (e) { if (this.pending === token) this.stop(); throw e; }
    if (this.pending !== token) return false;
    if (hold) this.stop();
    this.holding = null;
    this.startSession(voices, prep, { from, until, onEnd, tag });
    return true;
  }

  // Pre-load (and pre-stretch, and split stems for) everything that starts in the next 20 s.
  async prepare(voices, from, onStatus = null, alive = () => true) {
    const mine = ++turn, ai = v => this.ai.has(v.track.id);
    const first = voices.filter(v => v.end > from && v.Ts < from + 20);
    const muting = first.some(v => offStems(v).length);
    const what = vs => (vs.every(ai) ? 'load' : 'stems');        // AI stems are only read; the others are split now
    if (muting) onStatus?.(what(first.filter(v => offStems(v).length))); else if (first.some(v => v.semis)) onStatus?.('pitch');
    const bufs = await Promise.all(first.map(v => this.voiceBuffer(v)));
    if (!muting) onStatus?.(null);
    const using = first.filter((v, i) => stemRegions(v, bufs[i].sampleRate).length), needStems = muting || using.length > 0;
    if (using.length) onStatus?.(what(using));
    const stemSets = await Promise.all(first.map((v, i) => this.prepareStems(v, bufs[i])));
    if (needStems) onStatus?.(null);
    for (let i = 0; i < first.length && alive(); i++) await stretchAhead(this.ctx, bufs[i], first[i], alive);
    return { first, stemSets, bufs, turn: mine };
  }

  // at: the context time mix time `from` plays at (default: right away).
  startSession(voices, prep, { from, until = null, onEnd = null, tag = null, at = null }) {
    const ctx = this.ctx;
    const bus = ctx.createGain();
    bus.connect(this.master);
    const sess = {
      voices, s: from, t0: at ?? ctx.currentTime + 0.12, until, onEnd, tag, bus, turn: prep.turn,
      started: new Set(), loading: new Set(), nodes: [],
      stemsFor: new Map(prep.first.map((v, i) => [v, prep.stemSets[i]])),
    };
    this.session = sess;
    this.tick();
    sess.timer = setInterval(() => this.tick(), 250);
    return sess;
  }

  // ---------- tempo, while playing ----------
  // Song `id` is playing on its own: play it at `rho` times its own speed from now on, key kept, a
  // moment at a time, so you hear a tempo slider as it moves. swap() then hands over to the whole mix
  // at the new tempo. False if it can't, such as during a transition: swap() still changes it then.
  ride(id, rho) {
    const sess = this.session;
    if (!sess || sess.preview || sess.loop) return false;
    if (sess.ride) {
      if (sess.ride.v.track.id !== id) return false;
      this.pending = {};                                  // a hand-over still being made is for the tempo before this one
      sess.ride.rho = rho;
      return true;
    }
    const now = this.now(), v = sess.voices.find(x => !x.layer && x.track.id === id && x.Ts <= now && now < x.end);
    if (!v || !sess.started.has(v) || now < steadyFrom(v) || now + 0.5 > Math.min(steadyTo(v), v.out?.start ?? Infinity)
      || sess.voices.some(o => o !== v && o.Ts < now + 0.5 && o.end > now)) return false;
    this.pending = {};
    const R = sess.ride = { v, rho, segs: [], nodes: [], next: 0 };
    this.voiceBuffer(v).then(buf => { if (this.session === sess && sess.ride === R) this.startRide(sess, R, buf); });
    return true;
  }
  startRide(sess, R, buf) {
    const ctx = this.ctx, v = R.v, sw = Math.max(ctx.currentTime + 0.06, sess.t0 + 0.02), chans = [];
    for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c));
    R.stream = new StretchStream(chans, buf.sampleRate, posAt(v, sess.s + (sw - sess.t0)), v.rho ?? 1);
    R.sr = buf.sampleRate; R.dur = buf.duration; R.next = sw;
    R.gain = ctx.createGain(); R.gain.gain.value = 0;
    R.loud = ctx.createGain(); R.loud.gain.value = loudGain(v.track);
    R.gain.connect(R.loud).connect(this.master);
    this.fillRide(sess);
    R.gain.gain.setValueAtTime(0, sw); R.gain.gain.linearRampToValueAtTime(1, sw + RIDE_XF);
    sess.bus.gain.setValueAtTime(1, sw); sess.bus.gain.linearRampToValueAtTime(0, sw + RIDE_XF);
    for (const n of sess.nodes) { try { n.stop(sw + RIDE_XF + 0.01); } catch (e) { /* not started */ } }
    R.timer = setInterval(() => this.fillRide(sess), 40);
  }
  // Keeps the next `ahead` seconds ready. Pieces overlap by 4 ms of the same sound, so they join unheard.
  fillRide(sess, ahead = PHONE ? 0.35 : 0.22) {
    const R = sess.ride, ctx = this.ctx, sr = R.sr, n = Math.round(0.08 * sr), xf = Math.round(0.004 * sr);
    if (R.stream.p > R.dur - 0.15) { const cb = sess.onEnd; this.stop(); cb?.(); return; }
    while (R.next < ctx.currentTime + ahead) {
      if (R.next < ctx.currentTime + 0.005) R.next = ctx.currentTime + 0.02;   // the page was busy for too long
      const first = !R.segs.length, p0 = R.stream.p, out = R.stream.next(n, R.rho, xf);
      const b = ctx.createBuffer(out.length, n + xf, sr);
      out.forEach((y, c) => {
        for (let i = 0; i < xf; i++) { const w = (i + 0.5) / xf; if (!first) y[i] *= w; y[n + i] *= 1 - w; }
        b.copyToChannel(y, c);
      });
      const src = ctx.createBufferSource(); src.buffer = b; src.connect(R.gain); src.start(R.next);
      R.nodes.push(src); if (R.nodes.length > 40) R.nodes.shift();
      R.segs.push({ at: R.next, end: R.next + n / sr, p0, p1: R.stream.p });
      if (R.segs.length > 60) R.segs.splice(0, 20);
      R.next += n / sr;
    }
  }

  // ---------- live loops ----------
  // Loops `beats` beats of voice v, like a DJ's loop button: from its next beat, or from song position
  // pb (where you tapped In). While it loops, a new length or a `shift` in beats changes it on the next
  // beat, in time. The mix clock holds still meanwhile (now() goes round the loop); exitLoop() carries
  // on from the loop's end at the end of a pass. During a transition the clock runs on instead, and v loops
  // under the song coming in (mixLoop); then `voices` is what plays from now on.
  // semis: its pitch, up or down. Leaving the loop goes back to the song's own.
  async liveLoop(v, { beats = null, pb = null, shift = 0, semis = null } = {}) {
    const sess = this.session;
    if (!sess || sess.preview || !v?.track?.bpm) return { ok: false, why: 'Play the mix first.' };
    if (sess.ride) return { ok: false, why: 'Still changing the tempo. Try the loop again in a second.' };
    v = sess.voices.find(x => !x.layer && x.track.id === v.track.id && x.Ts === v.Ts) || v;
    if (!sess.loop && v.out && this.now() >= v.out.start) return this.loopInMix(v, { beats, pb, shift });
    const buf = await this.voiceBuffer(v);
    if (this.session !== sess || sess.ride) return { ok: false };
    const ctx = this.ctx, beat = 60 / v.track.bpm, nowMix = this.now(), cur = sess.loop?.v === v ? sess.loop : null;
    if (sess.loop && !cur) return { ok: false, why: 'Exit the loop on the other song first.' };
    if (cur?.exiting) return { ok: false };
    if (!cur && (nowMix < v.Ts || nowMix >= v.end)) return { ok: false, why: 'That song isn\'t playing.' };
    beats = beats ?? cur?.beats ?? 4; semis = semis ?? cur?.semis ?? 0;
    if (pb != null) pb = toU(v, pb);
    else if (cur) pb = cur.pb + shift * beat;
    else { const u = posAt(v, nowMix), p = srcOf(v, u); pb = u - p + v.track.firstBeat + Math.ceil((p - v.track.firstBeat) / beat + 0.08) * beat; }
    const Lsrc = beats * beat, tb = timeAtPos(v, pb);
    if (v.out && tb >= v.out.start - 1e-3) return cur ? { ok: false, why: 'The next mix starts there. Exit the loop to go into it.' } : this.loopInMix(v, { beats, pb: srcOf(v, pb), shift });
    const rho = cur ? cur.rho : rateAt(v, tb), Lout = Lsrc / rho, step = beat / rho;
    const over = sess.voices.filter(o => o !== v && o.Ts < tb + Lout && o.end > tb - 0.05);
    if (over.some(o => o.layer)) return { ok: false, why: 'Deck 3 is playing on top. Loop once it ends, or during the mix.' };
    if (tb < v.Ts || over.some(o => o.Ts <= v.Ts)) return { ok: false, why: 'That part is still in the last mix.' };
    // A loop that reaches into the next mix, or over a tempo change, is left by playing its first beats once
    // more: they sound the same as another pass, and the mix then comes in as planned.
    const again = over.length > 0 || Math.abs(rateAt(v, tb + Lout) - rho) > 1e-4;
    if (pb < 0 || pb + Lsrc > buf.duration - 0.05) return { ok: false, why: 'That would run past the end of the song.' };
    // cb: when the loop began, as if it had always been going round; sw: the beat it is heard from.
    const cb = cur ? cur.cb : sess.t0 + (tb - sess.s), soon = ctx.currentTime + 0.03;
    const sw = cb >= soon ? cb : cb + Math.ceil((soon - cb) / step) * step;
    let phase = (sw - cb) % Lout;
    if (Lout - phase < 1e-4) phase = 0;
    const { src, gain } = this.loopVoice(this.loopAudio(buf, pb, Lsrc, rho, semis), v, sess);
    src.start(sw, phase);
    gain.gain.setValueAtTime(0, sw); gain.gain.linearRampToValueAtTime(1, sw + 0.004);
    if (cur) {
      cur.gain.gain.setValueAtTime(1, sw); cur.gain.gain.linearRampToValueAtTime(0, sw + 0.004);
      cur.src.stop(sw + 0.02);
      Object.assign(cur, { src, gain, pb, tb, beats, semis, Lsrc, Lout, again, cb: sw - phase });
    } else {
      // The scheduled mix fades out as the loop takes over.
      sess.bus.gain.setValueAtTime(1, sw); sess.bus.gain.linearRampToValueAtTime(0, sw + 0.004);
      for (const n of sess.nodes) if (n !== src) { try { n.stop(sw + 0.02); } catch (e) { /* not started */ } }
      sess.loop = { v, pb, tb, cb, sw, beats, semis, Lsrc, Lout, rho, again, src, gain, buf };
    }
    return { ok: true, beats };
  }

  async loopInMix(v, how) {
    const sess = this.session, r = mixLoop(v, this.now(), how);
    if (!r.v) return { ok: false, why: r.why };
    const voices = sess.voices.map(x => (x === v ? r.v : x));
    return (await this.swap(voices)) ? { ok: true, beats: r.v.out.live.beats, voices } : { ok: false };
  }
  // Moves the loop you hear to `semis` semitones from its own pitch, on its next beat. Gives the same as liveLoop.
  async loopPitch(semis) {
    const sess = this.session, L = sess?.loop, M = this.mixLooping;
    if (L) return this.liveLoop(L.v, { semis });
    const v = M && pitchLoop(M, this.now(), semis);
    if (!v) return { ok: false };
    const voices = sess.voices.map(x => (x === M ? v : x));
    return (await this.swap(voices)) ? { ok: true, voices } : { ok: false };
  }
  // The song looping in a transition right now, if any.
  get mixLooping() {
    const t = this.session && !this.session.loop ? this.now() : null;
    return t == null ? null : this.session.voices.find(v => !v.layer && t < v.end && loopNow(v, t)) || null;
  }

  // The loop's audio: [pb, pb + Lsrc) of the song at tempo rho (key kept), with its end
  // crossfaded into its start so it repeats without a click, `semis` semitones up or down.
  loopAudio(buf, pb, Lsrc, rho, semis = 0) {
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
    const b = this.ctx.createBuffer(out.length, n, sr);
    out.forEach((y, c) => {
      const z = y.slice(0, n);
      for (let i = 0; i < xf; i++) { const w = i / xf; z[i] = z[i] * w + (y[n + i] || 0) * (1 - w); } // tail flows into head
      out[c] = z;
    });
    if (semis) {   // shifted with some of the loop on either side, so its ends still meet
      const pad = Math.round(0.15 * sr), long = out.map(z => Float32Array.from({ length: n + 2 * pad + xf }, (_, i) => z[(((i - pad) % n) + n) % n]));
      out = pitchGlide(long, sr, () => semis).map(y => { const z = y.slice(pad, pad + n); for (let i = 0; i < xf; i++) { const w = i / xf; z[i] = z[i] * w + y[pad + n + i] * (1 - w); } return z; });
    }
    out.forEach((z, c) => b.copyToChannel(z, c));
    return b;
  }

  loopVoice(lb, v, sess) {
    const src = this.ctx.createBufferSource();
    src.buffer = lb; src.loop = true;
    const gain = this.ctx.createGain(); gain.gain.value = 0;
    const loud = this.ctx.createGain(); loud.gain.value = loudGain(v.track);
    src.connect(gain).connect(loud).connect(this.master);
    sess.nodes.push(src);
    sess.loopNodes = [...(sess.loopNodes || []), gain, loud];
    return { src, gain };
  }

  // Leave the loop at the end of a loop pass and carry on from the loop's end. In a transition, gives the
  // voices that play from now on, as liveLoop does.
  async exitLoop() {
    const sess = this.session, L = sess?.loop, M = this.mixLooping;
    if (M) return loopNow(M, this.now())?.exiting ? false : (await this.loopInMix(M, { exit: true })).voices || false;
    if (!L || L.exiting) return false;
    L.exiting = true;
    const from = L.again ? L.tb : L.tb + L.Lout;         // mix time right after the loop
    const prep = await this.prepare(sess.voices, from);
    if (this.session !== sess) return false;
    const c = this.ctx.currentTime + 0.08;
    const k = Math.max(1, Math.ceil((c - L.cb) / L.Lout));
    const at = L.cb + k * L.Lout;                        // a loop boundary still ahead
    clearInterval(sess.timer);
    L.gain.gain.setValueAtTime(1, at); L.gain.gain.linearRampToValueAtTime(0, at + 0.004);
    try { L.src.stop(at + 0.02); } catch (e) { /* stopped */ }
    const old = sess;
    setTimeout(() => { for (const n of old.nodes) { try { n.stop(); } catch (e) { /* done */ } } old.bus.disconnect(); for (const g of old.loopNodes || []) g.disconnect(); }, Math.max(0, (at - this.ctx.currentTime) * 1000) + 200);
    const next = this.startSession(sess.voices, prep, { from, until: sess.until, onEnd: sess.onEnd, tag: sess.tag, at });
    next.bus.gain.setValueAtTime(0, at); next.bus.gain.linearRampToValueAtTime(1, at + 0.004);
    return true;
  }

  // Change the voices while they play, without a gap: the same moment carries on with the new ones.
  // carry: { from, to }, the playing song's old and new voice, when the new ones run on another clock (a
  // new tempo): then it's the same place in that song. Everything slow is done before the change.
  async swap(voices, onStatus = null, carry = null) {
    const old = this.session;
    if (!old || old.preview || old.loop) return false;
    const token = this.pending = {}, alive = () => this.session === old && this.pending === token && !old.loop;
    const ctx = this.ctx, clock = c => old.s + (c - old.t0);
    const there = c => (old.ride?.segs.length ? timeAtPos(carry?.to ?? old.ride.v, rideAt(old.ride, c)) : carry ? timeAtPos(carry.to, posAt(carry.from, clock(c))) : clock(c));
    const prep = await this.prepare(voices, there(Math.max(ctx.currentTime, old.t0)), onStatus, alive);
    if (!alive()) return false;
    // A dry run into a graph nobody hears makes the stems and loops too, and shows how long scheduling takes here.
    const dry = new OfflineAudioContext(2, 1, ctx.sampleRate), start = there(Math.max(ctx.currentTime, old.t0));
    const pass = (v, i) => scheduleVoice(dry, dry.destination, v, prep.bufs[i], { toCtx: x => Math.max(0, x - start), startT: Math.max(start, v.Ts), stopT: v.end, stems: prep.stemSets[i] });
    for (let i = 0; i < prep.first.length; i++) {
      if (old.ride?.stream) this.fillRide(old, 1.5);
      pass(prep.first[i], i);
      await breath();
      if (!alive()) return false;
    }
    const t = performance.now();
    prep.first.forEach(pass);                             // all made now: this is what scheduling alone takes
    const at = Math.max(ctx.currentTime + 0.1 + Math.min(0.6, 1.5 * (performance.now() - t) / 1000), old.t0 + 0.02);
    if (old.ride?.stream) this.fillRide(old, at - ctx.currentTime + 0.1);
    if (this.session !== old) return false;
    const from = Math.max(0, there(at)), was = old.ride?.gain ?? old.bus, xf = carry ? RIDE_XF : 0.01;
    clearInterval(old.timer); clearInterval(old.ride?.timer);
    was.gain.setValueAtTime(1, at); was.gain.linearRampToValueAtTime(0, at + xf);
    setTimeout(() => { for (const n of [...old.nodes, ...(old.ride?.nodes || [])]) { try { n.stop(); } catch (e) { /* done */ } } old.bus.disconnect(); old.ride?.loud?.disconnect(); }, (at - ctx.currentTime) * 1000 + 300);
    const next = this.startSession(voices, prep, { from, until: old.until, onEnd: old.onEnd, tag: old.tag, at });
    next.bus.gain.setValueAtTime(0, at); next.bus.gain.linearRampToValueAtTime(1, at + xf);
    return true;
  }

  get riding() { return !!this.session?.ride; }
  get looping() {
    const L = this.session?.loop, M = this.mixLooping, N = M && loopNow(M, this.now());
    return L ? { v: L.v, beats: L.beats, semis: L.semis || 0, exiting: !!L.exiting } : N ? { v: M, beats: N.beats, semis: M.out.loopKey?.semis || 0, exiting: !!N.exiting, inMix: true, planned: !!N.planned } : null;
  }
  get loopRange() { const L = this.session?.loop; return L ? { v: L.v, pb: srcOf(L.v, L.pb), Lsrc: L.Lsrc, beats: L.beats, semis: L.semis || 0 } : null; }

  stop() {
    this.pending = null;
    const sess = this.session;
    if (!sess) return;
    this.session = null;
    clearInterval(sess.timer);
    const t = this.ctx.currentTime;
    sess.bus.gain.setTargetAtTime(0, t, 0.015);
    clearInterval(sess.ride?.timer);
    for (const g of [sess.loop?.gain, sess.ride?.gain]) g?.gain.setTargetAtTime(0, t, 0.015);
    setTimeout(() => {
      for (const s of [...sess.nodes, ...(sess.ride?.nodes || [])]) { try { s.stop(); } catch (e) { /* already stopped */ } }
      sess.bus.disconnect(); sess.ride?.loud?.disconnect();
      for (const g of sess.loopNodes || []) g.disconnect();
    }, 150);
  }

  // Everything due soon is made: let go of copies from before this playback, and of songs that are over.
  tidy(sess) {
    const now = this.now(), due = new Set(sess.voices.filter(v => v.end > now).map(v => v.track.id));
    dropCopies(e => e.turn < sess.turn || !due.has(e.id));
  }

  tick() {
    const sess = this.session;
    if (!sess || sess.loop || sess.ride) return;   // a live loop holds the mix where it is; a ride plays by itself
    const now = this.now();
    const tail = v => Math.max(v.out?.fx ? 2 : 0, v.out?.curves.rev.a.some(p => p.v > 0) ? v.out.rev.tail : 0);
    const endAll = sess.until ?? Math.max(...sess.voices.map(v => v.end + tail(v))) + 1;
    if (now >= endAll) {
      if (this.holding && this.holding === this.pending) return;   // over, but another place is about to play
      const cb = sess.onEnd;
      this.stop();
      if (cb) cb();
      return;
    }
    if (sess.preview) { this.previewTick(sess, now); return; }
    for (const v of sess.voices) {
      if (sess.started.has(v) || sess.loading.has(v)) continue;
      if (v.end <= now || (sess.until != null && v.Ts >= sess.until)) { sess.started.add(v); continue; }
      if (v.Ts - now < 40) {  // pre-buffer well ahead of the window
        sess.loading.add(v);
        this.voiceBuffer(v).then(async buf => {
          const ready = sess.stemsFor.get(v), stems = ready || await this.prepareStems(v, buf);
          if (!ready) await stretchAhead(this.ctx, buf, v, () => this.session === sess);
          if (this.session !== sess || sess.ride) { sess.loading.delete(v); return; }
          sess.loading.delete(v); sess.started.add(v);
          const startT = Math.max(sess.s, v.Ts, this.now() + 0.05);
          const stopT = sess.until != null ? Math.min(v.end, sess.until) : v.end;
          const toCtx = t => sess.t0 + (t - sess.s);
          sess.nodes.push(...scheduleVoice(this.ctx, sess.bus, v, buf, { toCtx, startT, stopT, stems }));
          if (!sess.loading.size) this.tidy(sess);
        }).catch(err => {
          console.error(err);
          sess.loading.delete(v); sess.started.add(v);
        });
      }
    }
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

// Only acts when songs add up to more than full level. One song on its own passes through as it is,
// a touch quieter (0.45 dB), which leaves room for the peaks a limiter lets slip.
export function limiter(ctx, dest = ctx.destination) {
  const c = ctx.createDynamicsCompressor();
  c.threshold.value = 0; c.knee.value = 0; c.ratio.value = 20;
  c.attack.value = 0.001; c.release.value = 0.12;
  const trim = ctx.createGain(); trim.gain.value = 0.95;
  c.connect(trim).connect(dest);
  return c;
}

// Render mix time [from, from + dur) offline. buffers: Map(trackId -> AudioBuffer).
// stems: optional Map(voice -> regions with their split), as Engine.prepareStems gives.
export async function renderOffline(voices, buffers, { from = 0, dur, sampleRate = 44100, useLimiter = false, stems = null } = {}) {
  const ctx = new OfflineAudioContext(2, Math.ceil(dur * sampleRate), sampleRate);
  const out = ctx.createGain();
  if (useLimiter) out.connect(limiter(ctx)); else out.connect(ctx.destination);
  const toCtx = t => t - from;
  for (const v of voices) {
    if (v.end <= from || v.Ts >= from + dur) continue;
    const buf = buffers.get(v.track.id);
    scheduleVoice(ctx, out, v, v.again ? withRepeats(ctx, buf, v) : buf, { toCtx, startT: Math.max(from, v.Ts), stopT: Math.min(v.end, from + dur), stems: stems?.get(v) || [] });
  }
  return ctx.startRendering();
}
