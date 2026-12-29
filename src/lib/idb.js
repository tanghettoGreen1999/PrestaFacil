/**
 * Cached IndexedDB manager for PrestaFácil offline-first state & media.
 * Fixes connection leak (caches handle) and wipes ALL stores (including videos) on logout.
 */

export const IDB_NAME = 'prestafacil_main_idb';
export const IDB_VERSION = 2;
export const IDB_STATE_STORE = 'app_state';
export const IDB_VIDEO_STORE = 'videos';
export const IDB_PHOTOS_STORE = 'client_photos_extra';

let cachedDbPromise = null;

export function openMainIDB() {
  if (cachedDbPromise) return cachedDbPromise;
  cachedDbPromise = new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(IDB_STATE_STORE)) db.createObjectStore(IDB_STATE_STORE);
        if (!db.objectStoreNames.contains(IDB_VIDEO_STORE)) db.createObjectStore(IDB_VIDEO_STORE);
        if (!db.objectStoreNames.contains(IDB_PHOTOS_STORE)) db.createObjectStore(IDB_PHOTOS_STORE);
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => {
          cachedDbPromise = null;
        };
        db.onversionchange = () => {
          try {
            db.close();
          } catch {}
          cachedDbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        cachedDbPromise = null;
        reject(req.error);
      };
    } catch (err) {
      cachedDbPromise = null;
      reject(err);
    }
  });
  return cachedDbPromise;
}

export async function idbGet(storeName, key) {
  const db = await openMainIDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function idbPut(storeName, key, val) {
  const db = await openMainIDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).put(val, key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

export async function idbDelete(storeName, key) {
  const db = await openMainIDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readwrite');
    tx.objectStore(storeName).delete(key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

export async function idbGetAllValues(storeName) {
  const db = await openMainIDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, 'readonly');
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Completely clears ALL IndexedDB stores (including private borrower videos) + sensitive localStorage keys on logout.
 */
export async function clearAllIDBOnLogout() {
  try {
    const db = await openMainIDB();
    await new Promise((resolve) => {
      const tx = db.transaction([IDB_STATE_STORE, IDB_PHOTOS_STORE, IDB_VIDEO_STORE], 'readwrite');
      tx.objectStore(IDB_STATE_STORE).clear();
      tx.objectStore(IDB_PHOTOS_STORE).clear();
      tx.objectStore(IDB_VIDEO_STORE).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {}
  try {
    localStorage.removeItem('prestafacil_search_history_v1');
    localStorage.removeItem('prestafacil_wa_templates_v1');
  } catch {}
}
