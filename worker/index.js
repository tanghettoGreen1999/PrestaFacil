/**
 * PRESTAFÁCIL SAAS — CLOUDFLARE WORKER (AUTH + MULTI-TENANT + D1 + R2)
 * Roles: superadmin | admin | collector
 */

const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 días
const PBKDF2_ITERATIONS = 100000;

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
  });
}

function badRequest(msg) { return json({ ok: false, error: msg }, 400); }
function unauthorized(msg = 'Sesión no válida o expirada') { return json({ ok: false, error: msg }, 401); }
function forbidden(msg = 'No tienes permisos para esta acción') { return json({ ok: false, error: msg }, 403); }

function toHex(buffer) {
  return [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex) {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

function makeId(prefix = 'id') {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return toHex(digest);
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    key,
    256
  );
  return `pbkdf2$${PBKDF2_ITERATIONS}$${toHex(salt)}$${toHex(bits)}`;
}

async function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.startsWith('pbkdf2$')) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 4) return false;
  const iter = parseInt(parts[1], 10);
  const salt = fromHex(parts[2]);
  const expectedHex = parts[3];

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' },
    key,
    256
  );
  const actualHex = toHex(bits);
  if (actualHex.length !== expectedHex.length) return false;
  let diff = 0;
  for (let i = 0; i < actualHex.length; i++) {
    diff |= actualHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
  }
  return diff === 0;
}

function getTokenFromRequest(request) {
  const auth = request.headers.get('Authorization') || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const cookie = request.headers.get('Cookie') || '';
  const match = cookie.match(/pf_session=([^;]+)/);
  return match ? match[1].trim() : null;
}

