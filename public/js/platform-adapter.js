/**
 * Prestafácil SaaS — Hybrid Platform Adapter Layer (Web/PWA iOS Safari + Desktop + Android Capacitor APK)
 * Single codebase contract for:
 *  - platform: runtime detection (Capacitor Android/iOS vs Web/PWA) & API base URL (Bearer token auth, no 3P cookies)
 *  - gps: IndexedDB local trail queue with idempotency_key deduplication, visibilitychange/pagehide/online flush,
 *         and ready-to-wire Capacitor Foreground Service / BackgroundGeolocation plugin hook
 *  - storage: offline map tile caching (respecting provider limits), city initial download & Smart Download
 *  - media: high-clarity photo compression + 720p / >40s->480p video policy with Capacitor native hook & Safari fallback
 */

const PLATFORM_DB_NAME = 'PrestaFacilPlatformDB';
const PLATFORM_DB_VERSION = 1;
const GPS_QUEUE_STORE = 'gps_queue';

const API_BASE_KEY = 'pf_api_base_url';
const SMART_MAP_KEY = 'pf_smart_map_download_v1';
const PREFERRED_CITY_KEY = 'pf_preferred_map_city_v1';
const CITY_MAP_DONE_PREFIX = 'pf_city_tiles_done_v1_';
const ROUTE_MAP_DAY_KEY = 'pf_route_tiles_day_v1';
export const MAP_TILE_CACHE_NAME = 'prestafacil-map-tiles-v1';

export const PERU_CITIES = [
  { name: 'Lima', lat: -12.0464, lng: -77.0428 },
  { name: 'Arequipa', lat: -16.409, lng: -71.5375 },
  { name: 'Trujillo', lat: -8.1116, lng: -79.0288 },
  { name: 'Chiclayo', lat: -6.7714, lng: -79.8409 },
  { name: 'Piura', lat: -5.1945, lng: -80.6328 },
  { name: 'Huancayo', lat: -12.0651, lng: -75.2049 },
  { name: 'Cusco', lat: -13.5319, lng: -71.9675 },
  { name: 'Iquitos', lat: -3.7437, lng: -73.2516 },
  { name: 'Chimbote', lat: -9.0745, lng: -78.5936 },
  { name: 'Pucallpa', lat: -8.3791, lng: -74.5539 },
  { name: 'Tacna', lat: -18.0146, lng: -70.2536 },
  { name: 'Ica', lat: -14.0678, lng: -75.7286 },
  { name: 'Juliaca', lat: -15.4997, lng: -70.1333 },
  { name: 'Cajamarca', lat: -7.1617, lng: -78.5128 },
  { name: 'Ayacucho', lat: -13.1631, lng: -74.2236 },
  { name: 'Huánuco', lat: -9.9306, lng: -76.2422 },
  { name: 'Tarapoto', lat: -6.4825, lng: -76.3727 },
  { name: 'Puno', lat: -15.8402, lng: -70.0219 },
  { name: 'Tumbes', lat: -3.5669, lng: -80.4515 },
  { name: 'Sullana', lat: -4.9039, lng: -80.6853 },
];

export function findCityMeta(cityName) {
  const norm = String(cityName || '').trim().toLowerCase();
  return PERU_CITIES.find((c) => c.name.toLowerCase() === norm) || PERU_CITIES[0];
}

export function detectNearestPeruCity(lat, lng) {
  if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) return PERU_CITIES[0];
  let best = PERU_CITIES[0];
  let bestDist = Infinity;
  for (const c of PERU_CITIES) {
    const dLat = c.lat - Number(lat);
    const dLng = c.lng - Number(lng);
    const distSq = dLat * dLat + dLng * dLng;
    if (distSq < bestDist) {
      bestDist = distSq;
      best = c;
    }
  }
  return best;
}

/* ==================== 1. PLATFORM DETECTION & API BASE ==================== */

