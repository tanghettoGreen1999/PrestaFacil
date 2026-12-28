/**
 * Secure Legacy JSON Backup Importer (Admin / Superadmin ONLY)
 * - Step 1: dry-run preview (counts new vs existing, detects base64/video media to omit)
 * - Step 2: idempotent commit using deterministic mutation_id (`imp_<hash>_<idx>`)
 * - Always scopes to target company_id, never writes base64/videos into D1,
 *   recalculates paid_amount & loan status from real payments.
 */

import { makeId, sha256Hex } from './crypto.js';
import { cleanText, roundMoney, isValidDateStr, isValidCoord, PAYMENT_METHODS } from './http.js';
import { getPeruDateStr, generate24Schedule, checkMutation, recordMutation, logAudit } from './db.js';

const BASE64_MEDIA_FIELDS = new Set([
  'photoProfile',
  'photoDniFront',
  'photoDniBack',
  'photoUtility',
  'photoExterior',
  'photoInterior',
  'confirmationVideo',
  'videoConfirm',
  'video',
  'avatar',
  'photo',
  'photos',
  'media',
]);

function isDataMediaString(val) {
  return typeof val === 'string' && (val.startsWith('data:image/') || val.startsWith('data:video/'));
}

function normalizeDate(val, fallback) {
  if (!val) return fallback;
  const s = String(val).trim();
  if (isValidDateStr(s)) return s;
  const isoMatch = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoMatch) return isoMatch[1];
  const dmyMatch = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (dmyMatch) return `${dmyMatch[3]}-${dmyMatch[2]}-${dmyMatch[1]}`;
  const parsed = Date.parse(s);
  if (Number.isFinite(parsed)) return new Date(parsed).toISOString().slice(0, 10);
  return fallback;
}

function normalizeNameParts(raw) {
  let first = cleanText(raw.firstName ?? raw.first_name ?? raw.nombres ?? '', 80);
  let last = cleanText(raw.lastName ?? raw.last_name ?? raw.apellidos ?? '', 80);
  if (!first && !last) {
    const full = cleanText(raw.name ?? raw.fullName ?? raw.full_name ?? raw.nombre ?? '', 140);
    const parts = full.split(/\s+/).filter(Boolean);
    first = parts[0] || '';
    last = parts.slice(1).join(' ') || 'Sin apellido';
  } else if (first && !last) {
    last = '—';
  } else if (!first && last) {
    first = last;
    last = '—';
  }
  return { first, last };
}

function countEmbeddedMedia(rawObj) {
  let count = 0;
  if (!rawObj || typeof rawObj !== 'object') return 0;
  for (const [key, val] of Object.entries(rawObj)) {
    if (!val) continue;
    const isKnownKey = BASE64_MEDIA_FIELDS.has(key);
    if (typeof val === 'string') {
      if (isDataMediaString(val) || (isKnownKey && val.length > 500)) count++;
    } else if (Array.isArray(val)) {
      count += val.filter((x) => isDataMediaString(x) || (isKnownKey && typeof x === 'string' && x.length > 200)).length;
    } else if (typeof val === 'object') {
      count += Object.values(val).filter(
        (x) => isDataMediaString(x) || (isKnownKey && typeof x === 'string' && x.length > 200)
      ).length;
    }
  }
  return count;
}

function normalizeStatus(rawStatus) {
  const s = String(rawStatus || 'activo').trim().toLowerCase();
  if (['pagado', 'paid', 'cancelado', 'liquidado', 'completado'].includes(s)) return 'pagado';
  if (['refinanciado', 'refinanced'].includes(s)) return 'refinanciado';
  return 'activo';
}

function normalizeMethod(rawMethod) {
  const m = String(rawMethod || 'Efectivo').trim();
  if (PAYMENT_METHODS.has(m)) return m;
  const low = m.toLowerCase();
  if (low.includes('yape')) return 'Yape';
  if (low.includes('plin')) return 'Plin';
  return 'Efectivo';
}

/**
 * Extracts normalized clients, loans, and payments from various backup JSON formats
 */
