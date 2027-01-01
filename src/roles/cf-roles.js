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
  hasActiveSession,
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
  detectNearestPeruCity,
} from '../lib/cf-bridge.js';
import { esc, money, safeImageSrc, debounce, withSubmitLock, isValidCoord } from '../lib/utils.js';
import { getPeruDateStr, getPeruDayOfWeek } from '../lib/peru-dates.js';
import { refreshIcons } from '../lib/icons.js';
import { loadMapLibre, getPrimaryMapStyleUrl, getUnifiedFallbackRasterStyle } from '../lib/maplibre-loader.js';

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
  currentSecretType: 'pin', // 'pin' | 'password'
  firstPin: '',
  buffer: '',
  submitting: false,
};

// Admin Empresa UI state
let adminActiveTab = 'resumen';
let adminResumenSubtab = 'general'; // 'general' | 'cobradores'
let adminCarteraSubtab = 'cartera'; // 'cartera' | 'calendario'
let adminCalendarSelectedDate = '';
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
let activeAdminDetailSlideCls = 'pf-slide-right';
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
let adminHistoryStopsCache = [];

// Superadmin state
let supActiveTab = 'empresas'; // 'empresas' | 'admins' | 'superadmins' | 'actividad'
let supCompaniesCache = [];
let supAdminsCache = [];
let supSuperadminsCache = [];
let supActivityCache = [];
let supAdminFilterCompanyId = 'todos';
let supActivityCompanyFilter = 'todos';

function toast(msg, type = 'success') {
  if (hostHooks?.showToast) hostHooks.showToast(msg, type);
}

function icons(root = null) {
  refreshIcons(root);
}

function unlockBodySafe() {
  if (typeof window.unlockBodyIfNoModals === 'function') {
    window.unlockBodyIfNoModals();
  }
}

function todayPeruYmd() {
  return getPeruDateStr();
}

/**
 * Completely wipes all in-memory tenant caches, timers, and MapLibre instance on logout / 401.
 * Prevents cross-tenant data leakage on shared devices.
 */
export function resetRoleCachesOnLogout() {
  stopCollectorGpsHeartbeat();
  stopAdminLivePolling();
  stopAdminLiveCountdown();
  if (inactivityTimer) {
    clearTimeout(inactivityTimer);
    inactivityTimer = null;
  }
  if (adminTabCrossfadeTimer) {
    clearTimeout(adminTabCrossfadeTimer);
    adminTabCrossfadeTimer = null;
  }
  adminOverviewCache = null;
  adminCollectorsCache = [];
  adminActiveKpiDrawer = null;
  adminCarteraCollectorFilter = 'todos';
  adminCarteraStatusFilter = 'todos';
  adminCarteraSearch = '';
  adminSearchQuery = '';
  pendingImportJson = null;
  activeAdminDetailId = null;
  activeAdminDetailData = null;
  adminLocationsCache = [];
  adminHistoryStopsCache = [];
  adminOwnActivityCache = [];
  adminActiveRouteClientId = null;
  adminLiveBoostUntil = 0;
  supCompaniesCache = [];
  supAdminsCache = [];
  supSuperadminsCache = [];
  supActivityCache = [];
  clearAdminCollectorMarkers();
  clearAdminClientMarkers();
  clearAdminTrailVisuals();
  if (adminSelfMarker) {
    try {
      adminSelfMarker.remove();
    } catch {}
    adminSelfMarker = null;
  }
  if (adminMapInstance) {
    try {
      adminMapInstance.remove();
    } catch {}
    adminMapInstance = null;
  }
  adminMapCurrentTheme = null;
  adminMapHasAutoFitted = false;
}

const ES_DAYS_SHORT = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
const ES_DAYS_LONG = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
const ES_MONTHS_SHORT = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];

