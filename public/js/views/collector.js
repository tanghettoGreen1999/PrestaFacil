/**
 * Collector Experience Module
 * Dock: Inicio | Clientes | Préstamos | Ruta GPS | Buscar + FAB Speed Dial
 * Offline-first with IndexedDB snapshots + idempotent mutation queue
 */

import {
  escapeHTML,
  money,
  roundMoney,
  getPeruDate,
  getPeruTime,
  evaluate24Quotas,
  generate24Schedule,
  haversineMeters,
  formatDistance,
  buildWaUrl,
  toast,
  haptic,
  debounce,
} from '../utils.js';
import { apiFetch, mutateOfflineSafe } from '../api.js';
import { saveSnapshot, loadSnapshot } from '../db.js';
import { openSheet, closeSheet, setFabOpen } from '../ui.js';
import { generateTicketPNG, shareTicketUnified } from '../ticket.js';
import { CollectorGpsController } from '../map.js';
import { openClientDossier } from './dossier.js';

let user = null;
let state = { clients: [], loans: [], payments: [], media: [] };
let activeFilter = 'pendientes'; // pendientes | cercanos | mora | cobrados | todos
let loanStatusFilter = 'activo';
let activePayContext = null; // { loan, client }
let lastTicketContext = null;
let gpsController = null;
let speechRecognition = null;
let isListening = false;

export function getCollectorState() {
  return state;
}

export async function mountCollector(currentUser) {
  user = currentUser;
  document.getElementById('collectorHeaderSub').textContent = `${user.companyName} · ${user.fullName}`;

  if (!gpsController) {
    gpsController = new CollectorGpsController({
      onSelectClient: (client, userPos) => renderMapTargetCard(client, userPos),
      onPositionUpdate: () => {
        if (activeFilter === 'cercanos') renderAgenda();
      },
    });
  }
  gpsController.startTracking(true);

  // 1. Hydrate immediately from IndexedDB snapshot for instant offline-first boot
  const snapKey = `col:${user.companyId}:${user.id}`;
  const cached = await loadSnapshot(snapKey).catch(() => null);
  if (cached?.data) {
    state = cached.data;
    renderAllCollector();
  }

  // 2. Refresh live from Cloudflare D1
  await refreshCollectorData();
}

export function unmountCollector() {
  gpsController?.stopTracking();
  if (speechRecognition && isListening) {
    try {
      speechRecognition.stop();
    } catch {}
  }
}

export async function refreshCollectorData() {
  if (!user) return;
  try {
    const sync = await apiFetch('/api/app/sync');
    state = {
      clients: sync.clients || [],
      loans: sync.loans || [],
      payments: sync.payments || [],
      media: sync.media || [],
      today: sync.today || getPeruDate(),
    };
    await saveSnapshot(`col:${user.companyId}:${user.id}`, state).catch(() => {});
    renderAllCollector();
  } catch (err) {
    if (!state.clients.length) {
      toast('Modo offline: sin datos previos en caché', 'warn');
    }
  }
}

export function onCollectorTabActivated(tab) {
  if (tab === 'mapa') {
    setTimeout(() => {
      gpsController?.mount(state.clients, state.loans, state.payments);
      renderNearbyRouteList();
    }, 60);
  }
  if (tab === 'buscar') {
    renderUniversalSearch();
    updateEmulator();
  }
}

function renderAllCollector() {
  renderHomeDashboard();
  renderAgenda();
  renderClientsList();
  renderLoansList();
  renderUniversalSearch();
  populateClientSelects();
}

function renderHomeDashboard() {
  const today = getPeruDate();
  const activeLoans = state.loans.filter((l) => l.status === 'activo');
  const todayPays = state.payments.filter((p) => p.paid_date === today);

  const collectedToday = roundMoney(todayPays.reduce((s, p) => s + Number(p.amount || 0), 0));
  const dailyGoal = roundMoney(activeLoans.reduce((s, l) => s + Number(l.daily_quota || 0), 0));
  const pct = dailyGoal > 0 ? Math.min(100, Math.round((collectedToday / dailyGoal) * 100)) : 0;
  const streetBalance = roundMoney(activeLoans.reduce((s, l) => s + Math.max(0, Number(l.total) - Number(l.paid_amount)), 0));

  let moraCount = 0;
  for (const l of activeLoans) {
    const ev = evaluate24Quotas(l, state.payments.filter((p) => p.loan_id === l.id), today);
    if (ev.isOverdue) moraCount++;
  }

  let cash = 0,
    yape = 0,
    plin = 0;
  for (const p of todayPays) {
    const a = Number(p.amount || 0);
    if (p.method === 'Yape') yape += a;
    else if (p.method === 'Plin') plin += a;
    else cash += a;
  }

  document.getElementById('colGoalPct').textContent = `${pct}%`;
  document.getElementById('colGoalBar').style.width = `${pct}%`;
  document.getElementById('colGoalDetail').textContent = `${money(collectedToday)} de ${money(dailyGoal)}`;
  document.getElementById('colKpiToday').textContent = money(collectedToday);
  document.getElementById('colKpiStreet').textContent = money(streetBalance);
  document.getElementById('colKpiMora').textContent = String(moraCount);
  document.getElementById('colKpiClients').textContent = String(state.clients.length);

  document.getElementById('colCashEf').textContent = money(cash);
  document.getElementById('colCashYa').textContent = money(yape);
  document.getElementById('colCashPl').textContent = money(plin);
}

