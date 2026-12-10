// IndexedDB wrapper with an in-memory fallback, so the app still works for the
// current visit when the browser blocks storage (private windows, sandboxed frames).
// Stores: files (audio blobs), tracks (analysis), mixes, aistems (AI-separated stems, key
// '<track id>|<stem>' or '<track id>|meta').
const DB_NAME = 'seam';
const VERSION = 2;
const mem = { files: new Map(), tracks: new Map(), mixes: new Map(), aistems: new Map() };
const KEYPATH = { files: null, tracks: 'id', mixes: 'id', aistems: null };
let dbp = null;
export let persistent = true;

function open() {
  if (!dbp) {
    dbp = new Promise((resolve, reject) => {
      let req;
      try { req = indexedDB.open(DB_NAME, VERSION); } catch (e) { reject(e); return; }
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('files')) d.createObjectStore('files');
        if (!d.objectStoreNames.contains('tracks')) d.createObjectStore('tracks', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('mixes')) d.createObjectStore('mixes', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('aistems')) d.createObjectStore('aistems');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbp;
}

function run(store, mode, fn) {
  return open().then(d => new Promise((resolve, reject) => {
    const tx = d.transaction(store, mode);
    const req = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(req && req.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }));
}

function failed(e) {
  if (persistent) console.warn('Storage unavailable, keeping data for this visit only', e);
  persistent = false;
}

export async function put(store, value, key) {
  mem[store].set(key === undefined ? value[KEYPATH[store]] : key, value);
  try { await run(store, 'readwrite', s => (key === undefined ? s.put(value) : s.put(value, key))); } catch (e) { failed(e); }
}
export async function get(store, key) {
  if (mem[store].has(key)) return mem[store].get(key);
  try { return await run(store, 'readonly', s => s.get(key)); } catch (e) { failed(e); return undefined; }
}
export async function getAll(store) {
  try {
    const rows = await run(store, 'readonly', s => s.getAll());
    for (const r of rows) mem[store].set(r[KEYPATH[store]], r);
    return rows;
  } catch (e) { failed(e); return [...mem[store].values()]; }
}
export async function del(store, key) {
  mem[store].delete(key);
  try { await run(store, 'readwrite', s => s.delete(key)); } catch (e) { failed(e); }
}
export async function keys(store) {
  try { return await run(store, 'readonly', s => s.getAllKeys()); } catch (e) { failed(e); return [...mem[store].keys()]; }
}