function parseDateSafe(input) {
  if (!input) return null;
  if (input instanceof Date) return Number.isNaN(input.getTime()) ? null : input;
  if (typeof input === 'number' || /^\d{10,}$/.test(String(input))) {
    const d = new Date(Number(input));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const m = String(input).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0);
  const d = new Date(input);
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatFriendlyDate(input, { includeMonth = true, longWeekday = false } = {}) {
  const d = parseDateSafe(input);
  if (!d) return String(input || '—');
  const wd = longWeekday ? ES_DAYS_LONG[d.getDay()] : ES_DAYS_SHORT[d.getDay()];
  const dayNum = d.getDate();
  if (!includeMonth) return `${wd} ${dayNum}`;
  return `${wd} ${dayNum} ${ES_MONTHS_SHORT[d.getMonth()]}`;
}

function formatFriendlyDateTime(input, includeMonth = true) {
  const d = parseDateSafe(input);
  if (!d) return String(input || '—');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${formatFriendlyDate(d, { includeMonth })} · ${hh}:${mm}`;
}

function formatRotationDate(ts) {
  if (!ts) return 'Sin registro';
  try {
    return formatFriendlyDate(Number(ts), { includeMonth: true });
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
// v1.0.0.10: alias defensivo (versiones previas llamaban cleanPhoneWa y rompían Resumen/Mapa/Recorrido)
const cleanPhoneWa = cleanWaPhone;

// v1.0.0.10: #tab-nube vive dentro del layout del Cobrador; en Empresa/Superadmin lo subimos a <body>
// para que su z-index (92) quede SIEMPRE por encima de #adminEmpresaShell (45) y #superadminOverlay (80).
function hoistActivityDrawerToBody(el) {
  if (el && el.parentElement !== document.body) document.body.appendChild(el);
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
  injectGpsTrackingSettingsCard();
  injectLoanFrequencySettingsCard();
  injectOverlaysHtml();
  bindOverlayEvents();
  setupInactivityTracking();
  syncLoginLockCountdownUI();
  icons();
}

function injectRoleStyles() {
  /* Styles compiled statically into src/styles/roles.css */
}

function injectSecuritySettingsCard() {
  const settingsBody = document.querySelector('#activitySettingsView > div.flex-1');
  if (!settingsBody || document.getElementById('settingsAccountSecurityCard')) return;

  const wrapper = document.createElement('div');
  wrapper.id = 'settingsAccountSecurityCard';
  wrapper.className = 'space-y-3';
  wrapper.innerHTML = `
    <div class="space-y-1.5">
      <p class="settings-group-title">Cuenta y Seguridad</p>
      <div class="settings-ios-group">
        <div class="settings-ios-row flex items-center justify-between gap-2.5">
          <div class="flex items-center gap-2.5 min-w-0">
            <div id="secUserAvatar" class="w-9 h-9 rounded-full bg-emerald-600 text-white font-black text-xs flex items-center justify-center shrink-0">PF</div>
            <div class="min-w-0">
              <p id="secUserFullName" class="text-[13px] font-bold text-slate-900 dark:text-white truncate">Usuario</p>
              <p id="secUserRoleMeta" class="text-[11px] text-slate-500 dark:text-slate-400 truncate">usuario · Empresa</p>
            </div>
          </div>
          <div id="secUserPinBadge" class="shrink-0"></div>
        </div>

        <div class="settings-ios-row flex items-center justify-between gap-2">
          <div class="min-w-0">
            <p class="text-[12.5px] font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <i data-lucide="key-round" class="w-3.5 h-3.5 text-emerald-500 shrink-0"></i> PIN (4–6 dígitos)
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
            <p class="text-[12.5px] font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <i data-lucide="fingerprint" class="w-3.5 h-3.5 text-sky-500 shrink-0"></i> Face ID / Huella
            </p>
            <p id="secBioHint" class="text-[10.5px] text-slate-500 dark:text-slate-400">Respaldo automático con PIN o contraseña</p>
          </div>
          <button type="button" id="btnToggleBiometry" class="settings-action-pill bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-slate-100 shrink-0">Activar</button>
        </div>

        <div class="settings-ios-row flex items-center justify-between gap-2">
          <div class="min-w-0">
            <p class="text-[12.5px] font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
              <i data-lucide="timer" class="w-3.5 h-3.5 text-amber-500 shrink-0"></i> Bloqueo automático
            </p>
            <p class="text-[10.5px] text-slate-500 dark:text-slate-400">Requiere PIN activo</p>
          </div>
          <select id="secLockTimeoutSelect"
            class="h-8 bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-full px-2.5 text-[11px] font-bold text-slate-800 dark:text-slate-100 outline-none shrink-0">
            <option value="0">Desactivado</option>
            <option value="1">1 min</option>
            <option value="3">3 min</option>
            <option value="5">5 min</option>
            <option value="15">15 min</option>
          </select>
        </div>

        <div class="settings-ios-row grid grid-cols-2 gap-2">
          <button type="button" id="btnLockAppNow"
            class="settings-action-block bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-slate-100">
            <i data-lucide="lock" class="w-3.5 h-3.5 text-amber-500"></i> Bloquear
          </button>
          <button type="button" id="btnLogoutNow"
            class="settings-action-block bg-rose-500/15 text-rose-600 dark:text-rose-300">
            <i data-lucide="log-out" class="w-3.5 h-3.5"></i> Cerrar sesión
          </button>
        </div>
      </div>
    </div>

    <!-- Admin-only Enterprise Tools as sleek proportional iOS Settings list rows -->
    <div id="secAdminToolsRow" class="hidden space-y-1.5">
      <p class="settings-group-title">Herramientas de Empresa</p>
      <div class="settings-ios-group">
        <button type="button" id="btnSettingsAdminImport" class="settings-list-nav-btn">
          <div class="flex items-center gap-2.5 min-w-0">
            <span class="w-7 h-7 rounded-lg bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0">
              <i data-lucide="file-json" class="w-3.5 h-3.5"></i>
            </span>
            <div class="min-w-0">
              <p class="text-[12.5px] font-semibold text-slate-900 dark:text-slate-100 truncate">Importar respaldo (.json)</p>
              <p class="text-[10.5px] text-slate-500 dark:text-slate-400 truncate">Vista previa segura e importación en D1</p>
            </div>
          </div>
          <i data-lucide="chevron-right" class="w-4 h-4 text-slate-400 shrink-0"></i>
        </button>

        <button type="button" id="btnSettingsAdminCsv" class="settings-list-nav-btn border-t border-slate-200/70 dark:border-white/10">
          <div class="flex items-center gap-2.5 min-w-0">
            <span class="w-7 h-7 rounded-lg bg-sky-500/15 text-sky-600 dark:text-sky-400 flex items-center justify-center shrink-0">
              <i data-lucide="download" class="w-3.5 h-3.5"></i>
            </span>
            <div class="min-w-0">
              <p class="text-[12.5px] font-semibold text-slate-900 dark:text-slate-100 truncate">Exportar pagos (CSV)</p>
              <p class="text-[10.5px] text-slate-500 dark:text-slate-400 truncate">Descarga historial en hoja de cálculo</p>
            </div>
          </div>
          <i data-lucide="chevron-right" class="w-4 h-4 text-slate-400 shrink-0"></i>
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
          <p class="text-[12.5px] font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
            <i data-lucide="sparkles" class="w-3.5 h-3.5 text-emerald-500 shrink-0"></i> Descarga inteligente
          </p>
          <p class="text-[10.5px] text-slate-500 dark:text-slate-400 leading-snug mt-0.5">
            Guarda mapas de rutas frecuentes y ciudad base para trabajar sin señal.
          </p>
        </div>
        <label class="relative inline-flex items-center cursor-pointer shrink-0">
          <input type="checkbox" id="toggleSmartMapDownload" class="sr-only peer" checked />
          <div class="w-11 h-6 bg-slate-200 dark:bg-slate-700 peer-checked:bg-emerald-600 rounded-full transition-colors after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:w-5 after:h-5 after:bg-white after:rounded-full after:transition-transform peer-checked:after:translate-x-5"></div>
        </label>
      </div>

      <div class="settings-ios-row space-y-2">
        <div class="flex items-center justify-between gap-2">
          <label for="settingsOfflineCitySelect" class="text-[12px] font-bold text-slate-800 dark:text-slate-100">Ciudad predeterminada</label>
          <button type="button" id="btnSettingsDetectCityGps" class="px-2.5 py-1 rounded-full bg-sky-500/15 text-sky-700 dark:text-sky-300 text-[10.5px] font-bold flex items-center gap-1 active:scale-95 transition">
            <i data-lucide="locate-fixed" class="w-3 h-3"></i> Detectar GPS
          </button>
        </div>
        <select id="settingsOfflineCitySelect"
          class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-white/10 border border-slate-200 dark:border-white/10 text-xs font-bold text-slate-800 dark:text-white outline-none">
          ${cityOptionsHtml(storage.getPreferredMapCity(getStoredUser()))}
        </select>
        <p id="settingsOfflineMapStats" class="text-[10.5px] text-slate-500 dark:text-slate-400">Calculando caché de mapas...</p>
        <div class="grid grid-cols-2 gap-2 pt-0.5">
          <button type="button" id="btnSettingsDownloadCityMap" class="settings-action-block bg-emerald-600 hover:bg-emerald-700 text-white">
            <i data-lucide="download-cloud" class="w-3.5 h-3.5"></i> Descargar ciudad
          </button>
          <button type="button" id="btnSettingsClearCityMap" class="settings-action-block bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-slate-100">
            <i data-lucide="trash-2" class="w-3.5 h-3.5 text-rose-500"></i> Limpiar mapas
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

function injectGpsTrackingSettingsCard() {
  const settingsBody = document.querySelector('#activitySettingsView > div.flex-1');
  const mapsCard = document.getElementById('settingsOfflineMapsCard');
  if (!settingsBody || document.getElementById('settingsGpsTrackingCard')) return;

  const wrapper = document.createElement('div');
  wrapper.id = 'settingsGpsTrackingCard';
  wrapper.className = 'hidden space-y-1.5';
  wrapper.innerHTML = `
    <p class="settings-group-title">Rastreo GPS de cobradores</p>
    <div class="settings-ios-group">
      <div class="settings-ios-row flex items-center justify-between gap-3">
        <div class="min-w-0">
          <p class="text-[12.5px] font-semibold text-slate-900 dark:text-slate-100 flex items-center gap-2">
            <i data-lucide="route" class="w-3.5 h-3.5 text-emerald-500 shrink-0"></i> Guardar rastreo GPS
          </p>
          <p class="text-[10.5px] text-slate-500 dark:text-slate-400 leading-snug mt-0.5">
            Registra el recorrido en historial. El mapa en vivo siempre muestra la última posición.
          </p>
        </div>
        <label class="relative inline-flex items-center cursor-pointer shrink-0">
          <input type="checkbox" id="toggleGpsHistoryEnabled" class="sr-only peer" checked />
          <div class="w-11 h-6 bg-slate-200 dark:bg-slate-700 peer-checked:bg-emerald-600 rounded-full transition-colors after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:w-5 after:h-5 after:bg-white after:rounded-full after:transition-transform peer-checked:after:translate-x-5"></div>
        </label>
      </div>

      <div id="gpsTrackingOptionsBody" class="settings-ios-row space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <label for="gpsTrackingModeSelect" class="text-[12px] font-bold text-slate-800 dark:text-slate-100">Horario de guardado</label>
          <select id="gpsTrackingModeSelect"
            class="px-2.5 py-1.5 rounded-xl bg-slate-50 dark:bg-white/10 border border-slate-200 dark:border-white/10 text-[11.5px] font-bold text-slate-800 dark:text-white outline-none">
            <option value="workhours">Horario laboral</option>
            <option value="allday">Todo el día</option>
          </select>
        </div>

        <div id="gpsWorkHoursRow" class="rounded-2xl bg-slate-50/80 dark:bg-white/[0.04] border border-slate-200/70 dark:border-white/10 divide-y divide-slate-200/60 dark:divide-white/10 overflow-hidden">
          <div class="flex items-center justify-between gap-3 px-3 py-2.5 min-w-0">
            <label for="gpsWorkStartInput" class="text-[11.5px] font-semibold text-slate-700 dark:text-slate-200 shrink-0">Desde (hora Perú)</label>
            <input id="gpsWorkStartInput" type="time" value="07:00"
              class="w-[138px] max-w-[52%] min-w-0 px-2.5 py-1.5 rounded-xl bg-white dark:bg-white/10 border border-slate-200/80 dark:border-white/15 text-xs font-bold text-slate-900 dark:text-white text-center outline-none tabular-nums" />
          </div>
          <div class="flex items-center justify-between gap-3 px-3 py-2.5 min-w-0">
            <label for="gpsWorkEndInput" class="text-[11.5px] font-semibold text-slate-700 dark:text-slate-200 shrink-0">Hasta (hora Perú)</label>
            <input id="gpsWorkEndInput" type="time" value="20:00"
              class="w-[138px] max-w-[52%] min-w-0 px-2.5 py-1.5 rounded-xl bg-white dark:bg-white/10 border border-slate-200/80 dark:border-white/15 text-xs font-bold text-slate-900 dark:text-white text-center outline-none tabular-nums" />
          </div>
        </div>

        <div class="flex items-center justify-between gap-2">
          <label for="gpsRetentionDaysSelect" class="text-[12px] font-bold text-slate-800 dark:text-slate-100">Conservar historial</label>
          <select id="gpsRetentionDaysSelect"
            class="px-2.5 py-1.5 rounded-xl bg-slate-50 dark:bg-white/10 border border-slate-200 dark:border-white/10 text-[11.5px] font-bold text-slate-800 dark:text-white outline-none">
            <option value="1">Máx. 1 día</option>
            <option value="2" selected>Máx. 2 días</option>
            <option value="3">Máx. 3 días</option>
            <option value="7">Máx. 7 días</option>
            <option value="15">Máx. 15 días</option>
          </select>
        </div>

        <button type="button" id="btnSaveGpsTrackingSettings"
          class="settings-action-block w-full bg-emerald-600 hover:bg-emerald-700 text-white">
          <i data-lucide="save" class="w-3.5 h-3.5"></i> Guardar rastreo GPS
        </button>
      </div>
    </div>
  `;
  if (mapsCard && mapsCard.nextSibling) {
    settingsBody.insertBefore(wrapper, mapsCard.nextSibling);
  } else {
    settingsBody.appendChild(wrapper);
  }
}

function injectLoanFrequencySettingsCard() {
  const settingsBody = document.querySelector('#activitySettingsView > div.flex-1');
  const gpsCard = document.getElementById('settingsGpsTrackingCard');
  if (!settingsBody || document.getElementById('settingsLoanFreqCard')) return;

  const wrapper = document.createElement('div');
  wrapper.id = 'settingsLoanFreqCard';
  wrapper.className = 'hidden space-y-1.5';
  wrapper.innerHTML = `
    <p class="settings-group-title">Modalidades de cobro</p>
    <div class="settings-ios-group">
      <div class="settings-ios-row space-y-2.5">
        <p class="text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
          Elige qué frecuencias pueden usar tus cobradores al crear préstamos. Si activas varias, el cobrador podrá escoger.
        </p>
        <div class="grid grid-cols-2 gap-2 text-[12px] font-semibold text-slate-800 dark:text-slate-100">
          <label class="flex items-center gap-2 px-2.5 py-2 rounded-xl bg-slate-50 dark:bg-white/[0.06] border border-slate-200/70 dark:border-white/10 cursor-pointer">
            <input type="checkbox" class="loan-freq-chk accent-emerald-600 w-4 h-4" value="daily" checked />
            <span>Diario (Lun–Sáb)</span>
          </label>
          <label class="flex items-center gap-2 px-2.5 py-2 rounded-xl bg-slate-50 dark:bg-white/[0.06] border border-slate-200/70 dark:border-white/10 cursor-pointer">
            <input type="checkbox" class="loan-freq-chk accent-emerald-600 w-4 h-4" value="weekly" />
            <span>Semanal</span>
          </label>
          <label class="flex items-center gap-2 px-2.5 py-2 rounded-xl bg-slate-50 dark:bg-white/[0.06] border border-slate-200/70 dark:border-white/10 cursor-pointer">
            <input type="checkbox" class="loan-freq-chk accent-emerald-600 w-4 h-4" value="biweekly" />
            <span>Quincenal</span>
          </label>
          <label class="flex items-center gap-2 px-2.5 py-2 rounded-xl bg-slate-50 dark:bg-white/[0.06] border border-slate-200/70 dark:border-white/10 cursor-pointer">
            <input type="checkbox" class="loan-freq-chk accent-emerald-600 w-4 h-4" value="monthly" />
            <span>Mensual</span>
          </label>
        </div>
        <div class="flex items-center justify-between gap-2 pt-0.5">
          <label for="loanFreqDefaultSelect" class="text-[12px] font-bold text-slate-800 dark:text-slate-100">Por defecto</label>
          <select id="loanFreqDefaultSelect"
            class="px-2.5 py-1.5 rounded-xl bg-slate-50 dark:bg-white/10 border border-slate-200 dark:border-white/10 text-[11.5px] font-bold text-slate-800 dark:text-white outline-none">
            <option value="daily">Diario (Lun–Sáb)</option>
            <option value="weekly">Semanal</option>
            <option value="biweekly">Quincenal</option>
            <option value="monthly">Mensual</option>
          </select>
        </div>
        <button type="button" id="btnSaveLoanFreqSettings"
          class="settings-action-block w-full bg-emerald-600 hover:bg-emerald-700 text-white">
          <i data-lucide="save" class="w-3.5 h-3.5"></i> Guardar modalidades
        </button>
      </div>
    </div>
  `;
  if (gpsCard && gpsCard.nextSibling) {
    settingsBody.insertBefore(wrapper, gpsCard.nextSibling);
  } else {
    settingsBody.appendChild(wrapper);
  }
}

function injectOverlaysHtml() {
  if (document.getElementById('authOverlay')) return;
  const wrap = document.createElement('div');
  wrap.id = 'cfOverlaysRoot';
  wrap.innerHTML = `
    <!-- 1. AUTH OVERLAY (LOGIN + PROGRESSIVE LOCKOUT + DARK MODE TOGGLE + CONTACT) -->
    <div id="authOverlay" class="hidden fixed inset-0 z-[140] bg-slate-100/95 dark:bg-black/95 backdrop-blur-xl flex items-center justify-center p-4 overflow-y-auto">
      <div class="relative glass-panel bg-white dark:bg-[#121214] w-full max-w-sm rounded-3xl p-6 shadow-2xl border border-slate-200 dark:border-white/10 space-y-5">
        <!-- Interactive Dark/Light Mode Toggle -->
        <button type="button" id="btnLoginToggleTheme" aria-label="Cambiar modo oscuro" title="Cambiar modo claro / oscuro"
          class="absolute top-4 right-4 h-9 px-3 rounded-full bg-slate-100/90 dark:bg-white/10 border border-slate-200/80 dark:border-white/15 text-slate-700 dark:text-slate-200 text-[11px] font-bold flex items-center gap-1.5 active:scale-95 transition shadow-2xs">
          <i id="loginThemeIcon" data-lucide="moon" class="w-3.5 h-3.5 text-amber-500"></i>
          <span id="loginThemeLabel">Oscuro</span>
        </button>

        <div class="flex flex-col items-center text-center space-y-2 pt-2">
          <img src="./icon-192.png" alt="Prestafácil" class="w-16 h-16 rounded-2xl shadow-md" />
          <div>
            <h1 class="text-2xl font-black tracking-tight text-slate-900 dark:text-white">Presta<span class="text-[#a3e635]">fácil</span></h1>
            <p class="text-xs font-semibold text-slate-500 dark:text-slate-400">Saas/ Gestion</p>
          </div>
        </div>

        <form id="cfLoginForm" class="space-y-3">
          <div class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Usuario</label>
            <input id="cfLoginUser" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" required placeholder="Ej: admin o cobrador1"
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
    <div id="pinLockOverlay" class="hidden fixed inset-0 z-[135] bg-slate-100/95 dark:bg-black/95 backdrop-blur-2xl flex items-center justify-center p-5">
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
    <div id="pinSetupOverlay" class="hidden fixed inset-0 z-[130] bg-slate-900/70 dark:bg-black/85 backdrop-blur-xl flex items-center justify-center p-4 overflow-y-auto">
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

    <!-- 4. DEDICATED ADMIN EMPRESA INTERFACE (UNIFIED 3-CAPSULE LIQUID GLASS + PROGRESSIVE BLUR SCRIMS) -->
    <div id="adminEmpresaShell" class="hidden fixed inset-0 z-[45] bg-[#F4F6F9] dark:bg-black flex flex-col">
      <!-- Progressive Top & Bottom Edge Blur Scrims (always softly fading cards under floating pills) -->
      <div id="admTopEdgeBlur" class="pf-top-edge-blur" aria-hidden="true"></div>
      <div id="admBottomEdgeBlur" class="pf-bottom-edge-blur" aria-hidden="true"></div>

      <!-- Fixed 3-Capsule Floating Liquid Glass Header (always visible, identical to Cobrador) -->
      <header id="admGlassHeader" class="fixed top-0 left-0 right-0 z-[42] px-3 pt-[calc(env(safe-area-inset-top)+6px)] pb-1 pointer-events-none">
        <div class="max-w-4xl mx-auto flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <button type="button" id="btnAdmOpenSettings" aria-label="Actividad y Configuración"
              class="pf-glass-pill pf-glass-pill-icon text-slate-800 dark:text-white shrink-0">
              <i data-lucide="activity" class="w-[18px] h-[18px]"></i>
            </button>
            <div class="pf-glass-pill pf-glass-brand-capsule min-w-0">
              <img src="./icon-192.png" alt="Prestafácil" class="w-7 h-7 rounded-xl object-cover shadow-xs shrink-0" />
              <div class="min-w-0 leading-tight">
                <div class="flex items-center gap-1.5">
                  <h1 class="font-extrabold text-[15px] tracking-tight text-slate-900 dark:text-white truncate">
                    Presta<span class="text-[#a3e635]">fácil</span>
                  </h1>
                  <span class="px-1.5 py-0.5 rounded-full text-[9px] font-extrabold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25 shrink-0">Empresa</span>
                </div>
                <p id="admHeaderCompanyName" class="text-[10px] font-semibold text-slate-500 dark:text-slate-400 truncate leading-tight">Panel de Administración</p>
              </div>
            </div>
          </div>

          <button type="button" id="btnAdmRefreshAll" aria-label="Estado de sincronización"
            class="pf-glass-pill h-10 px-3 text-[11px] font-bold text-emerald-700 dark:text-emerald-300 gap-1.5 shrink-0">
            <span id="admSyncDot" class="w-2 h-2 rounded-full bg-emerald-500"></span>
            <span id="admSyncText">Sinc. OK</span>
          </button>
        </div>
      </header>

      <!-- Main Viewport for Admin Tabs (scrolls smoothly under top & bottom blur scrims) -->
      <div id="admViewport" class="flex-1 overflow-y-auto overscroll-contain">
        <div class="max-w-4xl mx-auto px-3.5 pt-[calc(env(safe-area-inset-top)+54px)] pb-28">
          <!-- TAB 1: RESUMEN EJECUTIVO (LIMPIO Y UNIFICADO) -->
          <section id="admPanel-resumen" class="space-y-3.5">
            <!-- 4 KPI Cards Interactivos (abren ventana flotante con animación spring estilo Cobrador) -->
            <div id="admKpisGrid" class="grid grid-cols-2 sm:grid-cols-4 gap-2.5"></div>

            <!-- Cierre de Caja con barra minimalista + tarjetas por cobrador (tocar abre su Cierre de Caja) -->
            <div id="admCierreCajaCard" class="bg-white dark:bg-[#121214] rounded-2xl p-3.5 border border-slate-200/80 dark:border-white/10 shadow-sm space-y-3"></div>

            <!-- Rentabilidad (Hoy / Semana / Mes con gráfico limpio) -->
            <div id="admProfitabilityCard" class="bg-white dark:bg-[#121214] rounded-2xl p-3.5 border border-slate-200/80 dark:border-white/10 shadow-sm space-y-3"></div>

            <!-- Préstamos Pendientes de Aprobación (tope autónomo de cobrador) -->
            <div id="admPendingLoansBox" class="hidden space-y-2"></div>

            <!-- Panel de Gestión Prioritaria: GPS activos + Mora crítica -->
            <div id="admManagementFocusBox" class="space-y-3"></div>
          </section>

          <!-- TAB 2: EQUIPO (COLABORADORES) -->
          <section id="admPanel-equipo" class="hidden space-y-3">
            <div class="flex items-center justify-between gap-2">
              <div>
                <h2 class="text-base font-black text-slate-900 dark:text-white">Equipo de Cobradores</h2>
                <p id="admTeamSubtitle" class="text-[11px] text-slate-500 dark:text-slate-400">Gestiona accesos, PIN, rutas y auditoría</p>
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

          <!-- TAB 3: CARTERA / CALENDARIO (ORDEN VISUAL LIMPIO ESTILO COBRADOR) -->
          <section id="admPanel-cartera" class="hidden space-y-2.5">
            <div class="flex items-center justify-between gap-2">
              <div class="min-w-0">
                <h2 class="text-base font-black text-slate-900 dark:text-white">Cartera y Préstamos</h2>
                <p id="admCarteraCounter" class="text-[11px] text-slate-500 dark:text-slate-400">Cargando cartera...</p>
              </div>
              <button type="button" id="btnAdmNewClient"
                class="min-h-[38px] px-4 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs flex items-center gap-1.5 shadow-sm shrink-0">
                <i data-lucide="plus" class="w-3.5 h-3.5"></i> Cliente
              </button>
            </div>

            <!-- Subpestañas Cartera / Calendario -->
            <div class="adm-subseg-wrap">
              <button type="button" data-adm-csub="cartera" class="adm-subseg-btn adm-csub-btn active">Cartera</button>
              <button type="button" data-adm-csub="calendario" class="adm-subseg-btn adm-csub-btn">Calendario</button>
            </div>

            <!-- Barra compacta de 2 controles: Búsqueda + Selector de Cobrador (escala limpio a 20+ cobradores) -->
            <div class="grid grid-cols-12 gap-2">
              <div class="relative col-span-7">
                <i data-lucide="search" class="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"></i>
                <input id="admCarteraSearchInput" type="text" placeholder="Buscar cliente o DNI..."
                  class="w-full pl-9 pr-3 py-2.5 rounded-2xl bg-white dark:bg-[#121214] border border-slate-200/90 dark:border-white/10 text-xs outline-none focus:border-emerald-500 dark:text-white" />
              </div>
              <div class="col-span-5">
                <select id="admCarteraCollectorSelect" aria-label="Filtrar por cobrador"
                  class="w-full px-3 py-2.5 rounded-2xl bg-white dark:bg-[#121214] border border-slate-200/90 dark:border-white/10 text-xs font-bold text-slate-800 dark:text-white outline-none focus:border-emerald-500 truncate">
                  <option value="todos">Todos</option>
                </select>
              </div>
            </div>

            <!-- SUBPESTAÑA 3A: LISTA DE CARTERA -->
            <div id="admCarteraSub-cartera" class="space-y-2.5">
              <div id="admCarteraStatusChips" class="wa-chip-row no-scrollbar">
                <button type="button" data-adm-cstatus="todos" class="adm-cstatus-chip wa-chip active">
                  <span>Todos</span><span id="admCStatusCount-todos" class="wa-chip-count">0</span>
                </button>
                <button type="button" data-adm-cstatus="al_dia" class="adm-cstatus-chip wa-chip">
                  <span>Al día</span><span id="admCStatusCount-al_dia" class="wa-chip-count">0</span>
                </button>
                <button type="button" data-adm-cstatus="mora" class="adm-cstatus-chip wa-chip wa-chip-danger">
                  <span>En mora</span><span id="admCStatusCount-mora" class="wa-chip-count">0</span>
                </button>
                <button type="button" data-adm-cstatus="pagado" class="adm-cstatus-chip wa-chip">
                  <span>Pagados</span><span id="admCStatusCount-pagado" class="wa-chip-count">0</span>
                </button>
              </div>

              <div id="admCarteraList" class="space-y-2"></div>
            </div>

            <!-- SUBPESTAÑA 3B: CALENDARIO DE VENCIMIENTOS Y COBROS DE EMPRESA -->
            <div id="admCarteraSub-calendario" class="hidden space-y-2.5">
              <div class="bg-white dark:bg-[#121214] rounded-2xl p-3.5 border border-slate-200/80 dark:border-white/10 space-y-2.5">
                <div class="flex items-center justify-between gap-2">
                  <span class="text-xs font-extrabold text-slate-900 dark:text-white flex items-center gap-1.5">
                    <i data-lucide="calendar-days" class="w-4 h-4 text-emerald-500"></i> Agenda por Fecha
                  </span>
                  <input id="admCalendarDateInput" type="date"
                    class="px-3 py-1.5 rounded-full bg-slate-100 dark:bg-white/10 border border-slate-200/70 dark:border-white/10 text-xs font-bold text-slate-800 dark:text-white outline-none" />
                </div>
                <div id="admCalendarSummaryPills" class="grid grid-cols-3 gap-2 text-center"></div>
              </div>
              <div id="admCalendarDayList" class="space-y-2"></div>
            </div>
          </section>

          <!-- TAB 4: EN VIVO / RECORRIDO (MAPA GRANDE + VER EN VIVO 30s-10m + CAPA MINIMALISTA + 2 TARJETAS) -->
          <section id="admPanel-mapa" class="hidden flex flex-col gap-2" style="height: calc(100dvh - 144px - env(safe-area-inset-top) - env(safe-area-inset-bottom));">
            <!-- Fixed Top Map Card (más espacio visual para el mapa) -->
            <div id="admLiveMapCardWrap" class="relative shrink-0 rounded-3xl overflow-hidden border border-slate-200/90 dark:border-white/15 shadow-sm bg-slate-200 dark:bg-slate-900" style="height: 56%; min-height: 275px;">
              <div id="adminLiveMapCanvas" class="w-full h-full"></div>

              <!-- Top Floating Controls over Map -->
              <div class="adm-map-top-bar absolute top-2.5 left-2.5 right-2.5 z-10 flex items-center justify-between gap-1.5 pointer-events-none">
                <div class="flex items-center gap-0.5 bg-white/90 dark:bg-slate-950/85 backdrop-blur-md p-0.5 rounded-full border border-slate-200/80 dark:border-white/15 pointer-events-auto shadow-sm">
                  <button type="button" data-adm-mapmode="live" class="adm-mapmode-btn px-2.5 py-1 rounded-full text-[10.5px] font-bold bg-emerald-600 text-white">En Vivo</button>
                  <button type="button" data-adm-mapmode="history" class="adm-mapmode-btn px-2.5 py-1 rounded-full text-[10.5px] font-bold text-slate-600 dark:text-slate-300">Recorrido</button>
                </div>

                <div class="flex items-center gap-1 pointer-events-auto">
                  <button type="button" id="btnAdmMapMyGps" title="Mi ubicación GPS"
                    class="w-8 h-8 rounded-full bg-white/90 dark:bg-slate-950/85 backdrop-blur-md border border-slate-200/80 dark:border-white/15 text-sky-600 dark:text-sky-400 flex items-center justify-center shadow-sm active:scale-95 transition">
                    <i data-lucide="locate-fixed" class="w-3.5 h-3.5"></i>
                  </button>
                  <button type="button" id="btnAdmMapManualRefresh" title="Actualizar mapa"
                    class="w-8 h-8 rounded-full bg-white/90 dark:bg-slate-950/85 backdrop-blur-md border border-slate-200/80 dark:border-white/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shadow-sm active:scale-95 transition">
                    <i data-lucide="refresh-cw" class="w-3.5 h-3.5"></i>
                  </button>
                  <button type="button" id="btnAdmToggleMapExpand" title="Agrandar mapa"
                    class="w-8 h-8 rounded-full bg-white/90 dark:bg-slate-950/85 backdrop-blur-md border border-slate-200/80 dark:border-white/15 text-slate-800 dark:text-white flex items-center justify-center shadow-sm active:scale-95 transition">
                    <i id="admMapExpandIcon" data-lucide="maximize-2" class="w-3.5 h-3.5"></i>
                  </button>
                </div>
              </div>

              <!-- Second Floating Row: "Ver en vivo" (30s / 1m / 5m / 10m) + Minimalist Layer Filter (Ambos / Cobradores / Clientes) -->
              <div class="adm-map-bottom-bar absolute bottom-2.5 left-2.5 right-2.5 z-10 flex items-start justify-between gap-1.5 pointer-events-none">
                <div class="flex flex-col items-start gap-1 pointer-events-auto">
                  <div class="flex items-center rounded-full bg-white/92 dark:bg-slate-950/88 backdrop-blur-md border border-slate-200/80 dark:border-white/15 shadow-sm overflow-hidden">
                    <button type="button" id="btnAdmRequestLiveBoost"
                      class="px-2.5 py-1 text-[10.5px] font-extrabold text-emerald-700 dark:text-emerald-300 flex items-center gap-1.5 active:scale-95 transition">
                      <span id="admLiveDotIndicator" class="cf-live-dot"></span>
                      <span id="admMapLastSyncPill">Ver en vivo</span>
                    </button>
                    <button type="button" id="btnAdmLiveDurationToggle" title="Duración de seguimiento en vivo"
                      class="px-2 py-1 border-l border-slate-200/80 dark:border-white/10 text-[10px] font-bold text-slate-600 dark:text-slate-300 flex items-center gap-0.5 active:scale-95 transition">
                      <span id="admLiveDurationLabel">30s</span>
                      <i data-lucide="chevron-down" class="w-3 h-3"></i>
                    </button>
                  </div>
                  <!-- Compact horizontal duration scroller (30s, 1m, 5m, 10m) -->
                  <div id="admLiveDurationBar" class="hidden flex items-center gap-1 overflow-x-auto no-scrollbar bg-white/95 dark:bg-slate-950/92 backdrop-blur-xl p-1 rounded-full border border-slate-200/80 dark:border-white/15 shadow-lg">
                    <button type="button" data-live-sec="30" class="adm-live-dur-btn px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-600 text-white whitespace-nowrap">30s</button>
                    <button type="button" data-live-sec="60" class="adm-live-dur-btn px-2 py-0.5 rounded-full text-[10px] font-bold text-slate-600 dark:text-slate-300 whitespace-nowrap">1 min</button>
                    <button type="button" data-live-sec="300" class="adm-live-dur-btn px-2 py-0.5 rounded-full text-[10px] font-bold text-slate-600 dark:text-slate-300 whitespace-nowrap">5 min</button>
                    <button type="button" data-live-sec="600" class="adm-live-dur-btn px-2 py-0.5 rounded-full text-[10px] font-bold text-slate-600 dark:text-slate-300 whitespace-nowrap">10 min</button>
                  </div>
                </div>

                <!-- Minimalist 1-tap Map Layer Cycle: Ambos -> Cobradores -> Clientes -->
                <button type="button" id="btnAdmMapLayerCycle" title="Cambiar pines visibles en mapa"
                  class="pointer-events-auto px-2.5 py-1 rounded-full bg-white/92 dark:bg-slate-950/88 backdrop-blur-md border border-slate-200/80 dark:border-white/15 text-slate-800 dark:text-slate-100 text-[10.5px] font-bold flex items-center gap-1 shadow-sm active:scale-95 transition shrink-0">
                  <i id="admMapLayerIcon" data-lucide="layers" class="w-3 h-3 text-emerald-500"></i>
                  <span id="admMapLayerLabel">Ambos</span>
                </button>
              </div>

              <!-- Active Route HUD (when routing to a client from Client Detail or map pin) -->
              <div id="admActiveRouteHud" class="hidden absolute left-2.5 right-2.5 bottom-11 z-10 pointer-events-auto rounded-2xl bg-slate-950/88 text-white backdrop-blur-xl border border-white/15 px-3 py-2 shadow-xl flex items-center justify-between gap-2" style="animation: admSheetSpring 0.28s cubic-bezier(0.22,1,0.36,1) both;">
                <div class="min-w-0 flex-1">
                  <p id="admRouteHudTitle" class="text-xs font-extrabold truncate">Ruta hacia Cliente</p>
                  <p id="admRouteHudMeta" class="text-[10.5px] text-emerald-300 font-semibold truncate">Calculando distancia...</p>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button type="button" id="btnAdmRouteOpenClient" class="px-2.5 py-1 rounded-full bg-emerald-600 text-white text-[10.5px] font-bold active:scale-95 transition">Ver ficha</button>
                  <button type="button" id="btnAdmRouteClear" title="Cerrar ruta" class="w-7 h-7 rounded-full bg-rose-600 text-white flex items-center justify-center active:scale-95 transition">
                    <i data-lucide="x" class="w-3.5 h-3.5"></i>
                  </button>
                </div>
              </div>
            </div>

            <!-- Panel Inferior Compacto (máx. 2 tarjetas visibles + scroll suave) -->
            <div id="admMapBelowArea" class="flex-1 min-h-0 flex flex-col gap-1.5">
              <div class="shrink-0 flex items-center justify-between gap-2 px-0.5">
                <h3 id="admMapSheetHeading" class="font-bold text-xs text-slate-800 dark:text-slate-100 flex items-center gap-1.5 min-w-0">
                  <i data-lucide="radar" class="w-3.5 h-3.5 text-emerald-500 shrink-0"></i>
                  <span class="truncate">Equipo en Campo</span>
                </h3>
                <div class="flex items-center gap-1.5 shrink-0">
                  <span id="admMapSheetCountPill" class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/12 text-emerald-700 dark:text-emerald-300">0 activos</span>
                  <button type="button" id="btnAdmToggleSheetCollapse"
                    class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-200/80 dark:bg-white/15 text-slate-700 dark:text-slate-200 active:scale-95 transition">
                    Ocultar
                  </button>
                </div>
              </div>

              <!-- Live Search Bar -->
              <div id="admMapLiveControls" class="shrink-0 relative">
                <i data-lucide="search" class="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"></i>
                <input id="admMapSearchInput" type="text" placeholder="Buscar cobrador o cliente..."
                  class="w-full pl-8 pr-3 py-1.5 rounded-xl bg-white dark:bg-[#121214] border border-slate-200/90 dark:border-white/10 text-[11.5px] outline-none focus:border-emerald-500 dark:text-white" />
              </div>

              <!-- Clean History Trail Form (filtros opcionales colapsables, cero solapamiento) -->
              <form id="admMapHistoryForm" class="hidden shrink-0 bg-white dark:bg-[#121214] p-2.5 rounded-2xl border border-slate-200/80 dark:border-white/10 space-y-2 overflow-hidden">
                <div class="flex items-center gap-1.5 min-w-0">
                  <select id="admHistCollectorSelect" required
                    class="flex-1 min-w-0 px-2.5 py-1.5 rounded-xl bg-slate-50 dark:bg-white/[0.06] border border-slate-200/80 dark:border-white/10 text-[11.5px] font-bold dark:text-white truncate"></select>
                  <button type="button" onclick="document.getElementById('admHistFiltersRow')?.classList.toggle('hidden')"
                    class="shrink-0 h-8 px-2.5 rounded-xl bg-slate-100 dark:bg-white/10 border border-slate-200/80 dark:border-white/10 text-slate-700 dark:text-slate-200 font-bold text-[10.5px] flex items-center gap-1 active:scale-95 transition">
                    <i data-lucide="sliders-horizontal" class="w-3 h-3 shrink-0"></i><span>Filtro</span>
                  </button>
                  <button type="submit" id="btnAdmLoadHistoryTrail"
                    class="shrink-0 h-8 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[10.5px] flex items-center justify-center gap-1 active:scale-95 transition">
                    <i data-lucide="route" class="w-3 h-3 shrink-0"></i><span>Trazar</span>
                  </button>
                </div>
                <div id="admHistFiltersRow" class="hidden space-y-1.5 pt-1 border-t border-slate-200/60 dark:border-white/10">
                  <input id="admHistDateInput" type="date" required
                    class="w-full min-w-0 px-2.5 py-1.5 rounded-xl bg-slate-50 dark:bg-white/[0.06] border border-slate-200/80 dark:border-white/10 text-[11px] font-semibold dark:text-white" />
                  <div class="grid grid-cols-2 gap-1.5">
                    <label class="flex items-center justify-between gap-1.5 px-2.5 py-1 rounded-xl bg-slate-50 dark:bg-white/[0.06] border border-slate-200/80 dark:border-white/10 text-[10px] font-bold text-slate-500 dark:text-slate-300">
                      <span>Desde</span>
                      <input id="admHistFromTime" type="time" value="00:00" required
                        class="min-w-0 bg-transparent text-[11px] font-bold text-slate-900 dark:text-white outline-none tabular-nums" />
                    </label>
                    <label class="flex items-center justify-between gap-1.5 px-2.5 py-1 rounded-xl bg-slate-50 dark:bg-white/[0.06] border border-slate-200/80 dark:border-white/10 text-[10px] font-bold text-slate-500 dark:text-slate-300">
                      <span>Hasta</span>
                      <input id="admHistToTime" type="time" value="23:59" required
                        class="min-w-0 bg-transparent text-[11px] font-bold text-slate-900 dark:text-white outline-none tabular-nums" />
                    </label>
                  </div>
                </div>
                <div id="admHistSummaryBar" class="rounded-xl bg-emerald-500/10 border border-emerald-500/20 px-2.5 py-1 text-[10.5px] font-bold text-emerald-700 dark:text-emerald-300 flex items-center justify-between gap-1 truncate">
                  <span class="truncate">Mostrando recorrido del día</span>
                </div>
              </form>

              <!-- Dynamic Results List (scrolls smoothly, max 2 compact cards visible!) -->
              <div id="admMapResultsList" class="flex-1 overflow-y-auto space-y-1.5 pr-0.5 pb-1"></div>
            </div>
          </section>

          <!-- TAB 5: BUSCADOR UNIVERSAL -->
          <section id="admPanel-buscar" class="hidden space-y-3">
            <div>
              <h2 class="text-base font-black text-slate-900 dark:text-white">Buscador Universal</h2>
              <p class="text-[11px] text-slate-500 dark:text-slate-400">Clientes, préstamos, cobradores y pagos en tiempo real</p>
            </div>

            <div class="relative flex items-center gap-2">
              <div class="relative flex-1">
                <i data-lucide="search" class="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none"></i>
                <input id="admUniversalSearchInput" type="text" placeholder="Nombre, DNI, usuario, monto o método..."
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

            <div class="wa-chip-row no-scrollbar">
              <button type="button" data-adm-sfilter="todo" class="adm-sfilter-chip wa-chip active">Todo</button>
              <button type="button" data-adm-sfilter="clientes" class="adm-sfilter-chip wa-chip">Clientes</button>
              <button type="button" data-adm-sfilter="prestamos" class="adm-sfilter-chip wa-chip">Préstamos</button>
              <button type="button" data-adm-sfilter="cobradores" class="adm-sfilter-chip wa-chip">Cobradores</button>
              <button type="button" data-adm-sfilter="pagos" class="adm-sfilter-chip wa-chip">Pagos</button>
            </div>

            <div id="admUniversalSearchResults" class="space-y-2.5"></div>
          </section>
        </div>
      </div>

      <!-- Unified Floating Liquid Glass 5-Slot Dock for Admin Empresa (matches Collector #bottomGlassDock) -->
      <div class="adm-dock-wrap">
        <nav class="adm-dock-nav shadow-lg">
          <div id="admNavGlassLens"></div>
          <div class="grid grid-cols-5 w-full relative z-[3] items-center">
            <button type="button" data-adm-tab="resumen" class="adm-nav-btn adm-active flex flex-col items-center py-1 rounded-full font-bold">
              <i data-lucide="layout-dashboard" class="w-[17px] h-[17px]"></i>
              <span class="text-[9px] mt-0.5 leading-none">Resumen</span>
            </button>
            <button type="button" data-adm-tab="equipo" class="adm-nav-btn flex flex-col items-center py-1 rounded-full font-bold">
              <i data-lucide="users" class="w-[17px] h-[17px]"></i>
              <span class="text-[9px] mt-0.5 leading-none">Equipo</span>
            </button>
            <button type="button" data-adm-tab="cartera" class="adm-nav-btn flex flex-col items-center py-1 rounded-full font-bold">
              <i data-lucide="wallet" class="w-[17px] h-[17px]"></i>
              <span class="text-[9px] mt-0.5 leading-none">Cartera</span>
            </button>
            <button type="button" data-adm-tab="mapa" class="adm-nav-btn flex flex-col items-center py-1 rounded-full font-bold">
              <i data-lucide="radar" class="w-[17px] h-[17px]"></i>
              <span class="text-[9px] mt-0.5 leading-none">En Vivo</span>
            </button>
            <button type="button" data-adm-tab="buscar" class="adm-nav-btn flex flex-col items-center py-1 rounded-full font-bold">
              <i data-lucide="search" class="w-[17px] h-[17px]"></i>
              <span class="text-[9px] mt-0.5 leading-none">Buscar</span>
            </button>
          </div>
        </nav>
      </div>
    </div>

    <!-- 5. MODAL FICHA DE COBRADOR (TOP-ALIGNED LIKE CLIENT DETAIL + SLIDING LENS SEGMENTED BAR) -->
    <div id="modalAdminCollectorDetail" onclick="if(event.target===this){ this.classList.add('hidden'); window.unlockBodyIfNoModals?.(); }"
      class="hidden fixed inset-0 z-[96] bg-slate-900/65 backdrop-blur-sm flex items-start justify-center p-3 sm:p-4 pt-[calc(env(safe-area-inset-top)+14px)] overflow-y-auto">
      <div class="pf-drill-in bg-white dark:bg-[#121214] w-full max-w-xl rounded-[26px] h-[84dvh] max-h-[84dvh] flex flex-col shadow-2xl border border-slate-200 dark:border-white/15 overflow-hidden">
        <div class="shrink-0 px-4 pt-3.5 pb-3 border-b border-slate-100 dark:border-white/10 space-y-2.5">
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0">
              <h3 id="colDetName" class="font-extrabold text-base text-slate-900 dark:text-white truncate">Ficha de Cobrador</h3>
              <p id="colDetMeta" class="text-[11px] text-slate-500 dark:text-slate-400 truncate">usuario</p>
            </div>
            <button type="button" onclick="document.getElementById('modalAdminCollectorDetail').classList.add('hidden'); window.unlockBodyIfNoModals?.();" class="modal-close-btn"><i data-lucide="x" class="w-4 h-4"></i></button>
          </div>
          <!-- Fixed Sliding-Lens 3-Tab Bar (identical smooth transition to Client Detail) -->
          <div id="colSegWrap" class="col-seg-wrap">
            <div id="colSegLens" class="col-seg-lens"></div>
            <button type="button" data-coldet-tab="resumen" id="colSegBtn-resumen" class="col-seg-btn active">Resumen</button>
            <button type="button" data-coldet-tab="clientes" id="colSegBtn-clientes" class="col-seg-btn">Clientes</button>
            <button type="button" data-coldet-tab="auditar" id="colSegBtn-auditar" class="col-seg-btn">Actividad</button>
          </div>
        </div>
        <div id="colDetBody" class="flex-1 overflow-y-auto p-4 space-y-3 text-xs"></div>
      </div>
    </div>

    <!-- 6. SUPERADMIN OVERLAY (UNIFIED 3-CAPSULE LIQUID GLASS HEADER + EDGE BLUR SCRIMS) -->
    <div id="superadminOverlay" class="hidden fixed inset-0 z-[80] bg-[#F4F6F9] dark:bg-black flex flex-col overflow-hidden">
      <div id="supTopEdgeBlur" class="pf-top-edge-blur" style="z-index:82" aria-hidden="true"></div>
      <div id="supBottomEdgeBlur" class="pf-bottom-edge-blur" style="z-index:82" aria-hidden="true"></div>

      <header id="supGlassHeader" class="fixed top-0 left-0 right-0 z-[84] px-3 pt-[calc(env(safe-area-inset-top)+6px)] pb-1 pointer-events-none">
        <div class="max-w-3xl mx-auto flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 min-w-0">
            <button type="button" id="btnSupOpenActivity" aria-label="Actividad y Configuración"
              class="pf-glass-pill pf-glass-pill-icon text-slate-800 dark:text-white shrink-0">
              <i data-lucide="activity" class="w-[18px] h-[18px]"></i>
            </button>
            <div class="pf-glass-pill pf-glass-brand-capsule min-w-0">
              <img src="./icon-192.png" alt="Prestafácil" class="w-7 h-7 rounded-xl shadow-xs shrink-0" />
              <div class="min-w-0 leading-tight">
                <div class="flex items-center gap-1.5">
                  <h1 class="font-extrabold text-[15px] text-slate-900 dark:text-white tracking-tight truncate">Presta<span class="text-[#a3e635]">fácil</span></h1>
                  <span class="px-1.5 py-0.5 rounded-full text-[9px] font-extrabold bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 border border-indigo-500/20 shrink-0">Super</span>
                </div>
                <p id="supUserMeta" class="text-[10px] font-semibold text-slate-500 dark:text-slate-400 truncate leading-tight">superadmin · Control Global</p>
              </div>
            </div>
          </div>

          <button type="button" id="btnSupRefreshAll" title="Estado de sincronización"
            class="pf-glass-pill h-10 px-3 text-[11px] font-bold text-emerald-700 dark:text-emerald-300 gap-1.5 shrink-0">
            <span id="supSyncDot" class="w-2 h-2 rounded-full bg-emerald-500"></span>
            <span id="supSyncText">Sinc. OK</span>
          </button>
        </div>
      </header>

      <div id="supViewport" class="flex-1 overflow-y-auto overscroll-contain">
      <div class="max-w-3xl mx-auto px-4 pt-[calc(env(safe-area-inset-top)+54px)] pb-16 space-y-4">
        <div id="supHealthGrid" class="grid grid-cols-2 sm:grid-cols-4 gap-2.5"></div>

        <div class="wa-chip-row no-scrollbar">
          <button type="button" data-sup-tab="empresas" class="sup-tab-btn wa-chip active">Empresas</button>
          <button type="button" data-sup-tab="superadmins" class="sup-tab-btn wa-chip">Superadmins</button>
          <button type="button" data-sup-tab="actividad" class="sup-tab-btn wa-chip">
            <i data-lucide="activity" class="w-3.5 h-3.5"></i>
            <span>Actividad</span>
          </button>
        </div>

        <!-- SUPERADMIN TAB: EMPRESAS -->
        <div id="supPanel-empresas" class="space-y-3">
          <div class="flex items-center justify-between gap-2">
            <div>
              <h2 class="text-sm font-black text-slate-900 dark:text-white">Empresas registradas</h2>
              <p class="text-[10.5px] text-slate-500 dark:text-slate-400">Administra límites, estado y credenciales</p>
            </div>
            <button type="button" onclick="document.getElementById('supNewCompanyForm')?.classList.toggle('hidden')"
              class="min-h-[36px] px-3.5 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs flex items-center gap-1.5 shadow-xs shrink-0 active:scale-95 transition">
              <i data-lucide="plus" class="w-3.5 h-3.5"></i> Nueva empresa
            </button>
          </div>
          <form id="supNewCompanyForm" class="hidden bg-white dark:bg-[#121214] p-4 rounded-3xl border border-emerald-500/30 space-y-3">
            <h3 class="font-extrabold text-sm text-slate-900 dark:text-white">Nueva Empresa + Administrador</h3>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div class="space-y-1 sm:col-span-2">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Nombre de la empresa</label>
                <input id="supCmpName" type="text" required placeholder="Ej: CrediVictoria SAC"
                  class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs outline-none dark:text-white" />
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
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Contraseña inicial (mín. 8)</label>
                <input id="supAdmPass" type="password" required minlength="8" placeholder="••••••••"
                  class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs outline-none dark:text-white" />
              </div>
              <div class="space-y-1 sm:col-span-2">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Ciudad principal (mapa offline inicial)</label>
                <select id="supCmpCity" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold outline-none dark:text-white">
                  ${PERU_CITIES.map((c) => `<option value="${esc(c.name)}" ${c.name === 'Lima' ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
                </select>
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
                  <span class="text-[10px] font-normal text-slate-400">Archivos en servidor</span>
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
        <div id="supPanel-admins" class="hidden space-y-3">
          <div class="flex items-center justify-between gap-2">
            <div>
              <h2 class="text-sm font-black text-slate-900 dark:text-white">Accesos de Empresa</h2>
              <p class="text-[10.5px] text-slate-500 dark:text-slate-400">Usuarios con ingreso al panel de cada empresa</p>
            </div>
            <div class="flex items-center gap-1.5">
              <button type="button" onclick="window.switchSuperTab('empresas')"
                class="min-h-[36px] px-3 rounded-full bg-slate-200/80 dark:bg-white/10 text-slate-700 dark:text-slate-200 font-bold text-xs">
                Volver
              </button>
              <button type="button" onclick="document.getElementById('supNewAdminForm')?.classList.toggle('hidden')"
                class="min-h-[36px] px-3.5 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs flex items-center gap-1.5 shadow-xs shrink-0 active:scale-95 transition">
                <i data-lucide="user-plus" class="w-3.5 h-3.5"></i> Nuevo acceso
              </button>
            </div>
          </div>
          <form id="supNewAdminForm" class="hidden bg-white dark:bg-[#121214] p-4 rounded-3xl border border-emerald-500/30 space-y-3">
            <h3 class="font-extrabold text-sm text-slate-900 dark:text-white">Agregar Acceso de Empresa</h3>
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
        <div id="supPanel-superadmins" class="hidden space-y-3">
          <div class="flex items-center justify-between gap-2">
            <div>
              <h2 class="text-sm font-black text-slate-900 dark:text-white">Cuentas Superadmin</h2>
              <p class="text-[10.5px] text-slate-500 dark:text-slate-400">Control global de la plataforma</p>
            </div>
            <button type="button" onclick="document.getElementById('supNewSuperadminForm')?.classList.toggle('hidden')"
              class="min-h-[36px] px-3.5 rounded-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs flex items-center gap-1.5 shadow-xs shrink-0 active:scale-95 transition">
              <i data-lucide="shield-plus" class="w-3.5 h-3.5"></i> Nuevo super
            </button>
          </div>
          <form id="supNewSuperadminForm" class="hidden bg-white dark:bg-[#121214] p-4 rounded-3xl border border-indigo-500/30 space-y-3">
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

        <!-- SUPERADMIN TAB: ACTIVIDAD Y CONFIGURACIÓN -->
        <div id="supPanel-actividad" class="hidden space-y-3.5">
          <!-- Bloque de Configuración unificada para Superadmin -->
          <div class="bg-white dark:bg-[#121214] p-4 rounded-3xl border border-slate-200/80 dark:border-white/10 space-y-3">
            <div class="flex items-center justify-between gap-2">
              <div>
                <h3 class="font-extrabold text-sm text-slate-900 dark:text-white flex items-center gap-1.5">
                  <i data-lucide="settings" class="w-4 h-4 text-emerald-500"></i> Configuración de Cuenta y App
                </h3>
                <p class="text-[11px] text-slate-500 dark:text-slate-400">Apariencia, Liquid Glass, PIN, biometría, actualizaciones y sesión</p>
              </div>
              <button type="button" id="btnSupActivityOpenSettings"
                class="px-3.5 py-2 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs flex items-center gap-1.5 shadow-xs shrink-0 active:scale-95 transition">
                <i data-lucide="sliders-horizontal" class="w-3.5 h-3.5"></i> Abrir ajustes
              </button>
            </div>
            <div class="grid grid-cols-3 gap-2">
              <button type="button" id="btnSupQuickTheme"
                class="py-2.5 px-2.5 rounded-2xl bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-slate-100 font-bold text-[11px] flex items-center justify-center gap-1.5 active:scale-95 transition">
                <i data-lucide="sun-moon" class="w-3.5 h-3.5 text-amber-500"></i> Tema
              </button>
              <button type="button" id="btnSupQuickPin"
                class="py-2.5 px-2.5 rounded-2xl bg-slate-100 dark:bg-white/10 text-slate-800 dark:text-slate-100 font-bold text-[11px] flex items-center justify-center gap-1.5 active:scale-95 transition">
                <i data-lucide="key-round" class="w-3.5 h-3.5 text-emerald-500"></i> PIN 4–6
              </button>
              <button type="button" id="btnSupQuickLogout"
                class="py-2.5 px-2.5 rounded-2xl bg-rose-500/12 text-rose-600 dark:text-rose-300 font-bold text-[11px] flex items-center justify-center gap-1.5 active:scale-95 transition">
                <i data-lucide="log-out" class="w-3.5 h-3.5"></i> Salir
              </button>
            </div>
          </div>

          <!-- Bitácora global de actividad SaaS -->
          <div class="bg-white dark:bg-[#121214] p-4 rounded-3xl border border-slate-200/80 dark:border-white/10 space-y-3">
            <div class="flex items-center justify-between gap-2 flex-wrap">
              <div>
                <h3 class="font-extrabold text-sm text-slate-900 dark:text-white flex items-center gap-1.5">
                  <i data-lucide="history" class="w-4 h-4 text-indigo-500"></i> Actividad Global del SaaS
                </h3>
                <p id="supActivityCountLabel" class="text-[11px] text-slate-500 dark:text-slate-400">Eventos recientes en empresas y cuentas</p>
              </div>
              <div class="flex items-center gap-1.5">
                <select id="supFilterActivityCompany"
                  class="px-3 py-1.5 rounded-full bg-slate-100 dark:bg-white/10 border border-slate-200/70 dark:border-white/10 text-[11px] font-bold dark:text-white outline-none">
                  <option value="todos">Todas las empresas</option>
                </select>
                <button type="button" id="btnSupReloadActivity" title="Recargar actividad"
                  class="w-8 h-8 rounded-full bg-slate-100 dark:bg-white/10 text-slate-700 dark:text-slate-200 flex items-center justify-center active:scale-95 transition">
                  <i data-lucide="refresh-cw" class="w-3.5 h-3.5"></i>
                </button>
              </div>
            </div>
            <div id="supActivityList" class="space-y-2 max-h-[55vh] overflow-y-auto pr-0.5"></div>
          </div>
        </div>
      </div>
      </div>
    </div>

    <!-- 7. UNIVERSAL EDIT / CREDENTIAL MANAGER / IMPORT SHEET -->
    <div id="cfEditSheet" class="hidden fixed inset-0 z-[106] bg-slate-900/70 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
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
  document.getElementById('tab-nube')?.classList.add('hidden');
  document.getElementById('activitySettingsView')?.classList.add('hidden');
  document.getElementById('activityMainView')?.classList.remove('hidden');
  document.getElementById('modalAdminCollectorDetail')?.classList.add('hidden');
  document.getElementById('cfEditSheet')?.classList.add('hidden');
  // v1.0.0.12: cierra de inmediato modalConfirmAction y cualquier modal abierto (nunca encima del login)
  document.querySelectorAll('.fixed[id^="modal"]').forEach((m) => {
    m.classList.add('hidden');
    m.classList.remove('modal-closing');
  });
  unlockBodySafe();
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.classList.remove('hidden');
  syncLoginThemeToggleUI();
  const errEl = document.getElementById('cfLoginError');
  if (errEl) {
    errEl.textContent = errorMsg || '';
    errEl.classList.toggle('hidden', !errorMsg);
  }
  syncLoginLockCountdownUI();
  icons();
}

function syncLoginThemeToggleUI() {
  const isDark = document.documentElement.classList.contains('dark');
  const ico = document.getElementById('loginThemeIcon');
  const lbl = document.getElementById('loginThemeLabel');
  if (ico) {
    ico.setAttribute('data-lucide', isDark ? 'sun' : 'moon');
    ico.setAttribute('class', isDark ? 'w-3.5 h-3.5 text-amber-400' : 'w-3.5 h-3.5 text-indigo-500');
  }
  if (lbl) lbl.textContent = isDark ? 'Claro' : 'Oscuro';
  icons();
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
  if (rm) rm.textContent = `${user.username} · ${roleLabel} · ${user.companyName || 'Plataforma'}`;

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
  document.getElementById('settingsBackupRow')?.classList.toggle('hidden', user.role === 'collector');

  // Offline Maps Settings card (hidden for Superadmin; editable city for Collector & Empresa)
  const mapsCard = document.getElementById('settingsOfflineMapsCard');
  if (mapsCard) mapsCard.classList.toggle('hidden', user.role === 'superadmin');
  const smartToggle = document.getElementById('toggleSmartMapDownload');
  if (smartToggle) smartToggle.checked = storage.getSmartMapDownloadEnabled();
  const citySel = document.getElementById('settingsOfflineCitySelect');
  if (citySel) {
    const preferred = storage.getPreferredMapCity(user);
    citySel.value = preferred;
  }
  const stats = await storage.getOfflineMapStats();
  const statsEl = document.getElementById('settingsOfflineMapStats');
  if (statsEl) {
    statsEl.textContent = stats.tiles > 0 ? `${stats.tiles} cuadrantes guardados (~${stats.approxMb} MB)` : 'Sin mapas descargados aún';
  }

  // GPS tracking retention & schedule (Admin Empresa only)
  const gpsCard = document.getElementById('settingsGpsTrackingCard');
  if (gpsCard) {
    gpsCard.classList.toggle('hidden', !isAdmin);
    if (isAdmin && navigator.onLine) {
      cfRequest('/api/admin/gps-settings', { timeoutMs: 8000 })
        .then((res) => {
          const st = res?.settings || {};
          const enEl = document.getElementById('toggleGpsHistoryEnabled');
          const mdEl = document.getElementById('gpsTrackingModeSelect');
          const wsEl = document.getElementById('gpsWorkStartInput');
          const weEl = document.getElementById('gpsWorkEndInput');
          const rtEl = document.getElementById('gpsRetentionDaysSelect');
          if (enEl) enEl.checked = st.enabled !== false;
          if (mdEl) mdEl.value = st.mode === 'allday' ? 'allday' : 'workhours';
          if (wsEl && st.workStart) wsEl.value = st.workStart;
          if (weEl && st.workEnd) weEl.value = st.workEnd;
          if (rtEl) rtEl.value = String(st.retentionDays || 2);
          document.getElementById('gpsWorkHoursRow')?.classList.toggle('hidden', mdEl?.value === 'allday');
          document.getElementById('gpsTrackingOptionsBody')?.classList.toggle('opacity-50', enEl && !enEl.checked);
        })
        .catch(() => {});
    }
  }

  // Configurable loan collection frequencies (Admin Empresa edits; Collector reads)
  const loanFreqCard = document.getElementById('settingsLoanFreqCard');
  if (loanFreqCard) loanFreqCard.classList.toggle('hidden', !isAdmin);
  if (user.role !== 'superadmin' && navigator.onLine) {
    const endpoint = isAdmin ? '/api/admin/loan-settings' : '/api/app/loan-settings';
    cfRequest(endpoint, { timeoutMs: 8000 })
      .then((res) => {
        const st = res?.settings || { allowedFrequencies: ['daily'], defaultFrequency: 'daily' };
        window.__COMPANY_LOAN_SETTINGS = st;
        if (isAdmin) {
          const allowed = new Set(Array.isArray(st.allowedFrequencies) && st.allowedFrequencies.length ? st.allowedFrequencies : ['daily']);
          document.querySelectorAll('.loan-freq-chk').forEach((chk) => {
            chk.checked = allowed.has(chk.value);
          });
          const defSel = document.getElementById('loanFreqDefaultSelect');
          if (defSel) defSel.value = allowed.has(st.defaultFrequency) ? st.defaultFrequency : [...allowed][0];
        }
      })
      .catch(() => {});
  }

  const bioSupported = await isBiometrySupported();
  const bioRow = document.getElementById('secBiometryRow');
  const bioBtn = document.getElementById('btnToggleBiometry');
  if (bioRow) bioRow.classList.toggle('hidden', !bioSupported);
  if (bioBtn) {
    bioBtn.textContent = hasBiometryEnabledForUser(user.id) ? 'Desactivar' : 'Activar';
  }

  // Sincronizar etiqueta y alcance de Almacenamiento según rol (Cobrador = local; Empresa = local + servidor)
  const storageTitle = document.getElementById('storageRowTitle');
  const serverBlock = document.getElementById('serverStorageBlock');
  if (storageTitle) storageTitle.textContent = isAdmin ? 'Almacenamiento (Local / Servidor)' : 'Almacenamiento local';
  if (serverBlock) serverBlock.classList.toggle('hidden', !isAdmin);
  if (typeof window.refreshStorageMetrics === 'function') {
    window.refreshStorageMetrics(false);
  }
}

export async function confirmLogoutFlow() {
  const pendingCount = hostHooks?.getOfflineQueueCount ? hostHooks.getOfflineQueueCount() : 0;
  const msg =
    pendingCount > 0
      ? `⚠️ Tienes ${pendingCount} operación(es) offline pendiente(s) por subir a la nube. Si cierras sesión ahora se limpiarán los datos locales del dispositivo. ¿Deseas cerrar sesión de todas formas?`
      : '¿Deseas cerrar sesión en este dispositivo? Se limpiarán tus credenciales y datos locales.';

  const doLogout = async () => {
    try {
      await cfRequest('/api/auth/logout', { method: 'POST', skipAuthRedirect: true, timeoutMs: 4000 });
    } catch {}
    resetRoleCachesOnLogout();
    clearLocalSessionStorage();
    if (hostHooks?.wipeLocalDataOnLogout) {
      await hostHooks.wipeLocalDataOnLogout();
    }
    const cm = document.getElementById('modalConfirmAction');
    if (cm) {
      cm.classList.add('hidden');
      cm.classList.remove('modal-closing');
    }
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
    currentSecretType: 'pin',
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
      await cfRequest('/api/auth/pin/disable', { method: 'POST', body: { currentPin: code }, skipAuthRedirect: true });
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
    pinSetupState.currentSecretType = 'pin';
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
        if (pinSetupState.currentSecretType === 'password') body.password = pinSetupState.currentSecret;
        else body.currentPin = pinSetupState.currentSecret;
      }
      await cfRequest('/api/auth/pin/set', { method: 'POST', body, skipAuthRedirect: true });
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

const ADM_TAB_ORDER = ['resumen', 'equipo', 'cartera', 'mapa', 'buscar'];

function positionAdminNavLens(tabName, animate = true) {
  const lens = document.getElementById('admNavGlassLens');
  if (!lens) return;
  const idx = Math.max(0, ADM_TAB_ORDER.indexOf(tabName));
  if (!animate) {
    const prevTransition = lens.style.transition;
    lens.style.transition = 'none';
    lens.style.transform = `translate3d(${idx * 100}%, 0, 0)`;
    void lens.offsetWidth;
    lens.style.transition = prevTransition || '';
  } else {
    lens.style.transform = `translate3d(${idx * 100}%, 0, 0)`;
  }
}

let adminDockGestureBound = false;
function initAdminDockGesture() {
  if (adminDockGestureBound) return;
  const dock = document.querySelector('#adminEmpresaShell .adm-dock-nav');
  const lens = document.getElementById('admNavGlassLens');
  if (!dock || !lens) return;
  adminDockGestureBound = true;

  let dragging = false;
  let moved = false;
  let startX = 0;
  let hoverIdx = -1;

  const updateFromClientX = (clientX) => {
    const rect = dock.getBoundingClientRect();
    const innerW = Math.max(1, rect.width - 8);
    const slotW = innerW / ADM_TAB_ORDER.length;
    const relX = Math.max(0, Math.min(innerW - slotW, clientX - rect.left - 4 - slotW / 2));
    const pct = (relX / slotW) * 100;
    lens.style.transform = `translate3d(${pct}%, 0, 0) scale(1.06, 1.04)`;

    const idx = Math.max(0, Math.min(ADM_TAB_ORDER.length - 1, Math.floor((clientX - rect.left - 4) / slotW)));
    if (idx !== hoverIdx) {
      hoverIdx = idx;
      if (navigator.vibrate) try { navigator.vibrate(6); } catch {}
      document.querySelectorAll('.adm-nav-btn').forEach((b) => {
        b.classList.toggle('adm-hover-loupe', b.dataset.admTab === ADM_TAB_ORDER[idx]);
      });
    }
  };

  dock.addEventListener('pointerdown', (e) => {
    if (e.button !== undefined && e.button !== 0) return;
    dragging = true;
    moved = false;
    startX = e.clientX;
    hoverIdx = Math.max(0, ADM_TAB_ORDER.indexOf(adminActiveTab));
  });

  dock.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    if (!moved && Math.abs(e.clientX - startX) > 7) {
      moved = true;
      lens.classList.add('lens-dragging');
      try { dock.setPointerCapture(e.pointerId); } catch {}
    }
    if (moved) {
      updateFromClientX(e.clientX);
    }
  });

  const finishDrag = () => {
    if (!dragging) return;
    dragging = false;
    lens.classList.remove('lens-dragging');
    document.querySelectorAll('.adm-nav-btn.adm-hover-loupe').forEach((b) => b.classList.remove('adm-hover-loupe'));
    if (moved && hoverIdx >= 0 && ADM_TAB_ORDER[hoverIdx]) {
      const targetTab = ADM_TAB_ORDER[hoverIdx];
      if (targetTab === 'buscar' && typeof window.openUniversalSearchModal === 'function') {
        positionAdminNavLens(adminActiveTab, true);
        const searchBtn = document.querySelector('.adm-nav-btn[data-adm-tab="buscar"]');
        window.openUniversalSearchModal(searchBtn);
      } else {
        switchAdminEmpresaTab(targetTab, true);
      }
    } else {
      positionAdminNavLens(adminActiveTab, true);
    }
    moved = false;
  };

  dock.addEventListener('pointerup', finishDrag);
  dock.addEventListener('pointercancel', finishDrag);
}

function syncAdminSyncBadge(syncing = false) {
  const dot = document.getElementById('admSyncDot');
  const txt = document.getElementById('admSyncText');
  const btn = document.getElementById('btnAdmRefreshAll');
  const supDot = document.getElementById('supSyncDot');
  const supTxt = document.getElementById('supSyncText');
  const online = navigator.onLine;
  const pending = hostHooks?.getOfflineQueueCount ? hostHooks.getOfflineQueueCount() : 0;

  if (dot && txt) {
    if (!online) {
      dot.className = 'w-2 h-2 rounded-full bg-rose-500 animate-pulse';
      txt.textContent = pending > 0 ? `Offline (${pending})` : 'Offline';
      if (btn) btn.className = 'pf-glass-pill h-10 px-3 text-[11px] font-bold text-rose-600 dark:text-rose-300 gap-1.5 shrink-0';
    } else if (syncing || pending > 0) {
      dot.className = 'w-2 h-2 rounded-full bg-amber-500 animate-pulse';
      txt.textContent = syncing ? 'Sinc...' : `Cola (${pending})`;
      if (btn) btn.className = 'pf-glass-pill h-10 px-3 text-[11px] font-bold text-amber-700 dark:text-amber-300 gap-1.5 shrink-0';
    } else {
      dot.className = 'w-2 h-2 rounded-full bg-emerald-500';
      txt.textContent = 'Sinc. OK';
      if (btn) btn.className = 'pf-glass-pill h-10 px-3 text-[11px] font-bold text-emerald-700 dark:text-emerald-300 gap-1.5 shrink-0';
    }
  }
  if (supDot && supTxt) {
    supDot.className = online ? 'w-2 h-2 rounded-full bg-emerald-500' : 'w-2 h-2 rounded-full bg-rose-500 animate-pulse';
    supTxt.textContent = online ? 'Sinc. OK' : 'Offline';
  }
}

function setAdminCarteraSubtab(subtab) {
  adminCarteraSubtab = subtab === 'calendario' ? 'calendario' : 'cartera';
  document.querySelectorAll('.adm-csub-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.admCsub === adminCarteraSubtab);
  });
  document.getElementById('admCarteraSub-cartera')?.classList.toggle('hidden', adminCarteraSubtab !== 'cartera');
  document.getElementById('admCarteraSub-calendario')?.classList.toggle('hidden', adminCarteraSubtab !== 'calendario');
  if (adminCarteraSubtab === 'calendario') {
    if (!adminCalendarSelectedDate) adminCalendarSelectedDate = todayPeruYmd();
    const dtEl = document.getElementById('admCalendarDateInput');
    if (dtEl && !dtEl.value) dtEl.value = adminCalendarSelectedDate;
    renderAdminCarteraCalendar();
  } else {
    renderAdminCarteraList();
  }
  icons();
}

export async function enterAdminEmpresaMode() {
  const user = getStoredUser();
  if (!user || user.role !== 'admin') return;
  document.body.classList.add('role-admin-mode');
  const shell = document.getElementById('adminEmpresaShell');
  if (shell) shell.classList.remove('hidden');
  const titleEl = document.getElementById('admHeaderCompanyName');
  if (titleEl) titleEl.textContent = `${user.companyName || 'Mi Empresa'} · ${user.companyCity || 'Lima'}`;
  syncAdminThemeIcon();
  syncAdminSyncBadge(false);

  // v1.0.0.12: limpiar cualquier transición pendiente y pintar Resumen de inmediato (caché o skeletons)
  if (adminTabCrossfadeTimer) {
    clearTimeout(adminTabCrossfadeTimer);
    adminTabCrossfadeTimer = null;
  }
  loadAdminLocalCache();
  renderAdminOverviewFromCache();
  renderAdminCollectorsFromCache();
  renderAdminCarteraList();

  switchAdminEmpresaTab(adminActiveTab || 'resumen', false);
  setAdminCarteraSubtab(adminCarteraSubtab || 'cartera');
  if (navigator.onLine) {
    await refreshAdminEmpresaViews();
    requestAnimationFrame(() => renderAdminOverviewFromCache());
  }
  icons();
}

export function exitAdminEmpresaMode() {
  stopAdminLivePolling();
  adminMapExpanded = false;
  document.getElementById('admPanel-mapa')?.classList.remove('adm-map-fullscreen');
  document.getElementById('adminEmpresaShell')?.classList.remove('adm-fs-active');
  document.body.classList.remove('role-admin-mode');
  document.getElementById('adminEmpresaShell')?.classList.add('hidden');
}

function syncAdminThemeIcon() {
  const isDark = document.documentElement.classList.contains('dark');
  const ico = document.getElementById('admThemeIcon');
  if (ico) ico.setAttribute('data-lucide', isDark ? 'sun' : 'moon');
  syncLoginThemeToggleUI();
  if (adminMapInstance && adminMapCurrentTheme !== isDark) {
    applyAdminMapThemeStyle();
  }
  icons();
}

export async function refreshAdminEmpresaViews() {
  const user = getStoredUser();
  if (!user || user.role !== 'admin') return;
  syncAdminSyncBadge(true);
  if (navigator.onLine) {
    await Promise.all([loadAdminOverviewData(), loadAdminCollectorsList()]);
  }
  renderAdminCarteraList();
  if (adminCarteraSubtab === 'calendario') renderAdminCarteraCalendar();
  if (adminMapInstance) {
    drawAdminClientMarkers();
  }
  if (adminActiveTab === 'mapa' && adminMapMode === 'live') {
    if (navigator.onLine) await refreshAdminLiveMap(false);
    else drawAdminLiveMarkers(null, false);
  }
  syncAdminSyncBadge(false);
  icons();
}

function switchAdminEmpresaTab(tabName, animate = true, originBtnEl = null) {
  if (tabName === 'buscar' && typeof window.openUniversalSearchModal === 'function') {
    const btn = originBtnEl || document.querySelector('.adm-nav-btn[data-adm-tab="buscar"]');
    window.openUniversalSearchModal(btn);
    return;
  }

  const prevTab = adminActiveTab;
  if (prevTab === tabName && animate) {
    const curSec = document.getElementById('admPanel-' + tabName);
    if (curSec) {
      curSec.classList.remove('hidden', 'lg-tab-exit', 'lg-tab-enter');
    }
    if (tabName === 'resumen') {
      renderAdminOverviewFromCache();
      if (navigator.onLine && !adminOverviewCache) loadAdminOverviewData();
    }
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
  positionAdminNavLens(tabName, animate);

  if (tabName !== 'mapa') {
    stopAdminLivePolling();
    if (adminMapExpanded) toggleAdminMapExpanded(false);
  }

  const swapPanels = () => {
    ADM_TAB_ORDER.forEach((t) => {
      const sec = document.getElementById('admPanel-' + t);
      if (!sec) return;
      if (t === tabName) {
        sec.classList.remove('hidden', 'lg-tab-enter', 'lg-tab-exit');
        if (animate) {
          void sec.offsetWidth;
          sec.classList.add('lg-tab-enter');
        }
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
    if (tabName === 'cartera') {
      if (adminCarteraSubtab === 'calendario') renderAdminCarteraCalendar();
      else renderAdminCarteraList();
    }
    if (tabName === 'mapa') {
      initOrResizeAdminMap();
      populateAdminHistoryCollectors();
      if (adminMapMode === 'live') {
        if (navigator.onLine) refreshAdminLiveMap(false);
        else drawAdminLiveMarkers(null, true);
        startAdminLivePolling();
      }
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

/* ==================== TAB 1: INTERACTIVE RESUMEN & MANAGEMENT FOCUS ==================== */

let adminOverviewInFlight = null;

async function loadAdminOverviewData() {
  if (adminOverviewInFlight) return adminOverviewInFlight;
  adminOverviewInFlight = (async () => {
    try {
      const ov = await cfRequest('/api/admin/overview', { timeoutMs: 12000 });
      adminOverviewCache = ov;
      if (Array.isArray(ov.locations) && !adminLocationsCache.length) {
        adminLocationsCache = ov.locations;
      }
      saveAdminLocalCache();
      syncAdminSyncBadge(false);
      renderAdminOverviewFromCache();
    } catch (err) {
      syncAdminSyncBadge(false);
      if (adminOverviewCache) {
        renderAdminOverviewFromCache();
      } else {
        // Retry once quickly on transient cold-start timeout
        try {
          const ov2 = await cfRequest('/api/admin/overview', { timeoutMs: 15000 });
          adminOverviewCache = ov2;
          saveAdminLocalCache();
          renderAdminOverviewFromCache();
          return;
        } catch {}
        renderAdminOverviewFromCache();
        if (navigator.onLine) toast(err.message || 'Error cargando resumen de empresa', 'error');
      }
    } finally {
      adminOverviewInFlight = null;
    }
  })();
  return adminOverviewInFlight;
}

let adminProfitPeriod = 'today'; // 'today' | 'week' | 'month'

window.getAdminCollectorsListForSearch = function () {
  return adminCollectorsCache || [];
};

window.getAdminCollectorNameById = function (collectorId) {
  if (!collectorId) return '';
  const fromList = (adminCollectorsCache || []).find((c) => c.id === collectorId);
  if (fromList) return fromList.full_name || fromList.username || '';
  const fromOv = (adminOverviewCache?.byCollector || []).find((c) => c.id === collectorId);
  if (fromOv) return fromOv.full_name || fromOv.username || '';
  const fromLoc = (adminLocationsCache || []).find((l) => l.user_id === collectorId);
  if (fromLoc) return fromLoc.full_name || fromLoc.username || '';
  return '';
};

function renderAdminProfitabilityChartSvg(series = []) {
  if (!series || !series.length) {
    return '<div class="h-28 flex items-center justify-center text-[11px] text-slate-400">Sin datos suficientes para graficar.</div>';
  }
  const W = 320;
  const H = 108;
  const padTop = 16;
  const padBottom = 22;
  const chartH = H - padTop - padBottom;
  const maxVal = Math.max(
    10,
    ...series.map((s) => Math.max(Number(s.collected || 0), Number(s.interestEarned || 0)))
  );
  const count = series.length;
  const slotW = W / count;
  const barW = Math.min(20, Math.max(10, Math.floor(slotW * 0.36)));

  const barsHtml = series
    .map((s, idx) => {
      const cx = slotW * idx + slotW / 2;
      const col = Math.max(0, Number(s.collected || 0));
      const intr = Math.max(0, Number(s.interestEarned || 0));
      const hCol = Math.max(col > 0 ? 4 : 2, Math.round((col / maxVal) * chartH));
      const hIntr = Math.max(intr > 0 ? 4 : 2, Math.round((intr / maxVal) * chartH));
      const yCol = padTop + (chartH - hCol);
      const yIntr = padTop + (chartH - hIntr);
      const valShort = intr >= 1000 ? `${(intr / 1000).toFixed(1)}k` : intr > 0 ? `${Math.round(intr)}` : '';
      const x1 = cx - barW - 1.5;
      const x2 = cx + 1.5;
      const lbl = esc(s.shortLabel || s.label || '');
      return `
        <g>
          <rect x="${x1.toFixed(1)}" y="${yCol.toFixed(1)}" width="${barW}" height="${hCol}" rx="4" fill="#0ea5e9" fill-opacity="${col > 0 ? '0.78' : '0.16'}"></rect>
          <rect x="${x2.toFixed(1)}" y="${yIntr.toFixed(1)}" width="${barW}" height="${hIntr}" rx="4" fill="#10b981" fill-opacity="${intr > 0 ? '0.92' : '0.18'}"></rect>
          ${valShort ? `<text x="${cx.toFixed(1)}" y="${Math.max(10, Math.min(yCol, yIntr) - 4).toFixed(1)}" text-anchor="middle" font-size="8.5" font-weight="700" fill="currentColor" opacity="0.62">+${valShort}</text>` : ''}
          <text x="${cx.toFixed(1)}" y="${H - 6}" text-anchor="middle" font-size="9.5" font-weight="700" fill="currentColor" opacity="0.65">${lbl}</text>
        </g>`;
    })
    .join('');

  return `
    <svg viewBox="0 0 ${W} ${H}" class="w-full h-28 text-slate-600 dark:text-slate-300 select-none overflow-visible" role="img" aria-label="Gráfico de rentabilidad">
      <line x1="6" y1="${padTop + chartH}" x2="${W - 6}" y2="${padTop + chartH}" stroke="currentColor" stroke-opacity="0.14" stroke-width="1" />
      <line x1="6" y1="${padTop + chartH / 2}" x2="${W - 6}" y2="${padTop + chartH / 2}" stroke="currentColor" stroke-opacity="0.08" stroke-dasharray="3 3" stroke-width="1" />
      ${barsHtml}
    </svg>
  `;
}

function renderAdminProfitabilityCard() {
  const profCard = document.getElementById('admProfitabilityCard');
  const ov = adminOverviewCache;
  if (!profCard || !ov) return;
  const k = ov.kpis || {};
  const profData = ov.profitability || {};
  const fallbackBucket = {
    collected: Number(k.collected_today || 0),
    principalRecovered: Number(k.principal_recovered_today || 0),
    interestEarned: Number(k.interest_earned_today || 0),
    netProfit: Number(k.interest_earned_today || 0),
    series: [],
  };
  const active = profData[adminProfitPeriod] || fallbackBucket;
  const collected = Number(active.collected || 0);
  const capRec = Number(active.principalRecovered || 0);
  const intEarn = Number(active.interestEarned || 0);
  const series = Array.isArray(active.series) ? active.series : [];

  const tabBtn = (key, label) => {
    const isAct = adminProfitPeriod === key;
    return `<button type="button" data-adm-prof-period="${key}"
      class="px-2.5 py-1 rounded-full text-[10.5px] font-bold transition ${
        isAct
          ? 'bg-emerald-600 text-white shadow-2xs'
          : 'text-slate-600 dark:text-slate-300 hover:bg-slate-200/60 dark:hover:bg-white/10'
      }">${label}</button>`;
  };

  profCard.innerHTML = `
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-1.5 min-w-0">
        <i data-lucide="trending-up" class="w-4 h-4 text-emerald-500 shrink-0"></i>
        <h3 class="font-extrabold text-[13px] text-slate-900 dark:text-white truncate">Rentabilidad</h3>
      </div>
      <div class="flex items-center gap-0.5 bg-slate-100 dark:bg-white/[0.06] p-0.5 rounded-full shrink-0">
        ${tabBtn('today', 'Hoy')}
        ${tabBtn('week', 'Semana')}
        ${tabBtn('month', 'Mes')}
      </div>
    </div>

    <div class="flex items-baseline justify-between gap-2 px-0.5">
      <div>
        <p class="text-[10px] font-semibold text-slate-400">Interés ganado ${adminProfitPeriod === 'today' ? 'hoy' : adminProfitPeriod === 'week' ? 'esta semana' : 'este mes'}</p>
        <p class="text-xl font-black tracking-tight tabular-nums text-emerald-600 dark:text-emerald-400">+${money(intEarn)}</p>
      </div>
      <div class="flex items-center gap-2.5 text-[10px] font-semibold text-slate-500 dark:text-slate-400 shrink-0">
        <span class="flex items-center gap-1"><span class="w-2 h-2 rounded-full bg-sky-500 inline-block"></span>Cobrado</span>
        <span class="flex items-center gap-1"><span class="w-2 h-2 rounded-full bg-emerald-500 inline-block"></span>Interés</span>
      </div>
    </div>

    <div class="bg-slate-50/90 dark:bg-white/[0.03] rounded-2xl px-2 pt-2 pb-1 border border-slate-200/60 dark:border-white/5">
      ${renderAdminProfitabilityChartSvg(series)}
    </div>

    <div class="grid grid-cols-3 gap-2 text-center">
      <div class="bg-slate-50 dark:bg-white/[0.04] rounded-xl py-2 px-1.5 border border-slate-200/60 dark:border-white/5">
        <p class="text-[9.5px] font-semibold text-sky-600 dark:text-sky-400">Cobrado</p>
        <p class="text-xs font-black text-slate-900 dark:text-white mt-0.5 tabular-nums">${money(collected)}</p>
      </div>
      <div class="bg-slate-50 dark:bg-white/[0.04] rounded-xl py-2 px-1.5 border border-slate-200/60 dark:border-white/5">
        <p class="text-[9.5px] font-semibold text-slate-400">Capital recup.</p>
        <p class="text-xs font-black text-slate-900 dark:text-white mt-0.5 tabular-nums">${money(capRec)}</p>
      </div>
      <div class="bg-slate-50 dark:bg-white/[0.04] rounded-xl py-2 px-1.5 border border-slate-200/60 dark:border-white/5">
        <p class="text-[9.5px] font-semibold text-emerald-600 dark:text-emerald-400">Interés</p>
        <p class="text-xs font-black text-emerald-600 dark:text-emerald-400 mt-0.5 tabular-nums">+${money(intEarn)}</p>
      </div>
    </div>
  `;

  profCard.querySelectorAll('[data-adm-prof-period]').forEach((btn) => {
    btn.addEventListener('click', () => {
      adminProfitPeriod = btn.dataset.admProfPeriod;
      renderAdminProfitabilityCard();
      icons();
    });
  });
}

function renderAdminOverviewFromCache() {
  try {
    renderAdminOverviewFromCacheUnsafe();
  } catch (err) {
    console.error('[PrestaFacil] Resumen Empresa:', err);
    // Nunca dejar tarjetas vacías: mostrar estado de recuperación en las cajas sin contenido
    ['admCierreCajaCard', 'admProfitabilityCard'].forEach((id) => {
      const el = document.getElementById(id);
      if (el && !el.innerHTML.trim()) {
        el.innerHTML = `<p class="text-xs text-slate-400 text-center py-3">No se pudo mostrar esta sección. Toca <b>Sinc.</b> para reintentar.</p>`;
      }
    });
    icons();
  }
}

function renderAdminOverviewFromCacheUnsafe() {
  const ov = adminOverviewCache;
  if (!ov) {
    const kGrid = document.getElementById('admKpisGrid');
    if (kGrid && !kGrid.innerHTML.trim()) {
      kGrid.innerHTML = Array.from({ length: 4 })
        .map(
          () => `<div class="animate-pulse bg-white dark:bg-[#121214] p-3.5 rounded-2xl border border-slate-200/80 dark:border-white/10 space-y-2">
            <div class="h-2.5 w-2/3 rounded-full bg-slate-200 dark:bg-white/10"></div>
            <div class="h-5 w-1/2 rounded-full bg-slate-200 dark:bg-white/10"></div>
            <div class="h-2 w-3/4 rounded-full bg-slate-200 dark:bg-white/10"></div>
          </div>`
        )
        .join('');
    }
    ['admCierreCajaCard', 'admProfitabilityCard'].forEach((id) => {
      const el = document.getElementById(id);
      if (el && !el.innerHTML.trim()) {
        el.innerHTML = `<div class="animate-pulse space-y-2"><div class="h-3 w-1/3 rounded-full bg-slate-200 dark:bg-white/10"></div><div class="h-2 w-full rounded-full bg-slate-200 dark:bg-white/10"></div><div class="h-2 w-2/3 rounded-full bg-slate-200 dark:bg-white/10"></div></div>`;
      }
    });
    return;
  }
  const k = ov.kpis || {};
  const todayStr = ov.today || ov.date || todayPeruYmd();
  const isSunday = getPeruDayOfWeek() === 0;
  const collectedToday = Number(k.collected_today || 0);
  const lentToday = Number(k.lent_today ?? k.disbursed_today ?? 0);
  const netCashToday =
    k.net_cash_today !== undefined ? Number(k.net_cash_today) : collectedToday - lentToday;
  const paymentsCount = Number(k.payments_count_today ?? k.payments_today ?? 0);
  const goalTotal = Number(k.daily_goal_total || 0);
  const goalPct = goalTotal > 0 ? Math.min(100, Math.round((collectedToday / goalTotal) * 100)) : collectedToday > 0 ? 100 : 0;

  const teamRows = ov.byCollector || ov.ranking || [];
  const locByUser = new Map();
  (ov.locations || []).forEach((l) => locByUser.set(l.user_id, l));
  (adminLocationsCache || []).forEach((l) => locByUser.set(l.user_id, l));

  // 1. 4 Interactive KPI Cards (floating spring modal on click)
  const grid = document.getElementById('admKpisGrid');
  if (grid) {
    const cards = [
      { key: 'collected', label: 'Cobrado hoy', val: money(collectedToday), icon: 'check-circle-2', iconBg: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400', hint: `${paymentsCount} cobros · Ver` },
      { key: 'lent', label: 'Prestado hoy', val: money(lentToday), icon: 'wallet', iconBg: 'bg-amber-500/12 text-amber-600 dark:text-amber-400', hint: `En calle ${money(k.street_balance || 0)}` },
      { key: 'cash', label: 'Caja neta hoy', val: money(netCashToday), icon: 'calculator', iconBg: 'bg-sky-500/12 text-sky-600 dark:text-sky-400', hint: 'Cobros − Préstamos' },
      { key: 'mora', label: 'Morosidad', val: `${Number(k.delinquency_rate || 0).toFixed(1)}%`, icon: 'alert-triangle', iconBg: 'bg-rose-500/12 text-rose-600 dark:text-rose-400', hint: `${k.overdue_loans_count || 0} en mora · Ver` },
    ];
    grid.innerHTML = cards
      .map(
        (c) => `
          <button type="button" data-adm-kpi="${c.key}"
            class="kpi-card text-left bg-white dark:bg-[#121214] p-3.5 rounded-2xl border border-slate-200/80 dark:border-white/10 shadow-sm transition active:scale-[0.97]">
            <div class="flex items-center justify-between mb-1.5 gap-1">
              <span class="text-[11px] font-semibold text-slate-500 dark:text-slate-400 truncate">${c.label}</span>
              <span class="p-1 rounded-full ${c.iconBg} shrink-0"><i data-lucide="${c.icon}" class="w-3.5 h-3.5"></i></span>
            </div>
            <p class="text-lg font-black tracking-tight text-slate-900 dark:text-white tabular-nums">${c.val}</p>
            <p class="text-[9.5px] font-semibold text-slate-400 truncate mt-0.5">${c.hint}</p>
          </button>`
      )
      .join('');

    grid.querySelectorAll('[data-adm-kpi]').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        openAdminKpiFloatingModal(btn.dataset.admKpi, ev);
      });
    });
  }

  // 2. Cierre de Caja (barra minimalista global + medios + tarjetas de trabajadores con progreso que abren su Cierre de Caja)
  const cierreCard = document.getElementById('admCierreCajaCard');
  if (cierreCard) {
    let cash = Number(k.cash_today || 0);
    let yape = Number(k.yape_today || 0);
    let plin = Number(k.plin_today || 0);
    if (!cash && !yape && !plin && Array.isArray(ov.methodsToday)) {
      for (const m of ov.methodsToday) {
        if (m.method === 'Efectivo') cash = Number(m.total || 0);
        if (m.method === 'Yape') yape = Number(m.total || 0);
        if (m.method === 'Plin') plin = Number(m.total || 0);
      }
    }

    const workersHtml = teamRows.length
      ? teamRows
          .map((r) => {
            const colAmt = Number(r.collected_today || 0);
            const colGoal = Number(r.daily_goal || 0);
            const pct = colGoal > 0 ? Math.min(100, Math.round((colAmt / colGoal) * 100)) : colAmt > 0 ? 100 : 0;
            const loc = locByUser.get(r.id);
            const isLive = Boolean(loc && loc.is_live);
            const paysCnt = Number(r.payments_today ?? r.payments_count ?? 0);
            return `
              <button type="button" data-adm-caja-col-id="${esc(r.id)}" data-adm-caja-col-name="${esc(r.full_name)}"
                class="w-full text-left bg-slate-50/90 dark:bg-white/[0.04] hover:bg-slate-100/80 dark:hover:bg-white/[0.07] border border-slate-200/70 dark:border-white/10 rounded-2xl p-2.5 space-y-1.5 transition active:scale-[0.985]">
                <div class="flex items-center justify-between gap-2">
                  <div class="flex items-center gap-2 min-w-0">
                    <div class="relative shrink-0">
                      <div class="w-8 h-8 rounded-full bg-emerald-600/15 text-emerald-700 dark:text-emerald-300 font-black text-[11px] flex items-center justify-center">${esc(getInitials(r.full_name))}</div>
                      <span class="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-white dark:border-[#121214] ${isLive ? 'bg-emerald-500' : loc ? 'bg-amber-500' : 'bg-slate-400'}"></span>
                    </div>
                    <div class="min-w-0">
                      <p class="text-xs font-extrabold text-slate-900 dark:text-white truncate">${esc(r.full_name)}</p>
                      <p class="text-[10px] text-slate-500 dark:text-slate-400 truncate">${paysCnt} cobro${paysCnt === 1 ? '' : 's'} · Meta ${money(colGoal)}</p>
                    </div>
                  </div>
                  <div class="flex items-center gap-1.5 shrink-0">
                    <div class="text-right">
                      <p class="text-xs font-black text-emerald-600 dark:text-emerald-400 tabular-nums">${money(colAmt)}</p>
                      <p class="text-[9.5px] font-bold text-slate-400 tabular-nums">${pct}%</p>
                    </div>
                    <i data-lucide="chevron-right" class="w-3.5 h-3.5 text-slate-400"></i>
                  </div>
                </div>
                <div class="w-full h-1.5 rounded-full bg-slate-200/80 dark:bg-white/10 overflow-hidden">
                  <div class="h-full rounded-full bg-gradient-to-r from-emerald-500 to-lime-400 transition-all duration-500" style="width:${pct}%"></div>
                </div>
              </button>`;
          })
          .join('')
      : '<p class="text-xs text-slate-400 text-center py-2">Sin cobradores activos aún.</p>';

    cierreCard.innerHTML = `
      <div class="flex items-center justify-between gap-2">
        <h3 class="font-extrabold text-[13px] text-slate-900 dark:text-white flex items-center gap-1.5">
          <i data-lucide="calculator" class="w-4 h-4 text-emerald-500"></i> Cierre de Caja
        </h3>
        <span class="text-[10.5px] font-bold text-slate-500 dark:text-slate-400 tabular-nums">${isSunday ? 'Descanso' : `${goalPct}% de meta`}</span>
      </div>

      <!-- Barra minimalista de progreso diario integrada en Cierre de Caja -->
      <div class="space-y-1">
        <div class="w-full h-1.5 rounded-full bg-slate-200/80 dark:bg-white/10 overflow-hidden">
          <div class="h-full rounded-full bg-gradient-to-r from-emerald-500 to-lime-400 transition-all duration-500" style="width:${goalPct}%"></div>
        </div>
        <div class="flex items-center justify-between text-[10.5px] text-slate-500 dark:text-slate-400 tabular-nums">
          <span>Hoy: <b class="text-slate-900 dark:text-white">${money(collectedToday)}</b></span>
          <span>Meta: <b class="text-slate-700 dark:text-slate-200">${isSunday ? 'S/ 0.00' : money(goalTotal)}</b></span>
        </div>
      </div>

      <!-- Medios de pago hoy -->
      <div class="grid grid-cols-3 divide-x divide-slate-200/70 dark:divide-white/10 text-center bg-slate-900/[0.03] dark:bg-white/[0.04] rounded-2xl py-2">
        <div class="px-1.5">
          <p class="text-[9.5px] font-semibold text-slate-500 dark:text-slate-400 flex items-center justify-center gap-1">
            <span class="w-1.5 h-1.5 rounded-full bg-emerald-500 inline-block"></span> Efectivo
          </p>
          <p class="text-xs font-black text-slate-900 dark:text-white mt-0.5 tabular-nums">${money(cash)}</p>
        </div>
        <div class="px-1.5">
          <p class="text-[9.5px] font-semibold text-slate-500 dark:text-slate-400 flex items-center justify-center gap-1">
            <span class="w-1.5 h-1.5 rounded-full bg-purple-500 inline-block"></span> Yape
          </p>
          <p class="text-xs font-black text-slate-900 dark:text-white mt-0.5 tabular-nums">${money(yape)}</p>
        </div>
        <div class="px-1.5">
          <p class="text-[9.5px] font-semibold text-slate-500 dark:text-slate-400 flex items-center justify-center gap-1">
            <span class="w-1.5 h-1.5 rounded-full bg-sky-500 inline-block"></span> Plin
          </p>
          <p class="text-xs font-black text-slate-900 dark:text-white mt-0.5 tabular-nums">${money(plin)}</p>
        </div>
      </div>

      <!-- Tarjetas por cobrador (tocar abre el Cierre de Caja detallado de ese cobrador) -->
      <div class="space-y-2 pt-0.5">
        ${workersHtml}
      </div>
    `;

    cierreCard.querySelectorAll('[data-adm-caja-col-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const colId = btn.dataset.admCajaColId;
        const colName = btn.dataset.admCajaColName;
        if (typeof window.openCajaHistoryModal === 'function') {
          window.openCajaHistoryModal(null, { collectorId: colId, collectorName: colName });
        }
      });
    });
  }

  // 3. Rentabilidad (Hoy / Semana / Mes con gráfico SVG)
  renderAdminProfitabilityCard();

  // 4. Préstamos Pendientes de Aprobación (tope autónomo de cobrador)
  const pendingBox = document.getElementById('admPendingLoansBox');
  const pendingLoans = ov.pendingLoans || [];
  if (pendingBox) {
    if (pendingLoans.length > 0) {
      pendingBox.classList.remove('hidden');
      pendingBox.innerHTML = `
        <div class="bg-amber-500/[0.08] border border-amber-500/30 rounded-2xl p-3.5 space-y-2.5">
          <div class="flex items-center justify-between gap-2">
            <span class="font-extrabold text-xs text-amber-800 dark:text-amber-300 flex items-center gap-1.5">
              <i data-lucide="shield-alert" class="w-4 h-4 text-amber-500"></i> Préstamos por aprobar (${pendingLoans.length})
            </span>
          </div>
          <div class="space-y-2">
            ${pendingLoans
              .map(
                (pl) => `
              <div onclick="window.openClientDetail && window.openClientDetail('${esc(pl.client_id)}', '${esc(pl.id)}')" class="cursor-pointer bg-white dark:bg-[#121214] rounded-xl p-2.5 border border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2 active:scale-[0.99] transition">
                <div class="min-w-0">
                  <p class="text-xs font-extrabold text-slate-900 dark:text-white truncate">${esc(pl.client_name || 'Cliente')}</p>
                  <p class="text-[10.5px] text-slate-500 dark:text-slate-400 truncate">Capital <b class="text-amber-600 dark:text-amber-400 tabular-nums">${money(pl.principal)}</b> (Total ${money(pl.total)}) · ${esc(pl.collector_name || 'Cobrador')}</p>
                </div>
                <div class="flex items-center gap-1.5 shrink-0" onclick="event.stopPropagation()">
                  <button type="button" onclick="window.handleAdminLoanApproval('${esc(pl.id)}', 'approved')" class="px-2.5 py-1.5 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[10.5px]">Aprobar</button>
                  <button type="button" onclick="window.handleAdminLoanApproval('${esc(pl.id)}', 'rejected')" class="px-2.5 py-1.5 rounded-full bg-rose-500/15 text-rose-600 dark:text-rose-300 font-bold text-[10.5px]">Rechazar</button>
                </div>
              </div>`
              )
              .join('')}
          </div>
        </div>
      `;
    } else {
      pendingBox.classList.add('hidden');
      pendingBox.innerHTML = '';
    }
  }

  // 6. Panel de Gestión Prioritaria: Cobradores GPS + Mora Crítica (sin Conciliación/Cuadre de Caja Hoy)
  const focusBox = document.getElementById('admManagementFocusBox');
  if (focusBox) {
    const data = hostHooks?.getAppData ? hostHooks.getAppData() : { clients: [], loans: [] };
    const criticalOverdue = (data.clients || [])
      .map((c) => ({ c, fin: getClientStatusForAdmin(c, data.loans || []) }))
      .filter((x) => x.fin.overdueDays >= 3)
      .sort((a, b) => b.fin.overdueDays - a.fin.overdueDays)
      .slice(0, 4);

    focusBox.innerHTML = `
      <!-- 1. Cobradores activos con antigüedad de GPS -->
      <div class="bg-white dark:bg-[#121214] rounded-2xl p-3.5 border border-slate-200/80 dark:border-white/10 shadow-sm space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <h3 class="font-extrabold text-xs text-slate-900 dark:text-white flex items-center gap-1.5">
            <i data-lucide="radar" class="w-4 h-4 text-emerald-500"></i> Cobradores Activos y GPS
          </h3>
          <button type="button" id="btnFocusGoLive" class="text-[11px] font-bold text-emerald-600 dark:text-emerald-400">Abrir mapa</button>
        </div>
        <div class="space-y-2">
          ${
            teamRows.length
              ? teamRows
                  .slice(0, 5)
                  .map((r) => {
                    const loc = locByUser.get(r.id);
                    const ago = loc ? formatMinutesAgo(loc.minutes_ago, loc.updated_at) : 'Sin señal GPS';
                    const isLive = Boolean(loc && loc.is_live);
                    const pct = Number(r.daily_goal || 0) > 0 ? Math.min(100, Math.round((Number(r.collected_today || 0) / Number(r.daily_goal)) * 100)) : 0;
                    return `
                      <div onclick="window.openAdminCollectorDetail('${esc(r.id)}', 'resumen')" class="cursor-pointer bg-slate-50 dark:bg-white/[0.04] rounded-2xl p-2.5 flex items-center justify-between gap-2 active:scale-[0.99] transition">
                        <div class="flex items-center gap-2.5 min-w-0 flex-1">
                          <div class="relative shrink-0">
                            <div class="w-8 h-8 rounded-full bg-emerald-600/15 text-emerald-700 dark:text-emerald-300 font-black text-[11px] flex items-center justify-center">${esc(getInitials(r.full_name))}</div>
                            <span class="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-white dark:border-[#121214] ${isLive ? 'bg-emerald-500' : loc ? 'bg-amber-500' : 'bg-slate-400'}"></span>
                          </div>
                          <div class="min-w-0">
                            <p class="text-xs font-extrabold text-slate-900 dark:text-white truncate">${esc(r.full_name)}</p>
                            <p class="text-[10px] ${isLive ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'} font-semibold truncate">${esc(ago)} · ${pct}% meta</p>
                          </div>
                        </div>
                        <div class="flex items-center gap-1 shrink-0" onclick="event.stopPropagation()">
                          <button type="button" onclick="window.openAdminCollectorDetail('${esc(r.id)}', 'auditar')"
                            class="px-2.5 py-1 rounded-full bg-indigo-500/12 text-indigo-700 dark:text-indigo-300 text-[10px] font-bold">Actividad</button>
                          <button type="button" onclick="window.openCollectorTrailToday('${esc(r.id)}')"
                            class="px-2.5 py-1 rounded-full bg-sky-500/12 text-sky-700 dark:text-sky-300 text-[10px] font-bold">GPS</button>
                        </div>
                      </div>`;
                  })
                  .join('')
              : '<p class="text-xs text-slate-400 text-center py-2">Sin cobradores activos aún.</p>'
          }
        </div>
      </div>

      <!-- 2. Mora crítica (≥3 días de atraso) -->
      <div class="bg-white dark:bg-[#121214] rounded-2xl p-3.5 border border-slate-200/80 dark:border-white/10 shadow-sm space-y-2.5">
        <div class="flex items-center justify-between gap-2">
          <h3 class="font-extrabold text-xs text-slate-900 dark:text-white flex items-center gap-1.5">
            <i data-lucide="flame" class="w-4 h-4 text-rose-500"></i> Mora Crítica (≥3 días)
          </h3>
          <button type="button" id="btnFocusGoMora" class="text-[11px] font-bold text-rose-600 dark:text-rose-400">Ver todos en Cartera</button>
        </div>
        <div class="space-y-1.5">
          ${
            criticalOverdue.length
              ? criticalOverdue
                  .map(({ c, fin }) => {
                    const waDigits = cleanWaPhone(c.phone);
                    const waUrl = waDigits ? `https://wa.me/${waDigits}?text=${encodeURIComponent(`Hola ${c.name}, le recordamos regularizar sus ${fin.overdueDays} cuotas pendientes (saldo ${money(fin.remaining)}).`)}` : '';
                    return `
                      <div onclick="window.openClientDetail && window.openClientDetail('${esc(c.id)}')" class="cursor-pointer bg-rose-500/[0.06] border border-rose-500/20 rounded-2xl px-3 py-2 flex items-center justify-between gap-2 active:scale-[0.99] transition">
                        <div class="min-w-0">
                          <p class="text-xs font-extrabold text-slate-900 dark:text-white truncate">${esc(c.name)}</p>
                          <p class="text-[10px] font-bold text-rose-600 dark:text-rose-400">${fin.overdueDays} días de atraso · Saldo ${money(fin.remaining)}</p>
                        </div>
                        <div class="flex items-center gap-1.5 shrink-0" onclick="event.stopPropagation()">
                          ${waUrl ? `<a href="${waUrl}" target="_blank" rel="noopener" class="px-2.5 py-1 rounded-full bg-emerald-600 text-white text-[10px] font-bold">WhatsApp</a>` : ''}
                          <button type="button" onclick="window.openClientDetail && window.openClientDetail('${esc(c.id)}')" class="px-2.5 py-1 rounded-full bg-white dark:bg-white/10 text-slate-700 dark:text-slate-200 text-[10px] font-bold">Ver ficha</button>
                        </div>
                      </div>`;
                  })
                  .join('')
              : '<p class="text-xs text-emerald-600 dark:text-emerald-400 font-semibold text-center py-2">Sin clientes en mora crítica hoy.</p>'
          }
        </div>
      </div>
    `;

    focusBox.querySelector('#btnFocusGoLive')?.addEventListener('click', () => switchAdminEmpresaTab('mapa', true));
    focusBox.querySelector('#btnFocusGoMora')?.addEventListener('click', () => {
      adminCarteraStatusFilter = 'mora';
      setAdminCarteraSubtab('cartera');
      switchAdminEmpresaTab('cartera', true);
      syncCarteraStatusChipsUI();
      renderAdminCarteraList();
    });
  }
  icons();
}

window.handleAdminLoanApproval = async function (loanId, decision) {
  const isApprove = decision === 'approved';
  const proceed = async () => {
    try {
      await cfRequest(`/api/admin/loans/${encodeURIComponent(loanId)}/approval`, {
        method: 'POST',
        body: { decision },
      });
      toast(isApprove ? 'Préstamo aprobado y activo.' : 'Préstamo rechazado y archivado.');
      if (hostHooks?.syncFromCloud) await hostHooks.syncFromCloud(false);
      await loadAdminOverviewData();
      renderAdminCarteraList();
    } catch (err) {
      toast(err.message || 'No se pudo procesar la aprobación.', 'error');
    }
  };
  if (!isApprove && typeof window.askConfirmAction === 'function') {
    window.askConfirmAction('¿Rechazar y archivar este préstamo pendiente de aprobación?', proceed);
  } else {
    proceed();
  }
};

function openAdminKpiFloatingModal(key, ev = null) {
  if (!adminOverviewCache) return;
  const titleEl = document.getElementById('kpiDrawerTitle');
  const bodyEl = document.getElementById('kpiDrawerBody');
  if (!titleEl || !bodyEl) return;

  const ov = adminOverviewCache;
  const data = hostHooks?.getAppData ? hostHooks.getAppData() : { clients: [], loans: [], payments: [] };
  const todayStr = ov.today || ov.date || todayPeruYmd();

  if (key === 'collected') {
    const todayPays = (data.payments || []).filter((p) => p.date === todayStr).slice(0, 25);
    const cliMap = new Map((data.clients || []).map((c) => [c.id, c]));
    titleEl.textContent = `Cobros de Hoy (${todayPays.length})`;
    bodyEl.innerHTML = `
      <div class="flex items-center justify-between gap-2 pb-1">
        <span class="text-xs font-bold text-slate-500">Total cobrado hoy: <b class="text-emerald-600 dark:text-emerald-400 tabular-nums">${money(ov.kpis?.collected_today || 0)}</b></span>
        <button type="button" id="btnKpiExportCsv" class="px-3 py-1 rounded-full bg-slate-100 dark:bg-white/10 text-[11px] font-bold text-slate-700 dark:text-slate-200 flex items-center gap-1">
          <i data-lucide="download" class="w-3 h-3"></i> CSV
        </button>
      </div>
      <div class="space-y-1.5">
        ${
          todayPays.length
            ? todayPays
                .map((p) => {
                  const cl = cliMap.get(p.clientId);
                  return `<div onclick="window.closeKpiDetail && window.closeKpiDetail(); window.openClientDetail && window.openClientDetail('${esc(p.clientId)}')" class="cursor-pointer flex items-center justify-between gap-2 bg-slate-50 dark:bg-white/5 px-3 py-2.5 rounded-2xl border border-slate-200/60 dark:border-white/10 active:scale-[0.98] transition">
                    <div class="min-w-0">
                      <p class="text-xs font-bold text-slate-900 dark:text-white truncate">${esc(cl?.name || 'Cliente')}</p>
                      <p class="text-[10.5px] text-slate-500">${esc(p.time || '')} · ${esc(p.method)}</p>
                    </div>
                    <span class="text-xs font-black text-emerald-600 dark:text-emerald-400 tabular-nums shrink-0">${money(p.amount)}</span>
                  </div>`;
                })
                .join('')
            : '<p class="text-xs text-slate-400 text-center py-4">Sin pagos registrados hoy.</p>'
        }
      </div>
    `;
    bodyEl.querySelector('#btnKpiExportCsv')?.addEventListener('click', exportAdminPaymentsCsv);
  } else if (key === 'lent') {
    const todayLoans = (data.loans || []).filter((l) => l.startDate === todayStr);
    const activeLoans = (data.loans || []).filter((l) => l.status === 'activo');
    const streetBal = activeLoans.reduce((s, l) => s + Math.max(0, Number(l.total || 0) - Number(l.paidAmount || 0)), 0);
    const cliMap = new Map((data.clients || []).map((c) => [c.id, c]));
    titleEl.textContent = 'Colocación y Cartera Activa';
    bodyEl.innerHTML = `
      <div class="grid grid-cols-2 gap-2 pb-1">
        <div class="bg-amber-500/10 border border-amber-500/20 rounded-2xl p-2.5 text-center">
          <p class="text-[10px] font-bold text-amber-700 dark:text-amber-300">Desembolsado hoy</p>
          <p class="text-sm font-black text-slate-900 dark:text-white tabular-nums">${money(ov.kpis?.lent_today || 0)}</p>
        </div>
        <div class="bg-slate-50 dark:bg-white/5 border border-slate-200/70 dark:border-white/10 rounded-2xl p-2.5 text-center">
          <p class="text-[10px] font-bold text-slate-500">Total en calle</p>
          <p class="text-sm font-black text-slate-900 dark:text-white tabular-nums">${money(streetBal)}</p>
        </div>
      </div>
      <div class="space-y-1.5">
        ${
          todayLoans.length
            ? todayLoans
                .map((l) => {
                  const cl = cliMap.get(l.clientId);
                  return `<div onclick="window.closeKpiDetail && window.closeKpiDetail(); window.openClientDetail && window.openClientDetail('${esc(l.clientId)}')" class="cursor-pointer flex items-center justify-between gap-2 bg-slate-50 dark:bg-white/5 px-3 py-2.5 rounded-2xl border border-slate-200/60 dark:border-white/10 active:scale-[0.98] transition">
                    <div class="min-w-0">
                      <p class="text-xs font-bold text-slate-900 dark:text-white truncate">${esc(cl?.name || 'Cliente')}</p>
                      <p class="text-[10.5px] text-slate-500">Cuota ${money(l.dailyQuota)} · Total ${money(l.total)}</p>
                    </div>
                    <span class="text-xs font-black text-amber-600 dark:text-amber-400 tabular-nums shrink-0">${money(l.principal)}</span>
                  </div>`;
                })
                .join('')
            : `<p class="text-xs text-slate-400 text-center py-4">Sin desembolsos nuevos hoy (${activeLoans.length} préstamos activos en calle).</p>`
        }
      </div>
    `;
  } else if (key === 'cash') {
    const colToday = Number(ov.kpis?.collected_today || 0);
    const lentTodayVal = Number(ov.kpis?.lent_today ?? ov.kpis?.disbursed_today ?? 0);
    const netVal = Number(ov.kpis?.net_cash_today ?? (colToday - lentTodayVal));
    const teamRows = ov.byCollector || ov.ranking || [];
    titleEl.textContent = 'Caja Neta de Hoy';
    bodyEl.innerHTML = `
      <div class="grid grid-cols-3 gap-2 text-center pb-1">
        <div class="bg-emerald-500/10 border border-emerald-500/20 rounded-2xl p-2.5">
          <p class="text-[9.5px] font-bold text-emerald-700 dark:text-emerald-300">Cobrado</p>
          <p class="text-xs font-black text-slate-900 dark:text-white mt-0.5 tabular-nums">${money(colToday)}</p>
        </div>
        <div class="bg-amber-500/10 border border-amber-500/20 rounded-2xl p-2.5">
          <p class="text-[9.5px] font-bold text-amber-700 dark:text-amber-300">Prestado</p>
          <p class="text-xs font-black text-slate-900 dark:text-white mt-0.5 tabular-nums">-${money(lentTodayVal)}</p>
        </div>
        <div class="bg-sky-500/10 border border-sky-500/20 rounded-2xl p-2.5">
          <p class="text-[9.5px] font-bold text-sky-700 dark:text-sky-300">Caja neta</p>
          <p class="text-xs font-black ${netVal >= 0 ? 'text-sky-600 dark:text-sky-400' : 'text-rose-600 dark:text-rose-400'} mt-0.5 tabular-nums">${money(netVal)}</p>
        </div>
      </div>
      <p class="text-[10.5px] text-slate-500 dark:text-slate-400 px-0.5">Toca un cobrador para ver su Cierre de Caja detallado (cobros, préstamos nuevos y renovaciones):</p>
      <div class="space-y-1.5">
        ${
          teamRows.length
            ? teamRows
                .map(
                  (r) => `
                  <button type="button" data-kpi-cash-col="${esc(r.id)}" data-kpi-cash-name="${esc(r.full_name)}"
                    class="w-full text-left flex items-center justify-between gap-2 bg-slate-50 dark:bg-white/5 px-3 py-2.5 rounded-2xl border border-slate-200/60 dark:border-white/10 active:scale-[0.98] transition">
                    <div class="min-w-0">
                      <p class="text-xs font-bold text-slate-900 dark:text-white truncate">${esc(r.full_name)}</p>
                      <p class="text-[10px] text-slate-500">${Number(r.payments_today || 0)} cobro(s) · Meta ${money(r.daily_goal || 0)}</p>
                    </div>
                    <div class="flex items-center gap-1.5 shrink-0">
                      <span class="text-xs font-black text-emerald-600 dark:text-emerald-400 tabular-nums">${money(r.collected_today || 0)}</span>
                      <i data-lucide="chevron-right" class="w-3.5 h-3.5 text-slate-400"></i>
                    </div>
                  </button>`
                )
                .join('')
            : '<p class="text-xs text-slate-400 text-center py-3">Sin cobradores activos aún.</p>'
        }
      </div>
    `;
    bodyEl.querySelectorAll('[data-kpi-cash-col]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const colId = btn.dataset.kpiCashCol;
        const colName = btn.dataset.kpiCashName;
        window.closeKpiDetail?.();
        if (typeof window.openCajaHistoryModal === 'function') {
          window.openCajaHistoryModal(null, { collectorId: colId, collectorName: colName });
        }
      });
    });
  } else if (key === 'mora' || key === 'mora_critica') {
    const isCritical = key === 'mora_critica';
    const overdueClients = (data.clients || [])
      .map((c) => ({ c, fin: getClientStatusForAdmin(c, data.loans || []) }))
      .filter((x) => (isCritical ? x.fin.overdueDays >= 3 : x.fin.status === 'mora'))
      .sort((a, b) => b.fin.overdueDays - a.fin.overdueDays);
    titleEl.textContent = isCritical
      ? `Mora Crítica ≥3 días (${overdueClients.length})`
      : `Clientes en Mora (${overdueClients.length})`;
    bodyEl.innerHTML = `
      <div class="flex items-center justify-between gap-2 pb-1">
        <span class="text-xs font-bold text-rose-600 dark:text-rose-400">Tasa de morosidad: ${Number(ov.kpis?.delinquency_rate || 0).toFixed(1)}%</span>
        <button type="button" id="btnKpiGoCarteraMora" class="px-3 py-1 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[11px] font-bold">Filtrar Cartera</button>
      </div>
      <div class="space-y-1.5">
        ${
          overdueClients.length
            ? overdueClients
                .slice(0, 25)
                .map(({ c, fin }) => {
                  const waDigits = cleanWaPhone(c.phone);
                  const waUrl = waDigits
                    ? `https://wa.me/${waDigits}?text=${encodeURIComponent(`Hola ${c.name}, le recordamos regularizar sus ${fin.overdueDays} cuota(s) vencidas (saldo ${money(fin.remaining)}).`)}`
                    : '';
                  return `<div onclick="window.closeKpiDetail && window.closeKpiDetail(); window.openClientDetail && window.openClientDetail('${esc(c.id)}')" class="cursor-pointer flex items-center justify-between gap-2 bg-rose-500/[0.06] border border-rose-500/20 px-3 py-2.5 rounded-2xl active:scale-[0.98] transition">
                    <div class="min-w-0 flex-1">
                      <p class="text-xs font-bold text-slate-900 dark:text-white truncate">${esc(c.name)}</p>
                      <p class="text-[10.5px] text-rose-600 dark:text-rose-400 font-semibold">${fin.overdueDays} día(s) de atraso · ${money(fin.remaining)}</p>
                    </div>
                    <div class="flex items-center gap-1.5 shrink-0">
                      ${waUrl ? `<a href="${waUrl}" target="_blank" rel="noopener" onclick="event.stopPropagation()" class="px-2.5 py-1 rounded-full bg-emerald-600 text-white text-[10px] font-bold">WhatsApp</a>` : ''}
                      <span class="px-2.5 py-1 rounded-full bg-white dark:bg-white/10 text-slate-700 dark:text-slate-200 text-[10px] font-bold">Ficha</span>
                    </div>
                  </div>`;
                })
                .join('')
            : '<p class="text-xs text-emerald-600 dark:text-emerald-400 text-center py-4 font-bold">¡Excelente! No hay clientes en mora.</p>'
        }
      </div>
    `;
    bodyEl.querySelector('#btnKpiGoCarteraMora')?.addEventListener('click', () => {
      window.closeKpiDetail?.();
      adminCarteraStatusFilter = 'mora';
      setAdminCarteraSubtab('cartera');
      switchAdminEmpresaTab('cartera', true);
      syncCarteraStatusChipsUI();
      renderAdminCarteraList();
    });
  }

  icons();
  if (typeof window.openModalAtOrigin === 'function') {
    window.openModalAtOrigin('modalKpiDetail', ev);
  } else {
    document.getElementById('modalKpiDetail')?.classList.remove('hidden');
  }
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
            ${activeCols.map((c) => `<option value="${esc(c.id)}">${esc(c.full_name)} (${esc(cleanAtUsername(c.username))})</option>`).join('')}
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
        <div onclick="window.openAdminCollectorDetail('${esc(c.id)}')" class="cursor-pointer bg-white dark:bg-[#121214] p-3.5 rounded-2xl border border-slate-200/80 dark:border-white/10 space-y-2.5 active:scale-[0.99] transition">
          <div class="flex items-center justify-between gap-2.5">
            <div class="flex items-center gap-2.5 min-w-0">
              <div class="w-10 h-10 rounded-2xl bg-emerald-600/15 text-emerald-700 dark:text-emerald-300 font-black text-sm flex items-center justify-center shrink-0">${esc(getInitials(c.full_name))}</div>
              <div class="min-w-0">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <p class="font-extrabold text-sm text-slate-900 dark:text-white truncate">${esc(c.full_name)}</p>
                  ${pinBadgeHtml(c.pin_status)}
                  ${c.status !== 'active' ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/15 text-rose-600">Desactivado</span>' : ''}
                </div>
                <p class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">${esc(cleanAtUsername(c.username))} · ${c.client_count || 0} clientes · Hoy <b class="text-emerald-600 dark:text-emerald-400 tabular-nums">${money(c.collected_today)}</b></p>
              </div>
            </div>
          </div>
          <div class="flex items-center gap-2 pt-1.5 border-t border-slate-100 dark:border-white/10" onclick="event.stopPropagation()">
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

/* ==================== TAB 3: CARTERA / CALENDARIO (ESTILO CONTROL DE PRÉSTAMOS) ==================== */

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
      `<option value="todos">Todos (${clients.length})</option>` +
      adminCollectorsCache
        .map((c) => `<option value="${esc(c.id)}">${esc(c.full_name)} (${counts.get(c.id) || 0})</option>`)
        .join('') +
      (unassignedCount > 0 ? `<option value="unassigned">Sin asignar (${unassignedCount})</option>` : '');
    sel.value = adminCarteraCollectorFilter;
  }
}

function syncCarteraStatusChipsUI() {
  document.querySelectorAll('.adm-cstatus-chip').forEach((b) => {
    b.classList.toggle('active', b.dataset.admCstatus === adminCarteraStatusFilter);
  });
}

function buildLoansByClientMap(loans) {
  const map = new Map();
  for (const l of loans || []) {
    if (!map.has(l.clientId)) map.set(l.clientId, []);
    map.get(l.clientId).push(l);
  }
  return map;
}

function getClientStatusForAdmin(client, loansOrMap) {
  const clientLoans = loansOrMap instanceof Map ? loansOrMap.get(client.id) || [] : (loansOrMap || []).filter((l) => l.clientId === client.id);
  const activeLoans = clientLoans.filter((l) => l.status === 'activo');
  if (!activeLoans.length) {
    const lastLoan = clientLoans[0] || null;
    const lastLen = Array.isArray(lastLoan?.schedule) && lastLoan.schedule.length > 0 ? lastLoan.schedule.length : 24;
    return {
      status: 'pagado',
      remaining: 0,
      dailyQuota: 0,
      overdueDays: 0,
      paidQuotas: lastLoan ? lastLen : 0,
      totalQuotas: lastLen,
      progressPct: lastLoan ? 100 : 0,
      totalAmount: Number(lastLoan?.total || 0),
      activeLoanId: lastLoan?.id || null,
      loansCount: clientLoans.length,
    };
  }

  const todayStr = todayPeruYmd();
  let remaining = 0;
  let dailyQuota = 0;
  let overdueDays = 0;
  let paidQuotas = 0;
  let totalAmount = 0;
  let totalQuotas = 0;
  for (const l of activeLoans) {
    const sched = Array.isArray(l.schedule) ? l.schedule : [];
    const targetQ = sched.length > 0 ? sched.length : 24;
    totalQuotas += targetQ;
    const rem = Math.max(0, Number(l.total || 0) - Number(l.paidAmount || 0));
    remaining += rem;
    totalAmount += Number(l.total || 0);
    dailyQuota += Number(l.dailyQuota || 0);
    const dueUntilYesterday = sched.filter((d) => d < todayStr).length;
    const paidQ = l.dailyQuota > 0 ? Math.min(targetQ, Math.floor((Number(l.paidAmount || 0) + 0.01) / Number(l.dailyQuota))) : 0;
    paidQuotas += paidQ;
    const lag = Math.max(0, dueUntilYesterday - paidQ);
    if (lag > overdueDays) overdueDays = lag;
  }
  const progressPct = totalQuotas > 0 ? Math.min(100, Math.round((paidQuotas / totalQuotas) * 100)) : 0;
  return {
    status: overdueDays > 0 ? 'mora' : 'al_dia',
    remaining,
    dailyQuota,
    overdueDays,
    paidQuotas,
    totalQuotas,
    progressPct,
    totalAmount,
    activeLoanId: activeLoans[0]?.id || null,
    loansCount: activeLoans.length,
  };
}

function renderClientAvatarHtml(client) {
  const rawPhoto = client?.photos?.photoProfile || '';
  const photoUrl = rawPhoto ? safeImageSrc(rawPhoto) : '';
  const name = client?.name || `${client?.firstName || ''} ${client?.lastName || ''}`.trim() || 'C';
  if (rawPhoto && photoUrl && !photoUrl.startsWith('data:image/svg')) {
    return `<img src="${photoUrl}" alt="${esc(name)}" loading="lazy"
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
  const loansByClient = buildLoansByClientMap(data.loans || []);
  const colMap = new Map(adminCollectorsCache.map((c) => [c.id, c]));
  const q = adminCarteraSearch.trim().toLowerCase();

  // O(N+M) pre-indexed lookup
  const base = clients
    .map((c) => ({ client: c, fin: getClientStatusForAdmin(c, loansByClient) }))
    .filter(({ client }) => {
      if (adminCarteraCollectorFilter === 'unassigned') {
        if (client.assignedCollectorId) return false;
      } else if (adminCarteraCollectorFilter !== 'todos') {
        if (client.assignedCollectorId !== adminCarteraCollectorFilter) return false;
      }
      if (q) {
        const hay = `${client.name || ''} ${client.firstName || ''} ${client.lastName || ''} ${client.dni || ''} ${client.phone || ''} ${client.address || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

  const statusCounts = { todos: base.length, al_dia: 0, mora: 0, pagado: 0 };
  base.forEach(({ fin }) => {
    if (statusCounts[fin.status] !== undefined) statusCounts[fin.status]++;
  });
  Object.entries(statusCounts).forEach(([k, val]) => {
    const el = document.getElementById(`admCStatusCount-${k}`);
    if (el) el.textContent = String(val);
  });
  syncCarteraStatusChipsUI();

  const filtered = base
    .filter(({ fin }) => adminCarteraStatusFilter === 'todos' || fin.status === adminCarteraStatusFilter)
    .sort((a, b) => b.fin.overdueDays - a.fin.overdueDays || b.fin.remaining - a.fin.remaining);

  const counterEl = document.getElementById('admCarteraCounter');
  if (counterEl) {
    counterEl.textContent = `${filtered.length} de ${clients.length} cliente(s) · ${statusCounts.mora} en mora`;
  }

  listEl.innerHTML = filtered.length
    ? filtered
        .map(({ client, fin }) => {
          const owner = client.assignedCollectorId ? colMap.get(client.assignedCollectorId) : null;
          const ownerFirst = owner ? String(owner.full_name || owner.username).split(/\s+/)[0] : 'Sin asignar';
          const barColor = fin.status === 'mora' ? 'bg-rose-500' : fin.status === 'pagado' ? 'bg-sky-500' : 'bg-emerald-500';
          const statusPill =
            fin.status === 'mora'
              ? `<span class="px-1.5 py-0.5 rounded-full text-[9.5px] font-bold bg-rose-500/15 text-rose-600 dark:text-rose-300 shrink-0">Mora ${fin.overdueDays}d</span>`
              : fin.status === 'al_dia'
                ? `<span class="px-1.5 py-0.5 rounded-full text-[9.5px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 shrink-0">Al día</span>`
                : `<span class="px-1.5 py-0.5 rounded-full text-[9.5px] font-bold bg-sky-500/15 text-sky-700 dark:text-sky-300 shrink-0">Pagado</span>`;

          // Compact card with client photo + Control de Préstamos progress/mora bar + clean "Ver ficha" CTA
          return `
            <div class="bg-white dark:bg-[#121214] px-3 py-2.5 rounded-2xl border border-slate-200/80 dark:border-white/10 shadow-2xs space-y-2">
              <div class="flex items-center justify-between gap-2.5">
                <div onclick="window.openClientDetail && window.openClientDetail('${esc(client.id)}')" class="flex items-center gap-2.5 min-w-0 flex-1 cursor-pointer">
                  ${renderClientAvatarHtml(client)}
                  <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-1.5 min-w-0">
                      <p class="font-extrabold text-[13px] text-slate-900 dark:text-white truncate">${esc(client.name || `${client.firstName} ${client.lastName}`)}</p>
                      ${statusPill}
                    </div>
                    <p class="text-[10.5px] text-slate-500 dark:text-slate-400 truncate mt-0.5">
                      ${esc(ownerFirst)}${fin.dailyQuota > 0 ? ` · Cuota ${money(fin.dailyQuota)}` : ''} · Saldo <b class="${fin.status === 'mora' ? 'text-rose-600 dark:text-rose-400' : 'text-slate-800 dark:text-slate-200'} tabular-nums">${money(fin.remaining)}</b>
                    </p>
                  </div>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button type="button" onclick="window.openClientDetail && window.openClientDetail('${esc(client.id)}')"
                    class="px-3 py-1.5 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[11px] active:scale-95 transition">
                    Ver ficha
                  </button>
                  <button type="button" onclick="window.openReassignSingleClientSheet('${esc(client.id)}')" title="Reasignar cobrador"
                    class="w-8 h-8 rounded-full bg-slate-100 dark:bg-white/10 text-indigo-600 dark:text-indigo-300 flex items-center justify-center active:scale-95 transition">
                    <i data-lucide="arrow-left-right" class="w-3.5 h-3.5"></i>
                  </button>
                </div>
              </div>
              <div class="flex items-center gap-2 pl-12">
                <div class="flex-1 h-1.5 rounded-full bg-slate-200/80 dark:bg-white/10 overflow-hidden">
                  <div class="h-full rounded-full ${barColor} transition-all duration-300" style="width:${fin.progressPct}%"></div>
                </div>
                <span class="text-[10px] font-bold text-slate-500 dark:text-slate-400 tabular-nums shrink-0">${fin.paidQuotas}/${fin.totalQuotas} cuotas</span>
              </div>
            </div>
          `;
        })
        .join('')
    : '<div class="bg-white dark:bg-[#121214] p-6 rounded-2xl border border-slate-200/80 dark:border-white/10 text-center text-xs text-slate-400">No se encontraron clientes con estos filtros.</div>';

  icons();
}

function renderAdminCarteraCalendar() {
  const dateStr = adminCalendarSelectedDate || todayPeruYmd();
  const data = hostHooks?.getAppData ? hostHooks.getAppData() : { clients: [], loans: [], payments: [] };
  const clients = data.clients || [];
  const loans = data.loans || [];
  const payments = data.payments || [];
  const cliMap = new Map(clients.map((c) => [c.id, c]));
  const colMap = new Map(adminCollectorsCache.map((c) => [c.id, c]));
  const q = adminCarteraSearch.trim().toLowerCase();

  const matchesCollector = (cl) => {
    if (!cl) return false;
    if (adminCarteraCollectorFilter === 'unassigned') return !cl.assignedCollectorId;
    if (adminCarteraCollectorFilter !== 'todos') return cl.assignedCollectorId === adminCarteraCollectorFilter;
    return true;
  };
  const matchesQuery = (cl) => {
    if (!q) return true;
    return `${cl?.name || ''} ${cl?.dni || ''} ${cl?.phone || ''}`.toLowerCase().includes(q);
  };

  // Payments on selected date
  const dayPays = payments.filter((p) => {
    if (p.date !== dateStr) return false;
    const cl = cliMap.get(p.clientId);
    return matchesCollector(cl) && matchesQuery(cl);
  });
  const paidByClient = new Map();
  dayPays.forEach((p) => paidByClient.set(p.clientId, (paidByClient.get(p.clientId) || 0) + Number(p.amount || 0)));

  // Active loans with a scheduled installment on selected date
  const scheduled = loans
    .filter((l) => {
      if (l.status !== 'activo') return false;
      const cl = cliMap.get(l.clientId);
      if (!matchesCollector(cl) || !matchesQuery(cl)) return false;
      const sched = Array.isArray(l.schedule) ? l.schedule : [];
      return sched.includes(dateStr);
    })
    .map((l) => {
      const cl = cliMap.get(l.clientId);
      const paidAmt = paidByClient.get(l.clientId) || 0;
      const fin = getClientStatusForAdmin(cl, loans);
      return { loan: l, client: cl, paidAmt, fin };
    });

  const expectedAmt = scheduled.reduce((s, x) => s + Number(x.loan.dailyQuota || 0), 0);
  const collectedAmt = dayPays.reduce((s, p) => s + Number(p.amount || 0), 0);
  const pendingCount = scheduled.filter((x) => x.paidAmt < x.loan.dailyQuota * 0.99).length;

  const pillsEl = document.getElementById('admCalendarSummaryPills');
  if (pillsEl) {
    pillsEl.innerHTML = `
      <div class="bg-slate-50 dark:bg-white/[0.04] rounded-xl p-2">
        <p class="text-[10px] font-semibold text-slate-500">Programado</p>
        <p class="text-xs font-black text-slate-900 dark:text-white tabular-nums">${money(expectedAmt)}</p>
      </div>
      <div class="bg-emerald-500/10 rounded-xl p-2">
        <p class="text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">Cobrado</p>
        <p class="text-xs font-black text-emerald-600 dark:text-emerald-400 tabular-nums">${money(collectedAmt)}</p>
      </div>
      <div class="bg-amber-500/10 rounded-xl p-2">
        <p class="text-[10px] font-semibold text-amber-700 dark:text-amber-300">Pendientes</p>
        <p class="text-xs font-black text-amber-600 dark:text-amber-400 tabular-nums">${pendingCount}/${scheduled.length}</p>
      </div>
    `;
  }

  const listEl = document.getElementById('admCalendarDayList');
  if (listEl) {
    const isSun = new Date(`${dateStr}T12:00:00`).getDay() === 0;
    if (isSun && !dayPays.length) {
      listEl.innerHTML = '<div class="bg-white dark:bg-[#121214] p-6 rounded-2xl border border-slate-200/80 dark:border-white/10 text-center text-xs text-slate-400">Domingo — Día de descanso (sin cuotas programadas).</div>';
    } else if (!scheduled.length && !dayPays.length) {
      listEl.innerHTML = '<div class="bg-white dark:bg-[#121214] p-6 rounded-2xl border border-slate-200/80 dark:border-white/10 text-center text-xs text-slate-400">Sin vencimientos ni cobros para esta fecha.</div>';
    } else {
      listEl.innerHTML = scheduled
        .sort((a, b) => (a.paidAmt > 0 ? 1 : 0) - (b.paidAmt > 0 ? 1 : 0) || b.fin.overdueDays - a.fin.overdueDays)
        .map(({ loan, client, paidAmt, fin }) => {
          const owner = client.assignedCollectorId ? colMap.get(client.assignedCollectorId) : null;
          const ownerFirst = owner ? String(owner.full_name || owner.username).split(/\s+/)[0] : 'Sin asignar';
          const isPaid = paidAmt >= loan.dailyQuota * 0.99;
          const badge = isPaid
            ? `<span class="px-2 py-0.5 rounded-full text-[9.5px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">Cobrado ${money(paidAmt)}</span>`
            : fin.overdueDays > 0
              ? `<span class="px-2 py-0.5 rounded-full text-[9.5px] font-bold bg-rose-500/15 text-rose-600 dark:text-rose-300">Mora ${fin.overdueDays}d</span>`
              : `<span class="px-2 py-0.5 rounded-full text-[9.5px] font-bold bg-amber-500/15 text-amber-700 dark:text-amber-300">Pendiente</span>`;
          return `
            <div onclick="window.openClientDetail && window.openClientDetail('${esc(client.id)}', '${esc(loan.id)}')"
              class="cursor-pointer bg-white dark:bg-[#121214] px-3 py-2.5 rounded-2xl border border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2.5">
              <div class="flex items-center gap-2.5 min-w-0 flex-1">
                ${renderClientAvatarHtml(client)}
                <div class="min-w-0">
                  <div class="flex items-center gap-1.5">
                    <p class="font-extrabold text-[12.5px] text-slate-900 dark:text-white truncate">${esc(client.name)}</p>
                    ${badge}
                  </div>
                  <p class="text-[10.5px] text-slate-500 dark:text-slate-400 truncate">${esc(ownerFirst)} · Cuota ${money(loan.dailyQuota)} · ${fin.paidQuotas}/${fin.totalQuotas}</p>
                </div>
              </div>
              <span class="text-xs font-black text-slate-800 dark:text-white tabular-nums shrink-0">${money(fin.remaining)}</span>
            </div>`;
        })
        .join('');
    }
  }
  icons();
}

window.filterCarteraByCollector = function (collectorId) {
  adminCarteraCollectorFilter = collectorId || 'todos';
  renderAdminCarteraCollectorFilter();
  setAdminCarteraSubtab('cartera');
  switchAdminEmpresaTab('cartera', true);
  renderAdminCarteraList();
};

/* ==================== TAB 4: EN VIVO (FIXED MAP + EXPAND + DYNAMIC RESULTS) ==================== */

function getAdminMapStyleUrl() {
  const isDark = document.documentElement.classList.contains('dark');
  return navigator.onLine ? getPrimaryMapStyleUrl(isDark) : getUnifiedFallbackRasterStyle(isDark);
}

function applyAdminMapThemeStyle() {
  if (!adminMapInstance) return;
  const isDark = document.documentElement.classList.contains('dark');
  adminMapCurrentTheme = isDark;
  adminMapInstance.setStyle(getAdminMapStyleUrl());
  // v1.0.0.10: setStyle borra fuentes/capas; redibuja el trazo del Recorrido al terminar
  adminMapInstance.once('idle', () => {
    if (adminMapMode === 'history' && typeof adminPendingTrailDraw === 'function') adminPendingTrailDraw();
  });
}

let adminMapSheetCollapsed = false;
function toggleAdminMapSheetCollapse(forceState = null) {
  const below = document.getElementById('admMapBelowArea');
  const btn = document.getElementById('btnAdmToggleSheetCollapse');
  if (!below) return;
  adminMapSheetCollapsed = forceState !== null ? Boolean(forceState) : !adminMapSheetCollapsed;
  below.classList.toggle('adm-sheet-collapsed', adminMapSheetCollapsed);
  if (btn) btn.textContent = adminMapSheetCollapsed ? 'Mostrar' : 'Ocultar';
}

function toggleAdminMapExpanded(forceState = null) {
  const sec = document.getElementById('admPanel-mapa');
  const shell = document.getElementById('adminEmpresaShell');
  const ico = document.getElementById('admMapExpandIcon');
  if (!sec) return;
  adminMapExpanded = forceState !== null ? Boolean(forceState) : !adminMapExpanded;
  sec.classList.toggle('adm-map-fullscreen', adminMapExpanded);
  shell?.classList.toggle('adm-fs-active', adminMapExpanded);
  if (!adminMapExpanded) toggleAdminMapSheetCollapse(false);
  if (ico) ico.setAttribute('data-lucide', adminMapExpanded ? 'minimize-2' : 'maximize-2');
  icons();
  setTimeout(() => {
    try {
      adminMapInstance?.resize();
    } catch {}
  }, 100);
}

function isValidMapCoord(lat, lng) {
  if (lat === null || lat === undefined || lat === '' || lng === null || lng === undefined || lng === '') return false;
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return false;
  if (Math.abs(la) < 0.001 && Math.abs(ln) < 0.001) return false;
  return la >= -90 && la <= 90 && ln >= -180 && ln <= 180;
}

let adminMapHasAutoFitted = false;
let adminSelfMarker = null;
let adminSelfCoords = null;
let adminMapLayerMode = 'both'; // 'both' | 'collectors' | 'clients'
let adminShowClientPins = true;
let adminClientMarkers = [];
let adminActiveRouteClientId = null;
let adminLiveBoostDurationSec = 30;
let adminLiveBoostUntil = 0;
let adminLiveCountdownTimer = null;

function clearAdminClientMarkers() {
  adminClientMarkers.forEach((m) => {
    try {
      m.remove();
    } catch {}
  });
  adminClientMarkers = [];
}

function clearAdminClientRoute() {
  adminActiveRouteClientId = null;
  document.getElementById('admActiveRouteHud')?.classList.add('hidden');
  if (adminMapInstance) {
    try {
      if (adminMapInstance.getLayer('adm-client-route-line')) adminMapInstance.removeLayer('adm-client-route-line');
      if (adminMapInstance.getLayer('adm-client-route-glow')) adminMapInstance.removeLayer('adm-client-route-glow');
      if (adminMapInstance.getSource('adm-client-route-src')) adminMapInstance.removeSource('adm-client-route-src');
    } catch {}
  }
}

function drawAdminClientMarkers() {
  clearAdminClientMarkers();
  const shouldShowClients = adminMapLayerMode === 'both' || adminMapLayerMode === 'clients';
  adminShowClientPins = shouldShowClients;
  if (!shouldShowClients || !adminMapInstance || !window.maplibregl) return [];
  const maplibregl = window.maplibregl;
  const data = hostHooks?.getAppData ? hostHooks.getAppData() : { clients: [], loans: [] };
  const clients = (data.clients || []).filter((c) => isValidCoord(c.lat, c.lng));
  const loansByClient = buildLoansByClientMap(data.loans || []);
  const colNameById = new Map(adminCollectorsCache.map((col) => [col.id, col.full_name || col.username]));
  const drawnCoords = [];

  for (const c of clients) {
    const fin = getClientStatusForAdmin(c, loansByClient);
    const dailyQuota = fin.dailyQuota;
    const isRouteTarget = adminActiveRouteClientId === c.id;
    const color = fin.status === 'mora' ? '#e11d48' : fin.status === 'al_dia' ? '#10b981' : '#64748b';
    const ring = isRouteTarget ? '0 0 0 4px rgba(56,189,248,0.45), 0 3px 10px rgba(0,0,0,0.45)' : '0 2px 6px rgba(0,0,0,0.38)';
    const size = isRouteTarget ? 22 : 17;

    const el = document.createElement('div');
    el.className = 'adm-client-pin-dot flex items-center justify-center';
    el.style.cssText = `width:${size}px;height:${size}px;border-radius:9999px;background:${color};border:2px solid #ffffff;box-shadow:${ring};cursor:pointer;`;
    el.innerHTML = `<span style="width:5px;height:5px;border-radius:9999px;background:rgba(255,255,255,0.92);display:block;"></span>`;
    el.title = c.name || 'Cliente';

    const colLabel = c.assignedCollectorId
      ? colNameById.get(c.assignedCollectorId) || window.getAdminCollectorNameById?.(c.assignedCollectorId) || 'Asignado'
      : 'Sin cobrador';
    const waDigits = cleanWaPhone(c.phone);

    // Build real DOM popup so touch/click events ALWAYS fire reliably on iOS Safari & Android
    const wrap = document.createElement('div');
    wrap.className = 'min-w-[215px] space-y-2 text-xs';
    wrap.innerHTML = `
      <div class="flex items-start justify-between gap-2">
        <p class="font-extrabold text-slate-900 dark:text-white leading-tight">${esc(c.name)}</p>
        <span class="px-1.5 py-0.5 rounded-full text-[9px] font-bold ${fin.status === 'mora' ? 'bg-rose-500/15 text-rose-500' : 'bg-emerald-500/15 text-emerald-500'} shrink-0">
          ${fin.status === 'mora' ? `Mora ${fin.overdueDays}d` : fin.status === 'al_dia' ? 'Al día' : 'Pagado'}
        </span>
      </div>
      <div class="space-y-0.5 text-[10.5px] text-slate-600 dark:text-slate-300">
        <p>Cobrador: <b class="text-slate-900 dark:text-white">${esc(colLabel)}</b></p>
        <p>Cuota: <b class="text-emerald-600 dark:text-emerald-400 tabular-nums">${dailyQuota > 0 ? money(dailyQuota) : 'Sin préstamo activo'}</b>${fin.remaining > 0 ? ` · Saldo <b class="tabular-nums">${money(fin.remaining)}</b>` : ''}</p>
      </div>
      <div class="flex items-center gap-1.5 pt-0.5">
        <button type="button" data-pop-act="ficha" class="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-1.5 px-2.5 rounded-full text-[10.5px] active:scale-95 transition">Ver ficha</button>
        <button type="button" data-pop-act="ruta" class="bg-sky-600 hover:bg-sky-700 text-white font-bold py-1.5 px-2.5 rounded-full text-[10.5px] active:scale-95 transition">Ruta</button>
        ${waDigits ? `<a href="https://wa.me/${waDigits}" target="_blank" rel="noopener" class="bg-slate-800 dark:bg-white/15 text-white font-bold py-1.5 px-2.5 rounded-full text-[10.5px]">WA</a>` : ''}
      </div>
    `;

    const popup = new maplibregl.Popup({ offset: 12, closeButton: false, className: 'lg-map-popup' }).setDOMContent(wrap);
    wrap.querySelector('[data-pop-act="ficha"]')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      ev.preventDefault();
      popup.remove();
      if (typeof window.openClientDetail === 'function') window.openClientDetail(c.id);
    });
    wrap.querySelector('[data-pop-act="ruta"]')?.addEventListener('click', (ev) => {
      ev.stopPropagation();
      ev.preventDefault();
      popup.remove();
      if (typeof window.startAdminRouteToClient === 'function') window.startAdminRouteToClient(c.id);
    });

    const lngLat = [Number(c.lng), Number(c.lat)];
    const marker = new maplibregl.Marker({ element: el }).setLngLat(lngLat).setPopup(popup).addTo(adminMapInstance);
    marker._pfClientId = c.id;
    adminClientMarkers.push(marker);
    drawnCoords.push(lngLat);
  }
  return drawnCoords;
}