export async function parseBackupPayload(rawBackup) {
  const today = getPeruDateStr();
  const root = rawBackup?.data && typeof rawBackup.data === 'object' ? rawBackup.data : rawBackup || {};

  const rawClients = Array.isArray(root.clients)
    ? root.clients
    : Array.isArray(root.clientes)
      ? root.clientes
      : [];
  const rawLoans = Array.isArray(root.loans)
    ? root.loans
    : Array.isArray(root.prestamos)
      ? root.prestamos
      : [];
  const rawPayments = Array.isArray(root.payments)
    ? root.payments
    : Array.isArray(root.pagos)
      ? root.pagos
      : [];

  let skippedMediaCount = 0;
  let pendingR2Clients = 0;
  const warnings = [];

  const clients = [];
  for (let i = 0; i < rawClients.length; i++) {
    const c = rawClients[i];
    if (!c || typeof c !== 'object') continue;
    const mediaCnt = countEmbeddedMedia(c);
    if (mediaCnt > 0) {
      skippedMediaCount += mediaCnt;
      pendingR2Clients++;
    }
    const { first, last } = normalizeNameParts(c);
    if (!first) {
      warnings.push(`Cliente #${i + 1} omitido por falta de nombre.`);
      continue;
    }
    const lat = c.lat ?? c.latitude ?? c.gps?.lat;
    const lng = c.lng ?? c.longitude ?? c.gps?.lng;
    const validGps = lat !== undefined && lng !== undefined && isValidCoord(lat, lng);

    clients.push({
      legacyId: String(c.id ?? c._id ?? `cli_${i}`),
      firstName: first,
      lastName: last,
      dni: cleanText(c.dni ?? c.document ?? '', 20),
      phone: cleanText(c.phone ?? c.telefono ?? c.celular ?? '', 24),
      address: cleanText(c.address ?? c.direccion ?? '', 200),
      lat: validGps ? Number(lat) : null,
      lng: validGps ? Number(lng) : null,
      notes: cleanText(c.notes ?? c.notas ?? (mediaCnt > 0 ? '[Pendiente subir fotos a R2]' : ''), 500),
      hasPendingR2: mediaCnt > 0,
    });
  }

  const loans = [];
  for (let i = 0; i < rawLoans.length; i++) {
    const l = rawLoans[i];
    if (!l || typeof l !== 'object') continue;
    const principal = roundMoney(l.principal ?? l.capital ?? l.amount ?? 0);
    if (!Number.isFinite(principal) || principal <= 0) {
      warnings.push(`Préstamo #${i + 1} omitido (capital inválido).`);
      continue;
    }
    const interest = Math.min(300, Math.max(0, roundMoney(l.interest ?? l.interes ?? 20) || 20));
    const total = roundMoney(l.total ?? principal * (1 + interest / 100));
    const dailyQuota = roundMoney(l.dailyQuota ?? l.daily_quota ?? l.cuotaDiaria ?? total / 24);
    const startDate = normalizeDate(l.startDate ?? l.start_date ?? l.fechaInicio, today);
    let schedule = Array.isArray(l.schedule) ? l.schedule : null;
    if (!schedule && typeof l.schedule_json === 'string') {
      try {
        schedule = JSON.parse(l.schedule_json);
      } catch {}
    }
    if (!Array.isArray(schedule) || schedule.length < 24) {
      schedule = generate24Schedule(startDate);
    }

    loans.push({
      legacyId: String(l.id ?? l._id ?? `ln_${i}`),
      legacyClientId: String(l.clientId ?? l.client_id ?? l.clienteId ?? ''),
      principal,
      interest,
      total: total > 0 ? total : roundMoney(principal * (1 + interest / 100)),
      dailyQuota: dailyQuota > 0 ? dailyQuota : roundMoney(total / 24),
      startDate,
      schedule,
      status: normalizeStatus(l.status ?? l.estado),
    });
  }

  const payments = [];
  for (let i = 0; i < rawPayments.length; i++) {
    const p = rawPayments[i];
    if (!p || typeof p !== 'object') continue;
    const amount = roundMoney(p.amount ?? p.monto ?? 0);
    if (!Number.isFinite(amount) || amount <= 0) {
      warnings.push(`Pago #${i + 1} omitido (monto <= 0).`);
      continue;
    }
    const paidDate = normalizeDate(p.paidDate ?? p.paid_date ?? p.date ?? p.fecha, today);
    const rawTime = String(p.paidTime ?? p.paid_time ?? p.time ?? p.hora ?? '12:00').trim();
    const paidTime = /^\d{2}:\d{2}/.test(rawTime) ? rawTime.slice(0, 5) : '12:00';

    payments.push({
      legacyId: String(p.id ?? p._id ?? `pay_${i}`),
      legacyLoanId: String(p.loanId ?? p.loan_id ?? p.prestamoId ?? ''),
      legacyClientId: String(p.clientId ?? p.client_id ?? p.clienteId ?? ''),
      amount,
      method: normalizeMethod(p.method ?? p.metodo),
      note: cleanText(p.note ?? p.nota ?? '', 200),
      paidDate,
      paidTime,
    });
  }

  // Deterministic batch hash based on normalized structural signature (ignoring base64 noise)
  const signature = JSON.stringify({
    c: clients.map((x) => [x.legacyId, x.dni, x.firstName, x.lastName]),
    l: loans.map((x) => [x.legacyId, x.legacyClientId, x.principal, x.startDate]),
    p: payments.map((x) => [x.legacyId, x.legacyLoanId, x.amount, x.paidDate, x.paidTime]),
  });
  const batchHash = (await sha256Hex(signature)).slice(0, 12);

  return {
    batchHash,
    clients,
    loans,
    payments,
    skippedMediaCount,
    pendingR2Clients,
    warnings: warnings.slice(0, 20),
  };
}

