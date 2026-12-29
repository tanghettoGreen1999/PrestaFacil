/**
 * Secure Legacy JSON Backup Importer (Admin / Superadmin ONLY)
 * - Step 1: dry-run preview (per-entity deterministic idempotency keys, validates references, detects base64 media)
 * - Step 2: batched idempotent commit with concurrency lock, safe DNI-aware deduplication,
 *   exact 0% interest & total/quota math, and bulk loan balance recalculation.
 */

import { makeId, sha256Hex } from './crypto.js';
import {
  cleanText,
  roundMoney,
  isPositiveAmount,
  isValidDateStr,
  isValidTimeStr,
  isValidCoord,
  PAYMENT_METHODS,
} from './http.js';
import { getPeruDateStr, generate24Schedule, logAudit, touchCompanySync } from './db.js';

const MAX_CLIENTS = 5000;
const MAX_LOANS = 10000;
const MAX_PAYMENTS = 50000;
const BATCH_CHUNK_SIZE = 50;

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
  if (isoMatch && isValidDateStr(isoMatch[1])) return isoMatch[1];
  const dmyMatch = s.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (dmyMatch) {
    const candidate = `${dmyMatch[3]}-${dmyMatch[2]}-${dmyMatch[1]}`;
    if (isValidDateStr(candidate)) return candidate;
  }
  const parsed = Date.parse(s);
  if (Number.isFinite(parsed)) return getPeruDateStr(parsed);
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

function clientMatchKey(firstName, lastName) {
  return `${String(firstName || '').trim().toLowerCase()}|${String(lastName || '').trim().toLowerCase()}`;
}

async function entityKey(prefix, parts) {
  const h = (await sha256Hex(parts.join('|'))).slice(0, 16);
  return `imp_${prefix}_${h}`;
}

