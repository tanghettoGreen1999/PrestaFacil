/**
 * Prestafácil SaaS v1.0.0.4 — Auth (Saas/ Gestion + Progressive Backoff + Contact),
 * Interactive iOS 4-to-6 Digit PIN & Biometry Lock, Credential Manager (PBKDF2-safe + WhatsApp),
 * Superadmin Full CRUD (with Company City selector for initial offline maps),
 * Dedicated Admin Empresa Interface (5-tab Liquid Glass Dock: Resumen, Equipo, Cartera, En Vivo, Buscar),
 * Interactive Resumen KPIs, Compact Cartera with Client Photos, Ficha de Cobrador with embedded Auditar,
 * and Fixed-Top Expandable En Vivo GPS Map with Dynamic Search Results.
 */

import {
  cfRequest,
  getToken,
  setSession,
  getStoredUser,
  clearLocalSessionStorage,
  startCollectorGpsHeartbeat,
  stopCollectorGpsHeartbeat,
  getLockTimeoutMinutes,
  setLockTimeoutMinutes,
  isAppLockedFlag,
  setAppLockedFlag,
  isBiometrySupported,
  hasBiometryEnabledForUser,
  disableBiometryForUser,
  enrollBiometryForUser,
  verifyBiometryAndSession,
  platform,
  storage,
  PERU_CITIES,
  findCityMeta,
} from './cf-bridge.js';

const LOGIN_LOCK_KEY = 'pf_login_lock_v1';
const ADMIN_CACHE_KEY = 'pf_admin_cache_v1';

let hostHooks = null;
let inactivityTimer = null;
let loginCountdownTimer = null;

// Unlock screen PIN state (4 to 6 digits)
let pinBuffer = '';
let pinSubmitting = false;

// Interactive PIN Setup Keypad state (create / change / disable, 4 to 6 digits)
let pinSetupState = {
  mode: 'set', // 'set' | 'disable'
  step: 'new', // 'current' | 'new' | 'confirm'
  usePasswordFallback: false,
  currentSecret: '',
  firstPin: '',
  buffer: '',
  submitting: false,
};

// Admin Empresa UI state
let adminActiveTab = 'resumen';
let adminTabCrossfadeTimer = null;
let adminOverviewCache = null;
let adminCollectorsCache = [];
let adminActiveKpiDrawer = null; // 'collected' | 'lent' | 'cash' | 'mora' | null
let adminCarteraCollectorFilter = 'todos';
let adminCarteraStatusFilter = 'todos';
let adminCarteraSearch = '';
let adminSearchFilter = 'todo'; // 'todo' | 'clientes' | 'prestamos' | 'cobradores' | 'pagos'
let adminSearchQuery = '';
let pendingImportJson = null;

// Admin Collector Detail modal state
let activeAdminDetailId = null;
let activeAdminDetailData = null;
let activeAdminDetailTab = 'resumen'; // 'resumen' | 'clientes' | 'auditar'
let activeAdminDetailFilter = 'todos';

// Admin Live Map & Route Trail state
let adminMapInstance = null;
let adminMapCurrentTheme = null;
let adminCollectorMarkers = [];
let adminTrailMarkers = [];
let adminLiveTimer = null;
let adminLiveEnabled = true;
let adminMapMode = 'live'; // 'live' | 'history'
let adminMapExpanded = false;
let adminMapSearchQuery = '';
let adminLocationsCache = [];

// Superadmin state
let supActiveTab = 'empresas';
let supCompaniesCache = [];
let supAdminsCache = [];
let supSuperadminsCache = [];
let supAdminFilterCompanyId = 'todos';

function esc(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function money(val) {
  return 'S/ ' + Number(val || 0).toFixed(2);
}

function toast(msg, type = 'success') {
  if (hostHooks?.showToast) hostHooks.showToast(msg, type);
}

function icons() {
  if (window.lucide && typeof window.lucide.createIcons === 'function') {
    window.lucide.createIcons();
  }
}

function unlockBodySafe() {
  if (typeof window.unlockBodyIfNoModals === 'function') {
    window.unlockBodyIfNoModals();
  }
}

function todayPeruYmd() {
  const d = new Date(Date.now() - 5 * 3600 * 1000);
  return d.toISOString().slice(0, 10);
}

function formatRotationDate(ts) {
  if (!ts) return 'Sin registro';
  try {
    return new Date(Number(ts)).toLocaleDateString('es-PE', { day: '2-digit', month: 'short', year: 'numeric' });
  } catch {
    return 'Registrada';
  }
}

function cleanWaPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length === 9 && digits.startsWith('9')) return '51' + digits;
  return digits;
}

function formatMinutesAgo(minutesAgo, updatedAt) {
  if (!updatedAt || minutesAgo === null || minutesAgo === undefined) return 'Sin señal GPS';
  if (minutesAgo < 1) return 'Hace <1 min';
  if (minutesAgo === 1) return 'Hace 1 min';
  if (minutesAgo < 60) return `Hace ${minutesAgo} min`;
  const hrs = Math.floor(minutesAgo / 60);
  const rem = minutesAgo % 60;
  return rem > 0 ? `Hace ${hrs}h ${rem}m` : `Hace ${hrs}h`;
}

function pinBadgeHtml(pinStatus) {
  if (pinStatus === 'active') {
    return `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">PIN activo</span>`;
  }
  if (pinStatus === 'locked') {
    return `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/15 text-rose-700 dark:text-rose-300 border border-rose-500/25">PIN bloqueado</span>`;
  }
  return `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-500/15 text-slate-600 dark:text-slate-300 border border-slate-500/20">Sin PIN</span>`;
}

function getInitials(name) {
  return (
    String(name || 'PF')
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((s) => s[0] || '')
      .join('')
      .toUpperCase() || 'PF'
  );
}

function cityOptionsHtml(selectedCity = 'Lima') {
  const norm = String(selectedCity || 'Lima').trim().toLowerCase();
  return PERU_CITIES.map(
    (c) => `<option value="${esc(c.name)}" ${c.name.toLowerCase() === norm ? 'selected' : ''}>${esc(c.name)}</option>`
  ).join('');
}

function saveAdminLocalCache() {
  try {
    localStorage.setItem(
      ADMIN_CACHE_KEY,
      JSON.stringify({
        overview: adminOverviewCache,
        collectors: adminCollectorsCache,
        savedAt: Date.now(),
      })
    );
  } catch {}
}

function loadAdminLocalCache() {
  try {
    const raw = localStorage.getItem(ADMIN_CACHE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw);
    if (parsed.overview) adminOverviewCache = parsed.overview;
    if (Array.isArray(parsed.collectors)) adminCollectorsCache = parsed.collectors;
    return Boolean(parsed.overview || parsed.collectors);
  } catch {
    return false;
  }
}

/* ==================== PROGRESSIVE LOGIN LOCKOUT (3 FAILS -> 12s, 24s, 48s...) ==================== */

function getLoginLockState() {
  try {
    const raw = localStorage.getItem(LOGIN_LOCK_KEY);
    if (!raw) return { fails: 0, lockedUntil: 0 };
    const st = JSON.parse(raw);
    return {
      fails: Number(st.fails || 0),
      lockedUntil: Number(st.lockedUntil || 0),
    };
  } catch {
    return { fails: 0, lockedUntil: 0 };
  }
}

function setLoginLockState(fails, lockedUntil) {
  try {
    if (fails <= 0 && lockedUntil <= 0) {
      localStorage.removeItem(LOGIN_LOCK_KEY);
    } else {
      localStorage.setItem(LOGIN_LOCK_KEY, JSON.stringify({ fails, lockedUntil }));
    }
  } catch {}
}

function recordLoginFailure() {
  const st = getLoginLockState();
  const nextFails = st.fails + 1;
  let lockedUntil = 0;
  if (nextFails >= 3) {
    // 3rd fail = 12s, 4th = 24s, 5th = 48s, 6th = 96s... capped at 30 min
    const lockSec = Math.min(1800, 12 * Math.pow(2, nextFails - 3));
    lockedUntil = Date.now() + lockSec * 1000;
  }
  setLoginLockState(nextFails, lockedUntil);
  syncLoginLockCountdownUI();
  return { fails: nextFails, lockedUntil };
}

function clearLoginLockout() {
  setLoginLockState(0, 0);
  if (loginCountdownTimer) {
    clearInterval(loginCountdownTimer);
    loginCountdownTimer = null;
  }
  syncLoginLockCountdownUI();
}

function syncLoginLockCountdownUI() {
  const btn = document.getElementById('cfLoginSubmitBtn');
  const box = document.getElementById('cfLoginLockBanner');
  if (!btn || !box) return;

  const st = getLoginLockState();
  const remMs = st.lockedUntil - Date.now();
  if (remMs > 0) {
    const remSec = Math.ceil(remMs / 1000);
    btn.disabled = true;
    btn.classList.add('opacity-60', 'cursor-not-allowed');
    btn.textContent = `Espera ${remSec}s...`;
    box.classList.remove('hidden');
    box.textContent = `Bloqueo temporal (${st.fails} intentos fallidos). Podrás reintentar en ${remSec}s.`;
    if (!loginCountdownTimer) {
      loginCountdownTimer = setInterval(() => {
        const left = getLoginLockState().lockedUntil - Date.now();
        if (left <= 0) {
          clearInterval(loginCountdownTimer);
          loginCountdownTimer = null;
        }
        syncLoginLockCountdownUI();
      }, 400);
    }
  } else {
    btn.disabled = false;
    btn.classList.remove('opacity-60', 'cursor-not-allowed');
    btn.textContent = 'Iniciar Sesión';
    box.classList.add('hidden');
    box.textContent = '';
  }
}

/* ==================== INITIALIZE OVERLAYS & SETTINGS CARDS ==================== */

export function initRolesUI(hooks) {
  hostHooks = hooks;
  injectRoleStyles();
  injectSecuritySettingsCard();
  injectOfflineMapsSettingsCard();
  injectOverlaysHtml();
  bindOverlayEvents();
  setupInactivityTracking();
  syncLoginLockCountdownUI();
  icons();
}

function injectRoleStyles() {
  if (document.getElementById('cfRolesCustomCss')) return;
  const st = document.createElement('style');
  st.id = 'cfRolesCustomCss';
  st.textContent = `
    body.role-admin-mode #mainAppHeader,
    body.role-admin-mode #tab-inicio,
    body.role-admin-mode #tab-clientes,
    body.role-admin-mode #tab-prestamos,
    body.role-admin-mode #tab-mapa,
    body.role-admin-mode #bottomGlassDock,
    body.role-admin-mode #fabSpeedDial {
      display: none !important;
    }
    .cf-live-dot {
      width: 8px;
      height: 8px;
      border-radius: 9999px;
      background: #10b981;
      box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.55);
      animation: cfLivePulse 1.8s infinite;
    }
    @keyframes cfLivePulse {
      0% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0.55); }
      70% { box-shadow: 0 0 0 8px rgba(16, 185, 129, 0); }
      100% { box-shadow: 0 0 0 0 rgba(16, 185, 129, 0); }
    }
    .cf-pin-key {
      width: 66px;
      height: 66px;
      border-radius: 9999px;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 23px;
      font-weight: 700;
      user-select: none;
      -webkit-tap-highlight-color: transparent;
      transition: transform 0.12s cubic-bezier(0.22, 1, 0.36, 1), background-color 0.15s ease;
      cursor: pointer;
    }
    .cf-pin-key:active {
      transform: scale(0.92);
    }
    #adminEmpresaShell .adm-dock-nav {
      background: rgba(var(--lg-dock-rgb, 255, 255, 255), var(--lg-alpha-dock, 0.78));
      backdrop-filter: blur(20px) saturate(190%);
      -webkit-backdrop-filter: blur(20px) saturate(190%);
      border: 1px solid rgba(255, 255, 255, 0.65);
      box-shadow: 0 12px 32px rgba(15, 23, 42, 0.16);
    }
    html.dark #adminEmpresaShell .adm-dock-nav {
      background: rgba(18, 18, 20, 0.84);
      border: 1px solid rgba(255, 255, 255, 0.14);
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65);
    }
    .adm-nav-btn {
      transition: color 0.18s ease, background-color 0.18s ease, transform 0.18s cubic-bezier(0.22, 1, 0.36, 1);
    }
    .adm-nav-btn.adm-active {
      background: rgba(16, 185, 129, 0.14);
      color: #059669;
    }
    html.dark .adm-nav-btn.adm-active {
      background: rgba(16, 185, 129, 0.22);
      color: #34d399;
    }
    .adm-nav-btn.adm-active svg {
      transform: scale(1.08);
    }
    /* Unified Settings button proportions & visual hierarchy */
    #activitySettingsView .settings-action-pill {
      min-height: 36px;
      padding: 0 14px;
      border-radius: 9999px;
      font-size: 11.5px;
      font-weight: 700;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      white-space: nowrap;
      transition: opacity 0.15s ease, background-color 0.15s ease;
    }
    #activitySettingsView .settings-action-block {
      min-height: 42px;
      padding: 0 14px;
      border-radius: 14px;
      font-size: 12px;
      font-weight: 700;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
    }
    /* Fixed top map + scrollable dynamic search results in En Vivo */
    #admPanel-mapa.adm-map-fullscreen {
      position: fixed !important;
      inset: 0 !important;
      z-index: 65 !important;
      background: #000 !important;
      padding: 0 !important;
      margin: 0 !important;
    }
    #admPanel-mapa.adm-map-fullscreen #admLiveMapCardWrap {
      height: 100dvh !important;
      border-radius: 0 !important;
      border: 0 !important;
    }
    #admPanel-mapa.adm-map-fullscreen #admMapBelowArea {
      display: none !important;
    }
  `;
  document.head.appendChild(st);
}

function injectSecuritySettingsCard() {
  const settingsBody = document.querySelector('#activitySettingsView > div.flex-1');
  if (!settingsBody || document.getElementById('settingsAccountSecurityCard')) return;

  const wrapper = document.createElement('div');
  wrapper.id = 'settingsAccountSecurityCard';
  wrapper.className = 'space-y-1.5';
  wrapper.innerHTML = `
    <p class="settings-group-title">Cuenta y Seguridad</p>
    <div class="settings-ios-group">
      <div class="settings-ios-row flex items-center justify-between gap-2.5">
        <div class="flex items-center gap-2.5 min-w-0">
          <div id="secUserAvatar" class="w-10 h-10 rounded-full bg-emerald-600 text-white font-black text-sm flex items-center justify-center shrink-0">PF</div>
          <div class="min-w-0">
            <p id="secUserFullName" class="text-[13.5px] font-bold text-slate-900 dark:text-white truncate">Usuario</p>
            <p id="secUserRoleMeta" class="text-[11px] text-slate-500 dark:text-slate-400 truncate">@usuario · Empresa</p>
          </div>
        </div>
        <div id="secUserPinBadge" class="shrink-0"></div>
      </div>

      <div class="settings-ios-row flex items-center justify-between gap-2">
        <div class="min-w-0">
          <p class="text-[13px] font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
            <i data-lucide="key-round" class="w-4 h-4 text-emerald-500 shrink-0"></i> PIN (4 a 6 dígitos)
          </p>
          <p id="secPinHint" class="text-[10.5px] text-slate-500 dark:text-slate-400">Desbloqueo rápido protegido en el servidor</p>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <button type="button" id="btnConfigPin" class="settings-action-pill bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-slate-100">Crear PIN</button>
          <button type="button" id="btnDisablePin" class="hidden settings-action-pill bg-rose-500/15 text-rose-600 dark:text-rose-300">Quitar</button>
        </div>
      </div>

      <div id="secBiometryRow" class="hidden settings-ios-row flex items-center justify-between gap-2">
        <div class="min-w-0">
          <p class="text-[13px] font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
            <i data-lucide="fingerprint" class="w-4 h-4 text-sky-500 shrink-0"></i> Biometría (Face ID / Huella)
          </p>
          <p id="secBioHint" class="text-[10.5px] text-slate-500 dark:text-slate-400">Fallback automático a PIN o contraseña</p>
        </div>
        <button type="button" id="btnToggleBiometry" class="settings-action-pill bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-slate-100 shrink-0">Activar</button>
      </div>

      <div class="settings-ios-row flex items-center justify-between gap-2">
        <div class="min-w-0">
          <p class="text-[13px] font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
            <i data-lucide="timer" class="w-4 h-4 text-amber-500 shrink-0"></i> Bloqueo automático
          </p>
          <p class="text-[10.5px] text-slate-500 dark:text-slate-400">Requiere PIN activo</p>
        </div>
        <select id="secLockTimeoutSelect"
          class="min-h-[36px] bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-full px-3 text-xs font-bold text-slate-800 dark:text-slate-100 outline-none shrink-0">
          <option value="0">Desactivado</option>
          <option value="1">1 min</option>
          <option value="3">3 min</option>
          <option value="5">5 min</option>
          <option value="15">15 min</option>
        </select>
      </div>

      <!-- Admin-only Enterprise Tools inside Settings (Expenses, Cash Closure, Import .json, CSV) -->
      <div id="secAdminToolsRow" class="hidden settings-ios-row space-y-2">
        <p class="text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">Herramientas de Empresa</p>
        <div class="grid grid-cols-2 gap-2">
          <button type="button" id="btnSettingsAdminImport" class="settings-action-block bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-slate-100">
            <i data-lucide="file-json" class="w-4 h-4 text-emerald-500"></i> Importar .json
          </button>
          <button type="button" id="btnSettingsAdminCsv" class="settings-action-block bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-slate-100">
            <i data-lucide="download" class="w-4 h-4 text-sky-500"></i> Exportar CSV
          </button>
        </div>
      </div>

      <div class="settings-ios-row grid grid-cols-2 gap-2">
        <button type="button" id="btnLockAppNow"
          class="settings-action-block bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-slate-100">
          <i data-lucide="lock" class="w-4 h-4 text-amber-500"></i> Bloquear
        </button>
        <button type="button" id="btnLogoutNow"
          class="settings-action-block bg-rose-500/15 text-rose-600 dark:text-rose-300">
          <i data-lucide="log-out" class="w-4 h-4"></i> Cerrar sesión
        </button>
      </div>
    </div>
  `;
  settingsBody.prepend(wrapper);
}

function injectOfflineMapsSettingsCard() {
  const settingsBody = document.querySelector('#activitySettingsView > div.flex-1');
  const secCard = document.getElementById('settingsAccountSecurityCard');
  if (!settingsBody || document.getElementById('settingsOfflineMapsCard')) return;

  const wrapper = document.createElement('div');
  wrapper.id = 'settingsOfflineMapsCard';
  wrapper.className = 'space-y-1.5';
  wrapper.innerHTML = `
    <p class="settings-group-title">Mapas sin conexión</p>
    <div class="settings-ios-group">
      <div class="settings-ios-row flex items-center justify-between gap-3">
        <div class="min-w-0">
          <p class="text-[13px] font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
            <i data-lucide="sparkles" class="w-4 h-4 text-emerald-500 shrink-0"></i> Descarga inteligente
          </p>
          <p class="text-[10.5px] text-slate-500 dark:text-slate-400 leading-snug mt-0.5">
            Descarga automáticamente mapas de tus rutas frecuentes y ciudad base para usar sin datos, respetando límites del proveedor de mapas.
          </p>
        </div>
        <label class="relative inline-flex items-center cursor-pointer shrink-0">
          <input type="checkbox" id="toggleSmartMapDownload" class="sr-only peer" checked />
          <div class="w-11 h-6 bg-slate-200 dark:bg-slate-700 peer-checked:bg-emerald-600 rounded-full transition-colors after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:w-5 after:h-5 after:bg-white after:rounded-full after:transition-transform peer-checked:after:translate-x-5"></div>
        </label>
      </div>

      <div class="settings-ios-row space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <div class="min-w-0">
            <p class="text-[12.5px] font-bold text-slate-800 dark:text-slate-100">Ciudad base: <span id="settingsCompanyCityLabel" class="text-emerald-600 dark:text-emerald-400">Lima</span></p>
            <p id="settingsOfflineMapStats" class="text-[10.5px] text-slate-500 dark:text-slate-400">Calculando caché de mapas...</p>
          </div>
        </div>
        <div class="grid grid-cols-2 gap-2">
          <button type="button" id="btnSettingsDownloadCityMap" class="settings-action-block bg-emerald-600 hover:bg-emerald-700 text-white">
            <i data-lucide="download-cloud" class="w-4 h-4"></i> Descargar ciudad
          </button>
          <button type="button" id="btnSettingsClearCityMap" class="settings-action-block bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-slate-100">
            <i data-lucide="trash-2" class="w-4 h-4 text-rose-500"></i> Limpiar mapas
          </button>
        </div>
      </div>
    </div>
  `;
  if (secCard && secCard.nextSibling) {
    settingsBody.insertBefore(wrapper, secCard.nextSibling);
  } else {
    settingsBody.appendChild(wrapper);
  }
}