function clientMatchKey(firstName, lastName) {
  return `${String(firstName || '').trim().toLowerCase()}|${String(lastName || '').trim().toLowerCase()}`;
}

export async function previewJsonBackup(env, companyId, rawBackup) {
  const parsed = await parseBackupPayload(rawBackup);

  const [existingClientsRes, existingMutationsRes, existingPayMutsRes] = await Promise.all([
    env.DB.prepare('SELECT id, dni, first_name, last_name FROM clients WHERE company_id = ? AND deleted_at IS NULL')
      .bind(companyId)
      .all(),
    env.DB.prepare(`SELECT mutation_id FROM mutations WHERE company_id = ? AND mutation_id LIKE ?`)
      .bind(companyId, `imp_${parsed.batchHash}_%`)
      .all()
      .catch(() => ({ results: [] })),
    env.DB.prepare(`SELECT mutation_id FROM payments WHERE company_id = ? AND mutation_id LIKE ?`)
      .bind(companyId, `imp_${parsed.batchHash}_%`)
      .all(),
  ]);

  const existingDnis = new Set();
  const existingNames = new Set();
  for (const c of existingClientsRes.results || []) {
    if (c.dni) existingDnis.add(String(c.dni).trim());
    existingNames.add(clientMatchKey(c.first_name, c.last_name));
  }
  const existingMuts = new Set([
    ...(existingMutationsRes.results || []).map((r) => r.mutation_id),
    ...(existingPayMutsRes.results || []).map((r) => r.mutation_id),
  ]);

  let clientsToCreate = 0;
  let clientsExisting = 0;
  parsed.clients.forEach((c, idx) => {
    const mutId = `imp_${parsed.batchHash}_c${idx}`;
    const matched = existingMuts.has(mutId) || (c.dni && existingDnis.has(c.dni)) || existingNames.has(clientMatchKey(c.firstName, c.lastName));
    if (matched) clientsExisting++;
    else clientsToCreate++;
  });

  let loansToCreate = 0;
  let loansExisting = 0;
  parsed.loans.forEach((_, idx) => {
    if (existingMuts.has(`imp_${parsed.batchHash}_l${idx}`)) loansExisting++;
    else loansToCreate++;
  });

  let paymentsToCreate = 0;
  let paymentsExisting = 0;
  parsed.payments.forEach((_, idx) => {
    if (existingMuts.has(`imp_${parsed.batchHash}_p${idx}`)) paymentsExisting++;
    else paymentsToCreate++;
  });

  return {
    batchHash: parsed.batchHash,
    summary: {
      clientsTotal: parsed.clients.length,
      clientsToCreate,
      clientsExisting,
      loansTotal: parsed.loans.length,
      loansToCreate,
      loansExisting,
      paymentsTotal: parsed.payments.length,
      paymentsToCreate,
      paymentsExisting,
      skippedMediaCount: parsed.skippedMediaCount,
      pendingR2Clients: parsed.pendingR2Clients,
      warnings: parsed.warnings,
    },
  };
}

