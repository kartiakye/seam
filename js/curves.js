// Transition model: eight ingredients (volume, EQ, chop, filter, reverb, effect, loop, stems), each set to a
// named style. A style produces stock automation curves; the user can hand-edit any
// parameter's curve, which is then stored as an override. Presets are recipes of styles.
//
// A curve is a list of points {t, v, seg?}: t is 0..1 across the overlap window, v is 0..1,
// and seg says how the segment that STARTS at the point is drawn ('linear' by default,
// 'smooth' = bends through its points, 'eased' = S-curve, 'sinIn' / 'sinOut' = equal-power quarter-sine shapes).

import { PRESETS as LEGACY } from './legacy-presets.js';

const clamp01 = v => Math.max(0, Math.min(1, v));
const P = (t, v, seg) => (seg ? { t, v, seg } : { t, v });
const flat = v => [P(0, v), P(1, v)];

export const SEGS = {
  linear: u => u,
  eased: u => u * u * (3 - 2 * u),
  sinIn: u => Math.sin(u * Math.PI / 2),        // fast start, slow finish
  sinOut: u => 1 - Math.cos(u * Math.PI / 2),   // slow start, fast finish
  smooth: u => u,                               // one line bent through its points: see bend()
};

// Between points i-1 and i of a line that bends smoothly through all its points and never overshoots one.
function bend(pts, i, u) {
  const slope = j => { const a = pts[j - 1], b = pts[j]; return a && b && b.t > a.t ? (b.v - a.v) / (b.t - a.t) : null; };
  const at = j => { const l = slope(j), r = slope(j + 1); return l == null || r == null ? l ?? r ?? 0 : l * r <= 0 ? 0 : 2 * l * r / (l + r); };
  const a = pts[i - 1], b = pts[i], d = b.t - a.t, m0 = at(i - 1) * d, m1 = at(i) * d, u2 = u * u, u3 = u2 * u;
  return (2 * u3 - 3 * u2 + 1) * a.v + (u3 - 2 * u2 + u) * m0 + (3 * u2 - 2 * u3) * b.v + (u3 - u2) * m1;
}
export function evalCurve(pts, t) {
  if (t <= pts[0].t) return pts[0].v;
  for (let i = 1; i < pts.length; i++) {
    if (t <= pts[i].t) {
      const a = pts[i - 1], b = pts[i];
      const d = b.t - a.t;
      if (d <= 0) return b.v;
      if (a.seg === 'smooth') return bend(pts, i, (t - a.t) / d);
      const f = SEGS[a.seg] || SEGS.linear;
      return a.v + (b.v - a.v) * f((t - a.t) / d);
    }
  }
  return pts[pts.length - 1].v;
}

// ---------- parameters ----------
// Every automatable parameter, its neutral value, which decks it applies to and its colour.
export const BLUE = '#5aa9ff', YELLOW = '#f2c94c', PURPLE = '#b48cff', MAGENTA = '#ee8cff', TEAL = '#36d6c3';
export const PARAMS = {
  vol: { label: 'Volume', neutral: 1, decks: 'ab', ing: 'volume', color: BLUE },
  low: { label: 'Bass', neutral: 1, decks: 'ab', ing: 'eq', color: YELLOW },
  mid: { label: 'Mids', neutral: 1, decks: 'ab', ing: 'eq', color: YELLOW },
  high: { label: 'Treble', neutral: 1, decks: 'ab', ing: 'eq', color: YELLOW },
  cut: { label: 'Chop', neutral: 0, decks: 'ab', ing: 'cut', color: YELLOW },
  lp: { label: 'Low-pass', neutral: 1, decks: 'ab', ing: 'filter', color: PURPLE },
  hp: { label: 'High-pass', neutral: 0, decks: 'ab', ing: 'filter', color: PURPLE },
  noise: { label: 'Noise', neutral: 0, decks: 'a', ing: 'filter', color: PURPLE },
  rev: { label: 'Reverb', neutral: 0, decks: 'ab', ing: 'reverb', color: MAGENTA },
  fx: { label: 'Effect send', neutral: 0, decks: 'a', ing: 'effect', color: PURPLE },
  dry: { label: 'Dry', neutral: 1, decks: 'a', ing: 'effect', color: PURPLE },
  sDrums: { label: 'Drums stem', neutral: 1, decks: 'ab', ing: 'stems', color: TEAL, stem: 'drums' },
  sBass: { label: 'Bass stem', neutral: 1, decks: 'ab', ing: 'stems', color: '#ff8a65', stem: 'bass' },
  sVox: { label: 'Vocal stem', neutral: 1, decks: 'ab', ing: 'stems', color: '#ff6bb5', stem: 'vocals' },
  sOther: { label: 'Other stem', neutral: 1, decks: 'ab', ing: 'stems', color: '#c9e86b', stem: 'other' },
};
// Stem name -> its volume param.
export const STEM_PARAM = { drums: 'sDrums', bass: 'sBass', vocals: 'sVox', other: 'sOther' };
export const STEM_KEYS = Object.values(STEM_PARAM);
export const PARAM_KEYS = Object.keys(PARAMS);

