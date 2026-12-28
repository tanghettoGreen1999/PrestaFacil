/**
 * Company Admin Experience Module
 * Dock: Resumen | En Vivo | Cartera | Equipo | Auditoría
 */

import {
  escapeHTML,
  money,
  roundMoney,
  getPeruDate,
  evaluate24Quotas,
  relativeTime,
  generatePassword,
  toast,
  haptic,
  debounce,
} from '../utils.js';
import { apiFetch, downloadAuthenticatedFile } from '../api.js';
import {
  openSheet,
  closeSheet,
  openConfirmSheet,
  openPromptSheet,
  setButtonLoading,
  renderSkeletonList,
  renderErrorState,
} from '../ui.js';
import { AdminLiveMapController } from '../map.js';
import { openClientDossier, refreshOpenDossier } from './dossier.js';

let user = null;
let state = { overview: null, collectors: [], clients: [], loans: [], payments: [], media: [] };
let selectedClientIds = new Set();
let carteraFilter = 'todos'; // todos | mora | activos
let carteraCollectorFilter = 'all';
let mapCollectorFilter = 'all';
let auditPage = 1;
let closureTarget = null;
const liveMap = new AdminLiveMapController();

export function getAdminState() {
  return state;
}

export async function mountAdmin(currentUser) {
  user = currentUser;
  document.getElementById('adminHeaderSub').textContent = `${user.companyName} · ${user.fullName}`;
  renderSkeletonList(document.getElementById('adminRankingList'), 3);
  await refreshAdminData();
}

export async function refreshAdminData() {
  if (!user) return;
  try {
    const [ov, col, sync] = await Promise.all([
      apiFetch('/api/admin/overview'),
      apiFetch('/api/admin/collectors'),
      apiFetch('/api/app/sync'),
    ]);
    state = {
      overview: ov,
      collectors: col.collectors || [],
      clients: sync.clients || [],
      loans: sync.loans || [],
      payments: sync.payments || [],
      media: sync.media || [],
    };
    renderAllAdmin();
    refreshOpenDossier();
  } catch (err) {
    renderErrorState(document.getElementById('adminRankingList'), err.message || 'No se pudo cargar el panel.', refreshAdminData);
    toast(err.message || 'Error al cargar panel de empresa', 'err');
  }
}

export function onAdminTabActivated(tab) {
  if (tab === 'envivo') {
    setTimeout(renderAdminLiveTab, 60);
  }
  if (tab === 'auditoria') {
    loadAuditsPage(1);
  }
}

function renderAllAdmin() {
  renderResumen();
  renderCartera();
  renderEquipo();
  renderAuditoriaStatic();
  populateCollectorDropdowns();
}