/**
 * Extracts normalized clients, loans, and payments from legacy backup JSON formats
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

  if (rawClients.length > MAX_CLIENTS || rawLoans.length > MAX_LOANS || rawPayments.length > MAX_PAYMENTS) {
    const err = new Error(
      `El respaldo supera los límites permitidos (máx ${MAX_CLIENTS} clientes, ${MAX_LOANS} préstamos, ${MAX_PAYMENTS} pagos). Divide el archivo en lotes más pequeños.`
    );
    err.status = 400;
    throw err;
  }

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
    const validGps = isValidCoord(lat, lng);

    const rawNotes = cleanText(c.notes ?? c.notas ?? '', 460);
    const notes =
      mediaCnt > 0 && !rawNotes.includes('[Pendiente subir fotos a R2]')
        ? cleanText(rawNotes ? `${rawNotes} [Pendiente subir fotos a R2]` : '[Pendiente subir fotos a R2]', 500)
        : rawNotes;

    const legacyId = String(c.id ?? c._id ?? `cli_${i}`);
    const dni = cleanText(c.dni ?? c.document ?? '', 20);
    const mutId = await entityKey('c', [legacyId, dni, first.toLowerCase(), last.toLowerCase()]);

    clients.push({
      mutId,
      legacyId,
      firstName: first,
      lastName: last,
      dni,
      phone: cleanText(c.phone ?? c.telefono ?? c.celular ?? '', 24),
      address: cleanText(c.address ?? c.direccion ?? '', 200),
      lat: validGps ? Number(lat) : null,
      lng: validGps ? Number(lng) : null,
      notes,
      hasPendingR2: mediaCnt > 0,
    });
  }

  const loans = [];
  for (let i = 0; i < rawLoans.length; i++) {
    const l = rawLoans[i];
    if (!l || typeof l !== 'object') continue;
    const principal = roundMoney(l.principal ?? l.capital ?? l.amount);
    if (!isPositiveAmount(principal, 1000000)) {
      warnings.push(`Préstamo #${i + 1} omitido (capital inválido).`);
      continue;
    }
    // Preserve explicit 0% interest instead of coercing 0 || 20 -> 20
    const rawInterest = roundMoney(l.interest ?? l.interes ?? 20);
    const interest = Math.min(300, Math.max(0, Number.isFinite(rawInterest) ? rawInterest : 20));
    const computedTotal = roundMoney(principal * (1 + interest / 100));
    const rawTotal = roundMoney(l.total ?? computedTotal);
    const finalTotal = isPositiveAmount(rawTotal, 4000000) ? rawTotal : computedTotal;
    const rawQuota = roundMoney(l.dailyQuota ?? l.daily_quota ?? l.cuotaDiaria ?? finalTotal / 24);
    const finalQuota = isPositiveAmount(rawQuota, 1000000) ? rawQuota : roundMoney(finalTotal / 24);
    const startDate = normalizeDate(l.startDate ?? l.start_date ?? l.fechaInicio, today);

    let schedule = Array.isArray(l.schedule) ? l.schedule : null;
    if (!schedule && typeof l.schedule_json === 'string') {
      try {
        schedule = JSON.parse(l.schedule_json);
      } catch {}
    }
    if (!Array.isArray(schedule) || schedule.length !== 24 || !schedule.every((d) => isValidDateStr(d))) {
      schedule = generate24Schedule(startDate);
    }

    const legacyId = String(l.id ?? l._id ?? `ln_${i}`);
    const legacyClientId = String(l.clientId ?? l.client_id ?? l.clienteId ?? '');
    const mutId = await entityKey('l', [legacyId, legacyClientId, startDate, principal.toFixed(2), finalTotal.toFixed(2)]);

    loans.push({
      mutId,
      legacyId,
      legacyClientId,
      principal,
      interest,
      total: finalTotal,
      dailyQuota: finalQuota,
      startDate,
      schedule,
      status: normalizeStatus(l.status ?? l.estado),
    });
  }

  const payments = [];
  for (let i = 0; i < rawPayments.length; i++) {
    const p = rawPayments[i];
    if (!p || typeof p !== 'object') continue;
    const amount = roundMoney(p.amount ?? p.monto);
    if (!isPositiveAmount(amount, 1000000)) {
      warnings.push(`Pago #${i + 1} omitido (monto inválido).`);
      continue;
    }
    const paidDate = normalizeDate(p.paidDate ?? p.paid_date ?? p.date ?? p.fecha, today);
    const rawTime = String(p.paidTime ?? p.paid_time ?? p.time ?? p.hora ?? '12:00').trim().slice(0, 5);
    const paidTime = isValidTimeStr(rawTime) ? rawTime : '12:00';
    const legacyId = String(p.id ?? p._id ?? `pay_${i}`);
    const legacyLoanId = String(p.loanId ?? p.loan_id ?? p.prestamoId ?? '');
    const legacyClientId = String(p.clientId ?? p.client_id ?? p.clienteId ?? '');
    const mutId = await entityKey('p', [legacyId, legacyLoanId, paidDate, paidTime, amount.toFixed(2)]);

    payments.push({
      mutId,
      legacyId,
      legacyLoanId,
      legacyClientId,
      amount,
      method: normalizeMethod(p.method ?? p.metodo),
      note: cleanText(p.note ?? p.nota ?? '', 200),
      paidDate,
      paidTime,
    });
  }

  const signature = JSON.stringify({
    c: clients.map((x) => x.mutId),
    l: loans.map((x) => x.mutId),
    p: payments.map((x) => x.mutId),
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

function buildClientLookupMaps(existingRows) {
  const dniToId = new Map();
  const nameToRecords = new Map();
  for (const c of existingRows || []) {
    const cleanDni = String(c.dni || '').trim();
    if (cleanDni) dniToId.set(cleanDni, c.id);
    const key = clientMatchKey(c.first_name, c.last_name);
    if (!nameToRecords.has(key)) nameToRecords.set(key, []);
    nameToRecords.get(key).push({ id: c.id, dni: cleanDni });
  }
  return { dniToId, nameToRecords };
}

/**
 * Matches an incoming client by DNI first; only falls back to name if NEITHER record has a conflicting DNI.
 */
function findMatchingExistingClient(c, dniToId, nameToRecords) {
  if (c.dni && dniToId.has(c.dni)) return dniToId.get(c.dni);
  const candidates = nameToRecords.get(clientMatchKey(c.firstName, c.lastName)) || [];
  for (const cand of candidates) {
    if (!c.dni || !cand.dni || c.dni === cand.dni) {
      return cand.id;
    }
  }
  return null;
}

async function runBatchedStatements(env, stmts) {
  for (let i = 0; i < stmts.length; i += BATCH_CHUNK_SIZE) {
    await env.DB.batch(stmts.slice(i, i + BATCH_CHUNK_SIZE));
  }
}

