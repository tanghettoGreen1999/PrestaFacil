/**
 * Superadmin Experience Module
 * Dock: Empresas | Admins | Salud SaaS
 */

import { escapeHTML, money, generatePassword, toast, haptic } from '../utils.js';
import { apiFetch } from '../api.js';
import {
  openSheet,
  closeSheet,
  openConfirmSheet,
  openPromptSheet,
  setButtonLoading,
  renderSkeletonList,
  renderErrorState,
} from '../ui.js';

let companies = [];
let admins = [];
let health = null;
let editingCompany = null;

export async function mountSuperadmin(currentUser) {
  document.getElementById('superHeaderSub').textContent = `${currentUser.fullName} (@${currentUser.username})`;
  renderSkeletonList(document.getElementById('superCompaniesList'), 3);
  await refreshSuperData();
}

export async function refreshSuperData() {
  try {
    const [cRes, aRes, hRes] = await Promise.all([
      apiFetch('/api/super/companies'),
      apiFetch('/api/super/admins'),
      apiFetch('/api/super/health'),
    ]);
    companies = cRes.companies || [];
    admins = aRes.admins || [];
    health = hRes;
    renderCompanies();
    renderAdmins();
    renderHealth();
  } catch (err) {
    renderErrorState(document.getElementById('superCompaniesList'), err.message || 'No se pudo cargar empresas.', refreshSuperData);
    toast(err.message || 'Error al cargar panel superadmin', 'err');
  }
}

function renderCompanies() {
  const el = document.getElementById('superCompaniesList');
  if (!companies.length) {
    el.innerHTML = '<div class="empty-state small">Sin empresas registradas. Crea la primera empresa arriba.</div>';
    return;
  }

  el.innerHTML = companies
    .map((c) => {
      const usedMb = Number(c.storage_bytes || 0) / 1048576;
      const limitMb = Math.max(1, Number(c.storage_limit_mb || 500));
      const storagePct = Math.min(100, Math.round((usedMb / limitMb) * 100));
      const isSuspended = c.status === 'suspended';

      return `
        <article class="card ${isSuspended ? 'priority-mora' : ''}">
          <div class="row-between">
            <div>
              <strong>${escapeHTML(c.name)}</strong>
              <span class="badge ${isSuspended ? 'err' : 'ok'}">${isSuspended ? 'Suspendida' : 'Activa'}</span>
              <p class="xs muted num" style="margin-top:4px;">
                Cobradores: ${c.collector_count || 0}/${c.max_collectors} · Admins: ${c.admin_count || 0} · Clientes: ${c.client_count || 0} · Sesiones: ${c.active_sessions || 0}
              </p>
            </div>
            <div style="text-align:right;">
              <div class="cap muted">Cartera</div>
              <strong class="num">${money(c.street_balance)}</strong>
            </div>
          </div>
          <div style="margin-top:10px;">
            <div class="row-between xs muted num">
              <span>Almacenamiento R2</span>
              <span>${usedMb.toFixed(2)} MB / ${limitMb} MB (${storagePct}%)</span>
            </div>
            <div class="progress-track" style="height:6px; margin-top:4px;">
              <div class="progress-fill ${storagePct > 85 ? 'danger' : storagePct > 65 ? 'warn' : ''}" style="width:${storagePct}%"></div>
            </div>
          </div>
          <div class="row" style="margin-top:12px; flex-wrap:wrap;">
            <button type="button" class="btn-secondary btn-sm" data-sup-edit="${escapeHTML(c.id)}">Límites / Editar</button>
            <button type="button" class="${isSuspended ? 'btn-primary' : 'btn-danger'} btn-sm" data-sup-toggle="${escapeHTML(c.id)}" data-next="${isSuspended ? 'active' : 'suspended'}">
              ${isSuspended ? 'Activar empresa' : 'Suspender (revocar sesiones)'}
            </button>
            ${
              Number(c.active_loans || 0) === 0
                ? `<button type="button" class="btn-ghost btn-sm text-danger" data-sup-del="${escapeHTML(c.id)}" data-name="${escapeHTML(c.name)}">Eliminar</button>`
                : ''
            }
          </div>
        </article>
      `;
    })
    .join('');

  const sel = document.getElementById('newAdminCompanySelect');
  if (sel) {
    sel.innerHTML = companies.map((c) => `<option value="${escapeHTML(c.id)}">${escapeHTML(c.name)}</option>`).join('');
  }
}