/**
 * Agenda grouped by client with chips: Pendientes, Cercanos GPS, En Mora, Cobrados, Todos
 */
function renderAgenda() {
  const today = getPeruDate();
  const activeLoans = state.loans.filter((l) => l.status === 'activo');
  const todayPays = state.payments.filter((p) => p.paid_date === today);
  const cMap = new Map(state.clients.map((c) => [c.id, c]));

  // Group active loans by client_id
  const groups = new Map();
  for (const l of activeLoans) {
    const client = cMap.get(l.client_id);
    if (!client) continue;
    if (!groups.has(client.id)) {
      groups.set(client.id, { client, loans: [] });
    }
    groups.get(client.id).loans.push(l);
  }

  const userPos = gpsController?.userPos || null;
  let items = [...groups.values()].map(({ client, loans }) => {
    const primaryLoan = loans[0];
    const totalQuota = roundMoney(loans.reduce((s, l) => s + Number(l.daily_quota || 0), 0));
    const totalRem = roundMoney(loans.reduce((s, l) => s + Math.max(0, Number(l.total) - Number(l.paid_amount)), 0));
    const paidTodayAmt = roundMoney(
      todayPays.filter((p) => p.client_id === client.id).reduce((s, p) => s + Number(p.amount || 0), 0)
    );
    const paidToday = paidTodayAmt > 0;

    let maxOverdueDays = 0;
    for (const l of loans) {
      const ev = evaluate24Quotas(l, state.payments.filter((p) => p.loan_id === l.id), today);
      if (ev.overdueCount > maxOverdueDays) maxOverdueDays = ev.overdueCount;
    }

    let distanceMeters = Infinity;
    if (userPos && Number.isFinite(Number(client.lat)) && Number.isFinite(Number(client.lng)) && (Number(client.lat) !== 0 || Number(client.lng) !== 0)) {
      distanceMeters = haversineMeters(userPos.lat, userPos.lng, Number(client.lat), Number(client.lng));
    }

    return {
      client,
      loans,
      primaryLoan,
      totalQuota,
      totalRem,
      paidToday,
      paidTodayAmt,
      inMora: maxOverdueDays > 0,
      maxOverdueDays,
      distanceMeters,
    };
  });

  if (activeFilter === 'pendientes') {
    items = items.filter((x) => !x.paidToday);
  } else if (activeFilter === 'mora') {
    items = items.filter((x) => x.inMora).sort((a, b) => b.maxOverdueDays - a.maxOverdueDays);
  } else if (activeFilter === 'cobrados') {
    items = items.filter((x) => x.paidToday);
  } else if (activeFilter === 'cercanos') {
    items = items.filter((x) => !x.paidToday).sort((a, b) => a.distanceMeters - b.distanceMeters);
  }

  const listEl = document.getElementById('colAgendaList');
  if (!items.length) {
    listEl.innerHTML = `<div class="empty-state small">No hay clientes en el filtro <strong>${escapeHTML(activeFilter)}</strong>.</div>`;
    return;
  }

  listEl.innerHTML = items
    .map((item) => {
      const name = `${item.client.first_name} ${item.client.last_name}`.trim();
      const distBadge = Number.isFinite(item.distanceMeters)
        ? `<span class="badge info num">${escapeHTML(formatDistance(item.distanceMeters))}</span>`
        : '';
      const statusBadge = item.paidToday
        ? `<span class="badge ok num">Cobrado ${money(item.paidTodayAmt)}</span>`
        : item.inMora
          ? `<span class="badge err num">${item.maxOverdueDays}d mora</span>`
          : `<span class="badge warn">Pendiente</span>`;

      const multiLoansTag = item.loans.length > 1 ? `<span class="badge">${item.loans.length} créditos</span>` : '';

      const loanRows =
        item.loans.length === 1
          ? `<button type="button" class="btn-primary btn-sm" data-open-pay="${escapeHTML(item.primaryLoan.id)}">Cobrar ${money(item.primaryLoan.daily_quota)}</button>`
          : item.loans
              .map(
                (ln, idx) =>
                  `<button type="button" class="btn-primary btn-sm" data-open-pay="${escapeHTML(ln.id)}">Cobrar #${idx + 1} (${money(ln.daily_quota)})</button>`
              )
              .join('');

      const waHref = item.client.phone
        ? buildWaUrl(item.client.phone, `Hola ${name}, te saludamos de ${user.companyName}. Cuota diaria: ${money(item.totalQuota)} (Saldo: ${money(item.totalRem)}).`)
        : '';

      return `
        <article class="card agenda-card">
          <div class="agenda-top">
            <div style="cursor:pointer; flex:1; min-width:0;" data-col-dossier="${escapeHTML(item.client.id)}">
              <div class="agenda-name">${escapeHTML(name)}</div>
              <div class="agenda-meta">${escapeHTML(item.client.address || 'Sin dirección')}</div>
              <div class="row" style="margin-top:6px; flex-wrap:wrap; gap:5px;">
                ${statusBadge} ${distBadge} ${multiLoansTag}
              </div>
            </div>
            <div style="text-align:right; flex-shrink:0;">
              <div class="xs muted">Saldo</div>
              <div class="num" style="font-weight:900; font-size:16px;">${money(item.totalRem)}</div>
              <div class="xs muted num">Cuota ${money(item.totalQuota)}</div>
            </div>
          </div>
          <div class="agenda-actions">
            ${loanRows}
            <button type="button" class="btn-secondary btn-sm" data-col-dossier="${escapeHTML(item.client.id)}">Ficha</button>
            ${waHref ? `<a class="btn-secondary btn-sm btn-link" href="${waHref}" target="_blank" rel="noopener">WA</a>` : ''}
            ${
              Number.isFinite(Number(item.client.lat)) && Number.isFinite(Number(item.client.lng)) && (Number(item.client.lat) !== 0 || Number(item.client.lng) !== 0)
                ? `<button type="button" class="btn-info btn-sm" data-route-client="${escapeHTML(item.client.id)}">Ruta</button>`
                : ''
            }
          </div>
        </article>
      `;
    })
    .join('');
}

