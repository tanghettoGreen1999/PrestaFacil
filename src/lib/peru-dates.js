/**
 * Unified America/Lima (UTC-5, no DST) date helpers & 24-day loan math.
 * Shared across collector app, admin/superadmin views, GPS adapter, and unit tests.
 */

const PERU_OFFSET_MS = -5 * 60 * 60 * 1000;

export function roundMoney(val) {
  if (val === null || val === undefined || val === '') return NaN;
  const n = Number(val);
  if (!Number.isFinite(n)) return NaN;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function isValidDateStr(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return Number.isFinite(dt.getTime()) && dt.toISOString().slice(0, 10) === str;
}

export function getPeruDateStr(nowMs = Date.now()) {
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return new Date(ts + PERU_OFFSET_MS).toISOString().slice(0, 10);
}

export function getPeruTimeStr(nowMs = Date.now()) {
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return new Date(ts + PERU_OFFSET_MS).toISOString().slice(11, 16);
}

export function getPeruDayOfWeek(nowMs = Date.now()) {
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  return new Date(ts + PERU_OFFSET_MS).getUTCDay(); // 0=Sun..6=Sat
}

export function parseLocalDate(str) {
  if (!isValidDateStr(str)) {
    const fallback = getPeruDateStr();
    const [fy, fm, fd] = fallback.split('-').map(Number);
    return new Date(fy, fm - 1, fd);
  }
  const [y, m, d] = str.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function formatLocalDate(dt) {
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getWeekRangeByOffset(weekOffset = 0, refDateStr = null) {
  const baseStr = isValidDateStr(refDateStr) ? refDateStr : getPeruDateStr();
  const [y, m, d] = baseStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay();
  const diffToMon = dow === 0 ? -6 : 1 - dow;
  const mon = new Date(Date.UTC(y, m - 1, d + diffToMon + weekOffset * 7));
  const sun = new Date(mon.getTime() + 6 * 86400000);
  return {
    startStr: mon.toISOString().slice(0, 10),
    endStr: sun.toISOString().slice(0, 10),
  };
}

export function getStartOfWeekStr(refDateStr = null) {
  return getWeekRangeByOffset(0, refDateStr).startStr;
}

export function getStartOfMonthStr(refDateStr = null) {
  const baseStr = isValidDateStr(refDateStr) ? refDateStr : getPeruDateStr();
  return `${baseStr.slice(0, 7)}-01`;
}

/**
 * Generates 24 scheduled collection dates starting the day after startDateStr, skipping Sundays.
 */
export function generate24Schedule(startDateStr) {
  const safeStart = isValidDateStr(startDateStr) ? startDateStr : getPeruDateStr();
  const [y, m, d] = safeStart.split('-').map(Number);
  const cur = new Date(Date.UTC(y, m - 1, d));
  const schedule = [];
  while (schedule.length < 24) {
    cur.setUTCDate(cur.getUTCDate() + 1);
    if (cur.getUTCDay() !== 0) {
      schedule.push(cur.toISOString().slice(0, 10));
    }
  }
  return schedule;
}

/**
 * Calculates accurate loan metrics including 24th-quota rounding remainder reconciliation
 * so loans whose total is not evenly divisible by 24 never get stranded as ghost balances.
 */
export function computeLoanMetrics(loan, todayStr = getPeruDateStr()) {
  const total = roundMoney(loan?.total || 0) || 0;
  const paidAmount = roundMoney(loan?.paidAmount ?? loan?.paid_amount ?? 0) || 0;
  const quotaVal = Math.max(0.01, roundMoney(loan?.dailyQuota ?? loan?.daily_quota ?? total / 24) || 1);
  const rawRemaining = Math.max(0, roundMoney(total - paidAmount));
  // Treat <= S/ 0.05 rounding gap on 24th quota as paid
  const remaining = rawRemaining <= 0.05 && paidAmount >= roundMoney(quotaVal * 24) - 0.05 ? 0 : rawRemaining;

  let schedule = Array.isArray(loan?.schedule) ? loan.schedule : [];
  if (!schedule.length && typeof loan?.schedule_json === 'string') {
    try {
      schedule = JSON.parse(loan.schedule_json);
    } catch {}
  }
  if (!schedule.length) {
    schedule = generate24Schedule(loan?.startDate || loan?.start_date || todayStr);
  }

  const paidQuotasFull =
    remaining <= 0.01 ? 24 : Math.min(24, Math.floor(paidAmount / quotaVal + 0.001));
  const expectedByYesterday = schedule.filter((d) => d < todayStr).length;
  const expectedUpToToday = schedule.filter((d) => d <= todayStr).length;

  // On the 24th quota, expected amount equals exact loan total (absorbs rounding cents)
  const expectedAmountUpToToday =
    expectedUpToToday >= 24 ? total : roundMoney(expectedUpToToday * quotaVal);
  const overdueDays = loan?.status === 'activo' ? Math.max(0, expectedByYesterday - paidQuotasFull) : 0;
  const isOverdue = overdueDays > 0 && remaining > 0.01;
  const isDueToday =
    loan?.status === 'activo' &&
    remaining > 0.01 &&
    (paidAmount + 0.01 < expectedAmountUpToToday || isOverdue);

  const amountDueToday =
    loan?.status === 'activo' && remaining > 0.01
      ? Math.min(remaining, Math.max(0, roundMoney(expectedAmountUpToToday - paidAmount)))
      : 0;

  return {
    total,
    paidAmount,
    quotaVal,
    remaining,
    paidQuotasFull,
    expectedByYesterday,
    expectedUpToToday,
    expectedAmountUpToToday,
    overdueDays,
    isOverdue,
    isDueToday,
    amountDueToday,
    schedule,
  };
}
