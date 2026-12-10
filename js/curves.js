// Transition model: six ingredients (volume, EQ, filter, effect, loop, stems), each set to a
// named style. A style produces stock automation curves; the user can hand-edit any
// parameter's curve, which is then stored as an override. Presets are recipes of styles.
//
// A curve is a list of points {t, v, seg?}: t is 0..1 across the overlap window, v is 0..1,
// and seg says how the segment that STARTS at the point is drawn ('linear' by default,
// 'eased' = S-curve, 'sinIn' / 'sinOut' = equal-power quarter-sine shapes).

import { PRESETS as LEGACY } from './legacy-presets.js';

const clamp01 = v => Math.max(0, Math.min(1, v));
const P = (t, v, seg) => (seg ? { t, v, seg } : { t, v });
const flat = v => [P(0, v), P(1, v)];

export const SEGS = {
  linear: u => u,
  eased: u => u * u * (3 - 2 * u),
  sinIn: u => Math.sin(u * Math.PI / 2),        // fast start, slow finish
  sinOut: u => 1 - Math.cos(u * Math.PI / 2),   // slow start, fast finish
};

export function evalCurve(pts, t) {
  if (t <= pts[0].t) return pts[0].v;
  for (let i = 1; i < pts.length; i++) {
    if (t <= pts[i].t) {
      const a = pts[i - 1], b = pts[i];
      const d = b.t - a.t;
      if (d <= 0) return b.v;
      const f = SEGS[a.seg] || SEGS.linear;
      return a.v + (b.v - a.v) * f((t - a.t) / d);
    }
  }
  return pts[pts.length - 1].v;
}

// ---------- parameters ----------
// Every automatable parameter, its neutral value, which decks it applies to and its colour.
export const BLUE = '#5aa9ff', YELLOW = '#f2c94c', PURPLE = '#b48cff', TEAL = '#36d6c3';
export const PARAMS = {
  vol: { label: 'Volume', neutral: 1, decks: 'ab', ing: 'volume', color: BLUE },
  low: { label: 'Bass', neutral: 1, decks: 'ab', ing: 'eq', color: YELLOW },
  mid: { label: 'Mids', neutral: 1, decks: 'ab', ing: 'eq', color: YELLOW },
  high: { label: 'Treble', neutral: 1, decks: 'ab', ing: 'eq', color: YELLOW },
  lp: { label: 'Low-pass', neutral: 1, decks: 'ab', ing: 'filter', color: PURPLE },
  hp: { label: 'High-pass', neutral: 0, decks: 'ab', ing: 'filter', color: PURPLE },
  noise: { label: 'Noise', neutral: 0, decks: 'a', ing: 'filter', color: PURPLE },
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
      fadeInFastOut: { label: 'Fade in, fast out', curves: () => ({ vol: { a: [P(0, 1), P(0.875, 1, 'sinOut'), P(1, 0)], b: [P(0, 0, 'eased'), P(1, 1)] } }) },
    },
  },
  eq: {
    label: 'EQ', color: YELLOW, params: ['low', 'mid', 'high'],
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
  effect: {
    label: 'Effects', color: PURPLE, params: ['fx', 'dry'],
    styles: {
      reverbOutCenter: { label: 'Reverb out center', fx: { kind: 'reverb', tail: true }, curves: () => ({ fx: { a: [P(0, 0, 'eased'), P(0.5, 1), P(1, 1)] }, dry: { a: [P(0, 1), P(0.497, 1), P(0.503, 0), P(1, 0)] } }) },
      reverbCutEnd: { label: 'Reverb cut end', fx: { kind: 'reverb', tail: false }, curves: () => ({ fx: { a: [P(0, 0, 'eased'), P(1, 1)] } }) },
      reverbOutEnd: { label: 'Reverb out end', fx: { kind: 'reverb', tail: true }, curves: () => ({ fx: { a: [P(0, 0, 'eased'), P(1, 1)] } }) },
      delayHalfCut: { label: 'Delay ½ cut end', fx: { kind: 'delay', beats: 0.5, tail: false }, curves: () => ({ fx: { a: [P(0, 0), P(1, 1)] } }) },
      delayThreeQCut: { label: 'Delay ¾ cut end', fx: { kind: 'delay', beats: 0.75, tail: false }, curves: () => ({ fx: { a: [P(0, 0), P(1, 1)] } }) },
      echoHalfCut: { label: 'Echo ½ cut end', fx: { kind: 'echo', beats: 0.5, tail: false }, curves: () => ({ fx: { a: [P(0, 0), P(1, 1)] } }) },
      echoHalfOut: { label: 'Echo ½ out end', fx: { kind: 'echo', beats: 0.5, tail: true }, curves: () => ({ fx: { a: [P(0, 0), P(1, 1)] } }) },
      echoThreeQCut: { label: 'Echo ¾ cut end', fx: { kind: 'echo', beats: 0.75, tail: false }, curves: () => ({ fx: { a: [P(0, 0), P(1, 1)] } }) },
      echoThreeQOut: { label: 'Echo ¾ out end', fx: { kind: 'echo', beats: 0.75, tail: true }, curves: () => ({ fx: { a: [P(0, 0), P(1, 1)] } }) },
      echoOneCut: { label: 'Echo 1 cut end', fx: { kind: 'echo', beats: 1, tail: false }, curves: () => ({ fx: { a: [P(0, 0), P(1, 1)] } }) },
      echoOneOut: { label: 'Echo 1 out end', fx: { kind: 'echo', beats: 1, tail: true }, curves: () => ({ fx: { a: [P(0, 0), P(1, 1)] } }) },
      none: { label: 'None', curves: () => ({}) },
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
      // Clashing keys, beat-matched: the drums carry the mix while the harmony hands over with no
      // overlap. A's bass, vocals and other leave by the middle, B's drums come in early, and
      // B's bass, vocals and other only arrive once A's are gone.
      keySafe: {
        label: 'Key-safe swap', curves: () => {
          const aOut = [P(0, 1, 'eased'), P(0.45, 0), P(1, 0)], bIn = [P(0, 0), P(0.5, 0, 'eased'), P(0.7, 1), P(1, 1)];
          return { sBass: { a: aOut, b: bIn }, sVox: { a: aOut, b: bIn }, sOther: { a: aOut, b: bIn },
            sDrums: { a: [P(0, 1), P(0.6, 1, 'eased'), P(0.85, 0), P(1, 0)], b: [P(0, 0, 'eased'), P(0.3, 1), P(1, 1)] } };
        },
      },
      // For songs that can't be beat-matched: A's drums and bass leave before B's arrive, so two
      // beats never play over each other; A's vocal hands over to B's at the end.
      handover: {
        label: 'Stem handover', curves: () => ({
          sDrums: { a: [P(0, 1, 'eased'), P(0.35, 0), P(1, 0)], b: [P(0, 0), P(0.5, 0, 'eased'), P(0.62, 1), P(1, 1)] },
          sBass: { a: [P(0, 1, 'eased'), P(0.4, 0), P(1, 0)], b: [P(0, 0), P(0.55, 0, 'eased'), P(0.67, 1), P(1, 1)] },
          sVox: { a: [P(0, 1), P(0.5, 1, 'eased'), P(0.78, 0), P(1, 0)], b: [P(0, 0), P(0.8, 0, 'eased'), P(1, 1)] },
          sOther: { a: [P(0, 1), P(0.55, 1, 'eased'), P(1, 0)], b: [P(0, 0, 'eased'), P(0.5, 1), P(1, 1)] },
        }),
      },
    },
  },
};
export const ING_KEYS = Object.keys(INGREDIENTS);
export const DEFAULT_STYLES = { volume: 'smooth', eq: 'centerSwap', filter: 'none', effect: 'none', loop: 'none', stems: 'none' };

