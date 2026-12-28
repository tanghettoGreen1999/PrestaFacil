/**
 * Profile Menu Sheet: Perfil | Actividad | Papelera | Configuración
 * - Keeps header and main bottom dock clean across all roles
 * - Manages Liquid Glass transparency, OLED theme, 4-digit PIN, WebAuthn Biometry,
 *   inactivity auto-lock, role-scoped Activity & Trash recovery, and Logout confirmation
 */

import { escapeHTML, money, relativeTime, toast, haptic } from '../utils.js';
import { apiFetch, flushMutationQueue, getPendingMutationCount } from '../api.js';
import {
  openSheet,
  closeSheet,
  initSegmentedControl,
  updateSegmentedLens,
  applyTheme,
  isDarkTheme,
  setButtonLoading,
  renderSkeletonList,
  renderErrorState,
  openPromptSheet,
  openConfirmSheet,
} from '../ui.js';
import {
  showLockScreen,
  getInactivityMinutes,
  setInactivityMinutes,
  isBiometrySupported,
  isBiometryEnabledForUser,
  enableBiometryForUser,
  disableBiometryForUser,
} from '../lock.js';

const GLASS_PREF_KEY = 'pf_glass_pct';

let currentUser = null;
let onLogoutConfirmed = null;
let onDataRestored = null;
let adminCollectorsList = [];
let currentSeg = 'perfil';

export function applyGlassTransparency(pct) {
  const clamped = Math.min(100, Math.max(0, Number(pct ?? 75)));
  localStorage.setItem(GLASS_PREF_KEY, String(clamped));
  // 0% transparency = solid (alpha 0.98, blur 0px); 100% transparency = light crystal (alpha 0.68, blur 22px)
  const alpha = (0.98 - (clamped / 100) * 0.30).toFixed(2);
  const sheetAlpha = (0.99 - (clamped / 100) * 0.16).toFixed(2);
  const blurPx = Math.round((clamped / 100) * 20);
  const dark = isDarkTheme();
  const rgb = dark ? '20, 20, 24' : '255, 255, 255';
  const sheetRgb = dark ? '22, 22, 26' : '255, 255, 255';

  document.documentElement.style.setProperty('--glass-bg', `rgba(${rgb}, ${alpha})`);
  document.documentElement.style.setProperty('--glass-sheet-bg', `rgba(${sheetRgb}, ${sheetAlpha})`);
  document.documentElement.style.setProperty(
    '--glass-filter',
    blurPx > 0 ? `blur(${blurPx}px) saturate(${140 + Math.round(clamped * 0.6)}%)` : 'none'
  );

  const label = document.getElementById('profGlassVal');
  if (label) label.textContent = `${clamped}%`;
  const slider = document.getElementById('profGlassSlider');
  if (slider) slider.value = String(clamped);
}

export function initGlassPreference() {
  const saved = localStorage.getItem(GLASS_PREF_KEY);
  if (saved !== null) applyGlassTransparency(Number(saved));
  window.addEventListener('pf:theme-changed', () => {
    const s = localStorage.getItem(GLASS_PREF_KEY);
    if (s !== null) applyGlassTransparency(Number(s));
  });
}

export function setProfileContext({ user, onLogout, onRestored, collectors = [] }) {
  currentUser = user;
  if (onLogout) onLogoutConfirmed = onLogout;
  if (onRestored) onDataRestored = onRestored;
  if (collectors.length) adminCollectorsList = collectors;

  const initials = (user?.fullName || user?.username || 'U')
    .split(/\s+/)
    .slice(0, 2)
    .map((s) => s[0])
    .join('')
    .toUpperCase();

  document.querySelectorAll('[data-profile-avatar]').forEach((el) => {
    el.textContent = initials;
  });
}

