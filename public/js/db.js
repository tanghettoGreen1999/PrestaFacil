/**
 * Offline-first IndexedDB Store for Prestafácil SaaS
 * Stores:
 *  - snapshots: cached tenant sync payloads keyed by scopeKey (`${companyId}:${userId}`)
 *  - mutations: pending idempotent mutation queue keyed by `mutationId`
 *  - meta: key/value metadata
 */

const DB_NAME = 'prestafacil_offline_v1';
const DB_VERSION = 1;

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('snapshots')) {
        db.createObjectStore('snapshots', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('mutations')) {
        const store = db.createObjectStore('mutations', { keyPath: 'mutationId' });
        store.createIndex('createdAt', 'createdAt', { unique: false });
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

export async function saveSnapshot(key, data) {
  const db = await openDB();
  const tx = db.transaction('snapshots', 'readwrite');
  tx.objectStore('snapshots').put({ key, data, savedAt: Date.now() });
  await txDone(tx);
}

export async function loadSnapshot(key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('snapshots', 'readonly');
    const req = tx.objectStore('snapshots').get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function queueMutation(item) {
  const db = await openDB();
  const tx = db.transaction('mutations', 'readwrite');
  tx.objectStore('mutations').put({
    mutationId: item.mutationId,
    endpoint: item.endpoint,
    method: item.method || 'POST',
    payload: item.payload || {},
    summary: item.summary || '',
    companyId: item.companyId || '',
    createdAt: item.createdAt || Date.now(),
    retries: item.retries || 0,
    lastError: item.lastError || null,
  });
  await txDone(tx);
}

export async function getPendingMutations() {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('mutations', 'readonly');
    const req = tx.objectStore('mutations').getAll();
    req.onsuccess = () => {
      const list = (req.result || []).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      resolve(list);
    };
    req.onerror = () => reject(req.error);
  });
}

export async function removeMutation(mutationId) {
  const db = await openDB();
  const tx = db.transaction('mutations', 'readwrite');
  tx.objectStore('mutations').delete(mutationId);
  await txDone(tx);
}

export async function clearOfflineData() {
  const db = await openDB();
  const tx = db.transaction(['snapshots', 'mutations', 'meta'], 'readwrite');
  tx.objectStore('snapshots').clear();
  tx.objectStore('mutations').clear();
  tx.objectStore('meta').clear();
  await txDone(tx);
}
