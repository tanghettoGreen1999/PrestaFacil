/**
 * D1 Database helpers: sessions, multi-tenant guards, Peru dates, 24-day schedule,
 * PIN status computation, audit logging, idempotency & scheduled maintenance
 */

import { makeId, sha256Hex, toHex, extractToken, SESSION_TTL_MS } from './crypto.js';
import { isValidDateStr, roundMoney } from './http.js';

const PERU_OFFSET_MS = -5 * 60 * 60 * 1000; // America/Lima (UTC-5, no DST)

export function getPeruDateStr(nowMs = Date.now()) {
  return new Date(nowMs + PERU_OFFSET_MS).toISOString().slice(0, 10);
}

export function getPeruTimeStr(nowMs = Date.now()) {
  return new Date(nowMs + PERU_OFFSET_MS).toISOString().slice(11, 16);
}

export const LOAN_FREQUENCY_META = {
  daily: { label: 'Diario', quotaLabel: 'Cuota diaria', suffix: '/d', cuotas: 24, stepDays: 0 },
  weekly: { label: 'Semanal', quotaLabel: 'Cuota semanal', suffix: '/sem', cuotas: 4, stepDays: 7 },
  biweekly: { label: 'Quincenal', quotaLabel: 'Cuota quincenal', suffix: '/quinc', cuotas: 2, stepDays: 14 },
  monthly: { label: 'Mensual', quotaLabel: 'Cuota mensual', suffix: '/mes', cuotas: 1, stepDays: 30 },
};

export function normalizeLoanFrequency(freq) {
  const f = String(freq || 'daily').toLowerCase().trim();
  return LOAN_FREQUENCY_META[f] ? f : 'daily';
}

/**
 * Generates 24 scheduled collection dates starting the day after startDateStr, skipping Sundays.
 */
