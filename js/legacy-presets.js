// Seam v1 transition presets, kept only to recognise untouched transitions when migrating old mixes.
const flat = v => [{ t: 0, v }, { t: 1, v }];
const pts = (...pairs) => pairs.map(([t, v]) => ({ t, v }));
const E = 0.004;

function base() {
  return {
    vol: { a: pts([0, 1], [1, 0]), b: pts([0, 0], [1, 1]) },
    low: { a: flat(1), b: flat(1) },
    mid: { a: flat(1), b: flat(1) },
    high: { a: flat(1), b: flat(1) },
    filter: { a: flat(0.5), b: flat(0.5) },
    echo: { a: flat(0), b: flat(0) },
  };
}

export const PRESETS = {
  crossfade: {
    label: 'Smooth fade',
    make: () => base(),
  },
  bassSwap: {
    label: 'Bass swap',
    make: () => {
      const L = base();
      L.vol = { a: pts([0, 1], [0.7, 1], [1, 0]), b: pts([0, 0], [0.3, 1], [1, 1]) };
      L.low = { a: pts([0, 1], [0.5 - E, 1], [0.5 + E, 0], [1, 0]), b: pts([0, 0], [0.5 - E, 0], [0.5 + E, 1], [1, 1]) };
      return L;
    },
  },
  filterOut: {
    label: 'Filter out',
    make: () => {
      const L = base();
      L.vol = { a: pts([0, 1], [0.8, 1], [1, 0]), b: pts([0, 0], [0.45, 1], [1, 1]) };
      L.filter = { a: pts([0, 0.5], [1, 0.95]), b: flat(0.5) };
      L.low = { a: flat(1), b: pts([0, 0], [0.5, 0], [0.75, 1], [1, 1]) };
      return L;
    },
  },
  filterIn: {
    label: 'Rise in',
    make: () => {
      const L = base();
      L.vol = { a: pts([0, 1], [0.6, 1], [1, 0]), b: pts([0, 0.5], [0.3, 1], [1, 1]) };
      L.filter = { a: flat(0.5), b: pts([0, 0.12], [1, 0.5]) };
      L.low = { a: pts([0, 1], [0.6, 1], [0.85, 0], [1, 0]), b: flat(1) };
      return L;
    },
  },
  echoOut: {
    label: 'Echo out',
    make: () => {
      const L = base();
      L.vol = { a: pts([0, 1], [0.5, 1], [0.5 + E, 0], [1, 0]), b: pts([0, 0], [0.5, 0], [0.5 + E, 1], [1, 1]) };
      L.echo = { a: pts([0, 0], [0.35, 0.85], [0.5, 0.85], [0.5 + E, 0], [1, 0]), b: flat(0) };
      return L;
    },
  },
  cut: {
    label: 'Hard cut',
    make: () => {
      const L = base();
      L.vol = { a: pts([0, 1], [0.5, 1], [0.5 + E, 0], [1, 0]), b: pts([0, 0], [0.5, 0], [0.5 + E, 1], [1, 1]) };
      return L;
    },
  },
};