function renderAdmins() {
  const el = document.getElementById('superAdminsList');
  if (!admins.length) {
    el.innerHTML = '<div class="empty-state small">Sin administradores registrados.</div>';
    return;
  }

  el.innerHTML = admins
    .map(
      (a) => `
      <article class="card card-compact">
        <div class="row-between">
          <div>
            <strong>${escapeHTML(a.full_name)}</strong>
            <span class="xs muted">@${escapeHTML(a.username)}</span>
            <span class="badge ${a.status === 'active' ? 'ok' : 'err'}">${escapeHTML(a.status)}</span>
            <p class="xs muted">${escapeHTML(a.company_name || 'Sin empresa')}</p>
          </div>
        </div>
        <div class="row" style="margin-top:10px; flex-wrap:wrap;">
          <button type="button" class="btn-secondary btn-sm" data-sup-reset-adm="${escapeHTML(a.id)}" data-user="${escapeHTML(a.username)}">Resetear clave</button>
          <button type="button" class="${a.status === 'active' ? 'btn-danger' : 'btn-primary'} btn-sm" data-sup-toggle-adm="${escapeHTML(a.id)}" data-next="${a.status === 'active' ? 'disabled' : 'active'}">
            ${a.status === 'active' ? 'Desactivar' : 'Activar'}
          </button>
        </div>
      </article>
    `
    )
    .join('');
}

function renderHealth() {
  const s = health?.stats || {};
  document.getElementById('supKpiCompanies').textContent = `${s.active_companies || 0}/${s.total_companies || 0}`;
  document.getElementById('supKpiCollectors').textContent = String(s.active_collectors || 0);
  document.getElementById('supKpiClients').textContent = String(s.total_clients || 0);
  document.getElementById('supKpiStreet').textContent = money(s.global_street_balance);
  document.getElementById('supKpiToday').textContent = money(s.global_collected_today);
  document.getElementById('supKpiStorage').textContent = `${(Number(s.total_storage_bytes || 0) / 1048576).toFixed(2)} MB`;
  document.getElementById('supKpiSessions').textContent = String(s.active_sessions || 0);
  document.getElementById('supKpiLoans').textContent = String(s.active_loans || 0);

  document.getElementById('supRecentAudits').innerHTML =
    (health?.recentAudits || [])
      .map(
        (a) => `
        <div class="card card-compact">
          <div class="row-between">
            <span class="badge">${escapeHTML(a.action)}</span>
            <span class="cap subtle">${escapeHTML(new Date(a.created_at).toLocaleString('es-PE'))}</span>
          </div>
          <p class="small" style="margin-top:4px;">${escapeHTML(a.detail || '—')}</p>
          <p class="xs muted">${escapeHTML(a.company_name || 'Global')} · @${escapeHTML(a.username || 'sistema')}</p>
        </div>
      `
      )
      .join('') || '<div class="empty-state small">Sin eventos de plataforma.</div>';
}