function renderClientsList() {
  const q = (document.getElementById('colClientFilterInput')?.value || '').trim().toLowerCase();
  const filtered = state.clients.filter((c) => {
    if (!q) return true;
    return (
      `${c.first_name} ${c.last_name}`.toLowerCase().includes(q) ||
      String(c.dni || '').toLowerCase().includes(q) ||
      String(c.phone || '').toLowerCase().includes(q)
    );
  });

  const el = document.getElementById('colClientsList');
  if (!filtered.length) {
    el.innerHTML = '<div class="empty-state small">Sin clientes registrados. Usa el botón + para agregar uno.</div>';
    return;
  }

  el.innerHTML = filtered
    .map((c) => {
      const photos = state.media.filter((m) => m.client_id === c.id && m.field_name !== 'confirmationVideo').length;
      const hasVideo = state.media.some((m) => m.client_id === c.id && m.field_name === 'confirmationVideo');
      const activeCount = state.loans.filter((l) => l.client_id === c.id && l.status === 'activo').length;
      return `
        <article class="card card-interactive row-between" data-col-dossier="${escapeHTML(c.id)}">
          <div style="min-width:0; flex:1;">
            <strong>${escapeHTML(c.first_name)} ${escapeHTML(c.last_name)}</strong>
            <p class="xs muted">DNI: ${escapeHTML(c.dni || '—')} · ${escapeHTML(c.address || 'Sin dirección')}</p>
            <div class="row" style="margin-top:6px; gap:5px; flex-wrap:wrap;">
              <span class="badge ${photos >= 6 ? 'ok' : ''}">R2: ${photos}/6 fotos</span>
              ${hasVideo ? '<span class="badge ok">Video</span>' : ''}
              ${activeCount > 0 ? `<span class="badge info">${activeCount} activo(s)</span>` : ''}
            </div>
          </div>
          <button type="button" class="btn-secondary btn-sm">Expediente</button>
        </article>
      `;
    })
    .join('');
}

