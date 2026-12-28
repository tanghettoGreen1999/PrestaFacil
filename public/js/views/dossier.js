/**
 * Shared iOS Contact Card Client Dossier Bottom Sheet (Collector & Admin)
 * - Hero avatar from private R2 (tap to Lightbox) + primary "Cobrar cuota" CTA
 * - 5-action iOS Contact Grid (Llamar · WhatsApp · Ruta · GPS · Editar)
 * - 3-way Segmented Control (Préstamos | Expediente R2 | Historial & Notas)
 * - 24-Quota calendar (no Sundays) colored by historical punctuality
 * - Refinance Bottom Sheet (stacked depth) & paginated payment history
 */

import {
  escapeHTML,
  money,
  roundMoney,
  getPeruDate,
  evaluate24Quotas,
  MEDIA_SLOTS,
  compressImageCanvas,
  buildWaUrl,
  toast,
  haptic,
} from '../utils.js';
import { apiFetch, loadProtectedMediaUrl, invalidateMediaCache } from '../api.js';
import {
  openSheet,
  closeSheet,
  openLightbox,
  openConfirmSheet,
  initSegmentedControl,
  updateSegmentedLens,
  setButtonLoading,
  renderSkeletonList,
} from '../ui.js';

let activeDossier = null; // { clientId, stateGetter, onMutated, onPayLoan, onRouteClient, onEditClient, role, historyPage }
let activeRefinanceLoan = null;
let currentSeg = 'prestamos';

