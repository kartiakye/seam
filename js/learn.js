// Your mixing, learned: small neural networks trained in the browser on the transitions you made
// by hand (never changing them). Four models, each a real network with weights trained by
// backpropagation (Adam):
//
//   length  - how many bars you mix (softmax over 1, 2, 4, 8, 16, 32 bars)
//   exit    - which bar in A you start leaving on (a ranking net scores every bar of A; trained
//             with softmax cross-entropy so the bar you picked scores highest)
//   entry   - which bar of B you bring it in on (same, over B's first bars)
//   order   - which song you put after which (a pair net trained on your playlist order against
//             the orders you didn't pick)
//
// Each bar is described by where it is in the song and in its 32-bar phrase, the part it's in and
// the part it starts (Intro, Verse, Chorus, Bridge, Break, Outro, from the song map), how far it is
// from a part change, the energy and singing around it, and how much the sound changes there.
// With a handful of examples the nets are kept tiny (one hidden layer of 12) and regularised, so
// they learn tendencies ("starts leaving as a chorus begins", "brings B in a few bars into its
// intro") rather than memorising bar numbers.
import { songMap, phrase32, soundChange, structure } from './dj.js';
import { camelotOf, camelotDistance, bodyEnergy, alignBeats, PLACEMENT_V } from './auto.js';
import { songEnergy } from './setbuilder.js';
import { isMine } from './style.js';
import { pickRate, beatMatchable } from './timeline.js';

export const MODEL_KEY = 'seam.model.v1';
const TYPES = ['Intro', 'Verse', 'Chorus', 'Bridge', 'Instrumental', 'Outro', 'Drop'];
export const LENGTHS = [1, 2, 4, 8, 16, 32];
const mean = (a, i0, i1) => { let s = 0, c = 0; for (let i = Math.max(0, i0); i < Math.min(a?.length || 0, i1); i++) { s += a[i]; c++; } return c ? s / c : 0; };