export async function confirmLogoutFlow() {
  const pending = await getPendingMutationCount();
  const warningText =
    pending > 0
      ? `Atención: tienes ${pending} operación(es) offline pendiente(s) por subir. Si cierras sesión ahora se borrarán del dispositivo. Te recomendamos sincronizar primero.`
      : 'Se cerrará tu sesión y se limpiarán los datos locales del dispositivo.';

  const ok = await openConfirmSheet({
    title: '¿Cerrar sesión?',
    message: warningText,
    confirmLabel: pending > 0 ? 'Cerrar y descartar pendientes' : 'Cerrar sesión',
    cancelLabel: 'Cancelar',
    danger: true,
  });

  if (ok && typeof onLogoutConfirmed === 'function') {
    closeSheet('sheetProfile');
    await onLogoutConfirmed();
  }
}

function switchProfileTab(tab) {
  currentSeg = tab;
  ['perfil', 'actividad', 'papelera', 'ajustes'].forEach((t) => {
    document.getElementById(`profPanel-${t}`)?.classList.toggle('hidden', t !== tab);
  });
  const seg = document.getElementById('profileSegControl');
  if (seg) {
    seg.querySelectorAll('.seg-btn').forEach((b) => {
      const act = b.dataset.seg === tab;
      b.classList.toggle('active', act);
      b.setAttribute('aria-selected', act ? 'true' : 'false');
    });
    updateSegmentedLens(seg);
  }

  if (tab === 'actividad') loadProfileActivity();
  if (tab === 'papelera') loadProfileTrash();
  if (tab === 'ajustes') renderSecurityControls();
}

export async function openProfileMenu(initialTab = 'perfil') {
  if (!currentUser) return;
  const initials = (currentUser.fullName || currentUser.username || 'U')
    .split(/\s+/)
    .slice(0, 2)
    .map((s) => s[0])
    .join('')
    .toUpperCase();

  document.getElementById('profAvatarLarge').textContent = initials;
  document.getElementById('profFullName').textContent = currentUser.fullName || currentUser.username;
  document.getElementById('profUserMeta').textContent = `@${currentUser.username} · ${currentUser.companyName || 'Plataforma Global'}`;

  const roleLabels = { superadmin: 'Superusuario SaaS', admin: 'Administrador de Empresa', collector: 'Cobrador de Campo' };
  document.getElementById('profRoleBadge').textContent = roleLabels[currentUser.role] || currentUser.role;

  // Hide Activity / Trash tabs for superadmin (superadmin has Salud SaaS tab)
  const isSuper = currentUser.role === 'superadmin';
  document.querySelector('#profileSegControl [data-seg="actividad"]')?.classList.toggle('hidden', isSuper);
  document.querySelector('#profileSegControl [data-seg="papelera"]')?.classList.toggle('hidden', isSuper);

  // Admin collector filter inside Activity
  const admColFilterWrap = document.getElementById('profActCollectorWrap');
  const admColSel = document.getElementById('profActCollectorSel');
  if (currentUser.role === 'admin' && admColFilterWrap && admColSel) {
    admColFilterWrap.classList.remove('hidden');
    admColSel.innerHTML =
      '<option value="">Todos los cobradores</option>' +
      adminCollectorsList.map((c) => `<option value="${escapeHTML(c.id)}">${escapeHTML(c.full_name)}</option>`).join('');
  } else {
    admColFilterWrap?.classList.add('hidden');
  }

  // Show/hide quick "Bloquear ahora" button
  const canLock = Boolean(currentUser.hasPin || isBiometryEnabledForUser(currentUser.id));
  document.getElementById('btnProfileLockNow')?.classList.toggle('hidden', !canLock);

  const pending = await getPendingMutationCount();
  const pendingBanner = document.getElementById('profPendingBanner');
  if (pendingBanner) {
    pendingBanner.classList.toggle('hidden', pending === 0);
    pendingBanner.textContent = `${pending} operación(es) offline pendiente(s) de sincronizar.`;
  }

  switchProfileTab(initialTab);
  openSheet('sheetProfile');
}