export async function previewJsonBackup(env, companyId, rawBackup) {
  const parsed = await parseBackupPayload(rawBackup);

  const [existingClientsRes, existingMutationsRes, existingPayMutsRes] = await Promise.all([
    env.DB.prepare('SELECT id, dni, first_name, last_name FROM clients WHERE company_id = ? AND deleted_at IS NULL')
      .bind(companyId)
      .all(),
    env.DB.prepare(`SELECT mutation_id, entity_id FROM mutations WHERE company_id = ? AND mutation_id LIKE 'imp_%'`)
      .bind(companyId)
      .all(),
    env.DB.prepare(`SELECT mutation_id FROM payments WHERE company_id = ? AND mutation_id LIKE 'imp_%'`)
      .bind(companyId)
      .all(),
  ]);

  const { dniToId, nameToRecords } = buildClientLookupMaps(existingClientsRes.results);
  const existingMuts = new Map();
  for (const r of existingMutationsRes.results || []) existingMuts.set(r.mutation_id, r.entity_id);
  const existingPayMuts = new Set((existingPayMutsRes.results || []).map((r) => r.mutation_id));

  const validLegacyClientIds = new Set();
  let clientsToCreate = 0;
  let clientsExisting = 0;
  for (const c of parsed.clients) {
    validLegacyClientIds.add(c.legacyId);
    const matched = existingMuts.has(c.mutId) || Boolean(findMatchingExistingClient(c, dniToId, nameToRecords));
    if (matched) clientsExisting++;
    else clientsToCreate++;
  }

  const validLegacyLoanIds = new Set();
  let loansToCreate = 0;
  let loansExisting = 0;
  let orphanedLoans = 0;
  for (const l of parsed.loans) {
    if (!validLegacyClientIds.has(l.legacyClientId) && !existingMuts.has(l.mutId)) {
      orphanedLoans++;
      continue;
    }
    validLegacyLoanIds.add(l.legacyId);
    if (existingMuts.has(l.mutId)) loansExisting++;
    else loansToCreate++;
  }

  let paymentsToCreate = 0;
  let paymentsExisting = 0;
  let orphanedPayments = 0;
  for (const p of parsed.payments) {
    if (!validLegacyLoanIds.has(p.legacyLoanId) && !existingPayMuts.has(p.mutId)) {
      orphanedPayments++;
      continue;
    }
    if (existingPayMuts.has(p.mutId)) paymentsExisting++;
    else paymentsToCreate++;
  }

  const warnings = [...parsed.warnings];
  if (orphanedLoans > 0) warnings.push(`${orphanedLoans} préstamo(s) sin cliente válido serán omitidos.`);
  if (orphanedPayments > 0) warnings.push(`${orphanedPayments} pago(s) sin préstamo válido serán omitidos.`);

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
      warnings: warnings.slice(0, 20),
    },
  };
}

