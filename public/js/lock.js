/**
 * Apple-Style 4-Digit PIN Lock, Inactivity Auto-Lock & Optional WebAuthn Biometry
 * - Server Worker (/api/auth/pin/verify & /api/auth/me) remains the single source of truth
 * - Revoked sessions immediately wipe device state and force full login
 */

import { apiFetch } from './api.js';
import { haptic, toast } from './utils.js';

const INACTIVITY_KEY = 'pf_inactivity_min';
const BIOMETRY_PREFIX = 'pf_bio_cred_';
const LOCK_FLAG = 'pf_lock_active';

let activeUser = null;
let enteredPin = '';
let isLocked = false;
let isVerifying = false;
let inactivityTimer = null;
let onForceLogoutCb = null;

function b64ToBuf(b64) {
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return arr;
}

function bufToB64(buf) {
  const bytes = new Uint8Array(buf);
  let str = '';
  for (let i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
  return btoa(str);
}

export function getInactivityMinutes() {
  const raw = localStorage.getItem(INACTIVITY_KEY);
  if (raw === null) return 3; // Default 3 min when PIN is configured
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 3;
}

export function setInactivityMinutes(minutes) {
  const n = Math.max(0, parseInt(minutes, 10) || 0);
  localStorage.setItem(INACTIVITY_KEY, String(n));
  resetInactivityTimer();
}

export async function isBiometrySupported() {
  try {
    if (!window.PublicKeyCredential || typeof window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable !== 'function') {
      return false;
    }
    return await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
  } catch {
    return false;
  }
}

export function isBiometryEnabledForUser(userId) {
  return Boolean(userId && localStorage.getItem(`${BIOMETRY_PREFIX}${userId}`));
}

export async function enableBiometryForUser(user) {
  const supported = await isBiometrySupported();
  if (!supported) {
    throw new Error('Tu dispositivo o navegador no soporta Face ID / Huella (WebAuthn).');
  }
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const userIdBytes = new TextEncoder().encode(String(user.id));
  const cred = await navigator.credentials.create({
    publicKey: {
      challenge,
      rp: { name: 'Prestafácil SaaS', id: window.location.hostname },
      user: {
        id: userIdBytes,
        name: user.username,
        displayName: user.fullName || user.username,
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },
        { type: 'public-key', alg: -257 },
      ],
      authenticatorSelection: {
        authenticatorAttachment: 'platform',
        userVerification: 'required',
      },
      timeout: 45000,
    },
  });
  if (!cred?.rawId) throw new Error('No se completó el registro biométrico.');
  localStorage.setItem(`${BIOMETRY_PREFIX}${user.id}`, bufToB64(cred.rawId));
  return true;
}

export function disableBiometryForUser(userId) {
  if (userId) localStorage.removeItem(`${BIOMETRY_PREFIX}${userId}`);
}

export function syncLockUser(user, onForceLogout) {
  activeUser = user;
  if (typeof onForceLogout === 'function') onForceLogoutCb = onForceLogout;
  resetInactivityTimer();

  // If device was left locked before reload and user still has PIN/biometry, keep locked
  if (user && localStorage.getItem(LOCK_FLAG) === '1' && (user.hasPin || isBiometryEnabledForUser(user.id))) {
    showLockScreen();
  }
}

export function clearLockState() {
  isLocked = false;
  enteredPin = '';
  activeUser = null;
  if (inactivityTimer) {
    clearTimeout(inactivityTimer);
    inactivityTimer = null;
  }
  localStorage.removeItem(LOCK_FLAG);
  document.getElementById('lockScreen')?.classList.add('hidden');
}

export function resetInactivityTimer() {
  if (inactivityTimer) {
    clearTimeout(inactivityTimer);
    inactivityTimer = null;
  }
  if (!activeUser || isLocked) return;
  const mins = getInactivityMinutes();
  if (mins <= 0) return;
  if (!activeUser.hasPin && !isBiometryEnabledForUser(activeUser.id)) return;

  inactivityTimer = setTimeout(() => {
    if (activeUser && !isLocked) showLockScreen();
  }, mins * 60 * 1000);
}

export function showLockScreen() {
  if (!activeUser) return;
  if (!activeUser.hasPin && !isBiometryEnabledForUser(activeUser.id)) {
    toast('Configura un PIN de 4 dígitos o Biometría primero.', 'warn');
    return;
  }
  isLocked = true;
  enteredPin = '';
  localStorage.setItem(LOCK_FLAG, '1');
  if (inactivityTimer) clearTimeout(inactivityTimer);

  const screen = document.getElementById('lockScreen');
  if (!screen) return;

  const initials = (activeUser.fullName || activeUser.username || 'U')
    .split(/\s+/)
    .slice(0, 2)
    .map((s) => s[0])
    .join('')
    .toUpperCase();

  document.getElementById('lockAvatar').textContent = initials;
  document.getElementById('lockUserName').textContent = activeUser.fullName || activeUser.username;
  document.getElementById('lockCompanyName').textContent = activeUser.companyName || 'Prestafácil SaaS';
  document.getElementById('lockStatusMsg').textContent = activeUser.pinLocked
    ? 'PIN bloqueado temporalmente. Usa tu contraseña.'
    : 'Ingresa tu PIN de 4 dígitos';
  document.getElementById('lockStatusMsg').className = `xs ${activeUser.pinLocked ? 'text-danger' : 'muted'}`;

  const bioBtn = document.getElementById('lockBioBtn');
  const hasBio = isBiometryEnabledForUser(activeUser.id);
  bioBtn?.classList.toggle('invisible', !hasBio);

  updateDots();
  screen.classList.remove('hidden');

  if (hasBio && !activeUser.pinLocked) {
    setTimeout(() => attemptBiometryUnlock(true), 220);
  }
}