// Value maps from curve units to audio units.
export const LP_MIN = 150, LP_MAX = 20000, HP_MIN = 20, HP_MAX = 2500;
export const MAP = {
  gain: v => clamp01(v),
  lp: v => LP_MIN * Math.pow(LP_MAX / LP_MIN, clamp01(v)),
  hp: v => HP_MIN * Math.pow(HP_MAX / HP_MIN, clamp01(v)),
  noise: v => 0.25 * clamp01(v),     // about -12 dBFS at full
};
export const hpY = hz => Math.log(hz / HP_MIN) / Math.log(HP_MAX / HP_MIN);
export const lpY = hz => Math.log(hz / LP_MIN) / Math.log(LP_MAX / LP_MIN);

// ---------- styles ----------
// Each style's curves(ctx) returns {param: {a?, b?}} for the params it touches; untouched
// params of that ingredient stay neutral. ctx.beat is one beat as a fraction of the window.
const swap = (x, e) => ({
  a: [P(0, 1), P(Math.max(0, x - e), 1), P(x, 0), P(1, 0)],
  b: [P(0, 0), P(x, 0), P(Math.min(1, x + e), 1), P(1, 1)],
});
const stopAt = c => Math.max(0.25, 1 - 4 * c.beat);  // where a stop-and-restart goes quiet
// A plays up to x and B is at full level from x on, so B's first beat keeps its punch.
const landAt = (x, c) => ({ a: [P(0, 1), P(x, 1), P(x + c.beat / 16, 0), P(1, 0)], b: [P(0, 0), P(x - c.beat / 32, 0), P(x, 1), P(1, 1)] });
const SW = c => Math.min(0.03, c.beat / 8); // a quick, click-free swap