function renderLoansList() {
  const cMap = new Map(state.clients.map((c) => [c.id, c]));
  const filtered = state.loans.filter((l) => (loanStatusFilter === 'todos' ? true : l.status === loanStatusFilter));
  const el = document.getElementById('colLoansList');

  if (!filtered.length) {
    el.innerHTML = '<div class="empty-state small">No hay préstamos en esta categoría.</div>';
    return;
  }

  el.innerHTML = filtered
    .map((l) => {
      const c = cMap.get(l.client_id);
      const name = c ? `${c.first_name} ${c.last_name}` : 'Cliente';
      const rem = Math.max(0, roundMoney(Number(l.total) - Number(l.paid_amount)));
      const pct = Math.min(100, Math.round((Number(l.paid_amount || 0) / Math.max(0.01, Number(l.total))) * 100));
      return `
        <article class="card">
          <div class="row-between">
            <div style="cursor:pointer;" data-col-dossier="${escapeHTML(l.client_id)}">
              <strong>${escapeHTML(name)}</strong>
              <span class="badge ${l.status === 'activo' ? 'ok' : l.status === 'pagado' ? 'info' : 'warn'}">${escapeHTML(l.status)}</span>
              <p class="xs muted num">Inicio: ${escapeHTML(l.start_date)} · Capital: ${money(l.principal)} (+${Number(l.interest)}%)</p>
            </div>
            <div style="text-align:right;">
              <div class="num" style="font-weight:900;">${money(rem)}</div>
              <div class="xs muted num">${money(l.daily_quota)}/d</div>
            </div>
          </div>
          <div class="progress-track" style="height:6px; margin-top:8px;">
            <div class="progress-fill" style="width:${pct}%"></div>
          </div>
          <div class="row-between" style="margin-top:10px;">
            <span class="xs muted num">Pagado: ${money(l.paid_amount)} / ${money(l.total)} (${pct}%)</span>
            <div class="row">
              <button type="button" class="btn-secondary btn-sm" data-col-dossier="${escapeHTML(l.client_id)}">Calendario</button>
              ${l.status === 'activo' ? `<button type="button" class="btn-primary btn-sm" data-open-pay="${escapeHTML(l.id)}">Cobrar</button>` : ''}
            </div>
          </div>
        </article>
      `;
    })
    .join('');
}

function renderNearbyRouteList() {
  const el = document.getElementById('colMapNearbyList');
  if (!el) return;
  const userPos = gpsController?.userPos || null;
  const withCoords = state.clients
    .filter((c) => Number.isFinite(Number(c.lat)) && Number.isFinite(Number(c.lng)) && (Number(c.lat) !== 0 || Number(c.lng) !== 0))
    .map((c) => ({
      c,
      dist: userPos ? haversineMeters(userPos.lat, userPos.lng, Number(c.lat), Number(c.lng)) : Infinity,
    }))
    .sort((a, b) => a.dist - b.dist)
    .slice(0, 12);

  if (!withCoords.length) {
    el.innerHTML = '<div class="empty-state small">Aún no hay clientes con coordenadas GPS. Abre una ficha para guardar su pin GPS.</div>';
    return;
  }

  el.innerHTML = withCoords
    .map(
      ({ c, dist }) => `
      <div class="card card-compact row-between">
        <div>
          <strong class="small">${escapeHTML(c.first_name)} ${escapeHTML(c.last_name)}</strong>
          <p class="xs muted">${escapeHTML(c.address || 'Sin dirección')}${Number.isFinite(dist) ? ` · ${escapeHTML(formatDistance(dist))}` : ''}</p>
        </div>
        <button type="button" class="btn-primary btn-sm" data-route-client="${escapeHTML(c.id)}">Navegar</button>
      </div>
    `
    )
    .join('');
}

function renderMapTargetCard(client, userPos) {
  const card = document.getElementById('mapTargetCard');
  if (!card || !client) return;
  const activeLoan = state.loans.find((l) => l.client_id === client.id && l.status === 'activo');
  const dist =
    userPos && Number.isFinite(Number(client.lat))
      ? formatDistance(haversineMeters(userPos.lat, userPos.lng, Number(client.lat), Number(client.lng)))
      : '';
  card.classList.remove('hidden');
  card.innerHTML = `
    <div class="row-between">
      <div>
        <strong>${escapeHTML(client.first_name)} ${escapeHTML(client.last_name)}</strong>
        <p class="xs muted">${escapeHTML(client.address || 'Sin dirección')}${dist ? ` · ${escapeHTML(dist)}` : ''}</p>
      </div>
      <button type="button" class="btn-ghost btn-icon" id="btnCloseMapTarget" aria-label="Cerrar">✕</button>
    </div>
    <div class="row" style="margin-top:10px; flex-wrap:wrap;">
      <button type="button" class="btn-primary btn-sm" style="flex:1;" id="btnStartOsrmRoute">Ir (OSRM)</button>
      ${activeLoan ? `<button type="button" class="btn-secondary btn-sm" data-open-pay="${escapeHTML(activeLoan.id)}">Cobrar</button>` : ''}
      <button type="button" class="btn-secondary btn-sm" data-col-dossier="${escapeHTML(client.id)}">Ficha</button>
    </div>
  `;
  document.getElementById('btnCloseMapTarget').onclick = () => gpsController?.clearRoute();
  document.getElementById('btnStartOsrmRoute').onclick = () => gpsController?.routeToClient(client, true);
}

