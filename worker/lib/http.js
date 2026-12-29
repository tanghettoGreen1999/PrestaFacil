/**
 * HTTP response helpers, CORS allowlist, security headers & strict server-side validators
 */

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
};

const ASSET_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https://*.basemaps.cartocdn.com https://tile.openstreetmap.org https://*.tile.openstreetmap.org",
  "media-src 'self' blob: data:",
  "connect-src 'self' https://*.basemaps.cartocdn.com https://basemaps.cartocdn.com https://tile.openstreetmap.org https://*.tile.openstreetmap.org https://router.project-osrm.org https://fonts.googleapis.com https://fonts.gstatic.com",
  "worker-src 'self' blob:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'",
].join('; ');

export function resolveCorsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  if (!origin) return {};
  const reqOrigin = new URL(request.url).origin;
  const allowed = new Set([
    reqOrigin,
    'capacitor://localhost',
    'ionic://localhost',
    'http://localhost',
    'https://localhost',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://127.0.0.1:8787',
  ]);
  const extra = String(env?.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const o of extra) allowed.add(o);

  if (!allowed.has(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Credentials': 'true',
    Vary: 'Origin',
  };
}

export function applyAssetSecurityHeaders(response, url) {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    headers.set(k, v);
  }
  const ct = headers.get('Content-Type') || '';
  if (ct.includes('text/html') || url.pathname === '/' || url.pathname.endsWith('.html')) {
    headers.set('Content-Security-Policy', ASSET_CSP);
    headers.set('Cache-Control', 'no-cache');
  } else if (url.pathname.startsWith('/assets/')) {
    headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
      ...extraHeaders,
    },
  });
}

export function badRequest(msg) {
  return json({ ok: false, error: msg }, 400);
}

export function unauthorized(msg = 'Sesión no válida o expirada') {
  return json({ ok: false, error: msg }, 401);
}

export function forbidden(msg = 'No tienes permisos para esta acción') {
  return json({ ok: false, error: msg }, 403);
}

export function notFound(msg = 'Recurso no encontrado') {
  return json({ ok: false, error: msg }, 404);
}

export function conflict(msg = 'Conflicto de estado') {
  return json({ ok: false, error: msg }, 409);
}

export function tooManyRequests(msg = 'Demasiados intentos. Intenta más tarde.', retryAfterSec = 60) {
  return json({ ok: false, error: msg }, 429, { 'Retry-After': String(retryAfterSec) });
}

export async function readJson(request, maxBytes = 2 * 1024 * 1024) {
  try {
    const contentLength = Number(request.headers.get('Content-Length') || 0);
    if (contentLength > maxBytes) {
      return { __payloadTooLarge: true };
    }
    const text = await request.text();
    if (text.length > maxBytes) {
      return { __payloadTooLarge: true };
    }
    if (!text) return {};
    const data = JSON.parse(text);
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

export function decodePathParam(raw) {
  try {
    return decodeURIComponent(String(raw || ''));
  } catch {
    return String(raw || '');
  }
}

export function cleanText(val, maxLen = 200) {
  return String(val ?? '').trim().slice(0, maxLen);
}

export function validateUsername(raw) {
  const u = String(raw || '').trim().replace(/^@+/, '').toLowerCase();
  if (!/^[a-z0-9._-]{3,32}$/.test(u)) return null;
  return u;
}

export function roundMoney(val) {
  if (val === null || val === undefined || val === '') return NaN;
  const n = Number(val);
  if (!Number.isFinite(n)) return NaN;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function isPositiveAmount(val, max = 1000000) {
  const n = roundMoney(val);
  return Number.isFinite(n) && n > 0 && n <= max;
}

export function isValidDateStr(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return Number.isFinite(dt.getTime()) && dt.toISOString().slice(0, 10) === str;
}

export function isValidTimeStr(str) {
  return typeof str === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(str);
}

export function isValidCoord(lat, lng) {
  if (lat === null || lat === undefined || lat === '' || lng === null || lng === undefined || lng === '') {
    return false;
  }
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return false;
  if (la < -90 || la > 90 || ln < -180 || ln > 180) return false;
  if (Math.abs(la) < 0.0001 && Math.abs(ln) < 0.0001) return false;
  return true;
}

export function csvEscape(v) {
  let s = String(v ?? '');
  // Neutralize CSV/Excel formula injection (DDE / = + - @ \t \r)
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function escapeSqlLike(val) {
  return String(val ?? '').replace(/[\\%_]/g, (m) => `\\${m}`);
}

export const PAYMENT_METHODS = new Set(['Efectivo', 'Yape', 'Plin']);

export const ALLOWED_MEDIA_FIELDS = new Set([
  'photoProfile',
  'photoDniFront',
  'photoDniBack',
  'photoUtility',
  'photoExterior',
  'photoInterior',
  'confirmationVideo',
]);

export const ALLOWED_IMAGE_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/heic',
  'image/heif',
]);

export const ALLOWED_VIDEO_TYPES = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'video/x-matroska',
]);
