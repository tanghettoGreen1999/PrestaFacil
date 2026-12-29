/**
 * HTTP response helpers & strict server-side input validators
 */

export const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
};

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

export async function readJson(request) {
  try {
    const data = await request.json();
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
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
  const n = Number(val);
  if (!Number.isFinite(n)) return NaN;
  return Math.round(n * 100) / 100;
}

export function isPositiveAmount(val, max = 1000000) {
  const n = roundMoney(val);
  return Number.isFinite(n) && n > 0 && n <= max;
}

export function isValidDateStr(str) {
  return typeof str === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(str);
}

export function isValidCoord(lat, lng) {
  const la = Number(lat);
  const ln = Number(lng);
  return Number.isFinite(la) && Number.isFinite(ln) && la >= -90 && la <= 90 && ln >= -180 && ln <= 180;
}

export function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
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