/* ---------- UNIVERSAL SEARCH + VOICE DICTATION + CREDIT EMULATOR ---------- */
function renderUniversalSearch() {
  const q = (document.getElementById('universalSearchInput')?.value || '').trim().toLowerCase();
  const box = document.getElementById('universalSearchResults');
  if (!box) return;

  if (!q) {
    box.innerHTML = '<p class="xs muted" style="padding:4px 2px;">Escribe o dicta un nombre, DNI, teléfono, dirección o nota para buscar al instante.</p>';
    return;
  }

  const matchedClients = state.clients.filter((c) => {
    const blob = `${c.first_name} ${c.last_name} ${c.dni || ''} ${c.phone || ''} ${c.address || ''} ${c.notes || ''}`.toLowerCase();
    return blob.includes(q);
  });

  if (!matchedClients.length) {
    box.innerHTML = `<div class="empty-state small">Sin resultados para "${escapeHTML(q)}".</div>`;
    return;
  }

  box.innerHTML = matchedClients
    .slice(0, 15)
    .map((c) => {
      const loan = state.loans.find((l) => l.client_id === c.id && l.status === 'activo');
      const rem = loan ? Math.max(0, roundMoney(Number(loan.total) - Number(loan.paid_amount))) : 0;
      return `
        <div class="card card-compact row-between">
          <div style="cursor:pointer; flex:1;" data-col-dossier="${escapeHTML(c.id)}">
            <strong>${escapeHTML(c.first_name)} ${escapeHTML(c.last_name)}</strong>
            <p class="xs muted">DNI: ${escapeHTML(c.dni || '—')} · ${escapeHTML(c.address || '—')}</p>
            ${loan ? `<p class="xs text-accent num">Saldo activo: ${money(rem)} (${money(loan.daily_quota)}/d)</p>` : ''}
          </div>
          <div class="row">
            ${loan ? `<button type="button" class="btn-primary btn-sm" data-open-pay="${escapeHTML(loan.id)}">Cobrar</button>` : ''}
            <button type="button" class="btn-secondary btn-sm" data-col-dossier="${escapeHTML(c.id)}">Ficha</button>
          </div>
        </div>
      `;
    })
    .join('');
}

function updateEmulator() {
  const cap = Math.max(0, Number(document.getElementById('emuCapInput')?.value || 0));
  const intr = Math.max(0, Number(document.getElementById('emuIntInput')?.value || 0));
  const start = document.getElementById('emuStartInput')?.value || getPeruDate();
  const total = roundMoney(cap * (1 + intr / 100));
  const profit = roundMoney(total - cap);
  const daily = roundMoney(total / 24);
  const sched = generate24Schedule(start);
  const endDate = sched[sched.length - 1] || '—';

  document.getElementById('emuOutTotal').textContent = money(total);
  document.getElementById('emuOutDaily').textContent = money(daily);
  document.getElementById('emuOutProfit').textContent = money(profit);
  document.getElementById('emuOutEnd').textContent = `Fin 24 cuotas (sin domingos): ${endDate}`;
}

function toggleVoiceSearch() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) {
    toast('Dictado por voz no soportado en este navegador.', 'warn');
    return;
  }
  const btn = document.getElementById('btnVoiceSearch');
  if (isListening && speechRecognition) {
    speechRecognition.stop();
    return;
  }
  speechRecognition = new SR();
  speechRecognition.lang = 'es-PE';
  speechRecognition.interimResults = false;
  speechRecognition.maxAlternatives = 1;

  speechRecognition.onstart = () => {
    isListening = true;
    btn?.classList.add('listening');
    haptic(12);
    toast('Escuchando... dicta nombre o DNI', 'ok', 2000);
  };
  speechRecognition.onresult = (event) => {
    const transcript = event.results?.[0]?.[0]?.transcript || '';
    const input = document.getElementById('universalSearchInput');
    if (input) {
      input.value = transcript;
      renderUniversalSearch();
    }
  };
  speechRecognition.onerror = () => toast('No se pudo reconocer voz.', 'warn');
  speechRecognition.onend = () => {
    isListening = false;
    btn?.classList.remove('listening');
  };
  speechRecognition.start();
}

function populateClientSelects() {
  const opts =
    state.clients
      .map((c) => `<option value="${escapeHTML(c.id)}">${escapeHTML(c.first_name)} ${escapeHTML(c.last_name)}${c.dni ? ` (${escapeHTML(c.dni)})` : ''}</option>`)
      .join('') || '<option value="">Crea un cliente primero</option>';
  const el = document.getElementById('loanClientSelect');
  if (el) el.innerHTML = opts;
}

