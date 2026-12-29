/**
 * Shared security, formatting, validation, and UI utility helpers.
 */

export const DEFAULT_SVG_AVATAR =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 80 80'%3E%3Crect width='80' height='80' rx='40' fill='%231e293b'/%3E%3Ccircle cx='40' cy='31' r='13' fill='%2364748b'/%3E%3Cpath d='M18 68c4-14 14-20 22-20s18 6 22 20' fill='%2364748b'/%3E%3C/svg%3E";

export function escapeHTML(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const esc = escapeHTML;

/**
 * Validates and HTML-escapes image URLs. Rejects javascript:, data:image/svg+xml, and quotes.
 */
export function safeImageSrc(src) {
  if (!src || typeof src !== 'string') return DEFAULT_SVG_AVATAR;
  const trimmed = src.trim();
  if (/["'<>\\\r\n]/.test(trimmed)) return DEFAULT_SVG_AVATAR;
  if (trimmed.startsWith('data:image/svg')) return DEFAULT_SVG_AVATAR;
  if (
    trimmed.startsWith('data:image/jpeg') ||
    trimmed.startsWith('data:image/jpg') ||
    trimmed.startsWith('data:image/png') ||
    trimmed.startsWith('data:image/webp') ||
    trimmed.startsWith('/api/app/media/') ||
    trimmed.startsWith('blob:')
  ) {
    return escapeHTML(trimmed);
  }
  if (trimmed.startsWith('https://')) {
    try {
      const u = new URL(trimmed);
      if (u.protocol === 'https:') return escapeHTML(u.href);
    } catch {
      return DEFAULT_SVG_AVATAR;
    }
  }
  return DEFAULT_SVG_AVATAR;
}

export function parseCoord(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export function isValidCoord(lat, lng) {
  const la = parseCoord(lat);
  const ln = parseCoord(lng);
  if (la === null || ln === null) return false;
  if (la < -90 || la > 90 || ln < -180 || ln > 180) return false;
  if (Math.abs(la) < 0.0001 && Math.abs(ln) < 0.0001) return false;
  return true;
}

export function money(val) {
  const n = Number(val);
  const safe = Number.isFinite(n) ? n : 0;
  return `S/ ${safe.toLocaleString('es-PE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function cleanWaPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 9 && digits.startsWith('9')) return `51${digits}`;
  return digits;
}

export const cleanPhoneWa = cleanWaPhone;

/**
 * Escapes CSV values AND neutralizes Excel/Google Sheets formula injection (= + - @ \t \r).
 */
export function csvEscape(val) {
  let s = String(val ?? '');
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  return `"${s.replace(/"/g, '""')}"`;
}

export function debounce(fn, delayMs = 180) {
  let timer = null;
  return function debounced(...args) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn.apply(this, args);
    }, delayMs);
  };
}

/**
 * Prevents double-submit on async form/button mutations by disabling trigger until settled.
 */
export async function withSubmitLock(btn, fn) {
  if (!btn) return await fn();
  if (btn.dataset.pfSubmitting === '1') return undefined;
  btn.dataset.pfSubmitting = '1';
  const prevDisabled = btn.disabled;
  btn.disabled = true;
  btn.classList.add('opacity-60', 'pointer-events-none');
  try {
    return await fn();
  } finally {
    delete btn.dataset.pfSubmitting;
    btn.disabled = prevDisabled;
    btn.classList.remove('opacity-60', 'pointer-events-none');
  }
}

export function makeClientUuid(prefix = 'id') {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}