function injectOverlaysHtml() {
  if (document.getElementById('authOverlay')) return;
  const wrap = document.createElement('div');
  wrap.id = 'cfOverlaysRoot';
  wrap.innerHTML = `
    <!-- 1. AUTH OVERLAY (LOGIN + PROGRESSIVE LOCKOUT + CONTACT) -->
    <div id="authOverlay" class="hidden fixed inset-0 z-[120] bg-slate-100/95 dark:bg-black/95 backdrop-blur-xl flex items-center justify-center p-4 overflow-y-auto">
      <div class="glass-panel bg-white dark:bg-[#121214] w-full max-w-sm rounded-3xl p-6 shadow-2xl border border-slate-200 dark:border-white/10 space-y-5">
        <div class="flex flex-col items-center text-center space-y-2">
          <img src="./icon-192.png" alt="Prestafácil" class="w-16 h-16 rounded-2xl shadow-md" />
          <div>
            <h1 class="text-2xl font-black tracking-tight text-slate-900 dark:text-white">Presta<span class="text-[#a3e635]">fácil</span></h1>
            <p class="text-xs font-semibold text-slate-500 dark:text-slate-400">Saas/ Gestion</p>
          </div>
        </div>

        <form id="cfLoginForm" class="space-y-3">
          <div class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Usuario</label>
            <input id="cfLoginUser" type="text" autocomplete="username" required placeholder="Ej: admin o cobrador1"
              class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-white/10 text-sm outline-none focus:border-emerald-500 dark:text-white" />
          </div>
          <div class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Contraseña</label>
            <div class="relative">
              <input id="cfLoginPass" type="password" autocomplete="current-password" required placeholder="••••••••"
                class="w-full pl-3.5 pr-11 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-white/10 text-sm outline-none focus:border-emerald-500 dark:text-white" />
              <button type="button" id="btnToggleLoginPassEye" aria-label="Mostrar contraseña"
                class="absolute right-2 top-1/2 -translate-y-1/2 w-8 h-8 rounded-lg flex items-center justify-center text-slate-500 dark:text-slate-300">
                <i data-lucide="eye" class="w-4 h-4"></i>
              </button>
            </div>
          </div>
          <p id="cfLoginLockBanner" class="hidden rounded-xl bg-amber-500/15 border border-amber-500/30 px-3 py-2 text-xs font-bold text-amber-700 dark:text-amber-300 text-center"></p>
          <p id="cfLoginError" class="hidden text-xs font-bold text-rose-600 dark:text-rose-400 text-center"></p>
          <button type="submit" id="cfLoginSubmitBtn"
            class="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm py-3 rounded-full shadow-md transition">
            Iniciar Sesión
          </button>
        </form>

        <div class="pt-3 border-t border-slate-200/70 dark:border-white/10 text-center">
          <p class="text-[11px] text-slate-500 dark:text-slate-400">
            Soporte y contacto:
            <a href="mailto:tangorespuestas@gmail.com" class="font-bold text-emerald-600 dark:text-emerald-400 hover:underline">tangorespuestas@gmail.com</a>
          </p>
        </div>
      </div>
    </div>

    <!-- 2. PIN & BIOMETRY LOCK SCREEN (iOS KEYPAD 4 TO 6 DIGITS) -->
    <div id="pinLockOverlay" class="hidden fixed inset-0 z-[115] bg-slate-100/95 dark:bg-black/95 backdrop-blur-2xl flex items-center justify-center p-5">
      <div class="w-full max-w-xs flex flex-col items-center text-center space-y-4">
        <div class="space-y-1">
          <div class="w-12 h-12 mx-auto rounded-2xl bg-emerald-600/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
            <i data-lucide="lock" class="w-6 h-6"></i>
          </div>
          <h2 class="text-lg font-extrabold text-slate-900 dark:text-white">Aplicación Bloqueada</h2>
          <p id="pinLockUserLabel" class="text-xs text-slate-500 dark:text-slate-400">Ingresa tu PIN (4 a 6 dígitos)</p>
        </div>

        <div id="pinDotsWrap" class="flex items-center justify-center gap-3 py-1">
          <span class="pin-dot w-3.5 h-3.5 rounded-full border-2 border-slate-400 dark:border-slate-500 transition-all"></span>
          <span class="pin-dot w-3.5 h-3.5 rounded-full border-2 border-slate-400 dark:border-slate-500 transition-all"></span>
          <span class="pin-dot w-3.5 h-3.5 rounded-full border-2 border-slate-400 dark:border-slate-500 transition-all"></span>
          <span class="pin-dot w-3.5 h-3.5 rounded-full border-2 border-slate-400 dark:border-slate-500 transition-all"></span>
          <span class="pin-dot w-3 h-3 rounded-full border border-dashed border-slate-400/70 dark:border-slate-600 transition-all"></span>
          <span class="pin-dot w-3 h-3 rounded-full border border-dashed border-slate-400/70 dark:border-slate-600 transition-all"></span>
        </div>

        <p id="pinLockError" class="min-h-[18px] text-xs font-bold text-rose-600 dark:text-rose-400"></p>

        <div class="grid grid-cols-3 gap-3">
          ${[1, 2, 3, 4, 5, 6, 7, 8, 9]
            .map(
              (n) =>
                `<button type="button" data-pin-digit="${n}" class="cf-pin-key bg-white/90 dark:bg-white/10 border border-slate-200/80 dark:border-white/15 text-slate-900 dark:text-white shadow-xs">${n}</button>`
            )
            .join('')}
          <button type="button" id="btnPinBioUnlock"
            class="cf-pin-key bg-sky-500/15 text-sky-600 dark:text-sky-400 border border-sky-500/25 opacity-0 pointer-events-none"
            title="Usar Face ID / Huella">
            <i data-lucide="fingerprint" class="w-6 h-6"></i>
          </button>
          <button type="button" data-pin-digit="0"
            class="cf-pin-key bg-white/90 dark:bg-white/10 border border-slate-200/80 dark:border-white/15 text-slate-900 dark:text-white shadow-xs">0</button>
          <button type="button" id="btnPinBackspace"
            class="cf-pin-key bg-slate-200/80 dark:bg-white/10 text-slate-700 dark:text-slate-200"
            title="Borrar">
            <i data-lucide="delete" class="w-5 h-5"></i>
          </button>
        </div>

        <button type="button" id="btnPinUnlockSubmit" disabled
          class="w-full py-2.5 rounded-full bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white font-bold text-xs shadow-sm transition">
          Desbloquear
        </button>

        <button type="button" id="btnPinSwitchPassword" class="text-xs font-bold text-slate-500 dark:text-slate-400 hover:text-rose-500">
          Usar contraseña / Cerrar sesión
        </button>
      </div>
    </div>

    <!-- 3. INTERACTIVE iOS PIN SETUP / CHANGE / DISABLE OVERLAY (4 TO 6 DIGITS) -->
    <div id="pinSetupOverlay" class="hidden fixed inset-0 z-[110] bg-slate-900/70 dark:bg-black/85 backdrop-blur-xl flex items-center justify-center p-4 overflow-y-auto">
      <div class="bg-white dark:bg-[#121214] w-full max-w-xs rounded-[28px] p-5 shadow-2xl border border-slate-200 dark:border-white/15 flex flex-col items-center text-center space-y-3.5 relative">
        <button type="button" id="btnPinSetupClose" aria-label="Cerrar"
          class="absolute top-3.5 right-3.5 w-9 h-9 rounded-full bg-slate-100 dark:bg-white/10 text-slate-600 dark:text-slate-200 flex items-center justify-center active:scale-95 transition">
          <i data-lucide="x" class="w-4 h-4"></i>
        </button>

        <div class="pt-1 space-y-1">
          <div class="w-11 h-11 mx-auto rounded-2xl bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
            <i data-lucide="key-round" class="w-5 h-5"></i>
          </div>
          <h3 id="pinSetupHeading" class="font-extrabold text-base text-slate-900 dark:text-white">Crear PIN (4 a 6 dígitos)</h3>
          <p id="pinSetupSubtitle" class="text-xs text-slate-500 dark:text-slate-400">Ingresa entre 4 y 6 dígitos y confirma</p>
        </div>

        <div id="pinSetupStepBadges" class="flex items-center justify-center gap-1.5 text-[10px] font-bold"></div>

        <div id="pinSetupKeypadBox" class="w-full flex flex-col items-center space-y-3">
          <div id="pinSetupDotsWrap" class="flex items-center justify-center gap-3 py-1">
            <span class="pin-setup-dot w-3.5 h-3.5 rounded-full border-2 border-slate-400 dark:border-slate-500 transition-all"></span>
            <span class="pin-setup-dot w-3.5 h-3.5 rounded-full border-2 border-slate-400 dark:border-slate-500 transition-all"></span>
            <span class="pin-setup-dot w-3.5 h-3.5 rounded-full border-2 border-slate-400 dark:border-slate-500 transition-all"></span>
            <span class="pin-setup-dot w-3.5 h-3.5 rounded-full border-2 border-slate-400 dark:border-slate-500 transition-all"></span>
            <span class="pin-setup-dot w-3 h-3 rounded-full border border-dashed border-slate-400/70 dark:border-slate-600 transition-all"></span>
            <span class="pin-setup-dot w-3 h-3 rounded-full border border-dashed border-slate-400/70 dark:border-slate-600 transition-all"></span>
          </div>

          <p id="pinSetupError" class="min-h-[18px] text-xs font-bold text-rose-600 dark:text-rose-400 px-2"></p>

          <div class="grid grid-cols-3 gap-2.5">
            ${[1, 2, 3, 4, 5, 6, 7, 8, 9]
              .map(
                (n) =>
                  `<button type="button" data-pin-setup-digit="${n}" class="cf-pin-key bg-slate-100 dark:bg-white/10 border border-slate-200/80 dark:border-white/15 text-slate-900 dark:text-white">${n}</button>`
              )
              .join('')}
            <button type="button" id="btnPinSetupClear"
              class="cf-pin-key text-xs font-bold bg-transparent text-slate-500 dark:text-slate-400">
              Limpiar
            </button>
            <button type="button" data-pin-setup-digit="0"
              class="cf-pin-key bg-slate-100 dark:bg-white/10 border border-slate-200/80 dark:border-white/15 text-slate-900 dark:text-white">0</button>
            <button type="button" id="btnPinSetupBackspace"
              class="cf-pin-key bg-slate-200/70 dark:bg-white/10 text-slate-700 dark:text-slate-200"
              title="Borrar dígito">
              <i data-lucide="delete" class="w-5 h-5"></i>
            </button>
          </div>

          <button type="button" id="btnPinSetupContinue" disabled
            class="w-full py-2.5 rounded-full bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 text-white font-bold text-xs shadow-sm transition">
            Continuar
          </button>

          <button type="button" id="btnPinUsePasswordFallback" class="hidden text-[11px] font-bold text-emerald-600 dark:text-emerald-400">
            ¿Olvidaste tu PIN actual? Usar contraseña
          </button>
        </div>

        <form id="pinSetupPasswordBox" class="hidden w-full space-y-3 text-left">
          <div class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Contraseña de tu cuenta</label>
            <input id="pinSetupPasswordInput" type="password" required placeholder="Ingresa tu contraseña"
              class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/15 text-sm outline-none dark:text-white" />
          </div>
          <p id="pinSetupPassError" class="hidden text-xs font-bold text-rose-600 dark:text-rose-400"></p>
          <button type="submit" id="btnPinSetupPassContinue" class="w-full py-2.5 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs">
            Continuar
          </button>
          <button type="button" id="btnPinBackToKeypad" class="w-full py-1.5 text-[11px] font-bold text-slate-500 dark:text-slate-400">
            Volver al teclado numérico
          </button>
        </form>
      </div>
    </div>

    <!-- 4. DEDICATED ADMIN EMPRESA INTERFACE (5-TAB LIQUID GLASS SHELL: Resumen, Equipo, Cartera, En Vivo, Buscar) -->
    <div id="adminEmpresaShell" class="hidden fixed inset-0 z-[45] bg-[#F4F6F9] dark:bg-black flex flex-col">
      <!-- Top Bar Empresa -->
      <header class="shrink-0 px-3.5 pt-[calc(env(safe-area-inset-top)+10px)] pb-2.5 bg-white/80 dark:bg-black/80 backdrop-blur-xl border-b border-slate-200/70 dark:border-white/10">
        <div class="max-w-4xl mx-auto flex items-center justify-between gap-2">
          <button type="button" id="btnAdmOpenSettings" aria-label="Configuración y cuenta"
            class="w-10 h-10 rounded-full bg-slate-100 dark:bg-white/10 border border-slate-200/80 dark:border-white/15 flex items-center justify-center text-slate-700 dark:text-slate-200 active:scale-95 transition shrink-0">
            <i data-lucide="sliders-horizontal" class="w-4 h-4"></i>
          </button>

          <div class="min-w-0 text-center flex-1">
            <div class="flex items-center justify-center gap-1.5">
              <span class="font-black text-base tracking-tight text-slate-900 dark:text-white">Presta<span class="text-[#a3e635]">fácil</span></span>
              <span class="px-2 py-0.5 rounded-full text-[9.5px] font-extrabold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">Empresa</span>
            </div>
            <p id="admHeaderCompanyName" class="text-[11px] font-semibold text-slate-500 dark:text-slate-400 truncate">Panel de Administración</p>
          </div>

          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" id="btnAdmRefreshAll" aria-label="Actualizar datos"
              class="w-10 h-10 rounded-full bg-slate-100 dark:bg-white/10 border border-slate-200/80 dark:border-white/15 flex items-center justify-center text-slate-700 dark:text-slate-200 active:scale-95 transition">
              <i data-lucide="refresh-cw" class="w-4 h-4"></i>
            </button>
            <button type="button" id="btnAdmToggleTheme" aria-label="Cambiar tema"
              class="w-10 h-10 rounded-full bg-slate-100 dark:bg-white/10 border border-slate-200/80 dark:border-white/15 flex items-center justify-center text-slate-700 dark:text-slate-200 active:scale-95 transition">
              <i id="admThemeIcon" data-lucide="moon" class="w-4 h-4"></i>
            </button>
          </div>
        </div>
      </header>

      <!-- Main Viewport for Admin Tabs -->
      <div id="admViewport" class="flex-1 overflow-y-auto overscroll-contain">
        <div class="max-w-4xl mx-auto px-3.5 pt-3.5 pb-28">
          <!-- TAB 1: RESUMEN EJECUTIVO (CUADROS INTERACTIVOS) -->
          <section id="admPanel-resumen" class="space-y-3.5">
            <div class="flex items-center justify-between gap-2">
              <div>
                <h2 class="text-lg font-black text-slate-900 dark:text-white">Resumen de Empresa</h2>
                <p id="admSummaryDateLabel" class="text-xs text-slate-500 dark:text-slate-400">Toca cualquier cuadro para ver el detalle</p>
              </div>
              <span id="admLiveStatusBadge" class="px-2.5 py-1 rounded-full text-[10.5px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20">
                Sincronizado
              </span>
            </div>

            <div id="admKpisGrid" class="grid grid-cols-2 sm:grid-cols-4 gap-2.5"></div>

            <!-- Interactive KPI Detail Drawer -->
            <div id="admKpiDetailBox" class="hidden bg-white dark:bg-[#121214] rounded-2xl p-4 border border-emerald-500/30 shadow-sm space-y-3"></div>

            <!-- Desglose medios de pago hoy -->
            <div id="admPaymentMixCard" class="bg-white dark:bg-[#121214] rounded-2xl p-3.5 border border-slate-200/80 dark:border-white/10 space-y-2.5"></div>

            <!-- Alertas rápidas -->
            <div id="admAlertsBox" class="hidden space-y-2"></div>

            <!-- Ranking / Avance del equipo -->
            <div class="bg-white dark:bg-[#121214] rounded-2xl p-4 border border-slate-200/80 dark:border-white/10 space-y-2.5">
              <div class="flex items-center justify-between">
                <h3 class="font-extrabold text-sm text-slate-900 dark:text-white flex items-center gap-1.5">
                  <i data-lucide="trophy" class="w-4 h-4 text-amber-500"></i> Rendimiento del Equipo Hoy
                </h3>
                <button type="button" data-adm-goto="equipo" class="text-[11px] font-bold text-emerald-600 dark:text-emerald-400">Ver equipo</button>
              </div>
              <div id="admTeamProgressList" class="space-y-2"></div>
            </div>
          </section>

          <!-- TAB 2: EQUIPO (COLABORADORES) -->
          <section id="admPanel-equipo" class="hidden space-y-3">
            <div class="flex items-center justify-between gap-2">
              <div>
                <h2 class="text-lg font-black text-slate-900 dark:text-white">Equipo de Cobradores</h2>
                <p id="admTeamSubtitle" class="text-xs text-slate-500 dark:text-slate-400">Gestiona accesos, PIN, rutas y auditoría</p>
              </div>
              <button type="button" id="btnToggleNewCollectorForm"
                class="min-h-[38px] px-4 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs flex items-center gap-1.5 shadow-sm shrink-0">
                <i data-lucide="user-plus" class="w-3.5 h-3.5"></i> Nuevo
              </button>
            </div>

            <form id="adminNewCollectorForm" class="hidden bg-white dark:bg-[#121214] p-4 rounded-2xl border border-emerald-500/30 space-y-3">
              <div class="flex items-center justify-between">
                <p class="font-extrabold text-sm text-slate-900 dark:text-white">Crear cuenta de Cobrador</p>
                <button type="button" id="btnCloseNewCollectorForm" class="text-xs font-bold text-slate-400">Cerrar</button>
              </div>
              <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div class="space-y-1">
                  <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Nombre completo</label>
                  <input id="newColFullName" type="text" required placeholder="Ej: Carlos Mendoza"
                    class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs outline-none dark:text-white" />
                </div>
                <div class="space-y-1">
                  <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Teléfono WhatsApp (opcional)</label>
                  <input id="newColPhone" type="tel" placeholder="Ej: 987654321"
                    class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs outline-none dark:text-white" />
                </div>
                <div class="space-y-1">
                  <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Usuario de acceso</label>
                  <input id="newColUsername" type="text" required placeholder="Ej: carlos_ruta1"
                    class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs outline-none dark:text-white" />
                </div>
                <div class="space-y-1">
                  <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Contraseña (mín. 6)</label>
                  <input id="newColPassword" type="password" required minlength="6" placeholder="••••••••"
                    class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs outline-none dark:text-white" />
                </div>
              </div>
              <button type="submit" id="btnCreateCollectorSubmit" class="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-2.5 rounded-full text-xs shadow-sm">
                Guardar Cobrador
              </button>
            </form>

            <div id="adminCollectorsList" class="space-y-2.5"></div>
          </section>

          <!-- TAB 3: CARTERA GLOBAL (COMPACTA CON FOTO + FILTRO OPTIMIZADO) -->
          <section id="admPanel-cartera" class="hidden space-y-2.5">
            <div class="flex items-center justify-between gap-2">
              <div>
                <h2 class="text-lg font-black text-slate-900 dark:text-white">Cartera de Clientes</h2>
                <p id="admCarteraCounter" class="text-xs text-slate-500 dark:text-slate-400">Cargando cartera...</p>
              </div>
              <button type="button" id="btnAdmNewClient"
                class="min-h-[38px] px-4 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs flex items-center gap-1.5 shadow-sm shrink-0">
                <i data-lucide="plus" class="w-3.5 h-3.5"></i> Cliente
              </button>
            </div>

            <!-- Search + Compact Collector Filter Dropdown -->
            <div class="grid grid-cols-1 sm:grid-cols-12 gap-2">
              <div class="relative sm:col-span-7">
                <i data-lucide="search" class="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"></i>
                <input id="admCarteraSearchInput" type="text" placeholder="Buscar por nombre, DNI o teléfono..."
                  class="w-full pl-10 pr-3.5 py-2.5 rounded-2xl bg-white dark:bg-[#121214] border border-slate-200/90 dark:border-white/10 text-xs outline-none focus:border-emerald-500 dark:text-white" />
              </div>
              <div class="sm:col-span-5">
                <select id="admCarteraCollectorSelect" aria-label="Filtrar por cobrador"
                  class="w-full px-3.5 py-2.5 rounded-2xl bg-white dark:bg-[#121214] border border-slate-200/90 dark:border-white/10 text-xs font-bold text-slate-800 dark:text-white outline-none focus:border-emerald-500">
                  <option value="todos">Cobrador: Todos</option>
                </select>
              </div>
            </div>

            <!-- Quick Collector Chips (horizontal) + Status Chips -->
            <div id="admCarteraCollectorChips" class="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5"></div>

            <div id="admCarteraStatusChips" class="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
              <button type="button" data-adm-cstatus="todos" class="adm-cstatus-chip px-3 py-1 rounded-full text-[11px] font-bold bg-emerald-600 text-white shrink-0">Todos</button>
              <button type="button" data-adm-cstatus="al_dia" class="adm-cstatus-chip px-3 py-1 rounded-full text-[11px] font-bold bg-white dark:bg-[#121214] border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 shrink-0">Al día</button>
              <button type="button" data-adm-cstatus="mora" class="adm-cstatus-chip px-3 py-1 rounded-full text-[11px] font-bold bg-white dark:bg-[#121214] border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 shrink-0">En mora</button>
              <button type="button" data-adm-cstatus="pagado" class="adm-cstatus-chip px-3 py-1 rounded-full text-[11px] font-bold bg-white dark:bg-[#121214] border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 shrink-0">Liquidados</button>
            </div>

            <div id="admCarteraList" class="space-y-2"></div>
          </section>

          <!-- TAB 4: EN VIVO (MAPA FIJO ARRIBA + AGRANDAR + RESULTADOS DINÁMICOS DEBAJO) -->
          <section id="admPanel-mapa" class="hidden flex flex-col gap-2.5" style="height: calc(100dvh - 154px - env(safe-area-inset-top) - env(safe-area-inset-bottom));">
            <!-- Fixed Top Map Card -->
            <div id="admLiveMapCardWrap" class="relative shrink-0 rounded-3xl overflow-hidden border border-slate-200/90 dark:border-white/15 shadow-sm bg-slate-200 dark:bg-slate-900" style="height: 44%; min-height: 235px;">
              <div id="adminLiveMapCanvas" class="w-full h-full"></div>

              <!-- Top Floating Controls over Map -->
              <div class="absolute top-2.5 left-2.5 right-2.5 z-10 flex items-center justify-between gap-1.5 pointer-events-none">
                <div class="flex items-center gap-1 bg-white/90 dark:bg-black/80 backdrop-blur-md p-1 rounded-full border border-slate-200/80 dark:border-white/15 pointer-events-auto shadow-sm">
                  <button type="button" data-adm-mapmode="live" class="adm-mapmode-btn px-2.5 py-1 rounded-full text-[10.5px] font-bold bg-emerald-600 text-white">En Vivo</button>
                  <button type="button" data-adm-mapmode="history" class="adm-mapmode-btn px-2.5 py-1 rounded-full text-[10.5px] font-bold text-slate-600 dark:text-slate-300">Recorrido</button>
                </div>

                <div class="flex items-center gap-1.5 pointer-events-auto">
                  <button type="button" id="btnAdmMapManualRefresh" title="Actualizar mapa"
                    class="w-9 h-9 rounded-full bg-white/90 dark:bg-black/80 backdrop-blur-md border border-slate-200/80 dark:border-white/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shadow-sm active:scale-95 transition">
                    <i data-lucide="refresh-cw" class="w-4 h-4"></i>
                  </button>
                  <button type="button" id="btnAdmToggleMapExpand" title="Agrandar mapa"
                    class="w-9 h-9 rounded-full bg-white/90 dark:bg-black/80 backdrop-blur-md border border-slate-200/80 dark:border-white/15 text-slate-800 dark:text-white flex items-center justify-center shadow-sm active:scale-95 transition">
                    <i id="admMapExpandIcon" data-lucide="maximize-2" class="w-4 h-4"></i>
                  </button>
                </div>
              </div>

              <!-- Bottom Status Pill over Map -->
              <div class="absolute bottom-2.5 left-2.5 right-2.5 z-10 flex items-center justify-between gap-2 pointer-events-none">
                <button type="button" id="btnAdmToggleLiveAuto"
                  class="pointer-events-auto px-2.5 py-1 rounded-full bg-white/90 dark:bg-black/80 backdrop-blur-md border border-slate-200/70 dark:border-white/15 text-[10.5px] font-bold text-slate-700 dark:text-slate-200 flex items-center gap-1.5 shadow-sm">
                  <span id="admLiveDotIndicator" class="cf-live-dot"></span>
                  <span id="admMapLastSyncPill">En Vivo (15s)</span>
                </button>
              </div>
            </div>

            <!-- Scrollable Area Below Fixed Map (Dynamic Search + Collector/Trail Results) -->
            <div id="admMapBelowArea" class="flex-1 min-h-0 flex flex-col gap-2">
              <!-- Live Search Bar (Collector style) -->
              <div id="admMapLiveControls" class="shrink-0 relative">
                <i data-lucide="search" class="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"></i>
                <input id="admMapSearchInput" type="text" placeholder="Buscar cobrador o zona en vivo..."
                  class="w-full pl-10 pr-3.5 py-2.5 rounded-2xl bg-white dark:bg-[#121214] border border-slate-200/90 dark:border-white/10 text-xs outline-none focus:border-emerald-500 dark:text-white" />
              </div>

              <!-- History Trail Form (shown only in Recorrido mode) -->
              <form id="admMapHistoryForm" class="hidden shrink-0 bg-white dark:bg-[#121214] p-3 rounded-2xl border border-slate-200/80 dark:border-white/10 space-y-2">
                <div class="grid grid-cols-2 gap-2">
                  <select id="admHistCollectorSelect" required
                    class="w-full px-2.5 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-semibold dark:text-white"></select>
                  <input id="admHistDateInput" type="date" required
                    class="w-full px-2.5 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-semibold dark:text-white" />
                </div>
                <div class="grid grid-cols-3 gap-2">
                  <input id="admHistFromTime" type="time" value="07:00" required
                    class="w-full px-2 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-semibold dark:text-white" />
                  <input id="admHistToTime" type="time" value="20:00" required
                    class="w-full px-2 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-semibold dark:text-white" />
                  <button type="submit" id="btnAdmLoadHistoryTrail"
                    class="py-1.5 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs flex items-center justify-center gap-1">
                    <i data-lucide="route" class="w-3.5 h-3.5"></i> Trazar
                  </button>
                </div>
                <div id="admHistSummaryBar" class="hidden rounded-xl bg-emerald-500/10 border border-emerald-500/20 px-2.5 py-1.5 text-[11px] font-bold text-emerald-700 dark:text-emerald-300 flex items-center justify-between gap-2"></div>
              </form>

              <!-- Dynamic Results List (scrolls independently while map stays fixed!) -->
              <div id="admMapResultsList" class="flex-1 overflow-y-auto space-y-2 pr-0.5 pb-4"></div>
            </div>
          </section>

          <!-- TAB 5: BUSCADOR UNIVERSAL (REEMPLAZA GESTIÓN) -->
          <section id="admPanel-buscar" class="hidden space-y-3">
            <div>
              <h2 class="text-lg font-black text-slate-900 dark:text-white">Buscador Universal</h2>
              <p class="text-xs text-slate-500 dark:text-slate-400">Clientes, préstamos, cobradores y pagos en tiempo real</p>
            </div>

            <div class="relative flex items-center gap-2">
              <div class="relative flex-1">
                <i data-lucide="search" class="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"></i>
                <input id="admUniversalSearchInput" type="text" placeholder="Nombre, DNI, @usuario, monto o método..."
                  class="w-full pl-10 pr-10 py-3 rounded-2xl bg-white dark:bg-[#121214] border border-slate-200/90 dark:border-white/10 text-xs outline-none focus:border-emerald-500 dark:text-white" />
                <button type="button" id="btnAdmSearchClear" class="hidden absolute right-2.5 top-1/2 -translate-y-1/2 w-7 h-7 rounded-full bg-slate-100 dark:bg-white/10 text-slate-500 flex items-center justify-center">
                  <i data-lucide="x" class="w-3.5 h-3.5"></i>
                </button>
              </div>
              <button type="button" id="btnAdmVoiceSearch" aria-label="Buscar por voz"
                class="w-11 h-11 rounded-2xl bg-white dark:bg-[#121214] border border-slate-200/90 dark:border-white/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0 active:scale-95 transition">
                <i data-lucide="mic" class="w-4 h-4"></i>
              </button>
            </div>

            <div class="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
              <button type="button" data-adm-sfilter="todo" class="adm-sfilter-chip px-3 py-1.5 rounded-full text-[11px] font-bold bg-emerald-600 text-white shrink-0">Todo</button>
              <button type="button" data-adm-sfilter="clientes" class="adm-sfilter-chip px-3 py-1.5 rounded-full text-[11px] font-bold bg-white dark:bg-[#121214] border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 shrink-0">Clientes</button>
              <button type="button" data-adm-sfilter="prestamos" class="adm-sfilter-chip px-3 py-1.5 rounded-full text-[11px] font-bold bg-white dark:bg-[#121214] border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 shrink-0">Préstamos</button>
              <button type="button" data-adm-sfilter="cobradores" class="adm-sfilter-chip px-3 py-1.5 rounded-full text-[11px] font-bold bg-white dark:bg-[#121214] border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 shrink-0">Cobradores</button>
              <button type="button" data-adm-sfilter="pagos" class="adm-sfilter-chip px-3 py-1.5 rounded-full text-[11px] font-bold bg-white dark:bg-[#121214] border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 shrink-0">Pagos</button>
            </div>

            <div id="admUniversalSearchResults" class="space-y-2.5"></div>
          </section>
        </div>
      </div>

      <!-- Floating Liquid Glass 5-Slot Dock for Admin Empresa -->
      <div class="fixed left-0 right-0 bottom-[max(12px,env(safe-area-inset-bottom))] z-20 px-3 pointer-events-none">
        <nav class="adm-dock-nav max-w-md mx-auto rounded-full p-1.5 grid grid-cols-5 gap-1 pointer-events-auto">
          <button type="button" data-adm-tab="resumen" class="adm-nav-btn adm-active flex flex-col items-center justify-center py-1.5 rounded-full text-[10px] font-bold gap-0.5 text-slate-500 dark:text-slate-400">
            <i data-lucide="layout-dashboard" class="w-[18px] h-[18px]"></i>
            <span>Resumen</span>
          </button>
          <button type="button" data-adm-tab="equipo" class="adm-nav-btn flex flex-col items-center justify-center py-1.5 rounded-full text-[10px] font-bold gap-0.5 text-slate-500 dark:text-slate-400">
            <i data-lucide="users" class="w-[18px] h-[18px]"></i>
            <span>Equipo</span>
          </button>
          <button type="button" data-adm-tab="cartera" class="adm-nav-btn flex flex-col items-center justify-center py-1.5 rounded-full text-[10px] font-bold gap-0.5 text-slate-500 dark:text-slate-400">
            <i data-lucide="wallet" class="w-[18px] h-[18px]"></i>
            <span>Cartera</span>
          </button>
          <button type="button" data-adm-tab="mapa" class="adm-nav-btn flex flex-col items-center justify-center py-1.5 rounded-full text-[10px] font-bold gap-0.5 text-slate-500 dark:text-slate-400">
            <i data-lucide="radar" class="w-[18px] h-[18px]"></i>
            <span>En Vivo</span>
          </button>
          <button type="button" data-adm-tab="buscar" class="adm-nav-btn flex flex-col items-center justify-center py-1.5 rounded-full text-[10px] font-bold gap-0.5 text-slate-500 dark:text-slate-400">
            <i data-lucide="search" class="w-[18px] h-[18px]"></i>
            <span>Buscar</span>
          </button>
        </nav>
      </div>
    </div>

    <!-- 5. MODAL FICHA DE COBRADOR (JERARQUÍA VISUAL + AUDITAR INTEGRADO) -->
    <div id="modalAdminCollectorDetail" onclick="if(event.target===this){ this.classList.add('hidden'); window.unlockBodyIfNoModals?.(); }" class="hidden fixed inset-0 z-[85] bg-slate-900/65 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div class="bg-white dark:bg-[#121214] w-full max-w-xl rounded-t-3xl sm:rounded-3xl max-h-[90vh] flex flex-col shadow-2xl border border-slate-200 dark:border-white/15 overflow-hidden">
        <div class="shrink-0 p-4 border-b border-slate-100 dark:border-white/10 flex items-center justify-between gap-2">
          <div class="min-w-0">
            <h3 id="colDetName" class="font-extrabold text-base text-slate-900 dark:text-white truncate">Ficha de Cobrador</h3>
            <p id="colDetMeta" class="text-[11px] text-slate-500 dark:text-slate-400 truncate">@usuario</p>
          </div>
          <button type="button" onclick="document.getElementById('modalAdminCollectorDetail').classList.add('hidden'); window.unlockBodyIfNoModals?.();" class="modal-close-btn"><i data-lucide="x" class="w-4 h-4"></i></button>
        </div>
        <div id="colDetBody" class="flex-1 overflow-y-auto p-4 space-y-3.5 text-xs"></div>
      </div>
    </div>

    <!-- 6. SUPERADMIN OVERLAY (EMPRESAS + CIUDAD + ADMINS + SUPERADMINS) -->
    <div id="superadminOverlay" class="hidden fixed inset-0 z-[80] bg-[#F4F6F9] dark:bg-black overflow-y-auto">
      <div class="max-w-3xl mx-auto px-4 pt-[calc(env(safe-area-inset-top)+14px)] pb-14 space-y-4">
        <div class="bg-white dark:bg-[#121214] p-4 rounded-3xl border border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2.5 shadow-sm">
          <div class="flex items-center gap-2.5 min-w-0">
            <img src="./icon-192.png" alt="Prestafácil" class="w-10 h-10 rounded-2xl shadow-sm shrink-0" />
            <div class="min-w-0">
              <div class="flex items-center gap-1.5 flex-wrap">
                <h1 class="font-black text-base text-slate-900 dark:text-white leading-tight">Presta<span class="text-[#a3e635]">fácil</span></h1>
                <span class="px-2 py-0.5 rounded-full text-[9.5px] font-extrabold bg-indigo-500/15 text-indigo-600 dark:text-indigo-300">Superadmin</span>
              </div>
              <p id="supUserMeta" class="text-[11px] text-slate-500 dark:text-slate-400 truncate">@superadmin · Control Global</p>
            </div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" id="btnSupPin" class="px-3.5 py-2 rounded-full text-xs font-bold bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-white active:scale-95 transition flex items-center gap-1">
              <i data-lucide="key-round" class="w-3.5 h-3.5 text-emerald-500"></i> PIN
            </button>
            <button type="button" id="btnSupLogout" class="px-3.5 py-2 rounded-full text-xs font-bold bg-rose-500/15 text-rose-600 dark:text-rose-300 active:scale-95 transition">
              Salir
            </button>
          </div>
        </div>

        <div id="supHealthGrid" class="grid grid-cols-2 sm:grid-cols-4 gap-2.5"></div>

        <div class="flex items-center gap-2 overflow-x-auto no-scrollbar">
          <button type="button" data-sup-tab="empresas" class="sup-tab-btn px-4 py-2 rounded-full text-xs font-bold bg-emerald-600 text-white shrink-0">Empresas</button>
          <button type="button" data-sup-tab="admins" class="sup-tab-btn px-4 py-2 rounded-full text-xs font-bold bg-white dark:bg-[#121214] border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 shrink-0">Administradores</button>
          <button type="button" data-sup-tab="superadmins" class="sup-tab-btn px-4 py-2 rounded-full text-xs font-bold bg-white dark:bg-[#121214] border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 shrink-0">Superadmins</button>
        </div>

        <!-- SUPERADMIN TAB: EMPRESAS -->
        <div id="supPanel-empresas" class="space-y-4">
          <form id="supNewCompanyForm" class="bg-white dark:bg-[#121214] p-4 rounded-3xl border border-slate-200/80 dark:border-white/10 space-y-3">
            <h3 class="font-extrabold text-sm text-slate-900 dark:text-white">Nueva Empresa + Administrador</h3>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Nombre de la empresa</label>
                <input id="supCmpName" type="text" required placeholder="Ej: CrediVictoria SAC"
                  class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs outline-none dark:text-white" />
              </div>
              <div class="space-y-1">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300 flex items-center justify-between">
                  <span>Ciudad de la empresa</span>
                  <span class="text-[10px] font-normal text-slate-400">Mapa offline inicial</span>
                </label>
                <select id="supCmpCity" required
                  class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold outline-none dark:text-white">
                  ${cityOptionsHtml('Lima')}
                </select>
              </div>
              <div class="space-y-1">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Nombre completo del Administrador</label>
                <input id="supAdmName" type="text" required placeholder="Ej: Ana Torres"
                  class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs outline-none dark:text-white" />
              </div>
              <div class="space-y-1">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Teléfono WhatsApp del Admin</label>
                <input id="supAdmPhone" type="tel" placeholder="Ej: 987654321"
                  class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs outline-none dark:text-white" />
              </div>
              <div class="space-y-1">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Usuario del Administrador</label>
                <input id="supAdmUser" type="text" required placeholder="Ej: admin_victoria"
                  class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs outline-none dark:text-white" />
              </div>
              <div class="space-y-1">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Contraseña inicial (mín. 6)</label>
                <input id="supAdmPass" type="password" required minlength="6" placeholder="••••••••"
                  class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs outline-none dark:text-white" />
              </div>
              <div class="space-y-1">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300 flex items-center justify-between">
                  <span>Límite de cobradores</span>
                  <span class="text-[10px] font-normal text-slate-400">Cuentas activas</span>
                </label>
                <input id="supMaxCol" type="number" min="1" max="500" value="10" required
                  class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold outline-none dark:text-white" />
              </div>
              <div class="space-y-1">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300 flex items-center justify-between">
                  <span>Almacenamiento en nube (MB)</span>
                  <span class="text-[10px] font-normal text-slate-400">Fotos y videos R2</span>
                </label>
                <input id="supMaxMb" type="number" min="50" max="100000" value="500" required
                  class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold outline-none dark:text-white" />
              </div>
            </div>
            <button type="submit" id="btnSupCreateCompany" class="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-3 rounded-full text-xs shadow-sm">
              Crear Empresa y Administrador
            </button>
          </form>

          <div id="supCompaniesList" class="space-y-2.5"></div>
        </div>

        <!-- SUPERADMIN TAB: ADMINISTRADORES -->
        <div id="supPanel-admins" class="hidden space-y-4">
          <form id="supNewAdminForm" class="bg-white dark:bg-[#121214] p-4 rounded-3xl border border-slate-200/80 dark:border-white/10 space-y-3">
            <h3 class="font-extrabold text-sm text-slate-900 dark:text-white">Agregar Administrador a Empresa</h3>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div class="space-y-1">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Empresa</label>
                <select id="supNewAdmCompany" required
                  class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white"></select>
              </div>
              <div class="space-y-1">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Nombre completo</label>
                <input id="supNewAdmFullName" type="text" required placeholder="Ej: Luis Ramírez"
                  class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs outline-none dark:text-white" />
              </div>
              <div class="space-y-1">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Teléfono WhatsApp</label>
                <input id="supNewAdmPhone" type="tel" placeholder="Ej: 987654321"
                  class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs outline-none dark:text-white" />
              </div>
              <div class="space-y-1">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Usuario</label>
                <input id="supNewAdmUsername" type="text" required placeholder="Ej: luis_admin"
                  class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs outline-none dark:text-white" />
              </div>
              <div class="space-y-1 sm:col-span-2">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Contraseña (mín. 6)</label>
                <input id="supNewAdmPassword" type="password" required minlength="6" placeholder="••••••••"
                  class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs outline-none dark:text-white" />
              </div>
            </div>
            <button type="submit" id="btnSupCreateAdmin" class="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-2.5 rounded-full text-xs">
              Crear Administrador
            </button>
          </form>

          <div class="flex items-center justify-between gap-2">
            <p class="text-xs font-bold text-slate-600 dark:text-slate-300">Administradores registrados</p>
            <select id="supFilterAdminCompany"
              class="px-3 py-1.5 rounded-full bg-white dark:bg-[#121214] border border-slate-200 dark:border-white/10 text-[11px] font-bold dark:text-white">
              <option value="todos">Todas las empresas</option>
            </select>
          </div>
          <div id="supAdminsList" class="space-y-2.5"></div>
        </div>

        <!-- SUPERADMIN TAB: SUPERADMINS -->
        <div id="supPanel-superadmins" class="hidden space-y-4">
          <form id="supNewSuperadminForm" class="bg-white dark:bg-[#121214] p-4 rounded-3xl border border-slate-200/80 dark:border-white/10 space-y-3">
            <div>
              <h3 class="font-extrabold text-sm text-slate-900 dark:text-white">Agregar otro Superadmin</h3>
              <p class="text-[11px] text-slate-500 dark:text-slate-400">Solo un Superadmin conectado puede crear o editar cuentas globales.</p>
            </div>
            <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div class="space-y-1">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Nombre completo</label>
                <input id="supNewSupFullName" type="text" required placeholder="Ej: Socio Principal"
                  class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs outline-none dark:text-white" />
              </div>
              <div class="space-y-1">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Usuario</label>
                <input id="supNewSupUsername" type="text" required placeholder="Ej: super_socio"
                  class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs outline-none dark:text-white" />
              </div>
              <div class="space-y-1">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Contraseña (mín. 8)</label>
                <input id="supNewSupPassword" type="password" required minlength="8" placeholder="••••••••"
                  class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs outline-none dark:text-white" />
              </div>
            </div>
            <button type="submit" id="btnSupCreateSuperadmin" class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2.5 rounded-full text-xs">
              Crear Superadmin
            </button>
          </form>
          <div id="supSuperadminsList" class="space-y-2.5"></div>
        </div>
      </div>
    </div>

    <!-- 7. UNIVERSAL EDIT / CREDENTIAL MANAGER / IMPORT SHEET -->
    <div id="cfEditSheet" class="hidden fixed inset-0 z-[105] bg-slate-900/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div class="bg-white dark:bg-[#121214] w-full max-w-md rounded-t-3xl sm:rounded-3xl max-h-[88vh] flex flex-col shadow-2xl border border-slate-200 dark:border-white/15 overflow-hidden">
        <div class="shrink-0 p-4 border-b border-slate-100 dark:border-white/10 flex items-center justify-between gap-2">
          <h3 id="cfEditSheetHeading" class="font-extrabold text-base text-slate-900 dark:text-white">Editar</h3>
          <button type="button" id="btnCloseCfEditSheet" class="w-9 h-9 rounded-full bg-slate-100 dark:bg-white/10 text-slate-600 dark:text-slate-200 flex items-center justify-center">
            <i data-lucide="x" class="w-4 h-4"></i>
          </button>
        </div>
        <div id="cfEditSheetBody" class="flex-1 overflow-y-auto p-4 text-xs"></div>
      </div>
    </div>
  `;
  document.body.appendChild(wrap);
}