function renderResumen() {
  const ov = state.overview || {};
  const k = ov.kpis || {};
  const netCash = roundMoney(Number(k.collected_today || 0) - Number(k.disbursed_today || 0) - Number(k.expenses_today || 0));

  document.getElementById('admKpiToday').textContent = money(k.collected_today);
  document.getElementById('admKpiDisbursed').textContent = money(k.disbursed_today);
  document.getElementById('admKpiExpenses').textContent = money(k.expenses_today);
  document.getElementById('admKpiNet').textContent = money(netCash);
  document.getElementById('admKpiStreet').textContent = money(k.street_balance);
  document.getElementById('admKpiMora').textContent = `${Number(k.delinquency_rate || 0).toFixed(1)}%`;
  document.getElementById('admKpiMoraSub').textContent = `${k.overdue_loans_count || 0} de ${k.active_loans_count || 0} activos`;

  const mMap = { Efectivo: 0, Yape: 0, Plin: 0 };
  (ov.methodsToday || []).forEach((x) => {
    mMap[x.method] = Number(x.total || 0);
  });
  document.getElementById('admMethodEf').textContent = money(mMap.Efectivo);
  document.getElementById('admMethodYa').textContent = money(mMap.Yape);
  document.getElementById('admMethodPl').textContent = money(mMap.Plin);

  const alertsEl = document.getElementById('adminAlertsList');
  const alerts = ov.alerts || [];
  if (!alerts.length) {
    alertsEl.innerHTML = '<div class="card card-compact small muted">Sin alertas críticas hoy. Operación estable.</div>';
  } else {
    alertsEl.innerHTML = alerts
      .map(
        (a) => `
        <div class="alert-item ${escapeHTML(a.level)}">
          <div style="flex:1;">
            <strong class="small">${escapeHTML(a.title)}</strong>
            <p class="xs muted" style="margin-top:2px;">${escapeHTML(a.detail)}</p>
          </div>
        </div>
      `
      )
      .join('');
  }

  const byCol = ov.byCollector || [];
  document.getElementById('adminRankingList').innerHTML =
    byCol
      .map((bc, idx) => {
        const medalCls = idx === 0 ? 'top-1' : idx === 1 ? 'top-2' : idx === 2 ? 'top-3' : '';
        return `
          <article class="card card-compact">
            <div class="row-between">
              <div class="row" style="min-width:0;">
                <span class="rank-num ${medalCls} num">#${idx + 1}</span>
                <div style="min-width:0;">
                  <strong class="small">${escapeHTML(bc.full_name)}</strong>
                  <p class="xs muted">@${escapeHTML(bc.username)} · ${bc.payments_today || 0} cobros · ${bc.overdue_count || 0} en mora</p>
                </div>
              </div>
              <div style="text-align:right;">
                <strong class="num text-accent">${money(bc.collected_today)}</strong>
                <p class="xs muted num">Meta: ${money(bc.daily_goal)} (${bc.goal_pct || 0}%)</p>
              </div>
            </div>
            <div class="progress-track" style="height:6px; margin-top:8px;">
              <div class="progress-fill" style="width:${bc.goal_pct || 0}%"></div>
            </div>
            <div class="row-between" style="margin-top:8px;">
              <span class="xs muted num">Ef ${money(bc.cash_today)} · Yp ${money(bc.yape_today)} · Pl ${money(bc.plin_today)}</span>
              <button type="button" class="btn-secondary btn-sm" data-open-closure="${escapeHTML(bc.id)}">Cuadrar caja</button>
            </div>
          </article>
        `;
      })
      .join('') || '<div class="empty-state small">Sin cobradores activos todavía.</div>';
}

function renderAdminLiveTab() {
  const locs = state.overview?.locations || [];
  liveMap.render({
    locations: locs,
    clients: state.clients,
    loans: state.loans,
    collectorFilter: mapCollectorFilter,
  });

  const listEl = document.getElementById('adminLiveTelemetry');
  if (!locs.length) {
    listEl.innerHTML = '<div class="empty-state small">Ningún cobrador ha enviado señal GPS todavía.</div>';
    return;
  }
  listEl.innerHTML = locs
    .map(
      (l) => `
      <div class="card card-compact row-between">
        <div>
          <strong class="small">${escapeHTML(l.full_name)}</strong>
          <span class="xs muted">@${escapeHTML(l.username)}</span>
          <p class="xs muted num">${Number(l.lat).toFixed(5)}, ${Number(l.lng).toFixed(5)} · ±${Math.round(l.accuracy || 0)}m</p>
        </div>
        <span class="badge ok">${escapeHTML(relativeTime(l.updated_at))}</span>
      </div>
    `
    )
    .join('');
}

