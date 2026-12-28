import { apiFetch, setToken, clearLocalSessionData, getToken } from './api.js';

let currentUser = null;
let collectorState = { clients: [], loans: [], payments: [], media: [] };
let adminState = { overview: null, collectors: [], clients: [], loans: [], payments: [], media: [] };
let adminMap = null, collectorMap = null, adminMarkers = [], colMarkers = [];
let colFilter = 'pendientes', gpsInterval = null, activePayLoanId = null;

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function money(n) { return 'S/ ' + Number(n || 0).toFixed(2); }
function genPass(len = 10) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$';
  const arr = new Uint8Array(len); crypto.getRandomValues(arr);
  return [...arr].map(x => chars[x % chars.length]).join('');
}
function waPhone(raw) {
  const d = String(raw || '').replace(/\D/g, '');
  return d ? (d.startsWith('51') ? d : '51' + d) : '';
}
function toast(msg, type = 'ok') {
  const box = document.getElementById('toastBox');
  const el = document.createElement('div');
  el.className = `toast ${type}`; el.textContent = msg; box.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}
function openModal(id) { document.getElementById(id)?.classList.remove('hidden'); }
function closeModal(id) {
  document.getElementById(id)?.classList.add('hidden');
  if (id === 'modalLightbox') document.getElementById('lbVid')?.pause();
}
function applyTheme(dark) {
  document.documentElement.classList.toggle('dark', dark);
  localStorage.setItem('pf_theme', dark ? 'dark' : 'light');
}
function showView(name) {
  ['login', 'super', 'admin', 'collector'].forEach(v => document.getElementById(`view-${v}`)?.classList.toggle('hidden', v !== name));
}
function switchTab(group, tab) {
  document.querySelectorAll(`[data-panel="${group}"]`).forEach(el => el.classList.toggle('hidden', el.id !== `${group}-tab-${tab}`));
  document.querySelectorAll(`[data-dock="${group}"]`).forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  if (group === 'admin' && tab === 'mapa') setTimeout(renderAdminMap, 60);
  if (group === 'col' && tab === 'mapa') setTimeout(renderCollectorMap, 60);
}

function generateTicketDataUrl({ clientName, amount, method, remaining, paidQuotas }) {
  const c = document.createElement('canvas'); c.width = 560; c.height = 360;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#0f172a'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.fillStyle = '#10b981'; ctx.fillRect(0, 0, c.width, 14);
  ctx.fillStyle = '#fff'; ctx.font = 'bold 28px sans-serif'; ctx.fillText('PRESTAFÁCIL', 30, 62);
  ctx.fillStyle = '#94a3b8'; ctx.font = '15px sans-serif'; ctx.fillText('COMPROBANTE DE PAGO', 30, 88);
  ctx.fillStyle = '#e2e8f0'; ctx.font = 'bold 20px sans-serif'; ctx.fillText(clientName.slice(0, 34), 30, 140);
  ctx.fillStyle = '#10b981'; ctx.font = 'bold 42px sans-serif'; ctx.fillText(money(amount), 30, 198);
  ctx.fillStyle = '#cbd5e1'; ctx.font = '17px sans-serif';
  ctx.fillText(`Medio: ${method}   •   Cuotas pagadas: ${paidQuotas}/24`, 30, 245);
  ctx.fillText(`Saldo restante: ${money(remaining)}`, 30, 278);
  ctx.fillStyle = '#64748b'; ctx.font = '14px sans-serif'; ctx.fillText(new Date().toLocaleString('es-PE'), 30, 325);
  return c.toDataURL('image/png');
}