// ---------- presets ----------
// Named recipes. A transition's preset is derived from its styles, never stored.
export const PRESETS = [
  { key: 'smooth', label: 'Smooth fade', styles: { volume: 'smooth', eq: 'centerSwap', filter: 'none', effect: 'none', stems: 'none' } },
  { key: 'lift', label: 'Lift', styles: { volume: 'overlap', eq: 'endSwap', filter: 'lpInHpOut', effect: 'none', stems: 'none' } },
  { key: 'blend', label: 'Blend', styles: { volume: 'overlap', eq: 'threeBand', filter: 'none', effect: 'none', stems: 'none' } },
  { key: 'bloom', label: 'Bloom', styles: { volume: 'overlap', eq: 'centerSwap', filter: 'lpIn', effect: 'none', stems: 'none' } },
  { key: 'thaw', label: 'Thaw', styles: { volume: 'fadeInOut', eq: 'centerSwap', filter: 'hpIn', effect: 'none', stems: 'none' } },
  { key: 'drop', label: 'Drop', styles: { volume: 'centerCut', eq: 'none', filter: 'none', effect: 'none', stems: 'none' } },
  { key: 'wash', label: 'Wash', styles: { volume: 'smooth', eq: 'threeBand', filter: 'none', effect: 'reverbOutEnd', stems: 'none' } },
  { key: 'surge', label: 'Surge', styles: { volume: 'fadeInFastOut', eq: 'endSwap', filter: 'noiseOut', effect: 'none', stems: 'none' } },
  { key: 'trail', label: 'Trail', styles: { volume: 'fadeInCutOut', eq: 'bassFadeOut', filter: 'none', effect: 'echoThreeQOut', stems: 'none' } },
  // Stem moves.
  { key: 'stemDrums', stems: true, label: 'Drums first', styles: { volume: 'overlap', eq: 'none', filter: 'none', effect: 'none', stems: 'drumsFirst' } },
  { key: 'stemVocal', stems: true, label: 'Vocal swap', styles: { volume: 'overlap', eq: 'centerSwap', filter: 'none', effect: 'none', stems: 'vocalSwap' } },
  { key: 'stemAcapella', stems: true, label: 'Acapella', styles: { volume: 'overlap', eq: 'none', filter: 'none', effect: 'none', stems: 'acapellaOut' } },
  { key: 'stemSwap', stems: true, label: 'Stem swap', styles: { volume: 'overlap', eq: 'none', filter: 'none', effect: 'none', stems: 'rhythmSwap' } },
  { key: 'stemKeySafe', stems: true, label: 'Key-safe', styles: { volume: 'overlap', eq: 'none', filter: 'none', effect: 'none', stems: 'keySafe' } },
  { key: 'stemHandover', stems: true, label: 'Handover', styles: { volume: 'overlap', eq: 'none', filter: 'none', effect: 'none', stems: 'handover' } },
  { key: 'stemInst', stems: true, label: 'Instrumental in', styles: { volume: 'smooth', eq: 'centerSwap', filter: 'none', effect: 'none', stems: 'instrumentalIn' } },
];
export const presetByKey = k => PRESETS.find(p => p.key === k);

