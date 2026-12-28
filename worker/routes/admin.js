/**
 * Company Admin routes — Strictly scoped by session.company_id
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
  roundMoney,
  isPositiveAmount,
  isValidDateStr,
  csvEscape,
  SECURITY_HEADERS,
} from '../lib/http.js';
import { logAudit, getPeruDateStr, computeLoanOverdueInfo } from '../lib/db.js';

export async function handleAdminRoutes(path, method, request, env, session) {
  if (!path.startsWith('/api/admin/')) return null;
  if (session.role !== 'admin') return forbidden('Requiere rol administrador de empresa.');

  const companyId = session.company_id;
  if (!companyId) return forbidden('Administrador sin empresa asignada.');
  const today = getPeruDateStr();
  const url = new URL(request.url);

  // GET /api/admin/overview — Executive summary, morosidad, alerts, ranking, live GPS
  if (path === '/api/admin/overview' && method === 'GET') {
    const [
      company,
      kpis,
      activeLoansRes,
      byColRes,
      methodsRes,
      closuresRes,
      expensesRes,
      auditsRes,
      locsRes,
    ] = await Promise.all([
      env.DB.prepare('SELECT id, name, status, max_collectors, storage_limit_mb FROM companies WHERE id = ?')
        .bind(companyId)
        .first(),
      env.DB.prepare(
        `SELECT
           (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE company_id = ? AND paid_date = ?) AS collected_today,
           (SELECT COUNT(*) FROM payments WHERE company_id = ? AND paid_date = ?) AS payments_today,
           (SELECT COALESCE(SUM(principal), 0) FROM loans WHERE company_id = ? AND start_date = ?) AS disbursed_today,
           (SELECT COALESCE(SUM(amount), 0) FROM expenses WHERE company_id = ? AND expense_date = ?) AS expenses_today,
           (SELECT COALESCE(SUM(total - paid_amount), 0) FROM loans WHERE company_id = ? AND status = 'activo') AS street_balance,
           (SELECT COALESCE(SUM(daily_quota), 0) FROM loans WHERE company_id = ? AND status = 'activo') AS daily_goal_total,
           (SELECT COUNT(*) FROM clients WHERE company_id = ?) AS clients_count,
           (SELECT COUNT(*) FROM loans WHERE company_id = ? AND status = 'activo') AS active_loans_count,
           (SELECT COUNT(*) FROM users WHERE company_id = ? AND role = 'collector' AND status = 'active') AS collectors_count,
           (SELECT COALESCE(SUM(size_bytes), 0) FROM media_files WHERE company_id = ?) AS storage_bytes`
      )
        .bind(
          companyId,
          today,
          companyId,
          today,
          companyId,
          today,
          companyId,
          today,
          companyId,
          companyId,
          companyId,
          companyId,
          companyId,
          companyId
        )
        .first(),
      env.DB.prepare(
        `SELECT l.id, l.client_id, l.total, l.paid_amount, l.daily_quota, l.schedule_json, l.status,
                c.first_name, c.last_name, c.assigned_collector_id
         FROM loans l
         JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
         WHERE l.company_id = ? AND l.status = 'activo'`
      )
        .bind(companyId)
        .all(),
      env.DB.prepare(
        `SELECT u.id, u.full_name, u.username,
                COALESCE(SUM(CASE WHEN p.paid_date = ? THEN p.amount ELSE 0 END), 0) AS collected_today,
                COALESCE(SUM(CASE WHEN p.paid_date = ? AND p.method = 'Efectivo' THEN p.amount ELSE 0 END), 0) AS cash_today,
                COALESCE(SUM(CASE WHEN p.paid_date = ? AND p.method = 'Yape' THEN p.amount ELSE 0 END), 0) AS yape_today,
                COALESCE(SUM(CASE WHEN p.paid_date = ? AND p.method = 'Plin' THEN p.amount ELSE 0 END), 0) AS plin_today,
                COUNT(CASE WHEN p.paid_date = ? THEN 1 END) AS payments_today
         FROM users u
         LEFT JOIN payments p ON p.collector_id = u.id AND p.company_id = u.company_id
         WHERE u.company_id = ? AND u.role = 'collector' AND u.status = 'active'
         GROUP BY u.id
         ORDER BY collected_today DESC, u.full_name ASC`
      )
        .bind(today, today, today, today, today, companyId)
        .all(),
      env.DB.prepare(
        `SELECT method, COALESCE(SUM(amount), 0) AS total, COUNT(*) AS count
         FROM payments
         WHERE company_id = ? AND paid_date = ?
         GROUP BY method`
      )
        .bind(companyId, today)
        .all(),
      env.DB.prepare(
        `SELECT cc.*, u.full_name AS collector_name, u.username AS collector_username
         FROM cash_closures cc
         LEFT JOIN users u ON u.id = cc.collector_id AND u.company_id = cc.company_id
         WHERE cc.company_id = ?
         ORDER BY cc.created_at DESC LIMIT 40`
      )
        .bind(companyId)
        .all(),
      env.DB.prepare(
        `SELECT * FROM expenses WHERE company_id = ? ORDER BY created_at DESC LIMIT 40`
      )
        .bind(companyId)
        .all(),
      env.DB.prepare(
        `SELECT a.*, u.username, u.full_name
         FROM audit_logs a
         LEFT JOIN users u ON u.id = a.user_id
         WHERE a.company_id = ?
         ORDER BY a.created_at DESC LIMIT 50`
      )
        .bind(companyId)
        .all(),
      env.DB.prepare(
        `SELECT cl.*, u.full_name, u.username
         FROM collector_locations cl
         JOIN users u ON u.id = cl.user_id AND u.company_id = cl.company_id
         WHERE cl.company_id = ? AND u.status = 'active'
         ORDER BY cl.updated_at DESC`
      )
        .bind(companyId)
        .all(),
    ]);

    // Calculate delinquency / morosidad & collector goals
    const activeLoans = activeLoansRes.results || [];
    let overdueLoansCount = 0;
    let overdueBalance = 0;
    const severeOverdueClients = [];
    const goalByCollector = new Map();
    const overdueByCollector = new Map();

    for (const l of activeLoans) {
      const colId = l.assigned_collector_id || '';
      goalByCollector.set(colId, (goalByCollector.get(colId) || 0) + Number(l.daily_quota || 0));
      const info = computeLoanOverdueInfo(l, today);
      if (info.isOverdue) {
        overdueLoansCount++;
        const rem = Math.max(0, Number(l.total) - Number(l.paid_amount));
        overdueBalance += rem;
        overdueByCollector.set(colId, (overdueByCollector.get(colId) || 0) + 1);
        if (info.overdueDays >= 3) {
          severeOverdueClients.push({
            clientId: l.client_id,
            clientName: `${l.first_name} ${l.last_name}`.trim(),
            overdueDays: info.overdueDays,
            remaining: roundMoney(rem),
          });
        }
      }
    }

    const activeCount = activeLoans.length;
    const delinquencyRate = activeCount > 0 ? Math.round((overdueLoansCount / activeCount) * 1000) / 10 : 0;

    const byCollector = (byColRes.results || []).map((bc) => {
      const goal = roundMoney(goalByCollector.get(bc.id) || 0);
      const collected = roundMoney(bc.collected_today || 0);
      return {
        ...bc,
        daily_goal: goal,
        goal_pct: goal > 0 ? Math.min(100, Math.round((collected / goal) * 100)) : 0,
        overdue_count: overdueByCollector.get(bc.id) || 0,
      };
    });

    // Executive Alerts
    const alerts = [];
    if (severeOverdueClients.length > 0) {
      severeOverdueClients.sort((a, b) => b.overdueDays - a.overdueDays);
      alerts.push({
        level: 'danger',
        title: `${severeOverdueClients.length} crédito(s) con ≥3 días de mora`,
        detail: `Mayor atraso: ${severeOverdueClients[0].clientName} (${severeOverdueClients[0].overdueDays}d)`,
      });
    }
    const closures = closuresRes.results || [];
    const shortageClosures = closures.filter((c) => c.close_date === today && Number(c.difference) < -0.01);
    if (shortageClosures.length > 0) {
      alerts.push({
        level: 'warning',
        title: `${shortageClosures.length} cuadre(s) con faltante hoy`,
        detail: shortageClosures.map((s) => `${s.collector_name || 'Cobrador'}: S/ ${Number(s.difference).toFixed(2)}`).join(' · '),
      });
    }
    const storageMb = Number(kpis?.storage_bytes || 0) / 1048576;
    const storageLimit = Number(company?.storage_limit_mb || 500);
    if (storageLimit > 0 && storageMb / storageLimit >= 0.8) {
      alerts.push({
        level: 'warning',
        title: 'Almacenamiento R2 cerca del límite',
        detail: `${storageMb.toFixed(1)} MB usados de ${storageLimit} MB`,
      });
    }
    const locations = locsRes.results || [];
    const now = Date.now();
    const staleThreshold = 30 * 60 * 1000;
    const recentGpsIds = new Set(locations.filter((l) => now - Number(l.updated_at || 0) < staleThreshold).map((l) => l.user_id));
    const offlineCols = byCollector.filter((c) => !recentGpsIds.has(c.id));
    if (byCollector.length > 0 && offlineCols.length > 0) {
      alerts.push({
        level: 'info',
        title: `${offlineCols.length} cobrador(es) sin señal GPS reciente`,
        detail: offlineCols.slice(0, 3).map((c) => c.full_name).join(', '),
      });
    }

    return json({
      ok: true,
      today,
      company,
      kpis: {
        ...(kpis || {}),
        overdue_loans_count: overdueLoansCount,
        overdue_balance: roundMoney(overdueBalance),
        delinquency_rate: delinquencyRate,
      },
      alerts,
      byCollector,
      methodsToday: methodsRes.results || [],
      closures,
      expenses: expensesRes.results || [],
      audits: auditsRes.results || [],
      locations,
    });
  }

  // GET /api/admin/collectors
  if (path === '/api/admin/collectors' && method === 'GET') {
    const rows = await env.DB.prepare(
      `SELECT u.id, u.username, u.full_name, u.status, u.created_at,
              (SELECT COUNT(*) FROM clients c WHERE c.company_id = u.company_id AND c.assigned_collector_id = u.id) AS client_count,
              (SELECT COALESCE(SUM(p.amount), 0) FROM payments p WHERE p.company_id = u.company_id AND p.collector_id = u.id AND p.paid_date = ?) AS collected_today,
              (SELECT COALESCE(SUM(p.amount), 0) FROM payments p WHERE p.company_id = u.company_id AND p.collector_id = u.id AND p.paid_date = ? AND p.method = 'Efectivo') AS cash_today,
              (SELECT COALESCE(SUM(p.amount), 0) FROM payments p WHERE p.company_id = u.company_id AND p.collector_id = u.id AND p.paid_date = ? AND p.method = 'Yape') AS yape_today,
              (SELECT COALESCE(SUM(p.amount), 0) FROM payments p WHERE p.company_id = u.company_id AND p.collector_id = u.id AND p.paid_date = ? AND p.method = 'Plin') AS plin_today
       FROM users u
       WHERE u.company_id = ? AND u.role = 'collector'
       ORDER BY u.status ASC, collected_today DESC, u.created_at DESC`
    )
      .bind(today, today, today, today, companyId)
      .all();
    return json({ ok: true, collectors: rows.results || [] });
  }

  // POST /api/admin/collectors — Enforce max_collectors limit
  if (path === '/api/admin/collectors' && method === 'POST') {
    const body = await readJson(request);
    const username = validateUsername(body.username);
    const password = String(body.password || '');
    const fullName = cleanText(body.fullName, 80);
    if (!username || !fullName || password.length < 6) {
      return badRequest('Nombre completo, usuario válido (3-32 chars) y clave (mín. 6) requeridos.');
    }

    const [limitRow, dup] = await Promise.all([
      env.DB.prepare(
        `SELECT c.max_collectors,
                (SELECT COUNT(*) FROM users u WHERE u.company_id = c.id AND u.role = 'collector' AND u.status = 'active') AS active_count
         FROM companies c WHERE c.id = ?`
      )
        .bind(companyId)
        .first(),
      env.DB.prepare('SELECT id FROM users WHERE username = ?').bind(username).first(),
    ]);

    if (dup) return badRequest('Ese usuario ya está registrado en la plataforma.');
    if (limitRow && Number(limitRow.active_count) >= Number(limitRow.max_collectors)) {
      return forbidden(`Has alcanzado el límite de ${limitRow.max_collectors} cobradores activos de tu plan.`);
    }

    const id = makeId('usr');
    await env.DB.prepare(
      `INSERT INTO users (id, company_id, username, password_hash, full_name, role, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, 'collector', 'active', ?, ?)`
    )
      .bind(id, companyId, username, await hashPassword(password), fullName, session.user_id, Date.now())
      .run();
    await logAudit(env, companyId, session.user_id, 'CREAR_COBRADOR', `Alta de ${fullName} (@${username})`);
    return json({ ok: true, id }, 201);
  }

  // PATCH / DELETE /api/admin/collectors/:id
  const colMatch = path.match(/^\/api\/admin\/collectors\/([^/]+)$/);
  if (colMatch && method === 'PATCH') {
    const colId = colMatch[1];
    const target = await env.DB.prepare(
      `SELECT * FROM users WHERE id = ? AND company_id = ? AND role = 'collector'`
    )
      .bind(colId, companyId)
      .first();
    if (!target) return notFound('Cobrador no encontrado.');

    const body = await readJson(request);
    const stmts = [];
    const logParts = [];

    if (body.newPassword !== undefined) {
      const np = String(body.newPassword);
      if (np.length < 6) return badRequest('La nueva clave debe tener mínimo 6 caracteres.');
      stmts.push(
        env.DB.prepare(`UPDATE users SET password_hash = ? WHERE id = ? AND company_id = ? AND role = 'collector'`)
          .bind(await hashPassword(np), colId, companyId),
        env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND company_id = ?').bind(colId, companyId)
      );
      logParts.push('clave cambiada (sesiones revocadas)');
    }

    if (body.status !== undefined && ['active', 'disabled'].includes(body.status)) {
      if (body.status === 'active' && target.status !== 'active') {
        const limitRow = await env.DB.prepare(
          `SELECT c.max_collectors,
                  (SELECT COUNT(*) FROM users u WHERE u.company_id = c.id AND u.role = 'collector' AND u.status = 'active') AS active_count
           FROM companies c WHERE c.id = ?`
        )
          .bind(companyId)
          .first();
        if (limitRow && Number(limitRow.active_count) >= Number(limitRow.max_collectors)) {
          return forbidden(`Límite de ${limitRow.max_collectors} cobradores activos alcanzado.`);
        }
      }
      stmts.push(
        env.DB.prepare(`UPDATE users SET status = ? WHERE id = ? AND company_id = ? AND role = 'collector'`)
          .bind(body.status, colId, companyId)
      );
      if (body.status === 'disabled') {
        stmts.push(env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND company_id = ?').bind(colId, companyId));
      }
      logParts.push(`estado=${body.status}`);
    }

    if (body.fullName !== undefined) {
      const fn = cleanText(body.fullName, 80);
      if (fn) {
        stmts.push(
          env.DB.prepare(`UPDATE users SET full_name = ? WHERE id = ? AND company_id = ? AND role = 'collector'`)
            .bind(fn, colId, companyId)
        );
        logParts.push(`nombre=${fn}`);
      }
    }

    if (!stmts.length) return badRequest('Sin cambios especificados.');
    await env.DB.batch(stmts);
    await logAudit(env, companyId, session.user_id, 'ACTUALIZAR_COBRADOR', `@${target.username}: ${logParts.join(', ')}`);
    return json({ ok: true });
  }

  if (colMatch && method === 'DELETE') {
    const colId = colMatch[1];
    const target = await env.DB.prepare(
      `SELECT id, username FROM users WHERE id = ? AND company_id = ? AND role = 'collector'`
    )
      .bind(colId, companyId)
      .first();
    if (!target) return notFound('Cobrador no encontrado.');

    await env.DB.batch([
      env.DB.prepare(`UPDATE users SET status = 'disabled' WHERE id = ? AND company_id = ? AND role = 'collector'`)
        .bind(colId, companyId),
      env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND company_id = ?').bind(colId, companyId),
    ]);
    await logAudit(env, companyId, session.user_id, 'DESACTIVAR_COBRADOR', `@${target.username} desactivado sin borrar historial`);
    return json({ ok: true });
  }

  // POST /api/admin/reassign — Individual, bulk clientIds, or full collector route transfer
  if (path === '/api/admin/reassign' && method === 'POST') {
    const body = await readJson(request);
    const collectorId = cleanText(body.collectorId || body.toCollectorId, 64);
    if (!collectorId) return badRequest('Cobrador destino requerido.');

    const targetCol = await env.DB.prepare(
      `SELECT id, full_name, username FROM users WHERE id = ? AND company_id = ? AND role = 'collector' AND status = 'active'`
    )
      .bind(collectorId, companyId)
      .first();
    if (!targetCol) return badRequest('El cobrador destino no existe o no está activo en tu empresa.');

    const now = Date.now();

    // Mode 1: Full route transfer fromCollectorId -> toCollectorId
    if (body.fromCollectorId) {
      const fromId = cleanText(body.fromCollectorId, 64);
      if (fromId === collectorId) return badRequest('El cobrador origen y destino son iguales.');
      const res = await env.DB.prepare(
        `UPDATE clients SET assigned_collector_id = ?, updated_at = ?
         WHERE company_id = ? AND assigned_collector_id = ?`
      )
        .bind(collectorId, now, companyId, fromId)
        .run();
      const changed = res.meta?.changes || 0;
      await logAudit(env, companyId, session.user_id, 'REASIGNAR_RUTA_MASIVA', `Transferencia completa ${fromId} -> @${targetCol.username} (${changed} clientes)`);
      return json({ ok: true, updated: changed });
    }

    // Mode 2: Bulk clientIds array
    if (Array.isArray(body.clientIds) && body.clientIds.length > 0) {
      const ids = [...new Set(body.clientIds.map((x) => cleanText(x, 64)).filter(Boolean))].slice(0, 200);
      if (!ids.length) return badRequest('Selecciona al menos un cliente.');
      const stmts = ids.map((cid) =>
        env.DB.prepare(
          `UPDATE clients SET assigned_collector_id = ?, updated_at = ? WHERE id = ? AND company_id = ?`
        ).bind(collectorId, now, cid, companyId)
      );
      await env.DB.batch(stmts);
      await logAudit(env, companyId, session.user_id, 'REASIGNAR_RUTA_MASIVA', `${ids.length} clientes -> @${targetCol.username}`);
      return json({ ok: true, updated: ids.length });
    }

    // Mode 3: Single client
    const clientId = cleanText(body.clientId, 64);
    if (!clientId) return badRequest('clientId, clientIds o fromCollectorId requerido.');
    const cli = await env.DB.prepare('SELECT id, first_name, last_name FROM clients WHERE id = ? AND company_id = ?')
      .bind(clientId, companyId)
      .first();
    if (!cli) return notFound('Cliente no encontrado en tu empresa.');

    await env.DB.prepare(
      `UPDATE clients SET assigned_collector_id = ?, updated_at = ? WHERE id = ? AND company_id = ?`
    )
      .bind(collectorId, now, clientId, companyId)
      .run();
    await logAudit(env, companyId, session.user_id, 'REASIGNAR_RUTA', `${cli.first_name} ${cli.last_name} -> @${targetCol.username}`);
    return json({ ok: true, updated: 1 });
  }

  // POST /api/admin/closures — Cash closure expected vs delivered
  if (path === '/api/admin/closures' && method === 'POST') {
    const body = await readJson(request);
    const collectorId = cleanText(body.collectorId, 64);
    const closeDate = isValidDateStr(body.closeDate) ? body.closeDate : today;
    const delivered = roundMoney(body.deliveredAmount);
    if (!collectorId) return badRequest('Cobrador requerido.');
    if (!Number.isFinite(delivered) || delivered < 0 || delivered > 1000000) {
      return badRequest('Monto entregado inválido (debe ser >= 0).');
    }

    const col = await env.DB.prepare(
      `SELECT id, full_name FROM users WHERE id = ? AND company_id = ? AND role = 'collector'`
    )
      .bind(collectorId, companyId)
      .first();
    if (!col) return notFound('Cobrador no encontrado en tu empresa.');

    const expRow = await env.DB.prepare(
      `SELECT COALESCE(SUM(amount), 0) AS total,
              COALESCE(SUM(CASE WHEN method = 'Efectivo' THEN amount ELSE 0 END), 0) AS cash_total,
              COALESCE(SUM(CASE WHEN method = 'Yape' THEN amount ELSE 0 END), 0) AS yape_total,
              COALESCE(SUM(CASE WHEN method = 'Plin' THEN amount ELSE 0 END), 0) AS plin_total
       FROM payments
       WHERE company_id = ? AND collector_id = ? AND paid_date = ?`
    )
      .bind(companyId, collectorId, closeDate)
      .first();

    const expected = roundMoney(expRow?.total || 0);
    const diff = roundMoney(delivered - expected);
    const userNote = cleanText(body.note, 250);
    const breakdown = `Ef: S/${Number(expRow?.cash_total || 0).toFixed(2)} · Yape: S/${Number(expRow?.yape_total || 0).toFixed(2)} · Plin: S/${Number(expRow?.plin_total || 0).toFixed(2)}`;
    const fullNote = userNote ? `${userNote} (${breakdown})` : breakdown;
    const id = makeId('cls');

    await env.DB.prepare(
      `INSERT INTO cash_closures (id, company_id, collector_id, close_date, expected_amount, delivered_amount, difference, note, closed_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(id, companyId, collectorId, closeDate, expected, delivered, diff, fullNote, session.user_id, Date.now())
      .run();
    await logAudit(
      env,
      companyId,
      session.user_id,
      'CUADRE_CAJA',
      `${col.full_name} (${closeDate}): Esp S/${expected.toFixed(2)} / Ent S/${delivered.toFixed(2)} / Dif S/${diff.toFixed(2)}`
    );
    return json({ ok: true, id, expected, delivered, diff }, 201);
  }

  // POST /api/admin/expenses
  if (path === '/api/admin/expenses' && method === 'POST') {
    const body = await readJson(request);
    const category = cleanText(body.category || 'Operativo', 60);
    const amount = roundMoney(body.amount);
    const expenseDate = isValidDateStr(body.expenseDate) ? body.expenseDate : today;
    const note = cleanText(body.note, 250);
    if (!category) return badRequest('Categoría requerida.');
    if (!isPositiveAmount(amount)) return badRequest('El monto del gasto debe ser mayor a 0.');

    const id = makeId('exp');
    await env.DB.prepare(
      `INSERT INTO expenses (id, company_id, category, amount, note, expense_date, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(id, companyId, category, amount, note, expenseDate, session.user_id, Date.now())
      .run();
    await logAudit(env, companyId, session.user_id, 'GASTO_OPERATIVO', `${category}: S/ ${amount.toFixed(2)}${note ? ' — ' + note : ''}`);
    return json({ ok: true, id }, 201);
  }

  // DELETE /api/admin/expenses/:id
  const expMatch = path.match(/^\/api\/admin\/expenses\/([^/]+)$/);
  if (expMatch && method === 'DELETE') {
    const expId = expMatch[1];
    const exp = await env.DB.prepare('SELECT * FROM expenses WHERE id = ? AND company_id = ?')
      .bind(expId, companyId)
      .first();
    if (!exp) return notFound('Gasto no encontrado.');
    await env.DB.prepare('DELETE FROM expenses WHERE id = ? AND company_id = ?').bind(expId, companyId).run();
    await logAudit(env, companyId, session.user_id, 'ELIMINAR_GASTO', `${exp.category} (S/ ${Number(exp.amount).toFixed(2)})`);
    return json({ ok: true });
  }

  // GET /api/admin/audits — Paginated immutable audit log
  if (path === '/api/admin/audits' && method === 'GET') {
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
    const limit = Math.min(100, Math.max(10, parseInt(url.searchParams.get('limit') || '30', 10) || 30));
    const offset = (page - 1) * limit;
    const actionFilter = cleanText(url.searchParams.get('action') || '', 60);

    let where = 'WHERE a.company_id = ?';
    const params = [companyId];
    if (actionFilter) {
      where += ' AND a.action = ?';
      params.push(actionFilter);
    }

    const [totalRow, rows] = await Promise.all([
      env.DB.prepare(`SELECT COUNT(*) AS cnt FROM audit_logs a ${where}`).bind(...params).first(),
      env.DB.prepare(
        `SELECT a.*, u.username, u.full_name
         FROM audit_logs a
         LEFT JOIN users u ON u.id = a.user_id
         ${where}
         ORDER BY a.created_at DESC
         LIMIT ? OFFSET ?`
      )
        .bind(...params, limit, offset)
        .all(),
    ]);

    return json({
      ok: true,
      page,
      limit,
      total: Number(totalRow?.cnt || 0),
      audits: rows.results || [],
    });
  }

  // GET /api/admin/export/payments.csv
  if (path === '/api/admin/export/payments.csv' && method === 'GET') {
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    let where = 'WHERE p.company_id = ?';
    const params = [companyId];
    if (isValidDateStr(from)) {
      where += ' AND p.paid_date >= ?';
      params.push(from);
    }
    if (isValidDateStr(to)) {
      where += ' AND p.paid_date <= ?';
      params.push(to);
    }

    const rows = await env.DB.prepare(
      `SELECT p.paid_date, p.paid_time, u.full_name AS cobrador_nombre, u.username AS cobrador,
              c.first_name || ' ' || c.last_name AS cliente, c.dni,
              p.amount, p.method, p.note, p.id AS recibo_id
       FROM payments p
       LEFT JOIN users u ON u.id = p.collector_id AND u.company_id = p.company_id
       LEFT JOIN clients c ON c.id = p.client_id AND c.company_id = p.company_id
       ${where}
       ORDER BY p.paid_date DESC, p.created_at DESC
       LIMIT 5000`
    )
      .bind(...params)
      .all();

    const header = '\uFEFFFecha,Hora,Recibo,Cobrador,Usuario,Cliente,DNI,Monto,Metodo,Nota\n';
    const csvBody = (rows.results || [])
      .map((r) =>
        [
          r.paid_date,
          r.paid_time,
          r.recibo_id,
          r.cobrador_nombre,
          r.cobrador,
          r.cliente,
          r.dni,
          Number(r.amount || 0).toFixed(2),
          r.method,
          r.note,
        ]
          .map(csvEscape)
          .join(',')
      )
      .join('\n');

    await logAudit(env, companyId, session.user_id, 'EXPORTAR_CSV', `Exportó ${(rows.results || []).length} pagos`);

    return new Response(header + csvBody, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="prestafacil-pagos-${today}.csv"`,
        'Cache-Control': 'no-store',
        ...SECURITY_HEADERS,
      },
    });
  }

  return notFound('Ruta admin no encontrada');
}