function populateCollectorDropdowns() {
  const activeCols = state.collectors.filter((c) => c.status === 'active');
  const opts = activeCols.map((c) => `<option value="${escapeHTML(c.id)}">${escapeHTML(c.full_name)} (@${escapeHTML(c.username)})</option>`).join('');
  const allOpts = `<option value="all">Todos los cobradores</option>${opts}`;

  const mapSel = document.getElementById('adminMapCollectorSelect');
  if (mapSel) {
    mapSel.innerHTML = allOpts;
    mapSel.value = mapCollectorFilter;
  }

  const cartSel = document.getElementById('adminCarteraColFilter');
  if (cartSel) {
    cartSel.innerHTML = allOpts;
    cartSel.value = carteraCollectorFilter;
  }

  const bulkTarget = document.getElementById('bulkTargetCollector');
  if (bulkTarget) bulkTarget.innerHTML = opts || '<option value="">Sin cobradores activos</option>';

  const fromSel = document.getElementById('transferFromCollector');
  const toSel = document.getElementById('transferToCollector');
  if (fromSel) {
    fromSel.innerHTML = state.collectors.map((c) => `<option value="${escapeHTML(c.id)}">${escapeHTML(c.full_name)} (${escapeHTML(c.status)})</option>`).join('');
  }
  if (toSel) toSel.innerHTML = opts || '<option value="">Sin cobradores activos</option>';
}