export const platform = {
  isCapacitor() {
    try {
      return Boolean(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());
    } catch {
      return false;
    }
  },
  getPlatformName() {
    try {
      if (this.isCapacitor() && typeof window.Capacitor.getPlatform === 'function') {
        return String(window.Capacitor.getPlatform() || 'web').toLowerCase();
      }
    } catch {}
    const ua = navigator.userAgent || '';
    if (/iphone|ipad|ipod/i.test(ua)) return 'ios-web';
    if (/android/i.test(ua)) return 'android-web';
    return 'web';
  },
  isNativeAndroid() {
    return this.isCapacitor() && this.getPlatformName() === 'android';
  },
  isNativeIOS() {
    return this.isCapacitor() && this.getPlatformName() === 'ios';
  },
  isSafariIOS() {
    const ua = navigator.userAgent || '';
    return /iphone|ipad|ipod/i.test(ua) && !this.isCapacitor();
  },
  isStandalonePWA() {
    return Boolean(window.matchMedia?.('(display-mode: standalone)')?.matches || window.navigator.standalone === true);
  },
  getApiBaseUrl() {
    // In Web/PWA, relative URLs ('') always hit same-origin Worker without CORS or 3rd-party cookies.
    // In Capacitor APK, window.PRESTAFACIL_API_BASE or stored base URL points to https://<your-worker>.workers.dev
    if (typeof window.PRESTAFACIL_API_BASE === 'string' && window.PRESTAFACIL_API_BASE.trim()) {
      return window.PRESTAFACIL_API_BASE.trim().replace(/\/+$/, '');
    }
    try {
      const saved = localStorage.getItem(API_BASE_KEY);
      if (saved && this.isCapacitor()) return saved.replace(/\/+$/, '');
    } catch {}
    return '';
  },
  setApiBaseUrl(url) {
    try {
      if (url) localStorage.setItem(API_BASE_KEY, String(url).trim().replace(/\/+$/, ''));
      else localStorage.removeItem(API_BASE_KEY);
    } catch {}
  },
};

/* ==================== 2. GPS ADAPTER (IDB QUEUE + IDEMPOTENCY + CAPACITOR HOOK) ==================== */

let platformDbPromise = null;
let gpsFlushInFlight = false;
let gpsLifecycleBound = false;
let nativeWatchId = null;

function openPlatformDB() {
  if (platformDbPromise) return platformDbPromise;
  platformDbPromise = new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open(PLATFORM_DB_NAME, PLATFORM_DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(GPS_QUEUE_STORE)) {
          db.createObjectStore(GPS_QUEUE_STORE, { keyPath: 'idempotencyKey' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    } catch (err) {
      reject(err);
    }
  });
  return platformDbPromise;
}

function makeGpsIdempotencyKey(userId, recordedAt) {
  const rnd = Math.random().toString(36).slice(2, 6);
  const shortUser = String(userId || 'usr').slice(-8);
  return `gps_${shortUser}_${recordedAt}_${rnd}`;
}

