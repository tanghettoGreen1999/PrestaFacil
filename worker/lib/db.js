/**
 * D1 Database helpers: sessions, multi-tenant guards, Peru dates, 24-day schedule,
 * PIN status computation, audit logging & idempotency
 */

import { makeId, sha256Hex, toHex, extractToken, SESSION_TTL_MS } from './crypto.js';

const PERU_OFFSET_MS = -5 * 60 * 60 * 1000; // America/Lima (UTC-5, no DST)

let mutationsTableReady = false;

export function getPeruDateStr(nowMs = Date.now()) {
  return new Date(nowMs + PERU_OFFSET_MS).toISOString().slice(0, 10);
}

export function getPeruTimeStr(nowMs = Date.now()) {
  return new Date(nowMs + PERU_OFFSET_MS).toISOString().slice(11, 16);
}

/**
 * Generates 24 scheduled collection dates starting the day after startDateStr, skipping Sundays.
 */
export function generate24Schedule(startDateStr) {
  const schedule = [];
  const [y, m, d] = startDateStr.split('-').map(Number);
  const cur = new Date(Date.UTC(y, m - 1, d));
  while (schedule.length < 24) {
    cur.setUTCDate(cur.getUTCDate() + 1);
    if (cur.getUTCDay() !== 0) {
      schedule.push(cur.toISOString().slice(0, 10));
    }
  }
  return schedule;
}

export function computePinStatus(userRow, now = Date.now()) {
  if (!userRow || !userRow.pin_hash) return 'none';
  if (userRow.pin_locked_until && Number(userRow.pin_locked_until) > now) return 'locked';
  return 'active';
}

export async function getSession(request, env) {
  const token = extractToken(request);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  let row = null;
  try {
    row = await env.DB.prepare(
      `SELECT s.token_hash, s.user_id, s.company_id, s.role, s.expires_at,
              u.username, u.full_name, u.phone, u.status AS user_status,
              u.password_hash, u.password_updated_at, u.pin_hash, u.pin_attempts, u.pin_locked_until, u.pin_updated_at,
              c.name AS company_name, c.status AS company_status,
              c.max_collectors, c.storage_limit_mb,
              c.city AS company_city, c.city_lat AS company_city_lat, c.city_lng AS company_city_lng
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN companies c ON c.id = s.company_id
       WHERE s.token_hash = ?`
    ).bind(tokenHash).first();
  } catch {
    row = await env.DB.prepare(
      `SELECT s.token_hash, s.user_id, s.company_id, s.role, s.expires_at,
              u.username, u.full_name, u.status AS user_status,
              u.password_hash, u.pin_hash, u.pin_attempts, u.pin_locked_until, u.pin_updated_at,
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

export async function createSession(env, user) {
  const rawToken = toHex(crypto.getRandomValues(new Uint8Array(32)));
  const tokenHash = await sha256Hex(rawToken);
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  await env.DB.prepare(
    `INSERT INTO sessions (token_hash, user_id, company_id, role, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(tokenHash, user.id, user.company_id || null, user.role, expiresAt, now).run();
  return { rawToken, expiresAt };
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

export async function ensureMutationsTable(env) {
  if (mutationsTableReady) return;
  try {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS mutations (
        company_id TEXT NOT NULL,
        mutation_id TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (company_id, mutation_id)
      )`
    ).run();
    mutationsTableReady = true;
  } catch {}
}

export async function checkMutation(env, companyId, mutationId) {
  if (!mutationId) return null;
  await ensureMutationsTable(env);
  try {
    return await env.DB.prepare(
      `SELECT entity_type, entity_id FROM mutations WHERE company_id = ? AND mutation_id = ?`
    ).bind(companyId, mutationId).first();
  } catch {
    return null;
  }
}

export async function recordMutation(env, companyId, mutationId, entityType, entityId) {
  if (!mutationId) return;
  await ensureMutationsTable(env);
  try {
    await env.DB.prepare(
      `INSERT OR IGNORE INTO mutations (company_id, mutation_id, entity_type, entity_id, created_at)
       VALUES (?, ?, ?, ?, ?)`
    ).bind(companyId, mutationId, entityType, entityId, Date.now()).run();
  } catch {}
}

/**
 * Computes whether an active loan is overdue relative to todayStr
 */
export function computeLoanOverdueInfo(loan, todayStr) {
  if (loan.status !== 'activo') return { isOverdue: false, overdueDays: 0, paidQuotas: 24 };
  let sched = [];
  try {
    sched = JSON.parse(loan.schedule_json || '[]');
  } catch {
    sched = [];
  }
  const quota = Math.max(0.01, Number(loan.daily_quota || 1));
  const paidQuotas = Math.min(24, Math.floor(Number(loan.paid_amount || 0) / quota + 0.001));
  const expectedByYesterday = sched.filter((d) => d < todayStr).length;
  const overdueDays = Math.max(0, expectedByYesterday - paidQuotas);
  return { isOverdue: overdueDays > 0, overdueDays, paidQuotas };
}