function openClientDetail(clientId, state) {
  const c = state.clients.find(x => x.id === clientId);
  if (!c) return;
  document.getElementById('cliDetailName').textContent = `${c.first_name} ${c.last_name}`;
  document.getElementById('cliDetailMeta').textContent = `DNI: ${c.dni || '—'} • Tel: ${c.phone || '—'} • ${c.address || '—'}`;
  const today = new Date().toISOString().slice(0, 10);

  const loans = state.loans.filter(l => l.client_id === clientId);
  document.getElementById('cliDetailLoans').innerHTML = loans.map(l => {
    let sched = [];
    try { sched = JSON.parse(l.schedule_json || '[]'); } catch {}
    const paidFull = Math.floor(Number(l.paid_amount || 0) / Math.max(0.01, Number(l.daily_quota || 1)) + 0.001);
    const rem = Math.max(0, Number(l.total) - Number(l.paid_amount));
    const cells = Array.from({ length: 24 }, (_, i) => {
      const d = sched[i] || '';
      let cls = '';
      if (i < paidFull) cls = 'paid';
      else if (l.status === 'activo' && d && d < today) cls = 'overdue';
      else if (l.status === 'activo' && d === today) cls = 'today';
      return `<div class="quota-cell ${cls}">${i + 1}</div>`;
    }).join('');
    return `
      <div class="card" style="margin-top:8px;">
        <div class="row-between">
          <strong>${money(l.daily_quota)}/d <span class="badge ${l.status === 'activo' ? 'ok' : ''}">${esc(l.status)}</span></strong>
          <span class="small muted">Saldo: ${money(rem)}</span>
        </div>
        <div class="quota-grid">${cells}</div>
        ${l.status === 'activo' ? `<div class="actions" style="margin-top:10px;">
          <button class="btn-amber" data-refinance="${esc(l.id)}" data-rem="${rem}">Refinanciar</button>
        </div>` : ''}
      </div>
    `;
  }).join('') || '<p class="muted small">Sin préstamos.</p>';

  const media = (state.media || []).filter(m => m.client_id === clientId);
  document.getElementById('cliDetailMedia').innerHTML = media.map(m => {
    const url = `/api/app/media/${esc(m.id)}`;
    const isVid = (m.mime_type || '').startsWith('video/');
    return isVid
      ? `<button class="btn-glass" style="aspect-ratio:1; border-radius:14px;" data-lb-src="${url}" data-lb-title="${esc(m.field_name)}" data-lb-vid="1">🎬 Video</button>`
      : `<img class="media-thumb" src="${url}" data-lb-src="${url}" data-lb-title="${esc(m.field_name)}" alt="${esc(m.field_name)}" />`;
  }).join('') || '<p class="muted small">Sin archivos en R2.</p>';

  openModal('modalClient');
}

async function boot() {
  applyTheme(localStorage.getItem('pf_theme') === 'dark');
  bindEvents();
  if (!getToken()) return showView('login');
  try {
    const res = await apiFetch('/api/auth/me');
    currentUser = res.user;
    routeByRole(currentUser);
  } catch { clearLocalSessionData(); showView('login'); }
}

function routeByRole(user) {
  if (gpsInterval) { clearInterval(gpsInterval); gpsInterval = null; }
  if (user.role === 'superadmin') {
    document.getElementById('superUserLabel').textContent = `${user.fullName} (@${user.username})`;
    showView('super'); loadSuper();
  } else if (user.role === 'admin') {
    document.getElementById('adminCompanyLabel').textContent = `${user.companyName} — ${user.fullName}`;
    showView('admin'); switchTab('admin', 'resumen'); loadAdmin();
  } else {
    document.getElementById('collectorLabel').textContent = `${user.companyName} — ${user.fullName}`;
    showView('collector'); switchTab('col', 'inicio'); loadCollector();
    const ping = () => navigator.geolocation?.getCurrentPosition(p => apiFetch('/api/app/location', { method: 'POST', body: JSON.stringify({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }) }).catch(() => {}), () => {});
    ping(); gpsInterval = setInterval(ping, 60000);
  }
}

