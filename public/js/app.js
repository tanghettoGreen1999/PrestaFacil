import { apiFetch, setToken, clearLocalSessionData, getToken } from './api.js';

let currentUser = null;
let collectorState = { clients: [], loans: [], payments: [], media: [] };

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function money(n) {
  return 'S/ ' + Number(n || 0).toFixed(2);
}

function generateRandomPassword(len = 10) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#$';
  const arr = new Uint8Array(len);
  crypto.getRandomValues(arr);
  return [...arr].map(x => chars[x % chars.length]).join('');
}

function cleanWaPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  return digits.startsWith('51') ? digits : '51' + digits;
}

function toast(msg, type = 'ok') {
  const box = document.getElementById('toastBox');
  if (!box) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  box.appendChild(el);
  setTimeout(() => el.remove(), 3500);
}

function showView(name) {
  ['login', 'super', 'admin', 'collector'].forEach(v => {
    document.getElementById(`view-${v}`)?.classList.toggle('hidden', v !== name);
  });
}

function switchCollectorTab(tab) {
  ['agenda', 'clientes', 'prestamos', 'pagos'].forEach(t => {
    document.getElementById(`ctab-${t}`)?.classList.toggle('hidden', t !== tab);
    document.getElementById(`cnav-${t}`)?.classList.toggle('active', t === tab);
  });
}

async function boot() {
  bindStaticEvents();
  if (!getToken()) {
    showView('login');
    return;
  }
  try {
    const res = await apiFetch('/api/auth/me');
    currentUser = res.user;
    routeByRole(currentUser);
  } catch {
    clearLocalSessionData();
    showView('login');
  }
}

function routeByRole(user) {
  if (user.role === 'superadmin') {
    document.getElementById('superUserLabel').textContent = `${user.fullName} (@${user.username})`;
    showView('super');
    loadSuperDashboard();
  } else if (user.role === 'admin') {
    document.getElementById('adminCompanyLabel').textContent = `${user.companyName} — ${user.fullName}`;
    showView('admin');
    loadAdminDashboard();
  } else {
    document.getElementById('collectorLabel').textContent = `${user.companyName} — ${user.fullName}`;
    showView('collector');
    switchCollectorTab('agenda');
    loadCollectorDashboard();
  }
}

async function handleLogin(e) {
  e.preventDefault();
  const username = document.getElementById('loginUsername').value.trim();
  const password = document.getElementById('loginPassword').value;
  const btn = document.getElementById('loginSubmitBtn');
  btn.disabled = true;
  btn.textContent = 'Ingresando...';
  try {
    const res = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
    setToken(res.token);
    currentUser = res.user;
    toast(`Bienvenido, ${currentUser.fullName}`);
    routeByRole(currentUser);
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Iniciar sesión';
  }
}

async function handleLogout() {
  try { await apiFetch('/api/auth/logout', { method: 'POST' }); } catch {}
  clearLocalSessionData();
  currentUser = null;
  document.getElementById('loginForm').reset();
  showView('login');
  toast('Sesión cerrada.');
}

