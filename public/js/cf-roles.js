/**
 * Prestafácil SaaS — Auth, 4-Digit PIN / Biometry Lock, Logout Confirmation,
 * Admin Live Map Pins ("Actualizar mapa"), Admin Empresa Hub + Ficha de Cobrador + Secure JSON Importer,
 * and Superadmin Dashboard — styled 100% with index_2.html's exact Liquid Glass & Tailwind classes.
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
} from './cf-bridge.js';

let hostHooks = null;
let inactivityTimer = null;
let pinBuffer = '';
let pinSubmitting = false;
let adminCollectorMarkers = [];
let activeAdminDetailId = null;
let activeAdminDetailData = null;
let activeAdminDetailFilter = 'todos';
let pendingImportJson = null;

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

/* ==================== INITIALIZE OVERLAYS & ACCOUNT SECURITY CARD ==================== */

export function initRolesUI(hooks) {
  hostHooks = hooks;
  injectSecuritySettingsCard();
  injectOverlaysHtml();
  bindOverlayEvents();
  setupInactivityTracking();
  icons();
}

function injectSecuritySettingsCard() {
  const settingsBody = document.querySelector('#activitySettingsView > div.flex-1');
  if (!settingsBody || document.getElementById('settingsAccountSecurityCard')) return;

  const card = document.createElement('div');
  card.id = 'settingsAccountSecurityCard';
  card.className = 'glass-panel bg-white dark:bg-slate-900 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm space-y-3';
  card.innerHTML = `
    <div class="flex items-center justify-between gap-2">
      <div class="flex items-center gap-2.5 min-w-0">
        <div id="secUserAvatar" class="w-10 h-10 rounded-full bg-emerald-600 text-white font-black text-sm flex items-center justify-center shrink-0 shadow-sm">PF</div>
        <div class="min-w-0">
          <p id="secUserFullName" class="text-sm font-extrabold text-slate-900 dark:text-white truncate">Usuario</p>
          <p id="secUserRoleMeta" class="text-[11px] text-slate-500 dark:text-slate-400 truncate">@usuario · Empresa</p>
        </div>
      </div>
      <div id="secUserPinBadge" class="shrink-0"></div>
    </div>

    <div id="secAdminQuickRow" class="hidden pt-2 border-t border-slate-100 dark:border-white/10">
      <button type="button" id="btnOpenAdminHubFromSettings"
        class="w-full bg-indigo-600 hover:bg-indigo-700 text-white font-bold text-xs py-2.5 px-4 rounded-xl shadow-sm flex items-center justify-center gap-2 transition">
        <i data-lucide="building-2" class="w-4 h-4"></i>
        <span>Abrir Panel de Empresa (Equipo, Caja e Importador)</span>
      </button>
    </div>

    <div class="pt-2 border-t border-slate-100 dark:border-white/10 space-y-2.5">
      <div class="flex items-center justify-between gap-2">
        <div class="min-w-0">
          <p class="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
            <i data-lucide="key-round" class="w-3.5 h-3.5 text-emerald-500"></i> PIN de 4 dígitos
          </p>
          <p id="secPinHint" class="text-[10.5px] text-slate-500 dark:text-slate-400">Desbloqueo rápido protegido en el servidor</p>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          <button type="button" id="btnConfigPin" class="btn-glass-neutral px-3 py-1.5 text-[11px] font-bold">Configurar</button>
          <button type="button" id="btnDisablePin" class="hidden px-2.5 py-1.5 rounded-full text-[11px] font-bold bg-rose-500/15 text-rose-600 dark:text-rose-300">Quitar</button>
        </div>
      </div>

      <div id="secBiometryRow" class="hidden flex items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-white/10">
        <div class="min-w-0">
          <p class="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
            <i data-lucide="fingerprint" class="w-3.5 h-3.5 text-sky-500"></i> Biometría (Face ID / Huella)
          </p>
          <p id="secBioHint" class="text-[10.5px] text-slate-500 dark:text-slate-400">Fallback automático a PIN o contraseña</p>
        </div>
        <button type="button" id="btnToggleBiometry" class="btn-glass-neutral px-3 py-1.5 text-[11px] font-bold shrink-0">Activar</button>
      </div>

      <div class="flex items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-white/10">
        <div class="min-w-0">
          <p class="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
            <i data-lucide="timer" class="w-3.5 h-3.5 text-amber-500"></i> Bloqueo automático
          </p>
          <p class="text-[10.5px] text-slate-500 dark:text-slate-400">Al estar inactivo (requiere PIN activo)</p>
        </div>
        <select id="secLockTimeoutSelect"
          class="bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl px-2.5 py-1.5 text-xs font-bold text-slate-800 dark:text-slate-100 outline-none">
          <option value="0">Desactivado</option>
          <option value="1">1 min</option>
          <option value="3">3 min</option>
          <option value="5">5 min</option>
          <option value="15">15 min</option>
        </select>
      </div>

      <div class="grid grid-cols-2 gap-2 pt-2 border-t border-slate-100 dark:border-white/10">
        <button type="button" id="btnLockAppNow"
          class="btn-glass-neutral py-2 px-3 rounded-xl text-xs font-bold flex items-center justify-center gap-1.5">
          <i data-lucide="lock" class="w-3.5 h-3.5 text-amber-500"></i> Bloquear
        </button>
        <button type="button" id="btnLogoutNow"
          class="py-2 px-3 rounded-xl text-xs font-bold bg-rose-500/15 text-rose-600 dark:text-rose-300 border border-rose-500/25 flex items-center justify-center gap-1.5">
          <i data-lucide="log-out" class="w-3.5 h-3.5"></i> Cerrar sesión
        </button>
      </div>
    </div>
  `;
  settingsBody.prepend(card);
}

