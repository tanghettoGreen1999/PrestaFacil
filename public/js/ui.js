/**
 * Apple-Style Fluid Mobile UI Engine:
 * - visualViewport keyboard adaptation (--vvh, --kb-offset)
 * - 1:1 Interruptible Bottom Sheets with momentum projection & rubber-banding
 * - Stacked sheet presentation depth (.sheet-stacked-parent)
 * - 1:1 Thumb-draggable Bottom Dock sliding lens with ResizeObserver
 * - Reusable Segmented Control sliding lens
 * - Inline button loading spinner, skeleton loaders & retryable error banners
 * - Custom Confirm & Prompt sheets (zero browser dialogs)
 * - Private R2 Lightbox & OLED Theme controller
 */

import { escapeHTML, haptic, generatePassword } from './utils.js';
import { loadProtectedMediaUrl } from './api.js';

const dockObservers = new WeakMap();
const segObservers = new WeakMap();
const sheetCloseTimers = new Map();
const openSheetStack = [];

/* ---------- APPLE PHYSICS HELPERS (WWDC Designing Fluid Interfaces) ---------- */
export function projectMomentum(velocityPxPerSec, decelerationRate = 0.998) {
  return ((velocityPxPerSec / 1000) * decelerationRate) / (1 - decelerationRate);
}

export function rubberband(overshoot, dimension, constant = 0.55) {
  const dim = Math.max(1, dimension);
  return (overshoot * dim * constant) / (dim + constant * Math.abs(overshoot));
}

function prefersReducedMotion() {
  return Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

function getLiveTranslateY(el) {
  const style = window.getComputedStyle(el);
  const transform = style.transform;
  if (!transform || transform === 'none') return 0;
  try {
    const mat = new DOMMatrixReadOnly(transform);
    return mat.m42 || 0;
  } catch {
    return 0;
  }
}

/* ---------- VISUAL VIEWPORT (MOBILE KEYBOARD) ---------- */
export function initVisualViewport() {
  const vv = window.visualViewport;
  const update = () => {
    const height = vv ? vv.height : window.innerHeight;
    const offsetTop = vv ? vv.offsetTop : 0;
    const kb = Math.max(0, Math.round(window.innerHeight - height - offsetTop));
    document.documentElement.style.setProperty('--vvh', `${Math.round(height)}px`);
    document.documentElement.style.setProperty('--kb-offset', `${kb}px`);
  };
  update();
  if (vv) {
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
  }
  window.addEventListener('resize', update);

  // Keep focused input cleanly above virtual keyboard inside sheets
  document.addEventListener('focusin', (e) => {
    if (e.target.matches('input, textarea, select') && e.target.closest('.sheet-panel')) {
      setTimeout(() => {
        try {
          e.target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } catch {}
      }, 120);
    }
  });
}

/* ---------- THEME CONTROLLER (LIGHT #F4F6F9 / OLED #000000) ---------- */
export function applyTheme(dark) {
  document.documentElement.classList.toggle('dark', Boolean(dark));
  localStorage.setItem('pf_theme', dark ? 'dark' : 'light');
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', dark ? '#000000' : '#F4F6F9');
  window.dispatchEvent(new CustomEvent('pf:theme-changed', { detail: { dark: Boolean(dark) } }));
}

export function isDarkTheme() {
  return document.documentElement.classList.contains('dark');
}

export function initTheme() {
  const saved = localStorage.getItem('pf_theme');
  if (saved) {
    applyTheme(saved === 'dark');
  } else {
    const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
    applyTheme(Boolean(prefersDark));
  }
}

/* ---------- SLIDING LENS BOTTOM DOCK + 1:1 THUMB SWIPE ---------- */
export function updateDockLens(dockEl) {
  if (!dockEl) return;
  const lens = dockEl.querySelector('.dock-lens');
  const activeBtn = dockEl.querySelector('.dock-btn.active');
  if (!lens || !activeBtn) return;

  const left = activeBtn.offsetLeft;
  const width = activeBtn.offsetWidth;
  if (width > 0) {
    lens.style.width = `${width}px`;
    lens.style.transform = `translate3d(${left}px, 0, 0)`;
    lens.style.opacity = '1';
  }
}

export function observeDock(dockEl, onSelectTab) {
  if (!dockEl) return;
  if (!dockObservers.has(dockEl)) {
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => updateDockLens(dockEl));
      ro.observe(dockEl);
      dockObservers.set(dockEl, ro);
    }
    if (typeof onSelectTab === 'function') {
      bindDockSwipe(dockEl, onSelectTab);
    }
  }
  requestAnimationFrame(() => updateDockLens(dockEl));
}