window.startAdminRouteToClient = async function (clientId) {
  const data = hostHooks?.getAppData ? hostHooks.getAppData() : { clients: [] };
  const client = (data.clients || []).find((c) => c.id === clientId);
  if (!client || !isValidMapCoord(client.lat, client.lng)) {
    return toast('Este cliente no tiene coordenadas GPS válidas.', 'error');
  }

  adminActiveRouteClientId = client.id;
  if (adminMapLayerMode === 'collectors') {
    adminMapLayerMode = 'both';
    syncAdminMapLayerBtnUI();
  }
  adminShowClientPins = true;

  // Switch smoothly to En Vivo tab and ensure live mode
  if (adminActiveTab !== 'mapa') {
    switchAdminEmpresaTab('mapa', true);
  }
  if (adminMapMode !== 'live') {
    setAdminMapMode('live');
  }

  const hud = document.getElementById('admActiveRouteHud');
  const hudTitle = document.getElementById('admRouteHudTitle');
  const hudMeta = document.getElementById('admRouteHudMeta');
  if (hud) hud.classList.remove('hidden');
  if (hudTitle) hudTitle.textContent = `Ruta → ${client.name}`;
  if (hudMeta) hudMeta.textContent = 'Calculando ruta en vivo...';

  const targetLng = Number(client.lng);
  const targetLat = Number(client.lat);

  // Obtain Admin's own GPS if not cached yet
  if (!adminSelfCoords && navigator.geolocation) {
    await new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const lat = Number(pos.coords.latitude);
          const lng = Number(pos.coords.longitude);
          if (Number.isFinite(lat) && Number.isFinite(lng)) adminSelfCoords = { lat, lng };
          resolve();
        },
        () => resolve(),
        { enableHighAccuracy: true, maximumAge: 30000, timeout: 4500 }
      );
    });
  }

  // Wait a tick for tab transition & map init
  setTimeout(async () => {
    initOrResizeAdminMap();
    const map = adminMapInstance;
    const maplibregl = window.maplibregl;
    if (!map || !maplibregl) return;

    renderAdminSelfMarker();
    drawAdminClientMarkers();

    const origin = adminSelfCoords || (() => {
      const firstCol = adminLocationsCache.find((l) => Number.isFinite(Number(l.lat)) && Number.isFinite(Number(l.lng)));
      if (firstCol) return { lat: Number(firstCol.lat), lng: Number(firstCol.lng) };
      const cm = findCityMeta(storage.getPreferredMapCity(getStoredUser()));
      return { lat: cm.lat, lng: cm.lng };
    })();

    let routeCoords = [[origin.lng, origin.lat], [targetLng, targetLat]];
    let distMeters = 0;
    let durMin = 0;
    let isOsrm = false;

    if (navigator.onLine) {
      try {
        const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${origin.lng},${origin.lat};${targetLng},${targetLat}?overview=full&geometries=geojson`;
        const r = await fetch(osrmUrl);
        if (r.ok) {
          const j = await r.json();
          const rt = j?.routes?.[0];
          if (rt?.geometry?.coordinates?.length >= 2) {
            routeCoords = rt.geometry.coordinates;
            distMeters = Number(rt.distance || 0);
            durMin = Math.max(1, Math.round(Number(rt.duration || 0) / 60));
            isOsrm = true;
          }
        }
      } catch {}
    }

    if (!isOsrm) {
      const rad = (v) => (v * Math.PI) / 180;
      const dLat = rad(targetLat - origin.lat);
      const dLng = rad(targetLng - origin.lng);
      const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(origin.lat)) * Math.cos(rad(targetLat)) * Math.sin(dLng / 2) ** 2;
      distMeters = 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      durMin = Math.max(1, Math.round((distMeters / 1000 / 22) * 60));
    }

    const distLabel = distMeters >= 1000 ? `${(distMeters / 1000).toFixed(2)} km` : `${Math.round(distMeters)} m`;
    if (hudMeta) {
      hudMeta.textContent = `${distLabel} · ~${durMin} min${adminSelfCoords ? ' desde tu GPS' : ' (estimado)'}`;
    }

    const applyRouteLayer = () => {
      try {
        if (map.getLayer('adm-client-route-line')) map.removeLayer('adm-client-route-line');
        if (map.getLayer('adm-client-route-glow')) map.removeLayer('adm-client-route-glow');
        if (map.getSource('adm-client-route-src')) map.removeSource('adm-client-route-src');
        map.addSource('adm-client-route-src', {
          type: 'geojson',
          data: { type: 'Feature', geometry: { type: 'LineString', coordinates: routeCoords } },
        });
        map.addLayer({
          id: 'adm-client-route-glow',
          type: 'line',
          source: 'adm-client-route-src',
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': '#38bdf8', 'line-width': 9, 'line-opacity': 0.28 },
        });
        map.addLayer({
          id: 'adm-client-route-line',
          type: 'line',
          source: 'adm-client-route-src',
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': '#0ea5e9', 'line-width': 4.5, 'line-opacity': 0.95 },
        });
      } catch {}
    };
    if (map.isStyleLoaded()) applyRouteLayer();
    else map.once('styledata', applyRouteLayer);

    const bounds = new maplibregl.LngLatBounds();
    routeCoords.forEach((pt) => bounds.extend(pt));
    map.fitBounds(bounds, { padding: 65, maxZoom: 16, animate: true });

    const targetMarker = adminClientMarkers.find((m) => m._pfClientId === client.id);
    if (targetMarker && typeof targetMarker.togglePopup === 'function') {
      setTimeout(() => {
        try {
          if (!targetMarker.getPopup().isOpen()) targetMarker.togglePopup();
        } catch {}
      }, 360);
    }
    icons();
  }, 180);
};

function renderAdminSelfMarker() {
  if (!adminMapInstance || !window.maplibregl || !adminSelfCoords) return;
  const maplibregl = window.maplibregl;
  if (adminSelfMarker) {
    try {
      adminSelfMarker.setLngLat([adminSelfCoords.lng, adminSelfCoords.lat]);
      return;
    } catch {}
  }
  const el = document.createElement('div');
  el.className = 'flex items-center gap-1 px-2 py-0.5 rounded-full shadow-lg border-2 border-white';
  el.style.cssText = 'background:#0284c7;color:#fff;font-size:10px;font-weight:800;white-space:nowrap;';
  el.innerHTML = `<span style="width:7px;height:7px;border-radius:9999px;background:#bae6fd;display:inline-block;"></span><span>Tú</span>`;
  adminSelfMarker = new maplibregl.Marker({ element: el, anchor: 'center' })
    .setLngLat([adminSelfCoords.lng, adminSelfCoords.lat])
    .addTo(adminMapInstance);
}

function centerAdminOnOwnGps(flyTo = true) {
  if (!navigator.geolocation) {
    if (flyTo) toast('Tu navegador no permite geolocalización.', 'error');
    return;
  }
  navigator.geolocation.getCurrentPosition(
    (pos) => {
      const lat = Number(pos.coords.latitude);
      const lng = Number(pos.coords.longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
      adminSelfCoords = { lat, lng };
      if (!storage.hasExplicitMapCity()) {
        const nearest = detectNearestPeruCity(lat, lng);
        storage.setPreferredMapCity(nearest.name);
      }
      initOrResizeAdminMap();
      renderAdminSelfMarker();
      if (flyTo && adminMapInstance) {
        adminMapInstance.flyTo({ center: [lng, lat], zoom: 15, essential: true });
      } else if (!flyTo && adminMapInstance && adminMapMode === 'live' && !adminMapHasAutoFitted && !adminCollectorMarkers.length && !adminClientMarkers.length) {
        // Sin cobradores ni clientes con GPS: centra en tu ubicación en vez de quedar en el centro por defecto
        adminMapInstance.jumpTo({ center: [lng, lat], zoom: 14 });
      }
    },
    () => {
      if (flyTo) toast('Activa el permiso de ubicación para centrar el mapa en ti.', 'error');
    },
    { enableHighAccuracy: true, maximumAge: 20000, timeout: 8000 }
  );
}

function syncAdminMapLayerBtnUI() {
  const lbl = document.getElementById('admMapLayerLabel');
  const ico = document.getElementById('admMapLayerIcon');
  const btn = document.getElementById('btnAdmMapLayerCycle');
  const mapCfg = {
    both: { label: 'Ambos', icon: 'layers', color: 'text-emerald-500' },
    collectors: { label: 'Cobradores', icon: 'users', color: 'text-sky-500' },
    clients: { label: 'Clientes', icon: 'map-pin', color: 'text-amber-500' },
  };
  const cfg = mapCfg[adminMapLayerMode] || mapCfg.both;
  if (lbl) lbl.textContent = cfg.label;
  if (ico) {
    ico.setAttribute('data-lucide', cfg.icon);
    ico.setAttribute('class', `w-3 h-3 ${cfg.color}`);
  }
  if (btn) btn.title = `Mostrando: ${cfg.label} (toca para cambiar)`;
  icons();
}

function cycleAdminMapLayerMode() {
  const order = ['both', 'collectors', 'clients'];
  const nextIdx = (order.indexOf(adminMapLayerMode) + 1) % order.length;
  adminMapLayerMode = order[nextIdx];
  syncAdminMapLayerBtnUI();
  if (adminMapMode === 'live') {
    drawAdminLiveMarkers(null, false);
  } else {
    drawAdminClientMarkers();
  }
}

function stopAdminLiveCountdown() {
  if (adminLiveCountdownTimer) {
    clearInterval(adminLiveCountdownTimer);
    adminLiveCountdownTimer = null;
  }
}

function formatDurationBadge(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s >= 60) {
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return rem > 0 ? `${m}m ${rem}s` : `${m} min`;
  }
  return `${s}s`;
}

function updateAdminLiveBoostUI() {
  const pill = document.getElementById('admMapLastSyncPill');
  const dot = document.getElementById('admLiveDotIndicator');
  const durLbl = document.getElementById('admLiveDurationLabel');
  if (durLbl) {
    durLbl.textContent = adminLiveBoostDurationSec >= 60 ? `${adminLiveBoostDurationSec / 60}m` : `${adminLiveBoostDurationSec}s`;
  }
  const remSec = Math.max(0, Math.ceil((adminLiveBoostUntil - Date.now()) / 1000));
  if (remSec > 0) {
    if (pill) pill.textContent = `En vivo · ${formatDurationBadge(remSec)}`;
    if (dot) dot.style.opacity = '1';
  } else {
    stopAdminLiveCountdown();
    if (pill) pill.textContent = 'Ver en vivo';
    if (dot) dot.style.opacity = '0.75';
    // Revert polling to calm 15s once live boost finishes
    if (adminActiveTab === 'mapa' && adminMapMode === 'live') startAdminLivePolling();
  }
}

function startAdminLiveCountdown(untilTs) {
  adminLiveBoostUntil = Math.max(adminLiveBoostUntil, Number(untilTs || 0));
  stopAdminLiveCountdown();
  updateAdminLiveBoostUI();
  if (adminLiveBoostUntil > Date.now()) {
    startAdminLivePolling(); // switches immediately to 3.5s fast polling!
    adminLiveCountdownTimer = setInterval(updateAdminLiveBoostUI, 1000);
  }
}

async function requestAdminLiveBoost(customDurationSec = null) {
  if (customDurationSec) {
    adminLiveBoostDurationSec = Number(customDurationSec);
  }
  document.getElementById('admLiveDurationBar')?.classList.add('hidden');
  document.querySelectorAll('.adm-live-dur-btn').forEach((b) => {
    const active = Number(b.dataset.liveSec) === adminLiveBoostDurationSec;
    b.className = active
      ? 'adm-live-dur-btn px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-600 text-white whitespace-nowrap'
      : 'adm-live-dur-btn px-2 py-0.5 rounded-full text-[10px] font-bold text-slate-600 dark:text-slate-300 whitespace-nowrap';
  });

  if (adminMapMode !== 'live') setAdminMapMode('live');
  const pill = document.getElementById('admMapLastSyncPill');
  if (pill) pill.textContent = 'Solicitando...';

  try {
    const res = await cfRequest('/api/admin/locations/live-request', {
      method: 'POST',
      body: { durationSec: adminLiveBoostDurationSec },
      timeoutMs: 8000,
    });
    const until = Number(res?.liveBoost?.requestedUntil || Date.now() + adminLiveBoostDurationSec * 1000);
    startAdminLiveCountdown(until);
    await refreshAdminLiveMap(false);
    toast(`Ubicación en vivo activada por ${formatDurationBadge(adminLiveBoostDurationSec)}.`, 'info');
  } catch (err) {
    updateAdminLiveBoostUI();
    toast(err.message || 'No se pudo solicitar ubicación en vivo.', 'error');
  }
}

let adminPendingTrailDraw = null;

async function initOrResizeAdminMap() {
  const container = document.getElementById('adminLiveMapCanvas');
  if (!container) return;
  const maplibregl = window.maplibregl || (await loadMapLibre().catch(() => null));
  if (!maplibregl) return;

  const user = getStoredUser();
  const cityMeta = findCityMeta(storage.getPreferredMapCity(user));
  const firstColLoc = adminLocationsCache.find((l) => isValidCoord(l.lat, l.lng));
  const data = hostHooks?.getAppData ? hostHooks.getAppData() : { clients: [] };
  const firstClient = (data.clients || []).find((c) => isValidCoord(c.lat, c.lng));
  const initLng =
    (firstColLoc ? Number(firstColLoc.lng) : null) ??
    (firstClient ? Number(firstClient.lng) : null) ??
    adminSelfCoords?.lng ??
    cityMeta.lng;
  const initLat =
    (firstColLoc ? Number(firstColLoc.lat) : null) ??
    (firstClient ? Number(firstClient.lat) : null) ??
    adminSelfCoords?.lat ??
    cityMeta.lat;

  if (!adminMapInstance) {
    adminMapCurrentTheme = document.documentElement.classList.contains('dark');
    adminMapHasAutoFitted = false;
    const initialStyle = navigator.onLine
      ? getPrimaryMapStyleUrl(adminMapCurrentTheme)
      : getUnifiedFallbackRasterStyle(adminMapCurrentTheme);
    let fallbackApplied = !navigator.onLine;
    adminMapInstance = new maplibregl.Map({
      container,
      style: initialStyle,
      center: [initLng, initLat],
      zoom: 13,
      attributionControl: false,
    });
    adminMapInstance.on('error', () => {
      if (!fallbackApplied && adminMapInstance) {
        fallbackApplied = true;
        try {
          adminMapInstance.setStyle(getUnifiedFallbackRasterStyle(document.documentElement.classList.contains('dark')));
        } catch {}
      }
    });
    adminMapInstance.on('load', () => {
      try {
        adminMapInstance.resize();
      } catch {}
      if (adminMapMode === 'history') {
        renderAdminSelfMarker();
        if (typeof adminPendingTrailDraw === 'function') adminPendingTrailDraw();
      } else if (adminMapMode === 'live') {
        drawAdminLiveMarkers(null, !adminMapHasAutoFitted);
      } else {
        renderAdminSelfMarker();
        drawAdminClientMarkers();
      }
    });
    centerAdminOnOwnGps(false);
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
  const intervalMs = adminLiveBoostUntil > Date.now() ? 3500 : 15000;
  adminLiveTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && navigator.onLine && adminActiveTab === 'mapa' && adminMapMode === 'live' && getStoredUser()?.role === 'admin') {
      refreshAdminLiveMap(false);
    }
  }, intervalMs);
}

function renderAdminMapDynamicResults() {
  const listEl = document.getElementById('admMapResultsList');
  if (!listEl) return;
  const q = adminMapSearchQuery.trim().toLowerCase();

  const colMap = new Map(adminCollectorsCache.map((c) => [c.id, c]));
  const rows = adminLocationsCache.filter((loc) => {
    if (!q) return true;
    const hay = `${loc.full_name || ''} ${loc.username || ''}`.toLowerCase();
    return hay.includes(q);
  });

  const liveCnt = adminLocationsCache.filter((l) => l.is_live).length;
  const headingEl = document.getElementById('admMapSheetHeading');
  const countPill = document.getElementById('admMapSheetCountPill');
  if (adminMapMode === 'live') {
    if (headingEl) {
      headingEl.innerHTML = '<i data-lucide="radar" class="w-3.5 h-3.5 text-emerald-500 shrink-0"></i><span class="truncate">Equipo en Campo</span>';
    }
    if (countPill) countPill.textContent = `${liveCnt}/${adminLocationsCache.length} activos`;
  }

  const data = hostHooks?.getAppData ? hostHooks.getAppData() : { clients: [] };
  const matchingClients = q
    ? (data.clients || [])
        .filter((c) => {
          const hay = `${c.name || ''} ${c.address || ''} ${c.dni || ''}`.toLowerCase();
          return hay.includes(q) && isValidMapCoord(c.lat, c.lng);
        })
        .slice(0, 8)
    : [];

  let html = '';

  if (rows.length) {
    html += rows
      .map((loc) => {
        const ago = formatMinutesAgo(loc.minutes_ago, loc.updated_at);
        const col = colMap.get(loc.user_id);
        const hasCoords = isValidMapCoord(loc.lat, loc.lng);
        return `
          <div onclick="window.openAdminCollectorDetail('${esc(loc.user_id)}')" class="cursor-pointer bg-white dark:bg-[#121214] px-2.5 py-2 rounded-2xl border border-slate-200/80 dark:border-white/10 shadow-2xs flex items-center justify-between gap-2 active:scale-[0.99] transition">
            <div class="flex items-center gap-2 min-w-0 flex-1">
              <div class="relative shrink-0">
                <div class="w-8 h-8 rounded-full bg-emerald-600/15 text-emerald-700 dark:text-emerald-300 font-black text-[11px] flex items-center justify-center">${esc(getInitials(loc.full_name))}</div>
                <span class="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-white dark:border-[#121214] ${loc.is_live ? 'bg-emerald-500' : hasCoords ? 'bg-amber-500' : 'bg-slate-400'}"></span>
              </div>
              <div class="min-w-0">
                <p class="text-xs font-extrabold text-slate-900 dark:text-white truncate">${esc(loc.full_name)}</p>
                <p class="text-[10px] text-slate-500 dark:text-slate-400 truncate">${esc(ago)}${col ? ` · Hoy ${money(col.collected_today)}` : ''}</p>
              </div>
            </div>
            <div class="flex items-center gap-1 shrink-0" onclick="event.stopPropagation()">
              ${
                hasCoords
                  ? `<button type="button" onclick="window.focusAdminMapPoint(${Number(loc.lat)}, ${Number(loc.lng)}, '${esc(loc.user_id)}')" class="px-2 py-1 rounded-full bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 font-bold text-[10px]">Ubicar</button>`
                  : ''
              }
              <button type="button" onclick="window.openCollectorTrailToday('${esc(loc.user_id)}')" class="px-2 py-1 rounded-full bg-sky-500/12 text-sky-700 dark:text-sky-300 font-bold text-[10px]">Recorrido</button>
            </div>
          </div>`;
      })
      .join('');
  }

  if (matchingClients.length) {
    html += `<p class="text-[9.5px] font-bold uppercase tracking-wider text-slate-400 px-1 pt-0.5">Clientes en mapa</p>`;
    html += matchingClients
      .map(
        (c) => `
      <div onclick="window.openClientDetail && window.openClientDetail('${esc(c.id)}')" class="cursor-pointer bg-white dark:bg-[#121214] px-2.5 py-2 rounded-2xl border border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2 active:scale-[0.99] transition">
        <div class="min-w-0">
          <p class="text-xs font-bold text-slate-900 dark:text-white truncate">${esc(c.name)}</p>
          <p class="text-[10px] text-slate-500 truncate">${esc(c.address || 'Sin dirección')}</p>
        </div>
        <button type="button" onclick="event.stopPropagation(); window.focusAdminMapPoint(${Number(c.lat)}, ${Number(c.lng)})" class="px-2 py-1 rounded-full bg-sky-500/12 text-sky-600 dark:text-sky-300 text-[10px] font-bold shrink-0">Ubicar</button>
      </div>`
      )
      .join('');
  }

  listEl.innerHTML =
    html ||
    '<div class="bg-white dark:bg-[#121214] p-4 rounded-2xl border border-slate-200/80 dark:border-white/10 text-center text-xs text-slate-400">No hay resultados en el mapa para esta búsqueda.</div>';
  icons();
}

window.focusAdminMapPoint = function (lat, lng, userId = null) {
  initOrResizeAdminMap();
  if (adminMapInstance && isValidMapCoord(lat, lng)) {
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

  try {
    map.resize();
  } catch {}

  clearAdminCollectorMarkers();
  renderAdminSelfMarker();
  const drawnClientCoords = drawAdminClientMarkers() || [];

  const shouldShowCollectors = adminMapLayerMode === 'both' || adminMapLayerMode === 'collectors';
  const bounds = new maplibregl.LngLatBounds();
  let focusCoords = null;
  const allPoints = [];

  if (shouldShowCollectors) {
    adminLocationsCache.forEach((loc) => {
      if (!isValidMapCoord(loc.lat, loc.lng)) return;
      const lngLat = [Number(loc.lng), Number(loc.lat)];
      allPoints.push(lngLat);
      bounds.extend(lngLat);
      if (focusUserId && loc.user_id === focusUserId) {
        focusCoords = lngLat;
      }

      const agoText = formatMinutesAgo(loc.minutes_ago, loc.updated_at);
      const initial = String(loc.full_name || loc.username || 'C').trim().charAt(0).toUpperCase() || 'C';

      const el = document.createElement('div');
      el.className = 'relative flex items-center justify-center rounded-full shadow-md border-2 cursor-pointer transition active:scale-90';
      el.title = `${loc.full_name || loc.username} · ${agoText}`;
      el.style.cssText = loc.is_live
        ? 'width:26px;height:26px;background:rgba(16,185,129,0.96);color:#fff;border-color:#ffffff;font-size:11px;font-weight:900;box-shadow:0 2px 10px rgba(16,185,129,0.55);'
        : 'width:26px;height:26px;background:rgba(51,65,85,0.92);color:#f1f5f9;border-color:rgba(255,255,255,0.75);font-size:11px;font-weight:800;box-shadow:0 2px 8px rgba(0,0,0,0.45);';
      el.innerHTML = `
        <span>${esc(initial)}</span>
        <span style="position:absolute;bottom:-1px;right:-1px;width:8px;height:8px;border-radius:9999px;background:${loc.is_live ? '#4ade80' : '#f59e0b'};border:1.5px solid #fff;"></span>
      `;

      const wrap = document.createElement('div');
      wrap.className = 'min-w-[205px] space-y-2 text-xs';
      wrap.innerHTML = `
        <div>
          <p class="font-extrabold text-slate-900 dark:text-white">${esc(loc.full_name)}</p>
          <p class="text-[10.5px] text-slate-600 dark:text-slate-300">${esc(loc.username)} · ${esc(agoText)}</p>
        </div>
        <div class="grid grid-cols-2 gap-1.5">
          <button type="button" data-col-act="ficha" class="bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-1.5 px-2 rounded-full text-[10.5px]">Ver ficha</button>
          <button type="button" data-col-act="recorrido" class="bg-sky-600 hover:bg-sky-700 text-white font-bold py-1.5 px-2 rounded-full text-[10.5px]">Recorrido</button>
        </div>
      `;

      const popup = new maplibregl.Popup({ offset: 16, closeButton: false, className: 'lg-map-popup' }).setDOMContent(wrap);
      wrap.querySelector('[data-col-act="ficha"]')?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        popup.remove();
        window.openAdminCollectorDetail(loc.user_id);
      });
      wrap.querySelector('[data-col-act="recorrido"]')?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        popup.remove();
        window.openCollectorTrailToday(loc.user_id);
      });

      const marker = new maplibregl.Marker({ element: el, anchor: 'bottom' }).setLngLat(lngLat).setPopup(popup).addTo(map);
      marker._pfUserId = loc.user_id;
      adminCollectorMarkers.push(marker);
    });
  }

  // Always include drawn client markers in bounds so clients are visible even if collectors have no GPS yet!
  drawnClientCoords.forEach((pt) => {
    allPoints.push(pt);
    bounds.extend(pt);
  });

  if (focusCoords) {
    map.flyTo({ center: focusCoords, zoom: 16, essential: true });
    adminMapHasAutoFitted = true;
  } else if (fit || !adminMapHasAutoFitted) {
    if (allPoints.length >= 2) {
      map.fitBounds(bounds, { padding: 55, maxZoom: 15, animate: true });
    } else if (allPoints.length === 1) {
      map.flyTo({ center: allPoints[0], zoom: 15, essential: true });
    } else if (adminSelfCoords && isValidMapCoord(adminSelfCoords.lat, adminSelfCoords.lng)) {
      map.flyTo({ center: [adminSelfCoords.lng, adminSelfCoords.lat], zoom: 14, essential: true });
    } else {
      const cm = findCityMeta(storage.getPreferredMapCity(getStoredUser()));
      map.flyTo({ center: [cm.lng, cm.lat], zoom: 13, essential: true });
    }
    adminMapHasAutoFitted = true;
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
    if (res.liveBoost?.active && res.liveBoost?.requestedUntil) {
      startAdminLiveCountdown(res.liveBoost.requestedUntil);
    } else {
      updateAdminLiveBoostUI();
    }
    const shouldFit = showFeedback || Boolean(focusUserId) || !adminMapHasAutoFitted;
    drawAdminLiveMarkers(focusUserId, shouldFit);
    renderAdminMapDynamicResults();

    const liveCount = adminLocationsCache.filter((l) => l.is_live).length;
    const withGps = adminLocationsCache.filter((l) => isValidMapCoord(l.lat, l.lng)).length;
    const clientsWithGps = adminClientMarkers.length;
    if (showFeedback) {
      const msg =
        withGps > 0
          ? `Mapa actualizado: ${withGps} cobrador(es) (${liveCount} en vivo) · ${clientsWithGps} cliente(s)`
          : clientsWithGps > 0
            ? `${clientsWithGps} cliente(s) en mapa · Sin reporte GPS reciente de cobradores.`
            : 'Sin coordenadas GPS de cobradores ni clientes todavía.';
      toast(msg, 'info');
    }
  } catch (err) {
    drawAdminLiveMarkers(focusUserId, !adminMapHasAutoFitted);
    renderAdminMapDynamicResults();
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

  const headingEl = document.getElementById('admMapSheetHeading');
  const countPill = document.getElementById('admMapSheetCountPill');
  if (mode === 'live') {
    clearAdminTrailVisuals();
    if (headingEl) {
      headingEl.innerHTML = '<i data-lucide="radar" class="w-3.5 h-3.5 text-emerald-500 shrink-0"></i><span class="truncate">Equipo en Campo</span>';
    }
    refreshAdminLiveMap(false);
    startAdminLivePolling();
    icons();
  } else {
    stopAdminLivePolling();
    clearAdminCollectorMarkers();
    clearAdminClientRoute();
    populateAdminHistoryCollectors();
    if (headingEl) {
      headingEl.innerHTML = '<i data-lucide="route" class="w-3.5 h-3.5 text-sky-500 shrink-0"></i><span class="truncate">Cobros del Recorrido</span>';
    }
    if (countPill) countPill.textContent = `${adminHistoryStopsCache.length} cobros`;
    const colSel = document.getElementById('admHistCollectorSelect');
    if (colSel && colSel.value) {
      loadAdminHistoryTrail();
    }
    icons();
  }
}

window.openRecorridoStopQuickSheet = function (stopIndex) {
  const stop = adminHistoryStopsCache[Number(stopIndex)];
  if (!stop) return;
  if (stop.lat !== null && stop.lng !== null) {
    window.focusAdminMapPoint(stop.lat, stop.lng);
  }

  const data = hostHooks?.getAppData ? hostHooks.getAppData() : { clients: [], loans: [] };
  const client = (data.clients || []).find((c) => c.id === stop.client_id) || {
    id: stop.client_id,
    name: stop.client_name,
    phone: stop.client_phone || '',
    dni: stop.client_dni || '',
    photos: {},
  };
  const fin = stop.client_id ? getClientStatusForAdmin(client, data.loans || []) : { status: 'al_dia', remaining: 0, overdueDays: 0, paidQuotas: 0, totalQuotas: 24, activeLoanId: stop.loan_id };
  const loanId = stop.loan_id || fin.activeLoanId || '';

  const moraBadge =
    fin.status === 'mora'
      ? `<span class="px-2.5 py-0.5 rounded-full text-[10.5px] font-bold bg-rose-500/15 text-rose-600 dark:text-rose-300">En mora (${fin.overdueDays}d)</span>`
      : fin.status === 'al_dia'
        ? `<span class="px-2.5 py-0.5 rounded-full text-[10.5px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">Al día</span>`
        : `<span class="px-2.5 py-0.5 rounded-full text-[10.5px] font-bold bg-sky-500/15 text-sky-700 dark:text-sky-300">Pagado</span>`;

  const phoneDigits = cleanWaPhone(client.phone || stop.client_phone);
  const waMsg = `Hola ${client.name || stop.client_name}, confirmamos su abono de ${money(stop.amount)} (${stop.method}, ${stop.paid_time}). Saldo actual: ${money(fin.remaining)}.`;
  const waHref = phoneDigits ? `https://wa.me/${phoneDigits}?text=${encodeURIComponent(waMsg)}` : '';

  openCfEditSheet(
    'Detalle de Cobro en Recorrido',
    `
      <div class="space-y-3.5">
        <div class="flex items-center gap-3">
          ${renderClientAvatarHtml(client)}
          <div class="min-w-0 flex-1">
            <p class="font-extrabold text-sm text-slate-900 dark:text-white truncate">${esc(client.name || stop.client_name)}</p>
            <p class="text-[11px] text-slate-500 dark:text-slate-400">
              ${client.dni ? `DNI ${esc(client.dni)} · ` : ''}${moraBadge}
            </p>
          </div>
          <div class="text-right shrink-0">
            <p class="text-base font-black text-emerald-600 dark:text-emerald-400 tabular-nums">${money(stop.amount)}</p>
            <p class="text-[10px] font-bold text-slate-400">${esc(stop.paid_time)}</p>
          </div>
        </div>

        <div class="grid grid-cols-2 gap-2 bg-slate-50 dark:bg-white/[0.04] rounded-2xl p-3 border border-slate-200/70 dark:border-white/10">
          <div>
            <p class="text-[10px] font-semibold text-slate-400">Método de pago</p>
            <p class="text-xs font-extrabold text-slate-900 dark:text-white mt-0.5">${esc(stop.method || 'Efectivo')}</p>
          </div>
          <div>
            <p class="text-[10px] font-semibold text-slate-400">Cobrador</p>
            <p class="text-xs font-extrabold text-slate-900 dark:text-white mt-0.5 truncate">${esc(stop.collector_name || 'Cobrador')}</p>
          </div>
          <div>
            <p class="text-[10px] font-semibold text-slate-400">Avance de cuotas</p>
            <p class="text-xs font-extrabold text-slate-900 dark:text-white mt-0.5 tabular-nums">${fin.paidQuotas}/${fin.totalQuotas} cuotas</p>
          </div>
          <div>
            <p class="text-[10px] font-semibold text-slate-400">Saldo pendiente</p>
            <p class="text-xs font-extrabold ${fin.status === 'mora' ? 'text-rose-600 dark:text-rose-400' : 'text-slate-900 dark:text-white'} mt-0.5 tabular-nums">${money(fin.remaining)}</p>
          </div>
        </div>

        <div class="grid grid-cols-3 gap-2 pt-1">
          <button type="button" id="btnRecQuickFicha"
            class="py-2.5 px-2 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs flex items-center justify-center gap-1 shadow-xs active:scale-95 transition">
            <i data-lucide="user" class="w-3.5 h-3.5"></i> Ver ficha
          </button>
          <button type="button" id="btnRecQuickLoan"
            class="py-2.5 px-2 rounded-2xl bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs flex items-center justify-center gap-1 shadow-xs active:scale-95 transition">
            <i data-lucide="wallet-cards" class="w-3.5 h-3.5"></i> Ver préstamo
          </button>
          ${
            waHref
              ? `<a href="${waHref}" target="_blank" rel="noopener"
                  class="py-2.5 px-2 rounded-2xl bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-bold text-xs flex items-center justify-center gap-1 active:scale-95 transition">
                  <i data-lucide="message-circle" class="w-3.5 h-3.5"></i> WhatsApp
                </a>`
              : `<button type="button" disabled class="py-2.5 px-2 rounded-2xl bg-slate-100 dark:bg-white/10 text-slate-400 font-bold text-xs flex items-center justify-center gap-1 opacity-60">
                  Sin tel.
                </button>`
          }
        </div>
      </div>
    `,
    (body, close) => {
      body.querySelector('#btnRecQuickFicha')?.addEventListener('click', () => {
        close();
        if (stop.client_id && typeof window.openClientDetail === 'function') {
          window.openClientDetail(stop.client_id);
        } else {
          toast('Ficha no disponible para este registro.', 'info');
        }
      });
      body.querySelector('#btnRecQuickLoan')?.addEventListener('click', () => {
        close();
        if (stop.client_id && typeof window.openClientDetail === 'function') {
          window.openClientDetail(stop.client_id, loanId || null);
          if (typeof window.setClientDetailTab === 'function') {
            setTimeout(() => window.setClientDetailTab('prestamos', false), 60);
          }
        } else {
          toast('Préstamo no disponible para este registro.', 'info');
        }
      });
    }
  );
};

async function loadAdminHistoryTrail() {
  const collectorId = document.getElementById('admHistCollectorSelect')?.value;
  const date = document.getElementById('admHistDateInput')?.value || todayPeruYmd();
  const from = document.getElementById('admHistFromTime')?.value || '00:00';
  const to = document.getElementById('admHistToTime')?.value || '23:59';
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
    const pts = (res.points || []).filter((p) => isValidMapCoord(p.lat, p.lng)).map((p) => ({ ...p, lat: Number(p.lat), lng: Number(p.lng) }));
    const collectorName = res.collector?.full_name || 'Cobrador';
    const stops = (res.stops || []).map((s) => ({
      ...s,
      collector_id: s.collector_id || collectorId,
      collector_name: s.collector_name || collectorName,
      date,
    }));
    adminHistoryStopsCache = stops;
    const map = adminMapInstance;
    const maplibregl = window.maplibregl;

    const sumBar = document.getElementById('admHistSummaryBar');
    if (sumBar) {
      sumBar.classList.remove('hidden');
      sumBar.innerHTML = `<span>${esc(collectorName)} · ${esc(formatFriendlyDate(date))}</span><span>${res.totalKm || 0} km · ${pts.length} pts · ${stops.length} cobros</span>`;
    }
    const countPill = document.getElementById('admMapSheetCountPill');
    if (countPill) countPill.textContent = `${stops.length} cobros`;

    // Interactive Recorrido stops list (tapping any row opens Ficha Rápida Bottom Sheet!)
    const data = hostHooks?.getAppData ? hostHooks.getAppData() : { clients: [], loans: [] };
    const cliMap = new Map((data.clients || []).map((c) => [c.id, c]));
    const listEl = document.getElementById('admMapResultsList');
    if (listEl) {
      listEl.innerHTML = stops.length
        ? stops
            .map((s, idx) => {
              const cli = cliMap.get(s.client_id);
              const fin = cli ? getClientStatusForAdmin(cli, data.loans || []) : null;
              const moraTag =
                fin && fin.status === 'mora'
                  ? `<span class="px-1.5 py-0.5 rounded-full text-[9px] font-bold bg-rose-500/15 text-rose-600 dark:text-rose-300 shrink-0">Mora ${fin.overdueDays}d</span>`
                  : '';
              return `
                <button type="button" onclick="window.openRecorridoStopQuickSheet(${idx})"
                  class="w-full text-left bg-white dark:bg-[#121214] hover:bg-slate-50 dark:hover:bg-white/[0.06] px-2.5 py-2 rounded-2xl border border-slate-200/80 dark:border-white/10 shadow-2xs flex items-center justify-between gap-2 transition active:scale-[0.99]">
                  <div class="flex items-center gap-2 min-w-0 flex-1">
                    <span class="w-6 h-6 rounded-full bg-amber-500/15 text-amber-600 dark:text-amber-300 font-black text-[10.5px] flex items-center justify-center shrink-0">${idx + 1}</span>
                    <div class="min-w-0 flex-1">
                      <div class="flex items-center gap-1.5">
                        <p class="text-xs font-extrabold text-slate-900 dark:text-white truncate">${esc(s.client_name)}</p>
                        ${moraTag}
                      </div>
                      <p class="text-[10px] text-slate-500 dark:text-slate-400 truncate">${esc(s.paid_time)} · ${esc(s.method)}</p>
                    </div>
                  </div>
                  <div class="flex items-center gap-1 shrink-0">
                    <span class="text-xs font-black text-emerald-600 dark:text-emerald-400 tabular-nums">${money(s.amount)}</span>
                    <i data-lucide="chevron-right" class="w-3.5 h-3.5 text-slate-400"></i>
                  </div>
                </button>`;
            })
            .join('')
        : '<div class="bg-white dark:bg-[#121214] p-4 rounded-2xl text-center text-xs text-slate-400">Sin cobros registrados en este rango horario.</div>';
      icons();
    }

    if (!map || !maplibregl) return;
    const bounds = new maplibregl.LngLatBounds();
    let hasBounds = false;

    const drawTrailLayer = () => {
      if (!map.isStyleLoaded()) return false;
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
      return true;
    };
    // v1.0.0.10: dibujar la línea aunque el estilo cargue tarde (o cambie el tema) sin perder el trazo
    adminPendingTrailDraw = () => {
      try {
        if (adminMapMode !== 'history') return;
        if (pts.length >= 2 && !map.getSource('adm-trail-src')) drawTrailLayer();
      } catch {}
    };
    try {
      if (!drawTrailLayer()) {
        map.once('load', adminPendingTrailDraw);
        map.once('idle', adminPendingTrailDraw);
      }
    } catch {
      map.once('idle', adminPendingTrailDraw);
    }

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

    stops.forEach((s, idx) => {
      if (!isValidMapCoord(s.lat, s.lng)) return;
      s = { ...s, lat: Number(s.lat), lng: Number(s.lng) };
      bounds.extend([s.lng, s.lat]);
      hasBounds = true;
      const dot = document.createElement('div');
      dot.style.cssText = 'width:26px;height:26px;border-radius:9999px;background:#f59e0b;color:#fff;border:2px solid #fff;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:900;box-shadow:0 3px 10px rgba(0,0,0,0.35);cursor:pointer;';
      dot.textContent = String(idx + 1);

      const cli = cliMap.get(s.client_id);
      const dailyQuota = s.client_id ? getClientDailyQuotaForAdmin(s.client_id, data.loans || []) : 0;
      const ownerName = (cli?.assignedCollectorId && window.getAdminCollectorNameById?.(cli.assignedCollectorId)) || s.collector_name || collectorName;

      const wrap = document.createElement('div');
      wrap.className = 'min-w-[205px] space-y-2 text-xs';
      wrap.innerHTML = `
        <div>
          <p class="font-extrabold text-slate-900 dark:text-white leading-tight">${esc(s.client_name)}</p>
          <p class="text-[11px] font-bold text-emerald-600 dark:text-emerald-400 tabular-nums mt-0.5">${money(s.amount)} <span class="text-slate-600 dark:text-slate-300 font-semibold">· ${esc(s.paid_time)} · ${esc(s.method)}</span></p>
          <p class="text-[10px] text-slate-500 dark:text-slate-300 mt-0.5">Cobrador: <b class="text-slate-900 dark:text-white">${esc(ownerName)}</b>${dailyQuota > 0 ? ` · Cuota <b class="text-emerald-600 dark:text-emerald-400 tabular-nums">${money(dailyQuota)}</b>` : ''}</p>
        </div>
        <div class="grid grid-cols-2 gap-1.5">
          <button type="button" data-stop-act="ficha" class="py-1.5 px-2.5 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[10.5px] active:scale-95 transition">Ver ficha</button>
          <button type="button" data-stop-act="detalle" class="py-1.5 px-2.5 rounded-full bg-slate-800 dark:bg-white/15 text-white font-bold text-[10.5px] active:scale-95 transition">Detalle</button>
        </div>
      `;

      const popup = new maplibregl.Popup({ offset: 14, closeButton: false, className: 'lg-map-popup' }).setDOMContent(wrap);
      wrap.querySelector('[data-stop-act="ficha"]')?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        popup.remove();
        if (s.client_id && typeof window.openClientDetail === 'function') {
          window.openClientDetail(s.client_id, s.loan_id || null);
        } else {
          window.openRecorridoStopQuickSheet(idx);
        }
      });
      wrap.querySelector('[data-stop-act="detalle"]')?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        ev.preventDefault();
        popup.remove();
        window.openRecorridoStopQuickSheet(idx);
      });
      adminTrailMarkers.push(new maplibregl.Marker({ element: dot }).setLngLat([s.lng, s.lat]).setPopup(popup).addTo(map));
    });

    adminMapHasAutoFitted = true;
    if (hasBounds) {
      const fit = () => {
        try {
          map.resize();
          map.fitBounds(bounds, { padding: 50, maxZoom: 16, animate: true });
        } catch {}
      };
      fit();
      // Re-ajusta tras el layout del panel (evita quedar centrado solo en "Tú")
      setTimeout(fit, 350);
    } else toast('No hay puntos GPS registrados en ese periodo.', 'info');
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
              <p class="text-[10.5px] text-slate-500">${esc(cleanAtUsername(c.username))} · ${c.client_count || 0} clientes</p>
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
                <p class="text-[10.5px] text-slate-500">${esc(formatFriendlyDate(l.startDate))} · Cuota ${money(l.dailyQuota)} · ${esc(l.status)}</p>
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
                <p class="text-[10.5px] text-slate-500">${esc(formatFriendlyDate(p.date))}${p.time ? ' · ' + esc(p.time) : ''} · ${esc(p.method)}</p>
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