export const INGREDIENTS = {
  volume: {
    label: 'Volume', color: BLUE, params: ['vol'],
    styles: {
      smooth: { label: 'Smooth crossfade', curves: () => ({ vol: { a: [P(0, 1, 'sinOut'), P(1, 0)], b: [P(0, 0, 'sinIn'), P(1, 1)] } }) },
      overlap: { label: 'Overlap', curves: () => ({ vol: { a: [P(0, 1), P(0.9, 1), P(1, 0)], b: [P(0, 0), P(0.1, 1), P(1, 1)] } }) },
      fadeInOut: { label: 'Fade in, fade out', curves: () => ({ vol: { a: [P(0, 1), P(0.5, 1), P(1, 0)], b: [P(0, 0), P(0.5, 1), P(1, 1)] } }) },
      cutInFadeOut: { label: 'Cut in, fade out', curves: () => ({ vol: { a: [P(0, 1), P(1, 0)], b: flat(1) } }) },
      fadeInCutOut: { label: 'Fade in, cut out', curves: () => ({ vol: { a: [P(0, 1), P(0.995, 1), P(1, 0)], b: [P(0, 0), P(1, 1)] } }) },
      centerCut: { label: 'Center cut', curves: () => ({ vol: { a: [P(0, 1), P(0.497, 1), P(0.503, 0), P(1, 0)], b: [P(0, 0), P(0.497, 0), P(0.503, 1), P(1, 1)] } }) },
      linear: { label: 'Crossfade', curves: () => ({ vol: { a: [P(0, 1), P(1, 0)], b: [P(0, 0), P(1, 1)] } }) },
      // A plays on, stops dead 4 beats before the window ends, and B hits as it ends.
      stopRestart: { label: 'Stop, then restart', gap: 'stop & restart', curves: c => {
        const x = stopAt(c), hit = 1 - c.beat / 16;
        return { vol: { a: [P(0, 1), P(x, 1), P(x + c.beat / 8, 0), P(1, 0)], b: [P(0, 0), P(hit - c.beat / 32, 0), P(hit, 1), P(1, 1)] } };
      } },
      // No pause: B lands where A's next beat would have been, right at the end or halfway.
      swapEnd: { label: 'Swap at the end', gap: 'straight swap', curves: c => ({ vol: landAt(1 - c.beat / 16, c) }) },
      swapHalf: { label: 'Swap halfway', gap: 'pick-up', curves: c => ({ vol: landAt(0.5 - c.beat / 16, c) }) },
      fadeInFastOut: { label: 'Fade in, fast out', curves: () => ({ vol: { a: [P(0, 1), P(0.875, 1, 'sinOut'), P(1, 0)], b: [P(0, 0, 'eased'), P(1, 1)] } }) },
    },
  },
  // Has no card of its own: it hands the bass over when you ask for it (see the Volume sheet's switch).
  eq: {
    hidden: true, label: 'EQ', color: YELLOW, params: ['low', 'mid', 'high'],
    styles: {
      centerSwap: { label: 'Center bass swap', curves: c => ({ low: swap(0.5, SW(c)) }) },
      endSwap: { label: 'End bass swap', curves: c => ({ low: swap(1 - SW(c), SW(c)) }) },
      startSwap: { label: 'Start bass swap', curves: c => ({ low: swap(SW(c), SW(c)) }) },
      threeBand: {
        label: '3-band fade', curves: c => ({
          low: swap(0.5, SW(c)),
          high: { a: [P(0, 1, 'eased'), P(0.75, 0), P(1, 0)], b: [P(0, 0, 'eased'), P(0.5, 1), P(1, 1)] },
          mid: { a: [P(0, 1), P(0.25, 1, 'eased'), P(1, 0)], b: [P(0, 0), P(0.25, 0, 'eased'), P(0.75, 1), P(1, 1)] },
        }),
      },
      quickCut: {
        label: 'Quick bass cut', curves: c => ({
          low: { a: [P(0, 1), P(0.5 - SW(c), 1), P(0.5, 0), P(1, 0)], b: [P(0, 0), P(0.5 + c.beat, 0), P(Math.min(1, 0.5 + c.beat + SW(c)), 1), P(1, 1)] },
        }),
      },
      longCut: {
        label: 'Long bass cut', curves: c => ({
          low: { a: [P(0, 1), P(0.5 - SW(c), 1), P(0.5, 0), P(1, 0)], b: [P(0, 0), P(Math.min(0.97, 0.5 + 4 * c.beat), 0), P(Math.min(1, 0.5 + 4 * c.beat + SW(c)), 1), P(1, 1)] },
        }),
      },
      startFadeOut: {
        label: 'Start fade out', curves: c => ({
          low: { a: [P(0, 1), P(1, 0)], b: [P(0, 0), P(1 - SW(c), 0), P(1, 1)] },
          mid: { a: [P(0, 1), P(1, 0)] },
        }),
      },
      bassFadeOut: {
        label: 'Bass fade out', curves: c => ({ low: { a: [P(0, 1), P(1, 0)], b: [P(0, 0), P(1 - SW(c), 0), P(1, 1)] } }),
      },
      none: { label: 'None', curves: () => ({}) },
    },
  },
  // Cuts a song in and out on the beat. The curve is how deep the cuts go; how fast they come is set
  // per song in tr.chop (see chopOf).
  cut: {
    label: 'Chop', color: YELLOW, params: ['cut'],
    styles: {
      none: { label: 'Off', curves: () => ({}) },
      on: { label: 'Chop', curves: () => ({ cut: { a: [P(0, 0, 'eased'), P(0.25, 1), P(1, 1)], b: [P(0, 1), P(0.75, 1, 'eased'), P(1, 0)] } }) },
    },
  },
  filter: {
    label: 'Filter', color: PURPLE, params: ['lp', 'hp', 'noise'],
    styles: {
      lpOut: { label: 'Low pass filter out', curves: () => ({ lp: { a: [P(0, 1, 'eased'), P(1, 0)] } }) },
      lpIn: { label: 'Low pass filter in', curves: () => ({ lp: { b: [P(0, 0, 'eased'), P(1, 1)] } }) },
      lpInLpOut: { label: 'Low pass in, low pass out', curves: () => ({ lp: { a: [P(0, 1, 'eased'), P(1, 0)], b: [P(0, 0, 'eased'), P(1, 1)] } }) },
      lpInHpOut: { label: 'Low pass in, high pass out', curves: () => ({ hp: { a: [P(0, 0, 'eased'), P(1, 1)] }, lp: { b: [P(0, 0, 'eased'), P(1, 1)] } }) },
      hpOut: { label: 'High pass filter out', curves: () => ({ hp: { a: [P(0, 0, 'eased'), P(1, 1)] } }) },
      hpIn: { label: 'High pass filter in', curves: () => ({ hp: { b: [P(0, 1, 'eased'), P(1, 0)] } }) },
      hpInHpOut: { label: 'High pass in, high pass out', curves: () => ({ hp: { a: [P(0, 0, 'eased'), P(1, 1)], b: [P(0, 1, 'eased'), P(1, 0)] } }) },
      hpInLpOut: { label: 'High pass in, low pass out', curves: () => ({ lp: { a: [P(0, 1, 'eased'), P(1, 0)] }, hp: { b: [P(0, 1, 'eased'), P(1, 0)] } }) },
      hpHalfOut: { label: 'High pass half out', curves: () => ({ hp: { a: [P(0, 0, 'eased'), P(0.5, hpY(600)), P(1, hpY(600))] } }) },
      noiseOut: { label: 'Noise out end', curves: () => ({ noise: { a: [P(0, 0, 'sinOut'), P(0.995, 1), P(1, 0)] } }) },
      none: { label: 'None', curves: () => ({}) },
    },
  },
  // A real room on either song, as much of it as the curve says. Its size is in tr.reverb (see reverbOf).
  reverb: {
    label: 'Reverb', color: MAGENTA, params: ['rev'],
    styles: {
      revOut: { label: 'Reverb out', curves: () => ({ rev: { a: [P(0, 0, 'eased'), P(1, 1)] } }) },
      revIn: { label: 'Reverb in', curves: () => ({ rev: { b: [P(0, 1, 'eased'), P(1, 0)] } }) },
      revInOut: { label: 'Reverb in, reverb out', curves: () => ({ rev: { a: [P(0, 0, 'eased'), P(1, 1)], b: [P(0, 1, 'eased'), P(1, 0)] } }) },
      revEnd: { label: 'Wash at the end', curves: () => ({ rev: { a: [P(0, 0), P(0.7, 0, 'eased'), P(1, 1)] } }) },
      none: { label: 'None', curves: () => ({}) },
    },
  },
  // Effects stay out of the way: no bass in them, well below the song, and gone within about a second.
  // Echo and Room catch only A's last beat before it drops out (see resolveCurves). `was` marks the
  // names older mixes use; they play as the new effect of that kind.
  effect: {
    label: 'Effects', color: PURPLE, params: ['fx', 'dry'],
    styles: {
      none: { label: 'Off', curves: () => ({}) },
      echo: { label: 'Echo the last beat', fx: { kind: 'echo', beats: 0.5 }, curves: () => ({}) },
      room: { label: 'Short room', fx: { kind: 'room' }, curves: () => ({}) },
      gate: { was: 'gate', label: 'Beat gate', fx: { kind: 'gate', beats: 0.5 }, curves: () => ({ fx: { a: [P(0, 0), P(0.25, 0, 'eased'), P(0.75, 1), P(1, 1)] } }) },
      reverbOutCenter: { was: 'room', label: 'Short room', fx: { kind: 'room' }, curves: () => ({ dry: { a: [P(0, 1), P(0.497, 1), P(0.503, 0), P(1, 0)] } }) },
      ...Object.fromEntries([['reverbCutEnd'], ['reverbOutEnd'], ['reverbLastBeat'], ['delayHalfCut', 0.5], ['delayThreeQCut', 0.75], ['echoHalfCut', 0.5], ['echoHalfOut', 0.5], ['echoThreeQCut', 0.75], ['echoThreeQOut', 0.75], ['echoOneCut', 1], ['echoOneOut', 1]]
        .map(([k, beats]) => [k, { was: beats ? 'echo' : 'room', label: beats ? 'Echo the last beat' : 'Short room', fx: beats ? { kind: 'echo', beats } : { kind: 'room' }, curves: () => ({}) }])),
    },
  },
  loop: {
    label: 'Loop', color: '#8fd6a0', params: [],
    styles: {
      none: { label: 'None', loop: null, curves: () => ({}) },
      l1: { label: '1-beat loop', loop: { beats: 1 }, curves: () => ({}) },
      l2: { label: '2-beat loop', loop: { beats: 2 }, curves: () => ({}) },
      l4: { label: '4-beat loop', loop: { beats: 4 }, curves: () => ({}) },
      l8: { label: '8-beat loop', loop: { beats: 8 }, curves: () => ({}) },
      l16: { label: '16-beat loop', loop: { beats: 16 }, curves: () => ({}) },
      halving: { label: 'Loop halving', loop: { beats: 4, halving: true }, curves: () => ({}) },
      custom: { label: 'Custom loop', loop: { beats: 4 }, curves: () => ({}) },   // its settings are in tr.loop (see loopOf)
    },
  },
  // Stems: each deck's drums, bass, vocals and other parts get their own volume (see stems.js).
  stems: {
    label: 'Stems', color: TEAL, params: STEM_KEYS,
    styles: {
      none: { label: 'None', curves: () => ({}) },
      drumsFirst: {
        label: "B's drums first", curves: () => {
          const late = [P(0, 0), P(0.5, 0, 'eased'), P(0.75, 1), P(1, 1)];
          return { sBass: { b: late }, sVox: { b: late }, sOther: { b: late }, sDrums: { a: [P(0, 1), P(0.5, 1, 'eased'), P(0.75, 0), P(1, 0)] } };
        },
      },
      vocalSwap: {
        label: 'Vocal swap', curves: () => ({
          sVox: { a: [P(0, 1, 'eased'), P(0.5, 0), P(1, 0)], b: [P(0, 0), P(0.5, 0, 'eased'), P(0.625, 1), P(1, 1)] },
        }),
      },
      acapellaOut: {
        label: 'Acapella out', curves: () => {
          const out = [P(0, 1, 'eased'), P(0.25, 0), P(1, 0)];
          return { sDrums: { a: out }, sBass: { a: out }, sOther: { a: out }, sVox: { b: [P(0, 0), P(0.97, 0), P(1, 1)] } };
        },
      },
      instrumentalIn: { label: 'Instrumental in', curves: () => ({ sVox: { b: [P(0, 0), P(0.97, 0), P(1, 1)] } }) },
      bassSwap: { label: 'Bass swap', curves: c => ({ sBass: swap(0.5, SW(c)) }) }, // A's bass stem out, B's in, on the middle downbeat
      rhythmSwap: { label: 'Drum & bass swap', curves: c => ({ sDrums: swap(0.5, SW(c)), sBass: swap(0.5, SW(c)) }) },
      drumsOut: { label: "A's drums out", curves: () => ({ sDrums: { a: [P(0, 1, 'eased'), P(0.5, 0), P(1, 0)] } }) },
    },
  },
};
export const ING_KEYS = Object.keys(INGREDIENTS);
export const DEFAULT_STYLES = { volume: 'swapEnd', eq: 'none', filter: 'none', effect: 'none', loop: 'none', stems: 'none' };   // a cut: no fade, no effects

