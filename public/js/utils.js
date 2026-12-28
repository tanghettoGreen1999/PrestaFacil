/**
 * Core utilities: HTML escaping, tabular currency, haptics, Peru dates,
 * 24-quota punctuality engine, GPS Haversine, Canvas image compression & WhatsApp
 */

const PERU_OFFSET_MS = -5 * 60 * 60 * 1000;

export function escapeHTML(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function money(n) {
  const num = Number(n || 0);
  return 'S/ ' + (Number.isFinite(num) ? num : 0).toFixed(2);
}

export function roundMoney(n) {
  const num = Number(n);
  return Number.isFinite(num) ? Math.round(num * 100) / 100 : 0;
}

export function getPeruDate(nowMs = Date.now()) {
  return new Date(nowMs + PERU_OFFSET_MS).toISOString().slice(0, 10);
}

export function getPeruTime(nowMs = Date.now()) {
  return new Date(nowMs + PERU_OFFSET_MS).toISOString().slice(11, 16);
}

export function makeMutationId(prefix = 'mut') {
  const rand = crypto?.randomUUID
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 16)
    : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}`;
}

export function haptic(pattern = 10) {
  try {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      navigator.vibrate(pattern);
    }
  } catch {}
}

export function generatePassword(len = 12) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$%';
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return [...arr].map((x) => chars[x % chars.length]).join('');
}

export function waPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.startsWith('51') ? digits : '51' + digits;
}

export function buildWaUrl(phone, text) {
  const num = waPhone(phone);
  const encoded = encodeURIComponent(text || '');
  return num ? `https://wa.me/${num}?text=${encoded}` : `https://wa.me/?text=${encoded}`;
}

export function toast(msg, type = 'ok', duration = 3200) {
  const box = document.getElementById('toastBox');
  if (!box) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  box.appendChild(el);
  if (type === 'err') haptic([30, 30, 30]);
  else if (type === 'ok') haptic(12);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(-6px)';
    el.style.transition = 'opacity 180ms ease, transform 180ms ease';
    setTimeout(() => el.remove(), 200);
  }, duration);
}

export function debounce(fn, ms = 180) {
  let t = null;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}

export function relativeTime(ts) {
  if (!ts) return 'Sin registro';
  const diffSec = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000));
  if (diffSec < 60) return `hace ${diffSec}s`;
  const min = Math.floor(diffSec / 60);
  if (min < 60) return `hace ${min} min`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return `hace ${hrs}h`;
  return `hace ${Math.floor(hrs / 24)}d`;
}

export function generate24Schedule(startDateStr) {
  const schedule = [];
  const [y, m, d] = String(startDateStr || getPeruDate()).split('-').map(Number);
  const cur = new Date(Date.UTC(y, m - 1, d));
  while (schedule.length < 24) {
    cur.setUTCDate(cur.getUTCDate() + 1);
    if (cur.getUTCDay() !== 0) {
      schedule.push(cur.toISOString().slice(0, 10));
    }
  }
  return schedule;
}

/**
 * Evaluates all 24 quotas of a loan with historical punctuality:
 * - 'on-time': quota covered by payments made on or before scheduled date
 * - 'late': quota covered by a payment made AFTER scheduled date
 * - 'overdue': unpaid and scheduled date < today
 * - 'today': unpaid and scheduled date === today
 * - 'future': upcoming
 */