/* ---------- 2-TAP PAYMENT BOTTOM SHEET ---------- */
function openPaySheet(loanId) {
  const loan = state.loans.find((l) => l.id === loanId);
  if (!loan) return;
  const client = state.clients.find((c) => c.id === loan.client_id);
  const rem = Math.max(0, roundMoney(Number(loan.total) - Number(loan.paid_amount)));
  const q = Number(loan.daily_quota || 0);
  activePayContext = { loan, client, rem };

  const clientName = client ? `${client.first_name} ${client.last_name}`.trim() : 'Cliente';
  document.getElementById('paySheetClient').textContent = clientName;
  document.getElementById('paySheetMeta').textContent = `Cuota: ${money(q)} · Saldo pendiente: ${money(rem)}`;
  document.getElementById('payAmountInput').value = String(Math.min(rem, q).toFixed(2));
  document.getElementById('payNoteInput').value = '';

  const half = roundMoney(Math.min(rem, q * 0.5));
  const one = roundMoney(Math.min(rem, q));
  const two = roundMoney(Math.min(rem, q * 2));

  document.getElementById('payQuickChips').innerHTML = `
    <button type="button" class="quick-chip" data-quick-amt="${half}">½ cuota<span>${money(half)}</span></button>
    <button type="button" class="quick-chip active" data-quick-amt="${one}">1 cuota<span>${money(one)}</span></button>
    <button type="button" class="quick-chip" data-quick-amt="${two}">2 cuotas<span>${money(two)}</span></button>
    <button type="button" class="quick-chip" data-quick-amt="${rem}">Liquidar<span>${money(rem)}</span></button>
  `;

  // Default method Efectivo
  document.querySelectorAll('#payMethodPills .method-pill').forEach((b) => {
    b.classList.toggle('active', b.dataset.method === 'Efectivo');
  });

  openSheet('sheetPay');
}

function openCashClosureSummary() {
  const today = getPeruDate();
  const todayPays = state.payments.filter((p) => p.paid_date === today);
  let ef = 0,
    ya = 0,
    pl = 0;
  for (const p of todayPays) {
    const a = Number(p.amount || 0);
    if (p.method === 'Yape') ya += a;
    else if (p.method === 'Plin') pl += a;
    else ef += a;
  }
  const total = roundMoney(ef + ya + pl);
  document.getElementById('colClosureDate').textContent = `Resumen del ${today} (${todayPays.length} cobros)`;
  document.getElementById('colClosureEf').textContent = money(ef);
  document.getElementById('colClosureYa').textContent = money(ya);
  document.getElementById('colClosurePl').textContent = money(pl);
  document.getElementById('colClosureTotal').textContent = money(total);
  openSheet('sheetCollectorClosure');
}