function injectOverlaysHtml() {
  if (document.getElementById('authOverlay')) return;
  const wrap = document.createElement('div');
  wrap.id = 'cfOverlaysRoot';
  wrap.innerHTML = `
    <!-- 1. AUTH OVERLAY (LOGIN + BOOTSTRAP SUPERADMIN) -->
    <div id="authOverlay" class="hidden fixed inset-0 z-[90] bg-slate-100/95 dark:bg-black/95 backdrop-blur-xl flex items-center justify-center p-4 overflow-y-auto">
      <div class="glass-panel bg-white dark:bg-slate-900 w-full max-w-sm rounded-3xl p-6 shadow-2xl border border-slate-200 dark:border-white/15 space-y-5">
        <div class="flex flex-col items-center text-center space-y-2">
          <img src="./icon-192.png" alt="Prestafácil" class="w-16 h-16 rounded-2xl shadow-md" />
          <div>
            <h1 class="text-2xl font-black tracking-tight text-slate-900 dark:text-white">Presta<span class="text-[#a3e635]">fácil</span></h1>
            <p class="text-xs text-slate-500 dark:text-slate-400">SaaS Multi-Empresa · Cloudflare D1 + R2</p>
          </div>
        </div>

        <form id="cfLoginForm" class="space-y-3">
          <div class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Usuario</label>
            <input id="cfLoginUser" type="text" autocomplete="username" required placeholder="Ej: admin o cobrador1"
              class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm outline-none focus:border-emerald-500 dark:text-white" />
          </div>
          <div class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Contraseña</label>
            <input id="cfLoginPass" type="password" autocomplete="current-password" required placeholder="••••••••"
              class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm outline-none focus:border-emerald-500 dark:text-white" />
          </div>
          <p id="cfLoginError" class="hidden text-xs font-bold text-rose-600 dark:text-rose-400 text-center"></p>
          <button type="submit" id="cfLoginSubmitBtn"
            class="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm py-3 rounded-2xl shadow-md transition">
            Iniciar Sesión
          </button>
        </form>

        <div class="text-center pt-1">
          <button type="button" id="btnToggleBootstrapForm" class="text-[11px] font-semibold text-slate-400 hover:text-emerald-500 transition">
            ¿Primera instalación? Configurar Superadmin
          </button>
        </div>

        <form id="cfBootstrapForm" class="hidden space-y-2.5 pt-3 border-t border-slate-200 dark:border-white/10">
          <p class="text-[11px] font-bold text-amber-600 dark:text-amber-400">Configuración inicial (requiere BOOTSTRAP_SECRET)</p>
          <input id="cfBootSecret" type="password" required placeholder="BOOTSTRAP_SECRET"
            class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs outline-none dark:text-white" />
          <input id="cfBootName" type="text" required placeholder="Nombre completo"
            class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs outline-none dark:text-white" />
          <input id="cfBootUser" type="text" required placeholder="Usuario superadmin"
            class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs outline-none dark:text-white" />
          <input id="cfBootPass" type="password" required minlength="8" placeholder="Contraseña (mín. 8 caracteres)"
            class="w-full px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs outline-none dark:text-white" />
          <button type="submit" id="cfBootSubmitBtn"
            class="w-full bg-slate-900 dark:bg-white text-white dark:text-slate-900 font-bold text-xs py-2.5 rounded-xl">
            Crear Superadmin Inicial
          </button>
        </form>
      </div>
    </div>

    <!-- 2. PIN & BIOMETRY LOCK SCREEN (iOS KEYPAD) -->
    <div id="pinLockOverlay" class="hidden fixed inset-0 z-[95] bg-slate-100/95 dark:bg-black/95 backdrop-blur-2xl flex items-center justify-center p-5">
      <div class="w-full max-w-xs flex flex-col items-center text-center space-y-5">
        <div class="space-y-1">
          <div class="w-12 h-12 mx-auto rounded-2xl bg-emerald-600/15 text-emerald-600 dark:text-emerald-400 flex items-center justify-center">
            <i data-lucide="lock" class="w-6 h-6"></i>
          </div>
          <h2 class="text-lg font-extrabold text-slate-900 dark:text-white">Aplicación Bloqueada</h2>
          <p id="pinLockUserLabel" class="text-xs text-slate-500 dark:text-slate-400">Ingresa tu PIN de 4 dígitos</p>
        </div>

        <div id="pinDotsWrap" class="flex items-center justify-center gap-4 py-1">
          <span class="pin-dot w-3.5 h-3.5 rounded-full border-2 border-slate-400 dark:border-slate-500 transition-all"></span>
          <span class="pin-dot w-3.5 h-3.5 rounded-full border-2 border-slate-400 dark:border-slate-500 transition-all"></span>
          <span class="pin-dot w-3.5 h-3.5 rounded-full border-2 border-slate-400 dark:border-slate-500 transition-all"></span>
          <span class="pin-dot w-3.5 h-3.5 rounded-full border-2 border-slate-400 dark:border-slate-500 transition-all"></span>
        </div>

        <p id="pinLockError" class="min-h-[18px] text-xs font-bold text-rose-600 dark:text-rose-400"></p>

        <div class="grid grid-cols-3 gap-3.5">
          ${[1, 2, 3, 4, 5, 6, 7, 8, 9]
            .map(
              (n) =>
                `<button type="button" data-pin-digit="${n}" class="w-[70px] h-[70px] rounded-full bg-white/80 dark:bg-white/10 border border-slate-200/80 dark:border-white/15 text-2xl font-bold text-slate-900 dark:text-white active:scale-95 transition flex items-center justify-center shadow-xs">${n}</button>`
            )
            .join('')}
          <button type="button" id="btnPinBioUnlock"
            class="w-[70px] h-[70px] rounded-full bg-sky-500/15 text-sky-600 dark:text-sky-400 border border-sky-500/25 active:scale-95 transition flex items-center justify-center opacity-0 pointer-events-none"
            title="Usar Face ID / Huella">
            <i data-lucide="fingerprint" class="w-6 h-6"></i>
          </button>
          <button type="button" data-pin-digit="0"
            class="w-[70px] h-[70px] rounded-full bg-white/80 dark:bg-white/10 border border-slate-200/80 dark:border-white/15 text-2xl font-bold text-slate-900 dark:text-white active:scale-95 transition flex items-center justify-center shadow-xs">0</button>
          <button type="button" id="btnPinBackspace"
            class="w-[70px] h-[70px] rounded-full bg-slate-200/70 dark:bg-white/10 text-slate-700 dark:text-slate-200 active:scale-95 transition flex items-center justify-center"
            title="Borrar">
            <i data-lucide="delete" class="w-5 h-5"></i>
          </button>
        </div>

        <button type="button" id="btnPinSwitchPassword" class="text-xs font-bold text-slate-500 dark:text-slate-400 hover:text-rose-500 pt-2">
          Usar contraseña / Cerrar sesión
        </button>
      </div>
    </div>

    <!-- 3. MODAL CONFIGURAR / CAMBIAR PIN -->
    <div id="modalPinSetup" onclick="if(event.target===this) this.classList.add('hidden')" class="hidden fixed inset-0 z-[92] bg-slate-900/60 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div class="bg-white dark:bg-slate-900 w-full max-w-sm rounded-t-3xl sm:rounded-3xl p-5 shadow-2xl border border-slate-200 dark:border-slate-800 space-y-4">
        <div class="flex items-center justify-between border-b border-slate-100 dark:border-white/10 pb-3">
          <h3 id="modalPinSetupTitle" class="font-bold text-base text-slate-900 dark:text-white">Configurar PIN de 4 dígitos</h3>
          <button type="button" onclick="document.getElementById('modalPinSetup').classList.add('hidden')" class="modal-close-btn"><i data-lucide="x" class="w-4 h-4"></i></button>
        </div>
        <form id="cfPinSetupForm" class="space-y-3">
          <div id="pinCurrentWrap" class="hidden space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">PIN actual o Contraseña de cuenta</label>
            <input id="cfPinCurrentInput" type="password" placeholder="PIN actual o contraseña"
              class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-sm outline-none dark:text-white" />
          </div>
          <div id="pinNewWrap" class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Nuevo PIN (4 dígitos)</label>
            <input id="cfPinNewInput" type="password" inputmode="numeric" maxlength="4" pattern="\\d{4}" placeholder="••••"
              class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-center text-lg font-black tracking-[0.5em] outline-none dark:text-white" />
          </div>
          <div id="pinConfirmWrap" class="space-y-1">
            <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Confirmar nuevo PIN</label>
            <input id="cfPinConfirmInput" type="password" inputmode="numeric" maxlength="4" pattern="\\d{4}" placeholder="••••"
              class="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-center text-lg font-black tracking-[0.5em] outline-none dark:text-white" />
          </div>
          <p id="cfPinSetupError" class="hidden text-xs font-bold text-rose-600 dark:text-rose-400"></p>
          <button type="submit" id="cfPinSetupSubmitBtn" class="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs py-3 rounded-2xl shadow-sm">
            Guardar PIN
          </button>
        </form>
      </div>
    </div>

    <!-- 4. MODAL PANEL EMPRESA (SOLO ADMIN) -->
    <div id="modalAdminHub" onclick="if(event.target===this) this.classList.add('hidden')" class="hidden fixed inset-0 z-[70] bg-slate-900/65 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div class="bg-white dark:bg-slate-900 w-full max-w-2xl rounded-t-3xl sm:rounded-3xl max-h-[90vh] flex flex-col shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
        <div class="shrink-0 p-4 border-b border-slate-100 dark:border-white/10 flex items-center justify-between gap-2">
          <div>
            <h3 class="font-extrabold text-base text-slate-900 dark:text-white flex items-center gap-2">
              <i data-lucide="building-2" class="w-4 h-4 text-emerald-500"></i>
              <span id="adminHubCompanyTitle">Panel de Empresa</span>
            </h3>
            <p class="text-[11px] text-slate-500 dark:text-slate-400">Gestión de equipo, caja, auditoría e importación segura</p>
          </div>
          <button type="button" onclick="document.getElementById('modalAdminHub').classList.add('hidden')" class="modal-close-btn"><i data-lucide="x" class="w-4 h-4"></i></button>
        </div>

        <div class="shrink-0 px-4 pt-3 pb-2">
          <div class="wa-chip-row no-scrollbar">
            <button type="button" data-admin-tab="resumen" class="admin-hub-tab wa-chip active">Resumen</button>
            <button type="button" data-admin-tab="equipo" class="admin-hub-tab wa-chip">Equipo y PIN</button>
            <button type="button" data-admin-tab="importar" class="admin-hub-tab wa-chip">Importar .json</button>
            <button type="button" data-admin-tab="auditoria" class="admin-hub-tab wa-chip">Auditoría</button>
          </div>
        </div>

        <div id="adminHubBody" class="flex-1 overflow-y-auto px-4 pb-6 pt-2 space-y-3 text-xs">
          <!-- Resumen -->
          <div id="adminTab-resumen" class="space-y-3">
            <div id="adminKpisGrid" class="grid grid-cols-2 sm:grid-cols-4 gap-2.5"></div>
            <div class="bg-slate-50 dark:bg-slate-800/60 p-3.5 rounded-2xl border border-slate-200 dark:border-slate-700 space-y-2.5">
              <div class="flex items-center justify-between">
                <h4 class="font-bold text-slate-800 dark:text-slate-100">Gastos Operativos de Hoy</h4>
                <button type="button" id="btnAdminExportCsv" class="btn-glass-neutral px-2.5 py-1 text-[10.5px] font-bold flex items-center gap-1">
                  <i data-lucide="download" class="w-3 h-3"></i> Exportar CSV
                </button>
              </div>
              <form id="adminExpenseForm" class="flex gap-2">
                <input id="adminExpCat" type="text" required placeholder="Concepto (ej. Gasolina)"
                  class="flex-1 px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs outline-none dark:text-white" />
                <input id="adminExpAmt" type="number" step="0.50" min="0.50" required placeholder="S/"
                  class="w-24 px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs font-bold outline-none dark:text-white" />
                <button type="submit" class="px-3.5 py-2 rounded-xl bg-emerald-600 text-white font-bold text-xs shrink-0">+ Gasto</button>
              </form>
              <div id="adminExpensesList" class="space-y-1.5"></div>
            </div>
          </div>

          <!-- Equipo -->
          <div id="adminTab-equipo" class="hidden space-y-3">
            <form id="adminNewCollectorForm" class="bg-slate-50 dark:bg-slate-800/60 p-3.5 rounded-2xl border border-slate-200 dark:border-slate-700 space-y-2">
              <p class="font-bold text-slate-800 dark:text-slate-100">Nuevo Cobrador</p>
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <input id="newColFullName" type="text" required placeholder="Nombre completo"
                  class="px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs outline-none dark:text-white" />
                <input id="newColUsername" type="text" required placeholder="Usuario (sin espacios)"
                  class="px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs outline-none dark:text-white" />
                <input id="newColPassword" type="password" required minlength="6" placeholder="Contraseña (mín. 6)"
                  class="px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs outline-none dark:text-white" />
              </div>
              <button type="submit" id="btnCreateCollectorSubmit" class="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-2 rounded-xl text-xs">
                Crear Cobrador
              </button>
            </form>
            <div id="adminCollectorsList" class="space-y-2"></div>
          </div>

          <!-- Importador JSON Seguro -->
          <div id="adminTab-importar" class="hidden space-y-3">
            <div class="bg-slate-50 dark:bg-slate-800/60 p-4 rounded-2xl border border-slate-200 dark:border-slate-700 space-y-3">
              <div>
                <h4 class="font-bold text-sm text-slate-900 dark:text-white">Importador Seguro de Respaldo (.json)</h4>
                <p class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                  Paso 1: Vista previa sin guardar (dry-run). Paso 2: Importación idempotente asignada a tu empresa (omite fotos base64 gigantes y recalcula saldos reales).
                </p>
              </div>
              <div class="space-y-2">
                <label class="text-[11px] font-bold text-slate-600 dark:text-slate-300">Asignar clientes nuevos a cobrador (opcional)</label>
                <select id="adminImportCollectorSelect"
                  class="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs outline-none dark:text-white">
                  <option value="">Sin asignar (empresa)</option>
                </select>
              </div>
              <label class="w-full btn-glass-neutral py-3 px-4 rounded-2xl font-bold text-xs flex items-center justify-center gap-2 cursor-pointer">
                <i data-lucide="file-json" class="w-4 h-4 text-emerald-500"></i>
                <span id="adminImportFileName">Seleccionar archivo respaldo (.json)</span>
                <input id="adminImportFileInput" type="file" accept=".json,application/json" class="hidden" />
              </label>
              <div id="adminImportPreviewBox" class="hidden bg-white dark:bg-slate-900 p-3.5 rounded-2xl border border-emerald-500/30 space-y-2"></div>
              <button type="button" id="btnAdminImportCommit" class="hidden w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-3 rounded-2xl text-xs shadow-sm">
                Confirmar e Importar en D1 (Idempotente)
              </button>
            </div>
          </div>

          <!-- Auditoría -->
          <div id="adminTab-auditoria" class="hidden space-y-2">
            <div id="adminAuditsList" class="space-y-1.5"></div>
          </div>
        </div>
      </div>
    </div>

    <!-- 5. MODAL FICHA DE COBRADOR (SOLO ADMIN) -->
    <div id="modalAdminCollectorDetail" onclick="if(event.target===this) this.classList.add('hidden')" class="hidden fixed inset-0 z-[75] bg-slate-900/65 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div class="bg-white dark:bg-slate-900 w-full max-w-xl rounded-t-3xl sm:rounded-3xl max-h-[90vh] flex flex-col shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden">
        <div class="shrink-0 p-4 border-b border-slate-100 dark:border-white/10 flex items-center justify-between gap-2">
          <div class="min-w-0">
            <h3 id="colDetName" class="font-extrabold text-base text-slate-900 dark:text-white truncate">Ficha de Cobrador</h3>
            <p id="colDetMeta" class="text-[11px] text-slate-500 dark:text-slate-400 truncate">@usuario</p>
          </div>
          <button type="button" onclick="document.getElementById('modalAdminCollectorDetail').classList.add('hidden')" class="modal-close-btn"><i data-lucide="x" class="w-4 h-4"></i></button>
        </div>
        <div id="colDetBody" class="flex-1 overflow-y-auto p-4 space-y-3 text-xs"></div>
      </div>
    </div>

    <!-- 6. SUPERADMIN OVERLAY -->
    <div id="superadminOverlay" class="hidden fixed inset-0 z-[80] bg-slate-50 dark:bg-black overflow-y-auto">
      <div class="max-w-3xl mx-auto p-4 pb-12 space-y-4">
        <div class="glass-panel bg-white dark:bg-slate-900 p-4 rounded-3xl border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div class="flex items-center gap-2.5 min-w-0">
            <img src="./icon-192.png" alt="Prestafácil" class="w-10 h-10 rounded-xl shadow-sm shrink-0" />
            <div class="min-w-0">
              <h1 class="font-black text-base text-slate-900 dark:text-white truncate">Presta<span class="text-[#a3e635]">fácil</span> Superadmin</h1>
              <p id="supUserMeta" class="text-[11px] text-slate-500 dark:text-slate-400 truncate">Plataforma Multi-Empresa</p>
            </div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" id="btnSupPin" class="btn-glass-neutral px-3 py-1.5 text-xs font-bold">PIN</button>
            <button type="button" id="btnSupLogout" class="px-3 py-1.5 rounded-full text-xs font-bold bg-rose-500/15 text-rose-600 dark:text-rose-300">Salir</button>
          </div>
        </div>

        <div id="supHealthGrid" class="grid grid-cols-2 sm:grid-cols-4 gap-2.5"></div>

        <form id="supNewCompanyForm" class="glass-panel bg-white dark:bg-slate-900 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 space-y-2.5">
          <h3 class="font-bold text-sm text-slate-900 dark:text-white">Nueva Empresa + Administrador</h3>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
            <input id="supCmpName" type="text" required placeholder="Nombre de la empresa"
              class="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs outline-none dark:text-white" />
            <input id="supAdmName" type="text" required placeholder="Nombre del Admin"
              class="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs outline-none dark:text-white" />
            <input id="supAdmUser" type="text" required placeholder="Usuario Admin"
              class="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs outline-none dark:text-white" />
            <input id="supAdmPass" type="password" required minlength="6" placeholder="Contraseña Admin (mín. 6)"
              class="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs outline-none dark:text-white" />
            <input id="supMaxCol" type="number" min="1" value="10" required placeholder="Máx. cobradores"
              class="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs outline-none dark:text-white" />
            <input id="supMaxMb" type="number" min="50" value="500" required placeholder="Límite R2 (MB)"
              class="px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs outline-none dark:text-white" />
          </div>
          <button type="submit" id="btnSupCreateCompany" class="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-2.5 rounded-xl text-xs">
            Crear Empresa
          </button>
        </form>

        <div id="supCompaniesList" class="space-y-2.5"></div>
      </div>
    </div>
  `;
  document.body.appendChild(wrap);
}