function bindDockSwipe(dockEl, onSelectTab) {
  const lens = dockEl.querySelector('.dock-lens');
  if (!lens) return;

  let pointerId = null;
  let startX = 0;
  let dragging = false;
  let lastHoveredIdx = -1;
  let samples = [];

  const getButtons = () => [...dockEl.querySelectorAll('.dock-btn')];

  dockEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    const btns = getButtons();
    if (!btns.length) return;
    pointerId = e.pointerId;
    startX = e.clientX;
    dragging = false;
    lastHoveredIdx = btns.findIndex((b) => b.classList.contains('active'));
    samples = [{ x: e.clientX, t: performance.now() }];
  });

  dockEl.addEventListener('pointermove', (e) => {
    if (pointerId !== e.pointerId) return;
    const dx = e.clientX - startX;
    if (!dragging && Math.abs(dx) < 8) return;

    const btns = getButtons();
    if (!btns.length) return;

    if (!dragging) {
      dragging = true;
      try {
        dockEl.setPointerCapture(pointerId);
      } catch {}
      lens.classList.add('is-dragging');
    }

    const now = performance.now();
    samples.push({ x: e.clientX, t: now });
    while (samples.length > 1 && now - samples[0].t > 90) samples.shift();

    const dockRect = dockEl.getBoundingClientRect();
    const btnWidth = btns[0].offsetWidth;
    const minLeft = btns[0].offsetLeft;
    const maxLeft = btns[btns.length - 1].offsetLeft;

    let desiredLeft = e.clientX - dockRect.left - btnWidth / 2;
    if (desiredLeft < minLeft) {
      desiredLeft = minLeft + rubberband(desiredLeft - minLeft, btnWidth, 0.45);
    } else if (desiredLeft > maxLeft) {
      desiredLeft = maxLeft + rubberband(desiredLeft - maxLeft, btnWidth, 0.45);
    }

    lens.style.width = `${btnWidth}px`;
    lens.style.transform = `translate3d(${desiredLeft}px, 0, 0)`;

    const center = desiredLeft + btnWidth / 2;
    const hoverIdx = Math.max(0, Math.min(btns.length - 1, Math.floor((center - minLeft) / Math.max(1, btnWidth))));
    if (hoverIdx !== lastHoveredIdx) {
      lastHoveredIdx = hoverIdx;
      haptic(8);
      btns.forEach((b, i) => b.classList.toggle('active', i === hoverIdx));
    }
  });

  const finishSwipe = (e) => {
    if (pointerId !== e.pointerId) return;
    const wasDragging = dragging;
    pointerId = null;
    dragging = false;
    lens.classList.remove('is-dragging');

    if (!wasDragging) return;
    const btns = getButtons();
    if (!btns.length) return;

    let vx = 0;
    if (samples.length >= 2) {
      const first = samples[0];
      const last = samples[samples.length - 1];
      const dt = (last.t - first.t) / 1000;
      if (dt > 0.005) vx = (last.x - first.x) / dt;
    }

    const dockRect = dockEl.getBoundingClientRect();
    const btnWidth = btns[0].offsetWidth;
    const minLeft = btns[0].offsetLeft;
    const currentCenter = e.clientX - dockRect.left;
    const projectedCenter = currentCenter + projectMomentum(vx, 0.99);
    const targetIdx = Math.max(
      0,
      Math.min(btns.length - 1, Math.floor((projectedCenter - minLeft) / Math.max(1, btnWidth)))
    );

    const targetBtn = btns[targetIdx];
    if (targetBtn?.dataset?.tab) {
      onSelectTab(targetBtn.dataset.tab);
    } else {
      updateDockLens(dockEl);
    }
  };

  dockEl.addEventListener('pointerup', finishSwipe);
  dockEl.addEventListener('pointercancel', finishSwipe);
}