/* ==================== FICHA DE COBRADOR (TOP-ALIGNED + SLIDING LENS + AUDITAR) ==================== */

const COL_DET_TABS = ['resumen', 'clientes', 'auditar'];

function cleanAtUsername(val) {
  return String(val || '').trim().replace(/^@+/, '');
}

function cleanLegacyAtMentions(text) {
  return String(text || '').replace(/(^|[\s(:>])@+([a-zA-Z0-9._-]+)/g, '$1$2');
}

function formatAuditActionMeta(action) {
  const act = String(action || 'EVENTO').trim().toUpperCase();
  const map = {
    CREAR_COBRADOR: { label: 'Nuevo cobrador', icon: 'user-plus', tone: 'emerald' },
    ACTUALIZAR_COBRADOR: { label: 'Cobrador actualizado', icon: 'user-cog', tone: 'indigo' },
    DESACTIVAR_COBRADOR: { label: 'Cobrador desactivado', icon: 'user-x', tone: 'rose' },
    RESETEAR_PIN: { label: 'PIN reseteado', icon: 'key-round', tone: 'amber' },
    REASIGNAR_RUTA: { label: 'Cliente reasignado', icon: 'shuffle', tone: 'sky' },
    REASIGNAR_RUTA_MASIVA: { label: 'Ruta transferida', icon: 'git-branch', tone: 'sky' },
    APROBAR_PRESTAMO: { label: 'Préstamo aprobado', icon: 'check-circle-2', tone: 'emerald' },
    RECHAZAR_PRESTAMO: { label: 'Préstamo rechazado', icon: 'x-circle', tone: 'rose' },
    EXPORTAR_CSV: { label: 'Exportación CSV', icon: 'download', tone: 'sky' },
    IMPORTAR_RESPALDO: { label: 'Respaldo importado', icon: 'file-json', tone: 'emerald' },
    RESTAURAR_PAPELERA: { label: 'Restaurado de papelera', icon: 'rotate-ccw', tone: 'emerald' },
    PAPELERA: { label: 'Archivado en papelera', icon: 'trash-2', tone: 'amber' },
    CREAR_EMPRESA: { label: 'Empresa creada', icon: 'building-2', tone: 'emerald' },
    EDITAR_EMPRESA: { label: 'Empresa actualizada', icon: 'building', tone: 'indigo' },
    SUSPENDER_EMPRESA: { label: 'Empresa suspendida', icon: 'shield-off', tone: 'rose' },
    ACTIVAR_EMPRESA: { label: 'Empresa reactivada', icon: 'shield-check', tone: 'emerald' },
    ELIMINAR_EMPRESA: { label: 'Empresa eliminada', icon: 'trash-2', tone: 'rose' },
    CREAR_ADMIN: { label: 'Admin creado', icon: 'user-plus', tone: 'emerald' },
    EDITAR_ADMIN: { label: 'Admin actualizado', icon: 'user-cog', tone: 'indigo' },
    CREAR_SUPERADMIN: { label: 'Superadmin creado', icon: 'shield-plus', tone: 'indigo' },
    EDITAR_SUPERADMIN: { label: 'Superadmin actualizado', icon: 'shield', tone: 'indigo' },
    CAMBIO_PIN: { label: 'PIN actualizado', icon: 'key-round', tone: 'emerald' },
    DESACTIVAR_PIN: { label: 'PIN desactivado', icon: 'unlock', tone: 'amber' },
  };
  if (map[act]) return map[act];
  const pretty = act.replace(/_/g, ' ').toLowerCase();
  const cap = pretty.charAt(0).toUpperCase() + pretty.slice(1);
  const isDanger = /SUSPEND|DESACTIV|REVOC|ELIMIN|ANUL|RECHAZ/i.test(act);
  return { label: cap, icon: isDanger ? 'alert-circle' : 'activity', tone: isDanger ? 'rose' : 'indigo' };
}

function syncCollectorDetailLens(animate = true) {
  const idx = Math.max(0, COL_DET_TABS.indexOf(activeAdminDetailTab));
  const lens = document.getElementById('colSegLens');
  if (lens) {
    if (!animate) {
      const prev = lens.style.transition;
      lens.style.transition = 'none';
      lens.style.transform = `translateX(${idx * 100}%)`;
      void lens.offsetWidth;
      lens.style.transition = prev || '';
    } else {
      lens.style.transform = `translateX(${idx * 100}%)`;
    }
  }
  COL_DET_TABS.forEach((t) => {
    const b = document.getElementById(`colSegBtn-${t}`);
    if (b) b.classList.toggle('active', t === activeAdminDetailTab);
  });
}

export async function openAdminCollectorDetail(collectorId, initialTab = 'resumen') {
  const user = getStoredUser();
  if (!user || user.role !== 'admin') return;
  activeAdminDetailId = collectorId;
  activeAdminDetailTab = COL_DET_TABS.includes(initialTab) ? initialTab : 'resumen';
  activeAdminDetailFilter = 'todos';
  document.getElementById('modalAdminCollectorDetail')?.classList.remove('hidden');
  const cliBtn = document.getElementById('colSegBtn-clientes');
  const audBtn = document.getElementById('colSegBtn-auditar');
  if (cliBtn) cliBtn.textContent = 'Clientes';
  if (audBtn) audBtn.textContent = 'Actividad';
  syncCollectorDetailLens(false);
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
    renderCollectorDetailBody(false);
  } catch (err) {
    document.getElementById('colDetBody').innerHTML = `<p class="text-center text-rose-500 py-8">${esc(err.message)}</p>`;
  }
}