/* ==================== AUTH & SESSION LIFECYCLE ==================== */

export function showAuthOverlay(errorMsg = '') {
  stopCollectorGpsHeartbeat();
  stopAdminLivePolling();
  exitAdminEmpresaMode();
  document.getElementById('pinLockOverlay')?.classList.add('hidden');
  document.getElementById('pinSetupOverlay')?.classList.add('hidden');
  document.getElementById('superadminOverlay')?.classList.add('hidden');
  document.getElementById('modalAdminCollectorDetail')?.classList.add('hidden');
  document.getElementById('cfEditSheet')?.classList.add('hidden');
  unlockBodySafe();
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.classList.remove('hidden');
  const errEl = document.getElementById('cfLoginError');
  if (errEl) {
    errEl.textContent = errorMsg || '';
    errEl.classList.toggle('hidden', !errorMsg);
  }
  syncLoginLockCountdownUI();
}

export function hideAuthOverlay() {
  document.getElementById('authOverlay')?.classList.add('hidden');
}

export async function refreshSecuritySettingsUI() {
  const user = getStoredUser();
  if (!user) return;
  const av = document.getElementById('secUserAvatar');
  if (av) av.textContent = getInitials(user.fullName || user.username);
  const fn = document.getElementById('secUserFullName');
  if (fn) fn.textContent = user.fullName || user.username;
  const rm = document.getElementById('secUserRoleMeta');
  const roleLabel = user.role === 'superadmin' ? 'Superadmin' : user.role === 'admin' ? 'Administrador' : 'Cobrador';
  if (rm) rm.textContent = `@${user.username} · ${roleLabel} · ${user.companyName || 'Plataforma'}`;

  const badge = document.getElementById('secUserPinBadge');
  if (badge) badge.innerHTML = pinBadgeHtml(user.pinStatus || (user.hasPin ? 'active' : 'none'));

  const btnCfg = document.getElementById('btnConfigPin');
  const btnDis = document.getElementById('btnDisablePin');
  if (btnCfg) btnCfg.textContent = user.hasPin ? 'Cambiar' : 'Crear PIN';
  if (btnDis) btnDis.classList.toggle('hidden', !user.hasPin);

  const timeoutSel = document.getElementById('secLockTimeoutSelect');
  if (timeoutSel) timeoutSel.value = String(getLockTimeoutMinutes());

  const isAdmin = user.role === 'admin';
  document.getElementById('secAdminToolsRow')?.classList.toggle('hidden', !isAdmin);
  document.getElementById('adminHeaderHubBtn')?.classList.toggle('hidden', !isAdmin);
  document.getElementById('adminRefreshMapBtn')?.classList.toggle('hidden', !isAdmin);
  document.getElementById('adminFloatingRefreshMapBtn')?.classList.toggle('hidden', !isAdmin);
  document.getElementById('settingsBackupRow')?.classList.toggle('hidden', user.role === 'collector');

  // Offline Maps Settings card
  const smartToggle = document.getElementById('toggleSmartMapDownload');
  if (smartToggle) smartToggle.checked = storage.getSmartMapDownloadEnabled();
  const cityLbl = document.getElementById('settingsCompanyCityLabel');
  if (cityLbl) cityLbl.textContent = user.companyCity || 'Lima';
  const stats = await storage.getOfflineMapStats();
  const statsEl = document.getElementById('settingsOfflineMapStats');
  if (statsEl) {
    statsEl.textContent = stats.tiles > 0 ? `${stats.tiles} cuadrantes guardados (~${stats.approxMb} MB)` : 'Sin mapas descargados aún';
  }

  const bioSupported = await isBiometrySupported();
  const bioRow = document.getElementById('secBiometryRow');
  const bioBtn = document.getElementById('btnToggleBiometry');
  if (bioRow) bioRow.classList.toggle('hidden', !bioSupported);
  if (bioBtn) {
    bioBtn.textContent = hasBiometryEnabledForUser(user.id) ? 'Desactivar' : 'Activar';
  }
}

export async function confirmLogoutFlow() {
  const pendingCount = hostHooks?.getOfflineQueueCount ? hostHooks.getOfflineQueueCount() : 0;
  const msg =
    pendingCount > 0
      ? `⚠️ Tienes ${pendingCount} operación(es) offline pendiente(s) por subir a la nube. Si cierras sesión ahora se limpiarán los datos locales del dispositivo. ¿Deseas cerrar sesión de todas formas?`
      : '¿Deseas cerrar sesión en este dispositivo? Se limpiarán tus credenciales y datos locales.';

  const doLogout = async () => {
    stopCollectorGpsHeartbeat();
    stopAdminLivePolling();
    try {
      await cfRequest('/api/auth/logout', { method: 'POST', skipAuthRedirect: true, timeoutMs: 4000 });
    } catch {}
    clearLocalSessionStorage();
    if (hostHooks?.wipeLocalDataOnLogout) {
      await hostHooks.wipeLocalDataOnLogout();
    }
    clearAdminCollectorMarkers();
    showAuthOverlay('');
    toast('Sesión cerrada de forma segura.', 'info');
  };

  if (typeof window.askConfirmAction === 'function') {
    window.askConfirmAction(msg, doLogout, pendingCount > 0 ? 3 : 0);
  } else {
    await doLogout();
  }
}

/* ==================== PIN LOCK SCREEN (4 TO 6 DIGITS) ==================== */

function renderPinDots() {
  const dots = document.querySelectorAll('#pinDotsWrap .pin-dot');
  dots.forEach((d, idx) => {
    if (idx < pinBuffer.length) {
      d.classList.add('bg-emerald-500', 'border-emerald-500', 'scale-110');
    } else {
      d.classList.remove('bg-emerald-500', 'border-emerald-500', 'scale-110');
    }
  });
  const btn = document.getElementById('btnPinUnlockSubmit');
  if (btn) btn.disabled = pinSubmitting || pinBuffer.length < 4 || pinBuffer.length > 6;
}

export async function lockAppNow(force = false) {
  const user = getStoredUser();
  if (!user || !getToken()) return;
  if (!user.hasPin && !force) {
    toast('Primero crea un PIN (4 a 6 dígitos).', 'info');
    return;
  }
  setAppLockedFlag(true);
  pinBuffer = '';
  renderPinDots();
  const lbl = document.getElementById('pinLockUserLabel');
  if (lbl) lbl.textContent = `${user.fullName || user.username} · Ingresa tu PIN (4–6 dígitos)`;
  const errEl = document.getElementById('pinLockError');
  if (errEl) errEl.textContent = '';

  const bioBtn = document.getElementById('btnPinBioUnlock');
  const bioReady = (await isBiometrySupported()) && hasBiometryEnabledForUser(user.id);
  if (bioBtn) {
    bioBtn.classList.toggle('opacity-0', !bioReady);
    bioBtn.classList.toggle('pointer-events-none', !bioReady);
  }
  document.getElementById('pinLockOverlay')?.classList.remove('hidden');
  icons();
}

function unlockAppUI() {
  setAppLockedFlag(false);
  pinBuffer = '';
  renderPinDots();
  document.getElementById('pinLockOverlay')?.classList.add('hidden');
  resetInactivityTimer();
}

async function submitPinBuffer() {
  if (pinSubmitting || pinBuffer.length < 4 || pinBuffer.length > 6) return;
  pinSubmitting = true;
  renderPinDots();
  const errEl = document.getElementById('pinLockError');
  if (errEl) errEl.textContent = 'Verificando...';
  try {
    await cfRequest('/api/auth/pin/verify', { method: 'POST', body: { pin: pinBuffer } });
    unlockAppUI();
    toast('Sesión desbloqueada.');
  } catch (err) {
    if (navigator.vibrate) navigator.vibrate([40, 40, 40]);
    pinBuffer = '';
    if (err.status === 401 && !err.data?.attemptsRemaining && err.data?.attemptsRemaining !== 0) {
      clearLocalSessionStorage();
      if (hostHooks?.wipeLocalDataOnLogout) await hostHooks.wipeLocalDataOnLogout();
      showAuthOverlay('Tu sesión fue revocada. Inicia sesión nuevamente.');
      return;
    }
    if (errEl) errEl.textContent = err.message || 'PIN incorrecto';
  } finally {
    pinSubmitting = false;
    renderPinDots();
  }
}

function resetInactivityTimer() {
  if (inactivityTimer) clearTimeout(inactivityTimer);
  const mins = getLockTimeoutMinutes();
  const user = getStoredUser();
  if (!mins || !user || !user.hasPin || !getToken() || isAppLockedFlag()) return;
  inactivityTimer = setTimeout(() => {
    if (getToken() && getStoredUser()?.hasPin) {
      lockAppNow(false);
    }
  }, mins * 60 * 1000);
}

function setupInactivityTracking() {
  ['pointerdown', 'keydown', 'touchstart'].forEach((evt) => {
    window.addEventListener(evt, resetInactivityTimer, { passive: true });
  });
}

/* ==================== INTERACTIVE 4-TO-6 DIGIT PIN SETUP KEYPAD ==================== */

function renderPinSetupUI(errorMsg = '') {
  const user = getStoredUser();
  const heading = document.getElementById('pinSetupHeading');
  const subtitle = document.getElementById('pinSetupSubtitle');
  const badges = document.getElementById('pinSetupStepBadges');
  const keypadBox = document.getElementById('pinSetupKeypadBox');
  const passBox = document.getElementById('pinSetupPasswordBox');
  const fallbackBtn = document.getElementById('btnPinUsePasswordFallback');
  const contBtn = document.getElementById('btnPinSetupContinue');
  const errEl = document.getElementById('pinSetupError');

  if (pinSetupState.mode === 'disable') {
    heading.textContent = 'Desactivar PIN';
    subtitle.textContent = pinSetupState.usePasswordFallback
      ? 'Confirma con la contraseña de tu cuenta'
      : 'Ingresa tu PIN actual (4–6 dígitos) y confirma';
    badges.innerHTML = `<span class="px-2.5 py-0.5 rounded-full bg-rose-500/15 text-rose-600 dark:text-rose-300">Confirmar baja de PIN</span>`;
    if (contBtn) contBtn.textContent = 'Desactivar PIN';
  } else if (pinSetupState.step === 'current') {
    heading.textContent = 'Cambiar PIN';
    subtitle.textContent = pinSetupState.usePasswordFallback
      ? 'Confirma tu contraseña actual'
      : 'Primero ingresa tu PIN actual';
    badges.innerHTML = `<span class="px-2.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">Paso 1 de 3 · Actual</span>`;
    if (contBtn) contBtn.textContent = 'Continuar';
  } else if (pinSetupState.step === 'new') {
    heading.textContent = user?.hasPin ? 'Nuevo PIN (4 a 6 dígitos)' : 'Crear PIN (4 a 6 dígitos)';
    subtitle.textContent = 'Elige entre 4 y 6 números y pulsa Continuar';
    badges.innerHTML = `<span class="px-2.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">${user?.hasPin ? 'Paso 2 de 3' : 'Paso 1 de 2'} · Nuevo PIN</span>`;
    if (contBtn) contBtn.textContent = 'Continuar';
  } else {
    heading.textContent = 'Confirmar PIN';
    subtitle.textContent = `Vuelve a ingresar los mismos ${pinSetupState.firstPin.length} dígitos`;
    badges.innerHTML = `<span class="px-2.5 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">${user?.hasPin ? 'Paso 3 de 3' : 'Paso 2 de 2'} · Confirmar</span>`;
    if (contBtn) contBtn.textContent = 'Guardar PIN';
  }

  keypadBox.classList.toggle('hidden', pinSetupState.usePasswordFallback);
  passBox.classList.toggle('hidden', !pinSetupState.usePasswordFallback);
  fallbackBtn.classList.toggle('hidden', pinSetupState.step !== 'current');

  const dots = document.querySelectorAll('#pinSetupDotsWrap .pin-setup-dot');
  dots.forEach((d, idx) => {
    if (idx < pinSetupState.buffer.length) {
      d.classList.add('bg-emerald-500', 'border-emerald-500', 'scale-110');
    } else {
      d.classList.remove('bg-emerald-500', 'border-emerald-500', 'scale-110');
    }
  });

  if (contBtn) {
    contBtn.disabled = pinSetupState.submitting || pinSetupState.buffer.length < 4 || pinSetupState.buffer.length > 6;
  }
  if (errEl) errEl.textContent = errorMsg || '';
}

function openPinSetupModal(mode = 'set') {
  const user = getStoredUser();
  const overlay = document.getElementById('pinSetupOverlay');
  if (!overlay || !user) return;
  pinSetupState = {
    mode,
    step: user.hasPin ? 'current' : 'new',
    usePasswordFallback: false,
    currentSecret: '',
    firstPin: '',
    buffer: '',
    submitting: false,
  };
  document.getElementById('pinSetupPasswordInput').value = '';
  document.getElementById('pinSetupPassError')?.classList.add('hidden');
  renderPinSetupUI('');
  overlay.classList.remove('hidden');
  icons();
}

function closePinSetupOverlay() {
  document.getElementById('pinSetupOverlay')?.classList.add('hidden');
  unlockBodySafe();
}

async function handlePinSetupStepAdvance() {
  if (pinSetupState.submitting || pinSetupState.buffer.length < 4 || pinSetupState.buffer.length > 6) return;
  const code = pinSetupState.buffer;

  if (pinSetupState.mode === 'disable') {
    pinSetupState.submitting = true;
    renderPinSetupUI('Desactivando PIN...');
    try {
      await cfRequest('/api/auth/pin/disable', { method: 'POST', body: { currentPin: code } });
      const me = await cfRequest('/api/auth/me');
      setSession(getToken(), me.user);
      closePinSetupOverlay();
      refreshSecuritySettingsUI();
      toast('PIN desactivado.');
    } catch (err) {
      if (navigator.vibrate) navigator.vibrate([40, 40, 40]);
      pinSetupState.buffer = '';
      renderPinSetupUI(err.message || 'PIN actual incorrecto.');
    } finally {
      pinSetupState.submitting = false;
      renderPinSetupUI(document.getElementById('pinSetupError')?.textContent || '');
    }
    return;
  }

  if (pinSetupState.step === 'current') {
    pinSetupState.currentSecret = code;
    pinSetupState.buffer = '';
    pinSetupState.step = 'new';
    renderPinSetupUI('');
    return;
  }

  if (pinSetupState.step === 'new') {
    pinSetupState.firstPin = code;
    pinSetupState.buffer = '';
    pinSetupState.step = 'confirm';
    renderPinSetupUI('');
    return;
  }

  if (pinSetupState.step === 'confirm') {
    if (code !== pinSetupState.firstPin) {
      if (navigator.vibrate) navigator.vibrate([40, 40, 40]);
      pinSetupState.firstPin = '';
      pinSetupState.buffer = '';
      pinSetupState.step = 'new';
      renderPinSetupUI('Los PIN no coincidieron. Intenta nuevamente.');
      return;
    }

    pinSetupState.submitting = true;
    renderPinSetupUI('Guardando PIN...');
    try {
      const body = { pin: code };
      if (getStoredUser()?.hasPin) {
        if (/^\d{4,6}$/.test(pinSetupState.currentSecret)) body.currentPin = pinSetupState.currentSecret;
        else body.password = pinSetupState.currentSecret;
      }
      await cfRequest('/api/auth/pin/set', { method: 'POST', body });
      const me = await cfRequest('/api/auth/me');
      setSession(getToken(), me.user);
      closePinSetupOverlay();
      refreshSecuritySettingsUI();
      resetInactivityTimer();
      toast(`PIN de ${code.length} dígitos guardado correctamente.`);
    } catch (err) {
      if (navigator.vibrate) navigator.vibrate([40, 40, 40]);
      pinSetupState.buffer = '';
      if (getStoredUser()?.hasPin) {
        pinSetupState.step = 'current';
        pinSetupState.currentSecret = '';
        pinSetupState.firstPin = '';
      } else {
        pinSetupState.step = 'new';
        pinSetupState.firstPin = '';
      }
      renderPinSetupUI(err.message || 'No se pudo guardar el PIN.');
    } finally {
      pinSetupState.submitting = false;
    }
  }
}

/* ==================== DEDICATED ADMIN EMPRESA MODE ==================== */

export async function enterAdminEmpresaMode() {
  const user = getStoredUser();
  if (!user || user.role !== 'admin') return;
  document.body.classList.add('role-admin-mode');
  const shell = document.getElementById('adminEmpresaShell');
  if (shell) shell.classList.remove('hidden');
  const titleEl = document.getElementById('admHeaderCompanyName');
  if (titleEl) titleEl.textContent = `${user.companyName || 'Mi Empresa'} · ${user.companyCity || 'Lima'}`;
  syncAdminThemeIcon();

  // Immediately render from local cache if offline or while refreshing
  if (loadAdminLocalCache()) {
    renderAdminOverviewFromCache();
    renderAdminCollectorsFromCache();
    renderAdminCarteraList();
  }

  switchAdminEmpresaTab(adminActiveTab || 'resumen', false);
  if (navigator.onLine) {
    await refreshAdminEmpresaViews();
  }
  icons();
}

export function exitAdminEmpresaMode() {
  stopAdminLivePolling();
  adminMapExpanded = false;
  document.getElementById('admPanel-mapa')?.classList.remove('adm-map-fullscreen');
  document.body.classList.remove('role-admin-mode');
  document.getElementById('adminEmpresaShell')?.classList.add('hidden');
}

function syncAdminThemeIcon() {
  const isDark = document.documentElement.classList.contains('dark');
  const ico = document.getElementById('admThemeIcon');
  if (ico) ico.setAttribute('data-lucide', isDark ? 'sun' : 'moon');
  if (adminMapInstance && adminMapCurrentTheme !== isDark) {
    applyAdminMapThemeStyle();
  }
  icons();
}

export async function refreshAdminEmpresaViews() {
  const user = getStoredUser();
  if (!user || user.role !== 'admin') return;
  if (navigator.onLine) {
    await Promise.all([loadAdminOverviewData(), loadAdminCollectorsList()]);
  }
  renderAdminCarteraList();
  if (adminActiveTab === 'mapa' && adminMapMode === 'live' && navigator.onLine) {
    await refreshAdminLiveMap(false);
  }
  if (adminActiveTab === 'buscar') {
    renderAdminUniversalSearch();
  }
  icons();
}

