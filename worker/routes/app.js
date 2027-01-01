/**
 * Field Operations routes (/api/app/*) — Collector & Admin
 * Strict company_id isolation + collector route RBAC + atomic financial updates
 * + strict media magic-byte & CSP sandbox + adaptive GPS trail + soft-delete trash
 */

import { makeId } from '../lib/crypto.js';
import {
  json,
  badRequest,
  forbidden,
  notFound,
  conflict,
  readJson,
  cleanText,
  roundMoney,
  isPositiveAmount,
  isValidDateStr,
  isValidTimeStr,
  isValidCoord,
  decodePathParam,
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
  generateScheduleByFrequency,
  normalizeLoanFrequency,
  LOAN_FREQUENCY_META,
  checkMutation,
  recordMutation,
  touchCompanySync,
} from '../lib/db.js';

const SYNC_PAYMENTS_LIMIT = 1500;
const SYNC_COLLECTOR_PAYMENTS_LIMIT = 1200;
const SYNC_VISITS_LIMIT = 500;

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

/**
 * Validates binary file magic bytes to prevent spoofed SVG/HTML uploads (Stored XSS).
 */
function validateMagicBytes(bytes, isVideo) {
  if (!bytes || bytes.length < 12) return false;
  if (!isVideo) {
    // JPEG: FF D8 FF
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true;
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true;
    // WebP: RIFF....WEBP
    if (
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) return true;
    // HEIC/HEIF: ....ftyp
    if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return true;
    return false;
  }
  // MP4 / MOV: ....ftyp
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return true;
  // WebM / Matroska: 1A 45 DF A3
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return true;
  return false;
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

  // GET /api/app/sync — Offline-first snapshot strictly scoped to company & collector route
  if (path === '/api/app/sync' && method === 'GET') {
    const isCollector = session.role === 'collector';
    const sinceParam = Number(url.searchParams.get('since') || 0);
    const sinceDay = cleanText(url.searchParams.get('sinceDay') || '', 16);
    let lastModified = now;

    try {
      const [modRow, cmpRow] = await Promise.all([
        env.DB.prepare(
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
          .first(),
        env.DB.prepare('SELECT last_mutation_at FROM companies WHERE id = ?')
          .bind(companyId)
          .first()
          .catch(() => null),
      ]);
      lastModified = Math.max(Number(modRow?.last_mod || 0), Number(cmpRow?.last_mutation_at || 0));
      // Only short-circuit unchanged when BOTH timestamp hasn't advanced AND Peru day hasn't rolled over
      const samePeruDay = !sinceDay ? getPeruDateStr(sinceParam) === today : sinceDay === today;
      if (Number.isFinite(sinceParam) && sinceParam > 0 && lastModified > 0 && lastModified <= sinceParam && samePeruDay) {
        return json({ ok: true, unchanged: true, serverTime: now, today, lastModified });
      }
    } catch {
      lastModified = now;
    }

    const payLimit = isCollector ? SYNC_COLLECTOR_PAYMENTS_LIMIT : SYNC_PAYMENTS_LIMIT;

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
             ORDER BY p.created_at DESC LIMIT ?`
          )
            .bind(companyId, session.user_id, session.user_id, payLimit + 1)
            .all()
        : env.DB.prepare('SELECT * FROM payments WHERE company_id = ? ORDER BY created_at DESC LIMIT ?')
            .bind(companyId, payLimit + 1)
            .all(),
      (isCollector
        ? env.DB.prepare(
            `SELECT v.* FROM visits v
             JOIN clients c ON c.id = v.client_id AND c.company_id = v.company_id
             WHERE v.company_id = ? AND (v.collector_id = ? OR c.assigned_collector_id = ?) AND c.deleted_at IS NULL
             ORDER BY v.created_at DESC LIMIT ?`
          )
            .bind(companyId, session.user_id, session.user_id, SYNC_VISITS_LIMIT + 1)
            .all()
        : env.DB.prepare('SELECT * FROM visits WHERE company_id = ? ORDER BY created_at DESC LIMIT ?')
            .bind(companyId, SYNC_VISITS_LIMIT + 1)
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
        `SELECT method, ROUND(COALESCE(SUM(amount), 0), 2) AS total, COUNT(*) AS count
         FROM payments
         WHERE company_id = ? AND collector_id = ? AND paid_date = ?
         GROUP BY method`
      )
        .bind(companyId, session.user_id, today)
        .all(),
    ]);

    const rawPays = paymentsRes.results || [];
    const rawVisits = visitsRes.results || [];
    const paymentsTruncated = rawPays.length > payLimit;
    const visitsTruncated = rawVisits.length > SYNC_VISITS_LIMIT;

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
      payments: paymentsTruncated ? rawPays.slice(0, payLimit) : rawPays,
      visits: visitsTruncated ? rawVisits.slice(0, SYNC_VISITS_LIMIT) : rawVisits,
      media: mediaRes.results || [],
      truncated: { payments: paymentsTruncated, visits: visitsTruncated },
    });
  }

  // GET /api/app/activity — Collector's OWN recent movements ONLY (runs only needed queries for typeFilter)
  if (path === '/api/app/activity' && method === 'GET') {
    const typeFilter = cleanText(url.searchParams.get('type') || 'todos', 32);
    const wantPay = typeFilter === 'todos' || typeFilter === 'pago';
    const wantLoan = typeFilter === 'todos' || typeFilter === 'prestamo';
    const wantCli = typeFilter === 'todos' || typeFilter === 'cliente';

    const [paysRes, loansRes, clientsRes] = await Promise.all([
      wantPay
        ? env.DB.prepare(
            `SELECT p.id, p.amount, p.method, p.paid_date, p.paid_time, p.created_at,
                    c.first_name || ' ' || c.last_name AS client_name
             FROM payments p
             LEFT JOIN clients c ON c.id = p.client_id AND c.company_id = p.company_id
             WHERE p.company_id = ? AND p.collector_id = ?
             ORDER BY p.created_at DESC LIMIT 30`
          )
            .bind(companyId, session.user_id)
            .all()
        : Promise.resolve({ results: [] }),
      wantLoan
        ? env.DB.prepare(
            `SELECT l.id, l.principal, l.total, l.status, l.created_at,
                    c.first_name || ' ' || c.last_name AS client_name
             FROM loans l
             JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
             WHERE l.company_id = ? AND l.created_by = ? AND c.assigned_collector_id = ? AND l.deleted_at IS NULL
             ORDER BY l.created_at DESC LIMIT 20`
          )
            .bind(companyId, session.user_id, session.user_id)
            .all()
        : Promise.resolve({ results: [] }),
      wantCli
        ? env.DB.prepare(
            `SELECT id, first_name || ' ' || last_name AS client_name, dni, created_at
             FROM clients
             WHERE company_id = ? AND assigned_collector_id = ? AND deleted_at IS NULL
             ORDER BY created_at DESC LIMIT 20`
          )
            .bind(companyId, session.user_id)
            .all()
        : Promise.resolve({ results: [] }),
    ]);

    const items = [];
    for (const p of paysRes.results || []) {
      items.push({
        type: 'pago',
        id: p.id,
        title: `Cobro S/ ${Number(p.amount).toFixed(2)} (${p.method})`,
        subtitle: `${p.client_name || 'Cliente'} · ${p.paid_date} ${p.paid_time || ''}`,
        created_at: p.created_at,
      });
    }
    for (const l of loansRes.results || []) {
      items.push({
        type: 'prestamo',
        id: l.id,
        title: `Préstamo S/ ${Number(l.principal).toFixed(2)}`,
        subtitle: `${l.client_name || 'Cliente'} · Total S/ ${Number(l.total).toFixed(2)}`,
        created_at: l.created_at,
      });
    }
    for (const c of clientsRes.results || []) {
      items.push({
        type: 'cliente',
        id: c.id,
        title: `Cliente agregado: ${c.client_name}`,
        subtitle: `DNI ${c.dni || '—'}`,
        created_at: c.created_at,
      });
    }

    items.sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
    return json({ ok: true, items: items.slice(0, 40) });
  }

  // GET /api/app/trash & POST /api/app/trash/restore (excludes rejected loans)
  if (path === '/api/app/trash' && method === 'GET') {
    const isCollector = session.role === 'collector';
    const [clientsRes, loansRes] = await Promise.all([
      isCollector
        ? env.DB.prepare(
            `SELECT id, first_name, last_name, dni, deleted_at FROM clients
             WHERE company_id = ? AND assigned_collector_id = ? AND deleted_by = ? AND deleted_at IS NOT NULL
             ORDER BY deleted_at DESC LIMIT 30`
          )
            .bind(companyId, session.user_id, session.user_id)
            .all()
        : env.DB.prepare(
            `SELECT id, first_name, last_name, dni, deleted_at FROM clients
             WHERE company_id = ? AND deleted_at IS NOT NULL ORDER BY deleted_at DESC LIMIT 50`
          )
            .bind(companyId)
            .all(),
      isCollector
        ? env.DB.prepare(
            `SELECT l.id, l.principal, l.total, l.deleted_at, c.first_name || ' ' || c.last_name AS client_name
             FROM loans l JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
             WHERE l.company_id = ? AND l.deleted_by = ? AND c.assigned_collector_id = ?
               AND l.deleted_at IS NOT NULL AND COALESCE(l.approval_status, 'approved') != 'rejected'
             ORDER BY l.deleted_at DESC LIMIT 30`
          )
            .bind(companyId, session.user_id, session.user_id)
            .all()
        : env.DB.prepare(
            `SELECT l.id, l.principal, l.total, l.deleted_at, c.first_name || ' ' || c.last_name AS client_name
             FROM loans l LEFT JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
             WHERE l.company_id = ? AND l.deleted_at IS NOT NULL AND COALESCE(l.approval_status, 'approved') != 'rejected'
             ORDER BY l.deleted_at DESC LIMIT 50`
          )
            .bind(companyId)
            .all(),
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
      await touchCompanySync(env, companyId, now);
      await logAudit(env, companyId, session.user_id, 'RESTAURAR_PAPELERA', `Cliente restaurado: ${cli.first_name} ${cli.last_name}`);
    } else {
      const ln = await env.DB.prepare('SELECT * FROM loans WHERE id = ? AND company_id = ? AND deleted_at IS NOT NULL')
        .bind(entityId, companyId)
        .first();
      if (!ln) return notFound('Préstamo no encontrado en papelera.');
      if (ln.approval_status === 'rejected') {
        return forbidden('Un préstamo rechazado por administración no puede restaurarse desde papelera.');
      }
      if (session.role === 'collector' && ln.deleted_by !== session.user_id) {
        return forbidden('No tienes permisos para restaurar este préstamo.');
      }
      const parentClient = await getAuthorizedClient(env, session, ln.client_id);
      if (!parentClient) {
        return badRequest('Primero restaura el cliente asociado antes de restaurar este préstamo.');
      }
      await env.DB.prepare('UPDATE loans SET deleted_at = NULL, deleted_by = NULL, updated_at = ? WHERE id = ? AND company_id = ?')
        .bind(now, entityId, companyId)
        .run();
      await touchCompanySync(env, companyId, now);
      await logAudit(env, companyId, session.user_id, 'RESTAURAR_PAPELERA', `Préstamo restaurado: ${ln.id}`);
    }
    return json({ ok: true });
  }

  async function readLiveTrackingBoost() {
    try {
      const row = await env.DB.prepare('SELECT requested_until FROM live_tracking_requests WHERE company_id = ?')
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

  // GET /api/app/location/status
  if (path === '/api/app/location/status' && method === 'GET') {
    const boost = await readLiveTrackingBoost();
    return json({ ok: true, serverTime: now, ...boost });
  }

  // POST /api/app/location — Compares against LAST HISTORY POINT (fixes broken trail recording!) & computes Peru date server-side
  if (path === '/api/app/location' && method === 'POST') {
    const body = await readJson(request);
    if (!isValidCoord(body.lat, body.lng)) {
      return badRequest('Coordenadas GPS inválidas.');
    }
    const lat = Number(body.lat);
    const lng = Number(body.lng);
    const accuracy =
      body.accuracy !== null && body.accuracy !== undefined && body.accuracy !== '' && Number.isFinite(Number(body.accuracy))
        ? Math.max(0, Number(body.accuracy))
        : null;
    const idempotencyKey = body.idempotencyKey ? cleanText(body.idempotencyKey, 80) : null;
    const recordedAt =
      Number.isFinite(Number(body.recordedAt)) && Math.abs(now - Number(body.recordedAt)) < 7 * 24 * 3600 * 1000
        ? Number(body.recordedAt)
        : now;

    const [boost, prevLive, lastHistory, policyRow] = await Promise.all([
      readLiveTrackingBoost(),
      env.DB.prepare('SELECT lat, lng, updated_at FROM collector_locations WHERE user_id = ? AND company_id = ?')
        .bind(session.user_id, companyId)
        .first(),
      env.DB.prepare(
        `SELECT lat, lng, recorded_at FROM collector_location_history
         WHERE company_id = ? AND user_id = ?
         ORDER BY recorded_at DESC LIMIT 1`
      )
        .bind(companyId, session.user_id)
        .first()
        .catch(() => null),
      env.DB.prepare(
        `SELECT enabled, mode, work_start, work_end, retention_days FROM company_gps_settings WHERE company_id = ?`
      )
        .bind(companyId)
        .first()
        .catch(() => null),
    ]);

    // Update live position if this point is at least as recent as last stored live position
    if (!prevLive || recordedAt >= Number(prevLive.updated_at || 0)) {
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

    // Compare distance & elapsed time against LAST PERSISTED HISTORY POINT (not the 15s live ping!)
    let movedMeters = 9999;
    let elapsedMs = 999999;
    if (lastHistory && Number.isFinite(Number(lastHistory.lat)) && Number.isFinite(Number(lastHistory.lng))) {
      const toRad = (deg) => (deg * Math.PI) / 180;
      const dLat = toRad(lat - Number(lastHistory.lat));
      const dLng = toRad(lng - Number(lastHistory.lng));
      const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(Number(lastHistory.lat))) * Math.cos(toRad(lat)) * Math.sin(dLng / 2) ** 2;
      movedMeters = 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      elapsedMs = Math.abs(recordedAt - Number(lastHistory.recorded_at || 0));
    }

    const gpsPolicy = policyRow
      ? {
          enabled: Number(policyRow.enabled) !== 0,
          mode: policyRow.mode === 'allday' ? 'allday' : 'workhours',
          workStart: isValidTimeStr(String(policyRow.work_start || '')) ? policyRow.work_start : '07:00',
          workEnd: isValidTimeStr(String(policyRow.work_end || '')) ? policyRow.work_end : '20:00',
          retentionDays: Math.min(15, Math.max(1, Number(policyRow.retention_days || 2))),
        }
      : { enabled: true, mode: 'workhours', workStart: '07:00', workEnd: '20:00', retentionDays: 2 };

    const curHm = getPeruTimeStr(recordedAt);
    const inWorkWindow =
      gpsPolicy.mode === 'allday'
        ? true
        : gpsPolicy.workStart <= gpsPolicy.workEnd
          ? curHm >= gpsPolicy.workStart && curHm <= gpsPolicy.workEnd
          : curHm >= gpsPolicy.workStart || curHm <= gpsPolicy.workEnd;
    const shouldSaveByPolicy = boost.liveBoostActive || (gpsPolicy.enabled && inWorkWindow);

    let recordedHistory = false;
    let deduplicated = false;

    if (shouldSaveByPolicy && (!lastHistory || movedMeters >= 12 || elapsedMs >= 60000 || body.forceHistory === true || boost.liveBoostActive)) {
      // ALWAYS compute Peru date server-side from recordedAt (prevents UTC evening rollover bug)
      const recordedDate = getPeruDateStr(recordedAt);
      try {
        const res = await env.DB.prepare(
          `INSERT OR IGNORE INTO collector_location_history
             (company_id, user_id, lat, lng, accuracy, recorded_date, recorded_at, idempotency_key)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
          .bind(companyId, session.user_id, lat, lng, accuracy, recordedDate, recordedAt, idempotencyKey)
          .run();
        if (res?.meta?.changes > 0) recordedHistory = true;
        else if (idempotencyKey) deduplicated = true;
      } catch (err) {
        if (String(err?.message || '').includes('no such column')) {
          await env.DB.prepare(
            `INSERT INTO collector_location_history (company_id, user_id, lat, lng, accuracy, recorded_date, recorded_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          )
            .bind(companyId, session.user_id, lat, lng, accuracy, recordedDate, recordedAt)
            .run();
          recordedHistory = true;
        }
      }
    }

    return json({ ok: true, recordedHistory, deduplicated, gpsPolicy, ...boost });
  }

  // GET /api/app/loan-settings — Allowed collection frequencies for this company
  if (path === '/api/app/loan-settings' && method === 'GET') {
    const defaults = { allowedFrequencies: ['daily'], defaultFrequency: 'daily' };
    try {
      const row = await env.DB.prepare(
        'SELECT allowed_frequencies, default_frequency FROM company_loan_settings WHERE company_id = ?'
      )
        .bind(companyId)
        .first();
      if (!row) return json({ ok: true, settings: defaults });
      const validSet = new Set(['daily', 'weekly', 'biweekly', 'monthly']);
      let parsed = ['daily'];
      try {
        const arr = JSON.parse(String(row.allowed_frequencies || '["daily"]'));
        if (Array.isArray(arr)) {
          const clean = [...new Set(arr.filter((x) => validSet.has(String(x))))];
          if (clean.length) parsed = clean;
        }
      } catch {}
      const def =
        validSet.has(String(row.default_frequency)) && parsed.includes(String(row.default_frequency))
          ? String(row.default_frequency)
          : parsed[0];
      return json({ ok: true, settings: { allowedFrequencies: parsed, defaultFrequency: def } });
    } catch {
      return json({ ok: true, settings: defaults });
    }
  }

  // GET /api/app/clients/:id/history — Paginated payment history
  const cliHistMatch = path.match(/^\/api\/app\/clients\/([^/]+)\/history$/);
  if (cliHistMatch && method === 'GET') {
    const clientId = decodePathParam(cliHistMatch[1]);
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
         LEFT JOIN users u ON u.id = p.collector_id AND u.company_id = p.company_id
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

  // Indexed duplicate client check strictly within session.company_id (eliminates full-table scan!)
  async function findCompanyClientConflict(rawDni, rawPhone, excludeClientId = null) {
    const normDni = normalizeDni(rawDni);
    const normPhone = normalizePhoneDigits(rawPhone);
    let dniMatch = null;
    let phoneMatch = null;

    if (normDni.length >= 6) {
      const row = await env.DB.prepare(
        `SELECT c.id, c.dni, c.first_name, c.last_name, c.assigned_collector_id, c.deleted_at,
                c.is_blacklisted, c.blacklist_reason,
                u.full_name AS collector_name, u.username AS collector_username,
                (SELECT COUNT(*) FROM loans l
                 WHERE l.company_id = c.company_id AND l.client_id = c.id
                   AND l.status = 'activo' AND l.approval_status = 'approved' AND l.deleted_at IS NULL) AS active_loans
         FROM clients c
         LEFT JOIN users u ON u.id = c.assigned_collector_id AND u.company_id = c.company_id
         WHERE c.company_id = ? AND UPPER(REPLACE(REPLACE(COALESCE(c.dni, ''), '-', ''), ' ', '')) = ?
           AND (? IS NULL OR c.id != ?)
         LIMIT 1`
      )
        .bind(companyId, normDni, excludeClientId, excludeClientId)
        .first();
      if (row) {
        dniMatch = {
          ...row,
          is_blacklisted: Number(row.is_blacklisted || 0) === 1,
          blacklist_reason: row.blacklist_reason || null,
          has_active_loan: Number(row.active_loans || 0) > 0,
        };
      }
    }

    if (!dniMatch && normPhone.length >= 7) {
      const pRow = await env.DB.prepare(
        `SELECT c.id, c.phone, c.assigned_collector_id, u.full_name AS collector_name
         FROM clients c
         LEFT JOIN users u ON u.id = c.assigned_collector_id AND u.company_id = c.company_id
         WHERE c.company_id = ? AND c.deleted_at IS NULL
           AND (c.phone = ? OR c.phone LIKE ?)
           AND (? IS NULL OR c.id != ?)
         LIMIT 1`
      )
        .bind(companyId, normPhone, `%${normPhone}`, excludeClientId, excludeClientId)
        .first();
      if (pRow && normalizePhoneDigits(pRow.phone) === normPhone) {
        phoneMatch = pRow;
      }
    }

    return { dniMatch, phoneMatch };
  }

  // GET /api/app/clients/check-duplicate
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

  // POST /api/app/clients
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
    const lat = isValidCoord(body.lat, body.lng) ? Number(body.lat) : null;
    const lng = isValidCoord(body.lat, body.lng) ? Number(body.lng) : null;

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
        `SELECT id FROM users WHERE id = ? AND company_id = ? AND role = 'collector' AND status = 'active'`
      )
        .bind(cleanText(body.assignedCollectorId, 64), companyId)
        .first();
      if (!col) return badRequest('El cobrador asignado no existe o está desactivado en tu empresa.');
      assignedCollectorId = col.id;
    }

    // Server-generated ID eliminates cross-tenant ID oracle
    const id = makeId('cli');
    try {
      await env.DB.prepare(
        `INSERT INTO clients (id, company_id, assigned_collector_id, dni, first_name, last_name, phone, address, lat, lng, notes, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(id, companyId, assignedCollectorId, dni, firstName, lastName, phone, address, lat, lng, notes, now, now)
        .run();
    } catch (err) {
      if (String(err?.message || '').includes('UNIQUE')) {
        return conflict('Este DNI ya está registrado en tu empresa.');
      }
      throw err;
    }

    await recordMutation(env, companyId, mutationId, 'client', id);
    await touchCompanySync(env, companyId, now);
    await logAudit(env, companyId, session.user_id, 'CREAR_CLIENTE', `${firstName} ${lastName}${dni ? ' (DNI ' + dni + ')' : ''}`);
    return json({ ok: true, id }, 201);
  }

  // PATCH / DELETE /api/app/clients/:id
  const cliMatch = path.match(/^\/api\/app\/clients\/([^/]+)$/);
  if (cliMatch && method === 'PATCH') {
    const clientId = decodePathParam(cliMatch[1]);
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
    const hasLatInput = body.lat !== undefined || body.lng !== undefined;
    if (hasLatInput) {
      if (body.lat === null && body.lng === null) {
        lat = null;
        lng = null;
      } else if (body.lat !== '' && body.lng !== '') {
        if (!isValidCoord(body.lat, body.lng)) return badRequest('Coordenadas GPS inválidas.');
        lat = Number(body.lat);
        lng = Number(body.lng);
      }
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

    await touchCompanySync(env, companyId, now);
    return json({ ok: true, id: clientId });
  }

  if (cliMatch && method === 'DELETE') {
    const clientId = decodePathParam(cliMatch[1]);
    const existing = await getAuthorizedClient(env, session, clientId);
    if (!existing) return forbidden('Cliente no encontrado o fuera de tu ruta.');

    if (session.role === 'collector') {
      const createdDate = getPeruDateStr(Number(existing.created_at || 0));
      const counts = await env.DB.prepare(
        `SELECT
          (SELECT COUNT(*) FROM loans WHERE company_id = ? AND client_id = ? AND deleted_at IS NULL) AS loans_cnt,
          (SELECT COUNT(*) FROM payments WHERE company_id = ? AND client_id = ?) AS pays_cnt`
      )
        .bind(companyId, clientId, companyId, clientId)
        .first();
      if (createdDate !== today || Number(counts?.loans_cnt || 0) > 0 || Number(counts?.pays_cnt || 0) > 0) {
        return forbidden('Solo puedes mover a papelera clientes creados hoy sin préstamos ni pagos. Solicítalo al administrador.');
      }
    }

    await env.DB.prepare('UPDATE clients SET deleted_at = ?, deleted_by = ?, updated_at = ? WHERE id = ? AND company_id = ?')
      .bind(now, session.user_id, now, clientId, companyId)
      .run();
    await touchCompanySync(env, companyId, now);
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

    let allowedFreqs = ['daily'];
    let defaultFreq = 'daily';
    try {
      const cfgRow = await env.DB.prepare(
        'SELECT allowed_frequencies, default_frequency FROM company_loan_settings WHERE company_id = ?'
      )
        .bind(companyId)
        .first();
      if (cfgRow) {
        const parsed = JSON.parse(String(cfgRow.allowed_frequencies || '["daily"]'));
        if (Array.isArray(parsed)) {
          const clean = [...new Set(parsed.map((x) => normalizeLoanFrequency(x)))];
          if (clean.length) allowedFreqs = clean;
        }
        defaultFreq = normalizeLoanFrequency(cfgRow.default_frequency);
        if (!allowedFreqs.includes(defaultFreq)) defaultFreq = allowedFreqs[0];
      }
    } catch {}
    const requestedFreq = body.frequency ? normalizeLoanFrequency(body.frequency) : defaultFreq;
    const frequency = allowedFreqs.includes(requestedFreq) ? requestedFreq : defaultFreq;
    const freqMeta = LOAN_FREQUENCY_META[frequency] || LOAN_FREQUENCY_META.daily;

    const total = roundMoney(principal * (1 + interest / 100));
    const dailyQuota = roundMoney(total / freqMeta.cuotas);
    const schedule = generateScheduleByFrequency(startDate, frequency);
    const id = makeId('ln');

    try {
      await env.DB.prepare(
        `INSERT INTO loans (id, company_id, client_id, principal, interest, total, daily_quota, paid_amount, start_date, schedule_json, frequency, status, approval_status, approved_by, approved_at, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'activo', ?, ?, ?, ?, ?, ?)`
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
          frequency,
          approvalStatus,
          approvalStatus === 'approved' ? session.user_id : null,
          approvalStatus === 'approved' ? now : null,
          session.user_id,
          now,
          now
        )
        .run();
    } catch (err) {
      const msg = String(err?.message || '');
      if (msg.includes('no column named frequency')) {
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
      } else if (msg.includes('no column named approval_status')) {
        approvalStatus = 'approved';
        await env.DB.prepare(
          `INSERT INTO loans (id, company_id, client_id, principal, interest, total, daily_quota, paid_amount, start_date, schedule_json, status, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'activo', ?, ?, ?)`
        )
          .bind(id, companyId, clientId, principal, interest, total, dailyQuota, startDate, JSON.stringify(schedule), session.user_id, now, now)
          .run();
      } else {
        throw err;
      }
    }

    await recordMutation(env, companyId, mutationId, 'loan', id);
    await touchCompanySync(env, companyId, now);
    await logAudit(
      env,
      companyId,
      session.user_id,
      approvalStatus === 'pending' ? 'PRESTAMO_PENDIENTE_APROBACION' : 'CREAR_PRESTAMO',
      `${client.first_name} ${client.last_name}: Capital S/${principal.toFixed(2)} + ${interest}% = S/${total.toFixed(2)} (${freqMeta.label}, ${freqMeta.cuotas} cuota(s) de S/${dailyQuota.toFixed(2)}${freqMeta.suffix})${approvalStatus === 'pending' ? ' [Requiere aprobación Admin]' : ''}`
    );
    return json({ ok: true, id, frequency, totalQuotas: freqMeta.cuotas, total, dailyQuota, schedule, approvalStatus, requiresApproval: approvalStatus === 'pending' }, 201);
  }

  // PATCH / DELETE /api/app/loans/:id — Manual status overrides strictly Admin-only!
  const loanDelMatch = path.match(/^\/api\/app\/loans\/([^/]+)$/);
  if (loanDelMatch && method === 'PATCH') {
    if (session.role !== 'admin') {
      return forbidden('Solo el administrador puede modificar manualmente el estado de un préstamo.');
    }
    const loanId = decodePathParam(loanDelMatch[1]);
    const loan = await env.DB.prepare('SELECT * FROM loans WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
      .bind(loanId, companyId)
      .first();
    if (!loan) return notFound('Préstamo no encontrado.');

    const body = await readJson(request);
    const allowedStatus = new Set(['activo', 'pagado', 'refinanciado']);
    if (!body.status || !allowedStatus.has(body.status)) {
      return badRequest('Estado inválido (activo, pagado o refinanciado).');
    }
    await env.DB.prepare('UPDATE loans SET status = ?, updated_at = ? WHERE id = ? AND company_id = ?')
      .bind(body.status, now, loanId, companyId)
      .run();
    await touchCompanySync(env, companyId, now);
    await logAudit(env, companyId, session.user_id, 'CAMBIAR_ESTADO_PRESTAMO', `Préstamo ${loanId}: ${loan.status} -> ${body.status}`);
    return json({ ok: true, id: loanId, status: body.status });
  }

  if (loanDelMatch && method === 'DELETE') {
    if (session.role !== 'admin') {
      return forbidden('Solo el administrador puede archivar préstamos.');
    }
    const loanId = decodePathParam(loanDelMatch[1]);
    const loan = await env.DB.prepare('SELECT * FROM loans WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
      .bind(loanId, companyId)
      .first();
    if (!loan) return notFound('Préstamo no encontrado.');
    await env.DB.prepare('UPDATE loans SET deleted_at = ?, deleted_by = ?, updated_at = ? WHERE id = ? AND company_id = ?')
      .bind(now, session.user_id, now, loanId, companyId)
      .run();
    await touchCompanySync(env, companyId, now);
    await logAudit(env, companyId, session.user_id, 'MOVER_PAPELERA', `Préstamo archivado: ${loanId} (S/ ${Number(loan.principal).toFixed(2)})`);
    return json({ ok: true });
  }

  // POST /api/app/loans/:id/refinance — Atomic, idempotent, enforces approval, blacklist & collector cap
  const refMatch = path.match(/^\/api\/app\/loans\/([^/]+)\/refinance$/);
  if (refMatch && method === 'POST') {
    const oldLoanId = decodePathParam(refMatch[1]);
    const body = await readJson(request);
    const mutationId = cleanText(body.mutationId, 80) || null;
    if (mutationId) {
      const prev = await checkMutation(env, companyId, mutationId);
      if (prev) return json({ ok: true, id: prev.entity_id, duplicated: true });
    }

    const oldLoan = await env.DB.prepare('SELECT * FROM loans WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
      .bind(oldLoanId, companyId)
      .first();
    if (!oldLoan || oldLoan.status !== 'activo') return badRequest('Préstamo activo no encontrado.');
    if (oldLoan.approval_status && oldLoan.approval_status !== 'approved') {
      return forbidden('No se puede refinanciar un préstamo pendiente o rechazado.');
    }

    const client = await getAuthorizedClient(env, session, oldLoan.client_id);
    if (!client) return forbidden('No tienes permisos sobre este cliente.');
    if (Number(client.is_blacklisted || 0) === 1) {
      return forbidden(
        `No se puede refinanciar: cliente bloqueado en Lista Negra${client.blacklist_reason ? ` (${client.blacklist_reason})` : ''}.`
      );
    }

    const remaining = Math.max(0, roundMoney(Number(oldLoan.total) - Number(oldLoan.paid_amount)));
    const extra = roundMoney(body.extraCapital ?? 0);
    const interest = roundMoney(body.interest ?? 20);
    if (!Number.isFinite(extra) || extra < 0 || extra > 1000000) return badRequest('Capital adicional inválido.');
    if (!Number.isFinite(interest) || interest < 0 || interest > 300) return badRequest('Interés debe estar entre 0% y 300%.');

    const newBase = roundMoney(remaining + extra);
    if (!isPositiveAmount(newBase, 2000000)) return badRequest('El capital refinanciado debe ser mayor a 0.');

    // Enforce collector's autonomous loan limit on refinanced principal
    let approvalStatus = 'approved';
    if (session.role === 'collector') {
      try {
        const uRow = await env.DB.prepare('SELECT max_auto_loan_amount FROM users WHERE id = ? AND company_id = ?')
          .bind(session.user_id, companyId)
          .first();
        const cap = Number(uRow?.max_auto_loan_amount || 0);
        if (cap > 0 && newBase > cap) {
          approvalStatus = 'pending';
        }
      } catch {}
    }

    const refFreq = normalizeLoanFrequency(body.frequency || oldLoan.frequency || 'daily');
    const refMeta = LOAN_FREQUENCY_META[refFreq] || LOAN_FREQUENCY_META.daily;
    const newTotal = roundMoney(newBase * (1 + interest / 100));
    const newDaily = roundMoney(newTotal / refMeta.cuotas);
    const startDate = isValidDateStr(body.startDate) ? body.startDate : today;
    const schedule = generateScheduleByFrequency(startDate, refFreq);
    const newId = makeId('ln');

    // Conditional INSERT BEFORE UPDATE inside atomic batch prevents TOCTOU double-refinance
    const batchResults = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO loans (id, company_id, client_id, principal, interest, total, daily_quota, paid_amount, start_date, schedule_json, status, approval_status, approved_by, approved_at, created_by, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'activo', ?, ?, ?, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM loans
           WHERE id = ? AND company_id = ? AND status = 'activo'
             AND COALESCE(approval_status, 'approved') = 'approved' AND deleted_at IS NULL
         )`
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
        approvalStatus,
        approvalStatus === 'approved' ? session.user_id : null,
        approvalStatus === 'approved' ? now : null,
        session.user_id,
        now,
        now,
        oldLoanId,
        companyId
      ),
      env.DB.prepare(
        `UPDATE loans SET status = 'refinanciado', updated_at = ?
         WHERE id = ? AND company_id = ? AND status = 'activo' AND deleted_at IS NULL`
      ).bind(now, oldLoanId, companyId),
    ]);

    if (!batchResults?.[0]?.meta?.changes || !batchResults?.[1]?.meta?.changes) {
      return conflict('Este préstamo ya fue refinanciado o modificado concurrentemente.');
    }

    await recordMutation(env, companyId, mutationId, 'loan', newId);
    await touchCompanySync(env, companyId, now);
    await logAudit(
      env,
      companyId,
      session.user_id,
      'REFINANCIAR',
      `${client.first_name} ${client.last_name}: ${oldLoanId} -> ${newId} (Base S/${newBase.toFixed(2)}, Extra S/${extra.toFixed(2)}, Total S/${newTotal.toFixed(2)})`
    );
    return json(
      {
        ok: true,
        id: newId,
        total: newTotal,
        dailyQuota: newDaily,
        schedule,
        approvalStatus,
        requiresApproval: approvalStatus === 'pending',
      },
      201
    );
  }

  // POST /api/app/visits — No-pay field visits with idempotency & loan validation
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
    const visitDate = isValidDateStr(body.visitDate || body.date) ? body.visitDate || body.date : today;
    const rawTime = String(body.visitTime || body.time || '').trim();
    const visitTime = isValidTimeStr(rawTime) ? rawTime : getPeruTimeStr();

    if (!clientId) return badRequest('Cliente requerido.');
    const client = await getAuthorizedClient(env, session, clientId);
    if (!client) return forbidden('No tienes permisos sobre este cliente.');

    let validatedLoanId = '';
    if (loanId) {
      const ln = await env.DB.prepare(
        'SELECT id FROM loans WHERE id = ? AND company_id = ? AND client_id = ? AND deleted_at IS NULL'
      )
        .bind(loanId, companyId, clientId)
        .first();
      if (!ln) return badRequest('El préstamo asociado a la visita no pertenece a este cliente.');
      validatedLoanId = ln.id;
    }

    const visitId = makeId('vis');
    try {
      await env.DB.prepare(
        `INSERT OR IGNORE INTO visits (id, company_id, loan_id, client_id, collector_id, visit_date, visit_time, note, reason, promise_date, mutation_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(visitId, companyId, validatedLoanId, clientId, session.user_id, visitDate, visitTime, note, reason, promiseDate, mutationId, now)
        .run();
      await recordMutation(env, companyId, mutationId, 'visit', visitId);
    } catch (err) {
      if (!String(err?.message || '').includes('no such column')) throw err;
      await env.DB.prepare(
        `INSERT OR IGNORE INTO visits (id, company_id, loan_id, client_id, collector_id, visit_date, visit_time, note, mutation_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(visitId, companyId, validatedLoanId, clientId, session.user_id, visitDate, visitTime, note, mutationId, now)
        .run();
      await recordMutation(env, companyId, mutationId, 'visit', visitId);
    }
    await touchCompanySync(env, companyId, now);
    return json({ ok: true, id: visitId, visitDate, visitTime, reason, promiseDate }, 201);
  }

  // POST /api/app/payments — Atomic SQL balance update, overpayment & approval guards, full audit
  if (path === '/api/app/payments' && method === 'POST') {
    const body = await readJson(request);
    const loanId = cleanText(body.loanId, 64);
    const amount = roundMoney(body.amount);
    const methodPay = PAYMENT_METHODS.has(body.method) ? body.method : null;
    const paidDate = isValidDateStr(body.paidDate) ? body.paidDate : today;
    const rawTime = String(body.paidTime || '').trim();
    const paidTime = isValidTimeStr(rawTime) ? rawTime : getPeruTimeStr();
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
      const dup = await env.DB.prepare('SELECT id, amount FROM payments WHERE company_id = ? AND mutation_id = ?')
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

    if (loan.approval_status && loan.approval_status !== 'approved') {
      return forbidden('Este préstamo aún espera aprobación del administrador y no puede recibir cobros.');
    }
    if (loan.status !== 'activo') {
      return badRequest('Este préstamo ya no se encuentra activo.');
    }

    const remaining = Math.max(0, roundMoney(Number(loan.total) - Number(loan.paid_amount)));
    if (amount > remaining + 0.05) {
      return badRequest(`El cobro (S/ ${amount.toFixed(2)}) excede el saldo pendiente (S/ ${remaining.toFixed(2)}).`);
    }

    // Snap final rounding gap (e.g., 24 * 4.79 = 114.96 vs 115.00) safely
    const payId = makeId('pay');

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
          `UPDATE loans
           SET paid_amount = (
                 SELECT ROUND(COALESCE(SUM(amount), 0), 2)
                 FROM payments WHERE loan_id = ? AND company_id = ?
               ),
               status = CASE
                 WHEN status = 'refinanciado' THEN 'refinanciado'
                 WHEN (SELECT ROUND(COALESCE(SUM(amount), 0), 2) FROM payments WHERE loan_id = ? AND company_id = ?) >= total - 0.05
                 THEN 'pagado'
                 ELSE 'activo'
               END,
               updated_at = ?
           WHERE id = ? AND company_id = ?`
        ).bind(loanId, companyId, loanId, companyId, now, loanId, companyId),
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

    const updatedLoan = await env.DB.prepare('SELECT paid_amount, status FROM loans WHERE id = ? AND company_id = ?')
      .bind(loanId, companyId)
      .first();

    await touchCompanySync(env, companyId, now);
    await logAudit(
      env,
      companyId,
      session.user_id,
      'REGISTRAR_PAGO',
      `${client.first_name} ${client.last_name}: S/${amount.toFixed(2)} (${methodPay}) · Préstamo ${loanId}`
    );

    return json(
      {
        ok: true,
        id: payId,
        paidAmount: roundMoney(updatedLoan?.paid_amount ?? Number(loan.paid_amount) + amount),
        loanStatus: updatedLoan?.status || 'activo',
        paidDate,
        paidTime,
      },
      201
    );
  }

  // PATCH / DELETE /api/app/payments/:id — Atomic batch + locks paidDate for collectors + blocks refinanciado mutations
  const payMatch = path.match(/^\/api\/app\/payments\/([^/]+)$/);
  if (payMatch && method === 'PATCH') {
    const payId = decodePathParam(payMatch[1]);
    const p = await env.DB.prepare('SELECT * FROM payments WHERE id = ? AND company_id = ?')
      .bind(payId, companyId)
      .first();
    if (!p) return notFound('Pago no encontrado.');

    if (session.role !== 'admin' && (p.collector_id !== session.user_id || p.paid_date !== today)) {
      return forbidden('Solo el administrador o el cobrador el mismo día puede editar este pago.');
    }

    const loan = await env.DB.prepare('SELECT id, total, status FROM loans WHERE id = ? AND company_id = ?')
      .bind(p.loan_id, companyId)
      .first();
    if (loan?.status === 'refinanciado') {
      return forbidden('No se pueden editar pagos de un préstamo ya refinanciado.');
    }

    const body = await readJson(request);
    const newAmt = body.amount !== undefined ? roundMoney(body.amount) : Number(p.amount);
    if (!isPositiveAmount(newAmt)) return badRequest('El monto debe ser mayor a 0.');

    // Collectors CANNOT backdate or alter paid_date (prevents hiding today's cash)
    const newDate = session.role === 'admin' && isValidDateStr(body.paidDate) ? body.paidDate : p.paid_date;
    const newMethod = body.method && PAYMENT_METHODS.has(body.method) ? body.method : p.method;
    const newNote = body.note !== undefined ? cleanText(body.note, 200) : p.note;

    await env.DB.batch([
      env.DB.prepare(
        `UPDATE payments SET amount = ?, paid_date = ?, method = ?, note = ? WHERE id = ? AND company_id = ?`
      ).bind(newAmt, newDate, newMethod, newNote, payId, companyId),
      env.DB.prepare(
        `UPDATE loans
         SET paid_amount = (
               SELECT ROUND(COALESCE(SUM(amount), 0), 2)
               FROM payments WHERE loan_id = ? AND company_id = ?
             ),
             status = CASE
               WHEN status = 'refinanciado' THEN 'refinanciado'
               WHEN (SELECT ROUND(COALESCE(SUM(amount), 0), 2) FROM payments WHERE loan_id = ? AND company_id = ?) >= total - 0.05
               THEN 'pagado'
               ELSE 'activo'
             END,
             updated_at = ?
         WHERE id = ? AND company_id = ?`
      ).bind(p.loan_id, companyId, p.loan_id, companyId, now, p.loan_id, companyId),
    ]);

    const freshLoan = await env.DB.prepare('SELECT paid_amount, status FROM loans WHERE id = ? AND company_id = ?')
      .bind(p.loan_id, companyId)
      .first();
    await touchCompanySync(env, companyId, now);
    await logAudit(
      env,
      companyId,
      session.user_id,
      'EDITAR_PAGO',
      `Pago ${payId}: S/${Number(p.amount).toFixed(2)} -> S/${newAmt.toFixed(2)} (${newMethod})${newDate !== p.paid_date ? ` · Fecha ${p.paid_date}->${newDate}` : ''}`
    );

    return json({
      ok: true,
      id: payId,
      paidAmount: roundMoney(freshLoan?.paid_amount || 0),
      loanStatus: freshLoan?.status || 'activo',
      paidDate: newDate,
    });
  }

  if (payMatch && method === 'DELETE') {
    if (session.role !== 'admin') return forbidden('Solo el administrador puede anular pagos.');
    const payId = decodePathParam(payMatch[1]);
    const p = await env.DB.prepare('SELECT * FROM payments WHERE id = ? AND company_id = ?')
      .bind(payId, companyId)
      .first();
    if (!p) return notFound('Pago no encontrado.');

    const loan = await env.DB.prepare('SELECT id, total, status FROM loans WHERE id = ? AND company_id = ?')
      .bind(p.loan_id, companyId)
      .first();
    if (loan?.status === 'refinanciado') {
      return forbidden('No se pueden anular pagos de un préstamo ya refinanciado.');
    }

    await env.DB.batch([
      env.DB.prepare('DELETE FROM payments WHERE id = ? AND company_id = ?').bind(payId, companyId),
      env.DB.prepare(
        `UPDATE loans
         SET paid_amount = (
               SELECT ROUND(COALESCE(SUM(amount), 0), 2)
               FROM payments WHERE loan_id = ? AND company_id = ?
             ),
             status = CASE
               WHEN status = 'refinanciado' THEN 'refinanciado'
               WHEN (SELECT ROUND(COALESCE(SUM(amount), 0), 2) FROM payments WHERE loan_id = ? AND company_id = ?) >= total - 0.05
               THEN 'pagado'
               ELSE 'activo'
             END,
             updated_at = ?
         WHERE id = ? AND company_id = ?`
      ).bind(p.loan_id, companyId, p.loan_id, companyId, now, p.loan_id, companyId),
    ]);

    await touchCompanySync(env, companyId, now);
    await logAudit(env, companyId, session.user_id, 'ANULAR_PAGO', `Pago ${payId} anulado (S/ ${Number(p.amount).toFixed(2)})`);
    return json({ ok: true });
  }

  // POST /api/app/media/upload — Strict allowlist + magic-bytes validation + orphan R2 rollback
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
    const mime = String(file.type || '').toLowerCase().split(';')[0].trim();
    let policyWarning = null;

    if (file.size <= 0) return badRequest('El archivo está vacío.');

    if (isVideoSlot) {
      if (!ALLOWED_VIDEO_TYPES.has(mime)) {
        return badRequest('El video de confirmación debe ser un archivo de video válido (MP4, WebM, MOV o MKV).');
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
        return badRequest(`El video supera el límite de ${mbCap} MB. Grábalo en menor resolución o duración.`);
      }
      if (transcodeFallback && videoHeight > maxAllowedHeight) {
        policyWarning = `Subido con fallback de navegador (${videoHeight}p; objetivo ${maxAllowedHeight}p).`;
      }
    } else {
      if (!ALLOWED_IMAGE_TYPES.has(mime)) {
        return badRequest('Solo se permiten imágenes JPG, PNG, WebP o HEIC (SVG no permitido).');
      }
      if (file.size > 8 * 1024 * 1024) return badRequest('La imagen no puede superar los 8 MB.');
    }

    // Verify magic bytes header before storing in R2
    const headBytes = new Uint8Array(await file.slice(0, 16).arrayBuffer());
    if (!validateMagicBytes(headBytes, isVideoSlot)) {
      return badRequest('El contenido binario del archivo no coincide con un formato de imagen/video permitido.');
    }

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

    const extMap = {
      'image/jpeg': 'jpg',
      'image/png': 'png',
      'image/webp': 'webp',
      'image/heic': 'heic',
      'image/heif': 'heif',
      'video/mp4': 'mp4',
      'video/webm': 'webm',
      'video/quicktime': 'mov',
      'video/x-matroska': 'mkv',
    };
    const ext = extMap[mime] || 'bin';
    const mediaId = makeId('med');
    const r2Key = `companies/${companyId}/clients/${clientId}/${fieldName}_${mediaId}.${ext}`;

    await env.MEDIA_BUCKET.put(r2Key, file.stream(), {
      httpMetadata: { contentType: mime },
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
      ).bind(mediaId, companyId, clientId, fieldName, r2Key, mime, file.size, session.user_id, now)
    );

    try {
      await env.DB.batch(stmts);
    } catch (err) {
      // Prevent R2 orphan leak if D1 write fails
      await env.MEDIA_BUCKET.delete(r2Key).catch(() => {});
      throw err;
    }

    if (existingSlot?.r2_key) {
      await env.MEDIA_BUCKET.delete(existingSlot.r2_key).catch(() => {});
    }
    await touchCompanySync(env, companyId, now);

    return json(
      { ok: true, id: mediaId, fieldName, mimeType: mime, sizeBytes: file.size, url: `/api/app/media/${mediaId}`, policyWarning },
      201
    );
  }

  // GET / DELETE /api/app/media/:id — Strict sandbox CSP + proper HTTP 416 Range handling
  const mediaMatch = path.match(/^\/api\/app\/media\/([^/]+)$/);
  if (mediaMatch && method === 'GET') {
    const mediaId = decodePathParam(mediaMatch[1]);
    const meta = await env.DB.prepare('SELECT * FROM media_files WHERE id = ? AND company_id = ?')
      .bind(mediaId, companyId)
      .first();
    if (!meta) return notFound('Archivo no encontrado.');

    const client = await getAuthorizedClient(env, session, meta.client_id);
    if (!client) return forbidden('No tienes permisos para ver este expediente.');

    const mediaHeaders = {
      'Content-Type': meta.mime_type,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=3600',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      ...SECURITY_HEADERS,
    };

    const rangeHeader = request.headers.get('Range');
    if (rangeHeader) {
      const m = rangeHeader.match(/bytes=(\d+)-(\d*)/);
      const total = Number(meta.size_bytes || 0);
      if (!m || total <= 0) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${total}`, ...SECURITY_HEADERS },
        });
      }
      const start = parseInt(m[1], 10);
      const end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= total || start > end) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${total}`, ...SECURITY_HEADERS },
        });
      }
      const length = end - start + 1;
      const obj = await env.MEDIA_BUCKET.get(meta.r2_key, { range: { offset: start, length } });
      if (!obj) return notFound('Objeto R2 no encontrado.');
      return new Response(obj.body, {
        status: 206,
        headers: {
          ...mediaHeaders,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Content-Length': String(length),
        },
      });
    }

    const obj = await env.MEDIA_BUCKET.get(meta.r2_key);
    if (!obj) return notFound('Objeto R2 no encontrado.');
    return new Response(obj.body, {
      headers: {
        ...mediaHeaders,
        'Content-Length': String(obj.size ?? meta.size_bytes),
      },
    });
  }

  if (mediaMatch && method === 'DELETE') {
    const mediaId = decodePathParam(mediaMatch[1]);
    const meta = await env.DB.prepare('SELECT * FROM media_files WHERE id = ? AND company_id = ?')
      .bind(mediaId, companyId)
      .first();
    if (!meta) return notFound('Archivo no encontrado.');

    // Admins can delete media even for soft-deleted clients to reclaim R2 storage
    if (session.role !== 'admin') {
      const client = await getAuthorizedClient(env, session, meta.client_id);
      if (!client) return forbidden('No tienes permisos sobre este cliente.');
      if (meta.uploaded_by !== session.user_id) {
        return forbidden('Solo el administrador o quien subió el archivo puede eliminarlo.');
      }
    }

    await env.DB.prepare('DELETE FROM media_files WHERE id = ? AND company_id = ?').bind(mediaId, companyId).run();
    await env.MEDIA_BUCKET.delete(meta.r2_key).catch(() => {});
    await touchCompanySync(env, companyId, now);
    await logAudit(env, companyId, session.user_id, 'ELIMINAR_MEDIA', `${meta.field_name} del cliente ${meta.client_id}`);
    return json({ ok: true });
  }

  return notFound('Ruta app no encontrada');
}
