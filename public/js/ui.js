/**
 * Native Mobile UI Engine:
 * - visualViewport keyboard adaptation for Bottom Sheets
 * - Liquid Glass Bottom Dock sliding lens with ResizeObserver
 * - FAB Speed Dial controller
 * - Custom Confirm & Prompt Bottom Sheets (zero browser alert/confirm/prompt)
 * - OLED / Light theme controller
 * - Private R2 Lightbox
 */

import { escapeHTML, haptic, generatePassword } from './utils.js';
import { loadProtectedMediaUrl } from './api.js';

const dockObservers = new WeakMap();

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
}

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

/* ---------- SLIDING LENS BOTTOM DOCK ---------- */
export function updateDockLens(dockEl) {
  if (!dockEl) return;
  const lens = dockEl.querySelector('.dock-lens');
  const activeBtn = dockEl.querySelector('.dock-btn.active');
  if (!lens || !activeBtn) return;

  const left = activeBtn.offsetLeft;
  const width = activeBtn.offsetWidth;
  if (width > 0) {
    lens.style.width = `${width}px`;
    lens.style.transform = `translateX(${left}px)`;
    lens.style.opacity = '1';
  }
}

export function observeDock(dockEl) {
  if (!dockEl || dockObservers.has(dockEl)) return;
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => updateDockLens(dockEl));
    ro.observe(dockEl);
    dockObservers.set(dockEl, ro);
  }
  requestAnimationFrame(() => updateDockLens(dockEl));
}

/* ---------- BOTTOM SHEETS ---------- */
export function openSheet(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove('hidden');
  // Force layout before adding .open for spring transition
  void el.offsetHeight;
  el.classList.add('open');
  document.body.style.overflow = 'hidden';
  haptic(8);
}

export function closeSheet(id) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.remove('open');
  if (id === 'sheetLightbox') {
    const vid = document.getElementById('lbVid');
    if (vid) {
      vid.pause();
      vid.removeAttribute('src');
      vid.load();
    }
  }
  setTimeout(() => {
    if (!el.classList.contains('open')) {
      el.classList.add('hidden');
    }
    const anyOpen = document.querySelector('.sheet-backdrop.open');
    if (!anyOpen) document.body.style.overflow = '';
  }, 240);
}

export function closeAllSheets() {
  document.querySelectorAll('.sheet-backdrop.open').forEach((el) => closeSheet(el.id));
}

export function initSheetDismissHandlers() {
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
    if (e.key === 'Escape') {
      const openSheets = [...document.querySelectorAll('.sheet-backdrop.open')];
      if (openSheets.length) closeSheet(openSheets[openSheets.length - 1].id);
    }
  });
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
      </div>
    `;
    actionsEl.innerHTML = `
      <button type="button" class="btn-secondary" id="dlgCancel" style="flex:1;">Cancelar</button>
      <button type="button" class="btn-primary" id="dlgConfirm" style="flex:1;">${escapeHTML(confirmLabel)}</button>
    `;

    const inputEl = document.getElementById('dlgInput');
    if (generateBtn) {
      document.getElementById('dlgGenPass').onclick = () => {
        inputEl.value = generatePassword(12);
        haptic(10);
      };
    }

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
      // Video uses direct authenticated endpoint (HttpOnly cookie supports HTTP Range streaming!)
      // Fallback to Blob URL if cookie isn't available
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
