/**
 * Prestafácil SaaS — Cloudflare Worker Bridge (Hardened v1.1.0)
 * Fixes:
 *  - Web/PWA uses HttpOnly session cookie exclusively (no raw Bearer token stored in localStorage!)
 *  - Excludes /api/auth/pin/* from triggering auto-logout on PIN/password mismatch
 *  - Adds PATCH /api/app/payments/:id & atomic POST /api/app/loans/:id/refinance
 *  - Fixes Null Island (0,0) coordinates via isValidCoord()
 *  - Includes assignedCollectorId on client creation & maps trash loans
 *  - Preserves un-uploaded local data:image/ photos across sync + Capacitor authenticated media loader
 *  - Clears GPS boot setTimeout on stop & uses Peru UTC-5 dates
 */

import { platform, gps, storage, media, PERU_CITIES, findCityMeta, detectNearestPeruCity } from './platform-adapter.js';
import { getPeruDateStr, getPeruTimeStr } from './peru-dates.js';
import { isValidCoord } from './utils.js';

export { platform, gps, storage, media, PERU_CITIES, findCityMeta, detectNearestPeruCity };

const TOKEN_KEY = 'pf_cf_token_v6';
const USER_KEY = 'pf_cf_user_v6';
const LOCK_FLAG_KEY = 'pf_cf_locked_v6';
const LOCK_TIMEOUT_KEY = 'pf_cf_lock_timeout_min';
const BIO_CRED_PREFIX = 'pf_cf_bio_cred_';

let currentToken = '';
let currentUser = null;
let onUnauthorizedCb = null;
let gpsHeartbeatTimer = null;
let gpsBootTimeout = null;
let gpsLastSentTs = 0;
const mediaBlobCache = new Map();

export function getToken() {
  // On Web/PWA, HttpOnly cookie handles auth; avoid reading/exposing bearer tokens from localStorage
  if (!platform.isCapacitor()) {
    return currentToken || (getStoredUser() ? '__cookie__' : '');
  }
  if (!currentToken) {
    try {
      currentToken = localStorage.getItem(TOKEN_KEY) || '';
    } catch {}
  }
  return currentToken;
}

export function hasActiveSession() {
  return Boolean(getStoredUser() || (platform.isCapacitor() && getToken()));
}

export function setSession(token, user) {
  currentUser = user || null;
  if (platform.isCapacitor()) {
    currentToken = token || '';
    try {
      if (token) localStorage.setItem(TOKEN_KEY, token);
      else localStorage.removeItem(TOKEN_KEY);
    } catch {}
  } else {
    currentToken = '';
    try {
      localStorage.removeItem(TOKEN_KEY);
    } catch {}
  }
  try {
    if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
    else localStorage.removeItem(USER_KEY);
  } catch {}
}

export function getStoredUser() {
  if (currentUser) return currentUser;
  try {
    const raw = localStorage.getItem(USER_KEY);
    if (raw) currentUser = JSON.parse(raw);
  } catch {}
  return currentUser;
}

export function setUnauthorizedHandler(fn) {
  onUnauthorizedCb = typeof fn === 'function' ? fn : null;
}

export function clearLocalSessionStorage() {
  currentToken = '';
  currentUser = null;
  for (const url of mediaBlobCache.values()) {
    try {
      URL.revokeObjectURL(url);
    } catch {}
  }
  mediaBlobCache.clear();
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
    localStorage.removeItem(LOCK_FLAG_KEY);
    localStorage.removeItem('prestafacil_offline_queue_v1');
    localStorage.removeItem('prestafacil_sync_log');
    localStorage.removeItem('pf_admin_cache_v1');
  } catch {}
  gps.clearQueue();
}