function switchAdminEmpresaTab(tabName, animate = true) {
  const prevTab = adminActiveTab;
  if (prevTab === tabName && animate) {
    document.getElementById('admViewport')?.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  if (adminTabCrossfadeTimer) {
    clearTimeout(adminTabCrossfadeTimer);
    adminTabCrossfadeTimer = null;
  }

  adminActiveTab = tabName;
  document.querySelectorAll('.adm-nav-btn').forEach((b) => {
    b.classList.toggle('adm-active', b.dataset.admTab === tabName);
  });

  if (tabName !== 'mapa') {
    stopAdminLivePolling();
    if (adminMapExpanded) toggleAdminMapExpanded(false);
  }

  const swapPanels = () => {
    ['resumen', 'equipo', 'cartera', 'mapa', 'buscar'].forEach((t) => {
      const sec = document.getElementById('admPanel-' + t);
      if (!sec) return;
      if (t === tabName) {
        sec.classList.remove('hidden', 'lg-tab-enter', 'lg-tab-exit');
        void sec.offsetWidth;
        sec.classList.add('lg-tab-enter');
      } else {
        sec.classList.add('hidden');
        sec.classList.remove('lg-tab-enter', 'lg-tab-exit');
      }
    });
    document.getElementById('admViewport')?.scrollTo(0, 0);

    if (tabName === 'resumen') {
      if (navigator.onLine) loadAdminOverviewData();
      else renderAdminOverviewFromCache();
    }
    if (tabName === 'equipo') {
      if (navigator.onLine) loadAdminCollectorsList();
      else renderAdminCollectorsFromCache();
    }
    if (tabName === 'cartera') renderAdminCarteraList();
    if (tabName === 'mapa') {
      initOrResizeAdminMap();
      populateAdminHistoryCollectors();
      if (adminMapMode === 'live') {
        if (navigator.onLine) refreshAdminLiveMap(false);
        startAdminLivePolling();
      }
    }
    if (tabName === 'buscar') {
      renderAdminUniversalSearch();
      setTimeout(() => document.getElementById('admUniversalSearchInput')?.focus(), 140);
    }
    icons();
  };

  const prevEl = prevTab ? document.getElementById('admPanel-' + prevTab) : null;
  if (animate && prevEl && !prevEl.classList.contains('hidden') && prevTab !== tabName) {
    prevEl.classList.remove('lg-tab-enter');
    prevEl.classList.add('lg-tab-exit');
    adminTabCrossfadeTimer = setTimeout(() => {
      adminTabCrossfadeTimer = null;
      swapPanels();
    }, 95);
  } else {
    swapPanels();
  }
}

export async function openAdminHub(initialTab = 'resumen') {
  const user = getStoredUser();
  if (!user || user.role !== 'admin') return;
  await enterAdminEmpresaMode();
  const mapTab = { resumen: 'resumen', equipo: 'equipo', cartera: 'cartera', mapa: 'mapa', buscar: 'buscar' };
  switchAdminEmpresaTab(mapTab[initialTab] || 'resumen', false);
}

/* ==================== TAB 1: INTERACTIVE RESUMEN ==================== */

async function loadAdminOverviewData() {
  try {
    const ov = await cfRequest('/api/admin/overview', { timeoutMs: 10000 });
    adminOverviewCache = ov;
    saveAdminLocalCache();
    renderAdminOverviewFromCache();
  } catch (err) {
    if (adminOverviewCache) renderAdminOverviewFromCache();
    else if (navigator.onLine) toast(err.message || 'Error cargando resumen de empresa', 'error');
  }
}

function renderAdminOverviewFromCache() {
  const ov = adminOverviewCache;
  if (!ov) return;
  const k = ov.kpis || {};
  const isSunday = new Date().getDay() === 0;
  const dateLbl = document.getElementById('admSummaryDateLabel');
  if (dateLbl) {
    dateLbl.textContent = isSunday
      ? `${ov.date || todayPeruYmd()} · Domingo (Descanso) · Toca un cuadro para detalle`
      : `${ov.date || todayPeruYmd()} · ${k.payments_count_today || 0} cobros · Toca un cuadro para detalle`;
  }

  const badge = document.getElementById('admLiveStatusBadge');
  if (badge) {
    badge.textContent = navigator.onLine ? 'Sincronizado' : 'Modo offline';
  }

  const grid = document.getElementById('admKpisGrid');
  if (grid) {
    const cards = [
      { key: 'collected', label: 'Cobrado hoy', val: money(k.collected_today), color: 'text-emerald-600 dark:text-emerald-400', hint: 'Ver cobros' },
      { key: 'lent', label: 'Prestado hoy', val: money(k.lent_today), color: 'text-amber-600 dark:text-amber-400', hint: 'Ver cartera' },
      { key: 'cash', label: 'Caja neta hoy', val: money(k.net_cash_today), color: 'text-slate-900 dark:text-white', hint: 'Gastos y cuadre' },
      { key: 'mora', label: 'Morosidad', val: `${Number(k.delinquency_rate || 0).toFixed(1)}%`, color: 'text-rose-600 dark:text-rose-400', hint: 'Ver en mora' },
    ];
    grid.innerHTML = cards
      .map((c) => {
        const active = adminActiveKpiDrawer === c.key;
        return `
          <button type="button" data-adm-kpi="${c.key}"
            class="text-left bg-white dark:bg-[#121214] p-3.5 rounded-2xl border transition active:scale-[0.98] ${
              active ? 'border-emerald-500 ring-2 ring-emerald-500/20' : 'border-slate-200/80 dark:border-white/10'
            }">
            <div class="flex items-center justify-between gap-1">
              <p class="text-[11px] font-semibold text-slate-500 dark:text-slate-400">${c.label}</p>
              <i data-lucide="chevron-down" class="w-3.5 h-3.5 text-slate-400 transition-transform ${active ? 'rotate-180 text-emerald-500' : ''}"></i>
            </div>
            <p class="text-lg font-black ${c.color} tabular-nums mt-0.5">${c.val}</p>
            <p class="text-[9.5px] font-semibold text-slate-400 mt-0.5">${c.hint}</p>
          </button>`;
      })
      .join('');

    grid.querySelectorAll('[data-adm-kpi]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.admKpi;
        adminActiveKpiDrawer = adminActiveKpiDrawer === key ? null : key;
        renderAdminOverviewFromCache();
      });
    });
  }

  renderAdminKpiDetailDrawer();

  const mixCard = document.getElementById('admPaymentMixCard');
  if (mixCard) {
    const cash = Number(k.cash_today || 0);
    const yape = Number(k.yape_today || 0);
    const plin = Number(k.plin_today || 0);
    const exps = Number(k.expenses_today || 0);
    mixCard.innerHTML = `
      <div class="flex items-center justify-between">
        <span class="text-xs font-extrabold text-slate-900 dark:text-white">Desglose de Caja de Hoy</span>
        <span class="text-[11px] font-bold text-rose-600 dark:text-rose-400">Gastos: -${money(exps)}</span>
      </div>
      <div class="grid grid-cols-3 gap-2 text-center">
        <div class="bg-slate-50 dark:bg-white/5 rounded-xl p-2">
          <p class="text-[10.5px] font-semibold text-slate-500 dark:text-slate-400">Efectivo</p>
          <p class="text-sm font-black text-slate-900 dark:text-white tabular-nums">${money(cash)}</p>
        </div>
        <div class="bg-slate-50 dark:bg-white/5 rounded-xl p-2">
          <p class="text-[10.5px] font-semibold text-slate-500 dark:text-slate-400">Yape</p>
          <p class="text-sm font-black text-purple-600 dark:text-purple-400 tabular-nums">${money(yape)}</p>
        </div>
        <div class="bg-slate-50 dark:bg-white/5 rounded-xl p-2">
          <p class="text-[10.5px] font-semibold text-slate-500 dark:text-slate-400">Plin</p>
          <p class="text-sm font-black text-sky-600 dark:text-sky-400 tabular-nums">${money(plin)}</p>
        </div>
      </div>
    `;
  }

  const alertsBox = document.getElementById('admAlertsBox');
  const alerts = ov.alerts || [];
  if (alertsBox) {
    if (alerts.length > 0) {
      alertsBox.classList.remove('hidden');
      alertsBox.innerHTML = alerts
        .slice(0, 4)
        .map(
          (a) => `
        <div class="bg-amber-500/10 border border-amber-500/25 rounded-2xl px-3.5 py-2 text-xs font-semibold text-amber-800 dark:text-amber-200 flex items-center gap-2">
          <i data-lucide="alert-triangle" class="w-4 h-4 text-amber-500 shrink-0"></i>
          <span>${esc(a.message || a)}</span>
        </div>`
        )
        .join('');
    } else {
      alertsBox.classList.add('hidden');
      alertsBox.innerHTML = '';
    }
  }

  const rankingEl = document.getElementById('admTeamProgressList');
  const ranking = ov.ranking || [];
  if (rankingEl) {
    rankingEl.innerHTML = ranking.length
      ? ranking
          .map((r) => {
            const collected = Number(r.collected_today || 0);
            const goal = Number(r.daily_goal || 0);
            const pct = goal > 0 ? Math.min(100, Math.round((collected / goal) * 100)) : collected > 0 ? 100 : 0;
            return `
              <div onclick="window.openAdminCollectorDetail('${esc(r.id)}')"
                class="cursor-pointer bg-slate-50 dark:bg-white/5 hover:bg-slate-100 dark:hover:bg-white/10 p-2.5 rounded-2xl transition space-y-1.5">
                <div class="flex items-center justify-between gap-2">
                  <div class="flex items-center gap-2 min-w-0">
                    <div class="w-8 h-8 rounded-full bg-emerald-600/15 text-emerald-700 dark:text-emerald-300 font-black text-xs flex items-center justify-center shrink-0">${esc(getInitials(r.full_name))}</div>
                    <div class="min-w-0">
                      <p class="text-xs font-extrabold text-slate-900 dark:text-white truncate">${esc(r.full_name)}</p>
                      <p class="text-[10.5px] text-slate-500 dark:text-slate-400">@${esc(r.username)} · ${r.payments_count || 0} cobros</p>
                    </div>
                  </div>
                  <div class="text-right shrink-0">
                    <p class="text-xs font-black text-emerald-600 dark:text-emerald-400 tabular-nums">${money(collected)}</p>
                    <p class="text-[10px] text-slate-400 tabular-nums">${pct}%</p>
                  </div>
                </div>
                <div class="w-full h-1.5 rounded-full bg-slate-200 dark:bg-white/10 overflow-hidden">
                  <div class="h-full rounded-full bg-emerald-500" style="width:${pct}%"></div>
                </div>
              </div>
            `;
          })
          .join('')
      : '<p class="text-xs text-slate-400 text-center py-3">Aún no tienes cobradores registrados.</p>';
  }
  icons();
}

function renderAdminKpiDetailDrawer() {
  const box = document.getElementById('admKpiDetailBox');
  if (!box) return;
  if (!adminActiveKpiDrawer || !adminOverviewCache) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  const ov = adminOverviewCache;
  const data = hostHooks?.getAppData ? hostHooks.getAppData() : { clients: [], loans: [], payments: [] };
  const todayStr = ov.date || todayPeruYmd();
  box.classList.remove('hidden');

  if (adminActiveKpiDrawer === 'collected') {
    const todayPays = (data.payments || []).filter((p) => p.date === todayStr).slice(0, 15);
    const cliMap = new Map((data.clients || []).map((c) => [c.id, c]));
    box.innerHTML = `
      <div class="flex items-center justify-between gap-2">
        <p class="font-extrabold text-sm text-emerald-700 dark:text-emerald-300">Detalle de Cobros de Hoy (${todayPays.length})</p>
        <button type="button" id="btnKpiExportCsv" class="px-3 py-1 rounded-full bg-slate-100 dark:bg-white/10 text-[11px] font-bold text-slate-700 dark:text-slate-200 flex items-center gap-1">
          <i data-lucide="download" class="w-3 h-3"></i> CSV
        </button>
      </div>
      <div class="space-y-1.5 max-h-52 overflow-y-auto">
        ${
          todayPays.length
            ? todayPays
                .map((p) => {
                  const cl = cliMap.get(p.clientId);
                  return `<div onclick="window.openClientDetail && window.openClientDetail('${esc(p.clientId)}')" class="cursor-pointer flex items-center justify-between gap-2 bg-slate-50 dark:bg-white/5 px-3 py-2 rounded-xl">
                    <div class="min-w-0">
                      <p class="text-xs font-bold text-slate-900 dark:text-white truncate">${esc(cl?.name || 'Cliente')}</p>
                      <p class="text-[10px] text-slate-500">${esc(p.time || '')} · ${esc(p.method)}</p>
                    </div>
                    <span class="text-xs font-black text-emerald-600 dark:text-emerald-400 tabular-nums shrink-0">${money(p.amount)}</span>
                  </div>`;
                })
                .join('')
            : '<p class="text-xs text-slate-400 text-center py-2">Sin pagos registrados hoy.</p>'
        }
      </div>
    `;
    box.querySelector('#btnKpiExportCsv')?.addEventListener('click', exportAdminPaymentsCsv);
  } else if (adminActiveKpiDrawer === 'lent') {
    const todayLoans = (data.loans || []).filter((l) => l.startDate === todayStr);
    const activeLoans = (data.loans || []).filter((l) => l.status === 'activo');
    const streetBal = activeLoans.reduce((s, l) => s + Math.max(0, Number(l.total || 0) - Number(l.paidAmount || 0)), 0);
    const cliMap = new Map((data.clients || []).map((c) => [c.id, c]));
    box.innerHTML = `
      <div class="flex items-center justify-between gap-2">
        <p class="font-extrabold text-sm text-amber-700 dark:text-amber-300">Colocación y Cartera Activa</p>
        <span class="text-[11px] font-bold text-slate-500">En calle: <b class="text-slate-900 dark:text-white tabular-nums">${money(streetBal)}</b></span>
      </div>
      <div class="space-y-1.5 max-h-52 overflow-y-auto">
        ${
          todayLoans.length
            ? todayLoans
                .map((l) => {
                  const cl = cliMap.get(l.clientId);
                  return `<div onclick="window.openClientDetail && window.openClientDetail('${esc(l.clientId)}')" class="cursor-pointer flex items-center justify-between gap-2 bg-slate-50 dark:bg-white/5 px-3 py-2 rounded-xl">
                    <div class="min-w-0">
                      <p class="text-xs font-bold text-slate-900 dark:text-white truncate">${esc(cl?.name || 'Cliente')}</p>
                      <p class="text-[10px] text-slate-500">Cuota ${money(l.dailyQuota)} · Total ${money(l.total)}</p>
                    </div>
                    <span class="text-xs font-black text-amber-600 dark:text-amber-400 tabular-nums shrink-0">${money(l.principal)}</span>
                  </div>`;
                })
                .join('')
            : `<p class="text-xs text-slate-400 text-center py-2">Sin desembolsos nuevos hoy (${activeLoans.length} préstamos activos en calle).</p>`
        }
      </div>
    `;
  } else if (adminActiveKpiDrawer === 'cash') {
    const exps = ov.expenses || [];
    box.innerHTML = `
      <div class="flex items-center justify-between gap-2">
        <p class="font-extrabold text-sm text-slate-900 dark:text-white">Gastos Operativos y Caja de Hoy</p>
        <button type="button" id="btnKpiOpenClosure" class="px-3 py-1 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[11px] font-bold">Cuadrar caja</button>
      </div>
      <form id="admInlineExpenseForm" class="flex gap-2">
        <input id="admInlineExpCat" type="text" required placeholder="Concepto (ej. Gasolina)"
          class="flex-1 px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white" />
        <input id="admInlineExpAmt" type="number" step="0.50" min="0.50" required placeholder="S/"
          class="w-24 px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold dark:text-white" />
        <button type="submit" class="px-3.5 py-2 rounded-xl bg-emerald-600 text-white font-bold text-xs shrink-0">+ Gasto</button>
      </form>
      <div class="space-y-1.5 max-h-40 overflow-y-auto">
        ${
          exps.length
            ? exps
                .map(
                  (e) => `<div class="flex items-center justify-between gap-2 bg-slate-50 dark:bg-white/5 px-3 py-2 rounded-xl">
                    <span class="text-xs font-bold text-slate-700 dark:text-slate-200 truncate">${esc(e.category)}</span>
                    <span class="text-xs font-black text-rose-600 dark:text-rose-400 tabular-nums shrink-0">-${money(e.amount)}</span>
                  </div>`
                )
                .join('')
            : '<p class="text-xs text-slate-400 text-center py-1">Sin gastos registrados hoy.</p>'
        }
      </div>
    `;
    box.querySelector('#admInlineExpenseForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await cfRequest('/api/admin/expenses', {
          method: 'POST',
          body: {
            category: box.querySelector('#admInlineExpCat').value.trim(),
            amount: Number(box.querySelector('#admInlineExpAmt').value || 0),
          },
        });
        toast('Gasto registrado.');
        loadAdminOverviewData();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
    box.querySelector('#btnKpiOpenClosure')?.addEventListener('click', openAdminQuickClosureSheet);
  } else if (adminActiveKpiDrawer === 'mora') {
    const overdueClients = (data.clients || [])
      .map((c) => ({ c, fin: getClientStatusForAdmin(c, data.loans || []) }))
      .filter((x) => x.fin.status === 'mora')
      .sort((a, b) => b.fin.overdueDays - a.fin.overdueDays);
    box.innerHTML = `
      <div class="flex items-center justify-between gap-2">
        <p class="font-extrabold text-sm text-rose-600 dark:text-rose-400">Clientes en Mora (${overdueClients.length})</p>
        <button type="button" id="btnKpiGoCarteraMora" class="text-[11px] font-bold text-emerald-600 dark:text-emerald-400">Ver en Cartera</button>
      </div>
      <div class="space-y-1.5 max-h-52 overflow-y-auto">
        ${
          overdueClients.length
            ? overdueClients
                .slice(0, 12)
                .map(
                  ({ c, fin }) => `<div onclick="window.openClientDetail && window.openClientDetail('${esc(c.id)}')" class="cursor-pointer flex items-center justify-between gap-2 bg-rose-500/5 border border-rose-500/15 px-3 py-2 rounded-xl">
                    <div class="min-w-0">
                      <p class="text-xs font-bold text-slate-900 dark:text-white truncate">${esc(c.name)}</p>
                      <p class="text-[10px] text-rose-600 dark:text-rose-400 font-semibold">${fin.overdueDays} día(s) de atraso</p>
                    </div>
                    <span class="text-xs font-black text-slate-900 dark:text-white tabular-nums shrink-0">${money(fin.remaining)}</span>
                  </div>`
                )
                .join('')
            : '<p class="text-xs text-emerald-600 dark:text-emerald-400 text-center py-2 font-bold">¡Excelente! No hay clientes en mora.</p>'
        }
      </div>
    `;
    box.querySelector('#btnKpiGoCarteraMora')?.addEventListener('click', () => {
      adminCarteraStatusFilter = 'mora';
      switchAdminEmpresaTab('cartera', true);
      syncCarteraStatusChipsUI();
      renderAdminCarteraList();
    });
  }
  icons();
}

function openAdminQuickClosureSheet() {
  if (!adminCollectorsCache.length) return toast('No hay cobradores para cuadrar.', 'info');
  openCfEditSheet(
    'Registrar Cuadre de Caja',
    `
      <form id="sheetClosureForm" class="space-y-3">
        <div class="space-y-1">
          <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Cobrador</label>
          <select id="shClosCol" required class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold dark:text-white">
            ${adminCollectorsCache.map((c) => `<option value="${esc(c.id)}">${esc(c.full_name)} — Hoy ${money(c.collected_today)}</option>`).join('')}
          </select>
        </div>
        <div class="space-y-1">
          <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Monto entregado (S/)</label>
          <input id="shClosAmt" type="number" step="0.50" min="0" required value="${Number(adminCollectorsCache[0]?.collected_today || 0).toFixed(2)}"
            class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-sm font-black dark:text-white" />
        </div>
        <button type="submit" class="w-full py-3 rounded-full bg-emerald-600 text-white font-bold text-xs">Guardar Cuadre</button>
      </form>
    `,
    (body, close) => {
      const sel = body.querySelector('#shClosCol');
      const amt = body.querySelector('#shClosAmt');
      sel.addEventListener('change', () => {
        const c = adminCollectorsCache.find((x) => x.id === sel.value);
        if (c) amt.value = Number(c.collected_today || 0).toFixed(2);
      });
      body.querySelector('#sheetClosureForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        try {
          const res = await cfRequest('/api/admin/closures', {
            method: 'POST',
            body: { collectorId: sel.value, deliveredAmount: Number(amt.value || 0) },
          });
          toast(`Cuadre guardado (Diferencia: ${money(res.diff)}).`);
          close();
          loadAdminOverviewData();
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    }
  );
}

async function exportAdminPaymentsCsv() {
  try {
    const csv = await cfRequest('/api/admin/export/payments.csv');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `pagos_prestafacil_${todayPeruYmd()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    toast('CSV descargado.');
  } catch (err) {
    toast(err.message || 'No se pudo exportar CSV.', 'error');
  }
}

function openAdminImportJsonSheet() {
  pendingImportJson = null;
  const activeCols = adminCollectorsCache.filter((c) => c.status === 'active');
  openCfEditSheet(
    'Importar Respaldo (.json)',
    `
      <div class="space-y-3">
        <p class="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
          Paso 1: Vista previa sin guardar (dry-run). Paso 2: Importación idempotente asignada a tu empresa (omite fotos base64 gigantes y recalcula saldos).
        </p>
        <div class="space-y-1">
          <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Asignar nuevos clientes a cobrador (opcional)</label>
          <select id="shImpCol" class="w-full px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white">
            <option value="">Sin asignar (empresa)</option>
            ${activeCols.map((c) => `<option value="${esc(c.id)}">${esc(c.full_name)} (@${esc(c.username)})</option>`).join('')}
          </select>
        </div>
        <label class="w-full bg-slate-100 dark:bg-white/10 py-3 px-4 rounded-2xl font-bold text-xs text-slate-800 dark:text-slate-100 flex items-center justify-center gap-2 cursor-pointer">
          <i data-lucide="file-json" class="w-4 h-4 text-emerald-500"></i>
          <span id="shImpFileName">Seleccionar archivo respaldo (.json)</span>
          <input id="shImpFileInput" type="file" accept=".json,application/json" class="hidden" />
        </label>
        <div id="shImpPreviewBox" class="hidden bg-slate-50 dark:bg-slate-900 p-3 rounded-2xl border border-emerald-500/30 space-y-2"></div>
        <button type="button" id="shImpCommitBtn" class="hidden w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-3 rounded-full text-xs">
          Confirmar e Importar en D1
        </button>
      </div>
    `,
    (body, close) => {
      const fileInp = body.querySelector('#shImpFileInput');
      const previewBox = body.querySelector('#shImpPreviewBox');
      const commitBtn = body.querySelector('#shImpCommitBtn');
      fileInp.addEventListener('change', (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        body.querySelector('#shImpFileName').textContent = file.name;
        const reader = new FileReader();
        reader.onload = async (ev) => {
          try {
            pendingImportJson = JSON.parse(ev.target.result);
            const res = await cfRequest('/api/admin/import/preview', { method: 'POST', body: { backup: pendingImportJson } });
            const s = res.summary || {};
            previewBox.innerHTML = `
              <p class="font-extrabold text-emerald-700 dark:text-emerald-400">Vista previa (Lote ${esc(res.batchHash)})</p>
              <div class="grid grid-cols-3 gap-2 text-center">
                <div class="bg-white dark:bg-slate-800 p-2 rounded-xl"><p class="text-[10px] text-slate-400">Clientes</p><p class="font-black text-slate-900 dark:text-white">+${s.clientsToCreate || 0}</p></div>
                <div class="bg-white dark:bg-slate-800 p-2 rounded-xl"><p class="text-[10px] text-slate-400">Préstamos</p><p class="font-black text-slate-900 dark:text-white">+${s.loansToCreate || 0}</p></div>
                <div class="bg-white dark:bg-slate-800 p-2 rounded-xl"><p class="text-[10px] text-slate-400">Pagos</p><p class="font-black text-slate-900 dark:text-white">+${s.paymentsToCreate || 0}</p></div>
              </div>
              ${s.skippedMediaCount > 0 ? `<p class="text-[10.5px] text-amber-600 font-semibold">⚠️ ${s.skippedMediaCount} fotos/videos base64 omitidos de D1.</p>` : ''}
            `;
            previewBox.classList.remove('hidden');
            commitBtn.classList.remove('hidden');
          } catch (err) {
            pendingImportJson = null;
            toast(err.message || 'Archivo JSON inválido.', 'error');
          }
        };
        reader.readAsText(file);
        e.target.value = '';
      });

      commitBtn.addEventListener('click', async () => {
        if (!pendingImportJson) return;
        commitBtn.disabled = true;
        commitBtn.textContent = 'Importando...';
        try {
          const collectorId = body.querySelector('#shImpCol').value || null;
          const res = await cfRequest('/api/admin/import/commit', { method: 'POST', body: { backup: pendingImportJson, collectorId } });
          const s = res.summary || {};
          toast(`Importación lista: +${s.clientsCreated} clientes, +${s.loansCreated} préstamos, +${s.paymentsCreated} pagos.`);
          close();
          if (hostHooks?.syncFromCloud) await hostHooks.syncFromCloud(false);
          await refreshAdminEmpresaViews();
        } catch (err) {
          toast(err.message || 'Error importando.', 'error');
        } finally {
          commitBtn.disabled = false;
          commitBtn.textContent = 'Confirmar e Importar en D1';
        }
      });
    }
  );
}

/* ==================== TAB 2: EQUIPO ==================== */

async function loadAdminCollectorsList() {
  try {
    const res = await cfRequest('/api/admin/collectors', { timeoutMs: 10000 });
    adminCollectorsCache = res.collectors || [];
    saveAdminLocalCache();
    renderAdminCollectorsFromCache();
  } catch (err) {
    if (adminCollectorsCache.length) renderAdminCollectorsFromCache();
    else if (navigator.onLine) toast(err.message || 'Error cargando equipo', 'error');
  }
}

function renderAdminCollectorsFromCache() {
  const list = adminCollectorsCache || [];
  const sub = document.getElementById('admTeamSubtitle');
  if (sub) {
    const activeCnt = list.filter((c) => c.status === 'active').length;
    sub.textContent = `${activeCnt} activo(s) de ${list.length} · Incluye auditoría en cada ficha`;
  }

  const el = document.getElementById('adminCollectorsList');
  if (el) {
    el.innerHTML = list.length
      ? list
          .map(
            (c) => `
        <div class="bg-white dark:bg-[#121214] p-3.5 rounded-2xl border border-slate-200/80 dark:border-white/10 space-y-2.5">
          <div class="flex items-center justify-between gap-2.5">
            <div class="flex items-center gap-2.5 min-w-0">
              <div class="w-10 h-10 rounded-2xl bg-emerald-600/15 text-emerald-700 dark:text-emerald-300 font-black text-sm flex items-center justify-center shrink-0">${esc(getInitials(c.full_name))}</div>
              <div class="min-w-0">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <p class="font-extrabold text-sm text-slate-900 dark:text-white truncate">${esc(c.full_name)}</p>
                  ${pinBadgeHtml(c.pin_status)}
                  ${c.status !== 'active' ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/15 text-rose-600">Desactivado</span>' : ''}
                </div>
                <p class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">@${esc(c.username)} · ${c.client_count || 0} clientes · Hoy <b class="text-emerald-600 dark:text-emerald-400 tabular-nums">${money(c.collected_today)}</b></p>
              </div>
            </div>
          </div>
          <div class="flex items-center gap-2 pt-1.5 border-t border-slate-100 dark:border-white/10">
            <button type="button" onclick="window.openAdminCollectorDetail('${esc(c.id)}')"
              class="flex-1 py-2 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs flex items-center justify-center gap-1.5">
              <i data-lucide="id-card" class="w-3.5 h-3.5"></i> Ver ficha
            </button>
            <button type="button" onclick="window.openEditCollectorSheet('${esc(c.id)}')"
              class="px-3.5 py-2 rounded-full bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-slate-100 font-bold text-xs flex items-center justify-center gap-1">
              <i data-lucide="key-round" class="w-3.5 h-3.5"></i> Credenciales
            </button>
            <button type="button" onclick="window.filterCarteraByCollector('${esc(c.id)}')" title="Ver sus clientes"
              class="w-9 h-9 rounded-full bg-slate-100 dark:bg-white/10 text-sky-600 dark:text-sky-400 flex items-center justify-center shrink-0">
              <i data-lucide="users" class="w-4 h-4"></i>
            </button>
          </div>
        </div>`
          )
          .join('')
      : '<div class="bg-white dark:bg-[#121214] p-6 rounded-2xl border border-slate-200/80 dark:border-white/10 text-center text-xs text-slate-400">Aún no hay cobradores registrados. Pulsa <b>+ Nuevo</b> arriba.</div>';
  }

  populateAdminHistoryCollectors();
  renderAdminCarteraCollectorFilter();
  icons();
}

/* ==================== TAB 3: CARTERA COMPACTA CON FOTO + FILTRO OPTIMIZADO ==================== */

function renderAdminCarteraCollectorFilter() {
  const data = hostHooks?.getAppData ? hostHooks.getAppData() : { clients: [] };
  const clients = data.clients || [];
  const counts = new Map();
  let unassignedCount = 0;
  for (const cl of clients) {
    if (!cl.assignedCollectorId) unassignedCount++;
    else counts.set(cl.assignedCollectorId, (counts.get(cl.assignedCollectorId) || 0) + 1);
  }

  const sel = document.getElementById('admCarteraCollectorSelect');
  if (sel) {
    sel.innerHTML =
      `<option value="todos">Cobrador: Todos (${clients.length})</option>` +
      adminCollectorsCache
        .map((c) => `<option value="${esc(c.id)}">${esc(c.full_name)} (${counts.get(c.id) || 0})</option>`)
        .join('') +
      `<option value="unassigned">Sin asignar (${unassignedCount})</option>`;
    sel.value = adminCarteraCollectorFilter;
  }

  const wrap = document.getElementById('admCarteraCollectorChips');
  if (!wrap) return;
  const chips = [
    { id: 'todos', label: `Todos (${clients.length})` },
    ...adminCollectorsCache.map((c) => ({
      id: c.id,
      label: `${String(c.full_name || c.username).split(/\s+/)[0]} (${counts.get(c.id) || 0})`,
    })),
    ...(unassignedCount > 0 ? [{ id: 'unassigned', label: `Sin asignar (${unassignedCount})` }] : []),
  ];
  wrap.innerHTML = chips
    .map((ch) => {
      const active = adminCarteraCollectorFilter === ch.id;
      return `<button type="button" data-adm-ccol="${esc(ch.id)}"
        class="px-3 py-1 rounded-full text-[11px] font-bold shrink-0 transition ${
          active
            ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900'
            : 'bg-white dark:bg-[#121214] border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300'
        }">${esc(ch.label)}</button>`;
    })
    .join('');

  wrap.querySelectorAll('[data-adm-ccol]').forEach((btn) => {
    btn.addEventListener('click', () => {
      adminCarteraCollectorFilter = btn.dataset.admCcol;
      if (sel) sel.value = adminCarteraCollectorFilter;
      renderAdminCarteraCollectorFilter();
      renderAdminCarteraList();
    });
  });
}