function switchDossierTab(tab) {
  currentSeg = tab;
  ['prestamos', 'expediente', 'historial'].forEach((name) => {
    document.getElementById(`dosPanel-${name}`)?.classList.toggle('hidden', name !== tab);
  });
  const segWrap = document.getElementById('dosSegControl');
  if (segWrap) {
    segWrap.querySelectorAll('.seg-btn').forEach((b) => {
      const isAct = b.dataset.seg === tab;
      b.classList.toggle('active', isAct);
      b.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
    updateSegmentedLens(segWrap);
  }
}

export function openClientDossier({
  clientId,
  stateGetter,
  onMutated,
  onPayLoan = null,
  onRouteClient = null,
  onEditClient = null,
  role = 'collector',
}) {
  activeDossier = { clientId, stateGetter, onMutated, onPayLoan, onRouteClient, onEditClient, role, historyPage: 1 };
  switchDossierTab('prestamos');
  renderDossier();
  openSheet('sheetClientDossier');
  loadPaginatedHistory(1);
}

export function refreshOpenDossier() {
  if (!activeDossier) return;
  const sheet = document.getElementById('sheetClientDossier');
  if (sheet && sheet.classList.contains('open')) {
    renderDossier();
  }
}

function renderDossier() {
  if (!activeDossier) return;
  const state = activeDossier.stateGetter();
  const c = (state.clients || []).find((x) => x.id === activeDossier.clientId);
  if (!c) return;

  const fullName = `${c.first_name} ${c.last_name}`.trim();
  const initials = `${(c.first_name || '?')[0] || ''}${(c.last_name || '')[0] || ''}`.toUpperCase();
  document.getElementById('dosTitle').textContent = fullName;
  document.getElementById('dosSubtitle').textContent = `DNI: ${c.dni || '—'} · Tel: ${c.phone || '—'}`;
  document.getElementById('dosAddress').textContent = c.address || 'Sin dirección registrada';

  // Avatar from private R2 photoProfile or crisp initials
  const clientMedia = (state.media || []).filter((m) => m.client_id === c.id);
  const byField = new Map();
  for (const m of clientMedia) {
    if (!byField.has(m.field_name)) byField.set(m.field_name, m);
  }
  const avatarEl = document.getElementById('dosAvatar');
  const profileMedia = byField.get('photoProfile');
  avatarEl.dataset.profileMediaId = profileMedia ? profileMedia.id : '';
  if (profileMedia) {
    avatarEl.innerHTML = `<img alt="${escapeHTML(fullName)}" />`;
    loadProtectedMediaUrl(profileMedia.id)
      .then((url) => {
        const img = avatarEl.querySelector('img');
        if (img) img.src = url;
      })
      .catch(() => {
        avatarEl.textContent = initials;
      });
  } else {
    avatarEl.textContent = initials;
  }

  // Primary CTA ("Cobrar cuota") for collector when client has active loan
  const clientLoans = (state.loans || []).filter((l) => l.client_id === c.id);
  const activeLoan = clientLoans.find((l) => l.status === 'activo');
  const payCta = document.getElementById('dosPrimaryPayBtn');
  if (activeDossier.role === 'collector' && activeLoan && typeof activeDossier.onPayLoan === 'function') {
    payCta.textContent = `Cobrar cuota (${money(activeLoan.daily_quota)})`;
    payCta.classList.remove('hidden');
  } else {
    payCta.classList.add('hidden');
  }

  // Contact quick actions
  const waBtn = document.getElementById('dosWaBtn');
  const callBtn = document.getElementById('dosCallBtn');
  if (c.phone) {
    waBtn.href = buildWaUrl(c.phone, `Hola ${fullName}, te saludamos de Prestafácil.`);
    waBtn.style.opacity = '1';
    waBtn.style.pointerEvents = 'auto';
    callBtn.href = `tel:${c.phone.replace(/[^\d+]/g, '')}`;
    callBtn.style.opacity = '1';
    callBtn.style.pointerEvents = 'auto';
  } else {
    waBtn.href = '#';
    waBtn.style.opacity = '0.45';
    waBtn.style.pointerEvents = 'none';
    callBtn.href = '#';
    callBtn.style.opacity = '0.45';
    callBtn.style.pointerEvents = 'none';
  }

  const hasGps = Number.isFinite(Number(c.lat)) && Number.isFinite(Number(c.lng)) && (Number(c.lat) !== 0 || Number(c.lng) !== 0);
  document.getElementById('dosGpsBadge').textContent = hasGps
    ? `GPS: ${Number(c.lat).toFixed(4)}, ${Number(c.lng).toFixed(4)}`
    : 'Sin pin GPS';
  const routeBtn = document.getElementById('dosRouteBtn');
  routeBtn.disabled = !hasGps || typeof activeDossier.onRouteClient !== 'function';
  document.getElementById('dosEditBtn').disabled = typeof activeDossier.onEditClient !== 'function';

  document.getElementById('dosNotesInput').value = c.notes || '';

  // Segmented Control Live Counts
  const photoCount = MEDIA_SLOTS.filter((s) => byField.has(s.key)).length;
  const localPayCount = (state.payments || []).filter((p) => p.client_id === c.id).length;
  document.getElementById('dosCntLoans').textContent = String(clientLoans.length);
  document.getElementById('dosCntMedia').textContent = `${photoCount}/6`;
  document.getElementById('dosCntHistory').textContent = String(localPayCount);

  // 1. Loans + 24-Quota Historical Punctuality Calendar
  const today = getPeruDate();
  const allPayments = state.payments || [];

  const loansHtml = clientLoans
    .map((l) => {
      const loanPays = allPayments.filter((p) => p.loan_id === l.id);
      const eval24 = evaluate24Quotas(l, loanPays, today);
      const rem = Math.max(0, roundMoney(Number(l.total) - Number(l.paid_amount)));
      const pct = Math.min(100, Math.round((Number(l.paid_amount || 0) / Math.max(0.01, Number(l.total))) * 100));

      const cellsHtml = eval24.cells
        .map(
          (cell) => `
          <button type="button" class="quota-cell ${cell.state}"
            data-quota-info="Cuota #${cell.index} · Fecha: ${escapeHTML(cell.dueDate)}${cell.paidDate ? ` · Pagada: ${escapeHTML(cell.paidDate)}` : ''} · ${
              cell.state === 'on-time'
                ? 'Puntual'
                : cell.state === 'late'
                  ? 'Pagada con atraso'
                  : cell.state === 'overdue'
                    ? 'Vencida'
                    : cell.state === 'today'
                      ? 'Toca hoy'
                      : 'Pendiente'
            }">
            ${cell.index}
            <span>${escapeHTML(cell.dueDate.slice(5))}</span>
          </button>`
        )
        .join('');

      const badgeCls = l.status === 'activo' ? (eval24.isOverdue ? 'err' : 'ok') : l.status === 'pagado' ? 'info' : 'warn';

      return `
        <div class="card card-compact ${eval24.isOverdue ? 'priority-mora' : ''}" style="margin-top:10px;">
          <div class="row-between">
            <div>
              <strong class="num">${money(l.daily_quota)}/día</strong>
              <span class="badge ${badgeCls}">${escapeHTML(l.status)}</span>
              ${eval24.overdueCount > 0 ? `<span class="badge err num">${eval24.overdueCount}d mora</span>` : ''}
            </div>
            <div class="small muted num">Saldo: <strong style="color:var(--text-primary);">${money(rem)}</strong></div>
          </div>
          <div class="row-between xs muted" style="margin-top:4px;">
            <span>Inicio: ${escapeHTML(l.start_date)} · Total: ${money(l.total)}</span>
            <span class="num">${eval24.paidQuotas}/24 (${pct}%)</span>
          </div>
          <div class="progress-track" style="height:6px; margin-top:6px;">
            <div class="progress-fill ${eval24.isOverdue ? 'danger' : ''}" style="width:${pct}%"></div>
          </div>
          <div class="quota-grid">${cellsHtml}</div>
          <div class="calendar-legend">
            <span><i class="legend-dot" style="background:var(--accent);"></i>Puntual (${eval24.onTimeCount})</span>
            <span><i class="legend-dot" style="background:var(--warning);"></i>Atrasada (${eval24.lateCount})</span>
            <span><i class="legend-dot" style="background:var(--danger);"></i>Vencida (${eval24.overdueCount})</span>
            <span><i class="legend-dot" style="background:var(--info);"></i>Hoy</span>
          </div>
          ${
            l.status === 'activo'
              ? `<div class="row" style="margin-top:12px;">
                  <button type="button" class="btn-warning btn-sm" style="flex:1;" data-open-refinance="${escapeHTML(l.id)}">Refinanciar</button>
                 </div>`
              : ''
          }
        </div>
      `;
    })
    .join('');

  document.getElementById('dosLoansBox').innerHTML =
    loansHtml || '<div class="empty-state small" style="margin-top:8px;">Este cliente aún no tiene préstamos registrados.</div>';
  document.getElementById('dosQuotaHint').textContent = 'Toca cualquier cuota para ver fecha y puntualidad.';

  // 2. R2 Media Expediente (6 photo slots + 1 confirmation video)
  const slotsHtml = MEDIA_SLOTS.map((slot) => {
    const item = byField.get(slot.key);
    if (item) {
      return `
        <button type="button" class="media-slot filled" data-r2-view="${escapeHTML(item.id)}" data-r2-title="${escapeHTML(slot.label)}" data-r2-field="${escapeHTML(slot.key)}">
          <img data-r2-thumb="${escapeHTML(item.id)}" alt="${escapeHTML(slot.label)}" />
          <span class="media-slot-label">${escapeHTML(slot.short)}</span>
        </button>
      `;
    }
    return `
      <button type="button" class="media-slot" data-r2-upload="${escapeHTML(slot.key)}">
        <span style="font-size:20px; line-height:1;">+</span>
        <span>${escapeHTML(slot.short)}</span>
      </button>
    `;
  }).join('');

  document.getElementById('dosMediaSlots').innerHTML = slotsHtml;

  document.querySelectorAll('#dosMediaSlots img[data-r2-thumb]').forEach(async (img) => {
    const id = img.dataset.r2Thumb;
    try {
      img.src = await loadProtectedMediaUrl(id);
    } catch {
      img.alt = 'Error R2';
    }
  });

  const vidItem = byField.get('confirmationVideo');
  const vidBar = document.getElementById('dosVideoBar');
  if (vidItem) {
    vidBar.className = 'media-video-bar filled';
    vidBar.innerHTML = `
      <div>
        <strong class="small">Video de confirmación</strong>
        <p class="xs muted num">${(Number(vidItem.size_bytes || 0) / 1048576).toFixed(2)} MB · Privado R2</p>
      </div>
      <div class="row">
        <button type="button" class="btn-primary btn-sm" data-r2-view="${escapeHTML(vidItem.id)}" data-r2-title="Video de confirmación" data-r2-video="1">Ver</button>
        <button type="button" class="btn-secondary btn-sm" data-r2-upload="confirmationVideo">Cambiar</button>
      </div>
    `;
  } else {
    vidBar.className = 'media-video-bar';
    vidBar.innerHTML = `
      <div>
        <strong class="small">Video de confirmación</strong>
        <p class="xs muted">Aún no cargado en R2 (máx. 25 MB)</p>
      </div>
      <button type="button" class="btn-secondary btn-sm" data-r2-upload="confirmationVideo">Subir video</button>
    `;
  }
}

async function loadPaginatedHistory(page = 1) {
  if (!activeDossier) return;
  activeDossier.historyPage = page;
  const box = document.getElementById('dosHistoryList');
  const pager = document.getElementById('dosHistoryPager');
  renderSkeletonList(box, 2);

  const limit = 8;
  try {
    const res = await apiFetch(`/api/app/clients/${encodeURIComponent(activeDossier.clientId)}/history?page=${page}&limit=${limit}`);
    document.getElementById('dosCntHistory').textContent = String(res.total || 0);
    renderHistoryRows(res.payments || [], res.total || 0, page, limit);
  } catch {
    const state = activeDossier.stateGetter();
    const localPays = (state.payments || []).filter((p) => p.client_id === activeDossier.clientId);
    const slice = localPays.slice((page - 1) * limit, page * limit);
    renderHistoryRows(slice, localPays.length, page, limit);
  }

  function renderHistoryRows(rows, total, curPage, perPage) {
    if (!rows.length) {
      box.innerHTML = '<div class="empty-state small">Sin pagos registrados todavía.</div>';
      pager.innerHTML = '';
      return;
    }
    const isAdmin = activeDossier?.role === 'admin';
    box.innerHTML = rows
      .map(
        (p) => `
        <div class="card card-compact row-between">
          <div>
            <strong class="num text-accent">${money(p.amount)}</strong>
            <span class="badge">${escapeHTML(p.method)}</span>
            <p class="xs muted">${escapeHTML(p.paid_date)} · ${escapeHTML(p.paid_time || '')}${p.note ? ` · ${escapeHTML(p.note)}` : ''}</p>
          </div>
          ${
            isAdmin
              ? `<button type="button" class="btn-danger btn-sm" data-void-pay="${escapeHTML(p.id)}" data-amt="${Number(p.amount)}">Anular</button>`
              : `<span class="cap subtle">${escapeHTML(p.collector_username ? '@' + p.collector_username : '')}</span>`
          }
        </div>
      `
      )
      .join('');

    const totalPages = Math.max(1, Math.ceil(total / perPage));
    pager.innerHTML =
      totalPages > 1
        ? `
        <button type="button" class="btn-secondary btn-sm" ${curPage <= 1 ? 'disabled' : ''} data-hist-page="${curPage - 1}">Anterior</button>
        <span class="xs muted num">Pág. ${curPage} de ${totalPages} (${total})</span>
        <button type="button" class="btn-secondary btn-sm" ${curPage >= totalPages ? 'disabled' : ''} data-hist-page="${curPage + 1}">Siguiente</button>
      `
        : `<span class="xs muted num">${total} pago(s) en total</span>`;
  }
}

export function initDossierHandlers() {
  initSegmentedControl(document.getElementById('dosSegControl'), (tab) => {
    switchDossierTab(tab);
  });

  // Tap avatar -> Lightbox if profile photo exists
  document.getElementById('dosAvatar')?.addEventListener('click', (e) => {
    const mediaId = e.currentTarget.dataset.profileMediaId;
    if (!mediaId) return;
    openLightbox({ title: document.getElementById('dosTitle')?.textContent || 'Foto cliente', mediaId, isVideo: false });
  });

  // Primary "Cobrar cuota" CTA
  document.getElementById('dosPrimaryPayBtn')?.addEventListener('click', () => {
    if (!activeDossier?.onPayLoan) return;
    const state = activeDossier.stateGetter();
    const loan = (state.loans || []).find((l) => l.client_id === activeDossier.clientId && l.status === 'activo');
    if (!loan) return;
    closeSheet('sheetClientDossier');
    activeDossier.onPayLoan(loan.id);
  });

  // Route GPS action from Contact Grid
  document.getElementById('dosRouteBtn')?.addEventListener('click', () => {
    if (!activeDossier?.onRouteClient) return;
    const state = activeDossier.stateGetter();
    const client = (state.clients || []).find((x) => x.id === activeDossier.clientId);
    if (!client) return;
    closeSheet('sheetClientDossier');
    activeDossier.onRouteClient(client);
  });

  // Edit client action from Contact Grid
  document.getElementById('dosEditBtn')?.addEventListener('click', () => {
    if (!activeDossier?.onEditClient) return;
    const state = activeDossier.stateGetter();
    const client = (state.clients || []).find((x) => x.id === activeDossier.clientId);
    if (!client) return;
    activeDossier.onEditClient(client);
  });

  // Soft-delete client to Papelera (RBAC enforced on Worker)
  document.getElementById('dosTrashClientBtn')?.addEventListener('click', async () => {
    if (!activeDossier) return;
    const ok = await openConfirmSheet({
      title: 'Mover cliente a Papelera',
      message: 'El cliente se ocultará de la vista activa y podrá recuperarse desde Perfil → Papelera.',
      confirmLabel: 'Mover a Papelera',
      danger: true,
    });
    if (!ok) return;
    try {
      await apiFetch(`/api/app/clients/${encodeURIComponent(activeDossier.clientId)}`, { method: 'DELETE' });
      closeSheet('sheetClientDossier');
      toast('Cliente movido a Papelera.', 'ok');
      await activeDossier.onMutated?.();
    } catch (err) {
      toast(err.message, 'err');
    }
  });

  const fileInput = document.getElementById('dosHiddenFile');
  let pendingUploadField = null;

  fileInput?.addEventListener('change', async () => {
    if (!fileInput.files?.length || !activeDossier || !pendingUploadField) return;
    let file = fileInput.files[0];
    const fieldName = pendingUploadField;
    fileInput.value = '';
    pendingUploadField = null;

    if (!navigator.onLine) {
      toast('Necesitas conexión a internet para subir archivos a R2.', 'warn');
      return;
    }

    const isVideo = fieldName === 'confirmationVideo';
    try {
      toast(isVideo ? 'Subiendo video a R2...' : 'Comprimiendo foto y subiendo a R2...', 'ok', 2200);
      if (!isVideo) {
        file = await compressImageCanvas(file, 1440, 0.8);
      }
      const fd = new FormData();
      fd.append('clientId', activeDossier.clientId);
      fd.append('fieldName', fieldName);
      fd.append('file', file);
      await apiFetch('/api/app/media/upload', { method: 'POST', body: fd });
      toast('Evidencia guardada en R2 privado.', 'ok');
      await activeDossier.onMutated?.();
      renderDossier();
    } catch (err) {
      toast(err.message || 'Error al subir archivo', 'err');
    }
  });

  // Save client notes
  document.getElementById('dosSaveNotesBtn')?.addEventListener('click', async (e) => {
    if (!activeDossier) return;
    const btn = e.currentTarget;
    const notes = document.getElementById('dosNotesInput').value.trim();
    setButtonLoading(btn, true, 'Guardando...');
    try {
      await apiFetch(`/api/app/clients/${encodeURIComponent(activeDossier.clientId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ notes }),
      });
      toast('Notas actualizadas.', 'ok');
      await activeDossier.onMutated?.();
      renderDossier();
    } catch (err) {
      toast(err.message || 'No se pudieron guardar las notas', 'err');
    } finally {
      setButtonLoading(btn, false);
    }
  });

  // Update client GPS coordinates to current location
  document.getElementById('dosUpdateGpsBtn')?.addEventListener('click', () => {
    if (!activeDossier || !navigator.geolocation) {
      toast('GPS no disponible en este dispositivo.', 'warn');
      return;
    }
    toast('Capturando ubicación GPS...', 'ok', 1800);
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        try {
          await apiFetch(`/api/app/clients/${encodeURIComponent(activeDossier.clientId)}`, {
            method: 'PATCH',
            body: JSON.stringify({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
          });
          toast('Coordenadas GPS guardadas.', 'ok');
          await activeDossier.onMutated?.();
          renderDossier();
        } catch (err) {
          toast(err.message, 'err');
        }
      },
      () => toast('No se pudo obtener el GPS. Verifica permisos.', 'err'),
      { enableHighAccuracy: true, timeout: 10000 }
    );
  });

  // Delegated clicks inside Dossier Sheet
  document.getElementById('sheetClientDossier')?.addEventListener('click', async (e) => {
    const quotaBtn = e.target.closest('[data-quota-info]');
    if (quotaBtn) {
      haptic(8);
      document.getElementById('dosQuotaHint').textContent = quotaBtn.dataset.quotaInfo;
      return;
    }

    const uploadBtn = e.target.closest('[data-r2-upload]');
    if (uploadBtn) {
      pendingUploadField = uploadBtn.dataset.r2Upload;
      fileInput.accept = pendingUploadField === 'confirmationVideo' ? 'video/*' : 'image/*';
      fileInput.click();
      return;
    }

    const viewBtn = e.target.closest('[data-r2-view]');
    if (viewBtn) {
      const mediaId = viewBtn.dataset.r2View;
      const isVideo = viewBtn.dataset.r2Video === '1';
      openLightbox({
        title: viewBtn.dataset.r2Title || 'Evidencia R2',
        mediaId,
        isVideo,
        onDelete: async () => {
          const ok = await openConfirmSheet({
            title: 'Eliminar evidencia',
            message: 'Este archivo se eliminará permanentemente del almacenamiento privado R2.',
            confirmLabel: 'Eliminar',
            danger: true,
          });
          if (!ok) return;
          try {
            await apiFetch(`/api/app/media/${encodeURIComponent(mediaId)}`, { method: 'DELETE' });
            invalidateMediaCache(mediaId);
            toast('Archivo eliminado de R2.', 'ok');
            await activeDossier?.onMutated?.();
            renderDossier();
          } catch (err) {
            toast(err.message, 'err');
          }
        },
      });
      return;
    }

    const refBtn = e.target.closest('[data-open-refinance]');
    if (refBtn && activeDossier) {
      const state = activeDossier.stateGetter();
      const loan = (state.loans || []).find((l) => l.id === refBtn.dataset.openRefinance);
      if (!loan) return;
      activeRefinanceLoan = loan;
      const rem = Math.max(0, roundMoney(Number(loan.total) - Number(loan.paid_amount)));
      document.getElementById('refCurrentRem').textContent = money(rem);
      document.getElementById('refExtraInput').value = '0';
      document.getElementById('refInterestInput').value = String(loan.interest || 20);
      updateRefinancePreview();
      openSheet('sheetRefinance');
      return;
    }

    const histBtn = e.target.closest('[data-hist-page]');
    if (histBtn) {
      loadPaginatedHistory(Number(histBtn.dataset.histPage));
      return;
    }

    const voidBtn = e.target.closest('[data-void-pay]');
    if (voidBtn) {
      const ok = await openConfirmSheet({
        title: 'Anular pago',
        message: `¿Anular este pago de ${money(voidBtn.dataset.amt)}? Esta acción quedará registrada en la auditoría.`,
        confirmLabel: 'Anular pago',
        danger: true,
      });
      if (!ok) return;
      try {
        await apiFetch(`/api/app/payments/${encodeURIComponent(voidBtn.dataset.voidPay)}`, { method: 'DELETE' });
        toast('Pago anulado correctamente.', 'ok');
        await activeDossier?.onMutated?.();
        renderDossier();
        loadPaginatedHistory(activeDossier.historyPage);
      } catch (err) {
        toast(err.message, 'err');
      }
    }
  });

  // Refinance live preview & submit
  const updateRefinancePreview = () => {
    if (!activeRefinanceLoan) return;
    const rem = Math.max(0, roundMoney(Number(activeRefinanceLoan.total) - Number(activeRefinanceLoan.paid_amount)));
    const extra = Math.max(0, Number(document.getElementById('refExtraInput')?.value || 0));
    const intr = Math.max(0, Number(document.getElementById('refInterestInput')?.value || 0));
    const base = roundMoney(rem + extra);
    const total = roundMoney(base * (1 + intr / 100));
    const daily = roundMoney(total / 24);
    document.getElementById('refPreviewBase').textContent = money(base);
    document.getElementById('refPreviewTotal').textContent = money(total);
    document.getElementById('refPreviewDaily').textContent = money(daily);
  };

  document.getElementById('refExtraInput')?.addEventListener('input', updateRefinancePreview);
  document.getElementById('refInterestInput')?.addEventListener('input', updateRefinancePreview);

  document.getElementById('formRefinance')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!activeRefinanceLoan) return;
    const btn = document.getElementById('refSubmitBtn');
    const extraCapital = Math.max(0, Number(document.getElementById('refExtraInput').value || 0));
    const interest = Math.max(0, Number(document.getElementById('refInterestInput').value || 20));
    setButtonLoading(btn, true, 'Refinanciando...');
    try {
      await apiFetch(`/api/app/loans/${encodeURIComponent(activeRefinanceLoan.id)}/refinance`, {
        method: 'POST',
        body: JSON.stringify({ extraCapital, interest, startDate: getPeruDate() }),
      });
      closeSheet('sheetRefinance');
      toast('Préstamo refinanciado exitosamente.', 'ok');
      await activeDossier?.onMutated?.();
      renderDossier();
    } catch (err) {
      toast(err.message, 'err');
    } finally {
      setButtonLoading(btn, false);
    }
  });
}
