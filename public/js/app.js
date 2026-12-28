/**
 * PRESTAFÁCIL SAAS v6.2 — MAIN PWA ENTRYPOINT
 * Integrates 4-digit PIN / Biometry Lock, Logout Confirmation with Offline Queue Warning,
 * Profile Menu (Perfil/Actividad/Papelera/Ajustes), and automatic 401 session wipe
 */

import {
  apiFetch,
  getToken,
  setToken,
  clearLocalSessionData,
  setUnauthorizedHandler,
  flushMutationQueue,
  onSyncStatusChange,
  initSyncMonitor,
} from './api.js';
import { toast, haptic } from './utils.js';
import {
  initVisualViewport,
  initTheme,
  applyTheme,
  isDarkTheme,
  initSheetDismissHandlers,
  initFabSpeedDial,
  observeDock,
  updateDockLens,
  closeAllSheets,
  setButtonLoading,
} from './ui.js';
import { initLockHandlers, syncLockUser, clearLockState } from './lock.js';
import { initProfileHandlers, setProfileContext, confirmLogoutFlow } from './views/profile.js';
import { initDossierHandlers } from './views/dossier.js';
import {
  mountCollector,
  unmountCollector,
  refreshCollectorData,
  initCollectorHandlers,
  onCollectorTabActivated,
} from './views/collector.js';
import { mountAdmin, refreshAdminData, initAdminHandlers, onAdminTabActivated } from './views/admin.js';
import { mountSuperadmin, refreshSuperData, initSuperHandlers } from './views/superadmin.js';

let currentUser = null;

function showView(viewName) {
  ['login', 'super', 'admin', 'collector'].forEach((v) => {
    document.getElementById(`view-${v}`)?.classList.toggle('hidden', v !== viewName);
  });
}

function switchTab(group, tab) {
  document.querySelectorAll(`[data-panel="${group}"]`).forEach((el) => {
    el.classList.toggle('hidden', el.id !== `${group}-tab-${tab}`);
  });
  const dockEl = document.getElementById(`dock-${group}`);
  if (dockEl) {
    dockEl.querySelectorAll('.dock-btn').forEach((btn) => {
      const isActive = btn.dataset.tab === tab;
      btn.classList.toggle('active', isActive);
      btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    });
    updateDockLens(dockEl);
  }
  haptic(8);
  window.scrollTo({ top: 0, behavior: 'instant' });

  if (group === 'col') onCollectorTabActivated(tab);
  if (group === 'admin') onAdminTabActivated(tab);
}

function updateSyncPills({ status, pending }) {
  document.querySelectorAll('[data-sync-trigger]').forEach((pill) => {
    pill.classList.remove('offline', 'syncing');
    if (status === 'offline') {
      pill.classList.add('offline');
      pill.innerHTML = `<span class="sync-dot"></span>${pending > 0 ? `Offline (${pending})` : 'Offline'}`;
    } else if (status === 'syncing') {
      pill.classList.add('syncing');
      pill.innerHTML = `<span class="sync-dot"></span>Sincronizando...`;
    } else if (pending > 0) {
      pill.classList.add('offline');
      pill.innerHTML = `<span class="sync-dot"></span>${pending} pend.`;
    } else {
      pill.innerHTML = `<span class="sync-dot"></span>En línea`;
    }
  });
}

async function performFullLogout(notifyMsg = '') {
  try {
    await apiFetch('/api/auth/logout', { method: 'POST' });
  } catch {}
  unmountCollector();
  clearLockState();
  closeAllSheets();
  await clearLocalSessionData();
  currentUser = null;
  showView('login');
  if (notifyMsg) toast(notifyMsg, 'warn', 4000);
}

async function refreshCurrentRoleData() {
  if (!currentUser) return;
  if (currentUser.role === 'collector') await refreshCollectorData();
  else if (currentUser.role === 'admin') await refreshAdminData();
  else if (currentUser.role === 'superadmin') await refreshSuperData();
}