function syncCarteraStatusChipsUI() {
  document.querySelectorAll('.adm-cstatus-chip').forEach((b) => {
    const active = b.dataset.admCstatus === adminCarteraStatusFilter;
    b.className = active
      ? 'adm-cstatus-chip px-3 py-1 rounded-full text-[11px] font-bold bg-emerald-600 text-white shrink-0'
      : 'adm-cstatus-chip px-3 py-1 rounded-full text-[11px] font-bold bg-white dark:bg-[#121214] border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 shrink-0';
  });
}

function getClientStatusForAdmin(client, loans) {
  const clientLoans = loans.filter((l) => l.clientId === client.id);
  const activeLoans = clientLoans.filter((l) => l.status === 'activo');
  if (!activeLoans.length) return { status: 'pagado', remaining: 0, dailyQuota: 0, overdueDays: 0 };

  const todayStr = todayPeruYmd();
  let remaining = 0;
  let dailyQuota = 0;
  let overdueDays = 0;
  for (const l of activeLoans) {
    const rem = Math.max(0, Number(l.total || 0) - Number(l.paidAmount || 0));
    remaining += rem;
    dailyQuota += Number(l.dailyQuota || 0);
    const sched = Array.isArray(l.schedule) ? l.schedule : [];
    const dueUntilYesterday = sched.filter((d) => d < todayStr).length;
    const paidQuotas = l.dailyQuota > 0 ? Math.floor((Number(l.paidAmount || 0) + 0.01) / Number(l.dailyQuota)) : 0;
    const lag = Math.max(0, dueUntilYesterday - paidQuotas);
    if (lag > overdueDays) overdueDays = lag;
  }
  return {
    status: overdueDays > 0 ? 'mora' : 'al_dia',
    remaining,
    dailyQuota,
    overdueDays,
  };
}

function renderClientAvatarHtml(client) {
  const photoUrl = client?.photos?.photoProfile || '';
  const name = client?.name || `${client?.firstName || ''} ${client?.lastName || ''}`.trim() || 'C';
  if (photoUrl) {
    return `<img src="${esc(photoUrl)}" alt="${esc(name)}" loading="lazy"
      onerror="this.style.display='none'; this.nextElementSibling.style.display='flex';"
      class="w-10 h-10 rounded-full object-cover border border-slate-200 dark:border-white/15 shrink-0 bg-slate-200 dark:bg-slate-800" />
      <div style="display:none" class="w-10 h-10 rounded-full bg-emerald-600/15 text-emerald-700 dark:text-emerald-300 font-black text-xs items-center justify-center shrink-0">${esc(getInitials(name))}</div>`;
  }
  return `<div class="w-10 h-10 rounded-full bg-emerald-600/15 text-emerald-700 dark:text-emerald-300 font-black text-xs flex items-center justify-center shrink-0">${esc(getInitials(name))}</div>`;
}