// ---------- presets ----------
// Named recipes. A transition's preset is derived from its styles, never stored.
export const PRESETS = [
  { key: 'smooth', label: 'Smooth fade', styles: { volume: 'smooth', eq: 'centerSwap', filter: 'none', effect: 'none', stems: 'none' } },
  { key: 'lift', label: 'Lift', styles: { volume: 'overlap', eq: 'endSwap', filter: 'lpInHpOut', effect: 'none', stems: 'none' } },
  { key: 'blend', label: 'Blend', styles: { volume: 'overlap', eq: 'threeBand', filter: 'none', effect: 'none', stems: 'none' } },
  { key: 'bloom', label: 'Bloom', styles: { volume: 'overlap', eq: 'centerSwap', filter: 'lpIn', effect: 'none', stems: 'none' } },
  { key: 'thaw', label: 'Thaw', styles: { volume: 'fadeInOut', eq: 'centerSwap', filter: 'hpIn', effect: 'none', stems: 'none' } },
  { key: 'drop', label: 'Drop', styles: { volume: 'centerCut', eq: 'none', filter: 'none', effect: 'none', stems: 'none' } },
  { key: 'wash', label: 'Wash', styles: { volume: 'smooth', eq: 'threeBand', filter: 'none', effect: 'room', stems: 'none' } },
  { key: 'surge', label: 'Surge', styles: { volume: 'fadeInFastOut', eq: 'endSwap', filter: 'noiseOut', effect: 'none', stems: 'none' } },
  { key: 'trail', label: 'Trail', styles: { volume: 'fadeInCutOut', eq: 'bassFadeOut', filter: 'none', effect: 'echo', stems: 'none' } },
  { key: 'restart', label: 'Stop & restart', styles: { volume: 'stopRestart', eq: 'none', filter: 'none', effect: 'room', stems: 'none' } },
  { key: 'swap', label: 'Straight swap', styles: { volume: 'swapEnd', eq: 'none', filter: 'none', effect: 'none', stems: 'none' } },
  { key: 'pickup', label: 'Pick-up', styles: { volume: 'swapHalf', eq: 'endSwap', filter: 'none', effect: 'none', stems: 'none' } },
  // Stem moves.
  { key: 'stemDrums', stems: true, label: 'Drums first', styles: { volume: 'overlap', eq: 'none', filter: 'none', effect: 'none', stems: 'drumsFirst' } },
  { key: 'stemVocal', stems: true, label: 'Vocal swap', styles: { volume: 'overlap', eq: 'centerSwap', filter: 'none', effect: 'none', stems: 'vocalSwap' } },
  { key: 'stemAcapella', stems: true, label: 'Acapella', styles: { volume: 'overlap', eq: 'none', filter: 'none', effect: 'none', stems: 'acapellaOut' } },
  { key: 'stemSwap', stems: true, label: 'Stem swap', styles: { volume: 'overlap', eq: 'none', filter: 'none', effect: 'none', stems: 'rhythmSwap' } },
  { key: 'stemInst', stems: true, label: 'Instrumental in', styles: { volume: 'smooth', eq: 'centerSwap', filter: 'none', effect: 'none', stems: 'instrumentalIn' } },
];
export const presetByKey = k => PRESETS.find(p => p.key === k);

