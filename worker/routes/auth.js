/**
 * Auth routes: bootstrap superadmin, login, logout, current session,
 * and 4-digit PBKDF2 PIN management + verification with lockout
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
import { createSession, logAudit, computePinStatus } from '../lib/db.js';

const MAX_PIN_ATTEMPTS = 5;
const PIN_LOCK_DURATION_MS = 15 * 60 * 1000; // 15 minutes

function formatUserPayload(u, companyNameFallback = 'Plataforma Global') {
  const now = Date.now();
  const pinStatus = computePinStatus(u, now);
  return {
    id: u.user_id || u.id,
    username: u.username,
    fullName: u.full_name,
    phone: u.phone || '',
    role: u.role,
    companyId: u.company_id || null,
    companyName: u.company_name || companyNameFallback,
    companyCity: u.company_city || 'Lima',
    companyCityLat: u.company_city_lat !== undefined && u.company_city_lat !== null ? Number(u.company_city_lat) : null,
    companyCityLng: u.company_city_lng !== undefined && u.company_city_lng !== null ? Number(u.company_city_lng) : null,
    maxCollectors: u.max_collectors || null,
    storageLimitMb: u.storage_limit_mb || null,
    hasPin: Boolean(u.pin_hash),
    pinStatus,
    pinLocked: pinStatus === 'locked',
    pinLockedUntil: u.pin_locked_until || null,
    pinUpdatedAt: u.pin_updated_at || null,
    passwordUpdatedAt: u.password_updated_at || u.created_at || null,
  };
}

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
    await logAudit(env, null, id, 'BOOTSTRAP_SUPERADMIN', `Superadmin inicial ${username}`);
    return json({ ok: true, id, username, role: 'superadmin' }, 201);
  }

  // POST /api/auth/login
  if (path === '/api/auth/login' && method === 'POST') {
    const body = await readJson(request);
    const username = String(body.username || '').trim().replace(/^@+/, '').toLowerCase();
    const password = String(body.password || '');
    if (!username || !password) {
      return badRequest('Ingresa usuario y contraseña.');
    }

    let user = null;
    try {
      user = await env.DB.prepare(
        `SELECT u.*, c.name AS company_name, c.status AS company_status,
                c.max_collectors, c.storage_limit_mb,
                c.city AS company_city, c.city_lat AS company_city_lat, c.city_lng AS company_city_lng
         FROM users u
         LEFT JOIN companies c ON c.id = u.company_id
         WHERE u.username = ?`
      ).bind(username).first();
    } catch {
      user = await env.DB.prepare(
        `SELECT u.*, c.name AS company_name, c.status AS company_status,
                c.max_collectors, c.storage_limit_mb
         FROM users u
         LEFT JOIN companies c ON c.id = u.company_id
         WHERE u.username = ?`
      ).bind(username).first();
    }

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

    // Successful full password login also clears any temporary PIN lockout
    if (user.pin_attempts > 0 || user.pin_locked_until) {
      await env.DB.prepare('UPDATE users SET pin_attempts = 0, pin_locked_until = NULL WHERE id = ?')
        .bind(user.id)
        .run();
      user.pin_attempts = 0;
      user.pin_locked_until = null;
    }

    const { rawToken, expiresAt } = await createSession(env, user);
    const cookie = buildSessionCookie(request, rawToken, Math.floor(SESSION_TTL_MS / 1000));
    await logAudit(env, user.company_id, user.id, 'LOGIN', `Inicio de sesión (${user.role})`);

    return json(
      {
        ok: true,
        token: rawToken,
        expiresAt,
        user: formatUserPayload(user),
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

export async function handleProtectedAuthRoutes(path, method, request, env, session) {
  // GET /api/auth/me
  if (path === '/api/auth/me' && method === 'GET') {
    return json({
      ok: true,
      user: formatUserPayload(session),
    });
  }

  // POST /api/auth/pin/set — Create or change 4-to-6 digit PIN (stored ONLY as PBKDF2 hash)
  if (path === '/api/auth/pin/set' && method === 'POST') {
    const body = await readJson(request);
    const pin = String(body.pin || '').trim();
    if (!/^\d{4,6}$/.test(pin)) {
      return badRequest('El PIN debe tener entre 4 y 6 dígitos numéricos.');
    }

    // If user already has a PIN, require currentPin OR account password to change it
    if (session.pin_hash) {
      const currentPin = String(body.currentPin || '').trim();
      const password = String(body.password || '');
      const okPin = currentPin && /^\d{4,6}$/.test(currentPin) && (await verifyPassword(currentPin, session.pin_hash));
      const okPass = password && (await verifyPassword(password, session.password_hash));
      if (!okPin && !okPass) {
        return unauthorized('Confirma tu PIN actual o tu contraseña para cambiar el PIN.');
      }
    }

    const now = Date.now();
    const hashedPin = await hashPassword(pin);
    await env.DB.prepare(
      `UPDATE users SET pin_hash = ?, pin_attempts = 0, pin_locked_until = NULL, pin_updated_at = ? WHERE id = ?`
    )
      .bind(hashedPin, now, session.user_id)
      .run();
    await logAudit(env, session.company_id, session.user_id, 'CONFIGURAR_PIN', `PIN de ${pin.length} dígitos configurado/actualizado`);
    return json({ ok: true, hasPin: true, pinStatus: 'active', pinLength: pin.length, pinUpdatedAt: now });
  }

  // POST /api/auth/pin/disable or DELETE /api/auth/pin
  if ((path === '/api/auth/pin/disable' && method === 'POST') || (path === '/api/auth/pin' && method === 'DELETE')) {
    const body = await readJson(request);
    if (session.pin_hash) {
      const currentPin = String(body.currentPin || '').trim();
      const password = String(body.password || '');
      const okPin = currentPin && /^\d{4,6}$/.test(currentPin) && (await verifyPassword(currentPin, session.pin_hash));
      const okPass = password && (await verifyPassword(password, session.password_hash));
      if (!okPin && !okPass) {
        return unauthorized('Confirma tu PIN actual o tu contraseña para desactivar el PIN.');
      }
    }

    await env.DB.prepare(
      `UPDATE users SET pin_hash = NULL, pin_attempts = 0, pin_locked_until = NULL, pin_updated_at = NULL WHERE id = ?`
    )
      .bind(session.user_id)
      .run();
    await logAudit(env, session.company_id, session.user_id, 'DESACTIVAR_PIN', 'PIN desactivado por el usuario');
    return json({ ok: true, hasPin: false, pinStatus: 'none' });
  }

  // POST /api/auth/pin/verify — Unlock active session via 4-to-6 digit PIN (with 5-attempt lockout)
  if (path === '/api/auth/pin/verify' && method === 'POST') {
    if (!session.pin_hash) {
      return badRequest('No tienes un PIN configurado.');
    }
    const now = Date.now();
    if (session.pin_locked_until && Number(session.pin_locked_until) > now) {
      const waitSec = Math.ceil((Number(session.pin_locked_until) - now) / 1000);
      return json(
        {
          ok: false,
          error: `PIN bloqueado temporalmente. Intenta en ${Math.ceil(waitSec / 60)} min o inicia sesión con tu contraseña.`,
          locked: true,
          lockedUntil: Number(session.pin_locked_until),
          attemptsRemaining: 0,
        },
        423
      );
    }

    const body = await readJson(request);
    const pin = String(body.pin || '').trim();
    if (!/^\d{4,6}$/.test(pin)) {
      return badRequest('Ingresa un PIN válido de 4 a 6 dígitos.');
    }

    const valid = await verifyPassword(pin, session.pin_hash);
    if (!valid) {
      const nextAttempts = Number(session.pin_attempts || 0) + 1;
      if (nextAttempts >= MAX_PIN_ATTEMPTS) {
        const lockedUntil = now + PIN_LOCK_DURATION_MS;
        await env.DB.prepare('UPDATE users SET pin_attempts = ?, pin_locked_until = ? WHERE id = ?')
          .bind(nextAttempts, lockedUntil, session.user_id)
          .run();
        await logAudit(env, session.company_id, session.user_id, 'PIN_BLOQUEADO', `Bloqueado tras ${MAX_PIN_ATTEMPTS} intentos fallidos`);
        return json(
          {
            ok: false,
            error: 'PIN bloqueado por demasiados intentos fallidos. Usa tu contraseña o pide al admin resetear tu PIN.',
            locked: true,
            lockedUntil,
            attemptsRemaining: 0,
          },
          423
        );
      }

      await env.DB.prepare('UPDATE users SET pin_attempts = ? WHERE id = ?')
        .bind(nextAttempts, session.user_id)
        .run();
      const remaining = MAX_PIN_ATTEMPTS - nextAttempts;
      return json(
        {
          ok: false,
          error: `PIN incorrecto. Te quedan ${remaining} intento(s).`,
          locked: false,
          attemptsRemaining: remaining,
        },
        401
      );
    }

    // Valid PIN — reset attempts
    await env.DB.prepare('UPDATE users SET pin_attempts = 0, pin_locked_until = NULL WHERE id = ?')
      .bind(session.user_id)
      .run();

    return json({ ok: true, unlocked: true });
  }

  return null;
}