/* ==================== AUTH & SESSION LIFECYCLE ==================== */

export function showAuthOverlay(errorMsg = '') {
  stopCollectorGpsHeartbeat();
  document.getElementById('pinLockOverlay')?.classList.add('hidden');
  document.getElementById('superadminOverlay')?.classList.add('hidden');
  document.getElementById('modalAdminHub')?.classList.add('hidden');
  document.getElementById('modalAdminCollectorDetail')?.classList.add('hidden');
  const overlay = document.getElementById('authOverlay');
  if (overlay) overlay.classList.remove('hidden');
  const errEl = document.getElementById('cfLoginError');
  if (errEl) {
    errEl.textContent = errorMsg || '';
    errEl.classList.toggle('hidden', !errorMsg);
  }
}

export function hideAuthOverlay() {
  document.getElementById('authOverlay')?.classList.add('hidden');
}

export async function refreshSecuritySettingsUI() {
  const user = getStoredUser();
  if (!user) return;
  const initials = (user.fullName || user.username || 'PF')
    .split(/\s+/)
    .slice(0, 2)
    .map((s) => s[0] || '')
    .join('')
    .toUpperCase();
  const av = document.getElementById('secUserAvatar');
  if (av) av.textContent = initials || 'PF';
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

  const adminRow = document.getElementById('secAdminQuickRow');
  if (adminRow) adminRow.classList.toggle('hidden', user.role !== 'admin');

  // Role-based UI visibility in index_2.html
  const isAdmin = user.role === 'admin';
  document.getElementById('adminHeaderHubBtn')?.classList.toggle('hidden', !isAdmin);
  document.getElementById('adminRefreshMapBtn')?.classList.toggle('hidden', !isAdmin);
  document.getElementById('adminFloatingRefreshMapBtn')?.classList.toggle('hidden', !isAdmin);

  // Hide legacy direct JSON backup import & danger zone for collectors (strict RBAC!)
  const backupCard = document.getElementById('actBody-backup')?.closest('.glass-panel');
  if (backupCard) backupCard.classList.toggle('hidden', user.role === 'collector');
  const dangerCard = document.getElementById('actBody-peligro')?.closest('.glass-panel');
  if (dangerCard) dangerCard.classList.toggle('hidden', true);

  // Biometry capability
  const bioSupported = await isBiometrySupported();
  const bioRow = document.getElementById('secBiometryRow');
  const bioBtn = document.getElementById('btnToggleBiometry');
  if (bioRow) bioRow.classList.toggle('hidden', !bioSupported);
  if (bioBtn) {
    const enabled = hasBiometryEnabledForUser(user.id);
    bioBtn.textContent = enabled ? 'Desactivar' : 'Activar';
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
    try {
      await cfRequest('/api/auth/logout', { method: 'POST', skipAuthRedirect: true });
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

/* ==================== PIN LOCK & INACTIVITY TIMER ==================== */

function renderPinDots() {
  const dots = document.querySelectorAll('#pinDotsWrap .pin-dot');
  dots.forEach((d, idx) => {
    if (idx < pinBuffer.length) {
      d.classList.add('bg-emerald-500', 'border-emerald-500', 'scale-110');
    } else {
      d.classList.remove('bg-emerald-500', 'border-emerald-500', 'scale-110');
    }
  });
}

export async function lockAppNow(force = false) {
  const user = getStoredUser();
  if (!user || !getToken()) return;
  if (!user.hasPin && !force) {
    toast('Primero crea un PIN de 4 dígitos en Configuración.', 'info');
    return;
  }
  setAppLockedFlag(true);
  pinBuffer = '';
  renderPinDots();
  const lbl = document.getElementById('pinLockUserLabel');
  if (lbl) lbl.textContent = `${user.fullName || user.username} · Ingresa tu PIN de 4 dígitos`;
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
  if (pinSubmitting || pinBuffer.length !== 4) return;
  pinSubmitting = true;
  const errEl = document.getElementById('pinLockError');
  if (errEl) errEl.textContent = 'Verificando...';
  try {
    await cfRequest('/api/auth/pin/verify', { method: 'POST', body: { pin: pinBuffer } });
    unlockAppUI();
    toast('Sesión desbloqueada.');
  } catch (err) {
    if (navigator.vibrate) navigator.vibrate([40, 40, 40]);
    pinBuffer = '';
    renderPinDots();
    if (err.status === 401 && !err.data?.attemptsRemaining && err.data?.attemptsRemaining !== 0) {
      // Session was revoked by admin or company suspended!
      clearLocalSessionStorage();
      if (hostHooks?.wipeLocalDataOnLogout) await hostHooks.wipeLocalDataOnLogout();
      showAuthOverlay('Tu sesión fue revocada. Inicia sesión nuevamente.');
      return;
    }
    if (errEl) errEl.textContent = err.message || 'PIN incorrecto';
  } finally {
    pinSubmitting = false;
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

function openPinSetupModal(mode = 'set') {
  const user = getStoredUser();
  const modal = document.getElementById('modalPinSetup');
  if (!modal || !user) return;
  modal.dataset.mode = mode;
  document.getElementById('modalPinSetupTitle').textContent =
    mode === 'disable' ? 'Desactivar PIN de 4 dígitos' : user.hasPin ? 'Cambiar PIN de 4 dígitos' : 'Crear PIN de 4 dígitos';
  document.getElementById('pinCurrentWrap').classList.toggle('hidden', !user.hasPin);
  document.getElementById('pinNewWrap').classList.toggle('hidden', mode === 'disable');
  document.getElementById('pinConfirmWrap').classList.toggle('hidden', mode === 'disable');
  document.getElementById('cfPinCurrentInput').value = '';
  document.getElementById('cfPinNewInput').value = '';
  document.getElementById('cfPinConfirmInput').value = '';
  const errEl = document.getElementById('cfPinSetupError');
  errEl.classList.add('hidden');
  errEl.textContent = '';
  document.getElementById('cfPinSetupSubmitBtn').textContent = mode === 'disable' ? 'Desactivar PIN' : 'Guardar PIN';
  modal.classList.remove('hidden');
  icons();
}

/* ==================== ADMIN LIVE MAP: "ACTUALIZAR MAPA" ==================== */

export function clearAdminCollectorMarkers() {
  adminCollectorMarkers.forEach((m) => {
    try {
      m.remove();
    } catch {}
  });
  adminCollectorMarkers = [];
}

export async function refreshAdminCollectorPins(btnEl = null, focusUserId = null) {
  const user = getStoredUser();
  if (!user || user.role !== 'admin') return;
  const map = hostHooks?.getMapInstance ? hostHooks.getMapInstance() : null;
  const maplibregl = window.maplibregl;
  if (!map || !maplibregl) return;

  const setLoading = window.setButtonLoading;
  if (btnEl && setLoading) setLoading(btnEl, true, 'Actualizando...');
  try {
    const res = await cfRequest('/api/admin/locations');
    const locs = res.locations || [];
    clearAdminCollectorMarkers();

    let liveCount = 0;
    const bounds = new maplibregl.LngLatBounds();
    let focusCoords = null;

    locs.forEach((loc) => {
      if (loc.lat === null || loc.lng === null) return;
      if (loc.is_live) liveCount++;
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
        <span style="width:8px;height:8px;border-radius:9999px;background:${loc.is_live ? '#bbf7d0' : '#f59e0b'};display:inline-block;${loc.is_live ? 'box-shadow:0 0 0 4px rgba(187,247,208,0.35);' : ''}"></span>
        <span>${esc(shortName)}</span>
        <span style="opacity:.85;font-size:10px;font-weight:600;">· ${esc(agoText)}</span>
      `;

      const popupHtml = `
        <div class="min-w-[195px] space-y-2 text-xs">
          <div>
            <p class="font-extrabold text-slate-900 dark:text-white">${esc(loc.full_name)}</p>
            <p class="text-[10.5px] text-slate-500 dark:text-slate-300">@${esc(loc.username)} · ${esc(agoText)}</p>
            ${loc.accuracy ? `<p class="text-[10px] text-slate-400">Precisión GPS: ±${Math.round(loc.accuracy)}m</p>` : ''}
          </div>
          <button type="button" onclick="window.openAdminCollectorDetail('${esc(loc.user_id)}')"
            class="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-1.5 px-3 rounded-full text-[11px]">
            Ver Ficha de Cobrador
          </button>
        </div>
      `;

      const popup = new maplibregl.Popup({ offset: 16, closeButton: false, className: 'lg-map-popup' }).setHTML(popupHtml);
      const marker = new maplibregl.Marker({ element: el, anchor: 'bottom' })
        .setLngLat([loc.lng, loc.lat])
        .setPopup(popup)
        .addTo(map);
      adminCollectorMarkers.push(marker);
    });

    if (focusCoords) {
      map.flyTo({ center: focusCoords, zoom: 16, essential: true });
    } else if (adminCollectorMarkers.length > 0 && btnEl) {
      map.fitBounds(bounds, { padding: 60, maxZoom: 15, animate: true });
    }

    if (btnEl) {
      const withGps = locs.filter((l) => l.lat !== null && l.lng !== null).length;
      toast(
        withGps > 0
          ? `Mapa actualizado: ${withGps} cobrador(es) (${liveCount} en ruta)`
          : 'Mapa actualizado: aún ningún cobrador reportó GPS.',
        'info'
      );
    }
  } catch (err) {
    if (btnEl) toast(err.message || 'No se pudo actualizar ubicaciones.', 'error');
  } finally {
    if (btnEl && setLoading) setLoading(btnEl, false);
  }
}

/* ==================== ADMIN EMPRESA HUB & FICHA DE COBRADOR ==================== */

export async function openAdminHub(initialTab = 'resumen') {
  const user = getStoredUser();
  if (!user || user.role !== 'admin') return;
  document.getElementById('adminHubCompanyTitle').textContent = user.companyName || 'Panel de Empresa';
  document.getElementById('modalAdminHub')?.classList.remove('hidden');
  switchAdminHubTab(initialTab);
  await loadAdminOverviewData();
  icons();
}

function switchAdminHubTab(tabName) {
  document.querySelectorAll('.admin-hub-tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.adminTab === tabName);
  });
  ['resumen', 'equipo', 'importar', 'auditoria'].forEach((t) => {
    document.getElementById('adminTab-' + t)?.classList.toggle('hidden', t !== tabName);
  });
  if (tabName === 'equipo' || tabName === 'importar') loadAdminCollectorsList();
  if (tabName === 'auditoria') loadAdminAuditsList();
}

async function loadAdminOverviewData() {
  try {
    const ov = await cfRequest('/api/admin/overview');
    const k = ov.kpis || {};
    const grid = document.getElementById('adminKpisGrid');
    if (grid) {
      grid.innerHTML = `
        <div class="bg-slate-50 dark:bg-slate-800/70 p-3 rounded-2xl border border-slate-200 dark:border-slate-700">
          <p class="text-[10px] text-slate-500">Cobrado hoy</p>
          <p class="text-base font-black text-emerald-600 dark:text-emerald-400">${money(k.collected_today)}</p>
        </div>
        <div class="bg-slate-50 dark:bg-slate-800/70 p-3 rounded-2xl border border-slate-200 dark:border-slate-700">
          <p class="text-[10px] text-slate-500">Prestado hoy</p>
          <p class="text-base font-black text-amber-600 dark:text-amber-400">${money(k.lent_today)}</p>
        </div>
        <div class="bg-slate-50 dark:bg-slate-800/70 p-3 rounded-2xl border border-slate-200 dark:border-slate-700">
          <p class="text-[10px] text-slate-500">Caja neta</p>
          <p class="text-base font-black text-slate-900 dark:text-white">${money(k.net_cash_today)}</p>
        </div>
        <div class="bg-slate-50 dark:bg-slate-800/70 p-3 rounded-2xl border border-slate-200 dark:border-slate-700">
          <p class="text-[10px] text-slate-500">Morosidad</p>
          <p class="text-base font-black text-rose-600 dark:text-rose-400">${Number(k.delinquency_rate || 0).toFixed(1)}%</p>
        </div>
      `;
    }
    const expEl = document.getElementById('adminExpensesList');
    if (expEl) {
      const exps = ov.expenses || [];
      expEl.innerHTML = exps.length
        ? exps
            .map(
              (e) => `
          <div class="flex items-center justify-between gap-2 bg-white dark:bg-slate-900 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700">
            <span class="font-bold text-slate-700 dark:text-slate-200 truncate">${esc(e.category)} ${e.note ? `· ${esc(e.note)}` : ''}</span>
            <span class="font-black text-rose-600 dark:text-rose-400 shrink-0">-${money(e.amount)}</span>
          </div>`
            )
            .join('')
        : '<p class="text-[11px] text-slate-400 text-center py-2">Sin gastos registrados hoy.</p>';
    }
  } catch (err) {
    toast(err.message || 'Error cargando resumen de empresa', 'error');
  }
}

async function loadAdminCollectorsList() {
  try {
    const res = await cfRequest('/api/admin/collectors');
    const list = res.collectors || [];
    const el = document.getElementById('adminCollectorsList');
    if (el) {
      el.innerHTML = list.length
        ? list
            .map(
              (c) => `
          <div onclick="window.openAdminCollectorDetail('${esc(c.id)}')"
            class="cursor-pointer bg-slate-50 dark:bg-slate-800/70 hover:border-emerald-500/50 p-3.5 rounded-2xl border border-slate-200 dark:border-slate-700 flex items-center justify-between gap-2 transition">
            <div class="min-w-0">
              <div class="flex items-center gap-1.5 flex-wrap">
                <p class="font-extrabold text-sm text-slate-900 dark:text-white truncate">${esc(c.full_name)}</p>
                ${pinBadgeHtml(c.pin_status)}
                ${c.status !== 'active' ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/15 text-rose-600">Desactivado</span>' : ''}
              </div>
              <p class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">@${esc(c.username)} · ${c.client_count || 0} clientes · Hoy: <b class="text-emerald-600 dark:text-emerald-400">${money(c.collected_today)}</b></p>
            </div>
            <i data-lucide="chevron-right" class="w-4 h-4 text-slate-400 shrink-0"></i>
          </div>`
            )
            .join('')
        : '<p class="text-slate-400 text-center py-4">Aún no hay cobradores registrados.</p>';
    }

    const impSel = document.getElementById('adminImportCollectorSelect');
    if (impSel) {
      const activeCols = list.filter((c) => c.status === 'active');
      impSel.innerHTML =
        `<option value="">Sin asignar (empresa)</option>` +
        activeCols.map((c) => `<option value="${esc(c.id)}">${esc(c.full_name)} (@${esc(c.username)})</option>`).join('');
    }
    icons();
  } catch (err) {
    toast(err.message || 'Error cargando equipo', 'error');
  }
}

async function loadAdminAuditsList() {
  try {
    const res = await cfRequest('/api/admin/audits?limit=60');
    const items = res.audits || [];
    const el = document.getElementById('adminAuditsList');
    if (!el) return;
    el.innerHTML = items.length
      ? items
          .map(
            (a) => `
        <div class="bg-slate-50 dark:bg-slate-800/70 p-3 rounded-2xl border border-slate-200 dark:border-slate-700">
          <div class="flex items-center justify-between gap-2">
            <span class="font-extrabold text-slate-800 dark:text-slate-100">${esc(a.action)}</span>
            <span class="text-[10px] text-slate-400">${new Date(Number(a.created_at)).toLocaleString('es-PE')}</span>
          </div>
          <p class="text-[11px] text-slate-600 dark:text-slate-300 mt-0.5">${esc(a.detail || '')}</p>
          <p class="text-[10px] text-slate-400 mt-0.5">Por: @${esc(a.username || 'sistema')}</p>
        </div>`
          )
          .join('')
      : '<p class="text-slate-400 text-center py-4">Sin registros de auditoría.</p>';
  } catch (err) {
    toast(err.message || 'Error cargando auditoría', 'error');
  }
}

export async function openAdminCollectorDetail(collectorId) {
  const user = getStoredUser();
  if (!user || user.role !== 'admin') return;
  activeAdminDetailId = collectorId;
  activeAdminDetailFilter = 'todos';
  document.getElementById('modalAdminCollectorDetail')?.classList.remove('hidden');
  document.getElementById('colDetBody').innerHTML = '<p class="text-center text-slate-400 py-8">Cargando ficha del cobrador...</p>';

  try {
    const [detail, colsRes] = await Promise.all([
      cfRequest(`/api/admin/collectors/${encodeURIComponent(collectorId)}/detail`),
      cfRequest('/api/admin/collectors'),
    ]);
    activeAdminDetailData = { detail, allCollectors: (colsRes.collectors || []).filter((c) => c.status === 'active' && c.id !== collectorId) };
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

  document.getElementById('colDetName').textContent = c.full_name;
  document.getElementById('colDetMeta').textContent = `@${c.username} · ${c.status === 'active' ? 'Activo' : 'Desactivado'}`;

  const filteredClients = (detail.clients || []).filter((cl) => {
    if (activeAdminDetailFilter === 'todos') return true;
    return cl.loan_status === activeAdminDetailFilter;
  });

  const locAgo = loc ? formatMinutesAgo(Math.max(0, Math.round((Date.now() - Number(loc.updated_at)) / 60000)), loc.updated_at) : 'Sin señal GPS';

  const body = document.getElementById('colDetBody');
  body.innerHTML = `
    <div class="bg-emerald-500/10 border border-emerald-500/20 rounded-2xl p-3.5 space-y-2">
      <div class="flex items-center justify-between">
        <span class="font-bold text-slate-700 dark:text-slate-200">Resumen de Hoy (${t.payments_today || 0} pagos)</span>
        <span class="font-black text-emerald-600 dark:text-emerald-400">${t.effectiveness_pct || 0}% meta</span>
      </div>
      <div class="flex items-baseline justify-between">
        <span class="text-xl font-black text-slate-900 dark:text-white">${money(t.collected_today)}</span>
        <span class="text-[11px] text-slate-500">Meta ruta: <b>${money(t.daily_goal)}</b></span>
      </div>
      <div class="grid grid-cols-3 gap-2 text-center pt-1.5 border-t border-emerald-500/15">
        <div><p class="text-[10px] text-slate-500">Efectivo</p><p class="font-extrabold text-slate-900 dark:text-white">${money(t.cash_today)}</p></div>
        <div><p class="text-[10px] text-slate-500">Yape</p><p class="font-extrabold text-slate-900 dark:text-white">${money(t.yape_today)}</p></div>
        <div><p class="text-[10px] text-slate-500">Plin</p><p class="font-extrabold text-slate-900 dark:text-white">${money(t.plin_today)}</p></div>
      </div>
    </div>

    <div class="bg-slate-50 dark:bg-slate-800/60 p-3.5 rounded-2xl border border-slate-200 dark:border-slate-700 space-y-2.5">
      <div class="flex items-center justify-between gap-2">
        <span class="font-bold text-slate-800 dark:text-slate-100">Seguridad y GPS</span>
        ${pinBadgeHtml(c.pin_status)}
      </div>
      <div class="flex items-center justify-between gap-2 text-[11px]">
        <span class="text-slate-500 dark:text-slate-300">Último GPS: <b>${esc(locAgo)}</b></span>
        ${
          loc
            ? `<button type="button" id="btnFocusColOnMap" class="px-2.5 py-1 rounded-full bg-sky-500/15 text-sky-600 dark:text-sky-300 font-bold text-[10.5px]">Ver en Mapa</button>`
            : ''
        }
      </div>
      <div class="grid grid-cols-3 gap-1.5 pt-1">
        <button type="button" id="btnColResetPin" class="py-2 px-2 rounded-xl bg-amber-500/15 text-amber-700 dark:text-amber-300 font-bold text-[11px]">Resetear PIN</button>
        <button type="button" id="btnColChangePass" class="py-2 px-2 rounded-xl bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 font-bold text-[11px]">Cambiar clave</button>
        <button type="button" id="btnColToggleStatus" class="py-2 px-2 rounded-xl bg-rose-500/15 text-rose-700 dark:text-rose-300 font-bold text-[11px]">${c.status === 'active' ? 'Desactivar' : 'Reactivar'}</button>
      </div>
    </div>

    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
      <form id="colClosureForm" class="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-2xl border border-slate-200 dark:border-slate-700 space-y-2">
        <p class="font-bold text-slate-800 dark:text-slate-100">Cuadrar Caja de Hoy</p>
        <input id="colClosureDelivered" type="number" step="0.50" min="0" value="${Number(t.collected_today || 0).toFixed(2)}" required
          class="w-full px-3 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs font-bold dark:text-white" />
        <button type="submit" class="w-full bg-emerald-600 text-white font-bold py-1.5 rounded-xl text-[11px]">Registrar Cuadre</button>
      </form>

      <form id="colReassignForm" class="bg-slate-50 dark:bg-slate-800/60 p-3 rounded-2xl border border-slate-200 dark:border-slate-700 space-y-2">
        <p class="font-bold text-slate-800 dark:text-slate-100">Reasignar Toda su Ruta</p>
        <select id="colReassignTarget" class="w-full px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs dark:text-white">
          <option value="">Elegir cobrador destino...</option>
          ${allCollectors.map((x) => `<option value="${esc(x.id)}">${esc(x.full_name)}</option>`).join('')}
        </select>
        <button type="submit" class="w-full bg-indigo-600 text-white font-bold py-1.5 rounded-xl text-[11px]">Transferir Ruta</button>
      </form>
    </div>

    <div class="space-y-2">
      <div class="flex items-center justify-between gap-2">
        <p class="font-bold text-slate-800 dark:text-slate-100">Clientes Asignados (${(detail.clients || []).length})</p>
        <div class="flex gap-1">
          ${[
            ['todos', 'Todos'],
            ['al_dia', 'Al día'],
            ['mora', 'Mora'],
            ['pagado', 'Pagado'],
          ]
            .map(
              ([k, lbl]) =>
                `<button type="button" data-coldet-filter="${k}" class="px-2 py-0.5 rounded-full text-[10px] font-bold ${activeAdminDetailFilter === k ? 'bg-emerald-600 text-white' : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-300'}">${lbl}</button>`
            )
            .join('')}
        </div>
      </div>
      <div class="space-y-1.5 max-h-48 overflow-y-auto">
        ${
          filteredClients.length
            ? filteredClients
                .map(
                  (cl) => `
            <div onclick="document.getElementById('modalAdminCollectorDetail').classList.add('hidden'); document.getElementById('modalAdminHub').classList.add('hidden'); window.openClientDetail && window.openClientDetail('${esc(cl.id)}')"
              class="cursor-pointer bg-slate-50 dark:bg-slate-800/70 p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 flex items-center justify-between gap-2">
              <div class="min-w-0">
                <p class="font-bold text-slate-900 dark:text-white truncate">${esc(cl.first_name)} ${esc(cl.last_name)}</p>
                <p class="text-[10px] text-slate-500">Saldo: ${money(cl.remaining)} · ${cl.media_count || 0} fotos R2</p>
              </div>
              <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${cl.loan_status === 'mora' ? 'bg-rose-500/15 text-rose-600' : cl.loan_status === 'al_dia' ? 'bg-emerald-500/15 text-emerald-600' : 'bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300'}">${esc(cl.loan_status)}</span>
            </div>`
                )
                .join('')
            : '<p class="text-slate-400 text-center py-3">Sin clientes en este filtro.</p>'
        }
      </div>
    </div>
  `;

  body.querySelectorAll('[data-coldet-filter]').forEach((b) => {
    b.addEventListener('click', () => {
      activeAdminDetailFilter = b.dataset.coldetFilter;
      renderCollectorDetailBody();
    });
  });

  document.getElementById('btnFocusColOnMap')?.addEventListener('click', () => {
    document.getElementById('modalAdminCollectorDetail')?.classList.add('hidden');
    document.getElementById('modalAdminHub')?.classList.add('hidden');
    if (typeof window.switchTab === 'function') window.switchTab('mapa', true);
    setTimeout(() => refreshAdminCollectorPins(null, c.id), 450);
  });

  document.getElementById('btnColResetPin')?.addEventListener('click', () => {
    window.askConfirmAction?.(`¿Resetear el PIN de ${c.full_name}? Deberá crear un nuevo PIN de 4 dígitos.`, async () => {
      await cfRequest(`/api/admin/collectors/${encodeURIComponent(c.id)}/reset-pin`, { method: 'POST' });
      toast('PIN reseteado y registrado en auditoría.');
      await openAdminCollectorDetail(c.id);
      loadAdminCollectorsList();
    });
  });

  document.getElementById('btnColChangePass')?.addEventListener('click', async () => {
    const newPassword = window.prompt ? null : null;
    // Inline password input inside modal (zero native prompt!)
    const wrap = document.getElementById('colInlinePassWrap');
    if (wrap) return;
    const form = document.createElement('form');
    form.id = 'colInlinePassWrap';
    form.className = 'flex gap-1.5 pt-2';
    form.innerHTML = `
      <input type="password" minlength="6" required placeholder="Nueva contraseña (mín. 6)" class="flex-1 px-3 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-indigo-400 text-xs dark:text-white" />
      <button type="submit" class="px-3 py-1.5 rounded-xl bg-indigo-600 text-white font-bold text-xs">Guardar</button>
    `;
    document.getElementById('btnColChangePass').closest('div').after(form);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const pw = form.querySelector('input').value;
      try {
        await cfRequest(`/api/admin/collectors/${encodeURIComponent(c.id)}`, {
          method: 'PATCH',
          body: { newPassword: pw },
        });
        toast('Contraseña actualizada y sesiones previas revocadas.');
        form.remove();
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  document.getElementById('btnColToggleStatus')?.addEventListener('click', () => {
    const nextStatus = c.status === 'active' ? 'disabled' : 'active';
    window.askConfirmAction?.(
      nextStatus === 'disabled'
        ? `¿Desactivar a ${c.full_name}? Sus sesiones se cerrarán inmediatamente sin borrar historial.`
        : `¿Reactivar la cuenta de ${c.full_name}?`,
      async () => {
        await cfRequest(`/api/admin/collectors/${encodeURIComponent(c.id)}`, {
          method: 'PATCH',
          body: { status: nextStatus },
        });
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
      const res = await cfRequest('/api/admin/closures', {
        method: 'POST',
        body: { collectorId: c.id, deliveredAmount },
      });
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
      const res = await cfRequest('/api/admin/reassign', {
        method: 'POST',
        body: { fromCollectorId: c.id, toCollectorId },
      });
      toast(`Ruta transferida (${res.reassigned || 0} clientes).`);
      await openAdminCollectorDetail(c.id);
      if (hostHooks?.syncFromCloud) hostHooks.syncFromCloud(true);
    } catch (err) {
      toast(err.message, 'error');
    }
  });
}

/* ==================== SUPERADMIN DASHBOARD ==================== */

export async function openSuperadminDashboard() {
  const user = getStoredUser();
  if (!user || user.role !== 'superadmin') return;
  document.getElementById('supUserMeta').textContent = `@${user.username} · Superadmin Global`;
  document.getElementById('superadminOverlay')?.classList.remove('hidden');
  await refreshSuperadminData();
  icons();
}

async function refreshSuperadminData() {
  try {
    const [cmpRes, healthRes] = await Promise.all([
      cfRequest('/api/super/companies'),
      cfRequest('/api/super/health'),
    ]);
    const st = healthRes.stats || {};
    const hg = document.getElementById('supHealthGrid');
    if (hg) {
      hg.innerHTML = `
        <div class="glass-panel bg-white dark:bg-slate-900 p-3 rounded-2xl border border-slate-200 dark:border-slate-800">
          <p class="text-[10px] text-slate-500">Empresas</p><p class="text-lg font-black text-slate-900 dark:text-white">${st.total_companies || 0}</p>
        </div>
        <div class="glass-panel bg-white dark:bg-slate-900 p-3 rounded-2xl border border-slate-200 dark:border-slate-800">
          <p class="text-[10px] text-slate-500">Activas</p><p class="text-lg font-black text-emerald-600">${st.active_companies || 0}</p>
        </div>
        <div class="glass-panel bg-white dark:bg-slate-900 p-3 rounded-2xl border border-slate-200 dark:border-slate-800">
          <p class="text-[10px] text-slate-500">Suspendidas</p><p class="text-lg font-black text-rose-600">${st.suspended_companies || 0}</p>
        </div>
        <div class="glass-panel bg-white dark:bg-slate-900 p-3 rounded-2xl border border-slate-200 dark:border-slate-800">
          <p class="text-[10px] text-slate-500">Usuarios</p><p class="text-lg font-black text-indigo-600">${st.total_users || 0}</p>
        </div>
      `;
    }
    const listEl = document.getElementById('supCompaniesList');
    if (listEl) {
      const companies = cmpRes.companies || [];
      listEl.innerHTML = companies
        .map(
          (cmp) => `
        <div class="glass-panel bg-white dark:bg-slate-900 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-3">
          <div class="min-w-0">
            <div class="flex items-center gap-2">
              <p class="font-extrabold text-sm text-slate-900 dark:text-white truncate">${esc(cmp.name)}</p>
              <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${cmp.status === 'active' ? 'bg-emerald-500/15 text-emerald-600' : 'bg-rose-500/15 text-rose-600'}">${esc(cmp.status)}</span>
            </div>
            <p class="text-[11px] text-slate-500 mt-0.5">Cobradores: ${cmp.collectors_count || 0}/${cmp.max_collectors} · R2: ${((cmp.storage_bytes || 0) / (1024 * 1024)).toFixed(1)}/${cmp.storage_limit_mb} MB</p>
          </div>
          <button type="button" data-sup-toggle="${esc(cmp.id)}" data-sup-next="${cmp.status === 'active' ? 'suspended' : 'active'}"
            class="px-3 py-1.5 rounded-full text-xs font-bold shrink-0 ${cmp.status === 'active' ? 'bg-rose-500/15 text-rose-600' : 'bg-emerald-500/15 text-emerald-600'}">
            ${cmp.status === 'active' ? 'Suspender' : 'Reactivar'}
          </button>
        </div>`
        )
        .join('');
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
  } catch (err) {
    toast(err.message || 'Error cargando panel superadmin', 'error');
  }
}

/* ==================== BIND ALL OVERLAY EVENTS ==================== */

function bindOverlayEvents() {
  // Login form
  document.getElementById('cfLoginForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('cfLoginSubmitBtn');
    const errEl = document.getElementById('cfLoginError');
    errEl.classList.add('hidden');
    btn.disabled = true;
    btn.textContent = 'Ingresando...';
    try {
      const username = document.getElementById('cfLoginUser').value.trim();
      const password = document.getElementById('cfLoginPass').value;
      const res = await cfRequest('/api/auth/login', { method: 'POST', body: { username, password } });
      setSession(res.token, res.user);
      setAppLockedFlag(false);
      hideAuthOverlay();
      document.getElementById('cfLoginPass').value = '';
      if (hostHooks?.onAuthenticated) await hostHooks.onAuthenticated(res.user);
    } catch (err) {
      errEl.textContent = err.message || 'Credenciales incorrectas.';
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Iniciar Sesión';
    }
  });

  document.getElementById('btnToggleBootstrapForm')?.addEventListener('click', () => {
    document.getElementById('cfBootstrapForm')?.classList.toggle('hidden');
  });

  document.getElementById('cfBootstrapForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('cfBootSubmitBtn');
    btn.disabled = true;
    try {
      await cfRequest('/api/auth/bootstrap', {
        method: 'POST',
        body: {
          secret: document.getElementById('cfBootSecret').value,
          fullName: document.getElementById('cfBootName').value.trim(),
          username: document.getElementById('cfBootUser').value.trim(),
          password: document.getElementById('cfBootPass').value,
        },
      });
      toast('Superadmin creado. Ahora inicia sesión.');
      document.getElementById('cfBootstrapForm')?.classList.add('hidden');
      document.getElementById('cfLoginUser').value = document.getElementById('cfBootUser').value.trim();
    } catch (err) {
      toast(err.message || 'Error en bootstrap', 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // PIN keypad
  document.querySelectorAll('[data-pin-digit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (pinSubmitting || pinBuffer.length >= 4) return;
      if (navigator.vibrate) navigator.vibrate(8);
      pinBuffer += btn.dataset.pinDigit;
      renderPinDots();
      if (pinBuffer.length === 4) submitPinBuffer();
    });
  });

  document.getElementById('btnPinBackspace')?.addEventListener('click', () => {
    if (pinSubmitting || !pinBuffer.length) return;
    pinBuffer = pinBuffer.slice(0, -1);
    renderPinDots();
  });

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

  document.getElementById('btnPinSwitchPassword')?.addEventListener('click', () => {
    confirmLogoutFlow();
  });

  // Settings security controls
  document.getElementById('btnOpenAdminHubFromSettings')?.addEventListener('click', () => {
    if (typeof window.closeActivityView === 'function') window.closeActivityView();
    openAdminHub('resumen');
  });
  document.getElementById('btnConfigPin')?.addEventListener('click', () => openPinSetupModal('set'));
  document.getElementById('btnDisablePin')?.addEventListener('click', () => openPinSetupModal('disable'));
  document.getElementById('btnLockAppNow')?.addEventListener('click', () => lockAppNow(false));
  document.getElementById('btnLogoutNow')?.addEventListener('click', () => confirmLogoutFlow());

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

  // PIN setup form
  document.getElementById('cfPinSetupForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const modal = document.getElementById('modalPinSetup');
    const mode = modal.dataset.mode || 'set';
    const errEl = document.getElementById('cfPinSetupError');
    errEl.classList.add('hidden');
    const currentSecret = document.getElementById('cfPinCurrentInput').value.trim();
    const newPin = document.getElementById('cfPinNewInput').value.trim();
    const confPin = document.getElementById('cfPinConfirmInput').value.trim();

    try {
      if (mode === 'disable') {
        const body = /^\d{4}$/.test(currentSecret) ? { currentPin: currentSecret } : { password: currentSecret };
        await cfRequest('/api/auth/pin/disable', { method: 'POST', body });
        const me = await cfRequest('/api/auth/me');
        setSession(getToken(), me.user);
        modal.classList.add('hidden');
        refreshSecuritySettingsUI();
        toast('PIN desactivado.');
        return;
      }
      if (!/^\d{4}$/.test(newPin)) {
        errEl.textContent = 'El PIN debe tener exactamente 4 dígitos numéricos.';
        errEl.classList.remove('hidden');
        return;
      }
      if (newPin !== confPin) {
        errEl.textContent = 'Los PIN ingresados no coinciden.';
        errEl.classList.remove('hidden');
        return;
      }
      const body = { pin: newPin };
      if (getStoredUser()?.hasPin) {
        if (/^\d{4}$/.test(currentSecret)) body.currentPin = currentSecret;
        else body.password = currentSecret;
      }
      await cfRequest('/api/auth/pin/set', { method: 'POST', body });
      const me = await cfRequest('/api/auth/me');
      setSession(getToken(), me.user);
      modal.classList.add('hidden');
      refreshSecuritySettingsUI();
      resetInactivityTimer();
      toast('PIN de 4 dígitos guardado.');
    } catch (err) {
      errEl.textContent = err.message || 'Error guardando PIN.';
      errEl.classList.remove('hidden');
    }
  });

  // Admin Hub tabs & forms
  document.querySelectorAll('.admin-hub-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchAdminHubTab(btn.dataset.adminTab));
  });

  document.getElementById('btnAdminExportCsv')?.addEventListener('click', async () => {
    try {
      const csv = await cfRequest('/api/admin/export/payments.csv');
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `pagos_prestafacil_${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      toast('CSV descargado.');
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('adminExpenseForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await cfRequest('/api/admin/expenses', {
        method: 'POST',
        body: {
          category: document.getElementById('adminExpCat').value.trim(),
          amount: Number(document.getElementById('adminExpAmt').value || 0),
        },
      });
      e.target.reset();
      toast('Gasto registrado.');
      loadAdminOverviewData();
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('adminNewCollectorForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btnCreateCollectorSubmit');
    btn.disabled = true;
    try {
      await cfRequest('/api/admin/collectors', {
        method: 'POST',
        body: {
          fullName: document.getElementById('newColFullName').value.trim(),
          username: document.getElementById('newColUsername').value.trim(),
          password: document.getElementById('newColPassword').value,
        },
      });
      e.target.reset();
      toast('Cobrador creado correctamente.');
      loadAdminCollectorsList();
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // Admin JSON Backup Importer (Step 1 dry-run + Step 2 idempotent commit)
  document.getElementById('adminImportFileInput')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    document.getElementById('adminImportFileName').textContent = file.name;
    const reader = new FileReader();
    reader.onload = async (ev) => {
      try {
        pendingImportJson = JSON.parse(ev.target.result);
        const res = await cfRequest('/api/admin/import/preview', {
          method: 'POST',
          body: { backup: pendingImportJson },
        });
        const s = res.summary || {};
        const box = document.getElementById('adminImportPreviewBox');
        box.innerHTML = `
          <p class="font-extrabold text-emerald-700 dark:text-emerald-400">Vista previa (Lote ${esc(res.batchHash)})</p>
          <div class="grid grid-cols-3 gap-2 text-center pt-1">
            <div class="bg-slate-50 dark:bg-slate-800 p-2 rounded-xl"><p class="text-[10px] text-slate-400">Clientes</p><p class="font-black text-slate-900 dark:text-white">+${s.clientsToCreate || 0} <span class="text-[10px] font-normal text-slate-400">(${s.clientsExisting || 0} exist.)</span></p></div>
            <div class="bg-slate-50 dark:bg-slate-800 p-2 rounded-xl"><p class="text-[10px] text-slate-400">Préstamos</p><p class="font-black text-slate-900 dark:text-white">+${s.loansToCreate || 0}</p></div>
            <div class="bg-slate-50 dark:bg-slate-800 p-2 rounded-xl"><p class="text-[10px] text-slate-400">Pagos</p><p class="font-black text-slate-900 dark:text-white">+${s.paymentsToCreate || 0}</p></div>
          </div>
          ${s.skippedMediaCount > 0 ? `<p class="text-[11px] text-amber-600 dark:text-amber-400 font-semibold">⚠️ ${s.skippedMediaCount} foto(s)/video base64 detectados: se omitirán de D1 y los clientes quedarán marcados para subir evidencias a R2.</p>` : ''}
        `;
        box.classList.remove('hidden');
        document.getElementById('btnAdminImportCommit')?.classList.remove('hidden');
      } catch (err) {
        pendingImportJson = null;
        toast(err.message || 'Archivo JSON inválido.', 'error');
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  });

  document.getElementById('btnAdminImportCommit')?.addEventListener('click', async () => {
    if (!pendingImportJson) return;
    const btn = document.getElementById('btnAdminImportCommit');
    btn.disabled = true;
    btn.textContent = 'Importando...';
    try {
      const collectorId = document.getElementById('adminImportCollectorSelect')?.value || '';
      const res = await cfRequest('/api/admin/import/commit', {
        method: 'POST',
        body: { backup: pendingImportJson, collectorId: collectorId || null },
      });
      const s = res.summary || {};
      toast(`Importación completada: +${s.clientsCreated} clientes, +${s.loansCreated} préstamos, +${s.paymentsCreated} pagos.`);
      pendingImportJson = null;
      document.getElementById('adminImportPreviewBox')?.classList.add('hidden');
      btn.classList.add('hidden');
      if (hostHooks?.syncFromCloud) await hostHooks.syncFromCloud(true);
    } catch (err) {
      toast(err.message || 'Error durante la importación.', 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Confirmar e Importar en D1 (Idempotente)';
    }
  });

  // Superadmin events
  document.getElementById('btnSupPin')?.addEventListener('click', () => openPinSetupModal('set'));
  document.getElementById('btnSupLogout')?.addEventListener('click', () => confirmLogoutFlow());
  document.getElementById('supNewCompanyForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('btnSupCreateCompany');
    btn.disabled = true;
    try {
      await cfRequest('/api/super/companies', {
        method: 'POST',
        body: {
          name: document.getElementById('supCmpName').value.trim(),
          adminFullName: document.getElementById('supAdmName').value.trim(),
          adminUsername: document.getElementById('supAdmUser').value.trim(),
          adminPassword: document.getElementById('supAdmPass').value,
          maxCollectors: Number(document.getElementById('supMaxCol').value || 10),
          storageLimitMb: Number(document.getElementById('supMaxMb').value || 500),
        },
      });
      e.target.reset();
      toast('Empresa y administrador creados.');
      refreshSuperadminData();
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // Expose global helpers for inline onclick buttons
  window.openAdminHub = openAdminHub;
  window.openAdminCollectorDetail = openAdminCollectorDetail;
  window.refreshAdminCollectorPins = refreshAdminCollectorPins;
  window.confirmLogoutFlow = confirmLogoutFlow;
  window.lockAppNow = lockAppNow;
}