export function generate24Schedule(startDateStr) {
  const safeStart = isValidDateStr(startDateStr) ? startDateStr : getPeruDateStr();
  const schedule = [];
  const [y, m, d] = safeStart.split('-').map(Number);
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
 * Generates scheduled collection dates by frequency (Option A: daily=24 no Sun, weekly=4, biweekly=2, monthly=1).
 */
export function generateScheduleByFrequency(startDateStr, frequency = 'daily') {
  const freq = normalizeLoanFrequency(frequency);
  if (freq === 'daily') return generate24Schedule(startDateStr);
  const meta = LOAN_FREQUENCY_META[freq];
  const safeStart = isValidDateStr(startDateStr) ? startDateStr : getPeruDateStr();
  const [y, m, d] = safeStart.split('-').map(Number);
  const schedule = [];
  for (let i = 1; i <= meta.cuotas; i++) {
    const cur = new Date(Date.UTC(y, m - 1, d));
    if (freq === 'monthly') {
      cur.setUTCMonth(cur.getUTCMonth() + i);
    } else {
      cur.setUTCDate(cur.getUTCDate() + i * meta.stepDays);
    }
    schedule.push(cur.toISOString().slice(0, 10));
  }
  return schedule;
}

export function computePinStatus(userRow, now = Date.now()) {
  if (!userRow) return 'none';
  const hasPin = Boolean(userRow.has_pin || userRow.pin_hash);
  if (!hasPin) return 'none';
  if (userRow.pin_locked_until && Number(userRow.pin_locked_until) > now) return 'locked';
  return 'active';
}

/**
 * Loads authenticated session WITHOUT exposing password_hash or pin_hash onto the session object.
 */
export async function getSession(request, env) {
  const token = extractToken(request);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  let row = null;
  try {
    row = await env.DB.prepare(
      `SELECT s.token_hash, s.user_id, s.company_id, s.role, s.expires_at,
              u.username, u.full_name, u.phone, u.status AS user_status,
              u.password_updated_at,
              CASE WHEN u.pin_hash IS NOT NULL THEN 1 ELSE 0 END AS has_pin,
              u.pin_attempts, u.pin_locked_until, u.pin_updated_at,
              c.name AS company_name, c.status AS company_status,
              c.max_collectors, c.storage_limit_mb,
              c.city AS company_city, c.city_lat AS company_city_lat, c.city_lng AS company_city_lng
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN companies c ON c.id = s.company_id
       WHERE s.token_hash = ?`
    ).bind(tokenHash).first();
  } catch (err) {
    if (!String(err?.message || '').includes('no such column')) throw err;
    row = await env.DB.prepare(
      `SELECT s.token_hash, s.user_id, s.company_id, s.role, s.expires_at,
              u.username, u.full_name, u.status AS user_status,
              CASE WHEN u.pin_hash IS NOT NULL THEN 1 ELSE 0 END AS has_pin,
              u.pin_attempts, u.pin_locked_until, u.pin_updated_at,
              c.name AS company_name, c.status AS company_status,
              c.max_collectors, c.storage_limit_mb
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN companies c ON c.id = s.company_id
       WHERE s.token_hash = ?`
    ).bind(tokenHash).first();
  }

  if (!row) return null;
  if (row.expires_at < Date.now() || row.user_status !== 'active') {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
    return null;
  }
  if (row.role !== 'superadmin' && row.company_status !== 'active') {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
    return null;
  }
  return row;
}

/**
 * Loads password_hash / pin_hash strictly for auth verification routes.
 */
export async function getUserSecrets(env, userId) {
  return await env.DB.prepare(
    `SELECT id, password_hash, pin_hash, pin_attempts, pin_locked_until FROM users WHERE id = ?`
  )
    .bind(userId)
    .first();
}

export async function createSession(env, user) {
  const rawToken = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await sha256Hex(rawToken);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND expires_at < ?').bind(user.id, now),
    env.DB.prepare(
      `INSERT INTO sessions (token_hash, user_id, company_id, role, expires_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(tokenHash, user.id, user.company_id || null, user.role, expiresAt, now),
  ]);
  return { rawToken, expiresAt };
}

export async function touchCompanySync(env, companyId, now = Date.now()) {
  if (!companyId) return;
  try {
    await env.DB.prepare('UPDATE companies SET last_mutation_at = ? WHERE id = ?')
      .bind(now, companyId)
      .run();
  } catch {
    // Graceful no-op on pre-migration DB without last_mutation_at
  }
}

export async function logAudit(env, companyId, userId, action, detail = '') {
  try {
    await env.DB.prepare(
      `INSERT INTO audit_logs (id, company_id, user_id, action, detail, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).bind(makeId('aud'), companyId || null, userId, action, String(detail || '').slice(0, 500), Date.now()).run();
  } catch {
    // Audit logging should never crash a valid transaction
  }
}

export async function checkMutation(env, companyId, mutationId) {
  if (!mutationId) return null;
  try {
    return await env.DB.prepare(
      `SELECT entity_type, entity_id FROM mutations WHERE company_id = ? AND mutation_id = ?`
    ).bind(companyId, mutationId).first();
  } catch (err) {
    if (String(err?.message || '').includes('no such table')) {
      return null;
    }
    throw err;
  }
}

export async function recordMutation(env, companyId, mutationId, entityType, entityId) {
  if (!mutationId) return;
  try {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO mutations (company_id, mutation_id, entity_type, entity_id, created_at)
       VALUES (?, ?, ?, ?, ?)`
    ).bind(companyId, mutationId, entityType, entityId, Date.now()).run();
  } catch {}
}

/**
 * Computes whether an active loan is overdue relative to todayStr.
 * Handles 24th-quota rounding remainder cleanly so fully paid loans aren't stranded.
 */
export function computeLoanOverdueInfo(loan, todayStr) {
  let sched = [];
  try {
    sched = JSON.parse(loan.schedule_json || '[]');
  } catch {
    sched = [];
  }
  const freqMeta = LOAN_FREQUENCY_META[normalizeLoanFrequency(loan.frequency)] || LOAN_FREQUENCY_META.daily;
  const targetQuotas = Array.isArray(sched) && sched.length > 0 ? sched.length : freqMeta.cuotas;
  if (loan.status !== 'activo') return { isOverdue: false, overdueDays: 0, paidQuotas: targetQuotas, totalQuotas: targetQuotas };
  const total = roundMoney(loan.total || 0);
  const paid = roundMoney(loan.paid_amount || 0);
  const quota = Math.max(0.01, Number(loan.daily_quota || 1));
  const paidQuotas =
    total > 0 && paid >= total - 0.01
      ? targetQuotas
      : Math.min(targetQuotas, Math.floor(paid / quota + 0.001));
  const expectedByYesterday = Array.isArray(sched) ? sched.filter((d) => d < todayStr).length : 0;
  const overdueDays = Math.max(0, expectedByYesterday - paidQuotas);
  return { isOverdue: overdueDays > 0, overdueDays, paidQuotas, totalQuotas: targetQuotas };
}

/**
 * Hourly scheduled maintenance via Cloudflare Cron Trigger:
 * 1) Purges expired sessions globally
 * 2) Enforces per-company GPS trail history retention
 */
export async function runScheduledMaintenance(env) {
  const now = Date.now();
  try {
    await env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now).run();
  } catch (err) {
    console.error('[Cron] Failed pruning sessions:', err);
  }

  try {
    const companies = await env.DB.prepare(
      `SELECT c.id, COALESCE(g.retention_days, 2) AS retention_days
       FROM companies c
       LEFT JOIN company_gps_settings g ON g.company_id = c.id`
    ).all();
    const rows = companies.results || [];
    const stmts = [];
    for (const row of rows) {
      const days = Math.min(30, Math.max(1, Number(row.retention_days || 2)));
      const cutoff = now - days * 24 * 60 * 60 * 1000;
      stmts.push(
        env.DB.prepare('DELETE FROM collector_location_history WHERE company_id = ? AND recorded_at < ?').bind(
          row.id,
          cutoff
        )
      );
    }
    for (let i = 0; i < stmts.length; i += 50) {
      await env.DB.batch(stmts.slice(i, i + 50));
    }
  } catch (err) {
    console.error('[Cron] Failed pruning GPS history:', err);
  }
}