export async function commitJsonBackup(env, session, companyId, rawBackup, targetCollectorId = null) {
  const parsed = await parseBackupPayload(rawBackup);
  const now = Date.now();

  let assignedCollector = null;
  if (targetCollectorId) {
    const col = await env.DB.prepare(
      `SELECT id FROM users WHERE id = ? AND company_id = ? AND role = 'collector'`
    )
      .bind(targetCollectorId, companyId)
      .first();
    if (col) assignedCollector = col.id;
  }

  // Load existing clients for matching by DNI or full name
  const existingClientsRes = await env.DB.prepare(
    'SELECT id, dni, first_name, last_name FROM clients WHERE company_id = ? AND deleted_at IS NULL'
  )
    .bind(companyId)
    .all();

  const dniToId = new Map();
  const nameToId = new Map();
  for (const c of existingClientsRes.results || []) {
    if (c.dni) dniToId.set(String(c.dni).trim(), c.id);
    nameToId.set(clientMatchKey(c.first_name, c.last_name), c.id);
  }

  const legacyClientMap = new Map();
  let clientsCreated = 0;
  let clientsMatched = 0;

  for (let i = 0; i < parsed.clients.length; i++) {
    const c = parsed.clients[i];
    const mutId = `imp_${parsed.batchHash}_c${i}`;
    const prevMut = await checkMutation(env, companyId, mutId);
    if (prevMut?.entity_id) {
      legacyClientMap.set(c.legacyId, prevMut.entity_id);
      clientsMatched++;
      continue;
    }

    const matchByDni = c.dni ? dniToId.get(c.dni) : null;
    const matchByName = nameToId.get(clientMatchKey(c.firstName, c.lastName));
    if (matchByDni || matchByName) {
      const existingId = matchByDni || matchByName;
      legacyClientMap.set(c.legacyId, existingId);
      clientsMatched++;
      continue;
    }

    const newId = makeId('cli');
    await env.DB.prepare(
      `INSERT INTO clients (id, company_id, assigned_collector_id, dni, first_name, last_name, phone, address, lat, lng, notes, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        newId,
        companyId,
        assignedCollector,
        c.dni,
        c.firstName,
        c.lastName,
        c.phone,
        c.address,
        c.lat,
        c.lng,
        c.notes,
        now,
        now
      )
      .run();
    await recordMutation(env, companyId, mutId, 'client', newId);
    legacyClientMap.set(c.legacyId, newId);
    if (c.dni) dniToId.set(c.dni, newId);
    nameToId.set(clientMatchKey(c.firstName, c.lastName), newId);
    clientsCreated++;
  }

  const legacyLoanMap = new Map();
  const loanToClientMap = new Map();
  const touchedLoanIds = new Set();
  let loansCreated = 0;
  let loansSkipped = 0;

  for (let i = 0; i < parsed.loans.length; i++) {
    const l = parsed.loans[i];
    const mutId = `imp_${parsed.batchHash}_l${i}`;
    const prevMut = await checkMutation(env, companyId, mutId);
    const mappedClientId = legacyClientMap.get(l.legacyClientId);
    if (prevMut?.entity_id) {
      legacyLoanMap.set(l.legacyId, prevMut.entity_id);
      if (mappedClientId) loanToClientMap.set(prevMut.entity_id, mappedClientId);
      touchedLoanIds.add(prevMut.entity_id);
      loansSkipped++;
      continue;
    }
    if (!mappedClientId) {
      loansSkipped++;
      continue;
    }

    const newLoanId = makeId('ln');
    await env.DB.prepare(
      `INSERT INTO loans (id, company_id, client_id, principal, interest, total, daily_quota, paid_amount, start_date, schedule_json, status, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        newLoanId,
        companyId,
        mappedClientId,
        l.principal,
        l.interest,
        l.total,
        l.dailyQuota,
        l.startDate,
        JSON.stringify(l.schedule),
        l.status,
        session.user_id,
        now,
        now
      )
      .run();
    await recordMutation(env, companyId, mutId, 'loan', newLoanId);
    legacyLoanMap.set(l.legacyId, newLoanId);
    loanToClientMap.set(newLoanId, mappedClientId);
    touchedLoanIds.add(newLoanId);
    loansCreated++;
  }

  let paymentsCreated = 0;
  let paymentsSkipped = 0;
  const collectorForPays = assignedCollector || session.user_id;

  for (let i = 0; i < parsed.payments.length; i++) {
    const p = parsed.payments[i];
    const mutId = `imp_${parsed.batchHash}_p${i}`;
    const mappedLoanId = legacyLoanMap.get(p.legacyLoanId);
    if (!mappedLoanId) {
      paymentsSkipped++;
      continue;
    }
    const mappedClientId = legacyClientMap.get(p.legacyClientId) || loanToClientMap.get(mappedLoanId);
    if (!mappedClientId) {
      paymentsSkipped++;
      continue;
    }

    const dup = await env.DB.prepare('SELECT id FROM payments WHERE company_id = ? AND mutation_id = ?')
      .bind(companyId, mutId)
      .first();
    if (dup) {
      paymentsSkipped++;
      continue;
    }

    const payId = makeId('pay');
    await env.DB.prepare(
      `INSERT INTO payments (id, company_id, loan_id, client_id, collector_id, amount, method, note, paid_date, paid_time, mutation_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        payId,
        companyId,
        mappedLoanId,
        mappedClientId,
        collectorForPays,
        p.amount,
        p.method,
        p.note,
        p.paidDate,
        p.paidTime,
        mutId,
        now
      )
      .run();
    touchedLoanIds.add(mappedLoanId);
    paymentsCreated++;
  }

  // Recalculate paid_amount and status for every affected loan directly from D1 payments
  for (const loanId of touchedLoanIds) {
    const [sumRow, loanRow] = await Promise.all([
      env.DB.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM payments WHERE company_id = ? AND loan_id = ?')
        .bind(companyId, loanId)
        .first(),
      env.DB.prepare('SELECT total, status FROM loans WHERE company_id = ? AND id = ?')
        .bind(companyId, loanId)
        .first(),
    ]);
    if (!loanRow) continue;
    const paidSum = roundMoney(sumRow?.s || 0);
    const nextStatus =
      loanRow.status === 'refinanciado'
        ? 'refinanciado'
        : paidSum >= Number(loanRow.total) - 0.01
          ? 'pagado'
          : 'activo';
    await env.DB.prepare('UPDATE loans SET paid_amount = ?, status = ?, updated_at = ? WHERE id = ? AND company_id = ?')
      .bind(paidSum, nextStatus, now, loanId, companyId)
      .run();
  }

  const summary = {
    batchHash: parsed.batchHash,
    clientsCreated,
    clientsMatched,
    loansCreated,
    loansSkipped,
    paymentsCreated,
    paymentsSkipped,
    skippedMediaCount: parsed.skippedMediaCount,
    pendingR2Clients: parsed.pendingR2Clients,
  };

  await logAudit(
    env,
    companyId,
    session.user_id,
    'IMPORTAR_RESPALDO_JSON',
    `Lote ${parsed.batchHash}: +${clientsCreated} clientes (${clientsMatched} exist.), +${loansCreated} préstamos, +${paymentsCreated} pagos (${parsed.skippedMediaCount} fotos base64 omitidas para R2)`
  );

  return summary;
}