/* ---------- REUSABLE iOS SEGMENTED CONTROL WITH SLIDING LENS ---------- */
export function updateSegmentedLens(wrapEl) {
  if (!wrapEl) return;
  const lens = wrapEl.querySelector('.seg-lens');
  const activeBtn = wrapEl.querySelector('.seg-btn.active');
  if (!lens || !activeBtn) return;
  if (activeBtn.offsetWidth > 0) {
    lens.style.width = `${activeBtn.offsetWidth}px`;
    lens.style.transform = `translate3d(${activeBtn.offsetLeft}px, 0, 0)`;
  }
}

export function initSegmentedControl(wrapEl, onChange) {
  if (!wrapEl) return;
  if (!segObservers.has(wrapEl) && typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => updateSegmentedLens(wrapEl));
    ro.observe(wrapEl);
    segObservers.set(wrapEl, ro);
  }
  wrapEl.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn || !wrapEl.contains(btn)) return;
    wrapEl.querySelectorAll('.seg-btn').forEach((b) => {
      const isAct = b === btn;
      b.classList.toggle('active', isAct);
      b.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
    updateSegmentedLens(wrapEl);
    haptic(8);
    onChange?.(btn.dataset.seg);
  });
  requestAnimationFrame(() => updateSegmentedLens(wrapEl));
}

/* ---------- INTERRUPTIBLE BOTTOM SHEETS WITH STACKED DEPTH ---------- */
function syncStackedSheets() {
  openSheetStack.forEach((id, idx) => {
    const el = document.getElementById(id);
    if (!el) return;
    const isUnderneath = idx < openSheetStack.length - 1;
    el.classList.toggle('sheet-stacked-parent', isUnderneath);
  });
}

export function openSheet(id) {
  const el = document.getElementById(id);
  if (!el) return;
  const panel = el.querySelector('.sheet-panel');

  // Cancel any in-flight close timer (interruptibility)
  if (sheetCloseTimers.has(id)) {
    clearTimeout(sheetCloseTimers.get(id));
    sheetCloseTimers.delete(id);
  }

  if (panel) {
    panel.classList.remove('is-dragging');
    panel.style.transform = '';
    el.style.backgroundColor = '';
  }

  el.classList.remove('hidden');
  void el.offsetHeight;
  el.classList.add('open');
  document.body.style.overflow = 'hidden';

  const existingIdx = openSheetStack.indexOf(id);
  if (existingIdx !== -1) openSheetStack.splice(existingIdx, 1);
  openSheetStack.push(id);
  syncStackedSheets();

  // Refresh any segmented controls inside the newly opened sheet
  el.querySelectorAll('.seg-control').forEach((seg) => requestAnimationFrame(() => updateSegmentedLens(seg)));
  haptic(8);
}

export function closeSheet(id) {
  const el = document.getElementById(id);
  if (!el) return;
  const panel = el.querySelector('.sheet-panel');

  el.classList.remove('open');
  el.classList.remove('sheet-stacked-parent');
  if (panel) {
    panel.classList.remove('is-dragging');
    panel.style.transform = '';
  }
  el.style.backgroundColor = '';

  const idx = openSheetStack.indexOf(id);
  if (idx !== -1) openSheetStack.splice(idx, 1);
  syncStackedSheets();

  if (id === 'sheetLightbox') {
    const vid = document.getElementById('lbVid');
    if (vid) {
      vid.pause();
      vid.removeAttribute('src');
      vid.load();
    }
  }

  const timer = setTimeout(() => {
    sheetCloseTimers.delete(id);
    if (!el.classList.contains('open')) {
      el.classList.add('hidden');
    }
    if (openSheetStack.length === 0) {
      document.body.style.overflow = '';
    }
  }, prefersReducedMotion() ? 180 : 280);
  sheetCloseTimers.set(id, timer);
}

export function closeAllSheets() {
  [...openSheetStack].reverse().forEach((id) => closeSheet(id));
}