// The preset whose recipe matches these styles (loop must be off), or null.
export function matchPreset(styles) {
  if ((styles.loop || 'none') !== 'none') return null;
  const now = { ...styles, effect: effectKey(styles.effect) };
  return PRESETS.find(p => ING_KEYS.every(k => k === 'loop' || (p.styles[k] ?? 'none') === (now[k] ?? 'none'))) || null;
}

// What the chip between two songs says.
export function transitionLabel(tr) {
  if (tr.auto) return 'Cut';
  if (hasCustomCurves(tr)) return 'Custom';
  return matchPreset(tr.styles)?.label || 'Custom';
}
export const hasCustomCurves = tr => !!tr.curves && Object.keys(tr.curves).length > 0;

// ---------- resolving curves ----------
// The window's beat count decides how long quick swaps are.
export function windowBeats(tr) { return tr.bars ? tr.bars * 4 : 8; }

// Stock curves for every param on both decks.
export function stockCurves(styles, beats = 32) {
  const ctx = { beat: 1 / Math.max(1, beats) };
  const out = {};
  for (const k of PARAM_KEYS) out[k] = { a: flat(PARAMS[k].neutral), b: flat(PARAMS[k].neutral) };
  for (const ing of ING_KEYS) {
    const st = INGREDIENTS[ing].styles[styles[ing]] || INGREDIENTS[ing].styles.none || Object.values(INGREDIENTS[ing].styles)[0];
    const c = st.curves(ctx);
    for (const [k, sides] of Object.entries(c)) {
      if (sides.a) out[k].a = sides.a;
      if (sides.b) out[k].b = sides.b;
    }
  }
  return out;
}