async function renderSecurityControls() {
  if (!currentUser) return;
  const pinBadge = document.getElementById('profPinBadge');
  const pinActionBtn = document.getElementById('btnProfSetPin');
  const pinDisableBtn = document.getElementById('btnProfDisablePin');

  if (currentUser.pinStatus === 'locked') {
    pinBadge.textContent = 'Bloqueado';
    pinBadge.className = 'badge err';
    pinActionBtn.textContent = 'Cambiar PIN';
    pinDisableBtn.classList.remove('hidden');
  } else if (currentUser.hasPin) {
    pinBadge.textContent = 'PIN activo';
    pinBadge.className = 'badge ok';
    pinActionBtn.textContent = 'Cambiar PIN';
    pinDisableBtn.classList.remove('hidden');
  } else {
    pinBadge.textContent = 'Sin PIN';
    pinBadge.className = 'badge';
    pinActionBtn.textContent = 'Crear PIN';
    pinDisableBtn.classList.add('hidden');
  }

  // Biometry support detection
  const bioToggleBtn = document.getElementById('btnProfToggleBio');
  const bioHint = document.getElementById('profBioHint');
  const supported = await isBiometrySupported();
  if (!supported) {
    bioHint.textContent = 'No disponible en este navegador/dispositivo (usa PIN de 4 dígitos).';
    bioToggleBtn.disabled = true;
    bioToggleBtn.textContent = 'No compatible';
  } else {
    const enabled = isBiometryEnabledForUser(currentUser.id);
    bioToggleBtn.disabled = false;
    bioToggleBtn.textContent = enabled ? 'Desactivar' : 'Activar';
    bioToggleBtn.className = enabled ? 'btn-danger btn-sm' : 'btn-primary btn-sm';
    bioHint.textContent = enabled
      ? 'Desbloqueo biométrico (Face ID / Huella) activo en este dispositivo.'
      : 'Activa Face ID o Huella para desbloquear rápidamente tras inactividad.';
  }

  // Inactivity timeout select
  const sel = document.getElementById('profInactivitySelect');
  if (sel) sel.value = String(getInactivityMinutes());

  // Theme button label
  const themeBtn = document.getElementById('btnProfThemeToggle');
  if (themeBtn) themeBtn.textContent = isDarkTheme() ? 'Cambiar a Claro' : 'Cambiar a OLED';

  const savedGlass = localStorage.getItem(GLASS_PREF_KEY);
  const val = savedGlass !== null ? Number(savedGlass) : 75;
  const slider = document.getElementById('profGlassSlider');
  const label = document.getElementById('profGlassVal');
  if (slider) slider.value = String(val);
  if (label) label.textContent = `${val}%`;
}

async function loadProfileActivity() {
  if (!currentUser || currentUser.role === 'superadmin') return;
  const listEl = document.getElementById('profActivityList');
  renderSkeletonList(listEl, 3);

  const type = document.getElementById('profActTypeSel')?.value || 'todos';
  const collectorId = currentUser.role === 'admin' ? document.getElementById('profActCollectorSel')?.value || '' : '';

  const endpoint =
    currentUser.role === 'admin'
      ? `/api/admin/activity?type=${encodeURIComponent(type)}${collectorId ? `&collectorId=${encodeURIComponent(collectorId)}` : ''}`
      : `/api/app/activity?type=${encodeURIComponent(type)}`;

  try {
    const res = await apiFetch(endpoint);
    const items = res.items || [];
    if (!items.length) {
      listEl.innerHTML = '<div class="empty-state small">Sin actividad reciente en este filtro.</div>';
      return;
    }
    const badgeMap = { pago: 'ok', prestamo: 'info', cliente: 'warn', auditoria: '' };
    listEl.innerHTML = items
      .map(
        (it) => `
        <div class="card card-compact">
          <div class="row-between">
            <span class="badge ${badgeMap[it.type] || ''}">${escapeHTML(it.type)}</span>
            <span class="cap subtle">${escapeHTML(relativeTime(it.created_at))}</span>
          </div>
          <strong class="small" style="display:block; margin-top:4px;">${escapeHTML(it.title)}</strong>
          <p class="xs muted">${escapeHTML(it.subtitle || '')}</p>
        </div>
      `
      )
      .join('');
  } catch (err) {
    renderErrorState(listEl, err.message, loadProfileActivity);
  }
}

