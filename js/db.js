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
      req.onsuccess = () => {
        const d = req.result, gone = () => { if (dbp === mine) dbp = null; };
        d.onclose = gone;                                   // the browser dropped it: open it again next time
        d.onversionchange = () => { d.close(); gone(); };
        resolve(d);
      };
      req.onerror = () => reject(req.error);
    });
    const mine = dbp;
    mine.catch(() => { if (dbp === mine) dbp = null; });
  }
  return dbp;
}

// Safari drops the connection when a page has been in the background, and everything fails until it is
// opened again. So a failure gets a second try on a new connection, unless there's no room.
async function run(store, mode, fn) {
  try { return await once(store, mode, fn); } catch (e) {
    if (e?.name === 'QuotaExceededError') throw e;
    dbp = null;
    await new Promise(r => setTimeout(r, 150));
    return once(store, mode, fn);
  }
}
function once(store, mode, fn) {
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
  // Stems are far too big to keep a copy of in memory as well. Without room for them, say so.
  if (store === 'aistems') {
    try { await run(store, 'readwrite', s => s.put(value, key)); mem.aistems.delete(key); } catch (e) {
      if (e?.name === 'QuotaExceededError') throw e;
      failed(e); mem.aistems.set(key, value);
    }
    return;
  }
  mem[store].set(key === undefined ? value[KEYPATH[store]] : key, value);
  try { await run(store, 'readwrite', s => (key === undefined ? s.put(value) : s.put(value, key))); } catch (e) { failed(e); }
}
export async function get(store, key) {
  if (mem[store].has(key)) return mem[store].get(key);
  try { return await run(store, 'readonly', s => s.get(key)); } catch (e) { failed(e); return undefined; }
}
// ---------- songs' audio ----------
// Kept as plain bytes: Safari can fail to store a Blob, or lose what's in one it stored. Unlike put and
// get above, these say when it goes wrong, so a song is never kept without its audio.
export async function putFile(id, bytes, type) {
  mem.files.set(id, new Blob([bytes], { type }));           // plays on this visit whatever happens
  await run('files', 'readwrite', s => s.put({ bytes, type }, id));
  mem.files.delete(id);                                     // it's saved: read it from there
}
// The song's audio as a Blob, or null if there is none.
export async function getFile(id) {
  if (mem.files.has(id)) return mem.files.get(id);
  const f = await run('files', 'readonly', s => s.get(id));
  if (!f) return null;
  if (!(f instanceof Blob)) return new Blob([f.bytes], { type: f.type });
  try { await f.slice(0, 1).arrayBuffer(); return f; } catch (e) { return null; }   // saved as a Blob before, and lost
}
export const fileIds = async () => new Set([...mem.files.keys(), ...await run('files', 'readonly', s => s.getAllKeys())]);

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
export async function clear(store) {
  mem[store].clear();
  try { await run(store, 'readwrite', s => s.clear()); } catch (e) { failed(e); }
}
export async function keys(store) {
  try { return await run(store, 'readonly', s => s.getAllKeys()); } catch (e) { failed(e); return [...mem[store].keys()]; }
}