// Final curves: stock, with any hand-drawn overrides on top.
export function resolveCurves(tr) {
  const beats = windowBeats(tr), out = stockCurves(tr.styles, beats), kind = effectOf(tr)?.kind;
  if (kind === 'echo' || kind === 'room') {
    // The send opens for one beat, ending where A drops below half volume.
    const vol = tr.curves?.vol?.a || out.vol.a, b = 1 / beats;
    let x = 1;
    while (x > 0 && evalCurve(vol, x) < 0.5) x -= b / 8;
    x = Math.max(b / 2, Math.min(1 - b / 16, x));
    out.fx.a = [P(0, 0), P(Math.max(0, x - 1.1 * b), 0), P(Math.max(0, x - b), 1), P(x, 1), P(Math.min(1, x + b / 16), 0), P(1, 0)];
  }
  if (tr.curves) {
    for (const [k, sides] of Object.entries(tr.curves)) {
      if (!out[k]) continue;
      if (sides.a) out[k].a = sides.a;
      if (sides.b) out[k].b = sides.b;
    }
  }
  const chop = chopOf(tr);
  for (const s of ['a', 'b']) if (!chop?.[s]) out.cut[s] = flat(0);
  return out;
}

// True when this side of the window changes any stem's level (so playback needs the split).
export function usesStems(curves, side) {
  return STEM_KEYS.some(k => curves[k][side].some(p => Math.abs(p.v - 1) > 1e-6));
}

// The name of a hand-over where the songs never overlap (A stops, then B starts), or undefined.
export const gapName = tr => INGREDIENTS.volume.styles[tr?.styles?.volume]?.gap;
export const hasGap = tr => !!gapName(tr);
// tr.fx holds your settings: { amount: 0..1, beats: echo or gate step }.
export const FX_AMOUNT = 0.4;
export const effectKey = k => INGREDIENTS.effect.styles[k]?.was || k || 'none';
export function effectOf(tr) {
  const fx = INGREDIENTS.effect.styles[tr.styles.effect]?.fx;
  if (!fx) return null;
  const n = (v, d, lo, hi) => (Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d);
  return { ...fx, amount: n(tr.fx?.amount, FX_AMOUNT, 0, 1), beats: n(tr.fx?.beats, fx.beats ?? 0, 0.125, 2) };
}

// ---------- chops ----------
// How fast each song is chopped: one cut every this many beats, 0 for not at all. Null when off.
export const CHOPS = [0, 1, 0.5, 0.25, 0.125];
export function chopOf(tr) {
  if (tr.styles.cut !== 'on') return null;
  const c = s => { const v = tr.chop?.[s]; return v > 0 ? Math.max(0.0625, Math.min(4, v)) : 0; };
  return { a: c('a'), b: c('b') };
}
export function setChop(tr, side, beats) {
  const now = { a: 0, b: 0, ...chopOf(tr), [side]: beats };
  if (!beats && tr.curves?.cut) { delete tr.curves.cut[side]; if (!Object.keys(tr.curves.cut).length) delete tr.curves.cut; }
  tr.styles = { ...tr.styles, cut: now.a || now.b ? 'on' : 'none' };
  if (now.a || now.b) tr.chop = now; else delete tr.chop;
  tr.auto = false;
}
// How open a chop is at x (0..1 through one cut) with edges e long: open first, so the beat itself is heard.
export const chopGate = (x, e) => 1 - Math.min(1, Math.max(0, (x - 0.5) / e)) * Math.min(1, Math.max(0, (1 - x) / e));