function renderCollectorDetailBody(animateTab = true) {
  if (!activeAdminDetailData) return;
  const { detail, allCollectors } = activeAdminDetailData;
  const c = detail.collector;
  const t = detail.todaySummary || {};
  const loc = detail.location;
  const audits = detail.audits || [];
  const totalClients = (detail.clients || []).length;

  document.getElementById('colDetName').textContent = c.full_name;
  document.getElementById('colDetMeta').textContent = `${cleanAtUsername(c.username)}${c.phone ? ` · ${c.phone}` : ''} · ${c.status === 'active' ? 'Activo' : 'Desactivado'}`;

  const cliBtn = document.getElementById('colSegBtn-clientes');
  const audBtn = document.getElementById('colSegBtn-auditar');
  if (cliBtn) cliBtn.textContent = `Clientes (${totalClients})`;
  if (audBtn) audBtn.textContent = `Actividad (${audits.length + (Array.isArray(detail.recentPayments) ? detail.recentPayments.length : 0)})`;
  syncCollectorDetailLens(animateTab);

  const locAgo = loc ? formatMinutesAgo(Math.max(0, Math.round((Date.now() - Number(loc.updated_at)) / 60000)), loc.updated_at) : 'Sin señal GPS';
  const filteredClients = (detail.clients || []).filter((cl) => (activeAdminDetailFilter === 'todos' ? true : cl.loan_status === activeAdminDetailFilter));

  const body = document.getElementById('colDetBody');
  const innerHtml =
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
        class="w-full py-2.5 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-xs flex items-center justify-center gap-2 shadow-sm active:scale-[0.98] transition">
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

      <!-- Route Transfer Form (Cuadre de Caja eliminado) -->
      <div class="grid grid-cols-1 gap-2.5">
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
      <div class="flex items-center justify-between gap-2 flex-wrap">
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
                `<button type="button" data-coldet-filter="${k}" class="px-2.5 py-1 rounded-full text-[10px] font-bold transition ${activeAdminDetailFilter === k ? 'bg-emerald-600 text-white' : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300'}">${lbl}</button>`
            )
            .join('')}
        </div>
      </div>
      <div class="space-y-1.5">
        ${
          filteredClients.length
            ? filteredClients
                .map(
                  (cl) => `
            <div onclick="document.getElementById('modalAdminCollectorDetail').classList.add('hidden'); window.unlockBodyIfNoModals?.(); window.openClientDetail && window.openClientDetail('${esc(cl.id)}')"
              class="cursor-pointer bg-slate-50 dark:bg-white/5 px-3 py-2.5 rounded-2xl border border-slate-200/80 dark:border-white/10 flex items-center justify-between gap-2 active:scale-[0.99] transition">
              <div class="min-w-0">
                <p class="font-bold text-slate-900 dark:text-white truncate">${esc(cl.first_name)} ${esc(cl.last_name)}</p>
                <p class="text-[10px] text-slate-500">Saldo: <b class="tabular-nums">${money(cl.remaining)}</b> · Cuota: <b class="tabular-nums">${money(cl.daily_quota)}</b></p>
              </div>
              <span class="px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${cl.loan_status === 'mora' ? 'bg-rose-500/15 text-rose-600' : cl.loan_status === 'al_dia' ? 'bg-emerald-500/15 text-emerald-600' : 'bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300'}">${cl.loan_status === 'al_dia' ? 'Al día' : cl.loan_status === 'mora' ? 'Mora' : 'Pagado'}</span>
            </div>`
                )
                .join('')
            : '<p class="text-slate-400 text-center py-8">Sin clientes en este filtro.</p>'
        }
      </div>
    `
      : (() => {
        const recentPays = Array.isArray(detail.recentPayments) ? detail.recentPayments : [];
        const items = [
          ...recentPays.map((p) => {
            const cliName = `${p.first_name || ''} ${p.last_name || ''}`.trim() || 'Cliente';
            const dayKey = p.paid_date || formatFriendlyDate(p.created_at);
            return {
              ts: Number(p.created_at || 0),
              dayKey: /^\d{4}-\d{2}-\d{2}/.test(String(dayKey)) ? String(dayKey).slice(0, 10) : todayPeruYmd(),
              title: `Cobro · ${cliName}`,
              detail: `${money(p.amount)} (${p.method || 'Efectivo'})${p.note ? ` — ${p.note}` : ''}`,
              time: p.paid_time || '',
              badge: 'Pago',
              badgeCls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300',
            };
          }),
          ...audits.map((a) => {
            const meta = formatAuditActionMeta(a.action);
            const dt = parseDateSafe(a.created_at);
            const dayKey = dt ? dt.toISOString().slice(0, 10) : todayPeruYmd();
            return {
              ts: Number(a.created_at || 0),
              dayKey,
              title: meta.label,
              detail: cleanLegacyAtMentions(a.detail || ''),
              time: dt ? `${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}` : '',
              badge: 'Evento',
              badgeCls: 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300',
            };
          }),
        ].sort((a, b) => b.ts - a.ts);

        const grouped = new Map();
        for (const it of items) {
          if (!grouped.has(it.dayKey)) grouped.set(it.dayKey, []);
          grouped.get(it.dayKey).push(it);
        }

        const groupsHtml = Array.from(grouped.entries())
          .map(
            ([dayKey, list]) => `
              <div class="space-y-1.5">
                <p class="text-[10.5px] font-extrabold uppercase tracking-wide text-slate-500 dark:text-slate-400 px-1 pt-1">
                  ${esc(formatFriendlyDate(dayKey, { includeMonth: true, longWeekday: true }))}
                </p>
                ${list
                  .map(
                    (it) => `
                  <div class="bg-slate-50 dark:bg-white/5 p-3 rounded-2xl border border-slate-200/80 dark:border-white/10 space-y-1">
                    <div class="flex items-center justify-between gap-2">
                      <span class="font-extrabold text-[11px] text-slate-900 dark:text-white truncate">${esc(it.title)}</span>
                      <div class="flex items-center gap-1.5 shrink-0">
                        <span class="px-1.5 py-0.5 rounded-full text-[9px] font-bold ${it.badgeCls}">${esc(it.badge)}</span>
                        ${it.time ? `<span class="text-[10px] text-slate-400 tabular-nums">${esc(it.time)}</span>` : ''}
                      </div>
                    </div>
                    ${it.detail ? `<p class="text-[11px] text-slate-600 dark:text-slate-300 leading-snug">${esc(it.detail)}</p>` : ''}
                  </div>`
                  )
                  .join('')}
              </div>`
          )
          .join('');

        return `
          <div class="space-y-2.5">
            <div class="flex items-center justify-between">
              <p class="font-bold text-slate-800 dark:text-slate-100">Actividad del Cobrador</p>
              <span class="text-[10px] font-bold text-slate-400">${items.length} registro(s)</span>
            </div>
            ${groupsHtml || '<p class="text-slate-400 text-center py-8">Sin actividad registrada aún para este cobrador.</p>'}
          </div>
        `;
      })();

  body.scrollTop = 0;
  body.innerHTML = `<div class="${animateTab ? activeAdminDetailSlideCls : 'col-panel-anim'} space-y-3">${innerHtml}</div>`;

  body.querySelectorAll('[data-coldet-filter]').forEach((b) => {
    b.addEventListener('click', () => {
      activeAdminDetailFilter = b.dataset.coldetFilter;
      renderCollectorDetailBody(false);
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
      await openAdminCollectorDetail(c.id, activeAdminDetailTab);
      loadAdminCollectorsList();
    });
  });

  document.getElementById('btnColEditAll')?.addEventListener('click', () => window.openEditCollectorSheet?.(c.id));

  document.getElementById('btnColToggleStatus')?.addEventListener('click', () => {
    const nextStatus = c.status === 'active' ? 'disabled' : 'active';
    window.askConfirmAction?.(
      nextStatus === 'disabled'
        ? `¿Desactivar a ${c.full_name}? Sus sesiones se cerrarán inmediatamente sin borrar historial.`
        : `¿Reactivar la cuenta de ${c.full_name}?`,
      async () => {
        await cfRequest(`/api/admin/collectors/${encodeURIComponent(c.id)}`, { method: 'PATCH', body: { status: nextStatus } });
        toast(nextStatus === 'disabled' ? 'Cobrador desactivado.' : 'Cobrador reactivado.');
        await openAdminCollectorDetail(c.id, activeAdminDetailTab);
        loadAdminCollectorsList();
      }
    );
  });

  document.getElementById('colReassignForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const toCollectorId = document.getElementById('colReassignTarget').value;
    if (!toCollectorId) return toast('Selecciona un cobrador destino.', 'error');
    const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
    await withSubmitLock(submitBtn, async () => {
      try {
        const res = await cfRequest('/api/admin/reassign', { method: 'POST', body: { fromCollectorId: c.id, toCollectorId } });
        toast(`Ruta transferida (${res.updated || res.reassigned || 0} clientes).`);
        await openAdminCollectorDetail(c.id, activeAdminDetailTab);
        if (hostHooks?.syncFromCloud) await hostHooks.syncFromCloud(false);
        renderAdminCarteraList();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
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
  const cleanUser = cleanAtUsername(username);
  const pinLine = newPin ? `\nPIN rápido: ${newPin}` : '';
  const text = `Prestafácil — Credenciales (${roleLabel})\nNombre: ${fullName}\nUsuario: ${cleanUser}${password ? `\nContraseña: ${password}` : ''}${pinLine}\nAcceso: ${window.location.origin}`;
  const waNum = cleanWaPhone(phone);
  const waUrl = waNum ? `https://wa.me/${waNum}?text=${encodeURIComponent(text)}` : `https://wa.me/?text=${encodeURIComponent(text)}`;

  openCfEditSheet(
    'Credenciales Listas para Enviar',
    `
      <div class="space-y-3">
        <div class="rounded-2xl bg-emerald-500/10 border border-emerald-500/25 p-3.5 space-y-1.5">
          <p class="text-[11px] font-bold text-emerald-700 dark:text-emerald-300">Guardado con cifrado PBKDF2-100k. Compártelo ahora:</p>
          <p class="text-xs text-slate-700 dark:text-slate-200"><b>Nombre:</b> ${esc(fullName)}</p>
          <p class="text-xs text-slate-700 dark:text-slate-200"><b>Usuario:</b> <code class="font-bold">${esc(cleanUser)}</code></p>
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
      <form id="editCollectorSheetForm" class="space-y-2.5">
        <!-- Compact Credential Status Box -->
        <div class="rounded-2xl bg-slate-50 dark:bg-white/5 border border-slate-200/80 dark:border-white/10 px-3 py-2.5 space-y-1">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[11px] font-extrabold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
              <i data-lucide="shield-check" class="w-3.5 h-3.5 text-emerald-500 shrink-0"></i> Clave cifrada (PBKDF2)
            </span>
            ${pinBadgeHtml(c.pin_status)}
          </div>
          <p class="text-[10px] text-slate-500 dark:text-slate-400 leading-snug">
            Última rotación: <b>${esc(formatRotationDate(c.password_updated_at || c.created_at))}</b> · Puedes regenerar la clave y enviarla por WhatsApp.
          </p>
        </div>

        <div class="grid grid-cols-2 gap-2">
          <div class="space-y-0.5">
            <label class="text-[10.5px] font-bold text-slate-600 dark:text-slate-300">Nombre completo</label>
            <input id="edColFullName" type="text" required value="${esc(c.full_name)}"
              class="w-full h-9 px-3 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white outline-none focus:border-emerald-500" />
          </div>
          <div class="space-y-0.5">
            <label class="text-[10.5px] font-bold text-slate-600 dark:text-slate-300">WhatsApp</label>
            <input id="edColPhone" type="tel" value="${esc(c.phone || '')}" placeholder="987654321"
              class="w-full h-9 px-3 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white outline-none focus:border-emerald-500" />
          </div>
        </div>

        <div class="grid grid-cols-2 gap-2">
          <div class="space-y-0.5">
            <label class="text-[10.5px] font-bold text-slate-600 dark:text-slate-300">Usuario de acceso</label>
            <input id="edColUsername" type="text" autocapitalize="none" spellcheck="false" required value="${esc(cleanAtUsername(c.username))}"
              class="w-full h-9 px-3 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white outline-none focus:border-emerald-500" />
          </div>
          <div class="space-y-0.5">
            <label class="text-[10.5px] font-bold text-slate-600 dark:text-slate-300">Estado de cuenta</label>
            <select id="edColStatus" class="w-full h-9 px-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold dark:text-white outline-none">
              <option value="active" ${c.status === 'active' ? 'selected' : ''}>Activo</option>
              <option value="disabled" ${c.status !== 'active' ? 'selected' : ''}>Desactivado</option>
            </select>
          </div>
        </div>

        <div class="space-y-0.5">
          <div class="flex items-center justify-between">
            <label class="text-[10.5px] font-bold text-slate-600 dark:text-slate-300">Nueva contraseña (opcional)</label>
            <button type="button" id="btnGenColPass" class="text-[10.5px] font-bold text-emerald-600 dark:text-emerald-400">Regenerar segura</button>
          </div>
          <div class="relative">
            <input id="edColNewPass" type="password" minlength="6" placeholder="Dejar vacío para conservar actual"
              class="w-full h-9 pl-3 pr-9 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white outline-none focus:border-emerald-500" />
            <button type="button" id="btnToggleColPassEye" aria-label="Mostrar contraseña"
              class="absolute right-1 top-1/2 -translate-y-1/2 w-7 h-7 rounded-lg flex items-center justify-center text-slate-500">
              <i data-lucide="eye" class="w-3.5 h-3.5"></i>
            </button>
          </div>
        </div>

        <div class="grid grid-cols-2 gap-2">
          <div class="space-y-0.5">
            <label class="text-[10.5px] font-bold text-slate-600 dark:text-slate-300">PIN (4–6 dígitos)</label>
            <input id="edColNewPin" type="text" inputmode="numeric" pattern="\\d{4,6}" maxlength="6" placeholder="Ej. 2468"
              class="w-full h-9 px-3 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold tracking-wider dark:text-white outline-none focus:border-emerald-500" />
          </div>
          <div class="space-y-0.5">
            <label class="text-[10.5px] font-bold text-slate-600 dark:text-slate-300">Tope préstamo (S/)</label>
            <input id="edColMaxAutoLoan" type="number" min="0" step="50" value="${c.max_auto_loan_amount != null ? Number(c.max_auto_loan_amount) : ''}" placeholder="Sin límite"
              class="w-full h-9 px-3 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold dark:text-white outline-none focus:border-emerald-500" />
          </div>
        </div>

        <label class="flex items-center gap-2 pt-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300 cursor-pointer">
          <input id="edColResetPin" type="checkbox" class="w-4 h-4 accent-amber-500 rounded shrink-0" />
          <span>Borrar PIN actual (obligar a crear uno nuevo)</span>
        </label>

        <label class="flex items-center gap-2 rounded-xl bg-emerald-500/10 border border-emerald-500/20 px-3 py-2 text-[11px] font-bold text-emerald-800 dark:text-emerald-200 cursor-pointer">
          <input id="edColConfirmSave" type="checkbox" required class="w-4 h-4 accent-emerald-600 rounded shrink-0" />
          <span>Confirmo guardar los cambios de perfil y credenciales.</span>
        </label>

        <button type="submit" class="w-full py-2.5 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs shadow-sm active:scale-[0.98] transition">
          Guardar y Confirmar
        </button>
      </form>
    `,
    (body, close) => {
      const pwInput = body.querySelector('#edColNewPass');
      const userInp = body.querySelector('#edColUsername');
      userInp?.addEventListener('input', () => {
        if (userInp.value.startsWith('@')) userInp.value = cleanAtUsername(userInp.value);
      });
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
        const username = cleanAtUsername(body.querySelector('#edColUsername').value);
        const newPin = body.querySelector('#edColNewPin').value.trim();
        const rawCap = body.querySelector('#edColMaxAutoLoan').value.trim();
        const pw = pwInput.value;

        const payload = {
          fullName,
          phone,
          username,
          status: body.querySelector('#edColStatus').value,
          maxAutoLoanAmount: rawCap === '' || Number(rawCap) <= 0 ? null : Number(rawCap),
        };
        if (pw) payload.newPassword = pw;
        if (newPin) payload.newPin = newPin;
        else if (body.querySelector('#edColResetPin').checked) payload.resetPin = true;

        try {
          await cfRequest(`/api/admin/collectors/${encodeURIComponent(c.id)}`, { method: 'PATCH', body: payload });
          toast('Colaborador actualizado correctamente.');
          close();
          await loadAdminCollectorsList();
          if (activeAdminDetailId === c.id && !document.getElementById('modalAdminCollectorDetail')?.classList.contains('hidden')) {
            await openAdminCollectorDetail(c.id, activeAdminDetailTab);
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
            .map((c) => `<option value="${esc(c.id)}" ${client.assignedCollectorId === c.id ? 'selected' : ''}>${esc(c.full_name)} (${esc(cleanAtUsername(c.username))})</option>`)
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

let adminOwnActivityCache = [];

async function loadAdminOwnActivity() {
  try {
    const res = await cfRequest('/api/admin/activity?scope=admin_only', { timeoutMs: 9000 });
    adminOwnActivityCache = res.items || [];
  } catch {
    // Keep cached items if offline
  }
}

function setActivityBottomChipLabels(labels) {
  const slots = ['todo', 'pago', 'prestamo', 'papelera'];
  slots.forEach((slot, idx) => {
    const lblEl = document.querySelector(`#menuHistFilter-${slot} > span:first-child`);
    if (lblEl && labels[idx]) lblEl.textContent = labels[idx];
  });
}

function setActivityBottomChipCounts(counts) {
  const slots = ['todo', 'pago', 'prestamo', 'papelera'];
  slots.forEach((slot, idx) => {
    const cntEl = document.getElementById(`actChipCount-${slot}`);
    if (cntEl) cntEl.textContent = counts[idx] ?? 0;
  });
}

function resolveActivityCollectorGroup(item) {
  const detailClean = cleanLegacyAtMentions(item.detail || item.subtitle || '');
  const lowDetail = detailClean.toLowerCase();

  // 1. Match known collectors from cache (name or username)
  for (const col of adminCollectorsCache || []) {
    const uname = cleanAtUsername(col.username).toLowerCase();
    const fname = String(col.full_name || '').trim();
    if ((uname && lowDetail.includes(uname)) || (fname && lowDetail.includes(fname.toLowerCase()))) {
      return { key: `col:${col.id}`, label: fname || uname, isCollector: true };
    }
  }

  // 2. Pattern "<subject>: <changes>" (e.g. "victoriaqui: nombre=Victoria")
  const colonMatch = detailClean.match(/^([a-zA-Z0-9À-ÿ._\s-]{2,36})(?:\s*\([^)]+\))?\s*:/);
  if (colonMatch && colonMatch[1]) {
    const subj = cleanAtUsername(colonMatch[1].trim());
    if (subj) return { key: `subj:${subj.toLowerCase()}`, label: subj, isCollector: true };
  }

  // 3. Pattern "-> <target>" (route transfer)
  const arrowMatch = detailClean.match(/->\s*([a-zA-Z0-9À-ÿ._\s-]{2,36})/);
  if (arrowMatch && arrowMatch[1]) {
    const subj = cleanAtUsername(arrowMatch[1].trim());
    if (subj) return { key: `subj:${subj.toLowerCase()}`, label: subj, isCollector: true };
  }

  return null;
}

function getToneClasses(tone) {
  if (tone === 'rose') return { iconBg: 'bg-rose-500/12 text-rose-600 dark:text-rose-400', pill: 'bg-rose-500/12 text-rose-600 dark:text-rose-300' };
  if (tone === 'emerald') return { iconBg: 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400', pill: 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300' };
  if (tone === 'sky') return { iconBg: 'bg-sky-500/12 text-sky-600 dark:text-sky-400', pill: 'bg-sky-500/12 text-sky-700 dark:text-sky-300' };
  if (tone === 'amber') return { iconBg: 'bg-amber-500/12 text-amber-600 dark:text-amber-400', pill: 'bg-amber-500/12 text-amber-700 dark:text-amber-300' };
  return { iconBg: 'bg-indigo-500/12 text-indigo-600 dark:text-indigo-400', pill: 'bg-indigo-500/12 text-indigo-700 dark:text-indigo-300' };
}

function renderGroupedRoleActivityList(container, items, emptyText, enableCollectorGrouping = false) {
  if (!items.length) {
    container.innerHTML = `<div class="p-6 text-center text-xs text-slate-400">${esc(emptyText)}</div>`;
    return;
  }

  const byMonth = new Map();
  for (const item of items) {
    const dt = parseDateSafe(item.created_at || Date.now()) || new Date();
    const rawMonth = dt.toLocaleDateString('es-PE', { month: 'long', year: 'numeric' });
    const capMonth = rawMonth.charAt(0).toUpperCase() + rawMonth.slice(1);
    if (!byMonth.has(capMonth)) byMonth.set(capMonth, []);
    byMonth.get(capMonth).push({ item, dt });
  }

  let html = '';
  let groupDomSeq = 0;

  for (const [monthLabel, rows] of byMonth.entries()) {
    // Group same-day activities belonging to the same collector/target when enabled
    const entries = [];
    const groupIndexByKey = new Map();

    for (const row of rows) {
      const ymd = `${row.dt.getFullYear()}-${String(row.dt.getMonth() + 1).padStart(2, '0')}-${String(row.dt.getDate()).padStart(2, '0')}`;
      const grp = enableCollectorGrouping ? resolveActivityCollectorGroup(row.item) : null;
      if (grp) {
        const compositeKey = `${ymd}|${grp.key}`;
        if (groupIndexByKey.has(compositeKey)) {
          entries[groupIndexByKey.get(compositeKey)].rows.push(row);
        } else {
          groupIndexByKey.set(compositeKey, entries.length);
          entries.push({ type: 'group', groupLabel: grp.label, rows: [row] });
        }
      } else {
        entries.push({ type: 'single', rows: [row] });
      }
    }

    const cardsHtml = entries
      .map((entry) => {
        if (entry.type === 'group' && entry.rows.length > 1) {
          const gid = `actGrp_${++groupDomSeq}`;
          const latest = entry.rows[0];
          const dayStr = formatFriendlyDate(latest.dt, { includeMonth: false });
          const hh = String(latest.dt.getHours()).padStart(2, '0');
          const mm = String(latest.dt.getMinutes()).padStart(2, '0');
          const latestMeta = formatAuditActionMeta(latest.item.badge || latest.item.action);
          const tone = getToneClasses(latestMeta.tone);
          const latestCleanDetail = cleanLegacyAtMentions(latest.item.detail || latest.item.subtitle || '');

          const subItemsHtml = entry.rows
            .map(({ item, dt }) => {
              const m = formatAuditActionMeta(item.badge || item.action);
              const tCls = getToneClasses(m.tone);
              const shh = String(dt.getHours()).padStart(2, '0');
              const smm = String(dt.getMinutes()).padStart(2, '0');
              const dClean = cleanLegacyAtMentions(item.detail || item.subtitle || '');
              return `
                <div class="flex items-start justify-between gap-2 py-2 border-t border-slate-100 dark:border-white/[0.07]">
                  <div class="min-w-0 space-y-0.5">
                    <span class="inline-flex items-center px-2 py-0.5 rounded-full text-[9.5px] font-bold ${tCls.pill}">${esc(m.label)}</span>
                    ${dClean ? `<p class="text-[11px] font-medium text-slate-700 dark:text-slate-200 leading-snug">${esc(dClean)}</p>` : ''}
                  </div>
                  <span class="text-[10px] font-semibold text-slate-400 tabular-nums shrink-0 pt-0.5">${shh}:${smm}</span>
                </div>`;
            })
            .join('');

          return `
            <div class="rounded-2xl bg-white dark:bg-[#121214] border border-slate-200/75 dark:border-white/10 shadow-2xs overflow-hidden">
              <button type="button" data-act-group-toggle="${gid}" class="w-full text-left p-3 flex items-center justify-between gap-2.5 active:bg-slate-50 dark:active:bg-white/[0.04] transition">
                <div class="flex items-center gap-2.5 min-w-0 flex-1">
                  <div class="w-9 h-9 rounded-xl ${tone.iconBg} flex items-center justify-center shrink-0">
                    <i data-lucide="layers" class="w-4 h-4"></i>
                  </div>
                  <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-1.5">
                      <p class="text-[12.5px] font-extrabold text-slate-900 dark:text-white truncate">${esc(entry.groupLabel)}</p>
                      <span class="px-1.5 py-0.5 rounded-full text-[9.5px] font-extrabold bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 shrink-0">${entry.rows.length} acciones</span>
                    </div>
                    <p class="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">${esc(latestMeta.label)}${latestCleanDetail ? ` · ${esc(latestCleanDetail)}` : ''}</p>
                  </div>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <span class="text-[10px] font-semibold text-slate-400 tabular-nums">${esc(dayStr)} · ${hh}:${mm}</span>
                  <i data-lucide="chevron-down" data-act-chev="${gid}" class="w-4 h-4 text-slate-400 transition-transform duration-200"></i>
                </div>
              </button>
              <div id="${gid}" class="hidden px-3 pb-2.5 bg-slate-50/70 dark:bg-white/[0.02]">
                ${subItemsHtml}
              </div>
            </div>`;
        }

        // Single crisp Activity Card
        const { item, dt } = entry.rows[0];
        const dayStr = formatFriendlyDate(dt, { includeMonth: false });
        const hh = String(dt.getHours()).padStart(2, '0');
        const mm = String(dt.getMinutes()).padStart(2, '0');
        const meta = formatAuditActionMeta(item.badge || item.action);
        const tone = getToneClasses(meta.tone);
        const cleanDetail = cleanLegacyAtMentions(item.detail || item.subtitle || 'Acción registrada');
        const cleanMeta = cleanLegacyAtMentions(item.meta || '');

        return `
          <div class="p-3 rounded-2xl bg-white dark:bg-[#121214] border border-slate-200/75 dark:border-white/10 shadow-2xs flex items-start gap-2.5">
            <div class="w-9 h-9 rounded-xl ${tone.iconBg} flex items-center justify-center shrink-0 mt-0.5">
              <i data-lucide="${meta.icon}" class="w-4 h-4"></i>
            </div>
            <div class="min-w-0 flex-1 space-y-0.5">
              <div class="flex items-center justify-between gap-2">
                <p class="text-[12.5px] font-extrabold text-slate-900 dark:text-white truncate">${esc(meta.label)}</p>
                <span class="text-[10px] font-semibold text-slate-400 tabular-nums shrink-0">${esc(dayStr)} · ${hh}:${mm}</span>
              </div>
              <p class="text-[11.5px] font-medium text-slate-600 dark:text-slate-300 leading-snug break-words">${esc(cleanDetail)}</p>
              ${cleanMeta ? `<p class="text-[10px] text-slate-400 truncate">${esc(cleanMeta)}</p>` : ''}
              ${
                item._trashId
                  ? `<div class="pt-1.5">
                      <button type="button" data-admin-trash-restore="${esc(item._trashId)}" data-admin-trash-type="${esc(item._trashType || 'client')}"
                        class="px-3 py-1 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[10.5px] active:scale-95 transition">
                        Restaurar
                      </button>
                    </div>`
                  : ''
              }
            </div>
          </div>`;
      })
      .join('');

    html += `<div class="activity-month-group space-y-2" data-month-label="${esc(monthLabel)}">
      <div class="text-[11px] font-extrabold uppercase tracking-wider text-slate-500 dark:text-slate-400 pt-2 pb-0.5 px-1">${esc(monthLabel)}</div>
      ${cardsHtml}
    </div>`;
  }

  container.innerHTML = html;
  container.querySelectorAll('[data-admin-trash-restore]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const entityId = btn.dataset.adminTrashRestore;
      const entityType = btn.dataset.adminTrashType || 'client';
      await withSubmitLock(btn, async () => {
        try {
          await cfRequest('/api/admin/trash/restore', { method: 'POST', body: { entityType, entityId } });
          toast(entityType === 'loan' ? 'Préstamo restaurado.' : 'Cliente restaurado.');
          if (hostHooks?.syncFromCloud) await hostHooks.syncFromCloud(false);
          window.renderAdminActivityInUnifiedDrawer?.('papelera', '');
        } catch (err) {
          toast(err.message || 'No se pudo restaurar.', 'error');
        }
      });
    });
  });
  container.querySelectorAll('[data-act-group-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const gid = btn.dataset.actGroupToggle;
      const panel = document.getElementById(gid);
      const chev = container.querySelector(`[data-act-chev="${gid}"]`);
      if (!panel) return;
      const willOpen = panel.classList.contains('hidden');
      panel.classList.toggle('hidden', !willOpen);
      if (chev) chev.style.transform = willOpen ? 'rotate(180deg)' : 'rotate(0deg)';
    });
  });
  icons(container);
}