function renderAdminCarteraList() {
  const listEl = document.getElementById('admCarteraList');
  if (!listEl) return;
  const data = hostHooks?.getAppData ? hostHooks.getAppData() : { clients: [], loans: [] };
  const clients = data.clients || [];
  const loans = data.loans || [];
  const colMap = new Map(adminCollectorsCache.map((c) => [c.id, c]));
  const q = adminCarteraSearch.trim().toLowerCase();

  const filtered = clients
    .map((c) => ({ client: c, fin: getClientStatusForAdmin(c, loans) }))
    .filter(({ client, fin }) => {
      if (adminCarteraCollectorFilter === 'unassigned') {
        if (client.assignedCollectorId) return false;
      } else if (adminCarteraCollectorFilter !== 'todos') {
        if (client.assignedCollectorId !== adminCarteraCollectorFilter) return false;
      }
      if (adminCarteraStatusFilter !== 'todos' && fin.status !== adminCarteraStatusFilter) return false;
      if (q) {
        const hay = `${client.name || ''} ${client.firstName || ''} ${client.lastName || ''} ${client.dni || ''} ${client.phone || ''} ${client.address || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => b.fin.overdueDays - a.fin.overdueDays || b.fin.remaining - a.fin.remaining);

  const counterEl = document.getElementById('admCarteraCounter');
  if (counterEl) {
    counterEl.textContent = `${filtered.length} de ${clients.length} cliente(s)`;
  }

  listEl.innerHTML = filtered.length
    ? filtered
        .map(({ client, fin }) => {
          const owner = client.assignedCollectorId ? colMap.get(client.assignedCollectorId) : null;
          const ownerFirst = owner ? String(owner.full_name || owner.username).split(/\s+/)[0] : 'Sin asignar';
          const statusDot =
            fin.status === 'mora'
              ? `<span class="px-1.5 py-0.5 rounded-full text-[9.5px] font-bold bg-rose-500/15 text-rose-600 dark:text-rose-300">Mora ${fin.overdueDays}d</span>`
              : fin.status === 'al_dia'
              ? `<span class="px-1.5 py-0.5 rounded-full text-[9.5px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">Al día</span>`
              : `<span class="px-1.5 py-0.5 rounded-full text-[9.5px] font-bold bg-slate-200 dark:bg-white/10 text-slate-600 dark:text-slate-300">Liquidado</span>`;

          // Compact card with client photo + clean "Ver ficha" CTA (no technical R2 jargon)
          return `
            <div class="bg-white dark:bg-[#121214] px-3 py-2.5 rounded-2xl border border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2.5">
              <div onclick="window.openClientDetail && window.openClientDetail('${esc(client.id)}')" class="flex items-center gap-2.5 min-w-0 flex-1 cursor-pointer">
                ${renderClientAvatarHtml(client)}
                <div class="min-w-0 flex-1">
                  <div class="flex items-center gap-1.5">
                    <p class="font-extrabold text-[13px] text-slate-900 dark:text-white truncate">${esc(client.name || `${client.firstName} ${client.lastName}`)}</p>
                    ${statusDot}
                  </div>
                  <p class="text-[10.5px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                    ${esc(ownerFirst)} · Saldo <b class="text-slate-800 dark:text-slate-200 tabular-nums">${money(fin.remaining)}</b>${fin.dailyQuota > 0 ? ` · Cuota ${money(fin.dailyQuota)}` : ''}
                  </p>
                </div>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <button type="button" onclick="window.openClientDetail && window.openClientDetail('${esc(client.id)}')"
                  class="px-3 py-1.5 rounded-full bg-emerald-600 text-white font-bold text-[11px] active:scale-95 transition">
                  Ver ficha
                </button>
                <button type="button" onclick="window.openReassignSingleClientSheet('${esc(client.id)}')" title="Reasignar cobrador"
                  class="w-8 h-8 rounded-full bg-slate-100 dark:bg-white/10 text-indigo-600 dark:text-indigo-300 flex items-center justify-center active:scale-95 transition">
                  <i data-lucide="arrow-left-right" class="w-3.5 h-3.5"></i>
                </button>
              </div>
            </div>
          `;
        })
        .join('')
    : '<div class="bg-white dark:bg-[#121214] p-6 rounded-2xl border border-slate-200/80 dark:border-white/10 text-center text-xs text-slate-400">No se encontraron clientes con estos filtros.</div>';

  icons();
}

window.filterCarteraByCollector = function (collectorId) {
  adminCarteraCollectorFilter = collectorId || 'todos';
  renderAdminCarteraCollectorFilter();
  switchAdminEmpresaTab('cartera', true);
  renderAdminCarteraList();
};

/* ==================== TAB 4: EN VIVO (FIXED MAP + EXPAND + DYNAMIC RESULTS) ==================== */

function getAdminMapStyleUrl() {
  const isDark = document.documentElement.classList.contains('dark');
  return isDark
    ? 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json'
    : 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json';
}

function applyAdminMapThemeStyle() {
  if (!adminMapInstance) return;
  const isDark = document.documentElement.classList.contains('dark');
  adminMapCurrentTheme = isDark;
  adminMapInstance.setStyle(getAdminMapStyleUrl());
}

function toggleAdminMapExpanded(forceState = null) {
  const sec = document.getElementById('admPanel-mapa');
  const ico = document.getElementById('admMapExpandIcon');
  if (!sec) return;
  adminMapExpanded = forceState !== null ? Boolean(forceState) : !adminMapExpanded;
  sec.classList.toggle('adm-map-fullscreen', adminMapExpanded);
  if (ico) ico.setAttribute('data-lucide', adminMapExpanded ? 'minimize-2' : 'maximize-2');
  icons();
  setTimeout(() => {
    try {
      adminMapInstance?.resize();
    } catch {}
  }, 80);
}

function initOrResizeAdminMap() {
  const container = document.getElementById('adminLiveMapCanvas');
  const maplibregl = window.maplibregl;
  if (!container || !maplibregl) return;

  const user = getStoredUser();
  const cityMeta = findCityMeta(user?.companyCity || 'Lima');
  const initLng = Number.isFinite(Number(user?.companyCityLng)) ? Number(user.companyCityLng) : cityMeta.lng;
  const initLat = Number.isFinite(Number(user?.companyCityLat)) ? Number(user.companyCityLat) : cityMeta.lat;

  if (!adminMapInstance) {
    adminMapCurrentTheme = document.documentElement.classList.contains('dark');
    adminMapInstance = new maplibregl.Map({
      container,
      style: getAdminMapStyleUrl(),
      center: [initLng, initLat],
      zoom: 12.5,
      attributionControl: false,
    });
  } else {
    requestAnimationFrame(() => {
      try {
        adminMapInstance.resize();
      } catch {}
    });
  }
}

export function clearAdminCollectorMarkers() {
  adminCollectorMarkers.forEach((m) => {
    try {
      m.remove();
    } catch {}
  });
  adminCollectorMarkers = [];
}

function clearAdminTrailVisuals() {
  adminTrailMarkers.forEach((m) => {
    try {
      m.remove();
    } catch {}
  });
  adminTrailMarkers = [];
  if (adminMapInstance) {
    try {
      if (adminMapInstance.getLayer('adm-trail-line')) adminMapInstance.removeLayer('adm-trail-line');
      if (adminMapInstance.getSource('adm-trail-src')) adminMapInstance.removeSource('adm-trail-src');
    } catch {}
  }
}

function stopAdminLivePolling() {
  if (adminLiveTimer) {
    clearInterval(adminLiveTimer);
    adminLiveTimer = null;
  }
}

function startAdminLivePolling() {
  stopAdminLivePolling();
  if (!adminLiveEnabled || adminActiveTab !== 'mapa' || adminMapMode !== 'live') return;
  adminLiveTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && navigator.onLine && adminActiveTab === 'mapa' && adminMapMode === 'live' && getStoredUser()?.role === 'admin') {
      refreshAdminLiveMap(false);
    }
  }, 15000);
}

function renderAdminMapDynamicResults() {
  const listEl = document.getElementById('admMapResultsList');
  if (!listEl) return;
  const q = adminMapSearchQuery.trim().toLowerCase();

  // Merge locations with collector stats
  const colMap = new Map(adminCollectorsCache.map((c) => [c.id, c]));
  const rows = adminLocationsCache.filter((loc) => {
    if (!q) return true;
    const hay = `${loc.full_name || ''} ${loc.username || ''}`.toLowerCase();
    return hay.includes(q);
  });

  // Also include matching clients with GPS coordinates when typing a query!
  const data = hostHooks?.getAppData ? hostHooks.getAppData() : { clients: [] };
  const matchingClients = q
    ? (data.clients || [])
        .filter((c) => {
          const hay = `${c.name || ''} ${c.address || ''} ${c.dni || ''}`.toLowerCase();
          return hay.includes(q) && Number.isFinite(Number(c.lat)) && Number.isFinite(Number(c.lng));
        })
        .slice(0, 8)
    : [];

  let html = '';

  if (rows.length) {
    html += rows
      .map((loc) => {
        const ago = formatMinutesAgo(loc.minutes_ago, loc.updated_at);
        const col = colMap.get(loc.user_id);
        const hasCoords = loc.lat !== null && loc.lng !== null;
        return `
          <div class="bg-white dark:bg-[#121214] px-3 py-2.5 rounded-2xl border border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2.5">
            <div onclick="${hasCoords ? `window.focusAdminMapPoint(${loc.lat}, ${loc.lng}, '${esc(loc.user_id)}')` : `window.openAdminCollectorDetail('${esc(loc.user_id)}')`}" class="flex items-center gap-2.5 min-w-0 flex-1 cursor-pointer">
              <div class="relative shrink-0">
                <div class="w-9 h-9 rounded-full bg-emerald-600/15 text-emerald-700 dark:text-emerald-300 font-black text-xs flex items-center justify-center">${esc(getInitials(loc.full_name))}</div>
                <span class="absolute -bottom-0.5 -right-0.5 w-3 h-3 rounded-full border-2 border-white dark:border-[#121214] ${loc.is_live ? 'bg-emerald-500' : hasCoords ? 'bg-amber-500' : 'bg-slate-400'}"></span>
              </div>
              <div class="min-w-0">
                <p class="text-[13px] font-extrabold text-slate-900 dark:text-white truncate">${esc(loc.full_name)}</p>
                <p class="text-[10.5px] text-slate-500 dark:text-slate-400 truncate">${esc(ago)}${col ? ` · Hoy ${money(col.collected_today)}` : ''}</p>
              </div>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              ${
                hasCoords
                  ? `<button type="button" onclick="window.focusAdminMapPoint(${loc.lat}, ${loc.lng}, '${esc(loc.user_id)}')" class="px-2.5 py-1.5 rounded-full bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-bold text-[10.5px]">Ubicar</button>`
                  : ''
              }
              <button type="button" onclick="window.openCollectorTrailToday('${esc(loc.user_id)}')" class="px-2.5 py-1.5 rounded-full bg-sky-500/12 text-sky-700 dark:text-sky-300 font-bold text-[10.5px]">Ruta</button>
            </div>
          </div>`;
      })
      .join('');
  }

  if (matchingClients.length) {
    html += `<p class="text-[10px] font-bold uppercase tracking-wider text-slate-400 px-1 pt-1">Clientes en mapa</p>`;
    html += matchingClients
      .map(
        (c) => `
      <div onclick="window.focusAdminMapPoint(${Number(c.lat)}, ${Number(c.lng)})" class="cursor-pointer bg-white dark:bg-[#121214] px-3 py-2 rounded-2xl border border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2">
        <div class="min-w-0">
          <p class="text-xs font-bold text-slate-900 dark:text-white truncate">${esc(c.name)}</p>
          <p class="text-[10px] text-slate-500 truncate">${esc(c.address || 'Sin dirección')}</p>
        </div>
        <button type="button" onclick="event.stopPropagation(); window.openClientDetail && window.openClientDetail('${esc(c.id)}')" class="px-2.5 py-1 rounded-full bg-slate-100 dark:bg-white/10 text-xs font-bold text-slate-700 dark:text-slate-200 shrink-0">Ver ficha</button>
      </div>`
      )
      .join('');
  }

  listEl.innerHTML =
    html ||
    '<div class="bg-white dark:bg-[#121214] p-5 rounded-2xl border border-slate-200/80 dark:border-white/10 text-center text-xs text-slate-400">No hay resultados en el mapa para esta búsqueda.</div>';
}

window.focusAdminMapPoint = function (lat, lng, userId = null) {
  initOrResizeAdminMap();
  if (adminMapInstance && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))) {
    adminMapInstance.flyTo({ center: [Number(lng), Number(lat)], zoom: 16, essential: true });
  }
  if (userId) {
    const m = adminCollectorMarkers.find((x) => x._pfUserId === userId);
    if (m && typeof m.togglePopup === 'function') {
      try {
        m.togglePopup();
      } catch {}
    }
  }
};

function drawAdminLiveMarkers(focusUserId = null, fit = false) {
  const map = adminMapInstance;
  const maplibregl = window.maplibregl;
  if (!map || !maplibregl) return;

  clearAdminCollectorMarkers();
  const bounds = new maplibregl.LngLatBounds();
  let focusCoords = null;
  let markersAdded = 0;

  adminLocationsCache.forEach((loc) => {
    if (loc.lat === null || loc.lng === null) return;
    markersAdded++;
    bounds.extend([loc.lng, loc.lat]);
    if (focusUserId && loc.user_id === focusUserId) {
      focusCoords = [loc.lng, loc.lat];
    }

    const agoText = formatMinutesAgo(loc.minutes_ago, loc.updated_at);
    const shortName = String(loc.full_name || loc.username || 'Cobrador').split(/\s+/).slice(0, 2).join(' ');

    const el = document.createElement('div');
    el.className = 'flex items-center gap-1.5 px-2.5 py-1 rounded-full shadow-lg border cursor-pointer transition active:scale-95';
    el.style.cssText = loc.is_live
      ? 'background:rgba(16,185,129,0.95);color:#fff;border-color:rgba(255,255,255,0.85);font-size:11px;font-weight:800;white-space:nowrap;'
      : 'background:rgba(51,65,85,0.92);color:#e2e8f0;border-color:rgba(255,255,255,0.45);font-size:11px;font-weight:700;white-space:nowrap;';
    el.innerHTML = `
      <span style="width:8px;height:8px;border-radius:9999px;background:${loc.is_live ? '#bbf7d0' : '#f59e0b'};display:inline-block;"></span>
      <span>${esc(shortName)}</span>
      <span style="opacity:.85;font-size:10px;font-weight:600;">· ${esc(agoText)}</span>
    `;

    const popupHtml = `
      <div class="min-w-[200px] space-y-2 text-xs">
        <div>
          <p class="font-extrabold text-slate-900 dark:text-white">${esc(loc.full_name)}</p>
          <p class="text-[10.5px] text-slate-500 dark:text-slate-300">@${esc(loc.username)} · ${esc(agoText)}</p>
        </div>
        <div class="grid grid-cols-2 gap-1.5">
          <button type="button" onclick="window.openAdminCollectorDetail('${esc(loc.user_id)}')"
            class="bg-emerald-600 text-white font-bold py-1.5 px-2 rounded-full text-[10.5px]">Ver ficha</button>
          <button type="button" onclick="window.openCollectorTrailToday('${esc(loc.user_id)}')"
            class="bg-sky-600 text-white font-bold py-1.5 px-2 rounded-full text-[10.5px]">Recorrido</button>
        </div>
      </div>
    `;

    const popup = new maplibregl.Popup({ offset: 16, closeButton: false, className: 'lg-map-popup' }).setHTML(popupHtml);
    const marker = new maplibregl.Marker({ element: el, anchor: 'bottom' }).setLngLat([loc.lng, loc.lat]).setPopup(popup).addTo(map);
    marker._pfUserId = loc.user_id;
    adminCollectorMarkers.push(marker);
  });

  if (focusCoords) {
    map.flyTo({ center: focusCoords, zoom: 16, essential: true });
  } else if (fit && markersAdded > 0) {
    map.fitBounds(bounds, { padding: 50, maxZoom: 15, animate: true });
  }
}

async function refreshAdminLiveMap(showFeedback = false, focusUserId = null) {
  const user = getStoredUser();
  if (!user || user.role !== 'admin') return;
  initOrResizeAdminMap();
  clearAdminTrailVisuals();
  try {
    const res = await cfRequest('/api/admin/locations', { timeoutMs: 8000 });
    adminLocationsCache = res.locations || [];
    drawAdminLiveMarkers(focusUserId, showFeedback || Boolean(focusUserId));
    renderAdminMapDynamicResults();

    const liveCount = adminLocationsCache.filter((l) => l.is_live).length;
    const withGps = adminLocationsCache.filter((l) => l.lat !== null && l.lng !== null).length;
    const pill = document.getElementById('admMapLastSyncPill');
    if (pill) {
      const hhmm = new Date().toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit' });
      pill.textContent = adminLiveEnabled
        ? `En Vivo · ${liveCount}/${withGps} activos (${hhmm})`
        : `Pausado · ${liveCount}/${withGps} activos`;
    }
    if (showFeedback) {
      toast(withGps > 0 ? `Mapa actualizado: ${withGps} cobrador(es) (${liveCount} en vivo)` : 'Aún ningún cobrador reportó GPS.', 'info');
    }
  } catch (err) {
    if (showFeedback) toast(err.message || 'No se pudo actualizar el mapa.', 'error');
  }
}

export async function refreshAdminCollectorPins(btnEl = null, focusUserId = null) {
  await refreshAdminLiveMap(Boolean(btnEl), focusUserId);
}

function populateAdminHistoryCollectors() {
  const sel = document.getElementById('admHistCollectorSelect');
  const dateInp = document.getElementById('admHistDateInput');
  if (dateInp && !dateInp.value) {
    dateInp.value = todayPeruYmd();
    dateInp.max = todayPeruYmd();
  }
  if (!sel) return;
  const prev = sel.value;
  sel.innerHTML = adminCollectorsCache.length
    ? adminCollectorsCache.map((c) => `<option value="${esc(c.id)}">${esc(c.full_name)}</option>`).join('')
    : '<option value="">Sin cobradores</option>';
  if (prev && adminCollectorsCache.some((c) => c.id === prev)) sel.value = prev;
}

function setAdminMapMode(mode) {
  adminMapMode = mode;
  document.querySelectorAll('.adm-mapmode-btn').forEach((b) => {
    const active = b.dataset.admMapmode === mode;
    b.className = active
      ? 'adm-mapmode-btn px-2.5 py-1 rounded-full text-[10.5px] font-bold bg-emerald-600 text-white'
      : 'adm-mapmode-btn px-2.5 py-1 rounded-full text-[10.5px] font-bold text-slate-600 dark:text-slate-300';
  });
  document.getElementById('admMapLiveControls')?.classList.toggle('hidden', mode !== 'live');
  document.getElementById('admMapHistoryForm')?.classList.toggle('hidden', mode !== 'history');

  if (mode === 'live') {
    clearAdminTrailVisuals();
    refreshAdminLiveMap(false);
    startAdminLivePolling();
  } else {
    stopAdminLivePolling();
    clearAdminCollectorMarkers();
    populateAdminHistoryCollectors();
  }
}

async function loadAdminHistoryTrail() {
  const collectorId = document.getElementById('admHistCollectorSelect')?.value;
  const date = document.getElementById('admHistDateInput')?.value || todayPeruYmd();
  const from = document.getElementById('admHistFromTime')?.value || '07:00';
  const to = document.getElementById('admHistToTime')?.value || '20:00';
  if (!collectorId) return toast('Selecciona un cobrador.', 'error');

  initOrResizeAdminMap();
  clearAdminCollectorMarkers();
  clearAdminTrailVisuals();

  const btn = document.getElementById('btnAdmLoadHistoryTrail');
  if (btn) btn.disabled = true;
  try {
    const res = await cfRequest(
      `/api/admin/locations/history?collectorId=${encodeURIComponent(collectorId)}&date=${encodeURIComponent(date)}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`
    );
    const pts = res.points || [];
    const stops = res.stops || [];
    const map = adminMapInstance;
    const maplibregl = window.maplibregl;

    const sumBar = document.getElementById('admHistSummaryBar');
    if (sumBar) {
      sumBar.classList.remove('hidden');
      sumBar.innerHTML = `<span>${esc(res.collector?.full_name || 'Cobrador')} · ${esc(date)}</span><span>${res.totalKm || 0} km · ${pts.length} pts · ${stops.length} cobros</span>`;
    }

    // Also render stops list below map
    const listEl = document.getElementById('admMapResultsList');
    if (listEl) {
      listEl.innerHTML = stops.length
        ? stops
            .map(
              (s) => `
          <div onclick="${s.lat !== null && s.lng !== null ? `window.focusAdminMapPoint(${s.lat}, ${s.lng})` : ''}"
            class="cursor-pointer bg-white dark:bg-[#121214] px-3 py-2 rounded-2xl border border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2">
            <div class="min-w-0">
              <p class="text-xs font-bold text-slate-900 dark:text-white truncate">${esc(s.client_name)}</p>
              <p class="text-[10px] text-slate-500">Cobro ${esc(s.paid_time)} · ${esc(s.method)}</p>
            </div>
            <span class="text-xs font-black text-emerald-600 dark:text-emerald-400 tabular-nums shrink-0">${money(s.amount)}</span>
          </div>`
            )
            .join('')
        : '<div class="bg-white dark:bg-[#121214] p-4 rounded-2xl text-center text-xs text-slate-400">Sin cobros registrados en este rango horario.</div>';
    }

    if (!map || !maplibregl) return;
    const bounds = new maplibregl.LngLatBounds();
    let hasBounds = false;

    const drawTrailLayer = () => {
      if (pts.length >= 2) {
        const coords = pts.map((p) => [p.lng, p.lat]);
        if (map.getLayer('adm-trail-line')) map.removeLayer('adm-trail-line');
        if (map.getSource('adm-trail-src')) map.removeSource('adm-trail-src');
        map.addSource('adm-trail-src', {
          type: 'geojson',
          data: { type: 'Feature', geometry: { type: 'LineString', coordinates: coords } },
        });
        map.addLayer({
          id: 'adm-trail-line',
          type: 'line',
          source: 'adm-trail-src',
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': '#10b981', 'line-width': 4.5, 'line-opacity': 0.9 },
        });
      }
    };
    if (map.isStyleLoaded()) drawTrailLayer();
    else map.once('styledata', drawTrailLayer);

    if (pts.length > 0) {
      pts.forEach((p) => {
        bounds.extend([p.lng, p.lat]);
        hasBounds = true;
      });
      const mkBadge = (label, bg) => {
        const d = document.createElement('div');
        d.style.cssText = `background:${bg};color:#fff;padding:3px 9px;border-radius:9999px;font-size:10.5px;font-weight:800;border:2px solid #fff;box-shadow:0 4px 12px rgba(0,0,0,0.3);white-space:nowrap;`;
        d.textContent = label;
        return d;
      };
      adminTrailMarkers.push(new maplibregl.Marker({ element: mkBadge(`Inicio ${pts[0].time}`, '#0284c7'), anchor: 'bottom' }).setLngLat([pts[0].lng, pts[0].lat]).addTo(map));
      if (pts.length > 1) {
        const last = pts[pts.length - 1];
        adminTrailMarkers.push(new maplibregl.Marker({ element: mkBadge(`Fin ${last.time}`, '#059669'), anchor: 'bottom' }).setLngLat([last.lng, last.lat]).addTo(map));
      }
    }

    stops.forEach((s) => {
      if (s.lat === null || s.lng === null) return;
      bounds.extend([s.lng, s.lat]);
      hasBounds = true;
      const dot = document.createElement('div');
      dot.style.cssText = 'width:24px;height:24px;border-radius:9999px;background:#f59e0b;color:#fff;border:2px solid #fff;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:900;box-shadow:0 3px 10px rgba(0,0,0,0.28);';
      dot.textContent = 'S/';
      const popup = new maplibregl.Popup({ offset: 14, closeButton: false }).setHTML(`<div class="text-xs"><b>${esc(s.client_name)}</b><br/><span class="text-emerald-600 font-bold">${money(s.amount)}</span> · ${esc(s.paid_time)}</div>`);
      adminTrailMarkers.push(new maplibregl.Marker({ element: dot }).setLngLat([s.lng, s.lat]).setPopup(popup).addTo(map));
    });

    if (hasBounds) map.fitBounds(bounds, { padding: 50, maxZoom: 16, animate: true });
    else toast('No hay puntos GPS registrados en ese periodo.', 'info');
  } catch (err) {
    toast(err.message || 'Error consultando recorrido.', 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

window.openCollectorTrailToday = function (collectorId) {
  switchAdminEmpresaTab('mapa', false);
  setAdminMapMode('history');
  const sel = document.getElementById('admHistCollectorSelect');
  if (sel) sel.value = collectorId;
  const dt = document.getElementById('admHistDateInput');
  if (dt) dt.value = todayPeruYmd();
  loadAdminHistoryTrail();
};

/* ==================== TAB 5: BUSCADOR UNIVERSAL EMPRESA ==================== */

function renderAdminUniversalSearch() {
  const container = document.getElementById('admUniversalSearchResults');
  if (!container) return;
  const q = adminSearchQuery.trim().toLowerCase();
  const clearBtn = document.getElementById('btnAdmSearchClear');
  if (clearBtn) clearBtn.classList.toggle('hidden', !q);

  const data = hostHooks?.getAppData ? hostHooks.getAppData() : { clients: [], loans: [], payments: [] };
  const clients = data.clients || [];
  const loans = data.loans || [];
  const payments = data.payments || [];
  const cliMap = new Map(clients.map((c) => [c.id, c]));
  const colMap = new Map(adminCollectorsCache.map((c) => [c.id, c]));

  let html = '';

  // 1. Cobradores
  if (adminSearchFilter === 'todo' || adminSearchFilter === 'cobradores') {
    const matchedCols = adminCollectorsCache.filter((c) => !q || `${c.full_name} ${c.username} ${c.phone || ''}`.toLowerCase().includes(q)).slice(0, q ? 12 : 4);
    if (matchedCols.length) {
      html += `<p class="text-[10.5px] font-bold uppercase tracking-wider text-slate-400 px-1">Cobradores (${matchedCols.length})</p>`;
      html += matchedCols
        .map(
          (c) => `
        <div onclick="window.openAdminCollectorDetail('${esc(c.id)}')" class="cursor-pointer bg-white dark:bg-[#121214] px-3 py-2.5 rounded-2xl border border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2">
          <div class="flex items-center gap-2.5 min-w-0">
            <div class="w-9 h-9 rounded-full bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 font-black text-xs flex items-center justify-center shrink-0">${esc(getInitials(c.full_name))}</div>
            <div class="min-w-0">
              <p class="text-xs font-extrabold text-slate-900 dark:text-white truncate">${esc(c.full_name)}</p>
              <p class="text-[10.5px] text-slate-500">@${esc(c.username)} · ${c.client_count || 0} clientes</p>
            </div>
          </div>
          <span class="text-xs font-black text-emerald-600 dark:text-emerald-400 tabular-nums shrink-0">${money(c.collected_today)}</span>
        </div>`
        )
        .join('');
    }
  }

  // 2. Clientes
  if (adminSearchFilter === 'todo' || adminSearchFilter === 'clientes') {
    const matchedClients = clients
      .filter((c) => !q || `${c.name || ''} ${c.dni || ''} ${c.phone || ''} ${c.address || ''}`.toLowerCase().includes(q))
      .slice(0, q ? 15 : 5);
    if (matchedClients.length) {
      html += `<p class="text-[10.5px] font-bold uppercase tracking-wider text-slate-400 px-1 pt-1">Clientes (${matchedClients.length})</p>`;
      html += matchedClients
        .map((c) => {
          const owner = c.assignedCollectorId ? colMap.get(c.assignedCollectorId) : null;
          return `
            <div onclick="window.openClientDetail && window.openClientDetail('${esc(c.id)}')" class="cursor-pointer bg-white dark:bg-[#121214] px-3 py-2.5 rounded-2xl border border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2.5">
              <div class="flex items-center gap-2.5 min-w-0">
                ${renderClientAvatarHtml(c)}
                <div class="min-w-0">
                  <p class="text-xs font-extrabold text-slate-900 dark:text-white truncate">${esc(c.name)}</p>
                  <p class="text-[10.5px] text-slate-500 truncate">${c.dni ? `DNI ${esc(c.dni)} · ` : ''}${esc(owner ? owner.full_name : 'Sin asignar')}</p>
                </div>
              </div>
              <span class="px-2.5 py-1 rounded-full bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-bold text-[10.5px] shrink-0">Ver ficha</span>
            </div>`;
        })
        .join('');
    }
  }

  // 3. Préstamos
  if (adminSearchFilter === 'todo' || adminSearchFilter === 'prestamos') {
    const matchedLoans = loans
      .filter((l) => {
        const cl = cliMap.get(l.clientId);
        return !q || `${cl?.name || ''} ${l.status} ${l.principal} ${l.total} ${l.startDate}`.toLowerCase().includes(q);
      })
      .slice(0, q ? 12 : 4);
    if (matchedLoans.length) {
      html += `<p class="text-[10.5px] font-bold uppercase tracking-wider text-slate-400 px-1 pt-1">Préstamos (${matchedLoans.length})</p>`;
      html += matchedLoans
        .map((l) => {
          const cl = cliMap.get(l.clientId);
          const rem = Math.max(0, Number(l.total || 0) - Number(l.paidAmount || 0));
          return `
            <div onclick="window.openClientDetail && window.openClientDetail('${esc(l.clientId)}', '${esc(l.id)}')" class="cursor-pointer bg-white dark:bg-[#121214] px-3 py-2.5 rounded-2xl border border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2">
              <div class="min-w-0">
                <p class="text-xs font-extrabold text-slate-900 dark:text-white truncate">${esc(cl?.name || 'Cliente')}</p>
                <p class="text-[10.5px] text-slate-500">${esc(l.startDate)} · Cuota ${money(l.dailyQuota)} · ${esc(l.status)}</p>
              </div>
              <div class="text-right shrink-0">
                <p class="text-xs font-black text-slate-900 dark:text-white tabular-nums">${money(rem)}</p>
                <p class="text-[9.5px] text-slate-400">saldo</p>
              </div>
            </div>`;
        })
        .join('');
    }
  }

  // 4. Pagos / Registros
  if (adminSearchFilter === 'todo' || adminSearchFilter === 'pagos') {
    const matchedPays = payments
      .filter((p) => {
        const cl = cliMap.get(p.clientId);
        return !q || `${cl?.name || ''} ${p.method} ${p.amount} ${p.date} ${p.note || ''}`.toLowerCase().includes(q);
      })
      .slice(0, q ? 12 : 4);
    if (matchedPays.length) {
      html += `<p class="text-[10.5px] font-bold uppercase tracking-wider text-slate-400 px-1 pt-1">Pagos recientes (${matchedPays.length})</p>`;
      html += matchedPays
        .map((p) => {
          const cl = cliMap.get(p.clientId);
          return `
            <div onclick="window.openClientDetail && window.openClientDetail('${esc(p.clientId)}')" class="cursor-pointer bg-white dark:bg-[#121214] px-3 py-2.5 rounded-2xl border border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2">
              <div class="min-w-0">
                <p class="text-xs font-bold text-slate-900 dark:text-white truncate">${esc(cl?.name || 'Cliente')}</p>
                <p class="text-[10.5px] text-slate-500">${esc(p.date)} ${esc(p.time || '')} · ${esc(p.method)}</p>
              </div>
              <span class="text-xs font-black text-emerald-600 dark:text-emerald-400 tabular-nums shrink-0">${money(p.amount)}</span>
            </div>`;
        })
        .join('');
    }
  }

  container.innerHTML =
    html || '<div class="bg-white dark:bg-[#121214] p-6 rounded-2xl border border-slate-200/80 dark:border-white/10 text-center text-xs text-slate-400">Sin coincidencias para tu búsqueda.</div>';
  icons();
}

/* ==================== FICHA DE COBRADOR (JERARQUÍA VISUAL + AUDITAR DENTRO) ==================== */

export async function openAdminCollectorDetail(collectorId) {
  const user = getStoredUser();
  if (!user || user.role !== 'admin') return;
  activeAdminDetailId = collectorId;
  activeAdminDetailTab = 'resumen';
  activeAdminDetailFilter = 'todos';
  document.getElementById('modalAdminCollectorDetail')?.classList.remove('hidden');
  document.getElementById('colDetBody').innerHTML = '<p class="text-center text-slate-400 py-8">Cargando ficha del cobrador...</p>';

  try {
    const [detail, colsRes] = await Promise.all([
      cfRequest(`/api/admin/collectors/${encodeURIComponent(collectorId)}/detail`),
      cfRequest('/api/admin/collectors'),
    ]);
    activeAdminDetailData = {
      detail,
      allCollectors: (colsRes.collectors || []).filter((c) => c.status === 'active' && c.id !== collectorId),
    };
    renderCollectorDetailBody();
  } catch (err) {
    document.getElementById('colDetBody').innerHTML = `<p class="text-center text-rose-500 py-8">${esc(err.message)}</p>`;
  }
}

function renderCollectorDetailBody() {
  if (!activeAdminDetailData) return;
  const { detail, allCollectors } = activeAdminDetailData;
  const c = detail.collector;
  const t = detail.todaySummary || {};
  const loc = detail.location;
  const audits = detail.audits || [];

  document.getElementById('colDetName').textContent = c.full_name;
  document.getElementById('colDetMeta').textContent = `@${c.username}${c.phone ? ` · ${c.phone}` : ''} · ${c.status === 'active' ? 'Activo' : 'Desactivado'}`;

  const locAgo = loc ? formatMinutesAgo(Math.max(0, Math.round((Date.now() - Number(loc.updated_at)) / 60000)), loc.updated_at) : 'Sin señal GPS';
  const filteredClients = (detail.clients || []).filter((cl) => (activeAdminDetailFilter === 'todos' ? true : cl.loan_status === activeAdminDetailFilter));

  const body = document.getElementById('colDetBody');
  body.innerHTML = `
    <!-- Clean 3-tab Segmented Bar inside Worker Ficha (includes Auditar!) -->
    <div class="grid grid-cols-3 gap-1 p-1 rounded-full bg-slate-100 dark:bg-white/10">
      <button type="button" data-coldet-tab="resumen" class="py-1.5 rounded-full text-[11px] font-bold transition ${activeAdminDetailTab === 'resumen' ? 'bg-white dark:bg-[#121214] text-slate-900 dark:text-white shadow-xs' : 'text-slate-500 dark:text-slate-400'}">Resumen</button>
      <button type="button" data-coldet-tab="clientes" class="py-1.5 rounded-full text-[11px] font-bold transition ${activeAdminDetailTab === 'clientes' ? 'bg-white dark:bg-[#121214] text-slate-900 dark:text-white shadow-xs' : 'text-slate-500 dark:text-slate-400'}">Clientes (${(detail.clients || []).length})</button>
      <button type="button" data-coldet-tab="auditar" class="py-1.5 rounded-full text-[11px] font-bold transition ${activeAdminDetailTab === 'auditar' ? 'bg-white dark:bg-[#121214] text-slate-900 dark:text-white shadow-xs' : 'text-slate-500 dark:text-slate-400'}">Auditar (${audits.length})</button>
    </div>

    ${
      activeAdminDetailTab === 'resumen'
        ? `
      <!-- KPI Hero Block -->
      <div class="bg-emerald-500/10 border border-emerald-500/20 rounded-2xl p-3.5 space-y-2">
        <div class="flex items-center justify-between">
          <span class="font-bold text-slate-700 dark:text-slate-200">Cobrado hoy (${t.payments_today || 0} pagos)</span>
          <span class="font-black text-emerald-600 dark:text-emerald-400">${t.effectiveness_pct || 0}% meta</span>
        </div>
        <div class="flex items-baseline justify-between">
          <span class="text-2xl font-black text-slate-900 dark:text-white tabular-nums">${money(t.collected_today)}</span>
          <span class="text-[11px] text-slate-500">Meta: <b class="tabular-nums">${money(t.daily_goal)}</b></span>
        </div>
        <div class="grid grid-cols-3 gap-2 text-center pt-1.5 border-t border-emerald-500/15">
          <div><p class="text-[10px] text-slate-500">Efectivo</p><p class="font-extrabold text-slate-900 dark:text-white tabular-nums">${money(t.cash_today)}</p></div>
          <div><p class="text-[10px] text-slate-500">Yape</p><p class="font-extrabold text-slate-900 dark:text-white tabular-nums">${money(t.yape_today)}</p></div>
          <div><p class="text-[10px] text-slate-500">Plin</p><p class="font-extrabold text-slate-900 dark:text-white tabular-nums">${money(t.plin_today)}</p></div>
        </div>
      </div>

      <!-- Visual Hierarchy Tier 1: Primary CTA -->
      <button type="button" id="btnColEditAll"
        class="w-full py-3 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-xs flex items-center justify-center gap-2 shadow-sm">
        <i data-lucide="key-round" class="w-4 h-4"></i> Gestor de Credenciales, PIN y Datos
      </button>

      <!-- Visual Hierarchy Tier 2: Secondary GPS Actions -->
      <div class="bg-slate-50 dark:bg-white/5 p-3 rounded-2xl border border-slate-200/80 dark:border-white/10 space-y-2">
        <div class="flex items-center justify-between text-[11px]">
          <span class="text-slate-500 dark:text-slate-300">Último GPS: <b class="text-slate-900 dark:text-white">${esc(locAgo)}</b></span>
          ${pinBadgeHtml(c.pin_status)}
        </div>
        <div class="grid grid-cols-2 gap-2">
          <button type="button" id="btnFocusColOnMap" ${!loc ? 'disabled' : ''}
            class="py-2 rounded-full bg-white dark:bg-white/10 border border-slate-200 dark:border-white/15 disabled:opacity-40 text-slate-800 dark:text-white font-bold text-[11px] flex items-center justify-center gap-1.5">
            <i data-lucide="radar" class="w-3.5 h-3.5 text-emerald-500"></i> Ver en Vivo
          </button>
          <button type="button" id="btnColViewTrailToday"
            class="py-2 rounded-full bg-white dark:bg-white/10 border border-slate-200 dark:border-white/15 text-slate-800 dark:text-white font-bold text-[11px] flex items-center justify-center gap-1.5">
            <i data-lucide="route" class="w-3.5 h-3.5 text-sky-500"></i> Recorrido hoy
          </button>
        </div>
      </div>

      <!-- Operational Forms -->
      <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
        <form id="colClosureForm" class="bg-slate-50 dark:bg-white/5 p-3 rounded-2xl border border-slate-200/80 dark:border-white/10 space-y-2">
          <p class="font-bold text-slate-800 dark:text-slate-100">Cuadrar Caja de Hoy</p>
          <input id="colClosureDelivered" type="number" step="0.50" min="0" value="${Number(t.collected_today || 0).toFixed(2)}" required
            class="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/15 text-xs font-bold dark:text-white" />
          <button type="submit" class="w-full bg-slate-900 dark:bg-white text-white dark:text-slate-900 font-bold py-2 rounded-full text-[11px]">Registrar Cuadre</button>
        </form>

        <form id="colReassignForm" class="bg-slate-50 dark:bg-white/5 p-3 rounded-2xl border border-slate-200/80 dark:border-white/10 space-y-2">
          <p class="font-bold text-slate-800 dark:text-slate-100">Transferir Toda su Ruta</p>
          <select id="colReassignTarget" class="w-full px-2.5 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/15 text-xs dark:text-white">
            <option value="">Cobrador destino...</option>
            ${allCollectors.map((x) => `<option value="${esc(x.id)}">${esc(x.full_name)}</option>`).join('')}
          </select>
          <button type="submit" class="w-full bg-indigo-600 text-white font-bold py-2 rounded-full text-[11px]">Transferir Ruta</button>
        </form>
      </div>

      <!-- Visual Hierarchy Tier 3: Separated Security / Danger Controls -->
      <div class="pt-2 border-t border-slate-200/70 dark:border-white/10 flex items-center justify-between gap-2">
        <button type="button" id="btnColResetPin" class="px-3 py-1.5 rounded-full bg-amber-500/12 text-amber-700 dark:text-amber-300 font-bold text-[11px]">Resetear PIN</button>
        <button type="button" id="btnColToggleStatus" class="px-3 py-1.5 rounded-full bg-rose-500/12 text-rose-600 dark:text-rose-300 font-bold text-[11px]">${c.status === 'active' ? 'Desactivar cuenta' : 'Reactivar cuenta'}</button>
      </div>
    `
        : activeAdminDetailTab === 'clientes'
        ? `
      <div class="flex items-center justify-between gap-2">
        <p class="font-bold text-slate-800 dark:text-slate-100">Clientes Asignados</p>
        <div class="flex gap-1">
          ${[
            ['todos', 'Todos'],
            ['al_dia', 'Al día'],
            ['mora', 'Mora'],
            ['pagado', 'Pagado'],
          ]
            .map(
              ([k, lbl]) =>
                `<button type="button" data-coldet-filter="${k}" class="px-2.5 py-1 rounded-full text-[10px] font-bold ${activeAdminDetailFilter === k ? 'bg-emerald-600 text-white' : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300'}">${lbl}</button>`
            )
            .join('')}
        </div>
      </div>
      <div class="space-y-1.5 max-h-72 overflow-y-auto">
        ${
          filteredClients.length
            ? filteredClients
                .map(
                  (cl) => `
            <div onclick="document.getElementById('modalAdminCollectorDetail').classList.add('hidden'); window.unlockBodyIfNoModals?.(); window.openClientDetail && window.openClientDetail('${esc(cl.id)}')"
              class="cursor-pointer bg-slate-50 dark:bg-white/5 px-3 py-2.5 rounded-xl border border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2">
              <div class="min-w-0">
                <p class="font-bold text-slate-900 dark:text-white truncate">${esc(cl.first_name)} ${esc(cl.last_name)}</p>
                <p class="text-[10px] text-slate-500">Saldo: ${money(cl.remaining)} · Cuota: ${money(cl.daily_quota)}</p>
              </div>
              <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${cl.loan_status === 'mora' ? 'bg-rose-500/15 text-rose-600' : cl.loan_status === 'al_dia' ? 'bg-emerald-500/15 text-emerald-600' : 'bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300'}">${esc(cl.loan_status)}</span>
            </div>`
                )
                .join('')
            : '<p class="text-slate-400 text-center py-6">Sin clientes en este filtro.</p>'
        }
      </div>
    `
        : `
      <div class="space-y-2">
        <div class="flex items-center justify-between">
          <p class="font-bold text-slate-800 dark:text-slate-100">Auditoría del Trabajador</p>
          <span class="text-[10px] text-slate-400">Últimos ${audits.length} eventos</span>
        </div>
        <div class="space-y-1.5 max-h-80 overflow-y-auto">
          ${
            audits.length
              ? audits
                  .map(
                    (a) => `
              <div class="bg-slate-50 dark:bg-white/5 p-3 rounded-xl border border-slate-200/80 dark:border-white/10">
                <div class="flex items-center justify-between gap-2">
                  <span class="font-extrabold text-[11px] text-slate-900 dark:text-white">${esc(a.action)}</span>
                  <span class="text-[10px] text-slate-400">${new Date(Number(a.created_at)).toLocaleString('es-PE')}</span>
                </div>
                <p class="text-[11px] text-slate-600 dark:text-slate-300 mt-0.5">${esc(a.detail || '')}</p>
                <p class="text-[10px] text-slate-400 mt-0.5">Ejecutado por: @${esc(a.username || 'sistema')}</p>
              </div>`
                  )
                  .join('')
              : '<p class="text-slate-400 text-center py-6">No hay eventos de auditoría registrados para este trabajador.</p>'
          }
        </div>
      </div>
    `
    }
  `;

  body.querySelectorAll('[data-coldet-tab]').forEach((b) => {
    b.addEventListener('click', () => {
      activeAdminDetailTab = b.dataset.coldetTab;
      renderCollectorDetailBody();
    });
  });

  body.querySelectorAll('[data-coldet-filter]').forEach((b) => {
    b.addEventListener('click', () => {
      activeAdminDetailFilter = b.dataset.coldetFilter;
      renderCollectorDetailBody();
    });
  });

  document.getElementById('btnFocusColOnMap')?.addEventListener('click', () => {
    document.getElementById('modalAdminCollectorDetail')?.classList.add('hidden');
    unlockBodySafe();
    switchAdminEmpresaTab('mapa', true);
    setAdminMapMode('live');
    setTimeout(() => refreshAdminLiveMap(false, c.id), 300);
  });

  document.getElementById('btnColViewTrailToday')?.addEventListener('click', () => {
    document.getElementById('modalAdminCollectorDetail')?.classList.add('hidden');
    unlockBodySafe();
    window.openCollectorTrailToday(c.id);
  });

  document.getElementById('btnColResetPin')?.addEventListener('click', () => {
    window.askConfirmAction?.(`¿Resetear el PIN de ${c.full_name}? Deberá crear un nuevo PIN (4–6 dígitos).`, async () => {
      await cfRequest(`/api/admin/collectors/${encodeURIComponent(c.id)}/reset-pin`, { method: 'POST' });
      toast('PIN reseteado y registrado en auditoría.');
      await openAdminCollectorDetail(c.id);
      loadAdminCollectorsList();
    });
  });

  document.getElementById('btnColEditAll')?.addEventListener('click', () => openEditCollectorSheet(c.id));

  document.getElementById('btnColToggleStatus')?.addEventListener('click', () => {
    const nextStatus = c.status === 'active' ? 'disabled' : 'active';
    window.askConfirmAction?.(
      nextStatus === 'disabled'
        ? `¿Desactivar a ${c.full_name}? Sus sesiones se cerrarán inmediatamente sin borrar historial.`
        : `¿Reactivar la cuenta de ${c.full_name}?`,
      async () => {
        await cfRequest(`/api/admin/collectors/${encodeURIComponent(c.id)}`, { method: 'PATCH', body: { status: nextStatus } });
        toast(nextStatus === 'disabled' ? 'Cobrador desactivado.' : 'Cobrador reactivado.');
        await openAdminCollectorDetail(c.id);
        loadAdminCollectorsList();
      }
    );
  });

  document.getElementById('colClosureForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const deliveredAmount = Number(document.getElementById('colClosureDelivered').value || 0);
    try {
      const res = await cfRequest('/api/admin/closures', { method: 'POST', body: { collectorId: c.id, deliveredAmount } });
      toast(`Cuadre guardado (Diferencia: ${money(res.diff)}).`);
      loadAdminOverviewData();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('colReassignForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const toCollectorId = document.getElementById('colReassignTarget').value;
    if (!toCollectorId) return toast('Selecciona un cobrador destino.', 'error');
    try {
      const res = await cfRequest('/api/admin/reassign', { method: 'POST', body: { fromCollectorId: c.id, toCollectorId } });
      toast(`Ruta transferida (${res.reassigned || 0} clientes).`);
      await openAdminCollectorDetail(c.id);
      if (hostHooks?.syncFromCloud) await hostHooks.syncFromCloud(false);
      renderAdminCarteraList();
    } catch (err) {
      toast(err.message, 'error');
    }
  });
  icons();
}

/* ==================== CREDENTIAL MANAGER & UNIVERSAL EDIT SHEETS ==================== */

function openCfEditSheet(title, html, onReady) {
  const sheet = document.getElementById('cfEditSheet');
  if (!sheet) return;
  document.getElementById('cfEditSheetHeading').textContent = title;
  const body = document.getElementById('cfEditSheetBody');
  body.innerHTML = html;
  sheet.classList.remove('hidden');
  icons();
  if (typeof onReady === 'function') onReady(body, () => closeCfEditSheet());
}

function closeCfEditSheet() {
  document.getElementById('cfEditSheet')?.classList.add('hidden');
  unlockBodySafe();
}

function generateQuickPassword(len = 8) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789';
  const arr = new Uint32Array(len);
  crypto.getRandomValues(arr);
  return Array.from(arr, (n) => chars[n % chars.length]).join('');
}

function showCredentialsShareSheet(roleLabel, fullName, username, password, phone = '', newPin = '') {
  const pinLine = newPin ? `\nPIN rápido: ${newPin}` : '';
  const text = `Prestafácil — Credenciales (${roleLabel})\nNombre: ${fullName}\nUsuario: ${username}${password ? `\nContraseña: ${password}` : ''}${pinLine}\nAcceso: ${window.location.origin}`;
  const waNum = cleanWaPhone(phone);
  const waUrl = waNum ? `https://wa.me/${waNum}?text=${encodeURIComponent(text)}` : `https://wa.me/?text=${encodeURIComponent(text)}`;

  openCfEditSheet(
    'Credenciales Listas para Enviar',
    `
      <div class="space-y-3.5">
        <div class="rounded-2xl bg-emerald-500/10 border border-emerald-500/25 p-3.5 space-y-1.5">
          <p class="text-[11px] font-bold text-emerald-700 dark:text-emerald-300">Guardado con cifrado PBKDF2-100k. Compártelo ahora:</p>
          <p class="text-xs text-slate-700 dark:text-slate-200"><b>Nombre:</b> ${esc(fullName)}</p>
          <p class="text-xs text-slate-700 dark:text-slate-200"><b>Usuario:</b> <code class="font-bold">${esc(username)}</code></p>
          ${password ? `<p class="text-xs text-slate-700 dark:text-slate-200"><b>Contraseña:</b> <code class="font-black text-emerald-700 dark:text-emerald-300 text-sm">${esc(password)}</code></p>` : ''}
          ${newPin ? `<p class="text-xs text-slate-700 dark:text-slate-200"><b>PIN:</b> <code class="font-black text-sky-600 dark:text-sky-400 text-sm">${esc(newPin)}</code></p>` : ''}
          ${waNum ? `<p class="text-[10.5px] text-slate-500">WhatsApp destino: +${esc(waNum)}</p>` : ''}
        </div>
        <div class="grid grid-cols-2 gap-2">
          <button type="button" id="btnCopyNewCreds" class="py-2.5 rounded-full bg-slate-900 dark:bg-white text-white dark:text-slate-900 font-bold text-xs flex items-center justify-center gap-1.5">
            <i data-lucide="copy" class="w-3.5 h-3.5"></i> Copiar
          </button>
          <a href="${waUrl}" target="_blank" rel="noopener"
            class="py-2.5 rounded-full bg-emerald-600 text-white font-bold text-xs flex items-center justify-center gap-1.5">
            <i data-lucide="send" class="w-3.5 h-3.5"></i> WhatsApp
          </a>
        </div>
        <button type="button" id="btnDoneNewCreds" class="w-full py-2 text-xs font-bold text-slate-500 dark:text-slate-400">Listo</button>
      </div>
    `,
    (body, close) => {
      body.querySelector('#btnCopyNewCreds')?.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(text);
          toast('Credenciales copiadas al portapapeles.');
        } catch {
          toast('No se pudo copiar automáticamente.', 'info');
        }
      });
      body.querySelector('#btnDoneNewCreds')?.addEventListener('click', close);
    }
  );
}