// ---------- reverb ----------
// tr.reverb.size: 0 (small room) to 1 (hall). fb is what each pass through the room keeps, tail the seconds it rings.
export const REV_SIZE = 0.5;
export function reverbOf(tr) {
  const s = tr.reverb?.size, size = Number.isFinite(s) ? clamp01(s) : REV_SIZE, room = 0.1 + 0.8 * size, fb = 0.7 + 0.28 * room;
  return { size, room, fb, tail: 0.0307 * 60 / (-20 * Math.log10(fb)) };
}

// ---------- loops ----------
// A loop on the outgoing song, in its beats: { beats: length, start: where in the window it begins,
// times: passes before A plays on (null: until the window ends), halving: gets shorter as it goes }.
const NAMED_LOOPS = { 1: 'l1', 2: 'l2', 4: 'l4', 8: 'l8', 16: 'l16' };
export function loopOf(tr) {
  if (tr.styles.loop !== 'custom') return INGREDIENTS.loop.styles[tr.styles.loop]?.loop || null;
  const l = tr.loop || {}, beats = Math.max(0.125, Math.min(64, l.beats || 4));
  return { beats, start: Math.max(0, l.start || 0), times: l.times > 0 ? Math.round(l.times) : null, halving: !!l.halving };
}
export function setLoop(tr, loop) {
  const plain = loop && !(loop.start > 0) && !loop.times && !loop.halving && NAMED_LOOPS[loop.beats];
  delete tr.loop;
  tr.styles = { ...tr.styles, loop: !loop ? 'none' : plain || 'custom' };
  if (loop && !plain) tr.loop = { beats: loop.beats, start: loop.start || 0, times: loop.times || null, halving: !!loop.halving };
  tr.auto = false;
}
// The incoming song's loop, in seconds of that song: { s: where it starts, len, times: how often it plays
// (null: until the mix ends) }. It can be anywhere from where the song comes in. The song then carries on
// from the loop's end, so everything after it comes later.
export const MIN_LOOP = 0.05, MAX_LOOP = 60;
export function loopBOf(tr) {
  const l = tr?.loopB;
  return l ? { s: Math.max(0, l.s), len: Math.max(MIN_LOOP, Math.min(MAX_LOOP, l.len)), times: l.times > 0 ? Math.round(l.times) : null } : null;
}
export function setLoopB(tr, l) {
  if (l) tr.loopB = { s: l.s, len: l.len, times: l.times || null }; else delete tr.loopB;
  tr.auto = false;
}
export const beatsLabel = b => ({ 0.125: '⅛', 0.25: '¼', 0.5: '½', 0.75: '¾', 1.5: '1½' }[b] || String(Math.round(b * 100) / 100));
// What plays through a window of `total` beats: [from, to, length, source] where the song's beat at x
// is source + (x - from) % length. Outside the loop the length is infinite: A just plays.
export function loopPlan(loop, total) {
  if (loop.plan) return loop.plan.map(p => [...p]);          // made live, with the loop buttons (see mixLoop)
  const out = [], s = Math.min(loop.start || 0, total), end = loop.times ? Math.min(total, s + loop.times * loop.beats) : total;
  if (s > 0) out.push([0, s, Infinity, 0]);
  const min = Math.min(0.25, loop.beats);
  let a = s, L = loop.beats;
  while (a < end - 1e-9) {
    const last = !loop.halving || L <= min + 1e-9, span = last ? end - a : Math.max(L, (end - a) / 2);
    out.push([a, Math.min(end, a + span), L, s]);
    a += span; L = Math.max(min, L / 2);
  }
  if (end < total - 1e-9) out.push([end, total, Infinity, s + loop.beats]);
  return out;
}

// ---------- edits ----------
export function setStyle(tr, ing, style) {
  tr.styles = { ...tr.styles, [ing]: style };
  if (ing === 'loop') delete tr.loop;
  if (ing === 'effect') delete tr.fx;
  if (ing === 'cut') { delete tr.chop; if (style === 'on') tr.chop = { a: 0.5, b: 0.5 }; }
  if (ing === 'reverb' && style === 'none') delete tr.reverb;
  if (tr.curves) for (const k of INGREDIENTS[ing].params) delete tr.curves[k]; // a new style drops hand-drawn curves
  tr.auto = false;
}
export function applyPreset(tr, key) {
  const p = presetByKey(key);
  tr.styles = { ...p.styles, loop: 'none' };
  delete tr.loop; delete tr.fx; delete tr.chop; delete tr.reverb;
  tr.curves = {};
  tr.auto = false;
}
export function setCurve(tr, key, side, pts) {
  tr.curves = tr.curves || {};
  tr.curves[key] = { ...(tr.curves[key] || {}), [side]: pts };
  tr.auto = false;
}