export async function cfRequest(
  path,
  { method = 'GET', body = null, isForm = false, skipAuthRedirect = false, timeoutMs = 15000, keepalive = false } = {}
) {
  const headers = {};
  if (platform.isCapacitor()) {
    headers['X-Client-Platform'] = 'capacitor';
    const token = getToken();
    if (token && token !== '__cookie__') headers['Authorization'] = `Bearer ${token}`;
  }
  if (!isForm && body !== null) headers['Content-Type'] = 'application/json';

  const base = platform.getApiBaseUrl();
  const fullUrl = path.startsWith('http') ? path : `${base}${path}`;

  const controller = typeof AbortController !== 'undefined' && timeoutMs > 0 ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  let res;
  try {
    res = await fetch(fullUrl, {
      method,
      headers,
      credentials: platform.isCapacitor() ? 'omit' : 'same-origin',
      keepalive: Boolean(keepalive),
      signal: controller ? controller.signal : undefined,
      body: isForm ? body : body !== null ? JSON.stringify(body) : undefined,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }

  const ct = res.headers.get('Content-Type') || '';
  const data = ct.includes('application/json') ? await res.json().catch(() => ({})) : await res.text();

  // Never trigger forced logout on login or PIN endpoints
  if (
    res.status === 401 &&
    !skipAuthRedirect &&
    !path.startsWith('/api/auth/login') &&
    !path.startsWith('/api/auth/pin/')
  ) {
    if (onUnauthorizedCb) onUnauthorizedCb(data?.error || 'Tu sesión expiró o fue revocada.');
  }

  if (!res.ok) {
    const err = new Error(data?.error || `Error HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

/**
 * Resolves private R2 media URLs cleanly in both Web/PWA (HttpOnly cookie) and Capacitor APK (Bearer Blob).
 */
export async function resolveProtectedMediaSrc(mediaPath) {
  if (!mediaPath || !String(mediaPath).startsWith('/api/app/media/')) return mediaPath;
  if (!platform.isCapacitor()) return mediaPath;
  if (mediaBlobCache.has(mediaPath)) return mediaBlobCache.get(mediaPath);
  try {
    const headers = { 'X-Client-Platform': 'capacitor' };
    const token = getToken();
    if (token && token !== '__cookie__') headers['Authorization'] = `Bearer ${token}`;
    const res = await fetch(`${platform.getApiBaseUrl()}${mediaPath}`, { headers, credentials: 'omit' });
    if (!res.ok) return mediaPath;
    const blobUrl = URL.createObjectURL(await res.blob());
    mediaBlobCache.set(mediaPath, blobUrl);
    return blobUrl;
  } catch {
    return mediaPath;
  }
}

/* ==================== DATA MAPPING: D1 SQLite <-> App Data ==================== */

export function mapD1SyncToAppData(syncRes, trashRes = null, existingClients = []) {
  const localPendingPhotos = new Map();
  for (const ec of existingClients || []) {
    if (!ec?.id || !ec.photos) continue;
    const pending = {};
    for (const [k, v] of Object.entries(ec.photos)) {
      if (typeof v === 'string' && v.startsWith('data:image/') && !v.startsWith('data:image/svg')) {
        pending[k] = v;
      }
    }
    if (Object.keys(pending).length > 0) localPendingPhotos.set(ec.id, pending);
  }

  const mediaByClient = new Map();
  const videoByClient = new Map();
  for (const m of syncRes.media || []) {
    if (m.field_name === 'confirmationVideo') {
      if (!videoByClient.has(m.client_id)) videoByClient.set(m.client_id, m.id);
    } else {
      if (!mediaByClient.has(m.client_id)) mediaByClient.set(m.client_id, {});
      if (!mediaByClient.get(m.client_id)[m.field_name]) {
        mediaByClient.get(m.client_id)[m.field_name] = `/api/app/media/${m.id}`;
      }
    }
  }

  const clients = (syncRes.clients || []).map((c) => {
    const firstName = c.first_name || '';
    const lastName = c.last_name || '';
    const photos = { ...(localPendingPhotos.get(c.id) || {}), ...(mediaByClient.get(c.id) || {}) };
    const videoMediaId = videoByClient.get(c.id) || null;
    const validGps = isValidCoord(c.lat, c.lng);
    return {
      id: c.id,
      dni: c.dni || '',
      firstName,
      lastName,
      name: [firstName, lastName].filter(Boolean).join(' ') || 'Cliente',
      phone: c.phone || '',
      address: c.address || '',
      lat: validGps ? Number(c.lat) : null,
      lng: validGps ? Number(c.lng) : null,
      notes: c.notes || '',
      assignedCollectorId: c.assigned_collector_id || null,
      isBlacklisted: Boolean(c.is_blacklisted),
      blacklistReason: c.blacklist_reason || '',
      blacklistedAt: c.blacklisted_at ? Number(c.blacklisted_at) : null,
      photos,
      videoMediaId,
      hasConfirmationVideo: Boolean(videoMediaId),
      createdAt: Number(c.created_at || Date.now()),
      updatedAt: Number(c.updated_at || c.created_at || Date.now()),
      _syncedOnce: true,
    };
  });

  const loans = (syncRes.loans || []).map((l) => {
    let schedule = [];
    try {
      schedule = typeof l.schedule_json === 'string' ? JSON.parse(l.schedule_json) : Array.isArray(l.schedule_json) ? l.schedule_json : [];
    } catch {}
    return {
      id: l.id,
      clientId: l.client_id,
      principal: Number(l.principal || 0),
      interest: Number(l.interest || 0),
      total: Number(l.total || 0),
      dailyQuota: Number(l.daily_quota || 0),
      paidAmount: Number(l.paid_amount || 0),
      startDate: l.start_date,
      schedule,
      status: l.status || 'activo',
      approvalStatus: l.approval_status || 'approved',
      createdAt: Number(l.created_at || Date.now()),
      _syncedOnce: true,
    };
  });

  const payments = (syncRes.payments || []).map((p) => ({
    id: p.id,
    loanId: p.loan_id,
    clientId: p.client_id,
    collectorId: p.collector_id,
    amount: Number(p.amount || 0),
    method: p.method || 'Efectivo',
    note: p.note || '',
    date: p.paid_date,
    time: p.paid_time || '12:00',
    mutationId: p.mutation_id || null,
    createdAt: Number(p.created_at || Date.now()),
    _syncedOnce: true,
  }));

  const visits = (syncRes.visits || []).map((v) => ({
    id: v.id,
    loanId: v.loan_id,
    clientId: v.client_id,
    collectorId: v.collector_id,
    date: v.visit_date,
    time: v.visit_time || '12:00',
    note: v.note || '',
    reason: v.reason || '',
    promiseDate: v.promise_date || '',
    createdAt: Number(v.created_at || Date.now()),
  }));

  const trash = [];
  if (trashRes && Array.isArray(trashRes.clients)) {
    for (const tc of trashRes.clients) {
      const ts = Number(tc.deleted_at || Date.now());
      trash.push({
        id: tc.id,
        type: 'client',
        client: {
          id: tc.id,
          dni: tc.dni || '',
          firstName: tc.first_name || '',
          lastName: tc.last_name || '',
          name: [tc.first_name, tc.last_name].filter(Boolean).join(' '),
          phone: tc.phone || '',
          address: tc.address || '',
        },
        loans: [],
        payments: [],
        visits: [],
        deletedAt: ts,
        deletedDateStr: getPeruDateStr(ts),
        deletedTimeStr: getPeruTimeStr(ts),
      });
    }
  }
  if (trashRes && Array.isArray(trashRes.loans)) {
    for (const tl of trashRes.loans) {
      const ts = Number(tl.deleted_at || Date.now());
      trash.push({
        id: tl.id,
        type: 'loan',
        loan: {
          id: tl.id,
          principal: Number(tl.principal || 0),
          total: Number(tl.total || 0),
          clientName: tl.client_name || 'Cliente',
        },
        deletedAt: ts,
        deletedDateStr: getPeruDateStr(ts),
        deletedTimeStr: getPeruTimeStr(ts),
      });
    }
  }

  return {
    clients,
    loans,
    payments,
    visits,
    trash,
    lastModified: Number(syncRes.lastModified || Date.now()),
    storageUsedBytes: Number(syncRes.storageUsedBytes || 0),
    storageLimitMb: Number(syncRes.storageLimitMb || 500),
    truncated: syncRes.truncated || { payments: false, visits: false },
  };
}

/* ==================== R2 MEDIA UPLOAD (PHOTOS & VIDEO) ==================== */

function dataUrlToBlob(dataUrl) {
  const parts = String(dataUrl).split(',');
  const mime = (parts[0].match(/:(.*?);/) || [])[1] || 'image/jpeg';
  const raw = atob(parts[1] || '');
  const arr = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
  return new Blob([arr], { type: mime });
}

export async function uploadMediaToR2(clientId, fieldName, blobOrDataUrl, filename = null, mediaMeta = null) {
  let blob = typeof blobOrDataUrl === 'string' ? dataUrlToBlob(blobOrDataUrl) : blobOrDataUrl;
  const isVideo = fieldName === 'confirmationVideo';
  if (!isVideo && blob) {
    blob = await media.compressPhoto(blob, { maxDim: 1440, quality: 0.84 });
  }
  const mime = blob.type || (isVideo ? 'video/mp4' : 'image/jpeg');
  const ext = mime.includes('png') ? 'png' : mime.includes('webp') ? 'webp' : mime.includes('webm') ? 'webm' : mime.includes('mp4') ? 'mp4' : 'jpg';
  const file = new File([blob], filename || `${fieldName}.${ext}`, { type: mime });

  const fd = new FormData();
  fd.append('clientId', clientId);
  fd.append('fieldName', fieldName);
  fd.append('file', file);
  if (isVideo && mediaMeta) {
    if (mediaMeta.width) fd.append('videoWidth', String(mediaMeta.width));
    if (mediaMeta.height) fd.append('videoHeight', String(mediaMeta.height));
    if (mediaMeta.duration) fd.append('videoDuration', String(mediaMeta.duration));
    if (mediaMeta.targetMaxHeight) fd.append('videoTargetHeight', String(mediaMeta.targetMaxHeight));
    if (mediaMeta.fallbackUsed) fd.append('transcodeFallback', '1');
  }

  return await cfRequest('/api/app/media/upload', { method: 'POST', body: fd, isForm: true, timeoutMs: isVideo ? 60000 : 25000 });
}

export async function syncClientPhotosToR2(client) {
  if (!client || !client.id || !client.photos) return { changed: false, failed: 0 };
  const PHOTO_FIELDS = ['photoProfile', 'photoDniFront', 'photoDniBack', 'photoUtility', 'photoExterior', 'photoInterior'];
  let changed = false;
  let failed = 0;
  for (const key of PHOTO_FIELDS) {
    const val = client.photos[key];
    if (typeof val === 'string' && val.startsWith('data:image/') && !val.startsWith('data:image/svg+xml')) {
      try {
        const res = await uploadMediaToR2(client.id, key, val, `${key}.jpg`);
        if (res?.id) {
          client.photos[key] = `/api/app/media/${res.id}`;
          changed = true;
        }
      } catch (err) {
        failed++;
        console.warn(`Error subiendo foto ${key} a R2 (se reintentará):`, err.message);
      }
    }
  }
  return { changed, failed };
}

/* ==================== IDEMPOTENT WORKER MUTATION DISPATCHER ==================== */

export async function pushCloudMutation(op, colName, id, item, mutationId = null) {
  const mutId = mutationId || item?.mutationId || `mut_${colName}_${id}`;

  // Atomic refinance route
  if (op === 'refinance' && item) {
    const res = await cfRequest(`/api/app/loans/${encodeURIComponent(id)}/refinance`, {
      method: 'POST',
      body: {
        extraCapital: Number(item.extraCapital ?? 0),
        interest: Number(item.interest ?? 20),
        startDate: item.startDate,
        mutationId: mutId,
      },
    });
    return res;
  }

  // Explicit PATCH route for edited payments
  if (op === 'patch' && colName === 'payments' && item) {
    return await cfRequest(`/api/app/payments/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: {
        amount: Number(item.amount),
        paidDate: item.date,
        method: item.method || 'Efectivo',
        note: item.note || '',
      },
    });
  }

  if (op === 'set' && item) {
    if (colName === 'clients') {
      const validGps = isValidCoord(item.lat, item.lng);
      const payload = {
        firstName: item.firstName || item.name || 'Cliente',
        lastName: item.lastName || '—',
        dni: item.dni || '',
        phone: item.phone || '',
        address: item.address || '',
        lat: validGps ? Number(item.lat) : undefined,
        lng: validGps ? Number(item.lng) : undefined,
        notes: item.notes || '',
        assignedCollectorId: item.assignedCollectorId || undefined,
        mutationId: mutId,
      };
      let serverId = item.id;
      if (item._syncedOnce) {
        await cfRequest(`/api/app/clients/${encodeURIComponent(item.id)}`, { method: 'PATCH', body: payload });
      } else {
        const res = await cfRequest('/api/app/clients', { method: 'POST', body: payload });
        if (res?.id) {
          serverId = res.id;
          item.id = res.id;
        }
        item._syncedOnce = true;
      }
      await syncClientPhotosToR2(item);
      return { ok: true, id: serverId };
    }

    if (colName === 'loans') {
      if (item._syncedOnce || Number(item.paidAmount || 0) > 0 || item.status === 'pagado') {
        return { ok: true, skippedPaidUpdate: true };
      }
      const res = await cfRequest('/api/app/loans', {
        method: 'POST',
        body: {
          clientId: item.clientId,
          principal: Number(item.principal),
          interest: Number(item.interest ?? 20),
          startDate: item.startDate,
          frequency: item.frequency || 'daily',
          mutationId: mutId,
        },
      });
      if (res?.id) item.id = res.id;
      if (res?.frequency) item.frequency = res.frequency;
      if (res?.dailyQuota) item.dailyQuota = Number(res.dailyQuota);
      if (Array.isArray(res?.schedule) && res.schedule.length) item.schedule = res.schedule;
      item._syncedOnce = true;
      if (res?.approvalStatus) item.approvalStatus = res.approvalStatus;
      return {
        ok: true,
        id: res?.id || item.id,
        approvalStatus: res?.approvalStatus || 'approved',
        requiresApproval: Boolean(res?.requiresApproval),
      };
    }

    if (colName === 'payments') {
      const res = await cfRequest('/api/app/payments', {
        method: 'POST',
        body: {
          loanId: item.loanId,
          amount: Number(item.amount),
          method: item.method || 'Efectivo',
          note: item.note || '',
          paidDate: item.date,
          paidTime: item.time,
          mutationId: mutId,
        },
      });
      if (res?.id) item.id = res.id;
      item._syncedOnce = true;
      return res;
    }

    if (colName === 'visits') {
      return await cfRequest('/api/app/visits', {
        method: 'POST',
        body: {
          loanId: item.loanId,
          clientId: item.clientId,
          date: item.date,
          time: item.time,
          note: item.note || '',
          reason: item.reason || '',
          promiseDate: item.promiseDate || '',
          mutationId: mutId,
        },
      });
    }

    if (colName === 'trash') return { ok: true };
  }

  if (op === 'delete') {
    if (colName === 'clients') return await cfRequest(`/api/app/clients/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (colName === 'payments') return await cfRequest(`/api/app/payments/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (colName === 'loans') return await cfRequest(`/api/app/loans/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (colName === 'trash') return { ok: true };
  }

  return { ok: true };
}

/* ==================== PRECISE COLLECTOR GPS TRACKING ==================== */

let gpsLastCoords = null;
let gpsVisibilityBound = false;
let gpsLatestGetter = null;
let gpsWatchId = null;
let gpsWatchedCoords = null;
let gpsLiveBoostUntil = 0;
let gpsLiveBoostTimer = null;
let gpsLastStatusCheckTs = 0;

function haversineMeters(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function applySilentLiveBoost(untilTs) {
  const until = Number(untilTs || 0);
  if (until > Date.now()) {
    gpsLiveBoostUntil = Math.max(gpsLiveBoostUntil, until);
    ensureSilentLiveBoostLoop();
  } else if (Date.now() >= gpsLiveBoostUntil) {
    stopSilentLiveBoostLoop();
  }
}

function stopSilentLiveBoostLoop() {
  if (gpsLiveBoostTimer) {
    clearInterval(gpsLiveBoostTimer);
    gpsLiveBoostTimer = null;
  }
}

function ensureSilentLiveBoostLoop() {
  if (gpsLiveBoostTimer) return;
  gpsLiveBoostTimer = setInterval(async () => {
    const user = getStoredUser();
    if (!user || user.role !== 'collector' || !hasActiveSession() || Date.now() >= gpsLiveBoostUntil) {
      stopSilentLiveBoostLoop();
      return;
    }
    if (document.visibilityState === 'hidden' && !platform.isNativeAndroid()) return;
    const latest = pickBestCollectorCoords();
    await sendGpsPingNow(latest, true);
  }, 3500);
}

function pickBestCollectorCoords() {
  const fromGetter = typeof gpsLatestGetter === 'function' ? gpsLatestGetter() : null;
  if (gpsWatchedCoords && Date.now() - gpsWatchedCoords.ts < 14000) {
    return [gpsWatchedCoords.lat, gpsWatchedCoords.lng, gpsWatchedCoords.accuracy];
  }
  if (fromGetter && isValidCoord(fromGetter[0], fromGetter[1])) {
    return fromGetter;
  }
  if (gpsWatchedCoords && Date.now() - gpsWatchedCoords.ts < 45000) {
    return [gpsWatchedCoords.lat, gpsWatchedCoords.lng, gpsWatchedCoords.accuracy];
  }
  return null;
}

async function transmitQueuedGpsItem(item, { keepalive = false } = {}) {
  const user = getStoredUser();
  if (!user || user.role !== 'collector' || !hasActiveSession()) return false;
  try {
    const resp = await cfRequest('/api/app/location', {
      method: 'POST',
      body: {
        lat: item.lat,
        lng: item.lng,
        accuracy: item.accuracy,
        localDate: item.localDate,
        recordedAt: item.recordedAt,
        idempotencyKey: item.idempotencyKey,
        forceHistory: item.forceHistory,
      },
      skipAuthRedirect: true,
      timeoutMs: 8000,
      keepalive,
    });
    if (resp && resp.liveBoostUntil) applySilentLiveBoost(resp.liveBoostUntil);
    return true;
  } catch {
    return false;
  }
}

async function checkSilentLiveBoostStatus() {
  const user = getStoredUser();
  if (!user || user.role !== 'collector' || !hasActiveSession() || !navigator.onLine) return;
  const now = Date.now();
  if (now - gpsLastStatusCheckTs < 12000) return;
  gpsLastStatusCheckTs = now;
  try {
    const st = await cfRequest('/api/app/location/status', {
      method: 'GET',
      skipAuthRedirect: true,
      timeoutMs: 5000,
    });
    if (st && st.liveBoostActive && st.liveBoostUntil) {
      applySilentLiveBoost(st.liveBoostUntil);
      await sendGpsPingNow(null, true);
    }
  } catch {}
}

export async function sendGpsPingNow(coords = null, force = false) {
  const user = getStoredUser();
  if (!user || user.role !== 'collector' || !hasActiveSession()) return false;

  const isBoostActive = Date.now() < gpsLiveBoostUntil;

  const recordAndFlush = async (lat, lng, accuracy = null, recordedAt = Date.now()) => {
    if (!isValidCoord(lat, lng)) return false;
    const now = Date.now();
    if (!force && !isBoostActive && gpsLastCoords && now - gpsLastSentTs < 60000) {
      const dist = haversineMeters(gpsLastCoords[0], gpsLastCoords[1], lat, lng);
      if (dist < 10) {
        await checkSilentLiveBoostStatus();
        return false;
      }
    }

    await gps.enqueuePoint({
      userId: user.id,
      lat,
      lng,
      accuracy,
      localDate: getPeruDateStr(recordedAt),
      recordedAt,
      forceHistory: force || isBoostActive,
    });
    gpsLastSentTs = now;
    gpsLastCoords = [lat, lng];

    if (navigator.onLine) {
      const res = await gps.flushQueue(transmitQueuedGpsItem);
      return res.sent > 0;
    }
    return true;
  };

  if (coords && isValidCoord(coords[0], coords[1])) {
    return await recordAndFlush(coords[0], coords[1], coords[2] ?? null);
  }

  if (!navigator.geolocation) return false;
  return await new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        gpsWatchedCoords = {
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
          ts: Date.now(),
        };
        const ok = await recordAndFlush(
          pos.coords.latitude,
          pos.coords.longitude,
          pos.coords.accuracy,
          pos.timestamp || Date.now()
        );
        resolve(ok);
      },
      () => resolve(false),
      { enableHighAccuracy: true, maximumAge: isBoostActive ? 2000 : 10000, timeout: 7000 }
    );
  });
}

export function startCollectorGpsHeartbeat(getLatestCoordsFn = null) {
  stopCollectorGpsHeartbeat();
  const user = getStoredUser();
  if (!user || user.role !== 'collector') return;
  gpsLatestGetter = getLatestCoordsFn;

  gps.bindLifecycleFlush(transmitQueuedGpsItem);

  if (navigator.geolocation && gpsWatchId === null) {
    try {
      gpsWatchId = navigator.geolocation.watchPosition(
        (pos) => {
          gpsWatchedCoords = {
            lat: pos.coords.latitude,
            lng: pos.coords.longitude,
            accuracy: pos.coords.accuracy,
            ts: Date.now(),
          };
        },
        () => {},
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 12000 }
      );
    } catch {}
  }

  const tick = async (force = false) => {
    if (document.visibilityState === 'hidden' && !platform.isNativeAndroid()) return;
    if (!force && Date.now() - gpsLastSentTs < 13000) return;
    const latest = pickBestCollectorCoords();
    await sendGpsPingNow(latest, force);
  };

  gps.tryStartNativeForegroundTracking(async (pt) => {
    gpsWatchedCoords = { lat: pt.lat, lng: pt.lng, accuracy: pt.accuracy, ts: Date.now() };
    await sendGpsPingNow([pt.lat, pt.lng, pt.accuracy], false);
  });

  if (!gpsVisibilityBound) {
    gpsVisibilityBound = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && getStoredUser()?.role === 'collector' && hasActiveSession()) {
        checkSilentLiveBoostStatus();
        if (Date.now() - gpsLastSentTs >= 14000) tick(false);
      }
    });
  }

  gpsBootTimeout = setTimeout(() => {
    gpsBootTimeout = null;
    gps.flushQueue(transmitQueuedGpsItem);
    tick(true);
  }, 2000);
  gpsHeartbeatTimer = setInterval(() => tick(false), 15000);
}

export function stopCollectorGpsHeartbeat() {
  if (gpsBootTimeout) {
    clearTimeout(gpsBootTimeout);
    gpsBootTimeout = null;
  }
  if (gpsHeartbeatTimer) {
    clearInterval(gpsHeartbeatTimer);
    gpsHeartbeatTimer = null;
  }
  stopSilentLiveBoostLoop();
  if (gpsWatchId !== null && navigator.geolocation) {
    try {
      navigator.geolocation.clearWatch(gpsWatchId);
    } catch {}
    gpsWatchId = null;
  }
  gps.stopNativeForegroundTracking();
  gpsLastCoords = null;
  gpsWatchedCoords = null;
  gpsLiveBoostUntil = 0;
}

/* ==================== PIN LOCK & BIOMETRY HELPERS ==================== */

export function getLockTimeoutMinutes() {
  const v = Number(localStorage.getItem(LOCK_TIMEOUT_KEY));
  return Number.isFinite(v) && v >= 0 ? v : 5;
}

export function setLockTimeoutMinutes(min) {
  const v = Math.max(0, Math.min(60, Number(min) || 0));
  localStorage.setItem(LOCK_TIMEOUT_KEY, String(v));
  return v;
}

export function isAppLockedFlag() {
  return localStorage.getItem(LOCK_FLAG_KEY) === '1';
}

export function setAppLockedFlag(locked) {
  if (locked) localStorage.setItem(LOCK_FLAG_KEY, '1');
  else localStorage.removeItem(LOCK_FLAG_KEY);
}

export async function isBiometrySupported() {
  try {
    if (!window.PublicKeyCredential || typeof window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable !== 'function') {
      return false;
    }
    return await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

export function hasBiometryEnabledForUser(userId) {
  if (!userId) return false;
  return Boolean(localStorage.getItem(BIO_CRED_PREFIX + userId));
}

export function disableBiometryForUser(userId) {
  if (userId) localStorage.removeItem(BIO_CRED_PREFIX + userId);
}

function bytesToB64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function enrollBiometryForUser(user) {
  const supported = await isBiometrySupported();
  if (!supported) throw new Error('Este dispositivo no soporta Face ID / Huella en el navegador.');
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const userIdBytes = new TextEncoder().encode(String(user.id));
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: { name: 'Prestafácil SaaS', id: location.hostname },
      user: {
        id: userIdBytes,
        name: user.username || user.id,
        displayName: user.fullName || user.username || 'Usuario',
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
        residentKey: 'preferred',
      },
      timeout: 60000,
    },
  });
  if (!cred || !cred.rawId) throw new Error('No se completó el registro biométrico.');
  localStorage.setItem(BIO_CRED_PREFIX + user.id, bytesToB64(cred.rawId));
  return true;
}

export async function verifyBiometryAndSession(user) {
  const credB64 = localStorage.getItem(BIO_CRED_PREFIX + user.id);
  if (!credB64) throw new Error('Biometría no activada.');
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const assertion = await navigator.credentials.get({
    publicKey: {
      challenge,
      allowCredentials: [{ id: b64ToBytes(credB64), type: 'public-key' }],
      userVerification: 'required',
      timeout: 60000,
    },
  });
  if (!assertion) throw new Error('Verificación biométrica cancelada.');
  const me = await cfRequest('/api/auth/me', { skipAuthRedirect: true });
  if (!me?.user) throw new Error('Sesión expirada.');
  return me.user;
}