// ==================== SUPERADMIN ====================
async function loadSuperDashboard() {
  try {
    const [cmpRes, admRes] = await Promise.all([
      apiFetch('/api/super/companies'),
      apiFetch('/api/super/admins'),
    ]);
    const listEl = document.getElementById('superCompaniesList');
    if (!cmpRes.companies.length) {
      listEl.innerHTML = '<p class="muted">No hay empresas registradas aún.</p>';
    } else {
      listEl.innerHTML = cmpRes.companies.map(c => `
        <div class="card row-between">
          <div>
            <strong>${esc(c.name)}</strong>
            <span class="badge ${c.status === 'active' ? 'ok' : 'err'}">${esc(c.status)}</span>
            <p class="muted small">
              Cobradores: ${c.collector_count}/${c.max_collectors} • Clientes: ${c.client_count} •
              R2: ${(Number(c.storage_bytes || 0) / (1024 * 1024)).toFixed(2)} MB
            </p>
          </div>
          <button class="btn-glass" data-toggle-company="${esc(c.id)}" data-next-status="${c.status === 'active' ? 'suspended' : 'active'}">
            ${c.status === 'active' ? 'Suspender' : 'Activar'}
          </button>
        </div>
      `).join('');
    }

    const admEl = document.getElementById('superAdminsList');
    admEl.innerHTML = (admRes.admins || []).map(a => `
      <div class="card row-between">
        <div>
          <strong>${esc(a.full_name)}</strong> <span class="muted">@${esc(a.username)}</span>
          <p class="muted small">${esc(a.company_name || '—')} • Estado: ${esc(a.status)}</p>
        </div>
        <div class="actions">
          <button class="btn-glass" data-reset-admin="${esc(a.id)}" data-username="${esc(a.username)}">Nueva clave</button>
        </div>
      </div>
    `).join('') || '<p class="muted">Sin administradores.</p>';
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function handleCreateCompany(e) {
  e.preventDefault();
  const payload = {
    name: document.getElementById('supCmpName').value.trim(),
    adminFullName: document.getElementById('supAdminName').value.trim(),
    adminUsername: document.getElementById('supAdminUser').value.trim(),
    adminPassword: document.getElementById('supAdminPass').value,
    maxCollectors: Number(document.getElementById('supMaxCollectors').value || 10),
  };
  try {
    await apiFetch('/api/super/companies', { method: 'POST', body: JSON.stringify(payload) });
    e.target.reset();
    toast(`Empresa "${payload.name}" y @${payload.adminUsername} creados.`);
    loadSuperDashboard();
  } catch (err) {
    toast(err.message, 'err');
  }
}

// ==================== ADMIN DE EMPRESA ====================
async function loadAdminDashboard() {
  try {
    const [ovRes, colRes] = await Promise.all([
      apiFetch('/api/admin/overview'),
      apiFetch('/api/admin/collectors'),
    ]);
    const k = ovRes.kpis || {};
    document.getElementById('admKpiToday').textContent = money(k.collected_today);
    document.getElementById('admKpiStreet').textContent = money(k.street_balance);
    document.getElementById('admKpiClients').textContent = k.clients_count || 0;
    document.getElementById('admKpiCollectors').textContent = k.collectors_count || 0;

    const byColEl = document.getElementById('adminByCollectorList');
    if (byColEl) {
      byColEl.innerHTML = (ovRes.byCollector || []).map(bc => `
        <div class="card row-between">
          <div>
            <strong>${esc(bc.full_name)}</strong> <span class="muted">@${esc(bc.username)}</span>
            <p class="muted small">Pagos hoy: ${bc.payments_today || 0}</p>
          </div>
          <strong style="color:#059669;">${money(bc.collected_today)}</strong>
        </div>
      `).join('') || '<p class="muted">Sin cobradores activos.</p>';
    }

    const colEl = document.getElementById('adminCollectorsList');
    colEl.innerHTML = (colRes.collectors || []).map(c => `
      <div class="card row-between">
        <div>
          <strong>${esc(c.full_name)}</strong> <span class="muted">@${esc(c.username)}</span>
          <span class="badge ${c.status === 'active' ? 'ok' : 'err'}">${esc(c.status)}</span>
        </div>
        <div class="actions">
          <button class="btn-glass" data-reset-col="${esc(c.id)}" data-username="${esc(c.username)}">Cambiar clave</button>
          ${c.status === 'active'
            ? `<button class="btn-danger" data-del-col="${esc(c.id)}" data-username="${esc(c.username)}">Eliminar</button>`
            : ''}
        </div>
      </div>
    `).join('') || '<p class="muted">Aún no has creado cobradores.</p>';
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function handleCreateCollector(e) {
  e.preventDefault();
  const payload = {
    fullName: document.getElementById('colFullName').value.trim(),
    username: document.getElementById('colUsername').value.trim(),
    password: document.getElementById('colPassword').value,
  };
  try {
    await apiFetch('/api/admin/collectors', { method: 'POST', body: JSON.stringify(payload) });
    e.target.reset();
    toast(`Cobrador @${payload.username} creado.`);
    loadAdminDashboard();
  } catch (err) {
    toast(err.message, 'err');
  }
}

// ==================== COBRADOR ====================
async function loadCollectorDashboard() {
  try {
    const sync = await apiFetch('/api/app/sync');
    collectorState = {
      clients: sync.clients || [],
      loans: sync.loans || [],
      payments: sync.payments || [],
      media: sync.media || [],
    };
    renderCollectorUI();
  } catch (err) {
    toast(err.message, 'err');
  }
}

function renderCollectorUI() {
  const { clients, loans, payments } = collectorState;
  const today = new Date().toISOString().slice(0, 10);
  const clientMap = new Map(clients.map(c => [c.id, c]));

  const todayPays = payments.filter(p => p.paid_date === today);
  const cobradoHoy = todayPays.reduce((s, p) => s + Number(p.amount || 0), 0);
  const activeLoans = loans.filter(l => l.status === 'activo');
  const saldoCalle = activeLoans.reduce((s, l) => s + Math.max(0, Number(l.total) - Number(l.paid_amount)), 0);

  document.getElementById('colKpiToday').textContent = money(cobradoHoy);
  document.getElementById('colKpiStreet').textContent = money(saldoCalle);
  document.getElementById('colKpiActive').textContent = activeLoans.length;

  // Select de clientes para nuevo préstamo y subida R2
  const loanSelect = document.getElementById('newLoanClientId');
  const mediaSelect = document.getElementById('mediaClientId');
  const opts = clients.map(c => `<option value="${esc(c.id)}">${esc(c.first_name)} ${esc(c.last_name)}</option>`).join('');
  if (loanSelect) loanSelect.innerHTML = opts || '<option value="">Crea un cliente primero</option>';
  if (mediaSelect) mediaSelect.innerHTML = opts || '<option value="">Crea un cliente primero</option>';

  // Agenda (préstamos activos)
  document.getElementById('collectorAgendaList').innerHTML = activeLoans.map(l => {
    const c = clientMap.get(l.client_id);
    const name = c ? `${c.first_name} ${c.last_name}` : 'Cliente';
    const rem = Math.max(0, Number(l.total) - Number(l.paid_amount));
    const wa = c?.phone ? `https://wa.me/${cleanWaPhone(c.phone)}?text=${encodeURIComponent(`Hola ${name}, te recordamos tu cuota diaria de ${money(l.daily_quota)} (Saldo: ${money(rem)}).`)}` : '';
    return `
      <div class="card row-between">
        <div>
          <strong>${esc(name)}</strong>
          <p class="muted small">Cuota: ${money(l.daily_quota)} • Saldo: ${money(rem)}</p>
        </div>
        <div class="actions">
          ${wa ? `<a class="btn-glass" style="text-decoration:none;display:inline-flex;align-items:center;" target="_blank" href="${wa}">WA</a>` : ''}
          <button class="btn-primary" data-pay-loan="${esc(l.id)}" data-quota="${l.daily_quota}">Cobrar</button>
        </div>
      </div>
    `;
  }).join('') || '<p class="muted">No hay préstamos activos para cobrar.</p>';

  // Clientes
  document.getElementById('collectorClientsList').innerHTML = clients.map(c => `
    <div class="card row-between">
      <div>
        <strong>${esc(c.first_name)} ${esc(c.last_name)}</strong>
        <p class="muted small">DNI: ${esc(c.dni || '—')} • Tel: ${esc(c.phone || '—')} • ${esc(c.address || '—')}</p>
      </div>
    </div>
  `).join('') || '<p class="muted">No hay clientes registrados.</p>';

  // Préstamos
  document.getElementById('collectorLoansList').innerHTML = loans.map(l => {
    const c = clientMap.get(l.client_id);
    const name = c ? `${c.first_name} ${c.last_name}` : 'Cliente';
    const rem = Math.max(0, Number(l.total) - Number(l.paid_amount));
    return `
      <div class="card row-between">
        <div>
          <strong>${esc(name)}</strong>
          <span class="badge ${l.status === 'activo' ? 'ok' : ''}">${esc(l.status)}</span>
          <p class="muted small">Inicio: ${esc(l.start_date)} • Total: ${money(l.total)} • Saldo: ${money(rem)}</p>
        </div>
        ${l.status === 'activo' ? `<button class="btn-primary" data-pay-loan="${esc(l.id)}" data-quota="${l.daily_quota}">Cobrar</button>` : ''}
      </div>
    `;
  }).join('') || '<p class="muted">No hay préstamos registrados.</p>';

  // Pagos recientes
  document.getElementById('collectorPaymentsList').innerHTML = payments.slice(0, 50).map(p => {
    const c = clientMap.get(p.client_id);
    const name = c ? `${c.first_name} ${c.last_name}` : 'Cliente';
    return `
      <div class="card row-between">
        <div>
          <strong>${esc(name)}</strong>
          <p class="muted small">${esc(p.paid_date)} ${esc(p.paid_time)} • ${esc(p.method)}${p.note ? ' • ' + esc(p.note) : ''}</p>
        </div>
        <strong style="color:#059669;">${money(p.amount)}</strong>
      </div>
    `;
  }).join('') || '<p class="muted">Aún no hay pagos registrados.</p>';
}

async function handleCreateClient(e) {
  e.preventDefault();
  const payload = {
    firstName: document.getElementById('cliFirstName').value.trim(),
    lastName: document.getElementById('cliLastName').value.trim(),
    dni: document.getElementById('cliDni').value.trim(),
    phone: document.getElementById('cliPhone').value.trim(),
    address: document.getElementById('cliAddress').value.trim(),
  };
  try {
    await apiFetch('/api/app/clients', { method: 'POST', body: JSON.stringify(payload) });
    e.target.reset();
    toast('Cliente creado correctamente.');
    loadCollectorDashboard();
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function handleCreateLoan(e) {
  e.preventDefault();
  const payload = {
    clientId: document.getElementById('newLoanClientId').value,
    principal: Number(document.getElementById('newLoanPrincipal').value),
    interest: Number(document.getElementById('newLoanInterest').value || 20),
    startDate: document.getElementById('newLoanStartDate').value || new Date().toISOString().slice(0, 10),
  };
  try {
    await apiFetch('/api/app/loans', { method: 'POST', body: JSON.stringify(payload) });
    toast('Préstamo de 24 días creado.');
    loadCollectorDashboard();
  } catch (err) {
    toast(err.message, 'err');
  }
}

async function handleMediaUpload(e) {
  e.preventDefault();
  const clientId = document.getElementById('mediaClientId').value;
  const fieldName = document.getElementById('mediaFieldName').value;
  const fileInput = document.getElementById('mediaFileInput');
  if (!clientId || !fileInput.files.length) return toast('Selecciona cliente y archivo.', 'err');

  const form = new FormData();
  form.append('clientId', clientId);
  form.append('fieldName', fieldName);
  form.append('file', fileInput.files[0]);

  try {
    const res = await apiFetch('/api/app/media/upload', { method: 'POST', body: form });
    fileInput.value = '';
    toast(`Archivo subido a R2 (${(res.sizeBytes / 1024).toFixed(1)} KB).`);
    loadCollectorDashboard();
  } catch (err) {
    toast(err.message, 'err');
  }
}

function bindStaticEvents() {
  document.getElementById('loginForm')?.addEventListener('submit', handleLogin);
  document.getElementById('formCreateCompany')?.addEventListener('submit', handleCreateCompany);
  document.getElementById('formCreateCollector')?.addEventListener('submit', handleCreateCollector);
  document.getElementById('formCreateClient')?.addEventListener('submit', handleCreateClient);
  document.getElementById('formCreateLoan')?.addEventListener('submit', handleCreateLoan);
  document.getElementById('formUploadMedia')?.addEventListener('submit', handleMediaUpload);

  document.querySelectorAll('[data-logout]').forEach(b => b.addEventListener('click', handleLogout));
  document.querySelectorAll('[data-ctab]').forEach(b => {
    b.addEventListener('click', () => switchCollectorTab(b.dataset.ctab));
  });

  document.getElementById('genColPassBtn')?.addEventListener('click', () => {
    document.getElementById('colPassword').value = generateRandomPassword(10);
  });
  document.getElementById('genSupPassBtn')?.addEventListener('click', () => {
    document.getElementById('supAdminPass').value = generateRandomPassword(12);
  });

  const startDateEl = document.getElementById('newLoanStartDate');
  if (startDateEl && !startDateEl.value) startDateEl.value = new Date().toISOString().slice(0, 10);

  document.addEventListener('click', async (e) => {
    const t = e.target.closest('button');
    if (!t) return;

    if (t.dataset.toggleCompany) {
      await apiFetch(`/api/super/companies/${t.dataset.toggleCompany}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: t.dataset.nextStatus }),
      });
      toast('Estado de empresa actualizado.');
      loadSuperDashboard();
    } else if (t.dataset.resetAdmin) {
      const np = prompt(`Nueva contraseña para @${t.dataset.username} (mínimo 6 caracteres):`, generateRandomPassword(12));
      if (!np || np.length < 6) return;
      await apiFetch(`/api/super/admins/${t.dataset.resetAdmin}`, {
        method: 'PATCH',
        body: JSON.stringify({ newPassword: np }),
      });
      toast(`Clave actualizada y sesiones cerradas para @${t.dataset.username}.`);
    } else if (t.dataset.resetCol) {
      const np = prompt(`Nueva contraseña para @${t.dataset.username} (mínimo 6 caracteres):`, generateRandomPassword(10));
      if (!np || np.length < 6) return;
      await apiFetch(`/api/admin/collectors/${t.dataset.resetCol}`, {
        method: 'PATCH',
        body: JSON.stringify({ newPassword: np }),
      });
      toast(`Clave actualizada y sesiones cerradas para @${t.dataset.username}.`);
    } else if (t.dataset.delCol) {
      if (!confirm(`¿Desactivar y eliminar acceso de @${t.dataset.username}?`)) return;
      await apiFetch(`/api/admin/collectors/${t.dataset.delCol}`, { method: 'DELETE' });
      toast(`Cobrador @${t.dataset.username} desactivado.`);
      loadAdminDashboard();
    } else if (t.dataset.payLoan) {
      const amt = prompt('Monto cobrado (S/):', t.dataset.quota);
      if (!amt || Number(amt) <= 0) return;
      const method = prompt('Medio de pago (Efectivo, Yape o Plin):', 'Efectivo') || 'Efectivo';
      const mutationId = `mut_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      await apiFetch('/api/app/payments', {
        method: 'POST',
        body: JSON.stringify({ loanId: t.dataset.payLoan, amount: Number(amt), method, mutationId }),
      });
      toast(`Cobro de ${money(amt)} registrado.`);
      loadCollectorDashboard();
    }
  });
}

boot();
