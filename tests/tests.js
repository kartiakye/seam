// Acceptance tests from the reproduction spec, plus unit tests. DSP tests render the real
// engine graph with OfflineAudioContext and measure the output.
import { analyze, keyFromSamples, camelot, loudness, fft, GRID_OK } from '../js/analysis.js';
import { Engine, renderOffline, loopBuffer, limiter, loudGain, TARGET_LUFS, stemRegions } from '../js/engine.js';
import { splitRegion, regionSlice, STEMS } from '../js/stems.js';
import { AiStems, stemPeaks } from '../js/aistems.js';
import { passes, sameMoment, buildTimeline, transitionTiming, posAt, rateAt, timeAtPos, syncMatch, keyShift, keyAt, keyName, syncRatios, keepPlace, mixLoop, heardPos, unlooped, loopNow, pitchLoop, loopSemis } from '../js/timeline.js';
import { PARAMS,
  evalCurve, applyPreset, setLoop, loopOf, setLoopB, loopBOf, loopPlan, setStyle, transitionLabel, validateTransition, migrateTransition, resolveCurves, PRESETS, setCurve, STEM_KEYS, setChop, chopOf, reverbOf, matchPreset,
} from '../js/curves.js';
import { PRESETS as LEGACY } from '../js/legacy-presets.js';
import { camelotOf, plainJoin, smartReorder, camelotDistance, pathCost } from '../js/auto.js';
import { Editor, NUDGE } from '../js/editor.js';
import { structure, cuePoints, phraseOffset } from '../js/sections.js';
import { lowToHigh, energyOf, energyLevel } from '../js/auto.js';
import { drumBeat } from '../js/drumbeat.js';
import { findBeat } from '../js/beat.js';
import { StemService } from '../js/stemsvc.js';
import { wsola, pitchSteps, StretchStream } from '../js/stretch.js';

