/**
 * API client, private R2 blob loader, offline-first idempotent mutation sync engine,
 * and automatic local-data wipe on 401 session revocation
 */

import { queueMutation, getPendingMutations, removeMutation, clearOfflineData } from './db.js';
import { makeMutationId } from './utils.js';

const TOKEN_KEY = 'pf_auth_token';
const mediaUrlCache = new Map();
const syncListeners = new Set();
let unauthorizedHandler = null;
let isFlushing = false;

export function getToken() {
  return localStorage.getItem(TOKEN_KEY) || '';
}

export function setToken(token) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = fn;
}

export async function getPendingMutationCount() {
  const list = await getPendingMutations().catch(() => []);
  return list.length;
}

export async function clearLocalSessionData() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem('pf_lock_active');
  for (const url of mediaUrlCache.values()) {
    try {
      URL.revokeObjectURL(url);
    } catch {}
  }
  mediaUrlCache.clear();
  try {
    await clearOfflineData();
  } catch {}
}

export function onSyncStatusChange(fn) {
  syncListeners.add(fn);
  return () => syncListeners.delete(fn);
}

async function emitSyncStatus(state = null) {
  const pending = (await getPendingMutations().catch(() => [])).length;
  const status = state || (!navigator.onLine ? 'offline' : isFlushing ? 'syncing' : pending > 0 ? 'pending' : 'online');
  for (const fn of syncListeners) {
    try {
      fn({ status, pending });
    } catch {}
  }
}

export async function apiFetch(path, options = {}) {
  const token = getToken();
  const isFormData = options.body instanceof FormData;
  const headers = {
    ...(options.headers || {}),
    ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };

  const res = await fetch(path, {
    ...options,
    headers,
    credentials: 'same-origin',
  });

  const data = await res.json().catch(() => ({ ok: false, error: 'Respuesta inválida del servidor' }));
  if (!res.ok) {
    // If session was revoked by admin/superadmin, trigger immediate clean logout & wipe
    const isAuthAttempt = path === '/api/auth/login' || path.startsWith('/api/auth/pin/');
    if (res.status === 401 && !isAuthAttempt && getToken() && typeof unauthorizedHandler === 'function') {
      unauthorizedHandler(data.error || 'Tu sesión fue cerrada o revocada.');
    }
    const err = new Error(data.error || `Error ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

export async function loadProtectedMediaUrl(mediaId) {
  if (mediaUrlCache.has(mediaId)) return mediaUrlCache.get(mediaId);
  const token = getToken();
  const res = await fetch(`/api/app/media/${encodeURIComponent(mediaId)}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: 'same-origin',
  });
  if (!res.ok) throw new Error(`No se pudo cargar archivo (${res.status})`);
  const blob = await res.blob();
  const objUrl = URL.createObjectURL(blob);
  mediaUrlCache.set(mediaId, objUrl);
  return objUrl;
}

export function invalidateMediaCache(mediaId) {
  const prev = mediaUrlCache.get(mediaId);
  if (prev) {
    try {
      URL.revokeObjectURL(prev);
    } catch {}
    mediaUrlCache.delete(mediaId);
  }
}

export async function downloadAuthenticatedFile(path, filename) {
  const token = getToken();
  const res = await fetch(path, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: 'same-origin',
  });
  if (!res.ok) throw new Error('Error al exportar archivo');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function mutateOfflineSafe({ endpoint, method = 'POST', payload = {}, summary = '', companyId = '' }) {
  const mutationId = payload.mutationId || makeMutationId('mut');
  const bodyObj = { ...payload, mutationId };

  if (!navigator.onLine) {
    await queueMutation({ mutationId, endpoint, method, payload: bodyObj, summary, companyId });
    await emitSyncStatus('offline');
    return { ok: true, queued: true, mutationId };
  }

  try {
    const res = await apiFetch(endpoint, {
      method,
      body: JSON.stringify(bodyObj),
    });
    await emitSyncStatus();
    return { ...res, queued: false, mutationId };
  } catch (err) {
    if (!err.status || err.status >= 500) {
      await queueMutation({
        mutationId,
        endpoint,
        method,
        payload: bodyObj,
        summary,
        companyId,
        lastError: err.message,
      });
      await emitSyncStatus('offline');
      return { ok: true, queued: true, mutationId };
    }
    throw err;
  }
}

export async function flushMutationQueue() {
  if (isFlushing || !navigator.onLine || !getToken()) {
    await emitSyncStatus();
    return { synced: 0, remaining: 0 };
  }
  isFlushing = true;
  await emitSyncStatus('syncing');

  let synced = 0;
  try {
    const items = await getPendingMutations();
    for (const item of items) {
      try {
        await apiFetch(item.endpoint, {
          method: item.method || 'POST',
          body: JSON.stringify(item.payload),
        });
        await removeMutation(item.mutationId);
        synced++;
      } catch (err) {
        if (err.status && err.status >= 400 && err.status < 500) {
          await removeMutation(item.mutationId);
        } else {
          break;
        }
      }
    }
  } finally {
    isFlushing = false;
    await emitSyncStatus();
  }

  const remaining = (await getPendingMutations().catch(() => [])).length;
  return { synced, remaining };
}

export function initSyncMonitor(onFlushed) {
  window.addEventListener('online', async () => {
    const res = await flushMutationQueue();
    if (res.synced > 0 && typeof onFlushed === 'function') onFlushed(res);
  });
  window.addEventListener('offline', () => emitSyncStatus('offline'));
  emitSyncStatus();
}