async function getSession(request, env) {
  const token = getTokenFromRequest(request);
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT s.token_hash, s.user_id, s.company_id, s.role, s.expires_at,
            u.username, u.full_name, u.status AS user_status,
            c.name AS company_name, c.status AS company_status
     FROM sessions s
     JOIN users u ON u.id = s.user_id
     LEFT JOIN companies c ON c.id = s.company_id
     WHERE s.token_hash = ?`
  ).bind(tokenHash).first();

  if (!row) return null;
  if (row.expires_at < Date.now() || row.user_status !== 'active') {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
    return null;
  }
  if (row.role !== 'superadmin' && row.company_status !== 'active') {
    return null;
  }
  return row;
}

async function createSession(env, user) {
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

function getTodayStr() {
  return new Date().toISOString().slice(0, 10);
}

function generate24Schedule(startDateStr) {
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    if (method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': request.headers.get('Origin') || '*',
          'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type,Authorization',
        },
      });
    }

    if (!path.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }

    try {
      // BOOTSTRAP INICIAL SUPERADMIN
      if (path === '/api/auth/bootstrap' && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        if (!env.BOOTSTRAP_SECRET || body.secret !== env.BOOTSTRAP_SECRET) {
          return forbidden('BOOTSTRAP_SECRET inválido o no configurado');
        }
        const existingSuper = await env.DB.prepare(
          `SELECT id FROM users WHERE role = 'superadmin' LIMIT 1`
        ).first();
        if (existingSuper) {
          return badRequest('Ya existe un superadmin configurado.');
        }
        const username = String(body.username || '').trim().toLowerCase();
        const password = String(body.password || '');
        const fullName = String(body.fullName || 'Super Administrador').trim();
        if (!username || password.length < 8) {
          return badRequest('Usuario requerido y contraseña mínimo 8 caracteres.');
        }
        const id = makeId('usr');
        const passwordHash = await hashPassword(password);
        await env.DB.prepare(
          `INSERT INTO users (id, company_id, username, password_hash, full_name, role, status, created_by, created_at)
           VALUES (?, NULL, ?, ?, ?, 'superadmin', 'active', 'system', ?)`
        ).bind(id, username, passwordHash, fullName, Date.now()).run();
        return json({ ok: true, id, username, role: 'superadmin' }, 201);
      }

      // AUTH
      if (path === '/api/auth/login' && method === 'POST') {
        const body = await request.json().catch(() => ({}));
        const username = String(body.username || '').trim().toLowerCase();
        const password = String(body.password || '');
        if (!username || !password) return badRequest('Ingresa usuario y contraseña.');

        const user = await env.DB.prepare(
          `SELECT u.*, c.name AS company_name, c.status AS company_status
           FROM users u
           LEFT JOIN companies c ON c.id = u.company_id
           WHERE u.username = ?`
        ).bind(username).first();

        if (!user || user.status !== 'active') return unauthorized('Usuario o contraseña incorrectos.');
        if (user.role !== 'superadmin' && user.company_status !== 'active') {
          return forbidden('Tu empresa se encuentra suspendida.');
        }
        const valid = await verifyPassword(password, user.password_hash);
        if (!valid) return unauthorized('Usuario o contraseña incorrectos.');

        const { rawToken, expiresAt } = await createSession(env, user);
        const cookie = `pf_session=${rawToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
        return json({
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
          },
        }, 200, { 'Set-Cookie': cookie });
      }

      if (path === '/api/auth/logout' && method === 'POST') {
        const token = getTokenFromRequest(request);
        if (token) {
          const tokenHash = await sha256Hex(token);
          await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(tokenHash).run();
        }
        return json({ ok: true }, 200, { 'Set-Cookie': 'pf_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' });
      }

      const session = await getSession(request, env);
      if (!session) return unauthorized();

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
          },
        });
      }

      // ==================== SUPERADMIN (/api/super/*) ====================
      if (path.startsWith('/api/super/')) {
        if (session.role !== 'superadmin') return forbidden('Solo el superusuario puede acceder.');

        if (path === '/api/super/companies' && method === 'GET') {
          const rows = await env.DB.prepare(
            `SELECT c.*,
              (SELECT COUNT(*) FROM users u WHERE u.company_id = c.id AND u.role = 'admin' AND u.status = 'active') AS admin_count,
              (SELECT COUNT(*) FROM users u WHERE u.company_id = c.id AND u.role = 'collector' AND u.status = 'active') AS collector_count,
              (SELECT COUNT(*) FROM clients cl WHERE cl.company_id = c.id) AS client_count,
              (SELECT COALESCE(SUM(m.size_bytes), 0) FROM media_files m WHERE m.company_id = c.id) AS storage_bytes
             FROM companies c
             ORDER BY c.created_at DESC`
          ).all();
          return json({ ok: true, companies: rows.results || [] });
        }

        if (path === '/api/super/companies' && method === 'POST') {
          const body = await request.json().catch(() => ({}));
          const name = String(body.name || '').trim();
          const adminUsername = String(body.adminUsername || '').trim().toLowerCase();
          const adminPassword = String(body.adminPassword || '');
          const adminFullName = String(body.adminFullName || `Admin ${name}`).trim();
          const maxCollectors = Math.max(1, parseInt(body.maxCollectors || 10, 10));

          if (!name || !adminUsername || adminPassword.length < 6) {
            return badRequest('Nombre de empresa, usuario admin y clave (mín. 6) son obligatorios.');
          }
          const exists = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(adminUsername).first();
          if (exists) return badRequest('Ese nombre de usuario ya está en uso.');

          const companyId = makeId('cmp');
          const adminId = makeId('usr');
          const now = Date.now();
          const passwordHash = await hashPassword(adminPassword);

          await env.DB.batch([
            env.DB.prepare(
              `INSERT INTO companies (id, name, status, max_collectors, storage_limit_mb, created_at)
               VALUES (?, ?, 'active', ?, 500, ?)`
            ).bind(companyId, name, maxCollectors, now),
            env.DB.prepare(
              `INSERT INTO users (id, company_id, username, password_hash, full_name, role, status, created_by, created_at)
               VALUES (?, ?, ?, ?, ?, 'admin', 'active', ?, ?)`
            ).bind(adminId, companyId, adminUsername, passwordHash, adminFullName, session.user_id, now),
          ]);

          return json({
            ok: true,
            company: { id: companyId, name, status: 'active', max_collectors: maxCollectors },
            admin: { id: adminId, username: adminUsername, fullName: adminFullName, role: 'admin' },
          }, 201);
        }

        const companyMatch = path.match(/^\/api\/super\/companies\/([^/]+)$/);
        if (companyMatch && method === 'PATCH') {
          const companyId = companyMatch[1];
          const body = await request.json().catch(() => ({}));
          const status = body.status === 'suspended' ? 'suspended' : 'active';
          await env.DB.prepare('UPDATE companies SET status = ? WHERE id = ?').bind(status, companyId).run();
          if (status === 'suspended') {
            await env.DB.prepare('DELETE FROM sessions WHERE company_id = ?').bind(companyId).run();
          }
          return json({ ok: true, id: companyId, status });
        }

        if (path === '/api/super/admins' && method === 'GET') {
          const rows = await env.DB.prepare(
            `SELECT u.id, u.company_id, c.name AS company_name, u.username, u.full_name, u.role, u.status, u.created_at
             FROM users u
             LEFT JOIN companies c ON c.id = u.company_id
             WHERE u.role = 'admin'
             ORDER BY u.created_at DESC`
          ).all();
          return json({ ok: true, admins: rows.results || [] });
        }

        const adminMatch = path.match(/^\/api\/super\/admins\/([^/]+)$/);
        if (adminMatch && method === 'PATCH') {
          const userId = adminMatch[1];
          const body = await request.json().catch(() => ({}));
          if (body.newPassword) {
            if (String(body.newPassword).length < 6) return badRequest('Contraseña mínimo 6 caracteres.');
            const passwordHash = await hashPassword(String(body.newPassword));
            await env.DB.batch([
              env.DB.prepare(`UPDATE users SET password_hash = ? WHERE id = ? AND role = 'admin'`).bind(passwordHash, userId),
              env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId),
            ]);
          }
          if (body.status) {
            const st = body.status === 'disabled' ? 'disabled' : 'active';
            await env.DB.prepare(`UPDATE users SET status = ? WHERE id = ? AND role = 'admin'`).bind(st, userId).run();
            if (st === 'disabled') {
              await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run();
            }
          }
          return json({ ok: true });
        }

        return json({ ok: false, error: 'Ruta superadmin no encontrada' }, 404);
      }

      // ==================== ADMIN DE EMPRESA (/api/admin/*) ====================
      if (path.startsWith('/api/admin/')) {
        if (session.role !== 'admin') return forbidden('Solo el administrador de empresa puede acceder.');
        const companyId = session.company_id;

        if (path === '/api/admin/overview' && method === 'GET') {
          const today = getTodayStr();
          const kpis = await env.DB.prepare(
            `SELECT
               (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE company_id = ? AND paid_date = ?) AS collected_today,
               (SELECT COALESCE(SUM(total - paid_amount), 0) FROM loans WHERE company_id = ? AND status = 'activo') AS street_balance,
               (SELECT COUNT(*) FROM clients WHERE company_id = ?) AS clients_count,
               (SELECT COUNT(*) FROM loans WHERE company_id = ? AND status = 'activo') AS active_loans_count,
               (SELECT COUNT(*) FROM users WHERE company_id = ? AND role = 'collector' AND status = 'active') AS collectors_count,
               (SELECT COALESCE(SUM(size_bytes), 0) FROM media_files WHERE company_id = ?) AS storage_bytes`
          ).bind(companyId, today, companyId, companyId, companyId, companyId, companyId).first();

          const byCollector = await env.DB.prepare(
            `SELECT u.id, u.full_name, u.username,
                    COALESCE(SUM(CASE WHEN p.paid_date = ? THEN p.amount ELSE 0 END), 0) AS collected_today,
                    COUNT(CASE WHEN p.paid_date = ? THEN 1 END) AS payments_today
             FROM users u
             LEFT JOIN payments p ON p.collector_id = u.id AND p.company_id = u.company_id
             WHERE u.company_id = ? AND u.role = 'collector' AND u.status = 'active'
             GROUP BY u.id`
          ).bind(today, today, companyId).all();

          return json({ ok: true, kpis, byCollector: byCollector.results || [] });
        }

        if (path === '/api/admin/collectors' && method === 'GET') {
          const rows = await env.DB.prepare(
            `SELECT id, username, full_name, role, status, created_at
             FROM users
             WHERE company_id = ? AND role = 'collector'
             ORDER BY created_at DESC`
          ).bind(companyId).all();
          return json({ ok: true, collectors: rows.results || [] });
        }

        if (path === '/api/admin/collectors' && method === 'POST') {
          const body = await request.json().catch(() => ({}));
          const username = String(body.username || '').trim().toLowerCase();
          const password = String(body.password || '');
          const fullName = String(body.fullName || '').trim();
          if (!username || !fullName || password.length < 6) {
            return badRequest('Nombre, usuario y contraseña (mín. 6) son obligatorios.');
          }
          const exists = await env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first();
          if (exists) return badRequest('Ese usuario ya existe.');

          const company = await env.DB.prepare('SELECT max_collectors FROM companies WHERE id = ?').bind(companyId).first();
          const countRow = await env.DB.prepare(
            `SELECT COUNT(*) AS cnt FROM users WHERE company_id = ? AND role = 'collector' AND status = 'active'`
          ).bind(companyId).first();
          if (company && countRow.cnt >= company.max_collectors) {
            return badRequest(`Límite alcanzado: tu plan permite hasta ${company.max_collectors} cobradores activos.`);
          }

          const id = makeId('usr');
          const passwordHash = await hashPassword(password);
          await env.DB.prepare(
            `INSERT INTO users (id, company_id, username, password_hash, full_name, role, status, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, 'collector', 'active', ?, ?)`
          ).bind(id, companyId, username, passwordHash, fullName, session.user_id, Date.now()).run();

          return json({ ok: true, collector: { id, username, full_name: fullName, status: 'active' } }, 201);
        }

        const colMatch = path.match(/^\/api\/admin\/collectors\/([^/]+)$/);
        if (colMatch && method === 'PATCH') {
          const userId = colMatch[1];
          const body = await request.json().catch(() => ({}));
          if (body.newPassword) {
            if (String(body.newPassword).length < 6) return badRequest('Contraseña mínimo 6 caracteres.');
            const passwordHash = await hashPassword(String(body.newPassword));
            await env.DB.batch([
              env.DB.prepare(
                `UPDATE users SET password_hash = ? WHERE id = ? AND company_id = ? AND role = 'collector'`
              ).bind(passwordHash, userId, companyId),
              env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND company_id = ?').bind(userId, companyId),
            ]);
          }
          if (body.status) {
            const st = body.status === 'disabled' ? 'disabled' : 'active';
            await env.DB.prepare(
              `UPDATE users SET status = ? WHERE id = ? AND company_id = ? AND role = 'collector'`
            ).bind(st, userId, companyId).run();
            if (st === 'disabled') {
              await env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND company_id = ?').bind(userId, companyId).run();
            }
          }
          return json({ ok: true });
        }

        if (colMatch && method === 'DELETE') {
          const userId = colMatch[1];
          await env.DB.batch([
            env.DB.prepare(
              `UPDATE users SET status = 'disabled' WHERE id = ? AND company_id = ? AND role = 'collector'`
            ).bind(userId, companyId),
            env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND company_id = ?').bind(userId, companyId),
          ]);
          return json({ ok: true, id: userId, status: 'disabled' });
        }

        return json({ ok: false, error: 'Ruta admin no encontrada' }, 404);
      }

      // ==================== APP COBRADOR / ADMIN (/api/app/*) ====================
      if (path.startsWith('/api/app/')) {
        if (!['collector', 'admin'].includes(session.role)) return forbidden();
        const companyId = session.company_id;

        if (path === '/api/app/sync' && method === 'GET') {
          const [clients, loans, payments, media] = await Promise.all([
            env.DB.prepare('SELECT * FROM clients WHERE company_id = ? ORDER BY updated_at DESC').bind(companyId).all(),
            env.DB.prepare('SELECT * FROM loans WHERE company_id = ? ORDER BY created_at DESC').bind(companyId).all(),
            env.DB.prepare('SELECT * FROM payments WHERE company_id = ? ORDER BY created_at DESC LIMIT 500').bind(companyId).all(),
            env.DB.prepare('SELECT id, client_id, field_name, mime_type, size_bytes, created_at FROM media_files WHERE company_id = ?').bind(companyId).all(),
          ]);
          return json({
            ok: true,
            serverTime: Date.now(),
            clients: clients.results || [],
            loans: loans.results || [],
            payments: payments.results || [],
            media: media.results || [],
          });
        }

        if (path === '/api/app/clients' && method === 'POST') {
          const body = await request.json().catch(() => ({}));
          const firstName = String(body.firstName || '').trim();
          const lastName = String(body.lastName || '').trim();
          if (!firstName || !lastName) return badRequest('Nombres y apellidos requeridos.');
          const id = body.id || makeId('cli');
          const now = Date.now();
          await env.DB.prepare(
            `INSERT INTO clients (id, company_id, assigned_collector_id, dni, first_name, last_name, phone, address, lat, lng, notes, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            id, companyId, session.user_id,
            String(body.dni || '').trim(), firstName, lastName,
            String(body.phone || '').trim(), String(body.address || '').trim(),
            Number(body.lat || -12.0651), Number(body.lng || -75.2049),
            String(body.notes || '').trim(), now, now
          ).run();
          return json({ ok: true, id }, 201);
        }

        const cliMatch = path.match(/^\/api\/app\/clients\/([^/]+)$/);
        if (cliMatch && method === 'PATCH') {
          const clientId = cliMatch[1];
          const body = await request.json().catch(() => ({}));
          const existing = await env.DB.prepare('SELECT id FROM clients WHERE id = ? AND company_id = ?').bind(clientId, companyId).first();
          if (!existing) return forbidden('Cliente no encontrado en tu empresa.');
          await env.DB.prepare(
            `UPDATE clients SET first_name = COALESCE(?, first_name), last_name = COALESCE(?, last_name),
             dni = COALESCE(?, dni), phone = COALESCE(?, phone), address = COALESCE(?, address),
             lat = COALESCE(?, lat), lng = COALESCE(?, lng), notes = COALESCE(?, notes), updated_at = ?
             WHERE id = ? AND company_id = ?`
          ).bind(
            body.firstName ?? null, body.lastName ?? null, body.dni ?? null,
            body.phone ?? null, body.address ?? null,
            body.lat !== undefined ? Number(body.lat) : null,
            body.lng !== undefined ? Number(body.lng) : null,
            body.notes ?? null, Date.now(), clientId, companyId
          ).run();
          return json({ ok: true, id: clientId });
        }

        if (path === '/api/app/loans' && method === 'POST') {
          const body = await request.json().catch(() => ({}));
          const clientId = String(body.clientId || '').trim();
          const principal = Number(body.principal || 0);
          const interest = Number(body.interest ?? 20);
          const startDate = String(body.startDate || getTodayStr());
          if (!clientId || principal <= 0) return badRequest('Cliente y capital mayor a 0 requeridos.');

          const clientRow = await env.DB.prepare('SELECT id FROM clients WHERE id = ? AND company_id = ?').bind(clientId, companyId).first();
          if (!clientRow) return forbidden('Cliente no pertenece a tu empresa.');

          const total = Math.round(principal * (1 + interest / 100) * 100) / 100;
          const dailyQuota = Math.round((total / 24) * 100) / 100;
          const schedule = generate24Schedule(startDate);
          const id = makeId('ln');
          const now = Date.now();

          await env.DB.prepare(
            `INSERT INTO loans (id, company_id, client_id, principal, interest, total, daily_quota, paid_amount, start_date, schedule_json, status, created_by, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'activo', ?, ?, ?)`
          ).bind(id, companyId, clientId, principal, interest, total, dailyQuota, startDate, JSON.stringify(schedule), session.user_id, now, now).run();

          return json({ ok: true, id, total, dailyQuota, schedule }, 201);
        }

        if (path === '/api/app/payments' && method === 'POST') {
          const body = await request.json().catch(() => ({}));
          const loanId = String(body.loanId || '').trim();
          const amount = Math.round(Number(body.amount || 0) * 100) / 100;
          const methodPay = ['Efectivo', 'Yape', 'Plin'].includes(body.method) ? body.method : 'Efectivo';
          const paidDate = String(body.paidDate || getTodayStr());
          const paidTime = String(body.paidTime || new Date().toISOString().slice(11, 16));
          const mutationId = body.mutationId ? String(body.mutationId) : null;

          if (!loanId || amount <= 0) return badRequest('Préstamo y monto mayor a 0 requeridos.');
          const loan = await env.DB.prepare('SELECT * FROM loans WHERE id = ? AND company_id = ?').bind(loanId, companyId).first();
          if (!loan) return forbidden('Préstamo no encontrado en tu empresa.');

          if (mutationId) {
            const dup = await env.DB.prepare(
              'SELECT id FROM payments WHERE company_id = ? AND mutation_id = ?'
            ).bind(companyId, mutationId).first();
            if (dup) return json({ ok: true, id: dup.id, duplicated: true });
          }

          const payId = makeId('pay');
          const now = Date.now();
          const newPaid = Math.round((Number(loan.paid_amount) + amount) * 100) / 100;
          const newStatus = newPaid >= Number(loan.total) - 0.01 ? 'pagado' : 'activo';

          await env.DB.batch([
            env.DB.prepare(
              `INSERT INTO payments (id, company_id, loan_id, client_id, collector_id, amount, method, note, paid_date, paid_time, mutation_id, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            ).bind(payId, companyId, loanId, loan.client_id, session.user_id, amount, methodPay, String(body.note || '').trim(), paidDate, paidTime, mutationId, now),
            env.DB.prepare(
              `UPDATE loans SET paid_amount = ?, status = ?, updated_at = ? WHERE id = ? AND company_id = ?`
            ).bind(newPaid, newStatus, now, loanId, companyId),
          ]);

          return json({ ok: true, id: payId, paidAmount: newPaid, loanStatus: newStatus }, 201);
        }

        if (path === '/api/app/media/upload' && method === 'POST') {
          const form = await request.formData();
          const file = form.get('file');
          const clientId = String(form.get('clientId') || '').trim();
          const fieldName = String(form.get('fieldName') || 'photoProfile').replace(/[^a-zA-Z0-9_-]/g, '');

          if (!file || typeof file === 'string' || !clientId) {
            return badRequest('Archivo y clientId son requeridos.');
          }
          const clientRow = await env.DB.prepare('SELECT id FROM clients WHERE id = ? AND company_id = ?').bind(clientId, companyId).first();
          if (!clientRow) return forbidden('Cliente no pertenece a tu empresa.');

          const maxBytes = 20 * 1024 * 1024;
          if (file.size > maxBytes) return badRequest('El archivo supera el límite de 20 MB.');

          const ext = (file.name || 'bin').split('.').pop().replace(/[^a-zA-Z0-9]/g, '').slice(0, 6) || 'bin';
          const mediaId = makeId('med');
          const r2Key = `companies/${companyId}/clients/${clientId}/${fieldName}_${mediaId}.${ext}`;

          await env.MEDIA_BUCKET.put(r2Key, file.stream(), {
            httpMetadata: { contentType: file.type || 'application/octet-stream' },
          });

          await env.DB.prepare(
            `INSERT INTO media_files (id, company_id, client_id, field_name, r2_key, mime_type, size_bytes, uploaded_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(mediaId, companyId, clientId, fieldName, r2Key, file.type || 'application/octet-stream', file.size, session.user_id, Date.now()).run();

          return json({ ok: true, id: mediaId, url: `/api/app/media/${mediaId}`, sizeBytes: file.size }, 201);
        }

        const mediaGet = path.match(/^\/api\/app\/media\/([^/]+)$/);
        if (mediaGet && method === 'GET') {
          const mediaId = mediaGet[1];
          const meta = await env.DB.prepare(
            'SELECT * FROM media_files WHERE id = ? AND company_id = ?'
          ).bind(mediaId, companyId).first();
          if (!meta) return json({ ok: false, error: 'Archivo no encontrado' }, 404);
          const obj = await env.MEDIA_BUCKET.get(meta.r2_key);
          if (!obj) return json({ ok: false, error: 'Objeto R2 no encontrado' }, 404);
          return new Response(obj.body, {
            headers: {
              'Content-Type': meta.mime_type,
              'Cache-Control': 'private, max-age=3600',
            },
          });
        }

        return json({ ok: false, error: 'Ruta app no encontrada' }, 404);
      }

      return json({ ok: false, error: 'Endpoint no encontrado' }, 404);
    } catch (err) {
      return json({ ok: false, error: 'Error interno del servidor', detail: String(err?.message || err) }, 500);
    }
  },
};