function renderCartera() {
  const q = (document.getElementById('adminCarteraSearch')?.value || '').trim().toLowerCase();
  const today = getPeruDate();
  const activeCols = state.collectors.filter((c) => c.status === 'active');
  const colOpts = (selId) =>
    activeCols
      .map((x) => `<option value="${escapeHTML(x.id)}" ${x.id === selId ? 'selected' : ''}>${escapeHTML(x.full_name)}</option>`)
      .join('');

  const enriched = state.clients
    .filter((c) => (carteraCollectorFilter === 'all' ? true : c.assigned_collector_id === carteraCollectorFilter))
    .map((c) => {
      const activeLoans = state.loans.filter((l) => l.client_id === c.id && l.status === 'activo');
      const rem = roundMoney(activeLoans.reduce((s, l) => s + Math.max(0, Number(l.total) - Number(l.paid_amount)), 0));
      const inMora = activeLoans.some((l) => evaluate24Quotas(l, state.payments.filter((p) => p.loan_id === l.id), today).isOverdue);
      const mediaCount = state.media.filter((m) => m.client_id === c.id).length;
      return { c, activeLoans, rem, inMora, mediaCount };
    });

  // Update live chip counters
  document.getElementById('admChipCnt-todos').textContent = String(enriched.length);
  document.getElementById('admChipCnt-mora').textContent = String(enriched.filter((x) => x.inMora).length);
  document.getElementById('admChipCnt-activos').textContent = String(enriched.filter((x) => x.activeLoans.length > 0).length);

  const filtered = enriched.filter(({ c, activeLoans, inMora }) => {
    if (q) {
      const hay = `${c.first_name} ${c.last_name} ${c.dni || ''} ${c.phone || ''} ${c.address || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (carteraFilter === 'activos') return activeLoans.length > 0;
    if (carteraFilter === 'mora') return inMora;
    return true;
  });

  const bulkBar = document.getElementById('adminBulkBar');
  const bulkCount = document.getElementById('bulkSelectedCount');
  if (bulkBar && bulkCount) {
    bulkBar.classList.toggle('hidden', selectedClientIds.size === 0);
    bulkCount.textContent = `${selectedClientIds.size} seleccionado(s)`;
  }

  const listEl = document.getElementById('adminClientsList');
  if (!filtered.length) {
    listEl.innerHTML = '<div class="empty-state small">Sin clientes en esta vista de cartera.</div>';
    return;
  }

  listEl.innerHTML = filtered
    .map(({ c, activeLoans, rem, inMora, mediaCount }) => {
      const checked = selectedClientIds.has(c.id) ? 'checked' : '';
      return `
        <article class="card card-compact ${inMora ? 'priority-mora' : ''}">
          <div class="row-between" style="align-items:flex-start;">
            <div class="row" style="flex:1; min-width:0; align-items:flex-start;">
              <label class="check-wrap" aria-label="Seleccionar cliente">
                <input type="checkbox" data-select-client="${escapeHTML(c.id)}" ${checked} />
              </label>
              <div style="min-width:0; flex:1;">
                <strong>${escapeHTML(c.first_name)} ${escapeHTML(c.last_name)}</strong>
                <p class="xs muted">DNI: ${escapeHTML(c.dni || '—')} · ${escapeHTML(c.address || '—')}</p>
                <div class="row" style="margin-top:5px; gap:5px; flex-wrap:wrap;">
                  <span class="badge num">Saldo: ${money(rem)}</span>
                  ${inMora ? '<span class="badge err">En mora</span>' : activeLoans.length ? '<span class="badge ok">Al día</span>' : '<span class="badge">Sin activo</span>'}
                  <span class="badge">R2: ${mediaCount} arch.</span>
                </div>
              </div>
            </div>
          </div>
          <div class="row" style="margin-top:10px; justify-content:flex-end; flex-wrap:wrap;">
            <button type="button" class="btn-secondary btn-sm" data-admin-dossier="${escapeHTML(c.id)}">Expediente</button>
            <select style="width:auto; min-width:160px; flex:1; max-width:220px;" data-reassign-single="${escapeHTML(c.id)}" aria-label="Cobrador asignado">
              <option value="">Sin asignar</option>
              ${colOpts(c.assigned_collector_id)}
            </select>
          </div>
        </article>
      `;
    })
    .join('');
}

function renderEquipo() {
  const company = state.overview?.company || {};
  const activeCount = state.collectors.filter((c) => c.status === 'active').length;
  const maxCol = company.max_collectors || user?.maxCollectors || 10;
  document.getElementById('adminCollectorQuota').textContent = `${activeCount} / ${maxCol} activos`;

  const listEl = document.getElementById('adminCollectorsList');
  if (!state.collectors.length) {
    listEl.innerHTML = '<div class="empty-state small">Aún no has creado cobradores.</div>';
    return;
  }

  listEl.innerHTML = state.collectors
    .map(
      (c) => `
      <article class="card">
        <div class="row-between">
          <div>
            <strong>${escapeHTML(c.full_name)}</strong>
            <span class="xs muted">@${escapeHTML(c.username)}</span>
            <span class="badge ${c.status === 'active' ? 'ok' : 'err'}">${escapeHTML(c.status)}</span>
            <p class="xs muted num" style="margin-top:4px;">${c.client_count || 0} clientes asignados · Hoy: ${money(c.collected_today)}</p>
          </div>
        </div>
        <div class="row" style="margin-top:10px; flex-wrap:wrap;">
          <button type="button" class="btn-secondary btn-sm" data-open-closure="${escapeHTML(c.id)}">Cuadre caja</button>
          <button type="button" class="btn-secondary btn-sm" data-col-pass="${escapeHTML(c.id)}" data-user="${escapeHTML(c.username)}">Cambiar clave</button>
          ${
            c.status === 'active'
              ? `<button type="button" class="btn-danger btn-sm" data-col-deactivate="${escapeHTML(c.id)}" data-user="${escapeHTML(c.username)}">Desactivar</button>`
              : `<button type="button" class="btn-primary btn-sm" data-col-reactivate="${escapeHTML(c.id)}" data-user="${escapeHTML(c.username)}">Reactivar</button>`
          }
        </div>
      </article>
    `
    )
    .join('');
}

function renderAuditoriaStatic() {
  const ov = state.overview || {};
  document.getElementById('adminClosuresList').innerHTML =
    (ov.closures || [])
      .map(
        (x) => `
        <div class="card card-compact row-between">
          <div>
            <strong class="small">${escapeHTML(x.collector_name || 'Cobrador')}</strong>
            <p class="xs muted num">${escapeHTML(x.close_date)} · Esp: ${money(x.expected_amount)} / Ent: ${money(x.delivered_amount)}</p>
            ${x.note ? `<p class="xs subtle">${escapeHTML(x.note)}</p>` : ''}
          </div>
          <span class="badge ${Number(x.difference) < -0.01 ? 'err' : 'ok'} num">Dif: ${money(x.difference)}</span>
        </div>
      `
      )
      .join('') || '<div class="empty-state small">Sin cuadres de caja registrados.</div>';

  document.getElementById('adminExpensesList').innerHTML =
    (ov.expenses || [])
      .map(
        (e) => `
        <div class="card card-compact row-between">
          <div>
            <strong class="small">${escapeHTML(e.category)}</strong>
            <p class="xs muted">${escapeHTML(e.expense_date)}${e.note ? ` · ${escapeHTML(e.note)}` : ''}</p>
          </div>
          <div class="row">
            <strong class="num text-danger">-${money(e.amount)}</strong>
            <button type="button" class="btn-ghost btn-icon" data-del-expense="${escapeHTML(e.id)}" aria-label="Eliminar gasto">✕</button>
          </div>
        </div>
      `
      )
      .join('') || '<div class="empty-state small">Sin gastos operativos registrados.</div>';
}

async function loadAuditsPage(page = 1) {
  auditPage = page;
  const action = document.getElementById('adminAuditFilter')?.value || '';
  const box = document.getElementById('adminAuditList');
  const pager = document.getElementById('adminAuditPager');
  renderSkeletonList(box, 3);
  try {
    const qs = new URLSearchParams({ page: String(page), limit: '20', ...(action ? { action } : {}) });
    const res = await apiFetch(`/api/admin/audits?${qs}`);
    const rows = res.audits || [];
    box.innerHTML =
      rows
        .map(
          (a) => `
          <div class="card card-compact">
            <div class="row-between">
              <span class="badge">${escapeHTML(a.action)}</span>
              <span class="cap subtle">${escapeHTML(new Date(a.created_at).toLocaleString('es-PE'))}</span>
            </div>
            <p class="small" style="margin-top:5px;">${escapeHTML(a.detail || '—')}</p>
            <p class="xs muted">Por: @${escapeHTML(a.username || 'sistema')}</p>
          </div>
        `
        )
        .join('') || '<div class="empty-state small">Sin registros de auditoría.</div>';

    const totalPages = Math.max(1, Math.ceil((res.total || 0) / 20));
    pager.innerHTML = `
      <button type="button" class="btn-secondary btn-sm" ${page <= 1 ? 'disabled' : ''} data-aud-page="${page - 1}">Anterior</button>
      <span class="xs muted num">Pág. ${page} de ${totalPages} (${res.total || 0})</span>
      <button type="button" class="btn-secondary btn-sm" ${page >= totalPages ? 'disabled' : ''} data-aud-page="${page + 1}">Siguiente</button>
    `;
  } catch (err) {
    renderErrorState(box, err.message, () => loadAuditsPage(page));
  }
}

function openClosureSheet(collectorId) {
  const col = state.collectors.find((c) => c.id === collectorId);
  if (!col) return;
  closureTarget = col;
  const expected = roundMoney(col.collected_today || 0);
  document.getElementById('clsColName').textContent = `${col.full_name} (@${col.username})`;
  document.getElementById('clsExpectedVal').textContent = money(expected);
  document.getElementById('clsBreakdown').textContent = `Efectivo ${money(col.cash_today)} · Yape ${money(col.yape_today)} · Plin ${money(col.plin_today)}`;
  document.getElementById('clsDeliveredInput').value = expected.toFixed(2);
  document.getElementById('clsNoteInput').value = '';
  updateClosureDiff();
  openSheet('sheetCashClosure');
}

function updateClosureDiff() {
  if (!closureTarget) return;
  const exp = roundMoney(closureTarget.collected_today || 0);
  const del = roundMoney(document.getElementById('clsDeliveredInput')?.value || 0);
  const diff = roundMoney(del - exp);
  const el = document.getElementById('clsDiffPreview');
  el.textContent = `Diferencia: ${money(diff)}`;
  el.className = `badge num ${diff < -0.01 ? 'err' : 'ok'}`;
}

function exportExecutivePdf() {
  const ov = state.overview || {};
  const k = ov.kpis || {};
  const net = roundMoney(Number(k.collected_today || 0) - Number(k.disbursed_today || 0) - Number(k.expenses_today || 0));
  const area = document.getElementById('printReportArea');
  area.innerHTML = `
    <h1>Reporte Ejecutivo — ${escapeHTML(user?.companyName || 'Empresa')}</h1>
    <p>Fecha: ${escapeHTML(ov.today || getPeruDate())} · Generado por: ${escapeHTML(user?.fullName || '')}</p>
    <h2>Indicadores del Día</h2>
    <table>
      <tr><th>Cobrado hoy</th><th>Prestado hoy</th><th>Gastos hoy</th><th>Caja neta</th><th>Saldo en calle</th><th>Morosidad</th></tr>
      <tr>
        <td>${money(k.collected_today)}</td>
        <td>${money(k.disbursed_today)}</td>
        <td>${money(k.expenses_today)}</td>
        <td>${money(net)}</td>
        <td>${money(k.street_balance)}</td>
        <td>${Number(k.delinquency_rate || 0).toFixed(1)}% (${k.overdue_loans_count || 0})</td>
      </tr>
    </table>
    <h2>Rendimiento por Cobrador</h2>
    <table>
      <tr><th>Cobrador</th><th>Cobrado</th><th>Meta diaria</th><th>Efectivo</th><th>Yape</th><th>Plin</th><th>Pagos</th></tr>
      ${(ov.byCollector || [])
        .map(
          (b) => `<tr>
            <td>${escapeHTML(b.full_name)} (@${escapeHTML(b.username)})</td>
            <td>${money(b.collected_today)}</td>
            <td>${money(b.daily_goal)}</td>
            <td>${money(b.cash_today)}</td>
            <td>${money(b.yape_today)}</td>
            <td>${money(b.plin_today)}</td>
            <td>${b.payments_today || 0}</td>
          </tr>`
        )
        .join('')}
    </table>
    <h2>Cuadres de Caja Recientes</h2>
    <table>
      <tr><th>Fecha</th><th>Cobrador</th><th>Esperado</th><th>Entregado</th><th>Diferencia</th><th>Detalle</th></tr>
      ${(ov.closures || [])
        .slice(0, 15)
        .map(
          (c) => `<tr>
            <td>${escapeHTML(c.close_date)}</td>
            <td>${escapeHTML(c.collector_name || '')}</td>
            <td>${money(c.expected_amount)}</td>
            <td>${money(c.delivered_amount)}</td>
            <td>${money(c.difference)}</td>
            <td>${escapeHTML(c.note || '')}</td>
          </tr>`
        )
        .join('')}
    </table>
  `;
  haptic(12);
  window.print();
}

export function initAdminHandlers() {
  document.getElementById('btnAdminExportCsv')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    setButtonLoading(btn, true, 'Exportando...');
    try {
      await downloadAuthenticatedFile('/api/admin/export/payments.csv', `prestafacil-pagos-${getPeruDate()}.csv`);
      toast('CSV descargado.', 'ok');
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      setButtonLoading(btn, false);
    }
  });

  document.getElementById('btnAdminExportPdf')?.addEventListener('click', exportExecutivePdf);

  document.getElementById('adminMapCollectorSelect')?.addEventListener('change', (e) => {
    mapCollectorFilter = e.target.value;
    renderAdminLiveTab();
  });

  document.getElementById('adminCarteraSearch')?.addEventListener('input', debounce(renderCartera, 140));
  document.getElementById('adminCarteraColFilter')?.addEventListener('change', (e) => {
    carteraCollectorFilter = e.target.value;
    renderCartera();
  });

  document.querySelectorAll('[data-adm-cfilter]').forEach((chip) => {
    chip.addEventListener('click', () => {
      carteraFilter = chip.dataset.admCfilter;
      document.querySelectorAll('[data-adm-cfilter]').forEach((x) => x.classList.toggle('active', x === chip));
      haptic(8);
      renderCartera();
    });
  });

  document.getElementById('btnBulkReassignApply')?.addEventListener('click', async (e) => {
    const targetId = document.getElementById('bulkTargetCollector')?.value;
    if (!targetId || !selectedClientIds.size) return toast('Selecciona clientes y cobrador destino.', 'warn');
    const btn = e.currentTarget;
    setButtonLoading(btn, true, 'Aplicando...');
    try {
      const res = await apiFetch('/api/admin/reassign', {
        method: 'POST',
        body: JSON.stringify({ clientIds: [...selectedClientIds], collectorId: targetId }),
      });
      selectedClientIds.clear();
      toast(`${res.updated} cliente(s) reasignados.`, 'ok');
      await refreshAdminData();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      setButtonLoading(btn, false);
    }
  });

  document.getElementById('btnBulkClear')?.addEventListener('click', () => {
    selectedClientIds.clear();
    renderCartera();
  });

  document.getElementById('btnOpenRouteTransfer')?.addEventListener('click', () => {
    populateCollectorDropdowns();
    openSheet('sheetTransferRoute');
  });

  document.getElementById('formTransferRoute')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('transferRouteSubmitBtn');
    const fromCollectorId = document.getElementById('transferFromCollector').value;
    const toCollectorId = document.getElementById('transferToCollector').value;
    setButtonLoading(btn, true, 'Transfiriendo...');
    try {
      const res = await apiFetch('/api/admin/reassign', {
        method: 'POST',
        body: JSON.stringify({ fromCollectorId, toCollectorId }),
      });
      closeSheet('sheetTransferRoute');
      toast(`Ruta transferida (${res.updated} clientes).`, 'ok');
      await refreshAdminData();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      setButtonLoading(btn, false);
    }
  });

  document.getElementById('btnOpenNewCollector')?.addEventListener('click', () => openSheet('sheetNewCollector'));
  document.getElementById('btnGenColPass')?.addEventListener('click', () => {
    document.getElementById('newColPass').value = generatePassword(10);
    haptic(8);
  });
  document.getElementById('formNewCollector')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('newColSubmitBtn');
    setButtonLoading(btn, true, 'Creando...');
    try {
      await apiFetch('/api/admin/collectors', {
        method: 'POST',
        body: JSON.stringify({
          fullName: document.getElementById('newColName').value.trim(),
          username: document.getElementById('newColUser').value.trim(),
          password: document.getElementById('newColPass').value,
        }),
      });
      e.target.reset();
      closeSheet('sheetNewCollector');
      toast('Cobrador creado.', 'ok');
      await refreshAdminData();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      setButtonLoading(btn, false);
    }
  });

  document.getElementById('clsDeliveredInput')?.addEventListener('input', updateClosureDiff);
  document.getElementById('formCashClosure')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!closureTarget) return;
    const btn = document.getElementById('clsSubmitBtn');
    setButtonLoading(btn, true, 'Guardando...');
    try {
      await apiFetch('/api/admin/closures', {
        method: 'POST',
        body: JSON.stringify({
          collectorId: closureTarget.id,
          deliveredAmount: Number(document.getElementById('clsDeliveredInput').value),
          note: document.getElementById('clsNoteInput').value.trim(),
        }),
      });
      closeSheet('sheetCashClosure');
      toast('Cuadre de caja registrado.', 'ok');
      await refreshAdminData();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      setButtonLoading(btn, false);
    }
  });

  document.getElementById('formNewExpense')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btnExpenseSubmit');
    setButtonLoading(btn, true, 'Guardando...');
    try {
      await apiFetch('/api/admin/expenses', {
        method: 'POST',
        body: JSON.stringify({
          category: document.getElementById('expCatInput').value.trim(),
          amount: Number(document.getElementById('expAmtInput').value),
          note: document.getElementById('expNoteInput').value.trim(),
        }),
      });
      e.target.reset();
      toast('Gasto registrado.', 'ok');
      await refreshAdminData();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      setButtonLoading(btn, false);
    }
  });

  document.getElementById('adminAuditFilter')?.addEventListener('change', () => loadAuditsPage(1));

  document.getElementById('view-admin')?.addEventListener('change', async (e) => {
    const chk = e.target.closest('input[data-select-client]');
    if (chk) {
      if (chk.checked) selectedClientIds.add(chk.dataset.selectClient);
      else selectedClientIds.delete(chk.dataset.selectClient);
      renderCartera();
      return;
    }

    const sel = e.target.closest('select[data-reassign-single]');
    if (sel && sel.value) {
      try {
        await apiFetch('/api/admin/reassign', {
          method: 'POST',
          body: JSON.stringify({ clientId: sel.dataset.reassignSingle, collectorId: sel.value }),
        });
        toast('Ruta reasignada.', 'ok');
        await refreshAdminData();
      } catch (err) {
        toast(err.message, 'err');
      }
    }
  });

  document.getElementById('view-admin')?.addEventListener('click', async (e) => {
    const dosBtn = e.target.closest('[data-admin-dossier]');
    if (dosBtn) {
      openClientDossier({
        clientId: dosBtn.dataset.adminDossier,
        stateGetter: getAdminState,
        onMutated: refreshAdminData,
        role: 'admin',
      });
      return;
    }

    const clsBtn = e.target.closest('[data-open-closure]');
    if (clsBtn) {
      openClosureSheet(clsBtn.dataset.openClosure);
      return;
    }

    const passBtn = e.target.closest('[data-col-pass]');
    if (passBtn) {
      const np = await openPromptSheet({
        title: 'Cambiar clave de cobrador',
        subtitle: `Se revocarán inmediatamente todas las sesiones activas de @${passBtn.dataset.user}.`,
        label: 'Nueva contraseña (mín. 6 caracteres)',
        defaultValue: generatePassword(10),
        minLength: 6,
        generateBtn: true,
        confirmLabel: 'Cambiar y revocar sesiones',
      });
      if (!np) return;
      try {
        await apiFetch(`/api/admin/collectors/${encodeURIComponent(passBtn.dataset.colPass)}`, {
          method: 'PATCH',
          body: JSON.stringify({ newPassword: np }),
        });
        toast('Clave actualizada y sesiones revocadas.', 'ok');
      } catch (err) {
        toast(err.message, 'err');
      }
      return;
    }

    const deactBtn = e.target.closest('[data-col-deactivate]');
    if (deactBtn) {
      const ok = await openConfirmSheet({
        title: `Desactivar a @${deactBtn.dataset.user}`,
        message: 'Se cerrará su sesión inmediatamente. Su historial de pagos y clientes se conservará intacto.',
        confirmLabel: 'Desactivar',
        danger: true,
      });
      if (!ok) return;
      try {
        await apiFetch(`/api/admin/collectors/${encodeURIComponent(deactBtn.dataset.colDeactivate)}`, { method: 'DELETE' });
        toast('Cobrador desactivado.', 'ok');
        await refreshAdminData();
      } catch (err) {
        toast(err.message, 'err');
      }
      return;
    }

    const reactBtn = e.target.closest('[data-col-reactivate]');
    if (reactBtn) {
      try {
        await apiFetch(`/api/admin/collectors/${encodeURIComponent(reactBtn.dataset.colReactivate)}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: 'active' }),
        });
        toast('Cobrador reactivado.', 'ok');
        await refreshAdminData();
      } catch (err) {
        toast(err.message, 'err');
      }
      return;
    }

    const delExp = e.target.closest('[data-del-expense]');
    if (delExp) {
      const ok = await openConfirmSheet({
        title: 'Eliminar gasto operativo',
        message: '¿Deseas eliminar este gasto? Quedará registrado en auditoría.',
        confirmLabel: 'Eliminar',
        danger: true,
      });
      if (!ok) return;
      try {
        await apiFetch(`/api/admin/expenses/${encodeURIComponent(delExp.dataset.delExpense)}`, { method: 'DELETE' });
        toast('Gasto eliminado.', 'ok');
        await refreshAdminData();
      } catch (err) {
        toast(err.message, 'err');
      }
      return;
    }

    const audBtn = e.target.closest('[data-aud-page]');
    if (audBtn) {
      loadAuditsPage(Number(audBtn.dataset.audPage));
    }
  });
}
