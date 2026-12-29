/**
 * Superadmin routes: Multi-tenant companies CRUD, instant suspension, limits, admins & SaaS health
 */

import { hashPassword, makeId, MAX_PASSWORD_LENGTH } from '../lib/crypto.js';
import {
  json,
  badRequest,
  forbidden,
  notFound,
  conflict,
  readJson,
  cleanText,
  validateUsername,
  isValidCoord,
  decodePathParam,
} from '../lib/http.js';
import { logAudit, getPeruDateStr, computePinStatus } from '../lib/db.js';

function parseOptionalCityCoords(body) {
  const hasLat = body.cityLat !== undefined && body.cityLat !== null && body.cityLat !== '';
  const hasLng = body.cityLng !== undefined && body.cityLng !== null && body.cityLng !== '';
  if (!hasLat && !hasLng) return { ok: true, lat: null, lng: null };
  if (!hasLat || !hasLng || !isValidCoord(body.cityLat, body.cityLng)) {
    return { ok: false, error: 'Coordenadas de ciudad inválidas.' };
  }
  return { ok: true, lat: Number(body.cityLat), lng: Number(body.cityLng) };
}

export async function handleSuperRoutes(path, method, request, env, session) {
  if (!path.startsWith('/api/super/')) return null;
  if (session.role !== 'superadmin') return forbidden('Requiere rol superadmin.');

  // GET /api/super/health — Global SaaS metrics & platform health
  if (path === '/api/super/health' && method === 'GET') {
    const today = getPeruDateStr();
    const now = Date.now();
    const [stats, recentAudits, topStorage] = await Promise.all([
      env.DB.prepare(
        `SELECT
          (SELECT COUNT(*) FROM companies) AS total_companies,
          (SELECT COUNT(*) FROM companies WHERE status = 'active') AS active_companies,
          (SELECT COUNT(*) FROM companies WHERE status = 'suspended') AS suspended_companies,
          (SELECT COUNT(*) FROM users WHERE role = 'admin' AND status = 'active') AS active_admins,
          (SELECT COUNT(*) FROM users WHERE role = 'collector' AND status = 'active') AS active_collectors,
          (SELECT COUNT(*) FROM users WHERE status = 'active') AS total_users,
          (SELECT COUNT(*) FROM clients WHERE deleted_at IS NULL) AS total_clients,
          (SELECT COUNT(*) FROM loans l JOIN clients cl ON cl.id = l.client_id
             WHERE l.status = 'activo' AND l.approval_status = 'approved' AND l.deleted_at IS NULL AND cl.deleted_at IS NULL) AS active_loans,
          (SELECT ROUND(COALESCE(SUM(MAX(0, l.total - l.paid_amount)), 0), 2)
             FROM loans l JOIN clients cl ON cl.id = l.client_id
             WHERE l.status = 'activo' AND l.approval_status = 'approved' AND l.deleted_at IS NULL AND cl.deleted_at IS NULL) AS global_street_balance,
          (SELECT ROUND(COALESCE(SUM(amount), 0), 2) FROM payments WHERE paid_date = ?) AS global_collected_today,
          (SELECT COUNT(*) FROM payments WHERE paid_date = ?) AS global_payments_today,
          (SELECT COALESCE(SUM(size_bytes), 0) FROM media_files) AS total_storage_bytes,
          (SELECT COUNT(*) FROM media_files) AS total_media_files,
          (SELECT COUNT(*) FROM sessions WHERE expires_at > ?) AS active_sessions`
      )
        .bind(today, today, now)
        .first(),
      env.DB.prepare(
        `SELECT a.*, u.username, u.full_name, u.role AS actor_role, c.name AS company_name
         FROM audit_logs a
         LEFT JOIN users u ON u.id = a.user_id
         LEFT JOIN companies c ON c.id = a.company_id
         WHERE (u.role = 'superadmin' OR a.company_id IS NULL)
           AND UPPER(COALESCE(a.action, '')) NOT IN ('LOGIN', 'LOGOUT')
         ORDER BY a.created_at DESC LIMIT 60`
      ).all(),
      env.DB.prepare(
        `SELECT c.id, c.name, c.status, c.max_collectors, c.storage_limit_mb,
                COALESCE(uc.collector_count, 0) AS collector_count,
                COALESCE(ms.storage_bytes, 0) AS storage_bytes
         FROM companies c
         LEFT JOIN (
           SELECT company_id, COUNT(*) AS collector_count
           FROM users WHERE role = 'collector' AND status = 'active'
           GROUP BY company_id
         ) uc ON uc.company_id = c.id
         LEFT JOIN (
           SELECT company_id, COALESCE(SUM(size_bytes), 0) AS storage_bytes
           FROM media_files GROUP BY company_id
         ) ms ON ms.company_id = c.id
         ORDER BY storage_bytes DESC LIMIT 10`
      ).all(),
    ]);

    return json({
      ok: true,
      serverTime: now,
      today,
      stats: stats || {},
      topStorage: topStorage.results || [],
      recentAudits: recentAudits.results || [],
    });
  }

  // GET /api/super/activity — Strictly Superadmin-only platform activity timeline
  if (path === '/api/super/activity' && method === 'GET') {
    const url = new URL(request.url);
    const companyFilter = cleanText(url.searchParams.get('companyId') || '', 64);
    const limit = Math.min(150, Math.max(10, parseInt(url.searchParams.get('limit') || '100', 10) || 100));

    let rows;
    if (companyFilter && companyFilter !== 'todos') {
      rows = await env.DB.prepare(
        `SELECT a.*, u.username, u.full_name, u.role AS actor_role, c.name AS company_name
         FROM audit_logs a
         LEFT JOIN users u ON u.id = a.user_id
         LEFT JOIN companies c ON c.id = a.company_id
         WHERE a.company_id = ? AND u.role = 'superadmin'
           AND UPPER(COALESCE(a.action, '')) NOT IN ('LOGIN', 'LOGOUT')
         ORDER BY a.created_at DESC LIMIT ?`
      )
        .bind(companyFilter, limit)
        .all();
    } else {
      rows = await env.DB.prepare(
        `SELECT a.*, u.username, u.full_name, u.role AS actor_role, c.name AS company_name
         FROM audit_logs a
         LEFT JOIN users u ON u.id = a.user_id
         LEFT JOIN companies c ON c.id = a.company_id
         WHERE (u.role = 'superadmin' OR a.company_id IS NULL)
           AND UPPER(COALESCE(a.action, '')) NOT IN ('LOGIN', 'LOGOUT')
         ORDER BY a.created_at DESC LIMIT ?`
      )
        .bind(limit)
        .all();
    }

    return json({
      ok: true,
      serverTime: Date.now(),
      activities: rows.results || [],
    });
  }

  // GET /api/super/companies — Aggregated JOINs instead of correlated subqueries
  if (path === '/api/super/companies' && method === 'GET') {
    const now = Date.now();
    const rows = await env.DB.prepare(
      `SELECT c.*,
        COALESCE(u_agg.admin_count, 0) AS admin_count,
        COALESCE(u_agg.collector_count, 0) AS collector_count,
        COALESCE(cl_agg.client_count, 0) AS client_count,
        COALESCE(l_agg.active_loans, 0) AS active_loans,
        ROUND(COALESCE(l_agg.street_balance, 0), 2) AS street_balance,
        COALESCE(m_agg.storage_bytes, 0) AS storage_bytes,
        COALESCE(s_agg.active_sessions, 0) AS active_sessions
       FROM companies c
       LEFT JOIN (
         SELECT company_id,
                SUM(CASE WHEN role = 'admin' AND status = 'active' THEN 1 ELSE 0 END) AS admin_count,
                SUM(CASE WHEN role = 'collector' AND status = 'active' THEN 1 ELSE 0 END) AS collector_count
         FROM users GROUP BY company_id
       ) u_agg ON u_agg.company_id = c.id
       LEFT JOIN (
         SELECT company_id, COUNT(*) AS client_count
         FROM clients WHERE deleted_at IS NULL GROUP BY company_id
       ) cl_agg ON cl_agg.company_id = c.id
       LEFT JOIN (
         SELECT l.company_id,
                COUNT(*) AS active_loans,
                COALESCE(SUM(MAX(0, l.total - l.paid_amount)), 0) AS street_balance
         FROM loans l
         JOIN clients cl ON cl.id = l.client_id AND cl.deleted_at IS NULL
         WHERE l.status = 'activo' AND l.approval_status = 'approved' AND l.deleted_at IS NULL
         GROUP BY l.company_id
       ) l_agg ON l_agg.company_id = c.id
       LEFT JOIN (
         SELECT company_id, COALESCE(SUM(size_bytes), 0) AS storage_bytes
         FROM media_files GROUP BY company_id
       ) m_agg ON m_agg.company_id = c.id
       LEFT JOIN (
         SELECT company_id, COUNT(*) AS active_sessions
         FROM sessions WHERE expires_at > ? GROUP BY company_id
       ) s_agg ON s_agg.company_id = c.id
       ORDER BY c.created_at DESC`
    )
      .bind(now)
      .all();
    return json({ ok: true, companies: rows.results || [] });
  }

  // POST /api/super/companies — Create company + initial admin
  if (path === '/api/super/companies' && method === 'POST') {
    const body = await readJson(request);
    const name = cleanText(body.name, 80);
    const adminUsername = validateUsername(body.adminUsername);
    const adminPassword = String(body.adminPassword || '');
    const adminFullName = cleanText(body.adminFullName || `Admin ${name}`, 80);
    const adminPhone = cleanText(body.adminPhone || '', 24);
    const maxCollectors = Math.min(500, Math.max(1, parseInt(body.maxCollectors ?? 10, 10) || 10));
    const storageLimitMb = Math.min(100000, Math.max(50, parseInt(body.storageLimitMb ?? 500, 10) || 500));
    const city = cleanText(body.city || 'Lima', 60) || 'Lima';

    const coords = parseOptionalCityCoords(body);
    if (!coords.ok) return badRequest(coords.error);

    if (!name || !adminUsername || adminPassword.length < 8 || adminPassword.length > MAX_PASSWORD_LENGTH) {
      return badRequest('Nombre de empresa, usuario admin válido (3-32 chars) y clave (8–128 chars) requeridos.');
    }
    const existing = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(adminUsername).first();
    if (existing) return conflict('Ese nombre de usuario ya está en uso.');

    const companyId = makeId('cmp');
    const adminId = makeId('usr');
    const now = Date.now();
    const hashed = await hashPassword(adminPassword);
    try {
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO companies (id, name, status, max_collectors, storage_limit_mb, city, city_lat, city_lng, created_at)
           VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?)`
        ).bind(companyId, name, maxCollectors, storageLimitMb, city, coords.lat, coords.lng, now),
        env.DB.prepare(
          `INSERT INTO users (id, company_id, username, password_hash, full_name, phone, role, status, password_updated_at, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'admin', 'active', ?, ?, ?)`
        ).bind(adminId, companyId, adminUsername, hashed, adminFullName, adminPhone || null, now, session.user_id, now),
      ]);
    } catch (err) {
      const msg = String(err?.message || '');
      if (msg.includes('UNIQUE')) return conflict('Ese nombre de usuario ya está en uso.');
      if (!msg.includes('no such column')) throw err;
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO companies (id, name, status, max_collectors, storage_limit_mb, created_at)
           VALUES (?, ?, 'active', ?, ?, ?)`
        ).bind(companyId, name, maxCollectors, storageLimitMb, now),
        env.DB.prepare(
          `INSERT INTO users (id, company_id, username, password_hash, full_name, role, status, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, 'admin', 'active', ?, ?)`
        ).bind(adminId, companyId, adminUsername, hashed, adminFullName, session.user_id, now),
      ]);
    }
    await logAudit(
      env,
      companyId,
      session.user_id,
      'CREAR_EMPRESA',
      `Empresa "${name}" (${city}) con admin ${adminUsername} (lím. ${maxCollectors} cob., ${storageLimitMb} MB R2)`
    );
    return json({ ok: true, companyId, adminId }, 201);
  }

  // PATCH /api/super/companies/:id
  const cmpMatch = path.match(/^\/api\/super\/companies\/([^/]+)$/);
  if (cmpMatch && method === 'PATCH') {
    const companyId = decodePathParam(cmpMatch[1]);
    const company = await env.DB.prepare('SELECT * FROM companies WHERE id = ?').bind(companyId).first();
    if (!company) return notFound('Empresa no encontrada.');

    const body = await readJson(request);
    const nextName = body.name !== undefined ? cleanText(body.name, 80) : company.name;
    let nextStatus = company.status;
    if (body.status !== undefined) {
      if (body.status !== 'active' && body.status !== 'suspended') {
        return badRequest('Estado inválido (debe ser active o suspended).');
      }
      nextStatus = body.status;
    }
    const nextMaxCol =
      body.maxCollectors !== undefined
        ? Math.min(500, Math.max(1, parseInt(body.maxCollectors, 10) || company.max_collectors))
        : company.max_collectors;
    const nextStorageMb =
      body.storageLimitMb !== undefined
        ? Math.min(100000, Math.max(50, parseInt(body.storageLimitMb, 10) || company.storage_limit_mb))
        : company.storage_limit_mb;
    const nextCity = body.city !== undefined ? cleanText(body.city, 60) || 'Lima' : company.city || 'Lima';

    let nextCityLat = company.city_lat ?? null;
    let nextCityLng = company.city_lng ?? null;
    if (body.cityLat !== undefined || body.cityLng !== undefined) {
      const coords = parseOptionalCityCoords(body);
      if (!coords.ok) return badRequest(coords.error);
      nextCityLat = coords.lat;
      nextCityLng = coords.lng;
    }

    if (!nextName) return badRequest('El nombre de la empresa no puede quedar vacío.');

    const extraStmts =
      nextStatus === 'suspended' ? [env.DB.prepare('DELETE FROM sessions WHERE company_id = ?').bind(companyId)] : [];
    try {
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE companies SET name = ?, status = ?, max_collectors = ?, storage_limit_mb = ?, city = ?, city_lat = ?, city_lng = ? WHERE id = ?`
        ).bind(nextName, nextStatus, nextMaxCol, nextStorageMb, nextCity, nextCityLat, nextCityLng, companyId),
        ...extraStmts,
      ]);
    } catch (err) {
      if (!String(err?.message || '').includes('no such column')) throw err;
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE companies SET name = ?, status = ?, max_collectors = ?, storage_limit_mb = ? WHERE id = ?`
        ).bind(nextName, nextStatus, nextMaxCol, nextStorageMb, companyId),
        ...extraStmts,
      ]);
    }

    const action =
      body.status && body.status !== company.status
        ? nextStatus === 'suspended'
          ? 'SUSPENDER_EMPRESA'
          : 'ACTIVAR_EMPRESA'
        : 'EDITAR_EMPRESA';
    await logAudit(
      env,
      companyId,
      session.user_id,
      action,
      `${nextName} (${nextCity}, ${nextStatus}, cob: ${nextMaxCol}, R2: ${nextStorageMb}MB)`
    );
    return json({ ok: true });
  }

  // DELETE /api/super/companies/:id — Safe D1-first deletion (ALL FK tables) before batched R2 cleanup
  if (cmpMatch && method === 'DELETE') {
    const companyId = decodePathParam(cmpMatch[1]);
    const company = await env.DB.prepare('SELECT * FROM companies WHERE id = ?').bind(companyId).first();
    if (!company) return notFound('Empresa no encontrada.');

    // Freeze tenant sessions first to prevent concurrent writes during deletion
    await env.DB.batch([
      env.DB.prepare(`UPDATE companies SET status = 'suspended' WHERE id = ?`).bind(companyId),
      env.DB.prepare('DELETE FROM sessions WHERE company_id = ?').bind(companyId),
    ]);

    const counts = await env.DB.prepare(
      `SELECT
        (SELECT COUNT(*) FROM loans WHERE company_id = ?) AS loans_cnt,
        (SELECT COUNT(*) FROM payments WHERE company_id = ?) AS pays_cnt,
        (SELECT COUNT(*) FROM expenses WHERE company_id = ?) AS exp_cnt`
    )
      .bind(companyId, companyId, companyId)
      .first();

    if ((counts?.loans_cnt || 0) > 0 || (counts?.pays_cnt || 0) > 0 || (counts?.exp_cnt || 0) > 0) {
      return badRequest('No se puede eliminar una empresa con historial financiero. Manténla suspendida en su lugar.');
    }

    // Collect R2 keys BEFORE deleting metadata rows, but only delete from R2 AFTER D1 succeeds
    const mediaRows = await env.DB.prepare('SELECT r2_key FROM media_files WHERE company_id = ?').bind(companyId).all();
    const r2Keys = (mediaRows.results || []).map((m) => m.r2_key).filter(Boolean);

    // Optional cleanup for legacy tables that may exist on older migrated DBs
    for (const legacyTable of ['cash_closures', 'live_tracking_requests', 'company_gps_settings', 'collector_location_history', 'visits', 'mutations']) {
      try {
        await env.DB.prepare(`DELETE FROM ${legacyTable} WHERE company_id = ?`).bind(companyId).run();
      } catch (err) {
        if (!String(err?.message || '').includes('no such table')) throw err;
      }
    }

    await env.DB.batch([
      env.DB.prepare('DELETE FROM sessions WHERE company_id = ?').bind(companyId),
      env.DB.prepare('DELETE FROM collector_locations WHERE company_id = ?').bind(companyId),
      env.DB.prepare('DELETE FROM media_files WHERE company_id = ?').bind(companyId),
      env.DB.prepare('DELETE FROM clients WHERE company_id = ?').bind(companyId),
      env.DB.prepare('DELETE FROM expenses WHERE company_id = ?').bind(companyId),
      env.DB.prepare('DELETE FROM users WHERE company_id = ?').bind(companyId),
      env.DB.prepare('DELETE FROM companies WHERE id = ?').bind(companyId),
    ]);

    // Batched R2 deletion (up to 1,000 keys per call) AFTER D1 deletion succeeded
    for (let i = 0; i < r2Keys.length; i += 1000) {
      try {
        await env.MEDIA_BUCKET.delete(r2Keys.slice(i, i + 1000));
      } catch (err) {
        console.error('[Super] R2 batch delete error:', err);
      }
    }

    await logAudit(env, null, session.user_id, 'ELIMINAR_EMPRESA', `Empresa vacía eliminada: ${company.name} (${companyId})`);
    return json({ ok: true });
  }

  // GET /api/super/admins
  if (path === '/api/super/admins' && method === 'GET') {
    const now = Date.now();
    let rows;
    try {
      rows = await env.DB.prepare(
        `SELECT u.id, u.company_id, c.name AS company_name, c.status AS company_status,
                u.username, u.full_name, u.phone, u.status, u.created_at,
                u.password_updated_at, CASE WHEN u.pin_hash IS NOT NULL THEN 1 ELSE 0 END AS has_pin,
                u.pin_attempts, u.pin_locked_until, u.pin_updated_at
         FROM users u
         LEFT JOIN companies c ON c.id = u.company_id
         WHERE u.role = 'admin'
         ORDER BY u.created_at DESC`
      ).all();
    } catch (err) {
      if (!String(err?.message || '').includes('no such column')) throw err;
      rows = await env.DB.prepare(
        `SELECT u.id, u.company_id, c.name AS company_name, c.status AS company_status,
                u.username, u.full_name, u.status, u.created_at,
                CASE WHEN u.pin_hash IS NOT NULL THEN 1 ELSE 0 END AS has_pin,
                u.pin_attempts, u.pin_locked_until, u.pin_updated_at
         FROM users u
         LEFT JOIN companies c ON c.id = u.company_id
         WHERE u.role = 'admin'
         ORDER BY u.created_at DESC`
      ).all();
    }
    const admins = (rows.results || []).map((r) => ({
      id: r.id,
      company_id: r.company_id,
      company_name: r.company_name,
      company_status: r.company_status,
      username: r.username,
      full_name: r.full_name,
      phone: r.phone || '',
      status: r.status,
      created_at: r.created_at,
      password_updated_at: r.password_updated_at || r.created_at || null,
      pin_updated_at: r.pin_updated_at || null,
      pin_status: computePinStatus(r, now),
    }));
    return json({ ok: true, admins });
  }

  // POST /api/super/admins
  if (path === '/api/super/admins' && method === 'POST') {
    const body = await readJson(request);
    const companyId = cleanText(body.companyId, 64);
    const username = validateUsername(body.username);
    const password = String(body.password || '');
    const fullName = cleanText(body.fullName, 80);
    const phone = cleanText(body.phone || '', 24);

    if (!companyId || !username || !fullName || password.length < 8 || password.length > MAX_PASSWORD_LENGTH) {
      return badRequest('Empresa, nombre, usuario válido y clave (8–128 caracteres) requeridos.');
    }
    const cmp = await env.DB.prepare('SELECT id, name FROM companies WHERE id = ?').bind(companyId).first();
    if (!cmp) return notFound('Empresa no encontrada.');
    if (await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first()) {
      return conflict('Ese usuario ya existe.');
    }

    const id = makeId('usr');
    const now = Date.now();
    const hashed = await hashPassword(password);
    try {
      await env.DB.prepare(
        `INSERT INTO users (id, company_id, username, password_hash, full_name, phone, role, status, password_updated_at, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'admin', 'active', ?, ?, ?)`
      )
        .bind(id, companyId, username, hashed, fullName, phone || null, now, session.user_id, now)
        .run();
    } catch (err) {
      const msg = String(err?.message || '');
      if (msg.includes('UNIQUE')) return conflict('Ese usuario ya existe.');
      if (!msg.includes('no such column')) throw err;
      await env.DB.prepare(
        `INSERT INTO users (id, company_id, username, password_hash, full_name, role, status, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, 'admin', 'active', ?, ?)`
      )
        .bind(id, companyId, username, hashed, fullName, session.user_id, now)
        .run();
    }
    await logAudit(env, companyId, session.user_id, 'CREAR_ADMIN', `Admin ${username} en ${cmp.name}`);
    return json({ ok: true, id }, 201);
  }

  // PATCH /api/super/admins/:id — Single consolidated UPDATE inside atomic batch
  const admMatch = path.match(/^\/api\/super\/admins\/([^/]+)$/);
  if (admMatch && method === 'PATCH') {
    const adminId = decodePathParam(admMatch[1]);
    const target = await env.DB.prepare(`SELECT * FROM users WHERE id = ? AND role = 'admin'`).bind(adminId).first();
    if (!target) return notFound('Administrador no encontrado.');

    const body = await readJson(request);
    const sets = [];
    const binds = [];
    const actions = [];
    const now = Date.now();
    let revokeSessions = false;
    let movedToCompanyId = null;

    if (body.newPassword !== undefined && String(body.newPassword).length > 0) {
      const np = String(body.newPassword);
      if (np.length < 8 || np.length > MAX_PASSWORD_LENGTH) {
        return badRequest('La clave debe tener entre 8 y 128 caracteres.');
      }
      sets.push('password_hash = ?', 'password_updated_at = ?');
      binds.push(await hashPassword(np), now);
      revokeSessions = true;
      actions.push('clave actualizada');
    }

    if (body.status !== undefined) {
      if (body.status !== 'active' && body.status !== 'disabled') {
        return badRequest('Estado inválido (active o disabled).');
      }
      if (body.status !== target.status) {
        sets.push('status = ?');
        binds.push(body.status);
        if (body.status === 'disabled') revokeSessions = true;
        actions.push(`estado=${body.status}`);
      }
    }

    if (body.fullName !== undefined) {
      const fn = cleanText(body.fullName, 80);
      if (!fn) return badRequest('El nombre del administrador no puede quedar vacío.');
      if (fn !== target.full_name) {
        sets.push('full_name = ?');
        binds.push(fn);
        actions.push(`nombre=${fn}`);
      }
    }

    if (body.phone !== undefined) {
      const ph = cleanText(body.phone, 24);
      if (ph !== (target.phone || '')) {
        sets.push('phone = ?');
        binds.push(ph || null);
        actions.push(`tel=${ph || 'ninguno'}`);
      }
    }

    if (body.username !== undefined) {
      const nextUser = validateUsername(body.username);
      if (!nextUser) {
        return badRequest('Usuario inválido (usa 3–32 letras, números, puntos o guiones bajos).');
      }
      if (nextUser !== target.username) {
        const dup = await env.DB.prepare('SELECT id FROM users WHERE username = ? AND id != ?')
          .bind(nextUser, adminId)
          .first();
        if (dup) return conflict('Ese nombre de usuario ya existe.');
        sets.push('username = ?');
        binds.push(nextUser);
        revokeSessions = true;
        actions.push(`usuario=${target.username}->${nextUser}`);
      }
    }

    if (body.companyId !== undefined) {
      const nextCmpId = cleanText(body.companyId, 64);
      if (nextCmpId && nextCmpId !== target.company_id) {
        const cmp = await env.DB.prepare('SELECT id, name FROM companies WHERE id = ?').bind(nextCmpId).first();
        if (!cmp) return notFound('Empresa destino no encontrada.');
        sets.push('company_id = ?');
        binds.push(nextCmpId);
        revokeSessions = true;
        movedToCompanyId = nextCmpId;
        actions.push(`empresa=${cmp.name}`);
      }
    }

    if (body.newPin !== undefined && String(body.newPin).trim().length > 0) {
      const npin = String(body.newPin).trim();
      if (!/^\d{4,6}$/.test(npin)) return badRequest('El PIN debe tener entre 4 y 6 dígitos numéricos.');
      sets.push('pin_hash = ?', 'pin_attempts = 0', 'pin_locked_until = NULL', 'pin_updated_at = ?');
      binds.push(await hashPassword(npin), now);
      actions.push('PIN actualizado');
    } else if (body.resetPin === true) {
      sets.push('pin_hash = NULL', 'pin_attempts = 0', 'pin_locked_until = NULL', 'pin_updated_at = NULL');
      actions.push('PIN reseteado');
    }

    if (!sets.length) return badRequest('Nada que actualizar.');
    const stmts = [
      env.DB.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ? AND role = 'admin'`).bind(...binds, adminId),
    ];
    if (revokeSessions) {
      stmts.push(env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(adminId));
    }
    try {
      await env.DB.batch(stmts);
    } catch (err) {
      if (String(err?.message || '').includes('UNIQUE')) return conflict('Ese nombre de usuario ya existe.');
      throw err;
    }

    const detail = `${target.full_name || target.username} (${target.username}): ${actions.join(', ')}`;
    await logAudit(env, target.company_id, session.user_id, 'EDITAR_ADMIN', detail);
    if (movedToCompanyId) {
      await logAudit(env, movedToCompanyId, session.user_id, 'EDITAR_ADMIN', `Admin transferido: ${detail}`);
    }
    return json({ ok: true });
  }

  // GET /api/super/superadmins
  if (path === '/api/super/superadmins' && method === 'GET') {
    const now = Date.now();
    let rows;
    try {
      rows = await env.DB.prepare(
        `SELECT id, username, full_name, phone, status, created_at, password_updated_at,
                CASE WHEN pin_hash IS NOT NULL THEN 1 ELSE 0 END AS has_pin,
                pin_attempts, pin_locked_until, pin_updated_at
         FROM users
         WHERE role = 'superadmin'
         ORDER BY created_at ASC`
      ).all();
    } catch (err) {
      if (!String(err?.message || '').includes('no such column')) throw err;
      rows = await env.DB.prepare(
        `SELECT id, username, full_name, status, created_at,
                CASE WHEN pin_hash IS NOT NULL THEN 1 ELSE 0 END AS has_pin,
                pin_attempts, pin_locked_until, pin_updated_at
         FROM users
         WHERE role = 'superadmin'
         ORDER BY created_at ASC`
      ).all();
    }
    const superadmins = (rows.results || []).map((r) => ({
      id: r.id,
      username: r.username,
      full_name: r.full_name,
      phone: r.phone || '',
      status: r.status,
      created_at: r.created_at,
      password_updated_at: r.password_updated_at || r.created_at || null,
      pin_updated_at: r.pin_updated_at || null,
      is_self: r.id === session.user_id,
      pin_status: computePinStatus(r, now),
    }));
    return json({ ok: true, superadmins });
  }

  // POST /api/super/superadmins
  if (path === '/api/super/superadmins' && method === 'POST') {
    const body = await readJson(request);
    const username = validateUsername(body.username);
    const password = String(body.password || '');
    const fullName = cleanText(body.fullName, 80);

    if (!username || !fullName || password.length < 8 || password.length > MAX_PASSWORD_LENGTH) {
      return badRequest('Nombre completo, usuario válido y contraseña (8–128 caracteres) requeridos.');
    }
    if (await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first()) {
      return conflict('Ese usuario ya existe.');
    }

    const id = makeId('usr');
    const now = Date.now();
    const hashed = await hashPassword(password);
    try {
      await env.DB.prepare(
        `INSERT INTO users (id, company_id, username, password_hash, full_name, role, status, password_updated_at, created_by, created_at)
         VALUES (?, NULL, ?, ?, ?, 'superadmin', 'active', ?, ?, ?)`
      )
        .bind(id, username, hashed, fullName, now, session.user_id, now)
        .run();
    } catch (err) {
      if (String(err?.message || '').includes('UNIQUE')) return conflict('Ese usuario ya existe.');
      if (!String(err?.message || '').includes('no such column')) throw err;
      await env.DB.prepare(
        `INSERT INTO users (id, company_id, username, password_hash, full_name, role, status, created_by, created_at)
         VALUES (?, NULL, ?, ?, ?, 'superadmin', 'active', ?, ?)`
      )
        .bind(id, username, hashed, fullName, session.user_id, now)
        .run();
    }
    await logAudit(env, null, session.user_id, 'CREAR_SUPERADMIN', `Nuevo superadmin ${username}`);
    return json({ ok: true, id }, 201);
  }

  // PATCH /api/super/superadmins/:id
  const supMatch = path.match(/^\/api\/super\/superadmins\/([^/]+)$/);
  if (supMatch && method === 'PATCH') {
    const targetId = decodePathParam(supMatch[1]);
    const target = await env.DB.prepare(`SELECT * FROM users WHERE id = ? AND role = 'superadmin'`).bind(targetId).first();
    if (!target) return notFound('Superadmin no encontrado.');

    const body = await readJson(request);
    const sets = [];
    const binds = [];
    const actions = [];
    const now = Date.now();
    let revokeAllSessions = false;
    let revokeOtherSessions = false;

    if (body.fullName !== undefined) {
      const fn = cleanText(body.fullName, 80);
      if (!fn) return badRequest('El nombre no puede quedar vacío.');
      if (fn !== target.full_name) {
        sets.push('full_name = ?');
        binds.push(fn);
        actions.push(`nombre=${fn}`);
      }
    }

    if (body.username !== undefined) {
      const nextUser = validateUsername(body.username);
      if (!nextUser) return badRequest('Usuario inválido.');
      if (nextUser !== target.username) {
        const dup = await env.DB.prepare('SELECT id FROM users WHERE username = ? AND id != ?')
          .bind(nextUser, targetId)
          .first();
        if (dup) return conflict('Ese nombre de usuario ya está en uso.');
        sets.push('username = ?');
        binds.push(nextUser);
        if (targetId !== session.user_id) revokeAllSessions = true;
        else revokeOtherSessions = true;
        actions.push(`usuario=${target.username}->${nextUser}`);
      }
    }

    if (body.newPassword !== undefined && String(body.newPassword).length > 0) {
      const np = String(body.newPassword);
      if (np.length < 8 || np.length > MAX_PASSWORD_LENGTH) {
        return badRequest('La clave de Superadmin debe tener entre 8 y 128 caracteres.');
      }
      sets.push('password_hash = ?', 'password_updated_at = ?');
      binds.push(await hashPassword(np), now);
      if (targetId !== session.user_id) revokeAllSessions = true;
      else revokeOtherSessions = true;
      actions.push('clave actualizada');
    }

    if (body.status !== undefined) {
      if (body.status !== 'active' && body.status !== 'disabled') {
        return badRequest('Estado inválido (active o disabled).');
      }
      if (targetId === session.user_id && body.status === 'disabled') {
        return badRequest('No puedes desactivar tu propia cuenta de Superadmin.');
      }
      if (body.status !== target.status) {
        sets.push('status = ?');
        binds.push(body.status);
        if (body.status === 'disabled') revokeAllSessions = true;
        actions.push(`estado=${body.status}`);
      }
    }

    if (body.resetPin === true) {
      sets.push('pin_hash = NULL', 'pin_attempts = 0', 'pin_locked_until = NULL', 'pin_updated_at = NULL');
      actions.push('PIN reseteado');
    }

    if (!sets.length) return badRequest('Nada que actualizar.');
    const stmts = [
      env.DB.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ? AND role = 'superadmin'`).bind(...binds, targetId),
    ];
    if (revokeAllSessions) {
      stmts.push(env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(targetId));
    } else if (revokeOtherSessions) {
      stmts.push(
        env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').bind(targetId, session.token_hash)
      );
    }

    try {
      await env.DB.batch(stmts);
    } catch (err) {
      if (String(err?.message || '').includes('UNIQUE')) return conflict('Ese nombre de usuario ya está en uso.');
      throw err;
    }

    await logAudit(
      env,
      null,
      session.user_id,
      'EDITAR_SUPERADMIN',
      `${target.full_name || target.username} (${target.username}): ${actions.join(', ')}`
    );
    return json({ ok: true });
  }

  return notFound('Ruta superadmin no encontrada');
}
