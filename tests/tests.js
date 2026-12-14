// Acceptance tests from the reproduction spec, plus unit tests. DSP tests render the real
// engine graph with OfflineAudioContext and measure the output.
import { analyze, keyFromSamples, camelot, loudness, fft, GRID_OK } from '../js/analysis.js';
import { renderOffline, loopBuffer, TARGET_LUFS, stemRegions } from '../js/engine.js';
import { splitRegion, regionSlice, STEMS } from '../js/stems.js';
import { AiStems, stemPeaks } from '../js/aistems.js';
import { matchSet, splitRequest, energyArc, songEnergy, pairMode } from '../js/setbuilder.js';
import { parseLrc, sectionsFromLines, queriesFor } from '../js/lyricsmap.js';
import { alignBeats } from '../js/auto.js';
import { radioTransition, vocalBarsFrom } from '../js/dj.js';
import { buildTimeline, transitionTiming, posAt, rateAt, timeAtPos, syncRate } from '../js/timeline.js';
import {
  evalCurve, applyPreset, setStyle, transitionLabel, validateTransition, migrateTransition, resolveCurves, PRESETS, setCurve, STEM_KEYS,
} from '../js/curves.js';
import { PRESETS as LEGACY } from '../js/legacy-presets.js';
import { autoTransition, smartReorder, camelotDistance, pathCost } from '../js/auto.js';
import { Editor, NUDGE } from '../js/editor.js';
import { structure, candidates, rulePlan, planMix, TECHNIQUES, firstVerse, chorusEnds, phraseOffset, researchCandidates, researchPoints, RESEARCH_TYPES, overlapSeconds, phrase32, phraseCandidates, songMap } from '../js/dj.js';
import { exampleOf, collectExamples, learnStyle, isMine } from '../js/style.js';
import { wordplayPoints, wordplayTransition } from '../js/wordplay.js';
import { train as trainModel, modelPick, examplesFrom } from '../js/learn.js';

const SR = 44100;
const results = [];
const out = document.getElementById('out');
function report(name, ok, detail = '') {
  results.push({ name, ok, detail });
  const d = document.createElement('div');
  d.className = 't ' + (ok ? 'pass' : 'fail');
  d.innerHTML = `${ok ? '✓' : '✗'} ${name}<small></small>`;
  d.querySelector('small').textContent = detail;
  out.appendChild(d);
}
async function test(name, fn) {
  try {
    const r = await fn();
    report(name, r.ok, r.detail);
  } catch (e) {
    console.error(e);
    report(name, false, 'threw: ' + (e.stack || e.message));
  }
}