/* ---------- EVENT BINDINGS ---------- */
export function initCollectorHandlers(switchCollectorTab) {
  // Agenda filter chips
  document.querySelectorAll('[data-cfilter]').forEach((chip) => {
    chip.addEventListener('click', () => {
      activeFilter = chip.dataset.cfilter;
      document.querySelectorAll('[data-cfilter]').forEach((x) => x.classList.toggle('active', x === chip));
      haptic(8);
      renderAgenda();
    });
  });

  // Loan status chips
  document.querySelectorAll('[data-lfilter]').forEach((chip) => {
    chip.addEventListener('click', () => {
      loanStatusFilter = chip.dataset.lfilter;
      document.querySelectorAll('[data-lfilter]').forEach((x) => x.classList.toggle('active', x === chip));
      haptic(8);
      renderLoansList();
    });
  });

  document.getElementById('colClientFilterInput')?.addEventListener('input', debounce(renderClientsList, 140));
  document.getElementById('universalSearchInput')?.addEventListener('input', debounce(renderUniversalSearch, 140));
  document.getElementById('btnVoiceSearch')?.addEventListener('click', toggleVoiceSearch);
  document.getElementById('btnOpenColClosure')?.addEventListener('click', openCashClosureSummary);

  // Emulator inputs
  ['emuCapInput', 'emuIntInput', 'emuStartInput'].forEach((id) => {
    document.getElementById(id)?.addEventListener('input', updateEmulator);
  });
  const emuStart = document.getElementById('emuStartInput');
  if (emuStart && !emuStart.value) emuStart.value = getPeruDate();

  document.getElementById('btnEmuToLoan')?.addEventListener('click', () => {
    document.getElementById('loanPrincipalInput').value = document.getElementById('emuCapInput').value;
    document.getElementById('loanInterestInput').value = document.getElementById('emuIntInput').value;
    document.getElementById('loanStartInput').value = document.getElementById('emuStartInput').value || getPeruDate();
    populateClientSelects();
    openSheet('sheetNewLoan');
  });

  // FAB Speed Dial actions
  document.getElementById('fabNewClient')?.addEventListener('click', () => {
    setFabOpen(false);
    openSheet('sheetNewClient');
  });
  document.getElementById('fabNewLoan')?.addEventListener('click', () => {
    setFabOpen(false);
    populateClientSelects();
    const sd = document.getElementById('loanStartInput');
    if (sd && !sd.value) sd.value = getPeruDate();
    openSheet('sheetNewLoan');
  });
  document.getElementById('fabEmulator')?.addEventListener('click', () => {
    setFabOpen(false);
    switchCollectorTab('buscar');
    document.getElementById('emulatorSection')?.scrollIntoView({ behavior: 'smooth' });
  });
  document.getElementById('fabClosure')?.addEventListener('click', () => {
    setFabOpen(false);
    openCashClosureSummary();
  });

  // Map HUD Controls
  document.getElementById('btnMapFullscreen')?.addEventListener('click', () => gpsController?.toggleFullscreen());
  document.getElementById('btnMapCompass')?.addEventListener('click', () => gpsController?.toggleCompass());
  document.getElementById('btnMapWake')?.addEventListener('click', () => gpsController?.toggleWakeLock());
  document.getElementById('btnMapVoice')?.addEventListener('click', () => gpsController?.toggleVoice());
  document.getElementById('btnMapRecenter')?.addEventListener('click', () => gpsController?.recenter());

  // New Client GPS capture button
  document.getElementById('btnCliCaptureGps')?.addEventListener('click', () => {
    if (!navigator.geolocation) return toast('GPS no disponible.', 'warn');
    toast('Obteniendo ubicación...', 'ok', 1500);
    navigator.geolocation.getCurrentPosition(
      (p) => {
        document.getElementById('cliLatInput').value = p.coords.latitude.toFixed(6);
        document.getElementById('cliLngInput').value = p.coords.longitude.toFixed(6);
        toast('GPS capturado.', 'ok');
      },
      () => toast('No se pudo obtener GPS.', 'err'),
      { enableHighAccuracy: true, timeout: 10000 }
    );
  });

  // Create Client (Offline-safe with mutationId)
  document.getElementById('formNewClient')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      firstName: document.getElementById('cliFirstInput').value.trim(),
      lastName: document.getElementById('cliLastInput').value.trim(),
      dni: document.getElementById('cliDniInput').value.trim(),
      phone: document.getElementById('cliPhoneInput').value.trim(),
      address: document.getElementById('cliAddrInput').value.trim(),
      notes: document.getElementById('cliNotesInput').value.trim(),
      lat: document.getElementById('cliLatInput').value || undefined,
      lng: document.getElementById('cliLngInput').value || undefined,
    };
    try {
      const res = await mutateOfflineSafe({
        endpoint: '/api/app/clients',
        payload,
        summary: `Nuevo cliente ${payload.firstName}`,
        companyId: user?.companyId,
      });
      e.target.reset();
      closeSheet('sheetNewClient');
      if (res.queued) {
        state.clients.unshift({
          id: res.mutationId,
          first_name: payload.firstName,
          last_name: payload.lastName,
          dni: payload.dni,
          phone: payload.phone,
          address: payload.address,
          notes: payload.notes,
          lat: payload.lat ? Number(payload.lat) : null,
          lng: payload.lng ? Number(payload.lng) : null,
        });
        renderAllCollector();
        toast('Cliente guardado offline. Se sincronizará al volver la señal.', 'warn');
      } else {
        toast('Cliente registrado.', 'ok');
        await refreshCollectorData();
      }
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // Create Loan (Offline-safe with mutationId)
  document.getElementById('formNewLoan')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      clientId: document.getElementById('loanClientSelect').value,
      principal: Number(document.getElementById('loanPrincipalInput').value),
      interest: Number(document.getElementById('loanInterestInput').value || 20),
      startDate: document.getElementById('loanStartInput').value || getPeruDate(),
    };
    if (!payload.clientId || payload.principal <= 0) return toast('Completa cliente y capital mayor a 0.', 'err');
    try {
      const res = await mutateOfflineSafe({
        endpoint: '/api/app/loans',
        payload,
        summary: `Préstamo S/${payload.principal}`,
        companyId: user?.companyId,
      });
      closeSheet('sheetNewLoan');
      if (res.queued) {
        toast('Préstamo en cola offline. Se sincronizará automáticamente.', 'warn');
      } else {
        toast('Préstamo de 24 cuotas creado.', 'ok');
        await refreshCollectorData();
      }
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // 2-Tap Payment Sheet quick chips & method pills
  document.getElementById('payQuickChips')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-quick-amt]');
    if (!btn) return;
    haptic(10);
    document.querySelectorAll('#payQuickChips .quick-chip').forEach((x) => x.classList.toggle('active', x === btn));
    document.getElementById('payAmountInput').value = Number(btn.dataset.quickAmt).toFixed(2);
  });

  document.getElementById('payMethodPills')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.method-pill');
    if (!btn) return;
    haptic(8);
    document.querySelectorAll('#payMethodPills .method-pill').forEach((x) => x.classList.toggle('active', x === btn));
  });

  // Confirm 2-Tap Payment -> Offline-safe + Canvas PNG Ticket + Unified WhatsApp
  document.getElementById('payConfirmBtn')?.addEventListener('click', async () => {
    if (!activePayContext) return;
    const { loan, client } = activePayContext;
    const amount = roundMoney(document.getElementById('payAmountInput').value);
    const activeMethodBtn = document.querySelector('#payMethodPills .method-pill.active');
    const method = activeMethodBtn?.dataset.method || 'Efectivo';
    const note = document.getElementById('payNoteInput').value.trim();

    if (!Number.isFinite(amount) || amount <= 0) {
      toast('Ingresa un monto mayor a 0.', 'err');
      return;
    }

    const paidDate = getPeruDate();
    const paidTime = getPeruTime();
    const btn = document.getElementById('payConfirmBtn');
    btn.disabled = true;

    try {
      const res = await mutateOfflineSafe({
        endpoint: '/api/app/payments',
        payload: { loanId: loan.id, amount, method, note, paidDate, paidTime },
        summary: `Cobro ${money(amount)} (${method})`,
        companyId: user?.companyId,
      });

      const newPaid = res.queued
        ? roundMoney(Number(loan.paid_amount || 0) + amount)
        : Number(res.paidAmount ?? Number(loan.paid_amount || 0) + amount);
      const remaining = Math.max(0, roundMoney(Number(loan.total) - newPaid));
      const paidQuotas = Math.min(24, Math.floor(newPaid / Math.max(0.01, Number(loan.daily_quota || 1)) + 0.001));
      const clientName = client ? `${client.first_name} ${client.last_name}`.trim() : 'Cliente';

      // Optimistic local state update so UI reflects payment instantly (especially offline!)
      loan.paid_amount = newPaid;
      if (remaining <= 0.01) loan.status = 'pagado';
      state.payments.unshift({
        id: res.id || res.mutationId,
        loan_id: loan.id,
        client_id: loan.client_id,
        collector_id: user.id,
        amount,
        method,
        note,
        paid_date: paidDate,
        paid_time: paidTime,
        created_at: Date.now(),
      });
      await saveSnapshot(`col:${user.companyId}:${user.id}`, state).catch(() => {});
      renderAllCollector();

      closeSheet('sheetPay');
      haptic([16, 40, 24]);

      const ticket = await generateTicketPNG({
        companyName: user.companyName,
        clientName,
        dni: client?.dni || '',
        amount,
        method,
        remaining,
        paidQuotas,
        totalQuotas: 24,
        receiptId: res.id || res.mutationId,
        collectorName: user.fullName,
        dateStr: paidDate,
        timeStr: paidTime,
        isOffline: Boolean(res.queued),
      });

      lastTicketContext = {
        ...ticket,
        phone: client?.phone || '',
        companyName: user.companyName,
        clientName,
        amount,
        method,
        remaining,
        paidQuotas,
      };

      document.getElementById('ticketPreviewImg').src = ticket.dataUrl;
      document.getElementById('ticketOfflineNote').classList.toggle('hidden', !res.queued);
      openSheet('sheetTicket');

      if (!res.queued) refreshCollectorData();
    } catch (err) {
      toast(err.message || 'No se pudo registrar el cobro.', 'err');
    } finally {
      btn.disabled = false;
    }
  });

  // Ticket Actions (Unified WhatsApp Share + PNG Download)
  document.getElementById('btnShareTicketWa')?.addEventListener('click', () => {
    if (!lastTicketContext) return;
    shareTicketUnified(lastTicketContext);
  });

  document.getElementById('btnDownloadTicketPng')?.addEventListener('click', () => {
    if (!lastTicketContext?.dataUrl) return;
    const a = document.createElement('a');
    a.href = lastTicketContext.dataUrl;
    a.download = `comprobante-${Date.now()}.png`;
    a.click();
    haptic(10);
  });

  // Delegated Collector view clicks
  document.getElementById('view-collector')?.addEventListener('click', (e) => {
    const payBtn = e.target.closest('[data-open-pay]');
    if (payBtn) {
      e.stopPropagation();
      openPaySheet(payBtn.dataset.openPay);
      return;
    }

    const routeBtn = e.target.closest('[data-route-client]');
    if (routeBtn) {
      e.stopPropagation();
      const cli = state.clients.find((c) => c.id === routeBtn.dataset.routeClient);
      if (!cli) return;
      switchCollectorTab('mapa');
      setTimeout(() => {
        gpsController?.mount(state.clients, state.loans, state.payments);
        gpsController?.selectClient(cli);
        gpsController?.routeToClient(cli, true);
      }, 120);
      return;
    }

    const dosBtn = e.target.closest('[data-col-dossier]');
    if (dosBtn) {
      openClientDossier({
        clientId: dosBtn.dataset.colDossier,
        stateGetter: getCollectorState,
        onMutated: refreshCollectorData,
        role: 'collector',
      });
    }
  });
}