async function loadProfileTrash() {
  if (!currentUser || currentUser.role === 'superadmin') return;
  const listEl = document.getElementById('profTrashList');
  renderSkeletonList(listEl, 2);

  const endpoint = currentUser.role === 'admin' ? '/api/admin/trash' : '/api/app/trash';
  try {
    const res = await apiFetch(endpoint);
    const clients = res.clients || [];
    const loans = res.loans || [];
    if (!clients.length && !loans.length) {
      listEl.innerHTML = '<div class="empty-state small">La papelera está vacía.</div>';
      return;
    }

    const html = [
      ...clients.map(
        (c) => `
        <div class="card card-compact row-between">
          <div>
            <span class="badge warn">Cliente</span>
            <strong class="small" style="margin-left:4px;">${escapeHTML(c.first_name)} ${escapeHTML(c.last_name)}</strong>
            <p class="xs muted">DNI: ${escapeHTML(c.dni || '—')} · ${escapeHTML(relativeTime(c.deleted_at))}</p>
          </div>
          <button type="button" class="btn-primary btn-sm" data-restore-type="client" data-restore-id="${escapeHTML(c.id)}">Restaurar</button>
        </div>`
      ),
      ...loans.map(
        (l) => `
        <div class="card card-compact row-between">
          <div>
            <span class="badge info">Préstamo</span>
            <strong class="small num" style="margin-left:4px;">${money(l.principal)}</strong>
            <p class="xs muted">${escapeHTML(l.client_name || 'Cliente')} · ${escapeHTML(relativeTime(l.deleted_at))}</p>
          </div>
          <button type="button" class="btn-primary btn-sm" data-restore-type="loan" data-restore-id="${escapeHTML(l.id)}">Restaurar</button>
        </div>`
      ),
    ].join('');

    listEl.innerHTML = html;
  } catch (err) {
    renderErrorState(listEl, err.message, loadProfileTrash);
  }
}