function hideLockScreen() {
  isLocked = false;
  enteredPin = '';
  localStorage.removeItem(LOCK_FLAG);
  document.getElementById('lockScreen')?.classList.add('hidden');
  resetInactivityTimer();
}

function updateDots(isError = false) {
  const dotsWrap = document.getElementById('lockPinDots');
  if (!dotsWrap) return;
  dotsWrap.querySelectorAll('.pin-dot').forEach((dot, idx) => {
    dot.classList.toggle('filled', idx < enteredPin.length);
    dot.classList.toggle('error', isError);
  });
  if (isError) {
    dotsWrap.classList.remove('shake');
    void dotsWrap.offsetWidth;
    dotsWrap.classList.add('shake');
  }
}

async function verifyEnteredPin() {
  if (isVerifying || enteredPin.length !== 4) return;
  isVerifying = true;
  const pinToCheck = enteredPin;
  const msgEl = document.getElementById('lockStatusMsg');
  msgEl.textContent = 'Verificando...';
  msgEl.className = 'xs muted';

  try {
    await apiFetch('/api/auth/pin/verify', {
      method: 'POST',
      body: JSON.stringify({ pin: pinToCheck }),
    });
    haptic([12, 30, 14]);
    hideLockScreen();
  } catch (err) {
    enteredPin = '';
    updateDots(true);
    haptic([35, 35, 35]);

    // If session itself was revoked by Admin/Superadmin (401 with no attemptsRemaining), kick out cleanly!
    if (err.status === 401 && err.data?.attemptsRemaining === undefined) {
      toast('Sesión revocada. Inicia sesión con usuario y contraseña.', 'err');
      clearLockState();
      onForceLogoutCb?.();
      return;
    }

    if (err.status === 423 && activeUser) {
      activeUser.pinLocked = true;
    }
    msgEl.textContent = err.message || 'PIN incorrecto';
    msgEl.className = 'xs text-danger';
  } finally {
    isVerifying = false;
  }
}

async function attemptBiometryUnlock(silent = false) {
  if (!activeUser || !isBiometryEnabledForUser(activeUser.id)) return;
  const credB64 = localStorage.getItem(`${BIOMETRY_PREFIX}${activeUser.id}`);
  if (!credB64) return;

  try {
    const assertion = await navigator.credentials.get({
      publicKey: {
        challenge: crypto.getRandomValues(new Uint8Array(32)),
        allowCredentials: [{ type: 'public-key', id: b64ToBuf(credB64) }],
        userVerification: 'required',
        timeout: 30000,
      },
    });
    if (!assertion) throw new Error('Cancelado');

    // Always confirm session is STILL active on Cloudflare Worker (revocation guarantee!)
    await apiFetch('/api/auth/me');
    haptic([12, 30, 14]);
    hideLockScreen();
  } catch (err) {
    if (err?.status === 401 || err?.status === 403) {
      toast('Tu sesión fue revocada. Inicia sesión nuevamente.', 'err');
      clearLockState();
      onForceLogoutCb?.();
      return;
    }
    if (!silent) {
      toast('Biometría no completada. Usa tu PIN de 4 dígitos.', 'warn');
    }
  }
}

export function initLockHandlers() {
  // Track user interaction to reset inactivity lock countdown
  ['pointerdown', 'keydown', 'touchstart'].forEach((ev) => {
    window.addEventListener(ev, () => resetInactivityTimer(), { passive: true });
  });

  // Keypad clicks
  document.getElementById('lockKeypad')?.addEventListener('click', (e) => {
    const numBtn = e.target.closest('[data-pin-digit]');
    if (numBtn && !isVerifying && enteredPin.length < 4) {
      haptic(8);
      enteredPin += numBtn.dataset.pinDigit;
      updateDots(false);
      if (enteredPin.length === 4) {
        verifyEnteredPin();
      }
      return;
    }
    if (e.target.closest('#lockDelBtn') && !isVerifying && enteredPin.length > 0) {
      haptic(6);
      enteredPin = enteredPin.slice(0, -1);
      updateDots(false);
      return;
    }
    if (e.target.closest('#lockBioBtn')) {
      attemptBiometryUnlock(false);
    }
  });

  // Keyboard support for PIN entry on desktop/tablet
  document.addEventListener('keydown', (e) => {
    if (!isLocked || isVerifying) return;
    if (/^\d$/.test(e.key) && enteredPin.length < 4) {
      enteredPin += e.key;
      updateDots(false);
      if (enteredPin.length === 4) verifyEnteredPin();
    } else if (e.key === 'Backspace' && enteredPin.length > 0) {
      enteredPin = enteredPin.slice(0, -1);
      updateDots(false);
    }
  });

  // Switch account / full password fallback
  document.getElementById('lockUsePasswordBtn')?.addEventListener('click', () => {
    clearLockState();
    onForceLogoutCb?.();
  });
}