async function loadSuper() {
  const [c, a] = await Promise.all([apiFetch('/api/super/companies'), apiFetch('/api/super/admins')]);
  document.getElementById('superCompaniesList').innerHTML = (c.companies || []).map(x => `
    <div class="card row-between">
      <div><strong>${esc(x.name)}</strong> <span class="badge ${x.status === 'active' ? 'ok' : 'err'}">${esc(x.status)}</span>
      <p class="muted small">Cobradores: ${x.collector_count}/${x.max_collectors} • Clientes: ${x.client_count} • R2: ${(Number(x.storage_bytes||0)/1048576).toFixed(2)} MB</p></div>
      <button class="btn-glass" data-toggle-cmp="${esc(x.id)}" data-next="${x.status === 'active' ? 'suspended' : 'active'}">${x.status === 'active' ? 'Suspender' : 'Activar'}</button>
    </div>
  `).join('') || '<p class="muted">Sin empresas.</p>';
  document.getElementById('superAdminsList').innerHTML = (a.admins || []).map(x => `
    <div class="card row-between"><div><strong>${esc(x.full_name)}</strong> <span class="muted">@${esc(x.username)}</span><p class="muted small">${esc(x.company_name||'—')}</p></div>
    <button class="btn-glass" data-reset-adm="${esc(x.id)}" data-user="${esc(x.username)}">Nueva clave</button></div>
  `).join('') || '<p class="muted">Sin admins.</p>';
}

async function loadAdmin() {
  const [ov, col, sync] = await Promise.all([apiFetch('/api/admin/overview'), apiFetch('/api/admin/collectors'), apiFetch('/api/app/sync')]);
  adminState = { overview: ov, collectors: col.collectors || [], clients: sync.clients || [], loans: sync.loans || [], payments: sync.payments || [], media: sync.media || [] };
  const k = ov.kpis || {};
  document.getElementById('admKpiToday').textContent = money(k.collected_today);
  document.getElementById('admKpiDisbursed').textContent = money(k.disbursed_today);
  document.getElementById('admKpiExpenses').textContent = money(k.expenses_today);
  document.getElementById('admKpiNet').textContent = money(Number(k.collected_today||0) - Number(k.disbursed_today||0) - Number(k.expenses_today||0));
  document.getElementById('admKpiStreet').textContent = money(k.street_balance);
  document.getElementById('admKpiClients').textContent = k.clients_count || 0;
  const mMap = { Efectivo: 0, Yape: 0, Plin: 0 };
  (ov.methodsToday || []).forEach(x => mMap[x.method] = Number(x.total || 0));
  document.getElementById('admMethodEf').textContent = money(mMap.Efectivo);
  document.getElementById('admMethodYa').textContent = money(mMap.Yape);
  document.getElementById('admMethodPl').textContent = money(mMap.Plin);

  document.getElementById('adminByColList').innerHTML = (ov.byCollector || []).map(bc => `
    <div class="card row-between"><div><strong>${esc(bc.full_name)}</strong> <span class="muted">@${esc(bc.username)}</span><p class="muted small">${bc.payments_today||0} pagos hoy</p></div>
    <div class="actions"><strong style="color:#059669;">${money(bc.collected_today)}</strong>
    <button class="btn-glass" data-close-cash="${esc(bc.id)}" data-expected="${bc.collected_today}" data-name="${esc(bc.full_name)}">Cuadrar caja</button></div></div>
  `).join('') || '<p class="muted">Sin cobradores activos.</p>';

  document.getElementById('adminCollectorsList').innerHTML = adminState.collectors.map(c => `
    <div class="card row-between"><div><strong>${esc(c.full_name)}</strong> <span class="muted">@${esc(c.username)}</span> <span class="badge ${c.status === 'active' ? 'ok' : 'err'}">${esc(c.status)}</span></div>
    <div class="actions"><button class="btn-glass" data-reset-col="${esc(c.id)}" data-user="${esc(c.username)}">Clave</button>
    ${c.status === 'active' ? `<button class="btn-danger" data-del-col="${esc(c.id)}" data-user="${esc(c.username)}">Desactivar</button>` : ''}</div></div>
  `).join('') || '<p class="muted">Sin cobradores.</p>';

  const activeCols = adminState.collectors.filter(c => c.status === 'active');
  const colOpts = (sel) => activeCols.map(x => `<option value="${esc(x.id)}" ${x.id === sel ? 'selected' : ''}>${esc(x.full_name)}</option>`).join('');
  document.getElementById('adminClientsList').innerHTML = adminState.clients.map(c => `
    <div class="card row-between">
      <div><strong>${esc(c.first_name)} ${esc(c.last_name)}</strong><p class="muted small">DNI: ${esc(c.dni||'—')} • ${esc(c.address||'—')}</p></div>
      <div class="actions">
        <button class="btn-glass" data-open-client="${esc(c.id)}" data-scope="admin">Expediente</button>
        <select style="width:auto; min-width:130px;" data-reassign-client="${esc(c.id)}">${colOpts(c.assigned_collector_id)}</select>
      </div>
    </div>
  `).join('') || '<p class="muted">Sin clientes.</p>';

  document.getElementById('adminClosuresList').innerHTML = (ov.closures || []).map(x => `
    <div class="card row-between"><div><strong>${esc(x.collector_name||'Cobrador')}</strong><p class="muted small">${esc(x.close_date)} • Esp: ${money(x.expected_amount)} / Ent: ${money(x.delivered_amount)}</p></div>
    <span class="badge ${x.difference < 0 ? 'err' : 'ok'}">Dif: ${money(x.difference)}</span></div>
  `).join('') || '<p class="muted">Sin cuadres.</p>';
  document.getElementById('adminExpensesList').innerHTML = (ov.expenses || []).map(e => `
    <div class="card row-between"><div><strong>${esc(e.category)}</strong><p class="muted small">${esc(e.expense_date)} • ${esc(e.note||'')}</p></div><strong style="color:#e11d48;">-${money(e.amount)}</strong></div>
  `).join('') || '<p class="muted">Sin gastos.</p>';
  document.getElementById('adminAuditList').innerHTML = (ov.audits || []).map(a => `
    <div class="card"><strong class="small">${esc(a.action)}</strong> <span class="muted small">(@${esc(a.username||'sys')})</span><p class="muted small">${esc(a.detail||'')}</p></div>
  `).join('') || '<p class="muted">Sin auditoría.</p>';
}