function initBottomSheetGestures() {
  document.querySelectorAll('.sheet-backdrop').forEach((backdrop) => {
    const panel = backdrop.querySelector('.sheet-panel');
    if (!panel) return;

    let pointerId = null;
    let startY = 0;
    let startTransformY = 0;
    let currentY = 0;
    let dragging = false;
    let samples = [];

    const canStartDrag = (target) => {
      if (target.closest('.sheet-drag-zone, .sheet-handle, .sheet-head')) {
        return !target.closest('button, a, input, select, textarea');
      }
      if (panel.scrollTop <= 0 && !target.closest('input, textarea, select, button, a')) {
        return true;
      }
      return false;
    };

    panel.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (!canStartDrag(e.target)) return;
      if (prefersReducedMotion()) return;

      // Interrupt any closing timer if user catches the sheet mid-flight
      if (sheetCloseTimers.has(backdrop.id)) {
        clearTimeout(sheetCloseTimers.get(backdrop.id));
        sheetCloseTimers.delete(backdrop.id);
        backdrop.classList.add('open');
      }

      pointerId = e.pointerId;
      startY = e.clientY;
      startTransformY = Math.max(0, getLiveTranslateY(panel));
      currentY = startTransformY;
      dragging = false;
      samples = [{ y: e.clientY, t: performance.now() }];
    });

    panel.addEventListener('pointermove', (e) => {
      if (pointerId !== e.pointerId) return;
      const dy = e.clientY - startY;

      if (!dragging) {
        // Hysteresis 8px; only grab downward if started from scrollable body
        if (Math.abs(dy) < 8) return;
        if (dy < 0 && !e.target.closest('.sheet-drag-zone, .sheet-handle, .sheet-head')) {
          pointerId = null;
          return;
        }
        dragging = true;
        try {
          panel.setPointerCapture(pointerId);
        } catch {}
        panel.classList.add('is-dragging');
      }

      const now = performance.now();
      samples.push({ y: e.clientY, t: now });
      while (samples.length > 1 && now - samples[0].t > 90) samples.shift();

      const rawY = startTransformY + dy;
      const h = panel.offsetHeight || 400;
      if (rawY < 0) {
        currentY = rubberband(rawY, h, 0.42);
      } else {
        currentY = rawY;
      }

      panel.style.transform = `translate3d(0, ${currentY}px, 0)`;
    });

    const release = (e) => {
      if (pointerId !== e.pointerId) return;
      const wasDragging = dragging;
      pointerId = null;
      dragging = false;
      panel.classList.remove('is-dragging');

      if (!wasDragging) return;

      let vy = 0;
      if (samples.length >= 2) {
        const first = samples[0];
        const last = samples[samples.length - 1];
        const dt = (last.t - first.t) / 1000;
        if (dt > 0.005) vy = (last.y - first.y) / dt;
      }

      const h = panel.offsetHeight || 400;
      const projectedY = currentY + projectMomentum(vy, 0.998);
      if (currentY > 0 && (projectedY > h * 0.36 || vy > 650)) {
        panel.style.transform = `translate3d(0, ${Math.max(h, 320)}px, 0)`;
        haptic(8);
        closeSheet(backdrop.id);
      } else {
        panel.style.transform = 'translate3d(0, 0, 0)';
      }
    };

    panel.addEventListener('pointerup', release);
    panel.addEventListener('pointercancel', release);
  });
}

export function initSheetDismissHandlers() {
  initBottomSheetGestures();

  document.addEventListener('click', (e) => {
    const closeBtn = e.target.closest('[data-close-sheet]');
    if (closeBtn) {
      closeSheet(closeBtn.dataset.closeSheet);
      return;
    }
    if (e.target.classList?.contains('sheet-backdrop') && e.target.id) {
      closeSheet(e.target.id);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && openSheetStack.length) {
      closeSheet(openSheetStack[openSheetStack.length - 1]);
    }
  });
}

