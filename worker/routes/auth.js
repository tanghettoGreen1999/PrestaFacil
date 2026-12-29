/**
 * Auth routes: bootstrap superadmin, login (with brute-force lockout & constant-time checks),
 * logout, current session, and atomic 4-to-6 digit PBKDF2 PIN management + verification.
 */

import {
  hashPassword,
  verifyPassword,
  timingSafeEqualStr,
  makeId,
  sha256Hex,
  extractToken,
  buildSessionCookie,
  SESSION_TTL_MS,
  MAX_PASSWORD_LENGTH,
  DUMMY_PBKDF2_HASH,
} from '../lib/crypto.js';
import {
  json,
  badRequest,
  unauthorized,
  forbidden,
  conflict,
  tooManyRequests,
  readJson,
  cleanText,
  validateUsername,
} from '../lib/http.js';
import { createSession, getUserSecrets, logAudit, computePinStatus } from '../lib/db.js';

const MAX_PIN_ATTEMPTS = 5;
const PIN_LOCK_DURATION_MS = 15 * 60 * 1000; // 15 minutes
const MAX_LOGIN_ATTEMPTS = 7;
const LOGIN_LOCK_DURATION_MS = 15 * 60 * 1000; // 15 minutes

function formatUserPayload(u, companyNameFallback = 'Plataforma Global') {
  const now = Date.now();
  const hasPin = Boolean(u.has_pin || u.pin_hash);
  const pinStatus = computePinStatus({ ...u, has_pin: hasPin }, now);
  return {
    id: u.user_id || u.id,
    username: u.username,
    fullName: u.full_name,
    phone: u.phone || '',
    role: u.role,
    companyId: u.company_id || null,
    companyName: u.company_name || companyNameFallback,
    companyCity: u.company_city || 'Lima',
    companyCityLat:
      u.company_city_lat !== undefined && u.company_city_lat !== null ? Number(u.company_city_lat) : null,
    companyCityLng:
      u.company_city_lng !== undefined && u.company_city_lng !== null ? Number(u.company_city_lng) : null,
    maxCollectors: u.max_collectors || null,
    storageLimitMb: u.storage_limit_mb || null,
    hasPin,
    pinStatus,
    pinLocked: pinStatus === 'locked',
    pinLockedUntil: u.pin_locked_until || null,
    pinUpdatedAt: u.pin_updated_at || null,
    passwordUpdatedAt: u.password_updated_at || u.created_at || null,
  };
}

/**
 * Atomic PIN verifier shared across /pin/verify, /pin/set, and /pin/disable.
 * Prevents race conditions, enforces lockout consistently, and resets attempts after lockout expires.
 */