export const gps = {
  async enqueuePoint(point) {
    const recordedAt = Number(point.recordedAt || Date.now());
    const idempotencyKey = point.idempotencyKey || makeGpsIdempotencyKey(point.userId, recordedAt);
    const entry = {
      idempotencyKey,
      lat: Number(point.lat),
      lng: Number(point.lng),
      accuracy: Number.isFinite(Number(point.accuracy)) ? Math.round(Number(point.accuracy)) : null,
      localDate: point.localDate || new Date().toISOString().slice(0, 10),
      recordedAt,
      forceHistory: Boolean(point.forceHistory),
    };
    try {
      const db = await openPlatformDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(GPS_QUEUE_STORE, 'readwrite');
        tx.objectStore(GPS_QUEUE_STORE).put(entry);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {}
    return entry;
  },

  async getQueuedPoints(limit = 50) {
    try {
      const db = await openPlatformDB();
      return await new Promise((resolve) => {
        const tx = db.transaction(GPS_QUEUE_STORE, 'readonly');
        const req = tx.objectStore(GPS_QUEUE_STORE).getAll();
        req.onsuccess = () => {
          const all = (req.result || []).sort((a, b) => a.recordedAt - b.recordedAt);
          resolve(all.slice(0, limit));
        };
        req.onerror = () => resolve([]);
      });
    } catch {
      return [];
    }
  },

  async removeQueuedKeys(keys = []) {
    if (!keys.length) return;
    try {
      const db = await openPlatformDB();
      await new Promise((resolve) => {
        const tx = db.transaction(GPS_QUEUE_STORE, 'readwrite');
        const store = tx.objectStore(GPS_QUEUE_STORE);
        keys.forEach((k) => store.delete(k));
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {}
  },

  async clearQueue() {
    try {
      const db = await openPlatformDB();
      await new Promise((resolve) => {
        const tx = db.transaction(GPS_QUEUE_STORE, 'readwrite');
        tx.objectStore(GPS_QUEUE_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {}
  },

  async flushQueue(sendFn, { keepalive = false } = {}) {
    if (gpsFlushInFlight || !navigator.onLine || typeof sendFn !== 'function') return { sent: 0, remaining: 0 };
    gpsFlushInFlight = true;
    let sent = 0;
    try {
      const batch = await this.getQueuedPoints(25);
      if (!batch.length) return { sent: 0, remaining: 0 };
      const acked = [];
      for (const item of batch) {
        try {
          const ok = await sendFn(item, { keepalive });
          if (ok) {
            acked.push(item.idempotencyKey);
            sent++;
          } else {
            break;
          }
        } catch {
          break;
        }
      }
      if (acked.length) await this.removeQueuedKeys(acked);
      const rest = await this.getQueuedPoints(100);
      return { sent, remaining: rest.length };
    } finally {
      gpsFlushInFlight = false;
    }
  },

  bindLifecycleFlush(sendFn) {
    if (gpsLifecycleBound) return;
    gpsLifecycleBound = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        this.flushQueue(sendFn, { keepalive: true });
      } else if (document.visibilityState === 'visible') {
        this.flushQueue(sendFn, { keepalive: false });
      }
    });
    window.addEventListener('pagehide', () => {
      this.flushQueue(sendFn, { keepalive: true });
    });
    window.addEventListener('online', () => {
      this.flushQueue(sendFn, { keepalive: false });
    });
  },

  /**
   * Ready-to-wire Android Capacitor BackgroundGeolocation / Foreground Service contract.
   * On Web/iOS returns null and lets the standard adaptive heartbeat run with an active-route notice.
   */
  async tryStartNativeForegroundTracking(onPoint) {
    if (!platform.isNativeAndroid()) return { active: false, mode: 'web-pwa' };
    const plugin = window.Capacitor?.Plugins?.BackgroundGeolocation || window.Capacitor?.Plugins?.Geolocation;
    if (!plugin || typeof plugin.addWatcher !== 'function') {
      return { active: false, mode: 'capacitor-fallback' };
    }
    try {
      nativeWatchId = await plugin.addWatcher(
        {
          backgroundMessage: 'Prestafácil está registrando tu ruta de cobranza.',
          backgroundTitle: 'Ruta GPS activa — Prestafácil',
          requestPermissions: true,
          stale: false,
          distanceFilter: 25,
        },
        (location, error) => {
          if (error || !location) return;
          if (typeof onPoint === 'function') {
            onPoint({
              lat: Number(location.latitude),
              lng: Number(location.longitude),
              accuracy: Number(location.accuracy || 0),
              recordedAt: Number(location.time || Date.now()),
            });
          }
        }
      );
      return { active: true, mode: 'native-android-fg' };
    } catch {
      return { active: false, mode: 'capacitor-fallback' };
    }
  },

  async stopNativeForegroundTracking() {
    if (!nativeWatchId) return;
    try {
      const plugin = window.Capacitor?.Plugins?.BackgroundGeolocation;
      if (plugin && typeof plugin.removeWatcher === 'function') {
        await plugin.removeWatcher({ id: nativeWatchId });
      }
    } catch {}
    nativeWatchId = null;
  },
};

/* ==================== 3. STORAGE & OFFLINE MAP TILES ADAPTER ==================== */

function lon2tile(lon, zoom) {
  return Math.floor(((lon + 180) / 360) * Math.pow(2, zoom));
}
function lat2tile(lat, zoom) {
  const rad = (lat * Math.PI) / 180;
  return Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * Math.pow(2, zoom));
}

export const storage = {
  getPreferredMapCity(user = null) {
    try {
      const saved = localStorage.getItem(PREFERRED_CITY_KEY);
      if (saved && saved.trim()) return saved.trim();
    } catch {}
    if (user && user.companyCity && String(user.companyCity).trim()) {
      return String(user.companyCity).trim();
    }
    return 'Lima';
  },

  setPreferredMapCity(cityName) {
    const clean = String(cityName || '').trim();
    if (!clean) return 'Lima';
    try {
      localStorage.setItem(PREFERRED_CITY_KEY, clean);
    } catch {}
    return clean;
  },

  hasExplicitMapCity() {
    try {
      return Boolean(localStorage.getItem(PREFERRED_CITY_KEY));
    } catch {
      return false;
    }
  },

  getSmartMapDownloadEnabled() {
    try {
      const raw = localStorage.getItem(SMART_MAP_KEY);
      // Enabled by default!
      if (raw === null) return true;
      return raw !== '0';
    } catch {
      return true;
    }
  },

  setSmartMapDownloadEnabled(enabled) {
    try {
      localStorage.setItem(SMART_MAP_KEY, enabled ? '1' : '0');
    } catch {}
  },

  async getOfflineMapStats() {
    if (!('caches' in window)) return { supported: false, tiles: 0, approxMb: 0 };
    try {
      const cache = await caches.open(MAP_TILE_CACHE_NAME);
      const keys = await cache.keys();
      return {
        supported: true,
        tiles: keys.length,
        approxMb: Number(((keys.length * 18) / 1024).toFixed(1)),
      };
    } catch {
      return { supported: true, tiles: 0, approxMb: 0 };
    }
  },

  async clearOfflineMapTiles() {
    if (!('caches' in window)) return false;
    try {
      await caches.delete(MAP_TILE_CACHE_NAME);
      return true;
    } catch {
      return false;
    }
  },

  /**
   * Downloads CARTO raster tiles around (centerLat, centerLng) respecting fair-use caps & skipping existing cache hits.
   */
  async downloadAreaTiles({ centerLat, centerLng, radiusDeg = 0.045, zooms = [13, 14, 15], maxTiles = 120, onProgress = null }) {
    if (!('caches' in window) || !navigator.onLine) return { ok: false, downloaded: 0, skipped: 0 };
    if (!Number.isFinite(centerLat) || !Number.isFinite(centerLng)) return { ok: false, downloaded: 0, skipped: 0 };

    const isDark = document.documentElement.classList.contains('dark');
    const stylePath = isDark ? 'dark_all' : 'light_all';
    const subdomains = ['a', 'b', 'c', 'd'];

    const urls = [];
    for (const z of zooms) {
      const xMin = lon2tile(centerLng - radiusDeg, z);
      const xMax = lon2tile(centerLng + radiusDeg, z);
      const yMin = lat2tile(centerLat + radiusDeg, z);
      const yMax = lat2tile(centerLat - radiusDeg, z);
      for (let x = xMin; x <= xMax; x++) {
        for (let y = yMin; y <= yMax; y++) {
          const s = subdomains[(Math.abs(x + y) % subdomains.length)];
          urls.push(`https://${s}.basemaps.cartocdn.com/${stylePath}/${z}/${x}/${y}@2x.png`);
          if (urls.length >= maxTiles) break;
        }
        if (urls.length >= maxTiles) break;
      }
      if (urls.length >= maxTiles) break;
    }

    const cache = await caches.open(MAP_TILE_CACHE_NAME);
    let downloaded = 0;
    let skipped = 0;
    let done = 0;
    const total = urls.length;

    const queue = [...urls];
    const workerFn = async () => {
      while (queue.length > 0) {
        const u = queue.shift();
        try {
          const hit = await cache.match(u);
          if (hit) {
            skipped++;
          } else {
            const res = await fetch(u, { mode: 'cors' });
            if (res && res.ok) {
              await cache.put(u, res.clone());
              downloaded++;
            }
          }
        } catch {}
        done++;
        if (typeof onProgress === 'function' && (done % 5 === 0 || done === total)) {
          onProgress({ done, total, downloaded, skipped, pct: Math.round((done / Math.max(1, total)) * 100) });
        }
      }
    };

    // Gentle concurrency (3 workers) to respect tile provider rate limits & Terms of Use
    await Promise.all([workerFn(), workerFn(), workerFn()]);
    return { ok: true, downloaded, skipped, total };
  },

  /**
   * Triggers initial offline map download for the user's preferred city ONLY ONCE per city.
   */
  async maybeTriggerInitialCityDownload(user, onStatus = null) {
    if (!user || !navigator.onLine || !this.getSmartMapDownloadEnabled()) return false;
    const cityName = this.getPreferredMapCity(user);
    const cityMeta = findCityMeta(cityName);
    const lat = cityMeta.lat;
    const lng = cityMeta.lng;
    const doneKey = `${CITY_MAP_DONE_PREFIX}${user.id || user.companyId || 'local'}_${cityName.toLowerCase()}`;

    try {
      if (localStorage.getItem(doneKey) === '1') return false;
    } catch {}

    if (typeof onStatus === 'function') onStatus(`Descargando mapa offline de ${cityName}...`);
    const res = await this.downloadAreaTiles({
      centerLat: lat,
      centerLng: lng,
      radiusDeg: 0.04,
      zooms: [13, 14],
      maxTiles: 90,
    });
    if (res.ok) {
      try {
        localStorage.setItem(doneKey, '1');
      } catch {}
      if (typeof onStatus === 'function') onStatus(`Mapa offline de ${cityName} listo (${res.downloaded + res.skipped} cuadrantes).`);
    }
    return res.ok;
  },

  /**
   * Smart Download: pre-caches tiles around frequent client stops once per day (max 50 tiles/day)
   * when Smart Download is enabled, keeping usage well within provider fair-use terms.
   */
  async maybeSmartDownloadFrequentRoute(stops = []) {
    if (!navigator.onLine || !this.getSmartMapDownloadEnabled() || !Array.isArray(stops) || !stops.length) return false;
    const today = new Date().toISOString().slice(0, 10);
    try {
      if (localStorage.getItem(ROUTE_MAP_DAY_KEY) === today) return false;
    } catch {}

    const validStops = stops.filter((s) => Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lng)));
    if (!validStops.length) return false;
    const avgLat = validStops.reduce((acc, s) => acc + Number(s.lat), 0) / validStops.length;
    const avgLng = validStops.reduce((acc, s) => acc + Number(s.lng), 0) / validStops.length;

    const res = await this.downloadAreaTiles({
      centerLat: avgLat,
      centerLng: avgLng,
      radiusDeg: 0.025,
      zooms: [14, 15],
      maxTiles: 50,
    });
    if (res.ok) {
      try {
        localStorage.setItem(ROUTE_MAP_DAY_KEY, today);
      } catch {}
    }
    return res.ok;
  },
};

/* ==================== 4. MEDIA ADAPTER (PHOTOS + 720p/480p VIDEO POLICY) ==================== */

function readVideoMetadata(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.muted = true;
    v.playsInline = true;
    const cleanup = () => {
      try {
        URL.revokeObjectURL(url);
      } catch {}
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve({ width: 0, height: 0, duration: 0 });
    }, 4500);
    v.onloadedmetadata = () => {
      clearTimeout(timer);
      const meta = {
        width: Number(v.videoWidth || 0),
        height: Number(v.videoHeight || 0),
        duration: Number.isFinite(v.duration) ? Number(v.duration) : 0,
      };
      cleanup();
      resolve(meta);
    };
    v.onerror = () => {
      clearTimeout(timer);
      cleanup();
      resolve({ width: 0, height: 0, duration: 0 });
    };
    v.src = url;
  });
}