// ---------- signal helpers ----------
let seed = 1;
const rand = () => { // mulberry32
  seed = (seed + 0x6D2B79F5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
};
function makeBuf(dur, fn, fnR = null) {
  const n = Math.round(dur * SR);
  const b = new AudioBuffer({ length: n, sampleRate: SR, numberOfChannels: 2 });
  const L = b.getChannelData(0), R = b.getChannelData(1);
  for (let i = 0; i < n; i++) { L[i] = fn(i / SR, i); R[i] = fnR ? fnR(i / SR, i) : L[i]; }
  return b;
}
const noiseBuf = (dur, amp, s) => { seed = s; const arr = new Float32Array(Math.round(dur * SR)).map(() => rand() * amp); return makeBuf(dur, (t, i) => arr[i]); };
const sineBuf = (dur, f, amp) => makeBuf(dur, t => amp * Math.sin(2 * Math.PI * f * t));
function clickBuf(dur, bpm, pad = []) {
  const P = 60 / bpm;
  return makeBuf(dur, t => {
    const ph = t % P;
    const click = ph < 0.003 ? 0.6 * Math.sin(2 * Math.PI * 3000 * ph) * (1 - ph / 0.003) : 0;
    let p = 0;
    for (const f of pad) p += 0.06 * Math.sin(2 * Math.PI * f * t);
    return click + p;
  });
}
let nextId = 1;
function track(buf, over = {}) {
  const a = analyze(buf);
  return { id: 't' + nextId++, name: over.name || 'T', ...a, lufs: null, ...over };
}
const style = (o = {}) => ({ volume: 'smooth', eq: 'none', filter: 'none', effect: 'none', loop: 'none', ...o });
const tr = (o = {}) => ({ v: 2, aOut: 20, bIn: 0, bars: 8, tempoMatch: true, auto: false, curves: {}, ...o, styles: style(o.styles) });

async function render(tracks, trans, bufs, from, dur) {
  const voices = buildTimeline(tracks, trans);
  const map = new Map(tracks.map((T, i) => [T.id, bufs[i]]));
  const r = await renderOffline(voices, map, { from, dur, sampleRate: SR });
  return { x: r.getChannelData(0), voices };
}
const rms = (x, a, b) => { let s = 0; const i0 = Math.round(a * SR), i1 = Math.round(b * SR); for (let i = i0; i < i1; i++) s += x[i] * x[i]; return Math.sqrt(s / Math.max(1, i1 - i0)); };
const db = v => 20 * Math.log10(v + 1e-12);
function goertzel(x, f, a, b) {
  const i0 = Math.round(a * SR), i1 = Math.round(b * SR), w = 2 * Math.PI * f / SR, c = 2 * Math.cos(w);
  let s1 = 0, s2 = 0;
  for (let i = i0; i < i1; i++) { const s = x[i] + c * s1 - s2; s2 = s1; s1 = s; }
  return (s1 * s1 + s2 * s2 - c * s1 * s2) / ((i1 - i0) ** 2);
}
function onsets(x, a, b, th = 0.15) {
  const res = [];
  const i0 = Math.round(a * SR), i1 = Math.round(b * SR);
  let last = -1e9;
  for (let i = i0 + 1; i < i1; i++) {
    const d = Math.abs(x[i] - x[i - 1]); // emphasises the 3 kHz click over the low pad
    if (d > th && i - last > 0.1 * SR) { res.push(i / SR); last = i; }
  }
  return res;
}
function chroma(x, a, b, fmin = 100, fmax = 1000) {
  const N = 16384, c = new Float64Array(12);
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let s = Math.round(a * SR); s + N <= Math.round(b * SR); s += N) {
    for (let i = 0; i < N; i++) { re[i] = x[s + i] * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / N)); im[i] = 0; }
    fft(re, im);
    for (let k = 1; k < N / 2; k++) {
      const f = k * SR / N;
      if (f < fmin || f > fmax) continue;
      const pc = ((Math.round(69 + 12 * Math.log2(f / 440)) % 12) + 12) % 12;
      c[pc] += Math.hypot(re[k], im[k]);
    }
  }
  return c;
}
function corr(a, b) {
  const ma = a.reduce((s, v) => s + v, 0) / a.length, mb = b.reduce((s, v) => s + v, 0) / b.length;
  let sab = 0, saa = 0, sbb = 0;
  for (let i = 0; i < a.length; i++) { sab += (a[i] - ma) * (b[i] - mb); saa += (a[i] - ma) ** 2; sbb += (b[i] - mb) ** 2; }
  return sab / Math.sqrt(saa * sbb);
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// A grid-confident 120 BPM track wrapper for DSP tests whose audio has no beat (noise, sines).
const gridded = (buf, bpm = 120) => track(buf, { bpm, firstBeat: 0, gridConfidence: 1 });

// ---------- acceptance tests ----------
await test('1. Smooth crossfade: each deck −3 dB at the midpoint, summed RMS within 0.5 dB of input', async () => {
  const bA = noiseBuf(60, 0.3, 11), bB = noiseBuf(60, 0.3, 77), silent = makeBuf(60, () => 0);
  const A = gridded(bA), B = gridded(bB), S0 = gridded(silent);
  const t = tr();
  const mid = 20 + 8;
  const both = await render([A, B], [t], [bA, bB], mid - 0.5, 1);
  const onlyA = await render([A, S0], [t], [bA, silent], mid - 0.5, 1);
  const input = rms(bA.getChannelData(0), 0, 10);
  const sumDb = db(rms(both.x, 0.45, 0.55)) - db(input);
  const aDb = db(rms(onlyA.x, 0.45, 0.55)) - db(input);
  return { ok: Math.abs(sumDb) <= 0.5 && near(aDb, -3.01, 0.3), detail: `A at midpoint ${aDb.toFixed(2)} dB, sum ${sumDb.toFixed(2)} dB vs input` };
});

await test('2. Linear crossfade: −3 dB dip for uncorrelated audio, 0 dB for identical audio', async () => {
  const bA = noiseBuf(60, 0.3, 5), bB = noiseBuf(60, 0.3, 99);
  const A = gridded(bA), B = gridded(bB), A2 = gridded(bA);
  const mid = 20 + 8;
  const unc = await render([A, B], [tr({ styles: { volume: 'linear' } })], [bA, bB], mid - 0.5, 1);
  const same = await render([A, A2], [tr({ bIn: 20, styles: { volume: 'linear' } })], [bA, bA], mid - 0.5, 1);
  const input = rms(bA.getChannelData(0), 0, 10);
  const u = db(rms(unc.x, 0.45, 0.55)) - db(input), s = db(rms(same.x, 0.45, 0.55)) - db(input);
  return {
    ok: near(u, -3.01, 0.5) && near(s, 0, 0.3),
    detail: `uncorrelated ${u.toFixed(2)} dB, identical ${s.toFixed(2)} dB. (The spec says ~6 dB for uncorrelated; a linear crossfade of uncorrelated signals dips 3 dB in power, 6 dB is the per-deck level.)`,
  };
});

await test('3. Center bass swap: lows only from A before x=0.5, only from B after (≥ 40 dB)', async () => {
  const bA = sineBuf(60, 40, 0.4), bB = sineBuf(60, 50, 0.4);
  const A = gridded(bA), B = gridded(bB);
  const r = await render([A, B], [tr({ styles: { volume: 'overlap', eq: 'centerSwap' } })], [bA, bB], 20, 16);
  const pre = 10 * Math.log10(goertzel(r.x, 40, 1.6, 7.2) / goertzel(r.x, 50, 1.6, 7.2));
  const post = 10 * Math.log10(goertzel(r.x, 50, 8.8, 14.4) / goertzel(r.x, 40, 8.8, 14.4));
  return { ok: pre >= 40 && post >= 40, detail: `before the swap A leads by ${pre.toFixed(1)} dB, after it B leads by ${post.toFixed(1)} dB` };
});

await test('4. 126 → 120 BPM: B on A\'s grid (±5 ms), back at 126 BPM after 16 beats, key unchanged', async () => {
  const pad = [220]; // a sustained A3: a speed change would shift it towards A#
  const bB = clickBuf(90, 126, pad), silent = makeBuf(120, () => 0);
  const A = gridded(silent, 120);
  const B = track(bB, { name: 'B126' });
  const t = tr({ aOut: 20, bIn: B.firstBeat, styles: { volume: 'cutInFadeOut' } });
  const r = await render([A, B], [t], [silent, bB], 20, 40);
  const on = onsets(r.x, 0, 15.9);
  const errs = on.map(o => { const k = Math.round(o / 0.5); return Math.abs(o - k * 0.5); });
  const maxErr = Math.max(...errs) * 1000;
  const after = onsets(r.x, 26, 39);
  const iv = after.slice(1).map((o, i) => o - after[i]);
  const bpmAfter = 60 / (iv.reduce((s, v) => s + v, 0) / iv.length);
  const c1 = chroma(r.x, 1, 15), c0 = chroma(bB.getChannelData(0), 1, 15);
  const cc = corr(c1, c0);
  return {
    ok: B.bpm > 125.8 && B.bpm < 126.2 && on.length >= 30 && maxErr <= 5 && near(bpmAfter, 126, 0.3) && cc >= 0.95,
    detail: `detected B at ${B.bpm} BPM; ${on.length} beats in the window, worst offset ${maxErr.toFixed(2)} ms; after the ramp ${bpmAfter.toFixed(2)} BPM; chroma correlation ${cc.toFixed(3)}`,
  };
});

await test('5. Big tempo gaps: B is beat-matched to A in the window, then eases back slowly; only very far tempos fade', async () => {
  const A = gridded(makeBuf(30, () => 0), 120), B = gridded(makeBuf(30, () => 0), 140), C = gridded(makeBuf(30, () => 0), 120), F = gridded(makeBuf(30, () => 0), 88);
  const tm = transitionTiming(A, B, { ...tr(), tempoMatch: true });
  const small = transitionTiming(A, gridded(makeBuf(30, () => 0), 123), { ...tr(), tempoMatch: true });
  const far = transitionTiming(C, F, tr());
  const beats = x => Math.round(x.R / x.beat);
  return { ok: tm.matched && Math.abs(tm.r - 120 / 140) < 1e-9 && beats(tm) >= 40 && beats(small) === 20 && !far.matched && far.r === 1,
    detail: `140 → 120 BPM: B at ${(tm.r * 100).toFixed(1)}%, eases back over ${beats(tm)} beats; a 2.5% nudge eases back over ${beats(small)}; 120 vs 88 (36%): ${far.matched ? 'matched' : 'fade'}` };
});

await test('6. Dragging snaps to beats, a nudge moves exactly 10 ms, drags stop at the bounds', async () => {
  const host = document.getElementById('hidden');
  host.innerHTML = '<div id="ed"><div class="deckhead" id="headA"></div><div class="canvasWrap"><canvas id="edCanvas"></canvas><canvas id="edOverlay"></canvas></div><div class="deckhead" id="headB"></div></div>';
  const ed = new Editor(host.querySelector('#ed'), { onChange() {}, onTrackChange() {}, onSeek() {} });
  const bA = noiseBuf(60, 0.1, 3);
  const A = gridded(bA), B = gridded(bA);
  const t = tr({ aOut: 20, bIn: 10 });
  ed.set(A, B, t);
  const snapped = ed.snap(A, 10.13);
  const b0 = t.bIn;
  ed.headAction('b', 'nudgeL');
  const moved = t.bIn - b0;
  ed.headAction('b', 'nudgeR');
  ed.setCue('a', -50);
  const lo = t.aOut;
  ed.setCue('b', 1e6);
  const [, hiB] = ed.bounds('b');
  return {
    ok: snapped === 10 && Math.abs(moved - NUDGE) < 1e-9 && near(t.bIn, hiB, 1e-9) && lo > 0,
    detail: `10.13 s snaps to ${snapped}; nudge moved ${(moved * 1000).toFixed(3)} ms; A can't go before ${lo.toFixed(2)} s; B stops at ${t.bIn.toFixed(2)} s`,
  };
});

await test('7. Presets keep position and length, Auto resets, labels show the preset or Custom', async () => {
  const bA = clickBuf(120, 124), bB = clickBuf(120, 126);
  const A = track(bA), B = track(bB);
  const auto = autoTransition(A, B);
  const t = JSON.parse(JSON.stringify(auto));
  const l0 = transitionLabel(t);
  t.aOut += 4; t.bars = 4;
  applyPreset(t, 'blend');
  const keeps = t.aOut === auto.aOut + 4 && t.bars === 4;
  const l1 = transitionLabel(t);
  setStyle(t, 'eq', 'none');
  const l2 = transitionLabel(t);
  const again = autoTransition(A, B);
  return {
    ok: l0 === 'Auto' && keeps && l1 === 'Blend' && l2 === 'Custom' && again.aOut === auto.aOut && again.bars === auto.bars,
    detail: `auto: ${l0} (${auto.bars} bars, out at ${auto.aOut.toFixed(2)} s); after preset: ${l1}, position kept=${keeps}; edited: ${l2}`,
  };
});

await test('8. Echo/reverb "out" styles ring on after the window; "cut" styles are silent within 60 ms', async () => {
  const bA = noiseBuf(60, 0.3, 21), silent = makeBuf(60, () => 0);
  const A = gridded(bA), B = gridded(silent);
  const end = 16;
  const lv = {};
  for (const fx of ['reverbOutEnd', 'reverbCutEnd', 'echoOneOut', 'echoOneCut', 'echoHalfCut']) {
    const r = await render([A, B], [tr({ styles: { volume: 'overlap', effect: fx } })], [bA, silent], 20, end + 1.5);
    lv[fx] = db(rms(r.x, end + 0.06, end + 0.5)) - db(rms(bA.getChannelData(0), 0, 10));
  }
  const ok = lv.reverbOutEnd > -30 && lv.echoOneOut > -30 && lv.reverbCutEnd < -60 && lv.echoOneCut < -60 && lv.echoHalfCut < -60;
  return { ok, detail: Object.entries(lv).map(([k, v]) => `${k} ${v.toFixed(1)} dB`).join(', ') + ' (60–500 ms after the window, vs input)' };
});

await test('9. A 4-beat loop (and loop halving) repeats with no clicks', async () => {
  const bA = sineBuf(60, 51.3, 0.5), silent = makeBuf(60, () => 0);
  const A = gridded(bA), B = gridded(silent);
  const worst = {};
  for (const lp of ['l4', 'halving']) {
    const r = await render([A, B], [tr({ styles: { volume: 'overlap', loop: lp } })], [bA, silent], 20, 14);
    let m = 0;
    for (let i = 2 + Math.round(0.01 * SR); i < 14 * SR; i++) m = Math.max(m, Math.abs(r.x[i] - 2 * r.x[i - 1] + r.x[i - 2]));
    worst[lp] = m;
  }
  // and the loop really repeats: 2 s later the same audio comes back
  const ctx = new OfflineAudioContext(1, 1, SR);
  const lb = loopBuffer(ctx, bA, 20, 0.5, 8, { beats: 4 });
  const y = lb.getChannelData(0);
  let diff = 0;
  for (let i = Math.round(0.1 * SR); i < Math.round(1.9 * SR); i++) diff = Math.max(diff, Math.abs(y[i] - y[i + 2 * SR]));
  // control: the same loop without its crossfade would jump
  const x = bA.getChannelData(0);
  const hardJump = Math.abs(x[Math.round(20 * SR)] - 2 * x[Math.round(22 * SR) - 1] + x[Math.round(22 * SR) - 2]);
  return {
    ok: worst.l4 < 0.001 && worst.halving < 0.001 && diff < 1e-6 && hardJump > 0.001,
    detail: `largest jump (2nd difference) ${db(worst.l4).toFixed(1)} dBFS with a 4-beat loop, ${db(worst.halving).toFixed(1)} dBFS with halving (limit −60); an uncrossfaded jump would be ${db(hardJump).toFixed(1)} dBFS; repeat error ${diff.toExponential(1)}`,
  };
});

await test('10. Mix off plays back to back with no transitions; on restores the saved ones', async () => {
  const b = noiseBuf(30, 0.1, 8);
  const A = gridded(b), B = gridded(b), C = gridded(b);
  const trans = [tr({ aOut: 10 }), tr({ aOut: 12, styles: { eq: 'threeBand' } })];
  const saved = JSON.stringify(trans);
  const off = buildTimeline([A, B, C], trans, { mixOn: false });
  const on = buildTimeline([A, B, C], trans, { mixOn: true });
  const gapless = near(off[1].Ts, A.duration, 1e-9) && near(off[2].Ts, A.duration + B.duration, 1e-9) && off.every(v => !v.in && !v.out);
  return { ok: gapless && on[1].in && near(on[1].Ts, 10, 1e-9) && JSON.stringify(trans) === saved, detail: `off: songs start at ${off.map(v => v.Ts.toFixed(2)).join(', ')} s; on: ${on.map(v => v.Ts.toFixed(2)).join(', ')} s` };
});

await test('11. First playback timing equals replay timing', async () => {
  const bB = clickBuf(60, 126), silent = makeBuf(60, () => 0);
  const A = gridded(silent), B = track(bB);
  const t = tr({ bIn: B.firstBeat, styles: { volume: 'cutInFadeOut' } });
  const r1 = await render([A, B], [t], [silent, bB], 18, 10);
  const r2 = await render([A, B], [t], [silent, bB], 18, 10);
  const o1 = onsets(r1.x, 0, 10), o2 = onsets(r2.x, 0, 10);
  const maxDiff = Math.max(...o1.map((o, i) => Math.abs(o - o2[i])));
  return { ok: o1.length === o2.length && o1.length > 10 && maxDiff === 0, detail: `${o1.length} beats, largest difference between runs ${(maxDiff * 1000).toFixed(3)} ms. Both decks run on one audio clock and B is pre-stretched before playback starts.` };
});

// ---------- unit tests ----------
await test('Camelot codes and distances', async () => {
  const codes = [camelot(0, 'major'), camelot(9, 'minor'), camelot(7, 'major'), camelot(4, 'minor'), camelot(11, 'major')];
  const d = [camelotDistance('8A', '8A'), camelotDistance('8A', '9A'), camelotDistance('8A', '8B'), camelotDistance('12A', '1A'), camelotDistance('8A', '10A')];
  return { ok: codes.join() === '8B,8A,9B,9A,1B' && d[0] === 0 && d[1] === 1 && d[2] === 1 && d[3] === 1 && d[4] >= 2, detail: `C, Am, G, Em, B = ${codes.join(', ')}; distances ${d.join(', ')}` };
});

await test('Key detection finds C major and A minor', async () => {
  const sr = 11025;
  const chord = (notes, dur) => { const n = dur * sr; const x = new Float32Array(n); for (let i = 0; i < n; i++) for (const f of notes) x[i] += 0.1 * Math.sin(2 * Math.PI * f * i / sr) * (1 - (i % (sr / 2)) / (sr / 2)); return x; };
  const cat = parts => { const n = parts.reduce((s, p) => s + p.length, 0); const x = new Float32Array(n); let o = 0; for (const p of parts) { x.set(p, o); o += p.length; } return x; };
  const C = [261.63, 329.63, 392], F = [349.23, 440, 523.25], G = [392, 493.88, 587.33], Am = [220, 261.63, 329.63], Dm = [293.66, 349.23, 440], E = [329.63, 415.3, 493.88];
  const kC = keyFromSamples(cat([chord(C, 4), chord(F, 2), chord(G, 2), chord(C, 4)]), sr);
  const kA = keyFromSamples(cat([chord(Am, 4), chord(Dm, 2), chord(E, 2), chord(Am, 4)]), sr);
  return { ok: kC.camelot === '8B' && kA.camelot === '8A', detail: `C–F–G–C → ${kC.name} (${kC.camelot}); Am–Dm–E–Am → ${kA.name} (${kA.camelot})` };
});

await test('Loudness: a −20 dBFS 1 kHz tone reads −20 LUFS', async () => {
  const L = loudness(sineBuf(10, 997, 0.1));
  return { ok: near(L, -20, 0.5), detail: `${L} LUFS (target for playback ${TARGET_LUFS} LUFS)` };
});

await test('Beat grid: steady clicks are confident, noise is not', async () => {
  const c = track(clickBuf(60, 126)), n = track(noiseBuf(60, 0.3, 4));
  return { ok: c.gridConfidence >= GRID_OK && n.gridConfidence < GRID_OK && near(c.bpm, 126, 0.1), detail: `clicks: ${c.bpm} BPM, confidence ${c.gridConfidence}; noise: confidence ${n.gridConfidence}` };
});

await test('S-curve tempo ramp is continuous and invertible', async () => {
  const v = { Ts: 10, p0: 5, r0: 0.95, D0: 16, R: 8 };
  const e = 1e-6;
  const cont = [10 + 16, 10 + 24].every(t => near(posAt(v, t - e), posAt(v, t + e), 1e-5) && near(rateAt(v, t - e), rateAt(v, t + e), 1e-3));
  const inv = [12, 27, 30, 40].every(t => near(timeAtPos(v, posAt(v, t)), t, 1e-6));
  return { ok: cont && inv && rateAt(v, 10 + 24) === 1, detail: 'position and rate are continuous at both ramp ends; timeAtPos inverts posAt' };
});

await test('Tempo: a ramp can settle on a song\'s set tempo, still continuous and invertible', async () => {
  const v = { Ts: 10, p0: 5, r0: 0.95, rho: 1.08, D0: 16, R: 8 };
  const e = 1e-6;
  const cont = [10 + 16, 10 + 24].every(t => near(posAt(v, t - e), posAt(v, t + e), 1e-5) && near(rateAt(v, t - e), rateAt(v, t + e), 1e-3));
  const inv = [12, 27, 30, 40, 200].every(t => near(timeAtPos(v, posAt(v, t)), t, 1e-6));
  const steady = near(posAt(v, 50) - posAt(v, 40), 10 * 1.08, 1e-9);
  return { ok: cont && inv && steady && rateAt(v, 40) === 1.08, detail: 'continuous at both ramp ends, timeAtPos inverts posAt, plays at 1.08× after the ramp' };
});

await test('Tempo: a song set to +10% plays its beats 10% faster in the same key', async () => {
  const bA = clickBuf(40, 120, [220, 330]);
  const A = { ...track(bA, { name: 'T120' }), rho: 1.1 };
  const r = await render([A], [], [bA], 2, 14);
  const on = onsets(r.x, 0.5, 13.5);
  const iv = on.slice(1).map((o, i) => o - on[i]);
  const bpm = 60 / (iv.reduce((a, b) => a + b, 0) / iv.length);
  const cc = corr(chroma(r.x, 0.5, 13.5), chroma(bA.getChannelData(0), 1, 14));
  const len = buildTimeline([A], [])[0].end;
  return { ok: near(bpm, 132, 0.5) && cc >= 0.95 && near(len, 40 / 1.1, 0.01), detail: `${bpm.toFixed(2)} BPM (expected 132), chroma correlation ${cc.toFixed(3)}, song lasts ${len.toFixed(2)} s instead of 40` };
});

await test('Beat sync: songs at one tempo join on the beat with no stretch or ramp', async () => {
  const bA = clickBuf(60, 124, [220]), bB = clickBuf(60, 128, [330]);
  const A0 = track(bA, { name: 'A124' }), B0 = track(bB, { name: 'B128' });
  const A = { ...A0, rho: syncRate(A0, 126) }, B = { ...B0, rho: syncRate(B0, 126) };
  const t = tr({ aOut: A.firstBeat + 32 * 60 / A.bpm, bIn: B.firstBeat, styles: { volume: 'cutInFadeOut' } });
  const tm = transitionTiming(A, B, t);
  const silent = makeBuf(60, () => 0);
  const vs = buildTimeline([A, B], [t]);
  const r = await render([A, B], [t], [silent, bB], vs[1].Ts, 20);
  const on = onsets(r.x, 0.2, 19.5), beat = 60 / 126;
  const errs = on.map(o => Math.abs(o - Math.round(o / beat) * beat)) ;
  const maxErr = Math.max(...errs) * 1000;
  const half = syncRate({ ...B0, bpm: 64 }, 126); // half-time songs sync at double speed of their own grid
  return {
    ok: tm.matched && near(tm.r, B.rho, 1e-9) && tm.R === 0 && on.length >= 30 && maxErr <= 5 && near(64 * half, 63, 0.01) && syncRate(B0, 100) === 1,
    detail: `A ×${A.rho.toFixed(4)}, B ×${B.rho.toFixed(4)}; B's window rate ${tm.r.toFixed(4)}, ramp ${tm.R} s; ${on.length} beats after the join, worst offset ${maxErr.toFixed(2)} ms; 64 BPM syncs to ${(64 * half).toFixed(1)}; 128 → 100 is too far, left alone`,
  };
});

await test('Curves: equal-power shape, presets resolve, validation rejects bad input', async () => {
  const t = tr();
  const c = resolveCurves(t);
  const a = evalCurve(c.vol.a, 0.5), b = evalCurve(c.vol.b, 0.5), q = evalCurve(c.vol.a, 0.25);
  const good = validateTransition(t).length === 0;
  const badBars = validateTransition({ ...t, bars: 3 }).length > 0;
  const badCurve = validateTransition({ ...t, curves: { vol: { a: [{ t: 0, v: 1 }, { t: 1, v: 1.4 }] } } }).length > 0;
  const allPresets = PRESETS.every(p => { const x = tr(); applyPreset(x, p.key); return validateTransition(x).length === 0 && transitionLabel(x) === p.label; });
  return { ok: near(a, Math.SQRT1_2, 1e-9) && near(b, Math.SQRT1_2, 1e-9) && near(q, Math.cos(Math.PI / 8), 1e-9) && good && badBars && badCurve && allPresets, detail: `A=${a.toFixed(4)}, B=${b.toFixed(4)} at x=0.5; all ${PRESETS.length} presets valid and named` };
});

await test('Old Seam mixes migrate to the new model', async () => {
  const old = { aOut: 30, bIn: 1.2, lengthBeats: 32, sync: true, preset: 'bassSwap', lanes: LEGACY.bassSwap.make() };
  const edited = { ...old, lanes: LEGACY.crossfade.make(), preset: 'crossfade' };
  edited.lanes.vol.a[1] = { t: 1, v: 0.3 };
  const m1 = migrateTransition(old), m2 = migrateTransition(edited);
  return {
    ok: m1.v === 2 && m1.bars === 8 && !Object.keys(m1.curves).length && validateTransition(m1).length === 0 && m2.curves.vol && validateTransition(m2).length === 0,
    detail: `untouched → ${transitionLabel(m1)}, ${m1.bars} bars; edited → ${transitionLabel(m2)} with its curves kept`,
  };
});

await test('Smart Reorder keeps the first song and lowers the path cost', async () => {
  const mk = (bpm, cam, name) => ({ id: name, name, bpm, firstBeat: 0, duration: 200, gridConfidence: 1, key: { camelot: cam }, bars: { energy: new Array(64).fill(0.5) } });
  const list = [mk(120, '8A', 'a'), mk(128, '3B', 'b'), mk(121, '9A', 'c'), mk(127, '4B', 'd'), mk(122, '8A', 'e')];
  const r = smartReorder(list);
  return { ok: r[0].id === 'a' && pathCost(r) < pathCost(list) && r.length === list.length, detail: `${list.map(t => t.id).join('')} (cost ${pathCost(list).toFixed(2)}) → ${r.map(t => t.id).join('')} (cost ${pathCost(r).toFixed(2)})` };
});

await test('Auto picks a beat-matched window on downbeats for compatible songs', async () => {
  const A = track(clickBuf(150, 124)), B = track(clickBuf(150, 126)); // drums only, no vocal-like mids
  const t = autoTransition(A, B);
  const barA = 240 / A.bpm, barB = 240 / B.bpm;
  const onBar = x => Math.abs(x - Math.round(x)) < 1e-6;
  const onBarA = onBar((t.aOut - A.firstBeat) / barA), onBarB = onBar((t.bIn - B.firstBeat) / barB);
  const tm = transitionTiming(A, B, t);
  return { ok: t.bars === 8 && onBarA && onBarB && tm.matched && t.aOut > A.duration * 0.6 && (t.aOut + 8 * barA) <= A.duration, detail: `${t.bars} bars, A out at ${t.aOut.toFixed(2)} s of ${A.duration.toFixed(0)}, B in at ${t.bIn.toFixed(2)} s, ${transitionLabel(t)} → ${PRESETS.find(p => Object.entries(p.styles).every(([k, v]) => t.styles[k] === v))?.label}` };
});

// ---------- AI DJ ----------
// Songs described by their bar features: [bars, energy, low, mid, high] per section.
const INTRO = [16, 0.3, 0.1, 0.28, 0.62], DROP = [32, 1, 0.55, 0.25, 0.2], BREAK = [16, 0.35, 0.05, 0.3, 0.65], OUTRO = [16, 0.3, 0.1, 0.28, 0.62];
function song(name, bpm, cam, plan) {
  const bars = { energy: [], low: [], mid: [], high: [], density: [] };
  for (const [n, e, lo, mi, hi] of plan) for (let i = 0; i < n; i++) { bars.energy.push(e); bars.low.push(lo); bars.mid.push(mi); bars.high.push(hi); bars.density.push(e); }
  const bar = 240 / bpm, duration = bars.energy.length * bar;
  const N = Math.ceil(duration * 100), lvl = new Float32Array(N);
  for (let i = 0; i < N; i++) lvl[i] = bars.energy[Math.min(bars.energy.length - 1, Math.floor(i / 100 / bar))];
  return { id: name, name, bpm, firstBeat: 0, duration, gridConfidence: 1, key: { camelot: cam }, bars, peaks: { low: lvl, mid: lvl, high: lvl } };
}
const clubSong = (name, bpm = 124, cam = '8A') => song(name, bpm, cam, [INTRO, DROP, BREAK, DROP, OUTRO]);

await test('DJ: finds intro, drops, breakdown and outro', async () => {
  const S = structure(clubSong('x'));
  const labels = S.map(s => `${s.label}@${s.start}`).join(' ');
  const ok = S[0].label === 'intro' && S[S.length - 1].label === 'outro' && S.filter(s => s.label === 'drop').length === 2 && S.some(s => s.label === 'break' && s.start === 48);
  return { ok, detail: labels };
});

await test('AI DJ: mixes over the last 16 or 32 bars of a 32-bar phrase in A, B from its first phrase', async () => {
  const A = clubSong('a', 124, '8A'), B = clubSong('b', 125, '8A');
  const nA = A.bars.energy.length, oA = phrase32(A), oB = phrase32(B);
  const cs = phraseCandidates(A, B, { max: 20 });
  const [t] = rulePlan([{ A, B }]);
  const s0 = Math.round((t.aOut - A.firstBeat) * A.bpm / 240), k = s0 + t.bars, j = Math.round((t.bIn - B.firstBeat) * B.bpm / 240);
  const clean = ['stemSwap', 'stemVocal', 'stemDrums', 'lift', 'stemKeySafe'];
  const ok = cs.length > 0 && cs.every(c => (c.k - oA) % 32 === 0 && [16, 32].includes(c.L) && c.score >= 0 && c.score <= 100 && clean.includes(c.technique))
    && [16, 32].includes(t.bars) && (k - oA) % 32 === 0 && k <= nA && j % 16 === oB % 16 && t.styles.stems !== 'none' && t.styles.effect === 'none' && validateTransition(t).length === 0;
  return { ok, detail: `32-bar phrases from bar ${oA} (A) and ${oB} (B); plan: A ${s0}-${k} (${t.bars} bars), B in at bar ${j}, stems ${t.styles.stems}; "${t.dj.why}"` };
});

await test('AI DJ (research): overlap length follows tempo and key (8 s, ±2 s, 4–16 s)', async () => {
  const a = clubSong('a', 124, '8A');
  const same = overlapSeconds(a, clubSong('b', 124, '8A')), clash = overlapSeconds(a, clubSong('c', 124, '2B')), far = overlapSeconds(a, clubSong('d', 136, '8A'));
  return { ok: same === 10 && clash === 6 && far === 12, detail: `matching keys ${same} s, clashing ${clash} s, 12 BPM apart ${far} s` };
});

await test('AI DJ (research): two singing windows get a vocal swap, never two vocals at once', async () => {
  const A = clubSong('a', 124, '8A'), B = clubSong('b', 124, '8A');
  A.vocalBars = A.bars.energy.map(() => 1); B.vocalBars = B.bars.energy.map(() => 1);
  const cs = researchCandidates(A, B, { max: 20 });
  const [t] = rulePlan([{ A, B }]);
  return { ok: cs.length > 0 && cs.every(c => !(c.vocA && c.vocB) || c.technique === 'stemVocal') && t.styles.stems === 'vocalSwap', detail: `${cs.filter(c => c.vocA && c.vocB).length} options with both singing; plan stems ${t.styles.stems}` };
});

await test('DJ finds the phrase grid when a song has a pickup before its first phrase', async () => {
  const PICK = [2, 0.3, 0.1, 0.28, 0.62];
  const A = song('a', 124, '8A', [PICK, INTRO, DROP, BREAK, DROP, OUTRO]), B = clubSong('b', 125, '8A');
  const po = phraseOffset(A), ends = chorusEnds(A);
  const [t] = rulePlan([{ A, B }]);
  const k = Math.round((t.aOut - A.firstBeat) * A.bpm / 240) + t.bars;
  const s0 = Math.round((t.aOut - A.firstBeat) * A.bpm / 240);
  const ok = po === 2 && ends.join() === '50,98' && (s0 - po) % 4 === 0 && researchPoints(A).every(x => (x.p - po) % 4 === 0);
  return { ok, detail: `phrases start on bar ${po}; chorus ends ${ends.join(', ')}; the mix starts at bar ${s0} and A leaves at bar ${k}` };
});

await test('DJ and Auto never mix over trailing silence or an empty lead-in', async () => {
  const A = clubSong('a', 124, '8A'), B = clubSong('b', 125, '8A');
  const pad = (T, lead, tail) => {
    const bar = 240 / T.bpm, z = (n, v) => new Array(n).fill(v);
    const bars = Object.fromEntries(Object.entries(T.bars).map(([k, a]) => [k, [...z(lead, 0), ...a, ...z(tail, 0)]]));
    const S = song(T.name, T.bpm, T.key.camelot, []); S.bars = bars; S.duration = bars.energy.length * bar;
    const N = Math.ceil(S.duration * 100), lvl = new Float32Array(N);
    for (let i = 0; i < N; i++) lvl[i] = bars.energy[Math.min(bars.energy.length - 1, Math.floor(i / 100 / bar))];
    S.peaks = { low: lvl, mid: lvl, high: lvl };
    return S;
  };
  const A2 = pad(A, 0, 8), B2 = pad(B, 4, 0);
  const lastA = A.bars.energy.length, barA = 240 / A2.bpm, barB = 240 / B2.bpm;
  const [d] = rulePlan([{ A: A2, B: B2 }]), au = autoTransition(A2, B2);
  const ends = x => (x.aOut - A2.firstBeat) / barA + x.bars, starts = x => (x.bIn - B2.firstBeat) / barB;
  const ok = ends(d) <= lastA + 1e-6 && ends(au) <= lastA + 1e-6 && starts(d) >= 4 - 0.05 && starts(au) >= 4 - 0.05; // kick alignment may nudge B by a few ms
  return { ok, detail: `DJ: A out by bar ${ends(d).toFixed(0)}, B in at ${starts(d).toFixed(0)}; Auto: A out by bar ${ends(au).toFixed(0)}, B in at ${starts(au).toFixed(0)} (music ends at bar ${lastA}, B's starts at 4)` };
});

await test('DJ and Auto: songs at full energy to the last bar still don\'t mix end-to-start', async () => {
  const FULL = [16, 0.8, 0.5, 0.3, 0.3], CH = [16, 1, 0.55, 0.45, 0.35], VS = [16, 0.75, 0.45, 0.42, 0.3];
  const A = song('a', 124, '8A', [FULL, VS, CH, VS, CH, FULL]), B = song('b', 125, '8A', [FULL, VS, CH, VS, CH, FULL]);
  const n = A.bars.energy.length, bar = 240 / A.bpm, barB = 240 / B.bpm;
  const [d] = rulePlan([{ A, B }]), au = autoTransition(A, B);
  const endBar = x => Math.round((x.aOut - A.firstBeat) / bar) + x.bars, inBar = x => Math.round((x.bIn - B.firstBeat) / barB);
  const ok = [d, au].every(x => endBar(x) <= n - 8) && endBar(au) >= n * 0.75 && endBar(d) >= n * 0.35 && inBar(au) >= 4 && inBar(au) <= n * 0.25 && inBar(d) <= n * 0.25;
  return { ok, detail: `DJ: A out at bar ${endBar(d)} of ${n}, B in at ${inBar(d)}; Auto: A out at ${endBar(au)}, B in at ${inBar(au)}` };
});

await test('DJ: clashing keys get a key-safe stem swap (no echo or reverb, no two keys at once)', async () => {
  const A = clubSong('a', 124, '8A'), B = clubSong('b', 124, '2B');
  const [t] = rulePlan([{ A, B }]);
  const c = resolveCurves(t), at = (k, side, x) => evalCurve(c[k][side], x);
  let both = 0;
  for (let x = 0; x <= 1; x += 0.01) for (const k of ['sBass', 'sVox', 'sOther']) if (at(k, 'a', x) > 0.05 && at(k, 'b', x) > 0.05) both++;
  return { ok: t.styles.stems === 'keySafe' && t.styles.effect === 'none' && both === 0 && validateTransition(t).length === 0, detail: `${t.bars} bars, stems ${t.styles.stems}, effect ${t.styles.effect}, harmonic overlap at ${both} points` };
});

await test('DJ: tempos too far apart get a clean stem handover, never two beats at once', async () => {
  const A = clubSong('a', 124), B = clubSong('b', 90);
  const [t] = rulePlan([{ A, B }]);
  const c = resolveCurves(t), at = (k, side, x) => evalCurve(c[k][side], x);
  // at every moment, at most one song's drums are up
  let clash = 0;
  for (let x = 0; x <= 1; x += 0.01) if (at('sDrums', 'a', x) > 0.05 && at('sDrums', 'b', x) > 0.05) clash++;
  const pos = (t.aOut - A.firstBeat) / (240 / A.bpm) / A.bars.energy.length;
  return { ok: t.bars == null && t.seconds >= 6 && t.seconds <= 16 && t.styles.stems === 'handover' && clash === 0 && pos > 0.3 && pos < 0.85 && validateTransition(t).length === 0,
    detail: `${t.seconds} s ${t.styles.stems}, drums overlap at ${clash} of 100 points, mix starts ${Math.round(pos * 100)}% into A; "${t.dj.why}"` };
});

await test('DJ brings B in at its intro or just before its first verse, never on its chorus or drop', async () => {
  // B: 16-bar intro, vocal verse from bar 16, then the chorus/drop at bar 32.
  const VERSE = [16, 0.6, 0.35, 0.5, 0.3];
  const A = clubSong('a', 124), B = song('b', 125, '8A', [INTRO, VERSE, DROP, BREAK, VERSE, DROP, OUTRO]);
  const v = firstVerse(B);
  const cs = candidates(A, B, { max: 20 });
  const [t] = rulePlan([{ A, B }]);
  const j = Math.round((t.bIn - B.firstBeat) * B.bpm / 240);
  const ok = v === 16 && cs.length > 0 && cs.every(c => c.j === 0 || c.j + c.L === 16) && (j === 0 || j + t.bars === 16);
  return { ok, detail: `first verse at bar ${v}; entries ${[...new Set(cs.map(c => `${c.j}+${c.L}`))].join(', ')}; plan: B in at bar ${j} for ${t.bars} bars` };
});

await test('Bass swap stems: one bassline at a time, swapped on the middle downbeat, highs untouched', async () => {
  const tr = { v: 2, auto: false, aOut: 10, bIn: 0, bars: 4, tempoMatch: true, styles: { volume: 'linear', eq: 'none', filter: 'none', effect: 'none', stems: 'bassSwap', loop: 'none' }, curves: {} };
  const c = resolveCurves(tr);
  const at = (k, side, t) => evalCurve(c[k][side], t);
  const ok = validateTransition(tr).length === 0 && at('sBass', 'a', 0.45) === 1 && at('sBass', 'a', 0.55) === 0 && at('sBass', 'b', 0.45) === 0 && at('sBass', 'b', 0.55) === 1
    && ['sDrums', 'sVox', 'sOther'].every(k => at(k, 'a', 0.7) === 1 && at(k, 'b', 0.3) === 1);
  return { ok, detail: `A bass ${at('sBass', 'a', 0.45)}→${at('sBass', 'a', 0.55)}, B bass ${at('sBass', 'b', 0.45)}→${at('sBass', 'b', 0.55)} across the middle; other stems at full` };
});

await test('DJ learns your style: copies where you leave A, where you enter B, length and ingredients', async () => {
  const A = clubSong('a', 124), B = clubSong('b', 125), C = clubSong('c', 124), D = clubSong('d', 125);
  const nA = A.bars.energy.length, bar = 240 / A.bpm;
  // You cut A early: 4 bars ending at bar 40 (of 96), low-pass on A, drums out, B from bar 0.
  const mine = { v: 2, auto: false, aOut: 36 * bar, bIn: 0, bars: 4, tempoMatch: true, styles: { volume: 'linear', eq: 'none', filter: 'lpOut', effect: 'none', stems: 'drumsOut', loop: 'none' }, curves: {} };
  const tracks = new Map([['a', A], ['b', B]]);
  const ex = collectExamples([{ id: 'm', trans: { 'a>b': mine, 'b>a': { ...mine, dj: { by: 'ai' } } } }], tracks, []);
  const style = learnStyle(ex, null);
  const [t] = rulePlan([{ A: C, B: D }], style);
  const [plain] = rulePlan([{ A: C, B: D }]);
  const end = (t.aOut - C.firstBeat) / bar + t.bars, endPlain = (plain.aOut - C.firstBeat) / bar + plain.bars;
  const inBar = Math.round((t.bIn - D.firstBeat) * D.bpm / 240);
  let prompt = '';
  const r = await planMix([{ A: C, B: D }], { style, sample: { json: async p => { prompt = p; return [{ i: 0, option: 0, technique: 'mine', why: 'Like your cut.' }]; } } });
  const ok = ex.length === 1 && isMine(mine) && !isMine({ ...mine, dj: {} }) && Math.abs(ex[0].exit - 40 / nA) < 0.01
    && t.bars === 4 && t.styles.volume === 'linear' && t.styles.filter === 'lpOut' && t.styles.stems === 'drumsOut' && t.dj.like && Math.round(end) === 48 && inBar <= 4
    && validateTransition(t).length === 0
    && prompt.includes('lpOut') && prompt.includes('- mine:') && r.used === 1 && r.plan[0].styles.filter === 'lpOut';
  return { ok, detail: `learned exit ${Math.round(ex[0].exit * 100)}%; DJ now leaves at the nearest chorus end, bar ${end.toFixed(0)} of ${nA} (without style: ${endPlain.toFixed(0)}), enters B at ${inBar}, ${t.bars} bars, volume ${t.styles.volume}, filter ${t.styles.filter}, stems ${t.styles.stems}; "${t.dj.why}"` };
});

await test('DJ copies the transition you picked, including a seconds fade between songs it can\'t beat-match', async () => {
  const A = clubSong('a', 124), B = clubSong('b', 90), C = clubSong('c', 124), D = clubSong('d', 125);
  // Your pick: a 4 s fade, overlap volume, bass swapped at the start, low-pass on A (no beat-match).
  const mine = { v: 2, auto: false, bars: null, seconds: 4, aOut: 44 * 240 / 124, bIn: 10, tempoMatch: true, styles: { volume: 'overlap', eq: 'startSwap', filter: 'lpOut', effect: 'none', stems: 'none', loop: 'none' }, curves: {} };
  const ex = exampleOf(A, B, mine, 'pin');
  const style = learnStyle([], ex);
  const [u] = rulePlan([{ A: C, B: clubSong('e', 90) }], style); // can't beat-match: a fade like yours
  const [m] = rulePlan([{ A: C, B: D }], style);                 // beat-matched: your sound over a phrase
  const uEnd = Math.round((u.aOut + u.seconds - C.firstBeat) * C.bpm / 240);
  const same = t => t.styles.volume === 'overlap' && t.styles.eq === 'startSwap' && t.styles.filter === 'lpOut';
  const ok = isMine(mine) && ex && ex.seconds === 4 && ex.aBar === 46 && u.seconds === 4 && same(u) && same(m) && [48, 96].includes(uEnd)
    && validateTransition(u).length === 0 && validateTransition(m).length === 0 && m.bars >= 4;
  return { ok, detail: `pick learned: ${ex?.seconds} s fade ending at bar ${ex?.aBar}; unmatched pair → ${u.seconds} s fade ending at chorus end bar ${uEnd}, ${u.styles.volume}/${u.styles.eq}/${u.styles.filter}; matched pair → ${m.bars} bars, ${m.styles.volume}/${m.styles.eq}/${m.styles.filter}` };
});

await test('DJ learns several transitions: picks the one that fits each pair and varies them', async () => {
  const st = (vol, eq, filter) => ({ volume: vol, eq, filter, effect: 'none', stems: 'none', loop: 'none' });
  const base = { aSec: 'drop', bSec: 'intro', exit: 0.43, entry: 0, aBar: 48, bBar: 0, dKey: 0, bpmGap: 0.01, rise: -0.6, onEdge: true, curves: null };
  const exs = [
    { ...base, key: 'x1', a: 'One', b: 'Two', bars: 4, seconds: null, matched: true, styles: st('linear', 'none', 'lpOut') },
    { ...base, key: 'x2', a: 'Three', b: 'Four', bars: 4, seconds: null, matched: true, styles: st('smooth', 'centerSwap', 'none') },
    { ...base, key: 'x3', a: 'Five', b: 'Six', bars: null, seconds: 4, matched: false, bpmGap: 0.3, styles: st('overlap', 'startSwap', 'lpOut') },
  ];
  const style = learnStyle(exs, null);
  const A = clubSong('a', 124), B = clubSong('b', 125), C = clubSong('c', 124), D = clubSong('d', 90);
  const plan = rulePlan([{ A, B }, { A: B, B: C }, { A: C, B: D }], style);
  const names = plan.map(t => t.dj.like);
  const ok = names[0] !== names[1] && ['One → Two', 'Three → Four'].includes(names[0]) && ['One → Two', 'Three → Four'].includes(names[1])
    && names[2] === 'Five → Six' && plan[2].seconds === 4 && plan[2].styles.eq === 'startSwap' && plan.every(t => validateTransition(t).length === 0);
  return { ok, detail: plan.map((t, i) => `pair ${i + 1}: like ${t.dj.like} (${t.styles.volume}/${t.styles.eq}/${t.styles.filter})`).join('; ') };
});

await test('DJ: uses Claude\'s choices, ignores bad ones, falls back to rules when Claude is off', async () => {
  const A = clubSong('a', 124), B = clubSong('b', 125), C = clubSong('c', 126);
  const pairs = [{ A, B }, { A: B, B: C }];
  let prompt = '';
  const fake = { json: async p => { prompt = p; return [{ i: 0, option: 1, technique: 'lift', why: 'Filter B up out of the outro.' }, { i: 1, option: 99, technique: 'nonsense', why: 'x' }]; } };
  const r = await planMix(pairs, { sample: fake });
  const cs = researchCandidates(A, B);
  const off = await planMix(pairs, { sample: { json: async () => { throw { code: 'not_granted' }; } } });
  const none = await planMix(pairs, { sample: null });
  const ok = r.by === 'ai' && r.used === 1 && r.plan[0].dj.by === 'ai' && r.plan[0].styles.filter === 'lpInHpOut' && Math.abs(r.plan[0].bIn - cs[1].j * 240 / B.bpm) < 1e-9
    && r.plan[1].dj.by === 'rules' && off.by === 'rules' && off.note === 'not_granted' && none.note === 'no-ai'
    && Object.keys(TECHNIQUES).every(k => prompt.includes(`- ${k}:`)) && prompt.length < 60000;
  return { ok, detail: `AI used for ${r.used}/2; prompt ${prompt.length} chars; refused → ${off.by}; no AI → ${none.by}` };
});


// ---------- stems ----------
// Split the stem windows of every voice, as the live engine does (but on this thread).
function stemsMap(voices, map) {
  const m = new Map();
  for (const v of voices) {
    const buf = map.get(v.track.id);
    m.set(v, stemRegions(v, buf.sampleRate).map(r => {
      const sl = regionSlice([buf.getChannelData(0), buf.getChannelData(1)], buf.sampleRate, r.s0, r.s1);
      const st = splitRegion(sl.L, sl.R, buf.sampleRate, sl.offset, r.s0, r.s1);
      const bufs = {};
      for (const k of STEMS) { const b = new AudioBuffer({ length: r.s1 - r.s0, sampleRate: buf.sampleRate, numberOfChannels: 2 }); b.copyToChannel(st[k].L, 0); b.copyToChannel(st[k].R, 1); bufs[k] = b; }
      return { ...r, bufs };
    }));
  }
  return m;
}
async function renderStems(tracks, trans, bufs, from, dur) {
  const voices = buildTimeline(tracks, trans);
  const map = new Map(tracks.map((T, i) => [T.id, bufs[i]]));
  const r = await renderOffline(voices, map, { from, dur, sampleRate: SR, stems: stemsMap(voices, map) });
  return { x: r.getChannelData(0), voices };
}
// kick, 55 Hz bass, a centred sung note with vibrato, and a chord panned left
const vib = (t, f) => 2 * Math.PI * f * (t - 0.01 / (2 * Math.PI * 5) * Math.cos(2 * Math.PI * 5 * t));
const SRC = {
  kick: t => { const b = t % 0.5; return b < 0.15 ? 0.8 * Math.sin(2 * Math.PI * (55 + 150 * Math.exp(-b * 40)) * b) * Math.exp(-b * 20) : 0; },
  bass: t => 0.35 * Math.sin(2 * Math.PI * 55 * t),
  vox: t => { if (t % 2 > 1.6) return 0; let v = 0; for (let h = 1; h <= 8; h++) v += Math.sin(h * vib(t, 330)) / h; return 0.15 * v; },
  pad: t => 0.08 * (Math.sin(2 * Math.PI * 440 * t) + Math.sin(2 * Math.PI * 554 * t) + Math.sin(2 * Math.PI * 659 * t)),
};

await test('Stems: the four stems add back up to the song, and each part lands in its stem', async () => {
  const dur = 12, n = dur * SR;
  const L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { const t = i / SR, c = SRC.kick(t) + SRC.bass(t) + SRC.vox(t); L[i] = c + SRC.pad(t); R[i] = c + 0.2 * SRC.pad(t); }
  const s0 = 3 * SR, s1 = 9 * SR, sl = regionSlice([L, R], SR, s0, s1);
  const t0 = performance.now();
  const st = splitRegion(sl.L, sl.R, SR, sl.offset, s0, s1);
  const ms = performance.now() - t0;
  let err = 0;
  for (let t = 0; t < s1 - s0; t++) err = Math.max(err, Math.abs(st.drums.L[t] + st.bass.L[t] + st.vocals.L[t] + st.other.L[t] - L[s0 + t]));
  const share = (stem, src) => { let ab = 0, bb = 0; for (let t = 0; t < s1 - s0; t++) { const x = SRC[src]((s0 + t) / SR); ab += stem[t] * x; bb += x * x; } return ab / bb; };
  const sh = { drums: share(st.drums.L, 'kick'), bass: share(st.bass.L, 'bass'), vocals: share(st.vocals.L, 'vox') };
  return {
    ok: err < 1e-5 && sh.drums > 0.5 && sh.bass > 0.9 && sh.vocals > 0.7,
    detail: `sum error ${err.toExponential(1)}; kick in drums ${(100 * sh.drums).toFixed(0)}%, bass in bass ${(100 * sh.bass).toFixed(0)}%, voice in vocals ${(100 * sh.vocals).toFixed(0)}%; ${ms.toFixed(0)} ms for 6 s`,
  };
});

await test('Stems: with every stem up, a stem window sounds the same as the plain path (stretch and loop too)', async () => {
  const fA = (t) => SRC.kick(t) + SRC.bass(t) + SRC.vox(t), fB = t => SRC.pad(t) + SRC.kick(t * 128 / 120);
  const bA = makeBuf(36, fA), bB = makeBuf(36, fB);
  const A = { id: 'sa', name: 'A', bpm: 120, firstBeat: 0, duration: 36, gridConfidence: 1, lufs: null };
  const B = { id: 'sb', name: 'B', bpm: 128, firstBeat: 0, duration: 36, gridConfidence: 1, lufs: null };
  const near = [{ t: 0, v: 1 }, { t: 0.5, v: 0.9999 }, { t: 1, v: 1 }];
  const out = [];
  for (const loop of ['none', 'l4']) {
    const plain = tr({ aOut: 16, bIn: 1, styles: { loop } });
    const withStems = tr({ aOut: 16, bIn: 1, styles: { loop } });
    for (const k of STEM_KEYS) { setCurve(withStems, k, 'a', near); setCurve(withStems, k, 'b', near); }
    const r1 = await render([A, B], [plain], [bA, bB], 15, 20);
    const r2 = await renderStems([A, B], [withStems], [bA, bB], 15, 20);
    let e = 0, s = 0;
    for (let i = 0; i < r1.x.length; i++) { e += (r1.x[i] - r2.x[i]) ** 2; s += r1.x[i] ** 2; }
    out.push(db(Math.sqrt(e / s)));
  }
  return { ok: out.every(d => d < -50), detail: `difference ${out.map(d => d.toFixed(0) + ' dB').join(' (no loop), ')} (4-beat loop), stretched 128→120` };
});

await test('Stems: Acapella takes A\'s beat away and keeps its voice; Instrumental in holds B\'s voice back', async () => {
  const bA = makeBuf(30, t => SRC.kick(t) + SRC.vox(t)), bB = makeBuf(30, t => SRC.vox(t * 1.5) * 0.8 + SRC.bass(t));
  const A = { id: 'aa', name: 'A', bpm: 120, firstBeat: 0, duration: 30, gridConfidence: 1, lufs: null };
  const B = { id: 'ab', name: 'B', bpm: 120, firstBeat: 0, duration: 30, gridConfidence: 1, lufs: null };
  const t1 = tr({ aOut: 12, bIn: 0 }); applyPreset(t1, 'stemAcapella');
  const silent = makeBuf(30, () => 0);
  const r = await renderStems([A, B], [t1], [bA, silent], 10, 20); // B silent: hear only A
  const W = 16; // 8 bars at 120 BPM
  const kickBefore = goertzel(r.x, 80, 0.5, 1.8), kickAfter = goertzel(r.x, 80, 2 + 0.4 * W, 2 + 0.8 * W);
  const voxBefore = goertzel(r.x, 330, 0.5, 1.8), voxAfter = goertzel(r.x, 330, 2 + 0.4 * W, 2 + 0.4 * W + 1.5);
  const t2 = tr({ aOut: 12, bIn: 0 }); applyPreset(t2, 'stemInst');
  const r2 = await renderStems([A, B], [t2], [silent, bB], 10, 20);
  const bVoxMid = goertzel(r2.x, 495, 2 + 0.5 * W, 2 + 0.5 * W + 1.5), bVoxAfter = goertzel(r2.x, 495, 2 + W + 0.2, 2 + W + 1.7);
  const dbp = v => 10 * Math.log10(v + 1e-20); // goertzel gives power
  const dk = dbp(kickAfter / kickBefore), dv = dbp(voxAfter / voxBefore), dbv = dbp(bVoxMid / bVoxAfter);
  return {
    ok: dk < -12 && dv > -6 && dbv < -12 && validateTransition(t1).length === 0 && transitionLabel(t1) === 'Acapella',
    detail: `A's kick ${dk.toFixed(1)} dB, A's voice ${dv.toFixed(1)} dB mid-window; B's voice mid-window vs after: ${dbv.toFixed(1)} dB`,
  };
});


await test('AI stems: a stored split resamples to the playing rate, and its peaks show each stem', async () => {
  const len = 44100 * 2, L = new Float32Array(len), R = new Float32Array(len);
  for (let i = 0; i < len; i++) { L[i] = R[i] = 0.5 * Math.sin(2 * Math.PI * 220 * i / 44100); }
  const z = () => ({ L: new Float32Array(len), R: new Float32Array(len) });
  const st = { drums: z(), bass: z(), vocals: { L: L.map(x => x * 0.6), R: R.map(x => x * 0.6) } };
  const peaks = stemPeaks(L, R, st, len);
  const ai = new AiStems();
  const toI = a => Int16Array.from(a, x => Math.round(x * 32767));
  ai.done.add('t'); ai.remember('t', Promise.resolve({ len, data: { drums: [toI(st.drums.L), toI(st.drums.R)], bass: [toI(st.bass.L), toI(st.bass.R)], vocals: [toI(st.vocals.L), toI(st.vocals.R)] } }));
  const r = await ai.region('t', 48000, 48000 + 4800, 48000);  // 1.0-1.1 s at 48 kHz
  let err = 0;
  for (let t = 0; t < 4800; t++) err = Math.max(err, Math.abs(r.vocals.L[t] - 0.3 * Math.sin(2 * Math.PI * 220 * (48000 + t) / 48000)));
  const mean = a => a.reduce((x, y) => x + y, 0) / a.length;
  const ok = err < 0.01 && mean(peaks.drums) === 0 && mean(peaks.vocals) > 120 && mean(peaks.other) > 100 && peaks.vocals.length === 200;
  return { ok, detail: `48 kHz region error ${err.toFixed(4)}; peaks: vocals ${mean(peaks.vocals).toFixed(0)}, other ${mean(peaks.other).toFixed(0)}, drums ${mean(peaks.drums)}` };
});


await test('Deck stems: a song played in stem chunks sounds the same as plain with every stem up, and a muted stem is gone', async () => {
  // A: kick + 55 Hz bass + voice; B at another tempo; transition with a 4-beat loop. A plays in ~8 s chunks.
  const bA = makeBuf(40, t => SRC.kick(t) + SRC.bass(t) + SRC.vox(t)), bB = makeBuf(40, t => SRC.pad(t) + SRC.kick(t * 128 / 120));
  const A = { id: 'ca', name: 'A', bpm: 120, firstBeat: 0, duration: 40, gridConfidence: 1, lufs: null };
  const B = { id: 'cb', name: 'B', bpm: 128, firstBeat: 0, duration: 40, gridConfidence: 1, lufs: null };
  const voices = buildTimeline([A, B], [tr({ aOut: 20, bIn: 1, styles: { loop: 'l4' } })]);
  const map = new Map([[A.id, bA], [B.id, bB]]);
  const vA = voices[0];
  const spansFor = () => {
    const out = [], ends = [];
    for (let a = 4; a < vA.end - 1e-6;) {
      let b = Math.min(vA.end, a + 8);
      if (vA.out && vA.out.start < b && vA.out.start + vA.out.dur > b) b = vA.out.start + vA.out.dur;  // never split a window
      ends.push([a, b]); a = b;
    }
    for (const [a, b] of ends) {
      let lo = posAt(vA, a), hi = posAt(vA, b);
      if (vA.out?.loop && vA.out.start < b && vA.out.start + vA.out.dur > a) { const pl = posAt(vA, vA.out.start); lo = Math.min(lo, pl); hi = Math.max(hi, pl + vA.out.dur + 0.5); }
      const s0 = Math.max(0, Math.floor((lo - 0.2) * SR)), s1 = Math.min(bA.length, Math.ceil((hi + 0.3) * SR));
      const sl = regionSlice([bA.getChannelData(0), bA.getChannelData(1)], SR, s0, s1);
      const st = splitRegion(sl.L, sl.R, SR, sl.offset, s0, s1);
      const bufs = {};
      for (const k of STEMS) { const x = new AudioBuffer({ length: s1 - s0, sampleRate: SR, numberOfChannels: 2 }); x.copyToChannel(st[k].L, 0); x.copyToChannel(st[k].R, 1); bufs[k] = x; }
      out.push({ a, b, s0, s1, bufs });
    }
    return out;
  };
  const spans = spansFor();
  const plain = (await renderOffline(voices, map, { from: 4, dur: 26, sampleRate: SR })).getChannelData(0);
  const up = (await renderOffline(voices, map, { from: 4, dur: 26, sampleRate: SR, chunks: new Map([[vA, { spans, levels: {} }]]) })).getChannelData(0);
  const noBass = (await renderOffline(voices, map, { from: 4, dur: 26, sampleRate: SR, chunks: new Map([[vA, { spans, levels: { bass: 0 } }]]) })).getChannelData(0);
  let e = 0, s = 0;
  for (let i = 0; i < plain.length; i++) { e += (plain[i] - up[i]) ** 2; s += plain[i] ** 2; }
  const dbp = v => 10 * Math.log10(v + 1e-20);
  const bassDrop = dbp(goertzel(noBass, 55, 2, 12) / goertzel(plain, 55, 2, 12));
  const voxKeep = dbp(goertzel(noBass, 330, 2, 12) / goertzel(plain, 330, 2, 12));
  return { ok: db(Math.sqrt(e / s)) < -50 && bassDrop < -15 && voxKeep > -3, detail: `${spans.length} chunks: ${db(Math.sqrt(e / s)).toFixed(0)} dB from plain; bass muted ${bassDrop.toFixed(1)} dB, voice ${voxKeep.toFixed(1)} dB` };
});


// ---------- ideas from the AI DJ Mixing System (github.com/kckDeepak/AI-DJ-Mixing-System) ----------
await test('Build a set: plain English picks songs from the library in order', async () => {
  const lib = ['Why This Kolaveri Di - 3 Movie Song Lyrics', 'Bhaag D.K. Bose - Ram Sampath (Lyrics) 7clouds Hindi', 'Kajra Re Full Song Bunty Aur Babli', '@user – Taylor Swift - Cruel Summer (Official Audio) [ic8j13piAhQ]', 'Tems - Love Me JeJe (Lyrics)'].map((name, i) => ({ id: 'L' + i, name }));
  const m = matchSet('start with love me jeje, then cruel sumer -> dk bose, kajra re and finally something by drake', lib);
  const got = m.map(x => x.T ? x.T.id : null).join(',');
  const px = matchSet('kajra re x dk bose', lib).map(x => x.T?.id).join(','), pm = pairMode('kajra re x dk bose'), pi = pairMode('love story into kolaveri');
  return { ok: got === 'L4,L3,L1,L2,' && splitRequest('tum hi ho, then levels and finally believer').length === 3 && px === 'L2,L1' && pm && !pm.fixed && pi?.fixed && !pairMode('kolaveri'), detail: m.map(x => `${x.q} → ${x.T ? x.T.name.slice(0, 22) : '(none)'}`).join('; ') };
});

await test('Energy arc: builds to the most energetic songs in the middle', async () => {
  const ts = [70, 160, 100, 140, 120, 90, 150].map((bpm, i) => ({ id: 'E' + i, name: 'E' + i, bpm, lufs: -10, bars: { density: [0.5] } }));
  const e = energyArc(ts).map(songEnergy);
  const top = e.indexOf(Math.max(...e));
  const up = e.slice(0, top + 1).every((x, i, a) => i === 0 || x >= a[i - 1]), down = e.slice(top).every((x, i, a) => i === 0 || x <= a[i - 1]);
  return { ok: up && down && top > 0 && top < e.length - 1, detail: `BPMs in order: ${energyArc(ts).map(t => t.bpm).join(' ')}` };
});

await test('Phase alignment nudges B so its kicks land on A, and leaves aligned songs alone', async () => {
  const mk = (bpm, off) => { const secs = 60, n = secs * 100, low = new Uint8Array(n); for (let t = off; t < secs; t += 60 / bpm) { const i = Math.round(t * 100); for (let k = 0; k < 8 && i + k < n; k++) low[i + k] = Math.max(low[i + k], 255 * Math.exp(-k / 2)); } return { id: 'p' + bpm + off, bpm, firstBeat: 0, duration: secs, gridConfidence: 1, peaks: { low }, bars: { energy: new Array(30).fill(0.8) } }; };
  const res = [0, 0.03, -0.02].map(off => alignBeats(mk(120, 0), mk(120, off), { aOut: 20, bIn: 4, bars: 8, tempoMatch: true }).aligned || 0);
  return { ok: res[0] === 0 && Math.abs(res[1] - 30) <= 5 && Math.abs(res[2] + 20) <= 5, detail: `grid off 0 / +30 / -20 ms → moved ${res.join(' / ')} ms` };
});

await test('Radio edit: A leaves after its first chorus, not near its end', async () => {
  const A = clubSong('a', 124, '8A'), B = clubSong('b', 125, '8A');
  const t = radioTransition(A, B), [n] = [A.bars.energy.length];
  const endBar = Math.round((t.aOut - A.firstBeat) / (240 / A.bpm)) + (t.bars || 0);
  return { ok: t.radio && t.auto && endBar < n * 0.6 && endBar >= 16 && validateTransition(t).length === 0, detail: `A leaves at bar ${endBar} of ${n} (${t.bars} bars, ${transitionLabel(t)}); "${t.dj?.why?.slice(0, 80)}"` };
});

await test('AI vocal stem tells the DJ where the singing is', async () => {
  const A = clubSong('v', 120, '8A'), n = A.bars.energy.length, rate = 100, bar = 2;
  const vocals = new Uint8Array(n * bar * rate);
  for (let i = 0; i < vocals.length; i++) { const b = Math.floor(i / (bar * rate)); vocals[i] = b >= 16 && b < 32 ? 200 : 8; } // sings in bars 16-32 only
  const vb = vocalBarsFrom(A, { vocals });
  A.vocalBars = vb;
  const S = structure(A);
  const sung = S.filter(x => x.vocal).map(x => `${x.start}-${x.end}`);
  return { ok: vb[20] > 0.9 && vb[5] < 0.1 && S.some(x => x.vocal && x.start <= 16 && x.end >= 32) && !S.some(x => x.vocal && (x.start >= 32 || x.end <= 16)), detail: `vocal sections: ${sung.join(', ') || 'none'}` };
});

await test('Song map: numbered parts with start and end cues on the 8-bar grid, covering the song', async () => {
  const T = clubSong('m', 124, '8A');
  const { sections, markers } = songMap(T);
  const n = T.bars.energy.length, o = phrase32(T);
  const contiguous = sections.every((x, i) => i === 0 ? x.startBar === 0 : x.startBar === sections[i - 1].endBar) && sections[sections.length - 1].endBar === n;
  const names = sections.map(x => x.name);
  const ends = markers.filter(m => m.kind === 'end').map(m => m.label);
  const onGrid = sections.slice(1).filter(x => (x.startBar - o) % 8 === 0).length;
  return { ok: sections.length >= 3 && contiguous && names[0] === 'Intro' && ends.includes('Intro end') && markers.every(m => m.time >= 0 && m.time <= T.duration + 1e-6) && onGrid >= sections.length - 2,
    detail: names.map((x, i) => `${x} @${sections[i].startBar}`).join(', ') + ` | end cues: ${ends.join(', ')}` };
});

await test('Lyrics map: repeated lines are the chorus, one-offs the verses, a late one-off the bridge', async () => {
  // a made-up song (placeholder words): intro, verse, chorus, verse, chorus, bridge, chorus, outro
  const L = []; let t = 12;
  const say = (w, n = 4) => { for (let i = 0; i < n; i++) { L.push(`[${String(Math.floor(t / 60)).padStart(2, '0')}:${(t % 60).toFixed(2).padStart(5, '0')}] ${w} ${i}`); t += 4; } };
  say('verse one line'); say('hook line'); t += 2; say('verse two line'); say('hook line'); t += 14; say('bridge line', 3); say('hook line');
  const secs = sectionsFromLines(parseLrc(L.join('\n')), t + 20);
  const types = secs.map(x => x.type).join(' > ');
  const q = queriesFor({ name: 'Kajra Re Full Song Bunty Aur Babli Aishwarya, Abhishek (Official Video) [4K]' });
  return { ok: types === 'Intro > Verse > Chorus > Verse > Chorus > Instrumental > Bridge > Chorus > Outro' && q[0].startsWith('Kajra Re'), detail: `${types} | queries: ${q.slice(0, 3).join(' / ')}` };
});

await test('Wordplay: finds where A ends a line on a word B starts a line with, and cuts exactly there', async () => {
  const A = clubSong('wa', 124, '8A'), B = clubSong('wb', 126, '8A');
  const lrc = rows => rows.map(([t, w]) => `[${String(Math.floor(t / 60)).padStart(2, '0')}:${(t % 60).toFixed(2).padStart(5, '0')}] ${w}`).join('\n');
  // placeholder lyrics: A's chorus line ends on "tonight"; B's verse starts with "tonight"
  const aRows = []; for (let t = 20; t < A.duration * 0.9; t += 4) aRows.push([t, t > A.duration * 0.6 && t < A.duration * 0.62 + 4 ? 'we keep on dancing all tonight' : `filler line number ${Math.round(t)}`]);
  const bRows = []; for (let t = 10; t < B.duration * 0.8; t += 4) bRows.push([t, Math.abs(t - 30) < 0.1 ? 'tonight the city lights are on' : `other words here ${Math.round(t)}`]);
  A.lyricMap = { lines: parseLrc(lrc(aRows)) }; B.lyricMap = { lines: parseLrc(lrc(bRows)) };
  const noWords = !JSON.stringify(A.lyricMap).includes('tonight');
  const pts = wordplayPoints(A, B);
  const c = pts[0];
  const tr = wordplayTransition(A, B, c);
  const v = buildTimeline([A, B], [tr]);
  const cutT = v[1].Ts + v[1].D0 / 2;   // the middle of the window, where the volume cuts
  const aPos = posAt(v[0], cutT), bPos = posAt(v[1], cutT);
  const ok = noWords && pts.length >= 1 && c.cutB === 30 && Math.abs(bPos - 30) < 0.02 && Math.abs(aPos - c.cutA) < 60 / 124 / 3 + 0.02 && validateTransition(tr).length === 0 && tr.styles.volume === 'centerCut';
  return { ok, detail: `${pts.length} found | A cut ${c?.cutA?.toFixed(2)} (A at ${aPos.toFixed(2)} at the cut), B in on ${c?.cutB} (B at ${bPos.toFixed(2)}) | ${c?.partA} > ${c?.partB} | words kept: ${!noWords}` };
});

await test('Learning: nets trained on your hand-made transitions find the same habit on songs they have not seen', async () => {
  // Your habit: leave as the second drop starts, mix 8 bars, bring B in 4 bars into its intro.
  const songs = ['p', 'q', 'r', 's', 't', 'u'].map((n, i) => clubSong(n, 122 + i, ['8A', '9A', '8A', '7A', '8B', '9A'][i]));
  const tracks = new Map(songs.map(T => [T.id || T.name, T]));
  songs.forEach(T => { if (!T.id) T.id = T.name; });
  const habit = (A, B) => {
    const d = songMap(A).sections.filter(x => x.type === 'Drop')[1] || songMap(A).sections[2];
    return { auto: false, aOut: A.firstBeat + d.startBar * 240 / A.bpm, bIn: B.firstBeat + 4 * 240 / B.bpm, bars: 8, tempoMatch: true, styles: { volume: 'overlap', stems: 'rhythmSwap' } };
  };
  const mk = (id, ids) => ({ id, trackIds: ids, trans: Object.fromEntries(ids.slice(1).map((b, i) => [`${ids[i]}>${b}`, habit(tracks.get(ids[i]), tracks.get(b))])) });
  const mixes = [mk('m1', ['p', 'q', 'r']), mk('m2', ['r', 's'])];
  const before = JSON.stringify(mixes);
  const model = await trainModel(mixes, tracks);
  const A = tracks.get('t'), B = tracks.get('u'), want = habit(A, B);
  const p = modelPick(model, A, B);
  const wantS = Math.round((want.aOut - A.firstBeat) * A.bpm / 240);
  const ok = p && Math.abs(p.s - wantS) <= 2 && Math.abs(p.j - 4) <= 2 && p.L === 8 && JSON.stringify(mixes) === before && examplesFrom(mixes, tracks).length === 3;
  return { ok, detail: `trained on ${model.n} | loss exit ${model.loss.exit} entry ${model.loss.entry} | picked A bar ${p?.s} (yours ${wantS}), B bar ${p?.j} (yours 4), ${p?.L} bars` };
});

const pass = results.filter(r => r.ok).length;
document.getElementById('sum').textContent = `${pass} of ${results.length} passed`;
window.__results = results;