window.openEditCollectorSheet = function (collectorId) {
  const c = adminCollectorsCache.find((x) => x.id === collectorId) || activeAdminDetailData?.detail?.collector;
  if (!c) return toast('No se encontró la información del cobrador.', 'error');

  openCfEditSheet(
    'Gestor de Credenciales · Cobrador',
    `
      <form id="editCollectorSheetForm" class="space-y-3">
        <!-- Credential Status Box (PBKDF2 non-recoverable hash transparency) -->
        <div class="rounded-2xl bg-slate-50 dark:bg-white/5 border border-slate-200/80 dark:border-white/10 p-3 space-y-1">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[11px] font-extrabold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
              <i data-lucide="shield-check" class="w-3.5 h-3.5 text-emerald-500"></i> Clave cifrada (PBKDF2-100k)
            </span>
            ${pinBadgeHtml(c.pin_status)}
          </div>
          <p class="text-[10.5px] text-slate-500 dark:text-slate-400">
            Última rotación de clave: <b>${esc(formatRotationDate(c.password_updated_at || c.created_at))}</b> · Por seguridad no se descifra la clave anterior; puedes generar una nueva y enviarla por WhatsApp.
          </p>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Nombre completo</label>
            <input id="edColFullName" type="text" required value="${esc(c.full_name)}"
              class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white" />
          </div>
          <div class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">WhatsApp (envío de acceso)</label>
            <input id="edColPhone" type="tel" value="${esc(c.phone || '')}" placeholder="Ej: 987654321"
              class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white" />
          </div>
        </div>

        <div class="space-y-1">
          <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Usuario de acceso (@username)</label>
          <input id="edColUsername" type="text" required value="${esc(c.username)}"
            class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white" />
        </div>

        <div class="space-y-1">
          <div class="flex items-center justify-between">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Nueva contraseña (opcional)</label>
            <button type="button" id="btnGenColPass" class="text-[10.5px] font-bold text-emerald-600 dark:text-emerald-400">Regenerar segura</button>
          </div>
          <div class="relative">
            <input id="edColNewPass" type="password" minlength="6" placeholder="Dejar vacío para conservar actual"
              class="w-full pl-3 pr-10 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white" />
            <button type="button" id="btnToggleColPassEye" aria-label="Mostrar contraseña"
              class="absolute right-1.5 top-1/2 -translate-y-1/2 w-8 h-8 rounded-lg flex items-center justify-center text-slate-500">
              <i data-lucide="eye" class="w-4 h-4"></i>
            </button>
          </div>
        </div>

        <div class="grid grid-cols-2 gap-2.5">
          <div class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Nuevo PIN (4–6 dígitos)</label>
            <input id="edColNewPin" type="text" inputmode="numeric" pattern="\\d{4,6}" maxlength="6" placeholder="Opcional (ej. 2468)"
              class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold tracking-widest dark:text-white" />
          </div>
          <div class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Estado de cuenta</label>
            <select id="edColStatus" class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold dark:text-white">
              <option value="active" ${c.status === 'active' ? 'selected' : ''}>Activo</option>
              <option value="disabled" ${c.status !== 'active' ? 'selected' : ''}>Desactivado</option>
            </select>
          </div>
        </div>

        <label class="flex items-center gap-2 text-[11px] font-semibold text-amber-700 dark:text-amber-300 cursor-pointer">
          <input id="edColResetPin" type="checkbox" class="w-4 h-4 accent-amber-500 rounded" />
          <span>Borrar PIN actual (obligar a crear nuevo PIN)</span>
        </label>

        <label class="flex items-start gap-2 rounded-xl bg-emerald-500/10 border border-emerald-500/20 p-2.5 text-[11px] font-bold text-emerald-800 dark:text-emerald-200 cursor-pointer">
          <input id="edColConfirmSave" type="checkbox" required class="w-4 h-4 mt-0.5 accent-emerald-600 rounded shrink-0" />
          <span>Confirmo guardar los cambios de perfil y credenciales de este colaborador.</span>
        </label>

        <button type="submit" class="w-full py-3 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs shadow-sm">
          Guardar y Confirmar
        </button>
      </form>
    `,
    (body, close) => {
      const pwInput = body.querySelector('#edColNewPass');
      body.querySelector('#btnToggleColPassEye')?.addEventListener('click', () => {
        pwInput.type = pwInput.type === 'password' ? 'text' : 'password';
      });
      body.querySelector('#btnGenColPass')?.addEventListener('click', () => {
        pwInput.value = generateQuickPassword(8);
        pwInput.type = 'text';
      });

      body.querySelector('#editCollectorSheetForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!body.querySelector('#edColConfirmSave').checked) {
          return toast('Marca la casilla de confirmación antes de guardar.', 'info');
        }
        const fullName = body.querySelector('#edColFullName').value.trim();
        const phone = body.querySelector('#edColPhone').value.trim();
        const username = body.querySelector('#edColUsername').value.trim();
        const newPin = body.querySelector('#edColNewPin').value.trim();
        const pw = pwInput.value;

        const payload = { fullName, phone, username, status: body.querySelector('#edColStatus').value };
        if (pw) payload.newPassword = pw;
        if (newPin) payload.newPin = newPin;
        else if (body.querySelector('#edColResetPin').checked) payload.resetPin = true;

        try {
          await cfRequest(`/api/admin/collectors/${encodeURIComponent(c.id)}`, { method: 'PATCH', body: payload });
          toast('Colaborador actualizado correctamente.');
          close();
          await loadAdminCollectorsList();
          if (activeAdminDetailId === c.id && !document.getElementById('modalAdminCollectorDetail')?.classList.contains('hidden')) {
            await openAdminCollectorDetail(c.id);
          }
          renderAdminCarteraList();
          if (pw || newPin) {
            showCredentialsShareSheet('Cobrador', fullName, username, pw, phone, newPin);
          }
        } catch (err) {
          toast(err.message || 'No se pudo actualizar el colaborador.', 'error');
        }
      });
    }
  );
};

window.openReassignSingleClientSheet = function (clientId) {
  const data = hostHooks?.getAppData ? hostHooks.getAppData() : { clients: [] };
  const client = (data.clients || []).find((c) => c.id === clientId);
  if (!client) return;
  const activeCols = adminCollectorsCache.filter((c) => c.status === 'active');
  if (!activeCols.length) return toast('Primero crea al menos un cobrador activo.', 'info');

  openCfEditSheet(
    'Reasignar Cliente',
    `
      <form id="reassignSingleForm" class="space-y-3">
        <div class="bg-slate-50 dark:bg-white/5 p-3 rounded-2xl">
          <p class="font-extrabold text-sm text-slate-900 dark:text-white">${esc(client.name || `${client.firstName} ${client.lastName}`)}</p>
          <p class="text-[11px] text-slate-500">Elige el nuevo cobrador responsable:</p>
        </div>
        <select id="reassignSingleTarget" required class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold dark:text-white">
          ${activeCols
            .map((c) => `<option value="${esc(c.id)}" ${client.assignedCollectorId === c.id ? 'selected' : ''}>${esc(c.full_name)} (@${esc(c.username)})</option>`)
            .join('')}
        </select>
        <button type="submit" class="w-full py-3 rounded-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs">
          Confirmar reasignación
        </button>
      </form>
    `,
    (body, close) => {
      body.querySelector('#reassignSingleForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const toCollectorId = body.querySelector('#reassignSingleTarget').value;
        try {
          await cfRequest('/api/admin/reassign', { method: 'POST', body: { clientId, toCollectorId } });
          toast('Cliente reasignado correctamente.');
          close();
          if (hostHooks?.syncFromCloud) await hostHooks.syncFromCloud(false);
          await loadAdminCollectorsList();
          renderAdminCarteraList();
        } catch (err) {
          toast(err.message || 'No se pudo reasignar.', 'error');
        }
      });
    }
  );
};

/* ==================== SUPERADMIN DASHBOARD (WITH CITY SELECTOR & CREDENTIAL MANAGER) ==================== */

export async function openSuperadminDashboard() {
  const user = getStoredUser();
  if (!user || user.role !== 'superadmin') return;
  exitAdminEmpresaMode();
  document.getElementById('supUserMeta').textContent = `@${user.username} · Control Global`;
  document.getElementById('superadminOverlay')?.classList.remove('hidden');
  switchSuperadminTab(supActiveTab || 'empresas');
  await refreshSuperadminData();
  icons();
}

function switchSuperadminTab(tab) {
  supActiveTab = tab;
  document.querySelectorAll('.sup-tab-btn').forEach((b) => {
    const active = b.dataset.supTab === tab;
    b.className = active
      ? 'sup-tab-btn px-4 py-2 rounded-full text-xs font-bold bg-emerald-600 text-white shrink-0'
      : 'sup-tab-btn px-4 py-2 rounded-full text-xs font-bold bg-white dark:bg-[#121214] border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 shrink-0';
  });
  ['empresas', 'admins', 'superadmins'].forEach((t) => {
    const el = document.getElementById('supPanel-' + t);
    if (!el) return;
    el.classList.toggle('hidden', t !== tab);
    if (t === tab) {
      el.classList.remove('lg-tab-enter');
      void el.offsetWidth;
      el.classList.add('lg-tab-enter');
    }
  });
}

async function refreshSuperadminData() {
  try {
    const [cmpRes, healthRes, admRes, supRes] = await Promise.all([
      cfRequest('/api/super/companies'),
      cfRequest('/api/super/health'),
      cfRequest('/api/super/admins'),
      cfRequest('/api/super/superadmins'),
    ]);
    supCompaniesCache = cmpRes.companies || [];
    supAdminsCache = admRes.admins || [];
    supSuperadminsCache = supRes.superadmins || [];

    const st = healthRes.stats || {};
    const hg = document.getElementById('supHealthGrid');
    if (hg) {
      hg.innerHTML = `
        <div class="bg-white dark:bg-[#121214] p-3.5 rounded-2xl border border-slate-200/80 dark:border-white/10">
          <p class="text-[11px] font-semibold text-slate-500">Empresas</p><p class="text-xl font-black text-slate-900 dark:text-white tabular-nums">${st.total_companies || 0}</p>
        </div>
        <div class="bg-white dark:bg-[#121214] p-3.5 rounded-2xl border border-slate-200/80 dark:border-white/10">
          <p class="text-[11px] font-semibold text-slate-500">Activas</p><p class="text-xl font-black text-emerald-600 tabular-nums">${st.active_companies || 0}</p>
        </div>
        <div class="bg-white dark:bg-[#121214] p-3.5 rounded-2xl border border-slate-200/80 dark:border-white/10">
          <p class="text-[11px] font-semibold text-slate-500">Suspendidas</p><p class="text-xl font-black text-rose-600 tabular-nums">${st.suspended_companies || 0}</p>
        </div>
        <div class="bg-white dark:bg-[#121214] p-3.5 rounded-2xl border border-slate-200/80 dark:border-white/10">
          <p class="text-[11px] font-semibold text-slate-500">Usuarios</p><p class="text-xl font-black text-indigo-600 tabular-nums">${st.total_users || 0}</p>
        </div>
      `;
    }

    const newAdmCmpSel = document.getElementById('supNewAdmCompany');
    if (newAdmCmpSel) {
      newAdmCmpSel.innerHTML = supCompaniesCache.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
    }
    const filterCmpSel = document.getElementById('supFilterAdminCompany');
    if (filterCmpSel) {
      filterCmpSel.innerHTML =
        `<option value="todos">Todas las empresas</option>` +
        supCompaniesCache.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
      filterCmpSel.value = supAdminFilterCompanyId;
    }

    renderSuperCompaniesList();
    renderSuperAdminsList();
    renderSuperSuperadminsList();
    icons();
  } catch (err) {
    toast(err.message || 'Error cargando panel superadmin', 'error');
  }
}

function renderSuperCompaniesList() {
  const listEl = document.getElementById('supCompaniesList');
  if (!listEl) return;
  listEl.innerHTML = supCompaniesCache.length
    ? supCompaniesCache
        .map((cmp) => {
          const cmpAdmins = supAdminsCache.filter((a) => a.company_id === cmp.id);
          return `
        <div class="bg-white dark:bg-[#121214] p-4 rounded-3xl border border-slate-200/80 dark:border-white/10 space-y-3">
          <div class="flex items-start justify-between gap-2">
            <div class="min-w-0">
              <div class="flex items-center gap-2 flex-wrap">
                <p class="font-extrabold text-sm text-slate-900 dark:text-white truncate">${esc(cmp.name)}</p>
                <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${cmp.status === 'active' ? 'bg-emerald-500/15 text-emerald-600' : 'bg-rose-500/15 text-rose-600'}">${cmp.status === 'active' ? 'Activa' : 'Suspendida'}</span>
                <span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-500/12 text-sky-600 dark:text-sky-300">${esc(cmp.city || 'Lima')}</span>
              </div>
              <p class="text-[11px] text-slate-500 dark:text-slate-400 mt-1 tabular-nums">
                Cobradores: <b>${cmp.collector_count || cmp.collectors_count || 0}/${cmp.max_collectors}</b> · Nube: <b>${((cmp.storage_bytes || 0) / (1024 * 1024)).toFixed(1)}/${cmp.storage_limit_mb} MB</b> · Admins: <b>${cmpAdmins.length}</b>
              </p>
            </div>
          </div>
          <div class="grid grid-cols-3 gap-1.5 pt-2 border-t border-slate-100 dark:border-white/10">
            <button type="button" onclick="window.openEditCompanySheet('${esc(cmp.id)}')"
              class="py-2 rounded-full bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-slate-100 font-bold text-[11px] flex items-center justify-center gap-1">
              <i data-lucide="pencil" class="w-3.5 h-3.5"></i> Editar
            </button>
            <button type="button" onclick="window.openCompanyAdminsTab('${esc(cmp.id)}')"
              class="py-2 rounded-full bg-indigo-500/12 text-indigo-700 dark:text-indigo-300 font-bold text-[11px] flex items-center justify-center gap-1">
              <i data-lucide="key-round" class="w-3.5 h-3.5"></i> Admins (${cmpAdmins.length})
            </button>
            <button type="button" data-sup-toggle="${esc(cmp.id)}" data-sup-next="${cmp.status === 'active' ? 'suspended' : 'active'}"
              class="py-2 rounded-full font-bold text-[11px] ${cmp.status === 'active' ? 'bg-rose-500/15 text-rose-600 dark:text-rose-300' : 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-300'}">
              ${cmp.status === 'active' ? 'Suspender' : 'Reactivar'}
            </button>
          </div>
        </div>`;
        })
        .join('')
    : '<p class="text-center text-xs text-slate-400 py-4">No hay empresas registradas.</p>';

  listEl.querySelectorAll('[data-sup-toggle]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await cfRequest(`/api/super/companies/${encodeURIComponent(btn.dataset.supToggle)}`, {
          method: 'PATCH',
          body: { status: btn.dataset.supNext },
        });
        toast('Estado de empresa actualizado.');
        refreshSuperadminData();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
}

function renderSuperAdminsList() {
  const listEl = document.getElementById('supAdminsList');
  if (!listEl) return;
  const rows = supAdminFilterCompanyId === 'todos' ? supAdminsCache : supAdminsCache.filter((a) => a.company_id === supAdminFilterCompanyId);

  listEl.innerHTML = rows.length
    ? rows
        .map(
          (a) => `
        <div class="bg-white dark:bg-[#121214] p-3.5 rounded-2xl border border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2.5">
          <div class="min-w-0">
            <div class="flex items-center gap-1.5 flex-wrap">
              <p class="font-extrabold text-sm text-slate-900 dark:text-white truncate">${esc(a.full_name)}</p>
              ${pinBadgeHtml(a.pin_status)}
              ${a.status !== 'active' ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/15 text-rose-600">Desactivado</span>' : ''}
            </div>
            <p class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">@${esc(a.username)} · <b>${esc(a.company_name || 'Sin empresa')}</b></p>
          </div>
          <button type="button" onclick="window.openEditAdminSheet('${esc(a.id)}')"
            class="px-3.5 py-2 rounded-full bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-slate-100 font-bold text-xs shrink-0 flex items-center gap-1">
            <i data-lucide="key-round" class="w-3.5 h-3.5"></i> Editar
          </button>
        </div>`
        )
        .join('')
    : '<p class="text-center text-xs text-slate-400 py-4">No hay administradores en este filtro.</p>';
  icons();
}

function renderSuperSuperadminsList() {
  const listEl = document.getElementById('supSuperadminsList');
  if (!listEl) return;
  listEl.innerHTML = supSuperadminsCache.length
    ? supSuperadminsCache
        .map(
          (s) => `
        <div class="bg-white dark:bg-[#121214] p-3.5 rounded-2xl border border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2.5">
          <div class="min-w-0">
            <div class="flex items-center gap-1.5 flex-wrap">
              <p class="font-extrabold text-sm text-slate-900 dark:text-white truncate">${esc(s.full_name)}</p>
              ${s.is_self ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-indigo-500/15 text-indigo-600 dark:text-indigo-300">Tú</span>' : ''}
              ${pinBadgeHtml(s.pin_status)}
              ${s.status !== 'active' ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/15 text-rose-600">Desactivado</span>' : ''}
            </div>
            <p class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">@${esc(s.username)} · Superadmin Global</p>
          </div>
          <button type="button" onclick="window.openEditSuperadminSheet('${esc(s.id)}')"
            class="px-3.5 py-2 rounded-full bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-slate-100 font-bold text-xs shrink-0 flex items-center gap-1">
            <i data-lucide="pencil" class="w-3.5 h-3.5"></i> Editar
          </button>
        </div>`
        )
        .join('')
    : '<p class="text-center text-xs text-slate-400 py-4">No hay otros superadmins registrados.</p>';
  icons();
}

window.openCompanyAdminsTab = function (companyId) {
  supAdminFilterCompanyId = companyId;
  const sel = document.getElementById('supFilterAdminCompany');
  if (sel) sel.value = companyId;
  const createSel = document.getElementById('supNewAdmCompany');
  if (createSel) createSel.value = companyId;
  switchSuperadminTab('admins');
  renderSuperAdminsList();
};

window.openEditCompanySheet = function (companyId) {
  const cmp = supCompaniesCache.find((c) => c.id === companyId);
  if (!cmp) return;
  const primaryAdm = supAdminsCache.find((a) => a.company_id === cmp.id);
  openCfEditSheet(
    'Editar Perfil de Empresa',
    `
      <form id="editCompanyForm" class="space-y-3">
        <div class="space-y-1">
          <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Nombre de la empresa</label>
          <input id="edCmpName" type="text" required value="${esc(cmp.name)}"
            class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white" />
        </div>
        <div class="space-y-1">
          <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Ciudad de la empresa (mapa offline inicial)</label>
          <select id="edCmpCity" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold dark:text-white">
            ${cityOptionsHtml(cmp.city || 'Lima')}
          </select>
        </div>
        <div class="grid grid-cols-2 gap-2.5">
          <div class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Límite de cobradores</label>
            <input id="edCmpMaxCol" type="number" min="1" max="500" required value="${Number(cmp.max_collectors || 10)}"
              class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold dark:text-white" />
          </div>
          <div class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Nube R2 (MB)</label>
            <input id="edCmpMaxMb" type="number" min="50" max="100000" required value="${Number(cmp.storage_limit_mb || 500)}"
              class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold dark:text-white" />
          </div>
        </div>
        <div class="space-y-1">
          <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Estado de la empresa</label>
          <select id="edCmpStatus" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold dark:text-white">
            <option value="active" ${cmp.status === 'active' ? 'selected' : ''}>Activa</option>
            <option value="suspended" ${cmp.status !== 'active' ? 'selected' : ''}>Suspendida (revoca sesiones)</option>
          </select>
        </div>

        ${
          primaryAdm
            ? `
          <div class="rounded-2xl bg-slate-50 dark:bg-white/5 border border-slate-200/80 dark:border-white/10 p-3 space-y-2">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[11px] font-extrabold text-slate-800 dark:text-slate-100">Gestor de Credenciales · Admin Principal</span>
              ${pinBadgeHtml(primaryAdm.pin_status)}
            </div>
            <p class="text-[10.5px] text-slate-500">
              @${esc(primaryAdm.username)} · Clave cifrada PBKDF2-100k (rotación: <b>${esc(formatRotationDate(primaryAdm.password_updated_at || primaryAdm.created_at))}</b>)
            </p>
            <button type="button" id="btnJumpEditPrimaryAdmin" class="w-full py-2 rounded-full bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 font-bold text-[11px]">
              Gestionar contraseña, PIN (4–6) y WhatsApp del Admin
            </button>
          </div>
        `
            : ''
        }

        <label class="flex items-start gap-2 rounded-xl bg-emerald-500/10 border border-emerald-500/20 p-2.5 text-[11px] font-bold text-emerald-800 dark:text-emerald-200 cursor-pointer">
          <input id="edCmpConfirm" type="checkbox" required class="w-4 h-4 mt-0.5 accent-emerald-600 rounded shrink-0" />
          <span>Confirmo guardar los cambios de esta empresa.</span>
        </label>

        <button type="submit" class="w-full py-3 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs">
          Guardar cambios de empresa
        </button>
      </form>
    `,
    (body, close) => {
      body.querySelector('#btnJumpEditPrimaryAdmin')?.addEventListener('click', () => {
        if (primaryAdm) window.openEditAdminSheet(primaryAdm.id);
      });
      body.querySelector('#editCompanyForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const cityName = body.querySelector('#edCmpCity').value;
        const cm = findCityMeta(cityName);
        try {
          await cfRequest(`/api/super/companies/${encodeURIComponent(cmp.id)}`, {
            method: 'PATCH',
            body: {
              name: body.querySelector('#edCmpName').value.trim(),
              city: cm.name,
              cityLat: cm.lat,
              cityLng: cm.lng,
              maxCollectors: Number(body.querySelector('#edCmpMaxCol').value || 10),
              storageLimitMb: Number(body.querySelector('#edCmpMaxMb').value || 500),
              status: body.querySelector('#edCmpStatus').value,
            },
          });
          toast('Empresa actualizada correctamente.');
          close();
          refreshSuperadminData();
        } catch (err) {
          toast(err.message || 'Error actualizando empresa.', 'error');
        }
      });
    }
  );
};