async function transcodeVideoInBrowser(file, targetMaxHeight, maxBitrate) {
  if (typeof window.MediaRecorder !== 'function') return null;
  const mimeCandidates = ['video/mp4;codecs=avc1', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  const supportedMime = mimeCandidates.find((m) => {
    try {
      return MediaRecorder.isTypeSupported(m);
    } catch {
      return false;
    }
  });
  if (!supportedMime) return null;

  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.src = url;

  try {
    await new Promise((res, rej) => {
      video.onloadedmetadata = res;
      video.onerror = rej;
    });
    const srcW = video.videoWidth || 1280;
    const srcH = video.videoHeight || 720;
    const scale = Math.min(1, targetMaxHeight / Math.max(1, srcH));
    const dstW = Math.max(2, Math.round((srcW * scale) / 2) * 2);
    const dstH = Math.max(2, Math.round((srcH * scale) / 2) * 2);

    const canvas = document.createElement('canvas');
    canvas.width = dstW;
    canvas.height = dstH;
    if (typeof canvas.captureStream !== 'function') return null;

    const ctx = canvas.getContext('2d');
    const stream = canvas.captureStream(24);
    if (typeof video.captureStream === 'function') {
      try {
        video.captureStream().getAudioTracks().forEach((t) => stream.addTrack(t));
      } catch {}
    }

    const chunks = [];
    const rec = new MediaRecorder(stream, { mimeType: supportedMime, videoBitsPerSecond: maxBitrate });
    rec.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) chunks.push(ev.data);
    };

    const donePromise = new Promise((resolve) => {
      rec.onstop = () => {
        const ext = supportedMime.includes('mp4') ? 'mp4' : 'webm';
        const blob = new Blob(chunks, { type: supportedMime.split(';')[0] });
        resolve(new File([blob], `video_${targetMaxHeight}p.${ext}`, { type: blob.type }));
      };
    });

    rec.start(500);
    await video.play();
    const drawFrame = () => {
      if (video.paused || video.ended) return;
      ctx.drawImage(video, 0, 0, dstW, dstH);
      requestAnimationFrame(drawFrame);
    };
    drawFrame();

    await new Promise((resolve) => {
      const capTimer = setTimeout(() => {
        try {
          video.pause();
        } catch {}
        resolve();
      }, Math.min(90000, Math.max(5000, (video.duration || 15) * 1000 + 1500)));
      video.onended = () => {
        clearTimeout(capTimer);
        resolve();
      };
    });

    if (rec.state !== 'inactive') rec.stop();
    const outFile = await donePromise;
    return outFile && outFile.size > 0 && outFile.size < file.size ? { file: outFile, width: dstW, height: dstH } : null;
  } catch {
    return null;
  } finally {
    try {
      URL.revokeObjectURL(url);
    } catch {}
  }
}

