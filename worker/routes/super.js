/**
 * Superadmin routes: Multi-tenant companies CRUD, instant suspension, limits, admins & SaaS health
 */

import { hashPassword, makeId } from '../lib/crypto.js';
import {
  json,
  badRequest,
  forbidden,
  notFound,
  readJson,
  cleanText,
  validateUsername,
} from '../lib/http.js';
import { logAudit, getPeruDateStr, computePinStatus } from '../lib/db.js';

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
          (SELECT COUNT(*) FROM clients) AS total_clients,
          (SELECT COUNT(*) FROM loans WHERE status = 'activo') AS active_loans,
          (SELECT COALESCE(SUM(total - paid_amount), 0) FROM loans WHERE status = 'activo') AS global_street_balance,
          (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE paid_date = ?) AS global_collected_today,
          (SELECT COUNT(*) FROM payments WHERE paid_date = ?) AS global_payments_today,
          (SELECT COALESCE(SUM(size_bytes), 0) FROM media_files) AS total_storage_bytes,
          (SELECT COUNT(*) FROM media_files) AS total_media_files,
          (SELECT COUNT(*) FROM sessions WHERE expires_at > ?) AS active_sessions`
      ).bind(today, today, now).first(),
      env.DB.prepare(
        `SELECT a.*, u.username, u.full_name, u.role AS actor_role, c.name AS company_name
         FROM audit_logs a
         LEFT JOIN users u ON u.id = a.user_id
         LEFT JOIN companies c ON c.id = a.company_id
         WHERE (u.role = 'superadmin' OR a.company_id IS NULL)
           AND UPPER(COALESCE(a.action, '')) NOT IN ('LOGIN', 'CUADRE_CAJA', 'CIERRE_CAJA')
         ORDER BY a.created_at DESC LIMIT 60`
      ).all(),
      env.DB.prepare(
        `SELECT c.id, c.name, c.status, c.max_collectors, c.storage_limit_mb,
                (SELECT COUNT(*) FROM users u WHERE u.company_id = c.id AND u.role = 'collector' AND u.status = 'active') AS collector_count,
                (SELECT COALESCE(SUM(m.size_bytes), 0) FROM media_files m WHERE m.company_id = c.id) AS storage_bytes
         FROM companies c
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

  // GET /api/super/activity — Strictly Superadmin-only platform activity timeline (excludes login & cash closure)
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
         WHERE a.company_id = ? AND (u.role = 'superadmin' OR a.user_id IS NULL)
           AND UPPER(COALESCE(a.action, '')) NOT IN ('LOGIN', 'CUADRE_CAJA', 'CIERRE_CAJA')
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
           AND UPPER(COALESCE(a.action, '')) NOT IN ('LOGIN', 'CUADRE_CAJA', 'CIERRE_CAJA')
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

  // GET /api/super/companies
  if (path === '/api/super/companies' && method === 'GET') {
    const now = Date.now();
    const rows = await env.DB.prepare(
      `SELECT c.*,
        (SELECT COUNT(*) FROM users u WHERE u.company_id = c.id AND u.role = 'admin' AND u.status = 'active') AS admin_count,
        (SELECT COUNT(*) FROM users u WHERE u.company_id = c.id AND u.role = 'collector' AND u.status = 'active') AS collector_count,
        (SELECT COUNT(*) FROM clients cl WHERE cl.company_id = c.id) AS client_count,
        (SELECT COUNT(*) FROM loans l WHERE l.company_id = c.id AND l.status = 'activo') AS active_loans,
        (SELECT COALESCE(SUM(l.total - l.paid_amount), 0) FROM loans l WHERE l.company_id = c.id AND l.status = 'activo') AS street_balance,
        (SELECT COALESCE(SUM(m.size_bytes), 0) FROM media_files m WHERE m.company_id = c.id) AS storage_bytes,
        (SELECT COUNT(*) FROM sessions s WHERE s.company_id = c.id AND s.expires_at > ?) AS active_sessions
       FROM companies c
       ORDER BY c.created_at DESC`
    ).bind(now).all();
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
    const cityLat = Number.isFinite(Number(body.cityLat)) ? Number(body.cityLat) : null;
    const cityLng = Number.isFinite(Number(body.cityLng)) ? Number(body.cityLng) : null;

    if (!name || !adminUsername || adminPassword.length < 6) {
      return badRequest('Nombre de empresa, usuario admin válido (3-32 chars) y clave (mín. 6) requeridos.');
    }
    const existing = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(adminUsername).first();
    if (existing) return badRequest('Ese nombre de usuario ya está en uso.');

    const companyId = makeId('cmp');
    const adminId = makeId('usr');
    const now = Date.now();
    const hashed = await hashPassword(adminPassword);
    try {
      await env.DB.batch([
        env.DB.prepare(
          `INSERT INTO companies (id, name, status, max_collectors, storage_limit_mb, city, city_lat, city_lng, created_at)
           VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?)`
        ).bind(companyId, name, maxCollectors, storageLimitMb, city, cityLat, cityLng, now),
        env.DB.prepare(
          `INSERT INTO users (id, company_id, username, password_hash, full_name, phone, role, status, password_updated_at, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 'admin', 'active', ?, ?, ?)`
        ).bind(adminId, companyId, adminUsername, hashed, adminFullName, adminPhone || null, now, session.user_id, now),
      ]);
    } catch {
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
    await logAudit(env, companyId, session.user_id, 'CREAR_EMPRESA', `Empresa "${name}" (${city}) con admin ${adminUsername} (lím. ${maxCollectors} cob., ${storageLimitMb} MB R2)`);
    return json({ ok: true, companyId, adminId }, 201);
  }

  // PATCH /api/super/companies/:id — Update name, city, limits, or suspend/activate (revoking sessions)
  const cmpMatch = path.match(/^\/api\/super\/companies\/([^/]+)$/);
  if (cmpMatch && method === 'PATCH') {
    const companyId = cmpMatch[1];
    const company = await env.DB.prepare('SELECT * FROM companies WHERE id = ?').bind(companyId).first();
    if (!company) return notFound('Empresa no encontrada.');

    const body = await readJson(request);
    const nextName = body.name !== undefined ? cleanText(body.name, 80) : company.name;
    const nextStatus =
      body.status !== undefined
        ? body.status === 'suspended'
          ? 'suspended'
          : 'active'
        : company.status;
    const nextMaxCol =
      body.maxCollectors !== undefined
        ? Math.min(500, Math.max(1, parseInt(body.maxCollectors, 10) || company.max_collectors))
        : company.max_collectors;
    const nextStorageMb =
      body.storageLimitMb !== undefined
        ? Math.min(100000, Math.max(50, parseInt(body.storageLimitMb, 10) || company.storage_limit_mb))
        : company.storage_limit_mb;
    const nextCity = body.city !== undefined ? (cleanText(body.city, 60) || 'Lima') : (company.city || 'Lima');
    const nextCityLat = body.cityLat !== undefined ? (Number.isFinite(Number(body.cityLat)) ? Number(body.cityLat) : null) : (company.city_lat ?? null);
    const nextCityLng = body.cityLng !== undefined ? (Number.isFinite(Number(body.cityLng)) ? Number(body.cityLng) : null) : (company.city_lng ?? null);

    if (!nextName) return badRequest('El nombre de la empresa no puede quedar vacío.');

    const extraStmts = nextStatus === 'suspended' ? [env.DB.prepare('DELETE FROM sessions WHERE company_id = ?').bind(companyId)] : [];
    try {
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE companies SET name = ?, status = ?, max_collectors = ?, storage_limit_mb = ?, city = ?, city_lat = ?, city_lng = ? WHERE id = ?`
        ).bind(nextName, nextStatus, nextMaxCol, nextStorageMb, nextCity, nextCityLat, nextCityLng, companyId),
        ...extraStmts,
      ]);
    } catch {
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

  // DELETE /api/super/companies/:id — Safe deletion only if company has no loans/payments, else returns 400
  if (cmpMatch && method === 'DELETE') {
    const companyId = cmpMatch[1];
    const company = await env.DB.prepare('SELECT * FROM companies WHERE id = ?').bind(companyId).first();
    if (!company) return notFound('Empresa no encontrada.');

    const counts = await env.DB.prepare(
      `SELECT
        (SELECT COUNT(*) FROM loans WHERE company_id = ?) AS loans_cnt,
        (SELECT COUNT(*) FROM payments WHERE company_id = ?) AS pays_cnt`
    ).bind(companyId, companyId).first();

    if ((counts?.loans_cnt || 0) > 0 || (counts?.pays_cnt || 0) > 0) {
      return badRequest('No se puede eliminar una empresa con historial financiero. Suspéndela en su lugar.');
    }

    // Delete any R2 media objects belonging to this empty company
    const mediaRows = await env.DB.prepare('SELECT r2_key FROM media_files WHERE company_id = ?').bind(companyId).all();
    for (const m of mediaRows.results || []) {
      try {
        await env.MEDIA_BUCKET.delete(m.r2_key);
      } catch {}
    }

    await env.DB.batch([
      env.DB.prepare('DELETE FROM sessions WHERE company_id = ?').bind(companyId),
      env.DB.prepare('DELETE FROM collector_locations WHERE company_id = ?').bind(companyId),
      env.DB.prepare('DELETE FROM media_files WHERE company_id = ?').bind(companyId),
      env.DB.prepare('DELETE FROM clients WHERE company_id = ?').bind(companyId),
      env.DB.prepare('DELETE FROM cash_closures WHERE company_id = ?').bind(companyId),
      env.DB.prepare('DELETE FROM expenses WHERE company_id = ?').bind(companyId),
      env.DB.prepare('DELETE FROM users WHERE company_id = ?').bind(companyId),
      env.DB.prepare('DELETE FROM companies WHERE id = ?').bind(companyId),
    ]);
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
                u.password_updated_at, u.pin_hash, u.pin_attempts, u.pin_locked_until, u.pin_updated_at
         FROM users u
         LEFT JOIN companies c ON c.id = u.company_id
         WHERE u.role = 'admin'
         ORDER BY u.created_at DESC`
      ).all();
    } catch {
      rows = await env.DB.prepare(
        `SELECT u.id, u.company_id, c.name AS company_name, c.status AS company_status,
                u.username, u.full_name, u.status, u.created_at,
                u.pin_hash, u.pin_attempts, u.pin_locked_until, u.pin_updated_at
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

  // POST /api/super/admins — Add an admin to an existing company
  if (path === '/api/super/admins' && method === 'POST') {
    const body = await readJson(request);
    const companyId = cleanText(body.companyId, 64);
    const username = validateUsername(body.username);
    const password = String(body.password || '');
    const fullName = cleanText(body.fullName, 80);
    const phone = cleanText(body.phone || '', 24);

    if (!companyId || !username || !fullName || password.length < 6) {
      return badRequest('Empresa, nombre, usuario válido y clave (mín. 6) requeridos.');
    }
    const cmp = await env.DB.prepare('SELECT id, name FROM companies WHERE id = ?').bind(companyId).first();
    if (!cmp) return notFound('Empresa no encontrada.');
    if (await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first()) {
      return badRequest('Ese usuario ya existe.');
    }

    const id = makeId('usr');
    const now = Date.now();
    const hashed = await hashPassword(password);
    try {
      await env.DB.prepare(
        `INSERT INTO users (id, company_id, username, password_hash, full_name, phone, role, status, password_updated_at, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'admin', 'active', ?, ?, ?)`
      ).bind(id, companyId, username, hashed, fullName, phone || null, now, session.user_id, now).run();
    } catch {
      await env.DB.prepare(
        `INSERT INTO users (id, company_id, username, password_hash, full_name, role, status, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, 'admin', 'active', ?, ?)`
      ).bind(id, companyId, username, hashed, fullName, session.user_id, now).run();
    }
    await logAudit(env, companyId, session.user_id, 'CREAR_ADMIN', `Admin ${username} en ${cmp.name}`);
    return json({ ok: true, id }, 201);
  }

  // PATCH /api/super/admins/:id — Full admin editing (fullName, username, phone, companyId, newPassword, status, newPin, resetPin)
  const admMatch = path.match(/^\/api\/super\/admins\/([^/]+)$/);
  if (admMatch && method === 'PATCH') {
    const adminId = admMatch[1];
    const target = await env.DB.prepare(`SELECT * FROM users WHERE id = ? AND role = 'admin'`).bind(adminId).first();
    if (!target) return notFound('Administrador no encontrado.');

    const body = await readJson(request);
    const stmts = [];
    const actions = [];
    const now = Date.now();
    let revokeSessions = false;
    let passwordChanged = false;
    let nextPhone = undefined;

    if (body.newPassword !== undefined && String(body.newPassword).length > 0) {
      const np = String(body.newPassword);
      if (np.length < 6) return badRequest('La clave debe tener al menos 6 caracteres.');
      stmts.push(
        env.DB.prepare(`UPDATE users SET password_hash = ? WHERE id = ? AND role = 'admin'`)
          .bind(await hashPassword(np), adminId)
      );
      revokeSessions = true;
      passwordChanged = true;
      actions.push('clave actualizada');
    }

    if (body.status !== undefined) {
      const nextStatus = body.status === 'disabled' ? 'disabled' : 'active';
      if (nextStatus !== target.status) {
        stmts.push(
          env.DB.prepare(`UPDATE users SET status = ? WHERE id = ? AND role = 'admin'`)
            .bind(nextStatus, adminId)
        );
        if (nextStatus === 'disabled') revokeSessions = true;
        actions.push(`estado=${nextStatus}`);
      }
    }

    if (body.fullName !== undefined) {
      const fn = cleanText(body.fullName, 80);
      if (!fn) return badRequest('El nombre del administrador no puede quedar vacío.');
      if (fn !== target.full_name) {
        stmts.push(env.DB.prepare(`UPDATE users SET full_name = ? WHERE id = ? AND role = 'admin'`).bind(fn, adminId));
        actions.push(`nombre=${fn}`);
      }
    }

    if (body.phone !== undefined) {
      const ph = cleanText(body.phone, 24);
      if (ph !== (target.phone || '')) {
        nextPhone = ph || null;
        actions.push(`tel=${ph || 'ninguno'}`);
      }
    }

    if (body.username !== undefined) {
      const nextUser = validateUsername(body.username);
      if (!nextUser) {
        return badRequest('Usuario inválido (usa 3–32 letras, números, puntos o guiones bajos).');
      }
      if (nextUser !== target.username) {
        const dup = await env.DB.prepare('SELECT id FROM users WHERE username = ? AND id != ?').bind(nextUser, adminId).first();
        if (dup) return badRequest('Ese nombre de usuario ya existe.');
        stmts.push(env.DB.prepare(`UPDATE users SET username = ? WHERE id = ? AND role = 'admin'`).bind(nextUser, adminId));
        revokeSessions = true;
        actions.push(`usuario=${target.username}->${nextUser}`);
      }
    }

    if (body.companyId !== undefined) {
      const nextCmpId = cleanText(body.companyId, 64);
      if (nextCmpId && nextCmpId !== target.company_id) {
        const cmp = await env.DB.prepare('SELECT id, name FROM companies WHERE id = ?').bind(nextCmpId).first();
        if (!cmp) return notFound('Empresa destino no encontrada.');
        stmts.push(env.DB.prepare(`UPDATE users SET company_id = ? WHERE id = ? AND role = 'admin'`).bind(nextCmpId, adminId));
        revokeSessions = true;
        actions.push(`empresa=${cmp.name}`);
      }
    }

    if (body.newPin !== undefined && String(body.newPin).trim().length > 0) {
      const npin = String(body.newPin).trim();
      if (!/^\d{4,6}$/.test(npin)) return badRequest('El PIN debe tener entre 4 y 6 dígitos numéricos.');
      stmts.push(
        env.DB.prepare(
          `UPDATE users SET pin_hash = ?, pin_attempts = 0, pin_locked_until = NULL, pin_updated_at = ?
           WHERE id = ? AND role = 'admin'`
        ).bind(await hashPassword(npin), now, adminId)
      );
      actions.push(`PIN (${npin.length} dígitos) actualizado`);
    } else if (body.resetPin === true) {
      stmts.push(
        env.DB.prepare(
          `UPDATE users SET pin_hash = NULL, pin_attempts = 0, pin_locked_until = NULL, pin_updated_at = NULL
           WHERE id = ? AND role = 'admin'`
        ).bind(adminId)
      );
      actions.push('PIN reseteado');
    }

    if (!stmts.length && nextPhone === undefined) return badRequest('Nada que actualizar.');
    if (revokeSessions) {
      stmts.push(env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(adminId));
    }
    if (stmts.length) await env.DB.batch(stmts);
    if (nextPhone !== undefined) {
      try {
        await env.DB.prepare(`UPDATE users SET phone = ? WHERE id = ?`).bind(nextPhone, adminId).run();
      } catch {}
    }
    if (passwordChanged) {
      try {
        await env.DB.prepare(`UPDATE users SET password_updated_at = ? WHERE id = ?`).bind(now, adminId).run();
      } catch {}
    }
    await logAudit(env, target.company_id, session.user_id, 'EDITAR_ADMIN', `${target.full_name || target.username} (${target.username}): ${actions.join(', ')}`);
    return json({ ok: true });
  }

  // GET /api/super/superadmins — List all superadmin accounts
  if (path === '/api/super/superadmins' && method === 'GET') {
    const now = Date.now();
    const rows = await env.DB.prepare(
      `SELECT id, username, full_name, status, created_at, pin_hash, pin_attempts, pin_locked_until
       FROM users
       WHERE role = 'superadmin'
       ORDER BY created_at ASC`
    ).all();
    const superadmins = (rows.results || []).map((r) => ({
      id: r.id,
      username: r.username,
      full_name: r.full_name,
      status: r.status,
      created_at: r.created_at,
      is_self: r.id === session.user_id,
      pin_status: computePinStatus(r, now),
    }));
    return json({ ok: true, superadmins });
  }

  // POST /api/super/superadmins — Create another superadmin from inside authenticated superadmin panel
  if (path === '/api/super/superadmins' && method === 'POST') {
    const body = await readJson(request);
    const username = validateUsername(body.username);
    const password = String(body.password || '');
    const fullName = cleanText(body.fullName, 80);

    if (!username || !fullName || password.length < 8) {
      return badRequest('Nombre completo, usuario válido y contraseña (mín. 8 caracteres) requeridos.');
    }
    if (await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first()) {
      return badRequest('Ese usuario ya existe.');
    }

    const id = makeId('usr');
    await env.DB.prepare(
      `INSERT INTO users (id, company_id, username, password_hash, full_name, role, status, created_by, created_at)
       VALUES (?, NULL, ?, ?, ?, 'superadmin', 'active', ?, ?)`
    )
      .bind(id, username, await hashPassword(password), fullName, session.user_id, Date.now())
      .run();
    await logAudit(env, null, session.user_id, 'CREAR_SUPERADMIN', `Nuevo superadmin ${username}`);
    return json({ ok: true, id }, 201);
  }

  // PATCH /api/super/superadmins/:id — Edit superadmin (fullName, username, newPassword, status, resetPin)
  const supMatch = path.match(/^\/api\/super\/superadmins\/([^/]+)$/);
  if (supMatch && method === 'PATCH') {
    const targetId = supMatch[1];
    const target = await env.DB.prepare(`SELECT * FROM users WHERE id = ? AND role = 'superadmin'`).bind(targetId).first();
    if (!target) return notFound('Superadmin no encontrado.');

    const body = await readJson(request);
    const stmts = [];
    const actions = [];
    let revokeSessions = false;

    if (body.fullName !== undefined) {
      const fn = cleanText(body.fullName, 80);
      if (!fn) return badRequest('El nombre no puede quedar vacío.');
      if (fn !== target.full_name) {
        stmts.push(env.DB.prepare(`UPDATE users SET full_name = ? WHERE id = ? AND role = 'superadmin'`).bind(fn, targetId));
        actions.push(`nombre=${fn}`);
      }
    }

    if (body.username !== undefined) {
      const nextUser = validateUsername(body.username);
      if (!nextUser) return badRequest('Usuario inválido.');
      if (nextUser !== target.username) {
        const dup = await env.DB.prepare('SELECT id FROM users WHERE username = ? AND id != ?').bind(nextUser, targetId).first();
        if (dup) return badRequest('Ese nombre de usuario ya está en uso.');
        stmts.push(env.DB.prepare(`UPDATE users SET username = ? WHERE id = ? AND role = 'superadmin'`).bind(nextUser, targetId));
        if (targetId !== session.user_id) revokeSessions = true;
        actions.push(`usuario=${target.username}->${nextUser}`);
      }
    }

    if (body.newPassword !== undefined && String(body.newPassword).length > 0) {
      const np = String(body.newPassword);
      if (np.length < 8) return badRequest('La clave de Superadmin debe tener mínimo 8 caracteres.');
      stmts.push(
        env.DB.prepare(`UPDATE users SET password_hash = ? WHERE id = ? AND role = 'superadmin'`).bind(await hashPassword(np), targetId)
      );
      if (targetId !== session.user_id) revokeSessions = true;
      actions.push('clave actualizada');
    }

    if (body.status !== undefined) {
      const nextStatus = body.status === 'disabled' ? 'disabled' : 'active';
      if (targetId === session.user_id && nextStatus === 'disabled') {
        return badRequest('No puedes desactivar tu propia cuenta de Superadmin.');
      }
      if (nextStatus !== target.status) {
        stmts.push(env.DB.prepare(`UPDATE users SET status = ? WHERE id = ? AND role = 'superadmin'`).bind(nextStatus, targetId));
        if (nextStatus === 'disabled') revokeSessions = true;
        actions.push(`estado=${nextStatus}`);
      }
    }

    if (body.resetPin === true) {
      stmts.push(
        env.DB.prepare(
          `UPDATE users SET pin_hash = NULL, pin_attempts = 0, pin_locked_until = NULL, pin_updated_at = NULL
           WHERE id = ? AND role = 'superadmin'`
        ).bind(targetId)
      );
      actions.push('PIN reseteado');
    }

    if (!stmts.length) return badRequest('Nada que actualizar.');
    if (revokeSessions) {
      stmts.push(env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(targetId));
    }
    await env.DB.batch(stmts);
    await logAudit(env, null, session.user_id, 'EDITAR_SUPERADMIN', `${target.full_name || target.username} (${target.username}): ${actions.join(', ')}`);
    return json({ ok: true });
  }

  return notFound('Ruta superadmin no encontrada');
}