export function initProfileHandlers() {
  initGlassPreference();
  initSegmentedControl(document.getElementById('profileSegControl'), (tab) => switchProfileTab(tab));

  // Header Profile Avatar button(s)
  document.querySelectorAll('[data-open-profile]').forEach((btn) => {
    btn.addEventListener('click', () => openProfileMenu('perfil'));
  });

  // Activity filter listeners
  document.getElementById('profActTypeSel')?.addEventListener('change', loadProfileActivity);
  document.getElementById('profActCollectorSel')?.addEventListener('change', loadProfileActivity);

  // Restore from Trash
  document.getElementById('profTrashList')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-restore-id]');
    if (!btn || !currentUser) return;
    setButtonLoading(btn, true, 'Restaurando...');
    const endpoint = currentUser.role === 'admin' ? '/api/admin/trash/restore' : '/api/app/trash/restore';
    try {
      await apiFetch(endpoint, {
        method: 'POST',
        body: JSON.stringify({ entityType: btn.dataset.restoreType, entityId: btn.dataset.restoreId }),
      });
      toast('Registro restaurado correctamente.', 'ok');
      await loadProfileTrash();
      await onDataRestored?.();
    } catch (err) {
      toast(err.message, 'err');
      setButtonLoading(btn, false);
    }
  });

  // Lock screen now
  document.getElementById('btnProfileLockNow')?.addEventListener('click', () => {
    closeSheet('sheetProfile');
    setTimeout(() => showLockScreen(), 180);
  });

  // Logout from Profile sheet
  document.getElementById('btnProfileLogout')?.addEventListener('click', () => confirmLogoutFlow());

  // Theme toggle in Settings
  document.getElementById('btnProfThemeToggle')?.addEventListener('click', () => {
    haptic(8);
    applyTheme(!isDarkTheme());
    renderSecurityControls();
  });

  // Liquid Glass Transparency slider
  document.getElementById('profGlassSlider')?.addEventListener('input', (e) => {
    applyGlassTransparency(e.target.value);
  });

  // Inactivity timeout
  document.getElementById('profInactivitySelect')?.addEventListener('change', (e) => {
    setInactivityMinutes(e.target.value);
    toast('Bloqueo por inactividad actualizado.', 'ok');
  });

  // Force offline sync from Profile
  document.getElementById('btnProfForceSync')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    setButtonLoading(btn, true, 'Sincronizando...');
    try {
      const res = await flushMutationQueue();
      toast(res.synced > 0 ? `${res.synced} operación(es) subidas.` : 'Todo sincronizado.', 'ok');
      await onDataRestored?.();
      openProfileMenu(currentSeg);
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // Create / Change 4-digit PIN
  document.getElementById('btnProfSetPin')?.addEventListener('click', async () => {
    if (!currentUser) return;
    let currentPinOrPass = {};
    if (currentUser.hasPin) {
      const cur = await openPromptSheet({
        title: 'Verifica tu identidad',
        subtitle: 'Ingresa tu contraseña de cuenta o PIN actual para definir un nuevo PIN.',
        label: 'Contraseña o PIN actual',
        inputType: 'password',
        minLength: 4,
        confirmLabel: 'Continuar',
      });
      if (!cur) return;
      currentPinOrPass = /^\d{4}$/.test(cur) ? { currentPin: cur } : { password: cur };
    }

    const newPin = await openPromptSheet({
      title: currentUser.hasPin ? 'Nuevo PIN de 4 dígitos' : 'Crear PIN de 4 dígitos',
      subtitle: 'Se almacena únicamente cifrado con PBKDF2 en el servidor.',
      label: 'PIN (4 dígitos numéricos)',
      placeholder: 'Ej. 2580',
      inputType: 'password',
      minLength: 4,
      confirmLabel: 'Guardar PIN',
    });
    if (!newPin) return;
    if (!/^\d{4}$/.test(newPin)) {
      toast('El PIN debe ser exactamente 4 números.', 'err');
      return;
    }

    try {
      await apiFetch('/api/auth/pin/set', {
        method: 'POST',
        body: JSON.stringify({ pin: newPin, ...currentPinOrPass }),
      });
      currentUser.hasPin = true;
      currentUser.pinStatus = 'active';
      currentUser.pinLocked = false;
      toast('PIN de 4 dígitos activado.', 'ok');
      document.getElementById('btnProfileLockNow')?.classList.remove('hidden');
      renderSecurityControls();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // Disable PIN
  document.getElementById('btnProfDisablePin')?.addEventListener('click', async () => {
    if (!currentUser) return;
    const cur = await openPromptSheet({
      title: 'Desactivar PIN de 4 dígitos',
      subtitle: 'Confirma con tu PIN actual o contraseña de la cuenta.',
      label: 'PIN actual o contraseña',
      inputType: 'password',
      minLength: 4,
      confirmLabel: 'Desactivar PIN',
    });
    if (!cur) return;
    const body = /^\d{4}$/.test(cur) ? { currentPin: cur } : { password: cur };
    try {
      await apiFetch('/api/auth/pin/disable', { method: 'POST', body: JSON.stringify(body) });
      currentUser.hasPin = false;
      currentUser.pinStatus = 'none';
      currentUser.pinLocked = false;
      toast('PIN desactivado.', 'ok');
      renderSecurityControls();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  // Toggle WebAuthn Biometry
  document.getElementById('btnProfToggleBio')?.addEventListener('click', async (e) => {
    if (!currentUser) return;
    const btn = e.currentTarget;
    if (isBiometryEnabledForUser(currentUser.id)) {
      disableBiometryForUser(currentUser.id);
      toast('Desbloqueo biométrico desactivado.', 'ok');
      renderSecurityControls();
      return;
    }
    setButtonLoading(btn, true, 'Activando...');
    try {
      await enableBiometryForUser(currentUser);
      toast('Biometría activada en este dispositivo.', 'ok');
      document.getElementById('btnProfileLockNow')?.classList.remove('hidden');
    } catch (err) {
      toast(err.message || 'No se pudo activar biometría. Usa tu PIN de 4 dígitos.', 'warn');
    } finally {
      setButtonLoading(btn, false);
      renderSecurityControls();
    }
  });
}