window.renderAdminActivityInUnifiedDrawer = function (filter = 'todo', query = '') {
  const user = getStoredUser();
  if (!user || user.role !== 'admin') return;
  const container = document.getElementById('menuActivityHistoryContainer');
  if (!container) return;

  setActivityBottomChipLabels(['Todo', 'Equipo', 'Exportar', 'Papelera']);

  const q = String(query || '').trim().toLowerCase();
  const isHiddenAct = (act) => /^(LOGIN|LOGOUT|CUADRE_CAJA|CIERRE_CAJA)$/i.test(String(act || '').trim());
  const ownItems = (adminOwnActivityCache || []).filter((a) => !isHiddenAct(a.action));
  const data = hostHooks?.getAppData ? hostHooks.getAppData() : { trash: [] };
  const trashItems = (data.trash || []).map((t) => ({
    badge: 'PAPELERA',
    category: 'papelera',
    detail:
      t.type === 'loan'
        ? `Préstamo archivado: ${t.loan?.clientName || 'Cliente'} (${money(t.loan?.principal || 0)})`
        : `Cliente archivado: ${t.client?.name || 'Cliente'} (DNI ${t.client?.dni || '—'})`,
    meta: 'Recuperable desde Papelera de Empresa',
    created_at: t.deletedAt || Date.now(),
    _trashId: t.id,
    _trashType: t.type === 'loan' ? 'loan' : 'client',
  }));

  const equipoItems = ownItems.filter((a) => a.category === 'equipo' || a.category === 'cartera' || a.category === 'empresa');
  const exportItems = ownItems.filter((a) => a.category === 'caja' || /EXPORT|IMPORT/i.test(String(a.action || '')));
  setActivityBottomChipCounts([ownItems.length + trashItems.length, equipoItems.length, exportItems.length, trashItems.length]);

  let pool = [];
  if (filter === 'papelera') {
    pool = trashItems;
  } else if (filter === 'pago') {
    pool = equipoItems.map((a) => ({ badge: a.action, detail: a.subtitle, meta: a.actor_name, created_at: a.created_at }));
  } else if (filter === 'prestamo') {
    pool = exportItems.map((a) => ({ badge: a.action, detail: a.subtitle, meta: a.actor_name, created_at: a.created_at }));
  } else {
    pool = [
      ...ownItems.map((a) => ({ badge: a.action, detail: a.subtitle, meta: a.actor_name, created_at: a.created_at })),
      ...trashItems,
    ].sort((a, b) => Number(b.created_at || 0) - Number(a.created_at || 0));
  }

  const filtered = pool.filter((it) => {
    if (!q) return true;
    const metaLbl = formatAuditActionMeta(it.badge || it.action).label;
    return `${it.badge || ''} ${metaLbl} ${it.detail || ''} ${it.meta || ''}`.toLowerCase().includes(q);
  });
  renderGroupedRoleActivityList(
    container,
    filtered,
    filter === 'papelera'
      ? 'La papelera de tu empresa está vacía.'
      : 'Sin movimientos administrativos de empresa registrados aún. (El historial de cada trabajador está en su Ficha de Equipo.)',
    true
  );
};

