/**
 * Auth routes: bootstrap superadmin, login, logout, current session
 */

import {
  hashPassword,
  verifyPassword,
  makeId,
  sha256Hex,
  extractToken,
  buildSessionCookie,
  SESSION_TTL_MS,
} from '../lib/crypto.js';
import {
  json,
  badRequest,
  unauthorized,
  forbidden,
  readJson,
  cleanText,
  validateUsername,
} from '../lib/http.js';
import { createSession, logAudit } from '../lib/db.js';

export async function handlePublicAuthRoutes(path, method, request, env) {
  // POST /api/auth/bootstrap — Initial superadmin creation protected by BOOTSTRAP_SECRET
  if (path === '/api/auth/bootstrap' && method === 'POST') {
    const body = await readJson(request);
    if (!env.BOOTSTRAP_SECRET || body.secret !== env.BOOTSTRAP_SECRET) {
      return forbidden('BOOTSTRAP_SECRET inválido');
    }
    const exists = await env.DB.prepare(`SELECT id FROM users WHERE role = 'superadmin' LIMIT 1`).first();
    if (exists) {
      return badRequest('Ya existe un superadmin configurado.');
    }
    const username = validateUsername(body.username);
    const password = String(body.password || '');
    const fullName = cleanText(body.fullName || 'Super Administrador', 80);
    if (!username || password.length < 8) {
      return badRequest('Usuario válido (3-32 caracteres) y contraseña mínimo 8 caracteres.');
    }
    const id = makeId('usr');
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO users (id, company_id, username, password_hash, full_name, role, status, created_by, created_at)
       VALUES (?, NULL, ?, ?, ?, 'superadmin', 'active', 'system', ?)`
    ).bind(id, username, await hashPassword(password), fullName, now).run();
    await logAudit(env, null, id, 'BOOTSTRAP_SUPERADMIN', `Superadmin inicial @${username}`);
    return json({ ok: true, id, username, role: 'superadmin' }, 201);
  }

  // POST /api/auth/login
  if (path === '/api/auth/login' && method === 'POST') {
    const body = await readJson(request);
    const username = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!username || !password) {
      return badRequest('Ingresa usuario y contraseña.');
    }

    const user = await env.DB.prepare(
      `SELECT u.*, c.name AS company_name, c.status AS company_status,
              c.max_collectors, c.storage_limit_mb
       FROM users u
       LEFT JOIN companies c ON c.id = u.company_id
       WHERE u.username = ?`
    ).bind(username).first();

    if (!user || user.status !== 'active') {
      return unauthorized('Usuario o contraseña incorrectos.');
    }
    if (user.role !== 'superadmin' && user.company_status !== 'active') {
      return forbidden('Tu empresa se encuentra suspendida. Contacta a soporte.');
    }
    const valid = await verifyPassword(password, user.password_hash);
    if (!valid) {
      return unauthorized('Usuario o contraseña incorrectos.');
    }

    const { rawToken, expiresAt } = await createSession(env, user);
    const cookie = buildSessionCookie(request, rawToken, Math.floor(SESSION_TTL_MS / 1000));
    await logAudit(env, user.company_id, user.id, 'LOGIN', `Inicio de sesión (${user.role})`);

    return json(
      {
        ok: true,
        token: rawToken,
        expiresAt,
        user: {
          id: user.id,
          username: user.username,
          fullName: user.full_name,
          role: user.role,
          companyId: user.company_id,
          companyName: user.company_name || 'Plataforma Global',
          maxCollectors: user.max_collectors || null,
          storageLimitMb: user.storage_limit_mb || null,
        },
      },
      200,
      { 'Set-Cookie': cookie }
    );
  }

  // POST /api/auth/logout
  if (path === '/api/auth/logout' && method === 'POST') {
    const token = extractToken(request);
    if (token) {
      await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?')
        .bind(await sha256Hex(token))
        .run();
    }
    const clearCookie = buildSessionCookie(request, '', 0);
    return json({ ok: true }, 200, { 'Set-Cookie': clearCookie });
  }

  return null;
}

export async function handleProtectedAuthRoutes(path, method, session) {
  if (path === '/api/auth/me' && method === 'GET') {
    return json({
      ok: true,
      user: {
        id: session.user_id,
        username: session.username,
        fullName: session.full_name,
        role: session.role,
        companyId: session.company_id,
        companyName: session.company_name || 'Plataforma Global',
        maxCollectors: session.max_collectors || null,
        storageLimitMb: session.storage_limit_mb || null,
      },
    });
  }
  return null;
}
