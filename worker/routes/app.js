/**
 * Field Operations routes (/api/app/*) — Collector & Admin
 * Strict company_id isolation + collector route RBAC + idempotency + private R2 media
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
 * Checks whether the current user can access a given client row
 */
async function getAuthorizedClient(env, session, clientId) {
  const client = await env.DB.prepare('SELECT * FROM clients WHERE id = ? AND company_id = ?')
    .bind(clientId, session.company_id)
    .first();
  if (!client) return null;
  if (session.role === 'collector' && client.assigned_collector_id && client.assigned_collector_id !== session.user_id) {
    return null;
  }
  return client;
}

export async function handleAppRoutes(path, method, request, env, session) {
  if (!path.startsWith('/api/app/')) return null;
  if (!['collector', 'admin'].includes(session.role)) {
    return forbidden('Acceso restringido a cobradores y administradores.');
  }

  const companyId = session.company_id;
  if (!companyId) return forbidden('Usuario sin empresa asociada.');
  const today = getPeruDateStr();
  const url = new URL(request.url);

  // GET /api/app/sync — Offline-first snapshot strictly scoped to company (and collector route)
  if (path === '/api/app/sync' && method === 'GET') {
    const isCollector = session.role === 'collector';
    const [clientsRes, loansRes, paymentsRes, mediaRes, storageRow, todayMethodsRes] = await Promise.all([
      isCollector
        ? env.DB.prepare(
            `SELECT * FROM clients
             WHERE company_id = ? AND (assigned_collector_id = ? OR assigned_collector_id IS NULL)
             ORDER BY updated_at DESC`
          )
            .bind(companyId, session.user_id)
            .all()
        : env.DB.prepare('SELECT * FROM clients WHERE company_id = ? ORDER BY updated_at DESC')
            .bind(companyId)
            .all(),
      isCollector
        ? env.DB.prepare(
            `SELECT l.* FROM loans l
             JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
             WHERE l.company_id = ? AND (c.assigned_collector_id = ? OR c.assigned_collector_id IS NULL)
             ORDER BY l.created_at DESC`
          )
            .bind(companyId, session.user_id)
            .all()
        : env.DB.prepare('SELECT * FROM loans WHERE company_id = ? ORDER BY created_at DESC')
            .bind(companyId)
            .all(),
      isCollector
        ? env.DB.prepare(
            `SELECT p.* FROM payments p
             LEFT JOIN clients c ON c.id = p.client_id AND c.company_id = p.company_id
             WHERE p.company_id = ? AND (p.collector_id = ? OR c.assigned_collector_id = ? OR c.assigned_collector_id IS NULL)
             ORDER BY p.created_at DESC LIMIT 1200`
          )
            .bind(companyId, session.user_id, session.user_id)
            .all()
        : env.DB.prepare('SELECT * FROM payments WHERE company_id = ? ORDER BY created_at DESC LIMIT 1500')
            .bind(companyId)
            .all(),
      isCollector
        ? env.DB.prepare(
            `SELECT m.id, m.client_id, m.field_name, m.mime_type, m.size_bytes, m.created_at
             FROM media_files m
             JOIN clients c ON c.id = m.client_id AND c.company_id = m.company_id
             WHERE m.company_id = ? AND (c.assigned_collector_id = ? OR c.assigned_collector_id IS NULL)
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
      serverTime: Date.now(),
      today,
      storageUsedBytes: Number(storageRow?.total_bytes || 0),
      storageLimitMb: Number(session.storage_limit_mb || 500),
      myTodayMethods: todayMethodsRes.results || [],
      clients: clientsRes.results || [],
      loans: loansRes.results || [],
      payments: paymentsRes.results || [],
      media: mediaRes.results || [],
    });
  }

  // POST /api/app/location — Live GPS ping
  if (path === '/api/app/location' && method === 'POST') {
    const body = await readJson(request);
    if (!isValidCoord(body.lat, body.lng)) {
      return badRequest('Coordenadas GPS inválidas.');
    }
    const lat = Number(body.lat);
    const lng = Number(body.lng);
    const accuracy = Number.isFinite(Number(body.accuracy)) ? Math.max(0, Number(body.accuracy)) : 0;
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
      .bind(session.user_id, companyId, lat, lng, accuracy, Date.now())
      .run();
    return json({ ok: true });
  }

  // GET /api/app/clients/:id/history — Paginated payment history for client dossier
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

  // POST /api/app/clients — Create client with mutationId idempotency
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

    const dni = cleanText(body.dni, 20);
    const phone = cleanText(body.phone, 24);
    const address = cleanText(body.address, 200);
    const notes = cleanText(body.notes, 500);
    const hasCoords = body.lat !== undefined && body.lng !== undefined && body.lat !== '' && body.lng !== '';
    const lat = hasCoords && isValidCoord(body.lat, body.lng) ? Number(body.lat) : null;
    const lng = hasCoords && isValidCoord(body.lat, body.lng) ? Number(body.lng) : null;

    let assignedCollectorId = session.user_id;
    if (session.role === 'admin' && body.assignedCollectorId) {
      const col = await env.DB.prepare(
        `SELECT id FROM users WHERE id = ? AND company_id = ? AND role = 'collector'`
      )
        .bind(cleanText(body.assignedCollectorId, 64), companyId)
        .first();
      if (col) assignedCollectorId = col.id;
    }

    const id = makeId('cli');
    const now = Date.now();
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

  // PATCH /api/app/clients/:id — Edit client, notes, GPS coords
  const cliPatchMatch = path.match(/^\/api\/app\/clients\/([^/]+)$/);
  if (cliPatchMatch && method === 'PATCH') {
    const clientId = cliPatchMatch[1];
    const existing = await getAuthorizedClient(env, session, clientId);
    if (!existing) return forbidden('Cliente no encontrado o fuera de tu ruta.');

    const body = await readJson(request);
    const firstName = body.firstName !== undefined ? cleanText(body.firstName, 80) : existing.first_name;
    const lastName = body.lastName !== undefined ? cleanText(body.lastName, 80) : existing.last_name;
    if (!firstName || !lastName) return badRequest('Nombres y apellidos no pueden quedar vacíos.');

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
        body.dni !== undefined ? cleanText(body.dni, 20) : existing.dni,
        body.phone !== undefined ? cleanText(body.phone, 24) : existing.phone,
        body.address !== undefined ? cleanText(body.address, 200) : existing.address,
        lat,
        lng,
        body.notes !== undefined ? cleanText(body.notes, 500) : existing.notes,
        Date.now(),
        clientId,
        companyId
      )
      .run();

    return json({ ok: true, id: clientId });
  }

  // POST /api/app/loans — Create 24-day loan (no Sundays) with idempotency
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

    const total = roundMoney(principal * (1 + interest / 100));
    const dailyQuota = roundMoney(total / 24);
    const schedule = generate24Schedule(startDate);
    const id = makeId('ln');
    const now = Date.now();

    await env.DB.prepare(
      `INSERT INTO loans (id, company_id, client_id, principal, interest, total, daily_quota, paid_amount, start_date, schedule_json, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'activo', ?, ?, ?)`
    )
      .bind(id, companyId, clientId, principal, interest, total, dailyQuota, startDate, JSON.stringify(schedule), session.user_id, now, now)
      .run();

    await recordMutation(env, companyId, mutationId, 'loan', id);
    await logAudit(
      env,
      companyId,
      session.user_id,
      'CREAR_PRESTAMO',
      `${client.first_name} ${client.last_name}: Capital S/${principal.toFixed(2)} + ${interest}% = S/${total.toFixed(2)} (S/${dailyQuota.toFixed(2)}/d)`
    );
    return json({ ok: true, id, total, dailyQuota, schedule }, 201);
  }

  // POST /api/app/loans/:id/refinance — Refinance active loan
  const refMatch = path.match(/^\/api\/app\/loans\/([^/]+)\/refinance$/);
  if (refMatch && method === 'POST') {
    const oldLoanId = refMatch[1];
    const body = await readJson(request);
    const oldLoan = await env.DB.prepare('SELECT * FROM loans WHERE id = ? AND company_id = ?')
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
    const newId = makeId('ln');
    const now = Date.now();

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

  // POST /api/app/payments — Idempotent payment via UNIQUE(company_id, mutation_id)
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

    const loan = await env.DB.prepare('SELECT * FROM loans WHERE id = ? AND company_id = ?')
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

    const payId = makeId('pay');
    const now = Date.now();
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
      // Handle concurrent duplicate mutationId hitting UNIQUE constraint in D1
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
      .bind(totalPaid, newStatus, Date.now(), p.loan_id, companyId)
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
      .bind(totalPaid, newStatus, Date.now(), p.loan_id, companyId)
      .run();
    await logAudit(env, companyId, session.user_id, 'ANULAR_PAGO', `Pago ${payId} anulado (S/ ${Number(p.amount).toFixed(2)})`);
    return json({ ok: true });
  }

  // POST /api/app/media/upload — Private R2 upload enforcing tenant quota & MIME validation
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
    if (isVideoSlot) {
      if (mime && !ALLOWED_VIDEO_TYPES.has(mime) && !mime.startsWith('video/')) {
        return badRequest('El video de confirmación debe ser un archivo de video válido (MP4/WebM/MOV).');
      }
      if (file.size > 25 * 1024 * 1024) return badRequest('El video no puede superar los 25 MB.');
    } else {
      if (mime && !ALLOWED_IMAGE_TYPES.has(mime) && !mime.startsWith('image/')) {
        return badRequest('Solo se permiten imágenes válidas (JPG, PNG, WebP).');
      }
      if (file.size > 8 * 1024 * 1024) return badRequest('La imagen no puede superar los 8 MB.');
    }
    if (file.size <= 0) return badRequest('El archivo está vacío.');

    // Enforce company storage_limit_mb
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

    // Replace existing slot if present so expediente stays clean
    const stmts = [];
    if (existingSlot) {
      stmts.push(env.DB.prepare('DELETE FROM media_files WHERE id = ? AND company_id = ?').bind(existingSlot.id, companyId));
    }
    stmts.push(
      env.DB.prepare(
        `INSERT INTO media_files (id, company_id, client_id, field_name, r2_key, mime_type, size_bytes, uploaded_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(mediaId, companyId, clientId, fieldName, r2Key, contentType, file.size, session.user_id, Date.now())
    );
    await env.DB.batch(stmts);

    if (existingSlot?.r2_key) {
      try {
        await env.MEDIA_BUCKET.delete(existingSlot.r2_key);
      } catch {}
    }

    return json({ ok: true, id: mediaId, fieldName, mimeType: contentType, sizeBytes: file.size, url: `/api/app/media/${mediaId}` }, 201);
  }

  // GET / DELETE /api/app/media/:id — Authenticated R2 delivery with HTTP Range support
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