async function verifyPinAtomic(env, userId, companyId, secrets, candidatePin) {
  const now = Date.now();
  if (!secrets?.pin_hash) {
    return { ok: false, status: 400, payload: { ok: false, error: 'No tienes un PIN configurado.' } };
  }
  if (secrets.pin_locked_until && Number(secrets.pin_locked_until) > now) {
    const waitMin = Math.max(1, Math.ceil((Number(secrets.pin_locked_until) - now) / 60000));
    return {
      ok: false,
      status: 423,
      payload: {
        ok: false,
        error: `PIN bloqueado temporalmente. Intenta en ${waitMin} min o usa tu contraseña.`,
        locked: true,
        lockedUntil: Number(secrets.pin_locked_until),
        attemptsRemaining: 0,
      },
    };
  }
  if (!/^\d{4,6}$/.test(candidatePin)) {
    return { ok: false, status: 400, payload: { ok: false, error: 'Ingresa un PIN válido de 4 a 6 dígitos.' } };
  }

  const valid = await verifyPassword(candidatePin, secrets.pin_hash);
  if (!valid) {
    const lockedUntilCandidate = now + PIN_LOCK_DURATION_MS;
    const updated = await env.DB.prepare(
      `UPDATE users
       SET pin_attempts = CASE
             WHEN pin_locked_until IS NOT NULL AND pin_locked_until <= ? THEN 1
             ELSE COALESCE(pin_attempts, 0) + 1
           END,
           pin_locked_until = CASE
             WHEN (CASE WHEN pin_locked_until IS NOT NULL AND pin_locked_until <= ? THEN 1 ELSE COALESCE(pin_attempts, 0) + 1 END) >= ?
             THEN ?
             ELSE NULL
           END
       WHERE id = ? AND (pin_locked_until IS NULL OR pin_locked_until <= ?)
       RETURNING pin_attempts, pin_locked_until`
    )
      .bind(now, now, MAX_PIN_ATTEMPTS, lockedUntilCandidate, userId, now)
      .first();

    const attempts = Number(updated?.pin_attempts ?? MAX_PIN_ATTEMPTS);
    const lockedUntil = updated?.pin_locked_until ? Number(updated.pin_locked_until) : null;
    if (lockedUntil && lockedUntil > now) {
      await logAudit(env, companyId, userId, 'PIN_BLOQUEADO', `PIN bloqueado tras ${MAX_PIN_ATTEMPTS} intentos fallidos`);
      return {
        ok: false,
        status: 423,
        payload: {
          ok: false,
          error: 'PIN bloqueado por demasiados intentos fallidos. Usa tu contraseña o pide al admin resetear tu PIN.',
          locked: true,
          lockedUntil,
          attemptsRemaining: 0,
        },
      };
    }
    const remaining = Math.max(0, MAX_PIN_ATTEMPTS - attempts);
    return {
      ok: false,
      status: 403,
      payload: {
        ok: false,
        error: `PIN incorrecto. Te quedan ${remaining} intento(s).`,
        locked: false,
        attemptsRemaining: remaining,
      },
    };
  }

  await env.DB.prepare('UPDATE users SET pin_attempts = 0, pin_locked_until = NULL WHERE id = ?')
    .bind(userId)
    .run();
  return { ok: true };
}