window.renderSuperadminActivityInUnifiedDrawer = function (filter = 'todo', query = '') {
  const user = getStoredUser();
  if (!user || user.role !== 'superadmin') return;
  const container = document.getElementById('menuActivityHistoryContainer');
  if (!container) return;

  setActivityBottomChipLabels(['Todo', 'Empresas', 'Cuentas', 'Seguridad']);

  const q = String(query || '').trim().toLowerCase();
  const isHiddenAct = (act) => /^(LOGIN|CUADRE_CAJA|CIERRE_CAJA|GASTO_OPERATIVO|ELIMINAR_GASTO)$/i.test(String(act || '').trim());
  const all = (supActivityCache || []).filter((a) => !isHiddenAct(a.action)).map((a) => {
    const act = String(a.action || 'EVENTO');
    const isEmpresa = /EMPRESA|COMPAN/i.test(act);
    const isSec = /SUSPEND|DESACTIV|REVOC|PIN|CLAVE|BOOTSTRAP/i.test(act);
    const isCuenta = !isEmpresa && !isSec;
    return {
      badge: act,
      detail: a.detail || 'Acción global registrada',
      meta: `${a.full_name || cleanAtUsername(a.username) || 'Superadmin'}${a.company_name ? ` · ${a.company_name}` : ' · Global SaaS'}`,
      created_at: a.created_at,
      _isEmpresa: isEmpresa,
      _isCuenta: isCuenta,
      _isSec: isSec,
    };
  });

  const empCount = all.filter((x) => x._isEmpresa).length;
  const ctaCount = all.filter((x) => x._isCuenta).length;
  const secCount = all.filter((x) => x._isSec).length;
  setActivityBottomChipCounts([all.length, empCount, ctaCount, secCount]);

  let pool = all;
  if (filter === 'pago') pool = all.filter((x) => x._isEmpresa);
  else if (filter === 'prestamo') pool = all.filter((x) => x._isCuenta);
  else if (filter === 'papelera') pool = all.filter((x) => x._isSec);

  const filtered = pool.filter((it) => {
    if (!q) return true;
    const metaLbl = formatAuditActionMeta(it.badge).label;
    return `${it.badge} ${metaLbl} ${it.detail} ${it.meta}`.toLowerCase().includes(q);
  });
  renderGroupedRoleActivityList(container, filtered, 'Sin movimientos de Superadmin registrados aún.', false);
};