/* ---------- STATE HELPERS (LOADING SPINNER, SKELETONS, RETRYABLE ERRORS) ---------- */
export function setButtonLoading(btn, loading, loadingLabel = '') {
  if (!btn) return;
  if (loading) {
    if (!btn.dataset.origHtml) btn.dataset.origHtml = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span class="btn-spinner" aria-hidden="true"></span>${loadingLabel ? `<span>${escapeHTML(loadingLabel)}</span>` : ''}`;
  } else {
    btn.disabled = false;
    if (btn.dataset.origHtml) {
      btn.innerHTML = btn.dataset.origHtml;
      delete btn.dataset.origHtml;
    }
  }
}

export function renderSkeletonList(container, count = 3) {
  if (!container) return;
  container.innerHTML = Array.from({ length: count })
    .map(
      () => `
      <div class="skeleton-card" aria-hidden="true">
        <div class="skeleton-line lg"></div>
        <div class="skeleton-line md"></div>
        <div class="skeleton-line sm"></div>
      </div>`
    )
    .join('');
}

export function renderErrorState(container, message, onRetry) {
  if (!container) return;
  container.innerHTML = `
    <div class="error-banner" role="alert">
      <div style="flex:1; min-width:180px;">
        <strong class="small">No se pudo cargar la información</strong>
        <p class="xs muted" style="margin-top:2px;">${escapeHTML(message || 'Revisa tu conexión e inténtalo de nuevo.')}</p>
      </div>
      <button type="button" class="btn-secondary btn-sm" data-retry-action>Reintentar</button>
    </div>
  `;
  const btn = container.querySelector('[data-retry-action]');
  if (btn && typeof onRetry === 'function') {
    btn.onclick = () => {
      haptic(8);
      onRetry();
    };
  }
}

/* ---------- CUSTOM CONFIRM & PROMPT BOTTOM SHEETS ---------- */
export function openConfirmSheet({
  title = 'Confirmar acción',
  message = '',
  confirmLabel = 'Confirmar',
  cancelLabel = 'Cancelar',
  danger = false,
}) {
  return new Promise((resolve) => {
    const titleEl = document.getElementById('dialogTitle');
    const bodyEl = document.getElementById('dialogBody');
    const actionsEl = document.getElementById('dialogActions');
    titleEl.textContent = title;
    bodyEl.innerHTML = `<p class="muted small" style="line-height:1.5;">${escapeHTML(message)}</p>`;
    actionsEl.innerHTML = `
      <button type="button" class="btn-secondary" id="dlgCancel" style="flex:1;">${escapeHTML(cancelLabel)}</button>
      <button type="button" class="${danger ? 'btn-danger' : 'btn-primary'}" id="dlgConfirm" style="flex:1;">${escapeHTML(confirmLabel)}</button>
    `;

    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      closeSheet('sheetDialog');
      resolve(val);
    };

    document.getElementById('dlgCancel').onclick = () => finish(false);
    document.getElementById('dlgConfirm').onclick = () => {
      haptic(14);
      finish(true);
    };
    const backdrop = document.getElementById('sheetDialog');
    const onBg = (e) => {
      if (e.target === backdrop) {
        backdrop.removeEventListener('click', onBg);
        finish(false);
      }
    };
    backdrop.addEventListener('click', onBg);
    openSheet('sheetDialog');
  });
}

export function openPromptSheet({
  title = 'Ingresar dato',
  subtitle = '',
  label = 'Valor',
  placeholder = '',
  defaultValue = '',
  inputType = 'text',
  minLength = 0,
  generateBtn = false,
  confirmLabel = 'Guardar',
}) {
  return new Promise((resolve) => {
    const titleEl = document.getElementById('dialogTitle');
    const bodyEl = document.getElementById('dialogBody');
    const actionsEl = document.getElementById('dialogActions');
    titleEl.textContent = title;
    bodyEl.innerHTML = `
      ${subtitle ? `<p class="muted small" style="margin-bottom:10px;">${escapeHTML(subtitle)}</p>` : ''}
      <div class="field">
        <label for="dlgInput">${escapeHTML(label)}</label>
        <div class="input-group">
          <input id="dlgInput" type="${escapeHTML(inputType)}" value="${escapeHTML(defaultValue)}" placeholder="${escapeHTML(placeholder)}" ${minLength ? `minlength="${minLength}"` : ''} />
          ${generateBtn ? `<button type="button" class="btn-secondary btn-icon" id="dlgGenPass" title="Generar clave segura">⚡</button>` : ''}
        </div>
        <span id="dlgErr" class="field-hint-err hidden"></span>
      </div>
    `;
    actionsEl.innerHTML = `
      <button type="button" class="btn-secondary" id="dlgCancel" style="flex:1;">Cancelar</button>
      <button type="button" class="btn-primary" id="dlgConfirm" style="flex:1;">${escapeHTML(confirmLabel)}</button>
    `;

    const inputEl = document.getElementById('dlgInput');
    const errEl = document.getElementById('dlgErr');
    if (generateBtn) {
      document.getElementById('dlgGenPass').onclick = () => {
        inputEl.value = generatePassword(12);
        inputEl.classList.remove('input-invalid');
        errEl.classList.add('hidden');
        haptic(10);
      };
    }

    inputEl.addEventListener('input', () => {
      inputEl.classList.remove('input-invalid');
      errEl.classList.add('hidden');
    });

    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      closeSheet('sheetDialog');
      resolve(val);
    };

    document.getElementById('dlgCancel').onclick = () => finish(null);
    document.getElementById('dlgConfirm').onclick = () => {
      const val = inputEl.value.trim();
      if (minLength && val.length < minLength) {
        inputEl.classList.add('input-invalid');
        errEl.textContent = `Mínimo ${minLength} caracteres.`;
        errEl.classList.remove('hidden');
        inputEl.focus();
        haptic([25, 25, 25]);
        return;
      }
      haptic(14);
      finish(val);
    };
    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        document.getElementById('dlgConfirm').click();
      }
    });

    openSheet('sheetDialog');
    setTimeout(() => inputEl.focus(), 140);
  });
}

/* ---------- PRIVATE R2 LIGHTBOX ---------- */
export async function openLightbox({ title = 'Evidencia R2', mediaId, isVideo = false, onDelete = null }) {
  const titleEl = document.getElementById('lbTitle');
  const imgEl = document.getElementById('lbImg');
  const vidEl = document.getElementById('lbVid');
  const loadingEl = document.getElementById('lbLoading');
  const delBtn = document.getElementById('lbDeleteBtn');

  titleEl.textContent = title;
  imgEl.classList.add('hidden');
  vidEl.classList.add('hidden');
  loadingEl.textContent = 'Cargando archivo privado...';
  loadingEl.classList.remove('hidden');

  if (typeof onDelete === 'function') {
    delBtn.classList.remove('hidden');
    delBtn.onclick = async () => {
      await onDelete();
      closeSheet('sheetLightbox');
    };
  } else {
    delBtn.classList.add('hidden');
    delBtn.onclick = null;
  }

  openSheet('sheetLightbox');

  try {
    if (isVideo) {
      vidEl.src = `/api/app/media/${encodeURIComponent(mediaId)}`;
      vidEl.onerror = async () => {
        try {
          const blobUrl = await loadProtectedMediaUrl(mediaId);
          vidEl.src = blobUrl;
        } catch {}
      };
      loadingEl.classList.add('hidden');
      vidEl.classList.remove('hidden');
    } else {
      const blobUrl = await loadProtectedMediaUrl(mediaId);
      imgEl.src = blobUrl;
      loadingEl.classList.add('hidden');
      imgEl.classList.remove('hidden');
    }
  } catch {
    loadingEl.textContent = 'No se pudo cargar el archivo privado de R2.';
  }
}

/* ---------- FAB SPEED DIAL ---------- */
export function setFabOpen(open) {
  const container = document.getElementById('collectorFab');
  const backdrop = document.getElementById('fabBackdrop');
  if (!container || !backdrop) return;
  container.classList.toggle('open', Boolean(open));
  backdrop.classList.toggle('open', Boolean(open));
  const trigger = document.getElementById('fabTrigger');
  if (trigger) trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
}

export function initFabSpeedDial() {
  const trigger = document.getElementById('fabTrigger');
  const backdrop = document.getElementById('fabBackdrop');
  if (!trigger || !backdrop) return;
  trigger.addEventListener('click', () => {
    const isOpen = document.getElementById('collectorFab')?.classList.contains('open');
    haptic(10);
    setFabOpen(!isOpen);
  });
  backdrop.addEventListener('click', () => setFabOpen(false));
}