export async function handlePublicAuthRoutes(path, method, request, env) {
  // POST /api/auth/bootstrap — Initial superadmin creation protected by BOOTSTRAP_SECRET
  if (path === '/api/auth/bootstrap' && method === 'POST') {
    const body = await readJson(request);
    if (!env.BOOTSTRAP_SECRET || !(await timingSafeEqualStr(body.secret || '', env.BOOTSTRAP_SECRET))) {
      return forbidden('BOOTSTRAP_SECRET inválido');
    }
    const username = validateUsername(body.username);
    const password = String(body.password || '');
    const fullName = cleanText(body.fullName || 'Super Administrador', 80);
    if (!username || password.length < 8 || password.length > MAX_PASSWORD_LENGTH) {
      return badRequest(`Usuario válido (3-32 caracteres) y contraseña entre 8 y ${MAX_PASSWORD_LENGTH} caracteres.`);
    }
    const id = makeId('usr');
    const now = Date.now();
    const hashed = await hashPassword(password);

    // Atomic single-superadmin guard
    let res;
    try {
      res = await env.DB.prepare(
        `INSERT INTO users (id, company_id, username, password_hash, full_name, role, status, password_updated_at, created_by, created_at)
         SELECT ?, NULL, ?, ?, ?, 'superadmin', 'active', ?, 'system', ?
         WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'superadmin')`
      )
        .bind(id, username, hashed, fullName, now, now)
        .run();
    } catch (err) {
      if (!String(err?.message || '').includes('no such column')) {
        if (String(err?.message || '').includes('UNIQUE')) {
          return conflict('Ese nombre de usuario ya existe.');
        }
        throw err;
      }
      res = await env.DB.prepare(
        `INSERT INTO users (id, company_id, username, password_hash, full_name, role, status, created_by, created_at)
         SELECT ?, NULL, ?, ?, ?, 'superadmin', 'active', 'system', ?
         WHERE NOT EXISTS (SELECT 1 FROM users WHERE role = 'superadmin')`
      )
        .bind(id, username, hashed, fullName, now)
        .run();
    }

    if (!res?.meta?.changes) {
      return badRequest('Ya existe un superadmin configurado.');
    }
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
    if (password.length > MAX_PASSWORD_LENGTH) {
      return unauthorized('Usuario o contraseña incorrectos.');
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
      )
        .bind(username)
        .first();
    } catch (err) {
      if (!String(err?.message || '').includes('no such column')) throw err;
      user = await env.DB.prepare(
        `SELECT u.*, c.name AS company_name, c.status AS company_status,
                c.max_collectors, c.storage_limit_mb
         FROM users u
         LEFT JOIN companies c ON c.id = u.company_id
         WHERE u.username = ?`
      )
        .bind(username)
        .first();
    }

    const now = Date.now();
    // Server-side brute-force lockout check (when migrated)
    if (user?.login_locked_until && Number(user.login_locked_until) > now) {
      const waitSec = Math.max(1, Math.ceil((Number(user.login_locked_until) - now) / 1000));
      return tooManyRequests(
        `Demasiados intentos fallidos. Espera ${Math.ceil(waitSec / 60)} min antes de reintentar.`,
        waitSec
      );
    }

    // Constant-time equalization: ALWAYS run PBKDF2 before checking user/company status
    const targetHash = user?.password_hash || DUMMY_PBKDF2_HASH;
    const passwordMatches = await verifyPassword(password, targetHash);

    if (!user || user.status !== 'active' || !passwordMatches) {
      if (user?.id) {
        try {
          const lockUntil = now + LOGIN_LOCK_DURATION_MS;
          await env.DB.prepare(
            `UPDATE users
             SET login_attempts = CASE
                   WHEN login_locked_until IS NOT NULL AND login_locked_until <= ? THEN 1
                   ELSE COALESCE(login_attempts, 0) + 1
                 END,
                 login_locked_until = CASE
                   WHEN (CASE WHEN login_locked_until IS NOT NULL AND login_locked_until <= ? THEN 1 ELSE COALESCE(login_attempts, 0) + 1 END) >= ?
                   THEN ?
                   ELSE NULL
                 END
             WHERE id = ?`
          )
            .bind(now, now, MAX_LOGIN_ATTEMPTS, lockUntil, user.id)
            .run();
        } catch {
          // Pre-migration DB without login_attempts columns
        }
      }
      return unauthorized('Usuario o contraseña incorrectos.');
    }

    // Only disclose suspended status AFTER password verification succeeds
    if (user.role !== 'superadmin' && user.company_status !== 'active') {
      return forbidden('Tu empresa se encuentra suspendida. Contacta a soporte.');
    }

    // Clear login failures and temporary PIN lock on successful full password login
    try {
      await env.DB.prepare(
        'UPDATE users SET pin_attempts = 0, pin_locked_until = NULL, login_attempts = 0, login_locked_until = NULL WHERE id = ?'
      )
        .bind(user.id)
        .run();
    } catch {
      if (user.pin_attempts > 0 || user.pin_locked_until) {
        await env.DB.prepare('UPDATE users SET pin_attempts = 0, pin_locked_until = NULL WHERE id = ?')
          .bind(user.id)
          .run();
      }
    }
    user.pin_attempts = 0;
    user.pin_locked_until = null;

    const { rawToken, expiresAt } = await createSession(env, user);
    const cookie = buildSessionCookie(request, rawToken, Math.floor(SESSION_TTL_MS / 1000));
    await logAudit(env, user.company_id, user.id, 'LOGIN', `Inicio de sesión (${user.role})`);

    // On Web/PWA rely exclusively on HttpOnly cookie; only include bearer token for native Capacitor apps
    const isNativeClient = String(request.headers.get('X-Client-Platform') || '').toLowerCase() === 'capacitor';
    const payload = {
      ok: true,
      expiresAt,
      user: formatUserPayload(user),
      ...(isNativeClient ? { token: rawToken } : {}),
    };

    return json(payload, 200, { 'Set-Cookie': cookie });
  }

  // POST /api/auth/logout
  if (path === '/api/auth/logout' && method === 'POST') {
    const token = extractToken(request);
    if (token) {
      const tokenHash = await sha256Hex(token);
      const sess = await env.DB.prepare('SELECT user_id, company_id FROM sessions WHERE token_hash = ?')
        .bind(tokenHash)
        .first();
      await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
      if (sess?.user_id) {
        await logAudit(env, sess.company_id, sess.user_id, 'LOGOUT', 'Cierre de sesión');
      }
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

    const secrets = await getUserSecrets(env, session.user_id);
    if (!secrets) return unauthorized();

    if (secrets.pin_hash) {
      const currentPin = String(body.currentPin || '').trim();
      const password = String(body.password || '');
      if (password) {
        if (password.length > MAX_PASSWORD_LENGTH || !(await verifyPassword(password, secrets.password_hash))) {
          return forbidden('Contraseña incorrecta para cambiar el PIN.');
        }
      } else if (currentPin) {
        const pinCheck = await verifyPinAtomic(env, session.user_id, session.company_id, secrets, currentPin);
        if (!pinCheck.ok) return json(pinCheck.payload, pinCheck.status);
      } else {
        return forbidden('Confirma tu PIN actual o tu contraseña para cambiar el PIN.');
      }
    }

    const now = Date.now();
    const hashedPin = await hashPassword(pin);
    await env.DB.prepare(
      `UPDATE users SET pin_hash = ?, pin_attempts = 0, pin_locked_until = NULL, pin_updated_at = ? WHERE id = ?`
    )
      .bind(hashedPin, now, session.user_id)
      .run();
    await logAudit(env, session.company_id, session.user_id, 'CONFIGURAR_PIN', 'PIN configurado/actualizado');
    return json({ ok: true, hasPin: true, pinStatus: 'active', pinUpdatedAt: now });
  }

  // POST /api/auth/pin/disable or DELETE /api/auth/pin
  if ((path === '/api/auth/pin/disable' && method === 'POST') || (path === '/api/auth/pin' && method === 'DELETE')) {
    const body = await readJson(request);
    const secrets = await getUserSecrets(env, session.user_id);
    if (!secrets) return unauthorized();

    if (secrets.pin_hash) {
      const currentPin = String(body.currentPin || '').trim();
      const password = String(body.password || '');
      if (password) {
        if (password.length > MAX_PASSWORD_LENGTH || !(await verifyPassword(password, secrets.password_hash))) {
          return forbidden('Contraseña incorrecta para desactivar el PIN.');
        }
      } else if (currentPin) {
        const pinCheck = await verifyPinAtomic(env, session.user_id, session.company_id, secrets, currentPin);
        if (!pinCheck.ok) return json(pinCheck.payload, pinCheck.status);
      } else {
        return forbidden('Confirma tu PIN actual o tu contraseña para desactivar el PIN.');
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

  // POST /api/auth/pin/verify — Unlock active session via 4-to-6 digit PIN (atomic 5-attempt lockout)
  if (path === '/api/auth/pin/verify' && method === 'POST') {
    const body = await readJson(request);
    const pin = String(body.pin || '').trim();
    const secrets = await getUserSecrets(env, session.user_id);
    if (!secrets) return unauthorized();

    const pinCheck = await verifyPinAtomic(env, session.user_id, session.company_id, secrets, pin);
    if (!pinCheck.ok) return json(pinCheck.payload, pinCheck.status);

    return json({ ok: true, unlocked: true });
  }

  return null;
}