function renderAdminMap() {
  if (!window.maplibregl) return;
  if (!adminMap) adminMap = new maplibregl.Map({ container: 'adminLiveMap', style: 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json', center: [-77.0428, -12.0464], zoom: 11 });
  adminMap.resize(); adminMarkers.forEach(m => m.remove()); adminMarkers = [];
  const locs = adminState.overview?.locations || [];
  locs.forEach(l => adminMarkers.push(new maplibregl.Marker({ color: '#10b981' }).setLngLat([l.lng, l.lat]).setPopup(new maplibregl.Popup().setHTML(`<b>${esc(l.full_name)}</b>`)).addTo(adminMap)));
  if (locs.length) adminMap.setCenter([locs[0].lng, locs[0].lat]);
}

async function loadCollector() {
  const sync = await apiFetch('/api/app/sync');
  collectorState = { clients: sync.clients || [], loans: sync.loans || [], payments: sync.payments || [], media: sync.media || [] };
  renderCollector();
}

function renderCollector() {
  const { clients, loans, payments } = collectorState;
  const today = new Date().toISOString().slice(0, 10);
  const cMap = new Map(clients.map(c => [c.id, c]));
  const activeLoans = loans.filter(l => l.status === 'activo');
  const todayPays = payments.filter(p => p.paid_date === today);
  const cobradoHoy = todayPays.reduce((s, p) => s + Number(p.amount || 0), 0);
  const metaDia = activeLoans.reduce((s, l) => s + Number(l.daily_quota || 0), 0);
  const pct = metaDia > 0 ? Math.min(100, Math.round((cobradoHoy / metaDia) * 100)) : 0;

  let moraCount = 0;
  activeLoans.forEach(l => {
    try {
      const sched = JSON.parse(l.schedule_json || '[]');
      const paidFull = Math.floor(Number(l.paid_amount||0) / Math.max(0.01, Number(l.daily_quota||1)) + 0.001);
      if (sched.filter(d => d < today).length > paidFull) moraCount++;
    } catch {}
  });

  document.getElementById('colGoalPct').textContent = `${pct}%`;
  document.getElementById('colGoalBar').style.width = `${pct}%`;
  document.getElementById('colKpiToday').textContent = money(cobradoHoy);
  document.getElementById('colKpiGoal').textContent = money(metaDia);
  document.getElementById('colKpiStreet').textContent = money(activeLoans.reduce((s, l) => s + Math.max(0, Number(l.total) - Number(l.paid_amount)), 0));
  document.getElementById('colKpiMora').textContent = moraCount;

  const opts = clients.map(c => `<option value="${esc(c.id)}">${esc(c.first_name)} ${esc(c.last_name)}</option>`).join('') || '<option value="">Sin clientes</option>';
  document.getElementById('newLoanClientId').innerHTML = opts;
  document.getElementById('mediaClientId').innerHTML = opts;

  const q = (document.getElementById('colSearchInput')?.value || '').toLowerCase();
  const filtered = activeLoans.filter(l => {
    const c = cMap.get(l.client_id);
    const name = c ? `${c.first_name} ${c.last_name}`.toLowerCase() : '';
    if (q && !name.includes(q) && !(c?.dni || '').includes(q)) return false;
    const paidToday = todayPays.some(p => p.loan_id === l.id);
    let inMora = false;
    try {
      const sched = JSON.parse(l.schedule_json || '[]');
      const paidFull = Math.floor(Number(l.paid_amount||0) / Math.max(0.01, Number(l.daily_quota||1)) + 0.001);
      inMora = sched.filter(d => d < today).length > paidFull;
    } catch {}
    if (colFilter === 'pendientes') return !paidToday;
    if (colFilter === 'mora') return inMora;
    if (colFilter === 'cobrados') return paidToday;
    return true;
  });

  document.getElementById('colAgendaList').innerHTML = filtered.map(l => {
    const c = cMap.get(l.client_id);
    const name = c ? `${c.first_name} ${c.last_name}` : 'Cliente';
    const rem = Math.max(0, Number(l.total) - Number(l.paid_amount));
    const wa = c?.phone ? `https://wa.me/${waPhone(c.phone)}?text=${encodeURIComponent(`Hola ${name}, te saludamos de Prestafácil. Cuota: ${money(l.daily_quota)} (Saldo: ${money(rem)}).`)}` : '';
    return `
      <div class="card row-between">
        <div style="cursor:pointer;" data-open-client="${esc(l.client_id)}" data-scope="col">
          <strong>${esc(name)}</strong>
          <p class="muted small">Cuota: ${money(l.daily_quota)} • Saldo: ${money(rem)}</p>
        </div>
        <div class="actions">
          ${wa ? `<a class="btn-glass btn-link" target="_blank" href="${wa}">WA</a>` : ''}
          <button class="btn-primary" data-pay-loan="${esc(l.id)}" data-name="${esc(name)}" data-quota="${l.daily_quota}">Cobrar</button>
        </div>
      </div>
    `;
  }).join('') || '<p class="muted">Sin cobros en este filtro.</p>';

  document.getElementById('colClientsList').innerHTML = clients.map(c => `
    <div class="card row-between">
      <div><strong>${esc(c.first_name)} ${esc(c.last_name)}</strong><p class="muted small">DNI: ${esc(c.dni||'—')} • ${esc(c.address||'—')}</p></div>
      <button class="btn-glass" data-open-client="${esc(c.id)}" data-scope="col">Ficha & R2</button>
    </div>
  `).join('') || '<p class="muted">Sin clientes.</p>';

  document.getElementById('colLoansList').innerHTML = loans.map(l => {
    const c = cMap.get(l.client_id);
    const name = c ? `${c.first_name} ${c.last_name}` : 'Cliente';
    const rem = Math.max(0, Number(l.total) - Number(l.paid_amount));
    return `
      <div class="card row-between">
        <div style="cursor:pointer;" data-open-client="${esc(l.client_id)}" data-scope="col">
          <strong>${esc(name)}</strong> <span class="badge ${l.status === 'activo' ? 'ok' : ''}">${esc(l.status)}</span>
          <p class="muted small">Inicio: ${esc(l.start_date)} • Total: ${money(l.total)} • Saldo: ${money(rem)}</p>
        </div>
        ${l.status === 'activo' ? `<button class="btn-primary" data-pay-loan="${esc(l.id)}" data-name="${esc(name)}" data-quota="${l.daily_quota}">Cobrar</button>` : ''}
      </div>
    `;
  }).join('') || '<p class="muted">Sin préstamos.</p>';
}

function renderCollectorMap() {
  if (!window.maplibregl) return;
  if (!collectorMap) collectorMap = new maplibregl.Map({ container: 'collectorLiveMap', style: 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json', center: [-77.0428, -12.0464], zoom: 12 });
  collectorMap.resize(); colMapMarkers.forEach(m => m.remove()); colMapMarkers = [];
  const valid = collectorState.clients.filter(c => Number.isFinite(Number(c.lat)) && Number.isFinite(Number(c.lng)));
  valid.forEach(c => colMapMarkers.push(new maplibregl.Marker({ color: '#e11d48' }).setLngLat([Number(c.lng), Number(c.lat)]).setPopup(new maplibregl.Popup().setHTML(`<b>${esc(c.first_name)} ${esc(c.last_name)}</b>`)).addTo(collectorMap)));
  if (valid.length) collectorMap.setCenter([Number(valid[0].lng), Number(valid[0].lat)]);
}

function updateEmu() {
  const cap = Number(document.getElementById('emuCap')?.value || 0);
  const intr = Number(document.getElementById('emuInt')?.value || 0);
  const total = Math.round(cap * (1 + intr / 100) * 100) / 100;
  document.getElementById('emuTotal').textContent = money(total);
  document.getElementById('emuDaily').textContent = money(total / 24);
}

function bindEvents() {
  document.querySelectorAll('[data-theme-toggle]').forEach(b => b.addEventListener('click', () => applyTheme(!document.documentElement.classList.contains('dark'))));
  document.querySelectorAll('[data-logout]').forEach(b => b.addEventListener('click', async () => {
    try { await apiFetch('/api/auth/logout', { method: 'POST' }); } catch {}
    clearLocalSessionData(); currentUser = null; if (gpsInterval) clearInterval(gpsInterval); showView('login');
  }));
  document.querySelectorAll('[data-dock]').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.dock, b.dataset.tab)));
  document.querySelectorAll('[data-close-modal]').forEach(b => b.addEventListener('click', () => closeModal(b.dataset.closeModal)));
  document.querySelectorAll('[data-cfilter]').forEach(b => b.addEventListener('click', () => {
    colFilter = b.dataset.cfilter; document.querySelectorAll('[data-cfilter]').forEach(x => x.classList.toggle('active', x === b)); renderCollector();
  }));
  document.getElementById('colSearchInput')?.addEventListener('input', renderCollector);
  document.getElementById('openEmuBtn')?.addEventListener('click', () => { updateEmu(); openModal('modalEmu'); });
  document.getElementById('emuCap')?.addEventListener('input', updateEmu);
  document.getElementById('emuInt')?.addEventListener('input', updateEmu);

  document.getElementById('loginForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const res = await apiFetch('/api/auth/login', { method: 'POST', body: JSON.stringify({ username: document.getElementById('loginUsername').value.trim(), password: document.getElementById('loginPassword').value }) });
      setToken(res.token); currentUser = res.user; toast(`Bienvenido, ${currentUser.fullName}`); routeByRole(currentUser);
    } catch (err) { toast(err.message, 'err'); }
  });
  document.getElementById('genSupPassBtn')?.addEventListener('click', () => document.getElementById('supAdminPass').value = genPass(12));
  document.getElementById('genColPassBtn')?.addEventListener('click', () => document.getElementById('colPassword').value = genPass(10));

  document.getElementById('formCreateCompany')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await apiFetch('/api/super/companies', { method: 'POST', body: JSON.stringify({ name: document.getElementById('supCmpName').value.trim(), adminFullName: document.getElementById('supAdminName').value.trim(), adminUsername: document.getElementById('supAdminUser').value.trim(), adminPassword: document.getElementById('supAdminPass').value, maxCollectors: Number(document.getElementById('supMaxCollectors').value || 10) }) });
    e.target.reset(); toast('Empresa creada.'); loadSuper();
  });
  document.getElementById('formCreateCollector')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await apiFetch('/api/admin/collectors', { method: 'POST', body: JSON.stringify({ fullName: document.getElementById('colFullName').value.trim(), username: document.getElementById('colUsername').value.trim(), password: document.getElementById('colPassword').value }) });
    e.target.reset(); toast('Cobrador creado.'); loadAdmin();
  });
  document.getElementById('formExpense')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await apiFetch('/api/admin/expenses', { method: 'POST', body: JSON.stringify({ category: document.getElementById('expCat').value.trim(), amount: Number(document.getElementById('expAmt').value), note: document.getElementById('expNote').value.trim() }) });
    e.target.reset(); toast('Gasto guardado.'); loadAdmin();
  });
  document.getElementById('formCreateClient')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await apiFetch('/api/app/clients', { method: 'POST', body: JSON.stringify({ firstName: document.getElementById('cliFirstName').value.trim(), lastName: document.getElementById('cliLastName').value.trim(), dni: document.getElementById('cliDni').value.trim(), phone: document.getElementById('cliPhone').value.trim(), address: document.getElementById('cliAddress').value.trim() }) });
    e.target.reset(); toast('Cliente guardado.'); loadCollector();
  });
  document.getElementById('formCreateLoan')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    await apiFetch('/api/app/loans', { method: 'POST', body: JSON.stringify({ clientId: document.getElementById('newLoanClientId').value, principal: Number(document.getElementById('newLoanPrincipal').value), interest: Number(document.getElementById('newLoanInterest').value || 20), startDate: document.getElementById('newLoanStartDate').value || new Date().toISOString().slice(0, 10) }) });
    toast('Préstamo creado.'); loadCollector();
  });
  document.getElementById('formUploadMedia')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = document.getElementById('mediaFileInput'); if (!f.files.length) return;
    const form = new FormData(); form.append('clientId', document.getElementById('mediaClientId').value); form.append('fieldName', document.getElementById('mediaFieldName').value); form.append('file', f.files[0]);
    await apiFetch('/api/app/media/upload', { method: 'POST', body: form }); f.value = ''; toast('Subido a R2.'); loadCollector();
  });

  document.getElementById('payConfirmBtn')?.addEventListener('click', async () => {
    const loan = collectorState.loans.find(l => l.id === activePayLoanId);
    const client = collectorState.clients.find(c => c.id === loan?.client_id);
    const amount = Number(document.getElementById('payAmt').value);
    const method = document.getElementById('payMethod').value;
    const note = document.getElementById('payNote').value.trim();
    if (!loan || amount <= 0) return toast('Monto inválido.', 'err');
    const res = await apiFetch('/api/app/payments', { method: 'POST', body: JSON.stringify({ loanId: loan.id, amount, method, note, mutationId: `mut_${Date.now()}_${Math.random().toString(36).slice(2,7)}` }) });
    closeModal('modalPay');
    const remaining = Math.max(0, Number(loan.total) - Number(res.paidAmount || 0));
    const paidQuotas = Math.min(24, Math.floor(Number(res.paidAmount || 0) / Math.max(0.01, Number(loan.daily_quota || 1)) + 0.001));
    const clientName = client ? `${client.first_name} ${client.last_name}` : 'Cliente';
    document.getElementById('ticketImg').src = generateTicketDataUrl({ clientName, amount, method, remaining, paidQuotas });
    document.getElementById('ticketWaLink').href = `https://wa.me/${waPhone(client?.phone)}?text=${encodeURIComponent(`Hola ${clientName}, recibimos tu pago de ${money(amount)} (${method}). Cuotas pagadas: ${paidQuotas}/24. Saldo restante: ${money(remaining)}. ¡Gracias!`)}`;
    openModal('modalTicket');
    loadCollector();
  });

  document.addEventListener('change', async (e) => {
    const sel = e.target.closest('select[data-reassign-client]');
    if (!sel) return;
    await apiFetch('/api/admin/reassign', { method: 'POST', body: JSON.stringify({ clientId: sel.dataset.reassignClient, collectorId: sel.value }) });
    toast('Cliente reasignado.');
  });

  document.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-open-client],[data-lb-src],[data-pay-loan],[data-refinance],[data-toggle-cmp],[data-reset-adm],[data-reset-col],[data-del-col],[data-close-cash]');
    if (!el) return;
    if (el.dataset.openClient) {
      openClientDetail(el.dataset.openClient, el.dataset.scope === 'admin' ? adminState : collectorState);
    } else if (el.dataset.lbSrc) {
      const img = document.getElementById('lbImg'), vid = document.getElementById('lbVid');
      document.getElementById('lbTitle').textContent = el.dataset.lbTitle || 'Evidencia';
      if (el.dataset.lbVid) { img.classList.add('hidden'); vid.classList.remove('hidden'); vid.src = el.dataset.lbSrc; }
      else { vid.classList.add('hidden'); img.classList.remove('hidden'); img.src = el.dataset.lbSrc; }
      openModal('modalLightbox');
    } else if (el.dataset.payLoan) {
      activePayLoanId = el.dataset.payLoan;
      document.getElementById('payModalTitle').textContent = el.dataset.name || 'Cliente';
      document.getElementById('payAmt').value = el.dataset.quota;
      document.getElementById('payNote').value = '';
      openModal('modalPay');
    } else if (el.dataset.refinance) {
      const extra = prompt(`Refinanciar (Saldo actual: ${money(el.dataset.rem)}). ¿Capital extra S/?`, '0');
      if (extra === null) return;
      const intr = prompt('Nuevo interés (%):', '20');
      if (intr === null) return;
      await apiFetch(`/api/app/loans/${el.dataset.refinance}/refinance`, { method: 'POST', body: JSON.stringify({ extraCapital: Number(extra), interest: Number(intr) }) });
      closeModal('modalClient'); toast('Préstamo refinanciado.'); loadCollector();
    } else if (el.dataset.toggleCmp) {
      await apiFetch(`/api/super/companies/${el.dataset.toggleCmp}`, { method: 'PATCH', body: JSON.stringify({ status: el.dataset.next }) }); loadSuper();
    } else if (el.dataset.resetAdm) {
      const np = prompt(`Nueva clave para @${el.dataset.user}:`, genPass(12)); if (!np || np.length < 6) return;
      await apiFetch(`/api/super/admins/${el.dataset.resetAdm}`, { method: 'PATCH', body: JSON.stringify({ newPassword: np }) }); toast('Clave actualizada.');
    } else if (el.dataset.resetCol) {
      const np = prompt(`Nueva clave para @${el.dataset.user}:`, genPass(10)); if (!np || np.length < 6) return;
      await apiFetch(`/api/admin/collectors/${el.dataset.resetCol}`, { method: 'PATCH', body: JSON.stringify({ newPassword: np }) }); toast('Clave actualizada.');
    } else if (el.dataset.delCol) {
      if (!confirm(`¿Desactivar a @${el.dataset.user}?`)) return;
      await apiFetch(`/api/admin/collectors/${el.dataset.delCol}`, { method: 'DELETE' }); loadAdmin();
    } else if (el.dataset.closeCash) {
      const amt = prompt(`Efectivo entregado por ${el.dataset.name} (Esperado: ${money(el.dataset.expected)}):`, el.dataset.expected);
      if (amt === null) return;
      await apiFetch('/api/admin/closures', { method: 'POST', body: JSON.stringify({ collectorId: el.dataset.closeCash, deliveredAmount: Number(amt) }) });
      toast('Cuadre registrado.'); loadAdmin();
    }
  });

  const sd = document.getElementById('newLoanStartDate');
  if (sd && !sd.value) sd.value = new Date().toISOString().slice(0, 10);
}

boot();