// ---------- validation ----------
const MAX_WINDOW = 600;   // seconds: longer than any window that fits in a song
export function validCurve(pts) {
  if (!Array.isArray(pts) || pts.length < 2) return false;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (!p || !Number.isFinite(p.t) || !Number.isFinite(p.v) || p.v < 0 || p.v > 1 || p.t < 0 || p.t > 1) return false;
    if (i && p.t < pts[i - 1].t) return false;
    if (p.seg && !SEGS[p.seg]) return false;
  }
  return pts[0].t === 0 && pts[pts.length - 1].t === 1;
}
export function validateTransition(tr) {
  const errs = [];
  if (!tr || typeof tr !== 'object') return ['not an object'];
  if (!Number.isFinite(tr.aOut) || tr.aOut < 0) errs.push('aOut');
  // Below 0, B's file starts partway through the window.
  if (!Number.isFinite(tr.bIn) || tr.bIn < -MAX_WINDOW) errs.push('bIn');
  if (tr.bars != null && !(tr.bars > 0 && tr.bars <= MAX_WINDOW)) errs.push('length');   // any length, also part of a bar
  if ((tr.bars == null || tr.seconds != null) && !(tr.seconds > 0 && tr.seconds <= MAX_WINDOW)) errs.push('seconds');
  for (const ing of ING_KEYS) if (!INGREDIENTS[ing].styles[tr.styles?.[ing] ?? (['stems', 'cut', 'reverb'].includes(ing) ? 'none' : undefined)]) errs.push('style ' + ing);
  if (tr.styles?.loop === 'custom' && !(tr.loop?.beats >= 0.125 && tr.loop.beats <= 64)) errs.push('loop length');
  if (tr.loopB && !(tr.loopB.s >= 0 && tr.loopB.len >= MIN_LOOP && tr.loopB.len <= MAX_LOOP && (tr.loopB.times == null || tr.loopB.times >= 1 && tr.loopB.times <= 64))) errs.push('loop on the next song');
  for (const [k, sides] of Object.entries(tr.curves || {})) {
    if (!PARAMS[k]) { errs.push('curve ' + k); continue; }
    for (const s of ['a', 'b']) if (sides[s] && !validCurve(sides[s])) errs.push(`curve ${k}.${s}`);
  }
  return errs;
}

export const cloneTr = tr => JSON.parse(JSON.stringify(tr));

// ---------- migration from Seam's first version ----------
// v1 stored lanes {vol, low, mid, high, filter, echo} with {t, v} points and lengthBeats.
const OLD_PRESET = { crossfade: 'smooth', bassSwap: 'smooth', filterOut: 'lift', filterIn: 'bloom', echoOut: 'trail', cut: 'drop' };
export function migrateTransition(tr) {
  if (tr.v === 2) {
    if (tr.styles && !tr.styles.stems) tr.styles.stems = 'none'; // saved before stems existed
    return tr;
  }
  const beats = tr.lengthBeats || 32;
  const out = { v: 2, aOut: tr.aOut, bIn: tr.bIn, bars: beats / 4, tempoMatch: tr.sync !== false, auto: false, styles: { ...DEFAULT_STYLES, volume: 'smooth', eq: 'centerSwap' }, curves: {} };
  const p = presetByKey(OLD_PRESET[tr.preset] || 'smooth');
  out.styles = { ...p.styles, loop: 'none' };
  if (tr.lanes) {
    const L = tr.lanes;
    const map = (pts, f) => pts.map(q => ({ t: q.t, v: clamp01(f(q.v)) }));
    for (const k of ['vol', 'low', 'mid', 'high']) if (L[k]) out.curves[k] = { a: map(L[k].a, v => v), b: map(L[k].b, v => v) };
    if (L.filter) {
      out.curves.lp = { a: map(L.filter.a, v => (v < 0.5 ? v * 2 : 1)), b: map(L.filter.b, v => (v < 0.5 ? v * 2 : 1)) };
      out.curves.hp = { a: map(L.filter.a, v => (v > 0.5 ? (v - 0.5) * 2 : 0)), b: map(L.filter.b, v => (v > 0.5 ? (v - 0.5) * 2 : 0)) };
    }
    if (L.echo && L.echo.a.some(q => q.v > 0.01)) { out.styles.effect = 'echo'; out.curves.fx = { a: map(L.echo.a, v => v) }; }
    // The old app always stored lanes. Keep them as hand-drawn curves only if the user had changed them.
    const stock = LEGACY[tr.preset]?.make();
    if (stock && JSON.stringify(stock) === JSON.stringify(L)) out.curves = {};
  }
  return out;
}