export async function commitJsonBackup(env, session, companyId, rawBackup, targetCollectorId = null) {
  const parsed = await parseBackupPayload(rawBackup);
  const now = Date.now();

  let assignedCollector = null;
  if (targetCollectorId) {
    const col = await env.DB.prepare(
      `SELECT id FROM users WHERE id = ? AND company_id = ? AND role = 'collector' AND status = 'active'`
    )
      .bind(targetCollectorId, companyId)
      .first();
    if (!col) {
      const err = new Error('El cobrador destino no existe o está desactivado.');
      err.status = 400;
      throw err;
    }
    assignedCollector = col.id;
  }

  // Acquire atomic per-batch lock to block concurrent commits of the same backup
  const lockKey = `imp_lock_${parsed.batchHash}`;
  try {
    await env.DB.prepare(
      `INSERT INTO mutations (company_id, mutation_id, entity_type, entity_id, created_at)
       VALUES (?, ?, 'import_lock', ?, ?)`
    )
      .bind(companyId, lockKey, session.user_id, now)
      .run();
  } catch (err) {
    if (String(err?.message || '').includes('UNIQUE')) {
      const conflictErr = new Error('Este respaldo ya se encuentra en proceso de importación.');
      conflictErr.status = 409;
      throw conflictErr;
    }
    throw err;
  }

  try {
    // Preload existing clients & import mutations in 3 bulk queries (eliminates ~2,500+ N+1 SELECTs)
    const [existingClientsRes, existingMutationsRes, existingPayMutsRes] = await Promise.all([
      env.DB.prepare('SELECT id, dni, first_name, last_name FROM clients WHERE company_id = ? AND deleted_at IS NULL')
        .bind(companyId)
        .all(),
      env.DB.prepare(`SELECT mutation_id, entity_id FROM mutations WHERE company_id = ? AND mutation_id LIKE 'imp_%'`)
        .bind(companyId)
        .all(),
      env.DB.prepare(`SELECT mutation_id FROM payments WHERE company_id = ? AND mutation_id LIKE 'imp_%'`)
        .bind(companyId)
        .all(),
    ]);

    const { dniToId, nameToRecords } = buildClientLookupMaps(existingClientsRes.results);
    const existingMutMap = new Map();
    for (const r of existingMutationsRes.results || []) existingMutMap.set(r.mutation_id, r.entity_id);
    const existingPayMuts = new Set((existingPayMutsRes.results || []).map((r) => r.mutation_id));

    const legacyClientMap = new Map();
    const clientStmts = [];
    let clientsCreated = 0;
    let clientsMatched = 0;

    for (const c of parsed.clients) {
      const prevEntityId = existingMutMap.get(c.mutId);
      if (prevEntityId) {
        legacyClientMap.set(c.legacyId, prevEntityId);
        clientsMatched++;
        continue;
      }

      const matchedId = findMatchingExistingClient(c, dniToId, nameToRecords);
      if (matchedId) {
        legacyClientMap.set(c.legacyId, matchedId);
        clientStmts.push(
          env.DB.prepare(
            `INSERT OR IGNORE INTO mutations (company_id, mutation_id, entity_type, entity_id, created_at)
             VALUES (?, ?, 'client', ?, ?)`
          ).bind(companyId, c.mutId, matchedId, now)
        );
        existingMutMap.set(c.mutId, matchedId);
        clientsMatched++;
        continue;
      }

      const newId = makeId('cli');
      clientStmts.push(
        env.DB.prepare(
          `INSERT INTO clients (id, company_id, assigned_collector_id, dni, first_name, last_name, phone, address, lat, lng, notes, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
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
        ),
        env.DB.prepare(
          `INSERT OR IGNORE INTO mutations (company_id, mutation_id, entity_type, entity_id, created_at)
           VALUES (?, ?, 'client', ?, ?)`
        ).bind(companyId, c.mutId, newId, now)
      );
      legacyClientMap.set(c.legacyId, newId);
      existingMutMap.set(c.mutId, newId);
      if (c.dni) dniToId.set(c.dni, newId);
      const nk = clientMatchKey(c.firstName, c.lastName);
      if (!nameToRecords.has(nk)) nameToRecords.set(nk, []);
      nameToRecords.get(nk).push({ id: newId, dni: c.dni });
      clientsCreated++;
    }
    await runBatchedStatements(env, clientStmts);

    // Track which legacy loans have explicit payment rows in the backup
    const legacyLoansWithPayments = new Set(parsed.payments.map((p) => p.legacyLoanId));

    const legacyLoanMap = new Map();
    const loanToClientMap = new Map();
    const touchedLoanIds = new Set();
    const preservePaidNoPaymentLoans = new Set();
    const loanStmts = [];
    let loansCreated = 0;
    let loansSkipped = 0;

    for (const l of parsed.loans) {
      const prevLoanId = existingMutMap.get(l.mutId);
      const mappedClientId = legacyClientMap.get(l.legacyClientId);
      if (prevLoanId) {
        legacyLoanMap.set(l.legacyId, prevLoanId);
        if (mappedClientId) loanToClientMap.set(prevLoanId, mappedClientId);
        touchedLoanIds.add(prevLoanId);
        loansSkipped++;
        continue;
      }
      if (!mappedClientId) {
        loansSkipped++;
        continue;
      }

      const newLoanId = makeId('ln');
      // Preserve paid_amount = total for legacy paid-off loans whose individual payments were archived
      const isArchivedPaid = l.status === 'pagado' && !legacyLoansWithPayments.has(l.legacyId);
      const initialPaid = isArchivedPaid ? l.total : 0;
      if (isArchivedPaid) preservePaidNoPaymentLoans.add(newLoanId);

      loanStmts.push(
        env.DB.prepare(
          `INSERT INTO loans (id, company_id, client_id, principal, interest, total, daily_quota, paid_amount, start_date, schedule_json, status, approval_status, approved_by, approved_at, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved', ?, ?, ?, ?, ?)`
        ).bind(
          newLoanId,
          companyId,
          mappedClientId,
          l.principal,
          l.interest,
          l.total,
          l.dailyQuota,
          initialPaid,
          l.startDate,
          JSON.stringify(l.schedule),
          l.status,
          session.user_id,
          now,
          session.user_id,
          now,
          now
        ),
        env.DB.prepare(
          `INSERT OR IGNORE INTO mutations (company_id, mutation_id, entity_type, entity_id, created_at)
           VALUES (?, ?, 'loan', ?, ?)`
        ).bind(companyId, l.mutId, newLoanId, now)
      );
      legacyLoanMap.set(l.legacyId, newLoanId);
      loanToClientMap.set(newLoanId, mappedClientId);
      existingMutMap.set(l.mutId, newLoanId);
      touchedLoanIds.add(newLoanId);
      loansCreated++;
    }
    await runBatchedStatements(env, loanStmts);

    const payStmts = [];
    let paymentsCreated = 0;
    let paymentsSkipped = 0;
    const collectorForPays = assignedCollector || session.user_id;

    for (const p of parsed.payments) {
      const mappedLoanId = legacyLoanMap.get(p.legacyLoanId);
      if (!mappedLoanId) {
        paymentsSkipped++;
        continue;
      }
      const mappedClientId = legacyClientMap.get(p.legacyClientId) || loanToClientMap.get(mappedLoanId);
      if (!mappedClientId || existingPayMuts.has(p.mutId)) {
        paymentsSkipped++;
        continue;
      }

      const payId = makeId('pay');
      payStmts.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO payments (id, company_id, loan_id, client_id, collector_id, amount, method, note, paid_date, paid_time, mutation_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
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
          p.mutId,
          now
        )
      );
      existingPayMuts.add(p.mutId);
      touchedLoanIds.add(mappedLoanId);
      paymentsCreated++;
    }
    await runBatchedStatements(env, payStmts);

    // Bulk recalculate paid_amount and status for touched loans (chunked IN queries)
    const recalcIds = [...touchedLoanIds].filter((id) => !preservePaidNoPaymentLoans.has(id));
    const updateLoanStmts = [];
    for (let i = 0; i < recalcIds.length; i += 80) {
      const chunk = recalcIds.slice(i, i + 80);
      const placeholders = chunk.map(() => '?').join(',');
      const [sumsRes, loansRes] = await Promise.all([
        env.DB.prepare(
          `SELECT loan_id, COALESCE(SUM(amount), 0) AS s FROM payments WHERE company_id = ? AND loan_id IN (${placeholders}) GROUP BY loan_id`
        )
          .bind(companyId, ...chunk)
          .all(),
        env.DB.prepare(
          `SELECT id, total, status FROM loans WHERE company_id = ? AND id IN (${placeholders})`
        )
          .bind(companyId, ...chunk)
          .all(),
      ]);
      const sumByLoan = new Map((sumsRes.results || []).map((r) => [r.loan_id, roundMoney(r.s || 0)]));
      for (const lr of loansRes.results || []) {
        const paidSum = sumByLoan.get(lr.id) || 0;
        const nextStatus =
          lr.status === 'refinanciado'
            ? 'refinanciado'
            : paidSum >= Number(lr.total) - 0.01
              ? 'pagado'
              : 'activo';
        updateLoanStmts.push(
          env.DB.prepare('UPDATE loans SET paid_amount = ?, status = ?, updated_at = ? WHERE id = ? AND company_id = ?').bind(
            paidSum,
            nextStatus,
            now,
            lr.id,
            companyId
          )
        );
      }
    }
    await runBatchedStatements(env, updateLoanStmts);
    await touchCompanySync(env, companyId, now);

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
  } finally {
    // Release lock so future incremental backups can run cleanly
    await env.DB.prepare('DELETE FROM mutations WHERE company_id = ? AND mutation_id = ?')
      .bind(companyId, lockKey)
      .run()
      .catch(() => {});
  }
}