export function evaluate24Quotas(loan, loanPayments = [], todayStr = getPeruDate()) {
  let sched = [];
  try {
    sched = JSON.parse(loan.schedule_json || '[]');
  } catch {
    sched = [];
  }
  if (sched.length < 24) sched = generate24Schedule(loan.start_date || todayStr);

  const quota = Math.max(0.01, Number(loan.daily_quota || 1));
  const sortedPays = [...loanPayments].sort((a, b) => {
    if (a.paid_date !== b.paid_date) return a.paid_date < b.paid_date ? -1 : 1;
    return (a.created_at || 0) - (b.created_at || 0);
  });

  // Track the exact payment date that completed each cumulative quota threshold
  const quotaCompletionDate = new Array(24).fill(null);
  let cumulative = 0;
  let nextIdx = 0;
  for (const p of sortedPays) {
    cumulative = roundMoney(cumulative + Number(p.amount || 0));
    while (nextIdx < 24 && cumulative + 0.01 >= roundMoney(quota * (nextIdx + 1))) {
      quotaCompletionDate[nextIdx] = p.paid_date;
      nextIdx++;
    }
  }

  // Fallback if paid_amount on loan exceeds synced payment rows
  const paidFullByAmount = Math.min(24, Math.floor(Number(loan.paid_amount || 0) / quota + 0.001));
  for (let i = nextIdx; i < paidFullByAmount; i++) {
    quotaCompletionDate[i] = sched[i] || todayStr;
  }

  let onTimeCount = 0;
  let lateCount = 0;
  let overdueCount = 0;

  const cells = sched.slice(0, 24).map((dueDate, i) => {
    const paidDate = quotaCompletionDate[i];
    let state = 'future';
    if (paidDate) {
      if (paidDate <= dueDate) {
        state = 'on-time';
        onTimeCount++;
      } else {
        state = 'late';
        lateCount++;
      }
    } else if (loan.status === 'activo') {
      if (dueDate < todayStr) {
        state = 'overdue';
        overdueCount++;
      } else if (dueDate === todayStr) {
        state = 'today';
      }
    }
    return {
      index: i + 1,
      dueDate,
      paidDate,
      state,
    };
  });

  return {
    cells,
    paidQuotas: Math.max(nextIdx, paidFullByAmount),
    onTimeCount,
    lateCount,
    overdueCount,
    isOverdue: overdueCount > 0,
  };
}

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function formatDistance(meters) {
  if (!Number.isFinite(meters)) return '—';
  if (meters < 1000) return `${Math.round(meters)} m`;
  return `${(meters / 1000).toFixed(1)} km`;
}

/**
 * Compresses an image file via HTMLCanvasElement before uploading to R2
 * Max dimension 1440px, JPEG/WebP quality 0.80 -> reduces 4-8MB phone photos to ~150-300KB
 */
export async function compressImageCanvas(file, maxSide = 1440, quality = 0.8) {
  if (!file || !file.type?.startsWith('image/')) return file;
  return new Promise((resolve) => {
    const img = new Image();
    const objUrl = URL.createObjectURL(file);
    img.onload = () => {
      try {
        let { width, height } = img;
        if (width > maxSide || height > maxSide) {
          const ratio = Math.min(maxSide / width, maxSide / height);
          width = Math.round(width * ratio);
          height = Math.round(height * ratio);
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, width, height);
        canvas.toBlob(
          (blob) => {
            URL.revokeObjectURL(objUrl);
            if (!blob || blob.size >= file.size) {
              resolve(file);
              return;
            }
            const baseName = (file.name || 'foto').replace(/\.[^.]+$/, '');
            resolve(new File([blob], `${baseName}.jpg`, { type: 'image/jpeg' }));
          },
          'image/jpeg',
          quality
        );
      } catch {
        URL.revokeObjectURL(objUrl);
        resolve(file);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objUrl);
      resolve(file);
    };
    img.src = objUrl;
  });
}

export const MEDIA_SLOTS = [
  { key: 'photoProfile', label: 'Foto cliente', short: 'Perfil' },
  { key: 'photoDniFront', label: 'DNI frente', short: 'DNI Frente' },
  { key: 'photoDniBack', label: 'DNI reverso', short: 'DNI Reverso' },
  { key: 'photoUtility', label: 'Recibo luz/agua', short: 'Recibo' },
  { key: 'photoExterior', label: 'Fachada exterior', short: 'Fachada' },
  { key: 'photoInterior', label: 'Interior negocio', short: 'Negocio' },
];
