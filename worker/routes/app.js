/**
 * Field Operations routes (/api/app/*) — Collector & Admin
 * Strict company_id isolation + STRICT collector route RBAC (only assigned clients)
 * + Private R2 media guard + Collector Activity & Safe Soft-Delete Trash
 */

import { makeId } from '../lib/crypto.js';
import {
  json,
  badRequest,
  forbidden,
  notFound,
  readJson,
  cleanText,
  roundMoney,
  isPositiveAmount,
  isValidDateStr,
  isValidCoord,
  PAYMENT_METHODS,
  ALLOWED_MEDIA_FIELDS,
  ALLOWED_IMAGE_TYPES,
  ALLOWED_VIDEO_TYPES,
  SECURITY_HEADERS,
} from '../lib/http.js';
import {
  logAudit,
  getPeruDateStr,
  getPeruTimeStr,
  generate24Schedule,
  checkMutation,
  recordMutation,
} from '../lib/db.js';

/**
 * STRICT multi-tenant + route guard:
 * - Admin: any non-deleted client within session.company_id
 * - Collector: ONLY non-deleted clients explicitly assigned to session.user_id
 */
async function getAuthorizedClient(env, session, clientId) {
  const client = await env.DB.prepare('SELECT * FROM clients WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
    .bind(clientId, session.company_id)
    .first();
  if (!client) return null;
  if (session.role === 'collector' && client.assigned_collector_id !== session.user_id) {
    return null;
  }
  return client;
}

function normalizeDni(val) {
  return String(val || '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toUpperCase()
    .slice(0, 20);
}

function normalizePhoneDigits(val) {
  const digits = String(val || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.length > 9 ? digits.slice(-9) : digits;
}

async function resolveSafeId(env, table, rawId, prefix) {
  const cleaned = cleanText(rawId, 64);
  if (cleaned && /^[a-zA-Z0-9_-]{4,64}$/.test(cleaned)) {
    const taken = await env.DB.prepare(`SELECT id FROM ${table} WHERE id = ?`).bind(cleaned).first();
    if (!taken) return cleaned;
  }
  return makeId(prefix);
}

export async function handleAppRoutes(path, method, request, env, session) {
  if (!path.startsWith('/api/app/')) return null;
  if (!['collector', 'admin'].includes(session.role)) {
    return forbidden('Acceso restringido a cobradores y administradores.');
  }

  const companyId = session.company_id;
  if (!companyId) return forbidden('Usuario sin empresa asociada.');
  const today = getPeruDateStr();
  const now = Date.now();
  const url = new URL(request.url);

  // GET /api/app/sync — Offline-first snapshot strictly scoped to company & collector route (+ incremental ?since= optimization)
  if (path === '/api/app/sync' && method === 'GET') {
    const isCollector = session.role === 'collector';
    const sinceParam = Number(url.searchParams.get('since') || 0);
    let lastModified = now;

    try {
      const modRow = await env.DB.prepare(
        `SELECT MAX(ts) AS last_mod FROM (
           SELECT MAX(COALESCE(updated_at, created_at, 0)) AS ts FROM clients WHERE company_id = ?
           UNION ALL
           SELECT MAX(COALESCE(updated_at, created_at, 0)) AS ts FROM loans WHERE company_id = ?
           UNION ALL
           SELECT MAX(COALESCE(created_at, 0)) AS ts FROM payments WHERE company_id = ?
           UNION ALL
           SELECT MAX(COALESCE(created_at, 0)) AS ts FROM visits WHERE company_id = ?
           UNION ALL
           SELECT MAX(COALESCE(created_at, 0)) AS ts FROM media_files WHERE company_id = ?
         )`
      )
        .bind(companyId, companyId, companyId, companyId, companyId)
        .first();
      lastModified = Number(modRow?.last_mod || 0);
      if (Number.isFinite(sinceParam) && sinceParam > 0 && lastModified > 0 && lastModified <= sinceParam) {
        return json({ ok: true, unchanged: true, serverTime: now, today, lastModified });
      }
    } catch {
      lastModified = now;
    }

    const [clientsRes, loansRes, paymentsRes, visitsRes, mediaRes, storageRow, todayMethodsRes] = await Promise.all([
      isCollector
        ? env.DB.prepare(
            `SELECT * FROM clients
             WHERE company_id = ? AND assigned_collector_id = ? AND deleted_at IS NULL
             ORDER BY updated_at DESC`
          )
            .bind(companyId, session.user_id)
            .all()
        : env.DB.prepare('SELECT * FROM clients WHERE company_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC')
            .bind(companyId)
            .all(),
      isCollector
        ? env.DB.prepare(
            `SELECT l.* FROM loans l
             JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
             WHERE l.company_id = ? AND c.assigned_collector_id = ? AND l.deleted_at IS NULL AND c.deleted_at IS NULL
             ORDER BY l.created_at DESC`
          )
            .bind(companyId, session.user_id)
            .all()
        : env.DB.prepare('SELECT * FROM loans WHERE company_id = ? AND deleted_at IS NULL ORDER BY created_at DESC')
            .bind(companyId)
            .all(),
      isCollector
        ? env.DB.prepare(
            `SELECT p.* FROM payments p
             JOIN clients c ON c.id = p.client_id AND c.company_id = p.company_id
             WHERE p.company_id = ? AND (p.collector_id = ? OR c.assigned_collector_id = ?) AND c.deleted_at IS NULL
             ORDER BY p.created_at DESC LIMIT 1200`
          )
            .bind(companyId, session.user_id, session.user_id)
            .all()
        : env.DB.prepare('SELECT * FROM payments WHERE company_id = ? ORDER BY created_at DESC LIMIT 1500')
            .bind(companyId)
            .all(),
      (isCollector
        ? env.DB.prepare(
            `SELECT v.* FROM visits v
             JOIN clients c ON c.id = v.client_id AND c.company_id = v.company_id
             WHERE v.company_id = ? AND (v.collector_id = ? OR c.assigned_collector_id = ?) AND c.deleted_at IS NULL
             ORDER BY v.created_at DESC LIMIT 500`
          )
            .bind(companyId, session.user_id, session.user_id)
            .all()
        : env.DB.prepare('SELECT * FROM visits WHERE company_id = ? ORDER BY created_at DESC LIMIT 500')
            .bind(companyId)
            .all()
      ).catch(() => ({ results: [] })),
      isCollector
        ? env.DB.prepare(
            `SELECT m.id, m.client_id, m.field_name, m.mime_type, m.size_bytes, m.created_at
             FROM media_files m
             JOIN clients c ON c.id = m.client_id AND c.company_id = m.company_id
             WHERE m.company_id = ? AND c.assigned_collector_id = ? AND c.deleted_at IS NULL
             ORDER BY m.created_at DESC`
          )
            .bind(companyId, session.user_id)
            .all()
        : env.DB.prepare(
            `SELECT id, client_id, field_name, mime_type, size_bytes, created_at
             FROM media_files WHERE company_id = ? ORDER BY created_at DESC`
          )
            .bind(companyId)
            .all(),
      env.DB.prepare('SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM media_files WHERE company_id = ?')
        .bind(companyId)
        .first(),
      env.DB.prepare(
        `SELECT method, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
         FROM payments
         WHERE company_id = ? AND collector_id = ? AND paid_date = ?
         GROUP BY method`
      )
        .bind(companyId, session.user_id, today)
        .all(),
    ]);

    return json({
      ok: true,
      unchanged: false,
      serverTime: now,
      lastModified: Math.max(lastModified, 1),
      today,
      storageUsedBytes: Number(storageRow?.total_bytes || 0),
      storageLimitMb: Number(session.storage_limit_mb || 500),
      myTodayMethods: todayMethodsRes.results || [],
      clients: clientsRes.results || [],
      loans: loansRes.results || [],
      payments: paymentsRes.results || [],
      visits: visitsRes.results || [],
      media: mediaRes.results || [],
    });
  }

  // GET /api/app/activity — Collector's OWN recent movements ONLY
  if (path === '/api/app/activity' && method === 'GET') {
    const typeFilter = cleanText(url.searchParams.get('type') || 'todos', 32);
    const [paysRes, loansRes, clientsRes] = await Promise.all([
      env.DB.prepare(
        `SELECT p.id, p.amount, p.method, p.paid_date, p.paid_time, p.created_at,
                c.first_name || ' ' || c.last_name AS client_name
         FROM payments p
         LEFT JOIN clients c ON c.id = p.client_id AND c.company_id = p.company_id
         WHERE p.company_id = ? AND p.collector_id = ?
         ORDER BY p.created_at DESC LIMIT 30`
      ).bind(companyId, session.user_id).all(),
      env.DB.prepare(
        `SELECT l.id, l.principal, l.total, l.status, l.created_at,
                c.first_name || ' ' || c.last_name AS client_name
         FROM loans l
         JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
         WHERE l.company_id = ? AND l.created_by = ? AND c.assigned_collector_id = ? AND l.deleted_at IS NULL
         ORDER BY l.created_at DESC LIMIT 20`
      ).bind(companyId, session.user_id, session.user_id).all(),
      env.DB.prepare(
        `SELECT id, first_name || ' ' || last_name AS client_name, dni, created_at
         FROM clients
         WHERE company_id = ? AND assigned_collector_id = ? AND deleted_at IS NULL
         ORDER BY created_at DESC LIMIT 20`
      ).bind(companyId, session.user_id).all(),
    ]);

    const items = [];
    if (typeFilter === 'todos' || typeFilter === 'pago') {
      for (const p of paysRes.results || []) {
        items.push({
          type: 'pago',
          id: p.id,
          title: `Cobro S/ ${Number(p.amount).toFixed(2)} (${p.method})`,
          subtitle: `${p.client_name || 'Cliente'} · ${p.paid_date} ${p.paid_time || ''}`,
          created_at: p.created_at,
        });
      }
    }
    if (typeFilter === 'todos' || typeFilter === 'prestamo') {
      for (const l of loansRes.results || []) {
        items.push({
          type: 'prestamo',
          id: l.id,
          title: `Préstamo S/ ${Number(l.principal).toFixed(2)}`,
          subtitle: `${l.client_name || 'Cliente'} · Total S/ ${Number(l.total).toFixed(2)}`,
          created_at: l.created_at,
        });
      }
    }
    if (typeFilter === 'todos' || typeFilter === 'cliente') {
      for (const c of clientsRes.results || []) {
        items.push({
          type: 'cliente',
          id: c.id,
          title: `Cliente agregado: ${c.client_name}`,
          subtitle: `DNI ${c.dni || '—'}`,
          created_at: c.created_at,
        });
      }
    }

    items.sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
    return json({ ok: true, items: items.slice(0, 40) });
  }

  // GET /api/app/trash & POST /api/app/trash/restore (Collector sees ONLY own soft-deleted items)
  if (path === '/api/app/trash' && method === 'GET') {
    const isCollector = session.role === 'collector';
    const [clientsRes, loansRes] = await Promise.all([
      isCollector
        ? env.DB.prepare(
            `SELECT id, first_name, last_name, dni, deleted_at FROM clients
             WHERE company_id = ? AND assigned_collector_id = ? AND deleted_by = ? AND deleted_at IS NOT NULL
             ORDER BY deleted_at DESC LIMIT 30`
          ).bind(companyId, session.user_id, session.user_id).all()
        : env.DB.prepare(
            `SELECT id, first_name, last_name, dni, deleted_at FROM clients
             WHERE company_id = ? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 50`
          ).bind(companyId).all(),
      isCollector
        ? env.DB.prepare(
            `SELECT l.id, l.principal, l.total, l.deleted_at, c.first_name || ' ' || c.last_name AS client_name
             FROM loans l LEFT JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
             WHERE l.company_id = ? AND l.deleted_by = ? AND l.deleted_at IS NOT NULL
             ORDER BY l.deleted_at DESC LIMIT 30`
          ).bind(companyId, session.user_id).all()
        : env.DB.prepare(
            `SELECT l.id, l.principal, l.total, l.deleted_at, c.first_name || ' ' || c.last_name AS client_name
             FROM loans l LEFT JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
             WHERE l.company_id = ? AND l.deleted_at IS NOT NULL ORDER BY l.deleted_at DESC LIMIT 50`
          ).bind(companyId).all(),
    ]);
    return json({ ok: true, clients: clientsRes.results || [], loans: loansRes.results || [] });
  }

  if (path === '/api/app/trash/restore' && method === 'POST') {
    const body = await readJson(request);
    const entityType = cleanText(body.entityType, 20);
    const entityId = cleanText(body.entityId, 64);
    if (!['client', 'loan'].includes(entityType) || !entityId) {
      return badRequest('entityType y entityId requeridos.');
    }

    if (entityType === 'client') {
      const cli = await env.DB.prepare('SELECT * FROM clients WHERE id = ? AND company_id = ? AND deleted_at IS NOT NULL')
        .bind(entityId, companyId)
        .first();
      if (!cli) return notFound('Cliente no encontrado en papelera.');
      if (session.role === 'collector' && (cli.assigned_collector_id !== session.user_id || cli.deleted_by !== session.user_id)) {
        return forbidden('No tienes permisos para restaurar este cliente.');
      }
      await env.DB.prepare('UPDATE clients SET deleted_at = NULL, deleted_by = NULL, updated_at = ? WHERE id = ? AND company_id = ?')
        .bind(now, entityId, companyId)
        .run();
      await logAudit(env, companyId, session.user_id, 'RESTAURAR_PAPELERA', `Cliente restaurado: ${cli.first_name} ${cli.last_name}`);
    } else {
      const ln = await env.DB.prepare('SELECT * FROM loans WHERE id = ? AND company_id = ? AND deleted_at IS NOT NULL')
        .bind(entityId, companyId)
        .first();
      if (!ln) return notFound('Préstamo no encontrado en papelera.');
      if (session.role === 'collector' && ln.deleted_by !== session.user_id) {
        return forbidden('No tienes permisos para restaurar este préstamo.');
      }
      await env.DB.prepare('UPDATE loans SET deleted_at = NULL, deleted_by = NULL, updated_at = ? WHERE id = ? AND company_id = ?')
        .bind(now, entityId, companyId)
        .run();
      await logAudit(env, companyId, session.user_id, 'RESTAURAR_PAPELERA', `Préstamo restaurado: ${ln.id}`);
    }
    return json({ ok: true });
  }

  // Helper: read silent company live-tracking boost status (auto-creates table if needed)
  async function readLiveTrackingBoost() {
    try {
      const row = await env.DB.prepare(
        'SELECT requested_until FROM live_tracking_requests WHERE company_id = ?'
      )
        .bind(companyId)
        .first();
      const until = Number(row?.requested_until || 0);
      const active = until > now;
      return {
        liveBoostActive: active,
        liveBoostUntil: active ? until : 0,
        liveBoostRemainingSec: active ? Math.max(0, Math.ceil((until - now) / 1000)) : 0,
      };
    } catch {
      return { liveBoostActive: false, liveBoostUntil: 0, liveBoostRemainingSec: 0 };
    }
  }

  // GET /api/app/location/status — Lightweight silent poll for collectors to detect active "Ver en vivo" window
  if (path === '/api/app/location/status' && method === 'GET') {
    const boost = await readLiveTrackingBoost();
    return json({ ok: true, serverTime: now, ...boost });
  }

  // POST /api/app/location — Precise 15s collector GPS ping + adaptive trail history (>12m, >=60s, or live boost)
  if (path === '/api/app/location' && method === 'POST') {
    const body = await readJson(request);
    if (!isValidCoord(body.lat, body.lng)) {
      return badRequest('Coordenadas GPS inválidas.');
    }
    const lat = Number(body.lat);
    const lng = Number(body.lng);
    const accuracy = Number.isFinite(Number(body.accuracy)) ? Math.max(0, Number(body.accuracy)) : 0;
    const idempotencyKey = body.idempotencyKey ? cleanText(body.idempotencyKey, 80) : null;
    const recordedAt =
      Number.isFinite(Number(body.recordedAt)) && Math.abs(now - Number(body.recordedAt)) < 7 * 24 * 3600 * 1000
        ? Number(body.recordedAt)
        : now;

    const boost = await readLiveTrackingBoost();

    if (idempotencyKey) {
      try {
        const dup = await env.DB.prepare(
          `SELECT id FROM collector_location_history WHERE company_id = ? AND idempotency_key = ?`
        )
          .bind(companyId, idempotencyKey)
          .first();
        if (dup) {
          return json({ ok: true, recordedHistory: false, deduplicated: true, ...boost });
        }
      } catch {
        // Pre-migration DB without idempotency_key column; proceed gracefully
      }
    }

    const prevLoc = await env.DB.prepare(
      `SELECT lat, lng, updated_at FROM collector_locations WHERE user_id = ? AND company_id = ?`
    )
      .bind(session.user_id, companyId)
      .first();

    // Only advance live position if this point is at least as recent as the last stored live position
    if (!prevLoc || recordedAt >= Number(prevLoc.updated_at || 0)) {
      await env.DB.prepare(
        `INSERT INTO collector_locations (user_id, company_id, lat, lng, accuracy, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           company_id = excluded.company_id,
           lat = excluded.lat,
           lng = excluded.lng,
           accuracy = excluded.accuracy,
           updated_at = excluded.updated_at`
      )
        .bind(session.user_id, companyId, lat, lng, accuracy, recordedAt)
        .run();
    }

    // Precise movement history: save trail point if first ping, moved >= 12m, >= 60s elapsed, forced, or live boost active
    let movedMeters = 9999;
    let elapsedMs = 999999;
    if (prevLoc && Number.isFinite(Number(prevLoc.lat)) && Number.isFinite(Number(prevLoc.lng))) {
      const toRad = (deg) => (deg * Math.PI) / 180;
      const dLat = toRad(lat - Number(prevLoc.lat));
      const dLng = toRad(lng - Number(prevLoc.lng));
      const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(Number(prevLoc.lat))) * Math.cos(toRad(lat)) * Math.sin(dLng / 2) ** 2;
      movedMeters = 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      elapsedMs = Math.abs(recordedAt - Number(prevLoc.updated_at || 0));
    }

    let recordedHistory = false;
    let deduplicated = false;

    // Load company GPS trail policy (auto-defaults to enabled, 07:00-20:00 Peru time, 2 days retention)
    let gpsPolicy = { enabled: true, mode: 'workhours', workStart: '07:00', workEnd: '20:00', retentionDays: 2 };
    try {
      const pRow = await env.DB.prepare(
        `SELECT enabled, mode, work_start, work_end, retention_days
         FROM company_gps_settings WHERE company_id = ?`
      )
        .bind(companyId)
        .first();
      if (pRow) {
        gpsPolicy = {
          enabled: Number(pRow.enabled) !== 0,
          mode: pRow.mode === 'allday' ? 'allday' : 'workhours',
          workStart: /^\d{2}:\d{2}$/.test(String(pRow.work_start || '')) ? pRow.work_start : '07:00',
          workEnd: /^\d{2}:\d{2}$/.test(String(pRow.work_end || '')) ? pRow.work_end : '20:00',
          retentionDays: Math.min(15, Math.max(1, Number(pRow.retention_days || 2))),
        };
      }
    } catch {
      // Table not created yet; keep defaults
    }

    const curHm = getPeruTimeStr(recordedAt);
    const inWorkWindow = (() => {
      if (gpsPolicy.mode === 'allday') return true;
      const start = gpsPolicy.workStart;
      const end = gpsPolicy.workEnd;
      if (start <= end) return curHm >= start && curHm <= end;
      return curHm >= start || curHm <= end;
    })();
    const shouldSaveByPolicy = boost.liveBoostActive || (gpsPolicy.enabled && inWorkWindow);

    if (shouldSaveByPolicy && (!prevLoc || movedMeters >= 12 || elapsedMs >= 60000 || body.forceHistory === true || boost.liveBoostActive)) {
      const recordedDate = isValidDateStr(body.localDate) ? body.localDate : today;
      const retentionCutoff = now - gpsPolicy.retentionDays * 24 * 60 * 60 * 1000;
      try {
        if (idempotencyKey) {
          const dup = await env.DB.prepare(
            `SELECT id FROM collector_location_history WHERE company_id = ? AND idempotency_key = ?`
          )
            .bind(companyId, idempotencyKey)
            .first();
          if (dup) {
            deduplicated = true;
          } else {
            await env.DB.batch([
              env.DB.prepare(
                `INSERT OR IGNORE INTO collector_location_history (company_id, user_id, lat, lng, accuracy, recorded_date, recorded_at, idempotency_key)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
              ).bind(companyId, session.user_id, lat, lng, accuracy, recordedDate, recordedAt, idempotencyKey),
              env.DB.prepare(
                `DELETE FROM collector_location_history WHERE company_id = ? AND recorded_at < ?`
              ).bind(companyId, retentionCutoff),
            ]);
            recordedHistory = true;
          }
        } else {
          await env.DB.batch([
            env.DB.prepare(
              `INSERT INTO collector_location_history (company_id, user_id, lat, lng, accuracy, recorded_date, recorded_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            ).bind(companyId, session.user_id, lat, lng, accuracy, recordedDate, recordedAt),
            env.DB.prepare(
              `DELETE FROM collector_location_history WHERE company_id = ? AND recorded_at < ?`
            ).bind(companyId, retentionCutoff),
          ]);
          recordedHistory = true;
        }
      } catch {
        // Fallback when migration_v1_0_0_4.sql (idempotency_key) is not yet applied
        try {
          await env.DB.batch([
            env.DB.prepare(
              `INSERT INTO collector_location_history (company_id, user_id, lat, lng, accuracy, recorded_date, recorded_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            ).bind(companyId, session.user_id, lat, lng, accuracy, recordedDate, recordedAt),
            env.DB.prepare(
              `DELETE FROM collector_location_history WHERE company_id = ? AND recorded_at < ?`
            ).bind(companyId, retentionCutoff),
          ]);
          recordedHistory = true;
        } catch {}
      }
    }

    return json({ ok: true, recordedHistory, deduplicated, gpsPolicy, ...boost });
  }

  // GET /api/app/clients/:id/history — Paginated payment history
  const cliHistMatch = path.match(/^\/api\/app\/clients\/([^/]+)\/history$/);
  if (cliHistMatch && method === 'GET') {
    const clientId = cliHistMatch[1];
    const client = await getAuthorizedClient(env, session, clientId);
    if (!client) return forbidden('Cliente no encontrado o fuera de tu ruta.');

    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
    const limit = Math.min(50, Math.max(5, parseInt(url.searchParams.get('limit') || '10', 10) || 10));
    const offset = (page - 1) * limit;

    const [totalRow, rows] = await Promise.all([
      env.DB.prepare('SELECT COUNT(*) AS cnt FROM payments WHERE company_id = ? AND client_id = ?')
        .bind(companyId, clientId)
        .first(),
      env.DB.prepare(
        `SELECT p.*, u.full_name AS collector_name, u.username AS collector_username
         FROM payments p
         LEFT JOIN users u ON u.id = p.collector_id
         WHERE p.company_id = ? AND p.client_id = ?
         ORDER BY p.paid_date DESC, p.created_at DESC
         LIMIT ? OFFSET ?`
      )
        .bind(companyId, clientId, limit, offset)
        .all(),
    ]);

    return json({
      ok: true,
      page,
      limit,
      total: Number(totalRow?.cnt || 0),
      payments: rows.results || [],
    });
  }

  // Helper: find duplicate client by normalized DNI or phone strictly within session.company_id
  async function findCompanyClientConflict(rawDni, rawPhone, excludeClientId = null) {
    const normDni = normalizeDni(rawDni);
    const normPhone = normalizePhoneDigits(rawPhone);
    let dniMatch = null;
    let phoneMatch = null;

    if (normDni.length >= 6) {
      const rows = await env.DB.prepare(
        `SELECT c.id, c.dni, c.first_name, c.last_name, c.assigned_collector_id, c.deleted_at,
                u.full_name AS collector_name, u.username AS collector_username
         FROM clients c
         LEFT JOIN users u ON u.id = c.assigned_collector_id AND u.company_id = c.company_id
         WHERE c.company_id = ? AND c.dni IS NOT NULL AND c.dni != ''`
      )
        .bind(companyId)
        .all();
      for (const r of rows.results || []) {
        if (excludeClientId && r.id === excludeClientId) continue;
        if (normalizeDni(r.dni) === normDni) {
          dniMatch = r;
          break;
        }
      }
      if (dniMatch) {
        let blacklistInfo = { is_blacklisted: 0, blacklist_reason: null };
        try {
          const bl = await env.DB.prepare('SELECT is_blacklisted, blacklist_reason FROM clients WHERE id = ? AND company_id = ?')
            .bind(dniMatch.id, companyId)
            .first();
          if (bl) blacklistInfo = bl;
        } catch {}
        const activeLoanRow = await env.DB.prepare(
          `SELECT COUNT(*) AS cnt FROM loans WHERE company_id = ? AND client_id = ? AND status = 'activo' AND deleted_at IS NULL`
        )
          .bind(companyId, dniMatch.id)
          .first();
        dniMatch = {
          ...dniMatch,
          is_blacklisted: Number(blacklistInfo.is_blacklisted || 0) === 1,
          blacklist_reason: blacklistInfo.blacklist_reason || null,
          has_active_loan: Number(activeLoanRow?.cnt || 0) > 0,
        };
      }
    }

    if (!dniMatch && normPhone.length >= 7) {
      const pRows = await env.DB.prepare(
        `SELECT c.id, c.phone, c.assigned_collector_id, u.full_name AS collector_name
         FROM clients c
         LEFT JOIN users u ON u.id = c.assigned_collector_id AND u.company_id = c.company_id
         WHERE c.company_id = ? AND c.deleted_at IS NULL AND c.phone IS NOT NULL AND c.phone != ''`
      )
        .bind(companyId)
        .all();
      for (const r of pRows.results || []) {
        if (excludeClientId && r.id === excludeClientId) continue;
        if (normalizePhoneDigits(r.phone) === normPhone) {
          phoneMatch = r;
          break;
        }
      }
    }

    return { dniMatch, phoneMatch };
  }

  // GET /api/app/clients/check-duplicate?dni=&phone=&excludeId=
  if (path === '/api/app/clients/check-duplicate' && method === 'GET') {
    const rawDni = url.searchParams.get('dni') || '';
    const rawPhone = url.searchParams.get('phone') || '';
    const excludeId = cleanText(url.searchParams.get('excludeId') || '', 64) || null;
    const { dniMatch, phoneMatch } = await findCompanyClientConflict(rawDni, rawPhone, excludeId);

    if (dniMatch) {
      const isOwnRoute = dniMatch.assigned_collector_id === session.user_id;
      const collectorLabel = dniMatch.collector_name || dniMatch.collector_username || 'otro cobrador';
      const statusText = dniMatch.is_blacklisted
        ? 'BLOQUEADO (Lista negra de empresa)'
        : dniMatch.deleted_at
          ? 'En papelera de la empresa'
          : dniMatch.has_active_loan
            ? 'Con préstamo activo'
            : 'Registrado sin préstamo activo';
      return json({
        ok: true,
        duplicate: true,
        dniExists: true,
        sameCollector: isOwnRoute,
        conflictType: 'dni',
        isOwnRoute,
        isBlacklisted: dniMatch.is_blacklisted,
        blacklistReason: dniMatch.blacklist_reason,
        isInTrash: Boolean(dniMatch.deleted_at),
        hasActiveLoan: dniMatch.has_active_loan,
        assignedCollectorName: collectorLabel,
        message: dniMatch.is_blacklisted
          ? `Cliente bloqueado en la lista negra de tu empresa${dniMatch.blacklist_reason ? ` (${dniMatch.blacklist_reason})` : ''}. No se permite registrarlo.`
          : isOwnRoute
            ? `Este DNI ya está registrado en tu propia ruta (${statusText}).`
            : `Este DNI ya pertenece a tu empresa (asignado a ${collectorLabel} · ${statusText}). No puedes duplicarlo; solicita reasignación al Administrador.`,
      });
    }

    if (phoneMatch) {
      const isOwnRoute = phoneMatch.assigned_collector_id === session.user_id;
      return json({
        ok: true,
        duplicate: false,
        dniExists: false,
        phoneWarning: true,
        phoneMatches: true,
        assignedCollectorName: phoneMatch.collector_name || 'otro cobrador',
        message: isOwnRoute
          ? 'Advertencia: este número de teléfono ya figura en otro cliente de tu ruta.'
          : `Advertencia antifraude: este teléfono ya figura en otro cliente de tu empresa (ruta de ${phoneMatch.collector_name || 'otro cobrador'}). Verifica el DNI antes de prestar.`,
      });
    }

    return json({ ok: true, duplicate: false, dniExists: false, phoneWarning: false, phoneMatches: false });
  }

  // POST /api/app/clients — Collector always creates assigned to self; strictly prevents duplicate DNI within same company
  if (path === '/api/app/clients' && method === 'POST') {
    const body = await readJson(request);
    const mutationId = cleanText(body.mutationId, 80) || null;
    if (mutationId) {
      const prev = await checkMutation(env, companyId, mutationId);
      if (prev) return json({ ok: true, id: prev.entity_id, duplicated: true });
    }

    const firstName = cleanText(body.firstName, 80);
    const lastName = cleanText(body.lastName, 80);
    if (!firstName || !lastName) return badRequest('Nombres y apellidos son obligatorios.');

    const dni = normalizeDni(body.dni);
    const phone = cleanText(body.phone, 24);
    const address = cleanText(body.address, 200);
    const notes = cleanText(body.notes, 500);
    const hasCoords = body.lat !== undefined && body.lng !== undefined && body.lat !== '' && body.lng !== '';
    const lat = hasCoords && isValidCoord(body.lat, body.lng) ? Number(body.lat) : null;
    const lng = hasCoords && isValidCoord(body.lat, body.lng) ? Number(body.lng) : null;

    // Intra-company duplicate DNI check (companies remain 100% isolated from each other)
    if (dni.length >= 6) {
      const { dniMatch } = await findCompanyClientConflict(dni, null, null);
      if (dniMatch) {
        const collectorLabel = dniMatch.collector_name || dniMatch.collector_username || 'otro cobrador';
        await logAudit(
          env,
          companyId,
          session.user_id,
          'INTENTO_CLIENTE_DUPLICADO',
          `DNI ${dni} (${firstName} ${lastName}) ya pertenece a ruta de ${collectorLabel}${dniMatch.is_blacklisted ? ' [LISTA NEGRA]' : ''}`
        );
        return json(
          {
            ok: false,
            code: 'DUPLICATE_CLIENT_DNI',
            isBlacklisted: dniMatch.is_blacklisted,
            assignedCollectorName: collectorLabel,
            error: dniMatch.is_blacklisted
              ? `Cliente con DNI ${dni} bloqueado en Lista Negra de la empresa.`
              : `El DNI ${dni} ya existe en tu empresa (ruta de ${collectorLabel}). No pueden compartir ni duplicar clientes; solicita reasignación al Administrador.`,
          },
          409
        );
      }
    }

    let assignedCollectorId = session.user_id;
    if (session.role === 'admin' && body.assignedCollectorId) {
      const col = await env.DB.prepare(
        `SELECT id FROM users WHERE id = ? AND company_id = ? AND role = 'collector'`
      )
        .bind(cleanText(body.assignedCollectorId, 64), companyId)
        .first();
      if (col) assignedCollectorId = col.id;
    }

    const id = await resolveSafeId(env, 'clients', body.id, 'cli');
    await env.DB.prepare(
      `INSERT INTO clients (id, company_id, assigned_collector_id, dni, first_name, last_name, phone, address, lat, lng, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(id, companyId, assignedCollectorId, dni, firstName, lastName, phone, address, lat, lng, notes, now, now)
      .run();

    await recordMutation(env, companyId, mutationId, 'client', id);
    await logAudit(env, companyId, session.user_id, 'CREAR_CLIENTE', `${firstName} ${lastName}${dni ? ' (DNI ' + dni + ')' : ''}`);
    return json({ ok: true, id }, 201);
  }

  // PATCH / DELETE (Soft-delete to Papelera) /api/app/clients/:id
  const cliMatch = path.match(/^\/api\/app\/clients\/([^/]+)$/);
  if (cliMatch && method === 'PATCH') {
    const clientId = cliMatch[1];
    const existing = await getAuthorizedClient(env, session, clientId);
    if (!existing) return forbidden('Cliente no encontrado o fuera de tu ruta.');

    const body = await readJson(request);
    const firstName = body.firstName !== undefined ? cleanText(body.firstName, 80) : existing.first_name;
    const lastName = body.lastName !== undefined ? cleanText(body.lastName, 80) : existing.last_name;
    if (!firstName || !lastName) return badRequest('Nombres y apellidos no pueden quedar vacíos.');

    const nextDni = body.dni !== undefined ? normalizeDni(body.dni) : existing.dni;
    if (nextDni && nextDni.length >= 6 && normalizeDni(nextDni) !== normalizeDni(existing.dni)) {
      const { dniMatch } = await findCompanyClientConflict(nextDni, null, clientId);
      if (dniMatch) {
        return json(
          {
            ok: false,
            code: 'DUPLICATE_CLIENT_DNI',
            error: `El DNI ${nextDni} ya pertenece a otro cliente de tu empresa (${dniMatch.collector_name || 'otra ruta'}).`,
          },
          409
        );
      }
    }

    let lat = existing.lat;
    let lng = existing.lng;
    if (body.lat !== undefined && body.lng !== undefined) {
      if (!isValidCoord(body.lat, body.lng)) return badRequest('Coordenadas GPS inválidas.');
      lat = Number(body.lat);
      lng = Number(body.lng);
    }

    await env.DB.prepare(
      `UPDATE clients
       SET first_name = ?, last_name = ?, dni = ?, phone = ?, address = ?, lat = ?, lng = ?, notes = ?, updated_at = ?
       WHERE id = ? AND company_id = ?`
    )
      .bind(
        firstName,
        lastName,
        nextDni,
        body.phone !== undefined ? cleanText(body.phone, 24) : existing.phone,
        body.address !== undefined ? cleanText(body.address, 200) : existing.address,
        lat,
        lng,
        body.notes !== undefined ? cleanText(body.notes, 500) : existing.notes,
        now,
        clientId,
        companyId
      )
      .run();

    return json({ ok: true, id: clientId });
  }

  if (cliMatch && method === 'DELETE') {
    const clientId = cliMatch[1];
    const existing = await getAuthorizedClient(env, session, clientId);
    if (!existing) return forbidden('Cliente no encontrado o fuera de tu ruta.');

    // Collectors can only hide an own client created today with ZERO loans/payments (protects company ledger)
    if (session.role === 'collector') {
      const createdDate = getPeruDateStr(Number(existing.created_at || 0));
      const counts = await env.DB.prepare(
        `SELECT
          (SELECT COUNT(*) FROM loans WHERE company_id = ? AND client_id = ? AND deleted_at IS NULL) AS loans_cnt,
          (SELECT COUNT(*) FROM payments WHERE company_id = ? AND client_id = ?) AS pays_cnt`
      ).bind(companyId, clientId, companyId, clientId).first();
      if (createdDate !== today || Number(counts?.loans_cnt || 0) > 0 || Number(counts?.pays_cnt || 0) > 0) {
        return forbidden('Solo puedes mover a papelera clientes creados hoy sin préstamos ni pagos. Solicítalo al administrador.');
      }
    }

    await env.DB.prepare('UPDATE clients SET deleted_at = ?, deleted_by = ?, updated_at = ? WHERE id = ? AND company_id = ?')
      .bind(now, session.user_id, now, clientId, companyId)
      .run();
    await logAudit(env, companyId, session.user_id, 'MOVER_PAPELERA', `Cliente archivado: ${existing.first_name} ${existing.last_name}`);
    return json({ ok: true });
  }

  // POST /api/app/loans
  if (path === '/api/app/loans' && method === 'POST') {
    const body = await readJson(request);
    const mutationId = cleanText(body.mutationId, 80) || null;
    if (mutationId) {
      const prev = await checkMutation(env, companyId, mutationId);
      if (prev) return json({ ok: true, id: prev.entity_id, duplicated: true });
    }

    const clientId = cleanText(body.clientId, 64);
    const principal = roundMoney(body.principal);
    const interest = roundMoney(body.interest ?? 20);
    const startDate = isValidDateStr(body.startDate) ? body.startDate : today;

    if (!clientId) return badRequest('Cliente requerido.');
    if (!isPositiveAmount(principal)) return badRequest('El capital debe ser mayor a 0.');
    if (!Number.isFinite(interest) || interest < 0 || interest > 300) {
      return badRequest('Interés debe estar entre 0% y 300%.');
    }

    const client = await getAuthorizedClient(env, session, clientId);
    if (!client) return forbidden('Cliente no pertenece a tu empresa o ruta.');
    if (Number(client.is_blacklisted || 0) === 1) {
      return forbidden(
        `No se puede otorgar préstamo: cliente bloqueado en Lista Negra de la empresa${client.blacklist_reason ? ` (${client.blacklist_reason})` : ''}.`
      );
    }

    // Check optional collector autonomous loan limit (configured by Admin)
    let approvalStatus = 'approved';
    if (session.role === 'collector') {
      try {
        const uRow = await env.DB.prepare('SELECT max_auto_loan_amount FROM users WHERE id = ? AND company_id = ?')
          .bind(session.user_id, companyId)
          .first();
        const cap = Number(uRow?.max_auto_loan_amount || 0);
        if (cap > 0 && principal > cap) {
          approvalStatus = 'pending';
        }
      } catch {}
    }

    const rawLoanId = cleanText(body.id, 64);
    if (rawLoanId && /^[a-zA-Z0-9_-]{4,64}$/.test(rawLoanId)) {
      const existingLoan = await env.DB.prepare(
        'SELECT id, status, paid_amount, approval_status FROM loans WHERE id = ? AND company_id = ?'
      )
        .bind(rawLoanId, companyId)
        .first();
      if (existingLoan) {
        return json(
          {
            ok: true,
            id: existingLoan.id,
            duplicated: true,
            paidAmount: Number(existingLoan.paid_amount || 0),
            loanStatus: existingLoan.status || 'activo',
            approvalStatus: existingLoan.approval_status || 'approved',
          },
          409
        );
      }
    }

    const total = roundMoney(principal * (1 + interest / 100));
    const dailyQuota = roundMoney(total / 24);
    const schedule = generate24Schedule(startDate);
    const id = await resolveSafeId(env, 'loans', body.id, 'ln');

    try {
      await env.DB.prepare(
        `INSERT INTO loans (id, company_id, client_id, principal, interest, total, daily_quota, paid_amount, start_date, schedule_json, status, approval_status, approved_by, approved_at, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'activo', ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          id,
          companyId,
          clientId,
          principal,
          interest,
          total,
          dailyQuota,
          startDate,
          JSON.stringify(schedule),
          approvalStatus,
          approvalStatus === 'approved' ? session.user_id : null,
          approvalStatus === 'approved' ? now : null,
          session.user_id,
          now,
          now
        )
        .run();
    } catch {
      // Fallback for pre-migration DB without approval_status column
      approvalStatus = 'approved';
      await env.DB.prepare(
        `INSERT INTO loans (id, company_id, client_id, principal, interest, total, daily_quota, paid_amount, start_date, schedule_json, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'activo', ?, ?, ?)`
      )
        .bind(id, companyId, clientId, principal, interest, total, dailyQuota, startDate, JSON.stringify(schedule), session.user_id, now, now)
        .run();
    }

    await recordMutation(env, companyId, mutationId, 'loan', id);
    await logAudit(
      env,
      companyId,
      session.user_id,
      approvalStatus === 'pending' ? 'PRESTAMO_PENDIENTE_APROBACION' : 'CREAR_PRESTAMO',
      `${client.first_name} ${client.last_name}: Capital S/${principal.toFixed(2)} + ${interest}% = S/${total.toFixed(2)} (S/${dailyQuota.toFixed(2)}/d)${approvalStatus === 'pending' ? ' [Requiere aprobación Admin]' : ''}`
    );
    return json({ ok: true, id, total, dailyQuota, schedule, approvalStatus, requiresApproval: approvalStatus === 'pending' }, 201);
  }

  // PATCH / DELETE /api/app/loans/:id
  const loanDelMatch = path.match(/^\/api\/app\/loans\/([^/]+)$/);
  if (loanDelMatch && method === 'PATCH') {
    const loanId = loanDelMatch[1];
    const loan = await env.DB.prepare('SELECT * FROM loans WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
      .bind(loanId, companyId)
      .first();
    if (!loan) return notFound('Préstamo no encontrado.');
    const client = await getAuthorizedClient(env, session, loan.client_id);
    if (!client) return forbidden('No tienes permisos sobre este préstamo.');

    const body = await readJson(request);
    const allowedStatus = new Set(['activo', 'pagado', 'refinanciado']);
    const nextStatus = body.status && allowedStatus.has(body.status) ? body.status : loan.status;
    await env.DB.prepare('UPDATE loans SET status = ?, updated_at = ? WHERE id = ? AND company_id = ?')
      .bind(nextStatus, now, loanId, companyId)
      .run();
    return json({ ok: true, id: loanId, status: nextStatus });
  }

  if (loanDelMatch && method === 'DELETE') {
    if (session.role !== 'admin') {
      return forbidden('Solo el administrador puede archivar préstamos.');
    }
    const loanId = loanDelMatch[1];
    const loan = await env.DB.prepare('SELECT * FROM loans WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
      .bind(loanId, companyId)
      .first();
    if (!loan) return notFound('Préstamo no encontrado.');
    await env.DB.prepare('UPDATE loans SET deleted_at = ?, deleted_by = ?, updated_at = ? WHERE id = ? AND company_id = ?')
      .bind(now, session.user_id, now, loanId, companyId)
      .run();
    await logAudit(env, companyId, session.user_id, 'MOVER_PAPELERA', `Préstamo archivado: ${loanId} (S/ ${Number(loan.principal).toFixed(2)})`);
    return json({ ok: true });
  }

  // POST /api/app/loans/:id/refinance
  const refMatch = path.match(/^\/api\/app\/loans\/([^/]+)\/refinance$/);
  if (refMatch && method === 'POST') {
    const oldLoanId = refMatch[1];
    const body = await readJson(request);
    const oldLoan = await env.DB.prepare('SELECT * FROM loans WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
      .bind(oldLoanId, companyId)
      .first();
    if (!oldLoan || oldLoan.status !== 'activo') return badRequest('Préstamo activo no encontrado.');

    const client = await getAuthorizedClient(env, session, oldLoan.client_id);
    if (!client) return forbidden('No tienes permisos sobre este cliente.');

    const remaining = Math.max(0, roundMoney(Number(oldLoan.total) - Number(oldLoan.paid_amount)));
    const extra = roundMoney(body.extraCapital ?? 0);
    const interest = roundMoney(body.interest ?? 20);
    if (!Number.isFinite(extra) || extra < 0 || extra > 1000000) return badRequest('Capital adicional inválido.');
    if (!Number.isFinite(interest) || interest < 0 || interest > 300) return badRequest('Interés debe estar entre 0% y 300%.');

    const newBase = roundMoney(remaining + extra);
    if (newBase <= 0) return badRequest('El capital refinanciado debe ser mayor a 0.');

    const newTotal = roundMoney(newBase * (1 + interest / 100));
    const newDaily = roundMoney(newTotal / 24);
    const startDate = isValidDateStr(body.startDate) ? body.startDate : today;
    const schedule = generate24Schedule(startDate);
    const newId = await resolveSafeId(env, 'loans', body.id, 'ln');

    await env.DB.batch([
      env.DB.prepare(`UPDATE loans SET status = 'refinanciado', updated_at = ? WHERE id = ? AND company_id = ?`)
        .bind(now, oldLoanId, companyId),
      env.DB.prepare(
        `INSERT INTO loans (id, company_id, client_id, principal, interest, total, daily_quota, paid_amount, start_date, schedule_json, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'activo', ?, ?, ?)`
      ).bind(
        newId,
        companyId,
        oldLoan.client_id,
        newBase,
        interest,
        newTotal,
        newDaily,
        startDate,
        JSON.stringify(schedule),
        session.user_id,
        now,
        now
      ),
    ]);

    await logAudit(
      env,
      companyId,
      session.user_id,
      'REFINANCIAR',
      `${client.first_name} ${client.last_name}: ${oldLoanId} -> ${newId} (Base S/${newBase.toFixed(2)}, Total S/${newTotal.toFixed(2)})`
    );
    return json({ ok: true, id: newId, total: newTotal, dailyQuota: newDaily, schedule }, 201);
  }

  // POST /api/app/visits — No-pay field visits with idempotency
  if (path === '/api/app/visits' && method === 'POST') {
    const body = await readJson(request);
    const mutationId = cleanText(body.mutationId, 80) || null;
    if (mutationId) {
      const prev = await checkMutation(env, companyId, mutationId);
      if (prev) return json({ ok: true, id: prev.entity_id, duplicated: true });
    }

    const clientId = cleanText(body.clientId, 64);
    const loanId = cleanText(body.loanId, 64);
    const reason = cleanText(body.reason, 60) || null;
    const promiseDate = isValidDateStr(body.promiseDate) ? body.promiseDate : null;
    const note = cleanText(body.note, 250) || (reason ? `${reason}${promiseDate ? ` (Promesa: ${promiseDate})` : ''}` : 'Visita sin pago');
    const visitDate = isValidDateStr(body.visitDate || body.date) ? (body.visitDate || body.date) : today;
    const visitTime = /^\d{2}:\d{2}$/.test(String(body.visitTime || body.time || ''))
      ? String(body.visitTime || body.time)
      : getPeruTimeStr();

    if (!clientId) return badRequest('Cliente requerido.');
    const client = await getAuthorizedClient(env, session, clientId);
    if (!client) return forbidden('No tienes permisos sobre este cliente.');

    const visitId = await resolveSafeId(env, 'visits', body.id, 'vis');
    try {
      await env.DB.prepare(
        `INSERT INTO visits (id, company_id, loan_id, client_id, collector_id, visit_date, visit_time, note, reason, promise_date, mutation_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(visitId, companyId, loanId, clientId, session.user_id, visitDate, visitTime, note, reason, promiseDate, mutationId, now)
        .run();
      await recordMutation(env, companyId, mutationId, 'visit', visitId);
    } catch {
      try {
        await env.DB.prepare(
          `INSERT INTO visits (id, company_id, loan_id, client_id, collector_id, visit_date, visit_time, note, mutation_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(visitId, companyId, loanId, clientId, session.user_id, visitDate, visitTime, note, mutationId, now)
          .run();
        await recordMutation(env, companyId, mutationId, 'visit', visitId);
      } catch {
        await logAudit(env, companyId, session.user_id, 'VISITA_SIN_PAGO', `${client.first_name} ${client.last_name}: ${note}`);
        return json({ ok: true, id: visitId, fallbackAudit: true }, 201);
      }
    }
    return json({ ok: true, id: visitId, visitDate, visitTime, reason, promiseDate }, 201);
  }

  // POST /api/app/payments
  if (path === '/api/app/payments' && method === 'POST') {
    const body = await readJson(request);
    const loanId = cleanText(body.loanId, 64);
    const amount = roundMoney(body.amount);
    const methodPay = PAYMENT_METHODS.has(body.method) ? body.method : null;
    const paidDate = isValidDateStr(body.paidDate) ? body.paidDate : today;
    const paidTime = /^\d{2}:\d{2}$/.test(String(body.paidTime || '')) ? String(body.paidTime) : getPeruTimeStr();
    const note = cleanText(body.note, 200);
    const mutationId = cleanText(body.mutationId, 80) || null;

    if (!loanId) return badRequest('Préstamo requerido.');
    if (!isPositiveAmount(amount)) return badRequest('El monto del cobro debe ser mayor a 0.');
    if (!methodPay) return badRequest('Medio de pago inválido (Efectivo, Yape o Plin).');

    const loan = await env.DB.prepare('SELECT * FROM loans WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
      .bind(loanId, companyId)
      .first();
    if (!loan) return forbidden('Préstamo no encontrado en tu empresa.');

    const client = await getAuthorizedClient(env, session, loan.client_id);
    if (!client) return forbidden('No tienes permisos para cobrar a este cliente.');

    if (mutationId) {
      const dup = await env.DB.prepare(
        'SELECT id, amount FROM payments WHERE company_id = ? AND mutation_id = ?'
      )
        .bind(companyId, mutationId)
        .first();
      if (dup) {
        return json({
          ok: true,
          id: dup.id,
          duplicated: true,
          paidAmount: Number(loan.paid_amount),
          loanStatus: loan.status,
        });
      }
    }

    if (loan.status !== 'activo') {
      return badRequest('Este préstamo ya no se encuentra activo.');
    }

    const payId = await resolveSafeId(env, 'payments', body.id, 'pay');
    const newPaid = roundMoney(Number(loan.paid_amount) + amount);
    const newStatus = newPaid >= Number(loan.total) - 0.01 ? 'pagado' : 'activo';

    try {
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO payments (id, company_id, loan_id, client_id, collector_id, amount, method, note, paid_date, paid_time, mutation_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          payId,
          companyId,
          loanId,
          loan.client_id,
          session.user_id,
          amount,
          methodPay,
          note,
          paidDate,
          paidTime,
          mutationId,
          now
        ),
        env.DB.prepare(
          `UPDATE loans SET paid_amount = ?, status = ?, updated_at = ? WHERE id = ? AND company_id = ?`
        ).bind(newPaid, newStatus, now, loanId, companyId),
      ]);
    } catch (err) {
      if (mutationId && String(err?.message || '').toLowerCase().includes('unique')) {
        const dup = await env.DB.prepare('SELECT id FROM payments WHERE company_id = ? AND mutation_id = ?')
          .bind(companyId, mutationId)
          .first();
        if (dup) {
          const freshLoan = await env.DB.prepare('SELECT paid_amount, status FROM loans WHERE id = ? AND company_id = ?')
            .bind(loanId, companyId)
            .first();
          return json({
            ok: true,
            id: dup.id,
            duplicated: true,
            paidAmount: Number(freshLoan?.paid_amount || loan.paid_amount),
            loanStatus: freshLoan?.status || loan.status,
          });
        }
      }
      throw err;
    }

    return json(
      {
        ok: true,
        id: payId,
        paidAmount: newPaid,
        loanStatus: newStatus,
        paidDate,
        paidTime,
      },
      201
    );
  }

  // PATCH / DELETE /api/app/payments/:id
  const payMatch = path.match(/^\/api\/app\/payments\/([^/]+)$/);
  if (payMatch && method === 'PATCH') {
    const payId = payMatch[1];
    const p = await env.DB.prepare('SELECT * FROM payments WHERE id = ? AND company_id = ?')
      .bind(payId, companyId)
      .first();
    if (!p) return notFound('Pago no encontrado.');

    if (session.role !== 'admin' && (p.collector_id !== session.user_id || p.paid_date !== today)) {
      return forbidden('Solo el administrador o el cobrador el mismo día puede editar este pago.');
    }

    const body = await readJson(request);
    const newAmt = body.amount !== undefined ? roundMoney(body.amount) : Number(p.amount);
    if (!isPositiveAmount(newAmt)) return badRequest('El monto debe ser mayor a 0.');
    const newDate = isValidDateStr(body.paidDate) ? body.paidDate : p.paid_date;
    const newMethod = body.method && PAYMENT_METHODS.has(body.method) ? body.method : p.method;
    const newNote = body.note !== undefined ? cleanText(body.note, 200) : p.note;

    await env.DB.prepare(
      `UPDATE payments SET amount = ?, paid_date = ?, method = ?, note = ? WHERE id = ? AND company_id = ?`
    )
      .bind(newAmt, newDate, newMethod, newNote, payId, companyId)
      .run();

    const [sumRow, loan] = await Promise.all([
      env.DB.prepare(`SELECT COALESCE(SUM(amount), 0) AS s FROM payments WHERE loan_id = ? AND company_id = ?`)
        .bind(p.loan_id, companyId)
        .first(),
      env.DB.prepare('SELECT total, status FROM loans WHERE id = ? AND company_id = ?')
        .bind(p.loan_id, companyId)
        .first(),
    ]);

    const totalPaid = roundMoney(sumRow?.s || 0);
    const newStatus =
      loan?.status === 'refinanciado'
        ? 'refinanciado'
        : totalPaid >= Number(loan?.total || 0) - 0.01
          ? 'pagado'
          : 'activo';

    await env.DB.prepare('UPDATE loans SET paid_amount = ?, status = ?, updated_at = ? WHERE id = ? AND company_id = ?')
      .bind(totalPaid, newStatus, now, p.loan_id, companyId)
      .run();
    await logAudit(env, companyId, session.user_id, 'EDITAR_PAGO', `Pago ${payId}: S/${Number(p.amount).toFixed(2)} -> S/${newAmt.toFixed(2)} (${newMethod})`);

    return json({ ok: true, id: payId, paidAmount: totalPaid, loanStatus: newStatus });
  }

  if (payMatch && method === 'DELETE') {
    if (session.role !== 'admin') return forbidden('Solo el administrador puede anular pagos.');
    const payId = payMatch[1];
    const p = await env.DB.prepare('SELECT * FROM payments WHERE id = ? AND company_id = ?')
      .bind(payId, companyId)
      .first();
    if (!p) return notFound('Pago no encontrado.');

    await env.DB.prepare('DELETE FROM payments WHERE id = ? AND company_id = ?').bind(payId, companyId).run();
    const [sumRow, loan] = await Promise.all([
      env.DB.prepare(`SELECT COALESCE(SUM(amount), 0) AS s FROM payments WHERE loan_id = ? AND company_id = ?`)
        .bind(p.loan_id, companyId)
        .first(),
      env.DB.prepare('SELECT total, status FROM loans WHERE id = ? AND company_id = ?')
        .bind(p.loan_id, companyId)
        .first(),
    ]);
    const totalPaid = roundMoney(sumRow?.s || 0);
    const newStatus =
      loan?.status === 'refinanciado'
        ? 'refinanciado'
        : totalPaid >= Number(loan?.total || 0) - 0.01
          ? 'pagado'
          : 'activo';

    await env.DB.prepare('UPDATE loans SET paid_amount = ?, status = ?, updated_at = ? WHERE id = ? AND company_id = ?')
      .bind(totalPaid, newStatus, now, p.loan_id, companyId)
      .run();
    await logAudit(env, companyId, session.user_id, 'ANULAR_PAGO', `Pago ${payId} anulado (S/ ${Number(p.amount).toFixed(2)})`);
    return json({ ok: true });
  }

  // POST /api/app/media/upload
  if (path === '/api/app/media/upload' && method === 'POST') {
    let form;
    try {
      form = await request.formData();
    } catch {
      return badRequest('Se esperaba multipart/form-data.');
    }
    const file = form.get('file');
    const clientId = cleanText(form.get('clientId'), 64);
    const fieldName = cleanText(form.get('fieldName') || 'photoProfile', 40);

    if (!file || typeof file === 'string' || !clientId) {
      return badRequest('Archivo y clientId son requeridos.');
    }
    if (!ALLOWED_MEDIA_FIELDS.has(fieldName)) {
      return badRequest('Tipo de campo de expediente inválido.');
    }

    const client = await getAuthorizedClient(env, session, clientId);
    if (!client) return forbidden('Cliente no encontrado o fuera de tu ruta.');

    const isVideoSlot = fieldName === 'confirmationVideo';
    const mime = (file.type || '').toLowerCase();
    let policyWarning = null;
    if (isVideoSlot) {
      if (mime && !ALLOWED_VIDEO_TYPES.has(mime) && !mime.startsWith('video/')) {
        return badRequest('El video de confirmación debe ser un archivo de video válido (MP4/WebM/MOV).');
      }
      const videoHeight = Number(form.get('videoHeight') || 0);
      const videoDuration = Number(form.get('videoDuration') || 0);
      const transcodeFallback = String(form.get('transcodeFallback') || '') === '1';
      const maxAllowedHeight = videoDuration > 40 ? 480 : 720;
      const maxBytes = videoDuration > 40 ? 18 * 1024 * 1024 : 25 * 1024 * 1024;

      if (videoHeight > maxAllowedHeight && !transcodeFallback) {
        return badRequest(
          videoDuration > 40
            ? `Videos mayores a 40s deben subirse en máximo 480p (recibido: ${videoHeight}p).`
            : `El video debe subirse en máximo 720p (recibido: ${videoHeight}p).`
        );
      }
      if (file.size > maxBytes) {
        const mbCap = Math.round(maxBytes / (1024 * 1024));
        return badRequest(
          `El video supera el límite de ${mbCap} MB (${videoDuration > 40 ? 'política >40s / 480p' : 'política ≤40s / 720p'}). Grábalo en menor resolución o duración.`
        );
      }
      if (transcodeFallback && videoHeight > maxAllowedHeight) {
        policyWarning = `Subido con fallback de navegador (${videoHeight}p; objetivo ${maxAllowedHeight}p).`;
      }
    } else {
      if (mime && !ALLOWED_IMAGE_TYPES.has(mime) && !mime.startsWith('image/')) {
        return badRequest('Solo se permiten imágenes válidas (JPG, PNG, WebP).');
      }
      if (file.size > 8 * 1024 * 1024) return badRequest('La imagen no puede superar los 8 MB.');
    }
    if (file.size <= 0) return badRequest('El archivo está vacío.');

    const [usageRow, existingSlot] = await Promise.all([
      env.DB.prepare('SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes FROM media_files WHERE company_id = ?')
        .bind(companyId)
        .first(),
      env.DB.prepare('SELECT id, r2_key, size_bytes FROM media_files WHERE company_id = ? AND client_id = ? AND field_name = ?')
        .bind(companyId, clientId, fieldName)
        .first(),
    ]);

    const limitBytes = Number(session.storage_limit_mb || 500) * 1024 * 1024;
    const currentBytes = Number(usageRow?.total_bytes || 0) - Number(existingSlot?.size_bytes || 0);
    if (currentBytes + file.size > limitBytes) {
      return forbidden(`Límite de almacenamiento R2 excedido (${session.storage_limit_mb || 500} MB).`);
    }

    const ext = (file.name || (isVideoSlot ? 'mp4' : 'webp')).split('.').pop().replace(/[^a-zA-Z0-9]/g, '').slice(0, 6) || 'bin';
    const mediaId = makeId('med');
    const r2Key = `companies/${companyId}/clients/${clientId}/${fieldName}_${mediaId}.${ext}`;
    const contentType = mime || (isVideoSlot ? 'video/mp4' : 'image/jpeg');

    await env.MEDIA_BUCKET.put(r2Key, file.stream(), {
      httpMetadata: { contentType },
      customMetadata: { companyId, clientId, fieldName, uploadedBy: session.user_id },
    });

    const stmts = [];
    if (existingSlot) {
      stmts.push(env.DB.prepare('DELETE FROM media_files WHERE id = ? AND company_id = ?').bind(existingSlot.id, companyId));
    }
    stmts.push(
      env.DB.prepare(
        `INSERT INTO media_files (id, company_id, client_id, field_name, r2_key, mime_type, size_bytes, uploaded_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(mediaId, companyId, clientId, fieldName, r2Key, contentType, file.size, session.user_id, now)
    );
    await env.DB.batch(stmts);

    if (existingSlot?.r2_key) {
      try {
        await env.MEDIA_BUCKET.delete(existingSlot.r2_key);
      } catch {}
    }

    return json({ ok: true, id: mediaId, fieldName, mimeType: contentType, sizeBytes: file.size, url: `/api/app/media/${mediaId}`, policyWarning }, 201);
  }

  // GET / DELETE /api/app/media/:id — Strict company_id + collector assignment check
  const mediaMatch = path.match(/^\/api\/app\/media\/([^/]+)$/);
  if (mediaMatch && method === 'GET') {
    const mediaId = mediaMatch[1];
    const meta = await env.DB.prepare('SELECT * FROM media_files WHERE id = ? AND company_id = ?')
      .bind(mediaId, companyId)
      .first();
    if (!meta) return notFound('Archivo no encontrado.');

    const client = await getAuthorizedClient(env, session, meta.client_id);
    if (!client) return forbidden('No tienes permisos para ver este expediente.');

    const rangeHeader = request.headers.get('Range');
    if (rangeHeader) {
      const m = rangeHeader.match(/bytes=(\d+)-(\d*)/);
      if (m) {
        const start = parseInt(m[1], 10);
        const total = Number(meta.size_bytes || 0);
        const end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
        if (Number.isFinite(start) && start >= 0 && start <= end) {
          const length = end - start + 1;
          const obj = await env.MEDIA_BUCKET.get(meta.r2_key, { range: { offset: start, length } });
          if (!obj) return notFound('Objeto R2 no encontrado.');
          return new Response(obj.body, {
            status: 206,
            headers: {
              'Content-Type': meta.mime_type,
              'Content-Range': `bytes ${start}-${end}/${total}`,
              'Accept-Ranges': 'bytes',
              'Content-Length': String(length),
              'Cache-Control': 'private, max-age=3600',
              ...SECURITY_HEADERS,
            },
          });
        }
      }
    }

    const obj = await env.MEDIA_BUCKET.get(meta.r2_key);
    if (!obj) return notFound('Objeto R2 no encontrado.');
    return new Response(obj.body, {
      headers: {
        'Content-Type': meta.mime_type,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(obj.size ?? meta.size_bytes),
        'Cache-Control': 'private, max-age=3600',
        ...SECURITY_HEADERS,
      },
    });
  }

  if (mediaMatch && method === 'DELETE') {
    const mediaId = mediaMatch[1];
    const meta = await env.DB.prepare('SELECT * FROM media_files WHERE id = ? AND company_id = ?')
      .bind(mediaId, companyId)
      .first();
    if (!meta) return notFound('Archivo no encontrado.');
    const client = await getAuthorizedClient(env, session, meta.client_id);
    if (!client) return forbidden('No tienes permisos sobre este cliente.');
    if (session.role !== 'admin' && meta.uploaded_by !== session.user_id) {
      return forbidden('Solo el administrador o quien subió el archivo puede eliminarlo.');
    }
    await env.DB.prepare('DELETE FROM media_files WHERE id = ? AND company_id = ?').bind(mediaId, companyId).run();
    try {
      await env.MEDIA_BUCKET.delete(meta.r2_key);
    } catch {}
    await logAudit(env, companyId, session.user_id, 'ELIMINAR_MEDIA', `${meta.field_name} del cliente ${meta.client_id}`);
    return json({ ok: true });
  }

  return notFound('Ruta app no encontrada');
}