async function routeByRole(user) {
  currentUser = user;
  closeAllSheets();

  setProfileContext({
    user,
    onLogout: () => performFullLogout('Sesión cerrada correctamente.'),
    onRestored: refreshCurrentRoleData,
  });
  syncLockUser(user, () => performFullLogout('Inicia sesión con tu usuario y contraseña.'));

  if (user.role === 'superadmin') {
    showView('super');
    const dock = document.getElementById('dock-super');
    observeDock(dock, (tab) => switchTab('super', tab));
    switchTab('super', 'empresas');
    await mountSuperadmin(user);
  } else if (user.role === 'admin') {
    showView('admin');
    const dock = document.getElementById('dock-admin');
    observeDock(dock, (tab) => switchTab('admin', tab));
    switchTab('admin', 'resumen');
    await mountAdmin(user);
  } else {
    showView('collector');
    const dock = document.getElementById('dock-col');
    observeDock(dock, (tab) => switchTab('col', tab));
    switchTab('col', 'inicio');
    await mountCollector(user);
    const flushed = await flushMutationQueue();
    if (flushed.synced > 0) {
      toast(`${flushed.synced} operación(es) offline sincronizadas.`, 'ok');
      await refreshCollectorData();
    }
  }
}

function bindGlobalEvents() {
  // Revocation guard: any 401 on protected API calls immediately wipes local state
  setUnauthorizedHandler((msg) => {
    performFullLogout(msg || 'Tu sesión expiró o fue revocada.');
  });

  // Theme toggle (login screen button)
  document.querySelectorAll('[data-theme-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      haptic(8);
      applyTheme(!isDarkTheme());
    });
  });

  // Any direct logout triggers go through iOS confirmation + offline warning
  document.querySelectorAll('[data-logout]').forEach((btn) => {
    btn.addEventListener('click', () => confirmLogoutFlow());
  });

  // Manual sync pill click
  document.querySelectorAll('[data-sync-trigger]').forEach((pill) => {
    pill.addEventListener('click', async () => {
      if (!navigator.onLine) {
        toast('Sin conexión. Tus cobros se guardan en IndexedDB.', 'warn');
        return;
      }
      const res = await flushMutationQueue();
      if (currentUser?.role === 'collector') await refreshCollectorData();
      toast(res.synced > 0 ? `Sincronizadas ${res.synced} operación(es).` : 'Todo está sincronizado.', 'ok');
    });
  });

  // Bottom Dock navigation
  document.querySelectorAll('.dock-btn[data-dock]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.dock, btn.dataset.tab));
  });

  // Login submit
  document.getElementById('loginForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const submitBtn = document.getElementById('loginSubmitBtn');
    setButtonLoading(submitBtn, true, 'Ingresando...');
    try {
      const res = await apiFetch('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          username: document.getElementById('loginUsername').value.trim(),
          password: document.getElementById('loginPassword').value,
        }),
      });
      setToken(res.token);
      document.getElementById('loginPassword').value = '';
      toast(`Bienvenido, ${res.user.fullName}`, 'ok');
      await routeByRole(res.user);
    } catch (err) {
      toast(err.message || 'Credenciales incorrectas', 'err');
    } finally {
      setButtonLoading(submitBtn, false);
    }
  });
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }
}

async function boot() {
  initVisualViewport();
  initTheme();
  initSheetDismissHandlers();
  initFabSpeedDial();
  initLockHandlers();
  initProfileHandlers();
  initDossierHandlers();
  initCollectorHandlers((tab) => switchTab('col', tab));
  initAdminHandlers((tab) => switchTab('admin', tab));
  initSuperHandlers();
  bindGlobalEvents();
  registerServiceWorker();

  onSyncStatusChange(updateSyncPills);
  initSyncMonitor(async (res) => {
    toast(`Conexión restablecida: ${res.synced} registro(s) sincronizados.`, 'ok');
    if (currentUser?.role === 'collector') await refreshCollectorData();
  });

  if (!getToken()) {
    showView('login');
    return;
  }

  try {
    const res = await apiFetch('/api/auth/me');
    await routeByRole(res.user);
  } catch {
    if (!navigator.onLine) {
      toast('Sin conexión. Inicia sesión cuando recuperes señal.', 'warn');
      showView('login');
    } else {
      await clearLocalSessionData();
      showView('login');
    }
  }
}

boot();
