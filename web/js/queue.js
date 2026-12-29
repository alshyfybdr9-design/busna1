// Offline queue for crew records (docs/ux.md §6 D7, R-80..R-82). Every record gets a
// client_event_id and the device time, is stored in IndexedDB first, and is sent with
// sync_trip_events (idempotent on the server). Falls back to memory if IndexedDB is blocked.
//
// Stored item: { seq, client_event_id, trip_id, kind, client_ts, payload, meta }
//   meta is local only (names for toasts/undo); it is never sent.

const DB_NAME = 'busna-crew';
const STORE = 'events';
let dbPromise = null;
let memory = null; // fallback store
let memSeq = 0;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (!('indexedDB' in window)) { resolve(null); return; }
    let req;
    try { req = indexedDB.open(DB_NAME, 1); } catch { resolve(null); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const s = db.createObjectStore(STORE, { keyPath: 'seq', autoIncrement: true });
        s.createIndex('ceid', 'client_event_id', { unique: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => resolve(null);
    req.onblocked = () => resolve(null);
  });
  return dbPromise;
}

function tx(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const store = t.objectStore(STORE);
    let out;
    Promise.resolve(fn(store)).then((v) => { out = v; });
    t.oncomplete = () => resolve(out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

const reqP = (r) => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });

const listeners = new Set();
function changed() { listeners.forEach((cb) => { try { cb(); } catch { /* listener errors are not ours */ } }); }

/** Called after every change (add/remove/clear). Returns an unsubscribe function. */
export function onQueueChange(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function newEventId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const x = [...b].map((v) => v.toString(16).padStart(2, '0')).join('');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

export async function addEvent(ev) {
  const item = { client_ts: new Date().toISOString(), payload: {}, meta: {}, ...ev };
  const db = await openDb();
  if (!db) {
    memory = memory || [];
    memory.push({ ...item, seq: ++memSeq });
  } else {
    await tx(db, 'readwrite', (s) => reqP(s.add(item)));
  }
  changed();
  return item;
}

export async function allEvents() {
  const db = await openDb();
  if (!db) return (memory || []).slice();
  return tx(db, 'readonly', (s) => reqP(s.getAll()));
}

export async function removeEvents(ceids) {
  if (!ceids.length) return;
  const set = new Set(ceids);
  const db = await openDb();
  if (!db) {
    memory = (memory || []).filter((e) => !set.has(e.client_event_id));
  } else {
    await tx(db, 'readwrite', async (s) => {
      const all = await reqP(s.getAll());
      for (const e of all) if (set.has(e.client_event_id)) s.delete(e.seq);
    });
  }
  changed();
}

/** Keep only the newest `keep` queued positions (old GPS points have little value). */
export async function trimPositions(keep = 20) {
  const all = (await allEvents()).filter((e) => e.kind === 'position');
  if (all.length <= keep) return;
  await removeEvents(all.slice(0, all.length - keep).map((e) => e.client_event_id));
}

export async function clearQueue() {
  const db = await openDb();
  memory = null;
  if (db) await tx(db, 'readwrite', (s) => reqP(s.clear()));
  changed();
}