function openUnifiedActivityDrawer() {
  const nubeSec = document.getElementById('tab-nube');
  hoistActivityDrawerToBody(nubeSec);
  const mainV = document.getElementById('activityMainView');
  const setV = document.getElementById('activitySettingsView');
  if (setV) setV.classList.add('hidden');
  if (mainV) mainV.classList.remove('hidden');
  if (nubeSec) {
    nubeSec.classList.remove('hidden', 'activity-closing');
    void nubeSec.offsetWidth;
    nubeSec.classList.add('activity-opening');
  }
  refreshSecuritySettingsUI();
  const user = getStoredUser();
  if (user?.role === 'superadmin') {
    loadSuperadminActivity()
      .then(() => window.renderMenuActivityHistory?.())
      .catch(() => window.renderMenuActivityHistory?.());
  } else if (user?.role === 'admin') {
    loadAdminOwnActivity()
      .then(() => window.renderMenuActivityHistory?.())
      .catch(() => window.renderMenuActivityHistory?.());
  } else if (typeof window.renderMenuActivityHistory === 'function') {
    window.renderMenuActivityHistory();
  }
  const footerSync = document.getElementById('activityFooterSyncLabel');
  if (footerSync) footerSync.textContent = navigator.onLine ? 'Estado: Sinc. OK' : 'Estado: Sin conexión';
  icons();
}

function openUnifiedSettingsDrawer() {
  const nubeSec = document.getElementById('tab-nube');
  hoistActivityDrawerToBody(nubeSec);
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
}

export async function openSuperadminDashboard() {
  const user = getStoredUser();
  if (!user || user.role !== 'superadmin') return;
  exitAdminEmpresaMode();
  document.getElementById('supUserMeta').textContent = `${cleanAtUsername(user.username)} · Control Global`;
  document.getElementById('superadminOverlay')?.classList.remove('hidden');
  syncAdminSyncBadge(false);
  switchSuperadminTab(supActiveTab || 'empresas');
  await refreshSuperadminData();
  icons();
}

const SUP_TAB_ORDER = ['empresas', 'admins', 'superadmins', 'actividad'];
function switchSuperadminTab(tab) {
  const prevIdx = Math.max(0, SUP_TAB_ORDER.indexOf(supActiveTab));
  const nextIdx = Math.max(0, SUP_TAB_ORDER.indexOf(tab));
  const slideCls = nextIdx >= prevIdx ? 'pf-slide-right' : 'pf-slide-left';
  supActiveTab = tab;
  document.querySelectorAll('.sup-tab-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.supTab === tab);
  });
  SUP_TAB_ORDER.forEach((t) => {
    const el = document.getElementById('supPanel-' + t);
    if (!el) return;
    el.classList.toggle('hidden', t !== tab);
    if (t === tab) {
      el.classList.remove('lg-tab-enter', 'pf-slide-right', 'pf-slide-left');
      void el.offsetWidth;
      el.classList.add(slideCls);
    }
  });
  if (tab === 'actividad') {
    loadSuperadminActivity();
  }
  icons();
}
window.switchSuperTab = switchSuperadminTab;

async function loadSuperadminActivity() {
  try {
    const q = supActivityCompanyFilter && supActivityCompanyFilter !== 'todos'
      ? `?companyId=${encodeURIComponent(supActivityCompanyFilter)}&limit=100`
      : '?limit=100';
    const res = await cfRequest(`/api/super/activity${q}`, { timeoutMs: 10000 });
    supActivityCache = res.activities || [];
    renderSuperadminActivityList();
  } catch (err) {
    if (supActivityCache.length) renderSuperadminActivityList();
    else toast(err.message || 'No se pudo cargar la actividad global.', 'error');
  }
}

function renderSuperadminActivityList() {
  const listEl = document.getElementById('supActivityList');
  const countLbl = document.getElementById('supActivityCountLabel');
  if (countLbl) {
    countLbl.textContent = `${supActivityCache.length} evento(s) de Superadmin registrados`;
  }
  if (!listEl) return;

  listEl.innerHTML = supActivityCache.length
    ? supActivityCache
        .map((a) => {
          const dt = a.created_at ? formatFriendlyDateTime(a.created_at, true) : '';
          const meta = formatAuditActionMeta(a.action);
          const tone = getToneClasses(meta.tone);
          const detailClean = cleanLegacyAtMentions(a.detail || 'Acción registrada');
          return `
            <div class="bg-slate-50 dark:bg-white/[0.04] rounded-2xl p-3 border border-slate-200/60 dark:border-white/10 flex items-start gap-2.5">
              <div class="w-8 h-8 rounded-xl ${tone.iconBg} flex items-center justify-center shrink-0 mt-0.5">
                <i data-lucide="${meta.icon}" class="w-3.5 h-3.5"></i>
              </div>
              <div class="min-w-0 flex-1 space-y-0.5">
                <div class="flex items-center justify-between gap-2">
                  <span class="text-xs font-extrabold text-slate-900 dark:text-white truncate">${esc(meta.label)}</span>
                  <span class="text-[10px] font-semibold text-slate-400 tabular-nums shrink-0">${esc(dt)}</span>
                </div>
                <p class="text-[11.5px] font-medium text-slate-600 dark:text-slate-300 leading-snug">${esc(detailClean)}</p>
                <p class="text-[10px] text-slate-400 truncate">
                  ${a.full_name ? esc(a.full_name) : a.username ? esc(cleanAtUsername(a.username)) : 'Sistema'}${a.company_name ? ` · ${esc(a.company_name)}` : ' · Global SaaS'}
                </p>
              </div>
            </div>`;
        })
        .join('')
    : '<p class="text-xs text-slate-400 text-center py-6">Sin actividad registrada aún.</p>';
  icons();
}

async function refreshSuperadminData() {
  try {
    syncAdminSyncBadge(true);
    const [cmpRes, healthRes, admRes, supRes] = await Promise.all([
      cfRequest('/api/super/companies'),
      cfRequest('/api/super/health'),
      cfRequest('/api/super/admins'),
      cfRequest('/api/super/superadmins'),
    ]);
    supCompaniesCache = cmpRes.companies || [];
    supAdminsCache = admRes.admins || [];
    supSuperadminsCache = supRes.superadmins || [];
    if (Array.isArray(healthRes.recentAudits) && !supActivityCache.length) {
      supActivityCache = healthRes.recentAudits;
    }

    const st = healthRes.stats || {};
    const totalUsers = Number(st.total_users ?? (Number(st.active_admins || 0) + Number(st.active_collectors || 0)));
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
          <p class="text-[11px] font-semibold text-slate-500">Usuarios</p><p class="text-xl font-black text-indigo-600 tabular-nums">${totalUsers}</p>
        </div>
      `;
    }

    const newAdmCmpSel = document.getElementById('supNewAdmCompany');
    if (newAdmCmpSel) {
      newAdmCmpSel.innerHTML = supCompaniesCache.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
    }
    const cmpFilterOptions =
      `<option value="todos">Todas las empresas</option>` +
      supCompaniesCache.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
    const filterCmpSel = document.getElementById('supFilterAdminCompany');
    if (filterCmpSel) {
      filterCmpSel.innerHTML = cmpFilterOptions;
      filterCmpSel.value = supAdminFilterCompanyId;
    }
    const filterActSel = document.getElementById('supFilterActivityCompany');
    if (filterActSel) {
      filterActSel.innerHTML = cmpFilterOptions;
      filterActSel.value = supActivityCompanyFilter;
    }

    renderSuperCompaniesList();
    renderSuperAdminsList();
    renderSuperSuperadminsList();
    if (supActiveTab === 'actividad') await loadSuperadminActivity();
    else renderSuperadminActivityList();
    syncAdminSyncBadge(false);
    icons();
  } catch (err) {
    syncAdminSyncBadge(false);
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
              <i data-lucide="key-round" class="w-3.5 h-3.5"></i> Accesos (${cmpAdmins.length})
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
    btn.addEventListener('click', () => {
      const cmpId = btn.dataset.supToggle;
      const nextStatus = btn.dataset.supNext;
      const cmp = supCompaniesCache.find((c) => c.id === cmpId);
      const actionFn = async () => {
        await withSubmitLock(btn, async () => {
          try {
            await cfRequest(`/api/super/companies/${encodeURIComponent(cmpId)}`, {
              method: 'PATCH',
              body: { status: nextStatus },
            });
            toast('Estado de empresa actualizado.');
            refreshSuperadminData();
          } catch (err) {
            toast(err.message, 'error');
          }
        });
      };
      if (nextStatus === 'suspended' && typeof window.askConfirmAction === 'function') {
        window.askConfirmAction(
          `¿Suspender la empresa "${cmp?.name || 'seleccionada'}"? Se revocarán todas las sesiones activas de sus administradores y cobradores de inmediato.`,
          actionFn,
          2
        );
      } else {
        actionFn();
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
            <p class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 truncate">${esc(cleanAtUsername(a.username))} · <b>${esc(a.company_name || 'Sin empresa')}</b></p>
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
            <p class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">${esc(cleanAtUsername(s.username))} · Superadmin Global</p>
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
          <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Ciudad principal</label>
          <select id="edCmpCity" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold dark:text-white">
            ${PERU_CITIES.map((c) => `<option value="${esc(c.name)}" ${(cmp.city || 'Lima') === c.name ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
          </select>
        </div>
        <div class="space-y-1">
          <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Estado de la empresa</label>
          <select id="edCmpStatus" class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold dark:text-white">
            <option value="active" ${cmp.status === 'active' ? 'selected' : ''}>Activa</option>
            <option value="suspended" ${cmp.status !== 'active' ? 'selected' : ''}>Suspendida (revoca sesiones)</option>
          </select>
        </div>

        ${(() => {
          const cmpAccesses = supAdminsCache.filter((a) => a.company_id === cmp.id);
          return `
          <div class="rounded-2xl bg-slate-50 dark:bg-white/5 border border-slate-200/80 dark:border-white/10 p-3 space-y-2.5">
            <div class="flex items-center justify-between gap-2">
              <span class="text-[11px] font-extrabold text-slate-800 dark:text-slate-100">Accesos de Empresa (${cmpAccesses.length})</span>
              <button type="button" id="btnAddCompanyAccess" class="px-2.5 py-1 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[10.5px] active:scale-95 transition">
                + Agregar acceso
              </button>
            </div>
            ${
              cmpAccesses.length
                ? cmpAccesses
                    .map(
                      (a) => `
                  <div class="flex items-center justify-between gap-2 rounded-xl bg-white dark:bg-[#121214] border border-slate-200/70 dark:border-white/10 px-2.5 py-2">
                    <div class="min-w-0">
                      <p class="text-[11.5px] font-extrabold text-slate-900 dark:text-white truncate">${esc(a.full_name || a.username)}</p>
                      <p class="text-[10px] text-slate-500 truncate">${esc(cleanAtUsername(a.username))} · ${a.status === 'active' ? 'Activo' : 'Suspendido'}</p>
                    </div>
                    <div class="flex items-center gap-1.5 shrink-0">
                      ${pinBadgeHtml(a.pin_status)}
                      <button type="button" data-manage-access="${esc(a.id)}"
                        class="px-2.5 py-1 rounded-full bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 font-bold text-[10.5px]">
                        Gestionar
                      </button>
                    </div>
                  </div>`
                    )
                    .join('')
                : '<p class="text-[10.5px] text-slate-500">Sin accesos registrados para esta empresa.</p>'
            }
          </div>`;
        })()}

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
      body.querySelectorAll('[data-manage-access]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = btn.getAttribute('data-manage-access');
          if (id) window.openEditAdminSheet(id);
        });
      });
      body.querySelector('#btnAddCompanyAccess')?.addEventListener('click', () => {
        close();
        window.openCompanyAdminsTab(cmp.id);
        document.getElementById('supNewAdminForm')?.classList.remove('hidden');
        const sel = document.getElementById('supNewAdmCompany');
        if (sel) sel.value = cmp.id;
      });
      body.querySelector('#editCompanyForm').addEventListener('submit', async (e) => {
        e.preventDefault();
        const submitBtn = e.currentTarget.querySelector('button[type="submit"]');
        await withSubmitLock(submitBtn, async () => {
          try {
            const selectedCity = body.querySelector('#edCmpCity')?.value || cmp.city || 'Lima';
            const cityMeta = findCityMeta(selectedCity);
            await cfRequest(`/api/super/companies/${encodeURIComponent(cmp.id)}`, {
              method: 'PATCH',
              body: {
                name: body.querySelector('#edCmpName').value.trim(),
                city: cityMeta.name,
                cityLat: cityMeta.lat,
                cityLng: cityMeta.lng,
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
      <form id="editAdminForm" class="space-y-2.5">
        <div class="rounded-2xl bg-slate-50 dark:bg-white/5 border border-slate-200/80 dark:border-white/10 px-3 py-2.5 space-y-1">
          <div class="flex items-center justify-between gap-2">
            <span class="text-[11px] font-extrabold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
              <i data-lucide="shield-check" class="w-3.5 h-3.5 text-emerald-500 shrink-0"></i> Clave cifrada (PBKDF2)
            </span>
            ${pinBadgeHtml(adm.pin_status)}
          </div>
          <p class="text-[10px] text-slate-500 dark:text-slate-400 leading-snug">
            Última rotación: <b>${esc(formatRotationDate(adm.password_updated_at || adm.created_at))}</b> · Regenera y comparte por WhatsApp si olvidó su acceso.
          </p>
        </div>

        <div class="grid grid-cols-2 gap-2">
          <div class="space-y-0.5">
            <label class="text-[10.5px] font-bold text-slate-600 dark:text-slate-300">Nombre completo</label>
            <input id="edAdmFullName" type="text" required value="${esc(adm.full_name)}"
              class="w-full h-9 px-3 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white outline-none focus:border-emerald-500" />
          </div>
          <div class="space-y-0.5">
            <label class="text-[10.5px] font-bold text-slate-600 dark:text-slate-300">WhatsApp</label>
            <input id="edAdmPhone" type="tel" value="${esc(adm.phone || '')}" placeholder="987654321"
              class="w-full h-9 px-3 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white outline-none focus:border-emerald-500" />
          </div>
        </div>

        <div class="grid grid-cols-2 gap-2">
          <div class="space-y-0.5">
            <label class="text-[10.5px] font-bold text-slate-600 dark:text-slate-300">Usuario de acceso</label>
            <input id="edAdmUsername" type="text" autocapitalize="none" spellcheck="false" required value="${esc(cleanAtUsername(adm.username))}"
              class="w-full h-9 px-3 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white outline-none focus:border-emerald-500" />
          </div>
          <div class="space-y-0.5">
            <label class="text-[10.5px] font-bold text-slate-600 dark:text-slate-300">Empresa asignada</label>
            <select id="edAdmCompany" class="w-full h-9 px-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold dark:text-white outline-none">
              ${supCompaniesCache.map((c) => `<option value="${esc(c.id)}" ${c.id === adm.company_id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
            </select>
          </div>
        </div>

        <div class="space-y-0.5">
          <div class="flex items-center justify-between">
            <label class="text-[10.5px] font-bold text-slate-600 dark:text-slate-300">Nueva contraseña (opcional)</label>
            <button type="button" id="btnGenAdmPass" class="text-[10.5px] font-bold text-emerald-600 dark:text-emerald-400">Regenerar segura</button>
          </div>
          <div class="relative">
            <input id="edAdmPassword" type="password" minlength="6" placeholder="Dejar vacío para conservar actual"
              class="w-full h-9 pl-3 pr-9 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white outline-none focus:border-emerald-500" />
            <button type="button" id="btnToggleAdmPassEye" class="absolute right-1 top-1/2 -translate-y-1/2 w-7 h-7 rounded-lg flex items-center justify-center text-slate-500">
              <i data-lucide="eye" class="w-3.5 h-3.5"></i>
            </button>
          </div>
        </div>

        <div class="grid grid-cols-2 gap-2">
          <div class="space-y-0.5">
            <label class="text-[10.5px] font-bold text-slate-600 dark:text-slate-300">PIN (4–6 dígitos)</label>
            <input id="edAdmNewPin" type="text" inputmode="numeric" pattern="\\d{4,6}" maxlength="6" placeholder="Ej. 2468"
              class="w-full h-9 px-3 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold tracking-wider dark:text-white outline-none focus:border-emerald-500" />
          </div>
          <div class="space-y-0.5">
            <label class="text-[10.5px] font-bold text-slate-600 dark:text-slate-300">Estado</label>
            <select id="edAdmStatus" class="w-full h-9 px-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold dark:text-white outline-none">
              <option value="active" ${adm.status === 'active' ? 'selected' : ''}>Activo</option>
              <option value="disabled" ${adm.status !== 'active' ? 'selected' : ''}>Desactivado</option>
            </select>
          </div>
        </div>

        <label class="flex items-center gap-2 pt-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300 cursor-pointer">
          <input id="edAdmResetPin" type="checkbox" class="w-4 h-4 accent-amber-500 rounded shrink-0" />
          <span>Borrar PIN actual</span>
        </label>

        <label class="flex items-center gap-2 rounded-xl bg-emerald-500/10 border border-emerald-500/20 px-3 py-2 text-[11px] font-bold text-emerald-800 dark:text-emerald-200 cursor-pointer">
          <input id="edAdmConfirmSave" type="checkbox" required class="w-4 h-4 accent-emerald-600 rounded shrink-0" />
          <span>Confirmo guardar los cambios de perfil y credenciales.</span>
        </label>

        <button type="submit" class="w-full py-2.5 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs active:scale-[0.98] transition">
          Guardar y Confirmar
        </button>
      </form>
    `,
    (body, close) => {
      const pwInput = body.querySelector('#edAdmPassword');
      const userInp = body.querySelector('#edAdmUsername');
      userInp?.addEventListener('input', () => {
        if (userInp.value.startsWith('@')) userInp.value = cleanAtUsername(userInp.value);
      });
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
        const username = cleanAtUsername(body.querySelector('#edAdmUsername').value);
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
      <form id="editSuperadminForm" class="space-y-2.5">
        <div class="grid grid-cols-2 gap-2">
          <div class="space-y-0.5">
            <label class="text-[10.5px] font-bold text-slate-600 dark:text-slate-300">Nombre completo</label>
            <input id="edSupFullName" type="text" required value="${esc(sup.full_name)}"
              class="w-full h-9 px-3 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white outline-none focus:border-indigo-500" />
          </div>
          <div class="space-y-0.5">
            <label class="text-[10.5px] font-bold text-slate-600 dark:text-slate-300">Usuario de acceso</label>
            <input id="edSupUsername" type="text" autocapitalize="none" spellcheck="false" required value="${esc(cleanAtUsername(sup.username))}"
              class="w-full h-9 px-3 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white outline-none focus:border-indigo-500" />
          </div>
        </div>
        <div class="space-y-0.5">
          <div class="flex items-center justify-between">
            <label class="text-[10.5px] font-bold text-slate-600 dark:text-slate-300">Nueva contraseña (mín. 8, opcional)</label>
            <button type="button" id="btnGenSupPass" class="text-[10.5px] font-bold text-emerald-600 dark:text-emerald-400">Generar clave</button>
          </div>
          <div class="relative">
            <input id="edSupPassword" type="password" minlength="8" placeholder="Dejar vacío para conservar actual"
              class="w-full h-9 pl-3 pr-9 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs dark:text-white outline-none focus:border-indigo-500" />
            <button type="button" id="btnToggleSupPassEye" class="absolute right-1 top-1/2 -translate-y-1/2 w-7 h-7 rounded-lg flex items-center justify-center text-slate-500">
              <i data-lucide="eye" class="w-3.5 h-3.5"></i>
            </button>
          </div>
        </div>
        ${
          sup.is_self
            ? ''
            : `<div class="space-y-0.5">
                <label class="text-[10.5px] font-bold text-slate-600 dark:text-slate-300">Estado</label>
                <select id="edSupStatus" class="w-full h-9 px-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-white/10 text-xs font-bold dark:text-white outline-none">
                  <option value="active" ${sup.status === 'active' ? 'selected' : ''}>Activo</option>
                  <option value="disabled" ${sup.status !== 'active' ? 'selected' : ''}>Desactivado</option>
                </select>
              </div>`
        }
        <label class="flex items-center gap-2 pt-0.5 text-[11px] font-semibold text-amber-700 dark:text-amber-300 cursor-pointer">
          <input id="edSupResetPin" type="checkbox" class="w-4 h-4 accent-amber-500 rounded shrink-0" />
          <span>Resetear PIN al guardar</span>
        </label>
        <label class="flex items-center gap-2 rounded-xl bg-indigo-500/10 border border-indigo-500/20 px-3 py-2 text-[11px] font-bold text-indigo-800 dark:text-indigo-200 cursor-pointer">
          <input id="edSupConfirmSave" type="checkbox" required class="w-4 h-4 accent-indigo-600 rounded shrink-0" />
          <span>Confirmo guardar los cambios de Superadmin.</span>
        </label>
        <button type="submit" class="w-full py-2.5 rounded-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs active:scale-[0.98] transition">
          Guardar cambios de Superadmin
        </button>
      </form>
    `,
    (body, close) => {
      const pwInput = body.querySelector('#edSupPassword');
      const userInp = body.querySelector('#edSupUsername');
      userInp?.addEventListener('input', () => {
        if (userInp.value.startsWith('@')) userInp.value = cleanAtUsername(userInp.value);
      });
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
        const username = cleanAtUsername(body.querySelector('#edSupUsername').value);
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
  // Interactive Dark/Light mode toggle on Login screen
  document.getElementById('btnLoginToggleTheme')?.addEventListener('click', () => {
    if (typeof window.toggleDarkMode === 'function') {
      window.toggleDarkMode();
    } else {
      const nextDark = !document.documentElement.classList.contains('dark');
      document.documentElement.classList.toggle('dark', nextDark);
      try {
        localStorage.setItem('prestafacil_theme', nextDark ? 'dark' : 'light');
      } catch {}
    }
    syncLoginThemeToggleUI();
  });

  // Auto-strip leading @ on login username input & paste (and all user creation username inputs)
  ['cfLoginUser', 'newColUsername', 'supAdmUser', 'supNewAdmUsername', 'supNewSupUsername'].forEach((id) => {
    const inp = document.getElementById(id);
    if (!inp) return;
    inp.addEventListener('input', () => {
      if (inp.value.startsWith('@')) inp.value = cleanAtUsername(inp.value);
    });
  });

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
      const username = cleanAtUsername(document.getElementById('cfLoginUser').value);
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
        await cfRequest('/api/auth/pin/disable', { method: 'POST', body: { password: pw }, skipAuthRedirect: true });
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
    pinSetupState.currentSecretType = 'password';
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

  document.getElementById('settingsOfflineCitySelect')?.addEventListener('change', (e) => {
    const city = storage.setPreferredMapCity(e.target.value);
    toast(`Ciudad predeterminada actualizada a ${city}.`, 'info');
  });

  document.getElementById('btnSettingsDetectCityGps')?.addEventListener('click', () => {
    if (!navigator.geolocation) return toast('Tu dispositivo no soporta geolocalización.', 'error');
    const btn = document.getElementById('btnSettingsDetectCityGps');
    if (btn) btn.disabled = true;
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (btn) btn.disabled = false;
        const nearest = detectNearestPeruCity(pos.coords.latitude, pos.coords.longitude);
        storage.setPreferredMapCity(nearest.name);
        const sel = document.getElementById('settingsOfflineCitySelect');
        if (sel) sel.value = nearest.name;
        toast(`Ciudad detectada por GPS: ${nearest.name}.`);
      },
      () => {
        if (btn) btn.disabled = false;
        toast('No se pudo obtener tu ubicación GPS.', 'error');
      },
      { enableHighAccuracy: true, timeout: 8000 }
    );
  });

  document.getElementById('btnSettingsDownloadCityMap')?.addEventListener('click', async () => {
    if (!navigator.onLine) return toast('Conéctate a internet para descargar el mapa de tu ciudad.', 'error');
    const user = getStoredUser();
    const selVal = document.getElementById('settingsOfflineCitySelect')?.value;
    const cityName = selVal || storage.getPreferredMapCity(user);
    storage.setPreferredMapCity(cityName);
    const meta = findCityMeta(cityName);
    const lat = meta.lat;
    const lng = meta.lng;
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

  // GPS tracking retention & schedule events (Admin Empresa)
  document.getElementById('toggleGpsHistoryEnabled')?.addEventListener('change', (e) => {
    document.getElementById('gpsTrackingOptionsBody')?.classList.toggle('opacity-50', !e.target.checked);
  });
  document.getElementById('gpsTrackingModeSelect')?.addEventListener('change', (e) => {
    document.getElementById('gpsWorkHoursRow')?.classList.toggle('hidden', e.target.value === 'allday');
  });
  document.getElementById('btnSaveGpsTrackingSettings')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnSaveGpsTrackingSettings');
    if (btn) btn.disabled = true;
    try {
      const enabled = Boolean(document.getElementById('toggleGpsHistoryEnabled')?.checked);
      const mode = document.getElementById('gpsTrackingModeSelect')?.value === 'allday' ? 'allday' : 'workhours';
      const workStart = document.getElementById('gpsWorkStartInput')?.value || '07:00';
      const workEnd = document.getElementById('gpsWorkEndInput')?.value || '20:00';
      const retentionDays = Number(document.getElementById('gpsRetentionDaysSelect')?.value || 2);
      await cfRequest('/api/admin/gps-settings', {
        method: 'PUT',
        body: { enabled, mode, workStart, workEnd, retentionDays },
      });
      toast('Configuración de rastreo GPS guardada.');
    } catch (err) {
      toast(err.message || 'No se pudo guardar la configuración GPS.', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById('btnSaveLoanFreqSettings')?.addEventListener('click', async () => {
    const btn = document.getElementById('btnSaveLoanFreqSettings');
    const checked = Array.from(document.querySelectorAll('.loan-freq-chk:checked')).map((el) => el.value);
    if (!checked.length) {
      toast('Selecciona al menos una modalidad de cobro.', 'error');
      return;
    }
    const defEl = document.getElementById('loanFreqDefaultSelect');
    const defaultFrequency = checked.includes(defEl?.value) ? defEl.value : checked[0];
    if (defEl) defEl.value = defaultFrequency;
    if (btn) btn.disabled = true;
    try {
      const res = await cfRequest('/api/admin/loan-settings', {
        method: 'PUT',
        body: { allowedFrequencies: checked, defaultFrequency },
      });
      window.__COMPANY_LOAN_SETTINGS = res?.settings || { allowedFrequencies: checked, defaultFrequency };
      toast('Modalidades de cobro guardadas.');
    } catch (err) {
      toast(err.message || 'No se pudieron guardar las modalidades.', 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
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
    btn.addEventListener('click', () => switchAdminEmpresaTab(btn.dataset.admTab, true, btn));
  });
  document.querySelectorAll('[data-adm-goto]').forEach((btn) => {
    btn.addEventListener('click', () => switchAdminEmpresaTab(btn.dataset.admGoto, true, btn));
  });
  // Collector Detail Modal fixed sliding-lens segmented bar
  document.querySelectorAll('#colSegWrap [data-coldet-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.coldetTab;
      if (!next || next === activeAdminDetailTab) return;
      const prevIdx = Math.max(0, COL_DET_TABS.indexOf(activeAdminDetailTab));
      const nextIdx = Math.max(0, COL_DET_TABS.indexOf(next));
      activeAdminDetailSlideCls = nextIdx >= prevIdx ? 'pf-slide-right' : 'pf-slide-left';
      activeAdminDetailTab = next;
      renderCollectorDetailBody(true);
    });
  });
  document.querySelectorAll('.adm-csub-btn').forEach((btn) => {
    btn.addEventListener('click', () => setAdminCarteraSubtab(btn.dataset.admCsub));
  });
  document.getElementById('admCalendarDateInput')?.addEventListener('change', (e) => {
    adminCalendarSelectedDate = e.target.value || todayPeruYmd();
    renderAdminCarteraCalendar();
  });

  initAdminDockGesture();

  document.getElementById('btnAdmOpenSettings')?.addEventListener('click', openUnifiedActivityDrawer);

  window.addEventListener('online', () => syncAdminSyncBadge(false));
  window.addEventListener('offline', () => syncAdminSyncBadge(false));

  document.getElementById('btnAdmRefreshAll')?.addEventListener('click', () => {
    if (typeof window.openSyncHistoryModal === 'function') {
      window.openSyncHistoryModal();
    } else if (navigator.onLine) {
      refreshAdminEmpresaViews();
    }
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

  const debouncedCarteraSearch = debounce(() => {
    if (adminCarteraSubtab === 'calendario') renderAdminCarteraCalendar();
    else renderAdminCarteraList();
  }, 180);
  document.getElementById('admCarteraSearchInput')?.addEventListener('input', (e) => {
    adminCarteraSearch = e.target.value || '';
    debouncedCarteraSearch();
  });

  document.getElementById('admCarteraCollectorSelect')?.addEventListener('change', (e) => {
    adminCarteraCollectorFilter = e.target.value || 'todos';
    renderAdminCarteraCollectorFilter();
    if (adminCarteraSubtab === 'calendario') renderAdminCarteraCalendar();
    else renderAdminCarteraList();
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
  document.getElementById('btnAdmMapMyGps')?.addEventListener('click', () => centerAdminOnOwnGps(true));
  document.getElementById('btnAdmMapLayerCycle')?.addEventListener('click', () => cycleAdminMapLayerMode());
  document.getElementById('btnAdmToggleMapExpand')?.addEventListener('click', () => toggleAdminMapExpanded());
  document.getElementById('btnAdmToggleSheetCollapse')?.addEventListener('click', () => toggleAdminMapSheetCollapse());
  document.getElementById('btnAdmRouteClear')?.addEventListener('click', () => clearAdminClientRoute());
  document.getElementById('btnAdmRouteOpenClient')?.addEventListener('click', () => {
    if (adminActiveRouteClientId && typeof window.openClientDetail === 'function') {
      window.openClientDetail(adminActiveRouteClientId);
    }
  });
  document.getElementById('btnAdmMapManualRefresh')?.addEventListener('click', () => refreshAdminLiveMap(true));
  const debouncedMapSearch = debounce(() => renderAdminMapDynamicResults(), 180);
  document.getElementById('admMapSearchInput')?.addEventListener('input', (e) => {
    adminMapSearchQuery = e.target.value || '';
    debouncedMapSearch();
  });

  // Sync Admin Map style live whenever dark/light theme toggles
  window.addEventListener('pf:themechange', () => {
    syncAdminThemeIcon();
  });

  document.getElementById('btnAdmRequestLiveBoost')?.addEventListener('click', () => {
    requestAdminLiveBoost();
  });
  document.getElementById('btnAdmLiveDurationToggle')?.addEventListener('click', (ev) => {
    ev.stopPropagation();
    document.getElementById('admLiveDurationBar')?.classList.toggle('hidden');
  });
  document.querySelectorAll('.adm-live-dur-btn').forEach((btn) => {
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      requestAdminLiveBoost(Number(btn.dataset.liveSec || 30));
    });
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
        b.classList.toggle('active', b.dataset.admSfilter === adminSearchFilter);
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
      const username = cleanAtUsername(document.getElementById('newColUsername').value);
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

  // Superadmin events (including Activity-first -> Configuración & Sync History modal)
  document.getElementById('btnSupOpenActivity')?.addEventListener('click', openUnifiedActivityDrawer);
  document.getElementById('btnSupActivityOpenSettings')?.addEventListener('click', openUnifiedSettingsDrawer);
  document.getElementById('btnSupRefreshAll')?.addEventListener('click', () => {
    if (typeof window.openSyncHistoryModal === 'function') {
      window.openSyncHistoryModal();
    } else {
      refreshSuperadminData();
    }
  });
  document.getElementById('btnSupQuickTheme')?.addEventListener('click', () => {
    if (typeof window.toggleTheme === 'function') window.toggleTheme();
    else if (typeof window.toggleDarkMode === 'function') window.toggleDarkMode();
  });
  document.getElementById('btnSupQuickPin')?.addEventListener('click', () => openPinSetupModal('set'));
  document.getElementById('btnSupQuickLogout')?.addEventListener('click', () => confirmLogoutFlow());

  document.querySelectorAll('.sup-tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchSuperadminTab(btn.dataset.supTab));
  });

  document.getElementById('supFilterAdminCompany')?.addEventListener('change', (e) => {
    supAdminFilterCompanyId = e.target.value;
    renderSuperAdminsList();
  });
  document.getElementById('supFilterActivityCompany')?.addEventListener('change', (e) => {
    supActivityCompanyFilter = e.target.value;
    loadSuperadminActivity();
  });
  document.getElementById('btnSupReloadActivity')?.addEventListener('click', () => loadSuperadminActivity());

  document.getElementById('supNewCompanyForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btnSupCreateCompany');
    btn.disabled = true;
    try {
      const adminFullName = document.getElementById('supAdmName').value.trim();
      const adminPhone = document.getElementById('supAdmPhone').value.trim();
      const adminUsername = cleanAtUsername(document.getElementById('supAdmUser').value);
      const adminPassword = document.getElementById('supAdmPass').value;

      const cityVal = document.getElementById('supCmpCity')?.value || 'Lima';
      const cityMeta = findCityMeta(cityVal);
      await cfRequest('/api/super/companies', {
        method: 'POST',
        body: {
          name: document.getElementById('supCmpName').value.trim(),
          city: cityMeta.name,
          cityLat: cityMeta.lat,
          cityLng: cityMeta.lng,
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
      const username = cleanAtUsername(document.getElementById('supNewAdmUsername').value);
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
      const username = cleanAtUsername(document.getElementById('supNewSupUsername').value);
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
  window.renderAdminOverviewFromCache = renderAdminOverviewFromCache;
  window.renderAdminCarteraList = renderAdminCarteraList;
  window.resetRoleCachesOnLogout = resetRoleCachesOnLogout;
}