window.openEditAdminSheet = function (adminId) {
  const adm = supAdminsCache.find((a) => a.id === adminId);
  if (!adm) return;
  openCfEditSheet(
    'Gestor de Credenciales · Admin Empresa',
    `
      <form id="editAdminForm" class="space-y-3">
        <div class="rounded-2xl bg-slate-50 dark:bg-white/5 border border-slate-200/80 dark:border-white/10 p-3 space-y-1">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[11px] font-extrabold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
              <i data-lucide="shield-check" class="w-3.5 h-3.5 text-emerald-500"></i> Clave cifrada (PBKDF2-100k)
            </span>
            ${pinBadgeHtml(adm.pin_status)}
          </div>
          <p class="text-[10.5px] text-slate-500 dark:text-slate-400">
            Última rotación: <b>${esc(formatRotationDate(adm.password_updated_at || adm.created_at))}</b> · Regenera y comparte por WhatsApp si olvidó su acceso.
          </p>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Nombre completo</label>
            <input id="edAdmFullName" type="text" required value="${esc(adm.full_name)}"
              class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white" />
          </div>
          <div class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">WhatsApp (envío acceso)</label>
            <input id="edAdmPhone" type="tel" value="${esc(adm.phone || '')}" placeholder="Ej: 987654321"
              class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white" />
          </div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Usuario (@username)</label>
            <input id="edAdmUsername" type="text" required value="${esc(adm.username)}"
              class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white" />
          </div>
          <div class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Empresa asignada</label>
            <select id="edAdmCompany" class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold dark:text-white">
              ${supCompaniesCache.map((c) => `<option value="${esc(c.id)}" ${c.id === adm.company_id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
            </select>
          </div>
        </div>

        <div class="space-y-1">
          <div class="flex items-center justify-between">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Nueva contraseña (opcional)</label>
            <button type="button" id="btnGenAdmPass" class="text-[10.5px] font-bold text-emerald-600 dark:text-emerald-400">Regenerar segura</button>
          </div>
          <div class="relative">
            <input id="edAdmPassword" type="password" minlength="6" placeholder="Dejar vacío para conservar actual"
              class="w-full pl-3 pr-10 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white" />
            <button type="button" id="btnToggleAdmPassEye" class="absolute right-1.5 top-1/2 -translate-y-1/2 w-8 h-8 rounded-lg flex items-center justify-center text-slate-500">
              <i data-lucide="eye" class="w-4 h-4"></i>
            </button>
          </div>
        </div>

        <div class="grid grid-cols-2 gap-2.5">
          <div class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Nuevo PIN (4–6 dígitos)</label>
            <input id="edAdmNewPin" type="text" inputmode="numeric" pattern="\\d{4,6}" maxlength="6" placeholder="Opcional"
              class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold tracking-widest dark:text-white" />
          </div>
          <div class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Estado</label>
            <select id="edAdmStatus" class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold dark:text-white">
              <option value="active" ${adm.status === 'active' ? 'selected' : ''}>Activo</option>
              <option value="disabled" ${adm.status !== 'active' ? 'selected' : ''}>Desactivado</option>
            </select>
          </div>
        </div>

        <label class="flex items-center gap-2 text-[11px] font-semibold text-amber-700 dark:text-amber-300 cursor-pointer">
          <input id="edAdmResetPin" type="checkbox" class="w-4 h-4 accent-amber-500 rounded" />
          <span>Borrar PIN actual</span>
        </label>

        <label class="flex items-start gap-2 rounded-xl bg-emerald-500/10 border border-emerald-500/20 p-2.5 text-[11px] font-bold text-emerald-800 dark:text-emerald-200 cursor-pointer">
          <input id="edAdmConfirmSave" type="checkbox" required class="w-4 h-4 mt-0.5 accent-emerald-600 rounded shrink-0" />
          <span>Confirmo guardar los cambios de perfil y credenciales de este administrador.</span>
        </label>

        <button type="submit" class="w-full py-3 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs">
          Guardar y Confirmar
        </button>
      </form>
    `,
    (body, close) => {
      const pwInput = body.querySelector('#edAdmPassword');
      body.querySelector('#btnToggleAdmPassEye')?.addEventListener('click', () => {
        pwInput.type = pwInput.type === 'password' ? 'text' : 'password';
      });
      body.querySelector('#btnGenAdmPass')?.addEventListener('click', () => {
        pwInput.value = generateQuickPassword(8);
        pwInput.type = 'text';
      });
      body.querySelector('#editAdminForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fullName = body.querySelector('#edAdmFullName').value.trim();
        const phone = body.querySelector('#edAdmPhone').value.trim();
        const username = body.querySelector('#edAdmUsername').value.trim();
        const newPin = body.querySelector('#edAdmNewPin').value.trim();
        const pw = pwInput.value;

        const payload = { fullName, phone, username, companyId: body.querySelector('#edAdmCompany').value, status: body.querySelector('#edAdmStatus').value };
        if (pw) payload.newPassword = pw;
        if (newPin) payload.newPin = newPin;
        else if (body.querySelector('#edAdmResetPin').checked) payload.resetPin = true;

        try {
          await cfRequest(`/api/super/admins/${encodeURIComponent(adm.id)}`, { method: 'PATCH', body: payload });
          toast('Administrador actualizado correctamente.');
          close();
          refreshSuperadminData();
          if (pw || newPin) showCredentialsShareSheet('Administrador', fullName, username, pw, phone, newPin);
        } catch (err) {
          toast(err.message || 'Error actualizando administrador.', 'error');
        }
      });
    }
  );
};

window.openEditSuperadminSheet = function (supId) {
  const sup = supSuperadminsCache.find((x) => x.id === supId);
  if (!sup) return;
  openCfEditSheet(
    'Editar Superadmin',
    `
      <form id="editSuperadminForm" class="space-y-3">
        <div class="space-y-1">
          <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Nombre completo</label>
          <input id="edSupFullName" type="text" required value="${esc(sup.full_name)}"
            class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white" />
        </div>
        <div class="space-y-1">
          <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Usuario (@username)</label>
          <input id="edSupUsername" type="text" required value="${esc(sup.username)}"
            class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white" />
        </div>
        <div class="space-y-1">
          <div class="flex items-center justify-between">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Nueva contraseña (mín. 8, opcional)</label>
            <button type="button" id="btnGenSupPass" class="text-[10.5px] font-bold text-emerald-600 dark:text-emerald-400">Generar clave</button>
          </div>
          <div class="relative">
            <input id="edSupPassword" type="password" minlength="8" placeholder="Dejar vacío para conservar actual"
              class="w-full pl-3.5 pr-11 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white" />
            <button type="button" id="btnToggleSupPassEye" class="absolute right-2 top-1/2 -translate-y-1/2 w-8 h-8 rounded-lg flex items-center justify-center text-slate-500">
              <i data-lucide="eye" class="w-4 h-4"></i>
            </button>
          </div>
        </div>
        ${
          sup.is_self
            ? ''
            : `<div class="space-y-1">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Estado</label>
                <select id="edSupStatus" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold dark:text-white">
                  <option value="active" ${sup.status === 'active' ? 'selected' : ''}>Activo</option>
                  <option value="disabled" ${sup.status !== 'active' ? 'selected' : ''}>Desactivado</option>
                </select>
              </div>`
        }
        <label class="flex items-center gap-2 pt-1 text-xs font-semibold text-amber-700 dark:text-amber-300 cursor-pointer">
          <input id="edSupResetPin" type="checkbox" class="w-4 h-4 accent-amber-500 rounded" />
          <span>Resetear PIN al guardar</span>
        </label>
        <label class="flex items-start gap-2 rounded-xl bg-indigo-500/10 border border-indigo-500/20 p-2.5 text-[11px] font-bold text-indigo-800 dark:text-indigo-200 cursor-pointer">
          <input id="edSupConfirmSave" type="checkbox" required class="w-4 h-4 mt-0.5 accent-indigo-600 rounded shrink-0" />
          <span>Confirmo guardar los cambios de Superadmin.</span>
        </label>
        <button type="submit" class="w-full py-3 rounded-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs">
          Guardar cambios de Superadmin
        </button>
      </form>
    `,
    (body, close) => {
      const pwInput = body.querySelector('#edSupPassword');
      body.querySelector('#btnToggleSupPassEye')?.addEventListener('click', () => {
        pwInput.type = pwInput.type === 'password' ? 'text' : 'password';
      });
      body.querySelector('#btnGenSupPass')?.addEventListener('click', () => {
        pwInput.value = generateQuickPassword(10);
        pwInput.type = 'text';
      });
      body.querySelector('#editSuperadminForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const fullName = body.querySelector('#edSupFullName').value.trim();
        const username = body.querySelector('#edSupUsername').value.trim();
        const payload = { fullName, username };
        const stEl = body.querySelector('#edSupStatus');
        if (stEl) payload.status = stEl.value;
        const pw = pwInput.value;
        if (pw) payload.newPassword = pw;
        if (body.querySelector('#edSupResetPin').checked) payload.resetPin = true;

        try {
          await cfRequest(`/api/super/superadmins/${encodeURIComponent(sup.id)}`, { method: 'PATCH', body: payload });
          toast('Superadmin actualizado correctamente.');
          close();
          refreshSuperadminData();
          if (pw) showCredentialsShareSheet('Superadmin', fullName, username, pw);
        } catch (err) {
          toast(err.message || 'Error actualizando superadmin.', 'error');
        }
      });
    }
  );
};

/* ==================== BIND ALL OVERLAY EVENTS ==================== */

function bindOverlayEvents() {
  // Login form + progressive backoff
  document.getElementById('btnToggleLoginPassEye')?.addEventListener('click', () => {
    const inp = document.getElementById('cfLoginPass');
    if (inp) inp.type = inp.type === 'password' ? 'text' : 'password';
  });

  document.getElementById('cfLoginForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const lockSt = getLoginLockState();
    if (lockSt.lockedUntil > Date.now()) {
      syncLoginLockCountdownUI();
      return;
    }

    const btn = document.getElementById('cfLoginSubmitBtn');
    const errEl = document.getElementById('cfLoginError');
    errEl.classList.add('hidden');
    btn.disabled = true;
    btn.textContent = 'Ingresando...';
    try {
      const username = document.getElementById('cfLoginUser').value.trim();
      const password = document.getElementById('cfLoginPass').value;
      const res = await cfRequest('/api/auth/login', { method: 'POST', body: { username, password }, timeoutMs: 12000 });
      clearLoginLockout();
      setSession(res.token, res.user);
      setAppLockedFlag(false);
      hideAuthOverlay();
      document.getElementById('cfLoginPass').value = '';
      if (hostHooks?.onAuthenticated) await hostHooks.onAuthenticated(res.user);
    } catch (err) {
      if (err.status === 401) {
        const resLock = recordLoginFailure();
        if (resLock.lockedUntil > Date.now()) {
          const waitSec = Math.ceil((resLock.lockedUntil - Date.now()) / 1000);
          errEl.textContent = `Clave incorrecta. Bloqueo progresivo activo (${waitSec}s).`;
        } else {
          errEl.textContent = `Usuario o contraseña incorrectos (intento ${resLock.fails}/3).`;
        }
      } else {
        errEl.textContent = err.message || 'No se pudo conectar. Revisa tu conexión.';
      }
      errEl.classList.remove('hidden');
    } finally {
      syncLoginLockCountdownUI();
    }
  });

  // Unlock screen PIN keypad (4 to 6 digits)
  document.querySelectorAll('[data-pin-digit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (pinSubmitting || pinBuffer.length >= 6) return;
      if (navigator.vibrate) navigator.vibrate(8);
      pinBuffer += btn.dataset.pinDigit;
      renderPinDots();
    });
  });

  document.getElementById('btnPinBackspace')?.addEventListener('click', () => {
    if (pinSubmitting || !pinBuffer.length) return;
    pinBuffer = pinBuffer.slice(0, -1);
    renderPinDots();
  });

  document.getElementById('btnPinUnlockSubmit')?.addEventListener('click', () => submitPinBuffer());

  document.getElementById('btnPinBioUnlock')?.addEventListener('click', async () => {
    const user = getStoredUser();
    if (!user) return;
    try {
      await verifyBiometryAndSession(user);
      unlockAppUI();
      toast('Desbloqueado con biometría.');
    } catch (err) {
      if (err.status === 401) {
        clearLocalSessionStorage();
        if (hostHooks?.wipeLocalDataOnLogout) await hostHooks.wipeLocalDataOnLogout();
        showAuthOverlay('Tu sesión fue revocada. Inicia sesión nuevamente.');
        return;
      }
      document.getElementById('pinLockError').textContent = err.message || 'Biometría no completada. Usa tu PIN.';
    }
  });

  document.getElementById('btnPinSwitchPassword')?.addEventListener('click', () => confirmLogoutFlow());

  // Interactive PIN Setup Keypad events (4 to 6 digits)
  document.getElementById('btnPinSetupClose')?.addEventListener('click', closePinSetupOverlay);
  document.getElementById('pinSetupOverlay')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closePinSetupOverlay();
  });

  document.querySelectorAll('[data-pin-setup-digit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (pinSetupState.submitting || pinSetupState.buffer.length >= 6) return;
      if (navigator.vibrate) navigator.vibrate(8);
      pinSetupState.buffer += btn.dataset.pinSetupDigit;
      renderPinSetupUI('');
    });
  });

  document.getElementById('btnPinSetupContinue')?.addEventListener('click', () => handlePinSetupStepAdvance());

  document.getElementById('btnPinSetupBackspace')?.addEventListener('click', () => {
    if (pinSetupState.submitting || !pinSetupState.buffer.length) return;
    pinSetupState.buffer = pinSetupState.buffer.slice(0, -1);
    renderPinSetupUI('');
  });

  document.getElementById('btnPinSetupClear')?.addEventListener('click', () => {
    if (pinSetupState.submitting) return;
    pinSetupState.buffer = '';
    renderPinSetupUI('');
  });

  document.getElementById('btnPinUsePasswordFallback')?.addEventListener('click', () => {
    pinSetupState.usePasswordFallback = true;
    renderPinSetupUI('');
    setTimeout(() => document.getElementById('pinSetupPasswordInput')?.focus(), 80);
  });

  document.getElementById('btnPinBackToKeypad')?.addEventListener('click', () => {
    pinSetupState.usePasswordFallback = false;
    renderPinSetupUI('');
  });

  document.getElementById('pinSetupPasswordBox')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const pw = document.getElementById('pinSetupPasswordInput').value;
    const errEl = document.getElementById('pinSetupPassError');
    errEl.classList.add('hidden');
    if (!pw) return;

    if (pinSetupState.mode === 'disable') {
      try {
        await cfRequest('/api/auth/pin/disable', { method: 'POST', body: { password: pw } });
        const me = await cfRequest('/api/auth/me');
        setSession(getToken(), me.user);
        closePinSetupOverlay();
        refreshSecuritySettingsUI();
        toast('PIN desactivado.');
      } catch (err) {
        errEl.textContent = err.message || 'Contraseña incorrecta.';
        errEl.classList.remove('hidden');
      }
      return;
    }

    pinSetupState.currentSecret = pw;
    pinSetupState.usePasswordFallback = false;
    pinSetupState.step = 'new';
    pinSetupState.buffer = '';
    renderPinSetupUI('');
  });

  // Settings controls
  document.getElementById('btnConfigPin')?.addEventListener('click', () => openPinSetupModal('set'));
  document.getElementById('btnDisablePin')?.addEventListener('click', () => openPinSetupModal('disable'));
  document.getElementById('btnLockAppNow')?.addEventListener('click', () => lockAppNow(false));
  document.getElementById('btnLogoutNow')?.addEventListener('click', () => confirmLogoutFlow());
  document.getElementById('btnSettingsAdminImport')?.addEventListener('click', () => {
    if (typeof window.closeActivitySettings === 'function') window.closeActivitySettings();
    openAdminImportJsonSheet();
  });
  document.getElementById('btnSettingsAdminCsv')?.addEventListener('click', () => exportAdminPaymentsCsv());

  document.getElementById('toggleSmartMapDownload')?.addEventListener('change', (e) => {
    storage.setSmartMapDownloadEnabled(Boolean(e.target.checked));
    toast(e.target.checked ? 'Descarga inteligente de mapas activada.' : 'Descarga inteligente desactivada.', 'info');
  });

  document.getElementById('btnSettingsDownloadCityMap')?.addEventListener('click', async () => {
    if (!navigator.onLine) return toast('Conéctate a internet para descargar el mapa de tu ciudad.', 'error');
    const user = getStoredUser();
    const cityName = user?.companyCity || 'Lima';
    const meta = findCityMeta(cityName);
    const lat = Number.isFinite(Number(user?.companyCityLat)) ? Number(user.companyCityLat) : meta.lat;
    const lng = Number.isFinite(Number(user?.companyCityLng)) ? Number(user.companyCityLng) : meta.lng;
    const btn = document.getElementById('btnSettingsDownloadCityMap');
    const orig = btn.innerHTML;
    btn.disabled = true;
    try {
      const res = await storage.downloadAreaTiles({
        centerLat: lat,
        centerLng: lng,
        radiusDeg: 0.045,
        zooms: [13, 14, 15],
        maxTiles: 120,
        onProgress: ({ pct }) => {
          btn.textContent = `Descargando ${pct}%...`;
        },
      });
      toast(`Mapa de ${cityName} guardado (${res.downloaded} nuevos, ${res.skipped} ya en caché).`);
      refreshSecuritySettingsUI();
    } catch {
      toast('Error descargando mapa offline.', 'error');
    } finally {
      btn.disabled = false;
      btn.innerHTML = orig;
      icons();
    }
  });

  document.getElementById('btnSettingsClearCityMap')?.addEventListener('click', () => {
    window.askConfirmAction?.('¿Limpiar todos los mapas descargados de este dispositivo? No afecta ningún dato en la nube.', async () => {
      await storage.clearOfflineMapTiles();
      toast('Caché de mapas limpiado.');
      refreshSecuritySettingsUI();
    });
  });

  document.getElementById('secLockTimeoutSelect')?.addEventListener('change', (e) => {
    setLockTimeoutMinutes(e.target.value);
    resetInactivityTimer();
    toast('Tiempo de bloqueo automático actualizado.');
  });

  document.getElementById('btnToggleBiometry')?.addEventListener('click', async () => {
    const user = getStoredUser();
    if (!user) return;
    if (hasBiometryEnabledForUser(user.id)) {
      disableBiometryForUser(user.id);
      toast('Biometría desactivada en este dispositivo.', 'info');
    } else {
      try {
        await enrollBiometryForUser(user);
        toast('Face ID / Huella activado en este dispositivo.');
      } catch (err) {
        toast(err.message || 'No se pudo activar la biometría.', 'error');
      }
    }
    refreshSecuritySettingsUI();
  });

  // Dedicated Admin Empresa Navigation & Controls
  document.querySelectorAll('.adm-nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchAdminEmpresaTab(btn.dataset.admTab, true));
  });
  document.querySelectorAll('[data-adm-goto]').forEach((btn) => {
    btn.addEventListener('click', () => switchAdminEmpresaTab(btn.dataset.admGoto, true));
  });

  document.getElementById('btnAdmOpenSettings')?.addEventListener('click', () => {
    const nubeSec = document.getElementById('tab-nube');
    if (nubeSec) {
      nubeSec.classList.remove('hidden', 'activity-closing');
      void nubeSec.offsetWidth;
      nubeSec.classList.add('activity-opening');
    }
    refreshSecuritySettingsUI();
    if (typeof window.openActivitySettings === 'function') {
      window.openActivitySettings();
    }
    icons();
  });

  document.getElementById('btnAdmRefreshAll')?.addEventListener('click', async () => {
    if (!navigator.onLine) return toast('Estás en modo offline. Los cambios se subirán al reconectar.', 'info');
    toast('Actualizando datos de empresa...', 'info');
    if (hostHooks?.syncFromCloud) await hostHooks.syncFromCloud(false);
    await refreshAdminEmpresaViews();
    toast('Datos actualizados.');
  });

  document.getElementById('btnAdmToggleTheme')?.addEventListener('click', () => {
    if (typeof window.toggleTheme === 'function') window.toggleTheme();
    syncAdminThemeIcon();
  });

  document.getElementById('btnToggleNewCollectorForm')?.addEventListener('click', () => {
    document.getElementById('adminNewCollectorForm')?.classList.toggle('hidden');
  });
  document.getElementById('btnCloseNewCollectorForm')?.addEventListener('click', () => {
    document.getElementById('adminNewCollectorForm')?.classList.add('hidden');
  });

  document.getElementById('btnAdmNewClient')?.addEventListener('click', () => {
    if (typeof window.openNewClientModal === 'function') window.openNewClientModal();
  });

  document.getElementById('admCarteraSearchInput')?.addEventListener('input', (e) => {
    adminCarteraSearch = e.target.value || '';
    renderAdminCarteraList();
  });

  document.getElementById('admCarteraCollectorSelect')?.addEventListener('change', (e) => {
    adminCarteraCollectorFilter = e.target.value || 'todos';
    renderAdminCarteraCollectorFilter();
    renderAdminCarteraList();
  });

  document.querySelectorAll('.adm-cstatus-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      adminCarteraStatusFilter = btn.dataset.admCstatus;
      syncCarteraStatusChipsUI();
      renderAdminCarteraList();
    });
  });

  // Admin En Vivo Map controls
  document.querySelectorAll('.adm-mapmode-btn').forEach((btn) => {
    btn.addEventListener('click', () => setAdminMapMode(btn.dataset.admMapmode));
  });
  document.getElementById('btnAdmToggleMapExpand')?.addEventListener('click', () => toggleAdminMapExpanded());
  document.getElementById('btnAdmMapManualRefresh')?.addEventListener('click', () => refreshAdminLiveMap(true));
  document.getElementById('admMapSearchInput')?.addEventListener('input', (e) => {
    adminMapSearchQuery = e.target.value || '';
    renderAdminMapDynamicResults();
  });

  document.getElementById('btnAdmToggleLiveAuto')?.addEventListener('click', () => {
    adminLiveEnabled = !adminLiveEnabled;
    const dot = document.getElementById('admLiveDotIndicator');
    if (dot) dot.style.opacity = adminLiveEnabled ? '1' : '0.35';
    if (adminLiveEnabled) {
      refreshAdminLiveMap(false);
      startAdminLivePolling();
    } else {
      stopAdminLivePolling();
      const pill = document.getElementById('admMapLastSyncPill');
      if (pill) pill.textContent = 'En Vivo pausado (toca para reanudar)';
    }
  });

  document.getElementById('admMapHistoryForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    loadAdminHistoryTrail();
  });

  // Admin Universal Search controls
  document.getElementById('admUniversalSearchInput')?.addEventListener('input', (e) => {
    adminSearchQuery = e.target.value || '';
    renderAdminUniversalSearch();
  });
  document.getElementById('btnAdmSearchClear')?.addEventListener('click', () => {
    adminSearchQuery = '';
    const inp = document.getElementById('admUniversalSearchInput');
    if (inp) inp.value = '';
    renderAdminUniversalSearch();
  });
  document.getElementById('btnAdmVoiceSearch')?.addEventListener('click', () => {
    if (typeof window.toggleVoiceInput === 'function') {
      window.toggleVoiceInput('admUniversalSearchInput', 'btnAdmVoiceSearch', () => {
        adminSearchQuery = document.getElementById('admUniversalSearchInput')?.value || '';
        renderAdminUniversalSearch();
      });
    }
  });
  document.querySelectorAll('.adm-sfilter-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      adminSearchFilter = btn.dataset.admSfilter;
      document.querySelectorAll('.adm-sfilter-chip').forEach((b) => {
        const active = b.dataset.admSfilter === adminSearchFilter;
        b.className = active
          ? 'adm-sfilter-chip px-3 py-1.5 rounded-full text-[11px] font-bold bg-emerald-600 text-white shrink-0'
          : 'adm-sfilter-chip px-3 py-1.5 rounded-full text-[11px] font-bold bg-white dark:bg-[#121214] border border-slate-200 dark:border-white/10 text-slate-600 dark:text-slate-300 shrink-0';
      });
      renderAdminUniversalSearch();
    });
  });

  // New Collector submit
  document.getElementById('adminNewCollectorForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btnCreateCollectorSubmit');
    btn.disabled = true;
    try {
      const fullName = document.getElementById('newColFullName').value.trim();
      const phone = document.getElementById('newColPhone').value.trim();
      const username = document.getElementById('newColUsername').value.trim();
      const password = document.getElementById('newColPassword').value;
      await cfRequest('/api/admin/collectors', { method: 'POST', body: { fullName, phone, username, password } });
      e.target.reset();
      document.getElementById('adminNewCollectorForm')?.classList.add('hidden');
      toast('Cobrador creado correctamente.');
      loadAdminCollectorsList();
      showCredentialsShareSheet('Cobrador', fullName, username, password, phone);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // Superadmin events
  document.getElementById('btnSupPin')?.addEventListener('click', () => openPinSetupModal('set'));
  document.getElementById('btnSupLogout')?.addEventListener('click', () => confirmLogoutFlow());

  document.querySelectorAll('.sup-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchSuperadminTab(btn.dataset.supTab));
  });

  document.getElementById('supFilterAdminCompany')?.addEventListener('change', (e) => {
    supAdminFilterCompanyId = e.target.value;
    renderSuperAdminsList();
  });

  document.getElementById('supNewCompanyForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btnSupCreateCompany');
    btn.disabled = true;
    try {
      const cityName = document.getElementById('supCmpCity').value || 'Lima';
      const cm = findCityMeta(cityName);
      const adminFullName = document.getElementById('supAdmName').value.trim();
      const adminPhone = document.getElementById('supAdmPhone').value.trim();
      const adminUsername = document.getElementById('supAdmUser').value.trim();
      const adminPassword = document.getElementById('supAdmPass').value;

      await cfRequest('/api/super/companies', {
        method: 'POST',
        body: {
          name: document.getElementById('supCmpName').value.trim(),
          city: cm.name,
          cityLat: cm.lat,
          cityLng: cm.lng,
          adminFullName,
          adminPhone,
          adminUsername,
          adminPassword,
          maxCollectors: Number(document.getElementById('supMaxCol').value || 10),
          storageLimitMb: Number(document.getElementById('supMaxMb').value || 500),
        },
      });
      e.target.reset();
      document.getElementById('supMaxCol').value = '10';
      document.getElementById('supMaxMb').value = '500';
      toast('Empresa y administrador creados.');
      refreshSuperadminData();
      showCredentialsShareSheet('Administrador', adminFullName, adminUsername, adminPassword, adminPhone);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('supNewAdminForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btnSupCreateAdmin');
    btn.disabled = true;
    try {
      const fullName = document.getElementById('supNewAdmFullName').value.trim();
      const phone = document.getElementById('supNewAdmPhone').value.trim();
      const username = document.getElementById('supNewAdmUsername').value.trim();
      const password = document.getElementById('supNewAdmPassword').value;
      await cfRequest('/api/super/admins', {
        method: 'POST',
        body: { companyId: document.getElementById('supNewAdmCompany').value, fullName, phone, username, password },
      });
      e.target.reset();
      toast('Administrador creado correctamente.');
      refreshSuperadminData();
      showCredentialsShareSheet('Administrador', fullName, username, password, phone);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('supNewSuperadminForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btnSupCreateSuperadmin');
    btn.disabled = true;
    try {
      const fullName = document.getElementById('supNewSupFullName').value.trim();
      const username = document.getElementById('supNewSupUsername').value.trim();
      const password = document.getElementById('supNewSupPassword').value;
      await cfRequest('/api/super/superadmins', { method: 'POST', body: { fullName, username, password } });
      e.target.reset();
      toast('Nuevo Superadmin creado correctamente.');
      refreshSuperadminData();
      showCredentialsShareSheet('Superadmin', fullName, username, password);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // Universal Edit Sheet close
  document.getElementById('btnCloseCfEditSheet')?.addEventListener('click', closeCfEditSheet);
  document.getElementById('cfEditSheet')?.addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeCfEditSheet();
  });

  // Expose global helpers
  window.openAdminHub = openAdminHub;
  window.openAdminCollectorDetail = openAdminCollectorDetail;
  window.refreshAdminCollectorPins = refreshAdminCollectorPins;
  window.confirmLogoutFlow = confirmLogoutFlow;
  window.lockAppNow = lockAppNow;
  window.refreshAdminEmpresaViews = refreshAdminEmpresaViews;
  window.renderAdminCarteraList = renderAdminCarteraList;
}
