/**
 * Company Admin routes — Strictly scoped by session.company_id
 * Executive Overview (approved loans only, real expenses, 7-day week), Collector Dossier,
 * PIN Reset, Activity Feed, Soft-Delete Trash/Restore, and Secure JSON Backup Importer.
 * (Cuadre de Caja / cash_closures completely removed per product specification.)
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
  roundMoney,
  isPositiveAmount,
  isValidDateStr,
  isValidTimeStr,
  csvEscape,
  escapeSqlLike,
  decodePathParam,
  SECURITY_HEADERS,
} from '../lib/http.js';
import { logAudit, getPeruDateStr, computeLoanOverdueInfo, computePinStatus, touchCompanySync } from '../lib/db.js';
import { previewJsonBackup, commitJsonBackup } from '../lib/importer.js';

const LIVE_GPS_WINDOW_MS = 15 * 60 * 1000;
const MAX_IMPORT_BODY_BYTES = 10 * 1024 * 1024; // 10 MB

export async function handleAdminRoutes(path, method, request, env, session) {
  if (!path.startsWith('/api/admin/')) return null;

  // Secure JSON backup importer: allowed for admin AND superadmin (strictly forbidden for collector!)
  if (path === '/api/admin/import/preview' && method === 'POST') {
    if (!['admin', 'superadmin'].includes(session.role)) {
      return forbidden('Solo administradores pueden importar respaldos JSON.');
    }
    const body = await readJson(request, MAX_IMPORT_BODY_BYTES);
    if (body.__payloadTooLarge) return json({ ok: false, error: 'El respaldo JSON supera el límite de 10 MB.' }, 413);
    const targetCompanyId = session.role === 'superadmin' ? cleanText(body.companyId, 64) : session.company_id;
    if (!targetCompanyId) return badRequest('Empresa destino requerida.');
    if (session.role === 'superadmin') {
      const cmp = await env.DB.prepare('SELECT id FROM companies WHERE id = ?').bind(targetCompanyId).first();
      if (!cmp) return notFound('Empresa destino no encontrada.');
    }
    if (!body.backup || typeof body.backup !== 'object') {
      return badRequest('Archivo de respaldo JSON inválido.');
    }
    try {
      const preview = await previewJsonBackup(env, targetCompanyId, body.backup);
      return json({ ok: true, ...preview });
    } catch (err) {
      if (err?.status) return json({ ok: false, error: err.message }, err.status);
      throw err;
    }
  }

  if (path === '/api/admin/import/commit' && method === 'POST') {
    if (!['admin', 'superadmin'].includes(session.role)) {
      return forbidden('Solo administradores pueden importar respaldos JSON.');
    }
    const body = await readJson(request, MAX_IMPORT_BODY_BYTES);
    if (body.__payloadTooLarge) return json({ ok: false, error: 'El respaldo JSON supera el límite de 10 MB.' }, 413);
    const targetCompanyId = session.role === 'superadmin' ? cleanText(body.companyId, 64) : session.company_id;
    if (!targetCompanyId) return badRequest('Empresa destino requerida.');
    if (session.role === 'superadmin') {
      const cmp = await env.DB.prepare('SELECT id FROM companies WHERE id = ?').bind(targetCompanyId).first();
      if (!cmp) return notFound('Empresa destino no encontrada.');
    }
    if (!body.backup || typeof body.backup !== 'object') {
      return badRequest('Archivo de respaldo JSON inválido.');
    }
    const targetCollectorId = cleanText(body.collectorId || '', 64) || null;
    try {
      const summary = await commitJsonBackup(env, session, targetCompanyId, body.backup, targetCollectorId);
      return json({ ok: true, summary }, 201);
    } catch (err) {
      if (err?.status) return json({ ok: false, error: err.message }, err.status);
      throw err;
    }
  }

  if (session.role !== 'admin') return forbidden('Requiere rol administrador de empresa.');

  const companyId = session.company_id;
  if (!companyId) return forbidden('Administrador sin empresa asignada.');
  const today = getPeruDateStr();
  const now = Date.now();
  const url = new URL(request.url);

  // GET /api/admin/overview
  if (path === '/api/admin/overview' && method === 'GET') {
    const [
      company,
      kpis,
      activeLoansRes,
      byColRes,
      methodsRes,
      expensesRes,
      auditsRes,
      locsRes,
    ] = await Promise.all([
      env.DB.prepare('SELECT id, name, status, max_collectors, storage_limit_mb FROM companies WHERE id = ?')
        .bind(companyId)
        .first(),
      env.DB.prepare(
        `SELECT
           (SELECT ROUND(COALESCE(SUM(amount), 0), 2) FROM payments WHERE company_id = ? AND paid_date = ?) AS collected_today,
           (SELECT COUNT(*) FROM payments WHERE company_id = ? AND paid_date = ?) AS payments_today,
           (SELECT ROUND(COALESCE(SUM(l.principal), 0), 2)
              FROM loans l JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
              WHERE l.company_id = ? AND l.start_date = ? AND l.deleted_at IS NULL AND c.deleted_at IS NULL
                AND COALESCE(l.approval_status, 'approved') = 'approved') AS disbursed_today,
           (SELECT ROUND(COALESCE(SUM(amount), 0), 2) FROM expenses WHERE company_id = ? AND expense_date = ?) AS expenses_today,
           (SELECT ROUND(COALESCE(SUM(MAX(0, l.total - l.paid_amount)), 0), 2)
              FROM loans l JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
              WHERE l.company_id = ? AND l.status = 'activo' AND COALESCE(l.approval_status, 'approved') = 'approved'
                AND l.deleted_at IS NULL AND c.deleted_at IS NULL) AS street_balance,
           (SELECT ROUND(COALESCE(SUM(l.daily_quota), 0), 2)
              FROM loans l JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
              WHERE l.company_id = ? AND l.status = 'activo' AND COALESCE(l.approval_status, 'approved') = 'approved'
                AND l.deleted_at IS NULL AND c.deleted_at IS NULL) AS daily_goal_total,
           (SELECT COUNT(*) FROM clients WHERE company_id = ? AND deleted_at IS NULL) AS clients_count,
           (SELECT COUNT(*)
              FROM loans l JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
              WHERE l.company_id = ? AND l.status = 'activo' AND COALESCE(l.approval_status, 'approved') = 'approved'
                AND l.deleted_at IS NULL AND c.deleted_at IS NULL) AS active_loans_count,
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
         WHERE l.company_id = ? AND l.status = 'activo' AND COALESCE(l.approval_status, 'approved') = 'approved'
           AND l.deleted_at IS NULL AND c.deleted_at IS NULL`
      )
        .bind(companyId)
        .all(),
      env.DB.prepare(
        `SELECT u.id, u.full_name, u.username,
                CASE WHEN u.pin_hash IS NOT NULL THEN 1 ELSE 0 END AS has_pin,
                u.pin_locked_until,
                ROUND(COALESCE(SUM(CASE WHEN p.paid_date = ? THEN p.amount ELSE 0 END), 0), 2) AS collected_today,
                ROUND(COALESCE(SUM(CASE WHEN p.paid_date = ? AND p.method = 'Efectivo' THEN p.amount ELSE 0 END), 0), 2) AS cash_today,
                ROUND(COALESCE(SUM(CASE WHEN p.paid_date = ? AND p.method = 'Yape' THEN p.amount ELSE 0 END), 0), 2) AS yape_today,
                ROUND(COALESCE(SUM(CASE WHEN p.paid_date = ? AND p.method = 'Plin' THEN p.amount ELSE 0 END), 0), 2) AS plin_today,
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
        `SELECT method, ROUND(COALESCE(SUM(amount), 0), 2) AS total, COUNT(*) AS count
         FROM payments
         WHERE company_id = ? AND paid_date = ?
         GROUP BY method`
      )
        .bind(companyId, today)
        .all(),
      env.DB.prepare('SELECT * FROM expenses WHERE company_id = ? ORDER BY created_at DESC LIMIT 40')
        .bind(companyId)
        .all(),
      env.DB.prepare(
        `SELECT a.*, u.username, u.full_name
         FROM audit_logs a
         LEFT JOIN users u ON u.id = a.user_id AND u.company_id = a.company_id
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
      const pinStatus = computePinStatus(bc, now);
      return {
        id: bc.id,
        full_name: bc.full_name,
        username: bc.username,
        collected_today: collected,
        cash_today: roundMoney(bc.cash_today || 0),
        yape_today: roundMoney(bc.yape_today || 0),
        plin_today: roundMoney(bc.plin_today || 0),
        payments_today: bc.payments_today || 0,
        daily_goal: goal,
        goal_pct: goal > 0 ? Math.min(100, Math.round((collected / goal) * 100)) : 0,
        overdue_count: overdueByCollector.get(bc.id) || 0,
        pin_status: pinStatus,
      };
    });

    const alerts = [];
    if (severeOverdueClients.length > 0) {
      severeOverdueClients.sort((a, b) => b.overdueDays - a.overdueDays);
      alerts.push({
        level: 'danger',
        title: `${severeOverdueClients.length} crédito(s) con ≥3 días de mora`,
        detail: `Mayor atraso: ${severeOverdueClients[0].clientName} (${severeOverdueClients[0].overdueDays}d)`,
      });
    }
    const storageMb = Number(kpis?.storage_bytes || 0) / 1048576;
    const storageLimit = Number(company?.storage_limit_mb || 500);
    if (storageLimit > 0 && storageMb / storageLimit >= 0.8) {
      alerts.push({
        level: 'warning',
        title: 'Uso de servidor cerca del límite',
        detail: `${storageMb.toFixed(1)} MB usados de ${storageLimit} MB`,
      });
    }
    const locations = (locsRes.results || []).map((l) => ({
      ...l,
      is_live: now - Number(l.updated_at || 0) <= LIVE_GPS_WINDOW_MS,
    }));
    const recentGpsIds = new Set(locations.filter((l) => l.is_live).map((l) => l.user_id));
    const offlineCols = byCollector.filter((c) => !recentGpsIds.has(c.id));
    if (byCollector.length > 0 && offlineCols.length > 0) {
      alerts.push({
        level: 'info',
        title: `${offlineCols.length} cobrador(es) sin señal GPS reciente`,
        detail: offlineCols.slice(0, 3).map((c) => c.full_name).join(', '),
      });
    }

    const methodTotals = { Efectivo: 0, Yape: 0, Plin: 0 };
    for (const m of methodsRes.results || []) {
      if (m.method && Object.prototype.hasOwnProperty.call(methodTotals, m.method)) {
        methodTotals[m.method] = roundMoney(m.total || 0);
      }
    }
    const collectedTodayVal = roundMoney(kpis?.collected_today || 0);
    const disbursedTodayVal = roundMoney(kpis?.disbursed_today || 0);
    const expensesTodayVal = roundMoney(kpis?.expenses_today || 0);
    const netCashTodayVal = roundMoney(collectedTodayVal - disbursedTodayVal - expensesTodayVal);

    // Multi-period real profitability (Hoy / Semana 7 días / Mes) including real operating expenses
    let interestEarnedToday = 0;
    let principalRecoveredToday = 0;
    let profitability = null;
    try {
      const [ty, tm, td] = today.split('-').map(Number);
      const todayUtc = new Date(Date.UTC(ty, tm - 1, td));
      const dow = todayUtc.getUTCDay();
      const diffToMon = dow === 0 ? -6 : 1 - dow;
      const monUtc = new Date(Date.UTC(ty, tm - 1, td + diffToMon));
      const fmtYmd = (d) =>
        `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
      const weekStart = fmtYmd(monUtc);
      const monthStart = `${ty}-${String(tm).padStart(2, '0')}-01`;
      const earliestDate = weekStart < monthStart ? weekStart : monthStart;
      const trendStart = fmtYmd(new Date(Date.UTC(ty, tm - 1, td - 10)));
      const queryStart = trendStart < earliestDate ? trendStart : earliestDate;

      const [payDailyRes, loanDailyRes, expDailyRes] = await Promise.all([
        env.DB.prepare(
          `SELECT p.paid_date AS dt,
                  COALESCE(SUM(p.amount), 0) AS collected,
                  COALESCE(SUM(CASE WHEN l.total > 0 THEN p.amount * ((l.total - l.principal) / l.total) ELSE 0 END), 0) AS int_earned,
                  COALESCE(SUM(CASE WHEN l.total > 0 THEN p.amount * (l.principal / l.total) ELSE p.amount END), 0) AS prin_rec
           FROM payments p
           LEFT JOIN loans l ON l.id = p.loan_id AND l.company_id = p.company_id
           WHERE p.company_id = ? AND p.paid_date >= ? AND p.paid_date <= ?
           GROUP BY p.paid_date`
        )
          .bind(companyId, queryStart, today)
          .all(),
        env.DB.prepare(
          `SELECT l.start_date AS dt, COALESCE(SUM(l.principal), 0) AS total
           FROM loans l
           JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
           WHERE l.company_id = ? AND l.start_date >= ? AND l.start_date <= ?
             AND l.deleted_at IS NULL AND c.deleted_at IS NULL
             AND COALESCE(l.approval_status, 'approved') = 'approved'
           GROUP BY l.start_date`
        )
          .bind(companyId, queryStart, today)
          .all(),
        env.DB.prepare(
          `SELECT expense_date AS dt, COALESCE(SUM(amount), 0) AS total
           FROM expenses
           WHERE company_id = ? AND expense_date >= ? AND expense_date <= ?
           GROUP BY expense_date`
        )
          .bind(companyId, queryStart, today)
          .all(),
      ]);

      const payByDate = new Map();
      for (const r of payDailyRes.results || []) payByDate.set(r.dt, r);
      const loanByDate = new Map();
      for (const r of loanDailyRes.results || []) loanByDate.set(r.dt, Number(r.total || 0));
      const expByDate = new Map();
      for (const r of expDailyRes.results || []) expByDate.set(r.dt, Number(r.total || 0));

      const dayNamesShort = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
      const buildDayBucket = (dtStr) => {
        const pr = payByDate.get(dtStr);
        const col = roundMoney(pr?.collected || 0);
        const intr = roundMoney(pr?.int_earned || 0);
        const prin = roundMoney(pr?.prin_rec || 0);
        const lent = roundMoney(loanByDate.get(dtStr) || 0);
        const exp = roundMoney(expByDate.get(dtStr) || 0);
        const [yy, mm, dd] = dtStr.split('-').map(Number);
        const dObj = new Date(Date.UTC(yy, mm - 1, dd));
        return {
          date: dtStr,
          label: `${dayNamesShort[dObj.getUTCDay()]} ${dd}`,
          shortLabel: dayNamesShort[dObj.getUTCDay()],
          collected: col,
          principalRecovered: prin,
          interestEarned: intr,
          expenses: exp,
          netProfit: roundMoney(intr - exp),
          disbursed: lent,
        };
      };

      const todayBucket = buildDayBucket(today);
      interestEarnedToday = todayBucket.interestEarned;
      principalRecoveredToday = todayBucket.principalRecovered;

      const recent6 = [];
      let cursor = new Date(Date.UTC(ty, tm - 1, td));
      while (recent6.length < 6) {
        if (cursor.getUTCDay() !== 0 || fmtYmd(cursor) === today) {
          recent6.unshift(buildDayBucket(fmtYmd(cursor)));
        }
        cursor = new Date(cursor.getTime() - 86400000);
      }

      // Full 7-day week (Mon–Sun) so Sunday payments/expenses are never dropped
      const weekSeries = [];
      for (let i = 0; i < 7; i++) {
        const dStr = fmtYmd(new Date(monUtc.getTime() + i * 86400000));
        weekSeries.push(buildDayBucket(dStr));
      }
      const sumSeries = (arr) => {
        const collected = roundMoney(arr.reduce((s, x) => s + x.collected, 0));
        const principalRecovered = roundMoney(arr.reduce((s, x) => s + x.principalRecovered, 0));
        const interestEarned = roundMoney(arr.reduce((s, x) => s + x.interestEarned, 0));
        const expenses = roundMoney(arr.reduce((s, x) => s + x.expenses, 0));
        const disbursed = roundMoney(arr.reduce((s, x) => s + x.disbursed, 0));
        return {
          collected,
          principalRecovered,
          interestEarned,
          expenses,
          netProfit: roundMoney(interestEarned - expenses),
          disbursed,
          series: arr,
        };
      };

      const daysInMonth = new Date(Date.UTC(ty, tm, 0)).getUTCDate();
      const monthBuckets = [];
      for (let w = 0; w < 5; w++) {
        const dStart = w * 7 + 1;
        if (dStart > daysInMonth) break;
        const dEnd = Math.min(daysInMonth, dStart + 6);
        let col = 0, prin = 0, intr = 0, lent = 0, exp = 0;
        for (let dayNum = dStart; dayNum <= dEnd; dayNum++) {
          const dtStr = `${ty}-${String(tm).padStart(2, '0')}-${String(dayNum).padStart(2, '0')}`;
          const b = buildDayBucket(dtStr);
          col += b.collected;
          prin += b.principalRecovered;
          intr += b.interestEarned;
          lent += b.disbursed;
          exp += b.expenses;
        }
        monthBuckets.push({
          date: `${ty}-${String(tm).padStart(2, '0')}-${String(dStart).padStart(2, '0')}`,
          label: `Sem ${w + 1}`,
          shortLabel: `S${w + 1}`,
          range: `${dStart}–${dEnd}`,
          collected: roundMoney(col),
          principalRecovered: roundMoney(prin),
          interestEarned: roundMoney(intr),
          expenses: roundMoney(exp),
          netProfit: roundMoney(intr - exp),
          disbursed: roundMoney(lent),
        });
      }

      profitability = {
        today: {
          collected: todayBucket.collected,
          principalRecovered: todayBucket.principalRecovered,
          interestEarned: todayBucket.interestEarned,
          expenses: todayBucket.expenses,
          netProfit: todayBucket.netProfit,
          disbursed: todayBucket.disbursed,
          series: recent6,
        },
        week: sumSeries(weekSeries),
        month: sumSeries(monthBuckets),
      };
    } catch (err) {
      console.error('[Admin Overview] Profitability query error:', err);
      interestEarnedToday = 0;
      principalRecoveredToday = 0;
    }

    const netProfitToday = roundMoney(interestEarnedToday - expensesTodayVal);
    const weeklyProjectedCollection = roundMoney(Number(kpis?.daily_goal_total || 0) * 6);

    let pendingLoans = [];
    let blacklistedCount = 0;
    try {
      const [pendRes, blRow] = await Promise.all([
        env.DB.prepare(
          `SELECT l.id, l.client_id, l.principal, l.interest, l.total, l.daily_quota, l.start_date, l.created_at,
                  c.first_name || ' ' || c.last_name AS client_name, u.full_name AS collector_name
           FROM loans l
           LEFT JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
           LEFT JOIN users u ON u.id = l.created_by AND u.company_id = l.company_id
           WHERE l.company_id = ? AND l.approval_status = 'pending' AND l.deleted_at IS NULL
           ORDER BY l.created_at DESC LIMIT 20`
        )
          .bind(companyId)
          .all(),
        env.DB.prepare('SELECT COUNT(*) AS cnt FROM clients WHERE company_id = ? AND is_blacklisted = 1 AND deleted_at IS NULL')
          .bind(companyId)
          .first(),
      ]);
      pendingLoans = pendRes.results || [];
      blacklistedCount = Number(blRow?.cnt || 0);
    } catch {}

    if (pendingLoans.length > 0) {
      alerts.unshift({
        level: 'warning',
        title: `${pendingLoans.length} préstamo(s) esperando tu aprobación`,
        detail: `Superan el límite autónomo del cobrador · Revisa y aprueba aquí.`,
      });
    }

    return json({
      ok: true,
      today,
      date: today,
      company,
      kpis: {
        ...(kpis || {}),
        collected_today: collectedTodayVal,
        lent_today: disbursedTodayVal,
        disbursed_today: disbursedTodayVal,
        expenses_today: expensesTodayVal,
        net_cash_today: netCashTodayVal,
        payments_count_today: Number(kpis?.payments_today || 0),
        cash_today: methodTotals.Efectivo,
        yape_today: methodTotals.Yape,
        plin_today: methodTotals.Plin,
        interest_earned_today: interestEarnedToday,
        principal_recovered_today: principalRecoveredToday,
        net_profit_today: netProfitToday,
        weekly_projected_collection: weeklyProjectedCollection,
        blacklisted_count: blacklistedCount,
        pending_loans_count: pendingLoans.length,
        overdue_loans_count: overdueLoansCount,
        overdue_balance: roundMoney(overdueBalance),
        delinquency_rate: delinquencyRate,
      },
      profitability,
      alerts,
      pendingLoans,
      severeOverdueClients: severeOverdueClients.slice(0, 20),
      byCollector,
      ranking: byCollector,
      methodsToday: methodsRes.results || [],
      expenses: expensesRes.results || [],
      audits: auditsRes.results || [],
      locations,
    });
  }

  // GET /api/admin/gps-settings (no runtime DDL on normal path)
  if (path === '/api/admin/gps-settings' && method === 'GET') {
    const defaults = {
      enabled: true,
      mode: 'workhours',
      workStart: '07:00',
      workEnd: '20:00',
      retentionDays: 2,
      updatedAt: 0,
    };
    try {
      const row = await env.DB.prepare(
        `SELECT enabled, mode, work_start, work_end, retention_days, updated_at
         FROM company_gps_settings WHERE company_id = ?`
      )
        .bind(companyId)
        .first();
      if (!row) return json({ ok: true, settings: defaults });
      return json({
        ok: true,
        settings: {
          enabled: Number(row.enabled) !== 0,
          mode: row.mode === 'allday' ? 'allday' : 'workhours',
          workStart: isValidTimeStr(String(row.work_start || '')) ? row.work_start : '07:00',
          workEnd: isValidTimeStr(String(row.work_end || '')) ? row.work_end : '20:00',
          retentionDays: Math.min(15, Math.max(1, Number(row.retention_days || 2))),
          updatedAt: Number(row.updated_at || 0),
        },
      });
    } catch {
      return json({ ok: true, settings: defaults });
    }
  }

  // PUT /api/admin/gps-settings — Fixed 5-arg logAudit signature
  if (path === '/api/admin/gps-settings' && method === 'PUT') {
    const body = await readJson(request);
    const enabled = body.enabled !== false && body.enabled !== 0;
    const mode = body.mode === 'allday' ? 'allday' : 'workhours';
    const workStart = isValidTimeStr(String(body.workStart || '')) ? String(body.workStart) : '07:00';
    const workEnd = isValidTimeStr(String(body.workEnd || '')) ? String(body.workEnd) : '20:00';
    const allowedDays = new Set([1, 2, 3, 7, 15]);
    const reqDays = Number(body.retentionDays || 2);
    const retentionDays = allowedDays.has(reqDays) ? reqDays : Math.min(15, Math.max(1, Math.round(reqDays) || 2));

    const upsertSql = `INSERT INTO company_gps_settings (company_id, enabled, mode, work_start, work_end, retention_days, updated_at, updated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(company_id) DO UPDATE SET
           enabled = excluded.enabled,
           mode = excluded.mode,
           work_start = excluded.work_start,
           work_end = excluded.work_end,
           retention_days = excluded.retention_days,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`;

    try {
      await env.DB.prepare(upsertSql)
        .bind(companyId, enabled ? 1 : 0, mode, workStart, workEnd, retentionDays, now, session.user_id)
        .run();
    } catch (err) {
      if (!String(err?.message || '').includes('no such table')) {
        return badRequest('No se pudo guardar la configuración de rastreo GPS.');
      }
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS company_gps_settings (
           company_id TEXT PRIMARY KEY,
           enabled INTEGER NOT NULL DEFAULT 1,
           mode TEXT NOT NULL DEFAULT 'workhours',
           work_start TEXT NOT NULL DEFAULT '07:00',
           work_end TEXT NOT NULL DEFAULT '20:00',
           retention_days INTEGER NOT NULL DEFAULT 2,
           updated_at INTEGER NOT NULL,
           updated_by TEXT,
           FOREIGN KEY (company_id) REFERENCES companies(id)
         )`
      ).run();
      await env.DB.prepare(upsertSql)
        .bind(companyId, enabled ? 1 : 0, mode, workStart, workEnd, retentionDays, now, session.user_id)
        .run();
    }

    const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
    await env.DB.prepare('DELETE FROM collector_location_history WHERE company_id = ? AND recorded_at < ?')
      .bind(companyId, cutoff)
      .run()
      .catch(() => {});

    await logAudit(
      env,
      companyId,
      session.user_id,
      'ACTUALIZAR_GPS',
      `enabled=${enabled}, mode=${mode}, horario=${workStart}-${workEnd}, retencion=${retentionDays}d`
    );

    return json({
      ok: true,
      settings: { enabled, mode, workStart, workEnd, retentionDays, updatedAt: now },
    });
  }

  // GET /api/admin/loan-settings — Configurable collection frequencies per company
  if (path === '/api/admin/loan-settings' && method === 'GET') {
    const defaults = { allowedFrequencies: ['daily'], defaultFrequency: 'daily', updatedAt: 0 };
    try {
      const row = await env.DB.prepare(
        'SELECT allowed_frequencies, default_frequency, updated_at FROM company_loan_settings WHERE company_id = ?'
      )
        .bind(companyId)
        .first();
      if (!row) return json({ ok: true, settings: defaults });
      const validSet = new Set(['daily', 'weekly', 'biweekly', 'monthly']);
      let parsed = ['daily'];
      try {
        const arr = JSON.parse(String(row.allowed_frequencies || '["daily"]'));
        if (Array.isArray(arr)) {
          const clean = [...new Set(arr.filter((x) => validSet.has(String(x))))];
          if (clean.length) parsed = clean;
        }
      } catch {}
      const def = validSet.has(String(row.default_frequency)) && parsed.includes(String(row.default_frequency))
        ? String(row.default_frequency)
        : parsed[0];
      return json({
        ok: true,
        settings: { allowedFrequencies: parsed, defaultFrequency: def, updatedAt: Number(row.updated_at || 0) },
      });
    } catch {
      return json({ ok: true, settings: defaults });
    }
  }

  // PUT /api/admin/loan-settings — Save allowed collection frequencies for collectors
  if (path === '/api/admin/loan-settings' && method === 'PUT') {
    const body = await readJson(request);
    const validSet = new Set(['daily', 'weekly', 'biweekly', 'monthly']);
    const rawArr = Array.isArray(body.allowedFrequencies) ? body.allowedFrequencies : ['daily'];
    const allowedFrequencies = [...new Set(rawArr.map((x) => String(x)).filter((x) => validSet.has(x)))];
    if (!allowedFrequencies.length) return badRequest('Selecciona al menos una modalidad de cobro.');
    const defaultFrequency =
      validSet.has(String(body.defaultFrequency)) && allowedFrequencies.includes(String(body.defaultFrequency))
        ? String(body.defaultFrequency)
        : allowedFrequencies[0];
    const allowedJson = JSON.stringify(allowedFrequencies);

    const upsertSql = `INSERT INTO company_loan_settings (company_id, allowed_frequencies, default_frequency, updated_at, updated_by)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(company_id) DO UPDATE SET
        allowed_frequencies = excluded.allowed_frequencies,
        default_frequency = excluded.default_frequency,
        updated_at = excluded.updated_at,
        updated_by = excluded.updated_by`;
    try {
      await env.DB.prepare(upsertSql).bind(companyId, allowedJson, defaultFrequency, now, session.user_id).run();
    } catch (err) {
      if (!String(err?.message || '').includes('no such table')) {
        return badRequest('No se pudieron guardar las modalidades de cobro.');
      }
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS company_loan_settings (
           company_id TEXT PRIMARY KEY,
           allowed_frequencies TEXT NOT NULL DEFAULT '["daily"]',
           default_frequency TEXT NOT NULL DEFAULT 'daily',
           updated_at INTEGER NOT NULL,
           updated_by TEXT,
           FOREIGN KEY (company_id) REFERENCES companies(id)
         )`
      ).run();
      await env.DB.prepare(upsertSql).bind(companyId, allowedJson, defaultFrequency, now, session.user_id).run();
    }

    await logAudit(
      env,
      companyId,
      session.user_id,
      'ACTUALIZAR_MODALIDADES',
      `modalidades=${allowedFrequencies.join(',')}, default=${defaultFrequency}`
    );

    return json({ ok: true, settings: { allowedFrequencies, defaultFrequency, updatedAt: now } });
  }

  // GET /api/admin/storage-summary — Company server storage + per-collector breakdown (admin only)
  if (path === '/api/admin/storage-summary' && method === 'GET') {
    const [companyRow, mediaAgg, recRow, byColRes] = await Promise.all([
      env.DB.prepare('SELECT id, name, storage_limit_mb FROM companies WHERE id = ?')
        .bind(companyId)
        .first(),
      env.DB.prepare(
        'SELECT COALESCE(SUM(size_bytes), 0) AS total_bytes, COUNT(*) AS total_files FROM media_files WHERE company_id = ?'
      )
        .bind(companyId)
        .first(),
      env.DB.prepare(
        `SELECT
           (SELECT COUNT(*) FROM clients WHERE company_id = ? AND deleted_at IS NULL) AS clients,
           (SELECT COUNT(*) FROM loans WHERE company_id = ? AND deleted_at IS NULL) AS loans,
           (SELECT COUNT(*) FROM payments WHERE company_id = ?) AS payments,
           (SELECT COUNT(*) FROM visits WHERE company_id = ?) AS visits,
           (SELECT COUNT(*) FROM clients WHERE company_id = ? AND deleted_at IS NOT NULL) AS trash,
           (SELECT COUNT(*) FROM collector_location_history WHERE company_id = ?) AS gps_points,
           (SELECT COUNT(*) FROM audit_logs WHERE company_id = ?) AS audits`
      )
        .bind(companyId, companyId, companyId, companyId, companyId, companyId, companyId)
        .first(),
      env.DB.prepare(
        `SELECT
           u.id,
           u.full_name,
           u.username,
           u.status,
           (SELECT COUNT(*) FROM clients c WHERE c.company_id = u.company_id AND c.assigned_collector_id = u.id AND c.deleted_at IS NULL) AS clients_count,
           (SELECT COUNT(*) FROM loans l JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
            WHERE l.company_id = u.company_id AND c.assigned_collector_id = u.id AND l.status = 'activo' AND l.deleted_at IS NULL AND c.deleted_at IS NULL) AS active_loans_count,
           (SELECT COUNT(*) FROM media_files m JOIN clients c ON c.id = m.client_id AND c.company_id = m.company_id
            WHERE m.company_id = u.company_id AND c.assigned_collector_id = u.id) AS media_count,
           (SELECT COALESCE(SUM(m.size_bytes), 0) FROM media_files m JOIN clients c ON c.id = m.client_id AND c.company_id = m.company_id
            WHERE m.company_id = u.company_id AND c.assigned_collector_id = u.id) AS media_bytes
         FROM users u
         WHERE u.company_id = ? AND u.role = 'collector'
         ORDER BY media_bytes DESC, u.full_name ASC`
      )
        .bind(companyId)
        .all(),
    ]);

    return json({
      ok: true,
      companyName: companyRow?.name || '',
      limitMb: Number(companyRow?.storage_limit_mb || 500),
      mediaBytes: Number(mediaAgg?.total_bytes || 0),
      mediaCount: Number(mediaAgg?.total_files || 0),
      records: {
        clients: Number(recRow?.clients || 0),
        loans: Number(recRow?.loans || 0),
        payments: Number(recRow?.payments || 0),
        visits: Number(recRow?.visits || 0),
        trash: Number(recRow?.trash || 0),
        gpsPoints: Number(recRow?.gps_points || 0),
        audits: Number(recRow?.audits || 0),
      },
      collectors: (byColRes.results || []).map((r) => ({
        id: r.id,
        fullName: r.full_name || r.username,
        username: r.username,
        status: r.status || 'active',
        clientsCount: Number(r.clients_count || 0),
        activeLoansCount: Number(r.active_loans_count || 0),
        mediaCount: Number(r.media_count || 0),
        mediaBytes: Number(r.media_bytes || 0),
      })),
    });
  }

  // POST /api/admin/locations/live-request
  if (path === '/api/admin/locations/live-request' && method === 'POST') {
    const body = await readJson(request);
    const allowedDurations = new Set([30, 60, 300, 600]);
    const reqSec = Number(body.durationSec || 30);
    const durationSec = allowedDurations.has(reqSec) ? reqSec : 30;
    const requestedUntil = now + durationSec * 1000;

    const upsertSql = `INSERT INTO live_tracking_requests (company_id, requested_until, requested_by, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(company_id) DO UPDATE SET
         requested_until = excluded.requested_until,
         requested_by = excluded.requested_by,
         updated_at = excluded.updated_at`;

    try {
      await env.DB.prepare(upsertSql).bind(companyId, requestedUntil, session.user_id, now).run();
    } catch (err) {
      if (!String(err?.message || '').includes('no such table')) {
        return badRequest('No se pudo iniciar la solicitud de ubicación en vivo.');
      }
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS live_tracking_requests (
           company_id TEXT PRIMARY KEY,
           requested_until INTEGER NOT NULL,
           requested_by TEXT,
           updated_at INTEGER NOT NULL,
           FOREIGN KEY (company_id) REFERENCES companies(id)
         )`
      ).run();
      await env.DB.prepare(upsertSql).bind(companyId, requestedUntil, session.user_id, now).run();
    }

    return json({
      ok: true,
      liveBoost: { active: true, durationSec, requestedUntil, remainingSec: durationSec },
    });
  }

  // GET /api/admin/locations — Single ROW_NUMBER() CTE instead of 4 correlated subqueries
  if (path === '/api/admin/locations' && method === 'GET') {
    const [rows, liveBoostRow] = await Promise.all([
      env.DB.prepare(
        `WITH latest_hist AS (
           SELECT user_id, lat, lng, accuracy, recorded_at,
                  ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY recorded_at DESC) AS rn
           FROM collector_location_history
           WHERE company_id = ?
         )
         SELECT u.id AS user_id, u.full_name, u.username, u.status AS user_status,
                COALESCE(l.lat, lh.lat) AS lat,
                COALESCE(l.lng, lh.lng) AS lng,
                COALESCE(l.accuracy, lh.accuracy) AS accuracy,
                COALESCE(l.updated_at, lh.recorded_at) AS updated_at
         FROM users u
         LEFT JOIN collector_locations l ON l.user_id = u.id AND l.company_id = u.company_id
         LEFT JOIN latest_hist lh ON lh.user_id = u.id AND lh.rn = 1
         WHERE u.company_id = ? AND u.role = 'collector' AND u.status = 'active'
         ORDER BY updated_at DESC, u.full_name ASC`
      )
        .bind(companyId, companyId)
        .all(),
      env.DB.prepare('SELECT requested_until FROM live_tracking_requests WHERE company_id = ?')
        .bind(companyId)
        .first()
        .catch(() => null),
    ]);

    const until = Number(liveBoostRow?.requested_until || 0);
    const liveBoost =
      until > now
        ? { active: true, requestedUntil: until, remainingSec: Math.max(0, Math.ceil((until - now) / 1000)) }
        : { active: false, requestedUntil: 0, remainingSec: 0 };

    const locations = (rows.results || []).map((r) => {
      const latNum = r.lat !== null && r.lat !== undefined ? Number(r.lat) : NaN;
      const lngNum = r.lng !== null && r.lng !== undefined ? Number(r.lng) : NaN;
      const hasLoc = Number.isFinite(latNum) && Number.isFinite(lngNum) && (Math.abs(latNum) > 0.001 || Math.abs(lngNum) > 0.001);
      const updatedAt = r.updated_at ? Number(r.updated_at) : null;
      const minutesAgo = updatedAt ? Math.max(0, Math.round((now - updatedAt) / 60000)) : null;
      const secondsAgo = updatedAt ? Math.max(0, Math.round((now - updatedAt) / 1000)) : null;
      const isLive = hasLoc && updatedAt !== null && now - updatedAt <= LIVE_GPS_WINDOW_MS;
      return {
        user_id: r.user_id,
        full_name: r.full_name,
        username: r.username,
        lat: hasLoc ? latNum : null,
        lng: hasLoc ? lngNum : null,
        accuracy: r.accuracy !== null && r.accuracy !== undefined ? Number(r.accuracy) : null,
        updated_at: updatedAt,
        minutes_ago: minutesAgo,
        seconds_ago: secondsAgo,
        is_live: isLive,
      };
    });

    return json({ ok: true, serverTime: now, liveBoost, locations });
  }

  // GET /api/admin/locations/history
  if (path === '/api/admin/locations/history' && method === 'GET') {
    const collectorId = cleanText(url.searchParams.get('collectorId') || '', 64);
    const dateParam = url.searchParams.get('date') || today;
    const targetDate = isValidDateStr(dateParam) ? dateParam : today;
    const fromTime = isValidTimeStr(url.searchParams.get('from') || '') ? url.searchParams.get('from') : '00:00';
    const toTime = isValidTimeStr(url.searchParams.get('to') || '') ? url.searchParams.get('to') : '23:59';

    if (!collectorId) return badRequest('Selecciona un cobrador para ver su recorrido.');

    const collector = await env.DB.prepare(
      `SELECT id, full_name, username, status FROM users WHERE id = ? AND company_id = ? AND role = 'collector'`
    )
      .bind(collectorId, companyId)
      .first();
    if (!collector) return notFound('Cobrador no encontrado en tu empresa.');

    const startEpoch = Date.parse(`${targetDate}T${fromTime}:00-05:00`);
    const endEpoch = Date.parse(`${targetDate}T${toTime}:59-05:00`);

    let rawPoints = [];
    try {
      const ptsRes = await env.DB.prepare(
        `SELECT lat, lng, accuracy, recorded_at
         FROM collector_location_history
         WHERE company_id = ? AND user_id = ?
           AND recorded_at >= ? AND recorded_at <= ?
         ORDER BY recorded_at ASC
         LIMIT 501`
      )
        .bind(companyId, collectorId, startEpoch, endEpoch)
        .all();
      rawPoints = ptsRes.results || [];
    } catch {
      rawPoints = [];
    }

    const truncated = rawPoints.length > 500;
    const slicedPoints = truncated ? rawPoints.slice(0, 500) : rawPoints;

    const fmtPeruTime = (ts) => {
      const d = new Date(Number(ts) - 5 * 3600 * 1000);
      return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
    };

    const points = slicedPoints.map((p) => ({
      lat: Number(p.lat),
      lng: Number(p.lng),
      accuracy: p.accuracy !== null && p.accuracy !== undefined ? Number(p.accuracy) : null,
      recorded_at: Number(p.recorded_at),
      time: fmtPeruTime(p.recorded_at),
    }));

    let totalMeters = 0;
    const toRad = (deg) => (deg * Math.PI) / 180;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1];
      const b = points[i];
      const dLat = toRad(b.lat - a.lat);
      const dLng = toRad(b.lng - a.lng);
      const h =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
      totalMeters += 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
    }

    const payRes = await env.DB.prepare(
      `SELECT p.id, p.loan_id, p.amount, p.method, p.paid_time, p.created_at,
              c.id AS client_id, c.first_name, c.last_name, c.phone AS client_phone, c.dni AS client_dni, c.lat, c.lng
       FROM payments p
       LEFT JOIN clients c ON c.id = p.client_id AND c.company_id = p.company_id
       WHERE p.company_id = ? AND p.collector_id = ? AND p.paid_date = ?
         AND p.paid_time >= ? AND p.paid_time <= ?
       ORDER BY p.paid_time ASC, p.created_at ASC`
    )
      .bind(companyId, collectorId, targetDate, fromTime, `${toTime}:59`)
      .all();

    const stops = (payRes.results || []).map((r) => ({
      id: r.id,
      loan_id: r.loan_id || null,
      client_id: r.client_id,
      client_name: [r.first_name, r.last_name].filter(Boolean).join(' ') || 'Cliente',
      client_phone: r.client_phone || '',
      client_dni: r.client_dni || '',
      collector_id: collector.id,
      collector_name: collector.full_name || collector.username || 'Cobrador',
      amount: Number(r.amount || 0),
      method: r.method || 'Efectivo',
      paid_time: r.paid_time || '',
      lat: r.lat !== null && r.lat !== undefined ? Number(r.lat) : null,
      lng: r.lng !== null && r.lng !== undefined ? Number(r.lng) : null,
    }));

    return json({
      ok: true,
      collector,
      date: targetDate,
      from: fromTime,
      to: toTime,
      totalKm: Number((totalMeters / 1000).toFixed(2)),
      truncated,
      points,
      stops,
    });
  }

  // GET /api/admin/collectors
  if (path === '/api/admin/collectors' && method === 'GET') {
    let rows;
    try {
      rows = await env.DB.prepare(
        `SELECT u.id, u.username, u.full_name, u.phone, u.status, u.created_at,
                u.password_updated_at, CASE WHEN u.pin_hash IS NOT NULL THEN 1 ELSE 0 END AS has_pin,
                u.pin_attempts, u.pin_locked_until, u.pin_updated_at, u.max_auto_loan_amount,
                (SELECT COUNT(*) FROM clients c WHERE c.company_id = u.company_id AND c.assigned_collector_id = u.id AND c.deleted_at IS NULL) AS client_count,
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
    } catch (err) {
      if (!String(err?.message || '').includes('no such column')) throw err;
      rows = await env.DB.prepare(
        `SELECT u.id, u.username, u.full_name, u.status, u.created_at,
                CASE WHEN u.pin_hash IS NOT NULL THEN 1 ELSE 0 END AS has_pin,
                u.pin_attempts, u.pin_locked_until, u.pin_updated_at,
                (SELECT COUNT(*) FROM clients c WHERE c.company_id = u.company_id AND c.assigned_collector_id = u.id AND c.deleted_at IS NULL) AS client_count,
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
    }

    const collectors = (rows.results || []).map((r) => ({
      id: r.id,
      username: r.username,
      full_name: r.full_name,
      phone: r.phone || '',
      status: r.status,
      created_at: r.created_at,
      password_updated_at: r.password_updated_at || r.created_at || null,
      pin_status: computePinStatus(r, now),
      pin_attempts: Number(r.pin_attempts || 0),
      pin_locked_until: r.pin_locked_until || null,
      pin_updated_at: r.pin_updated_at || null,
      max_auto_loan_amount: r.max_auto_loan_amount != null ? Number(r.max_auto_loan_amount) : null,
      client_count: Number(r.client_count || 0),
      collected_today: roundMoney(r.collected_today || 0),
      cash_today: roundMoney(r.cash_today || 0),
      yape_today: roundMoney(r.yape_today || 0),
      plin_today: roundMoney(r.plin_today || 0),
    }));

    return json({ ok: true, collectors });
  }

  // GET /api/admin/collectors/:id/detail
  const colDetailMatch = path.match(/^\/api\/admin\/collectors\/([^/]+)\/detail$/);
  if (colDetailMatch && method === 'GET') {
    const colId = decodePathParam(colDetailMatch[1]);
    const col = await env.DB.prepare(
      `SELECT * FROM users WHERE id = ? AND company_id = ? AND role = 'collector'`
    )
      .bind(colId, companyId)
      .first();
    if (!col) return notFound('Cobrador no encontrado en tu empresa.');

    const safeLikeUsername = `%${escapeSqlLike(col.username)}%`;
    const safeLikeId = `%${escapeSqlLike(colId)}%`;

    const safeAll = async (primarySql, primaryBinds, fallbackSql = null, fallbackBinds = null) => {
      try {
        return await env.DB.prepare(primarySql).bind(...primaryBinds).all();
      } catch {
        if (!fallbackSql) return { results: [] };
        try {
          return await env.DB.prepare(fallbackSql).bind(...(fallbackBinds || primaryBinds)).all();
        } catch {
          return { results: [] };
        }
      }
    };
    const safeFirst = async (sql, binds, fallbackVal = null) => {
      try {
        return await env.DB.prepare(sql).bind(...binds).first();
      } catch {
        return fallbackVal;
      }
    };

    const [clientsRes, loansRes, todayPayRow, recentPaysRes, locRow, auditsRes, mediaRes] = await Promise.all([
      safeAll(
        `SELECT * FROM clients WHERE company_id = ? AND assigned_collector_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC`,
        [companyId, colId],
        `SELECT * FROM clients WHERE company_id = ? AND assigned_collector_id = ? ORDER BY updated_at DESC`,
        [companyId, colId]
      ),
      safeAll(
        `SELECT l.* FROM loans l
         JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
         WHERE l.company_id = ? AND c.assigned_collector_id = ? AND l.deleted_at IS NULL AND c.deleted_at IS NULL`,
        [companyId, colId],
        `SELECT l.* FROM loans l
         JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
         WHERE l.company_id = ? AND c.assigned_collector_id = ?`,
        [companyId, colId]
      ),
      safeFirst(
        `SELECT COALESCE(SUM(amount), 0) AS total,
                COUNT(*) AS cnt,
                COALESCE(SUM(CASE WHEN method = 'Efectivo' THEN amount ELSE 0 END), 0) AS cash_today,
                COALESCE(SUM(CASE WHEN method = 'Yape' THEN amount ELSE 0 END), 0) AS yape_today,
                COALESCE(SUM(CASE WHEN method = 'Plin' THEN amount ELSE 0 END), 0) AS plin_today
         FROM payments WHERE company_id = ? AND collector_id = ? AND paid_date = ?`,
        [companyId, colId, today],
        { total: 0, cnt: 0, cash_today: 0, yape_today: 0, plin_today: 0 }
      ),
      safeAll(
        `SELECT p.*, c.first_name, c.last_name
         FROM payments p
         LEFT JOIN clients c ON c.id = p.client_id AND c.company_id = p.company_id
         WHERE p.company_id = ? AND p.collector_id = ?
         ORDER BY p.paid_date DESC, p.created_at DESC LIMIT 40`,
        [companyId, colId],
        `SELECT * FROM payments WHERE company_id = ? AND collector_id = ? ORDER BY created_at DESC LIMIT 40`,
        [companyId, colId]
      ),
      safeFirst(
        'SELECT * FROM collector_locations WHERE user_id = ? AND company_id = ?',
        [colId, companyId],
        null
      ),
      safeAll(
        `SELECT a.*, u.username FROM audit_logs a
         LEFT JOIN users u ON u.id = a.user_id AND u.company_id = a.company_id
         WHERE a.company_id = ? AND (a.user_id = ? OR a.detail LIKE ? ESCAPE '\\' OR a.detail LIKE ? ESCAPE '\\')
         ORDER BY a.created_at DESC LIMIT 40`,
        [companyId, colId, safeLikeUsername, safeLikeId],
        `SELECT a.*, u.username FROM audit_logs a
         LEFT JOIN users u ON u.id = a.user_id AND u.company_id = a.company_id
         WHERE a.company_id = ? AND a.user_id = ?
         ORDER BY a.created_at DESC LIMIT 40`,
        [companyId, colId]
      ),
      safeAll(
        `SELECT m.client_id, COUNT(*) AS cnt
         FROM media_files m
         JOIN clients c ON c.id = m.client_id AND c.company_id = m.company_id
         WHERE m.company_id = ? AND c.assigned_collector_id = ? AND c.deleted_at IS NULL
         GROUP BY m.client_id`,
        [companyId, colId],
        `SELECT client_id, COUNT(*) AS cnt FROM media_files WHERE company_id = ? GROUP BY client_id`,
        [companyId]
      ),
    ]);

    const loans = loansRes.results || [];
    const mediaCountMap = new Map((mediaRes.results || []).map((r) => [r.client_id, Number(r.cnt || 0)]));
    let dailyGoal = 0;
    let streetBalance = 0;
    const loansByClient = new Map();
    for (const l of loans) {
      if (!loansByClient.has(l.client_id)) loansByClient.set(l.client_id, []);
      loansByClient.get(l.client_id).push(l);
      if (l.status === 'activo' && (!l.approval_status || l.approval_status === 'approved')) {
        dailyGoal += Number(l.daily_quota || 0);
        streetBalance += Math.max(0, Number(l.total) - Number(l.paid_amount));
      }
    }

    const clients = (clientsRes.results || []).map((c) => {
      const cliLoans = loansByClient.get(c.id) || [];
      const activeLoans = cliLoans.filter((l) => l.status === 'activo' && (!l.approval_status || l.approval_status === 'approved'));
      const paidLoans = cliLoans.filter((l) => l.status === 'pagado');
      let maxOverdue = 0;
      let rem = 0;
      let quota = 0;
      for (const l of activeLoans) {
        rem += Math.max(0, Number(l.total) - Number(l.paid_amount));
        quota += Number(l.daily_quota || 0);
        const info = computeLoanOverdueInfo(l, today);
        if (info.overdueDays > maxOverdue) maxOverdue = info.overdueDays;
      }
      const loanStatus =
        maxOverdue > 0 ? 'mora' : activeLoans.length > 0 ? 'al_dia' : paidLoans.length > 0 ? 'pagado' : 'sin_credito';
      return {
        id: c.id,
        first_name: c.first_name,
        last_name: c.last_name,
        dni: c.dni,
        phone: c.phone,
        address: c.address,
        loan_status: loanStatus,
        overdue_days: maxOverdue,
        remaining: roundMoney(rem),
        daily_quota: roundMoney(quota),
        active_loans_count: activeLoans.length,
        media_count: mediaCountMap.get(c.id) || 0,
      };
    });

    const collectedToday = roundMoney(todayPayRow?.total || 0);
    dailyGoal = roundMoney(dailyGoal);
    const effectivenessPct = dailyGoal > 0 ? Math.min(100, Math.round((collectedToday / dailyGoal) * 100)) : 0;

    return json({
      ok: true,
      today,
      collector: {
        id: col.id,
        username: col.username,
        full_name: col.full_name,
        phone: col.phone || '',
        status: col.status,
        created_at: col.created_at,
        password_updated_at: col.password_updated_at || col.created_at || null,
        max_auto_loan_amount: col.max_auto_loan_amount != null ? Number(col.max_auto_loan_amount) : null,
        pin_status: computePinStatus(col, now),
        pin_attempts: Number(col.pin_attempts || 0),
        pin_locked_until: col.pin_locked_until || null,
        pin_updated_at: col.pin_updated_at || null,
      },
      todaySummary: {
        collected_today: collectedToday,
        daily_goal: dailyGoal,
        payments_today: Number(todayPayRow?.cnt || 0),
        effectiveness_pct: effectivenessPct,
        cash_today: roundMoney(todayPayRow?.cash_today || 0),
        yape_today: roundMoney(todayPayRow?.yape_today || 0),
        plin_today: roundMoney(todayPayRow?.plin_today || 0),
        street_balance: roundMoney(streetBalance),
      },
      location: locRow
        ? {
            lat: locRow.lat,
            lng: locRow.lng,
            accuracy: locRow.accuracy,
            updated_at: locRow.updated_at,
            is_live: now - Number(locRow.updated_at || 0) <= LIVE_GPS_WINDOW_MS,
          }
        : null,
      clients,
      recentPayments: recentPaysRes.results || [],
      audits: auditsRes.results || [],
    });
  }

  // POST /api/admin/collectors/:id/reset-pin
  const colResetPinMatch = path.match(/^\/api\/admin\/collectors\/([^/]+)\/reset-pin$/);
  if (colResetPinMatch && method === 'POST') {
    const colId = decodePathParam(colResetPinMatch[1]);
    const target = await env.DB.prepare(
      `SELECT id, username, full_name FROM users WHERE id = ? AND company_id = ? AND role = 'collector'`
    )
      .bind(colId, companyId)
      .first();
    if (!target) return notFound('Cobrador no encontrado.');

    await env.DB.prepare(
      `UPDATE users SET pin_hash = NULL, pin_attempts = 0, pin_locked_until = NULL, pin_updated_at = NULL
       WHERE id = ? AND company_id = ? AND role = 'collector'`
    )
      .bind(colId, companyId)
      .run();
    await logAudit(env, companyId, session.user_id, 'RESETEAR_PIN', `PIN reseteado para ${target.full_name} (${target.username})`);
    return json({ ok: true, pinStatus: 'none' });
  }

  // POST /api/admin/collectors
  if (path === '/api/admin/collectors' && method === 'POST') {
    const body = await readJson(request);
    const username = validateUsername(body.username);
    const password = String(body.password || '');
    const fullName = cleanText(body.fullName, 80);
    const phone = cleanText(body.phone || '', 24);
    const rawCap = body.maxAutoLoanAmount;
    const maxAutoLoanAmount =
      rawCap !== undefined && rawCap !== null && String(rawCap).trim() !== '' && Number(rawCap) > 0
        ? roundMoney(Number(rawCap))
        : null;
    if (!username || !fullName || password.length < 6 || password.length > MAX_PASSWORD_LENGTH) {
      return badRequest('Nombre completo, usuario válido (3-32 chars) y clave (6–128 chars) requeridos.');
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

    if (dup) return conflict('Ese usuario ya está registrado en la plataforma.');
    if (limitRow && Number(limitRow.active_count) >= Number(limitRow.max_collectors)) {
      return forbidden(`Has alcanzado el límite de ${limitRow.max_collectors} cobradores activos de tu plan.`);
    }

    const id = makeId('usr');
    const hashed = await hashPassword(password);
    try {
      await env.DB.prepare(
        `INSERT INTO users (id, company_id, username, password_hash, full_name, phone, role, status, password_updated_at, max_auto_loan_amount, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'collector', 'active', ?, ?, ?, ?)`
      )
        .bind(id, companyId, username, hashed, fullName, phone || null, now, maxAutoLoanAmount, session.user_id, now)
        .run();
    } catch (err) {
      const msg = String(err?.message || '');
      if (msg.includes('UNIQUE')) return conflict('Ese usuario ya está registrado en la plataforma.');
      if (!msg.includes('no such column')) throw err;
      await env.DB.prepare(
        `INSERT INTO users (id, company_id, username, password_hash, full_name, role, status, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, 'collector', 'active', ?, ?)`
      )
        .bind(id, companyId, username, hashed, fullName, session.user_id, now)
        .run();
    }
    await logAudit(
      env,
      companyId,
      session.user_id,
      'CREAR_COBRADOR',
      `Alta de ${fullName} (${username})${maxAutoLoanAmount ? ` · Tope autónomo S/${maxAutoLoanAmount}` : ''}`
    );
    return json({ ok: true, id }, 201);
  }

  // PATCH / DELETE /api/admin/collectors/:id — Single consolidated UPDATE inside atomic batch
  const colMatch = path.match(/^\/api\/admin\/collectors\/([^/]+)$/);
  if (colMatch && method === 'PATCH') {
    const colId = decodePathParam(colMatch[1]);
    const target = await env.DB.prepare(
      `SELECT * FROM users WHERE id = ? AND company_id = ? AND role = 'collector'`
    )
      .bind(colId, companyId)
      .first();
    if (!target) return notFound('Cobrador no encontrado.');

    const body = await readJson(request);
    const sets = [];
    const binds = [];
    const logParts = [];
    let revokeSessions = false;

    if (body.newPassword !== undefined && String(body.newPassword).length > 0) {
      const np = String(body.newPassword);
      if (np.length < 6 || np.length > MAX_PASSWORD_LENGTH) {
        return badRequest('La nueva clave debe tener entre 6 y 128 caracteres.');
      }
      sets.push('password_hash = ?', 'password_updated_at = ?');
      binds.push(await hashPassword(np), now);
      revokeSessions = true;
      logParts.push('clave cambiada (sesiones revocadas)');
    }

    if (body.status !== undefined) {
      if (body.status !== 'active' && body.status !== 'disabled') {
        return badRequest('Estado inválido (active o disabled).');
      }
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
      if (body.status !== target.status) {
        sets.push('status = ?');
        binds.push(body.status);
        if (body.status === 'disabled') revokeSessions = true;
        logParts.push(`estado=${body.status}`);
      }
    }

    if (body.fullName !== undefined) {
      const fn = cleanText(body.fullName, 80);
      if (!fn) return badRequest('El nombre no puede quedar vacío.');
      if (fn !== target.full_name) {
        sets.push('full_name = ?');
        binds.push(fn);
        logParts.push(`nombre=${fn}`);
      }
    }

    if (body.phone !== undefined) {
      const ph = cleanText(body.phone, 24);
      if (ph !== (target.phone || '')) {
        sets.push('phone = ?');
        binds.push(ph || null);
        logParts.push(`tel=${ph || 'ninguno'}`);
      }
    }

    if (body.maxAutoLoanAmount !== undefined) {
      const rawCap = body.maxAutoLoanAmount;
      const parsedCap =
        rawCap === null || String(rawCap).trim() === '' || Number(rawCap) <= 0 ? null : roundMoney(Number(rawCap));
      const curCap = target.max_auto_loan_amount != null ? Number(target.max_auto_loan_amount) : null;
      if (parsedCap !== curCap) {
        sets.push('max_auto_loan_amount = ?');
        binds.push(parsedCap);
        logParts.push(`tope_prestamo=${parsedCap == null ? 'sin_limite' : 'S/' + parsedCap}`);
      }
    }

    if (body.username !== undefined) {
      const nextUser = validateUsername(body.username);
      if (!nextUser) {
        return badRequest('Usuario inválido (usa 3–32 letras, números, puntos o guiones bajos).');
      }
      if (nextUser !== target.username) {
        const dup = await env.DB.prepare('SELECT id FROM users WHERE username = ? AND id != ?')
          .bind(nextUser, colId)
          .first();
        if (dup) return conflict('Ese nombre de usuario ya está en uso.');
        sets.push('username = ?');
        binds.push(nextUser);
        revokeSessions = true;
        logParts.push(`usuario=${target.username}->${nextUser}`);
      }
    }

    if (body.newPin !== undefined && String(body.newPin).trim().length > 0) {
      const npin = String(body.newPin).trim();
      if (!/^\d{4,6}$/.test(npin)) return badRequest('El PIN debe tener entre 4 y 6 dígitos numéricos.');
      sets.push('pin_hash = ?', 'pin_attempts = 0', 'pin_locked_until = NULL', 'pin_updated_at = ?');
      binds.push(await hashPassword(npin), now);
      logParts.push('PIN actualizado');
    } else if (body.resetPin === true) {
      sets.push('pin_hash = NULL', 'pin_attempts = 0', 'pin_locked_until = NULL', 'pin_updated_at = NULL');
      logParts.push('PIN reseteado');
    }

    if (!sets.length) return badRequest('Sin cambios especificados.');
    const stmts = [
      env.DB.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ? AND company_id = ? AND role = 'collector'`).bind(
        ...binds,
        colId,
        companyId
      ),
    ];
    if (revokeSessions) {
      stmts.push(env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND company_id = ?').bind(colId, companyId));
    }
    try {
      await env.DB.batch(stmts);
    } catch (err) {
      if (String(err?.message || '').includes('UNIQUE')) return conflict('Ese nombre de usuario ya está en uso.');
      throw err;
    }

    await logAudit(env, companyId, session.user_id, 'ACTUALIZAR_COBRADOR', `${target.full_name} (${target.username}): ${logParts.join(', ')}`);
    return json({ ok: true });
  }

  if (colMatch && method === 'DELETE') {
    const colId = decodePathParam(colMatch[1]);
    const target = await env.DB.prepare(
      `SELECT id, username, full_name FROM users WHERE id = ? AND company_id = ? AND role = 'collector'`
    )
      .bind(colId, companyId)
      .first();
    if (!target) return notFound('Cobrador no encontrado.');

    await env.DB.batch([
      env.DB.prepare(`UPDATE users SET status = 'disabled' WHERE id = ? AND company_id = ? AND role = 'collector'`)
        .bind(colId, companyId),
      env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND company_id = ?').bind(colId, companyId),
    ]);
    await logAudit(env, companyId, session.user_id, 'DESACTIVAR_COBRADOR', `${target.full_name || target.username} (${target.username}) desactivado sin borrar historial`);
    return json({ ok: true });
  }

  // POST /api/admin/reassign — Uses chunked IN (...) updates & reports real meta.changes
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

    if (body.fromCollectorId) {
      const fromId = cleanText(body.fromCollectorId, 64);
      if (fromId === collectorId) return badRequest('El cobrador origen y destino son iguales.');
      const res = await env.DB.prepare(
        `UPDATE clients SET assigned_collector_id = ?, updated_at = ?
         WHERE company_id = ? AND assigned_collector_id = ? AND deleted_at IS NULL`
      )
        .bind(collectorId, now, companyId, fromId)
        .run();
      const changed = res.meta?.changes || 0;
      await touchCompanySync(env, companyId, now);
      await logAudit(env, companyId, session.user_id, 'REASIGNAR_RUTA_MASIVA', `Transferencia completa -> ${targetCol.full_name || targetCol.username} (${changed} clientes)`);
      return json({ ok: true, updated: changed });
    }

    if (Array.isArray(body.clientIds) && body.clientIds.length > 0) {
      const uniqueIds = [...new Set(body.clientIds.map((x) => cleanText(x, 64)).filter(Boolean))];
      const truncated = uniqueIds.length > 200;
      const ids = uniqueIds.slice(0, 200);
      if (!ids.length) return badRequest('Selecciona al menos un cliente.');
      let totalChanged = 0;
      for (let i = 0; i < ids.length; i += 80) {
        const chunk = ids.slice(i, i + 80);
        const placeholders = chunk.map(() => '?').join(',');
        const r = await env.DB.prepare(
          `UPDATE clients SET assigned_collector_id = ?, updated_at = ?
           WHERE company_id = ? AND deleted_at IS NULL AND id IN (${placeholders})`
        )
          .bind(collectorId, now, companyId, ...chunk)
          .run();
        totalChanged += Number(r?.meta?.changes || 0);
      }
      await touchCompanySync(env, companyId, now);
      await logAudit(env, companyId, session.user_id, 'REASIGNAR_RUTA_MASIVA', `${totalChanged} clientes -> ${targetCol.full_name || targetCol.username}`);
      return json({ ok: true, updated: totalChanged, truncated });
    }

    const clientId = cleanText(body.clientId, 64);
    if (!clientId) return badRequest('clientId, clientIds o fromCollectorId requerido.');
    const cli = await env.DB.prepare('SELECT id, first_name, last_name FROM clients WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
      .bind(clientId, companyId)
      .first();
    if (!cli) return notFound('Cliente no encontrado en tu empresa.');

    await env.DB.prepare(
      `UPDATE clients SET assigned_collector_id = ?, updated_at = ? WHERE id = ? AND company_id = ?`
    )
      .bind(collectorId, now, clientId, companyId)
      .run();
    await touchCompanySync(env, companyId, now);
    await logAudit(env, companyId, session.user_id, 'REASIGNAR_RUTA', `${cli.first_name} ${cli.last_name} -> ${targetCol.full_name || targetCol.username}`);
    return json({ ok: true, updated: 1 });
  }

  // GET / POST / DELETE /api/admin/expenses
  if (path === '/api/admin/expenses' && method === 'GET') {
    const from = url.searchParams.get('from');
    const to = url.searchParams.get('to');
    const limit = Math.min(200, Math.max(10, parseInt(url.searchParams.get('limit') || '60', 10) || 60));
    let where = 'WHERE company_id = ?';
    const params = [companyId];
    if (isValidDateStr(from)) {
      where += ' AND expense_date >= ?';
      params.push(from);
    }
    if (isValidDateStr(to)) {
      where += ' AND expense_date <= ?';
      params.push(to);
    }
    const rows = await env.DB.prepare(`SELECT * FROM expenses ${where} ORDER BY expense_date DESC, created_at DESC LIMIT ?`)
      .bind(...params, limit)
      .all();
    return json({ ok: true, expenses: rows.results || [] });
  }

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
      .bind(id, companyId, category, amount, note, expenseDate, session.user_id, now)
      .run();
    await logAudit(env, companyId, session.user_id, 'GASTO_OPERATIVO', `${category}: S/ ${amount.toFixed(2)}${note ? ' — ' + note : ''}`);
    return json({ ok: true, id }, 201);
  }

  const expMatch = path.match(/^\/api\/admin\/expenses\/([^/]+)$/);
  if (expMatch && method === 'DELETE') {
    const expId = decodePathParam(expMatch[1]);
    const exp = await env.DB.prepare('SELECT * FROM expenses WHERE id = ? AND company_id = ?')
      .bind(expId, companyId)
      .first();
    if (!exp) return notFound('Gasto no encontrado.');
    await env.DB.prepare('DELETE FROM expenses WHERE id = ? AND company_id = ?').bind(expId, companyId).run();
    await logAudit(env, companyId, session.user_id, 'ELIMINAR_GASTO', `${exp.category} (S/ ${Number(exp.amount).toFixed(2)})`);
    return json({ ok: true });
  }

  // GET /api/admin/activity — Runs only queries matching typeFilter
  if (path === '/api/admin/activity' && method === 'GET') {
    const collectorId = cleanText(url.searchParams.get('collectorId') || '', 64);
    const typeFilter = cleanText(url.searchParams.get('type') || 'todos', 32);
    const scope = cleanText(url.searchParams.get('scope') || '', 24);

    if (scope === 'admin_only') {
      const adminAuditsRes = await env.DB.prepare(
        `SELECT a.id, a.action, a.detail, a.created_at, u.full_name AS actor_name, u.username AS actor_username
         FROM audit_logs a
         JOIN users u ON u.id = a.user_id AND u.company_id = a.company_id
         WHERE a.company_id = ? AND u.role = 'admin'
           AND UPPER(COALESCE(a.action, '')) NOT IN ('LOGIN', 'LOGOUT')
         ORDER BY a.created_at DESC LIMIT 120`
      )
        .bind(companyId)
        .all();

      const items = (adminAuditsRes.results || []).map((a) => {
        const act = String(a.action || '');
        const category = /EXPORT|IMPORT/i.test(act)
          ? 'exportacion'
          : /COBRADOR|PIN|RUTA|CLAVE/i.test(act)
            ? 'equipo'
            : /PAPELERA|LISTA_NEGRA|APROBAR|RECHAZAR|PRESTAMO|CLIENTE/i.test(act)
              ? 'cartera'
              : 'empresa';
        return {
          type: 'auditoria',
          category,
          action: act,
          id: a.id,
          title: act,
          subtitle: a.detail || 'Acción administrativa',
          actor_name: a.actor_name || a.actor_username || 'Administrador',
          created_at: a.created_at,
        };
      });
      return json({ ok: true, scope: 'admin_only', items });
    }

    const wantPay = typeFilter === 'todos' || typeFilter === 'pago';
    const wantLoan = typeFilter === 'todos' || typeFilter === 'prestamo';
    const wantCli = typeFilter === 'todos' || typeFilter === 'cliente';
    const wantAud = typeFilter === 'todos' || typeFilter === 'auditoria';

    const [paysRes, loansRes, clientsRes, auditsRes] = await Promise.all([
      wantPay
        ? (collectorId
            ? env.DB.prepare(
                `SELECT p.id, p.amount, p.method, p.paid_date, p.paid_time, p.created_at,
                        c.first_name || ' ' || c.last_name AS client_name, u.full_name AS actor_name
                 FROM payments p
                 LEFT JOIN clients c ON c.id = p.client_id AND c.company_id = p.company_id
                 LEFT JOIN users u ON u.id = p.collector_id AND u.company_id = p.company_id
                 WHERE p.company_id = ? AND p.collector_id = ?
                 ORDER BY p.created_at DESC LIMIT 30`
              ).bind(companyId, collectorId)
            : env.DB.prepare(
                `SELECT p.id, p.amount, p.method, p.paid_date, p.paid_time, p.created_at,
                        c.first_name || ' ' || c.last_name AS client_name, u.full_name AS actor_name
                 FROM payments p
                 LEFT JOIN clients c ON c.id = p.client_id AND c.company_id = p.company_id
                 LEFT JOIN users u ON u.id = p.collector_id AND u.company_id = p.company_id
                 WHERE p.company_id = ?
                 ORDER BY p.created_at DESC LIMIT 30`
              ).bind(companyId)
          ).all()
        : Promise.resolve({ results: [] }),
      wantLoan
        ? (collectorId
            ? env.DB.prepare(
                `SELECT l.id, l.principal, l.total, l.status, l.created_at,
                        c.first_name || ' ' || c.last_name AS client_name, u.full_name AS actor_name
                 FROM loans l
                 LEFT JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
                 LEFT JOIN users u ON u.id = l.created_by AND u.company_id = l.company_id
                 WHERE l.company_id = ? AND l.created_by = ? AND l.deleted_at IS NULL
                 ORDER BY l.created_at DESC LIMIT 20`
              ).bind(companyId, collectorId)
            : env.DB.prepare(
                `SELECT l.id, l.principal, l.total, l.status, l.created_at,
                        c.first_name || ' ' || c.last_name AS client_name, u.full_name AS actor_name
                 FROM loans l
                 LEFT JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
                 LEFT JOIN users u ON u.id = l.created_by AND u.company_id = l.company_id
                 WHERE l.company_id = ? AND l.deleted_at IS NULL
                 ORDER BY l.created_at DESC LIMIT 20`
              ).bind(companyId)
          ).all()
        : Promise.resolve({ results: [] }),
      wantCli
        ? (collectorId
            ? env.DB.prepare(
                `SELECT c.id, c.first_name || ' ' || c.last_name AS client_name, c.dni, c.created_at,
                        u.full_name AS actor_name
                 FROM clients c
                 LEFT JOIN users u ON u.id = c.assigned_collector_id AND u.company_id = c.company_id
                 WHERE c.company_id = ? AND c.assigned_collector_id = ? AND c.deleted_at IS NULL
                 ORDER BY c.created_at DESC LIMIT 20`
              ).bind(companyId, collectorId)
            : env.DB.prepare(
                `SELECT c.id, c.first_name || ' ' || c.last_name AS client_name, c.dni, c.created_at,
                        u.full_name AS actor_name
                 FROM clients c
                 LEFT JOIN users u ON u.id = c.assigned_collector_id AND u.company_id = c.company_id
                 WHERE c.company_id = ? AND c.deleted_at IS NULL
                 ORDER BY c.created_at DESC LIMIT 20`
              ).bind(companyId)
          ).all()
        : Promise.resolve({ results: [] }),
      wantAud
        ? (collectorId
            ? env.DB.prepare(
                `SELECT a.id, a.action, a.detail, a.created_at, u.full_name AS actor_name
                 FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id AND u.company_id = a.company_id
                 WHERE a.company_id = ? AND a.user_id = ?
                   AND UPPER(COALESCE(a.action, '')) NOT IN ('LOGIN', 'LOGOUT')
                 ORDER BY a.created_at DESC LIMIT 20`
              ).bind(companyId, collectorId)
            : env.DB.prepare(
                `SELECT a.id, a.action, a.detail, a.created_at, u.full_name AS actor_name
                 FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id AND u.company_id = a.company_id
                 WHERE a.company_id = ?
                   AND UPPER(COALESCE(a.action, '')) NOT IN ('LOGIN', 'LOGOUT')
                 ORDER BY a.created_at DESC LIMIT 20`
              ).bind(companyId)
          ).all()
        : Promise.resolve({ results: [] }),
    ]);

    const feed = [];
    for (const p of paysRes.results || []) {
      feed.push({
        type: 'pago',
        id: p.id,
        title: `Cobro S/ ${Number(p.amount).toFixed(2)} (${p.method})`,
        subtitle: `${p.client_name || 'Cliente'} · ${p.actor_name || 'Cobrador'}`,
        created_at: p.created_at,
      });
    }
    for (const l of loansRes.results || []) {
      feed.push({
        type: 'prestamo',
        id: l.id,
        title: `Préstamo S/ ${Number(l.principal).toFixed(2)} (Total S/ ${Number(l.total).toFixed(2)})`,
        subtitle: `${l.client_name || 'Cliente'} · ${l.actor_name || 'Equipo'}`,
        created_at: l.created_at,
      });
    }
    for (const c of clientsRes.results || []) {
      feed.push({
        type: 'cliente',
        id: c.id,
        title: `Nuevo cliente: ${c.client_name}`,
        subtitle: `DNI ${c.dni || '—'} · Ruta: ${c.actor_name || 'Sin asignar'}`,
        created_at: c.created_at,
      });
    }
    for (const a of auditsRes.results || []) {
      feed.push({
        type: 'auditoria',
        id: a.id,
        title: a.action,
        subtitle: `${a.detail || '—'} · ${a.actor_name || 'Sistema'}`,
        created_at: a.created_at,
      });
    }

    feed.sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
    return json({ ok: true, items: feed.slice(0, 50) });
  }

  // GET /api/admin/trash & POST /api/admin/trash/restore (excludes rejected loans & blocks orphaned restores)
  if (path === '/api/admin/trash' && method === 'GET') {
    const [clientsRes, loansRes] = await Promise.all([
      env.DB.prepare(
        `SELECT c.id, c.first_name, c.last_name, c.dni, c.deleted_at, u.username AS deleted_by_user
         FROM clients c
         LEFT JOIN users u ON u.id = c.deleted_by AND u.company_id = c.company_id
         WHERE c.company_id = ? AND c.deleted_at IS NOT NULL
         ORDER BY c.deleted_at DESC LIMIT 50`
      )
        .bind(companyId)
        .all(),
      env.DB.prepare(
        `SELECT l.id, l.principal, l.total, l.status, l.deleted_at,
                c.first_name || ' ' || c.last_name AS client_name, u.username AS deleted_by_user
         FROM loans l
         LEFT JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
         LEFT JOIN users u ON u.id = l.deleted_by AND u.company_id = l.company_id
         WHERE l.company_id = ? AND l.deleted_at IS NOT NULL
           AND COALESCE(l.approval_status, 'approved') != 'rejected'
         ORDER BY l.deleted_at DESC LIMIT 50`
      )
        .bind(companyId)
        .all(),
    ]);

    return json({
      ok: true,
      clients: clientsRes.results || [],
      loans: loansRes.results || [],
    });
  }

  if (path === '/api/admin/trash/restore' && method === 'POST') {
    const body = await readJson(request);
    const entityType = cleanText(body.entityType, 20);
    const entityId = cleanText(body.entityId, 64);
    if (!['client', 'loan'].includes(entityType) || !entityId) {
      return badRequest('entityType (client|loan) y entityId requeridos.');
    }

    if (entityType === 'client') {
      const cli = await env.DB.prepare('SELECT id, first_name, last_name FROM clients WHERE id = ? AND company_id = ? AND deleted_at IS NOT NULL')
        .bind(entityId, companyId)
        .first();
      if (!cli) return notFound('Cliente no encontrado en papelera.');
      await env.DB.prepare('UPDATE clients SET deleted_at = NULL, deleted_by = NULL, updated_at = ? WHERE id = ? AND company_id = ?')
        .bind(now, entityId, companyId)
        .run();
      await touchCompanySync(env, companyId, now);
      await logAudit(env, companyId, session.user_id, 'RESTAURAR_PAPELERA', `Cliente restaurado: ${cli.first_name} ${cli.last_name}`);
    } else {
      const ln = await env.DB.prepare('SELECT id, client_id, principal, approval_status FROM loans WHERE id = ? AND company_id = ? AND deleted_at IS NOT NULL')
        .bind(entityId, companyId)
        .first();
      if (!ln) return notFound('Préstamo no encontrado en papelera.');
      if (ln.approval_status === 'rejected') {
        return forbidden('Un préstamo rechazado no puede restaurarse desde papelera.');
      }
      const parentCli = await env.DB.prepare('SELECT id FROM clients WHERE id = ? AND company_id = ? AND deleted_at IS NULL')
        .bind(ln.client_id, companyId)
        .first();
      if (!parentCli) {
        return badRequest('Primero restaura el cliente asociado antes de restaurar este préstamo.');
      }
      await env.DB.prepare('UPDATE loans SET deleted_at = NULL, deleted_by = NULL, updated_at = ? WHERE id = ? AND company_id = ?')
        .bind(now, entityId, companyId)
        .run();
      await touchCompanySync(env, companyId, now);
      await logAudit(env, companyId, session.user_id, 'RESTAURAR_PAPELERA', `Préstamo restaurado: ${ln.id} (S/ ${Number(ln.principal).toFixed(2)})`);
    }
    return json({ ok: true });
  }

  // GET /api/admin/audits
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
         LEFT JOIN users u ON u.id = a.user_id AND u.company_id = a.company_id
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

  // GET /api/admin/export/payments.csv (Formula-injection safe + truncation header)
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
       LIMIT 5001`
    )
      .bind(...params)
      .all();

    const list = rows.results || [];
    const truncated = list.length > 5000;
    const exportRows = truncated ? list.slice(0, 5000) : list;

    const header = '\uFEFFFecha,Hora,Recibo,Cobrador,Usuario,Cliente,DNI,Monto,Metodo,Nota\n';
    const csvBody = exportRows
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

    await logAudit(env, companyId, session.user_id, 'EXPORTAR_CSV', `Exportó ${exportRows.length} pagos`);

    return new Response(header + csvBody, {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="prestafacil-pagos-${today}.csv"`,
        'X-Export-Truncated': truncated ? 'true' : 'false',
        'Cache-Control': 'no-store',
        ...SECURITY_HEADERS,
      },
    });
  }

  // PATCH /api/admin/clients/:id/blacklist
  const blMatch = path.match(/^\/api\/admin\/clients\/([^/]+)\/blacklist$/);
  if (blMatch && method === 'PATCH') {
    const clientId = decodePathParam(blMatch[1]);
    const cli = await env.DB.prepare(
      `SELECT id, first_name, last_name, dni FROM clients WHERE id = ? AND company_id = ? AND deleted_at IS NULL`
    )
      .bind(clientId, companyId)
      .first();
    if (!cli) return notFound('Cliente no encontrado en tu empresa.');

    const body = await readJson(request);
    const blacklisted = body.blacklisted === true || body.blacklisted === 1;
    const reason = blacklisted ? cleanText(body.reason || 'Bloqueado por administración', 240) : null;
    try {
      await env.DB.prepare(
        `UPDATE clients SET is_blacklisted = ?, blacklist_reason = ?, blacklisted_at = ?, updated_at = ?
         WHERE id = ? AND company_id = ?`
      )
        .bind(blacklisted ? 1 : 0, reason, blacklisted ? now : null, now, clientId, companyId)
        .run();
    } catch {
      return badRequest('Ejecuta la migración SQL v1.0.0.7 en Cloudflare D1 para activar la Lista Negra.');
    }
    await touchCompanySync(env, companyId, now);
    await logAudit(
      env,
      companyId,
      session.user_id,
      blacklisted ? 'LISTA_NEGRA_AGREGAR' : 'LISTA_NEGRA_QUITAR',
      `${cli.first_name} ${cli.last_name} (DNI ${cli.dni || '—'})${reason ? ' · ' + reason : ''}`
    );
    return json({ ok: true, isBlacklisted: blacklisted, blacklistReason: reason });
  }

  // POST /api/admin/loans/:id/approval — Strictly guards pending state & prevents rejecting paid loans
  const loanApprMatch = path.match(/^\/api\/admin\/loans\/([^/]+)\/approval$/);
  if (loanApprMatch && method === 'POST') {
    const loanId = decodePathParam(loanApprMatch[1]);
    let loan = null;
    try {
      loan = await env.DB.prepare(
        `SELECT l.id, l.principal, l.total, l.status, l.approval_status, c.first_name, c.last_name
         FROM loans l
         LEFT JOIN clients c ON c.id = l.client_id AND c.company_id = l.company_id
         WHERE l.id = ? AND l.company_id = ? AND l.deleted_at IS NULL`
      )
        .bind(loanId, companyId)
        .first();
    } catch {
      return badRequest('Ejecuta la migración SQL v1.0.0.7 en Cloudflare D1 para activar aprobaciones.');
    }
    if (!loan) return notFound('Préstamo no encontrado en tu empresa.');
    if (loan.approval_status !== 'pending') {
      return conflict(`Este préstamo ya fue procesado (estado actual: ${loan.approval_status}).`);
    }

    const body = await readJson(request);
    const decision = body.decision === 'approved' ? 'approved' : body.decision === 'rejected' ? 'rejected' : '';
    if (!decision) return badRequest('decision debe ser "approved" o "rejected".');

    if (decision === 'approved') {
      const res = await env.DB.prepare(
        `UPDATE loans SET approval_status = 'approved', approved_by = ?, approved_at = ?, updated_at = ?
         WHERE id = ? AND company_id = ? AND approval_status = 'pending'`
      )
        .bind(session.user_id, now, now, loanId, companyId)
        .run();
      if (!res?.meta?.changes) return conflict('Este préstamo ya fue procesado.');
      await touchCompanySync(env, companyId, now);
      await logAudit(
        env,
        companyId,
        session.user_id,
        'APROBAR_PRESTAMO',
        `Aprobado préstamo S/ ${Number(loan.principal).toFixed(2)} de ${loan.first_name || ''} ${loan.last_name || ''}`.trim()
      );
      return json({ ok: true, approvalStatus: 'approved' });
    } else {
      const payCnt = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM payments WHERE company_id = ? AND loan_id = ?')
        .bind(companyId, loanId)
        .first();
      if (Number(payCnt?.cnt || 0) > 0) {
        return conflict('No se puede rechazar un préstamo que ya tiene pagos registrados.');
      }
      const res = await env.DB.prepare(
        `UPDATE loans SET approval_status = 'rejected', approved_by = ?, approved_at = ?, deleted_at = ?, deleted_by = ?, updated_at = ?
         WHERE id = ? AND company_id = ? AND approval_status = 'pending'`
      )
        .bind(session.user_id, now, now, session.user_id, now, loanId, companyId)
        .run();
      if (!res?.meta?.changes) return conflict('Este préstamo ya fue procesado.');
      await touchCompanySync(env, companyId, now);
      await logAudit(
        env,
        companyId,
        session.user_id,
        'RECHAZAR_PRESTAMO',
        `Rechazado préstamo S/ ${Number(loan.principal).toFixed(2)} de ${loan.first_name || ''} ${loan.last_name || ''}`.trim()
      );
      return json({ ok: true, approvalStatus: 'rejected' });
    }
  }

  return notFound('Ruta admin no encontrada');
}