// The preset whose recipe matches these styles (loop must be off), or null.
export function matchPreset(styles) {
  if ((styles.loop || 'none') !== 'none') return null;
  return PRESETS.find(p => ING_KEYS.every(k => k === 'loop' || p.styles[k] === (styles[k] ?? 'none'))) || null;
}

// What the chip between two songs says.
export function transitionLabel(tr) {
  if (tr.auto) return 'Auto';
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
  const out = stockCurves(tr.styles, windowBeats(tr));
  if (tr.curves) {
    for (const [k, sides] of Object.entries(tr.curves)) {
      if (!out[k]) continue;
      if (sides.a) out[k].a = sides.a;
      if (sides.b) out[k].b = sides.b;
    }
  }
  return out;
}

// True when this side of the window changes any stem's level (so playback needs the split).
export function usesStems(curves, side) {
  return STEM_KEYS.some(k => curves[k][side].some(p => Math.abs(p.v - 1) > 1e-6));
}

export function effectOf(tr) { return INGREDIENTS.effect.styles[tr.styles.effect]?.fx || null; }
export function loopOf(tr) { return INGREDIENTS.loop.styles[tr.styles.loop]?.loop || null; }

// ---------- edits ----------
export function setStyle(tr, ing, style) {
  tr.styles = { ...tr.styles, [ing]: style };
  if (tr.curves) for (const k of INGREDIENTS[ing].params) delete tr.curves[k]; // a new style drops hand-drawn curves
  tr.auto = false;
}
export function applyPreset(tr, key) {
  const p = presetByKey(key);
  tr.styles = { ...p.styles, loop: 'none' };
  tr.curves = {};
  tr.auto = false;
}
export function setCurve(tr, key, side, pts) {
  tr.curves = tr.curves || {};
  tr.curves[key] = { ...(tr.curves[key] || {}), [side]: pts };
  tr.auto = false;
}

// ---------- validation ----------
export const BAR_OPTIONS = [1, 2, 4, 8, 12, 16];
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
  if (!Number.isFinite(tr.bIn) || tr.bIn < 0) errs.push('bIn');
  if (tr.bars != null && !BAR_OPTIONS.includes(tr.bars)) errs.push('bars must be one of ' + BAR_OPTIONS.join(', '));
  if (tr.bars == null && !(tr.seconds > 0 && tr.seconds <= 30)) errs.push('seconds');
  if (tr.seconds != null && !(tr.seconds > 0 && tr.seconds <= 30)) errs.push('seconds');
  for (const ing of ING_KEYS) if (!INGREDIENTS[ing].styles[tr.styles?.[ing] ?? (ing === 'stems' ? 'none' : undefined)]) errs.push('style ' + ing);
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
  const bars = BAR_OPTIONS.reduce((b, n) => (Math.abs(n * 4 - beats) < Math.abs(b * 4 - beats) ? n : b), 8);
  const out = { v: 2, aOut: tr.aOut, bIn: tr.bIn, bars, tempoMatch: tr.sync !== false, auto: false, styles: { ...DEFAULT_STYLES }, curves: {} };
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
    if (L.echo && L.echo.a.some(q => q.v > 0.01)) { out.styles.effect = 'echoThreeQOut'; out.curves.fx = { a: map(L.echo.a, v => v) }; }
    // The old app always stored lanes. Keep them as hand-drawn curves only if the user had changed them.
    const stock = LEGACY[tr.preset]?.make();
    if (stock && JSON.stringify(stock) === JSON.stringify(L)) out.curves = {};
  }
  return out;
}