export function initSuperHandlers() {
  document.getElementById('btnOpenNewCompany')?.addEventListener('click', () => openSheet('sheetNewCompany'));
  document.getElementById('btnOpenNewAdmin')?.addEventListener('click', () => openSheet('sheetNewAdmin'));

  document.getElementById('btnGenSupPass')?.addEventListener('click', () => {
    document.getElementById('supAdminPass').value = generatePassword(12);
    haptic(8);
  });
  document.getElementById('btnGenNewAdmPass')?.addEventListener('click', () => {
    document.getElementById('newAdminPass').value = generatePassword(12);
    haptic(8);
  });

  document.getElementById('formNewCompany')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('supCmpSubmitBtn');
    setButtonLoading(btn, true, 'Creando...');
    try {
      await apiFetch('/api/super/companies', {
        method: 'POST',
        body: JSON.stringify({
          name: document.getElementById('supCmpName').value.trim(),
          adminFullName: document.getElementById('supAdminName').value.trim(),
          adminUsername: document.getElementById('supAdminUser').value.trim(),
          adminPassword: document.getElementById('supAdminPass').value,
          maxCollectors: Number(document.getElementById('supMaxCollectors').value || 10),
          storageLimitMb: Number(document.getElementById('supStorageMb').value || 500),
        }),
      });
      e.target.reset();
      closeSheet('sheetNewCompany');
      toast('Empresa y administrador creados.', 'ok');
      await refreshSuperData();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      setButtonLoading(btn, false);
    }
  });

  document.getElementById('formEditCompany')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!editingCompany) return;
    const btn = document.getElementById('editCmpSubmitBtn');
    setButtonLoading(btn, true, 'Guardando...');
    try {
      await apiFetch(`/api/super/companies/${encodeURIComponent(editingCompany.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          name: document.getElementById('editCmpName').value.trim(),
          maxCollectors: Number(document.getElementById('editCmpMaxCol').value),
          storageLimitMb: Number(document.getElementById('editCmpStorageMb').value),
        }),
      });
      closeSheet('sheetEditCompany');
      toast('Límites de empresa actualizados.', 'ok');
      await refreshSuperData();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      setButtonLoading(btn, false);
    }
  });

  document.getElementById('formNewAdmin')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('newAdminSubmitBtn');
    setButtonLoading(btn, true, 'Creando...');
    try {
      await apiFetch('/api/super/admins', {
        method: 'POST',
        body: JSON.stringify({
          companyId: document.getElementById('newAdminCompanySelect').value,
          fullName: document.getElementById('newAdminFullName').value.trim(),
          username: document.getElementById('newAdminUsername').value.trim(),
          password: document.getElementById('newAdminPass').value,
        }),
      });
      e.target.reset();
      closeSheet('sheetNewAdmin');
      toast('Administrador creado.', 'ok');
      await refreshSuperData();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      setButtonLoading(btn, false);
    }
  });

  document.getElementById('view-super')?.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('[data-sup-edit]');
    if (editBtn) {
      const cmp = companies.find((c) => c.id === editBtn.dataset.supEdit);
      if (!cmp) return;
      editingCompany = cmp;
      document.getElementById('editCmpName').value = cmp.name;
      document.getElementById('editCmpMaxCol').value = cmp.max_collectors;
      document.getElementById('editCmpStorageMb').value = cmp.storage_limit_mb;
      openSheet('sheetEditCompany');
      return;
    }

    const toggleBtn = e.target.closest('[data-sup-toggle]');
    if (toggleBtn) {
      const next = toggleBtn.dataset.next;
      if (next === 'suspended') {
        const ok = await openConfirmSheet({
          title: 'Suspender empresa inmediatamente',
          message: 'Todas las sesiones activas de administradores y cobradores de esta empresa serán revocadas al instante.',
          confirmLabel: 'Suspender ahora',
          danger: true,
        });
        if (!ok) return;
      }
      try {
        await apiFetch(`/api/super/companies/${encodeURIComponent(toggleBtn.dataset.supToggle)}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: next }),
        });
        toast(next === 'suspended' ? 'Empresa suspendida y sesiones revocadas.' : 'Empresa reactivada.', 'ok');
        await refreshSuperData();
      } catch (err) {
        toast(err.message, 'err');
      }
      return;
    }

    const delBtn = e.target.closest('[data-sup-del]');
    if (delBtn) {
      const ok = await openConfirmSheet({
        title: `Eliminar empresa "${delBtn.dataset.name}"`,
        message: 'Solo se pueden eliminar empresas sin préstamos ni pagos. Esta acción es irreversible.',
        confirmLabel: 'Eliminar',
        danger: true,
      });
      if (!ok) return;
      try {
        await apiFetch(`/api/super/companies/${encodeURIComponent(delBtn.dataset.supDel)}`, { method: 'DELETE' });
        toast('Empresa eliminada.', 'ok');
        await refreshSuperData();
      } catch (err) {
        toast(err.message, 'err');
      }
      return;
    }

    const resetAdm = e.target.closest('[data-sup-reset-adm]');
    if (resetAdm) {
      const np = await openPromptSheet({
        title: `Resetear clave de @${resetAdm.dataset.user}`,
        subtitle: 'Sus sesiones activas se cerrarán de inmediato.',
        label: 'Nueva contraseña (mín. 6 caracteres)',
        defaultValue: generatePassword(12),
        minLength: 6,
        generateBtn: true,
        confirmLabel: 'Actualizar clave',
      });
      if (!np) return;
      try {
        await apiFetch(`/api/super/admins/${encodeURIComponent(resetAdm.dataset.supResetAdm)}`, {
          method: 'PATCH',
          body: JSON.stringify({ newPassword: np }),
        });
        toast('Clave de administrador actualizada.', 'ok');
      } catch (err) {
        toast(err.message, 'err');
      }
      return;
    }

    const toggleAdm = e.target.closest('[data-sup-toggle-adm]');
    if (toggleAdm) {
      try {
        await apiFetch(`/api/super/admins/${encodeURIComponent(toggleAdm.dataset.supToggleAdm)}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: toggleAdm.dataset.next }),
        });
        toast('Estado de administrador actualizado.', 'ok');
        await refreshSuperData();
      } catch (err) {
        toast(err.message, 'err');
      }
    }
  });
}