export const media = {
  async compressPhoto(fileOrBlob, { maxDim = 1440, quality = 0.84 } = {}) {
    if (!fileOrBlob || typeof document === 'undefined') return fileOrBlob;
    try {
      const url = URL.createObjectURL(fileOrBlob);
      const img = await new Promise((res, rej) => {
        const i = new Image();
        i.onload = () => res(i);
        i.onerror = rej;
        i.src = url;
      });
      URL.revokeObjectURL(url);

      const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
      const w = Math.max(1, Math.round((img.width || maxDim) * scale));
      const h = Math.max(1, Math.round((img.height || maxDim) * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);

      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
      return blob && blob.size > 0 && blob.size < (fileOrBlob.size || Infinity) ? blob : fileOrBlob;
    } catch {
      return fileOrBlob;
    }
  },

  /**
   * Video upload policy:
   * - Max 720p for videos <= 40s
   * - Max 480p for videos > 40s
   * - Uses Capacitor native compressor hook on Android APK if installed,
   *   bounded browser transcode when supported, or explicit fallback notice on Safari iOS.
   */
  async prepareVideoForUpload(file, { onStatus = null } = {}) {
    if (!file) return null;
    const meta = await readVideoMetadata(file);
    const duration = Math.round(meta.duration || 0);
    const targetMaxHeight = duration > 40 ? 480 : 720;
    const maxBitrate = duration > 40 ? 850_000 : 1_650_000;
    const needsResize = meta.height > targetMaxHeight;

    // 1. Native Android Capacitor plugin hook (ready for future APK builds)
    if (needsResize && platform.isNativeAndroid() && window.Capacitor?.Plugins?.VideoCompressor?.compress) {
      try {
        if (onStatus) onStatus(`Comprimiendo video nativamente a ${targetMaxHeight}p...`);
        const nativeRes = await window.Capacitor.Plugins.VideoCompressor.compress({
          maxHeight: targetMaxHeight,
          bitrate: maxBitrate,
          fileName: file.name,
        });
        if (nativeRes?.blob) {
          return {
            file: nativeRes.blob,
            width: nativeRes.width || meta.width,
            height: nativeRes.height || targetMaxHeight,
            duration,
            targetMaxHeight,
            transcoded: true,
            fallbackUsed: false,
            notice: `Video optimizado a ${targetMaxHeight}p (compresión nativa).`,
          };
        }
      } catch {}
    }

    // 2. Browser recoding when needed & supported (skip Safari iOS where canvas captureStream lacks reliable audio/MP4)
    if (needsResize && !platform.isSafariIOS() && file.size <= 35 * 1024 * 1024 && duration <= 75) {
      if (onStatus) onStatus(`Ajustando video a ${targetMaxHeight}p (${duration > 40 ? '>40s' : '≤40s'})...`);
      const recoded = await transcodeVideoInBrowser(file, targetMaxHeight, maxBitrate);
      if (recoded) {
        return {
          file: recoded.file,
          width: recoded.width,
          height: recoded.height,
          duration,
          targetMaxHeight,
          transcoded: true,
          fallbackUsed: false,
          notice: `Video optimizado a ${targetMaxHeight}p para ahorrar datos.`,
        };
      }
    }

    // 3. Explicit fallback (Safari iOS or already within policy)
    const fallbackUsed = needsResize;
    const notice = fallbackUsed
      ? `Tu navegador no permite recodificar a ${targetMaxHeight}p localmente (fallback activo). Si el video pesa mucho, grábalo en menor calidad o menos de 40s.`
      : `Video listo (${meta.height ? `${meta.height}p` : 'estándar'}${duration ? ` · ${duration}s` : ''}, política máx. ${targetMaxHeight}p).`;

    return {
      file,
      width: meta.width,
      height: meta.height,
      duration,
      targetMaxHeight,
      transcoded: false,
      fallbackUsed,
      notice,
    };
  },
};
