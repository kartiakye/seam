// What your saves say about your taste. Every time you save a transition, it beat the other ones
// offered for that pair. A small network (30 measurements in, 16 units, 1 score out) learns from those
// wins, and its score is added to the picker's own judgement. It starts at zero, so with no saves it
// changes nothing, and it is trained here in the browser: nothing is sent anywhere.
const HIDDEN = 16, KEEP = 400, KEY = 'seam.picks';

// The network: y = v · tanh(W x + b). W starts small and fixed, v at zero.
export function newNet(n) {
  let s = 7;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647) * 2 - 1;
  return { n, W: Float64Array.from({ length: n * HIDDEN }, () => rnd() * 0.5), b: Float64Array.from({ length: HIDDEN }, () => rnd() * 0.2), v: new Float64Array(HIDDEN) };
}
function forward(net, x, h) {
  let y = 0;
  for (let j = 0; j < HIDDEN; j++) {
    let s = net.b[j];
    for (let i = 0; i < net.n; i++) s += net.W[j * net.n + i] * x[i];
    h[j] = Math.tanh(s); y += net.v[j] * h[j];
  }
  return y;
}
const run = (net, x) => forward(net, x, new Float64Array(HIDDEN));

// picks: [{ win: measurements, lose: [measurements, ...] }]. judge: the picker's own score, which the
// network only corrects. The pull back to zero (decay) keeps a few saves from tipping everything.
export function train(picks, judge, { rounds = 250, rate = 0.03, decay = 0.004 } = {}) {
  const n = picks[0].win.length, net = newNet(n), all = [net.W, net.b, net.v];
  const g = all.map(p => new Float64Array(p.length)), m = all.map(p => new Float64Array(p.length)), q = all.map(p => new Float64Array(p.length));
  const pairs = picks.flatMap(p => p.lose.map(l => ({ w: p.win, l, d: judge(p.win) - judge(l), k: 1 / p.lose.length / picks.length })));
  const hw = new Float64Array(HIDDEN), hl = new Float64Array(HIDDEN);
  const back = (x, h, e) => {
    for (let j = 0; j < HIDDEN; j++) {
      g[2][j] += e * h[j];
      const d = e * net.v[j] * (1 - h[j] * h[j]);
      g[1][j] += d;
      for (let i = 0; i < n; i++) g[0][j * n + i] += d * x[i];
    }
  };
  for (let t = 1; t <= rounds; t++) {
    g.forEach(a => a.fill(0));
    for (const { w, l, d, k } of pairs) {
      const diff = d + forward(net, w, hw) - forward(net, l, hl), e = -k / (1 + Math.exp(diff));   // the winner should score higher
      back(w, hw, e); back(l, hl, -e);
    }
    all.forEach((p, a) => {
      for (let i = 0; i < p.length; i++) {
        const gi = g[a][i] + (a === 2 ? decay * p[i] : 0);
        m[a][i] = 0.9 * m[a][i] + 0.1 * gi; q[a][i] = 0.999 * q[a][i] + 0.001 * gi * gi;
        p[i] -= rate * (m[a][i] / (1 - 0.9 ** t)) / (Math.sqrt(q[a][i] / (1 - 0.999 ** t)) + 1e-8);
      }
    });
  }
  return net;
}
// How often a score puts the saved one above the others.
export function hits(picks, score) {
  let ok = 0, all = 0;
  for (const p of picks) for (const l of p.lose) { all++; if (score(p.win) > score(l)) ok++; }
  return all ? ok / all : 0;
}

export class Taste {
  constructor(judge, size, store = null) {
    this.judge = judge; this.size = size; this.store = store; this.picks = []; this.net = null; this.weight = 0;
    try {
      const d = JSON.parse(store?.getItem(KEY) || 'null');
      if (d?.size === size && Array.isArray(d.picks)) this.picks = d.picks.filter(p => p.win?.length === size && p.lose?.length && p.lose.every(l => l.length === size));
    } catch (e) { /* unreadable: start afresh */ }
    this.learn();
  }
  get count() { return this.picks.length; }
  has(k) { return this.picks.some(p => p.k === k); }
  score(x) { return this.net ? this.weight * run(this.net, x) : 0; }
  // One record per pair of songs: the last save counts.
  add(k, win, lose, later = false) {
    if (!lose.length) return;
    this.picks = [...this.picks.filter(p => p.k !== k), { k, win, lose }].slice(-KEEP);
    if (!later) { this.save(); this.learn(); }
  }
  forget() { this.picks = []; this.save(); this.learn(); }
  save() { try { this.store?.setItem(KEY, JSON.stringify({ size: this.size, picks: this.picks })); } catch (e) { /* full or private: it lasts until the page closes */ } }
  // Its say grows with the number of saves. From 15 on, it must also guess saves it was not shown at
  // least as well as the plain judgement does, or it stays out of it.
  learn() {
    const n = this.picks.length;
    this.net = null; this.weight = 0;
    if (!n) return;
    if (n >= 15) {
      const test = this.picks.filter((_, i) => i % 4 === 0), rest = this.picks.filter((_, i) => i % 4), net = train(rest, this.judge, { rounds: 120 });
      if (hits(test, x => this.judge(x) + run(net, x)) < hits(test, this.judge)) return;
    }
    this.net = train(this.picks, this.judge);
    this.weight = n / (n + 12);
  }
}