import { pulseOf, pulseAt } from '../js/pulse.js';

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
// ?part=1/3 runs every third test, so the suite can run in several tabs at once.
const [part, parts] = (new URLSearchParams(location.search).get('part') || '1/1').split('/').map(Number);
let seen = 0;
async function test(name, fn) {
  if (seen++ % parts !== part - 1) return;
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
// Same with Beat sync on, timed from the start of the second song.
async function renderSync(tracks, trans, bufs, from, dur) {
  const voices = buildTimeline(tracks, trans, { sync: true });
  const r = await renderOffline(voices, new Map(tracks.map((T, i) => [T.id, bufs[i]])), { from: voices[1].Ts + from, dur, sampleRate: SR });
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

await test('5. ΔBPM > 10%: no stretch, no bar lengths, short crossfade', async () => {
  const A = gridded(makeBuf(30, () => 0), 120), B = gridded(makeBuf(30, () => 0), 140);
  const tm = transitionTiming(A, B, tr());
  const auto = plainJoin(A, B);
  return { ok: !tm.matched && tm.r === 1 && tm.D >= 3 && tm.D <= 6 && auto.bars == null, detail: `matched=${tm.matched}, rate=${tm.r}, ${tm.D} s, auto bars=${auto.bars}, reason: ${tm.why}` };
});

await test('6. Dragging snaps to beats, a nudge moves exactly 10 ms, drags stop at the bounds', async () => {
  const host = document.getElementById('hidden');
  host.innerHTML = '<div id="ed"><div class="overs"></div><div id="deck1"></div><div id="deck2"></div><div id="deck3"></div><div class="canvasWrap"><canvas id="edCanvas"></canvas><canvas id="edOverlay"></canvas></div></div>';
  const ed = new Editor(host.querySelector('#ed'), { onChange() {}, onTrackChange() {} });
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

await test('Marker: stays inside the two songs, starts 4 s before a new transition, and zooming keeps the point under the pointer', async () => {
  const host = document.getElementById('hidden');
  host.innerHTML = '<div id="ed"><div class="overs"></div><div id="deck1"></div><div id="deck2"></div><div id="deck3"></div><div class="canvasWrap" style="width:800px"><canvas id="edCanvas"></canvas><canvas id="edOverlay"></canvas></div></div>';
  const ed = new Editor(host.querySelector('#ed'), { onChange() {}, onTrackChange() {} }), b = noiseBuf(60, 0.1, 3), t = tr({ aOut: 20, bIn: 10 });
  ed.set(gridded(b), gridded(b), t);
  const first = ed.mark;
  ed.setMark(6); ed.set(ed.A, ed.B, t, { keepView: true });
  const kept = ed.mark;
  ed.setMark(-Infinity); const start = ed.base + ed.mark;
  ed.setMark(Infinity); const end = ed.base + ed.mark, stop = ed.vB.end;
  ed.cssW = 800; ed.fit();
  const at = ed.tAt(300); ed.zoomAt(3, 300);
  const drift = Math.abs(ed.tAt(300) - at);
  ed.setZoomLevel(1); const zin = ed.pps; ed.setZoomLevel(0); const zout = ed.pps;
  return { ok: first === -4 && kept === 6 && near(start, 0, 1e-6) && end < stop && end > stop - 1 && drift < 1e-9 && near(zin, 600, 0.01) && near(zout, 2, 0.01), detail: `new ${first} s, kept ${kept} s, limits ${start.toFixed(2)} to ${end.toFixed(1)} of ${stop.toFixed(1)} s; zoom ${zout.toFixed(0)} to ${zin.toFixed(0)} px/s` };
});

await test('Mix window: either edge drags to any length, and both songs stay where they are', async () => {
  const host = document.getElementById('hidden');
  host.innerHTML = '<div id="ed"><div class="overs"></div><div id="deck1"></div><div id="deck2"></div><div id="deck3"></div><div class="canvasWrap" style="width:800px"><canvas id="edCanvas"></canvas><canvas id="edOverlay"></canvas></div></div>';
  const b = noiseBuf(120, 0.1, 3), out = [];
  for (const [name, t, bpmB, sync] of [['beat-matched', tr({ aOut: 60, bIn: 20, bars: 4 }), 120, false], ['Beat sync', tr({ aOut: 60, bIn: 20, bars: 4 }), 126, true], ['seconds', tr({ aOut: 60, bIn: 3, bars: null, seconds: 4 }), 150, false]]) {
    const ed = new Editor(host.querySelector('#ed'), { onChange() {}, onTrackChange() {}, sync: () => sync });
    ed.cv.setPointerCapture = () => {};
    ed.set(gridded(b), gridded(b, bpmB), t); ed.size(800, ed.cssH); ed.fit();
    const ev = x => { const r = ed.cv.getBoundingClientRect(); return { button: 0, type: 'pointerup', pointerId: 1, pointerType: 'mouse', clientX: r.left + x, clientY: r.top + ed.lanes[1][0] - 3 }; };
    const gap = () => ed.pos(ed, 'b', 0.01) - ed.pos(ed, 'a', 0.01) * ed.timing.r / ed.ra;   // where B sits against A
    const drag = (from, dx) => { const x = ed.x(from); ed.down(ev(x)); ed.move(ev(x + dx)); ed.up(ev(x + dx)); };
    const D0 = ed.timing.D, g0 = gap(), pps = ed.view.pps;
    drag(D0, 1.37 * pps); const D1 = ed.timing.D, g1 = gap();
    drag(0, -3.21 * pps); const D2 = ed.timing.D, g2 = gap();
    drag(0, 500 * pps); const D3 = ed.timing.D;
    out.push({ name, D0, D1, D2, D3, slip: Math.max(Math.abs(g1 - g0), Math.abs(g2 - g0)), bIn: t.bIn, ok: near(D1, D0 + 1.37, 0.01) && near(D2, D1 + 3.21, 0.01) && D3 >= 0.4 && D3 <= 0.6 && validateTransition(t).length === 0 });
  }
  // The third pair's window now opens before song 2 does, so song 2 comes in partway.
  const t = tr({ aOut: 60, bIn: -1.5, bars: null, seconds: 6 }), v = buildTimeline([gridded(b), gridded(b, 150)], [t])[1];
  return { ok: out.every(o => o.ok && o.slip < 0.02) && near(v.Ts, 61.5, 1e-6) && v.p0 === 0, detail: out.map(o => `${o.name}: ${o.D0.toFixed(2)} → ${o.D1.toFixed(2)} → ${o.D2.toFixed(2)} s, songs slipped ${(o.slip * 1000).toFixed(1)} ms, shortest ${o.D3.toFixed(2)} s`).join('; ') };
});

await test('Tempo sliders: each deck sets its song, and Beat sync eases between the new tempos', async () => {
  const host = document.getElementById('hidden');
  host.innerHTML = '<div id="ed"><div class="overs"></div><div id="deck1"></div><div id="deck2"></div><div id="deck3"></div><div class="canvasWrap" style="width:800px"><canvas id="edCanvas"></canvas><canvas id="edOverlay"></canvas></div></div>';
  const b = noiseBuf(120, 0.1, 3), A = gridded(b, 120), B = gridded(b, 126), t = tr({ aOut: 60, bIn: 20, bars: 4 });
  let done = 0;
  const ed = new Editor(host.querySelector('#ed'), { onChange() {}, onTrackChange() {}, sync: () => true, onTempo: (T, r) => { T.rho = r; }, onTempoDone: () => done++ });
  ed.set(A, B, t);
  const slide = (n, pct) => { const s = host.querySelector(`#deck${n} .pitch`); s.value = pct; s.dispatchEvent(new Event('input')); s.dispatchEvent(new Event('change')); };
  const read = () => { const [v, w] = buildTimeline([A, B], [t], { sync: true }); return { from: 120 * rateAt(v, 1), to: 120 * rateAt(v, v.out.start + 0.1), next: 126 * rateAt(w, w.Ts + 1), lock: v.out.sync }; };
  slide(1, 5); const one = read(); slide(2, -4); const two = read();
  const shown = [1, 2].map(n => host.querySelector(`#deck${n} .tmeta b`).textContent).join(' / ');
  host.querySelector('#deck1 .pct').click(); host.querySelector('#deck2 .pct').click(); const back = read();
  const good = (r, a, b) => r.lock && near(r.from, a, 0.01) && near(r.next, b, 0.01) && near(r.to, b, 0.01);
  return { ok: good(one, 126, 126) && good(two, 126, 120.96) && good(back, 120, 126) && shown === '126.0 / 121.0' && done === 4, detail: [one, two, back].map(r => `${r.from.toFixed(1)} eases to ${r.to.toFixed(1)}, next at ${r.next.toFixed(1)}`).join('; ') + `; decks show ${shown}` };
});

await test('A tempo change keeps a swap on the same moment of both songs, and holds through the window', async () => {
  const b = noiseBuf(120, 0.1, 3), out = [];
  for (const sync of [false, true]) {
    const A = gridded(b, 120), B = gridded(b, 150), t = tr({ aOut: 60, bIn: 16.03125, bars: null, seconds: 4 });
    t.styles.volume = 'swapEnd';
    const at = () => { const [v, w] = buildTimeline([A, B], [t], { sync }), h = v.out.start + v.out.dur * 127 / 128; return [posAt(v, h), posAt(w, h), rateAt(w, v.out.start + 0.1), rateAt(w, h + 5)]; };
    const p0 = at();
    keepPlace(t, 'a', 1, 0.94, 1); A.rho = 0.94; const p1 = at();
    keepPlace(t, 'b', 1, 1.08); B.rho = 1.08; const p2 = at();
    keepPlace(t, 'a', 0.94, 1, 1.08); delete A.rho; keepPlace(t, 'b', 1.08, 1); delete B.rho; const p3 = at();
    out.push({ sync, p0, p1, p2, p3 });
  }
  const same = (p, q, sync) => near(p[0], q[0], sync ? 0.26 : 0.01) && near(p[1], q[1], 0.01);   // Beat sync moves A by up to half a beat, onto B's bar line
  return { ok: out.every(o => [o.p1, o.p2, o.p3].every(p => same(p, o.p0, o.sync)) && near(o.p2[2], 1.08, 1e-6) && near(o.p2[3], 1.08, 1e-6)), detail: out.map(o => `${o.sync ? 'Beat sync' : 'plain'}: A ${[o.p0, o.p1, o.p2, o.p3].map(p => p[0].toFixed(3)).join(' ')}, B ${[o.p0, o.p1, o.p2, o.p3].map(p => p[1].toFixed(3)).join(' ')}`).join('; ') };
});

await test('7. Presets keep position and length, a plain cut is remade the same, labels show the preset or Custom', async () => {
  const bA = clickBuf(120, 124), bB = clickBuf(120, 126);
  const A = track(bA), B = track(bB);
  const auto = plainJoin(A, B);
  const t = JSON.parse(JSON.stringify(auto));
  const l0 = transitionLabel(t);
  t.aOut += 4; t.bars = 4;
  applyPreset(t, 'blend');
  const keeps = t.aOut === auto.aOut + 4 && t.bars === 4;
  const l1 = transitionLabel(t);
  setStyle(t, 'eq', 'none');
  const l2 = transitionLabel(t);
  const again = plainJoin(A, B);
  return {
    ok: l0 === 'Cut' && keeps && l1 === 'Blend' && l2 === 'Custom' && again.aOut === auto.aOut && again.bars === auto.bars,
    detail: `plain: ${l0} (${auto.bars} bars, out at ${auto.aOut.toFixed(2)} s); after preset: ${l1}, position kept=${keeps}; edited: ${l2}`,
  };
});

await test('8. Effects stay clear of the song: quiet, no bass, one beat long, gone within a second; older mixes get the same', async () => {
  const hiss = noiseBuf(60, 0.3, 21), low = sineBuf(60, 60, 0.5), silent = makeBuf(60, () => 0), end = 16, lv = {};
  // The window ends at 16 s of this render; A plays at full level until then.
  const run = async (b, fx) => (await render([gridded(b), gridded(silent)], [tr({ styles: { volume: 'fadeInCutOut', ...fx } })], [b, silent], 20, end + 2.5)).x;
  const plain = await run(hiss, {}), src = db(rms(plain, 4, 12));
  for (const fx of ['echo', 'room', 'reverbOutEnd', 'echoOneOut']) {
    const x = await run(hiss, { effect: fx }), l = await run(low, { effect: fx });
    let during = 0; for (let i = Math.round(1 * SR); i < 14 * SR; i++) during = Math.max(during, Math.abs(x[i] - plain[i]));
    lv[fx] = { ring: db(rms(x, end + 0.02, end + 0.45)) - src, gone: db(rms(x, end + 1.6, end + 2.4)) - src, bass: db(rms(l, end + 0.02, end + 0.6)) - db(0.5 / Math.SQRT2), during };
  }
  const ok = Object.values(lv).every(v => v.ring < -8 && v.ring > -45 && v.gone < -45 && v.bass < -40 && v.during < 1e-3);
  return { ok, detail: Object.entries(lv).map(([k, v]) => `${k}: tail ${v.ring.toFixed(1)} dB, after 1.6 s ${v.gone.toFixed(0)} dB, from a 60 Hz bass ${v.bass.toFixed(0)} dB, earlier in the mix ${v.during.toExponential(0)}`).join('; ') };
});

await test('Beat gate: chops in time with the beat, deeper as it comes in, without clicks', async () => {
  const b = sineBuf(60, 500, 0.5), silent = makeBuf(60, () => 0);
  const x = (await render([gridded(b), gridded(silent)], [tr({ fx: { amount: 0.5, beats: 0.5 }, styles: { volume: 'fadeInCutOut', effect: 'gate' } })], [b, silent], 20, 16)).x;
  const on = rms(x, 14.02, 14.10), off = rms(x, 14.15, 14.23), early = db(rms(x, 1.15, 1.23) / rms(x, 1.02, 1.10));
  let jump = 0; for (let i = 14 * SR; i < 15 * SR; i++) jump = Math.max(jump, Math.abs(x[i] - x[i - 1]));
  return { ok: db(off / on) < -40 && Math.abs(early) < 0.5 && jump < 0.5 * 2 * Math.PI * 500 / SR * 1.4, detail: `second half of each half beat ${db(off / on).toFixed(0)} dB at the end, ${early.toFixed(1)} dB at the start` };
});

await test('Chop: each song at its own speed, on the beat, only inside the mix, without clicks', async () => {
  const lo = sineBuf(60, 500, 0.4), hi = sineBuf(60, 2000, 0.4), t = tr({ styles: { volume: 'overlap' } });
  setChop(t, 'a', 0.5); setChop(t, 'b', 0.25);
  setCurve(t, 'cut', 'a', [{ t: 0, v: 1 }, { t: 1, v: 1 }]); setCurve(t, 'cut', 'b', [{ t: 0, v: 1 }, { t: 1, v: 1 }]);
  const x = (await render([gridded(lo), gridded(hi)], [t], [lo, hi], 18, 22)).x;   // the mix runs from 2 s to 18 s of this
  const at = (f, a, b) => Math.sqrt(goertzel(x, f, a, b)), lv = (f, a, b, c, d) => 20 * Math.log10(at(f, c, d) / at(f, a, b));
  const A = lv(500, 8.02, 8.11, 8.14, 8.23), B = lv(2000, 8.01, 8.055, 8.0725, 8.1175), before = lv(500, 1.02, 1.11, 1.14, 1.23), after = lv(2000, 19.01, 19.055, 19.0725, 19.1175);
  let jump = 0; for (let i = 4 * SR; i < 16 * SR; i++) jump = Math.max(jump, Math.abs(x[i] - x[i - 1]));
  setChop(t, 'b', 0); const one = chopOf(t).b === 0 && !t.curves.cut.b && !!t.curves.cut.a && !validateTransition(t).length;
  setChop(t, 'a', 0);
  const ok = A < -40 && B < -40 && Math.abs(before) < 0.1 && Math.abs(after) < 0.1 && jump < 1.15 * 0.4 * 2 * Math.PI * 2500 / SR && one && t.styles.cut === 'none' && !t.chop && !t.curves.cut;
  return { ok, detail: `gaps ${A.toFixed(0)} / ${B.toFixed(0)} dB, outside the mix ${before.toFixed(2)} / ${after.toFixed(2)} dB, largest step ${jump.toFixed(3)}` };
});

await test('Reverb: on either song, follows its curve, rings on after the song stops, sized by the slider, and leaves the rest alone', async () => {
  const hiss = noiseBuf(60, 0.3, 21), silent = makeBuf(60, () => 0), end = 16, full = [{ t: 0, v: 1 }, { t: 1, v: 1 }];
  const run = async (o, a = hiss, b = silent, dur = 22) => (await render([gridded(a), gridded(b)], [tr({ ...o, styles: { volume: 'fadeInCutOut', ...o.styles } })], [a, b], 20, dur)).x;
  const plain = await run({}), src = db(rms(plain, 4, 12)), out = [];
  for (const size of [0, 0.5, 1]) {
    const x = await run({ styles: { reverb: 'revOut' }, curves: { rev: { a: full } }, reverb: { size } });
    let t60 = 0; const l0 = db(rms(x, end + 0.02, end + 0.12)); while (t60 < 5 && db(rms(x, end + 0.02 + t60, end + 0.12 + t60)) > l0 - 40) t60 += 0.05;
    out.push({ mix: db(rms(x, 8, 15)) - src, tail: l0 - src, t60: t60 * 1.5, says: reverbOf({ reverb: { size } }).tail });
  }
  const b0 = await run({}, silent, hiss, 24), b1 = await run({ styles: { reverb: 'revIn' } }, silent, hiss, 24);
  let late = 0; for (let i = 21 * SR; i < 24 * SR; i++) late = Math.max(late, Math.abs(b1[i] - b0[i]));
  let early = 0; for (let i = 6 * SR; i < 10 * SR; i++) early = Math.max(early, Math.abs(b1[i] - b0[i]));
  const ok = out.every(o => Math.abs(o.mix) < 3 && o.tail > -12 && o.tail < 1) && out[0].t60 < out[1].t60 && out[1].t60 < out[2].t60 && early > 0.02 && late < 2e-3;
  return { ok, detail: out.map(o => `mix ${o.mix.toFixed(1)} dB, tail ${o.tail.toFixed(1)} dB for ${o.t60.toFixed(1)} s (says ${o.says.toFixed(1)})`).join('; ') + `; song B ${early.toFixed(3)} in the mix, ${late.toExponential(0)} after it` };
});

await test('Mixes saved before Chop and Reverb still load, and keep their names', () => {
  const old = { v: 2, aOut: 20, bIn: 0, bars: 8, tempoMatch: true, auto: false, styles: { volume: 'smooth', eq: 'centerSwap', filter: 'none', effect: 'none', loop: 'none', stems: 'none' }, curves: {} };
  const c = resolveCurves(old), flat = ['cut', 'rev'].every(k => ['a', 'b'].every(s => c[k][s].every(p => p.v === 0)));
  const name = matchPreset(old.styles)?.key; setStyle(old, 'cut', 'on');
  return { ok: flat && name === 'smooth' && !matchPreset(old.styles) && chopOf(old).a === 0.5 && !validateTransition(old).length, detail: name };
});

await test('Custom loops: any length, starting partway, a set number of times, then the song plays on', async () => {
  // a rising tone, so what's playing says where in the song it is
  const bA = makeBuf(60, t => 0.4 * Math.sin(2 * Math.PI * (200 * t + 5 * t * t))), silent = makeBuf(60, () => 0), A = gridded(bA), B = gridded(silent);
  const at = (x, t) => { let c = 0, n = Math.round(0.1 * SR), i0 = Math.round(t * SR); for (let i = i0 + 1; i < i0 + n; i++) if (x[i - 1] < 0 && x[i] >= 0) c++; return (c / 0.1 - 200) / 10 - 0.05; }; // song seconds
  const t = tr({ styles: { volume: 'fadeInCutOut' } });
  setLoop(t, { beats: 3, start: 4, times: 4 });
  const x = (await render([A, B], [t], [bA, silent], 20, 16)).x;                   // beats are 0.5 s
  const got = [1, 2.2, 3.7, 5.2, 6.7, 8.2, 10].map(z => at(x, z)), want = [21, 22.2, 22.2, 22.2, 22.2, 23.7, 25.5];
  const old = tr(); setLoop(old, { beats: 8 });
  const none = JSON.parse(JSON.stringify(t)); setLoop(none, null);
  const bad = { ...t, loop: { beats: 0 } };
  const frac = tr(); setLoop(frac, { beats: 0.5, halving: true });
  const ok = got.every((g, i) => near(g, want[i], 0.6)) && validateTransition(t).length === 0 && validateTransition(bad).length === 1 && old.styles.loop === 'l8' && !old.loop && loopOf(none) === null && loopPlan(loopOf(frac), 8).every(p => p[2] >= 0.25);
  return { ok, detail: `3 beats from beat 5, 4 times: song seconds ${got.map(g => g.toFixed(1)).join(', ')} (expected ${want.join(', ')}); a plain 8-beat loop is saved as before` };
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

await test('Loop buttons during a transition: loops on the beat, changes length, leaves in time, and the next song keeps its place', async () => {
  const bA = noiseBuf(60, 0.2, 21), silent = makeBuf(60, () => 0), A = gridded(bA), B = gridded(silent);
  const plan = buildTimeline([A, B], [tr({ styles: { volume: 'overlap' } })]), map = new Map([[A.id, bA], [B.id, silent]]);
  let v = plan[0];
  const play = async w => (await renderOffline([w, plan[1]], map, { from: 20, dur: 14, sampleRate: SR })).getChannelData(0), ref = await play(v);   // the same mix with no loop
  const step = (now, how) => { const r = mixLoop(v, now, how); v = r.v || v; return r; };
  const l1 = step(21.1, { beats: 4 }).v.out.live, a = [21.6, 23.4, 24.2, 25.1].map(t => heardPos(v, t));     // from beat 3 (21.5 s) of the 0.5 s beats
  step(25.7, { beats: 2 });                                                                // half as long
  step(28.1, { exit: true });
  const end = v.out.live.until, x = await play(v);
  let worst = 0, n = 0;
  for (let t = 20.2; t < 33.9; t += 0.0037) {
    const i = Math.round((t - 20) * SR), p = heardPos(v, 20 + i / SR);
    if (Math.abs(heardPos(v, 20 + i / SR + 0.012) - p - 0.012) > 1e-6 || Math.abs(p - heardPos(v, 20 + i / SR - 0.15) - 0.15) > 1e-6) continue;   // near a jump: a crossfade, and the filters settling
    worst = Math.max(worst, Math.abs(x[i] - ref[Math.round((p - 20) * SR)])); n++;
  }
  const late = mixLoop(plan[0], 35.95, { beats: 4 }), sameB = plan[1].Ts === v.out.start && v.end === plan[0].end;
  return {
    ok: l1.beats === 4 && Math.abs(a[0] - 21.6) < 1e-6 && Math.abs(a[2] - 22.2) < 1e-6 && Math.abs(a[3] - 23.1) < 1e-6 && Math.abs(end - 28.5) < 0.6 && Math.abs(heardPos(v, end + 1) - heardPos(v, end + 0.01) - 0.99) < 1e-6
      && worst < 0.002 && n > 2000 && sameB && !!late.why && unlooped(v).out === plan[0].out,
    detail: `4 beats from 21.5 s: at 24.2 s you hear ${a[2].toFixed(2)} s; left at ${end.toFixed(2)} s; largest error against the song ${worst.toExponential(1)} over ${n} points; next song unmoved: ${sameB}`,
  };
});

await test('Loop window, outgoing song: drags to any length and place, snaps to beats only with Alt, also with no beat-match and while playing', async () => {
  const host = document.getElementById('hidden'), b = noiseBuf(120, 0.1, 3), got = [];
  host.innerHTML = '<div id="ed"><div class="overs"></div><div id="deck1"></div><div id="deck2"></div><div id="deck3"></div><div class="canvasWrap" style="width:800px"><canvas id="edCanvas"></canvas><canvas id="edOverlay"></canvas></div></div>';
  const same = (l, beats, start) => l.beats === beats && near(l.start || 0, start, 1e-6);
  for (const [name, t, bpmB] of [['beat-matched', tr({ aOut: 60, bIn: 20, bars: 8 }), 120], ['plain fade', tr({ aOut: 60, bIn: 3, bars: null, seconds: 16 }), 150]]) {
    const ed = new Editor(host.querySelector('#ed'), { onChange() {}, onTrackChange() {} }), A = gridded(b), B = gridded(b, bpmB);
    ed.cv.setPointerCapture = () => {};
    setLoop(t, { beats: 8, start: 4 });
    ed.setTool('loop'); ed.set(A, B, t); ed.size(800, ed.cssH); ed.fit(); ed.draw();
    const y = ed.laneOf('a')[0] + 20, aOut = t.aOut, D = ed.timing.D, px = ed.timing.beat * ed.view.pps;
    const ev = (x, altKey) => { const r = ed.cv.getBoundingClientRect(); return { button: 0, type: 'pointerup', pointerId: 1, pointerType: 'mouse', clientX: r.left + x, clientY: r.top + y, altKey }; };
    const drag = (beat, by, alt = true) => { const x = ed.x(beat * ed.timing.beat); ed.down(ev(x, alt)); ed.move(ev(x + by * px, alt)); ed.up(ev(x + by * px, alt)); return { ...loopOf(t) }; };
    const l1 = drag(12, -3.8), l2 = drag(4, -2.1), l3 = drag(4, 5.2);                      // right side in, left side out, the window along
    const loop = buildTimeline([A, B], [t])[0].out.loop, still = t.aOut === aOut && ed.timing.D === D;
    ed.popUndo();
    const f1 = drag(8, 1.37, false), free = near(f1.beats, 7.37, 0.02) && near(f1.start, 2, 1e-6); ed.popUndo();      // no Alt: exactly where it is let go
    got.push({ name, l1, l2, l3, ok: free && same(l1, 4, 4) && same(l2, 6, 2) && same(l3, 6, 7) && loop?.beats === 6 && loop.start === 7 && still && same(loopOf(t), 6, 2) && !validateTransition(t).length });
  }
  // While playing, a planned loop is changed from the pass you hear.
  const v = buildTimeline([gridded(b), gridded(b)], [tr({ aOut: 60, bIn: 20, bars: 8, styles: { loop: 'l4' } })])[0], on = loopNow(v, 63), w = mixLoop(v, 63, { beats: 2, shift: 1 }).v, l = loopNow(w, 65);
  const live = on.planned && on.beats === 4 && l.beats === 2 && l.src === 1 && !l.planned && heardPos(w, 66.1) >= 60.5 && heardPos(w, 66.1) < 61.5 && loopNow(mixLoop(v, 63, { exit: true }).v, 70) === null;
  return { ok: got.every(g => g.ok) && live, detail: got.map(g => `${g.name}: ${[g.l1, g.l2, g.l3].map(q => `${q.beats} beats from ${q.start}`).join(' → ')}`).join('; ') + `; changed while playing: ${live}` };
});

await test('Loop on the next song: repeats exactly the part you set, then plays on from its end, at any tempo, pitch and with Beat sync', async () => {
  // B is a rising tone, so its pitch says which moment of the song is heard.
  const bB = makeBuf(60, t => 0.4 * Math.sin(2 * Math.PI * (300 * t + 5 * t * t))), silent = makeBuf(60, () => 0), bad = [], said = [];
  const heard = (x, t, up = 1) => { let c = 0, a = 0, b = 0; for (let i = Math.round(t * SR) + 1; i < (t + 0.12) * SR; i++) if (x[i - 1] < 0 && x[i] >= 0) { const q = i - x[i] / (x[i] - x[i - 1]); if (!c++) a = q; b = q; } return ((c - 1) * SR / (b - a) / up - 300) / 10; };
  for (const [name, o, bpmA, opts] of [['as it is', {}, 120, {}], ['slower', { rho: 0.9 }, 120, {}], ['matched to 126', {}, 126, {}], ['3 semitones up', { semis: 3 }, 120, {}], ['Beat sync', {}, 126, { sync: true }]]) {
    const A = gridded(silent, bpmA), B = Object.assign(gridded(bB, 120), o), t = tr({ aOut: 40, bIn: 10, bars: 2, styles: { volume: 'cutInFadeOut' } });
    setLoopB(t, { s: 12.313, len: 1.777, times: 3 });
    const vs = buildTimeline([A, B], [t], opts), v = vs[1], plain = buildTimeline([A, B], [{ ...t, loopB: undefined }], opts)[1], from = vs[0].out.start, turn = passes(v), joins = [...turn, v.Ts + v.D0, v.Ts + v.D0 + v.R, v.G?.t0 ?? -9], up = 2 ** ((o.semis || 0) / 12);
    const e = new Engine(); e.ensure(); e.getBuffer = async id => (id === B.id ? bB : silent);
    const ctx = new OfflineAudioContext(2, Math.ceil(14 * SR), SR), was = e.ctx; e.ctx = { createBuffer: (...a) => ctx.createBuffer(...a), sampleRate: SR };
    const buf = o.semis ? await e.pitchedBuffer(v) : bB; was.close?.();
    // How far what is heard is from where the song should be, clear of the jumps and of where the stretching changes. A stretched tone can only be
    // read so well, so the same song without a loop says how well.
    const errors = async w => {
      const x = (await renderOffline([w], new Map([[B.id, buf]]), { from, dur: 14, sampleRate: SR })).getChannelData(0), out = [];
      for (let q = 0.3; q < 13.5; q += 0.21) if (!joins.some(z => z - from > q - 0.08 && z - from < q + 0.2)) out.push(heard(x, q, up) - posAt(w, from + q + 0.06));
      return out;
    };
    const got = await errors(v), ref = await errors(plain), top = a => Math.max(...a.map(Math.abs)), avg = a => Math.abs(a.reduce((p, q) => p + q, 0) / a.length), worst = top(got), n = got.length;
    const later = v.end - plain.end, extra = 2 * 1.777 / (o.rho || 1);
    if (!(worst < Math.max(0.05, 1.5 * top(ref))) || !(avg(got) < 0.02) || n < 30) bad.push(`${name}: off by ${worst.toFixed(3)} s of song, ${avg(got).toFixed(3)} on average (${top(ref).toFixed(3)} without a loop)`);
    if (opts.sync || bpmA === 126 ? !(later > 3.3 && later < 3.7) : !near(later, extra, 0.01)) bad.push(`${name}: ends ${later.toFixed(3)} s later`);
    if (turn.length !== 4 || validateTransition(t).length) bad.push(`${name}: ${turn.length} turns`);
    said.push(`${name}: within ${(worst * 1000).toFixed(0)} ms (${(top(ref) * 1000).toFixed(0)} with no loop), ${(avg(got) * 1000).toFixed(1)} on average`);
  }
  return { ok: !bad.length, detail: bad.join('; ') || said.join(', ') };
});

await test('Loop on the next song: no click where it comes round, its stems loop alike, and the mix after it still leaves at its place', async () => {
  const f = 220.37, bB = sineBuf(60, f, 0.4), silent = makeBuf(60, () => 0), A = gridded(silent), B = gridded(bB), C = gridded(silent);
  const t = tr({ aOut: 40, bIn: 5, bars: 2, styles: { volume: 'cutInFadeOut', stems: 'vocalSwap' } }), t2 = tr({ aOut: 30, bIn: 0, bars: 2 });
  setLoopB(t, { s: 6.1, len: 0.613, times: null });
  const vs = buildTimeline([A, B, C], [t, t2]), v = vs[1], g = v.again, sEnd = v.in.start + v.in.dur, turn = passes(v);
  const covers = turn.at(-1) >= sEnd - 1e-6 && turn.at(-2) < sEnd;                       // until the mix ends: the pass it is in is finished
  const leaves = near(posAt(v, v.out.start), 30, 1e-6), later = near(v.out.start - buildTimeline([A, B, C], [{ ...t, loopB: null }, t2])[1].out.start, (g.n - 1) * 0.613, 1e-6);
  const e = new Engine(), regs = stemRegions(v, SR), parts = [];
  e.ctx = new OfflineAudioContext(2, 1, SR); e.ai.has = () => false;
  e.stems.covering = () => null; e.getBuffer = async () => bB;
  e.stems.get = async (c, id, b, s0, s1) => { s0 = Math.max(0, s0); s1 = Math.min(b.length, s1); parts.push([s0, s1]); return { s0, s1, bufs: Object.fromEntries(STEMS.map(k => { const y = c.createBuffer(2, s1 - s0, SR); for (let i = 0; i < 2; i++) { const x = b.getChannelData(i).slice(s0, s1); y.copyToChannel(k === 'vocals' ? x.fill(0) : x.map(q => q / 3), i); } return [k, y]; })) }; };
  const buf = await e.voiceBuffer(v), stems = await e.prepareStems(v, buf), run = st => renderOffline([v], new Map([[B.id, bB]]), { from: v.in.start, dur: 6, sampleRate: SR, stems: st && new Map([[v, st]]) });
  const x = (await run(null)).getChannelData(0), y = (await run(stems)).getChannelData(0), w = 2 * Math.PI * f / SR;
  let jump = 0, diff = 0;
  for (let i = Math.round(0.3 * SR); i < 5.8 * SR; i++) { jump = Math.max(jump, Math.abs(x[i + 1] - 2 * x[i] + x[i - 1])); diff = Math.max(diff, Math.abs(x[i] - y[i])); }
  const smooth = jump < 0.02, split = parts.length === 1 && (parts[0][1] - parts[0][0]) / SR < 4.5;   // only the part of the song it is made of
  return { ok: covers && leaves && later && smooth && diff < 0.02 && stems.length === regs.length && split, detail: `${g.n} passes; sharpest bend ${jump.toExponential(1)} (the tone's own ${(0.4 * w * w).toExponential(1)}); stems against the song ${diff.toExponential(1)}; ${JSON.stringify({ covers, leaves, later, split })}` };
});

await test('Loop windows on both songs: each drags freely on its own deck, never moves the other or the mix, and undoes', async () => {
  const host = document.getElementById('hidden'), b = noiseBuf(120, 0.1, 3), bad = [];
  host.innerHTML = '<div id="ed"><div class="overs"></div><div id="deck1"></div><div id="deck2"></div><div id="deck3"></div><div class="canvasWrap" style="width:1000px"><canvas id="edCanvas"></canvas><canvas id="edOverlay"></canvas></div></div>';
  for (const deck of [0, 1]) {
    const t = tr({ aOut: 60, bIn: 20, bars: 8 }), ed = new Editor(host.querySelector('#ed'), { onChange() {}, onTrackChange() {} }), A = gridded(b), B = gridded(b);
    ed.cv.setPointerCapture = () => {};
    setLoop(t, { beats: 5.3, start: 3.1 }); setLoopB(t, { s: 24, len: 3, times: 2 });
    ed.setTool('loop'); ed.set(A, B, t, { deck }); ed.size(1000, ed.cssH); ed.fit(); ed.draw();
    const drag = (side, at, by, altKey = false) => { const r = ed.cv.getBoundingClientRect(), y = r.top + ed.laneOf(side)[0] + 22, x = r.left + ed.x(at), ev = q => ({ button: 0, type: 'pointerup', pointerId: 1, pointerType: 'mouse', clientX: q, clientY: y, altKey }); ed.down(ev(x)); ed.move(ev(x + by * ed.view.pps)); ed.up(ev(x + by * ed.view.pps)); };
    const is = (what, l, s, len) => { if (!near(l.s, s, 0.02) || !near(l.len, len, 0.02)) bad.push(`deck ${deck + 1} ${what}: ${l.s.toFixed(3)} + ${l.len.toFixed(3)}`); }, a0 = JSON.stringify(loopOf(t));
    drag('b', 7, 1.234); is('right side', loopBOf(t), 24, 4.234);
    drag('b', 4, -0.777); is('left side', loopBOf(t), 23.223, 5.011);
    drag('b', 5, 2.345); is('whole window', loopBOf(t), 25.568, 5.011);
    ed.popUndo(); is('undo', loopBOf(t), 23.223, 5.011);
    drag('b', 5, 0.1, true); if (Math.abs(loopBOf(t).s * 2 % 1) > 1e-6) bad.push('Alt does not snap');
    drag('b', 5, -60); is('stops where the song comes in', loopBOf(t), 20, 5.011);
    if (JSON.stringify(loopOf(t)) !== a0) bad.push('the other loop moved');
    const b0 = JSON.stringify(loopBOf(t)); drag('a', 3.1 * 0.5 + 1, 0.4);
    if (!near(loopOf(t).start, 3.9, 0.05) || JSON.stringify(loopBOf(t)) !== b0) bad.push(`outgoing loop: ${JSON.stringify(loopOf(t))}`);
    if (t.aOut !== 60 || t.bIn !== 20 || t.bars !== 8 || validateTransition(t).length) bad.push('the mix moved');
  }
  const v = buildTimeline([gridded(b), gridded(b)], [(() => { const t = tr({ aOut: 60, bIn: 20, bars: 8 }); setLoopB(t, { s: 40, len: 2.5, times: 3 }); return t; })()])[1], q = passes(v), w = { ...v, again: null };
  if (!near(sameMoment(v, q[1] + 1, v), q[1] + 1, 1e-6) || !near(posAt(w, sameMoment(v, q[1] + 1, w)), 41, 1e-6)) bad.push('the playhead jumps');
  return { ok: !bad.length, detail: bad.join('; ') || 'on either deck: both sides, the whole window, undo, Alt and the limits' };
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

// How far x[a..b) is from the song itself, in dB below it, volume aside, at the best whole-sample shift near `at` seconds into the song.
function farFrom(x, song, a, b, at) {
  const i0 = Math.round(a * SR), n = Math.round((b - a) * SR), mid = Math.round(at * SR); let best = Infinity, shift = 0;
  const err = (s, m) => { let xy = 0, yy = 0, e = 0; for (let i = 0; i < m; i++) { const y = song[mid + s + i]; xy += x[i0 + i] * y; yy += y * y; } for (let i = 0; i < m; i++) e += (x[i0 + i] - xy / yy * song[mid + s + i]) ** 2; return e / yy; };
  for (let s = -40; s <= 40; s++) { const e = err(s, 2000); if (e < best) { best = e; shift = s; } }
  return 10 * Math.log10(err(shift, n) + 1e-16);
}
await test('Untouched audio: a loud or quiet song on its own plays exactly as it was added, from any point', async () => {
  const b = noiseBuf(30, 0.999, 21), far = [];
  for (const lufs of [-20, null]) for (const from of [0, 5.1234567]) {
    const T = { ...track(clickBuf(30, 120)), lufs }, r = await renderOffline(buildTimeline([T], []), new Map([[T.id, b]]), { from, dur: 8, sampleRate: SR, useLimiter: true });
    far.push(farFrom(r.getChannelData(0), b.getChannelData(0), 1, 7, from + 1 - 0.006));   // the limiter looks 6 ms ahead
  }
  return { ok: far.every(d => d < -90) && loudGain({ lufs: -20 }) === 1, detail: far.map(d => d.toFixed(0) + ' dB').join(', ') };
});

await test('Untouched audio: both songs of a mix are exact outside the transition, and the change is smooth', async () => {
  const a = noiseBuf(60, 0.3, 22), b = noiseBuf(60, 0.3, 23), A = track(clickBuf(60, 120)), B = track(clickBuf(60, 120));
  const { x, voices: [u, v] } = await render([A, B], [tr({ aOut: 20.0123, bIn: 4, styles: { eq: 'centerSwap' } })], [a, b], 0, 50), w = v.in, e = w.start + w.dur, p = v.in ? e + 0.2 : 0;
  const one = farFrom(x, a.getChannelData(0), 1, w.start - 0.1, posAt(u, 1)), two = farFrom(x, b.getChannelData(0), p, p + 5, posAt(v, p));
  const flat = rms(a.getChannelData(0), 1, 9), dips = [w.start - 0.03, e + 0.03].map(t => db(rms(x, t - 0.01, t + 0.01) / flat));
  return { ok: one < -90 && two < -90 && dips.every(d => Math.abs(d) < 1.5), detail: `before ${one.toFixed(0)} dB, after ${two.toFixed(0)} dB; level across the change ${dips.map(d => d.toFixed(2)).join(', ')} dB` };
});

await test('Limiter: two full-level songs together stay at full level', async () => {
  const ctx = new OfflineAudioContext(1, SR * 3, SR), o = sineBuf(3, 80, 1), n = noiseBuf(3, 1, 24);
  for (const q of [o, n]) { const s = ctx.createBufferSource(); s.buffer = q; s.connect(ctx.limit ||= (() => { const g = ctx.createGain(); g.connect(limiter(ctx)); return g; })()); s.start(); }
  const y = (await ctx.startRendering()).getChannelData(0); let pk = 0, over = 0; for (let i = 4410; i < y.length; i++) { const m = Math.abs(y[i]); pk = Math.max(pk, m); if (m > 1) over++; }
  return { ok: db(pk) < 0.7, detail: `peak ${db(pk).toFixed(2)} dBFS, ${(100 * over / y.length).toFixed(2)}% over` };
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

await test('Beat sync: finds the ratio that moves the outgoing song least', async () => {
  const T = bpm => ({ name: 'x', bpm, gridConfidence: 1 });
  const want = [[152, 102, 3, 2], [102, 104, 1, 1], [140, 70, 2, 1], [80, 160, 1, 2], [128, 96, 4, 3], [100, 150, 2, 3], [128, 174, 3, 4], [120, 126, 1, 1]];
  const bad = want.filter(([a, b, x, y]) => { const m = syncMatch(T(a), T(b)); return !m.ok || m.ratio.a !== x || m.ratio.b !== y || !near(a * m.rateA * y / x, b, 1e-9); });
  let worst = 0, miss = 0;
  for (let a = 60; a <= 180; a += 3) for (let b = 60; b <= 180; b += 3) { if (Math.max(a / b, b / a) > 2.3) continue; const m = syncMatch(T(a), T(b)); if (!m.ok) miss++; else worst = Math.max(worst, Math.abs(m.gap)); }
  const none = syncMatch(T(120), { ...T(120), gridConfidence: 0.2 }).ok;
  return { ok: !bad.length && !miss && worst <= 0.16 && !none, detail: `${want.length - bad.length}/${want.length} known pairs; ${miss} pairs from 60 to 180 BPM, up to 2.3 times apart, fail to lock; worst change ${(worst * 100).toFixed(1)}%; no grid, no sync` };
});

for (const [bpmA, bpmB, q, o] of [[152, 102, 2, {}], [120, 126, 1, {}], [130, 96, 3, { bars: null, seconds: 8 }], [104, 152, 3, {}], [152, 102, 2, { bIn: 5.03 }]]) {
  await test(`Beat sync: ${bpmA} into ${bpmB} BPM, only the outgoing song moves and the beats land together`, async () => {
    const bA = clickBuf(70, bpmA, [220, 330]), bB = clickBuf(60, bpmB, [262]), quiet = makeBuf(70, () => 0);
    const A = { ...track(bA, { name: 'A' }), bpm: bpmA, firstBeat: 0, gridConfidence: 1 }, B = { ...track(bB, { name: 'B' }), bpm: bpmB, firstBeat: 0, gridConfidence: 1 };
    const t = tr({ aOut: 96 * 60 / bpmA + (o.bars === null ? 0.11 : 0), bIn: 8 * 60 / bpmB, bars: 4, ...o, styles: { volume: 'overlap' } });
    const vs = buildTimeline([A, B], [t], { sync: true }), [a, b] = vs, w = b.Ts, D = b.in.dur;
    // each run gets its own song ids, as stretched audio is cached by id
    const one = async bufs => (await renderOffline(buildTimeline([A, B].map((T, i) => ({ ...T, id: T.id + (bufs[i] === quiet ? 'q' : '') })), [t], { sync: true }), new Map([[A.id + (bufs[0] === quiet ? 'q' : ''), bufs[0]], [B.id + (bufs[1] === quiet ? 'q' : ''), bufs[1]]]), { from: a.G.t0 - 4, dur: w - a.G.t0 + 4 + D, sampleRate: SR })).getChannelData(0);
    const xa = await one([bA, quiet]), xb = await one([quiet, bB]), at = w - a.G.t0 + 4;
    // overlap fades fast at both ends of the window, so look at the middle of it
    const oa = onsets(xa, at, at + D * 0.8, 0.08), ob = onsets(xb, at + D * 0.2, at + D * 0.8, 0.08);
    const gap = ob.map(p => Math.min(...oa.map(z => Math.abs(z - p)))), hits = gap.filter(g => g < 0.012).length;
    const before = onsets(xa, 0.05, 4), ivA = (before.at(-1) - before[0]) / (before.length - 1);
    const all = onsets(xa, 0.05, at), iv = all.slice(1).map((p, i) => p - all[i]), jump = Math.max(...iv.slice(1).map((d, i) => Math.abs(d - iv[i])));
    const cc = corr(chroma(xa, at + 0.2, at + D * 0.7), chroma(bA.getChannelData(0), 5, 15));
    const inv = [a.G.t0 - 1, a.G.t0 + a.G.R / 3, w - 0.01, w + 1].every(z => near(timeAtPos(a, posAt(a, z)), z, 1e-6));
    return {
      ok: Math.abs(hits - ob.length / q) < 1 && hits > 0 && near(ob.length, D * 0.6 * bpmB / 60, 1.5) && b.r0 === 1 && b.R === 0 && near(ivA, 60 / bpmA, 0.002) && jump < 0.035 && cc > 0.95 && inv,
      detail: `A ${bpmA} → ${(bpmA * a.G.r1).toFixed(1)} over ${a.G.R.toFixed(1)} s; ${hits} of ${ob.length} B beats land on an A beat (1 in ${q} expected), closest ${(Math.min(...gap) * 1000).toFixed(1)} ms; beat spacing never jumps over ${(jump * 1000).toFixed(0)} ms; chroma ${cc.toFixed(3)}`,
    };
  });
}

await test('Beat sync: a straight swap still leaves at the same moment, a stop & restart is untouched', async () => {
  const mk = (n, bpm) => ({ ...track(clickBuf(70, bpm), { name: n }), bpm, firstBeat: 0, gridConfidence: 1 });
  const A = mk('A', 152), B = mk('B', 132), h = 4 * 127 / 128;
  const sw = tr({ aOut: 80 * 60 / 152 - h, bIn: 32 * 60 / 132 - h, bars: null, seconds: 4, styles: { volume: 'swapEnd' } });
  const on = buildTimeline([A, B], [sw], { sync: true }), t = on[1].Ts + h;
  const leave = posAt(on[0], t) - 80 * 60 / 152, enter = posAt(on[1], t) - 32 * 60 / 132;
  const st = tr({ aOut: 20, bIn: 0, bars: null, seconds: 4, styles: { volume: 'stopRestart' } });
  const x = buildTimeline([A, B], [st], { sync: true }), y = buildTimeline([A, B], [st]);
  const off = buildTimeline([A, B], [{ ...sw, tempoMatch: false }], { sync: true }), plain = buildTimeline([A, B], [sw]);
  const same = (p, r) => p[1].Ts === r[1].Ts && p[1].end === r[1].end && !p[0].G;
  return { ok: near(leave, 0, 1e-6) && near(enter, 0, 1e-6) && !!on[0].G && same(x, y) && same(off, plain), detail: `hand-over off by ${(leave * 1000).toFixed(3)} / ${(enter * 1000).toFixed(3)} ms; stop & restart and Tempo match off play exactly as without Beat sync` };
});

await test('Beat sync: a loop in the mix keeps the new tempo and the key', async () => {
  const bA = clickBuf(70, 140, [220, 330]), A = { ...track(bA, { name: 'A' }), bpm: 140, firstBeat: 0, gridConfidence: 1 }, B = { ...track(makeBuf(60, () => 0), { name: 'B' }), bpm: 126, firstBeat: 0, gridConfidence: 1 };
  const t = tr({ aOut: 96 * 60 / 140, bIn: 0, bars: null, seconds: 8, styles: { volume: 'cutInFadeOut', loop: 'l2' } });
  const r = await renderSync([A, B], [t], [bA, makeBuf(60, () => 0)], 0, 7), on = onsets(r.x, 0.1, 4, 0.05), iv = (on.at(-1) - on[0]) / (on.length - 1);
  const cc = corr(chroma(r.x, 0.2, 4), chroma(bA.getChannelData(0), 5, 15));
  return { ok: !!r.voices[0].out.loop && near(iv, 60 / 126, 0.003) && cc > 0.95, detail: `looped beats at ${(60 / iv).toFixed(1)} BPM (expected 126), chroma ${cc.toFixed(3)}` };
});

await test('Beat sync: a short song eases in the room it has, and three songs in a row stay in order', async () => {
  const mk = (n, bpm) => ({ ...track(clickBuf(40, bpm), { name: n }), bpm, firstBeat: 0, gridConfidence: 1 });
  const L = [mk('A', 128), mk('B', 110), mk('C', 98)], ts = [tr({ aOut: 15, bIn: 0, bars: 4 }), tr({ aOut: 60 / 110 * 32, bIn: 0, bars: 4 })];
  const v = buildTimeline(L, ts, { sync: true });
  const ok = v[1].G.t0 >= v[1].Ts + v[1].D0 - 1e-9 && v[0].G.t0 >= 0 && near(rateAt(v[1], v[2].Ts), v[1].G.r1, 1e-9) && near(posAt(v[1], v[2].Ts), ts[1].aOut, 1e-6) && v[2].end > v[1].end;
  return { ok, detail: `B is free from ${(v[1].Ts + v[1].D0).toFixed(1)} s, starts easing at ${v[1].G.t0.toFixed(1)} s and is at C's tempo by ${v[2].Ts.toFixed(1)} s` };
});

await test('Beat sync: hears where the drums really land, and lines those up through a drifting song', async () => {
  // Both grids say 120 BPM from 0. A's drums start 30 ms late and drift to 45; B's are 20 ms early.
  const click = (t, on) => { const d = t - on; return d >= 0 && d < 0.02 ? 0.6 * Math.sin(2 * Math.PI * 2000 * d) * Math.exp(-d * 200) + 0.5 * Math.sin(2 * Math.PI * 70 * d) : 0; };
  const late = t => 0.03 + 0.015 * t / 90, song = off => makeBuf(90, t => { const k = Math.round((t - off(t)) / 0.5 - 0.02); return click(t, k * 0.5 + off(k * 0.5)); });
  const bA = song(late), bB = song(() => -0.02), silent = makeBuf(90, () => 0);
  const A = gridded(bA), B = gridded(bB);
  A.pulse = pulseOf(bA, 120, 0); B.pulse = pulseOf(bB, 120, 0);
  const err = [10, 45, 80].map(p => 1000 * ((pulseAt(A, p) - pulseAt(B, p)) - (late(p) + 0.02)));
  const t = tr({ aOut: 40, bIn: 8, bars: 8, styles: { volume: 'overlap' } }), gaps = {};
  for (const sync of [false, true]) {
    const run = async (x, y, n) => { const T = [{ ...A, id: 'pa' + n + sync }, { ...B, id: 'pb' + n + sync }], v = buildTimeline(T, [t], { sync }); return onsets((await renderOffline(v, new Map([[T[0].id, x], [T[1].id, y]]), { from: v[1].Ts, dur: 15, sampleRate: SR })).getChannelData(0), 2, 13, 0.05); };
    const a = await run(bA, silent, 1), b = await run(silent, bB, 2);
    gaps[sync] = Math.max(...b.map(p => Math.min(...a.map(q => Math.abs(q - p))))) * 1000;
  }
  const quiet = pulseOf(noiseBuf(40, 0.2, 4), 120, 0).ms, hand = pulseAt({ ...A, gridBy: 'hand' }, 40);
  return { ok: err.every(e => Math.abs(e) < 3) && gaps.true < 14 && gaps.false < 14 && quiet === null && hand === 0, detail: `offset heard within ${Math.max(...err.map(Math.abs)).toFixed(1)} ms; drums that were ~57 ms apart now land within ${gaps.true.toFixed(1)} ms (${gaps.false.toFixed(1)} with Beat sync off); noise gives none, and a grid set by hand is left alone` };
});

await test('Beat sync: says when the 1s are apart, and keeps a ratio and ease length you pick', async () => {
  const T = (n, bpm) => ({ id: n, name: n, bpm, firstBeat: 0, duration: 200, gridConfidence: 1 }), A = T('a', 120), B = T('b', 126);
  const at = (aOut, o = {}, b = B) => transitionTiming(A, b, tr({ aOut, bIn: 0, ...o }), 1, true).sync;
  const apart = [0, 1, 2, 3].map(k => at(20 + k * 0.5).ones), fixed = at(20 + 3 * 0.5 - at(20 + 3 * 0.5).ones * 0.5).ones;
  const C = T('c', 170), r = syncRatios(A, C).map(q => q.key), pick = at(20, { ratio: '2:3' }, C), ease = at(20, { ease: 8 }).beats, bad = at(20, { ratio: '2:1' }).ratio;
  return { ok: apart.join() === '0,1,2,-1' && fixed === 0 && r.includes('2:3') && pick.ratio.a === 2 && pick.ratio.b === 3 && ease === 8 && bad.a === 1 && bad.b === 1, detail: `one to three beats off reads ${apart.join(', ')}; lining up gives ${fixed}; 120 into 170 can lock at ${r.join(' or ')}; a ratio out of reach is ignored` };
});

await test('Deck 3: a clip plays on top, on the beat of the song under it, through a tempo change, with its stems off', async () => {
  const bA = clickBuf(80, 120, [220]), bB = clickBuf(60, 130), bC = clickBuf(60, 124), silent = makeBuf(80, () => 0);
  const mk = (b, bpm, id) => ({ ...track(b), id, bpm, firstBeat: 0, gridConfidence: 1 });
  const A = mk(bA, 120, 'd3a'), B = mk(bB, 130, 'd3b'), C = mk(bC, 124, 'd3c'), t = tr({ aOut: 48, bIn: 0, bars: 4 });
  const l = { id: 'x', t: 'd3c', host: 'd3a', at: 30, from: 8 * 60 / 124, beats: 48, gain: 1, fade: 0, track: C };
  const vs = buildTimeline([A, B], [t], { sync: true, layers: [l] }), v = vs[2], from = v.Ts;
  const hear = async (a, c, n) => { const T = [{ ...A, id: 'a' + n }, B], w = buildTimeline(T, [t], { sync: true, layers: [{ ...l, host: 'a' + n, track: { ...C, id: 'c' + n } }] }); return (await renderOffline(w, new Map([['a' + n, a], ['d3b', silent], ['c' + n, c]]), { from, dur: v.end - v.Ts, sampleRate: SR })).getChannelData(0); };
  const oa = onsets(await hear(bA, silent, 1), 0.2, 21, 0.05);
  const oc = onsets(await hear(silent, bC, 2), 0.2, 21, 0.05), gap = Math.max(...oc.map(p => Math.min(...oa.map(q => Math.abs(q - p)))));
  const far = buildTimeline([A, B], [t], { layers: [{ ...l, track: { ...C, bpm: 90 } }] }).length, gone = buildTimeline([B], [], { layers: [l] }).length;
  const off = buildTimeline([A, B], [t], { sync: true, layers: [{ ...l, stems: { drums: 0, bass: 0, vocals: 1, other: 0 } }] })[2];
  const noSync = buildTimeline([A, B], [t], { layers: [{ ...l, at: 44 }] });
  return { ok: vs.length === 3 && !!vs[0].G && oc.length > 30 && gap < 0.012 && near(posAt(v, timeAtPos(v, 12)), 12, 1e-6) && stemRegions(off, SR).length === 1 && far === 2 && gone === 1 && noSync[2].end <= noSync[0].end + 1e-9, detail: `${oc.length} beats while the song under it goes from 120 to 130 BPM, worst ${(gap * 1000).toFixed(1)} ms off; too far in tempo, or its song gone: left out` };
});

await test('Loop key: finds the shortest shift into the incoming key', async () => {
  const T = c => ({ key: c && { camelot: c } });
  const want = [['8B', '8B', 0], ['8A', '8B', 0], ['8B', '3B', 1], ['8B', '1B', -1], ['10A', '1B', -3], ['8B', '10B', 2], ['8B', '2B', 6], ['1A', '12A', 5]];
  const bad = want.filter(([a, b, n]) => keyShift(T(a), T(b)) !== n);
  return { ok: !bad.length && keyShift(T(null), T('8B')) === null, detail: bad.length ? JSON.stringify(bad.map(([a, b]) => [a, b, keyShift(T(a), T(b))])) : `${want.length} pairs, such as 8B → 3B up 1 (C to D flat), 10A → 1B down 3; unknown keys give none` };
});

for (const sync of [false, true]) {
  await test(`Loop key: the loop slides to the new key and keeps its beat${sync ? ', with Beat sync moving the tempo too' : ''}`, async () => {
    const bA = clickBuf(70, 120, [440]), quiet = makeBuf(60, () => 0), bpmB = sync ? 126 : 120;
    const mk = (b, o) => ({ ...track(b), firstBeat: 0, gridConfidence: 1, ...o });
    const A = mk(bA, { bpm: 120, key: { camelot: '8B' } }), B = mk(quiet, { bpm: bpmB, key: { camelot: '5B' } }); // 3 semitones up
    const go = async o => {
      const vs = buildTimeline([A, B], [tr({ aOut: 32, bIn: 0, bars: 8, ...o, styles: { volume: 'cutInFadeOut', loop: 'l4' } })], { sync });
      const r = await renderOffline(vs, new Map([[A.id, bA], [B.id, quiet]]), { from: vs[1].Ts, dur: vs[1].in.dur, sampleRate: SR });
      return { x: r.getChannelData(0), v: vs[0] };
    };
    const on = await go({ loopKey: true }), off = await go({}), D = on.v.out.dur, k = on.v.out.loopKey;
    const pitch = (x, a) => { let bf = 0, bv = -1; for (let f = 420; f <= 560; f += 0.5) { const p = goertzel(x, f, a, a + 0.35); if (p > bv) { bv = p; bf = f; } } return 12 * Math.log2(bf / 440); };
    const at = [0.03, 0.5 * k.reach, k.reach + 0.02, 0.85].map(u => pitch(on.x, u * D + 0.02)), flat = pitch(off.x, 0.6 * D);
    // clicks: the same count, each within 12 ms of where the plain loop puts it
    const oa = onsets(on.x, 0.05, D * 0.6, 0.06), ob = onsets(off.x, 0.05, D * 0.6, 0.06);
    const late = ob.map(p => Math.min(...oa.map(q => Math.abs(q - p))));
    return {
      ok: k.semis === 3 && !off.v.out.loopKey && Math.abs(at[0]) < 0.15 && at[1] > 0.8 && at[1] < 2.4 && near(at[2], 3, 0.12) && near(at[3], 3, 0.12) && Math.abs(flat) < 0.05 && oa.length === ob.length && Math.max(...late) < 0.012,
      detail: `shift over the mix: ${at.map(a => a.toFixed(2)).join(' → ')} semitones (target 3, there by ${(k.reach * 100).toFixed(0)}%); ${oa.length} of ${ob.length} beats kept, worst offset ${(Math.max(...late) * 1000).toFixed(1)} ms; off: ${flat.toFixed(2)}`,
    };
  });
}

await test('Curves: press the line to add a point, and it bends smoothly without passing its points', () => {
  const pts = [{ t: 0, v: 1, seg: 'smooth' }, { t: 0.3, v: 0.9, seg: 'smooth' }, { t: 0.6, v: 0.2, seg: 'smooth' }, { t: 1, v: 0 }], at = i => evalCurve(pts, i / 1000);
  let kink = 0, up = 0;
  for (let i = 1; i < 1000; i++) { kink = Math.max(kink, Math.abs(at(i + 1) - 2 * at(i) + at(i - 1))); up = Math.max(up, at(i) - at(i - 1)); }
  const host = document.createElement('div');
  host.innerHTML = `<div class="ed-title"><span></span></div><div class="stage"><div class="panels"><div class="dk d1" id="deck1"></div><div class="dk d2" id="deck2"></div><div class="dk d3" id="deck3"></div></div><div class="canvasWrap" style="width:800px"><canvas id="edCanvas"></canvas><canvas id="edOverlay"></canvas></div></div>`;
  document.body.appendChild(host);
  const ed = new Editor(host, { onChange() {}, onTrackChange() {} }), A = track(clickBuf(60, 120), 'A'), B = track(clickBuf(60, 120), 'B'), t = tr({ aOut: 30, bIn: 0, bars: 4, styles: { volume: 'smooth', effect: 'none', filter: 'none' } });
  ed.set(A, B, t); ed.cssW = 800; ed.fit();
  const r = ed.cv.getBoundingClientRect(), ev = (x, y) => ({ button: 0, pointerId: 1, pointerType: 'mouse', clientX: r.left + x, clientY: r.top + y, type: 'pointerup' });
  ed.cv.setPointerCapture = () => {};
  const drag = (side, u, v) => { const x = ed.x(u * ed.timing.D), y = ed.vY(side, evalCurve(ed.curves[ed.param][side], u)); ed.down(ev(x, y)); ed.move(ev(x, ed.vY(side, v))); ed.up(ev(x, ed.vY(side, v))); };
  drag('a', 0.5, 0.25); const vol = evalCurve(ed.curves.vol.a, 0.5), n = t.curves.vol.a.length;
  ed.setTool('filter'); drag('b', 0.5, 0.4); const lp = evalCurve(ed.curves.lp.b, 0.5);
  ed.setTool('effect'); drag('a', 0.5, 0.8); const fx = t.styles.effect;
  ed.popUndo(); const back = t.styles.effect; host.remove();
  return { ok: kink < 2e-4 && up <= 1e-9 && near(vol, 0.25, 0.01) && n === 3 && near(lp, 0.4, 0.01) && fx === 'echo' && back === 'none', detail: `sharpest turn ${kink.toExponential(1)}; volume pulled to ${vol.toFixed(2)}, low-pass to ${lp.toFixed(2)}, drawing the send turned on: ${fx}` };
});

await test('Loop pitch: any shift, sliding, stepping each time round or right away, from where the loop begins', async () => {
  const bA = clickBuf(70, 120, [440]), quiet = makeBuf(60, () => 0), mk = b => ({ ...track(b), bpm: 120, firstBeat: 0, gridConfidence: 1 });
  const A = mk(bA), B = mk(quiet), tone = (x, a) => { let bf = 0, bv = -1; for (let f = 200; f <= 900; f += 1) { const p = goertzel(x, f, a, a + 0.3); if (p > bv) { bv = p; bf = f; } } return 12 * Math.log2(bf / 440); };
  const go = async o => {
    const t = tr({ aOut: 32, bIn: 0, bars: 8, ...o, styles: { volume: 'cutInFadeOut' } }); setLoop(t, { beats: 4, start: 4 });
    const vs = buildTimeline([A, B], [t]), r = await renderOffline(vs, new Map([[A.id, bA], [B.id, quiet]]), { from: vs[1].Ts, dur: 12, sampleRate: SR });
    return { x: r.getChannelData(0), k: vs[0].out.loopKey, v: vs[0] };
  };
  const now = await go({ loopKey: -5, loopMove: 'now' }), step = await go({ loopKey: 4, loopMove: 'step' }), up = await go({ loopKey: 12, loopMove: 'now' }), slide = await go({ loopKey: 2 });
  const n = [1.6, 2.1, 8.1].map(a => tone(now.x, a)), s = [1.1, 2.1, ...step.k.at.map(u => u * 16 + 0.1)].map(a => tone(step.x, a)), u = tone(up.x, 4.1), sl = [1.6, slide.k.reach * 16 + 0.1].map(a => tone(slide.x, a));
  const whole = s.every(q => near(q, Math.round(q), 0.15)) && s.every((q, i) => !i || q >= s[i - 1] - 0.1) && step.k.at.every(q => near((q * 32) % 4, 0, 1e-6));
  // changed as it plays: on the next beat, and back again
  const v1 = pitchLoop(now.v, now.v.out.start + 5.2, 3), v2 = pitchLoop(v1, v1.out.start + 8.2, 0), at = q => loopSemis(v2.out.loopKey, q / 16);
  return { ok: near(n[0], 0, 0.1) && near(n[1], -5, 0.15) && near(n[2], -5, 0.15) && whole && near(s.at(-1), 4, 0.15) && near(u, 12, 0.15) && near(sl[0], 0, 0.1) && near(sl[1], 2, 0.15) && [at(1), at(5), at(6), at(9)].join() === '0,-5,3,0' && !pitchLoop(now.v, now.v.out.start + 0.5, 3) && unlooped(v2).out === now.v.out,
    detail: `right away ${n.map(q => q.toFixed(1)).join(' → ')}; steps ${s.map(q => q.toFixed(1)).join(' → ')}; slide ${sl.map(q => q.toFixed(1)).join(' → ')}; an octave up ${u.toFixed(2)}` };
});

await test('Loop pitch while it plays on its own: the right note, no click where it comes round, quick to make', async () => {
  const b = makeBuf(40, t => 0.3 * Math.sin(2 * Math.PI * 440 * t)), ctx = new OfflineAudioContext(2, 1, SR), got = [];
  for (const [beats, semis] of [[4, 3], [0.5, -4], [32, 7]]) {
    const t0 = performance.now(), lb = Engine.prototype.loopAudio.call({ ctx }, b, 4, beats * 0.5, 1, semis), ms = performance.now() - t0, z = lb.getChannelData(0), n = z.length;
    const twice = Float32Array.from({ length: 2 * n }, (_, i) => z[i % n]), f0 = 440 * 2 ** (semis / 12), jump = i => Math.abs(twice[i + 1] - 2 * twice[i] + twice[i - 1]);
    let seam = 0, rest = 0, sq = 0;
    for (let i = n - 300; i < n + 300; i++) seam = Math.max(seam, jump(i));
    for (let i = 2; i < n - 300; i++) rest = Math.max(rest, jump(i));
    for (const q of z) sq += q * q;
    got.push({ beats, ms, n: n === Math.round(beats * 0.5 * SR), p: goertzel(z, f0, 0, n / SR) > 5 * goertzel(z, 440, 0, n / SR), seam: seam / Math.max(rest, 1e-9), rms: Math.sqrt(sq / n) / (0.3 / Math.SQRT2) });
  }
  return { ok: got.every(g => g.n && g.p && g.seam < 1.6 && g.rms > 0.85 && g.ms < 3000), detail: got.map(g => `${g.beats} beats: seam ${g.seam.toFixed(2)} of the rest, level ${g.rms.toFixed(2)}, ${g.ms.toFixed(0)} ms`).join('; ') };
});

await test('Loop key: split drums keep their pitch, the other stems move, and nothing is lost', async () => {
  const bA = clickBuf(70, 120, [440]), A = { ...track(bA), bpm: 120, firstBeat: 0, gridConfidence: 1, key: { camelot: '8B' } }, B = { ...track(makeBuf(60, () => 0)), bpm: 120, firstBeat: 0, gridConfidence: 1, key: { camelot: '5B' } };
  const t = tr({ aOut: 32, bIn: 0, bars: 4, loopKey: true, styles: { volume: 'cutInFadeOut', loop: 'l4', stems: 'vocalSwap' } });
  const vs = buildTimeline([A, B], [t]), reg = stemRegions(vs[0], SR)[0];
  if (!reg) return { ok: false, detail: 'this stem style splits nothing' };
  const cut = (f, on) => { const b = new AudioBuffer({ length: reg.s1 - reg.s0, sampleRate: SR, numberOfChannels: 2 }); if (on) for (let c = 0; c < 2; c++) { const x = b.getChannelData(c); for (let i = 0; i < x.length; i++) x[i] = 0.1 * Math.sin(2 * Math.PI * f * (i + reg.s0) / SR); } return b; };
  const hear = async name => {
    const bufs = Object.fromEntries(STEMS.map(k => [k, cut(440, k === name)])), T2 = { ...A, id: A.id + name }, v = buildTimeline([T2, B], [t]);
    const r = await renderOffline([v[0]], new Map([[T2.id, bA]]), { from: v[1].Ts, dur: 6, sampleRate: SR, stems: new Map([[v[0], [{ ...reg, bufs }]]]) }), x = r.getChannelData(0);
    let bf = 0, bv = -1; const a = v[0].out.dur * (v[0].out.loopKey.reach + 0.02); for (let f = 420; f <= 560; f += 0.5) { const p = goertzel(x, f, a, a + 0.4); if (p > bv) { bv = p; bf = f; } }
    return { s: 12 * Math.log2(bf / 440), v: bv };
  };
  const d = await hear('drums'), o = await hear('other'), b = await hear('bass');
  return { ok: Math.abs(d.s) < 0.05 && near(o.s, 3, 0.12) && near(b.s, 3, 0.12) && o.v > d.v * 0.7, detail: `drums ${d.s.toFixed(2)}, bass ${b.s.toFixed(2)}, other ${o.s.toFixed(2)} semitones; level after the shift ${(10 * Math.log10(o.v / d.v)).toFixed(1)} dB against the drums` };
});

await test('Curves: equal-power shape, presets resolve, validation rejects bad input', async () => {
  const t = tr();
  const c = resolveCurves(t);
  const a = evalCurve(c.vol.a, 0.5), b = evalCurve(c.vol.b, 0.5), q = evalCurve(c.vol.a, 0.25);
  const good = validateTransition(t).length === 0;
  const badBars = [0, -2, NaN].every(bars => validateTransition({ ...t, bars }).length > 0) && validateTransition({ ...t, bars: 3.37 }).length === 0;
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

await test('Two songs next to each other: a cut on the beat, with no fade and no effect on either', async () => {
  const A = track(clickBuf(150, 124)), B = track(clickBuf(150, 126)), far = track(clickBuf(150, 90)), bad = [], said = [];
  for (const [b, sync] of [[B, false], [B, true], [far, false], [far, true]]) {
    const t = plainJoin(A, b, sync), at = `${Math.round(b.bpm)}${sync ? ' sync' : ''}`, c = resolveCurves(t), tm = transitionTiming(A, b, t, undefined, sync);
    const errs = validateTransition(t); if (errs.length) bad.push(`${at}: ${errs}`);
    // the only thing that moves is who is on: each volume is 0 or 1 except for a click-free sixteenth of a beat
    for (const [k, p] of Object.entries(PARAMS)) for (const s of ['a', 'b']) for (let i = 0; i <= 100; i++) {
      const v = evalCurve(c[k][s], i / 100);
      if (k === 'vol' ? i < 99 && v !== (s === 'a' ? 1 : 0) : v !== p.neutral) { bad.push(`${at}: ${k}.${s} moves`); break; }
    }
    for (const g of ['eq', 'filter', 'effect', 'loop', 'stems']) if (t.styles[g] !== 'none') bad.push(`${at}: ${g}`);
    const lands = (t.bIn + tm.D * tm.r - b.firstBeat) / (240 / b.bpm);
    if (Math.abs(lands - Math.round(lands)) > 1e-6) bad.push(`${at}: lands off the bar, ${lands}`);
    if (t.aOut + tm.D * (tm.sync ? tm.sync.rateA : 1) > A.duration + 1e-6) bad.push(`${at}: runs past the end`);
    said.push(`${at}: ${tm.matched ? 'on the beat' : 'not matched'}`);
  }
  return { ok: !bad.length, detail: bad.join('; ') || said.join(', ') };
});

// ---------- the parts of a song ----------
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

await test('Song parts: finds intro, drops, breakdown and outro, and flags them', async () => {
  const S = structure(clubSong('x'));
  const labels = S.map(s => `${s.label}@${s.start}`).join(' ');
  const ok = S[0].label === 'intro' && S[S.length - 1].label === 'outro' && S.filter(s => s.label === 'drop').length === 2 && S.some(s => s.label === 'break' && s.start === 48);
  const flags = cuePoints(clubSong('x')).map(c => `${c.label}@${c.bar}`).join(' ');
  return { ok: ok && flags.startsWith('Intro@0 Drop@16') && flags.endsWith('Outro@96'), detail: `${labels}; flags ${flags}` };
});

await test('Song parts: phrases start after a pickup, and so do the flags', async () => {
  const A = song('a', 124, '8A', [[2, 0.3, 0.1, 0.28, 0.62], INTRO, DROP, BREAK, DROP, OUTRO]), po = phraseOffset(A), bars = cuePoints(A).slice(1).map(c => c.bar);
  return { ok: po === 2 && bars.length > 2 && bars.every(b => b % 4 === 2), detail: `phrases start on bar ${po}; flags on bars ${bars.join(', ')}` };
});

await test('A plain cut skips trailing silence and an empty lead-in', async () => {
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
  const au = plainJoin(A2, B2);
  const ends = x => (x.aOut - A2.firstBeat) / barA + x.bars, starts = x => (x.bIn - B2.firstBeat) / barB + x.bars;
  const ok = Math.abs(ends(au) - lastA) < 1e-6 && Math.abs(starts(au) - 4) < 1e-6;
  return { ok, detail: `A out by bar ${ends(au).toFixed(0)}, B in at ${starts(au).toFixed(0)} (music ends at bar ${lastA}, B's starts at 4)` };
});


await test('Stop and restart, rendered: A rings out into near-silence, then B starts on its first beat', async () => {
  // A: loud 440 Hz at 120 BPM. B: 900 Hz pulses from its very first sample, at 90 BPM.
  const P = 60 / 90, bA = sineBuf(60, 440, 0.4), bB = makeBuf(60, t => (t % P < 0.25 ? 0.4 * Math.sin(2 * Math.PI * 900 * t) : 0));
  const A = gridded(bA), B = gridded(bB, 90);
  const [t] = [{ v: 2, auto: false, bars: null, seconds: 4, aOut: 20, bIn: -4 * (1 - 1 / 128), tempoMatch: true, styles: { ...PRESETS.find(p => p.key === 'restart').styles, loop: 'none' }, curves: {} }];
  const { x, voices } = await render([A, B], [t], [bA, bB], 19, 9);
  const L = (a, b) => db(rms(x, a - 19, b - 19)), on = [];
  for (let i = Math.round(4.5 * SR); i < 8.5 * SR; i++) if (Math.abs(x[i]) > 0.15 && (!on.length || i / SR - on[on.length - 1] > 0.5)) on.push(i / SR);
  const ring = L(22.1, 22.6), before = L(20.2, 21.8), quiet = L(23.2, 23.9), after = L(24.0, 24.2);
  const steady = on.slice(1).every((v, i) => near(v - on[i], P, 0.01));
  const ok = validateTransition(t).length === 0 && near(on[0] + 19, 24 - 4 / 128, 0.02) && steady && before - ring > 3 && before - quiet > 25 && after - quiet > 25 && near(voices[1].Ts, 24 - 4 / 128, 1e-6) && voices[1].p0 === 0;
  return { ok, detail: `A ${before.toFixed(1)} dB, gap ${ring.toFixed(1)} → ${quiet.toFixed(1)} dB, B ${after.toFixed(1)} dB; B's first beat at ${(on[0] + 19).toFixed(3)} s (window ends 24.000), then every ${(on[1] - on[0]).toFixed(3)} s` };
});

await test('Swap and pick-up, rendered: no gap, and the pick-up holds the bass back for a bar', async () => {
  // A: 440 Hz. B: a 60 Hz bass and a 900 Hz tone from its first sample, at 120 BPM (a bar is 2 s).
  const bA = sineBuf(60, 440, 0.4), bB = makeBuf(60, t => 0.3 * Math.sin(2 * Math.PI * 60 * t) + 0.2 * Math.sin(2 * Math.PI * 900 * t));
  const A = gridded(bA), B = gridded(bB, 90), st = k => ({ ...PRESETS.find(p => p.key === k).styles, loop: 'none' });
  const amp = (x, f, a, b) => { let s = 0, c = 0; const i0 = Math.round(a * SR), i1 = Math.round(b * SR); for (let i = i0; i < i1; i++) { s += x[i] * Math.sin(2 * Math.PI * f * i / SR); c += x[i] * Math.cos(2 * Math.PI * f * i / SR); } return 2 * Math.hypot(s, c) / (i1 - i0); };
  const base = { v: 2, auto: false, bars: null, seconds: 4, aOut: 20, tempoMatch: true, curves: {} };
  const sw = { ...base, bIn: -4 * (1 - 1 / 128), styles: st('swap') }, pu = { ...base, bIn: 0, styles: st('pickup') };
  const w = (await render([A, B], [sw], [bA, bB], 19, 9)).x, p = (await render([A, B], [pu], [bA, bB], 19, 9)).x;
  let dip = 1e9; for (let t = 4.7; t < 5.3; t += 0.02) dip = Math.min(dip, rms(w, t, t + 0.04));
  const held = amp(p, 60, 3.2, 4.7), land = amp(p, 60, 5.1, 6.6), early = amp(p, 900, 3.2, 4.7), aGone = amp(p, 440, 3.2, 4.7), aFull = amp(w, 440, 3.2, 4.7);
  const ok = dip > 0.1 && held < 0.05 * land && land > 0.25 && early > 0.15 && aGone < 0.01 && aFull > 0.35 && validateTransition(sw).length === 0 && validateTransition(pu).length === 0;
  return { ok, detail: `swap: level never under ${db(dip).toFixed(1)} dB; pick-up: B's tone ${early.toFixed(2)} at once, its bass ${held.toFixed(3)} held back, then ${land.toFixed(2)}` };
});

await test('Bass swap stems: one bassline at a time, swapped on the middle downbeat, highs untouched', async () => {
  const tr = { v: 2, auto: false, aOut: 10, bIn: 0, bars: 4, tempoMatch: true, styles: { volume: 'linear', eq: 'none', filter: 'none', effect: 'none', stems: 'bassSwap', loop: 'none' }, curves: {} };
  const c = resolveCurves(tr);
  const at = (k, side, t) => evalCurve(c[k][side], t);
  const ok = validateTransition(tr).length === 0 && at('sBass', 'a', 0.45) === 1 && at('sBass', 'a', 0.55) === 0 && at('sBass', 'b', 0.45) === 0 && at('sBass', 'b', 0.55) === 1
    && ['sDrums', 'sVox', 'sOther'].every(k => at(k, 'a', 0.7) === 1 && at(k, 'b', 0.3) === 1);
  return { ok, detail: `A bass ${at('sBass', 'a', 0.45)}→${at('sBass', 'a', 0.55)}, B bass ${at('sBass', 'b', 0.45)}→${at('sBass', 'b', 0.55)} across the middle; other stems at full` };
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

await test('Stems: a stem off on a deck is gone from the whole song, alone and in the mix, and the rest is untouched', async () => {
  const mk = f => makeBuf(24, f), full = t => SRC.kick(t) + SRC.bass(t) + SRC.vox(t), bA = mk(full), bB = mk(t => SRC.pad(t)), svc = new StemService();
  const T = (id, stems) => ({ id, name: id, bpm: 120, firstBeat: 0, duration: 24, gridConfidence: 1, lufs: null, stems });
  const without = async off => { const [L, R] = await svc.without('x', bA, off), b = new AudioBuffer({ length: bA.length, sampleRate: SR, numberOfChannels: 2 }); b.copyToChannel(L, 0); b.copyToChannel(R, 1); return b; };
  const noBass = await without(['bass']), all = await without([]), none = await without([...STEMS]), peak = b => b.getChannelData(0).reduce((m, x) => Math.max(m, Math.abs(x)), 0);
  let sum = 0; for (let i = 0; i < bA.length; i++) sum = Math.max(sum, Math.abs(all.getChannelData(0)[i] - bA.getChannelData(0)[i]));
  // In the window, a stem style brings A's stems in as separate parts: the one that is off stays off there too.
  const t = tr({ aOut: 14, bIn: 0, bars: 4, styles: { stems: 'drumsOut' } }), A = T('mute', { bass: 0 }), B = T('pad'), out = [];
  for (const [a, buf] of [[T('all'), bA], [A, noBass]]) {
    const voices = buildTimeline([a, B], [t]), whole = new Map([[a.id, bA], ['pad', bB]]), map = new Map([[a.id, buf], ['pad', bB]]);
    out.push((await renderOffline(voices, map, { from: 4, dur: 14, sampleRate: SR, stems: stemsMap(voices, whole) })).getChannelData(0));
  }
  const drop = (f, a, b) => 10 * Math.log10(goertzel(out[0], f, a, b) / goertzel(out[1], f, a, b)), alone = drop(55, 1, 9), mix = drop(55, 10.2, 11.8), vox = drop(330, 1, 9);
  return { ok: sum < 1e-5 && peak(none) === 0 && alone > 12 && mix > 12 && Math.abs(vox) < 1, detail: `bass off: 55 Hz down ${alone.toFixed(0)} dB alone, ${mix.toFixed(0)} dB in the mix; voice changes ${vox.toFixed(2)} dB; all on is the song itself (error ${sum.toExponential(1)}), all off is silence` };
});

await test('Stem buttons: each deck switches its own song\'s stems and shows which are off', async () => {
  const host = document.getElementById('hidden');
  host.innerHTML = '<div id="ed"><div class="overs"></div><div id="deck1"></div><div id="deck2"></div><div id="deck3"></div><div class="canvasWrap" style="width:800px"><canvas id="edCanvas"></canvas><canvas id="edOverlay"></canvas></div></div>';
  const b = noiseBuf(60, 0.1, 3), A = gridded(b, 120), B = gridded(b, 120);
  const ed = new Editor(host.querySelector('#ed'), { onChange() {}, onTrackChange() {}, onStem: (T, k) => { T.stems = { ...T.stems, [k]: T.stems?.[k] === 0 ? 1 : 0 }; } });
  ed.set(A, B, tr({ aOut: 30, bIn: 0, bars: 4 }));
  const btn = (n, k) => host.querySelector(`#deck${n} [data-stem="${k}"]`), lit = n => [...host.querySelectorAll(`#deck${n} [data-stem]`)].map(x => (x.classList.contains('on') ? 1 : 0)).join('');
  const before = lit(1) + lit(2);
  btn(1, 'vocals').click(); btn(2, 'drums').click(); const off = lit(1) + lit(2), v = buildTimeline([A, B], [ed.tr]);
  btn(1, 'vocals').click(); const back = lit(1) + lit(2);
  return { ok: before === '11111111' && off === '11010111' && back === '11110111' && v[0].stems.vocals === 0 && v[1].stems.drums === 0, detail: `${before} → ${off} → ${back}` };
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

await test('Voice model: the way to its spectrum and back loses nothing, in one piece or several, and its mask is obeyed', async () => {
  const { voiceOf, PIECE } = await import('../js/vocalsep.js'), out = [];
  let ok = true;
  for (const n of [44100 * 3, PIECE + 44100 * 9]) {
    const L = Float32Array.from({ length: n }, (_, i) => 0.4 * Math.sin(i * 0.05) + 0.3 * (Math.random() - 0.5)), R = Float32Array.from({ length: n }, (_, i) => 0.3 * Math.sin(i * 0.31) + 0.2 * (Math.random() - 0.5));
    let pieces = 0;
    const same = await voiceOf(L, R, async S => { pieces++; const M = new Float32Array(S.length); for (let i = 0; i < M.length; i += 2) M[i] = 1; return M; });
    // a mask of i on the left (a quarter turn) and nothing on the right
    const turn = await voiceOf(L, R, async S => { const M = new Float32Array(S.length); for (let k = 0; k < 2050; k += 2) for (let f = 0; f < 1100; f++) M[2 * (k * 1100 + f) + 1] = 1; return M; });
    let e = 0, right = 0, tone = 0;
    for (let i = 0; i < n; i++) { e = Math.max(e, Math.abs(same.L[i] - L[i]), Math.abs(same.R[i] - R[i])); right = Math.max(right, Math.abs(turn.R[i])); }
    for (let i = 22050; i < 66150; i++) tone += turn.L[i] * Math.cos(i * 0.05) / 22050;
    ok &&= e < 1e-5 && right < 1e-5 && Math.abs(tone - 0.4) < 0.02;
    out.push(`${(n / 44100).toFixed(1)} s in ${pieces} piece${pieces > 1 ? 's' : ''}: off by ${e.toExponential(1)}`);
  }
  return { ok, detail: out.join('; ') };
});
await test('AI stems: songs split the older way are split again once, after songs with none, and play meanwhile', async () => {
  const go = async voice => {
    const ai = new AiStems(), order = [], T = id => ({ id, name: id });
    ai.enabled = true; ai.voice = voice; ai.model = { state: 'ready', backend: 'webgpu' };
    ai.done.add('old'); ai.old.add('old'); ai.done.add('new');
    ai.store = async () => {};
    let meanwhile = true;
    ai.worker = { terminate() {}, postMessage: m => { order.push(m.id); if (m.id === 'old') meanwhile &&= ai.has('old'); setTimeout(() => { const j = ai.jobs.get(m.id); ai.jobs.delete(m.id); j.resolve({ stems: {}, v: voice ? 2 : 1 }); }, 5); } };
    const b = new AudioBuffer({ length: 100, numberOfChannels: 2, sampleRate: 44100 }), all = ['old', 'new', 'none', 'none2'].map(T);
    ai.want(all, async () => b);
    await new Promise(r => setTimeout(r, 400));
    ai.want(all, async () => b);
    await new Promise(r => setTimeout(r, 150));
    return { order: order.join(), meanwhile };
  };
  const a = await go(true), b = await go(false);
  return { ok: a.order === 'none,none2,old' && a.meanwhile && b.order === 'none,none2', detail: `with the voice model: ${a.order}; without: ${b.order}` };
});

await test('Memory: the AI models shut down after the last song, a song deleted mid-split is dropped, and only what is open stays', async () => {
  const ai = new AiStems(), seen = [], b = new AudioBuffer({ length: 100, numberOfChannels: 2, sampleRate: 44100 });
  let running = true, stored = [], erased = [];
  ai.enabled = true; ai.model = { state: 'ready', backend: 'webgpu' };
  ai.store = async id => { stored.push(id); }; ai.erase = async id => { erased.push(id); };
  ai.on(w => { if (w === 'rest') seen.push(w); });
  const worker = () => ({ terminate() { running = false; }, postMessage: m => { if (m.id !== 'gone') setTimeout(() => { const j = ai.jobs.get(m.id); ai.jobs.delete(m.id); j.resolve({ stems: {}, v: 2 }); }, 5); } });
  ai.worker = worker();
  ai.want([{ id: 'x' }, { id: 'y' }], async () => b);
  await new Promise(r => setTimeout(r, 600));
  const during = running && ai.done.size === 2;
  await new Promise(r => setTimeout(r, 3000));
  const after = !running && !ai.worker && ai.model.state === 'idle' && ai.mem.size === 0 && seen.length === 1;
  ai.model.state = 'ready'; ai.worker = worker();
  ai.want([{ id: 'gone' }], async () => b);
  await new Promise(r => setTimeout(r, 50));
  await ai.forget('gone');
  await new Promise(r => setTimeout(r, 50));
  const dropped = !ai.current && !ai.done.has('gone') && !stored.includes('gone') && erased.includes('gone');
  // split regions are kept up to a size, and free() keeps the songs it is told to
  const e = new Engine(), sr = 44100, song = new AudioBuffer({ length: sr * 60, numberOfChannels: 2, sampleRate: sr }), zero = n => ({ L: new Float32Array(n), R: new Float32Array(n) });
  e.ensure();
  e.ai.done.add('a'); e.ai.region = async (id, s0, s1) => ({ drums: zero(s1 - s0), bass: zero(s1 - s0), vocals: zero(s1 - s0) });
  for (let i = 0; i < 8; i++) await e.stems.get(e.ctx, 'a', song, i, sr * 50);
  const regions = e.stems.cache.size;
  for (const id of ['a', 'b', 'c']) e.cacheBuffer(id, song);
  e.free(['b']);
  const kept = [...e.cache.keys()].join() + '/' + e.stems.cache.size;
  e.ctx.close();
  return { ok: during && after && dropped && regions >= 2 && regions <= 3 && kept === 'b/0', detail: `models off after: ${after}; deleted song dropped: ${dropped}; ${regions} of 8 long regions kept; left after freeing: ${kept}` };
});

await test('Memory: copies at another tempo go when the window moves, when a song is over and on clean-up, and sound the same made again', async () => {
  const { Engine, copiesHeld } = await import('../js/engine.js');
  const sr = 44100, dur = 40, e = new Engine(), song = f => { const b = new AudioBuffer({ length: sr * dur, numberOfChannels: 2, sampleRate: sr }); for (let c = 0; c < 2; c++) { const x = b.getChannelData(c); for (let i = 0; i < x.length; i++) x[i] = 0.2 * Math.sin(2 * Math.PI * f * i / sr); } return b; };
  const bufs = { ma: song(220), mb: song(330) }, T = id => ({ id, name: id, bpm: 120, firstBeat: 0, gridConfidence: 1, duration: dur, playBpm: 126, tempo: 126, key: { camelot: '8A' } });
  e.ensure(); e.setMaster(0); e.master.gain.value = 0;
  for (const id of ['ma', 'mb']) { e.cacheBuffer(id, bufs[id]); e.ai.done.add(id); }
  e.ai.region = async (id, s0, s1) => Object.fromEntries(['drums', 'bass', 'vocals'].map(k => [k, { L: new Float32Array(s1 - s0), R: new Float32Array(s1 - s0) }]));
  const flat = v => ({ t: 0, v }), swap = { a: [flat(1), { t: 1, v: 0 }], b: [flat(0), { t: 1, v: 1 }] };
  const plan = aOut => { const vs = buildTimeline([T('ma'), T('mb')], [{ v: 2, pv: 2, auto: false, aOut, bIn: 2, bars: 4, tempoMatch: true, styles: { volume: 'overlap', eq: 'none', filter: 'none', effect: 'none', loop: 'none', stems: 'none' }, curves: { sDrums: swap } }]); for (const v of vs) v.rho = 1.05; return vs; };
  const settle = async () => { for (let i = 0; i < 100 && (!e.session?.started.size || e.session.loading.size); i++) await new Promise(r => setTimeout(r, 30)); await new Promise(r => setTimeout(r, 50)); };
  e.free(['ma', 'mb']);
  const held = [];
  for (const aOut of [10, 11, 12, 13, 14]) { await e.play(plan(aOut), { from: 5 }); await settle(); held.push(copiesHeld().bytes / 1e6); }
  const steady = Math.max(...held) < held[0] * 1.3 && held[0] > 1;
  const id0 = e.session.voices[0].track.id; e.session.voices.forEach(v => { if (v.track.id === id0) v.end = 0; }); const both = copiesHeld().n; e.tidy(e.session); const one = copiesHeld().n;
  e.stop(); e.free(['ma', 'mb']); const left = copiesHeld().n;
  const vs = plan(12), hear = async () => (await renderOffline(vs, new Map([['ma', bufs.ma], ['mb', bufs.mb]]), { from: 8, dur: 10, sampleRate: sr })).getChannelData(0), x = await hear(); e.free(); const y = await hear();
  let diff = 0; for (let i = 0; i < x.length; i++) diff = Math.max(diff, Math.abs(x[i] - y[i]));
  e.free(); e.ctx.close();
  return { ok: steady && one > 0 && one < both && left === 0 && diff < 1e-6, detail: `after each of five windows: ${held.map(h => h.toFixed(0)).join(', ')} MB; ${both} copies, ${one} once the first song is over, ${left} after clean-up; made again, off by ${diff.toExponential(0)}` };
});

// A stand-in for the ideas server. (Its matching is tested in the recommender: ideas-server/test.py.)
async function withServer(answer, fn) {
  const real = window.fetch, asked = [];
  window.fetch = async (url, opt = {}) => {
    if (!String(url).startsWith('test:')) return real(url, opt);
    const q = new URLSearchParams(String(url).split('?')[1]), body = typeof opt.body === 'string' ? JSON.parse(opt.body) : opt.body;
    asked.push({ what: q.get('do') || 'hello', q, body });
    const r = answer(q.get('do') || 'hello', body);
    if (r === 'down') throw new TypeError('Failed to fetch');
    return new Response(JSON.stringify(r), { status: r.status || 200 });
  };
  try { return await fn(asked); } finally { window.fetch = real; }
}
await test('Ideas: asks the server about each song once, sends no audio, and gives back your own songs', async () => {
  const { Catalogue } = await import('../js/catalogue.js');
  const T = (id, name, ear) => ({ id, name, bpm: 124, gridConfidence: 1, key: { camelot: '8A' }, ear });
  const A = T('a', 'Ada - Night Drive'), B = T('b', 'my recording', { id: 'e1', x: new Float32Array([1, 0.5]) }), C = T('c', 'unknown');
  return withServer((what, m) => (what === 'hello' ? { id: 'c1', ear: 'e1', songs: 9 }
    : what === 'know' ? { songs: m.songs.map(s => (s.name === 'unknown' ? null : { heard: !!s.heard, energy: 1 })), sound: m.pairs && [[1, 0.4], [0.4, 1]] }
    : { known: true, heard: false, list: [{ title: 'my recording', own: 1 }, { title: 'Far Off', own: null }] }), async asked => {
    const c = new Catalogue('test:'), early = c.unheard(C);
    await c.connect();
    const news = await c.learn([A, B, C, A]), again = await c.learn([A, B, C]);
    const sound = (await c.sounds([A, B]))(A, B), r = await c.ideas(A, { skip: [A], library: [A, B, C] });
    const sent = asked.find(x => x.what === 'know').body.songs;
    const back = [...new Float32Array(Uint8Array.from(atob(sent[1].heard), x => x.charCodeAt(0)).buffer)];
    return {
      ok: !early && news && !again && asked.length === 4 && sent.length === 3 && !sent[0].heard && back.join() === '1,0.5' && c.entry(A).energy === 1 && c.entry(B).heard
        && c.unheard(C) && !c.unheard(A) && !c.unheard(B) && sound === 0.4 && r.list[0].own === B && r.list[1].own === null && asked[3].body.after === 0,
      detail: asked.map(x => x.what).join(', '),
    };
  });
});

await test('Ideas: a server that is down or updated is noticed, and Seam carries on', async () => {
  const { Catalogue, serverUrl } = await import('../js/catalogue.js');
  let id = 'c1', down = false;
  return withServer(what => (down ? 'down' : what === 'hello' ? { id, ear: 'e' + id } : { songs: [{ heard: false, energy: 0 }] }), async () => {
    const c = new Catalogue('test:'), A = { id: 'a', name: 'x', bpm: 120 };
    await c.connect(); await c.learn([A]);
    const knew = !!c.entry(A);
    down = true;
    let failed = false;
    try { await c.ideas(A); } catch (e) { failed = !c.up; }
    down = false; id = 'c2';
    await c.connect();
    return { ok: knew && failed && c.up && !c.entry(A) && c.ear === 'ec2' && serverUrl('localhost').startsWith('http://127.0.0.1'), detail: `down noticed: ${failed}; asks again after an update: ${!c.entry(A)}` };
  });
});

await test('Ear: resampling keeps a tone and drops what is too high; the sound is measured in its worker', async () => {
  const { resample, Listener } = await import('../js/ear.js');
  const tone = (f, sr, s = 1) => Float32Array.from({ length: sr * s }, (_, i) => 0.5 * Math.sin(2 * Math.PI * f * i / sr));
  const y = resample(tone(1000, 44100), 44100, 24000), z = resample(tone(15000, 44100), 44100, 24000);
  let err = 0, alias = 0;
  for (let i = 200; i < 23000; i++) { err = Math.max(err, Math.abs(y[i] - 0.5 * Math.sin(2 * Math.PI * 1000 * i / 24000))); alias = Math.max(alias, Math.abs(z[i])); }
  const sr = 44100, buf = new AudioBuffer({ length: sr * 12, numberOfChannels: 2, sampleRate: sr });
  for (const c of [0, 1]) buf.copyToChannel(tone(1000, sr, 12), c);
  const l = new Listener(), t = performance.now(), { m, major } = await l.listen(buf), ms = performance.now() - t;
  l.stop();
  const at = Array.from({ length: 64 }, (_, b) => m[b * 248 + 100]), top = at.indexOf(Math.max(...at));
  const mel = f => 2595 * Math.log10(1 + f / 700), want = Math.round((mel(1000) - mel(30)) / (mel(11000) - mel(30)) * 65) - 1;
  return { ok: err < 1e-3 && alias < 1e-3 && m.length === 2 * 64 * 248 && Math.abs(top - want) <= 1 && Number.isFinite(major), detail: `tone error ${err.toExponential(1)}, alias ${alias.toExponential(1)}; 1 kHz lands in band ${top} (${want}); ${Math.round(ms)} ms` };
});

// ---------- tempo while playing ----------
await test('Tempo slider while playing: the live stretch matches the finished one, and follows a moving speed', () => {
  const src = makeBuf(12, t => 0.3 * Math.sin(2 * Math.PI * 220 * t) + 0.5 * Math.exp(-((t % 0.5) * 60)) * Math.sin(2 * Math.PI * 70 * t)), ch = [src.getChannelData(0), src.getChannelData(1)];
  const n = 3528, full = wsola(ch, SR, 1.5, () => 1.1, 4), a = new StretchStream(ch, SR, 1.5, 1.1);
  let diff = 0;
  for (let k = 0; k < 40; k++) { const y = a.next(n, 1.1, 176)[0]; for (let i = 0; i < y.length; i++) diff = Math.max(diff, Math.abs(y[i] - full[0][k * n + i])); }
  // A slider swept up and down: the place in the song is the speed added up, and the sound never drops out.
  const b = new StretchStream(ch, SR, 1, 1);
  let want = 1, quiet = Infinity, step = 0, last = null;
  for (let k = 0; k < 90; k++) {
    const r = 1 + 0.18 * Math.sin(k / 9), y = b.next(n, r)[0];
    want += r * n / SR;
    let e = 0;
    for (const v of y) { if (last != null) step = Math.max(step, Math.abs(v - last)); last = v; e += v * v; }
    quiet = Math.min(quiet, Math.sqrt(e / n));
  }
  return { ok: diff < 1e-6 && near(b.p, want, 0.02) && quiet > 0.15 && step < 0.12, detail: `differs by ${diff.toExponential(1)}; at ${b.p.toFixed(3)} s of the song, expected ${want.toFixed(3)}; quietest ${quiet.toFixed(2)}, biggest jump ${step.toFixed(3)}` };
});

// ---------- songs kept in the browser ----------
await test('Song audio: comes back byte for byte after a reload, survives a dropped connection, and says when it did not save', async () => {
  const id = 'test-' + Math.random().toString(36).slice(2), load = () => import('../js/db.js?' + Math.random());   // a fresh copy is a reloaded page
  const bytes = Uint8Array.from({ length: 50000 }, (_, i) => i * 7).buffer, same = async f => { const b = new Uint8Array(await f.arrayBuffer()); return b.length === 50000 && b.every((x, i) => x === (i * 7 & 255)); };
  const a = await load();
  await a.putFile(id, bytes, 'audio/mpeg');
  const b = await load(), back = await b.getFile(id), ok = await same(back) && back.type === 'audio/mpeg' && (await b.fileIds()).has(id) && await b.getFile(id + 'x') === null;
  // The first try after the page was in the background fails, as in Safari.
  const real = IDBDatabase.prototype.transaction;
  const fail = (times, name) => { IDBDatabase.prototype.transaction = function (...x) { if (times-- > 0) throw new DOMException('test', name); return real.apply(this, x); }; };
  let again, told;
  try {
    fail(1, 'InvalidStateError'); again = await same(await (await load()).getFile(id));
    fail(1, 'QuotaExceededError'); told = await a.putFile(id + 'q', bytes, 'audio/mpeg').then(() => 'nothing', e => e.name);
  } finally { IDBDatabase.prototype.transaction = real; }
  const kept = await (await load()).getFile(id + 'q');
  // Songs saved before this were stored as Blobs.
  await b.put('files', new Blob([bytes], { type: 'audio/mpeg' }), id + 'b');
  const old = await same(await (await load()).getFile(id + 'b'));
  await b.del('files', id); await b.del('files', id + 'b');
  return { ok: ok && old && again && told === 'QuotaExceededError' && kept === null, detail: `back after reload ${ok}, saved the old way ${old}, after a dropped connection ${again}, full storage reports ${told}` };
});

// ---------- a beat from the drums, and sets that build ----------
await test('Beat from the drums: a steady drum stem gives the tempo and the 1, noise gives nothing', () => {
  // 100 BPM, with the bass changing note on every bar line from 1.2 s on.
  const sr = 11025, dur = 60, n = sr * dur, beat = 0.6, x = { drums: new Float32Array(n), bass: new Float32Array(n), other: new Float32Array(n) };
  for (let b = 0; b * beat < dur - 1; b++) for (let i = 0; i < 800; i++) x.drums[Math.round(b * beat * sr) + i] += 0.5 * Math.exp(-i / 200) * Math.sin(2 * Math.PI * 70 * i / sr);
  for (let i = 0; i < n; i++) { const t = i / sr - 1.2; if (t >= 0) x.bass[i] = 0.12 * Math.sin(2 * Math.PI * [55, 65.4, 73.4, 49][Math.floor(t / 2.4) % 4] * t); }
  const g = drumBeat(x, sr), none = drumBeat({ ...x, drums: x.drums.map(() => (rand() - 0.5) * 0.2) }, sr);
  const off = g && Math.abs(((g.firstBeat - 1.2 + 1.2) % 2.4 + 2.4) % 2.4 - 1.2);
  return { ok: !!g && near(g.bpm, 100, 0.1) && off < 0.06 && none === null, detail: g ? `${g.bpm} BPM, first bar at ${g.firstBeat} s (bars start at 1.2 s + 2.4 s each)` : 'no beat found' };
});

await test('Beat finder: swung drums under a loud tune, off-beat hats and a late start still give the beat', () => {
  // 93 BPM with triplet hits, a melody that ignores the beat, and nothing but the melody for 12 s. The old finder locked on to 4:3.
  const sr = 11025, dur = 90, n = sr * dur, P = 60 / 93, x = new Float32Array(n);
  const hit = (t, f, g, len) => { const a = Math.round(t * sr); for (let i = 0; i < len && a + i < n; i++) x[a + i] += g * Math.exp(-4 * i / len) * (f ? Math.sin(2 * Math.PI * f * i / sr) : rand()); };
  for (let b = Math.ceil(12 / P); b * P < dur - 1; b++) { hit(0.2 + b * P, 60, b % 4 ? 0.5 : 0.7, 1500); if (b % 2) hit(0.2 + b * P, 0, 0.3, 900); hit(0.2 + (b + 2 / 3) * P, 0, 0.25, 400); }
  for (let t = 0, k = 0; t < dur - 1; t += 0.37 + 0.2 * Math.abs(rand()), k++) hit(t, [330, 392, 440, 523][k % 4], 0.35, 4000);
  const g = findBeat(x, sr), off = ((g.firstBeat - 0.2) / P % 1 + 1) % 1;
  return { ok: g.conf >= GRID_OK && near(g.bpm, 93, 0.1) && Math.min(off, 1 - off) < 0.05, detail: `${g.bpm} BPM (93), confidence ${g.conf}, beats off by ${(Math.min(off, 1 - off) * P * 1000).toFixed(0)} ms` };
});

// ---------- pitch ----------
await test('Pitch: up to 12 semitones up or down is exact, the beat stays put, and the stems still add up', async () => {
  const sr = 44100, dur = 12, ctx = new OfflineAudioContext(2, sr, sr), eng = Object.assign(new Engine(), { ctx });
  const tone = new Float32Array(sr * dur), clicks = new Float32Array(sr * dur);
  for (let i = 0; i < tone.length; i++) tone[i] = 0.2 * Math.sin(2 * Math.PI * 440 * i / sr) + 0.1 * Math.sin(2 * Math.PI * 660 * i / sr);
  for (let t = 0.5; t < dur - 0.1; t += 0.5) for (let i = 0, a = Math.round(t * sr); i < 400; i++) clicks[a + i] = 0.7 * Math.exp(-i / 60) * Math.sin(i * 0.3);
  const buf = x => { const b = ctx.createBuffer(2, x.length, sr); b.copyToChannel(x, 0); b.copyToChannel(x, 1); return b; };
  const mix = buf(tone.map((v, i) => v + clicks[i])), out = [];
  let ok = true;
  for (const n of [-12, -7, -2, -1, 1, 2, 7, 12]) {
    const p = await eng.shiftPitch(mix, 'pitch-test', n), y = p.getChannelData(0), want = 440 * 2 ** (n / 12);
    const part = x => { const z = new Float32Array(x.length); for (const _ of pitchSteps(x, 0, sr, p.grains, z)); return z; };
    const a = part(tone), b = part(clicks);
    let sum = 0, worst = 0;
    for (let i = 0; i < y.length; i++) sum = Math.max(sum, Math.abs(y[i] - a[i] - b[i]));
    // a middle piece on its own is the same as that piece of the whole
    const s0 = 3 * sr, len = 2 * sr, x0 = s0 - 4410, cut = new Float32Array(len);
    for (const _ of pitchSteps(tone.subarray(x0, s0 + len + 4410), x0, sr, p.grains, cut, s0));
    for (let i = 0; i < len; i++) sum = Math.max(sum, Math.abs(cut[i] - a[s0 + i]));
    const power = f => { let re = 0, im = 0; for (let i = 0, m = sr * 4; i < m; i++) { const w = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / m), q = 2 * Math.PI * f * i / sr; re += w * a[4 * sr + i] * Math.cos(q); im += w * a[4 * sr + i] * Math.sin(q); } return Math.hypot(re, im); };
    let best = 0, bp = 0;
    for (let f = want * 0.97; f < want * 1.03; f += 0.25) { const v = power(f); if (v > bp) { bp = v; best = f; } }
    for (let t = 1; t < dur - 1; t += 0.5) { let m = 0, at = 0; for (let i = Math.round((t - 0.1) * sr); i < (t + 0.1) * sr; i++) if (Math.abs(b[i]) > m) { m = Math.abs(b[i]); at = i; } worst = Math.max(worst, Math.abs(at / sr - t)); }
    ok &&= y.length === mix.length && sum < 1e-5 && Math.abs(best - want) < 1.5 && worst < 0.013;
    out.push(`${n > 0 ? '+' : ''}${n}: ${best.toFixed(1)} Hz (${want.toFixed(1)}), clicks within ${(worst * 1000).toFixed(1)} ms`);
  }
  // an octave up, a tone too high to survive is gone, not folded back into the song
  const top = new Float32Array(sr * 3).map((_, i) => 0.3 * Math.sin(2 * Math.PI * 15000 * i / sr)), up = (await eng.shiftPitch(buf(top), 'pitch-top', 12)).getChannelData(0);
  let left = 0; for (let i = sr; i < 2 * sr; i++) left = Math.max(left, Math.abs(up[i]));
  out.push(`a 15 kHz tone an octave up leaves ${(20 * Math.log10(left / 0.3 + 1e-9)).toFixed(0)} dB`); ok &&= left < 0.003;
  const keys = keyAt('8A', 1) === '3A' && keyAt('8A', 12) === '8A' && keyAt('8B', -7) === '7B' && keyName('8B', true) === 'C major' && keyName('8A') === 'Am' && keyName('4A') === 'Fm' && keyName(null) === '' && keyAt('8A', -2) === '6A' && keyAt('1B', 2) === '3B' && keyAt(null, 1) === null, X = { key: { camelot: '8A' }, semis: 1 }, Y = { key: { camelot: '3A' } };
  return { ok: ok && keys && keyShift(X, Y) === 0 && camelotOf(X) === '3A', detail: out.join('; ') };
});



await test('Low to high: the set never steps down in energy, and near-equal songs swap for a better fit', () => {
  const T = (id, bpm, key, drive) => ({ id, name: id, bpm, gridConfidence: 1, key: { camelot: key }, drive });
  const list = [T('party', 128, '8A', 2), T('ballad', 80, '3B', -2.5), T('mid1', 100, '1A', 0.02), T('mid2', 126, '8A', 0), T('groove', 101, '1A', -0.9)];
  const o = lowToHigh(list, energyOf), lv = o.map(t => energyLevel(energyOf(t)));
  const mine = energyLevel(energyOf({ ...list[0], energySet: 3 }, 1.2));
  return { ok: mine === 3 && o.map(t => t.id).join() === 'ballad,groove,mid1,mid2,party' && lv.every((x, i) => !i || x >= lv[i - 1]) && list[0].id === 'party', detail: o.map((t, i) => `${t.id} ${lv[i]}`).join(' → ') };
});

// ---------- several windows, jumps and seeking ----------
await test('Windows: back to a song and jumps inside one keep every other transition, in order, and can be taken out again', async () => {
  const W = await import('../js/windows.js'), T = (id, dur = 240) => ({ id, name: id, bpm: 120, firstBeat: 0.1, gridConfidence: 1, duration: dur }), A = T('A'), B = T('B'), C = T('C');
  const t = (aOut, bIn) => ({ v: 2, pv: 2, auto: false, aOut, bIn, bars: 4, tempoMatch: true, styles: { ...PRESETS[0].styles }, curves: {} });
  const m = { trackIds: ['A', 'B', 'C'], trans: { 'A>B': t(64.1, 16.1), 'B>C': t(200.1, 0.1) } }, first = m.trans['A>B'], last = m.trans['B>C'];
  const add = W.thereAndBack(A, B, first), errs = [add.back, add.again].flatMap(validateTransition);
  W.changeList(m, l => l.splice(1, 0, { id: 'B', next: 'A', tr: add.back }, { id: 'A', next: 'B', tr: add.again }));
  const keys = W.keysOf(m.trackIds), kept = m.trackIds.join('') === 'ABABC' && keys.join() === 'A>B,B>A,A>B#2,B>C' && m.trans['A>B'] === first && m.trans['A>B#2'] === add.again && m.trans['B>C'] === last;
  const by = { A, B, C }, line = () => buildTimeline(m.trackIds.map(id => by[id]), W.keysOf(m.trackIds).map(k => m.trans[k])), vs = line();
  // each time a song comes back, it carries on from where it was left, and leaves after its own window is over
  const lands = v => posAt(v, v.in.start + v.in.dur), on = Math.abs(lands(vs[2]) - posAt(vs[0], vs[0].end)) < 0.02 && Math.abs(lands(vs[3]) - posAt(vs[1], vs[1].end)) < 0.02 && [add.back, add.again].every(t => t.styles.volume === 'swapEnd' && ['eq', 'filter', 'effect', 'stems'].every(k => t.styles[k] === 'none')) && vs.slice(1).every((v, i) => !v.out || v.out.start > v.in.start + v.in.dur - 1e-6);
  const seen = W.windowsIn(vs, 'A').map(w => w.i + w.side).join() === '0a,1b,2a' && W.windowsIn(vs, 'B').map(w => w.i + w.side).join() === '0b,1a,2b,3a';
  const J = W.jump(A, 20, 50); errs.push(...validateTransition(J));
  W.changeList(m, l => l.splice(0, 0, { ...l[0], next: 'A', tr: J }));
  const off = W.silentIn(line(), A), quiet = off.some(([a, b]) => Math.abs(a - 20.1) < 0.6 && Math.abs(b - 49.6) < 0.6) && m.trackIds.join('') === 'AABABC' && m.trans['A>B'] === first && m.trans['A>B#2'] === add.again;
  const out = i => { const [at, n] = W.removable(m.trackIds, i); W.changeList(m, l => l.splice(at, n)); };
  out(0); const a = m.trackIds.join(''); out(1);
  const back = a === 'ABABC' && m.trackIds.join('') === 'ABC' && m.trans['A>B'] === first && m.trans['B>C'] === last && !Object.keys(m.trans).some(k => k.includes('#')) && W.removable(m.trackIds, 0) === null;
  const short = !!W.thereAndBack(T('A', 20), B, t(8, 0)).why;
  return { ok: !errs.length && kept && on && seen && quiet && back && short, detail: JSON.stringify({ errs, kept, on, seen, quiet, back, short }) };
});

await test('Jump: it lands on the beat, plays the new part from its first moment, and leaves no gap', async () => {
  const W = await import('../js/windows.js'), sr = SR, dur = 60, bar = 2;   // every bar is a tone of its own
  const f = b => 200 + 20 * b, b = makeBuf(dur, t => 0.3 * Math.sin(2 * Math.PI * f(Math.floor(t / bar)) * (t % bar)));
  const T = { id: 'j', name: 'j', bpm: 120, firstBeat: 0, gridConfidence: 1, duration: dur, lufs: TARGET_LUFS }, vs = buildTimeline([T, T], [W.jump(T, 20.3, 40.2)]);
  const at = vs[0].end, y = (await renderOffline(vs, new Map([['j', b]]), { from: at - 4, dur: 8 })).getChannelData(0);
  const tone = t => { let best = 0, bp = 0; for (let k = 0; k < 30; k++) { let re = 0, im = 0; for (let i = 0; i < 4410; i++) { const q = 2 * Math.PI * f(k) * i / sr, x = y[Math.round(t * sr) + i]; re += x * Math.cos(q); im += x * Math.sin(q); } const p = Math.hypot(re, im); if (p > bp) { bp = p; best = k; } } return best; };
  const got = [tone(3.85), tone(4.01), tone(5.8), tone(6.05)];
  let low = 1; for (let t = 3.9; t < 4.1; t += 0.005) { let m = 0; for (let i = 0; i < 441; i++) m = Math.max(m, Math.abs(y[Math.round(t * sr) + i])); low = Math.min(low, m); }
  return { ok: Math.abs(posAt(vs[1], at) - 40) < 1e-6 && got.join() === '9,20,20,21' && low > 0.15, detail: `bars heard: ${got.join(', ')} (9, then 20, 20, 21); never quieter than ${low.toFixed(2)} of 0.30` };
});

await test('Whole-song waveforms: dragging the window moves it by whole bars at the same length, on that song only', async () => {
  const host = document.getElementById('hidden');
  host.innerHTML = '<div id="ed"><div class="overs"></div><div id="deck1"></div><div id="deck2"></div><div id="deck3"></div><div class="canvasWrap" style="width:800px"><canvas id="edCanvas"></canvas><canvas id="edOverlay"></canvas></div></div>';
  let opened = null;
  for (const s of ['.over', '.oname', '.otime']) host.insertAdjacentHTML('beforeend', `<style>#ed ${s} { ${s === '.over' ? 'display: grid; grid-template-columns: 10px 100px 600px 100px' : 'overflow: hidden'} }</style>`);
  const T = id => ({ id, name: id, bpm: 120, firstBeat: 0, gridConfidence: 1, duration: 200 }), t = { v: 2, pv: 2, auto: false, aOut: 100, bIn: 20, bars: 8, tempoMatch: true, styles: { ...PRESETS[0].styles }, curves: {} };
  const ed = new Editor(host.querySelector('#ed'), { onChange() {}, onTrackChange() {}, onWindow: i => { opened = i; }, windows: () => x => ({ open: 0, off: null, list: x.id === 'wa' ? [{ i: 0, side: 'a', s: 100, e: 116 }, { i: 2, side: 'a', s: 150, e: 151 }] : [] }) });
  ed.set(T('wa'), T('wb'), t);
  const [a, b] = ed.overs;
  a.cv.setPointerCapture = b.cv.setPointerCapture = a.grip.setPointerCapture = b.grip.setPointerCapture = () => {};
  const ev = (el, type, s, extra = {}, r = (el === b.grip ? b : a).cv.getBoundingClientRect()) => el.dispatchEvent(new PointerEvent(type, { clientX: r.left + s / 200 * r.width, clientY: r.top + 5, button: 0, pointerId: 1, bubbles: true, ...extra }));
  const drag = (el, s, e, extra) => { ev(el, 'pointerdown', s); ev(el, 'pointermove', e, extra); ev(el, 'pointerup', e); };
  const log = [], now = () => `${+t.aOut.toFixed(2)}/${+t.bIn.toFixed(2)}/${t.bars}`;
  drag(a.cv, 105, 85.6); log.push(now());            // 19.4 s left: 10 bars
  drag(b.grip, 28, 37); log.push(now());             // 9 s right: 4 or 5 bars
  drag(a.cv, 85, 85.7, { altKey: true }); drag(a.cv, 85, 88.3, { altKey: true }); log.push(now());   // freely
  drag(a.cv, 90, -300); const lo = t.aOut; log.push(now());                                       // stops at the start of the song
  const undo = ed.undo.length; ev(a.cv, 'pointerdown', lo + 8); ev(a.cv, 'pointerup', lo + 8);        // a click only places the marker
  const click = ed.undo.length === undo && Math.abs(ed.mark - 8) < 0.6;
  ev(a.cv, 'pointerdown', 150.5); ev(a.cv, 'pointerup', 150.5);
  const [x, y, z] = log.map(l => l.split('/').map(Number));
  const ok = x.join() === '80,20,8' && y[0] === 80 && [28, 30].includes(y[1]) && z[0] > 82 && z[0] < 84.5 && lo >= 4 && lo < 6.1 && click && opened === 2;
  host.innerHTML = '';
  return { ok, detail: `${log.join(' → ')}; a click there placed the marker at ${ed.mark.toFixed(1)} s; clicking the other window opened ${opened}` };
});

await test('Seeking: a pitched song\'s stems are made once, nothing is made again for a small move, and the music plays on meanwhile', async () => {
  const sr = SR, dur = 60, e = new Engine(), noise = noiseBuf(dur, 0.2, 5);
  e.ensure(); e.setMaster(0); e.master.gain.value = 0;
  e.cacheBuffer('sk', noise); e.ai.done.add('sk');
  let reads = 0, grains = 0, slow = 0;
  e.ai.region = async (id, s0, s1) => { reads++; if (slow) await new Promise(r => setTimeout(r, slow)); return Object.fromEntries(['drums', 'bass', 'vocals'].map((k, i) => [k, Object.fromEntries(['L', 'R'].map((c, j) => [c, noise.getChannelData(j).slice(s0, s1).map(x => x * [0.5, 0.25, 0.125][i])]))])); };
  const job = e.pitchJob.bind(e); e.pitchJob = m => { if (m.mono) grains++; return job(m); };
  const flat = v => ({ t: 0, v }), swap = { a: [flat(1), { t: 1, v: 0 }], b: [flat(0), { t: 1, v: 1 }] };
  const plan = (aOut, off) => buildTimeline([{ id: 'sk', name: 'sk', bpm: 120, firstBeat: 0, gridConfidence: 1, duration: dur, semis: 2, stems: off }], []).map(v => Object.assign(v, { end: aOut + 8, out: { ...buildTimeline([v.track, v.track], [{ v: 2, pv: 2, auto: false, aOut, bIn: 2, bars: 4, tempoMatch: true, styles: { ...PRESETS[0].styles, stems: 'none' }, curves: { sDrums: swap } }])[0].out } }));
  const vs = plan(20);
  await e.play(vs, { from: 15 });
  const once = [reads, grains], st = e.session.stemsFor.get(vs[0])[0], full = (await e.voiceBuffer(vs[0])).getChannelData(0);
  let worst = 0; for (let i = 0; i < sr; i++) worst = Math.max(worst, Math.abs(STEMS.reduce((s, k) => s + st.bufs[k].getChannelData(0)[i + 8 * sr], 0) - full[st.s0 + 8 * sr + i]));
  await e.play(vs, { from: 21, hold: true }); await e.play(plan(23), { from: 21, hold: true });
  const same = reads === once[0] && grains === once[1];
  slow = 300;
  const before = e.session, seek = e.play(plan(45), { from: 40, hold: true });
  await new Promise(r => setTimeout(r, 150));
  const during = e.session === before && e.now() > 21; await seek;
  const after = e.session !== before && e.now() >= 39.8;
  slow = 0; await e.voiceBuffer(plan(45, { vocals: 0 })[0]); const kept = grains === 1;
  e.stop(); e.free(); const left = e.pitchedStems.size + e.pitched.size; e.ctx.close();
  return { ok: worst < 1e-5 && same && during && after && kept && left === 0, detail: `stems add up to the song within ${worst.toExponential(0)}; ${JSON.stringify({ same, during, after, kept, left })}` };
});

await test('Waveforms: the bass handover works without its three yellow lines; curves you can edit are still drawn', async () => {
  const host = document.getElementById('hidden');
  host.innerHTML = '<div id="ed"><div class="overs"></div><div id="deck1"></div><div id="deck2"></div><div id="deck3"></div><div class="canvasWrap" style="width:800px"><canvas id="edCanvas"></canvas><canvas id="edOverlay"></canvas></div></div>';
  const ed = new Editor(host.querySelector('#ed'), { onChange() {}, onTrackChange() {} }), b = noiseBuf(60, 0.1, 3), t = tr({ aOut: 20, bIn: 10 });
  t.styles = { ...t.styles, volume: 'overlap', eq: 'none' };
  t.curves = Object.fromEntries(['low', 'mid', 'high'].map(k => [k, { a: [{ t: 0, v: 1 }, { t: 1, v: 0 }], b: [{ t: 0, v: 0 }, { t: 1, v: 1 }] }]));   // as the picker writes them
  ed.set(gridded(b), gridded(b), t);
  const curves = resolveCurves(t), swaps = ['low', 'mid', 'high'].every(k => curves[k].a.at(-1).v < curves[k].a[0].v), drawn = [], g = ed.g;
  ed.cssW = 800; ed.lanes ||= [[20, 100], [126, 100], [232, 34]];
  const fake = { save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, fill() {}, setLineDash() {}, stroke() { drawn.push(this.strokeStyle); } };
  ed.setTool('loop'); ed.g = fake; ed.drawCurves({ timing: ed.timing, curves }); ed.g = g; host.innerHTML = '';
  return { ok: swaps && drawn.length === 2 && new Set(drawn).size === 2, detail: `bass handed over: ${swaps}; lines drawn: ${drawn.join(', ')}` };
});

const pass = results.filter(r => r.ok).length;
document.getElementById('sum').textContent = `${pass} of ${results.length} passed`;
window.__results = results;