// ---------- a tiny neural network ----------
function rng(seed) { return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
export function makeNet(nIn, nHid, nOut, seed = 7) {
  const r = rng(seed), g = s => (r() * 2 - 1) * s;
  const W1 = Array.from({ length: nHid }, () => Array.from({ length: nIn }, () => g(Math.sqrt(1 / nIn))));
  const W2 = Array.from({ length: nOut }, () => Array.from({ length: nHid }, () => g(Math.sqrt(1 / nHid))));
  return { nIn, nHid, nOut, W1, b1: new Array(nHid).fill(0), W2, b2: new Array(nOut).fill(0) };
}
function forward(net, x) {
  const h = net.W1.map((w, i) => { let s = net.b1[i]; for (let j = 0; j < x.length; j++) s += w[j] * x[j]; return Math.tanh(s); });
  const o = net.W2.map((w, i) => { let s = net.b2[i]; for (let j = 0; j < h.length; j++) s += w[j] * h[j]; return s; });
  return { h, o };
}
export const predict = (net, x) => forward(net, x).o;
const softmax = z => { const m = Math.max(...z); const e = z.map(v => Math.exp(v - m)); const s = e.reduce((a, b) => a + b, 0); return e.map(v => v / s); };

function zeroGrad(net) {
  return { W1: net.W1.map(r => r.map(() => 0)), b1: net.b1.map(() => 0), W2: net.W2.map(r => r.map(() => 0)), b2: net.b2.map(() => 0) };
}
function backprop(net, x, h, dO, G) {
  const dH = new Array(net.nHid).fill(0);
  for (let i = 0; i < net.nOut; i++) {
    G.b2[i] += dO[i];
    for (let j = 0; j < net.nHid; j++) { G.W2[i][j] += dO[i] * h[j]; dH[j] += dO[i] * net.W2[i][j]; }
  }
  for (let j = 0; j < net.nHid; j++) {
    const d = dH[j] * (1 - h[j] * h[j]);
    G.b1[j] += d;
    for (let k = 0; k < x.length; k++) G.W1[j][k] += d * x[k];
  }
}
// Adam over every weight, with L2
function adamStep(net, G, st, lr, l2, scale) {
  st.t = (st.t || 0) + 1;
  const b1 = 0.9, b2 = 0.999, eps = 1e-8, c1 = 1 - b1 ** st.t, c2 = 1 - b2 ** st.t;
  const upd = (P, Gp, M, V, isMat) => {
    if (isMat) { for (let i = 0; i < P.length; i++) upd(P[i], Gp[i], M[i], V[i], false); return; }
    for (let i = 0; i < P.length; i++) {
      const g = Gp[i] * scale + l2 * P[i];
      M[i] = b1 * M[i] + (1 - b1) * g; V[i] = b2 * V[i] + (1 - b2) * g * g;
      P[i] -= lr * (M[i] / c1) / (Math.sqrt(V[i] / c2) + eps);
    }
  };
  if (!st.m) { st.m = zeroGrad(net); st.v = zeroGrad(net); }
  upd(net.W1, G.W1, st.m.W1, st.v.W1, true); upd(net.b1, G.b1, st.m.b1, st.v.b1, false);
  upd(net.W2, G.W2, st.m.W2, st.v.W2, true); upd(net.b2, G.b2, st.m.b2, st.v.b2, false);
}

// Ranking: each item is { X: [features per candidate], y: index of the one you picked }.
// Softmax over the candidates' scores; a little of the target spread to the neighbours (bars are
// fuzzy by a bar or so).
export function trainRanker(items, nIn, { epochs = 300, lr = 0.02, l2 = 2e-3, hid = 12, seed = 7, onEpoch } = {}) {
  const net = makeNet(nIn, hid, 1, seed), st = {};
  let loss = 0;
  for (let ep = 0; ep < epochs; ep++) {
    const G = zeroGrad(net); loss = 0;
    for (const it of items) {
      const fw = it.X.map(x => forward(net, x));
      const p = softmax(fw.map(f => f.o[0]));
      const tgt = new Array(p.length).fill(0);
      tgt[it.y] += 0.8;
      if (it.y > 0) tgt[it.y - 1] += 0.1; else tgt[it.y] += 0.1;
      if (it.y < p.length - 1) tgt[it.y + 1] += 0.1; else tgt[it.y] += 0.1;
      for (let i = 0; i < p.length; i++) if (tgt[i]) loss -= tgt[i] * Math.log(p[i] + 1e-12);
      for (let i = 0; i < p.length; i++) { const d = p[i] - tgt[i]; if (Math.abs(d) > 1e-6) backprop(net, it.X[i], fw[i].h, [d], G); }
    }
    adamStep(net, G, st, lr, l2, 1 / Math.max(1, items.length));
    loss /= Math.max(1, items.length);
    onEpoch?.(ep, loss);
  }
  return { net, loss };
}
// Classification: { x, y } with y a class index
export function trainClassifier(items, nIn, nOut, { epochs = 300, lr = 0.02, l2 = 3e-3, hid = 8, seed = 11, prior = null } = {}) {
  const net = makeNet(nIn, hid, nOut, seed), st = {};
  if (prior) net.b2 = prior.map(p => Math.log(p + 1e-3));
  let loss = 0;
  for (let ep = 0; ep < epochs; ep++) {
    const G = zeroGrad(net); loss = 0;
    for (const it of items) {
      const f = forward(net, it.x), p = softmax(f.o);
      loss -= Math.log(p[it.y] + 1e-12);
      backprop(net, it.x, f.h, p.map((v, i) => v - (i === it.y ? 1 : 0)), G);
    }
    adamStep(net, G, st, lr, l2, 1 / Math.max(1, items.length));
    loss /= Math.max(1, items.length);
  }
  return { net, loss };
}

// ---------- features ----------
const onehot = (t) => TYPES.map(x => (x === t ? 1 : 0));
function sectionInfo(T) {
  const { sections } = songMap(T);
  return sections.map(s => ({ ...s, type: TYPES.includes(s.type) ? s.type : 'Instrumental' }));
}
function at(secs, b) { return secs.find(s => b >= s.startBar && b < s.endBar) || secs[secs.length - 1] || { type: 'Instrumental', startBar: 0, endBar: 1 }; }
function vocalAt(T, i0, i1) {
  if (T.vocalBars?.length) return mean(T.vocalBars, i0, i1);
  const S = structure(T); let v = 0, c = 0;
  for (let b = Math.max(0, i0); b < i1; b++) { const x = S.find(s => b >= s.start && b < s.end); if (x) { v += x.vocal ? 1 : 0; c++; } }
  return c ? v / c : 0;
}
// one bar of one song
export function barFeatures(T, b, secs = sectionInfo(T)) {
  const n = T.bars.energy.length, o = phrase32(T), body = bodyEnergy(T) || 1;
  const ph = ((b - o) % 32 + 32) % 32;
  const cur = at(secs, b), prev = at(secs, b - 1);
  const starts = secs.some(s => s.startBar === b);
  const next = secs.find(s => s.startBar > b);
  const e = T.bars.energy;
  return [
    b / n, 1 - b / n,
    Math.sin(2 * Math.PI * ph / 32), Math.cos(2 * Math.PI * ph / 32),
    ph % 8 === 0 ? 1 : 0, ph % 16 === 0 ? 1 : 0, ph === 0 ? 1 : 0,
    starts ? 1 : 0,
    Math.min(1, (b - cur.startBar) / 16), Math.min(1, ((next ? next.startBar : n) - b) / 16),
    ...onehot(cur.type), ...onehot(starts ? prev.type : cur.type),
    Math.min(2, mean(e, b - 4, b) / body), Math.min(2, mean(e, b, b + 4) / body),
    vocalAt(T, b - 4, b), vocalAt(T, b, b + 4),
    Math.min(1, soundChange(T, b) * 4),
  ];
}
export const BAR_N = 2 + 2 + 3 + 1 + 2 + 7 + 7 + 2 + 2 + 1;
// the bar where A starts leaving, given the length: the start and where the window ends
export const exitFeatures = (A, s, L, secs) => [...barFeatures(A, s, secs), ...barFeatures(A, s + L, secs).slice(7, 25), L / 32];
export const EXIT_N = BAR_N + 18 + 1;
export const entryFeatures = (B, j, L, secs) => [...barFeatures(B, j, secs), ...barFeatures(B, j + L, secs).slice(7, 25), L / 32];
export const ENTRY_N = EXIT_N;
function pairCtx(A, B) {
  const d = camelotDistance(camelotOf(A), camelotOf(B));
  const { r } = pickRate(A.bpm, B.bpm);
  return { d, gap: Math.abs(r - 1) };
}
export function lengthFeatures(A, B) {
  const { d, gap } = pairCtx(A, B);
  return [Math.min(1, gap * 4), d <= 1 ? 1 : 0, d >= 3 ? 1 : 0, (songEnergy(B) - songEnergy(A)) * 2, vocalAt(A, Math.round(A.bars.energy.length * 0.5), Math.round(A.bars.energy.length * 0.8)), vocalAt(B, 0, 16)];
}
export const LEN_N = 6;
export function orderFeatures(A, B) {
  const { d, gap } = pairCtx(A, B);
  return [Math.min(1, gap * 4), d / 6, d <= 1 ? 1 : 0, (songEnergy(B) - songEnergy(A)) * 2, Math.abs(songEnergy(B) - songEnergy(A)) * 2, Math.min(1, Math.abs((A.lufs ?? -12) - (B.lufs ?? -12)) / 8)];
}
export const ORDER_N = 6;

// ---------- the training data: your hand-made transitions ----------
export function examplesFrom(mixes, tracks) {
  const out = [];
  for (const m of mixes) {
    const ids = m.trackIds || [];
    for (let i = 0; i + 1 < ids.length; i++) {
      const k = `${ids[i]}>${ids[i + 1]}`, tr = m.trans?.[k];
      const A = tracks.get(ids[i]), B = tracks.get(ids[i + 1]);
      if (!isMine(tr) || !A?.bars?.energy?.length || !B?.bars?.energy?.length || tr.bars == null) continue;
      const s = Math.round((tr.aOut - A.firstBeat) * A.bpm / 240), j = Math.max(0, Math.round((tr.bIn - B.firstBeat) * B.bpm / 240));
      const L = tr.bars;
      if (s < 0 || s + L > A.bars.energy.length + 1 || j + L > B.bars.energy.length) continue;
      out.push({ mix: m.id, A, B, s, j, L, styles: { ...tr.styles }, curves: tr.curves && Object.keys(tr.curves).length ? structuredClone(tr.curves) : null });
    }
  }
  return out;
}
const exitRange = (A, L) => { const n = A.bars.energy.length; return [Math.max(4, Math.floor(n * 0.15)), Math.max(5, n - L - 1)]; };
const entryRange = (B, L) => [0, Math.max(1, Math.min(B.bars.energy.length - L - 1, 64))];

function rankItem(T, L, target, range, featFn) {
  const secs = sectionInfo(T), [lo, hi] = range;
  const X = [];
  for (let b = lo; b <= hi; b++) X.push(featFn(T, b, L, secs));
  return { X, y: Math.max(0, Math.min(X.length - 1, target - lo)), lo };
}

// Train all four nets. Returns a plain-JSON model with weights and a report.
export async function train(mixes, tracks, { onStatus } = {}) {
  const ex = examplesFrom(mixes, tracks);
  if (!ex.length) throw new Error('No hand-made beat-matched transitions to learn from yet.');
  const tick = () => new Promise(r => setTimeout(r, 0));
  onStatus?.(`Learning from ${ex.length} transition${ex.length > 1 ? 's' : ''}…`); await tick();
  const exitItems = ex.map(e => rankItem(e.A, e.L, e.s, exitRange(e.A, e.L), exitFeatures));
  const entryItems = ex.map(e => rankItem(e.B, e.L, e.j, entryRange(e.B, e.L), entryFeatures));
  const lenItems = ex.map(e => ({ x: lengthFeatures(e.A, e.B), y: Math.max(0, LENGTHS.indexOf(LENGTHS.reduce((a, b) => (Math.abs(b - e.L) < Math.abs(a - e.L) ? b : a)))) }));
  const prior = LENGTHS.map((_, i) => (lenItems.filter(x => x.y === i).length + 0.3) / (lenItems.length + 0.3 * LENGTHS.length));
  const log = [];
  const exitM = trainRanker(exitItems, EXIT_N, { onEpoch: (ep, l) => { if (ep % 50 === 0 || ep === 299) log.push(['exit', ep, +l.toFixed(3)]); } });
  onStatus?.('Learning where you bring songs in…'); await tick();
  const entryM = trainRanker(entryItems, ENTRY_N, { seed: 9, onEpoch: (ep, l) => { if (ep % 50 === 0 || ep === 299) log.push(['entry', ep, +l.toFixed(3)]); } });
  onStatus?.('Learning how long you mix and your song order…'); await tick();
  const lenM = trainClassifier(lenItems, LEN_N, LENGTHS.length, { prior });
  // order: in each mix, the song you put next vs the other songs you could have
  const orderItems = [];
  for (const m of mixes) {
    const ids = (m.trackIds || []).filter(id => tracks.get(id)?.bars);
    for (let i = 0; i + 1 < ids.length; i++) {
      const A = tracks.get(ids[i]), rest = ids.slice(i + 1).map(id => tracks.get(id));
      if (rest.length < 2) continue;
      orderItems.push({ X: rest.map(B => orderFeatures(A, B)), y: 0 });
    }
  }
  const orderM = orderItems.length ? trainRanker(orderItems, ORDER_N, { hid: 6, seed: 5, epochs: 250, l2: 5e-3 }) : null;
  // how well it learned: leave each transition out, train on the rest, see if it finds your bar
  let held = null;
  if (ex.length >= 3) {
    onStatus?.('Checking it on transitions it has not seen…'); await tick();
    let hitE = 0, hitJ = 0;
    for (let i = 0; i < ex.length; i++) {
      const ne = trainRanker(exitItems.filter((_, k) => k !== i), EXIT_N, { epochs: 200 }).net;
      const nj = trainRanker(entryItems.filter((_, k) => k !== i), ENTRY_N, { epochs: 200, seed: 9 }).net;
      const best = (net, it) => it.X.reduce((bi, x, k, a) => (predict(net, x)[0] > predict(net, a[bi])[0] ? k : bi), 0);
      if (Math.abs(best(ne, exitItems[i]) - exitItems[i].y) <= 2) hitE++;
      if (Math.abs(best(nj, entryItems[i]) - entryItems[i].y) <= 2) hitJ++;
      await tick();
    }
    held = { exit: hitE / ex.length, entry: hitJ / ex.length };
  }
  const report = summarise(ex);
  return {
    v: 1, at: Date.now(), n: ex.length,
    nets: { exit: exitM.net, entry: entryM.net, len: lenM.net, order: orderM?.net || null },
    loss: { exit: +exitM.loss.toFixed(3), entry: +entryM.loss.toFixed(3), len: +lenM.loss.toFixed(3), order: orderM ? +orderM.loss.toFixed(3) : null },
    held, log, report,
    styles: ex.map(e => ({ styles: e.styles, curves: e.curves, L: e.L, a: e.A.name.slice(0, 60), b: e.B.name.slice(0, 60),
      dKey: camelotDistance(camelotOf(e.A), camelotOf(e.B)), vocA: vocalAt(e.A, e.s, e.s + e.L) > 0.3, vocB: vocalAt(e.B, e.j, e.j + e.L) > 0.3 })),
  };
}

// What the examples say, in words.
function summarise(ex) {
  const pct = x => Math.round(x * 100);
  const where = ex.map(e => { const secs = sectionInfo(e.A), c = at(secs, e.s), starts = secs.some(s => s.startBar === e.s), endsAt = secs.some(s => s.startBar === e.s + e.L);
    return { pos: e.s / e.A.bars.energy.length, part: c.type, starts, endsAt, end: at(secs, e.s + e.L - 1).type }; });
  const ins = ex.map(e => { const secs = sectionInfo(e.B); return { bar: e.j, part: at(secs, e.j).type }; });
  const mode = a => { const c = new Map(); for (const x of a) c.set(x, (c.get(x) || 0) + 1); return [...c].sort((x, y) => y[1] - x[1])[0]; };
  const lens = ex.map(e => e.L);
  const stems = mode(ex.map(e => e.styles?.stems || 'none'));
  return {
    exitPos: pct(where.reduce((a, w) => a + w.pos, 0) / where.length),
    exitStartsOnPart: where.filter(w => w.starts).length, exitEndsOnPart: where.filter(w => w.endsAt).length,
    exitPart: mode(where.map(w => w.part)), entryPart: mode(ins.map(w => w.part)),
    entryBar: Math.round(ins.reduce((a, w) => a + w.bar, 0) / ins.length), lengths: lens, lenMode: mode(lens)[0],
    stems: stems ? stems[0] : 'none', total: ex.length,
  };
}

export function loadModel() { try { const m = JSON.parse(localStorage.getItem(MODEL_KEY) || 'null'); return m?.v === 1 ? m : null; } catch (e) { return null; } }
export function saveModel(m) { try { localStorage.setItem(MODEL_KEY, JSON.stringify(m)); } catch (e) { /* private mode or full */ } }
export function forgetModel() { try { localStorage.removeItem(MODEL_KEY); } catch (e) { /* private mode */ } }

// ---------- using it ----------
export function predictLength(model, A, B) {
  const p = softmax(predict(model.nets.len, lengthFeatures(A, B)));
  return LENGTHS[p.indexOf(Math.max(...p))];
}
export function bestBar(net, T, L, range, featFn, ok = () => true) {
  const secs = sectionInfo(T), [lo, hi] = range;
  let best = null, bs = -Infinity;
  for (let b = lo; b <= hi; b++) { if (!ok(b)) continue; const s = predict(net, featFn(T, b, L, secs))[0]; if (s > bs) { bs = s; best = b; } }
  return { bar: best, score: bs };
}
// The model's plan for A into B: { s, j, L } in bars, or null.
export function modelPick(model, A, B, { maxExit } = {}) {
  if (!model?.nets || !A?.bars || !B?.bars) return null;
  let L = predictLength(model, A, B);
  const nA = A.bars.energy.length, nB = B.bars.energy.length;
  L = Math.min(L, Math.max(1, Math.floor(nB / 4)));
  const last = Math.min(maxExit ?? nA, nA) - L;
  const ex = bestBar(model.nets.exit, A, L, [exitRange(A, L)[0], Math.max(exitRange(A, L)[0], last)], exitFeatures);
  const en = bestBar(model.nets.entry, B, L, entryRange(B, L), entryFeatures);
  if (ex.bar == null || en.bar == null) return null;
  return { s: ex.bar, j: en.bar, L };
}
// Your style for this pair: the example made for the most similar situation.
export function modelStyle(model, A, B, vocA, vocB) {
  const d = camelotDistance(camelotOf(A), camelotOf(B));
  let best = null, bd = Infinity;
  for (const e of model.styles || []) {
    const c = Math.abs((e.dKey >= 3) - (d >= 3)) + 0.5 * Math.abs(e.vocA - vocA) + 0.5 * Math.abs(e.vocB - vocB);
    if (c < bd) { bd = c; best = e; }
  }
  return best;
}
// Your order: greedily the song the order net likes most next, from the first song.
export function modelOrder(model, tracks) {
  if (!model?.nets?.order || tracks.length < 3) return tracks.slice();
  const left = tracks.slice(1), out = [tracks[0]];
  while (left.length) {
    const A = out[out.length - 1];
    let bi = 0, bs = -Infinity;
    left.forEach((B, i) => { const s = predict(model.nets.order, orderFeatures(A, B))[0]; if (s > bs) { bs = s; bi = i; } });
    out.push(left.splice(bi, 1)[0]);
  }
  return out;
}
export { vocalAt, sectionInfo };

// ---------- a transition from the model ----------
const USE_KEY = 'seam.model.use';
export const modelOn = () => { try { return localStorage.getItem(USE_KEY) !== '0'; } catch (e) { return true; } };
export const setModelOn = on => { try { localStorage.setItem(USE_KEY, on ? '1' : '0'); } catch (e) { /* private mode */ } };
export function modelTransition(model, A, B) {
  if (!model || !A?.bars?.energy?.length || !B?.bars?.energy?.length || !beatMatchable(A, B)) return null;
  const p = modelPick(model, A, B);
  if (!p) return null;
  const secsA = sectionInfo(A), secsB = sectionInfo(B);
  const ex = modelStyle(model, A, B, vocalAt(A, p.s, p.s + p.L) > 0.3, vocalAt(B, p.j, p.j + p.L) > 0.3);
  const aPart = at(secsA, p.s), bPart = at(secsB, p.j);
  const why = `Learned from your mixes: leave ${aPart.name || aPart.type} at bar ${p.s}, B in at bar ${p.j} (${bPart.name || bPart.type}), ${p.L} bars.`;
  return alignBeats(A, B, {
    v: 2, pv: PLACEMENT_V, auto: false, aOut: A.firstBeat + p.s * 240 / A.bpm, bIn: B.firstBeat + p.j * 240 / B.bpm, bars: p.L, tempoMatch: true,
    styles: ex ? { volume: 'overlap', loop: 'none', ...ex.styles } : { volume: 'overlap', loop: 'none' },
    curves: ex?.curves ? structuredClone(ex.curves) : {},
    dj: { by: 'model', why: why.slice(0, 200), ...(ex ? { like: `${ex.a} → ${ex.b}`.slice(0, 120) } : {}) },
  });
}

// What it learned, in plain words.
export function describeModel(m) {
  if (!m) return '';
  const r = m.report, pct = x => `${Math.round(x * 100)}%`;
  const lines = [
    `Trained ${new Date(m.at).toLocaleString()} on ${m.n} transition${m.n > 1 ? 's' : ''} you made (yours are untouched).`,
    `Where you end a song: you start leaving about ${r.exitPos}% of the way in, most often in a ${r.exitPart?.[0] || '?'}; ${r.exitStartsOnPart} of ${r.total} start right as a part begins and ${r.exitEndsOnPart} of ${r.total} finish right as a part changes.`,
    `Where you start a song: B comes in around bar ${r.entryBar}, usually in its ${r.entryPart?.[0] || '?'}.`,
    `How long you mix: ${r.lengths.join(', ')} bars (most often ${r.lenMode}).`,
    r.stems !== 'none' ? `Your favourite stem move: ${r.stems}.` : 'You mostly mix without stem moves.',
    m.nets.order ? 'Song order: it learned which song you put next from your playlist order.' : 'Song order: needs a mix of 3 or more songs to learn from.',
    `Training loss: exit ${m.loss.exit}, entry ${m.loss.entry}, length ${m.loss.len}${m.loss.order != null ? `, order ${m.loss.order}` : ''}.`,
    m.held ? `On transitions it hadn't seen (each left out in turn): found your exit bar within 2 bars ${pct(m.held.exit)} of the time, your entry bar ${pct(m.held.entry)}.` : 'Make 3 or more transitions by hand to see how well it does on ones it has not seen.',
    m.n < 10 ? `With ${m.n} example${m.n > 1 ? 's' : ''} it learns your tendencies, not a full style. Each hand-made transition you add makes it better; train again after.` : '',
  ];
  return lines.filter(Boolean).join('\n\n');
}
