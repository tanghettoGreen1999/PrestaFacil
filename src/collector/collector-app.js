    import {
      cfRequest,
      getToken,
      hasActiveSession,
      setSession,
      getStoredUser,
      setUnauthorizedHandler,
      clearLocalSessionStorage,
      mapD1SyncToAppData,
      uploadMediaToR2,
      pushCloudMutation,
      startCollectorGpsHeartbeat,
      stopCollectorGpsHeartbeat,
      isAppLockedFlag,
      platform,
      storage,
      media,
    } from '../lib/cf-bridge.js';
    import {
      initRolesUI,
      showAuthOverlay,
      hideAuthOverlay,
      refreshSecuritySettingsUI,
      lockAppNow,
      refreshAdminCollectorPins,
      clearAdminCollectorMarkers,
      resetRoleCachesOnLogout,
      openAdminHub,
      openSuperadminDashboard,
      enterAdminEmpresaMode,
      exitAdminEmpresaMode,
      refreshAdminEmpresaViews,
    } from '../roles/cf-roles.js';
    import {
      DEFAULT_SVG_AVATAR,
      escapeHTML,
      safeImageSrc,
      money,
      cleanWaPhone,
      csvEscape,
      debounce,
      makeClientUuid,
    } from '../lib/utils.js';
    import {
      getPeruDateStr,
      getPeruTimeStr,
      getPeruDayOfWeek,
      parseLocalDate,
      formatLocalDate as formatDateStr,
      getStartOfWeekStr,
      getStartOfMonthStr,
      generate24Schedule,
    } from '../lib/peru-dates.js';
    import {
      IDB_STATE_STORE,
      IDB_VIDEO_STORE,
      openMainIDB,
      clearAllIDBOnLogout,
    } from '../lib/idb.js';
    import { refreshIcons as _scopedRefreshIcons } from '../lib/icons.js';
    import { loadMapLibre, getPrimaryMapStyleUrl as _getPrimaryMapStyle, getUnifiedFallbackRasterStyle } from '../lib/maplibre-loader.js';

    const SYNC_LOG_KEY = 'prestafacil_sync_log';
    const OFFLINE_QUEUE_KEY = 'prestafacil_offline_queue_v1';
    const DEFAULT_LAT = -12.0651;
    const DEFAULT_LNG = -75.2049;

    const PHOTO_KEYS = ['photoProfile', 'photoDniFront', 'photoDniBack', 'photoUtility', 'photoExterior', 'photoInterior'];

    function getLocalTodayStr() {
      return getPeruDateStr();
    }

    /* ==================== COORDINACIÓN DE ORIGEN DE MODALES DESDE EL BOTÓN INVOCADOR ==================== */
    let lastTouchCoords = { x: window.innerWidth / 2, y: window.innerHeight / 2 };

    document.addEventListener('pointerdown', (e) => {
      if (!e || typeof e.clientX !== 'number') return;
      const trigger = e.target && e.target.closest ? e.target.closest('button, a, [onclick]') : null;
      if (trigger) {
        const tr = trigger.getBoundingClientRect();
        if (tr.width > 0 && tr.height > 0 && tr.width < window.innerWidth * 0.85) {
          lastTouchCoords = { x: tr.left + tr.width / 2, y: tr.top + tr.height / 2 };
          return;
        }
      }
      lastTouchCoords = { x: e.clientX, y: e.clientY };
    }, { passive: true, capture: true });

    let lockedModalScrollY = 0;

    function lockBodyForModal() {
      if (document.body.classList.contains('lg-modal-open')) return;
      lockedModalScrollY = window.scrollY || window.pageYOffset || 0;
      document.body.style.top = `-${lockedModalScrollY}px`;
      document.body.classList.add('lg-modal-open');
    }

    function unlockBodyIfNoModals() {
      const anyOpen = Array.from(document.querySelectorAll('.fixed[id^="modal"]')).some(
        m => !m.classList.contains('hidden') && !m.classList.contains('modal-closing')
      );
      if (anyOpen) return;
      if (document.body.classList.contains('lg-modal-open')) {
        document.body.classList.remove('lg-modal-open');
        document.body.style.top = '';
        window.scrollTo(0, lockedModalScrollY);
      }
    }
    window.unlockBodyIfNoModals = unlockBodyIfNoModals;

    function openModalAtOrigin(id, customTriggerEl = null) {
      const modal = document.getElementById(id);
      if (!modal) return;
      lockBodyForModal();
      syncVisualViewportVars();
      let anchor = { ...lastTouchCoords };
      if (customTriggerEl) {
        const tr = customTriggerEl.getBoundingClientRect();
        if (tr.width > 0 && tr.height > 0) {
          anchor = { x: tr.left + tr.width / 2, y: tr.top + tr.height / 2 };
        }
      }
      modal.dataset.anchorX = String(anchor.x);
      modal.dataset.anchorY = String(anchor.y);

      const card = modal.firstElementChild;
      modal.classList.remove('hidden', 'modal-closing');
      if (card) {
        card.style.animation = 'none';
        const rect = card.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0 && anchor.x > 0 && anchor.y > 0) {
          const ox = Math.max(0, Math.min(rect.width, anchor.x - rect.left));
          const oy = Math.max(0, Math.min(rect.height, anchor.y - rect.top));
          card.style.setProperty('--modal-origin-x', `${ox}px`);
          card.style.setProperty('--modal-origin-y', `${oy}px`);
        } else {
          card.style.setProperty('--modal-origin-x', '50%');
          card.style.setProperty('--modal-origin-y', '50%');
        }
        void card.offsetWidth;
        card.style.animation = '';
      }
    }

    /* ==================== SEGUIMIENTO DE TECLADO MÓVIL (VISUAL VIEWPORT) ==================== */
    function syncVisualViewportVars() {
      const vv = window.visualViewport;
      const h = vv ? vv.height : window.innerHeight;
      const top = vv ? vv.offsetTop : 0;
      const kbHeight = Math.max(0, Math.round(window.innerHeight - h - top));
      document.documentElement.style.setProperty('--vvh', `${Math.round(h)}px`);
      document.documentElement.style.setProperty('--vvt', `${Math.round(top)}px`);
      document.documentElement.classList.toggle('kb-open', kbHeight > 110);
    }
    syncVisualViewportVars();
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', syncVisualViewportVars);
      window.visualViewport.addEventListener('scroll', syncVisualViewportVars);
    }
    window.addEventListener('resize', syncVisualViewportVars);

    /* ==================== UTILIDAD DE CARGA EN BOTONES (PREVIENE DOBLE CLIC) ==================== */
    function setButtonLoading(btnOrId, isLoading, loadingText = 'Guardando...') {
      const btn = typeof btnOrId === 'string' ? document.getElementById(btnOrId) : btnOrId;
      if (!btn) return;
      if (isLoading) {
        if (btn.dataset.loading === '1') return;
        btn.dataset.loading = '1';
        btn.dataset.origHtml = btn.innerHTML;
        btn.disabled = true;
        btn.classList.add('opacity-75', 'cursor-wait');
        btn.innerHTML = `<span class="btn-spinner"></span><span>${escapeHTML(loadingText)}</span>`;
      } else {
        btn.dataset.loading = '0';
        btn.disabled = false;
        btn.classList.remove('opacity-75', 'cursor-wait');
        if (btn.dataset.origHtml) {
          btn.innerHTML = btn.dataset.origHtml;
          delete btn.dataset.origHtml;
        }
        refreshIcons();
      }
    }

    /* ==================== HELPERS DE NOMBRES Y APELLIDOS DE CLIENTE ==================== */
    function getClientNameParts(client) {
      if (!client) return { firstName: '', lastName: '', fullName: 'Cliente', shortName: 'Cliente' };
      let firstName = (client.firstName || '').trim();
      let lastName = (client.lastName || '').trim();
      if (!firstName && !lastName && client.name) {
        const parts = String(client.name).trim().split(/\s+/);
        if (parts.length === 1) {
          firstName = parts[0];
        } else if (parts.length === 2) {
          firstName = parts[0];
          lastName = parts[1];
        } else if (parts.length === 3) {
          firstName = parts[0];
          lastName = parts.slice(1).join(' ');
        } else {
          firstName = parts.slice(0, 2).join(' ');
          lastName = parts.slice(2).join(' ');
        }
      }
      const fullName = [firstName, lastName].filter(Boolean).join(' ') || client.name || 'Cliente';
      const p1 = firstName ? firstName.split(/\s+/)[0] : '';
      const a1 = lastName ? lastName.split(/\s+/)[0] : '';
      const shortName = [p1, a1].filter(Boolean).join(' ') || fullName;
      return { firstName, lastName, fullName, shortName };
    }

    /* ==================== BASE DE DATOS LOCAL INDEXEDDB (CONEXIÓN CACHEADA EN src/lib/idb.js) ==================== */
    function getScopedStateKey() {
      const u = getStoredUser();
      return u?.id ? `main_data_${u.id}` : 'main_data';
    }

    async function readStateFromIDB() {
      try {
        const idb = await openMainIDB();
        const key = getScopedStateKey();
        return await new Promise((resolve, reject) => {
          const tx = idb.transaction(IDB_STATE_STORE, 'readonly');
          const req = tx.objectStore(IDB_STATE_STORE).get(key);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => reject(req.error);
        });
      } catch (e) {
        return null;
      }
    }

    async function writeStateToIDB(data) {
      try {
        const idb = await openMainIDB();
        const key = getScopedStateKey();
        await new Promise((resolve, reject) => {
          const tx = idb.transaction(IDB_STATE_STORE, 'readwrite');
          tx.objectStore(IDB_STATE_STORE).put(data, key);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
        return true;
      } catch (e) {
        console.error('Error guardando en IndexedDB:', e);
        return false;
      }
    }

    async function saveClientVideoLocal(clientId, blobOrFile) {
      try {
        const idb = await openMainIDB();
        await new Promise((resolve, reject) => {
          const tx = idb.transaction(IDB_VIDEO_STORE, 'readwrite');
          tx.objectStore(IDB_VIDEO_STORE).put(blobOrFile, clientId);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
        });
      } catch (e) {
        console.warn('No se pudo guardar video local:', e);
      }
    }

    async function getClientVideoLocal(clientId) {
      try {
        const idb = await openMainIDB();
        return await new Promise((resolve, reject) => {
          const tx = idb.transaction(IDB_VIDEO_STORE, 'readonly');
          const req = tx.objectStore(IDB_VIDEO_STORE).get(clientId);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => reject(req.error);
        });
      } catch (e) {
        return null;
      }
    }

    async function getAllVideosSizeBytes() {
      try {
        const idb = await openMainIDB();
        return await new Promise((resolve) => {
          const tx = idb.transaction(IDB_VIDEO_STORE, 'readonly');
          const store = tx.objectStore(IDB_VIDEO_STORE);
          const req = store.getAll();
          req.onsuccess = () => {
            const items = req.result || [];
            let total = 0;
            items.forEach(v => {
              if (typeof v === 'string') total += new Blob([v]).size;
              else if (v && typeof v.size === 'number') total += v.size;
            });
            resolve(total);
          };
          req.onerror = () => resolve(0);
        });
      } catch (e) {
        return 0;
      }
    }

    /* ==================== COMPARTIR VIDEO POR WHATSAPP AL CLIENTE ==================== */
    let activeVideoObjectUrl = null;
    let lastCreatedLoanClientId = null;

    function dataUrlToBlob(dataUrl) {
      const parts = dataUrl.split(',');
      const mime = (parts[0].match(/:(.*?);/) || [])[1] || 'video/mp4';
      const raw = atob(parts[1]);
      const arr = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) arr[i] = raw.charCodeAt(i);
      return new Blob([arr], { type: mime });
    }

    window.shareClientVideoWhatsApp = async function(clientId) {
      const c = appData.clients.find(x => x.id === clientId);
      const rawVideo = await getClientVideoLocal(clientId);
      if (!rawVideo) {
        showToast('Este video no está guardado en este dispositivo.', 'error');
        return;
      }

      const blob = typeof rawVideo === 'string' ? dataUrlToBlob(rawVideo) : rawVideo;
      const mime = blob.type || 'video/mp4';
      const ext = mime.includes('webm') ? 'webm' : mime.includes('quicktime') ? 'mov' : 'mp4';
      const safeClientName = (c?.name || 'cliente').replace(/[^a-zA-Z0-9_-]/g, '_');
      const file = new File([blob], `confirmacion_${safeClientName}.${ext}`, { type: mime });

      const shareText = `Hola ${c ? c.name : ''}, te enviamos el video de confirmación de tu préstamo en Prestafácil.`;

      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({
            files: [file],
            title: 'Video de Confirmación - Prestafácil',
            text: shareText
          });
          showToast('Video compartido correctamente.');
          return;
        } catch (err) {
          if (err && err.name === 'AbortError') return;
        }
      }

      showToast('Abriendo WhatsApp del cliente...', 'info');
      window.open(`https://wa.me/${cleanWaPhone(c?.phone)}?text=${encodeURIComponent(shareText)}`, '_blank');
    };

    window.shareLastCreatedLoanVideoWhatsApp = function() {
      if (lastCreatedLoanClientId) {
        shareClientVideoWhatsApp(lastCreatedLoanClientId);
      }
    };

    
    window.refreshOfflineMapCacheStatus = async function() {
      const lbl = document.getElementById('offlineMapCacheCountLabel');
      if (!lbl) return;
      if (!('caches' in window)) {
        lbl.textContent = 'No disponible en este navegador';
        return;
      }
      try {
        const cache = await caches.open('prestafacil-map-tiles-v1');
        const keys = await cache.keys();
        const approxMb = ((keys.length * 18) / 1024).toFixed(1);
        lbl.textContent = keys.length > 0
          ? `${keys.length} cuadrantes en caché (~${approxMb} MB)`
          : 'Sin mapas descargados en este dispositivo';
      } catch {
        lbl.textContent = 'Sin mapas descargados';
      }
    };

    window.clearOfflineMapTilesCache = function() {
      if (!('caches' in window)) {
        showToast('Caché de mapas no disponible en este navegador.', 'info');
        return;
      }
      askConfirmAction('¿Limpiar los mapas descargados de este celular? No afecta ningún dato en la nube.', async () => {
        try {
          await caches.delete('prestafacil-map-tiles-v1');
          showToast('Caché de mapas offline limpiado.');
          refreshOfflineMapCacheStatus();
          refreshStorageMetrics(false);
        } catch {
          showToast('No se pudo limpiar la caché de mapas.', 'error');
        }
      });
    };

    window.togglePastLoansGroup = function(groupId) {
      const box = document.getElementById(groupId);
      const chev = document.getElementById('chev-' + groupId);
      if (!box) return;
      const isHidden = box.classList.toggle('hidden');
      if (chev) chev.style.transform = isHidden ? '' : 'rotate(180deg)';
    };

    window.deleteClientVideoLocal = async function(clientId) {
      askConfirmAction('¿Limpiar la copia en caché de este video en tu celular? El video original seguirá guardado en la nube (R2) si fue subido.', async () => {
         const idb = await openMainIDB();
         await new Promise((resolve) => {
           const tx = idb.transaction(IDB_VIDEO_STORE, 'readwrite');
           tx.objectStore(IDB_VIDEO_STORE).delete(clientId);
           tx.oncomplete = () => resolve();
         });
         showToast('Caché local de video liberado (la nube no fue modificada).');
         renderVideoManagerList();
         refreshStorageMetrics(false);
      });
    };

    window.renderVideoManagerList = async function() {
      const container = document.getElementById('videoManagerList');
      refreshOfflineMapCacheStatus();
      if(!container) return;
      
      const idb = await openMainIDB();
      return new Promise((resolve) => {
        const tx = idb.transaction(IDB_VIDEO_STORE, 'readonly');
        const store = tx.objectStore(IDB_VIDEO_STORE);
        const req = store.getAll();
        const reqKeys = store.getAllKeys();

        req.onsuccess = () => {
          reqKeys.onsuccess = () => {
            const values = req.result || [];
            const keys = reqKeys.result || [];
            let html_list = '';
            
            if(keys.length === 0) {
              container.innerHTML = '<p class="text-xs text-slate-400 text-center py-4">No hay copias de videos en la caché local de este celular.</p>';
              const chk = document.getElementById('selectAllVideosCheck');
              if(chk) chk.checked = false;
              return resolve();
            }

            keys.forEach((clientId, idx) => {
              const c = appData.clients.find(x => x.id === clientId);
              const cName = c ? getClientNameParts(c).fullName : 'Cliente en caché';
              const file = values[idx];
              let sizeMB = 0;
              if (file && typeof file.size === 'number') sizeMB = (file.size / (1024*1024)).toFixed(1);
              else if (typeof file === 'string') sizeMB = (new Blob([file]).size / (1024*1024)).toFixed(1);

              html_list += `
                <div class="flex items-center justify-between gap-2 bg-slate-50 dark:bg-slate-800/80 p-2.5 rounded-xl border border-slate-200/80 dark:border-slate-700/80 transition">
                  <div class="flex items-center gap-2.5 min-w-0 flex-1 cursor-pointer" onclick="const cb=this.querySelector('.video-item-check'); cb.checked=!cb.checked; updateVideoSelectAllStatus();">
                    <input type="checkbox" value="${escapeHTML(clientId)}" class="video-item-check w-4 h-4 accent-indigo-600 rounded shrink-0 pointer-events-none" />
                    <div class="min-w-0">
                      <p class="font-bold text-xs text-slate-800 dark:text-slate-100 truncate">${escapeHTML(cName)}</p>
                      <p class="text-[10px] text-slate-500 dark:text-slate-400">${sizeMB} MB en caché local</p>
                    </div>
                  </div>
                  <div class="flex items-center gap-1.5 shrink-0">
                    <button type="button" onclick="playClientVideo('${escapeHTML(clientId)}')" class="p-1.5 bg-indigo-100 dark:bg-indigo-950/50 text-indigo-700 dark:text-indigo-400 hover:bg-indigo-200 rounded-lg transition" title="Ver video">
                      <i data-lucide="play" class="w-3.5 h-3.5"></i>
                    </button>
                    <button type="button" onclick="shareClientVideoWhatsApp('${escapeHTML(clientId)}')" class="p-1.5 bg-emerald-100 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-200 rounded-lg transition" title="Enviar WhatsApp">
                      <i data-lucide="send" class="w-3.5 h-3.5"></i>
                    </button>
                  </div>
                </div>
              `;
            });
            container.innerHTML = html_list;
            updateVideoSelectAllStatus();
            refreshIcons();
            resolve();
          };
        };
      });
    };

    window.toggleAllVideoSelection = function(el) {
      document.querySelectorAll('.video-item-check').forEach(cb => cb.checked = el.checked);
    };

    window.updateVideoSelectAllStatus = function() {
      const all = document.querySelectorAll('.video-item-check');
      const checked = document.querySelectorAll('.video-item-check:checked');
      const selectAll = document.getElementById('selectAllVideosCheck');
      if(selectAll) selectAll.checked = all.length > 0 && all.length === checked.length;
    };

    window.deleteSelectedVideos = function() {
      const checked = Array.from(document.querySelectorAll('.video-item-check:checked')).map(cb => cb.value);
      if(!checked.length) {
        showToast('Selecciona al menos un video en caché.', 'info');
        return;
      }
      askConfirmAction(`¿Limpiar ${checked.length} video(s) de la caché de este celular? Tus expedientes en la nube (R2) permanecerán intactos.`, async () => {
         const idb = await openMainIDB();
         await new Promise((resolve) => {
           const tx = idb.transaction(IDB_VIDEO_STORE, 'readwrite');
           const store = tx.objectStore(IDB_VIDEO_STORE);
           checked.forEach(id => store.delete(id));
           tx.oncomplete = () => resolve();
         });
         showToast(`Caché liberado (${checked.length} video(s) locales). La nube sigue intacta.`);
         renderVideoManagerList();
         refreshStorageMetrics(false);
      });
    };

    window.playClientVideo = async function(clientId) {
      const c = appData.clients.find(x => x.id === clientId);
      const rawVideo = await getClientVideoLocal(clientId);
      if (rawVideo) {
        const videoSrc = typeof rawVideo === 'string' ? rawVideo : (activeVideoObjectUrl = URL.createObjectURL(rawVideo));
        openLightbox(videoSrc, `Confirmación: ${c ? getClientNameParts(c).shortName : ''}`, true);
        return;
      }
      if (c && c.videoMediaId) {
        openLightbox(`/api/app/media/${c.videoMediaId}`, `Confirmación (R2): ${getClientNameParts(c).shortName}`, true);
        return;
      }
      showToast('Video no encontrado en este dispositivo ni en R2.', 'error');
    };

    /* ==================== MEDIDOR DE USO DE NUBE CLOUDFLARE (R2/D1) Y MEMORIA LOCAL ==================== */
    function formatBytesHuman(bytes) {
      if (!bytes || bytes <= 0) return '0 KB';
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
      return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
    }

    window.refreshStorageMetrics = async function(notify = false, btnEl = null) {
      if (btnEl) setButtonLoading(btnEl, true, 'Calculando...');
      try {
        const encoder = new TextEncoder();
        let photosBytes = 0;
        let docsBytes = 0;

        (appData.clients || []).forEach(c => {
          const clone = { ...c };
          delete clone.confirmationVideo;
          if (clone.photos) {
            Object.values(clone.photos).forEach(p => {
              if (typeof p === 'string' && p.startsWith('data:')) photosBytes += encoder.encode(p).length;
            });
            delete clone.photos;
          }
          docsBytes += encoder.encode(JSON.stringify(clone)).length + 64;
        });

        ['loans', 'payments', 'visits', 'trash'].forEach(col => {
          (appData[col] || []).forEach(item => {
            docsBytes += encoder.encode(JSON.stringify(item)).length + 64;
          });
        });

        const cloudR2Bytes = Number(appData.storageUsedBytes || photosBytes);
        const limitMb = Number(appData.storageLimitMb || getStoredUser()?.storageLimitMb || 500);
        const r2LimitBytes = limitMb * 1024 * 1024;
        const r2Pct = Math.min(100, (cloudR2Bytes / r2LimitBytes) * 100);
        const totalDocsCount =
          (appData.clients || []).length +
          (appData.loans || []).length +
          (appData.payments || []).length +
          (appData.visits || []).length +
          (appData.trash || []).length;

        const curUser = getStoredUser();
        const isAdminRole = curUser?.role === 'admin';
        const storageRowTitle = document.getElementById('storageRowTitle');
        const serverStorageBlock = document.getElementById('serverStorageBlock');
        const serverRecordsGrid = document.getElementById('serverRecordsGrid');
        const serverCollectorsEl = document.getElementById('serverCollectorsBreakdown');
        const fbUsageText = document.getElementById('fbUsageText');
        const fbUsageBar = document.getElementById('fbUsageBar');
        const fbBreakdownText = document.getElementById('fbBreakdownText');
        const fbDocsCountText = document.getElementById('fbDocsCountText');
        const headerBadge = document.getElementById('storageHeaderBadge');

        if (storageRowTitle) {
          storageRowTitle.textContent = isAdminRole ? 'Almacenamiento (Local / Servidor)' : 'Almacenamiento local';
        }
        if (serverStorageBlock) {
          serverStorageBlock.classList.toggle('hidden', !isAdminRole);
        }

        let serverSummary = null;
        if (isAdminRole && navigator.onLine && typeof cfRequest === 'function') {
          try {
            serverSummary = await cfRequest('/api/admin/storage-summary', { timeoutMs: 8000 });
          } catch {}
        }

        const srvMediaBytes = serverSummary ? Number(serverSummary.mediaBytes || 0) : cloudR2Bytes;
        const srvLimitMb = serverSummary ? Number(serverSummary.limitMb || limitMb) : limitMb;
        const srvLimitBytes = Math.max(1, srvLimitMb * 1024 * 1024);
        const srvPct = Math.min(100, (srvMediaBytes / srvLimitBytes) * 100);
        const srvMediaCount = serverSummary ? Number(serverSummary.mediaCount || 0) : 0;
        const srvRecords = serverSummary?.records || null;
        const srvTotalRecords = srvRecords
          ? (srvRecords.clients + srvRecords.loans + srvRecords.payments + srvRecords.visits + srvRecords.trash + srvRecords.gpsPoints + srvRecords.audits)
          : totalDocsCount;

        if (isAdminRole) {
          if (fbUsageText) {
            fbUsageText.textContent = `${formatBytesHuman(srvMediaBytes)} / ${srvLimitMb} MB (${srvPct < 0.1 && srvMediaBytes > 0 ? '<0.1' : srvPct.toFixed(1)}%)`;
          }
          if (fbUsageBar) {
            fbUsageBar.style.width = `${Math.max(srvMediaBytes > 0 ? 2 : 0, Math.min(100, srvPct))}%`;
            fbUsageBar.className = srvPct > 80
              ? 'h-full rounded-full bg-rose-500 transition-all duration-500'
              : srvPct > 55
                ? 'h-full rounded-full bg-amber-500 transition-all duration-500'
                : 'h-full rounded-full bg-emerald-500 transition-all duration-500';
          }
          if (fbBreakdownText) {
            fbBreakdownText.textContent = `Archivos: ${formatBytesHuman(srvMediaBytes)} (${srvMediaCount}) • Datos: ${formatBytesHuman(docsBytes)}`;
          }
          if (fbDocsCountText) {
            fbDocsCountText.textContent = `${srvTotalRecords} registros`;
          }
          if (serverRecordsGrid && srvRecords) {
            const pills = [
              ['Clientes', srvRecords.clients],
              ['Préstamos', srvRecords.loans],
              ['Pagos', srvRecords.payments],
              ['Visitas', srvRecords.visits],
              ['GPS', srvRecords.gpsPoints],
              ['Auditoría', srvRecords.audits],
            ];
            serverRecordsGrid.innerHTML = pills
              .map(([lbl, val]) => `<div class="rounded-xl bg-slate-100/80 dark:bg-white/[0.05] px-1.5 py-1.5"><p class="text-[9px] font-semibold text-slate-500 dark:text-slate-400">${lbl}</p><p class="text-[11px] font-black text-slate-900 dark:text-white tabular-nums">${val}</p></div>`)
              .join('');
          }
          if (serverCollectorsEl) {
            const cols = serverSummary?.collectors || [];
            if (cols.length) {
              serverCollectorsEl.innerHTML = `
                <p class="text-[10px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wide pt-1">Por cobrador</p>
                <div class="space-y-1.5 max-h-40 overflow-y-auto pr-0.5">
                  ${cols.map((col) => {
                    const colPct = Math.min(100, (Number(col.mediaBytes || 0) / srvLimitBytes) * 100);
                    return `
                      <div class="rounded-xl bg-slate-50 dark:bg-white/[0.04] border border-slate-200/70 dark:border-white/10 px-2.5 py-2 space-y-1">
                        <div class="flex items-center justify-between gap-2 text-[11px]">
                          <span class="font-bold text-slate-800 dark:text-slate-100 truncate">${escapeHTML(col.fullName)}</span>
                          <span class="font-extrabold text-emerald-600 dark:text-emerald-400 tabular-nums shrink-0">${formatBytesHuman(col.mediaBytes || 0)}</span>
                        </div>
                        <div class="flex items-center justify-between text-[9.5px] text-slate-500 dark:text-slate-400">
                          <span>${col.clientsCount} cliente${col.clientsCount === 1 ? '' : 's'} • ${col.activeLoansCount} créd. activos</span>
                          <span>${col.mediaCount} arch.</span>
                        </div>
                        <div class="w-full h-1 rounded-full bg-slate-200/80 dark:bg-white/10 overflow-hidden">
                          <div class="h-full rounded-full bg-emerald-500" style="width:${Math.max(col.mediaBytes > 0 ? 3 : 0, colPct)}%"></div>
                        </div>
                      </div>`;
                  }).join('')}
                </div>`;
            } else {
              serverCollectorsEl.innerHTML = '';
            }
          }
        }

        const totalFbBytes = photosBytes + docsBytes;

        const videoBytes = await getAllVideosSizeBytes();
        const localDataBytes = totalFbBytes + videoBytes;

        const localUsageText = document.getElementById('localUsageText');
        const localUsageBar = document.getElementById('localUsageBar');
        const localBreakdownText = document.getElementById('localBreakdownText');
        const localQuotaText = document.getElementById('localQuotaText');

        if (navigator.storage && navigator.storage.estimate) {
          try {
            const est = await navigator.storage.estimate();
            const browserUsed = est.usage || localDataBytes;
            const browserQuota = est.quota || (500 * 1024 * 1024);
            const localPct = Math.min(100, (browserUsed / browserQuota) * 100);
            if (localUsageText) localUsageText.textContent = `${formatBytesHuman(localDataBytes)} en app`;
            if (localUsageBar) localUsageBar.style.width = `${Math.max(localDataBytes > 0 ? 2 : 0, Math.min(100, localPct))}%`;
            if (localBreakdownText) localBreakdownText.textContent = `Datos + Fotos: ${formatBytesHuman(totalFbBytes)} • Videos: ${formatBytesHuman(videoBytes)}`;
            if (localQuotaText) localQuotaText.textContent = `Espacio libre disp.: ${formatBytesHuman(Math.max(0, browserQuota - browserUsed))}`;
            if (headerBadge) headerBadge.textContent = formatBytesHuman(localDataBytes);
          } catch (e) {
            if (localUsageText) localUsageText.textContent = formatBytesHuman(localDataBytes);
            if (headerBadge) headerBadge.textContent = formatBytesHuman(localDataBytes);
          }
        } else {
          if (localUsageText) localUsageText.textContent = formatBytesHuman(localDataBytes);
          if (localBreakdownText) localBreakdownText.textContent = `Datos + Fotos: ${formatBytesHuman(totalFbBytes)} • Videos: ${formatBytesHuman(videoBytes)}`;
          if (headerBadge) headerBadge.textContent = formatBytesHuman(localDataBytes);
        }

        if (notify) showToast('Uso de almacenamiento actualizado.');
      } finally {
        if (btnEl) setButtonLoading(btnEl, false);
      }
    };

    let activeKpiDrawer = null;
    let selectedClientIdForDetail = null;
    let expandedLoanIdInClientModal = null;
    let refinancingLoanId = null;
    let activePaymentLoanId = null;
    let tempUploadedPhotos = {};
    let todayAgendaFilter = 'pendientes';
    let currentClientFilter = 'todos';
    let currentLoansFilter = 'todos';
    let menuHistoryFilter = 'todo';
    let isFabOpen = false;
    let pendingConfirmCallback = null;
    let confirmCountdownTimer = null;

    const nowInit = new Date();
    let calYear = nowInit.getFullYear();
    let calMonth = nowInit.getMonth();
    let selectedCalendarDate = getLocalTodayStr();

    let mapInstance = null;
    let mapMarkersLayer = null;
    let routeLineLayer = null;
    let optimizedOrderIds = null;
    let skippedRouteClientIdsToday = new Set();
    let isMapExpanded = false;
    let isRouteActive = false;
    let currentRouteNextStop = null;
    let userGpsMarker = null;
    let userGpsCircle = null;
    let gpsWatchId = null;
    let lastUserCoords = null;

    let db = null;
    let isCloudConnected = false;
    let unsubscribers = [];
    const pendingSyncCols = new Set();

    let syncHistoryLog = loadSyncLog();
    let offlineQueue = loadOfflineQueue();
    let lastSyncTimestamp = null;
    let appData = { clients: [], loans: [], payments: [], visits: [], trash: [] };

    function refreshIcons() {
      if (window.lucide && typeof window.lucide.createIcons === 'function') {
        window.lucide.createIcons();
      }
    }

    let activeToastDismissTimer = null;

    function showToast(msg, type = 'success') {
      const container = document.getElementById('toastContainer');
      if (!container) return;
      if (activeToastDismissTimer) {
        clearTimeout(activeToastDismissTimer);
        activeToastDismissTimer = null;
      }
      container.innerHTML = '';
      const div = document.createElement('div');
      const dotColor = type === 'error'
        ? 'bg-rose-500'
        : type === 'info'
          ? 'bg-sky-500'
          : 'bg-emerald-500';
      div.className = 'lg-toast';
      div.innerHTML = `<span class="lg-toast-dot w-2 h-2 rounded-full ${dotColor} shrink-0"></span><span class="lg-toast-text truncate">${escapeHTML(msg)}</span>`;

      const dismissNow = () => {
        if (activeToastDismissTimer) {
          clearTimeout(activeToastDismissTimer);
          activeToastDismissTimer = null;
        }
        div.style.opacity = '0';
        div.style.transform = 'translateY(-8px) scale(0.94)';
        setTimeout(() => div.remove(), 240);
      };

      const scheduleDismiss = (ms) => {
        if (activeToastDismissTimer) clearTimeout(activeToastDismissTimer);
        activeToastDismissTimer = setTimeout(dismissNow, ms);
      };

      div.addEventListener('click', () => {
        if (div.classList.contains('toast-expanded')) {
          dismissNow();
        } else {
          div.classList.add('toast-expanded');
          scheduleDismiss(5000);
        }
      });

      container.appendChild(div);
      scheduleDismiss(4000);
    }

    function updateThemeIcon() {
      const isDark = document.documentElement.classList.contains('dark');
      const metaTheme = document.querySelector('meta[name="theme-color"]');
      if (metaTheme) metaTheme.setAttribute('content', isDark ? '#000000' : '#ffffff');
      const iconEl = document.getElementById('themeIcon');
      const lblEl = document.getElementById('themeLabelText');
      if (lblEl) lblEl.textContent = isDark ? 'Claro' : 'Oscuro';
      if (iconEl) {
        iconEl.setAttribute('data-lucide', isDark ? 'sun' : 'moon');
        refreshIcons();
      }
    }

    window.toggleDarkMode = function() {
      const isDark = document.documentElement.classList.toggle('dark');
      localStorage.setItem('prestafacil_theme', isDark ? 'dark' : 'light');
      updateThemeIcon();
      initGlassTransparency();
      if (typeof applyMapThemeStyle === 'function') {
        applyMapThemeStyle();
      }
      window.dispatchEvent(new CustomEvent('pf:themechange', { detail: { isDark } }));
    };

    function cleanTelHref(rawPhone) {
      const digits = String(rawPhone || '').replace(/\D/g, '');
      if (!digits) return '#';
      return 'tel:+' + (digits.startsWith('51') ? digits : '51' + digits);
    }

    function formatShortDateEs(dateStr) {
      if (!dateStr || typeof dateStr !== 'string') return '—';
      const parts = dateStr.split('-');
      if (parts.length !== 3) return dateStr;
      const dObj = parseLocalDate(dateStr);
      const days = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
      const months = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
      const dayName = days[dObj.getDay()] || '';
      const monthName = months[Math.max(0, Math.min(11, parseInt(parts[1], 10) - 1))] || '';
      return `(${dayName} ${parseInt(parts[2], 10)}) ${monthName}`;
    }

    /* ==================== PLANTILLAS DE MENSAJES WHATSAPP PERSONALIZABLES ==================== */
    const WA_TEMPLATES_KEY = 'prestafacil_wa_templates_v1';
    const DEFAULT_WA_TEMPLATES = {
      arrived: 'Hola {nombre}, ya estoy en tu dirección para coordinar tu cuota de hoy ({cuota}).',
      today: 'Hola {nombre}, te saludamos de Prestafácil para coordinar tu cuota de hoy ({cuota}).',
      overdue: 'Hola {nombre}, te saludamos de *Prestafácil*.\nTe recordamos amablemente que tienes *{cuotas_mora} cuota(s) atrasada(s)* por *{atraso}* (Saldo total: {saldo}).\nQuedamos atentos para coordinar tu pago hoy. ¡Muchas gracias!'
    };

    function getWaTemplates() {
      try {
        const raw = localStorage.getItem(WA_TEMPLATES_KEY);
        if (raw) return { ...DEFAULT_WA_TEMPLATES, ...JSON.parse(raw) };
      } catch (e) {}
      return { ...DEFAULT_WA_TEMPLATES };
    }

    function buildWaMessage(key, vars = {}) {
      const tpls = getWaTemplates();
      let text = tpls[key] || DEFAULT_WA_TEMPLATES[key] || '';
      Object.entries(vars).forEach(([k, v]) => {
        text = text.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v ?? ''));
      });
      return text;
    }

    function initWaTemplatesUI() {
      const tpls = getWaTemplates();
      const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
      setVal('waTplArrived', tpls.arrived);
      setVal('waTplToday', tpls.today);
      setVal('waTplOverdue', tpls.overdue);
    }

    window.saveWaTemplatesFromUI = function() {
      const payload = {
        arrived: (document.getElementById('waTplArrived')?.value || '').trim() || DEFAULT_WA_TEMPLATES.arrived,
        today: (document.getElementById('waTplToday')?.value || '').trim() || DEFAULT_WA_TEMPLATES.today,
        overdue: (document.getElementById('waTplOverdue')?.value || '').trim() || DEFAULT_WA_TEMPLATES.overdue
      };
      try { localStorage.setItem(WA_TEMPLATES_KEY, JSON.stringify(payload)); } catch (e) {}
    };

    window.resetWaTemplatesDefault = function() {
      askConfirmAction('¿Restaurar los mensajes de WhatsApp a sus textos predeterminados?', () => {
        try { localStorage.removeItem(WA_TEMPLATES_KEY); } catch (e) {}
        initWaTemplatesUI();
        showToast('Mensajes de WhatsApp restaurados.');
      });
    };

    function loadSyncLog() {
      try {
        const raw = localStorage.getItem(SYNC_LOG_KEY);
        if (raw) return JSON.parse(raw);
      } catch (e) {}
      return [];
    }

    function addSyncLog(action, status = 'ok') {
      const now = new Date();
      const time = now.toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const date = getLocalTodayStr();
      syncHistoryLog.unshift({ time, date, action, status });
      if (syncHistoryLog.length > 25) syncHistoryLog = syncHistoryLog.slice(0, 25);
      if (status === 'ok') lastSyncTimestamp = `${date} ${time}`;
      try { localStorage.setItem(SYNC_LOG_KEY, JSON.stringify(syncHistoryLog)); } catch (e) {}
    }

    function loadOfflineQueue() {
      try {
        const raw = localStorage.getItem(OFFLINE_QUEUE_KEY);
        if (raw) return JSON.parse(raw);
      } catch (e) {}
      return [];
    }

    function saveOfflineQueue() {
      try {
        localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(offlineQueue));
      } catch (e) {}
    }

    function sanitizeForCloud(colName, item) {
      if (!item || typeof item !== 'object') return item;
      const clean = { ...item };
      delete clean.confirmationVideo;
      delete clean.video;
      delete clean.videoDataUrl;
      return clean;
    }

    function enqueueOfflineOp(op, colName, id, item = null) {
      const cloudSafeItem = item ? sanitizeForCloud(colName, item) : null;
      const mutationId = item?.mutationId || `mut_${colName}_${id}_${Date.now()}`;
      offlineQueue = offlineQueue.filter(entry => !(entry.colName === colName && entry.id === id && entry.op === op));
      offlineQueue.push({ op, colName, id, mutationId, item: cloudSafeItem, ts: Date.now() });
      saveOfflineQueue();
    }

    function getEmptyState() {
      return { clients: [], loans: [], payments: [], visits: [], trash: [], storageUsedBytes: 0, storageLimitMb: 500 };
    }

    function sanitizeLoadedState(parsed) {
      const SIXTY_DAYS_MS = 60 * 24 * 60 * 60 * 1000;
      const nowTs = Date.now();
      const validTrash = (parsed.trash || []).filter(item => (nowTs - (item.deletedAt || nowTs)) < SIXTY_DAYS_MS);
      const cleanClients = (parsed.clients || []).map(c => sanitizeForCloud('clients', c));
      const clientIdSet = new Set(cleanClients.map(c => c.id));
      const cleanLoans = (parsed.loans || []).filter(l => clientIdSet.has(l.clientId));
      const cleanPayments = (parsed.payments || []).filter(p => clientIdSet.has(p.clientId));
      const cleanVisits = (parsed.visits || []).filter(v => clientIdSet.has(v.clientId));
      return {
        clients: cleanClients,
        loans: cleanLoans,
        payments: cleanPayments,
        visits: cleanVisits,
        trash: validTrash,
        storageUsedBytes: Number(parsed.storageUsedBytes || 0),
        storageLimitMb: Number(parsed.storageLimitMb || 500)
      };
    }

    async function initLocalDatabase() {
      const idbData = await readStateFromIDB();
      if (idbData && Array.isArray(idbData.clients)) {
        appData = sanitizeLoadedState(idbData);
        return;
      }
      appData = getEmptyState();
      await writeStateToIDB(appData);
    }

    async function saveLocal() {
      const ok = await writeStateToIDB(appData);
      if (!ok) {
        showToast('Error al guardar en la base de datos local.', 'error');
      }
    }

    function purgeOrphanRecords() {
      const validClientIds = new Set((appData.clients || []).map(c => c.id));
      appData.loans = (appData.loans || []).filter(l => validClientIds.has(l.clientId));
      appData.payments = (appData.payments || []).filter(p => validClientIds.has(p.clientId));
      appData.visits = (appData.visits || []).filter(v => validClientIds.has(v.clientId));
    }

    let isFlushingQueue = false;
    let isSyncingCloud = false;

    async function flushOfflineQueue() {
      if (isFlushingQueue || !hasActiveSession() || !navigator.onLine || !offlineQueue.length) return;
      isFlushingQueue = true;
      try {
        const batchCopy = [...offlineQueue];
        for (const entry of batchCopy) {
          try {
            const mutId = entry.mutationId || entry.item?.mutationId || `mut_${entry.colName}_${entry.id}_${entry.ts || Date.now()}`;
            await pushCloudMutation(entry.op, entry.colName, entry.id, entry.item, mutId);
            offlineQueue = offlineQueue.filter(x => !(x.colName === entry.colName && x.id === entry.id && x.ts === entry.ts));
            saveOfflineQueue();
            if (!offlineQueue.some(x => x.colName === entry.colName)) {
              pendingSyncCols.delete(entry.colName);
            }
            addSyncLog('Cola offline subida a Cloudflare D1', 'ok');
          } catch (err) {
            if (err && (err.status === 400 || err.status === 403 || err.status === 404 || err.status === 409)) {
              offlineQueue = offlineQueue.filter(x => !(x.colName === entry.colName && x.id === entry.id && x.ts === entry.ts));
              saveOfflineQueue();
              addSyncLog(`Operación omitida (${err.message})`, 'error');
            } else {
              console.warn('Reintentará subir cola offline:', err);
            }
          }
        }
        updateCloudUI(isCloudConnected);
      } finally {
        isFlushingQueue = false;
      }
    }

    async function syncDoc(colName, item, op = 'set') {
      if (item && !item.mutationId && (colName === 'payments' || colName === 'clients' || colName === 'loans' || colName === 'visits')) {
        item.mutationId = `mut_${colName}_${item.id}`;
      }
      await saveLocal();
      const cloudPayload = sanitizeForCloud(colName, item);
      const labels = { clients: 'Cliente', loans: 'Préstamo', payments: 'Pago', visits: 'Visita', trash: 'Papelera' };
      const lbl = labels[colName] || colName;
      enqueueOfflineOp(op, colName, cloudPayload.id, cloudPayload);

      if (!navigator.onLine || !hasActiveSession()) {
        addSyncLog(`${lbl} guardado en cola offline`, 'offline');
        updateCloudUI(isCloudConnected);
        return { ok: true, queued: true };
      }

      try {
        const res = await pushCloudMutation(op, colName, cloudPayload.id, item, item.mutationId || `mut_${colName}_${cloudPayload.id}`);
        offlineQueue = offlineQueue.filter(x => !(x.colName === colName && x.id === cloudPayload.id && x.op === op));
        saveOfflineQueue();
        if (!offlineQueue.some(x => x.colName === colName)) {
          pendingSyncCols.delete(colName);
        }
        await saveLocal();
        addSyncLog(`${lbl} sincronizado con Cloudflare D1`, 'ok');
        isCloudConnected = true;
        updateCloudUI(true);
        if (colName === 'loans' && res?.requiresApproval) {
          showToast('Préstamo enviado a aprobación del Administrador (supera tu tope autónomo).', 'info');
        }
        return { ok: true, res };
      } catch (err) {
        if (err && (err.status === 400 || err.status === 403 || err.status === 409)) {
          offlineQueue = offlineQueue.filter(x => !(x.colName === colName && x.id === cloudPayload.id && x.op === op));
          saveOfflineQueue();
          showToast(err.message || `Error guardando ${lbl}`, 'error');
          addSyncLog(`${lbl}: ${err.message}`, 'error');
          updateCloudUI(isCloudConnected);
          return { ok: false, rejected: true, status: err.status, error: err.message, data: err.data };
        } else {
          addSyncLog(`${lbl} guardado en cola para subir`, 'offline');
        }
        updateCloudUI(isCloudConnected);
        return { ok: true, queued: true };
      }
    }

    async function removeCloudDoc(colName, id) {
      await saveLocal();
      if (colName === 'trash') return;
      enqueueOfflineOp('delete', colName, id, null);
      if (!navigator.onLine || !getToken()) {
        addSyncLog('Eliminación guardada en cola offline', 'offline');
        updateCloudUI(isCloudConnected);
        return;
      }
      try {
        await pushCloudMutation('delete', colName, id, null);
        offlineQueue = offlineQueue.filter(x => !(x.colName === colName && x.id === id));
        saveOfflineQueue();
        addSyncLog('Registro archivado/eliminado en D1', 'ok');
        updateCloudUI(true);
      } catch (err) {
        if (err && (err.status === 400 || err.status === 403 || err.status === 404)) {
          offlineQueue = offlineQueue.filter(x => !(x.colName === colName && x.id === id));
          saveOfflineQueue();
          if (err.status === 403) {
            showToast(err.message, 'error');
            await syncFromCloudflare(false);
          }
        }
      }
    }

    let cloudSyncPollTimer = null;

    let lastSyncModifiedEpoch = 0;

    async function syncFromCloudflare(showToastOnDone = false) {
      if (isSyncingCloud) return false;
      const user = getStoredUser();
      if (!hasActiveSession() || !user || user.role === 'superadmin') return false;
      if (!navigator.onLine) {
        updateCloudUI(false);
        return false;
      }
      isSyncingCloud = true;
      try {
        if (offlineQueue.length > 0) {
          await flushOfflineQueue();
        }
        const canIncremental = !showToastOnDone && lastSyncModifiedEpoch > 0 && offlineQueue.length === 0 && (appData?.clients?.length || appData?.loans?.length);
        const todayStr = getLocalTodayStr();
        const syncPath = canIncremental
          ? `/api/app/sync?since=${encodeURIComponent(lastSyncModifiedEpoch)}&sinceDay=${encodeURIComponent(todayStr)}`
          : '/api/app/sync';
        const trashPath = user.role === 'admin' ? '/api/admin/trash' : '/api/app/trash';

        const syncRes = await cfRequest(syncPath, { timeoutMs: 7000 });
        if (syncRes && syncRes.unchanged === true) {
          isCloudConnected = true;
          lastSyncTimestamp = `${todayStr} ${getPeruTimeStr()}`;
          updateCloudUI(true);
          return true;
        }

        const trashRes = await cfRequest(trashPath, { timeoutMs: 7000 }).catch(() => null);
        const mapped = mapD1SyncToAppData(syncRes, trashRes, appData?.clients || []);
        if (mapped.lastModified) lastSyncModifiedEpoch = mapped.lastModified;

        // Preserve any locally-queued mutations not yet flushed
        const pendingDels = new Set(offlineQueue.filter(q => q.op === 'delete').map(q => `${q.colName}:${q.id}`));
        ['clients', 'loans', 'payments', 'visits'].forEach(col => {
          let list = (mapped[col] || []).filter(x => !pendingDels.has(`${col}:${x.id}`));
          const pendingSets = offlineQueue.filter(q => q.colName === col && (q.op === 'set' || q.op === 'patch') && q.item).map(q => q.item);
          pendingSets.forEach(ps => {
            list = list.filter(x => x.id !== ps.id);
            list.unshift(ps);
          });
          mapped[col] = list;
        });

        appData = mapped;
        db = true;
        isCloudConnected = true;
        lastSyncTimestamp = `${todayStr} ${getPeruTimeStr()}`;
        await saveLocal();
        updateCloudUI(true);
        renderAll();
        if (showToastOnDone) showToast('Sincronizado con Cloudflare D1.');
        return true;
      } catch (err) {
        console.warn('Error sincronizando con Cloudflare Worker:', err);
        isCloudConnected = false;
        updateCloudUI(false);
        return false;
      } finally {
        isSyncingCloud = false;
      }
    }

    function startCloudAutoSyncLoop() {
      if (cloudSyncPollTimer) clearInterval(cloudSyncPollTimer);
      cloudSyncPollTimer = setInterval(() => {
        if (document.visibilityState === 'visible' && navigator.onLine && getToken()) {
          const u = getStoredUser();
          if (u && u.role !== 'superadmin' && !isAppLockedFlag()) {
            syncFromCloudflare(false);
          }
        }
      }, 60000);
    }

    function updateCloudUI(connected) {
      const btn = document.getElementById('cloudStatusBtn');
      const dot = document.getElementById('cloudDot');
      const txt = document.getElementById('cloudText');
      const online = navigator.onLine;
      const hasPending = pendingSyncCols.size > 0 || offlineQueue.length > 0;

      document.getElementById('offlineBanner').classList.toggle('hidden', online);

      if (connected && online && !hasPending) {
        btn.className = 'px-2 py-1 rounded-full text-[11px] font-bold text-emerald-700 dark:text-emerald-300 flex items-center gap-1.5 transition';
        dot.className = 'w-2 h-2 rounded-full bg-emerald-500';
        txt.textContent = 'Sinc. OK';
      } else if (connected && online && hasPending) {
        btn.className = 'px-2 py-1 rounded-full text-[11px] font-bold text-amber-700 dark:text-amber-300 flex items-center gap-1.5 transition';
        dot.className = 'w-2 h-2 rounded-full bg-amber-500 animate-pulse';
        txt.textContent = 'Sinc...';
      } else if (!online && db) {
        btn.className = 'px-2 py-1 rounded-full text-[11px] font-bold text-amber-700 dark:text-amber-300 flex items-center gap-1.5 transition';
        dot.className = 'w-2 h-2 rounded-full bg-amber-500 animate-pulse';
        txt.textContent = hasPending ? 'En cola' : 'Offline';
      } else {
        btn.className = 'px-2 py-1 rounded-full text-[11px] font-bold text-rose-600 dark:text-rose-300 flex items-center gap-1.5 transition';
        dot.className = 'w-2 h-2 rounded-full bg-rose-500 animate-pulse';
        txt.textContent = online ? 'Local' : 'Offline';
      }
    }

    window.addEventListener('online', async () => {
      addSyncLog('Conexión a internet restaurada', 'ok');
      await flushOfflineQueue();
      if (hasActiveSession() && getStoredUser()?.role !== 'superadmin' && !isAppLockedFlag()) {
        await syncFromCloudflare(false).catch(() => {});
      }
      updateCloudUI(isCloudConnected);
    });
    window.addEventListener('offline', () => {
      updateCloudUI(isCloudConnected);
      addSyncLog('Sin conexión a internet', 'offline');
    });

    /* ==================== LENTE ÓPTICA TIPO LUPA (1 TOQUE - ESTILO WHATSAPP iOS 26) ==================== */
    const TAB_ORDER = ['inicio', 'clientes', 'prestamos', 'mapa'];
    const DOCK_SLOTS = ['inicio', 'clientes', 'prestamos', 'mapa', 'buscar'];

    function triggerDockHeartbeat(slotName = null) {
      // Sin pálpito en la barra del Dock; mantiene únicamente la animación suave del icono al cambiar
      if (slotName) {
        const btn = document.getElementById('nav-' + slotName);
        if (btn) {
          btn.style.transform = 'scale(1.12)';
          setTimeout(() => { btn.style.transform = ''; }, 200);
        }
      }
    }

    function positionNavGlassLens(slotName, triggerSquish = true) {
      const idx = DOCK_SLOTS.indexOf(slotName);
      const lens = document.getElementById('navGlassLens');
      if (!lens || idx === -1) return;
      lens.classList.remove('lens-loupe', 'lens-dragging');
      lens.style.transform = `translateX(${idx * 100}%) scale(1, 1)`;
      if (triggerSquish) {
        lens.classList.remove('lens-squish');
        void lens.offsetWidth;
        lens.classList.add('lens-squish');
      }
    }

    function initLiquidGlassDockGesture() {
      const nav = document.getElementById('mainGlassNav');
      const lens = document.getElementById('navGlassLens');
      if (!nav || !lens) return;

      let isPressing = false;
      let startX = 0;
      let hasMoved = false;

      const getSlotFromClientX = (clientX) => {
        const rect = nav.getBoundingClientRect();
        const innerLeft = rect.left + 4;
        const innerW = Math.max(1, rect.width - 8);
        const ratio = Math.max(0, Math.min(0.9999, (clientX - innerLeft) / innerW));
        const targetIdx = Math.floor(ratio * 5);
        return { targetIdx, targetSlot: DOCK_SLOTS[targetIdx] || 'inicio', rect, innerLeft, innerW };
      };

      const moveLoupeTo = (clientX, dragging) => {
        const { targetSlot, innerLeft, innerW } = getSlotFromClientX(clientX);
        const tabW = innerW / 5;
        const relX = Math.max(0, Math.min(innerW - tabW, clientX - innerLeft - tabW / 2));
        lens.classList.toggle('lens-dragging', dragging);
        lens.classList.add('lens-loupe');
        lens.style.transform = `translateX(${relX}px) scale(1.09, 1.05)`;
        if (dragging && targetSlot !== 'buscar' && currentActiveTab !== targetSlot) {
          switchTab(targetSlot, false);
        }
      };

      nav.addEventListener('pointerdown', (e) => {
        isPressing = true;
        hasMoved = false;
        startX = e.clientX;
        nav.classList.add('dock-pressing');
        triggerHaptic(10);
        if (nav.setPointerCapture && e.pointerId !== undefined) {
          try { nav.setPointerCapture(e.pointerId); } catch (err) {}
        }
        moveLoupeTo(e.clientX, false);
      }, { passive: true });

      nav.addEventListener('pointermove', (e) => {
        if (!isPressing) return;
        if (Math.abs(e.clientX - startX) > 6) hasMoved = true;
        moveLoupeTo(e.clientX, hasMoved);
      }, { passive: true });

      const finishPress = (e) => {
        if (!isPressing) return;
        isPressing = false;
        nav.classList.remove('dock-pressing');
        lens.classList.remove('lens-dragging', 'lens-loupe');

        const clientX = (e && typeof e.clientX === 'number') ? e.clientX : startX;
        const { targetSlot } = getSlotFromClientX(clientX);
        triggerDockHeartbeat(targetSlot);

        if (targetSlot === 'buscar') {
          openUniversalSearchModal();
        } else {
          switchTab(targetSlot, true);
        }
      };

      nav.addEventListener('pointerup', finishPress, { passive: true });
      nav.addEventListener('pointercancel', () => {
        isPressing = false;
        nav.classList.remove('dock-pressing');
        lens.classList.remove('lens-dragging', 'lens-loupe');
        positionNavGlassLens(currentActiveTab || 'inicio', false);
      }, { passive: true });
    }

    /* ==================== CIERRE DE MODALES CON ANIMACIÓN DE RETRACCIÓN ==================== */
    window.closeModal = function(id) {
      const el = document.getElementById(id);
      if (!el || el.classList.contains('hidden')) return;
      const card = el.firstElementChild;
      if (card && el.dataset.anchorX && el.dataset.anchorY) {
        const rect = card.getBoundingClientRect();
        const ox = parseFloat(el.dataset.anchorX) - rect.left;
        const oy = parseFloat(el.dataset.anchorY) - rect.top;
        card.style.setProperty('--modal-origin-x', `${ox}px`);
        card.style.setProperty('--modal-origin-y', `${oy}px`);
      }
      el.classList.add('modal-closing');
      setTimeout(() => {
        el.classList.add('hidden');
        el.classList.remove('modal-closing');
        if (id === 'modalUniversalSearch') {
          positionNavGlassLens(currentActiveTab || 'inicio', true);
        }
        if (id === 'modalClientDetail') {
          selectedClientIdForDetail = null;
          if (activeVideoObjectUrl) {
            URL.revokeObjectURL(activeVideoObjectUrl);
            activeVideoObjectUrl = null;
          }
        }
        unlockBodyIfNoModals();
      }, 250);
    };

    window.askConfirmAction = function(message, callback, delaySeconds = 0) {
      document.getElementById('confirmActionMessage').textContent = message;
      pendingConfirmCallback = callback;
      const yesBtn = document.getElementById('confirmActionYesBtn');
      if (confirmCountdownTimer) {
        clearInterval(confirmCountdownTimer);
        confirmCountdownTimer = null;
      }

      if (delaySeconds > 0) {
        let remaining = delaySeconds;
        yesBtn.disabled = true;
        yesBtn.classList.add('opacity-50', 'cursor-not-allowed');
        yesBtn.textContent = `Espera (${remaining}s)...`;
        confirmCountdownTimer = setInterval(() => {
          remaining--;
          if (remaining <= 0) {
            clearInterval(confirmCountdownTimer);
            confirmCountdownTimer = null;
            yesBtn.disabled = false;
            yesBtn.classList.remove('opacity-50', 'cursor-not-allowed');
            yesBtn.textContent = 'Sí, confirmar';
          } else {
            yesBtn.textContent = `Espera (${remaining}s)...`;
          }
        }, 1000);
      } else {
        yesBtn.disabled = false;
        yesBtn.classList.remove('opacity-50', 'cursor-not-allowed');
        yesBtn.textContent = 'Sí, confirmar';
      }

      openModalAtOrigin('modalConfirmAction');
      refreshIcons();
    };

    document.getElementById('confirmActionYesBtn').addEventListener('click', async () => {
      if (confirmCountdownTimer) return;
      const yesBtn = document.getElementById('confirmActionYesBtn');
      if (typeof pendingConfirmCallback === 'function') {
        setButtonLoading(yesBtn, true, 'Procesando...');
        try {
          await pendingConfirmCallback();
          pendingConfirmCallback = null;
          closeModal('modalConfirmAction');
        } finally {
          setButtonLoading(yesBtn, false);
        }
      } else {
        closeModal('modalConfirmAction');
      }
    });

    // v1.0.0.12: Escape cierra la ventana flotante superior abierta
    document.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Escape') return;
      const openModals = Array.from(document.querySelectorAll('.fixed[id^="modal"], #cfEditSheet'))
        .filter((el) => !el.classList.contains('hidden') && !el.classList.contains('modal-closing'));
      if (!openModals.length) return;
      openModals.sort((a, b) => (parseInt(getComputedStyle(b).zIndex, 10) || 0) - (parseInt(getComputedStyle(a).zIndex, 10) || 0));
      const top = openModals[0];
      if (top.id === 'modalClientForm' && typeof requestCloseClientForm === 'function') requestCloseClientForm();
      else if (top.id === 'modalKpiDetail' && typeof closeKpiDetail === 'function') closeKpiDetail();
      else if (top.id === 'cfEditSheet') { top.classList.add('hidden'); unlockBodyIfNoModals(); }
      else if (top.id === 'modalAdminCollectorDetail') { top.classList.add('hidden'); unlockBodyIfNoModals(); }
      else closeModal(top.id);
    });

    /* ==================== MENÚ FLOTANTE (+) CON APERTURA Y RETRACCIÓN ==================== */
    let fabCloseTimer = null;

    window.toggleFabMenu = function() {
      if (isFabOpen) {
        closeFabMenu();
      } else {
        if (fabCloseTimer) {
          clearTimeout(fabCloseTimer);
          fabCloseTimer = null;
        }
        isFabOpen = true;
        const menu = document.getElementById('fabMenuItems');
        const backdrop = document.getElementById('fabBackdrop');
        menu.classList.remove('hidden', 'fab-closing');
        backdrop.classList.remove('hidden', 'closing');
        const icon = document.getElementById('fabMainIcon');
        if (icon) icon.style.transform = 'rotate(45deg)';
      }
    };

    window.closeFabMenu = function() {
      if (!isFabOpen) return;
      isFabOpen = false;
      const menu = document.getElementById('fabMenuItems');
      const backdrop = document.getElementById('fabBackdrop');
      const icon = document.getElementById('fabMainIcon');
      if (icon) icon.style.transform = 'rotate(0deg)';
      menu.classList.add('fab-closing');
      backdrop.classList.add('closing');
      fabCloseTimer = setTimeout(() => {
        menu.classList.add('hidden');
        menu.classList.remove('fab-closing');
        backdrop.classList.add('hidden');
        backdrop.classList.remove('closing');
        fabCloseTimer = null;
      }, 240);
    };

    window.handleMainFabClick = function() {
      toggleFabMenu();
    };

    window.openLoanStatusModal = function(statusFilter) {
      const titleMap = {
        todos: 'Todos los Préstamos',
        activo: 'Préstamos Activos',
        pagado: 'Préstamos Pagados',
        refinanciado: 'Préstamos Refinanciados'
      };
      const matches = appData.loans.filter(l => {
        const hasClient = appData.clients.some(c => c.id === l.clientId);
        if (!hasClient) return false;
        return statusFilter === 'todos' || l.status === statusFilter;
      });
      document.getElementById('loanStatusModalTitle').textContent = titleMap[statusFilter] || 'Préstamos';
      document.getElementById('loanStatusModalSubtitle').textContent = `${matches.length} préstamo(s) encontrados`;

      const bodyEl = document.getElementById('loanStatusModalBody');
      if (!matches.length) {
        bodyEl.innerHTML = '<p class="text-slate-400 text-center py-6">No hay préstamos en este estado.</p>';
      } else {
        bodyEl.innerHTML = matches.map(l => {
          const c = appData.clients.find(x => x.id === l.clientId);
          const m = getLoanMetrics(l);
          return `
            <div class="bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 rounded-2xl p-3 space-y-2">
              <div class="flex items-center justify-between gap-2">
                <div class="min-w-0">
                  <p class="font-bold text-slate-800 dark:text-slate-100 truncate">${escapeHTML(getClientNameParts(c).fullName)}</p>
                  <p class="text-[10px] text-slate-500 dark:text-slate-400">Cuota: ${money(l.dailyQuota)}/d • Avance: ${m.paidQuotasFull}/24 • Saldo: <b class="text-rose-600 dark:text-rose-400">${money(m.remaining)}</b></p>
                </div>
                <span class="text-[10px] font-bold uppercase px-2 py-0.5 rounded bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 shrink-0">${escapeHTML(l.status)}</span>
              </div>
              <div class="flex flex-wrap gap-1.5 justify-end">
                <button type="button" onclick="closeModal('modalLoanStatusDetail'); openClientDetail('${escapeHTML(l.clientId)}', '${escapeHTML(l.id)}')"
                  class="px-2.5 py-1 bg-slate-900 dark:bg-slate-700 text-white rounded-lg text-[11px] font-bold">Ver Ficha</button>
                ${l.status === 'activo' ? `
                  <button type="button" onclick="closeModal('modalLoanStatusDetail'); openPaymentModal('${escapeHTML(l.id)}')"
                    class="px-2.5 py-1 bg-emerald-600 text-white rounded-lg text-[11px] font-bold">Cobrar</button>
                  <button type="button" onclick="closeModal('modalLoanStatusDetail'); openRefinanceModal('${escapeHTML(l.id)}')"
                    class="px-2.5 py-1 bg-amber-500 text-white rounded-lg text-[11px] font-bold">Refinanciar</button>
                ` : ''}
              </div>
            </div>
          `;
        }).join('');
      }

      openModalAtOrigin('modalLoanStatusDetail');
      refreshIcons();
    };

    window.openQuotaCellModal = function(loanId, quotaIndex) {
      const loan = appData.loans.find(l => l.id === loanId);
      if (!loan) return;
      const client = appData.clients.find(c => c.id === loan.clientId);
      const m = getLoanMetrics(loan);
      const slot = m.quotaSlots[quotaIndex] || {
        quotaNum: quotaIndex + 1,
        dueDate: m.schedule[quotaIndex] || loan.startDate,
        status: 'future',
        payment: null
      };
      const quotaNum = slot.quotaNum;
      const quotaDate = slot.dueDate;
      const quotaDateHuman = formatShortDateEs(quotaDate);
      const matchedPay = slot.payment;

      document.getElementById('quotaActionTitle').textContent = `Cuota #${quotaNum} / 24 — ${getClientNameParts(client).fullName}`;
      document.getElementById('quotaActionDate').textContent = `Programada: ${quotaDateHuman} • Cuota: ${money(loan.dailyQuota)}`;

      const loanPayments = appData.payments.filter(p => p.loanId === loan.id);
      let html = '';

      if (matchedPay) {
        const payDateHuman = formatShortDateEs(matchedPay.date);
        const receiptDataUrl = generateVisualReceiptDataUrl({
          clientName: getClientNameParts(client).fullName,
          dni: client?.dni || '',
          date: matchedPay.date,
          time: matchedPay.time || '',
          amount: matchedPay.amount,
          method: matchedPay.method,
          paidQuotas: m.paidQuotasFull,
          remaining: m.remaining,
          note: matchedPay.note || ''
        });
        lastTicketDataUrl = receiptDataUrl;
        lastTicketPayload = {
          clientPhone: client?.phone || '',
          clientName: getClientNameParts(client).fullName,
          date: matchedPay.date,
          time: matchedPay.time || '',
          amount: matchedPay.amount,
          method: matchedPay.method,
          paidQuotas: m.paidQuotasFull,
          remaining: m.remaining,
          note: matchedPay.note || ''
        };

        const statusBadge = slot.status === 'paid_late'
          ? `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/20 text-amber-700 dark:text-amber-300">Pagado con atraso (${payDateHuman})</span>`
          : `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-700 dark:text-emerald-300">Pagado puntual (${payDateHuman})</span>`;

        html += `
          <div class="flex items-center justify-between gap-2">${statusBadge}</div>

          <div class="rounded-2xl overflow-hidden border border-slate-200/80 dark:border-white/15 shadow-sm bg-slate-950">
            <img src="${receiptDataUrl}" alt="Comprobante Cuota #${quotaNum}" class="w-full max-h-64 object-contain mx-auto block cursor-pointer"
              onclick="openLightbox(this.src, 'Comprobante Cuota #${quotaNum}', false)" />
          </div>

          <button type="button" onclick="shareTicketUnifiedWhatsApp(this)"
            class="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold py-2.5 px-3 rounded-full text-xs flex items-center justify-center gap-1.5 shadow-sm">
            <i data-lucide="send" class="w-3.5 h-3.5"></i> Enviar Comprobante por WhatsApp
          </button>

          <!-- Editor para corregir errores de fecha, monto o medio en días pasados -->
          <div class="rounded-2xl border border-slate-200/80 dark:border-white/10 p-3 bg-slate-50/80 dark:bg-white/[0.04] space-y-2">
            <button type="button" onclick="document.getElementById('editPayBox-${escapeHTML(matchedPay.id)}').classList.toggle('hidden')"
              class="w-full flex items-center justify-between text-left font-bold text-[11px] text-slate-700 dark:text-slate-200">
              <span class="flex items-center gap-1.5"><i data-lucide="pencil" class="w-3.5 h-3.5 text-amber-500"></i> Corregir fecha, monto o medio de pago</span>
              <i data-lucide="chevron-down" class="w-3.5 h-3.5 text-slate-400"></i>
            </button>
            <div id="editPayBox-${escapeHTML(matchedPay.id)}" class="hidden pt-2 border-t border-slate-200/60 dark:border-white/10 space-y-2">
              <div class="grid grid-cols-2 gap-2">
                <div>
                  <label class="text-[10px] font-bold text-slate-500">Fecha real del pago</label>
                  <input type="date" id="editPayDate-${escapeHTML(matchedPay.id)}" value="${escapeHTML(matchedPay.date)}"
                    class="w-full mt-0.5 px-2.5 py-1.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs dark:text-white" />
                </div>
                <div>
                  <label class="text-[10px] font-bold text-slate-500">Monto (S/)</label>
                  <input type="number" step="0.50" min="0.5" id="editPayAmt-${escapeHTML(matchedPay.id)}" value="${Number(matchedPay.amount).toFixed(2)}"
                    class="w-full mt-0.5 px-2.5 py-1.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs font-bold dark:text-white" />
                </div>
              </div>
              <div class="grid grid-cols-2 gap-2">
                <div>
                  <label class="text-[10px] font-bold text-slate-500">Medio</label>
                  <select id="editPayMethod-${escapeHTML(matchedPay.id)}"
                    class="w-full mt-0.5 px-2.5 py-1.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs dark:text-white">
                    <option value="Efectivo" ${matchedPay.method === 'Efectivo' ? 'selected' : ''}>Efectivo</option>
                    <option value="Yape" ${matchedPay.method === 'Yape' ? 'selected' : ''}>Yape</option>
                    <option value="Plin" ${matchedPay.method === 'Plin' ? 'selected' : ''}>Plin</option>
                  </select>
                </div>
                <div>
                  <label class="text-[10px] font-bold text-slate-500">Nota</label>
                  <input type="text" id="editPayNote-${escapeHTML(matchedPay.id)}" value="${escapeHTML(matchedPay.note || '')}" placeholder="Opcional"
                    class="w-full mt-0.5 px-2.5 py-1.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-xs dark:text-white" />
                </div>
              </div>
              <div class="flex gap-2 pt-1">
                <button type="button" onclick="saveEditedPayment('${escapeHTML(matchedPay.id)}', '${escapeHTML(loan.id)}', ${quotaIndex})"
                  class="flex-1 bg-indigo-600 hover:bg-indigo-700 text-white font-bold py-2 rounded-full text-[11px]">
                  Guardar Corrección
                </button>
                <button type="button" onclick="closeModal('modalQuotaAction'); annulPayment('${escapeHTML(matchedPay.id)}')"
                  class="px-3 py-2 bg-rose-600 hover:bg-rose-700 text-white font-bold rounded-full text-[11px]">
                  Anular
                </button>
              </div>
            </div>
          </div>
        `;
      } else {
        const statusDesc = slot.status === 'overdue'
          ? '<span class="text-rose-600 dark:text-rose-400 font-bold">En mora (vencida)</span>'
          : slot.status === 'due_today'
            ? '<span class="text-amber-600 dark:text-amber-400 font-bold">Vence hoy</span>'
            : '<b>Pendiente programada</b>';
        html += `
          <div class="bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl p-3 space-y-1">
            <p class="text-slate-700 dark:text-slate-200">Estado: ${statusDesc}</p>
            <p class="text-[11px] text-slate-500 dark:text-slate-400">Saldo restante del préstamo: <b class="text-rose-600 dark:text-rose-400">${money(m.remaining)}</b></p>
          </div>
        `;
        if (loan.status === 'activo') {
          html += `
            <button type="button" onclick="closeModal('modalQuotaAction'); closeModal('modalClientDetail'); openPaymentModal('${escapeHTML(loan.id)}')"
              class="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-2.5 rounded-full text-xs">
              Registrar Cobro (${money(Math.min(m.remaining, loan.dailyQuota))})
            </button>
          `;
        }
      }

      if (loanPayments.length > 0) {
        html += `<p class="text-[10px] font-bold uppercase text-slate-400 pt-1">Todos los pagos de este préstamo:</p>`;
        html += `<div class="space-y-1.5 max-h-36 overflow-y-auto">` + loanPayments.map(p => `
          <div class="flex items-center justify-between gap-2 bg-slate-50 dark:bg-slate-800 p-2 rounded-xl border border-slate-200 dark:border-slate-700">
            <span class="text-[10.5px] dark:text-slate-200 truncate"><b>${escapeHTML(formatShortDateEs(p.date))}</b> (${escapeHTML(p.method)})</span>
            <div class="flex items-center gap-1.5 shrink-0">
              <b class="text-emerald-700 dark:text-emerald-400">${money(p.amount)}</b>
              <button type="button" onclick="closeModal('modalQuotaAction'); openPaymentReceiptModal('${escapeHTML(p.id)}')"
                class="text-[10px] font-bold text-indigo-600 dark:text-indigo-300 bg-indigo-500/15 px-2 py-0.5 rounded-full">Recibo</button>
            </div>
          </div>
        `).join('') + `</div>`;
      }

      document.getElementById('quotaActionBody').innerHTML = html;
      openModalAtOrigin('modalQuotaAction');
      refreshIcons();
    };

    window.saveEditedPayment = async function(paymentId, loanId, quotaIndex) {
      const pay = appData.payments.find(p => p.id === paymentId);
      const loan = appData.loans.find(l => l.id === loanId);
      if (!pay || !loan) return;
      if (loan.status === 'refinanciado') {
        showToast('No se pueden editar pagos de un préstamo ya refinanciado.', 'error');
        return;
      }

      const newDate = (document.getElementById('editPayDate-' + paymentId)?.value || '').trim();
      const newAmt = Math.round((parseFloat(document.getElementById('editPayAmt-' + paymentId)?.value) || 0) * 100) / 100;
      const newMethod = document.getElementById('editPayMethod-' + paymentId)?.value || pay.method;
      const newNote = (document.getElementById('editPayNote-' + paymentId)?.value || '').trim();

      if (!newDate || newAmt <= 0) {
        showToast('Verifica la fecha y el monto.', 'error');
        return;
      }

      // Snapshot for safe rollback on server rejection
      const prevPay = { date: pay.date, amount: pay.amount, method: pay.method, note: pay.note };
      const prevLoan = { paidAmount: loan.paidAmount, status: loan.status };

      pay.date = newDate;
      pay.amount = newAmt;
      pay.method = newMethod;
      pay.note = newNote;

      const loanPays = appData.payments.filter(p => p.loanId === loan.id);
      const sumPaid = Math.round(loanPays.reduce((s, p) => s + Number(p.amount || 0), 0) * 100) / 100;
      loan.paidAmount = sumPaid;
      if (loan.status !== 'refinanciado') {
        loan.status = sumPaid >= Number(loan.total || 0) - 0.05 ? 'pagado' : 'activo';
      }

      const syncRes = await syncDoc('payments', pay, 'patch');
      if (syncRes && syncRes.rejected) {
        Object.assign(pay, prevPay);
        Object.assign(loan, prevLoan);
        await saveLocal();
        renderAll();
        return;
      }
      if (syncRes?.res?.paidDate) pay.date = syncRes.res.paidDate;
      if (syncRes?.res?.paidAmount !== undefined) loan.paidAmount = Number(syncRes.res.paidAmount);
      if (syncRes?.res?.loanStatus) loan.status = syncRes.res.loanStatus;
      await saveLocal();

      renderAll();
      showToast('Pago corregido y sincronizado.');
      openQuotaCellModal(loanId, quotaIndex);
      if (selectedClientIdForDetail === loan.clientId) {
        openClientDetail(loan.clientId, loan.id, true);
      }
    };

    window.setMenuHistoryFilter = function(filter) {
      menuHistoryFilter = filter;
      ['todo', 'pago', 'prestamo', 'papelera'].forEach(f => {
        const b = document.getElementById('menuHistFilter-' + f);
        if (b) b.classList.toggle('active', f === filter);
      });
      renderMenuActivityHistory();
      renderCajaHistoryList();
    };

    function formatDayNameAndNumber(dateStr) {
      if (!dateStr || typeof dateStr !== 'string') return '—';
      const parts = dateStr.split('-');
      if (parts.length !== 3) return dateStr;
      const dObj = parseLocalDate(dateStr);
      const days = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
      return `${days[dObj.getDay()] || ''} ${parseInt(parts[2], 10)}`;
    }

    function formatMonthYearHeader(dateStr) {
      if (!dateStr || typeof dateStr !== 'string' || !/^\d{4}-\d{2}/.test(dateStr)) return 'Otros';
      const [y, m] = dateStr.split('-').map(Number);
      const months = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
      return `${months[Math.max(0, Math.min(11, m - 1))]} ${y}`;
    }

    function updateActivityStickyMonth() {
      const viewport = document.getElementById('activityScrollViewport');
      const stickyBar = document.getElementById('activityStickyMonthBar');
      if (!viewport || !stickyBar) return;
      const groups = viewport.querySelectorAll('.activity-month-group');
      if (!groups.length) {
        stickyBar.classList.add('hidden');
        return;
      }
      stickyBar.classList.remove('hidden');
      const vpTop = viewport.getBoundingClientRect().top;
      let activeLabel = groups[0].dataset.monthLabel || '';
      for (const grp of groups) {
        if (grp.getBoundingClientRect().top - vpTop <= 14) {
          activeLabel = grp.dataset.monthLabel || activeLabel;
        } else {
          break;
        }
      }
      if (stickyBar.textContent !== activeLabel) {
        stickyBar.textContent = activeLabel;
      }
    }

    let activityScrollBound = false;
    function ensureActivityStickyScrollBound() {
      if (activityScrollBound) return;
      const vp = document.getElementById('activityScrollViewport');
      if (!vp) return;
      activityScrollBound = true;
      vp.addEventListener('scroll', updateActivityStickyMonth, { passive: true });
    }

    window.renderMenuActivityHistory = renderMenuActivityHistory;
    function renderMenuActivityHistory() {
      const container = document.getElementById('menuActivityHistoryContainer');
      const stickyBar = document.getElementById('activityStickyMonthBar');
      if (!container) return;
      ensureActivityStickyScrollBound();

      const curUser = typeof getStoredUser === 'function' ? getStoredUser() : null;
      const actQuery = (document.getElementById('activitySearchInput')?.value || '').trim().toLowerCase();

      if (curUser?.role === 'admin' && typeof window.renderAdminActivityInUnifiedDrawer === 'function') {
        window.renderAdminActivityInUnifiedDrawer(menuHistoryFilter, actQuery);
        requestAnimationFrame(updateActivityStickyMonth);
        return;
      }
      if (curUser?.role === 'superadmin' && typeof window.renderSuperadminActivityInUnifiedDrawer === 'function') {
        window.renderSuperadminActivityInUnifiedDrawer(menuHistoryFilter, actQuery);
        requestAnimationFrame(updateActivityStickyMonth);
        return;
      }

      // Restore Collector bottom chip labels
      const lblTodo = document.querySelector('#menuHistFilter-todo > span:first-child');
      const lblPago = document.querySelector('#menuHistFilter-pago > span:first-child');
      const lblPrest = document.querySelector('#menuHistFilter-prestamo > span:first-child');
      const lblPap = document.querySelector('#menuHistFilter-papelera > span:first-child');
      if (lblTodo) lblTodo.textContent = 'Todo';
      if (lblPago) lblPago.textContent = 'Pagos';
      if (lblPrest) lblPrest.textContent = 'Préstamos';
      if (lblPap) lblPap.textContent = 'Papelera';

      const payCount = (appData.payments || []).length;
      const loanCount = (appData.loans || []).length;
      const trashCount = (appData.trash || []).length;
      const setA = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
      setA('actChipCount-todo', payCount + loanCount + trashCount);
      setA('actChipCount-pago', payCount);
      setA('actChipCount-prestamo', loanCount);
      setA('actChipCount-papelera', trashCount);

      const events = [];
      const SIXTY_DAYS_MS = 60 * 24 * 60 * 60 * 1000;
      const nowTs = Date.now();

      if (menuHistoryFilter === 'todo' || menuHistoryFilter === 'pago') {
        appData.payments.forEach(p => {
          const c = appData.clients.find(x => x.id === p.clientId);
          const cName = getClientNameParts(c).fullName;
          const dayLbl = formatDayNameAndNumber(p.date);
          const searchable = `${cName} ${p.amount} ${p.method} ${p.date} ${dayLbl} ${p.note || ''}`.toLowerCase();
          if (actQuery && !searchable.includes(actQuery)) return;
          events.push({
            kind: 'pago',
            dateStr: p.date || getLocalTodayStr(),
            ts: p.createdAt || 0,
            sortDate: `${p.date || ''} ${p.time || '00:00'}`,
            html: `
              <div class="flex items-center justify-between gap-2 bg-emerald-50/70 dark:bg-emerald-950/40 p-2.5 rounded-xl border border-emerald-200/70 dark:border-emerald-900">
                <div class="min-w-0 flex-1">
                  <div class="flex items-center gap-1.5 min-w-0">
                    <p class="font-bold text-slate-800 dark:text-slate-100 truncate">💵 ${escapeHTML(cName)}</p>
                    <span class="font-extrabold text-emerald-700 dark:text-emerald-400 shrink-0">${money(p.amount)}</span>
                  </div>
                  <p class="text-[10px] text-slate-500 dark:text-slate-400 truncate">${escapeHTML(dayLbl)}${p.time ? ' · ' + escapeHTML(p.time) : ''} • ${escapeHTML(p.method)}${p.note ? ' • ' + escapeHTML(p.note) : ''}</p>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button type="button" onclick="openPaymentReceiptModal('${escapeHTML(p.id)}')" data-tip="Ver o enviar comprobante"
                    class="route-icon-btn bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
                    <i data-lucide="receipt" class="w-3.5 h-3.5"></i>
                  </button>
                  <button type="button" onclick="annulPayment('${escapeHTML(p.id)}')"
                    class="px-3 py-1.5 bg-rose-600 hover:bg-rose-700 text-white font-bold text-[10.5px] rounded-full text-center inline-flex items-center justify-center shrink-0">
                    Revocar
                  </button>
                </div>
              </div>
            `
          });
        });
      }

      if (menuHistoryFilter === 'todo' || menuHistoryFilter === 'prestamo') {
        appData.loans.forEach(l => {
          const c = appData.clients.find(x => x.id === l.clientId);
          const cName = getClientNameParts(c).fullName;
          const dayLbl = formatDayNameAndNumber(l.startDate);
          const searchable = `${cName} ${l.status} ${l.total} ${l.dailyQuota} ${l.startDate} ${dayLbl}`.toLowerCase();
          if (actQuery && !searchable.includes(actQuery)) return;
          events.push({
            kind: 'prestamo',
            dateStr: l.startDate || getLocalTodayStr(),
            ts: l.createdAt || 0,
            sortDate: `${l.startDate || ''} 00:00`,
            html: `
              <div onclick="openClientDetail('${escapeHTML(l.clientId)}', '${escapeHTML(l.id)}')"
                class="flex items-center justify-between gap-2 bg-slate-50 dark:bg-slate-800/80 p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 cursor-pointer hover:border-indigo-400">
                <div class="min-w-0">
                  <p class="font-bold text-slate-800 dark:text-slate-100 truncate">📄 Préstamo (${escapeHTML(l.status)}): ${escapeHTML(cName)}</p>
                  <p class="text-[10px] text-slate-500 dark:text-slate-400">${escapeHTML(dayLbl)} • Total: <b>${money(l.total)}</b> • Cuota: ${money(l.dailyQuota)}/d</p>
                </div>
                <button type="button" onclick="event.stopPropagation(); openClientDetail('${escapeHTML(l.clientId)}', '${escapeHTML(l.id)}')"
                  class="btn-glass-neutral w-[82px] py-1.5 font-bold text-[10.5px] rounded-full text-center inline-flex items-center justify-center shrink-0">
                  Ficha
                </button>
              </div>
            `
          });
        });
      }

      if (menuHistoryFilter === 'todo' || menuHistoryFilter === 'papelera') {
        (appData.trash || []).forEach(tr => {
          const elapsed = nowTs - (tr.deletedAt || nowTs);
          const daysLeft = Math.max(1, Math.ceil((SIXTY_DAYS_MS - elapsed) / (1000 * 60 * 60 * 24)));
          const cName = getClientNameParts(tr.client).fullName || 'Cliente eliminado';
          const loansCount = (tr.loans || []).length;
          const dayLbl = formatDayNameAndNumber(tr.deletedDateStr || getLocalTodayStr());
          const searchable = `${cName} papelera ${tr.deletedDateStr || ''} ${dayLbl}`.toLowerCase();
          if (actQuery && !searchable.includes(actQuery)) return;
          events.push({
            kind: 'papelera',
            dateStr: tr.deletedDateStr || getLocalTodayStr(),
            ts: tr.deletedAt || 0,
            sortDate: `${tr.deletedDateStr || ''} ${tr.deletedTimeStr || '00:00'}`,
            html: `
              <div class="flex items-center justify-between gap-2 bg-rose-50/80 dark:bg-rose-950/40 p-2.5 rounded-xl border border-rose-200 dark:border-rose-900">
                <div class="min-w-0">
                  <p class="font-bold text-rose-900 dark:text-rose-200 truncate">🗑️ Papelera: ${escapeHTML(cName)} (${loansCount} prést.)</p>
                  <p class="text-[10px] text-rose-700 dark:text-rose-400">${escapeHTML(dayLbl)} • Bloqueado <b>${daysLeft} días</b></p>
                </div>
                <button type="button" onclick="restoreTrashItem('${escapeHTML(tr.id)}', this)"
                  class="w-[82px] py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[10.5px] rounded-full text-center inline-flex items-center justify-center shrink-0 shadow-xs">
                  Restaurar
                </button>
              </div>
            `
          });
        });
      }

      events.sort((a, b) => b.sortDate.localeCompare(a.sortDate) || (b.ts - a.ts));

      if (!events.length) {
        if (stickyBar) stickyBar.classList.add('hidden');
        container.innerHTML = menuHistoryFilter === 'papelera'
          ? '<p class="text-slate-400 text-center py-6">La papelera está vacía.</p>'
          : '<p class="text-slate-400 text-center py-6">No hay movimientos registrados aún.</p>';
        return;
      }

      // Agrupar movimientos por mes (YYYY-MM) con separadores de mes y barra superior flotante
      const monthGroups = [];
      const monthMap = new Map();
      events.forEach(ev => {
        const ym = String(ev.dateStr || '').slice(0, 7) || 'otros';
        if (!monthMap.has(ym)) {
          const g = { ym, label: formatMonthYearHeader(ev.dateStr), items: [] };
          monthMap.set(ym, g);
          monthGroups.push(g);
        }
        monthMap.get(ym).items.push(ev);
      });

      container.innerHTML = monthGroups.map((grp, idx) => `
        <div class="activity-month-group space-y-2 ${idx > 0 ? 'pt-3' : ''}" data-month-label="${escapeHTML(grp.label)}">
          ${idx > 0 ? `<div class="px-1 pt-1 pb-0.5 text-[11px] font-extrabold uppercase tracking-wider text-emerald-600 dark:text-emerald-400 border-b border-slate-200/70 dark:border-white/10">${escapeHTML(grp.label)}</div>` : ''}
          ${grp.items.map(e => e.html).join('')}
        </div>
      `).join('');

      updateActivityStickyMonth();
    }

    window.openSyncHistoryModal = function() {
      const online = navigator.onLine;
      const hasPending = pendingSyncCols.size > 0 || offlineQueue.length > 0;
      const summary = document.getElementById('syncStatusSummaryBox');
      const lastLbl = document.getElementById('syncLastTimeLabel');
      lastLbl.textContent = lastSyncTimestamp ? `Última sincronización: ${lastSyncTimestamp}` : 'Esperando primera sincronización...';

      if (isCloudConnected && online && !hasPending) {
        summary.innerHTML = `<p class="font-bold text-emerald-600 dark:text-emerald-400">● Conectado y sincronizado en tiempo real</p><p class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">Todos tus dispositivos están al día. Videos guardados solo en este celular.</p>`;
      } else if (!online) {
        summary.innerHTML = `<p class="font-bold text-amber-600 dark:text-amber-400">● Sin conexión a internet (Modo Offline)</p><p class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">Tus cambios se guardan en cola segura y se subirán solos al recuperar señal.</p>`;
      } else if (hasPending) {
        summary.innerHTML = `<p class="font-bold text-amber-600 dark:text-amber-400">● Subiendo cambios pendientes...</p><p class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">Sincronizando registros locales con Cloudflare D1.</p>`;
      } else {
        summary.innerHTML = `<p class="font-bold text-rose-600 dark:text-rose-400">● Desconectado de la nube</p><p class="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">Revisa tu conexión a internet o toca "Forzar Sincronización".</p>`;
      }

      const listEl = document.getElementById('syncHistoryList');
      if (!syncHistoryLog.length) {
        listEl.innerHTML = '<p class="text-slate-400 text-center py-4">Aún no hay eventos registrados.</p>';
      } else {
        listEl.innerHTML = syncHistoryLog.map(item => `
          <div class="flex items-center justify-between gap-2 p-2 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-100 dark:border-slate-700/70">
            <span class="text-slate-700 dark:text-slate-200">${escapeHTML(item.action)}</span>
            <span class="text-[10px] font-bold shrink-0 ${item.status === 'ok' ? 'text-emerald-600 dark:text-emerald-400' : item.status === 'offline' ? 'text-amber-600 dark:text-amber-400' : 'text-rose-500'}">${escapeHTML(item.time)}</span>
          </div>
        `).join('');
      }
      openModalAtOrigin('modalSyncHistory');
      refreshIcons();
    };

    window.openQuickCollectModal = function() {
      const inp = document.getElementById('quickCollectSearch');
      if (inp) inp.value = '';
      renderQuickCollectList();
      openModalAtOrigin('modalQuickCollect');
      if (inp) inp.focus();
      refreshIcons();
    };

    window.clearQuickCollectSearch = function() {
      const inp = document.getElementById('quickCollectSearch');
      if (!inp) return;
      inp.value = '';
      renderQuickCollectList();
      inp.focus();
    };

    window.renderQuickCollectList = function() {
      const rawQ = (document.getElementById('quickCollectSearch')?.value || '').trim();
      const clr = document.getElementById('quickCollectClearBtn');
      if (clr) clr.classList.toggle('hidden', rawQ.length === 0);
      const q = rawQ.toLowerCase();
      const container = document.getElementById('quickCollectList');
      const activeLoans = appData.loans.filter(l => l.status === 'activo');

      const groupedMap = new Map();
      activeLoans.forEach(l => {
        const c = appData.clients.find(x => x.id === l.clientId);
        if (!c) return;
        const fullName = getClientNameParts(c).fullName.toLowerCase();
        if (q && !fullName.includes(q) && !(c.dni || '').includes(q)) return;
        if (!groupedMap.has(c.id)) groupedMap.set(c.id, { client: c, loans: [] });
        groupedMap.get(c.id).loans.push(l);
      });
      const groups = Array.from(groupedMap.values());
      const cntBadge = document.getElementById('quickCollectCountBadge');
      if (cntBadge) cntBadge.textContent = `${groups.length} ${groups.length === 1 ? 'cliente' : 'clientes'}`;

      if (!groups.length) {
        container.innerHTML = '<p class="text-xs text-slate-400 text-center py-4">No se encontraron préstamos activos.</p>';
        return;
      }

      container.innerHTML = groups.map(({ client: c, loans }) => {
        const totalQuota = loans.reduce((s, l) => s + Number(l.dailyQuota || 0), 0);
        const totalRem = loans.reduce((s, l) => s + getLoanMetrics(l).remaining, 0);
        return `
          <div class="flex items-center justify-between gap-2 bg-slate-50 dark:bg-slate-800 p-2.5 rounded-xl border border-slate-200 dark:border-slate-700">
            <div class="min-w-0">
              <div class="flex items-center gap-1.5">
                <p class="font-bold text-xs text-slate-800 dark:text-slate-100 truncate">${escapeHTML(getClientNameParts(c).fullName)}</p>
                ${loans.length > 1 ? `<span class="text-[9.5px] font-extrabold px-1.5 py-0.5 rounded-md bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 shrink-0">×${loans.length}</span>` : ''}
              </div>
              <p class="text-[10px] text-slate-500 dark:text-slate-400">Cuota: ${money(totalQuota)} • Saldo: ${money(totalRem)}</p>
            </div>
            <button type="button" onclick="closeModal('modalQuickCollect'); openClientCollectFlow('${escapeHTML(c.id)}')"
              class="bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs px-3 py-1.5 rounded-full shrink-0">
              Cobrar
            </button>
          </div>
        `;
      }).join('');
    };

    const SEARCH_HISTORY_KEY = 'prestafacil_search_history_v1';

    function getSearchHistory() {
      try {
        const raw = localStorage.getItem(SEARCH_HISTORY_KEY);
        if (raw) {
          const arr = JSON.parse(raw);
          if (Array.isArray(arr)) return arr;
        }
      } catch (e) {}
      return [];
    }

    window.saveSearchHistoryTerm = function(term) {
      const clean = String(term || '').trim();
      if (clean.length < 2) return;
      let hist = getSearchHistory().filter(x => x.toLowerCase() !== clean.toLowerCase());
      hist.unshift(clean);
      if (hist.length > 8) hist = hist.slice(0, 8);
      try { localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(hist)); } catch (e) {}
    };

    window.applySearchHistoryTerm = function(term) {
      const inp = document.getElementById('universalSearchInput');
      if (!inp) return;
      inp.value = term;
      renderUniversalSearchResults();
      inp.focus();
    };

    window.confirmClearSearchHistory = function() {
      askConfirmAction('¿Eliminar todo el historial de búsquedas recientes?', () => {
        try { localStorage.removeItem(SEARCH_HISTORY_KEY); } catch (e) {}
        renderUniversalSearchResults();
        showToast('Historial de búsqueda eliminado.', 'info');
      });
    };

    let activeVoiceRec = null;
    let activeVoiceBtnId = null;

    window.clearUniversalSearchInput = function() {
      const inp = document.getElementById('universalSearchInput');
      if (!inp) return;
      inp.value = '';
      renderUniversalSearchResults();
      inp.focus();
    };

    window.toggleVoiceInput = function(inputId, btnId, onUpdateFn = null, saveToHist = false) {
      const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
      const btn = document.getElementById(btnId);
      if (!SR) {
        showToast('Tu navegador no soporta dictado directo. Usa el micrófono del teclado.', 'info');
        return;
      }
      if (activeVoiceRec) {
        const wasSame = activeVoiceBtnId === btnId;
        try { activeVoiceRec.stop(); } catch (e) {}
        if (activeVoiceBtnId) document.getElementById(activeVoiceBtnId)?.classList.remove('voice-listening');
        activeVoiceRec = null;
        activeVoiceBtnId = null;
        if (wasSame) return;
      }
      try {
        const rec = new SR();
        rec.lang = 'es-PE';
        rec.interimResults = true;
        rec.maxAlternatives = 1;
        activeVoiceRec = rec;
        activeVoiceBtnId = btnId;
        if (btn) btn.classList.add('voice-listening');
        showToast('Escuchando... di un nombre o DNI', 'info');

        rec.onresult = (event) => {
          let transcript = '';
          for (let i = event.resultIndex; i < event.results.length; i++) {
            transcript += event.results[i][0].transcript;
          }
          const inp = document.getElementById(inputId);
          if (inp) {
            inp.value = transcript.trim();
            if (typeof onUpdateFn === 'function') onUpdateFn();
          }
        };
        rec.onerror = () => {
          if (btn) btn.classList.remove('voice-listening');
          activeVoiceRec = null;
          activeVoiceBtnId = null;
          showToast('No se pudo escuchar. Revisa el permiso del micrófono.', 'error');
        };
        rec.onend = () => {
          if (btn) btn.classList.remove('voice-listening');
          activeVoiceRec = null;
          activeVoiceBtnId = null;
          if (saveToHist) {
            const inp = document.getElementById(inputId);
            if (inp && inp.value.trim()) saveSearchHistoryTerm(inp.value.trim());
          }
        };
        rec.start();
      } catch (e) {
        if (btn) btn.classList.remove('voice-listening');
        activeVoiceRec = null;
        activeVoiceBtnId = null;
        showToast('No se pudo iniciar el micrófono.', 'error');
      }
    };

    window.toggleVoiceSearch = function() {
      toggleVoiceInput('universalSearchInput', 'voiceSearchBtn', renderUniversalSearchResults, true);
    };

    window.openUniversalSearchModal = function(originBtnEl = null) {
      const isAdmin = getStoredUser()?.role === 'admin';
      const navEl = document.getElementById('mainGlassNav');
      const searchSlotBtn = originBtnEl || document.getElementById('nav-buscar');
      if (!isAdmin) {
        positionNavGlassLens('buscar', true);
        triggerDockHeartbeat('buscar');
      }
      const inp = document.getElementById('universalSearchInput');
      if (inp) {
        inp.value = '';
        inp.placeholder = isAdmin ? 'Buscar cliente, cobrador, préstamo o pago...' : 'Buscar cliente, DNI, préstamo o pago...';
      }
      renderUniversalSearchResults();
      openModalAtOrigin('modalUniversalSearch', searchSlotBtn || navEl);
      if (inp) inp.focus();
      refreshIcons();
    };

    window.renderUniversalSearchResults = function() {
      const rawQ = (document.getElementById('universalSearchInput')?.value || '').trim();
      const clrBtn = document.getElementById('univSearchClearBtn');
      if (clrBtn) clrBtn.classList.toggle('hidden', rawQ.length === 0);
      const q = rawQ.toLowerCase();
      const container = document.getElementById('universalSearchResults');
      if (!container) return;

      const histBar = document.getElementById('universalSearchHistoryBar');
      const histChips = document.getElementById('universalSearchHistoryChips');
      const hist = getSearchHistory();
      if (histBar && histChips) {
        if (!q && hist.length > 0) {
          histBar.classList.remove('hidden');
          histChips.innerHTML = hist.map((t, idx) => `
            <button type="button" data-search-hist-idx="${idx}" class="wa-chip">
              <i data-lucide="history" class="w-3 h-3 opacity-70"></i>
              <span>${escapeHTML(t)}</span>
            </button>
          `).join('');
          histChips.querySelectorAll('[data-search-hist-idx]').forEach((btn) => {
            btn.addEventListener('click', () => {
              const term = hist[Number(btn.dataset.searchHistIdx)];
              if (term) applySearchHistoryTerm(term);
            });
          });
          _scopedRefreshIcons(histChips);
        } else {
          histBar.classList.add('hidden');
        }
      }

      const isAdmin = getStoredUser()?.role === 'admin';
      const adminCols = isAdmin && typeof window.getAdminCollectorsListForSearch === 'function'
        ? window.getAdminCollectorsListForSearch()
        : [];
      const collectorHits = isAdmin
        ? adminCols.filter(col => !q || `${col.full_name || ''} ${col.username || ''} ${col.phone || ''}`.toLowerCase().includes(q)).slice(0, 6)
        : [];

      const clientHits = appData.clients.filter(c => {
        const fullName = getClientNameParts(c).fullName.toLowerCase();
        return !q ||
          fullName.includes(q) ||
          (c.dni || '').toLowerCase().includes(q) ||
          (c.phone || '').toLowerCase().includes(q) ||
          (c.address || '').toLowerCase().includes(q);
      }).slice(0, 8);

      const loanHits = appData.loans.filter(l => {
        if (!q) return false;
        const c = appData.clients.find(x => x.id === l.clientId);
        const fullName = getClientNameParts(c).fullName.toLowerCase();
        return (
          (c && fullName.includes(q)) ||
          (c && (c.dni || '').toLowerCase().includes(q)) ||
          String(l.total || '').includes(q) ||
          String(l.dailyQuota || '').includes(q) ||
          (l.status || '').toLowerCase().includes(q)
        );
      }).slice(0, 6);

      const paymentHits = appData.payments.filter(p => {
        if (!q) return false;
        const c = appData.clients.find(x => x.id === p.clientId);
        const fullName = getClientNameParts(c).fullName.toLowerCase();
        return (
          (c && fullName.includes(q)) ||
          (p.method || '').toLowerCase().includes(q) ||
          (p.note || '').toLowerCase().includes(q) ||
          (p.date || '').includes(q) ||
          String(p.amount || '').includes(q)
        );
      }).slice(0, 6);

      if (!collectorHits.length && !clientHits.length && !loanHits.length && !paymentHits.length) {
        container.innerHTML = '<p class="text-slate-400 text-center py-6">No se encontraron resultados.</p>';
        return;
      }

      let html = '';
      if (collectorHits.length) {
        html += `<p class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Cobradores (${collectorHits.length})</p>`;
        html += collectorHits.map(col => `
          <div onclick="saveSearchHistoryTerm(document.getElementById('universalSearchInput')?.value || ''); closeModal('modalUniversalSearch'); window.openAdminCollectorDetail && window.openAdminCollectorDetail('${escapeHTML(col.id)}')"
            class="flex items-center justify-between gap-2 bg-slate-50 dark:bg-slate-800 p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 cursor-pointer hover:border-emerald-400">
            <div class="min-w-0">
              <p class="font-bold text-slate-800 dark:text-slate-100 truncate">${escapeHTML(col.full_name)}</p>
              <p class="text-[10px] text-slate-500 dark:text-slate-400 truncate">${escapeHTML(col.username)} • ${col.client_count || 0} clientes</p>
            </div>
            <span class="text-[10px] font-bold text-emerald-600 dark:text-emerald-400 shrink-0">Ver ficha</span>
          </div>
        `).join('');
      }
      if (clientHits.length) {
        html += `<p class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400">Clientes (${clientHits.length})</p>`;
        html += clientHits.map(c => `
          <div onclick="saveSearchHistoryTerm(document.getElementById('universalSearchInput')?.value || ''); closeModal('modalUniversalSearch'); openClientDetail('${escapeHTML(c.id)}')"
            class="flex items-center justify-between gap-2 bg-slate-50 dark:bg-slate-800 p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 cursor-pointer hover:border-emerald-400">
            <div class="min-w-0">
              <p class="font-bold text-slate-800 dark:text-slate-100 truncate">${escapeHTML(getClientNameParts(c).fullName)}</p>
              <p class="text-[10px] text-slate-500 dark:text-slate-400 truncate">DNI: ${escapeHTML(c.dni)} • ${escapeHTML(c.address)}</p>
            </div>
            <span class="text-[10px] font-bold text-indigo-600 dark:text-indigo-400 shrink-0">Ficha →</span>
          </div>
        `).join('');
      }

      if (loanHits.length) {
        html += `<p class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 pt-1">Préstamos (${loanHits.length})</p>`;
        html += loanHits.map(l => {
          const c = appData.clients.find(x => x.id === l.clientId);
          const m = getLoanMetrics(l);
          return `
            <div class="flex items-center justify-between gap-2 bg-slate-50 dark:bg-slate-800 p-2.5 rounded-xl border border-slate-200 dark:border-slate-700">
              <div class="min-w-0">
                <p class="font-bold text-slate-800 dark:text-slate-100 truncate">${escapeHTML(getClientNameParts(c).fullName)} • <span class="uppercase text-[10px] text-emerald-600 dark:text-emerald-400">${escapeHTML(l.status)}</span></p>
                <p class="text-[10px] text-slate-500 dark:text-slate-400">Total: ${money(l.total)} • Saldo: ${money(m.remaining)}</p>
              </div>
              ${l.status === 'activo' ? `<button type="button" onclick="closeModal('modalUniversalSearch'); openPaymentModal('${escapeHTML(l.id)}')" class="bg-emerald-600 text-white font-bold px-2.5 py-1.5 rounded-lg text-[10px] shrink-0">Cobrar</button>` : `<button type="button" onclick="closeModal('modalUniversalSearch'); openClientDetail('${escapeHTML(l.clientId)}', '${escapeHTML(l.id)}')" class="bg-slate-700 text-white font-bold px-2.5 py-1.5 rounded-lg text-[10px] shrink-0">Ver</button>`}
            </div>
          `;
        }).join('');
      }

      if (paymentHits.length) {
        html += `<p class="text-[10px] font-extrabold uppercase tracking-wider text-slate-400 pt-1">Cobros (${paymentHits.length})</p>`;
        html += paymentHits.map(p => {
          const c = appData.clients.find(x => x.id === p.clientId);
          return `
            <div onclick="closeModal('modalUniversalSearch'); openClientDetail('${escapeHTML(p.clientId)}')"
              class="flex items-center justify-between gap-2 bg-emerald-50/70 dark:bg-emerald-950/40 p-2.5 rounded-xl border border-emerald-200/70 dark:border-emerald-900 cursor-pointer">
              <div class="min-w-0">
                <p class="font-bold text-slate-800 dark:text-slate-100 truncate">${escapeHTML(getClientNameParts(c).fullName)} (${escapeHTML(p.method)})</p>
                <p class="text-[10px] text-slate-500 dark:text-slate-400">${escapeHTML(p.date)} ${escapeHTML(p.time || '')} ${p.note ? '• ' + escapeHTML(p.note) : ''}</p>
              </div>
              <span class="font-black text-emerald-700 dark:text-emerald-400 shrink-0">${money(p.amount)}</span>
            </div>
          `;
        }).join('');
      }

      container.innerHTML = html;
    };

    const CF_LOAN_FREQ_INFO = {
      daily: { key: 'daily', label: 'Diario', quotaLabel: 'Cuota diaria', suffix: '/d', cuotas: 24, endLabel: 'Fin (sin dom.)', unitShort: 'd' },
      weekly: { key: 'weekly', label: 'Semanal', quotaLabel: 'Cuota semanal', suffix: '/sem', cuotas: 4, endLabel: 'Vencimiento', unitShort: 'sem' },
      biweekly: { key: 'biweekly', label: 'Quincenal', quotaLabel: 'Cuota quincenal', suffix: '/quinc', cuotas: 2, endLabel: 'Vencimiento', unitShort: 'quinc' },
      monthly: { key: 'monthly', label: 'Mensual', quotaLabel: 'Cuota mensual', suffix: '/mes', cuotas: 1, endLabel: 'Vencimiento', unitShort: 'mes' },
    };

    function getLoanFreqInfo(loan) {
      if (!loan) return CF_LOAN_FREQ_INFO.daily;
      let f = String(loan.frequency || '').toLowerCase();
      if (!CF_LOAN_FREQ_INFO[f]) {
        const len = Array.isArray(loan.schedule) ? loan.schedule.length : 0;
        if (len === 1) f = 'monthly';
        else if (len === 2) f = 'biweekly';
        else if (len === 4) f = 'weekly';
        else f = 'daily';
      }
      return CF_LOAN_FREQ_INFO[f] || CF_LOAN_FREQ_INFO.daily;
    }

    function getLoanMetrics(loan) {
      const today = getLocalTodayStr();
      const freqMeta = getLoanFreqInfo(loan);
      const schedule = Array.isArray(loan.schedule) && loan.schedule.length > 0
        ? loan.schedule
        : generateScheduleByFrequency(loan.startDate, freqMeta.key);
      const totalCuotas = schedule.length;
      const quotaVal = Math.max(0.01, Number(loan.dailyQuota || 1));
      const paidAmountVal = Number(loan.paidAmount || 0);
      const totalVal = Number(loan.total || 0);
      const rawRemaining = Math.max(0, Math.round((totalVal - paidAmountVal) * 100) / 100);
      // Absorb final rounding gap safely so paid loans never stay ghost-active
      const remaining = rawRemaining <= 0.05 && paidAmountVal >= Math.round(quotaVal * totalCuotas * 100) / 100 - 0.05 ? 0 : rawRemaining;
      const paidQuotasExact = paidAmountVal / quotaVal;
      const paidQuotasFull = remaining <= 0.01 ? totalCuotas : Math.min(totalCuotas, Math.floor(paidQuotasExact + 0.001));

      // Asignar pagos cronológicos a cada cuota real para conservar trazabilidad de puntualidad
      const chronoPays = appData.payments
        .filter(p => p.loanId === loan.id)
        .slice()
        .sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.createdAt || 0) - (b.createdAt || 0));

      const quotaSlots = [];
      let payIdx = 0;
      let payRemainder = chronoPays.length > 0 ? Number(chronoPays[0].amount || 0) : 0;
      let onTimeCount = 0;
      let latePaidCount = 0;

      for (let i = 0; i < totalCuotas; i++) {
        const dueDate = schedule[i] || loan.startDate;
        let needed = quotaVal;
        let coveringPay = null;
        let coveredDate = null;

        while (needed > 0.01 && payIdx < chronoPays.length) {
          if (payRemainder <= 0.001) {
            payIdx++;
            if (payIdx < chronoPays.length) payRemainder = Number(chronoPays[payIdx].amount || 0);
            continue;
          }
          const take = Math.min(needed, payRemainder);
          needed -= take;
          payRemainder -= take;
          coveringPay = chronoPays[payIdx];
          coveredDate = coveringPay.date;
        }

        const isCovered = needed <= 0.02 || i < paidQuotasFull;
        const isPartial = !isCovered && needed < quotaVal - 0.02;
        let slotStatus = 'future'; // future | due_today | on_time | paid_late | partial | overdue

        if (isCovered) {
          const effectiveDate = coveredDate || dueDate;
          if (effectiveDate <= dueDate) {
            slotStatus = 'on_time';
            onTimeCount++;
          } else {
            slotStatus = 'paid_late';
            latePaidCount++;
          }
        } else if (isPartial) {
          slotStatus = 'partial';
        } else if (loan.status === 'activo' && dueDate < today) {
          slotStatus = 'overdue';
        } else if (loan.status === 'activo' && dueDate === today) {
          slotStatus = 'due_today';
        }

        quotaSlots.push({
          index: i,
          quotaNum: i + 1,
          dueDate,
          status: slotStatus,
          coveredDate,
          payment: coveringPay
        });
      }

      const pastDueDates = schedule.filter(d => d < today);
      const expectedPastDue = pastDueDates.length;
      const overdueQuotas = loan.status === 'activo' ? Math.max(0, expectedPastDue - paidQuotasFull) : 0;

      const paidTodayAmount = appData.payments
        .filter(p => p.loanId === loan.id && p.date === today)
        .reduce((acc, p) => acc + Number(p.amount), 0);

      const expectedQuotasUpToToday = schedule.filter(d => d <= today).length;
      const expectedAmountUpToToday = expectedQuotasUpToToday >= totalCuotas ? totalVal : Math.round(expectedQuotasUpToToday * quotaVal * 100) / 100;
      const dueAmountUpToToday = Math.max(0, Math.min(remaining, Math.round((expectedAmountUpToToday - paidAmountVal) * 100) / 100));
      const hasUnpaidQuotaByToday = dueAmountUpToToday > 0.01;
      const isDueToday = (
        loan.status === 'activo' &&
        remaining > 0.01 &&
        hasUnpaidQuotaByToday
      );
      const nextUnpaidSlot = quotaSlots.find(s => s.status === 'future' || s.status === 'due_today' || s.status === 'partial');
      const nextDueDate = nextUnpaidSlot ? nextUnpaidSlot.dueDate : (schedule[paidQuotasFull] || schedule[totalCuotas - 1]);
      const isUpcoming = (
        loan.status === 'activo' &&
        remaining > 0.01 &&
        !isDueToday &&
        Boolean(nextDueDate)
      );

      const evaluatedQuotas = onTimeCount + latePaidCount + overdueQuotas;
      const punctualityPct = evaluatedQuotas > 0 ? Math.round((onTimeCount / evaluatedQuotas) * 100) : 100;

      return {
        frequency: freqMeta.key,
        freqMeta,
        totalCuotas,
        schedule,
        endDate: schedule[totalCuotas - 1],
        nextDueDate,
        isUpcoming,
        paidQuotasExact,
        paidQuotasFull,
        remaining,
        overdueQuotas,
        paidTodayAmount,
        dueAmountUpToToday,
        isDueToday,
        quotaSlots,
        onTimeCount,
        latePaidCount,
        punctualityPct
      };
    }

    function getClientScore(clientId) {
      const clientLoans = appData.loans.filter(l => l.clientId === clientId);
      if (!clientLoans.length) return { label: 'Nuevo', color: 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300', pct: 100 };
      let totalOverdue = 0;
      let totalOnTime = 0;
      let totalLatePaid = 0;
      clientLoans.forEach(l => {
        const m = getLoanMetrics(l);
        if (l.status === 'activo') totalOverdue += m.overdueQuotas;
        totalOnTime += m.onTimeCount;
        totalLatePaid += m.latePaidCount;
      });
      const evalTotal = totalOnTime + totalLatePaid + totalOverdue;
      const pct = evalTotal > 0 ? Math.round((totalOnTime / evalTotal) * 100) : 100;

      if (totalOverdue > 0) {
        return { label: `Mora (${totalOverdue}d) • ${pct}%`, color: 'bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-400', pct };
      }
      if (totalLatePaid === 0) {
        return { label: 'Puntual 100%', color: 'bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-400', pct: 100 };
      }
      if (pct >= 80) {
        return { label: `Puntual ${pct}%`, color: 'bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-300', pct };
      }
      return { label: `Impuntual ${pct}%`, color: 'bg-orange-100 dark:bg-orange-950 text-orange-800 dark:text-orange-300', pct };
    }

    let lastMainTab = 'inicio';
    let currentActiveTab = 'inicio';

    window.toggleActivitySearch = function() {
      const wrap = document.getElementById('activitySearchWrap');
      const inp = document.getElementById('activitySearchInput');
      if (!wrap) return;
      const isNowHidden = wrap.classList.toggle('hidden');
      if (!isNowHidden && inp) {
        inp.focus();
      } else if (inp) {
        inp.value = '';
        renderMenuActivityHistory();
      }
    };

    window.openActivitySettings = function() {
      const mainV = document.getElementById('activityMainView');
      const setV = document.getElementById('activitySettingsView');
      if (mainV) mainV.classList.add('hidden');
      if (setV) {
        setV.classList.remove('hidden');
        setV.classList.remove('lg-tab-enter');
        void setV.offsetWidth;
        setV.classList.add('lg-tab-enter');
      }
      renderAppChangelog();
      refreshStorageMetrics(false);
      refreshIcons();
    };

    window.closeActivitySettings = function() {
      const mainV = document.getElementById('activityMainView');
      const setV = document.getElementById('activitySettingsView');
      if (setV) setV.classList.add('hidden');
      if (mainV) {
        mainV.classList.remove('hidden');
        mainV.classList.remove('lg-tab-enter');
        void mainV.offsetWidth;
        mainV.classList.add('lg-tab-enter');
      }
      if (typeof renderMenuActivityHistory === 'function') renderMenuActivityHistory();
      refreshIcons();
    };

    window.toggleActivityView = function() {
      if (currentActiveTab === 'nube') {
        closeActivityView();
      } else {
        closeActivitySettings();
        switchTab('nube');
      }
    };

    window.closeActivityView = function() {
      const nubeSec = document.getElementById('tab-nube');
      const isRoleShell =
        document.body.classList.contains('role-admin-mode') ||
        (document.getElementById('superadminOverlay') && !document.getElementById('superadminOverlay').classList.contains('hidden'));

      const finishClose = () => {
        if (nubeSec) {
          nubeSec.classList.remove('activity-closing', 'activity-opening');
          nubeSec.classList.add('hidden');
        }
        const mainV = document.getElementById('activityMainView');
        const setV = document.getElementById('activitySettingsView');
        if (setV) setV.classList.add('hidden');
        if (mainV) mainV.classList.remove('hidden');
        if (isRoleShell) {
          currentActiveTab = lastMainTab || 'inicio';
          document.body.classList.remove('tab-mapa-active');
        } else {
          switchTab(lastMainTab || 'inicio', false);
        }
      };

      if (nubeSec && !nubeSec.classList.contains('hidden')) {
        nubeSec.style.transition = '';
        nubeSec.style.transform = '';
        nubeSec.classList.remove('activity-opening');
        nubeSec.classList.add('activity-closing');
        setTimeout(finishClose, 250);
      } else {
        finishClose();
      }
    };

    (function initActivitySwipeCloseGesture() {
      const nubeSec = document.getElementById('tab-nube');
      if (!nubeSec) return;
      let sx = 0, sy = 0, st = 0, dragging = false, dxCur = 0;

      nubeSec.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1 || nubeSec.classList.contains('hidden')) return;
        if (e.target.closest('.wa-chip-row, input[type="range"], textarea, input')) return;
        sx = e.touches[0].clientX;
        sy = e.touches[0].clientY;
        st = Date.now();
        dragging = false;
        dxCur = 0;
      }, { passive: true });

      nubeSec.addEventListener('touchmove', (e) => {
        if (e.touches.length !== 1 || nubeSec.classList.contains('hidden')) return;
        if (e.target.closest('.wa-chip-row, input[type="range"], textarea, input')) return;
        const dx = e.touches[0].clientX - sx;
        const dy = e.touches[0].clientY - sy;
        // Gesto de derecha a izquierda (dx < 0) para cerrar Actividad suavemente 1:1
        if (!dragging) {
          if (dx < -14 && Math.abs(dx) > Math.abs(dy) * 1.45) {
            dragging = true;
            nubeSec.classList.remove('activity-opening', 'activity-closing');
            nubeSec.style.transition = 'none';
          } else {
            return;
          }
        }
        dxCur = Math.min(0, dx);
        nubeSec.style.transform = `translateX(${dxCur}px)`;
      }, { passive: true });

      nubeSec.addEventListener('touchend', () => {
        if (!dragging) return;
        dragging = false;
        const elapsed = Math.max(1, Date.now() - st);
        const velocity = Math.abs(dxCur) / elapsed;
        if (dxCur < -85 || (dxCur < -40 && velocity > 0.45)) {
          nubeSec.style.transition = 'transform 220ms cubic-bezier(0.4, 0, 0.2, 1)';
          nubeSec.style.transform = 'translateX(-100%)';
          setTimeout(() => {
            nubeSec.style.transition = '';
            nubeSec.style.transform = '';
            nubeSec.classList.add('hidden');
            closeActivitySettings();
            switchTab(lastMainTab || 'inicio', false);
          }, 220);
        } else {
          nubeSec.style.transition = 'transform 260ms cubic-bezier(0.22, 1, 0.36, 1)';
          nubeSec.style.transform = 'translateX(0)';
          setTimeout(() => {
            nubeSec.style.transition = '';
            nubeSec.style.transform = '';
          }, 260);
        }
      }, { passive: true });
    })();

    let tabCrossfadeTimer = null;

    window.switchTab = function(tabName, animateLens = true) {
      const wasAlreadyOnTab = currentActiveTab === tabName;
      if (wasAlreadyOnTab && tabName !== 'nube') {
        if (animateLens) positionNavGlassLens(tabName, false);
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }

      if (tabCrossfadeTimer) {
        clearTimeout(tabCrossfadeTimer);
        tabCrossfadeTimer = null;
      }

      const prevTabName = currentActiveTab;
      if (tabName !== 'nube') {
        lastMainTab = tabName;
        if (animateLens) {
          positionNavGlassLens(tabName, true);
        }
      }
      currentActiveTab = tabName;
      const isActivityFullView = tabName === 'nube';

      // Update dock active pills immediately so the lens & icon feel instant
      ['inicio', 'clientes', 'prestamos', 'mapa', 'nube'].forEach(t => {
        const navBtn = document.getElementById('nav-' + t);
        if (navBtn) {
          if (t === tabName) {
            navBtn.className = 'nav-btn nav-active-pill flex flex-col items-center py-1 rounded-full text-emerald-600 dark:text-emerald-400 font-bold';
          } else {
            navBtn.className = 'nav-btn flex flex-col items-center py-1 rounded-full text-slate-500 dark:text-slate-400 font-bold';
          }
        }
      });

      const applyTabSwap = () => {
        ['inicio', 'clientes', 'prestamos', 'mapa', 'nube'].forEach(t => {
          const sec = document.getElementById('tab-' + t);
          if (!sec) return;
          if (t === tabName) {
            sec.classList.remove('hidden', 'lg-tab-enter', 'lg-tab-exit', 'activity-opening', 'activity-closing');
            void sec.offsetWidth;
            sec.classList.add(t === 'nube' ? 'activity-opening' : 'lg-tab-enter');
          } else {
            sec.classList.add('hidden');
            sec.classList.remove('lg-tab-enter', 'lg-tab-exit', 'activity-opening', 'activity-closing');
          }
        });

        closeFabMenu();

        const mainHdr = document.getElementById('mainAppHeader');
        if (mainHdr) mainHdr.classList.toggle('hidden', isActivityFullView);

        const dock = document.getElementById('bottomGlassDock');
        if (dock) dock.classList.toggle('hidden', isActivityFullView);

        const fabWrap = document.getElementById('fabSpeedDial');
        if (fabWrap) fabWrap.classList.toggle('hidden', isActivityFullView);

        const topLeftBtn = document.getElementById('topLeftMenuBtn');
        if (topLeftBtn) topLeftBtn.classList.toggle('hidden', isActivityFullView);

        const topRightPill = document.getElementById('topRightGlassPill');
        if (topRightPill) topRightPill.classList.toggle('hidden', isActivityFullView);

        const footerSync = document.getElementById('activityFooterSyncLabel');
        const cloudTxt = document.getElementById('cloudText');
        if (footerSync && cloudTxt) {
          footerSync.textContent = `Estado: ${cloudTxt.textContent}`;
        }

        const fabIcon = document.getElementById('fabMainIcon');
        if (fabIcon) {
          fabIcon.setAttribute('data-lucide', 'plus');
        }

        document.body.classList.toggle('tab-mapa-active', tabName === 'mapa');
        if (typeof syncMapExpandedBodyClass === 'function') syncMapExpandedBodyClass();
        if (tabName !== 'nube') window.scrollTo(0, 0);

        if (tabName === 'mapa') {
          renderMapPinsAndRoute();
          if (!wasAlreadyOnTab || !mapInstance) {
            requestAnimationFrame(() => initOrUpdateMap());
          } else if (mapInstance) {
            requestAnimationFrame(() => mapInstance.resize());
          }
        } else if (tabName === 'clientes') {
          renderClientsList();
        } else if (tabName === 'prestamos') {
          renderLoansTab();
        } else if (tabName === 'nube') {
          renderMenuActivityHistory();
          refreshStorageMetrics(false);
        }
        if (typeof window.onAppTabChanged === 'function') {
          window.onAppTabChanged(tabName);
        }
        refreshIcons();
      };

      const prevSec = prevTabName && prevTabName !== 'nube' ? document.getElementById('tab-' + prevTabName) : null;
      const shouldCrossfade =
        !isActivityFullView &&
        prevSec &&
        !prevSec.classList.contains('hidden') &&
        prevTabName !== tabName &&
        !window.matchMedia('(prefers-reduced-motion: reduce)').matches;

      if (shouldCrossfade) {
        prevSec.classList.remove('lg-tab-enter');
        prevSec.classList.add('lg-tab-exit');
        tabCrossfadeTimer = setTimeout(() => {
          tabCrossfadeTimer = null;
          applyTabSwap();
        }, 95);
      } else {
        applyTabSwap();
      }
    };

    window.renderAll = function() {
      const today = getLocalTodayStr();
      document.getElementById('headerDateLabel').textContent = new Date().toLocaleDateString('es-PE', {
        weekday: 'long', day: 'numeric', month: 'short'
      });

      const validClientIds = new Set((appData.clients || []).map(c => c.id));
      const validLoans = (appData.loans || []).filter(l => validClientIds.has(l.clientId));
      const totalLoans = validLoans.length;
      const activeLoansAll = validLoans.filter(l => l.status === 'activo');
      const paidLoansAll = validLoans.filter(l => l.status === 'pagado');
      const refinLoansAll = validLoans.filter(l => l.status === 'refinanciado');

      const headerCounter = document.getElementById('headerLoansCounter');
      if (headerCounter) headerCounter.textContent = `${totalLoans} Préstamos (${activeLoansAll.length} act.)`;

      const setTextIf = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
      setTextIf('tabLoansTotalCount', totalLoans);
      setTextIf('tabLoansActiveCount', activeLoansAll.length);
      setTextIf('tabLoansPaidCount', paidLoansAll.length);
      setTextIf('tabLoansRefinCount', refinLoansAll.length);

      const isSundayToday = getPeruDayOfWeek() === 0;
      const cobradoLblEl = document.querySelector('#card-cobrado span');
      const porCobrarLblEl = document.querySelector('#card-porCobrar span');
      if (cobradoLblEl) cobradoLblEl.textContent = isSundayToday ? 'Abonos (Dom.)' : 'Cobrado Hoy';
      if (porCobrarLblEl) porCobrarLblEl.textContent = isSundayToday ? 'Mora Anterior' : 'Por Cobrar';

      const todayPayments = (appData.payments || []).filter(p => p.date === today && validClientIds.has(p.clientId));
      const cobradoHoy = todayPayments.reduce((s, p) => s + Number(p.amount), 0);
      let porCobrarHoy = 0;
      let saldoCalle = 0;
      const moraClientsSet = new Set();

      activeLoansAll.forEach(l => {
        const m = getLoanMetrics(l);
        saldoCalle += m.remaining;
        if (m.isDueToday) {
          porCobrarHoy += m.dueAmountUpToToday;
        }
        if (m.overdueQuotas > 0) {
          moraClientsSet.add(l.clientId);
        }
      });

      document.getElementById('kpiCobradoHoy').textContent = money(cobradoHoy);
      document.getElementById('kpiPorCobrarHoy').textContent = money(porCobrarHoy);
      document.getElementById('kpiSaldoCalle').textContent = money(saldoCalle);
      if (typeof updateDailyGoalUI === 'function') updateDailyGoalUI(cobradoHoy, porCobrarHoy, isSundayToday);
      const kpiMoraEl = document.getElementById('kpiEnMora');
      if (kpiMoraEl) {
        kpiMoraEl.textContent = moraClientsSet.size;
        kpiMoraEl.className = moraClientsSet.size > 0
          ? 'text-xl font-black tracking-tight text-rose-600 dark:text-rose-400'
          : 'text-xl font-black tracking-tight text-slate-900 dark:text-white';
      }

      let ef = 0, ya = 0, pl = 0;
      todayPayments.forEach(p => {
        const mNorm = String(p.method || '').trim().toLowerCase();
        if (mNorm === 'efectivo') ef += Number(p.amount);
        else if (mNorm === 'yape') ya += Number(p.amount);
        else if (mNorm === 'plin') pl += Number(p.amount);
      });
      document.getElementById('cajaEfectivo').textContent = money(ef);
      document.getElementById('cajaYape').textContent = money(ya);
      document.getElementById('cajaPlin').textContent = money(pl);
      document.getElementById('cajaCountBadge').textContent = isSundayToday
        ? `Dom. · ${todayPayments.length} abonos`
        : `${todayPayments.length} cobros`;

      const listEl = document.getElementById('todayCollectionList');
      listEl.innerHTML = '';
      const todayQuery = (document.getElementById('todaySearchInput')?.value || '').toLowerCase();
      // En domingo no se programan cuotas del día; solo se muestran cuotas vencidas en el filtro "En mora"
      const allDueLoans = isSundayToday
        ? []
        : activeLoansAll.filter(l => getLoanMetrics(l).isDueToday && !skippedRouteClientIdsToday.has(l.clientId));
      const upcomingLoans = activeLoansAll
        .filter(l => getLoanMetrics(l).isUpcoming)
        .sort((a, b) => (getLoanMetrics(a).nextDueDate || '').localeCompare(getLoanMetrics(b).nextDueDate || ''));
      const overdueLoansToday = activeLoansAll.filter(l => getLoanMetrics(l).overdueQuotas > 0);
      const paidTodayLoanIds = new Set(todayPayments.map(p => p.loanId));
      const paidTodayLoans = validLoans.filter(l => paidTodayLoanIds.has(l.id));

      const countUniqueClients = (arr) => new Set(arr.map(l => l.clientId)).size;
      const dueClientsCount = countUniqueClients(allDueLoans);
      setTextIf('todayChipCount-pendientes', dueClientsCount);
      setTextIf('todayChipCount-proximos', countUniqueClients(upcomingLoans));
      setTextIf('todayChipCount-mora', countUniqueClients(overdueLoansToday));
      setTextIf('todayChipCount-cobrados', countUniqueClients(paidTodayLoans));
      setTextIf('todayChipCount-todos', countUniqueClients(activeLoansAll));
      document.getElementById('pendientesCountLabel').textContent = isSundayToday
        ? 'Domingo (No laborable)'
        : `${dueClientsCount} pendientes`;
      const agendaRestBtn = document.getElementById('agendaRestoreSkippedBtn');
      const agendaSkipCnt = document.getElementById('agendaSkippedCount');
      if (agendaRestBtn && agendaSkipCnt) {
        agendaSkipCnt.textContent = skippedRouteClientIdsToday.size;
        agendaRestBtn.classList.toggle('hidden', skippedRouteClientIdsToday.size === 0);
      }

      let baseAgendaLoans = allDueLoans;
      if (todayAgendaFilter === 'proximos') baseAgendaLoans = upcomingLoans;
      else if (todayAgendaFilter === 'mora') baseAgendaLoans = overdueLoansToday;
      else if (todayAgendaFilter === 'cobrados') baseAgendaLoans = paidTodayLoans;
      else if (todayAgendaFilter === 'todos') baseAgendaLoans = activeLoansAll;
      else if (todayAgendaFilter === 'cercanos') {
        const originLat = lastUserCoords ? lastUserCoords[0] : DEFAULT_LAT;
        const originLng = lastUserCoords ? lastUserCoords[1] : DEFAULT_LNG;
        baseAgendaLoans = [...allDueLoans].sort((a, b) => {
          const ca = getSafeCoords(appData.clients.find(x => x.id === a.clientId));
          const cb = getSafeCoords(appData.clients.find(x => x.id === b.clientId));
          return haversineKm(originLat, originLng, ca.lat, ca.lng) - haversineKm(originLat, originLng, cb.lat, cb.lng);
        });
      }

      const filteredAgendaLoans = baseAgendaLoans.filter(l => {
        if (!todayQuery) return true;
        const c = appData.clients.find(x => x.id === l.clientId);
        const fullName = getClientNameParts(c).fullName.toLowerCase();
        return c && (fullName.includes(todayQuery) || (c.dni || '').includes(todayQuery) || (c.address || '').toLowerCase().includes(todayQuery));
      });

      if (!filteredAgendaLoans.length) {
        const emptyMsg = isSundayToday && (todayAgendaFilter === 'pendientes' || todayAgendaFilter === 'cercanos')
          ? '☀️ Domingo (día no laborable): no se programan cuotas hoy. La cobranza regular se reanuda el lunes.'
          : todayAgendaFilter === 'proximos'
            ? 'No hay cuotas futuras pendientes de cobro.'
            : todayAgendaFilter === 'mora'
              ? '✅ Ningún cliente tiene cuotas atrasadas.'
              : todayAgendaFilter === 'cobrados'
                ? (isSundayToday ? 'No se han registrado abonos voluntarios este domingo.' : 'Aún no hay cobros registrados hoy.')
                : '🎉 No quedan cobros pendientes por hoy.';
        listEl.innerHTML = `<div class="bg-white dark:bg-slate-900 rounded-2xl p-6 text-center border border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">${emptyMsg}</div>`;
      } else {
        const agendaChunks = [];
        if (todayAgendaFilter === 'mora' && filteredAgendaLoans.length > 0) {
          agendaChunks.push(`
            <div class="bg-rose-500/12 dark:bg-rose-500/15 border border-rose-500/25 rounded-2xl p-3 flex items-center justify-between gap-2">
              <div class="min-w-0">
                <p class="text-xs font-extrabold text-rose-800 dark:text-rose-200 truncate">Recordatorio masivo por WhatsApp</p>
                <p class="text-[10px] text-rose-700/80 dark:text-rose-300/80">${filteredAgendaLoans.length} cliente(s) con cuotas vencidas</p>
              </div>
              <button type="button" onclick="openBulkMoraModal()"
                class="bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[11px] px-3 py-2 rounded-full shrink-0 flex items-center gap-1.5 shadow-sm">
                <i data-lucide="megaphone" class="w-3.5 h-3.5"></i> Enviar (${filteredAgendaLoans.length})
              </button>
            </div>
          `);
        }
        const waLogoSvg = `<svg viewBox="0 0 24 24" class="w-3.5 h-3.5 fill-current shrink-0"><path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2.05 22l5.25-1.38c1.45.79 3.08 1.21 4.74 1.21 5.46 0 9.91-4.45 9.91-9.91 0-2.65-1.03-5.14-2.9-7.01A9.816 9.816 0 0 0 12.04 2zm5.82 14.01c-.25.7-1.44 1.33-2 1.42-.51.08-1.17.11-1.89-.12-.44-.14-1-.33-1.72-.64-3.03-1.31-5-4.35-5.15-4.55-.15-.2-1.23-1.64-1.23-3.13s.78-2.22 1.06-2.52c.28-.3.61-.38.81-.38.2 0 .41.01.58.01.19.01.44-.07.69.53.25.61.86 2.1.93 2.25.08.15.13.33.03.53-.1.2-.15.33-.3.51-.15.18-.32.4-.45.53-.15.15-.31.31-.13.61.18.3.79 1.31 1.7 2.12 1.17 1.04 2.16 1.37 2.46 1.52.3.15.48.13.66-.08.18-.2.76-.88.96-1.19.2-.3.41-.25.68-.15.28.1 1.77.84 2.07.99.3.15.51.23.58.35.08.13.08.73-.17 1.43z"/></svg>`;

        const clientsById = new Map((appData.clients || []).map(c => [c.id, c]));
        const groupedAgenda = [];
        const agendaMap = new Map();
        filteredAgendaLoans.forEach(loan => {
          const client = clientsById.get(loan.clientId);
          if (!client) return;
          if (!agendaMap.has(client.id)) {
            const entry = { client, loans: [] };
            agendaMap.set(client.id, entry);
            groupedAgenda.push(entry);
          }
          agendaMap.get(client.id).loans.push(loan);
        });

        groupedAgenda.forEach(group => {
          const { client, loans } = group;
          const primaryLoan = loans[0];
          const fullName = getClientNameParts(client).fullName;
          const metricsList = loans.map(l => getLoanMetrics(l));
          const totalDailyQuota = loans.reduce((s, l) => s + Number(l.dailyQuota || 0), 0);
          const totalRemaining = metricsList.reduce((s, m) => s + m.remaining, 0);
          const maxOverdue = Math.max(...metricsList.map(m => m.overdueQuotas));
          const paidTodaySum = metricsList.reduce((s, m) => s + m.paidTodayAmount, 0);
          const anyDueToday = metricsList.some(m => m.isDueToday);
          const isPaidToday = paidTodaySum > 0 && !anyDueToday;
          const hasActive = loans.some(l => l.status === 'activo');

          const avatar = safeImageSrc(client.photos?.photoProfile);
          const isExpanded = expandedTodayLoanId === client.id;
          const waPhone = cleanWaPhone(client.phone);
          const telHref = cleanTelHref(client.phone);
          const waMsgText = encodeURIComponent(buildWaMessage('today', {
            nombre: fullName,
            cuota: money(totalDailyQuota),
            saldo: money(totalRemaining)
          }));

          const priorityCls = maxOverdue > 0
            ? 'agenda-priority-mora'
            : (paidTodaySum > 0 ? 'agenda-priority-parcial' : '');
          const distLabel = (todayAgendaFilter === 'cercanos' && lastUserCoords)
            ? (() => {
                const sc = getSafeCoords(client);
                if (!sc.valid) return '';
                const dM = Math.round(haversineKm(lastUserCoords[0], lastUserCoords[1], sc.lat, sc.lng) * 1000);
                return `<span class="px-1.5 py-0.5 text-[9.5px] font-bold rounded bg-sky-100 dark:bg-sky-950 text-sky-700 dark:text-sky-300">${dM < 1000 ? dM + ' m' : (dM / 1000).toFixed(1) + ' km'}</span>`;
              })()
            : '';

          const collectAction = loans.length > 1
            ? `openClientCollectFlow('${escapeHTML(client.id)}')`
            : `openPaymentModal('${escapeHTML(primaryLoan.id)}')`;

          agendaChunks.push(`
            <div class="bg-white dark:bg-slate-900 rounded-2xl p-3.5 border border-slate-200 dark:border-slate-800 shadow-sm ${priorityCls}" data-today-card="${escapeHTML(client.id)}">
              <div class="flex items-center justify-between gap-2.5">
                <div onclick="openClientDetail('${escapeHTML(client.id)}')" class="flex items-center gap-3 flex-1 cursor-pointer min-w-0">
                  <img src="${avatar}" alt="${escapeHTML(fullName)}" class="w-11 h-11 rounded-xl object-cover bg-slate-100 dark:bg-slate-800 shrink-0" />
                  <div class="min-w-0">
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <p class="font-bold text-sm text-slate-800 dark:text-slate-100 truncate">${escapeHTML(fullName)}</p>
                      ${loans.length === 1 && metricsList[0].frequency !== 'daily' ? `<span class="px-1.5 py-0.5 text-[9.5px] font-extrabold rounded bg-violet-100 dark:bg-violet-950 text-violet-700 dark:text-violet-300">${escapeHTML(metricsList[0].freqMeta.label)}</span>` : ''}
                      ${loans.length > 1 ? `<span class="px-1.5 py-0.5 text-[10px] font-extrabold rounded bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300">${loans.length} cuotas</span>` : ''}
                      ${maxOverdue > 0 ? `<span class="px-1.5 py-0.5 text-[10px] font-bold rounded bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-400">Mora ${maxOverdue}${loans.length === 1 && metricsList[0].frequency !== 'daily' ? 'c' : 'd'}</span>` : ''}
                      ${isPaidToday ? `<span class="px-1.5 py-0.5 text-[10px] font-bold rounded bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-400">Pagó ${money(paidTodaySum)}</span>` : ''}
                      ${todayAgendaFilter === 'proximos' && metricsList[0]?.nextDueDate ? `<span class="px-1.5 py-0.5 text-[9.5px] font-bold rounded bg-sky-100 dark:bg-sky-950 text-sky-700 dark:text-sky-300">Vence ${escapeHTML(metricsList[0].nextDueDate)}</span>` : ''}
                      ${distLabel}
                    </div>
                    <p class="text-[11px] text-slate-500 dark:text-slate-400 truncate">${escapeHTML(client.address)}${loans.length === 1 ? ` • Cuota ${metricsList[0].paidQuotasFull}/${metricsList[0].totalCuotas}` : ''}</p>
                    <p class="text-xs font-extrabold text-emerald-700 dark:text-emerald-400 mt-0.5">Cuota: ${money(totalDailyQuota)}${loans.length === 1 ? metricsList[0].freqMeta.suffix : ''} <span class="text-slate-400 font-normal">• Saldo: ${money(totalRemaining)}</span></p>
                  </div>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  ${hasActive ? `
                    <button type="button" onclick="${collectAction}"
                      class="bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs px-3.5 py-2 rounded-full shadow-sm shrink-0 transition">
                      ${isPaidToday ? 'Abonar' : 'Cobrar'}
                    </button>` : `
                    <span class="px-2.5 py-1 rounded-full text-[10px] font-bold bg-sky-100 dark:bg-sky-950 text-sky-700 dark:text-sky-300 shrink-0">Pagado</span>`}
                  <button type="button" onclick="toggleTodayCardExpand('${escapeHTML(client.id)}')" data-tip="Más acciones rápidas"
                    class="today-expand-btn w-8 h-8 rounded-full bg-slate-100/90 dark:bg-white/10 text-slate-600 dark:text-slate-300 flex items-center justify-center transition">
                    <i data-lucide="chevron-down" class="today-chev w-4 h-4 transition-transform duration-300" style="${isExpanded ? 'transform: rotate(180deg);' : ''}"></i>
                  </button>
                </div>
              </div>
              <div class="lg-accordion ${isExpanded ? 'is-open' : ''}" id="todayAcc-${escapeHTML(client.id)}">
                <div class="lg-accordion-inner">
                  <div class="pt-2.5 border-t border-slate-200/70 dark:border-white/10 grid grid-cols-4 gap-1.5">
                    <a href="${telHref}" data-tip="Llamada telefónica directa"
                      class="route-mini-btn flex flex-col items-center justify-center gap-1 py-2 px-1 rounded-2xl bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20 text-[10px] font-bold">
                      <i data-lucide="phone" class="w-3.5 h-3.5"></i>
                      <span>Llamar</span>
                    </a>
                    <a href="https://wa.me/${waPhone}?text=${waMsgText}" target="_blank" rel="noopener noreferrer" data-tip="Enviar mensaje por WhatsApp"
                      class="route-mini-btn flex flex-col items-center justify-center gap-1 py-2 px-1 rounded-2xl bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20 text-[10px] font-bold">
                      ${waLogoSvg}
                      <span>Mensaje</span>
                    </a>
                    <button type="button" onclick="skipStopFromRouteToday('${escapeHTML(client.id)}')" data-tip="Omitir de la agenda de hoy"
                      class="route-mini-btn flex flex-col items-center justify-center gap-1 py-2 px-1 rounded-2xl bg-slate-200/70 dark:bg-white/10 text-slate-700 dark:text-slate-200 text-[10px] font-bold">
                      <i data-lucide="skip-forward" class="w-3.5 h-3.5"></i>
                      <span>Omitir</span>
                    </button>
                    <button type="button" onclick="navigateToClientInApp('${escapeHTML(client.id)}')" data-tip="Ir directo en Ruta GPS"
                      class="route-mini-btn flex flex-col items-center justify-center gap-1 py-2 px-1 rounded-2xl bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/25 text-[10px] font-bold">
                      <i data-lucide="navigation" class="w-3.5 h-3.5"></i>
                      <span>Mapa</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>
          `);
        });
        listEl.innerHTML = agendaChunks.join('');
      }

      if (activeKpiDrawer) renderKpiDrawerContent(activeKpiDrawer);
      // Lazy tab rendering: only rebuild the currently visible tab (eliminates hidden-tab & OSRM storms on every render/keystroke!)
      if (!document.getElementById('modalCajaHistory')?.classList.contains('hidden')) renderCajaHistoryList();
      if (currentActiveTab === 'clientes') renderClientsList();
      if (currentActiveTab === 'prestamos') renderLoansTab();
      if (currentActiveTab === 'nube') {
        renderMenuActivityHistory();
        refreshStorageMetrics(false);
      }
      if (currentActiveTab === 'mapa' && mapInstance) renderMapPinsAndRoute();
      if (document.body.classList.contains('role-admin-mode') && typeof window.renderAdminCarteraList === 'function') {
        window.renderAdminCarteraList();
      }
      _scopedRefreshIcons(listEl);
    };

    window.debouncedTodaySearch = debounce(() => {
      window.renderAll();
    }, 180);

    window.toggleKpiDetail = function(type) {
      activeKpiDrawer = type;
      renderKpiDrawerContent(type);
      openModalAtOrigin('modalKpiDetail');
      refreshIcons();
    };

    window.closeKpiDetail = function() {
      activeKpiDrawer = null;
      closeModal('modalKpiDetail');
    };

    window.sendOverdueWhatsApp = function(loanId) {
      const loan = appData.loans.find(l => l.id === loanId);
      if (!loan) return;
      const client = appData.clients.find(c => c.id === loan.clientId);
      const m = getLoanMetrics(loan);
      const overdueAmt = m.overdueQuotas * loan.dailyQuota;
      const text = buildWaMessage('overdue', {
        nombre: getClientNameParts(client).fullName,
        cuotas_mora: m.overdueQuotas,
        atraso: money(overdueAmt),
        saldo: money(m.remaining),
        cuota: money(loan.dailyQuota)
      });
      window.open(`https://wa.me/${cleanWaPhone(client?.phone)}?text=${encodeURIComponent(text)}`, '_blank');
    };

    function renderKpiDrawerContent(type) {
      const titleEl = document.getElementById('kpiDrawerTitle');
      const bodyEl = document.getElementById('kpiDrawerBody');
      const today = getLocalTodayStr();
      bodyEl.innerHTML = '';

      if (type === 'cobrado') {
        titleEl.textContent = 'Detalle de Cobros Realizados Hoy';
        const list = appData.payments.filter(p => p.date === today && appData.clients.some(c => c.id === p.clientId));
        if (!list.length) {
          bodyEl.innerHTML = '<p class="text-xs text-slate-400">Aún no hay pagos registrados hoy.</p>';
          return;
        }
        list.forEach(p => {
          const c = appData.clients.find(x => x.id === p.clientId);
          bodyEl.innerHTML += `
            <div class="flex items-center justify-between gap-2 text-xs bg-slate-50 dark:bg-slate-800 p-2.5 rounded-xl border border-slate-200/70 dark:border-slate-700/70">
              <div class="min-w-0">
                <p class="font-bold text-slate-800 dark:text-slate-100 truncate">${escapeHTML(getClientNameParts(c).fullName)} <span class="text-[10px] font-normal text-slate-500">(${escapeHTML(p.time || '')})</span></p>
                <p class="text-[11px] text-slate-500 dark:text-slate-400 truncate">${escapeHTML(p.method)}${p.note ? ' • "' + escapeHTML(p.note) + '"' : ''}</p>
              </div>
              <div class="flex items-center gap-2 shrink-0">
                <span class="font-black text-emerald-600 dark:text-emerald-400">${money(p.amount)}</span>
                <button type="button" onclick="closeKpiDetail(); annulPayment('${escapeHTML(p.id)}')"
                  class="px-2 py-1 rounded-lg bg-rose-100 dark:bg-rose-950 hover:bg-rose-200 text-rose-700 dark:text-rose-300 font-bold text-[10px] transition">
                  Revocar
                </button>
              </div>
            </div>`;
        });
      } else if (type === 'porCobrar') {
        titleEl.textContent = 'Clientes Pendientes de Cobro Hoy';
        const list = appData.loans.filter(l => l.status === 'activo' && appData.clients.some(c => c.id === l.clientId) && getLoanMetrics(l).isDueToday);
        if (!list.length) {
          bodyEl.innerHTML = '<p class="text-xs text-slate-400">Todos los cobros del día están cubiertos.</p>';
          return;
        }
        const byClient = new Map();
        list.forEach(l => {
          const c = appData.clients.find(x => x.id === l.clientId);
          if (!c) return;
          if (!byClient.has(c.id)) byClient.set(c.id, { client: c, loans: [] });
          byClient.get(c.id).loans.push(l);
        });
        byClient.forEach(({ client: c, loans }) => {
          const totalQ = loans.reduce((s, l) => s + Number(l.dailyQuota || 0), 0);
          bodyEl.innerHTML += `
            <div class="flex items-center justify-between gap-2 text-xs bg-amber-50/60 dark:bg-amber-950/40 p-2.5 rounded-xl">
              <div class="min-w-0">
                <p class="font-bold text-slate-800 dark:text-slate-100 truncate">${escapeHTML(getClientNameParts(c).fullName)}${loans.length > 1 ? ` <span class="text-[10px] font-extrabold text-indigo-600 dark:text-indigo-300">×${loans.length}</span>` : ''}</p>
                <p class="text-[11px] text-slate-500 dark:text-slate-400 truncate">${escapeHTML(c.address || '')}</p>
              </div>
              <button type="button" onclick="closeKpiDetail(); openClientCollectFlow('${escapeHTML(c.id)}')" class="bg-amber-600 text-white font-bold px-2.5 py-1.5 rounded-full text-[11px] shrink-0">Cobrar ${money(totalQ)}</button>
            </div>`;
        });
      } else if (type === 'calle') {
        titleEl.textContent = 'Desglose de Saldo en Calle (Cartera Activa)';
        const allActive = appData.loans.filter(l => l.status === 'activo');
        const validList = allActive.filter(l => appData.clients.some(c => c.id === l.clientId));

        if (!validList.length) {
          bodyEl.innerHTML = '<p class="text-xs text-slate-400">No hay préstamos activos.</p>';
          return;
        }

        validList.forEach(l => {
          const c = appData.clients.find(x => x.id === l.clientId);
          const m = getLoanMetrics(l);
          bodyEl.innerHTML += `
            <div class="flex items-center justify-between gap-2 text-xs bg-blue-50/50 dark:bg-blue-950/40 p-2.5 rounded-xl border border-blue-200/50 dark:border-blue-900/50">
              <div class="min-w-0">
                <p class="font-bold text-slate-800 dark:text-slate-100 truncate">${escapeHTML(getClientNameParts(c).fullName)}</p>
                <p class="text-[11px] text-slate-500 dark:text-slate-400">Avance: ${m.paidQuotasFull}/24 cuotas • Total: ${money(l.total)}</p>
              </div>
              <div class="flex items-center gap-2 shrink-0">
                <span class="font-black text-blue-700 dark:text-blue-400">${money(m.remaining)}</span>
                <button type="button" onclick="closeKpiDetail(); openClientDetail('${escapeHTML(l.clientId)}', '${escapeHTML(l.id)}')"
                  class="px-2 py-1 rounded-lg bg-slate-900 dark:bg-slate-700 text-white font-bold text-[10px]">
                  Ver Ficha
                </button>
              </div>
            </div>`;
        });
      } else if (type === 'mora') {
        titleEl.textContent = 'Clientes con Cuotas Atrasadas';
        const list = appData.loans.filter(l => l.status === 'activo' && appData.clients.some(c => c.id === l.clientId) && getLoanMetrics(l).overdueQuotas > 0);
        if (!list.length) {
          bodyEl.innerHTML = '<p class="text-xs text-emerald-600 dark:text-emerald-400 font-semibold">¡Excelente! Ningún cliente tiene cuotas vencidas.</p>';
          return;
        }
        bodyEl.innerHTML += `
          <button type="button" onclick="closeKpiDetail(); openBulkMoraModal()"
            class="w-full mb-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs py-2.5 px-3 rounded-full flex items-center justify-center gap-1.5 shadow-sm">
            <i data-lucide="megaphone" class="w-3.5 h-3.5"></i> Recordatorio Masivo WhatsApp (${list.length})
          </button>
        `;
        list.forEach(l => {
          const c = appData.clients.find(x => x.id === l.clientId);
          const m = getLoanMetrics(l);
          bodyEl.innerHTML += `
            <div class="flex items-center justify-between text-xs bg-rose-50 dark:bg-rose-950/40 p-2.5 rounded-xl">
              <div>
                <p class="font-bold text-rose-900 dark:text-rose-200">${escapeHTML(getClientNameParts(c).fullName)} (${m.overdueQuotas} días atraso)</p>
                <p class="text-[11px] text-rose-700 dark:text-rose-400">Deuda atrasada: ${money(m.overdueQuotas * l.dailyQuota)}</p>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <button type="button" onclick="sendOverdueWhatsApp('${escapeHTML(l.id)}')" class="bg-emerald-600 text-white font-bold px-2 py-1.5 rounded-lg text-[11px]">WhatsApp</button>
                <button type="button" onclick="closeKpiDetail(); openClientDetail('${escapeHTML(l.clientId)}', '${escapeHTML(l.id)}')" class="bg-rose-600 text-white font-bold px-2 py-1.5 rounded-lg text-[11px]">Ver</button>
              </div>
            </div>`;
        });
      }
    }

    window.setTodayAgendaFilter = function(filter) {
      todayAgendaFilter = filter;
      ['pendientes', 'cercanos', 'mora', 'cobrados', 'todos'].forEach(f => {
        const btn = document.getElementById('todayChip-' + f);
        if (btn) btn.classList.toggle('active', f === filter);
      });
      if (filter === 'cercanos' && !lastUserCoords && navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(
          pos => { lastUserCoords = [pos.coords.latitude, pos.coords.longitude]; renderAll(); },
          () => {},
          { enableHighAccuracy: true, timeout: 4000 }
        );
      }
      renderAll();
    };

    window.setClientFilter = function(filter) {
      currentClientFilter = filter;
      ['todos', 'conPrestamo', 'mora', 'puntuales', 'sinPrestamo'].forEach(f => {
        const btn = document.getElementById('clientChip-' + f);
        if (btn) btn.classList.toggle('active', f === filter);
      });
      renderClientsList();
    };

    window.renderClientsList = function() {
      const q = (document.getElementById('clientSearchInput')?.value || '').toLowerCase();
      const container = document.getElementById('clientsListContainer');
      if (!container) return;
      container.innerHTML = '';

      const allClients = appData.clients || [];
      let countCon = 0, countMora = 0, countPuntual = 0, countSin = 0;

      allClients.forEach(c => {
        const activeL = appData.loans.filter(l => l.clientId === c.id && l.status === 'activo');
        const hasActive = activeL.length > 0;
        const hasMora = activeL.some(l => getLoanMetrics(l).overdueQuotas > 0);
        if (hasActive) countCon++;
        else countSin++;
        if (hasMora) countMora++;
        if (hasActive && !hasMora) countPuntual++;
      });

      const setC = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
      setC('clientChipCount-todos', allClients.length);
      setC('clientChipCount-conPrestamo', countCon);
      setC('clientChipCount-mora', countMora);
      setC('clientChipCount-puntuales', countPuntual);
      setC('clientChipCount-sinPrestamo', countSin);

      const filtered = allClients.filter(c => {
        const fullName = getClientNameParts(c).fullName.toLowerCase();
        const matchesQuery = fullName.includes(q) || (c.dni || '').includes(q) || (c.address || '').toLowerCase().includes(q);
        if (!matchesQuery) return false;
        if (currentClientFilter === 'todos') return true;
        const activeL = appData.loans.filter(l => l.clientId === c.id && l.status === 'activo');
        const hasActive = activeL.length > 0;
        const hasMora = activeL.some(l => getLoanMetrics(l).overdueQuotas > 0);
        if (currentClientFilter === 'conPrestamo') return hasActive;
        if (currentClientFilter === 'mora') return hasMora;
        if (currentClientFilter === 'puntuales') return hasActive && !hasMora;
        if (currentClientFilter === 'sinPrestamo') return !hasActive;
        return true;
      });

      if (!filtered.length) {
        container.innerHTML = `<div class="bg-white dark:bg-slate-900 p-6 rounded-2xl text-center text-xs text-slate-400 border border-slate-200 dark:border-slate-800">No se encontraron clientes.</div>`;
        return;
      }

      const waCliSvg = `<svg viewBox="0 0 24 24" class="w-3.5 h-3.5 fill-current shrink-0"><path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2.05 22l5.25-1.38c1.45.79 3.08 1.21 4.74 1.21 5.46 0 9.91-4.45 9.91-9.91 0-2.65-1.03-5.14-2.9-7.01A9.816 9.816 0 0 0 12.04 2zm5.82 14.01c-.25.7-1.44 1.33-2 1.42-.51.08-1.17.11-1.89-.12-.44-.14-1-.33-1.72-.64-3.03-1.31-5-4.35-5.15-4.55-.15-.2-1.23-1.64-1.23-3.13s.78-2.22 1.06-2.52c.28-.3.61-.38.81-.38.2 0 .41.01.58.01.19.01.44-.07.69.53.25.61.86 2.1.93 2.25.08.15.13.33.03.53-.1.2-.15.33-.3.51-.15.18-.32.4-.45.53-.15.15-.31.31-.13.61.18.3.79 1.31 1.7 2.12 1.17 1.04 2.16 1.37 2.46 1.52.3.15.48.13.66-.08.18-.2.76-.88.96-1.19.2-.3.41-.25.68-.15.28.1 1.77.84 2.07.99.3.15.51.23.58.35.08.13.08.73-.17 1.43z"/></svg>`;

      filtered.forEach(c => {
        const fullName = getClientNameParts(c).fullName;
        const clientLoans = appData.loans.filter(l => l.clientId === c.id);
        const activeLoan = clientLoans.find(l => l.status === 'activo');
        const activeCount = clientLoans.filter(l => l.status === 'activo').length;
        const score = getClientScore(c.id);
        const avatar = safeImageSrc(c.photos?.photoProfile);
        const photoCount = Object.keys(c.photos || {}).length;
        const isExpanded = expandedClientCardId === c.id;
        const waHref = `https://wa.me/${cleanWaPhone(c.phone)}`;

        container.innerHTML += `
          <div class="bg-white dark:bg-slate-900 p-3.5 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-sm hover:border-emerald-400/70 transition" data-client-card="${escapeHTML(c.id)}">
            <div class="flex items-center justify-between gap-2.5">
              <div onclick="openClientDetail('${escapeHTML(c.id)}')" class="flex items-center gap-3 min-w-0 flex-1 cursor-pointer">
                <img src="${avatar}" alt="${escapeHTML(fullName)}" class="w-12 h-12 rounded-2xl object-cover bg-slate-100 dark:bg-slate-800 shrink-0" />
                <div class="min-w-0">
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <p class="font-bold text-sm text-slate-800 dark:text-slate-100 truncate">${escapeHTML(fullName)}</p>
                    <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${score.color}">${escapeHTML(score.label)}</span>
                  </div>
                  <p class="text-[11px] text-slate-500 dark:text-slate-400 truncate">DNI: ${escapeHTML(c.dni)} • ${escapeHTML(c.address)}</p>
                  <div class="flex items-center gap-2 mt-1">
                    <span class="text-[10px] font-bold bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 px-2 py-0.5 rounded-md">
                      Préstamos: ${activeCount} activos / ${clientLoans.length} total
                    </span>
                    <span class="text-[10px] text-slate-400">📷 ${photoCount}/6</span>
                  </div>
                </div>
              </div>
              <button type="button" onclick="toggleClientCardExpand('${escapeHTML(c.id)}')" data-tip="Acciones rápidas del cliente"
                class="today-expand-btn w-8 h-8 rounded-full bg-slate-100/90 dark:bg-white/10 text-slate-600 dark:text-slate-300 flex items-center justify-center shrink-0 transition">
                <i data-lucide="chevron-down" class="cli-chev w-4 h-4 transition-transform duration-300" style="${isExpanded ? 'transform: rotate(180deg);' : ''}"></i>
              </button>
            </div>

            <div class="lg-accordion ${isExpanded ? 'is-open' : ''}" id="clientAcc-${escapeHTML(c.id)}">
              <div class="lg-accordion-inner">
                <div class="pt-2.5 border-t border-slate-200/70 dark:border-white/10 grid grid-cols-4 gap-1.5">
                  ${activeLoan ? `
                    <button type="button" onclick="openClientCollectFlow('${escapeHTML(c.id)}')" data-tip="Cobrar cuota del préstamo activo"
                      class="route-mini-btn flex flex-col items-center justify-center gap-1 py-2 px-1 rounded-2xl bg-emerald-600 text-white text-[10px] font-bold">
                      <i data-lucide="coins" class="w-3.5 h-3.5"></i>
                      <span>Cobrar</span>
                    </button>` : `
                    <button type="button" onclick="openNewLoanModal(); setTimeout(()=>{const s=document.getElementById('loanClientSelect'); if(s) s.value='${escapeHTML(c.id)}';}, 60);" data-tip="Otorgar nuevo préstamo"
                      class="route-mini-btn flex flex-col items-center justify-center gap-1 py-2 px-1 rounded-2xl bg-emerald-600 text-white text-[10px] font-bold">
                      <i data-lucide="plus-circle" class="w-3.5 h-3.5"></i>
                      <span>Préstamo</span>
                    </button>`}
                  <a href="${waHref}" target="_blank" rel="noopener noreferrer" data-tip="Escribir o llamar por WhatsApp"
                    class="route-mini-btn flex flex-col items-center justify-center gap-1 py-2 px-1 rounded-2xl bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20 text-[10px] font-bold">
                    ${waCliSvg}
                    <span>WhatsApp</span>
                  </a>
                  <button type="button" onclick="navigateToClientInApp('${escapeHTML(c.id)}')" data-tip="Ir a este cliente en Ruta GPS"
                    class="route-mini-btn flex flex-col items-center justify-center gap-1 py-2 px-1 rounded-2xl bg-sky-500/15 text-sky-700 dark:text-sky-300 border border-sky-500/25 text-[10px] font-bold">
                    <i data-lucide="navigation" class="w-3.5 h-3.5"></i>
                    <span>Ruta</span>
                  </button>
                  <button type="button" onclick="openClientFormModal('${escapeHTML(c.id)}')" data-tip="Editar datos y fotos del cliente"
                    class="route-mini-btn flex flex-col items-center justify-center gap-1 py-2 px-1 rounded-2xl bg-slate-200/70 dark:bg-white/10 text-slate-700 dark:text-slate-200 text-[10px] font-bold">
                    <i data-lucide="user-pen" class="w-3.5 h-3.5"></i>
                    <span>Editar</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        `;
      });
      refreshIcons();
    };

    window.setLoansFilter = function(filter) {
      currentLoansFilter = filter;
      ['todos', 'activo', 'pagado', 'refinanciado'].forEach(f => {
        const b = document.getElementById('loanFilter-' + f);
        if (b) b.classList.toggle('active', f === filter);
      });
      renderAllLoansList();
    };

    window.shiftCalendarMonth = function(delta) {
      calMonth += delta;
      if (calMonth < 0) { calMonth = 11; calYear--; }
      else if (calMonth > 11) { calMonth = 0; calYear++; }
      renderWorkCalendar();
    };

    window.selectCalendarDay = function(dateStr) {
      selectedCalendarDate = dateStr;
      renderWorkCalendar();
      renderCalendarDayDetail(dateStr);
    };

    function renderWorkCalendar() {
      const grid = document.getElementById('workCalendarGrid');
      const titleEl = document.getElementById('calendarMonthTitle');
      if (!grid || !titleEl) return;

      const monthDate = new Date(calYear, calMonth, 1);
      const rawMonth = monthDate.toLocaleDateString('es-PE', { month: 'long' });
      titleEl.textContent = `${rawMonth.charAt(0).toUpperCase() + rawMonth.slice(1)} ${calYear}`;

      let firstDayIdx = monthDate.getDay() - 1;
      if (firstDayIdx < 0) firstDayIdx = 6;

      const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate();
      const todayStr = getLocalTodayStr();

      let html = '';
      for (let empty = 0; empty < firstDayIdx; empty++) {
        html += `<div class="h-11 rounded-xl bg-slate-50/40 dark:bg-slate-800/30"></div>`;
      }

      for (let dayNum = 1; dayNum <= daysInMonth; dayNum++) {
        const dObj = new Date(calYear, calMonth, dayNum);
        const dateStr = formatDateStr(dObj);
        const isSunday = dObj.getDay() === 0;
        const isSelected = dateStr === selectedCalendarDate;

        let scheduledCount = 0;
        appData.loans.forEach(l => {
          if (l.status === 'activo') {
            const sched = Array.isArray(l.schedule) ? l.schedule : generate24Schedule(l.startDate);
            const quotaIdx = sched.indexOf(dateStr);
            if (quotaIdx !== -1) {
              const quotaNum = quotaIdx + 1;
              const paidQuotas = (Number(l.paidAmount || 0) / Number(l.dailyQuota || 1)) + 0.001;
              if (paidQuotas < quotaNum) {
                scheduledCount++;
              }
            }
          }
        });

        const paidCount = appData.payments.filter(p => p.date === dateStr).length;

        const hasOverdueOnDay = !isSunday && dateStr < todayStr && scheduledCount > 0;
        const isCurrentQuotaDay = !isSunday && dateStr === todayStr && scheduledCount > 0;

        let cellStyle = 'bg-white dark:bg-slate-800/80 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:border-indigo-400';
        if (isSunday) {
          cellStyle = 'bg-rose-50/60 dark:bg-rose-950/25 border-rose-100 dark:border-rose-900/40 text-rose-400';
        } else if (hasOverdueOnDay) {
          cellStyle = 'bg-rose-100/90 dark:bg-rose-950/70 border-rose-500 text-rose-900 dark:text-rose-200 font-bold';
        } else if (isCurrentQuotaDay) {
          cellStyle = 'bg-amber-100/90 dark:bg-amber-950/65 border-amber-500 text-amber-950 dark:text-amber-200 font-bold';
        } else if (paidCount > 0) {
          cellStyle = 'bg-emerald-100/90 dark:bg-emerald-950/65 border-emerald-500 text-emerald-950 dark:text-emerald-200 font-bold';
        }
        if (isSelected) {
          cellStyle += ' ring-2 ring-indigo-500';
        }

        html += `
          <button type="button" onclick="selectCalendarDay('${dateStr}'); openCalendarDayModal('${dateStr}')"
            class="h-11 rounded-xl border ${cellStyle} flex flex-col items-center justify-center p-1 transition">
            <span class="text-xs font-extrabold leading-none">${dayNum}</span>
            ${isSunday
              ? `<span class="text-[8px] mt-0.5 opacity-80">Descanso</span>`
              : `<div class="flex items-center gap-1 mt-1">
                  ${scheduledCount > 0 ? `<span class="text-[9px] font-bold px-1 rounded ${hasOverdueOnDay ? 'bg-rose-600 text-white' : isCurrentQuotaDay ? 'bg-amber-500 text-slate-950' : 'bg-slate-200/80 dark:bg-slate-700 text-slate-800 dark:text-slate-100'}">${scheduledCount}c</span>` : ''}
                  ${paidCount > 0 ? `<span class="text-[9px] font-bold px-1 rounded bg-emerald-600 text-white">${paidCount}✓</span>` : ''}
                </div>`
            }
          </button>
        `;
      }

      grid.innerHTML = html;
    }

    /* ==================== HISTORIAL DE CIERRE DE CAJA (UNIFICADO COBRADOR + EMPRESA) ==================== */
    let cajaHistMethodFilter = 'Todos';
    let cajaHistPeriod = 'hoy';
    let cajaHistOpen = false;
    let cajaTargetCollectorId = null;
    let cajaTargetCollectorName = null;

    function getYesterdayStr() {
      const d = new Date();
      d.setDate(d.getDate() - 1);
      return formatDateStr(d);
    }

    function classifyLoansNewVsRenewal(allLoans) {
      // A loan is a renewal if the same client already had an earlier loan
      const byClient = new Map();
      (allLoans || []).forEach(l => {
        if (!byClient.has(l.clientId)) byClient.set(l.clientId, []);
        byClient.get(l.clientId).push(l);
      });
      const renewalIds = new Set();
      byClient.forEach(list => {
        if (list.length <= 1) return;
        const sorted = [...list].sort((a, b) => {
          const da = String(a.startDate || '');
          const db = String(b.startDate || '');
          if (da !== db) return da.localeCompare(db);
          return Number(a.createdAt || 0) - Number(b.createdAt || 0);
        });
        for (let i = 1; i < sorted.length; i++) {
          renewalIds.add(sorted[i].id);
        }
      });
      return renewalIds;
    }

    window.openCajaHistoryModal = function(initialMethod = null, collectorFilter = null) {
      if (collectorFilter && typeof collectorFilter === 'object' && collectorFilter.collectorId) {
        cajaTargetCollectorId = collectorFilter.collectorId;
        cajaTargetCollectorName = collectorFilter.collectorName || 'Cobrador';
      } else {
        cajaTargetCollectorId = null;
        cajaTargetCollectorName = null;
      }
      const headTxt = document.getElementById('cajaModalHeadingText');
      const subTxt = document.getElementById('cajaModalSubtitle');
      if (headTxt) headTxt.textContent = cajaTargetCollectorName ? `Cierre · ${cajaTargetCollectorName}` : 'Cierre de Caja';
      if (subTxt) subTxt.textContent = cajaTargetCollectorName
        ? 'Pagos, préstamos nuevos y renovaciones del cobrador'
        : 'Pagos, préstamos nuevos y renovaciones';

      cajaHistPeriod = 'hoy';
      cajaWeekOffset = 0;
      setCajaHistoryPeriod('hoy');
      setCajaHistoryMethod(initialMethod || 'Todos');
      openModalAtOrigin('modalCajaHistory');
      refreshIcons();
    };

    window.toggleCajaHistoryPanel = function() {
      openCajaHistoryModal();
    };

    window.selectCajaMethodFilter = function(method) {
      openCajaHistoryModal(method);
    };

    let cajaWeekOffset = 0;

    window.shiftCajaWeek = function(delta) {
      cajaWeekOffset = Math.min(0, cajaWeekOffset + delta);
      renderCajaHistoryList();
    };

    window.setCajaHistoryPeriod = function(period) {
      const norm = period === 'dias' ? 'ayer' : period;
      cajaHistPeriod = norm;
      if (norm === 'semana') cajaWeekOffset = 0;
      ['hoy', 'ayer', 'semana', 'mes'].forEach(p => {
        const btn = document.getElementById('cajaPeriod-' + p);
        if (!btn) return;
        btn.className = p === norm
          ? 'flex-1 min-w-fit whitespace-nowrap px-3 py-1.5 rounded-xl bg-white dark:bg-slate-800 text-slate-900 dark:text-white font-bold text-[11px] shadow-2xs transition'
          : 'flex-1 min-w-fit whitespace-nowrap px-3 py-1.5 rounded-xl text-slate-600 dark:text-slate-300 font-semibold text-[11px] transition';
      });
      renderCajaHistoryList();
    };

    window.setCajaHistoryMethod = function(method) {
      cajaHistMethodFilter = method;
      ['Todos', 'Efectivo', 'Yape', 'Plin', 'Prestamos'].forEach(m => {
        const btn = document.getElementById('cajaHistFilter-' + m);
        if (!btn) return;
        btn.className = m === method
          ? 'flex-1 min-w-fit whitespace-nowrap px-2.5 py-1.5 rounded-xl bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-2xs transition'
          : 'flex-1 min-w-fit whitespace-nowrap px-2.5 py-1.5 rounded-xl text-slate-600 dark:text-slate-300 transition';
      });
      renderCajaHistoryList();
    };

    function getWeekRangeByOffset(offsetWeeks = 0) {
      const now = new Date();
      const day = now.getDay();
      const diffToMon = now.getDate() - day + (day === 0 ? -6 : 1) + (offsetWeeks * 7);
      const monday = new Date(now.getFullYear(), now.getMonth(), diffToMon);
      const sunday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6);
      return {
        startStr: formatDateStr(monday),
        endStr: formatDateStr(sunday),
        labelShort: `${monday.toLocaleDateString('es-PE', { day: 'numeric', month: 'short' })} – ${sunday.toLocaleDateString('es-PE', { day: 'numeric', month: 'short' })}`,
      };
    }

    function renderCajaHistoryList() {
      const listEl = document.getElementById('cajaHistoryList');
      if (!listEl) return;
      const today = getLocalTodayStr();
      const yesterday = getYesterdayStr();
      const isSundayToday = getPeruDayOfWeek() === 0;
      const weekRange = getWeekRangeByOffset(cajaWeekOffset);
      const monthStart = getStartOfMonthStr();

      // Filter clients/loans/payments by target collector when opened from Empresa Resumen
      const scopedClients = cajaTargetCollectorId
        ? (appData.clients || []).filter(c => c.assignedCollectorId === cajaTargetCollectorId)
        : (appData.clients || []);
      const scopedClientIds = new Set(scopedClients.map(c => c.id));
      const allValidIds = new Set((appData.clients || []).map(c => c.id));

      const allValidPays = (appData.payments || []).filter(p => {
        if (!allValidIds.has(p.clientId)) return false;
        if (!cajaTargetCollectorId) return true;
        return p.collectorId === cajaTargetCollectorId || scopedClientIds.has(p.clientId);
      });
      const allValidLoans = (appData.loans || []).filter(l => {
        if (!allValidIds.has(l.clientId)) return false;
        if (!cajaTargetCollectorId) return true;
        return l.createdBy === cajaTargetCollectorId || scopedClientIds.has(l.clientId);
      });
      const renewalLoanIds = classifyLoansNewVsRenewal(appData.loans || []);

      const weekBar = document.getElementById('cajaWeekNavBar');
      const weekLbl = document.getElementById('cajaWeekRangeLabel');
      const weekNextBtn = document.getElementById('cajaWeekNextBtn');
      if (weekBar) weekBar.classList.toggle('hidden', cajaHistPeriod !== 'semana');
      if (weekLbl && cajaHistPeriod === 'semana') {
        const prefix = cajaWeekOffset === 0 ? 'Esta semana' : cajaWeekOffset === -1 ? 'Semana pasada' : `Hace ${Math.abs(cajaWeekOffset)} sem.`;
        weekLbl.textContent = `${prefix} · ${weekRange.labelShort}`;
      }
      if (weekNextBtn) {
        weekNextBtn.disabled = cajaWeekOffset >= 0;
        weekNextBtn.classList.toggle('opacity-35', cajaWeekOffset >= 0);
      }

      const matchDate = (dt) => {
        if (!dt) return false;
        if (cajaHistPeriod === 'hoy') return dt === today;
        if (cajaHistPeriod === 'ayer') return dt === yesterday;
        if (cajaHistPeriod === 'semana') return dt >= weekRange.startStr && dt <= weekRange.endStr;
        if (cajaHistPeriod === 'mes') return dt >= monthStart && dt <= today;
        return false;
      };

      let titleText = isSundayToday ? 'Domingo (No laborable)' : 'Cierre de Hoy';
      if (cajaHistPeriod === 'ayer') {
        const yObj = parseLocalDate(yesterday);
        const yLbl = yObj.toLocaleDateString('es-PE', { weekday: 'long', day: 'numeric', month: 'short' });
        titleText = `Ayer · ${yLbl.charAt(0).toUpperCase() + yLbl.slice(1)}`;
      } else if (cajaHistPeriod === 'semana') {
        titleText = `Esta semana (${weekRange.labelShort})`;
      } else if (cajaHistPeriod === 'mes') {
        const monthName = new Date().toLocaleDateString('es-PE', { month: 'long', year: 'numeric' });
        titleText = `Este mes · ${monthName.charAt(0).toUpperCase() + monthName.slice(1)}`;
      }

      const periodPays = allValidPays.filter(p => matchDate(p.date));
      const periodLoans = allValidLoans.filter(l => matchDate(l.startDate));
      const newLoans = periodLoans.filter(l => !renewalLoanIds.has(l.id));
      const renewalLoans = periodLoans.filter(l => renewalLoanIds.has(l.id));

      let pEf = 0, pYa = 0, pPl = 0;
      periodPays.forEach(p => {
        if (p.method === 'Efectivo') pEf += Number(p.amount);
        else if (p.method === 'Yape') pYa += Number(p.amount);
        else if (p.method === 'Plin') pPl += Number(p.amount);
      });
      const pTotal = Math.round((pEf + pYa + pPl) * 100) / 100;
      const newPrincipal = Math.round(newLoans.reduce((s, l) => s + Number(l.principal || 0), 0) * 100) / 100;
      const renPrincipal = Math.round(renewalLoans.reduce((s, l) => s + Number(l.principal || 0), 0) * 100) / 100;
      const pDisbursed = Math.round((newPrincipal + renPrincipal) * 100) / 100;
      const pNet = Math.round((pTotal - pDisbursed) * 100) / 100;

      const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
      setTxt('cajaPeriodTitle', titleText);
      setTxt('cajaPeriodBreakdown', `Ef: ${money(pEf)} • Yape: ${money(pYa)} • Plin: ${money(pPl)}`);
      setTxt('cajaPeriodTotal', money(pTotal));
      setTxt('cajaPeriodDisbursed', money(pDisbursed));
      setTxt('cajaPeriodPayCount', `${periodPays.length}`);
      setTxt('cajaPeriodNewLoans', `${newLoans.length} · ${money(newPrincipal)}`);
      setTxt('cajaPeriodRenewals', `${renewalLoans.length} · ${money(renPrincipal)}`);

      const netEl = document.getElementById('cajaPeriodNet');
      if (netEl) {
        netEl.textContent = money(pNet);
        netEl.className = `text-sm font-black tabular-nums mt-0.5 ${pNet >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`;
      }

      const showPayments = cajaHistMethodFilter !== 'Prestamos';
      const showLoans = cajaHistMethodFilter === 'Todos' || cajaHistMethodFilter === 'Prestamos';

      let filteredPays = showPayments ? periodPays : [];
      if (showPayments && cajaHistMethodFilter !== 'Todos') {
        filteredPays = filteredPays.filter(p => p.method === cajaHistMethodFilter);
      }
      const filteredLoans = showLoans ? periodLoans : [];

      if (!filteredPays.length && !filteredLoans.length) {
        listEl.innerHTML = `<p class="text-slate-400 text-center py-8">${cajaHistPeriod === 'hoy' && isSundayToday ? '☀️ Día domingo (no laborable): sin movimientos registrados.' : 'Sin pagos ni préstamos registrados en este periodo.'}</p>`;
        return;
      }

      // For Esta semana / Este mes in "Todos" or method view, show clean daily grouped summaries (payments + loans per day)
      if ((cajaHistPeriod === 'semana' || cajaHistPeriod === 'mes') && cajaHistMethodFilter !== 'Prestamos') {
        const byDate = {};
        const ensureDay = (dt) => {
          if (!byDate[dt]) byDate[dt] = { date: dt, total: 0, ef: 0, ya: 0, pl: 0, count: 0, newCnt: 0, renCnt: 0, lent: 0 };
          return byDate[dt];
        };
        filteredPays.forEach(p => {
          const b = ensureDay(p.date);
          const amt = Number(p.amount);
          b.total += amt;
          b.count += 1;
          if (p.method === 'Efectivo') b.ef += amt;
          else if (p.method === 'Yape') b.ya += amt;
          else if (p.method === 'Plin') b.pl += amt;
        });
        filteredLoans.forEach(l => {
          const b = ensureDay(l.startDate);
          if (renewalLoanIds.has(l.id)) b.renCnt += 1;
          else b.newCnt += 1;
          b.lent += Number(l.principal || 0);
        });

        const sortedDays = Object.values(byDate).sort((a, b) => b.date.localeCompare(a.date));
        listEl.innerHTML = sortedDays.map(d => {
          const dObj = parseLocalDate(d.date);
          const label = dObj.toLocaleDateString('es-PE', { weekday: 'long', day: 'numeric', month: 'short' });
          const loanBadges = [
            d.newCnt ? `<span class="px-1.5 py-0.5 rounded-full bg-sky-500/12 text-sky-600 dark:text-sky-400 font-bold text-[9.5px]">${d.newCnt} nuevo${d.newCnt > 1 ? 's' : ''}</span>` : '',
            d.renCnt ? `<span class="px-1.5 py-0.5 rounded-full bg-violet-500/12 text-violet-600 dark:text-violet-400 font-bold text-[9.5px]">${d.renCnt} renov.</span>` : '',
          ].filter(Boolean).join(' ');
          return `
            <div onclick="openCalendarDayModal('${escapeHTML(d.date)}')" class="flex items-center justify-between gap-2 bg-slate-50 dark:bg-white/[0.04] border border-slate-200/70 dark:border-white/10 p-2.5 rounded-2xl cursor-pointer hover:opacity-90 active:scale-[0.99] transition">
              <div class="min-w-0 space-y-0.5">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <p class="font-bold text-slate-900 dark:text-white capitalize">${escapeHTML(label)}</p>
                  <span class="text-[10px] font-semibold text-slate-400">${d.count} cobros</span>
                  ${loanBadges}
                </div>
                <p class="text-[10px] text-slate-500 dark:text-slate-400 tabular-nums">Ef: ${money(d.ef)} • Yape: ${money(d.ya)} • Plin: ${money(d.pl)}${d.lent > 0 ? ` • Prestado: ${money(d.lent)}` : ''}</p>
              </div>
              <span class="font-black text-emerald-600 dark:text-emerald-400 shrink-0 tabular-nums">${money(d.total)}</span>
            </div>
          `;
        }).join('');
        return;
      }

      // Detailed movement feed (Hoy, Ayer, or Préstamos filter): combines Payments + New Loans + Renewals cleanly!
      const rows = [];
      filteredLoans.forEach(l => {
        const c = (appData.clients || []).find(x => x.id === l.clientId);
        const isRen = renewalLoanIds.has(l.id);
        const dtLbl = l.startDate ? formatDayNameAndNumber(l.startDate) : '';
        rows.push({
          sortTs: Number(l.createdAt || 0),
          sortKey: `${l.startDate || ''} 23:59`,
          html: `
            <div onclick="openClientDetail('${escapeHTML(l.clientId)}', '${escapeHTML(l.id)}')" class="cursor-pointer flex items-center justify-between gap-2 ${isRen ? 'bg-violet-500/[0.07] border-violet-500/20' : 'bg-sky-500/[0.07] border-sky-500/20'} border p-2.5 rounded-2xl active:scale-[0.99] transition">
              <div class="min-w-0">
                <div class="flex items-center gap-1.5">
                  <span class="px-1.5 py-0.5 rounded-full text-[9px] font-extrabold ${isRen ? 'bg-violet-500/20 text-violet-700 dark:text-violet-300' : 'bg-sky-500/20 text-sky-700 dark:text-sky-300'} shrink-0">${isRen ? 'Renovación' : 'Nuevo'}</span>
                  <p class="font-bold text-slate-900 dark:text-white truncate">${escapeHTML(getClientNameParts(c).fullName)}</p>
                </div>
                <p class="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">${dtLbl ? escapeHTML(dtLbl) + ' · ' : ''}Total ${money(l.total)} · Cuota ${money(l.dailyQuota)}/d</p>
              </div>
              <span class="font-black ${isRen ? 'text-violet-600 dark:text-violet-400' : 'text-sky-600 dark:text-sky-400'} shrink-0 tabular-nums">-${money(l.principal)}</span>
            </div>
          `,
        });
      });

      filteredPays.forEach(p => {
        const c = (appData.clients || []).find(x => x.id === p.clientId);
        rows.push({
          sortTs: Number(p.createdAt || 0),
          sortKey: `${p.date || ''} ${p.time || '00:00'}`,
          html: `
            <div onclick="openClientDetail('${escapeHTML(p.clientId)}', '${escapeHTML(p.loanId || '')}')" class="cursor-pointer flex items-center justify-between gap-2 bg-slate-50 dark:bg-white/[0.04] border border-slate-200/70 dark:border-white/10 p-2.5 rounded-2xl active:scale-[0.99] transition">
              <div class="min-w-0">
                <p class="font-bold text-slate-900 dark:text-white truncate">${escapeHTML(getClientNameParts(c).fullName)} <span class="text-[10px] font-medium text-slate-400">${escapeHTML(p.time || '')}</span></p>
                <p class="text-[10px] text-slate-500 dark:text-slate-400">${escapeHTML(p.method)}${p.note ? ' • ' + escapeHTML(p.note) : ''}</p>
              </div>
              <span class="font-black text-emerald-600 dark:text-emerald-400 shrink-0 tabular-nums">+${money(p.amount)}</span>
            </div>
          `,
        });
      });

      rows.sort((a, b) => (b.sortTs - a.sortTs) || b.sortKey.localeCompare(a.sortKey));
      listEl.innerHTML = rows.map(r => r.html).join('');
    }

    window.openCalendarDayModal = function(dateStr) {
      selectedCalendarDate = dateStr;
      renderCalendarDayDetail(dateStr);
      openModalAtOrigin('modalCalendarDayDetail');
      refreshIcons();
    };

    window.openCalendarDayHistoryModal = function() {
      const bodyEl = document.getElementById('calDayHistoryBody');
      if (!bodyEl) return;
      const validIds = new Set((appData.clients || []).map(c => c.id));
      const allPays = (appData.payments || []).filter(p => validIds.has(p.clientId));
      if (!allPays.length) {
        bodyEl.innerHTML = '<p class="text-slate-400 text-center py-4">No hay pagos anteriores registrados.</p>';
      } else {
        bodyEl.innerHTML = allPays.map(p => {
          const c = appData.clients.find(x => x.id === p.clientId);
          const l = appData.loans.find(x => x.id === p.loanId);
          const m = l ? getLoanMetrics(l) : null;
          return `
            <div class="flex items-center justify-between gap-2 bg-slate-50 dark:bg-slate-800/80 p-2.5 rounded-xl border border-slate-200/80 dark:border-slate-700">
              <div class="min-w-0">
                <p class="font-bold text-slate-800 dark:text-slate-100 truncate">${escapeHTML(getClientNameParts(c).fullName)} • <span class="text-emerald-600 dark:text-emerald-400">${money(p.amount)}</span></p>
                <p class="text-[10px] text-slate-500 dark:text-slate-400">Fecha: <b>${escapeHTML(p.date)}</b> ${escapeHTML(p.time || '')} • ${escapeHTML(p.method)}${m && m.overdueQuotas > 0 ? ' • <span class="text-rose-500 font-bold">Atraso ' + m.overdueQuotas + 'd</span>' : ''}</p>
              </div>
              <button type="button" onclick="closeModal('modalCalendarDayHistory'); closeModal('modalCalendarDayDetail'); openClientDetail('${escapeHTML(p.clientId)}', '${escapeHTML(p.loanId)}')"
                class="px-2.5 py-1 bg-slate-900 dark:bg-slate-700 text-white rounded-lg text-[10px] font-bold shrink-0">Ver Ficha</button>
            </div>
          `;
        }).join('');
      }
      openModalAtOrigin('modalCalendarDayHistory');
      refreshIcons();
    };

    function renderCalendarDayDetail(dateStr) {
      const titleEl = document.getElementById('calDetailDateTitle');
      const sumEl = document.getElementById('calDetailSummary');
      const bannerEl = document.getElementById('calDetailStatusBanner');
      const itemsEl = document.getElementById('calDetailItems');
      if (!titleEl || !sumEl || !itemsEl) return;

      const dObj = parseLocalDate(dateStr);
      const isSunday = dObj.getDay() === 0;
      const humanDate = dObj.toLocaleDateString('es-PE', { weekday: 'long', day: 'numeric', month: 'long' });
      titleEl.textContent = humanDate.charAt(0).toUpperCase() + humanDate.slice(1);

      if (isSunday) {
        sumEl.textContent = 'Domingo (No laborable)';
        if (bannerEl) bannerEl.innerHTML = `<div class="px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-[11px] font-bold">Día de descanso (sin cuotas)</div>`;
        itemsEl.innerHTML = `<p class="text-rose-600 dark:text-rose-400 font-medium">Día domingo: no se computan cuotas de 24 días.</p>`;
        return;
      }

      const scheduledLoans = [];
      appData.loans.forEach(l => {
        if (l.status === 'activo' && appData.clients.some(c => c.id === l.clientId)) {
          const sched = Array.isArray(l.schedule) ? l.schedule : generate24Schedule(l.startDate);
          const idx = sched.indexOf(dateStr);
          if (idx !== -1) {
            const quotaNum = idx + 1;
            const paidQuotas = (Number(l.paidAmount || 0) / Number(l.dailyQuota || 1)) + 0.001;
            if (paidQuotas < quotaNum) {
              scheduledLoans.push({ loan: l, quotaNum });
            }
          }
        }
      });

      const dayPayments = appData.payments.filter(p => p.date === dateStr && appData.clients.some(c => c.id === p.clientId));
      const totalScheduledAmt = scheduledLoans.reduce((s, x) => s + Number(x.loan.dailyQuota), 0);
      const totalPaidAmt = dayPayments.reduce((s, p) => s + Number(p.amount), 0);
      const hasAnyOverdue = scheduledLoans.some(x => getLoanMetrics(x.loan).overdueQuotas > 0);

      sumEl.textContent = `${scheduledLoans.length} programadas (${money(totalScheduledAmt)}) • Cobrado: ${money(totalPaidAmt)}`;

      if (bannerEl) {
        if (hasAnyOverdue) {
          bannerEl.innerHTML = `<div class="px-3 py-1.5 rounded-xl bg-rose-100 dark:bg-rose-950/60 text-rose-800 dark:text-rose-300 border border-rose-200 dark:border-rose-800 text-[11px] font-extrabold">⚠️ Aviso: Hay clientes con días de atraso / mora</div>`;
        } else {
          bannerEl.innerHTML = `<div class="px-3 py-1.5 rounded-xl bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 text-[11px] font-extrabold">✓ Pagos al día en la programación de este día</div>`;
        }
      }

      if (!scheduledLoans.length && !dayPayments.length) {
        itemsEl.innerHTML = `<p class="text-slate-400">Sin cuotas programadas ni pagos registrados en esta fecha.</p>`;
        return;
      }

      let html = '';
      const groupedCal = new Map();
      scheduledLoans.forEach(({ loan, quotaNum }) => {
        const c = appData.clients.find(x => x.id === loan.clientId);
        if (!c) return;
        if (!groupedCal.has(c.id)) groupedCal.set(c.id, { client: c, items: [] });
        groupedCal.get(c.id).items.push({ loan, quotaNum });
      });

      groupedCal.forEach(({ client: c, items }) => {
        const totalDayQuota = items.reduce((s, x) => s + Number(x.loan.dailyQuota || 0), 0);
        const maxMora = Math.max(...items.map(x => getLoanMetrics(x.loan).overdueQuotas));
        const quotaBadge = items.length > 1
          ? `<span class="text-[10px] font-extrabold text-indigo-600 dark:text-indigo-300">×${items.length} cuotas</span>`
          : `<span class="text-[10px] text-indigo-600 dark:text-indigo-400">(Cuota #${items[0].quotaNum}/24)</span>`;
        html += `
          <div class="flex items-center justify-between gap-2 bg-white dark:bg-slate-900 p-2.5 rounded-xl border border-slate-200/80 dark:border-slate-700">
            <div class="min-w-0">
              <p class="font-bold text-slate-800 dark:text-slate-100 truncate">${escapeHTML(getClientNameParts(c).fullName)} ${quotaBadge}</p>
              <p class="text-[10px] text-slate-500 dark:text-slate-400 truncate">${escapeHTML(c.address || '')} ${maxMora > 0 ? '• <span class="text-rose-600 font-bold">Mora ' + maxMora + 'd</span>' : ''}</p>
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <span class="font-extrabold text-amber-700 dark:text-amber-400">${money(totalDayQuota)}</span>
              <button type="button" onclick="closeModal('modalCalendarDayDetail'); openClientCollectFlow('${escapeHTML(c.id)}')"
                class="px-2.5 py-1 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-[10px]">Cobrar</button>
              <button type="button" onclick="closeModal('modalCalendarDayDetail'); openClientDetail('${escapeHTML(c.id)}')"
                class="px-2 py-1 rounded-full bg-slate-900 dark:bg-slate-700 text-white font-bold text-[10px]">Ficha</button>
            </div>
          </div>`;
      });

      dayPayments.forEach(p => {
        const c = appData.clients.find(x => x.id === p.clientId);
        html += `
          <div class="flex items-center justify-between gap-2 bg-emerald-50 dark:bg-emerald-950/50 p-2.5 rounded-xl border border-emerald-200/70 dark:border-emerald-900">
            <div class="min-w-0">
              <p class="font-bold text-emerald-900 dark:text-emerald-200 truncate">✓ Pagó: ${escapeHTML(getClientNameParts(c).fullName)} (${escapeHTML(p.method)})</p>
              ${p.note ? `<p class="text-[10px] text-emerald-700 dark:text-emerald-400">Nota: ${escapeHTML(p.note)}</p>` : ''}
            </div>
            <div class="flex items-center gap-1.5 shrink-0">
              <span class="font-black text-emerald-700 dark:text-emerald-400">${money(p.amount)}</span>
              <button type="button" onclick="closeModal('modalCalendarDayDetail'); openClientDetail('${escapeHTML(p.clientId)}', '${escapeHTML(p.loanId)}')"
                class="px-2 py-1 rounded-lg bg-emerald-700 text-white font-bold text-[10px]">Ver Ficha</button>
            </div>
          </div>`;
      });

      itemsEl.innerHTML = html;
    }

    let expandedLoanRowIdInTab = null;

    window.toggleLoanRowInTab = function(clientId) {
      const prevId = expandedLoanRowIdInTab;
      expandedLoanRowIdInTab = prevId === clientId ? null : clientId;
      if (prevId && prevId !== clientId) {
        const prevAcc = document.getElementById('loanTabAcc-' + prevId);
        const prevCard = document.querySelector(`[data-loan-tab-card="${prevId}"]`);
        if (prevAcc) prevAcc.classList.remove('is-open');
        const prevChev = prevCard?.querySelector('.loan-tab-chev');
        if (prevChev) prevChev.style.transform = 'rotate(0deg)';
      }
      const curAcc = document.getElementById('loanTabAcc-' + clientId);
      const curCard = document.querySelector(`[data-loan-tab-card="${clientId}"]`);
      if (curAcc) {
        const isNowOpen = expandedLoanRowIdInTab === clientId;
        curAcc.classList.toggle('is-open', isNowOpen);
        const curChev = curCard?.querySelector('.loan-tab-chev');
        if (curChev) curChev.style.transform = isNowOpen ? 'rotate(180deg)' : 'rotate(0deg)';
      } else {
        renderAllLoansList();
      }
    };

    function renderAllLoansList() {
      const container = document.getElementById('allLoansListContainer');
      if (!container) return;

      const list = appData.loans.filter(l => {
        const hasClient = appData.clients.some(c => c.id === l.clientId);
        if (!hasClient) return false;
        return currentLoansFilter === 'todos' || l.status === currentLoansFilter;
      });
      if (!list.length) {
        container.innerHTML = `<p class="text-xs text-slate-400 text-center py-4">No hay préstamos en esta categoría.</p>`;
        return;
      }

      // Agrupar préstamos por cliente (1 tarjeta unificada por cliente, sin duplicados)
      const grouped = [];
      const groupMap = new Map();
      list.forEach(l => {
        const c = appData.clients.find(x => x.id === l.clientId);
        if (!c) return;
        if (!groupMap.has(c.id)) {
          const entry = { client: c, loans: [] };
          groupMap.set(c.id, entry);
          grouped.push(entry);
        }
        groupMap.get(c.id).loans.push(l);
      });

      const waLoanSvg = `<svg viewBox="0 0 24 24" class="w-3.5 h-3.5 fill-current"><path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2.05 22l5.25-1.38c1.45.79 3.08 1.21 4.74 1.21 5.46 0 9.91-4.45 9.91-9.91 0-2.65-1.03-5.14-2.9-7.01A9.816 9.816 0 0 0 12.04 2zm5.82 14.01c-.25.7-1.44 1.33-2 1.42-.51.08-1.17.11-1.89-.12-.44-.14-1-.33-1.72-.64-3.03-1.31-5-4.35-5.15-4.55-.15-.2-1.23-1.64-1.23-3.13s.78-2.22 1.06-2.52c.28-.3.61-.38.81-.38.2 0 .41.01.58.01.19.01.44-.07.69.53.25.61.86 2.1.93 2.25.08.15.13.33.03.53-.1.2-.15.33-.3.51-.15.18-.32.4-.45.53-.15.15-.31.31-.13.61.18.3.79 1.31 1.7 2.12 1.17 1.04 2.16 1.37 2.46 1.52.3.15.48.13.66-.08.18-.2.76-.88.96-1.19.2-.3.41-.25.68-.15.28.1 1.77.84 2.07.99.3.15.51.23.58.35.08.13.08.73-.17 1.43z"/></svg>`;

      container.innerHTML = grouped.map(({ client: c, loans }) => {
        const metrics = loans.map(l => ({ loan: l, m: getLoanMetrics(l) }));
        const activeSubMetrics = metrics.filter(x => x.loan.status === 'activo');
        const pastSubMetrics = metrics.filter(x => x.loan.status !== 'activo');
        const summaryMetrics = activeSubMetrics.length > 0 ? activeSubMetrics : metrics;
        const summaryCount = summaryMetrics.length;
        const totalAmt = summaryMetrics.reduce((s, x) => s + Number(x.loan.total || 0), 0);
        const totalRem = summaryMetrics.reduce((s, x) => s + x.m.remaining, 0);
        const totalPaidQuotas = summaryMetrics.reduce((s, x) => s + x.m.paidQuotasFull, 0);
        const totalTargetQuotas = summaryMetrics.reduce((s, x) => s + (Array.isArray(x.loan.schedule) && x.loan.schedule.length ? x.loan.schedule.length : 24), 0);
        const maxOverdue = Math.max(0, ...summaryMetrics.map(x => x.m.overdueQuotas));
        const hasActive = activeSubMetrics.length > 0;
        const allPaid = loans.every(l => l.status === 'pagado');
        const isOpen = expandedLoanRowIdInTab === c.id;
        const pct = totalTargetQuotas > 0 ? Math.min(100, Math.round((totalPaidQuotas / totalTargetQuotas) * 100)) : 0;

        const statusDot = hasActive
          ? (maxOverdue > 0 ? 'bg-rose-500' : 'bg-emerald-500')
          : allPaid
            ? 'bg-sky-500'
            : 'bg-amber-500';
        const barColor = maxOverdue > 0 ? 'bg-rose-500' : (allPaid ? 'bg-sky-500' : 'bg-emerald-500');

        const renderSubLoanCard = ({ loan: l, m }, idx) => `
          <div class="bg-white/75 dark:bg-slate-900/80 border border-slate-200/70 dark:border-white/10 rounded-xl p-2.5 space-y-2">
            <div class="flex items-center justify-between gap-2 text-[11px]">
              <div class="min-w-0">
                <p class="font-extrabold text-slate-800 dark:text-slate-100">
                  ${loans.length > 1 ? `Crédito #${idx + 1} • ` : ''}<span class="uppercase text-[10px] ${l.status === 'activo' ? 'text-emerald-600 dark:text-emerald-400' : l.status === 'pagado' ? 'text-sky-600 dark:text-sky-400' : 'text-amber-600 dark:text-amber-400'}">${escapeHTML(l.status)}</span>
                  ${m.overdueQuotas > 0 ? ` <span class="text-rose-600 dark:text-rose-400 font-bold">(Mora ${m.overdueQuotas}d)</span>` : ''}
                </p>
                <p class="text-[10px] text-slate-500 dark:text-slate-400">Cuota ${m.paidQuotasFull}/24 (${money(l.dailyQuota)}/d) • Saldo: <b class="text-rose-600 dark:text-rose-400">${money(m.remaining)}</b></p>
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <button type="button" onclick="sendLoanSummaryWhatsApp('${escapeHTML(l.id)}')" data-tip="Enviar resumen por WhatsApp"
                  class="route-icon-btn bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
                  ${waLoanSvg}
                </button>
                ${l.status === 'activo' ? `
                  <button type="button" onclick="openRefinanceModal('${escapeHTML(l.id)}')" data-tip="Refinanciar este préstamo"
                    class="route-icon-btn bg-amber-500/15 text-amber-600 dark:text-amber-300 border border-amber-500/30">
                    <i data-lucide="refresh-cw" class="w-3.5 h-3.5"></i>
                  </button>
                  <button type="button" onclick="openPaymentModal('${escapeHTML(l.id)}')" data-tip="Cobrar cuota ahora"
                    class="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-full text-xs font-bold shadow-sm">
                    Cobrar
                  </button>` : ''}
              </div>
            </div>
          </div>
        `;
        const pastSubGroupId = `tabPastLoans-${c.id.replace(/[^a-zA-Z0-9_-]/g, '')}`;
        const subLoansHtml = activeSubMetrics.map((x, idx) => renderSubLoanCard(x, idx)).join('') + (
          pastSubMetrics.length > 0 ? `
            <div class="rounded-xl border border-slate-200/80 dark:border-white/10 bg-white/50 dark:bg-white/[0.03] overflow-hidden">
              <button type="button" onclick="event.stopPropagation(); togglePastLoansGroup('${pastSubGroupId}')"
                class="w-full px-3 py-2 flex items-center justify-between gap-2 text-[11px] font-bold text-slate-600 dark:text-slate-300 hover:bg-slate-100/70 dark:hover:bg-white/[0.06] transition">
                <span class="flex items-center gap-1.5">
                  <i data-lucide="archive" class="w-3.5 h-3.5 text-sky-500"></i>
                  Créditos anteriores (${pastSubMetrics.length})
                </span>
                <i id="chev-${pastSubGroupId}" data-lucide="chevron-down" class="w-3.5 h-3.5 text-slate-400 transition-transform duration-200"></i>
              </button>
              <div id="${pastSubGroupId}" class="hidden p-2 pt-0 space-y-2 max-h-56 overflow-y-auto overscroll-contain">
                ${pastSubMetrics.map((x, idx) => renderSubLoanCard(x, idx)).join('')}
              </div>
            </div>
          ` : ''
        );

        return `
          <div class="bg-slate-50/80 dark:bg-slate-800/70 border border-slate-200/80 dark:border-slate-700/80 rounded-2xl px-3 py-2.5 transition" data-loan-tab-card="${escapeHTML(c.id)}">
            <div onclick="toggleLoanRowInTab('${escapeHTML(c.id)}')" class="flex items-center justify-between gap-2.5 cursor-pointer">
              <div class="min-w-0 flex-1 space-y-1">
                <div class="flex items-center gap-1.5 min-w-0">
                  <span class="w-2 h-2 rounded-full ${statusDot} shrink-0"></span>
                  <p class="font-bold text-[13px] text-slate-800 dark:text-slate-100 truncate">${escapeHTML(getClientNameParts(c).fullName)}</p>
                  ${summaryCount > 1 ? `<span class="text-[9.5px] font-extrabold px-1.5 py-0.5 rounded-full bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 shrink-0">×${summaryCount}</span>` : ''}
                  ${maxOverdue > 0 ? `<span class="text-[9.5px] font-bold px-1.5 py-0.5 rounded-full bg-rose-500/15 text-rose-600 dark:text-rose-400 shrink-0">Mora ${maxOverdue}d</span>` : ''}
                </div>
                <div class="flex items-center gap-2 pl-3.5">
                  <div class="flex-1 h-1.5 rounded-full bg-slate-200/80 dark:bg-white/10 overflow-hidden max-w-[130px]">
                    <div class="h-full rounded-full ${barColor} transition-all duration-300" style="width:${pct}%"></div>
                  </div>
                  <span class="text-[10.5px] font-bold text-slate-500 dark:text-slate-400 shrink-0 tabular-nums">${summaryCount > 1 ? `${totalPaidQuotas}/${totalTargetQuotas} cuotas` : `${totalPaidQuotas}/${totalTargetQuotas}`}</span>
                </div>
              </div>
              <div class="flex items-center gap-2 shrink-0">
                <div class="text-right">
                  <p class="text-xs font-black text-slate-800 dark:text-slate-100">${money(totalAmt)}</p>
                  <p class="text-[10px] font-bold text-rose-600 dark:text-rose-400">${money(totalRem)}</p>
                </div>
                <button type="button" aria-label="Desplegar"
                  class="today-expand-btn w-7 h-7 rounded-full bg-white/80 dark:bg-white/10 border border-slate-200/80 dark:border-white/15 flex items-center justify-center text-slate-500 dark:text-slate-300">
                  <i data-lucide="chevron-down" class="loan-tab-chev w-3.5 h-3.5 transition-transform duration-300" style="${isOpen ? 'transform: rotate(180deg);' : ''}"></i>
                </button>
              </div>
            </div>

            <div class="lg-accordion ${isOpen ? 'is-open' : ''}" id="loanTabAcc-${escapeHTML(c.id)}">
              <div class="lg-accordion-inner">
                <div class="pt-2.5 border-t border-slate-200/80 dark:border-white/10 space-y-2">
                  ${subLoansHtml}
                  <div class="flex justify-end pt-0.5">
                    <button type="button" onclick="openClientDetail('${escapeHTML(c.id)}')"
                      class="btn-glass-neutral px-3 py-1.5 text-[11px] font-bold flex items-center gap-1">
                      <i data-lucide="user" class="w-3 h-3"></i> Ver ficha completa
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        `;
      }).join('');
      refreshIcons();
    }

    function renderLoansTab() {
      renderWorkCalendar();
      renderAllLoansList();
    }

    let isClientFormDirty = false;

    window.markClientFormDirty = function() {
      isClientFormDirty = true;
    };

    window.requestCloseClientForm = function() {
      if (isClientFormDirty) {
        openModalAtOrigin('modalUnsavedClientForm');
        refreshIcons();
      } else {
        closeModal('modalClientForm');
      }
    };

    window.discardAndCloseClientForm = function() {
      isClientFormDirty = false;
      closeModal('modalUnsavedClientForm');
      closeModal('modalClientForm');
    };

    window.saveClientFormFromUnsavedDialog = function() {
      closeModal('modalUnsavedClientForm');
      const form = document.getElementById('clientEditFormEl');
      if (form) form.requestSubmit();
    };

    window.openClientFormModal = function(clientId = null) {
      isClientFormDirty = false;
      const editingInput = document.getElementById('editingClientId');
      const titleEl = document.getElementById('clientFormTitle');
      const submitBtn = document.getElementById('clientFormSubmitBtn');
      setButtonLoading(submitBtn, false);

      if (clientId) {
        const c = appData.clients.find(x => x.id === clientId);
        if (!c) return;
        const nameParts = getClientNameParts(c);
        editingInput.value = c.id;
        titleEl.textContent = 'Editar Datos del Cliente';
        submitBtn.textContent = 'Guardar Cambios del Cliente';
        document.getElementById('cliDni').value = c.dni || '';
        document.getElementById('cliPhone').value = c.phone || '';
        document.getElementById('cliFirstName').value = nameParts.firstName;
        document.getElementById('cliLastName').value = nameParts.lastName;
        document.getElementById('cliAddress').value = c.address || '';
        document.getElementById('cliLat').value = c.lat ?? DEFAULT_LAT;
        document.getElementById('cliLng').value = c.lng ?? DEFAULT_LNG;
        document.getElementById('gpsCaptureLabel').textContent = 'GPS Guardado ✓';
        tempUploadedPhotos = { ...(c.photos || {}) };
        tempConfirmationVideoFile = null;
        const vSt = document.getElementById('status-confirmationVideo');
        if (vSt) {
          vSt.textContent = c.hasConfirmationVideo ? 'Video guardado en este celular ✓' : 'Seleccionar video o grabar';
          vSt.className = c.hasConfirmationVideo ? 'text-[10px] font-bold text-indigo-600 dark:text-indigo-400' : 'text-[10px] text-slate-400';
        }

        PHOTO_KEYS.forEach(k => {
          const el = document.getElementById('status-' + k);
          if (el) {
            el.textContent = tempUploadedPhotos[k] ? 'Foto guardada ✓' : 'Subir / Cámara';
            el.className = tempUploadedPhotos[k] ? 'text-[10px] font-bold text-emerald-600 dark:text-emerald-400' : 'text-[10px] text-slate-400';
          }
        });
      } else {
        editingInput.value = '';
        titleEl.textContent = 'Registrar Nuevo Cliente';
        submitBtn.textContent = 'Guardar Cliente';
        document.getElementById('cliDni').value = '';
        document.getElementById('cliPhone').value = '';
        document.getElementById('cliFirstName').value = '';
        document.getElementById('cliLastName').value = '';
        document.getElementById('cliAddress').value = '';
        document.getElementById('cliLat').value = String(DEFAULT_LAT);
        document.getElementById('cliLng').value = String(DEFAULT_LNG);
        document.getElementById('gpsCaptureLabel').textContent = 'Capturar GPS';
        tempUploadedPhotos = {};
        tempConfirmationVideoFile = null;
        const vSt0 = document.getElementById('status-confirmationVideo');
        if (vSt0) { vSt0.textContent = 'Seleccionar video o grabar'; vSt0.className = 'text-[10px] text-slate-400'; }

        PHOTO_KEYS.forEach(k => {
          const el = document.getElementById('status-' + k);
          if (el) {
            el.textContent = 'Subir / Cámara';
            el.className = 'text-[10px] text-slate-400';
          }
        });
      }

      openModalAtOrigin('modalClientForm');
      refreshIcons();
    };

    window.openEditSelectedClient = function() {
      if (!selectedClientIdForDetail) return;
      closeModal('modalClientDetail');
      openClientFormModal(selectedClientIdForDetail);
    };

    window.captureClientGPS = function(btnEl = null) {
      const lbl = document.getElementById('gpsCaptureLabel');
      if (!navigator.geolocation) {
        lbl.textContent = 'GPS no soportado';
        return;
      }
      if (btnEl) setButtonLoading(btnEl, true, 'GPS...');
      else lbl.textContent = 'Obteniendo...';
      navigator.geolocation.getCurrentPosition(pos => {
        document.getElementById('cliLat').value = pos.coords.latitude.toFixed(6);
        document.getElementById('cliLng').value = pos.coords.longitude.toFixed(6);
        if (btnEl) setButtonLoading(btnEl, false);
        const newLbl = document.getElementById('gpsCaptureLabel');
        if (newLbl) newLbl.textContent = 'Ubicación lista ✓';
        isClientFormDirty = true;
        showToast('Coordenadas GPS capturadas.');
      }, () => {
        if (btnEl) setButtonLoading(btnEl, false);
        const newLbl = document.getElementById('gpsCaptureLabel');
        if (newLbl) newLbl.textContent = 'GPS no disponible';
      }, { enableHighAccuracy: true, timeout: 6000 });
    };

    let cropTargetKey = null;
    let cropSourceImg = null;
    let tempConfirmationVideoFile = null;
    let tempConfirmationVideoMeta = null;

    function openCropModal(key, dataUrl) {
      cropTargetKey = key;
      const img = new Image();
      img.onload = function() {
        cropSourceImg = img;
        document.getElementById('cropZoomRange').value = 1;
        document.getElementById('cropPanX').value = 0;
        document.getElementById('cropPanY').value = 0;
        renderCropPreview();
        openModalAtOrigin('modalCropPhoto');
      };
      img.src = dataUrl;
    }

    window.renderCropPreview = function() {
      if (!cropSourceImg) return;
      const canvas = document.getElementById('cropCanvas');
      const ctx = canvas.getContext('2d');
      const zoom = parseFloat(document.getElementById('cropZoomRange').value) || 1;
      const panX = parseFloat(document.getElementById('cropPanX').value) || 0;
      const panY = parseFloat(document.getElementById('cropPanY').value) || 0;
      document.getElementById('cropZoomVal').textContent = zoom.toFixed(2) + 'x';

      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#020617';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      const baseScale = Math.min(canvas.width / cropSourceImg.width, canvas.height / cropSourceImg.height);
      const drawW = cropSourceImg.width * baseScale * zoom;
      const drawH = cropSourceImg.height * baseScale * zoom;
      const offsetX = (canvas.width - drawW) / 2 + (panX / 100) * (canvas.width * 0.35);
      const offsetY = (canvas.height - drawH) / 2 + (panY / 100) * (canvas.height * 0.35);

      ctx.drawImage(cropSourceImg, offsetX, offsetY, drawW, drawH);
    };

    window.applyPhotoCrop = function() {
      if (!cropSourceImg || !cropTargetKey) return;
      const srcCanvas = document.getElementById('cropCanvas');
      const outCanvas = document.createElement('canvas');
      outCanvas.width = 360;
      outCanvas.height = Math.round(360 * (srcCanvas.height / srcCanvas.width));
      const outCtx = outCanvas.getContext('2d');
      outCtx.drawImage(srcCanvas, 0, 0, outCanvas.width, outCanvas.height);

      tempUploadedPhotos[cropTargetKey] = outCanvas.toDataURL('image/jpeg', 0.55);
      const statusEl = document.getElementById('status-' + cropTargetKey);
      if (statusEl) {
        statusEl.textContent = 'Recortada ✓';
        statusEl.className = 'text-[10px] font-bold text-emerald-600 dark:text-emerald-400';
      }
      closeModal('modalCropPhoto');
      isClientFormDirty = true;
      showToast('Foto recortada y optimizada.');
    };

    window.handlePhotoUpload = function(input, key) {
      const file = input.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = function(e) {
        openCropModal(key, e.target.result);
      };
      reader.readAsDataURL(file);
      input.value = '';
    };

    window.handleVideoUpload = async function(input, statusElementId = 'status-confirmationVideo') {
      const file = input.files[0];
      if (!file) return;
      const el = document.getElementById(statusElementId);
      if (el) {
        el.textContent = 'Analizando video (política 720p / 480p)...';
        el.className = 'text-[10px] font-bold text-amber-600 dark:text-amber-400';
      }
      try {
        const prepared = await media.prepareVideoForUpload(file, {
          onStatus: (msg) => {
            if (el) el.textContent = msg;
          },
        });
        tempConfirmationVideoFile = prepared?.file || file;
        tempConfirmationVideoMeta = prepared || null;
        const sizeMb = ((tempConfirmationVideoFile.size || file.size) / (1024 * 1024)).toFixed(1);
        const policyTag = prepared?.targetMaxHeight ? `${prepared.targetMaxHeight}p` : '720p';
        if (el) {
          el.textContent = prepared?.fallbackUsed
            ? `Video (${sizeMb} MB · fallback navegador, máx. ${policyTag}) ✓`
            : `Video listo (${sizeMb} MB · ${prepared?.transcoded ? `optimizado ${policyTag}` : `máx. ${policyTag}`}) ✓`;
          el.className = prepared?.fallbackUsed
            ? 'text-[10px] font-bold text-amber-600 dark:text-amber-400'
            : 'text-[10px] font-bold text-indigo-600 dark:text-indigo-400';
        }
        isClientFormDirty = true;
        showToast(prepared?.notice || 'Video listo para guardar.', prepared?.fallbackUsed ? 'info' : 'ok');
      } catch (err) {
        tempConfirmationVideoFile = file;
        tempConfirmationVideoMeta = null;
        if (el) {
          el.textContent = `Video listo (${(file.size / (1024 * 1024)).toFixed(1)} MB) ✓`;
          el.className = 'text-[10px] font-bold text-indigo-600 dark:text-indigo-400';
        }
        isClientFormDirty = true;
      } finally {
        input.value = '';
      }
    };

    let cliDupCheckTimer = null;
    let cliDupBlockedDni = false;

    window.scheduleClientDuplicateCheck = function() {
      const banner = document.getElementById('cliDupCheckBanner');
      const submitBtn = document.getElementById('clientFormSubmitBtn');
      const dni = String(document.getElementById('cliDni')?.value || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
      const phone = String(document.getElementById('cliPhone')?.value || '').replace(/\D/g, '');
      const excludeId = String(document.getElementById('editingClientId')?.value || '').trim();

      cliDupBlockedDni = false;
      if (submitBtn && submitBtn.dataset.loading !== '1') submitBtn.disabled = false;

      if (dni.length < 6 && phone.length < 7) {
        if (banner) banner.classList.add('hidden');
        return;
      }
      if (!navigator.onLine || !getToken()) return;

      if (cliDupCheckTimer) clearTimeout(cliDupCheckTimer);
      cliDupCheckTimer = setTimeout(async () => {
        try {
          const qs = new URLSearchParams();
          if (dni.length >= 6) qs.set('dni', dni);
          if (phone.length >= 7) qs.set('phone', phone);
          if (excludeId) qs.set('excludeId', excludeId);
          const res = await cfRequest(`/api/app/clients/check-duplicate?${qs.toString()}`, { timeoutMs: 5000, skipAuthRedirect: true });
          if (!banner) return;
          if (res?.duplicate || res?.dniExists) {
            cliDupBlockedDni = true;
            if (submitBtn) submitBtn.disabled = true;
            banner.className = 'rounded-2xl px-3 py-2 text-[11px] font-bold leading-snug border bg-rose-500/12 border-rose-500/30 text-rose-700 dark:text-rose-300';
            banner.textContent = res.message || (res.isBlacklisted
              ? '⛔ Este DNI está en la Lista Negra de la empresa y no puede registrarse.'
              : '⛔ Este DNI ya está registrado en tu empresa. Solicita a tu Administrador que revise o reasigne al cliente.');
            banner.classList.remove('hidden');
          } else if (res?.phoneWarning || res?.phoneMatches) {
            cliDupBlockedDni = false;
            if (submitBtn) submitBtn.disabled = false;
            banner.className = 'rounded-2xl px-3 py-2 text-[11px] font-bold leading-snug border bg-amber-500/12 border-amber-500/30 text-amber-800 dark:text-amber-300';
            banner.textContent = res.message || '⚠️ Alerta antifraude: este celular coincide con otro cliente registrado en tu empresa. Verifica la identidad antes de prestar.';
            banner.classList.remove('hidden');
          } else {
            cliDupBlockedDni = false;
            if (submitBtn) submitBtn.disabled = false;
            banner.classList.add('hidden');
          }
        } catch {}
      }, 420);
    };

    window.saveClientForm = async function(e) {
      e.preventDefault();
      if (cliDupBlockedDni) {
        showToast('Este DNI ya está registrado en la empresa.', 'error');
        return;
      }
      const submitBtn = document.getElementById('clientFormSubmitBtn');
      if (submitBtn && submitBtn.dataset.loading === '1') return;

      setButtonLoading(submitBtn, true, 'Guardando cliente...');
      try {
        const editingId = document.getElementById('editingClientId').value.trim();
        const dni = document.getElementById('cliDni').value.trim();
        const firstName = document.getElementById('cliFirstName').value.trim();
        const lastName = document.getElementById('cliLastName').value.trim();
        const name = [firstName, lastName].filter(Boolean).join(' ');
        const phone = document.getElementById('cliPhone').value.trim();
        const address = document.getElementById('cliAddress').value.trim();
        const lat = parseFloat(document.getElementById('cliLat').value) || DEFAULT_LAT;
        const lng = parseFloat(document.getElementById('cliLng').value) || DEFAULT_LNG;

        const photos = { ...tempUploadedPhotos };
        if (!photos.photoProfile) photos.photoProfile = DEFAULT_SVG_AVATAR;

        if (editingId) {
          const idx = appData.clients.findIndex(c => c.id === editingId);
          if (idx !== -1) {
            const vidFile = tempConfirmationVideoFile;
            const vidMeta = tempConfirmationVideoMeta;
            if (vidFile) {
              await saveClientVideoLocal(editingId, vidFile);
            }
            const prevOriginal = appData.clients[idx];
            const prev = sanitizeForCloud('clients', prevOriginal);
            const updated = {
              ...prev,
              dni, firstName, lastName, name, phone, address, lat, lng, photos,
              hasConfirmationVideo: Boolean(vidFile || prev.hasConfirmationVideo)
            };
            appData.clients[idx] = updated;
            const syncRes = await syncDoc('clients', updated);
            if (syncRes && syncRes.rejected) {
              appData.clients[idx] = prevOriginal;
              await saveLocal();
              return;
            }
            if (vidFile && navigator.onLine && getToken()) {
              uploadMediaToR2(editingId, 'confirmationVideo', vidFile, vidFile.name || 'confirmationVideo.mp4', vidMeta).then(r => {
                if (r?.id) { updated.videoMediaId = r.id; saveLocal(); }
                if (r?.policyWarning) showToast(r.policyWarning, 'info');
              }).catch((err) => {
                if (err?.message) showToast(`Video guardado local, no subido a R2: ${err.message}`, 'error');
              });
            }
            isClientFormDirty = false;
            tempConfirmationVideoFile = null;
            tempConfirmationVideoMeta = null;
            document.getElementById('cliDupCheckBanner')?.classList.add('hidden');
            closeModal('modalClientForm');
            showToast('Datos del cliente actualizados.');
            renderAll();
            setTimeout(() => openClientDetail(editingId), 260);
            return;
          }
        }

        const newClientId = 'c_' + Date.now();
        const newVidFile = tempConfirmationVideoFile;
        const newVidMeta = tempConfirmationVideoMeta;
        if (newVidFile) {
          await saveClientVideoLocal(newClientId, newVidFile);
        }
        const newClient = {
          id: newClientId,
          dni, firstName, lastName, name, phone, address, lat, lng, photos,
          hasConfirmationVideo: Boolean(newVidFile),
          createdAt: Date.now()
        };

        appData.clients.unshift(newClient);
        const syncRes = await syncDoc('clients', newClient);
        if (syncRes && syncRes.rejected) {
          appData.clients = appData.clients.filter(c => c.id !== newClientId);
          await saveLocal();
          return;
        }
        if (newVidFile && navigator.onLine && getToken()) {
          uploadMediaToR2(newClientId, 'confirmationVideo', newVidFile, newVidFile.name || 'confirmationVideo.mp4', newVidMeta).then(r => {
            if (r?.id) { newClient.videoMediaId = r.id; saveLocal(); }
            if (r?.policyWarning) showToast(r.policyWarning, 'info');
          }).catch((err) => {
            if (err?.message) showToast(`Video guardado local, no subido a R2: ${err.message}`, 'error');
          });
        }
        isClientFormDirty = false;
        tempConfirmationVideoFile = null;
        tempConfirmationVideoMeta = null;
        document.getElementById('cliDupCheckBanner')?.classList.add('hidden');
        closeModal('modalClientForm');
        e.target.reset();
        showToast('Cliente guardado con su expediente.');
        renderAll();
      } finally {
        setButtonLoading(submitBtn, false);
      }
    };

    window.confirmDeleteSelectedClient = function() {
      if (!selectedClientIdForDetail) return;
      const c = appData.clients.find(x => x.id === selectedClientIdForDetail);
      if (!c) return;
      const fullName = getClientNameParts(c).fullName;
      askConfirmAction(`¿Enviar a ${fullName} a la Papelera de Reciclaje? Permanecerá bloqueado por 60 días y podrás restaurarlo desde Actividad.`, async () => {
        const cid = selectedClientIdForDetail;
        const loansToDel = appData.loans.filter(l => l.clientId === cid);
        const paysToDel = appData.payments.filter(p => p.clientId === cid);
        const visitsToDel = appData.visits.filter(v => v.clientId === cid);

        const trashEntry = {
          id: cid,
          type: 'client',
          client: sanitizeForCloud('clients', c),
          loans: loansToDel,
          payments: paysToDel,
          visits: visitsToDel,
          deletedAt: Date.now(),
          deletedDateStr: getLocalTodayStr(),
          deletedTimeStr: new Date().toTimeString().slice(0, 5)
        };

        appData.trash = appData.trash || [];
        appData.trash.unshift(trashEntry);

        appData.clients = appData.clients.filter(x => x.id !== cid);
        appData.loans = appData.loans.filter(l => l.clientId !== cid);
        appData.payments = appData.payments.filter(p => p.clientId !== cid);
        appData.visits = appData.visits.filter(v => v.clientId !== cid);

        await removeCloudDoc('clients', cid);

        closeModal('modalClientDetail');
        renderAll();
        showToast('Cliente enviado a la Papelera.', 'info');
      });
    };

    window.restoreTrashItem = async function(trashId, btnEl = null) {
      const entry = (appData.trash || []).find(t => t.id === trashId);
      if (!entry) return;
      if (btnEl) setButtonLoading(btnEl, true, 'Restaurando...');
      try {
        const user = getStoredUser();
        const restorePath = user?.role === 'admin' ? '/api/admin/trash/restore' : '/api/app/trash/restore';
        const entityId = entry.client?.id || entry.id;
        if (navigator.onLine && getToken()) {
          await cfRequest(restorePath, {
            method: 'POST',
            body: { entityType: 'client', entityId }
          });
          await syncFromCloudflare(false);
        } else {
          if (entry.type === 'client' && entry.client && !appData.clients.some(c => c.id === entry.client.id)) {
            appData.clients.unshift(entry.client);
          }
          appData.trash = appData.trash.filter(t => t.id !== trashId);
          await saveLocal();
          renderAll();
        }
        showToast(`Cliente ${getClientNameParts(entry.client).fullName} restaurado con todos sus datos.`);
      } catch (err) {
        showToast(err.message || 'No se pudo restaurar el cliente.', 'error');
      } finally {
        if (btnEl) setButtonLoading(btnEl, false);
      }
    };

    function buildLoanSummaryText(client, loan) {
      const m = getLoanMetrics(loan);
      return [
        '📄 *REGISTRO DE PRÉSTAMO - PRESTAFÁCIL*',
        `Cliente: ${getClientNameParts(client).fullName}`,
        `DNI: ${client ? client.dni : ''}`,
        `Capital: *${money(loan.principal)}*`,
        `Interés: ${loan.interest}%`,
        `Total a pagar: *${money(loan.total)}*`,
        `Cuota diaria (24d sin dom.): *${money(loan.dailyQuota)}*`,
        `Fecha inicio: ${loan.startDate}`,
        `Fecha finalización: *${m.endDate}*`,
        `Avance actual: ${m.paidQuotasFull}/24 cuotas • Saldo: *${money(m.remaining)}*`
      ].join('\n');
    }

    window.sendLoanSummaryWhatsApp = function(loanId) {
      const loan = appData.loans.find(l => l.id === loanId);
      if (!loan) return;
      const client = appData.clients.find(c => c.id === loan.clientId);
      const text = buildLoanSummaryText(client, loan);
      window.open(`https://wa.me/${cleanWaPhone(client?.phone)}?text=${encodeURIComponent(text)}`, '_blank');
    };

    const LOAN_FREQ_META = {
      daily: { label: 'Diario (Lun–Sáb)', short: 'Diario', cuotas: 24, stepDays: 0 },
      weekly: { label: 'Semanal', short: 'Semanal', cuotas: 4, stepDays: 7 },
      biweekly: { label: 'Quincenal', short: 'Quincenal', cuotas: 2, stepDays: 14 },
      monthly: { label: 'Mensual', short: 'Mensual', cuotas: 1, stepDays: 30 },
    };

    function generateScheduleByFrequency(startDate, freq = 'daily') {
      if (!freq || freq === 'daily') return generate24Schedule(startDate);
      const meta = LOAN_FREQ_META[freq] || LOAN_FREQ_META.daily;
      const out = [];
      const base = new Date(`${startDate}T12:00:00`);
      if (isNaN(base.getTime())) return generate24Schedule(startDate);
      for (let idx = 1; idx <= meta.cuotas; idx++) {
        const d = new Date(base.getTime());
        if (freq === 'monthly') d.setMonth(d.getMonth() + idx);
        else d.setDate(d.getDate() + idx * meta.stepDays);
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        out.push(`${y}-${m}-${day}`);
      }
      return out;
    }

    function syncLoanFrequencyUI() {
      const cfg = window.__COMPANY_LOAN_SETTINGS || { allowedFrequencies: ['daily'], defaultFrequency: 'daily' };
      const allowed = Array.isArray(cfg.allowedFrequencies) && cfg.allowedFrequencies.length ? cfg.allowedFrequencies : ['daily'];
      const def = allowed.includes(cfg.defaultFrequency) ? cfg.defaultFrequency : allowed[0];
      const wrap = document.getElementById('loanFrequencyFieldWrap');
      const sel = document.getElementById('loanFrequencySelect');
      if (sel) {
        sel.innerHTML = allowed
          .map((k) => `<option value="${k}">${LOAN_FREQ_META[k]?.label || k}</option>`)
          .join('');
        sel.value = def;
      }
      if (wrap) wrap.classList.toggle('hidden', allowed.length <= 1);
    }

    window.openNewLoanModal = function() {
      const sel = document.getElementById('loanClientSelect');
      if (!appData.clients.length) {
        showToast('Primero registra al menos un cliente.', 'error');
        return;
      }
      setButtonLoading('saveNewLoanSubmitBtn', false);
      tempConfirmationVideoFile = null;
      const vLbl = document.getElementById('status-loanConfirmationVideo');
      if (vLbl) {
        vLbl.textContent = 'Se guarda en celular y R2 privado';
        vLbl.className = 'text-[10px] text-slate-400';
      }
      sel.innerHTML = appData.clients.map(c => `<option value="${escapeHTML(c.id)}">${escapeHTML(getClientNameParts(c).fullName)} (${escapeHTML(c.dni)})</option>`).join('');
      document.getElementById('loanStartDate').value = getLocalTodayStr();
      syncLoanFrequencyUI();
      updateLoanPreview();
      openModalAtOrigin('modalNewLoan');
    };

    window.updateLoanPreview = function() {
      const p = parseFloat(document.getElementById('loanPrincipal').value) || 0;
      const i = parseFloat(document.getElementById('loanInterest').value) || 0;
      const start = document.getElementById('loanStartDate').value || getLocalTodayStr();
      const freq = document.getElementById('loanFrequencySelect')?.value || window.__COMPANY_LOAN_SETTINGS?.defaultFrequency || 'daily';
      const meta = LOAN_FREQ_META[freq] || LOAN_FREQ_META.daily;
      const total = Math.round(p * (1 + i / 100) * 100) / 100;
      const daily = Math.round((total / meta.cuotas) * 100) / 100;
      const sched = generateScheduleByFrequency(start, freq);
      document.getElementById('prevTotalPay').textContent = money(total);
      document.getElementById('prevDailyQuota').textContent = money(daily);
      document.getElementById('prevEndDate').textContent = sched[sched.length - 1];
    };

    window.saveNewLoan = async function(e) {
      e.preventDefault();
      const submitBtn = document.getElementById('saveNewLoanSubmitBtn');
      if (submitBtn && submitBtn.dataset.loading === '1') return;

      const clientId = document.getElementById('loanClientSelect').value;
      const principal = parseFloat(document.getElementById('loanPrincipal').value) || 0;
      const interest = parseFloat(document.getElementById('loanInterest').value) || 0;
      const startDate = document.getElementById('loanStartDate').value;
      if (principal <= 0) {
        showToast('Ingresa un capital válido.', 'error');
        return;
      }

      setButtonLoading(submitBtn, true, 'Activando préstamo...');
      try {
        const frequency = document.getElementById('loanFrequencySelect')?.value || window.__COMPANY_LOAN_SETTINGS?.defaultFrequency || 'daily';
        const freqMeta = LOAN_FREQ_META[frequency] || LOAN_FREQ_META.daily;
        const total = Math.round(principal * (1 + interest / 100) * 100) / 100;
        const dailyQuota = Math.round((total / freqMeta.cuotas) * 100) / 100;

        let hasVideoNow = false;
        if (tempConfirmationVideoFile) {
          const loanVidFile = tempConfirmationVideoFile;
          const loanVidMeta = tempConfirmationVideoMeta;
          await saveClientVideoLocal(clientId, loanVidFile);
          tempConfirmationVideoFile = null;
          tempConfirmationVideoMeta = null;
          hasVideoNow = true;
          const cIdx = appData.clients.findIndex(c => c.id === clientId);
          if (cIdx !== -1) {
            appData.clients[cIdx].hasConfirmationVideo = true;
            if (navigator.onLine && getToken()) {
              uploadMediaToR2(clientId, 'confirmationVideo', loanVidFile, loanVidFile.name || 'confirmationVideo.mp4', loanVidMeta).then(r => {
                if (r?.id) { appData.clients[cIdx].videoMediaId = r.id; saveLocal(); }
                if (r?.policyWarning) showToast(r.policyWarning, 'info');
              }).catch((err) => {
                if (err?.message) showToast(`Video guardado local, no subido a R2: ${err.message}`, 'error');
              });
            }
          }
        }

        const newLoan = {
          id: makeClientUuid('ln'),
          clientId, principal, interest, total, dailyQuota, startDate,
          frequency,
          schedule: generateScheduleByFrequency(startDate, frequency),
          paidAmount: 0,
          status: 'activo',
          createdAt: Date.now()
        };

        appData.loans.unshift(newLoan);
        const loanSync = await syncDoc('loans', newLoan);
        if (loanSync && loanSync.rejected) {
          appData.loans = appData.loans.filter(l => l.id !== newLoan.id);
          await saveLocal();
          renderAll();
          return;
        }
        closeModal('modalNewLoan');
        renderAll();

        const client = appData.clients.find(c => c.id === clientId);
        const summaryText = buildLoanSummaryText(client, newLoan);
        document.getElementById('loanCreatedSummaryBox').textContent = summaryText;
        document.getElementById('loanCreatedWhatsappBtn').href = `https://wa.me/${cleanWaPhone(client?.phone)}?text=${encodeURIComponent(summaryText)}`;

        lastCreatedLoanClientId = clientId;
        const videoShareBtn = document.getElementById('loanCreatedShareVideoBtn');
        if (videoShareBtn) {
          const localVid = hasVideoNow ? true : Boolean(await getClientVideoLocal(clientId));
          videoShareBtn.classList.toggle('hidden', !localVid);
        }

        setTimeout(() => {
          openModalAtOrigin('modalLoanCreated');
          refreshIcons();
        }, 250);
      } finally {
        setButtonLoading(submitBtn, false);
      }
    };

    window.openPaymentModal = function(loanId) {
      const loan = appData.loans.find(l => l.id === loanId);
      if (!loan) return;
      const client = appData.clients.find(c => c.id === loan.clientId);
      const m = getLoanMetrics(loan);

      setButtonLoading('confirmPaymentSubmitBtn', false);
      setButtonLoading('noPayVisitSubmitBtn', false);

      activePaymentLoanId = loanId;
      const totalC = m.totalCuotas || 24;
      const currentQuotaNum = Math.min(totalC, m.paidQuotasFull + 1);
      const pctPaid = Math.min(100, Math.round((m.paidQuotasFull / totalC) * 100));

      document.getElementById('payModalClientName').textContent = getClientNameParts(client).fullName;
      const qNumEl = document.getElementById('payModalQuotaNumber');
      if (qNumEl) qNumEl.textContent = `#${currentQuotaNum} / ${totalC}`;
      const qLblEl = document.getElementById('payModalQuotaLabel');
      if (qLblEl) qLblEl.textContent = m.freqMeta?.quotaLabel || 'Cuota Diaria';
      document.getElementById('payModalQuotaInfo').textContent = money(loan.dailyQuota);
      document.getElementById('payModalRemaining').textContent = money(m.remaining);
      const pBar = document.getElementById('payModalProgressBar');
      if (pBar) pBar.style.width = `${pctPaid}%`;
      const pSum = document.getElementById('payModalPaidSummary');
      if (pSum) pSum.textContent = `Pagadas: ${m.paidQuotasFull} de ${totalC} ${totalC === 1 ? 'cuota' : 'cuotas'} (${pctPaid}%)`;
      const moraB = document.getElementById('payModalMoraBadge');
      if (moraB) {
        if (m.overdueQuotas > 0) {
          moraB.textContent = `Mora: ${m.overdueQuotas} cuota(s)`;
          moraB.className = 'font-bold text-rose-600 dark:text-rose-400';
        } else {
          moraB.textContent = 'Al día ✓';
          moraB.className = 'font-bold text-emerald-600 dark:text-emerald-400';
        }
      }

      document.getElementById('payAmountInput').value = Math.min(m.remaining, loan.dailyQuota).toFixed(2);
      document.getElementById('payNoteInput').value = '';
      const qVal = Number(loan.dailyQuota || 0);
      const setChip = (id, txt) => { const b = document.getElementById(id); if (b) b.textContent = txt; };
      setChip('chipPayExact', `1 Cuota (${money(Math.min(m.remaining, qVal)).replace('S/ ', '')})`);
      const doubleBtn = document.getElementById('chipPayDouble');
      const chipWrap = document.getElementById('quickPayAmountChips');
      const hideDouble = totalC < 2 || m.remaining <= qVal + 0.01;
      if (doubleBtn) doubleBtn.classList.toggle('hidden', hideDouble);
      if (chipWrap) {
        chipWrap.classList.toggle('grid-cols-2', hideDouble);
        chipWrap.classList.toggle('grid-cols-3', !hideDouble);
      }
      setChip('chipPayDouble', `2 Cuotas (${money(Math.min(m.remaining, qVal * 2)).replace('S/ ', '')})`);
      setChip('chipPayFull', `Liquidar (${money(m.remaining).replace('S/ ', '')})`);
      openModalAtOrigin('modalConfirmPayment');
      refreshIcons();
    };

    window.confirmPaymentAction = async function(btnEl = null) {
      const btn = btnEl || document.getElementById('confirmPaymentSubmitBtn');
      if (btn && btn.dataset.loading === '1') return;

      const loan = appData.loans.find(l => l.id === activePaymentLoanId);
      if (!loan) return;
      const curMetrics = getLoanMetrics(loan);
      const amount = Math.round((parseFloat(document.getElementById('payAmountInput').value) || 0) * 100) / 100;
      if (!amount || amount <= 0) {
        showToast('Ingresa un monto válido en Soles.', 'error');
        return;
      }
      if (amount > curMetrics.remaining + 0.05) {
        showToast(`El monto excede el saldo pendiente (${money(curMetrics.remaining)}).`, 'error');
        return;
      }

      setButtonLoading(btn, true, 'Registrando pago...');
      try {
        const method = document.querySelector('input[name="payMethod"]:checked').value;
        const note = document.getElementById('payNoteInput').value.trim();
        const client = appData.clients.find(c => c.id === loan.clientId);
        const timeStr = getPeruTimeStr();

        const prevLoanPaid = loan.paidAmount;
        const prevLoanStatus = loan.status;

        loan.paidAmount = Math.round((Number(loan.paidAmount) + amount) * 100) / 100;
        if (loan.paidAmount >= loan.total - 0.05) {
          loan.paidAmount = loan.total;
          loan.status = 'pagado';
        }

        const newPayment = {
          id: makeClientUuid('pay'),
          loanId: loan.id,
          clientId: loan.clientId,
          amount,
          method,
          note,
          date: getLocalTodayStr(),
          time: timeStr,
          createdAt: Date.now()
        };

        appData.payments.unshift(newPayment);
        const paySync = await syncDoc('payments', newPayment);
        if (paySync && paySync.rejected) {
          appData.payments = appData.payments.filter(p => p.id !== newPayment.id);
          loan.paidAmount = prevLoanPaid;
          loan.status = prevLoanStatus;
          await saveLocal();
          renderAll();
          return;
        }
        if (paySync?.res?.paidAmount !== undefined) loan.paidAmount = Number(paySync.res.paidAmount);
        if (paySync?.res?.loanStatus) loan.status = paySync.res.loanStatus;
        await saveLocal();

        closeModal('modalConfirmPayment');
        renderAll();

        const m = getLoanMetrics(loan);
        const todayStr = getLocalTodayStr();
        const humanToday = formatShortDateEs(todayStr);
        const lines = [
          '🧾 *COMPROBANTE DE PAGO — PRESTAFÁCIL*',
          `Cliente: *${getClientNameParts(client).fullName}*`,
          `Fecha: *${humanToday}* • ${timeStr}`,
          `Abono recibido: *${money(amount)}* (${method})`,
          `Progreso: *${m.paidQuotasFull}/24 cuotas*`,
          `Saldo pendiente: *${money(m.remaining)}*`
        ];
        if (note) lines.push(`Nota: ${note}`);
        lines.push('¡Gracias por su puntualidad!');

        const ticketText = lines.join('\n');
        document.getElementById('ticketPreviewBox').textContent = ticketText;

        lastTicketPayload = {
          clientPhone: client?.phone || '',
          clientName: getClientNameParts(client).fullName,
          date: todayStr,
          time: timeStr,
          amount,
          method,
          paidQuotas: m.paidQuotasFull,
          remaining: m.remaining,
          note
        };

        lastTicketDataUrl = generateVisualReceiptDataUrl({
          clientName: getClientNameParts(client).fullName,
          dni: client?.dni || '',
          date: todayStr,
          time: timeStr,
          amount,
          method,
          paidQuotas: m.paidQuotasFull,
          remaining: m.remaining,
          note
        });
        const imgPreview = document.getElementById('ticketVisualImg');
        if (imgPreview) imgPreview.src = lastTicketDataUrl;

        // Avance automático de parada si está navegando en Ruta GPS
        const nextBanner = document.getElementById('ticketNextStopBanner');
        const nextNameEl = document.getElementById('ticketNextStopName');
        if (forcedTargetClientId === loan.clientId) forcedTargetClientId = null;
        if (isRouteActive) {
          const nextStops = getOrderedDueRouteStops();
          if (nextStops.length > 0) {
            currentRouteNextStop = nextStops[0];
            const nextShort = getClientNameParts(nextStops[0].client).shortName;
            if (nextBanner && nextNameEl) {
              nextNameEl.textContent = `1. ${nextShort} • ${money(nextStops[0].loan?.dailyQuota || 0)}`;
              nextBanner.classList.remove('hidden');
            }
            renderMapPinsAndRoute();
          } else {
            if (nextBanner) nextBanner.classList.add('hidden');
            stopInternalRoute();
            showToast('🎉 ¡Completaste todas las paradas de la ruta de hoy!');
          }
        } else if (nextBanner) {
          nextBanner.classList.add('hidden');
        }

        setTimeout(() => {
          openModalAtOrigin('modalTicket');
          refreshIcons();
        }, 250);
      } finally {
        setButtonLoading(btn, false);
      }
    };

    window.annulPayment = function(paymentId) {
      const pay = appData.payments.find(p => p.id === paymentId);
      if (!pay) return;
      askConfirmAction(`¿Anular este pago de ${money(pay.amount)} (${pay.date})? Se volverá a sumar al saldo pendiente.`, async () => {
        const loan = appData.loans.find(l => l.id === pay.loanId);
        if (loan) {
          loan.paidAmount = Math.max(0, Math.round((Number(loan.paidAmount) - Number(pay.amount)) * 100) / 100);
          if (loan.status === 'pagado' && loan.paidAmount < loan.total - 0.01) {
            loan.status = 'activo';
          }
          await syncDoc('loans', loan);
        }
        appData.payments = appData.payments.filter(p => p.id !== paymentId);
        await removeCloudDoc('payments', paymentId);
        renderAll();
        const clientModalEl = document.getElementById('modalClientDetail');
        if (selectedClientIdForDetail && clientModalEl && !clientModalEl.classList.contains('hidden')) {
          openClientDetail(selectedClientIdForDetail);
        }
        showToast('Pago anulado correctamente.', 'info');
      });
    };

    window.selectVisitReasonChip = function(btnEl, reasonText) {
      const hidden = document.getElementById('selectedVisitReasonInput');
      if (hidden) hidden.value = reasonText || 'Promesa de pago';
      document.querySelectorAll('.visit-reason-chip').forEach((b) => {
        const active = b === btnEl;
        b.className = active
          ? 'visit-reason-chip px-2.5 py-1 rounded-full text-[10.5px] font-bold bg-amber-500/15 text-amber-800 dark:text-amber-300 border border-amber-500/35'
          : 'visit-reason-chip px-2.5 py-1 rounded-full text-[10.5px] font-bold bg-slate-100 dark:bg-white/10 text-slate-700 dark:text-slate-200 border border-transparent';
      });
    };

    window.registerNoPayVisit = async function(btnEl = null) {
      const btn = btnEl || document.getElementById('noPayVisitSubmitBtn');
      if (btn && btn.dataset.loading === '1') return;

      const loan = appData.loans.find(l => l.id === activePaymentLoanId);
      if (!loan) return;
      setButtonLoading(btn, true, 'Guardando visita...');
      try {
        const reason = document.getElementById('selectedVisitReasonInput')?.value?.trim() || 'Promesa de pago';
        const promiseDate = document.getElementById('visitPromiseDateInput')?.value?.trim() || '';
        const customNote = document.getElementById('payNoteInput').value.trim();
        const note = customNote || (promiseDate ? `${reason} (promesa: ${promiseDate})` : reason);
        const newVisit = {
          id: 'v_' + Date.now(),
          loanId: loan.id,
          clientId: loan.clientId,
          date: getLocalTodayStr(),
          time: new Date().toTimeString().slice(0, 5),
          reason,
          promiseDate,
          note,
          createdAt: Date.now()
        };
        appData.visits.unshift(newVisit);
        await syncDoc('visits', newVisit);
        closeModal('modalConfirmPayment');
        showToast(`Visita registrada: ${reason}${promiseDate ? ` · ${promiseDate}` : ''}`, 'info');
      } finally {
        setButtonLoading(btn, false);
      }
    };

    const collapsedLoanIdsInModal = new Set();

    let detStageHeightTimer = null;

    function animateDetTabStageHeight(updateDomFn) {
      const stage = document.getElementById('detTabStage');
      if (!stage) {
        updateDomFn();
        return;
      }
      if (detStageHeightTimer) {
        clearTimeout(detStageHeightTimer);
        detStageHeightTimer = null;
      }
      const startH = stage.getBoundingClientRect().height;
      stage.style.height = startH > 0 ? `${startH}px` : 'auto';
      stage.style.overflow = 'hidden';

      updateDomFn();

      requestAnimationFrame(() => {
        const prevH = stage.style.height;
        stage.style.height = 'auto';
        const targetH = Math.max(220, stage.getBoundingClientRect().height);
        stage.style.height = prevH;
        void stage.offsetHeight;
        stage.style.height = `${targetH}px`;

        detStageHeightTimer = setTimeout(() => {
          stage.style.height = 'auto';
          stage.style.overflow = '';
          detStageHeightTimer = null;
        }, 480);
      });
    }

    window.toggleLoanExpandInClient = function(loanId) {
      const prevId = expandedLoanIdInClientModal;
      const willOpen = prevId !== loanId;

      if (!willOpen) {
        expandedLoanIdInClientModal = null;
        collapsedLoanIdsInModal.add(loanId);
      } else {
        expandedLoanIdInClientModal = loanId;
        collapsedLoanIdsInModal.delete(loanId);
      }

      const updateCardState = (id, open) => {
        const acc = document.getElementById('detLoanAcc-' + id);
        const card = document.querySelector(`[data-det-loan-card="${id}"]`);
        const lbl = card?.querySelector('.det-loan-toggle-lbl');
        const chev = card?.querySelector('.det-loan-toggle-chev');
        if (acc) acc.classList.toggle('is-open', open);
        if (card) {
          card.classList.toggle('border-emerald-400/70', open);
          card.classList.toggle('ring-1', open);
          card.classList.toggle('ring-emerald-500/20', open);
          card.classList.toggle('border-slate-200', !open);
          card.classList.toggle('dark:border-slate-700', !open);
        }
        if (lbl) lbl.textContent = open ? 'Ocultar' : 'Detalle';
        if (chev) chev.style.transform = open ? 'rotate(180deg)' : 'rotate(0deg)';
      };

      if (prevId && prevId !== loanId) updateCardState(prevId, false);
      updateCardState(loanId, willOpen);
    };

    let activeClientDetailTab = 'prestamos';
    let primaryCtaActiveLoanId = null;

    const DET_TAB_ORDER = ['prestamos', 'expediente', 'historial'];

    function positionDetSegLens(tabName, triggerSquish = true) {
      const idx = DET_TAB_ORDER.indexOf(tabName);
      const lens = document.getElementById('detSegLens');
      if (!lens || idx === -1) return;
      lens.classList.remove('lens-loupe');
      lens.style.transform = `translateX(${idx * 100}%) scale(1, 1)`;
      if (triggerSquish) {
        lens.classList.remove('lens-squish');
        void lens.offsetWidth;
        lens.classList.add('lens-squish');
      }
    }

    function initClientDetailSegGesture() {
      const wrap = document.getElementById('detSegWrap');
      const lens = document.getElementById('detSegLens');
      if (!wrap || !lens || wrap.dataset.gestureReady === '1') return;
      wrap.dataset.gestureReady = '1';

      let isPressing = false;
      const getTabAtX = (clientX) => {
        const rect = wrap.getBoundingClientRect();
        const ratio = Math.max(0, Math.min(0.999, (clientX - rect.left) / rect.width));
        const idx = Math.floor(ratio * 3);
        return { idx, tab: DET_TAB_ORDER[idx] || 'prestamos', rect };
      };

      const moveLoupe = (clientX, dragging = false) => {
        const { tab, rect } = getTabAtX(clientX);
        const innerW = rect.width - 8;
        const tabW = innerW / 3;
        const relX = Math.max(0, Math.min(innerW - tabW, clientX - rect.left - 4 - tabW / 2));
        lens.classList.toggle('lens-dragging', dragging);
        lens.classList.add('lens-loupe');
        lens.style.transform = `translateX(${relX}px) scale(1.06, 1.03)`;
        if (activeClientDetailTab !== tab) {
          setClientDetailTab(tab, true, false);
        }
      };

      wrap.addEventListener('pointerdown', (e) => {
        isPressing = true;
        if (wrap.setPointerCapture && e.pointerId !== undefined) {
          try { wrap.setPointerCapture(e.pointerId); } catch (err) {}
        }
        moveLoupe(e.clientX, false);
      }, { passive: true });

      wrap.addEventListener('pointermove', (e) => {
        if (!isPressing) return;
        moveLoupe(e.clientX, true);
      }, { passive: true });

      const endPress = (e) => {
        if (!isPressing) return;
        isPressing = false;
        lens.classList.remove('lens-dragging', 'lens-loupe');
        if (e && typeof e.clientX === 'number') {
          const { tab } = getTabAtX(e.clientX);
          setClientDetailTab(tab, true, true);
        } else {
          positionDetSegLens(activeClientDetailTab, true);
        }
      };

      wrap.addEventListener('pointerup', endPress, { passive: true });
      wrap.addEventListener('pointercancel', () => {
        isPressing = false;
        lens.classList.remove('lens-dragging', 'lens-loupe');
        positionDetSegLens(activeClientDetailTab, false);
      }, { passive: true });
    }

    window.setClientDetailTab = function(tabName, animate = true, moveLens = true) {
      const changed = activeClientDetailTab !== tabName;
      activeClientDetailTab = tabName;
      if (moveLens) {
        positionDetSegLens(tabName, animate);
      }
      const applyTabs = () => {
        DET_TAB_ORDER.forEach(t => {
          const panel = document.getElementById('detPanel-' + t);
          const btn = document.getElementById('detTabBtn-' + t);
          if (panel) {
            const isTarget = t === tabName;
            panel.classList.toggle('hidden', !isTarget);
            panel.classList.remove('det-panel-enter');
            if (isTarget && animate) {
              void panel.offsetWidth;
              panel.classList.add('det-panel-enter');
            }
          }
          if (btn) btn.classList.toggle('active', t === tabName);
        });
      };

      if (animate && changed) {
        animateDetTabStageHeight(applyTabs);
      } else {
        applyTabs();
      }
    };

    window.handleClientDetailPrimaryCta = function() {
      if (primaryCtaActiveLoanId) {
        const lid = primaryCtaActiveLoanId;
        closeModal('modalClientDetail');
        setTimeout(() => openPaymentModal(lid), 240);
      } else {
        openNewLoanForSelectedClient();
      }
    };

    window.toggleClientBlacklistFromDetail = async function(clientId) {
      const c = appData.clients.find(x => x.id === clientId);
      if (!c) return;
      const nextVal = !c.isBlacklisted;
      let reason = '';
      if (nextVal) {
        reason = window.prompt('Motivo para agregar a Lista Negra de la empresa (ej. Incumplimiento reiterado):', c.blacklistReason || 'Morosidad reiterada');
        if (reason === null) return;
      }
      try {
        await cfRequest(`/api/admin/clients/${encodeURIComponent(clientId)}/blacklist`, {
          method: 'PATCH',
          body: { blacklisted: nextVal, reason: reason.trim() },
        });
        c.isBlacklisted = nextVal;
        c.blacklistReason = nextVal ? reason.trim() : '';
        await saveLocal();
        showToast(nextVal ? 'Cliente agregado a Lista Negra de la empresa.' : 'Cliente removido de Lista Negra.', nextVal ? 'info' : 'ok');
        openClientDetail(clientId, null, true);
        if (typeof window.renderAdminCarteraList === 'function') window.renderAdminCarteraList();
      } catch (err) {
        showToast(err.message || 'No se pudo actualizar Lista Negra.', 'error');
      }
    };

    window.openClientDetail = function(clientId, preselectLoanId = null, keepCollapseState = false) {
      const isDifferentClient = selectedClientIdForDetail !== clientId;
      selectedClientIdForDetail = clientId;
      const c = appData.clients.find(x => x.id === clientId);
      if (!c) return;
      const fullName = getClientNameParts(c).fullName;

      if (!keepCollapseState || isDifferentClient) {
        setClientDetailTab('prestamos', false);
      }

      const clientLoans = appData.loans.filter(l => l.clientId === c.id);
      if (!keepCollapseState) {
        expandedLoanIdInClientModal = null;
      }

      const currentUserRole = getStoredUser()?.role;
      const isBlacklisted = Boolean(c.isBlacklisted);
      const ownerCollectorName = currentUserRole === 'admin'
        ? (typeof window.getAdminCollectorNameById === 'function'
            ? window.getAdminCollectorNameById(c.assignedCollectorId)
            : (c.assignedCollectorName || ''))
        : '';
      const ownerBadgeHtml = currentUserRole === 'admin'
        ? `<span class="text-[10px] font-bold px-2.5 py-0.5 rounded-full bg-indigo-500/12 text-indigo-700 dark:text-indigo-300 border border-indigo-500/20 inline-flex items-center gap-1"><i data-lucide="user-check" class="w-3 h-3"></i>${escapeHTML(ownerCollectorName ? `Cobrador: ${ownerCollectorName}` : 'Sin cobrador asignado')}</span>`
        : '';
      const blacklistBtnHtml = currentUserRole === 'admin'
        ? `<button type="button" onclick="toggleClientBlacklistFromDetail('${escapeHTML(c.id)}')" class="text-[10px] font-bold px-2.5 py-0.5 rounded-full border transition active:scale-95 ${
            isBlacklisted
              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-500/30'
              : 'bg-rose-500/12 text-rose-700 dark:text-rose-300 border-rose-500/25'
          }">${isBlacklisted ? 'Quitar de Lista Negra' : 'Lista Negra'}</button>`
        : '';
      const blacklistAlertHtml = isBlacklisted
        ? `<p class="mt-1 px-2.5 py-1 rounded-xl bg-rose-500/12 border border-rose-500/30 text-[10.5px] font-bold text-rose-700 dark:text-rose-300">⛔ Lista Negra de empresa${c.blacklistReason ? `: ${escapeHTML(c.blacklistReason)}` : ''}</p>`
        : '';

      document.getElementById('detAvatar').src = safeImageSrc(c.photos?.photoProfile);
      document.getElementById('detName').textContent = fullName;
      document.getElementById('detMeta').innerHTML = `
        <p class="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span><b>DNI:</b> ${escapeHTML(c.dni || '—')}</span>
          <span class="opacity-50">•</span>
          <span><b>Cel:</b> ${escapeHTML(c.phone || '—')}</span>
        </p>
        <p class="break-words"><b>Dir:</b> ${escapeHTML(c.address || 'Sin dirección')}</p>
        <div class="pt-0.5 flex flex-wrap items-center gap-1.5">
          <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${getClientScore(c.id).color}">${escapeHTML(getClientScore(c.id).label)}</span>
          ${ownerBadgeHtml}
          ${blacklistBtnHtml}
        </div>
        ${blacklistAlertHtml}
      `;

      const detCallBtn = document.getElementById('detCallBtn');
      if (detCallBtn) detCallBtn.href = cleanTelHref(c.phone);
      document.getElementById('detWhatsappBtn').href = `https://wa.me/${cleanWaPhone(c.phone)}`;

      const primaryActiveLoan = clientLoans.find(l => l.status === 'activo');
      const primaryBtn = document.getElementById('detPrimaryCtaBtn');
      const primaryLbl = document.getElementById('detPrimaryCtaLabel');
      if (primaryActiveLoan || isBlacklisted) {
        primaryCtaActiveLoanId = primaryActiveLoan ? primaryActiveLoan.id : null;
        if (primaryBtn) primaryBtn.classList.add('hidden');
      } else {
        primaryCtaActiveLoanId = null;
        if (primaryBtn) {
          primaryBtn.classList.remove('hidden');
          primaryBtn.querySelector('i')?.setAttribute('data-lucide', 'plus-circle');
        }
        if (primaryLbl) primaryLbl.textContent = 'Agregar Primer Préstamo';
      }

      const photoLabels = [
        ['photoProfile', '1. Foto Cliente'],
        ['photoDniFront', '2. DNI Frente'],
        ['photoDniBack', '3. DNI Reverso'],
        ['photoUtility', '4. Recibo Luz'],
        ['photoExterior', '5. Fachada Ext.'],
        ['photoInterior', '6. Interior']
      ];
      const uploadedPhotoCount = photoLabels.filter(([k]) => Boolean(c.photos?.[k])).length;
      const pays = appData.payments.filter(p => p.clientId === c.id);
      const vis = appData.visits.filter(v => v.clientId === c.id);

      const setCnt = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
      setCnt('detTabCount-prestamos', clientLoans.length);
      setCnt('detTabCount-expediente', `${uploadedPhotoCount}/6`);
      setCnt('detTabCount-historial', pays.length + vis.length);

      const activeLoansCount = clientLoans.filter(l => l.status === 'activo').length;
      setCnt('detLoansCountBadge', activeLoansCount > 0 ? `${activeLoansCount} activo(s) de ${clientLoans.length}` : `${clientLoans.length} préstamo(s)`);

      const loansDiv = document.getElementById('detLoansContainer');
      if (!clientLoans.length) {
        loansDiv.innerHTML = `<div class="bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-2xl p-4 text-xs text-slate-500 text-center">Este cliente aún no tiene préstamos registrados.</div>`;
      } else {
        const renderDetLoanCard = (l, labelNum) => {
          const m = getLoanMetrics(l);
          const isExpanded = expandedLoanIdInClientModal === l.id;
          const progressPct = Math.min(100, Math.round((m.paidQuotasFull / 24) * 100));

          let gridCells = '';
          for (let i = 0; i < 24; i++) {
            const slot = m.quotaSlots[i] || { status: 'future', dueDate: m.schedule[i] };
            let cellCls = 'bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300';
            if (slot.status === 'on_time') cellCls = 'bg-emerald-500 text-white';
            else if (slot.status === 'paid_late') cellCls = 'bg-amber-500 text-white';
            else if (slot.status === 'partial') cellCls = 'bg-amber-300 text-slate-950';
            else if (slot.status === 'overdue') cellCls = 'bg-rose-500 text-white';
            else if (slot.status === 'due_today') cellCls = 'bg-sky-500 text-white ring-1 ring-sky-300';
            gridCells += `<button type="button" onclick="openQuotaCellModal('${escapeHTML(l.id)}', ${i})" class="h-6 rounded text-[9px] font-extrabold flex items-center justify-center ${cellCls} hover:ring-2 hover:ring-indigo-400 transition" title="${escapeHTML(formatShortDateEs(slot.dueDate))}">${i + 1}</button>`;
          }

          return `
            <div data-det-loan-card="${escapeHTML(l.id)}" class="bg-slate-50 dark:bg-slate-800/70 border ${isExpanded ? 'border-emerald-400/70 ring-1 ring-emerald-500/20' : 'border-slate-200 dark:border-slate-700'} rounded-2xl p-3.5 transition-all duration-300">
              <div onclick="toggleLoanExpandInClient('${escapeHTML(l.id)}')" class="cursor-pointer space-y-2">
                <div class="flex items-center justify-between gap-2">
                  <div class="flex items-center gap-1.5 flex-wrap min-w-0">
                    <span class="text-xs font-extrabold text-slate-800 dark:text-slate-100">Préstamo #${labelNum}</span>
                    <span class="text-[10px] font-bold uppercase px-2 py-0.5 rounded-full ${l.status === 'activo' ? 'bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-400' : l.status === 'pagado' ? 'bg-sky-100 dark:bg-sky-950 text-sky-700 dark:text-sky-400' : 'bg-amber-100 dark:bg-amber-950 text-amber-800 dark:text-amber-400'}">${escapeHTML(l.status)}</span>
                    ${m.overdueQuotas > 0 ? `<span class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-400">Mora ${m.overdueQuotas}d</span>` : ''}
                  </div>
                  <div class="flex items-center gap-2 shrink-0">
                    ${l.status === 'activo' ? `
                      <button type="button" onclick="event.stopPropagation(); closeModal('modalClientDetail'); openPaymentModal('${escapeHTML(l.id)}')"
                        class="bg-emerald-600 hover:bg-emerald-700 text-white text-[10.5px] font-bold px-2.5 py-1 rounded-full shadow-xs">
                        Cobrar
                      </button>` : ''}
                    <span class="text-[11px] font-bold text-indigo-600 dark:text-indigo-400 inline-flex items-center gap-0.5">
                      <span class="det-loan-toggle-lbl">${isExpanded ? 'Ocultar' : 'Detalle'}</span>
                      <i data-lucide="chevron-down" class="det-loan-toggle-chev w-3.5 h-3.5 transition-transform duration-300" style="${isExpanded ? 'transform: rotate(180deg);' : ''}"></i>
                    </span>
                  </div>
                </div>

                <div class="flex items-end justify-between gap-2">
                  <div>
                    <p class="text-[10px] font-medium text-slate-500 dark:text-slate-400">Saldo pendiente</p>
                    <p class="text-xl font-black tracking-tight ${m.remaining > 0 ? 'text-slate-900 dark:text-white' : 'text-emerald-600 dark:text-emerald-400'}">${money(m.remaining)}</p>
                  </div>
                  <div class="text-right">
                    <p class="text-[10px] font-medium text-slate-500 dark:text-slate-400">${escapeHTML(m.freqMeta.quotaLabel)}</p>
                    <p class="text-sm font-extrabold text-emerald-600 dark:text-emerald-400">${money(l.dailyQuota)}<span class="text-[10px] font-normal opacity-75">${escapeHTML(m.freqMeta.suffix)}</span></p>
                  </div>
                </div>

                <div class="space-y-1">
                  <div class="w-full h-1.5 rounded-full bg-slate-200/80 dark:bg-white/10 overflow-hidden">
                    <div class="h-full rounded-full ${m.overdueQuotas > 0 ? 'bg-rose-500' : 'bg-emerald-500'}" style="width: ${progressPct}%"></div>
                  </div>
                  <div class="flex justify-between text-[10px] text-slate-500 dark:text-slate-400">
                    <span><b>${m.paidQuotasFull}/${m.totalCuotas}</b> ${m.totalCuotas === 1 ? 'cuota pagada' : 'cuotas pagadas'}</span>
                    <span>Total: ${money(l.total)}</span>
                  </div>
                </div>
              </div>

              <div class="lg-accordion ${isExpanded ? 'is-open' : ''}" id="detLoanAcc-${escapeHTML(l.id)}">
                <div class="lg-accordion-inner">
                  <div class="pt-2.5 border-t border-slate-200/80 dark:border-slate-700 space-y-2.5">
                    <div class="grid grid-cols-2 gap-2.5 text-[11px] bg-white/80 dark:bg-slate-900/90 p-2.5 rounded-2xl border border-slate-100 dark:border-white/10">
                      <div class="min-w-0">
                        <p class="text-[10px] text-slate-400 leading-tight">Capital (${l.interest}%)</p>
                        <p class="font-extrabold text-slate-800 dark:text-slate-100 whitespace-nowrap mt-0.5">${money(l.principal)}</p>
                      </div>
                      <div class="min-w-0">
                        <p class="text-[10px] text-slate-400 leading-tight">Pagado</p>
                        <p class="font-extrabold text-emerald-700 dark:text-emerald-400 whitespace-nowrap mt-0.5">${money(l.paidAmount)}</p>
                      </div>
                      <div class="min-w-0">
                        <p class="text-[10px] text-slate-400 leading-tight">Inicio</p>
                        <p class="font-bold text-slate-800 dark:text-slate-100 whitespace-nowrap mt-0.5">${escapeHTML(formatShortDateEs(l.startDate))}</p>
                      </div>
                      <div class="min-w-0">
                        <p class="text-[10px] text-slate-400 leading-tight">${escapeHTML(m.freqMeta.endLabel)}</p>
                        <p class="font-bold text-slate-800 dark:text-slate-100 whitespace-nowrap mt-0.5">${escapeHTML(formatShortDateEs(m.endDate))}</p>
                      </div>
                    </div>

                    <div class="space-y-1.5">
                      <div class="flex items-center justify-between gap-1">
                        <p class="text-[10px] font-semibold text-slate-500 dark:text-slate-400">${m.frequency === 'daily' ? 'Cronograma 24d' : `Cronograma ${escapeHTML(m.freqMeta.label)} (${m.totalCuotas})`} (toca para ver o editar):</p>
                        <span class="text-[10px] font-extrabold text-emerald-600 dark:text-emerald-400 shrink-0">${m.punctualityPct}% puntual</span>
                      </div>
                      <div class="grid ${m.totalCuotas <= 1 ? 'grid-cols-1' : m.totalCuotas <= 2 ? 'grid-cols-2' : m.totalCuotas <= 4 ? 'grid-cols-4' : 'grid-cols-12'} gap-1">${gridCells}</div>
                      <div class="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 pt-1 text-[9.5px] font-semibold text-slate-500 dark:text-slate-400">
                        <span class="inline-flex items-center gap-1"><span class="w-2 h-2 rounded-full bg-emerald-500"></span>A tiempo (${m.onTimeCount})</span>
                        <span class="inline-flex items-center gap-1"><span class="w-2 h-2 rounded-full bg-amber-500"></span>Con atraso (${m.latePaidCount})</span>
                        <span class="inline-flex items-center gap-1"><span class="w-2 h-2 rounded-full bg-rose-500"></span>En mora (${m.overdueQuotas})</span>
                        <span class="inline-flex items-center gap-1"><span class="w-2 h-2 rounded-full bg-slate-300 dark:bg-slate-600"></span>Pendiente</span>
                      </div>
                    </div>

                    <div class="grid grid-cols-2 gap-2 pt-1">
                      <button type="button" onclick="openCreditHistoryReceiptModal('${escapeHTML(l.id)}')"
                        class="btn-glass-neutral text-xs font-bold py-2 rounded-xl flex items-center justify-center gap-1">
                        <i data-lucide="calendar-check-2" class="w-3.5 h-3.5 text-emerald-500"></i> ${m.frequency === 'daily' ? 'Historial 24d' : 'Historial'}
                      </button>
                      <button type="button" onclick="navigateToClientInApp('${escapeHTML(c.id)}')"
                        class="btn-glass-neutral text-xs font-bold py-2 rounded-xl flex items-center justify-center gap-1">
                        <i data-lucide="navigation" class="w-3.5 h-3.5 text-sky-500"></i> Ir en Ruta
                      </button>
                      ${l.status === 'activo' ? `
                        <button type="button" onclick="closeModal('modalClientDetail'); openPaymentModal('${escapeHTML(l.id)}')"
                          class="bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold py-2.5 rounded-xl flex items-center justify-center gap-1">
                          <i data-lucide="coins" class="w-3.5 h-3.5"></i> Cobrar Cuota
                        </button>
                        <button type="button" onclick="closeModal('modalClientDetail'); openRefinanceModal('${escapeHTML(l.id)}')"
                          class="btn-glass-neutral text-xs font-bold py-2.5 rounded-xl flex items-center justify-center gap-1">
                          <i data-lucide="refresh-cw" class="w-3.5 h-3.5 text-amber-500"></i> Refinanciar
                        </button>` : ''}
                      ${appData.payments.some(p => p.loanId === l.id) ? `
                        <button type="button" onclick="annulPayment('${escapeHTML(appData.payments.find(p => p.loanId === l.id).id)}')"
                          class="col-span-2 bg-rose-50 dark:bg-rose-950/50 hover:bg-rose-100 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800 text-xs font-bold py-2 rounded-xl flex items-center justify-center gap-1">
                          <i data-lucide="undo-2" class="w-3.5 h-3.5"></i> Anular Último Pago del Préstamo
                        </button>` : ''}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          `;
        };
        const activeClientLoans = clientLoans.filter(l => l.status === 'activo');
        const pastClientLoans = clientLoans.filter(l => l.status !== 'activo');
        const pastDetGroupId = `detPastLoans-${c.id.replace(/[^a-zA-Z0-9_-]/g, '')}`;
        const activeHtml = activeClientLoans
          .map((l, i) => renderDetLoanCard(l, clientLoans.indexOf(l) >= 0 ? clientLoans.length - clientLoans.indexOf(l) : activeClientLoans.length - i))
          .join('');
        const pastHtml = pastClientLoans.length > 0 ? `
          <div class="rounded-2xl border border-slate-200/80 dark:border-white/10 bg-slate-50/70 dark:bg-white/[0.03] overflow-hidden">
            <button type="button" onclick="togglePastLoansGroup('${pastDetGroupId}')"
              class="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-100/80 dark:hover:bg-white/[0.06] transition">
              <span class="flex items-center gap-2">
                <i data-lucide="archive" class="w-4 h-4 text-sky-500"></i>
                Créditos anteriores (${pastClientLoans.length})
              </span>
              <span class="flex items-center gap-1.5 text-[10.5px] font-semibold text-slate-400">
                <span>Pagados</span>
                <i id="chev-${pastDetGroupId}" data-lucide="chevron-down" class="w-4 h-4 transition-transform duration-200"></i>
              </span>
            </button>
            <div id="${pastDetGroupId}" class="hidden p-2.5 pt-0 space-y-2.5 max-h-72 overflow-y-auto overscroll-contain">
              ${pastClientLoans.map((l) => renderDetLoanCard(l, clientLoans.length - clientLoans.indexOf(l))).join('')}
            </div>
          </div>
        ` : '';
        loansDiv.innerHTML = activeHtml + pastHtml;
      }

      const videoBoxEl = document.getElementById('detVideoBox');
      if (videoBoxEl) {
        videoBoxEl.className = 'hidden';
        videoBoxEl.innerHTML = '';
        if (activeVideoObjectUrl) {
          URL.revokeObjectURL(activeVideoObjectUrl);
          activeVideoObjectUrl = null;
        }
        getClientVideoLocal(c.id).then(localVid => {
          if (selectedClientIdForDetail !== c.id) return;
          if (localVid) {
            const videoSrc = typeof localVid === 'string'
              ? localVid
              : (activeVideoObjectUrl = URL.createObjectURL(localVid));
            videoBoxEl.className = 'space-y-2 bg-indigo-50/60 dark:bg-indigo-950/30 p-3 rounded-2xl border border-indigo-200/70 dark:border-indigo-900/70 mt-2';
            videoBoxEl.innerHTML = `
              <div class="flex items-center justify-between gap-2">
                <p class="text-[11px] font-bold text-indigo-700 dark:text-indigo-300">🎬 Video de Confirmación (Local)</p>
                <span class="text-[9px] font-semibold px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-600 dark:text-indigo-300">Solo en este celular</span>
              </div>
              <video src="${videoSrc}" controls playsinline class="w-full max-h-48 rounded-xl bg-black"></video>
              <div class="flex items-center gap-2 mt-1">
                <button type="button" onclick="shareClientVideoWhatsApp('${escapeHTML(c.id)}')"
                  class="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-2.5 px-3 rounded-full text-xs flex items-center justify-center gap-1.5 shadow-sm transition">
                  <i data-lucide="send" class="w-3.5 h-3.5"></i> Enviar por WhatsApp
                </button>
                <button type="button" onclick="deleteClientVideoLocal('${escapeHTML(c.id)}')" title="Eliminar video del celular"
                  class="p-2.5 bg-rose-100 dark:bg-rose-950/50 text-rose-700 dark:text-rose-400 hover:bg-rose-200 font-bold rounded-full transition shrink-0">
                  <i data-lucide="trash-2" class="w-4 h-4"></i>
                </button>
              </div>
            `;
            refreshIcons();
          } else if (c.videoMediaId) {
            videoBoxEl.className = 'space-y-2 bg-indigo-50/60 dark:bg-indigo-950/30 p-3 rounded-2xl border border-indigo-200/70 dark:border-indigo-900/70 mt-2';
            videoBoxEl.innerHTML = `
              <div class="flex items-center justify-between gap-2">
                <p class="text-[11px] font-bold text-indigo-700 dark:text-indigo-300">🎬 Video de Confirmación (R2 Privado)</p>
                <span class="text-[9px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">Nube Segura</span>
              </div>
              <video src="/api/app/media/${escapeHTML(c.videoMediaId)}" controls playsinline class="w-full max-h-48 rounded-xl bg-black"></video>
            `;
            refreshIcons();
          } else if (c.hasConfirmationVideo) {
            videoBoxEl.className = 'bg-indigo-50/60 dark:bg-indigo-950/30 p-2.5 rounded-2xl border border-indigo-200/70 dark:border-indigo-900/70 mt-2 text-[11px] text-indigo-700 dark:text-indigo-300';
            videoBoxEl.textContent = '🎬 Video guardado localmente en el celular donde se grabó.';
          }
        });
      }

      document.getElementById('detPhotosGrid').innerHTML = photoLabels.map(([k, title]) => {
        const src = c.photos?.[k];
        if (!src) {
          return `<div class="h-24 rounded-xl bg-slate-100 dark:bg-slate-800 border border-dashed border-slate-300 dark:border-slate-700 flex flex-col items-center justify-center text-[10px] text-slate-400 p-1 text-center"><span>${escapeHTML(title)}</span><span>Sin foto</span></div>`;
        }
        return `
          <div onclick="openClientPhotoLightbox('${escapeHTML(c.id)}', '${escapeHTML(k)}', '${escapeHTML(title)}')" class="relative h-24 rounded-xl overflow-hidden border border-slate-200 dark:border-slate-700 cursor-pointer group">
            <img src="${safeImageSrc(src)}" alt="${escapeHTML(title)}" class="w-full h-full object-cover" />
            <span class="absolute bottom-0 inset-x-0 bg-black/60 text-white text-[9px] px-1.5 py-0.5 truncate">${escapeHTML(title)}</span>
          </div>`;
      }).join('');

      window.renderClientDetailHistoryList(c.id, false);

      if (!keepCollapseState) {
        openModalAtOrigin('modalClientDetail');
      } else {
        document.getElementById('modalClientDetail').classList.remove('hidden');
      }
      refreshIcons();
    };

    window.closeLightbox = function(e) {
      if (e && e.target && (e.target.id === 'lightboxVideo' || e.target.id === 'lightboxImg')) return;
      document.getElementById('lightboxModal')?.classList.add('hidden');
      const vid = document.getElementById('lightboxVideo');
      if (vid) {
        vid.pause();
        vid.src = '';
      }
      if (activeVideoObjectUrl) { URL.revokeObjectURL(activeVideoObjectUrl); activeVideoObjectUrl = null; }
    };

    window.openLightbox = function(src, caption, isVideo = false) {
      document.getElementById('lightboxCaption').textContent = caption;
      const img = document.getElementById('lightboxImg');
      const vid = document.getElementById('lightboxVideo');
      if (isVideo) {
        img.classList.add('hidden');
        vid.classList.remove('hidden');
        vid.src = src;
        vid.play().catch(()=>{});
      } else {
        vid.classList.add('hidden');
        img.classList.remove('hidden');
        img.src = safeImageSrc(src);
      }
      document.getElementById('lightboxModal').classList.remove('hidden');
    };

    window.openClientPhotoLightbox = function(clientId, photoKey, caption) {
      const c = appData.clients.find(x => x.id === clientId);
      const src = c?.photos?.[photoKey];
      if (!src) return;
      openLightbox(src, caption, false);
    };

    window.openRefinanceModal = function(loanId) {
      const targetLoan = appData.loans.find(l => l.id === loanId && l.status === 'activo');
      if (!targetLoan) {
        showToast('Selecciona un préstamo activo para refinanciar.', 'error');
        return;
      }
      setButtonLoading('executeRefinanceSubmitBtn', false);
      refinancingLoanId = targetLoan.id;
      selectedClientIdForDetail = targetLoan.clientId;

      const client = appData.clients.find(c => c.id === targetLoan.clientId);
      const m = getLoanMetrics(targetLoan);

      document.getElementById('refLoanSubtitle').textContent = `${getClientNameParts(client).fullName} • Préstamo de ${money(targetLoan.total)} (${m.paidQuotasFull}/24 cuotas)`;
      document.getElementById('refOrigTotal').textContent = money(targetLoan.total);
      document.getElementById('refOrigPaid').textContent = money(targetLoan.paidAmount);
      document.getElementById('refPendingBalance').textContent = money(m.remaining);
      document.getElementById('refPendingBalance').dataset.val = m.remaining;
      document.getElementById('refExtraCapital').value = 0;
      updateRefinancePreview();
      openModalAtOrigin('modalRefinance');
      refreshIcons();
    };

    window.updateRefinancePreview = function() {
      const pending = parseFloat(document.getElementById('refPendingBalance').dataset.val) || 0;
      const extra = parseFloat(document.getElementById('refExtraCapital').value) || 0;
      const interest = parseFloat(document.getElementById('refNewInterest').value) || 0;
      const today = getLocalTodayStr();
      const base = Math.round((pending + extra) * 100) / 100;
      const total = Math.round(base * (1 + interest / 100) * 100) / 100;
      const daily = Math.round((total / 24) * 100) / 100;
      const sched = generate24Schedule(today);
      document.getElementById('refNewBase').textContent = money(base);
      document.getElementById('refNewTotal').textContent = money(total);
      document.getElementById('refNewDaily').textContent = money(daily);
      document.getElementById('refNewEndDate').textContent = sched[sched.length - 1];
    };

    window.executeRefinance = async function(e) {
      e.preventDefault();
      const submitBtn = document.getElementById('executeRefinanceSubmitBtn');
      if (submitBtn && submitBtn.dataset.loading === '1') return;

      const targetLoan = appData.loans.find(l => l.id === refinancingLoanId && l.status === 'activo');
      if (!targetLoan) {
        showToast('No se encontró el préstamo activo a refinanciar.', 'error');
        return;
      }

      setButtonLoading(submitBtn, true, 'Refinanciando...');
      try {
        const oldMetrics = getLoanMetrics(targetLoan);
        const pending = oldMetrics.remaining;
        const extra = parseFloat(document.getElementById('refExtraCapital').value) || 0;
        const interest = parseFloat(document.getElementById('refNewInterest').value) || 0;

        const base = Math.round((pending + extra) * 100) / 100;
        const total = Math.round(base * (1 + interest / 100) * 100) / 100;
        const dailyQuota = Math.round((total / 24) * 100) / 100;
        const today = getLocalTodayStr();
        const schedule = generate24Schedule(today);

        const refinancedLoan = {
          id: makeClientUuid('lnref'),
          clientId: targetLoan.clientId,
          refinancedFromLoanId: targetLoan.id,
          principal: base,
          extraCapital: extra,
          interest,
          total,
          dailyQuota,
          startDate: today,
          schedule,
          paidAmount: 0,
          status: 'activo',
          createdAt: Date.now(),
        };

        const prevStatus = targetLoan.status;
        targetLoan.status = 'refinanciado';
        appData.loans.unshift(refinancedLoan);

        // Atomic refinance endpoint (POST /api/app/loans/:id/refinance)
        const refSync = await syncDoc(
          'loans',
          {
            id: targetLoan.id,
            extraCapital: extra,
            interest,
            startDate: today,
            mutationId: `mut_ref_${targetLoan.id}_${Date.now()}`,
          },
          'refinance'
        );
        if (refSync && refSync.rejected) {
          targetLoan.status = prevStatus;
          appData.loans = appData.loans.filter(l => l.id !== refinancedLoan.id);
          await saveLocal();
          renderAll();
          return;
        }
        if (refSync?.res?.id) {
          refinancedLoan.id = refSync.res.id;
          refinancedLoan._syncedOnce = true;
          if (refSync.res.approvalStatus) refinancedLoan.approvalStatus = refSync.res.approvalStatus;
          await saveLocal();
        }

        closeModal('modalRefinance');
        renderAll();
        showToast('Préstamo refinanciado con nuevo ciclo de 24 días.');

        const client = appData.clients.find(c => c.id === targetLoan.clientId);
        const summaryText = [
          '🔁 *REGISTRO DE REFINANCIAMIENTO - PRESTAFÁCIL*',
          `Cliente: ${getClientNameParts(client).fullName}`,
          `DNI: ${client ? client.dni : ''}`,
          `Préstamo anterior refinanciado: ${money(targetLoan.total)}`,
          `Saldo pendiente trasladado: *${money(pending)}*`,
          `Capital extra entregado: *${money(extra)}*`,
          `Nuevo capital base: *${money(base)}* (${interest}%)`,
          `Nuevo total a pagar (24d): *${money(total)}*`,
          `Nueva cuota diaria (sin dom.): *${money(dailyQuota)}*`,
          `Fecha inicio: ${today}`,
          `Nueva finalización: *${schedule[23]}*`
        ].join('\n');

        document.getElementById('refinanceSummaryBox').textContent = summaryText;
        document.getElementById('refinanceWhatsappBtn').href = `https://wa.me/${cleanWaPhone(client?.phone)}?text=${encodeURIComponent(summaryText)}`;
        setTimeout(() => {
          openModalAtOrigin('modalRefinanceCreated');
          refreshIcons();
        }, 250);
      } finally {
        setButtonLoading(submitBtn, false);
      }
    };

    /* ==================== MAPA EXPANDIBLE INMERSIVO Y RUTA INTERNA POR CERCANÍA ==================== */
    function haversineKm(lat1, lon1, lat2, lon2) {
      const R = 6371;
      const dLat = (lat2 - lat1) * Math.PI / 180;
      const dLon = (lon2 - lon1) * Math.PI / 180;
      const a = Math.sin(dLat/2)**2 + Math.cos(lat1*Math.PI/180)*Math.cos(lat2*Math.PI/180)*Math.sin(dLon/2)**2;
      return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
    }

    let expandedTodayLoanId = null;
    let expandedClientCardId = null;
    let routeScopeMode = 'pendientes'; // 'pendientes' | 'activos'
    let forcedTargetClientId = null;
    let singleClientRouteMode = false;
    let pendingRouteChoiceClientId = null;
    let isFollowingUser = false;
    let isOverviewMode = false;
    let isVoiceEnabled = true;
    let lastSpokenKey = '';
    let lastValidHeading = 0;
    let compassHeading = null;
    let compassListenerBound = false;
    let mapStyleLoaded = false;
    let activeRouteCoords = []; // [[lat, lng], ...]
    let activeRouteSteps = [];
    let lastRerouteTs = 0;
    let screenWakeLock = null;

    window.toggleTodayCardExpand = function(loanId) {
      const prevId = expandedTodayLoanId;
      expandedTodayLoanId = prevId === loanId ? null : loanId;
      if (prevId && prevId !== loanId) {
        const prevAcc = document.getElementById('todayAcc-' + prevId);
        const prevCard = document.querySelector(`[data-today-card="${prevId}"]`);
        if (prevAcc) prevAcc.classList.remove('is-open');
        const prevChev = prevCard?.querySelector('.today-chev');
        if (prevChev) prevChev.style.transform = 'rotate(0deg)';
      }
      const curAcc = document.getElementById('todayAcc-' + loanId);
      const curCard = document.querySelector(`[data-today-card="${loanId}"]`);
      if (curAcc) {
        const isNowOpen = expandedTodayLoanId === loanId;
        curAcc.classList.toggle('is-open', isNowOpen);
        const curChev = curCard?.querySelector('.today-chev');
        if (curChev) curChev.style.transform = isNowOpen ? 'rotate(180deg)' : 'rotate(0deg)';
      } else {
        renderAll();
      }
    };

    window.toggleClientCardExpand = function(clientId) {
      const prevId = expandedClientCardId;
      expandedClientCardId = prevId === clientId ? null : clientId;
      if (prevId && prevId !== clientId) {
        const prevAcc = document.getElementById('clientAcc-' + prevId);
        const prevCard = document.querySelector(`[data-client-card="${prevId}"]`);
        if (prevAcc) prevAcc.classList.remove('is-open');
        const prevChev = prevCard?.querySelector('.cli-chev');
        if (prevChev) prevChev.style.transform = 'rotate(0deg)';
      }
      const curAcc = document.getElementById('clientAcc-' + clientId);
      const curCard = document.querySelector(`[data-client-card="${clientId}"]`);
      if (curAcc) {
        const isNowOpen = expandedClientCardId === clientId;
        curAcc.classList.toggle('is-open', isNowOpen);
        const curChev = curCard?.querySelector('.cli-chev');
        if (curChev) curChev.style.transform = isNowOpen ? 'rotate(180deg)' : 'rotate(0deg)';
      } else {
        renderClientsList();
      }
    };

    window.toggleRouteScopeMode = function() {
      routeScopeMode = routeScopeMode === 'pendientes' ? 'activos' : 'pendientes';
      singleClientRouteMode = false;
      optimizedOrderIds = null;
      const btn = document.getElementById('routeScopeToggleBtn');
      if (btn) {
        btn.textContent = routeScopeMode === 'pendientes' ? 'Hoy' : 'Todos';
      }
      renderMapPinsAndRoute();
      showToast(routeScopeMode === 'pendientes' ? 'Mostrando pendientes de hoy' : 'Mostrando todos los activos', 'info');
    };

    window.openSelectedClientAvatarLightbox = function() {
      if (!selectedClientIdForDetail) return;
      const c = appData.clients.find(x => x.id === selectedClientIdForDetail);
      if (!c) return;
      const src = safeImageSrc(c.photos?.photoProfile);
      openLightbox(src, getClientNameParts(c).fullName, false);
    };

    /* ==================== TOOLTIP LIQUID GLASS AL MANTENER APRETADO ==================== */
    (function initLongPressTooltips() {
      let pressTimer = null;
      let activeTipTarget = null;
      let suppressNextClick = false;
      let startX = 0, startY = 0;

      const getTipEl = () => document.getElementById('iconLongPressTooltip');

      const hideTip = () => {
        if (pressTimer) {
          clearTimeout(pressTimer);
          pressTimer = null;
        }
        activeTipTarget = null;
        const el = getTipEl();
        if (el) el.classList.remove('visible');
      };

      const showTipFor = (target) => {
        const text = target.getAttribute('data-tip');
        const tipEl = getTipEl();
        if (!text || !tipEl) return;
        tipEl.textContent = text;
        const rect = target.getBoundingClientRect();
        const cx = Math.max(85, Math.min(window.innerWidth - 85, rect.left + rect.width / 2));
        const topY = Math.max(54, rect.top - 10);
        tipEl.style.left = `${cx}px`;
        tipEl.style.top = `${topY}px`;
        tipEl.classList.add('visible');
        suppressNextClick = true;
        if (navigator.vibrate) {
          try { navigator.vibrate(12); } catch (e) {}
        }
      };

      document.addEventListener('pointerdown', (e) => {
        const target = e.target.closest('[data-tip]');
        if (!target) return;
        startX = e.clientX;
        startY = e.clientY;
        activeTipTarget = target;
        suppressNextClick = false;
        pressTimer = setTimeout(() => {
          if (activeTipTarget === target) showTipFor(target);
        }, 420);
      }, { passive: true, capture: true });

      document.addEventListener('pointermove', (e) => {
        if (!pressTimer) return;
        if (Math.hypot(e.clientX - startX, e.clientY - startY) > 10) {
          hideTip();
        }
      }, { passive: true, capture: true });

      document.addEventListener('pointerup', hideTip, { passive: true, capture: true });
      document.addEventListener('pointercancel', hideTip, { passive: true, capture: true });
      document.addEventListener('contextmenu', (e) => {
        if (e.target.closest('[data-tip]')) e.preventDefault();
      });
      document.addEventListener('click', (e) => {
        if (suppressNextClick) {
          suppressNextClick = false;
          e.preventDefault();
          e.stopPropagation();
        }
      }, true);
    })();

    /* ==================== WAKE LOCK (PANTALLA ENCENDIDA EN RUTA) ==================== */
    async function requestScreenWakeLock() {
      if (!('wakeLock' in navigator)) return;
      try {
        if (!screenWakeLock) {
          screenWakeLock = await navigator.wakeLock.request('screen');
          screenWakeLock.addEventListener('release', () => { screenWakeLock = null; });
        }
      } catch (e) {}
    }

    async function releaseScreenWakeLock() {
      if (screenWakeLock) {
        try { await screenWakeLock.release(); } catch (e) {}
        screenWakeLock = null;
      }
    }

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && isRouteActive) {
        requestScreenWakeLock();
      }
    });

    /* ==================== BRÚJULA EN VIVO (iOS + ANDROID) ==================== */
    function updateUserArrowRotation() {
      if (!userGpsMarker) return;
      const el = userGpsMarker.getElement();
      if (!el) return;
      const bearing = (compassHeading !== null ? compassHeading : lastValidHeading) || 0;
      const mapBearing = mapInstance ? mapInstance.getBearing() : 0;
      const relAngle = bearing - mapBearing;
      el.style.transform = el.style.transform; // keep MapLibre translate
      const inner = el.querySelector('.user-gps-arrow-rot');
      if (inner) {
        inner.style.transform = `rotate(${relAngle}deg)`;
      }
    }

    async function initCompassSensor() {
      if (compassListenerBound || !window.DeviceOrientationEvent) return;
      try {
        if (typeof DeviceOrientationEvent.requestPermission === 'function') {
          const perm = await DeviceOrientationEvent.requestPermission();
          if (perm !== 'granted') return;
        }
      } catch (e) {
        return;
      }
      compassListenerBound = true;
      window.addEventListener('deviceorientation', (e) => {
        let h = null;
        if (typeof e.webkitCompassHeading === 'number' && !Number.isNaN(e.webkitCompassHeading)) {
          h = e.webkitCompassHeading;
        } else if (e.absolute && typeof e.alpha === 'number') {
          h = (360 - e.alpha) % 360;
        }
        if (h !== null) {
          compassHeading = h;
          updateUserArrowRotation();
        }
      }, true);
    }

    /* ==================== GUÍA POR VOZ EN ESPAÑOL ==================== */
    function speakNavText(text, key = '') {
      if (!isVoiceEnabled || !('speechSynthesis' in window) || !text) return;
      if (key && key === lastSpokenKey) return;
      lastSpokenKey = key || text;
      try {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(text);
        u.lang = 'es-PE';
        u.rate = 1.04;
        window.speechSynthesis.speak(u);
      } catch (e) {}
    }

    window.toggleNavVoice = function() {
      isVoiceEnabled = !isVoiceEnabled;
      const icon = document.getElementById('mapVoiceIcon');
      if (icon) {
        icon.setAttribute('data-lucide', isVoiceEnabled ? 'volume-2' : 'volume-x');
        refreshIcons();
      }
      if (!isVoiceEnabled && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
      showToast(isVoiceEnabled ? 'Guía por voz activada.' : 'Guía por voz silenciada.', 'info');
    };

    function updateRecenterPillVisibility() {
      const pill = document.getElementById('mapRecenterPill');
      if (!pill) return;
      const show = (isRouteActive || (isMapExpanded && !!lastUserCoords)) && (!isFollowingUser || isOverviewMode);
      pill.classList.toggle('hidden', !show);
    }

    function getNavCameraPadding() {
      if (isMapExpanded) {
        const card = document.getElementById('routeSequenceCard');
        const cardH = card && card.offsetParent !== null ? Math.min(card.offsetHeight, 300) : 140;
        const dockH = 88;
        return { top: isRouteActive ? 140 : 96, bottom: cardH + dockH + 18, left: 24, right: 24 };
      }
      return { top: 48, bottom: 56, left: 16, right: 16 };
    }

    window.toggleMapOverviewMode = function() {
      if (!mapInstance) return;
      isOverviewMode = !isOverviewMode;
      const icon = document.getElementById('mapOverviewIcon');
      if (icon) {
        icon.setAttribute('data-lucide', isOverviewMode ? 'navigation-2' : 'compass');
        refreshIcons();
      }
      if (isOverviewMode) {
        isFollowingUser = false;
        const pts = [];
        if (lastUserCoords) pts.push([lastUserCoords[1], lastUserCoords[0]]);
        getOrderedDueRouteStops().forEach(s => {
          const c = getSafeCoords(s.client);
          if (c.valid) pts.push([c.lng, c.lat]);
        });
        if (pts.length > 1) {
          const bounds = new maplibregl.LngLatBounds();
          pts.forEach(p => bounds.extend(p));
          mapInstance.fitBounds(bounds, { padding: { top: 130, bottom: 230, left: 45, right: 60 }, pitch: 0, bearing: 0, duration: 600 });
        } else {
          mapInstance.easeTo({ pitch: 0, bearing: 0, zoom: 14.5, duration: 500 });
        }
        showToast('Vista panorámica 2D', 'info');
      } else {
        isFollowingUser = true;
        centerOnMyGPS();
        showToast('Vista conducción 3D', 'info');
      }
      updateRecenterPillVisibility();
    };

    /* ==================== FORMATO DE MANIOBRAS OSRM EN ESPAÑOL ==================== */
    function formatOsrmManeuver(step) {
      if (!step || !step.maneuver) {
        return { text: 'Sigue la ruta marcada', icon: 'arrow-up' };
      }
      const type = step.maneuver.type || '';
      const mod = step.maneuver.modifier || '';
      const road = step.name ? ` hacia ${step.name}` : '';
      const dist = step.distance ? (step.distance < 1000 ? `${Math.round(step.distance)} m` : `${(step.distance / 1000).toFixed(1)} km`) : '';

      if (type === 'arrive') return { text: 'Llegando a tu cliente', icon: 'flag' };
      if (type === 'roundabout' || type === 'rotary') return { text: `Entra a la rotonda${road}`, icon: 'rotate-cw' };
      if (mod.includes('uturn')) return { text: `Gira en U${road}`, icon: 'undo-2' };
      if (mod.includes('sharp left') || mod === 'left') return { text: `Gira a la izquierda${road}${dist ? ' · ' + dist : ''}`, icon: 'corner-up-left' };
      if (mod.includes('slight left')) return { text: `Mantente a la izquierda${road}`, icon: 'arrow-up-left' };
      if (mod.includes('sharp right') || mod === 'right') return { text: `Gira a la derecha${road}${dist ? ' · ' + dist : ''}`, icon: 'corner-up-right' };
      if (mod.includes('slight right')) return { text: `Mantente a la derecha${road}`, icon: 'arrow-up-right' };
      return { text: `Continúa recto${road}${dist ? ' · ' + dist : ''}`, icon: 'arrow-up' };
    }

    function updateNavHudDisplay(distanceMeters, durationSec, step = null) {
      const maneuverEl = document.getElementById('navHudManeuver');
      const iconEl = document.getElementById('navHudTurnIcon');
      const etaEl = document.getElementById('navHudDistanceEta');
      if (step && maneuverEl) {
        const fmt = formatOsrmManeuver(step);
        maneuverEl.textContent = fmt.text;
        if (iconEl) {
          iconEl.setAttribute('data-lucide', fmt.icon);
          refreshIcons();
        }
        if (isRouteActive) {
          speakNavText(fmt.text, `${step.maneuver?.type}_${step.maneuver?.modifier}_${step.name || ''}`);
        }
      } else if (maneuverEl && currentRouteNextStop) {
        maneuverEl.textContent = `Hacia ${currentRouteNextStop.client.address || getClientNameParts(currentRouteNextStop.client).shortName}`;
      }
      if (etaEl && typeof distanceMeters === 'number') {
        const distTxt = distanceMeters <= 35
          ? 'Llegaste'
          : (distanceMeters < 1000 ? `${Math.round(distanceMeters)} m` : `${(distanceMeters / 1000).toFixed(1)} km`);
        if (typeof durationSec === 'number' && durationSec > 0) {
          const mins = Math.max(1, Math.round(durationSec / 60));
          const etaDate = new Date(Date.now() + durationSec * 1000);
          const etaClock = etaDate.toLocaleTimeString('es-PE', { hour: '2-digit', minute: '2-digit', hour12: false });
          etaEl.textContent = ` • ${mins} min · ${distTxt} · ${etaClock}`;
        } else {
          etaEl.textContent = ` • ${distTxt}`;
        }
      }
    }

    function distanceToPolylineMeters(lat, lng, polyline) {
      if (!polyline || polyline.length < 2) return 0;
      let minM = Infinity;
      for (let i = 0; i < polyline.length; i++) {
        const d = haversineKm(lat, lng, polyline[i][0], polyline[i][1]) * 1000;
        if (d < minM) minM = d;
      }
      return minM;
    }

    function getSafeCoords(client) {
      const rawLat = client?.lat;
      const rawLng = client?.lng;
      if (rawLat === null || rawLat === undefined || rawLat === '' || rawLng === null || rawLng === undefined || rawLng === '') {
        return { lat: DEFAULT_LAT, lng: DEFAULT_LNG, valid: false };
      }
      const lat = Number(rawLat);
      const lng = Number(rawLng);
      if (Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && (Math.abs(lat) > 0.001 || Math.abs(lng) > 0.001)) {
        return { lat, lng, valid: true };
      }
      return { lat: DEFAULT_LAT, lng: DEFAULT_LNG, valid: false };
    }

    function getPrimaryMapStyleUrl() {
      const isDark = document.documentElement.classList.contains('dark');
      return isDark
        ? 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json'
        : 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json';
    }

    function getFallbackRasterStyle() {
      return getUnifiedFallbackRasterStyle(document.documentElement.classList.contains('dark'));
    }

    let currentMapThemeDark = null;

    function applyMapThemeStyle() {
      if (!mapInstance) return;
      const isDark = document.documentElement.classList.contains('dark');
      if (currentMapThemeDark === isDark) return;
      currentMapThemeDark = isDark;
      mapStyleLoaded = false;
      mapInstance.setStyle(getPrimaryMapStyleUrl());
    }

    function setupMapRouteLayers() {
      if (!mapInstance) return;
      if (!mapInstance.getSource('route')) {
        mapInstance.addSource('route', {
          type: 'geojson',
          data: { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [] } }
        });
        mapInstance.addLayer({
          id: 'route-line',
          type: 'line',
          source: 'route',
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': '#10b981', 'line-width': 6, 'line-opacity': 0.92 }
        });
      }
      if (!mapInstance.getSource('route-dash')) {
        mapInstance.addSource('route-dash', {
          type: 'geojson',
          data: { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [] } }
        });
        mapInstance.addLayer({
          id: 'route-line-dash',
          type: 'line',
          source: 'route-dash',
          layout: { 'line-join': 'round', 'line-cap': 'round' },
          paint: { 'line-color': '#4f46e5', 'line-width': 4, 'line-dasharray': [2, 2] }
        });
      }
    }

    function syncMapExpandedBodyClass() {
      document.body.classList.toggle('map-expanded-mode', isMapExpanded && currentActiveTab === 'mapa');
    }

    window.toggleMapExpanded = function() {
      isMapExpanded = !isMapExpanded;
      const tabMapa = document.getElementById('tab-mapa');
      const iconEl = document.getElementById('mapExpandIcon');
      const toggleSheetBtn = document.getElementById('toggleSheetListBtn');
      const seqList = document.getElementById('routeSequenceListWrap');

      if (tabMapa) tabMapa.classList.toggle('map-is-expanded', isMapExpanded);
      syncMapExpandedBodyClass();

      if (iconEl) {
        iconEl.setAttribute('data-lucide', isMapExpanded ? 'minimize-2' : 'maximize-2');
      }
      if (toggleSheetBtn) {
        toggleSheetBtn.classList.toggle('hidden', !isMapExpanded);
        toggleSheetBtn.textContent = 'Ocultar';
      }
      if (!isMapExpanded && seqList) {
        seqList.classList.remove('sheet-collapsed');
      }

      updateRecenterPillVisibility();
      refreshIcons();
      if (mapInstance) {
        setTimeout(() => mapInstance.resize(), 140);
        setTimeout(() => mapInstance.resize(), 430);
      }
    };

    window.toggleExpandedSheetList = function() {
      const wrap = document.getElementById('routeSequenceListWrap');
      const btn = document.getElementById('toggleSheetListBtn');
      if (!wrap || !btn) return;
      const collapsed = wrap.classList.toggle('sheet-collapsed');
      btn.textContent = collapsed ? 'Ver lista' : 'Ocultar';
    };

    function createUserArrowMarkerEl() {
      const wrap = document.createElement('div');
      wrap.className = 'user-gps-arrow-wrap';
      wrap.innerHTML = `
        <div class="user-gps-arrow-rot" style="position:relative;width:44px;height:44px;display:flex;align-items:center;justify-content:center;transition:transform 0.25s linear;">
          <div class="user-gps-cone"></div>
          <div class="user-gps-puck">
            <svg viewBox="0 0 24 24"><path d="M12 2L4.5 20.29l.71.71L12 18l6.79 3 .71-.71z"/></svg>
          </div>
        </div>
      `;
      return wrap;
    }

    async function initOrUpdateMap() {
      renderMapPinsAndRoute();

      const maplibregl = window.maplibregl || (await loadMapLibre().catch(() => null));
      if (!maplibregl) {
        showToast('No se cargó la librería del mapa. Verifica tu conexión.', 'error');
        return;
      }

      const mapEl = document.getElementById('map');
      if (!mapEl || mapEl.offsetHeight === 0) return;

      if (!mapInstance) {
        let usedFallback = !navigator.onLine;
        currentMapThemeDark = document.documentElement.classList.contains('dark');

        mapInstance = new maplibregl.Map({
          container: 'map',
          style: navigator.onLine ? _getPrimaryMapStyle(currentMapThemeDark) : getFallbackRasterStyle(),
          center: [DEFAULT_LNG, DEFAULT_LAT],
          zoom: 14,
          pitch: 0,
          dragRotate: true,
          attributionControl: false
        });

        const onStyleReady = () => {
          mapStyleLoaded = true;
          setupMapRouteLayers();
          if (!userGpsMarker) {
            const el = createUserArrowMarkerEl();
            const initPos = lastUserCoords ? [lastUserCoords[1], lastUserCoords[0]] : [DEFAULT_LNG, DEFAULT_LAT];
            userGpsMarker = new maplibregl.Marker({ element: el, anchor: 'center' })
              .setLngLat(initPos)
              .addTo(mapInstance);
          }
          mapInstance.resize();
          renderMapPinsAndRoute();
          startLiveGPSTracking();
          initCompassSensor();
        };

        mapInstance.on('load', onStyleReady);
        mapInstance.on('style.load', () => {
          onStyleReady();
        });
        mapInstance.on('rotate', () => {
          updateUserArrowRotation();
        });

        mapInstance.on('error', (e) => {
          console.warn('Error en MapLibre:', e?.error || e);
          if (!mapStyleLoaded && !usedFallback) {
            usedFallback = true;
            mapInstance.setStyle(getFallbackRasterStyle());
          }
        });

        mapInstance.on('dragstart', (e) => {
          if (e && e.originalEvent && isFollowingUser) {
            isFollowingUser = false;
            updateRecenterPillVisibility();
          }
        });
      } else {
        applyMapThemeStyle();
        mapInstance.resize();
        renderMapPinsAndRoute();
      }
    }

    function startLiveGPSTracking() {
      if (!navigator.geolocation || gpsWatchId !== null) return;
      gpsWatchId = navigator.geolocation.watchPosition(
        (pos) => {
          const lat = pos.coords.latitude;
          const lng = pos.coords.longitude;
          if (Number.isFinite(pos.coords.heading) && (pos.coords.speed === null || pos.coords.speed > 0.8)) {
            lastValidHeading = pos.coords.heading;
          }
          lastUserCoords = [lat, lng];

          if (!mapInstance || !userGpsMarker) return;
          userGpsMarker.setLngLat([lng, lat]);
          updateUserArrowRotation();

          if (isRouteActive && currentRouteNextStop) {
            const stopCoords = getSafeCoords(currentRouteNextStop.client);
            const distMeters = Math.round(haversineKm(lat, lng, stopCoords.lat, stopCoords.lng) * 1000);
            const speedMps = (pos.coords.speed && pos.coords.speed > 1) ? pos.coords.speed : 6.5;
            const estSec = distMeters / speedMps;

            if (distMeters <= 35) {
              updateNavHudDisplay(distMeters, 0, { maneuver: { type: 'arrive' } });
            } else {
              // Recálculo automático si se desvía > 45m de la ruta activa
              if (activeRouteCoords.length > 1) {
                const offRouteM = distanceToPolylineMeters(lat, lng, activeRouteCoords);
                const nowMs = Date.now();
                if (offRouteM > 32 && (nowMs - lastRerouteTs) > 4500) {
                  lastRerouteTs = nowMs;
                  const hudMan = document.getElementById('navHudManeuver');
                  if (hudMan) hudMan.textContent = 'Recalculando ruta...';
                  if (!document.getElementById('tab-mapa')?.classList.contains('hidden')) {
                    showToast('Recalculando ruta...', 'info');
                  }
                  renderMapPinsAndRoute();
                } else {
                  updateNavHudDisplay(distMeters, estSec, activeRouteSteps[0] || null);
                }
              } else {
                updateNavHudDisplay(distMeters, estSec, null);
              }
            }

            if (isFollowingUser && !isOverviewMode && !mapInstance.isZooming() && !mapInstance.isDragging()) {
              const activeBearing = (pos.coords.speed && pos.coords.speed > 1 && Number.isFinite(pos.coords.heading))
                ? pos.coords.heading
                : (compassHeading !== null ? compassHeading : lastValidHeading);
              mapInstance.easeTo({
                center: [lng, lat],
                zoom: Math.max(mapInstance.getZoom() || 17, 17.4),
                pitch: 55,
                bearing: activeBearing,
                padding: getNavCameraPadding(),
                duration: 650,
                essential: true
              });
            }
          } else if (isFollowingUser && !isOverviewMode && !mapInstance.isZooming() && !mapInstance.isDragging()) {
            const activeBearing = (pos.coords.speed && pos.coords.speed > 1.2 && Number.isFinite(pos.coords.heading))
              ? pos.coords.heading
              : (mapInstance.getBearing() || 0);
            mapInstance.easeTo({
              center: [lng, lat],
              zoom: Math.max(mapInstance.getZoom() || 16, 16.5),
              bearing: activeBearing,
              padding: getNavCameraPadding(),
              duration: 650,
              essential: true
            });
          }
        },
        (err) => {
          console.warn('GPS en vivo:', err.message);
        },
        { enableHighAccuracy: true, maximumAge: 3000, timeout: 10000 }
      );
    }

    window.centerOnMyGPS = function() {
      initCompassSensor();
      isFollowingUser = true;
      isOverviewMode = false;
      const ovIcon = document.getElementById('mapOverviewIcon');
      if (ovIcon) { ovIcon.setAttribute('data-lucide', 'compass'); refreshIcons(); }
      updateRecenterPillVisibility();
      if (lastUserCoords && mapInstance) {
        if (isRouteActive) {
          const b = compassHeading !== null ? compassHeading : lastValidHeading;
          mapInstance.flyTo({
            center: [lastUserCoords[1], lastUserCoords[0]],
            zoom: 17.4,
            pitch: 55,
            bearing: b,
            padding: getNavCameraPadding(),
            duration: 650,
            essential: true
          });
        } else {
          mapInstance.flyTo({
            center: [lastUserCoords[1], lastUserCoords[0]],
            zoom: 16.5,
            pitch: 0,
            bearing: 0,
            padding: getNavCameraPadding(),
            duration: 600,
            essential: true
          });
        }
      } else if (navigator.geolocation) {
        showToast('Buscando señal GPS...', 'info');
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            lastUserCoords = [pos.coords.latitude, pos.coords.longitude];
            if (mapInstance) {
              mapInstance.flyTo({
                center: [lastUserCoords[1], lastUserCoords[0]],
                zoom: 16.5,
                padding: getNavCameraPadding(),
                essential: true
              });
            }
            startLiveGPSTracking();
          },
          () => showToast('No se pudo obtener tu GPS. Revisa los permisos de ubicación.', 'error'),
          { enableHighAccuracy: true, timeout: 8000 }
        );
      }
    };

    function computeNearestOrderedStops(stops, startLat, startLng) {
      let curLat = startLat;
      let curLng = startLng;
      const remaining = [...stops];
      const sorted = [];
      while (remaining.length) {
        remaining.sort((a, b) => {
          const ca = getSafeCoords(a.client);
          const cb = getSafeCoords(b.client);
          return haversineKm(curLat, curLng, ca.lat, ca.lng) - haversineKm(curLat, curLng, cb.lat, cb.lng);
        });
        const next = remaining.shift();
        sorted.push(next);
        const cn = getSafeCoords(next.client);
        curLat = cn.lat;
        curLng = cn.lng;
      }
      return sorted;
    }

    function buildGroupedStopForClient(client, matchedLoans) {
      const loans = matchedLoans.length ? matchedLoans : [{ id: '', dailyQuota: 0, status: 'activo' }];
      const totalQuota = Math.round(loans.reduce((s, l) => s + Number(l.dailyQuota || 0), 0) * 100) / 100;
      return { client, loan: loans[0], loans, totalQuota };
    }

    function getOrderedDueRouteStops() {
      if (singleClientRouteMode && forcedTargetClientId) {
        const fc = (appData.clients || []).find(x => x.id === forcedTargetClientId);
        if (fc && !skippedRouteClientIdsToday.has(fc.id)) {
          const activeFcLoans = (appData.loans || []).filter(l => l.clientId === fc.id && l.status === 'activo');
          const dueFcLoans = activeFcLoans.filter(l => getLoanMetrics(l).isDueToday);
          return [buildGroupedStopForClient(fc, dueFcLoans.length ? dueFcLoans : activeFcLoans)];
        }
      }

      const isSundayToday = getPeruDayOfWeek() === 0;
      const stopMap = new Map();
      (appData.loans || []).forEach(l => {
        if (l.status !== 'activo') return;
        const c = (appData.clients || []).find(x => x.id === l.clientId);
        if (!c || skippedRouteClientIdsToday.has(c.id)) return;
        const m = getLoanMetrics(l);
        const includeLoan = routeScopeMode === 'activos' ? true : (!isSundayToday && m.isDueToday);
        if (!includeLoan) return;
        if (!stopMap.has(c.id)) {
          stopMap.set(c.id, { client: c, loans: [] });
        }
        stopMap.get(c.id).loans.push(l);
      });

      const dueStops = Array.from(stopMap.values()).map(g => buildGroupedStopForClient(g.client, g.loans));

      if (forcedTargetClientId && !stopMap.has(forcedTargetClientId)) {
        const fc = (appData.clients || []).find(x => x.id === forcedTargetClientId);
        if (fc) {
          const activeFcLoans = (appData.loans || []).filter(l => l.clientId === fc.id && l.status === 'activo');
          dueStops.unshift(buildGroupedStopForClient(fc, activeFcLoans));
        }
      }

      if (optimizedOrderIds && Array.isArray(optimizedOrderIds)) {
        const ordered = [...dueStops];
        ordered.sort((a, b) => {
          const ia = optimizedOrderIds.indexOf(a.client.id);
          const ib = optimizedOrderIds.indexOf(b.client.id);
          return (ia === -1 ? 9999 : ia) - (ib === -1 ? 9999 : ib);
        });
        return ordered;
      }

      const originLat = lastUserCoords ? lastUserCoords[0] : DEFAULT_LAT;
      const originLng = lastUserCoords ? lastUserCoords[1] : DEFAULT_LNG;
      const sorted = computeNearestOrderedStops(dueStops, originLat, originLng);
      if (forcedTargetClientId) {
        const idx = sorted.findIndex(s => s.client.id === forcedTargetClientId);
        if (idx > 0) {
          const [picked] = sorted.splice(idx, 1);
          sorted.unshift(picked);
        }
      }
      return sorted;
    }

    /* ==================== NAVEGACIÓN DIRECTA A UN CLIENTE SIN SALIR DE LA APP ==================== */
    function launchInAppRouteToClient(clientId, mode = 'new') {
      const c = appData.clients.find(x => x.id === clientId);
      if (!c) return;
      closeModal('modalClientDetail');
      closeModal('modalRouteChoice');
      skippedRouteClientIdsToday.delete(clientId);
      forcedTargetClientId = clientId;

      if (mode === 'new') {
        singleClientRouteMode = true;
        optimizedOrderIds = [clientId];
      } else {
        singleClientRouteMode = false;
        const currentIds = getOrderedDueRouteStops().map(s => s.client.id).filter(id => id !== clientId);
        optimizedOrderIds = [clientId, ...currentIds];
      }

      isRouteActive = true;
      isFollowingUser = true;
      isOverviewMode = false;
      lastSpokenKey = '';
      activeRouteCoords = [];
      activeRouteSteps = [];
      initCompassSensor();
      requestScreenWakeLock();

      if (currentActiveTab !== 'mapa') {
        switchTab('mapa', true);
      }
      if (!isMapExpanded) {
        toggleMapExpanded();
      }
      syncMapExpandedBodyClass();

      const startBtn = document.getElementById('startRouteMainBtn');
      if (startBtn) {
        startBtn.innerHTML = `<i data-lucide="square" class="w-3.5 h-3.5"></i><span>Detener ruta</span>`;
      }

      setTimeout(() => {
        initOrUpdateMap();
        renderMapPinsAndRoute();
        updateRecenterPillVisibility();
        refreshIcons();
      }, 150);

      const shortN = getClientNameParts(c).shortName;
      showToast(mode === 'new' ? `Nueva ruta hacia ${shortN}` : `Prioridad #1: ${shortN}`);
      speakNavText(mode === 'new' ? `Iniciando ruta directa hacia ${shortN}` : `Siguiente parada prioritaria, ${shortN}`, 'start_' + mode + '_' + clientId);
    }

    window.executeRouteChoice = function(mode) {
      if (!pendingRouteChoiceClientId) return;
      const cid = pendingRouteChoiceClientId;
      pendingRouteChoiceClientId = null;
      launchInAppRouteToClient(cid, mode);
    };

    window.navigateToClientInApp = async function(clientId) {
      const c = appData.clients.find(x => x.id === clientId);
      if (!c) return;
      const coords = getSafeCoords(c);
      if (!coords.valid) {
        showToast('Este cliente no tiene coordenadas GPS válidas.', 'error');
        return;
      }
      if (getStoredUser()?.role === 'admin' && typeof window.startAdminRouteToClient === 'function') {
        closeModal('modalClientDetail');
        window.startAdminRouteToClient(clientId);
        return;
      }
      if (isRouteActive) {
        pendingRouteChoiceClientId = clientId;
        const sub = document.getElementById('routeChoiceSubtitle');
        if (sub) {
          sub.textContent = `¿Deseas crear una ruta nueva solo hacia ${getClientNameParts(c).shortName} o darle prioridad #1 en la ruta actual?`;
        }
        openModalAtOrigin('modalRouteChoice');
        refreshIcons();
        return;
      }
      launchInAppRouteToClient(clientId, 'new');
    };

    window.navigateToSelectedClientInApp = function() {
      if (selectedClientIdForDetail) {
        navigateToClientInApp(selectedClientIdForDetail);
      }
    };

    /* ==================== CONTROLES DE EDICIÓN DE RUTA EN VIVO ==================== */
    window.skipStopFromRouteToday = function(clientId) {
      const c = appData.clients.find(x => x.id === clientId);
      const shortN = getClientNameParts(c).shortName;
      askConfirmAction(`¿Omitir a ${shortN} de la ruta y agenda de hoy? Podrás restaurarlo cuando quieras.`, () => {
        skippedRouteClientIdsToday.add(clientId);
        if (forcedTargetClientId === clientId) {
          forcedTargetClientId = null;
          singleClientRouteMode = false;
        }
        showToast(`${shortN} omitido por hoy.`, 'info');
        renderAll();
      });
    };

    window.restoreSkippedStopsToday = function() {
      skippedRouteClientIdsToday.clear();
      optimizedOrderIds = null;
      showToast('Clientes omitidos restaurados.', 'info');
      renderAll();
    };

    window.prioritizeStopNow = function(clientId) {
      const currentOrdered = getOrderedDueRouteStops().map(s => s.client.id);
      const filtered = currentOrdered.filter(id => id !== clientId);
      optimizedOrderIds = [clientId, ...filtered];
      const c = appData.clients.find(x => x.id === clientId);
      showToast(`Siguiente destino: ${getClientNameParts(c).shortName}`);
      renderMapPinsAndRoute();
    };

    window.moveRouteStop = function(clientId, direction) {
      const currentOrdered = getOrderedDueRouteStops().map(s => s.client.id);
      const idx = currentOrdered.indexOf(clientId);
      if (idx === -1) return;
      const newIdx = idx + direction;
      if (newIdx < 0 || newIdx >= currentOrdered.length) return;
      const temp = currentOrdered[idx];
      currentOrdered[idx] = currentOrdered[newIdx];
      currentOrdered[newIdx] = temp;
      optimizedOrderIds = currentOrdered;
      renderMapPinsAndRoute();
    };

    let multiLoanClientId = null;
    let multiLoanActiveList = [];

    window.openClientCollectFlow = function(clientId) {
      const client = appData.clients.find(c => c.id === clientId);
      if (!client) return;
      const activeLoans = appData.loans.filter(l => l.clientId === clientId && l.status === 'activo');
      const dueLoans = activeLoans.filter(l => getLoanMetrics(l).isDueToday);
      const targetLoans = dueLoans.length ? dueLoans : activeLoans;

      if (!targetLoans.length) {
        openClientDetail(clientId);
        return;
      }
      if (targetLoans.length === 1) {
        openPaymentModal(targetLoans[0].id);
        return;
      }

      multiLoanClientId = clientId;
      multiLoanActiveList = targetLoans;
      const fullName = getClientNameParts(client).fullName;
      const totalAmt = Math.round(targetLoans.reduce((s, l) => {
        const m = getLoanMetrics(l);
        return s + Math.min(m.remaining, Number(l.dailyQuota || 0));
      }, 0) * 100) / 100;

      document.getElementById('multiLoanClientName').textContent = fullName;
      document.getElementById('multiLoanSubtitle').textContent = `${targetLoans.length} préstamos pendientes hoy`;
      document.getElementById('multiLoanCollectAllLabel').textContent = `Cobrar todo junto (${money(totalAmt)})`;

      const body = document.getElementById('multiLoanListBody');
      body.innerHTML = targetLoans.map((l, idx) => {
        const m = getLoanMetrics(l);
        const quotaToPay = Math.min(m.remaining, Number(l.dailyQuota || 0));
        return `
          <div class="flex items-center justify-between gap-2 bg-slate-50 dark:bg-slate-800/80 border border-slate-200/80 dark:border-white/10 rounded-2xl p-3">
            <div class="min-w-0">
              <p class="text-xs font-extrabold text-slate-800 dark:text-slate-100">Préstamo #${targetLoans.length - idx} • ${money(quotaToPay)}</p>
              <p class="text-[10px] text-slate-500 dark:text-slate-400">Cuota ${m.paidQuotasFull}/24 • Saldo: ${money(m.remaining)}</p>
            </div>
            <button type="button" onclick="closeModal('modalMultiLoanCollect'); openPaymentModal('${escapeHTML(l.id)}')"
              class="bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold px-3 py-1.5 rounded-full shrink-0">
              Cobrar
            </button>
          </div>
        `;
      }).join('');

      openModalAtOrigin('modalMultiLoanCollect');
      refreshIcons();
    };

    window.collectAllMultiLoansTogether = async function(btnEl = null) {
      if (!multiLoanClientId || !multiLoanActiveList.length) return;
      const client = appData.clients.find(c => c.id === multiLoanClientId);
      const method = document.querySelector('input[name="multiPayMethod"]:checked')?.value || 'Efectivo';
      const timeStr = getPeruTimeStr();
      const today = getLocalTodayStr();

      if (btnEl) setButtonLoading(btnEl, true, 'Cobrando...');
      try {
        let totalPaid = 0;
        let totalRemaining = 0;
        let successCount = 0;
        for (const loan of multiLoanActiveList) {
          const m = getLoanMetrics(loan);
          const amt = Math.round(Math.min(m.remaining, Number(loan.dailyQuota || 0)) * 100) / 100;
          if (amt <= 0) continue;
          const prevPaid = loan.paidAmount;
          const prevStatus = loan.status;
          loan.paidAmount = Math.round((Number(loan.paidAmount) + amt) * 100) / 100;
          if (loan.paidAmount >= loan.total - 0.05) {
            loan.paidAmount = loan.total;
            loan.status = 'pagado';
          }
          const newPay = {
            id: makeClientUuid('pay'),
            loanId: loan.id,
            clientId: loan.clientId,
            amount: amt,
            method,
            note: 'Cobro conjunto',
            date: today,
            time: timeStr,
            createdAt: Date.now()
          };
          appData.payments.unshift(newPay);
          const paySync = await syncDoc('payments', newPay);
          if (paySync && paySync.rejected) {
            appData.payments = appData.payments.filter(p => p.id !== newPay.id);
            loan.paidAmount = prevPaid;
            loan.status = prevStatus;
            await saveLocal();
            continue;
          }
          if (paySync?.res?.paidAmount !== undefined) loan.paidAmount = Number(paySync.res.paidAmount);
          if (paySync?.res?.loanStatus) loan.status = paySync.res.loanStatus;
          successCount++;
          totalPaid = Math.round((totalPaid + amt) * 100) / 100;
          totalRemaining = Math.round((totalRemaining + getLoanMetrics(loan).remaining) * 100) / 100;
        }
        await saveLocal();

        if (successCount === 0) {
          renderAll();
          return;
        }

        closeModal('modalMultiLoanCollect');
        renderAll();

        const fullName = getClientNameParts(client).fullName;
        const ticketText = [
          '🧾 *COMPROBANTE DE PAGO - PRESTAFÁCIL*',
          `Cliente: ${fullName}`,
          `Fecha: ${today} ${timeStr}`,
          `Abono recibido (${successCount} cuotas): *${money(totalPaid)}* (${method})`,
          `Saldo total pendiente: *${money(totalRemaining)}*`,
          '¡Gracias por su puntualidad!'
        ].join('\n');

        document.getElementById('ticketPreviewBox').textContent = ticketText;
        lastTicketPayload = {
          clientPhone: client?.phone || '',
          clientName: fullName,
          date: today,
          time: timeStr,
          amount: totalPaid,
          method,
          paidQuotas: `${successCount} créditos pagados`,
          remaining: totalRemaining,
          note: `Pago conjunto (${successCount} cuotas)`
        };
        lastTicketDataUrl = generateVisualReceiptDataUrl({
          clientName: fullName,
          dni: client?.dni || '',
          date: today,
          time: timeStr,
          amount: totalPaid,
          method,
          paidQuotas: successCount + ' créditos pagados',
          remaining: totalRemaining,
          note: `Pago conjunto (${successCount} cuotas)`
        });
        const imgPreview = document.getElementById('ticketVisualImg');
        if (imgPreview) imgPreview.src = lastTicketDataUrl;

        const nextBanner = document.getElementById('ticketNextStopBanner');
        const nextNameEl = document.getElementById('ticketNextStopName');
        if (forcedTargetClientId === multiLoanClientId) forcedTargetClientId = null;
        if (isRouteActive) {
          const nextStops = getOrderedDueRouteStops();
          if (nextStops.length > 0) {
            currentRouteNextStop = nextStops[0];
            if (nextBanner && nextNameEl) {
              nextNameEl.textContent = `1. ${getClientNameParts(nextStops[0].client).shortName} • ${money(nextStops[0].totalQuota || 0)}`;
              nextBanner.classList.remove('hidden');
            }
            renderMapPinsAndRoute();
          } else {
            if (nextBanner) nextBanner.classList.add('hidden');
            stopInternalRoute();
            showToast('🎉 ¡Completaste todas las paradas de la ruta de hoy!');
          }
        } else if (nextBanner) {
          nextBanner.classList.add('hidden');
        }

        setTimeout(() => {
          openModalAtOrigin('modalTicket');
          refreshIcons();
        }, 250);
      } finally {
        if (btnEl) setButtonLoading(btnEl, false);
      }
    };

    window.collectFromNavHud = function() {
      if (currentRouteNextStop && currentRouteNextStop.client) {
        openClientCollectFlow(currentRouteNextStop.client.id);
      }
    };

    window.stopInternalRoute = function() {
      isRouteActive = false;
      isFollowingUser = false;
      isOverviewMode = false;
      forcedTargetClientId = null;
      singleClientRouteMode = false;
      currentRouteNextStop = null;
      activeRouteCoords = [];
      activeRouteSteps = [];
      lastSpokenKey = '';
      releaseScreenWakeLock();
      if ('speechSynthesis' in window) {
        try { window.speechSynthesis.cancel(); } catch (e) {}
      }
      const hud = document.getElementById('activeNavHud');
      if (hud) hud.classList.add('hidden');
      const startBtn = document.getElementById('startRouteMainBtn');
      if (startBtn) {
        startBtn.innerHTML = `<i data-lucide="navigation" class="w-3.5 h-3.5"></i><span>Iniciar ruta</span>`;
      }
      if (mapInstance) {
        mapInstance.easeTo({ pitch: 0, bearing: 0, zoom: 14.5, duration: 500 });
      }
      updateRecenterPillVisibility();
      renderMapPinsAndRoute();
      refreshIcons();
      showToast('Recorrido finalizado.', 'info');
    };

    async function fetchStreetGeometryOSRM(coordsList, allowSingleLegFallback = true) {
      if (!Array.isArray(coordsList) || coordsList.length < 2) return null;
      // Cap at 12 stops to prevent public OSRM server rejections/timeouts on long routes
      const capped = coordsList.slice(0, 12);
      const coordStr = capped.map(([lat, lng]) => `${lng},${lat}`).join(';');
      const url = `https://router.project-osrm.org/route/v1/driving/${coordStr}?overview=full&geometries=geojson&steps=true`;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 7500);
      try {
        const res = await fetch(url, { signal: controller.signal });
        clearTimeout(timeoutId);
        if (!res.ok) {
          if (allowSingleLegFallback && capped.length > 2) return await fetchStreetGeometryOSRM(capped.slice(0, 2), false);
          return null;
        }
        const data = await res.json();
        const route = data?.routes?.[0];
        if (!route || !route.geometry?.coordinates) {
          if (allowSingleLegFallback && capped.length > 2) return await fetchStreetGeometryOSRM(capped.slice(0, 2), false);
          return null;
        }
        const firstLeg = route.legs?.[0];
        const steps = firstLeg?.steps || [];
        const nextStep = (steps.length > 1 && steps[0].distance < 25) ? steps[1] : steps[0] || null;
        return {
          latlngs: route.geometry.coordinates.map(([lng, lat]) => [lat, lng]),
          distanceMeters: firstLeg?.distance ?? route.distance ?? 0,
          durationSec: firstLeg?.duration ?? route.duration ?? 0,
          nextStep,
          steps
        };
      } catch (e) {
        clearTimeout(timeoutId);
        if (allowSingleLegFallback && capped.length > 2) {
          return await fetchStreetGeometryOSRM(capped.slice(0, 2), false);
        }
        return null;
      }
    }

    window.toggleInternalRoute = async function(btnEl = null) {
      if (isRouteActive) {
        stopInternalRoute();
        return;
      }

      singleClientRouteMode = false;
      const rawStops = getOrderedDueRouteStops().filter(s => getSafeCoords(s.client).valid);

      if (!rawStops.length) {
        showToast('No hay paradas con GPS válido en la ruta de hoy.', 'info');
        return;
      }

      const btn = btnEl || document.getElementById('startRouteMainBtn');
      setButtonLoading(btn, true, 'Trazando...');
      initCompassSensor();
      requestScreenWakeLock();
      try {
        if (typeof initMapIfNeeded === 'function') initMapIfNeeded();
        if (!lastUserCoords && navigator.geolocation) {
          await new Promise((resolve) => {
            navigator.geolocation.getCurrentPosition(
              pos => { lastUserCoords = [pos.coords.latitude, pos.coords.longitude]; resolve(); },
              () => resolve(),
              { enableHighAccuracy: true, maximumAge: 15000, timeout: 4500 }
            );
          });
        }

        const firstCoords = getSafeCoords(rawStops[0].client);
        const startLat = lastUserCoords ? lastUserCoords[0] : firstCoords.lat;
        const startLng = lastUserCoords ? lastUserCoords[1] : firstCoords.lng;
        const sortedStops = computeNearestOrderedStops(rawStops, startLat, startLng);
        optimizedOrderIds = sortedStops.map(s => s.client.id);
        isRouteActive = true;
        isFollowingUser = true;
        isOverviewMode = false;
        lastSpokenKey = '';
        currentRouteNextStop = sortedStops[0];

        if (!isMapExpanded) {
          toggleMapExpanded();
        }
        renderMapPinsAndRoute();
        setTimeout(() => {
          if (mapInstance) mapInstance.resize();
          if (isRouteActive) renderMapPinsAndRoute();
        }, 380);
        updateRecenterPillVisibility();
        showToast('Ruta iniciada por cercanía GPS.');
      } finally {
        setButtonLoading(btn, false);
        const startBtn = document.getElementById('startRouteMainBtn');
        if (startBtn && isRouteActive) {
          startBtn.innerHTML = `<i data-lucide="square" class="w-3.5 h-3.5"></i><span>Detener ruta</span>`;
          refreshIcons();
        }
      }
    };

    let maplibreMarkers = [];

    function renderMapPinsAndRoute() {
      // 1. RENDERIZADO INMEDIATO DE LA LISTA DE CLIENTES (OPCIÓN A: ICONOS CIRCULARES + COBRAR + LONG-PRESS TOOLTIP)
      const restoreBtn = document.getElementById('restoreSkippedBtn');
      const skippedBadge = document.getElementById('skippedCountBadge');
      if (restoreBtn && skippedBadge) {
        skippedBadge.textContent = skippedRouteClientIdsToday.size;
        restoreBtn.classList.toggle('hidden', skippedRouteClientIdsToday.size === 0);
      }

      const ordered = getOrderedDueRouteStops();
      currentRouteNextStop = ordered[0] || null;

      const seqEl = document.getElementById('routeSequenceList');
      if (!ordered.length) {
        const isSun = new Date().getDay() === 0;
        seqEl.innerHTML = `<div class="bg-white dark:bg-slate-900 p-4 rounded-xl text-xs text-slate-400 border border-slate-200 dark:border-slate-800 text-center">${isSun && routeScopeMode !== 'activos' ? '☀️ Domingo (día no laborable): no hay ruta programada hoy. Toca "Hoy" para ver Activos.' : 'No hay paradas pendientes para hoy.'}</div>`;
      } else {
        const waSvg = `<svg viewBox="0 0 24 24" class="w-3.5 h-3.5 fill-current"><path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2.05 22l5.25-1.38c1.45.79 3.08 1.21 4.74 1.21 5.46 0 9.91-4.45 9.91-9.91 0-2.65-1.03-5.14-2.9-7.01A9.816 9.816 0 0 0 12.04 2zm5.82 14.01c-.25.7-1.44 1.33-2 1.42-.51.08-1.17.11-1.89-.12-.44-.14-1-.33-1.72-.64-3.03-1.31-5-4.35-5.15-4.55-.15-.2-1.23-1.64-1.23-3.13s.78-2.22 1.06-2.52c.28-.3.61-.38.81-.38.2 0 .41.01.58.01.19.01.44-.07.69.53.25.61.86 2.1.93 2.25.08.15.13.33.03.53-.1.2-.15.33-.3.51-.15.18-.32.4-.45.53-.15.15-.31.31-.13.61.18.3.79 1.31 1.7 2.12 1.17 1.04 2.16 1.37 2.46 1.52.3.15.48.13.66-.08.18-.2.76-.88.96-1.19.2-.3.41-.25.68-.15.28.1 1.77.84 2.07.99.3.15.51.23.58.35.08.13.08.73-.17 1.43z"/></svg>`;

        seqEl.innerHTML = ordered.map((item, idx) => {
          const shortName = getClientNameParts(item.client).shortName;
          const waCallHref = `https://wa.me/${cleanWaPhone(item.client.phone)}`;
          const hasActiveLoan = Boolean(item.loan && item.loan.id);
          const isFirst = idx === 0;
          const isLast = idx === ordered.length - 1;
          return `
            <div class="bg-white dark:bg-slate-900 p-2.5 rounded-2xl border ${isFirst && isRouteActive ? 'border-emerald-500 ring-1 ring-emerald-500/30 shadow-md' : 'border-slate-200 dark:border-slate-800'} flex items-center justify-between gap-2 transition-all">
              <div onclick="openClientDetail('${escapeHTML(item.client.id)}', '${escapeHTML(item.loan?.id || '')}')" class="flex items-center gap-2 min-w-0 flex-1 cursor-pointer">
                <span class="w-6 h-6 rounded-full ${isFirst ? 'bg-emerald-600' : 'bg-indigo-600'} text-white text-xs font-black flex items-center justify-center shrink-0 shadow-sm">${idx + 1}</span>
                <div class="min-w-0 flex-1">
                  <p class="text-xs font-bold text-slate-800 dark:text-slate-100 truncate">${escapeHTML(shortName)}</p>
                  <div class="flex items-center gap-1.5 mt-0.5 min-w-0">
                    ${hasActiveLoan ? `<span class="text-[9.5px] font-extrabold text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/40 px-1.5 py-0.2 rounded border border-emerald-200/50 dark:border-emerald-800/50 shrink-0">${money(item.totalQuota || item.loan.dailyQuota)}</span>` : ''}
                    ${(item.loans && item.loans.length > 1) ? `<span class="text-[9px] font-extrabold text-indigo-600 dark:text-indigo-300 bg-indigo-500/15 px-1.5 py-0.2 rounded shrink-0">×${item.loans.length}</span>` : ''}
                    <p class="text-[10px] text-slate-500 dark:text-slate-400 truncate opacity-90">${escapeHTML(item.client.address)}</p>
                  </div>
                </div>
              </div>
              <div class="flex items-center gap-1 shrink-0">
                ${isReorderingRoute ? `
                  <button type="button" onclick="prioritizeStopNow('${escapeHTML(item.client.id)}')" ${isFirst ? 'disabled' : ''} data-tip="Poner como parada #1"
                    class="route-icon-btn ${isFirst ? 'opacity-35' : ''} bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border border-emerald-500/30">
                    <i data-lucide="arrow-up-to-line" class="w-3.5 h-3.5"></i>
                  </button>
                  <button type="button" onclick="moveRouteStop('${escapeHTML(item.client.id)}', -1)" ${isFirst ? 'disabled' : ''} data-tip="Subir una posición"
                    class="route-icon-btn ${isFirst ? 'opacity-35' : ''} bg-slate-200/80 dark:bg-white/10 text-slate-700 dark:text-slate-200 border border-white/60 dark:border-white/15">
                    <i data-lucide="chevron-up" class="w-4 h-4"></i>
                  </button>
                  <button type="button" onclick="moveRouteStop('${escapeHTML(item.client.id)}', 1)" ${isLast ? 'disabled' : ''} data-tip="Bajar una posición"
                    class="route-icon-btn ${isLast ? 'opacity-35' : ''} bg-slate-200/80 dark:bg-white/10 text-slate-700 dark:text-slate-200 border border-white/60 dark:border-white/15">
                    <i data-lucide="chevron-down" class="w-4 h-4"></i>
                  </button>
                ` : `
                  <button type="button" onclick="navigateToClientInApp('${escapeHTML(item.client.id)}')" data-tip="Ir directo a este cliente"
                    class="route-icon-btn bg-sky-500/15 text-sky-600 dark:text-sky-300 border border-sky-500/30">
                    <i data-lucide="navigation" class="w-3.5 h-3.5"></i>
                  </button>
                  <a href="${waCallHref}" target="_blank" rel="noopener noreferrer" data-tip="Contactar por WhatsApp"
                    class="route-icon-btn bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border border-emerald-500/25">
                    ${waSvg}
                  </a>
                  <button type="button" onclick="skipStopFromRouteToday('${escapeHTML(item.client.id)}')" data-tip="Omitir de la ruta de hoy"
                    class="route-icon-btn bg-slate-200/75 dark:bg-white/10 text-slate-600 dark:text-slate-300 border border-white/60 dark:border-white/15">
                    <i data-lucide="skip-forward" class="w-3.5 h-3.5"></i>
                  </button>
                  ${hasActiveLoan ? `
                    <button type="button" onclick="openClientCollectFlow('${escapeHTML(item.client.id)}')" data-tip="Registrar cobro de cuota"
                      class="px-2.5 py-1.5 bg-emerald-600 text-white font-bold text-[11px] rounded-full shadow-sm active:scale-95 transition">
                      Cobrar
                    </button>` : ''}
                `}
              </div>
            </div>
          `;
        }).join('');
        refreshIcons();
      }

      const hud = document.getElementById('activeNavHud');
      if (isRouteActive && currentRouteNextStop && hud) {
        hud.classList.remove('hidden');
        const nextName = getClientNameParts(currentRouteNextStop.client).shortName;
        document.getElementById('navHudClientName').textContent = `1. ${nextName}`;
      } else if (hud) {
        hud.classList.add('hidden');
      }

      // 2. PROTECCIÓN DEL MAPA (si el estilo aún está cargando, reintenta al completar 'load')
      if (!mapInstance) return;
      if (!mapStyleLoaded && !mapInstance.isStyleLoaded()) {
        mapInstance.once('load', () => {
          mapStyleLoaded = true;
          renderMapPinsAndRoute();
        });
        return;
      }

      maplibreMarkers.forEach(m => m.remove());
      maplibreMarkers = [];

      const latlngs = [];
      const coordForOsrm = [];
      if (lastUserCoords) {
        latlngs.push([lastUserCoords[1], lastUserCoords[0]]);
        coordForOsrm.push([lastUserCoords[0], lastUserCoords[1]]);
      }

      let activeMapPopup = null;
      window.closeActiveMapPopup = function() {
        if (activeMapPopup) {
          activeMapPopup.remove();
          activeMapPopup = null;
        }
      };

      ordered.forEach((item, idx) => {
        const { client, loan, loans = [], totalQuota = 0 } = item;
        const coords = getSafeCoords(client);
        if (!coords.valid) return;

        const shortName = getClientNameParts(client).shortName;
        const multiCount = loans.filter(l => l && l.id).length;
        latlngs.push([coords.lng, coords.lat]);
        coordForOsrm.push([coords.lat, coords.lng]);

        const el = document.createElement('div');
        el.className = `named-pin-wrap ${idx === 0 ? 'is-next' : ''}`;
        el.innerHTML = `
          <span class="named-pin-num">${idx + 1}</span>
          <span class="named-pin-label">${escapeHTML(shortName)}${multiCount > 1 ? ` <span style="color:#6366f1;font-weight:900">×${multiCount}</span>` : ''}</span>
        `;

        el.addEventListener('click', (e) => {
          e.stopPropagation();
          closeActiveMapPopup();
          const fullName = getClientNameParts(client).fullName;
          const quotaAmt = totalQuota || loan?.dailyQuota || 0;
          const totalRem = loans.reduce((s, l) => s + (l?.id ? getLoanMetrics(l).remaining : 0), 0);
          const telHref = cleanTelHref(client.phone);
          const waArrivedText = encodeURIComponent(buildWaMessage('arrived', {
            nombre: fullName,
            cuota: money(quotaAmt),
            saldo: money(totalRem)
          }));
          const waHref = `https://wa.me/${cleanWaPhone(client.phone)}?text=${waArrivedText}`;
          const waIconSvg = `<svg viewBox="0 0 24 24" class="w-3.5 h-3.5 fill-current"><path d="M12.04 2C6.58 2 2.13 6.45 2.13 11.91c0 1.75.46 3.45 1.32 4.95L2.05 22l5.25-1.38c1.45.79 3.08 1.21 4.74 1.21 5.46 0 9.91-4.45 9.91-9.91 0-2.65-1.03-5.14-2.9-7.01A9.816 9.816 0 0 0 12.04 2zm5.82 14.01c-.25.7-1.44 1.33-2 1.42-.51.08-1.17.11-1.89-.12-.44-.14-1-.33-1.72-.64-3.03-1.31-5-4.35-5.15-4.55-.15-.2-1.23-1.64-1.23-3.13s.78-2.22 1.06-2.52c.28-.3.61-.38.81-.38.2 0 .41.01.58.01.19.01.44-.07.69.53.25.61.86 2.1.93 2.25.08.15.13.33.03.53-.1.2-.15.33-.3.51-.15.18-.32.4-.45.53-.15.15-.31.31-.13.61.18.3.79 1.31 1.7 2.12 1.17 1.04 2.16 1.37 2.46 1.52.3.15.48.13.66-.08.18-.2.76-.88.96-1.19.2-.3.41-.25.68-.15.28.1 1.77.84 2.07.99.3.15.51.23.58.35.08.13.08.73-.17 1.43z"/></svg>`;

          const popupHtml = `
            <div class="min-w-[205px] space-y-2.5">
              <div onclick="closeActiveMapPopup(); openClientDetail('${escapeHTML(client.id)}')" class="cursor-pointer space-y-0.5">
                <div class="flex items-center justify-between gap-2">
                  <p class="text-xs font-extrabold leading-snug truncate">${idx + 1}. ${escapeHTML(shortName)}</p>
                  ${quotaAmt > 0 ? `<span class="text-[10.5px] font-black text-emerald-600 dark:text-emerald-400 shrink-0">${money(quotaAmt)}${multiCount > 1 ? ` · ×${multiCount}` : ''}</span>` : ''}
                </div>
                <p class="text-[10.5px] opacity-75 truncate">${escapeHTML(client.address)}</p>
              </div>
              <div class="flex items-center justify-between gap-1.5">
                <a href="${telHref}" data-tip="Llamar por teléfono"
                  class="route-icon-btn bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border border-emerald-500/30">
                  <i data-lucide="phone" class="w-3.5 h-3.5"></i>
                </a>
                <a href="${waHref}" target="_blank" rel="noopener noreferrer" data-tip="Enviar WhatsApp: Ya llegué"
                  class="route-icon-btn bg-emerald-500/15 text-emerald-600 dark:text-emerald-300 border border-emerald-500/30">
                  ${waIconSvg}
                </a>
                <button type="button" onclick="closeActiveMapPopup(); navigateToClientInApp('${escapeHTML(client.id)}')" data-tip="Ir directo aquí"
                  class="route-icon-btn bg-sky-500/15 text-sky-600 dark:text-sky-300 border border-sky-500/30">
                  <i data-lucide="navigation" class="w-3.5 h-3.5"></i>
                </button>
                ${loan?.id ? `<button type="button" onclick="closeActiveMapPopup(); openClientCollectFlow('${escapeHTML(client.id)}')"
                  class="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold py-1.5 px-3 rounded-full shadow-sm">
                  Cobrar
                </button>` : ''}
              </div>
            </div>
          `;
          activeMapPopup = new maplibregl.Popup({ offset: 14, closeButton: false, className: 'lg-map-popup' })
            .setLngLat([coords.lng, coords.lat])
            .setHTML(popupHtml)
            .addTo(mapInstance);
          refreshIcons();
        });

        const marker = new maplibregl.Marker({ element: el, anchor: 'left' })
          .setLngLat([coords.lng, coords.lat])
          .addTo(mapInstance);
        maplibreMarkers.push(marker);
      });

      // Also render any remaining assigned clients with valid GPS (e.g. paid today or Sunday) so the map never looks empty
      const orderedIds = new Set(ordered.map(x => x.client?.id).filter(Boolean));
      const extraClientLatLngs = [];
      (appData.clients || []).forEach(c => {
        if (!c || orderedIds.has(c.id)) return;
        const sc = getSafeCoords(c);
        if (!sc.valid) return;
        const dot = document.createElement('div');
        dot.style.cssText = 'width:15px;height:15px;border-radius:9999px;background:#64748b;border:2px solid #ffffff;box-shadow:0 2px 6px rgba(0,0,0,0.35);cursor:pointer;';
        dot.title = c.name || 'Cliente';
        dot.addEventListener('click', (ev) => {
          ev.stopPropagation();
          closeActiveMapPopup();
          const fullName = getClientNameParts(c).fullName;
          const wrapHtml = `
            <div class="min-w-[185px] space-y-2 text-xs">
              <p class="font-extrabold leading-tight truncate">${escapeHTML(fullName)}</p>
              <p class="text-[10.5px] opacity-75 truncate">${escapeHTML(c.address || 'Sin dirección')}</p>
              <button type="button" onclick="closeActiveMapPopup(); openClientDetail('${escapeHTML(c.id)}')"
                class="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-1.5 px-3 rounded-full text-[11px]">Ver ficha</button>
            </div>`;
          activeMapPopup = new maplibregl.Popup({ offset: 12, closeButton: false, className: 'lg-map-popup' })
            .setLngLat([sc.lng, sc.lat])
            .setHTML(wrapHtml)
            .addTo(mapInstance);
        });
        const m = new maplibregl.Marker({ element: dot }).setLngLat([sc.lng, sc.lat]).addTo(mapInstance);
        maplibreMarkers.push(m);
        extraClientLatLngs.push([sc.lng, sc.lat]);
      });

      if (ordered.length === 0 && extraClientLatLngs.length > 0 && !isRouteActive) {
        const b = new maplibregl.LngLatBounds();
        extraClientLatLngs.forEach(ll => b.extend(ll));
        if (lastUserCoords) b.extend([lastUserCoords[1], lastUserCoords[0]]);
        if (extraClientLatLngs.length >= 2 || lastUserCoords) {
          mapInstance.fitBounds(b, { padding: 50, maxZoom: 15, animate: true });
        } else {
          mapInstance.flyTo({ center: extraClientLatLngs[0], zoom: 15, essential: true });
        }
      }

      if (getStoredUser()?.role === 'admin') {
        refreshAdminCollectorPins(null);
      }

      // 3. LLAMADA ASÍNCRONA A OSRM CON PASOS TURN-BY-TURN + TRAZO INMEDIATO DE RESPALDO
      (async () => {
        if (coordForOsrm.length > 1) {
          // Dibujar línea preliminar inmediata si la ruta está activa para que nunca quede vacío
          if (isRouteActive && mapInstance.getSource('route-dash') && (!activeRouteCoords || activeRouteCoords.length < 2)) {
            mapInstance.getSource('route-dash').setData({
              type: 'Feature',
              properties: {},
              geometry: { type: 'LineString', coordinates: latlngs },
            });
          }
          try {
            const osrmRoute = await fetchStreetGeometryOSRM(coordForOsrm);
            if (osrmRoute && osrmRoute.latlngs.length > 1 && mapInstance.getSource('route')) {
              activeRouteCoords = osrmRoute.latlngs;
              activeRouteSteps = osrmRoute.steps || [];
              const geojson = { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: osrmRoute.latlngs.map(c => [c[1], c[0]]) } };
              mapInstance.getSource('route').setData(geojson);
              if (mapInstance.getSource('route-dash')) mapInstance.getSource('route-dash').setData({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [] } });

              if (isRouteActive && currentRouteNextStop) {
                updateNavHudDisplay(osrmRoute.distanceMeters, osrmRoute.durationSec, osrmRoute.nextStep);
              }
            } else if (mapInstance.getSource('route-dash')) {
              activeRouteCoords = coordForOsrm;
              activeRouteSteps = [];
              const geojsonDash = { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: latlngs } };
              mapInstance.getSource('route-dash').setData(geojsonDash);
              if (mapInstance.getSource('route')) mapInstance.getSource('route').setData({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [] } });
              if (isRouteActive && currentRouteNextStop && coordForOsrm.length >= 2) {
                const distM = typeof getDistanceMeters === 'function'
                  ? getDistanceMeters(coordForOsrm[0][0], coordForOsrm[0][1], coordForOsrm[1][0], coordForOsrm[1][1])
                  : 0;
                updateNavHudDisplay(distM, Math.max(60, Math.round(distM / 6.5)), null);
              }
            }

            if (!isRouteActive || isOverviewMode) {
              const bounds = new maplibregl.LngLatBounds();
              latlngs.forEach(ll => bounds.extend(ll));
              mapInstance.fitBounds(bounds, { padding: isMapExpanded ? { top: 130, bottom: 230, left: 45, right: 60 } : 40, animate: true });
            } else if (lastUserCoords && isFollowingUser) {
              const b = compassHeading !== null ? compassHeading : lastValidHeading;
              mapInstance.flyTo({ center: [lastUserCoords[1], lastUserCoords[0]], zoom: 17.5, pitch: 55, bearing: b, essential: true });
            } else if (latlngs.length) {
              mapInstance.flyTo({ center: latlngs[0], zoom: 16, essential: true });
            }
          } catch (e) { console.warn("Error OSRM", e); }
        } else if (latlngs.length === 1) {
          activeRouteCoords = [];
          activeRouteSteps = [];
          if (mapInstance.getSource('route')) mapInstance.getSource('route').setData({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [] } });
          if (mapInstance.getSource('route-dash')) mapInstance.getSource('route-dash').setData({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [] } });
          mapInstance.flyTo({ center: latlngs[0], zoom: isRouteActive ? 16.5 : 15, essential: true });
        } else {
          activeRouteCoords = [];
          activeRouteSteps = [];
          if (mapInstance.getSource('route')) mapInstance.getSource('route').setData({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [] } });
          if (mapInstance.getSource('route-dash')) mapInstance.getSource('route-dash').setData({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [] } });
        }
      })();
    }

    window.optimizeRouteGPS = function() {
      forcedTargetClientId = null;
      singleClientRouteMode = false;
      const dueClients = appData.clients.filter(c => {
        if (skippedRouteClientIdsToday.has(c.id)) return false;
        return appData.loans.some(x => x.clientId === c.id && x.status === 'activo' && getLoanMetrics(x).isDueToday);
      });
      if (!dueClients.length) {
        showToast('No hay cobros pendientes para ordenar.', 'info');
        return;
      }

      const runGreedySort = (startLat, startLng) => {
        let curLat = startLat, curLng = startLng;
        const remaining = [...dueClients];
        const sortedIds = [];
        while (remaining.length) {
          remaining.sort((a, b) => {
            const ca = getSafeCoords(a);
            const cb = getSafeCoords(b);
            return haversineKm(curLat, curLng, ca.lat, ca.lng) - haversineKm(curLat, curLng, cb.lat, cb.lng);
          });
          const next = remaining.shift();
          sortedIds.push(next.id);
          const cn = getSafeCoords(next);
          curLat = cn.lat;
          curLng = cn.lng;
        }
        optimizedOrderIds = sortedIds;
        renderMapPinsAndRoute();
        showToast('Ruta ordenada por cercanía GPS.');
      };

      if (lastUserCoords) {
        runGreedySort(lastUserCoords[0], lastUserCoords[1]);
      } else if (navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(
          pos => {
            lastUserCoords = [pos.coords.latitude, pos.coords.longitude];
            runGreedySort(lastUserCoords[0], lastUserCoords[1]);
          },
          () => runGreedySort(DEFAULT_LAT, DEFAULT_LNG),
          { timeout: 5000 }
        );
      } else {
        runGreedySort(DEFAULT_LAT, DEFAULT_LNG);
      }
    };

    /* ==================== MODO REORDENAR PARADAS + AVANCE AUTOMÁTICO ==================== */
    let isReorderingRoute = false;

    window.toggleRouteReorderMode = function() {
      isReorderingRoute = !isReorderingRoute;
      const lbl = document.getElementById('routeReorderToggleLabel');
      const btn = document.getElementById('routeReorderToggleBtn');
      if (lbl) lbl.textContent = isReorderingRoute ? 'Listo' : 'Ordenar';
      if (btn) {
        btn.classList.toggle('bg-emerald-600', isReorderingRoute);
        btn.classList.toggle('text-white', isReorderingRoute);
        btn.classList.toggle('bg-slate-200/80', !isReorderingRoute);
        btn.classList.toggle('dark:bg-white/15', !isReorderingRoute);
        btn.classList.toggle('text-slate-700', !isReorderingRoute);
        btn.classList.toggle('dark:text-slate-200', !isReorderingRoute);
      }
      renderMapPinsAndRoute();
    };

    window.advanceToNextRouteStopFromTicket = function() {
      closeModal('modalTicket');
      const nextStops = getOrderedDueRouteStops();
      if (!nextStops.length) {
        stopInternalRoute();
        return;
      }
      const nextClient = nextStops[0].client;
      isFollowingUser = true;
      isOverviewMode = false;
      lastSpokenKey = '';
      if (currentActiveTab !== 'mapa') switchTab('mapa', true);
      if (!isMapExpanded) toggleMapExpanded();
      renderMapPinsAndRoute();
      updateRecenterPillVisibility();
      const shortN = getClientNameParts(nextClient).shortName;
      showToast(`Siguiente parada: ${shortN}`);
      speakNavText(`Siguiente parada, ${shortN}`, 'next_' + nextClient.id);
    };

    /* ==================== COMPROBANTE VISUAL EN CANVAS (PNG) ==================== */
    let lastTicketDataUrl = '';
    let lastTicketPayload = null;
    let lastCreditHistoryDataUrl = '';
    let lastCreditHistoryPayload = null;

    function buildPaymentDescriptionText(info) {
      const humanDate = formatShortDateEs(info.date);
      const lines = [
        '🧾 *COMPROBANTE DE PAGO — PRESTAFÁCIL*',
        `Cliente: *${info.clientName || 'Cliente'}*`,
        `Fecha: *${humanDate}*${info.time ? ' • ' + info.time : ''}`,
        `Abono recibido: *${money(info.amount)}* (${info.method || 'Efectivo'})`,
        `Avance: *${info.paidQuotas} / 24 cuotas*`,
        `Saldo pendiente: *${money(info.remaining)}*`
      ];
      if (info.note) lines.push(`Nota: ${info.note}`);
      lines.push('¡Gracias por su puntualidad!');
      return lines.join('\n');
    }

    function generateVisualReceiptDataUrl(info) {
      const canvas = document.createElement('canvas');
      canvas.width = 720;
      canvas.height = 830;
      const ctx = canvas.getContext('2d');

      const bgGrad = ctx.createLinearGradient(0, 0, 720, 830);
      bgGrad.addColorStop(0, '#0f172a');
      bgGrad.addColorStop(0.55, '#064e3b');
      bgGrad.addColorStop(1, '#022c22');
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, 720, 830);

      const glow = ctx.createRadialGradient(580, 90, 10, 580, 90, 260);
      glow.addColorStop(0, 'rgba(163, 230, 53, 0.25)');
      glow.addColorStop(1, 'rgba(163, 230, 53, 0)');
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, 720, 400);

      const rx = 44, ry = 136, rw = 632, rh = 630, rr = 34;
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.roundRect(rx, ry, rw, rh, rr);
      ctx.fill();

      ctx.fillStyle = '#ffffff';
      ctx.font = '800 36px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
      ctx.fillText('Presta', 52, 82);
      const wPresta = ctx.measureText('Presta').width;
      ctx.fillStyle = '#a3e635';
      ctx.fillText('fácil', 52 + wPresta, 82);

      ctx.fillStyle = 'rgba(255,255,255,0.78)';
      ctx.font = '600 18px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
      ctx.fillText('COMPROBANTE OFICIAL DE PAGO', 52, 110);

      ctx.fillStyle = 'rgba(16, 185, 129, 0.25)';
      ctx.beginPath();
      ctx.roundRect(540, 50, 132, 42, 21);
      ctx.fill();
      ctx.fillStyle = '#6ee7b7';
      ctx.font = '800 18px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
      ctx.fillText('✓ PAGADO', 558, 77);

      ctx.fillStyle = '#64748b';
      ctx.font = '700 18px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('ABONO RECIBIDO', 360, 198);

      ctx.fillStyle = '#059669';
      ctx.font = '900 64px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
      ctx.fillText(money(info.amount), 360, 272);

      ctx.fillStyle = '#ecfdf5';
      ctx.beginPath();
      ctx.roundRect(245, 294, 230, 38, 19);
      ctx.fill();
      ctx.fillStyle = '#047857';
      ctx.font = '800 18px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
      ctx.fillText(`Medio: ${info.method}`, 360, 319);

      ctx.strokeStyle = '#e2e8f0';
      ctx.lineWidth = 2;
      ctx.setLineDash([8, 8]);
      ctx.beginPath();
      ctx.moveTo(80, 362);
      ctx.lineTo(640, 362);
      ctx.stroke();
      ctx.setLineDash([]);

      const humanDate = formatShortDateEs(info.date);
      const dateDisplay = info.time ? `${humanDate} • ${info.time}` : humanDate;

      const rows = [
        ['Cliente', info.clientName || 'Cliente'],
        ['DNI', info.dni || '—'],
        ['Fecha', dateDisplay],
        ['Avance de Cuotas', typeof info.paidQuotas === 'number' ? `${info.paidQuotas} / 24 cuotas` : String(info.paidQuotas)],
        ['Saldo Pendiente', money(info.remaining)]
      ];
      if (info.note) rows.push(['Nota', info.note]);

      let y = 416;
      rows.forEach(([k, v], i) => {
        ctx.textAlign = 'left';
        ctx.fillStyle = '#64748b';
        ctx.font = '600 19px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
        ctx.fillText(k, 84, y);

        ctx.textAlign = 'right';
        ctx.fillStyle = k === 'Saldo Pendiente' ? '#e11d48' : '#0f172a';
        ctx.font = k === 'Saldo Pendiente' || k === 'Cliente'
          ? '800 20px -apple-system, BlinkMacSystemFont, Inter, sans-serif'
          : '700 19px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
        const valStr = String(v).length > 30 ? String(v).slice(0, 29) + '…' : String(v);
        ctx.fillText(valStr, 636, y);

        if (i < rows.length - 1) {
          ctx.strokeStyle = '#f1f5f9';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(84, y + 18);
          ctx.lineTo(636, y + 18);
          ctx.stroke();
        }
        y += 52;
      });

      ctx.textAlign = 'center';
      ctx.fillStyle = '#94a3b8';
      ctx.font = '600 17px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
      ctx.fillText('¡Gracias por tu puntualidad! • Prestafácil', 360, 740);

      return canvas.toDataURL('image/png');
    }

    async function shareCanvasFileWithWhatsAppFallback(dataUrl, filename, captionText, phone) {
      const blob = dataUrlToBlob(dataUrl);
      const file = new File([blob], filename, { type: 'image/png' });

      // Copiar descripción al portapapeles como respaldo por si iOS WhatsApp solo pega la imagen
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(captionText);
        }
      } catch (e) {}

      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({
            files: [file],
            title: 'Prestafácil',
            text: captionText
          });
          showToast('Comprobante enviado (descripción lista).');
          return;
        } catch (err) {
          if (err && err.name === 'AbortError') return;
        }
      }

      // Fallback directo al WhatsApp del cliente con la descripción completa
      const waTarget = phone ? `https://wa.me/${cleanWaPhone(phone)}?text=${encodeURIComponent(captionText)}` : `https://wa.me/?text=${encodeURIComponent(captionText)}`;
      window.open(waTarget, '_blank');
    }

    window.shareTicketUnifiedWhatsApp = async function(btnEl = null) {
      if (!lastTicketDataUrl) return;
      if (btnEl) setButtonLoading(btnEl, true, 'Preparando...');
      try {
        const caption = lastTicketPayload
          ? buildPaymentDescriptionText(lastTicketPayload)
          : (document.getElementById('ticketPreviewBox')?.textContent || 'Comprobante de pago Prestafácil');
        const phone = lastTicketPayload?.clientPhone || '';
        await shareCanvasFileWithWhatsAppFallback(
          lastTicketDataUrl,
          `comprobante_prestafacil_${getLocalTodayStr()}.png`,
          caption,
          phone
        );
      } finally {
        if (btnEl) setButtonLoading(btnEl, false);
      }
    };

    window.openPaymentReceiptModal = function(paymentId) {
      const pay = appData.payments.find(p => p.id === paymentId);
      if (!pay) return;
      const loan = appData.loans.find(l => l.id === pay.loanId);
      const client = appData.clients.find(c => c.id === pay.clientId);
      const m = loan ? getLoanMetrics(loan) : { paidQuotasFull: 0, remaining: 0 };

      lastTicketPayload = {
        clientPhone: client?.phone || '',
        clientName: getClientNameParts(client).fullName,
        date: pay.date,
        time: pay.time || '',
        amount: pay.amount,
        method: pay.method,
        paidQuotas: m.paidQuotasFull,
        remaining: m.remaining,
        note: pay.note || ''
      };

      const caption = buildPaymentDescriptionText(lastTicketPayload);
      document.getElementById('ticketPreviewBox').textContent = caption;

      lastTicketDataUrl = generateVisualReceiptDataUrl({
        clientName: lastTicketPayload.clientName,
        dni: client?.dni || '',
        date: pay.date,
        time: pay.time || '',
        amount: pay.amount,
        method: pay.method,
        paidQuotas: m.paidQuotasFull,
        remaining: m.remaining,
        note: pay.note || ''
      });

      const imgPreview = document.getElementById('ticketVisualImg');
      if (imgPreview) imgPreview.src = lastTicketDataUrl;
      const nextBanner = document.getElementById('ticketNextStopBanner');
      if (nextBanner) nextBanner.classList.add('hidden');

      openModalAtOrigin('modalTicket');
      refreshIcons();
    };

    /* ==================== COMPROBANTE VISUAL DE HISTORIAL CREDITICIO (24 DÍAS) ==================== */
    function generateCreditHistoryDataUrl(client, loan, m) {
      const canvas = document.createElement('canvas');
      canvas.width = 760;
      canvas.height = 980;
      const ctx = canvas.getContext('2d');

      const bgGrad = ctx.createLinearGradient(0, 0, 760, 980);
      bgGrad.addColorStop(0, '#0f172a');
      bgGrad.addColorStop(0.55, '#1e1b4b');
      bgGrad.addColorStop(1, '#022c22');
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, 760, 980);

      // Tarjeta blanca principal
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.roundRect(40, 128, 680, 804, 34);
      ctx.fill();

      // Encabezado
      ctx.textAlign = 'left';
      ctx.fillStyle = '#ffffff';
      ctx.font = '800 34px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
      ctx.fillText('Presta', 48, 76);
      const wP = ctx.measureText('Presta').width;
      ctx.fillStyle = '#a3e635';
      ctx.fillText('fácil', 48 + wP, 76);

      ctx.fillStyle = 'rgba(255,255,255,0.80)';
      ctx.font = '600 17px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
      ctx.fillText(
        m.frequency === 'daily'
          ? 'REPORTE DE HISTORIAL CREDITICIO • 24 DÍAS'
          : `REPORTE DE HISTORIAL CREDITICIO • ${m.freqMeta.label.toUpperCase()} (${m.totalCuotas})`,
        48,
        104
      );

      // Badge Puntualidad
      const badgeBg = m.overdueQuotas > 0 ? 'rgba(244, 63, 94, 0.28)' : 'rgba(16, 185, 129, 0.28)';
      const badgeTxt = m.overdueQuotas > 0 ? '#fda4af' : '#6ee7b7';
      ctx.fillStyle = badgeBg;
      ctx.beginPath();
      ctx.roundRect(530, 46, 182, 42, 21);
      ctx.fill();
      ctx.fillStyle = badgeTxt;
      ctx.font = '800 17px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(`Puntualidad: ${m.punctualityPct}%`, 621, 73);

      // Datos del cliente y resumen
      ctx.textAlign = 'left';
      ctx.fillStyle = '#0f172a';
      ctx.font = '800 26px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
      const cFull = getClientNameParts(client).fullName;
      ctx.fillText(cFull.length > 32 ? cFull.slice(0, 31) + '…' : cFull, 74, 182);

      ctx.fillStyle = '#64748b';
      ctx.font = '600 17px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
      ctx.fillText(`DNI: ${client?.dni || '—'} • Inicio: ${formatShortDateEs(loan.startDate)}`, 74, 210);

      // Bloque métricas 3 columnas
      ctx.fillStyle = '#f8fafc';
      ctx.beginPath();
      ctx.roundRect(74, 232, 612, 86, 20);
      ctx.fill();

      const cols3 = [
        ['Avance', `${m.paidQuotasFull} / ${m.totalCuotas} ${m.totalCuotas === 1 ? 'cuota' : 'cuotas'}`, '#059669'],
        [m.freqMeta.quotaLabel, money(loan.dailyQuota), '#0f172a'],
        ['Saldo Restante', money(m.remaining), m.remaining > 0 ? '#e11d48' : '#059669']
      ];
      cols3.forEach(([lbl, val, col], idx) => {
        const cx = 74 + 102 + idx * 204;
        ctx.textAlign = 'center';
        ctx.fillStyle = '#64748b';
        ctx.font = '600 15px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
        ctx.fillText(lbl, cx, 262);
        ctx.fillStyle = col;
        ctx.font = '900 22px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
        ctx.fillText(val, cx, 296);
      });

      // Título Calendario
      ctx.textAlign = 'left';
      ctx.fillStyle = '#334155';
      ctx.font = '800 18px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
      ctx.fillText(
        m.frequency === 'daily'
          ? 'Calendario de 24 Cuotas (Lun–Sáb):'
          : `Cronograma ${m.freqMeta.label} (${m.totalCuotas} ${m.totalCuotas === 1 ? 'cuota' : 'cuotas'}):`,
        74,
        356
      );

      // Cuadrícula dinámica según cantidad de cuotas
      const gridCols = m.totalCuotas <= 1 ? 1 : m.totalCuotas <= 2 ? 2 : m.totalCuotas <= 4 ? 4 : 6;
      const startX = 74, startY = 376, gap = 12;
      const cellW = Math.floor((612 - gap * (gridCols - 1)) / gridCols);
      const cellH = m.totalCuotas <= 4 ? 96 : 74;
      for (let i = 0; i < m.totalCuotas; i++) {
        const slot = m.quotaSlots[i] || { quotaNum: i + 1, dueDate: m.schedule[i], status: 'future' };
        const col = i % gridCols;
        const row = Math.floor(i / gridCols);
        const x = startX + col * (cellW + gap);
        const y = startY + row * (cellH + gap);

        let bg = '#e2e8f0';
        let fg = '#475569';
        let sub = 'Pend.';
        if (slot.status === 'on_time') { bg = '#10b981'; fg = '#ffffff'; sub = 'A tiempo'; }
        else if (slot.status === 'paid_late') { bg = '#f59e0b'; fg = '#ffffff'; sub = 'Atraso'; }
        else if (slot.status === 'partial') { bg = '#fbbf24'; fg = '#0f172a'; sub = 'Parcial'; }
        else if (slot.status === 'overdue') { bg = '#f43f5e'; fg = '#ffffff'; sub = 'Mora'; }
        else if (slot.status === 'due_today') { bg = '#0ea5e9'; fg = '#ffffff'; sub = 'Hoy'; }

        ctx.fillStyle = bg;
        ctx.beginPath();
        ctx.roundRect(x, y, cellW, cellH, 16);
        ctx.fill();

        ctx.textAlign = 'center';
        ctx.fillStyle = fg;
        ctx.font = '900 22px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
        ctx.fillText(String(slot.quotaNum), x + cellW / 2, y + 34);

        const shortD = (slot.dueDate || '').slice(5).replace('-', '/');
        ctx.font = '700 12px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
        ctx.fillText(`${shortD} • ${sub}`, x + cellW / 2, y + 58);
      }

      // Leyenda explicativa de colores
      const legY = 738;
      ctx.fillStyle = '#f1f5f9';
      ctx.beginPath();
      ctx.roundRect(74, legY, 612, 92, 18);
      ctx.fill();

      const legendItems = [
        ['#10b981', `Pagado a tiempo (${m.onTimeCount})`],
        ['#f59e0b', `Pagado con atraso (${m.latePaidCount})`],
        ['#f43f5e', `En mora actual (${m.overdueQuotas})`],
        ['#94a3b8', 'Cuota pendiente futura']
      ];
      legendItems.forEach(([dotCol, label], idx) => {
        const lx = 98 + (idx % 2) * 300;
        const ly = legY + 32 + Math.floor(idx / 2) * 36;
        ctx.fillStyle = dotCol;
        ctx.beginPath();
        ctx.arc(lx, ly - 5, 8, 0, Math.PI * 2);
        ctx.fill();

        ctx.textAlign = 'left';
        ctx.fillStyle = '#334155';
        ctx.font = '700 16px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
        ctx.fillText(label, lx + 16, ly);
      });

      // Descripción de estado al pie
      ctx.textAlign = 'center';
      ctx.fillStyle = '#475569';
      ctx.font = '700 16px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
      const summaryDesc = m.remaining <= 0.01
        ? '✅ CRÉDITO CANCELADO AL 100% — ¡Gracias por su confianza!'
        : m.overdueQuotas > 0
          ? `⚠️ Registra ${m.overdueQuotas} cuota(s) atrasada(s) por ${money(m.overdueQuotas * loan.dailyQuota)}.`
          : `✨ Crédito al día • Puntualidad histórica: ${m.punctualityPct}%.`;
      ctx.fillText(summaryDesc, 380, 872);

      ctx.fillStyle = '#94a3b8';
      ctx.font = '600 14px -apple-system, BlinkMacSystemFont, Inter, sans-serif';
      ctx.fillText(`Emitido el ${formatShortDateEs(getLocalTodayStr())} • Prestafácil`, 380, 904);

      return canvas.toDataURL('image/png');
    }

    window.openCreditHistoryReceiptModal = function(loanId) {
      const loan = appData.loans.find(l => l.id === loanId);
      if (!loan) return;
      const client = appData.clients.find(c => c.id === loan.clientId);
      const m = getLoanMetrics(loan);
      const cName = getClientNameParts(client).fullName;

      lastCreditHistoryDataUrl = generateCreditHistoryDataUrl(client, loan, m);
      const descLines = [
        `📊 *HISTORIAL CREDITICIO (24 DÍAS) — PRESTAFÁCIL*`,
        `Cliente: *${cName}*`,
        `Avance: *${m.paidQuotasFull} / 24 cuotas* • Puntualidad: *${m.punctualityPct}%*`,
        `• 🟢 Pagadas a tiempo: *${m.onTimeCount}*`,
        `• 🟠 Pagadas con atraso: *${m.latePaidCount}*`,
        `• 🔴 En mora actual: *${m.overdueQuotas}*`,
        `Saldo pendiente: *${money(m.remaining)}*`
      ];
      lastCreditHistoryPayload = {
        clientPhone: client?.phone || '',
        caption: descLines.join('\n')
      };

      const imgEl = document.getElementById('creditHistoryVisualImg');
      if (imgEl) imgEl.src = lastCreditHistoryDataUrl;
      openModalAtOrigin('modalCreditHistoryCard');
      refreshIcons();
    };

    window.shareCreditHistoryWhatsApp = async function(btnEl = null) {
      if (!lastCreditHistoryDataUrl || !lastCreditHistoryPayload) return;
      if (btnEl) setButtonLoading(btnEl, true, 'Preparando...');
      try {
        await shareCanvasFileWithWhatsAppFallback(
          lastCreditHistoryDataUrl,
          `historial_24d_prestafacil_${getLocalTodayStr()}.png`,
          lastCreditHistoryPayload.caption,
          lastCreditHistoryPayload.clientPhone
        );
      } finally {
        if (btnEl) setButtonLoading(btnEl, false);
      }
    };

    /* ==================== HISTORIAL INDEFINIDO PAGINADO EN FICHA DEL CLIENTE ==================== */
    let clientHistoryVisibleLimit = 25;

    window.renderClientDetailHistoryList = function(clientId, loadMore = false) {
      if (!loadMore) clientHistoryVisibleLimit = 25;
      else clientHistoryVisibleLimit += 25;

      const histEl = document.getElementById('detPaymentsHistory');
      if (!histEl) return;

      const pays = appData.payments.filter(p => p.clientId === clientId);
      const vis = appData.visits.filter(v => v.clientId === clientId);

      const merged = [
        ...pays.map(p => ({ kind: 'pay', date: p.date || '', ts: p.createdAt || 0, item: p })),
        ...vis.map(v => ({ kind: 'visit', date: v.date || '', ts: v.createdAt || 0, item: v }))
      ].sort((a, b) => b.date.localeCompare(a.date) || (b.ts - a.ts));

      if (!merged.length) {
        histEl.innerHTML = '<p class="text-xs text-slate-400 text-center py-4">Sin pagos ni notas registradas aún.</p>';
        return;
      }

      const slice = merged.slice(0, clientHistoryVisibleLimit);
      let rowsHtml = slice.map(entry => {
        if (entry.kind === 'pay') {
          const p = entry.item;
          return `
            <div class="text-xs bg-emerald-50/70 dark:bg-emerald-950/40 p-2.5 rounded-xl flex items-center justify-between gap-2">
              <div class="min-w-0 flex-1">
                <p class="dark:text-slate-200 truncate"><b>${escapeHTML(formatShortDateEs(p.date))}</b> (${escapeHTML(p.method)})</p>
                ${p.note ? `<p class="text-[10px] text-slate-500 dark:text-slate-400 truncate">${escapeHTML(p.note)}</p>` : ''}
              </div>
              <div class="flex items-center gap-1.5 shrink-0">
                <b class="text-emerald-700 dark:text-emerald-400">${money(p.amount)}</b>
                <button type="button" onclick="openPaymentReceiptModal('${escapeHTML(p.id)}')" title="Ver comprobante" class="text-[10px] font-bold text-indigo-600 dark:text-indigo-300 bg-indigo-500/15 px-2 py-0.5 rounded-full">Recibo</button>
                <button type="button" onclick="annulPayment('${escapeHTML(p.id)}')" title="Anular pago" class="text-[10px] font-bold text-rose-600 dark:text-rose-400 bg-rose-100 dark:bg-rose-950 px-2 py-0.5 rounded-full">Anular</button>
              </div>
            </div>`;
        } else {
          const v = entry.item;
          return `<div class="text-xs bg-amber-50 dark:bg-amber-950/40 p-2.5 rounded-xl text-amber-800 dark:text-amber-300"><b>${escapeHTML(formatShortDateEs(v.date))}</b> • Nota: ${escapeHTML(v.note)}</div>`;
        }
      }).join('');

      if (merged.length > clientHistoryVisibleLimit) {
        const remainingItems = merged.length - clientHistoryVisibleLimit;
        rowsHtml += `
          <button type="button" onclick="renderClientDetailHistoryList('${escapeHTML(clientId)}', true)"
            class="w-full btn-glass-neutral py-2 text-[11px] font-bold mt-2">
            Mostrar más anteriores (${remainingItems} restantes)
          </button>`;
      }

      histEl.innerHTML = rowsHtml;
    };

    /* ==================== RECORDATORIO MASIVO WHATSAPP (EN MORA) ==================== */
    let bulkMoraQueue = [];
    let bulkMoraIndex = 0;

    window.openBulkMoraModal = function() {
      const validIds = new Set((appData.clients || []).map(c => c.id));
      const overdueLoans = (appData.loans || []).filter(l =>
        l.status === 'activo' && validIds.has(l.clientId) && getLoanMetrics(l).overdueQuotas > 0
      );
      if (!overdueLoans.length) {
        showToast('No hay clientes en mora para notificar.', 'info');
        return;
      }
      bulkMoraQueue = overdueLoans.map(l => {
        const c = appData.clients.find(x => x.id === l.clientId);
        const m = getLoanMetrics(l);
        return { loan: l, client: c, metrics: m };
      });
      bulkMoraIndex = 0;
      renderBulkMoraStep();
      openModalAtOrigin('modalBulkMoraWa');
      refreshIcons();
    };

    function renderBulkMoraStep() {
      if (bulkMoraIndex >= bulkMoraQueue.length) {
        closeModal('modalBulkMoraWa');
        showToast('✅ Recordatorios de mora completados.');
        return;
      }
      const item = bulkMoraQueue[bulkMoraIndex];
      const fullName = getClientNameParts(item.client).fullName;
      const overdueAmt = item.metrics.overdueQuotas * item.loan.dailyQuota;
      const pct = Math.round(((bulkMoraIndex + 1) / bulkMoraQueue.length) * 100);

      document.getElementById('bulkMoraProgressLabel').textContent = `Cliente ${bulkMoraIndex + 1} de ${bulkMoraQueue.length}`;
      document.getElementById('bulkMoraProgressBar').style.width = `${pct}%`;
      document.getElementById('bulkMoraClientName').textContent = fullName;
      document.getElementById('bulkMoraMeta').textContent = `${item.metrics.overdueQuotas} cuota(s) atrasada(s) • Atraso: ${money(overdueAmt)} • Saldo: ${money(item.metrics.remaining)}`;
      document.getElementById('bulkMoraMessageInput').value = buildWaMessage('overdue', {
        nombre: fullName,
        cuotas_mora: item.metrics.overdueQuotas,
        atraso: money(overdueAmt),
        saldo: money(item.metrics.remaining),
        cuota: money(item.loan.dailyQuota)
      });
    }

    window.sendCurrentBulkMoraWa = function() {
      const item = bulkMoraQueue[bulkMoraIndex];
      if (!item) return;
      const msg = document.getElementById('bulkMoraMessageInput').value.trim();
      window.open(`https://wa.me/${cleanWaPhone(item.client?.phone)}?text=${encodeURIComponent(msg)}`, '_blank');
      bulkMoraIndex++;
      renderBulkMoraStep();
    };

    window.skipBulkMoraItem = function() {
      bulkMoraIndex++;
      renderBulkMoraStep();
    };

    /* ==================== REPORTES Y CIERRE EXPORTABLE (CSV FORMULA-SAFE + PDF) ==================== */
    function downloadCSVFile(filename, rows) {
      const csvContent = '\uFEFF' + rows.map(r => r.map(csvEscape).join(',')).join('\r\n');
      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
    }

    function getPaymentsForPeriod(period) {
      const today = getLocalTodayStr();
      const weekStart = getStartOfWeekStr();
      const monthStart = getStartOfMonthStr();
      const validIds = new Set((appData.clients || []).map(c => c.id));
      const allValidPays = (appData.payments || []).filter(p => validIds.has(p.clientId));
      if (period === 'hoy') return { label: 'Hoy_' + today, title: `Cierre de Hoy (${today})`, list: allValidPays.filter(p => p.date === today) };
      if (period === 'dias') return { label: 'Dias_Anteriores', title: 'Cierres de Días Anteriores', list: allValidPays.filter(p => p.date < today) };
      if (period === 'semana') return { label: 'Semana_' + weekStart, title: `Cierre Semanal (desde ${weekStart})`, list: allValidPays.filter(p => p.date >= weekStart && p.date <= today) };
      return { label: 'Mes_' + monthStart.slice(0, 7), title: `Cierre Mensual (${monthStart.slice(0, 7)})`, list: allValidPays.filter(p => p.date >= monthStart && p.date <= today) };
    }

    window.exportCajaCSV = function(period = 'semana') {
      const { label, list } = getPaymentsForPeriod(period);
      if (!list.length) {
        showToast('No hay cobros registrados en este periodo.', 'info');
        return;
      }
      let ef = 0, ya = 0, pl = 0;
      const rows = [['Fecha', 'Hora', 'Cliente', 'DNI', 'Medio de Pago', 'Monto (S/)', 'Nota']];
      list.forEach(p => {
        const c = appData.clients.find(x => x.id === p.clientId);
        const amt = Number(p.amount || 0);
        if (p.method === 'Efectivo') ef += amt;
        else if (p.method === 'Yape') ya += amt;
        else if (p.method === 'Plin') pl += amt;
        rows.push([p.date, p.time || '', getClientNameParts(c).fullName, c?.dni || '', p.method, amt.toFixed(2), p.note || '']);
      });
      rows.push([]);
      rows.push(['RESUMEN', '', 'Efectivo', ef.toFixed(2), 'Yape', ya.toFixed(2), 'Plin: ' + pl.toFixed(2)]);
      rows.push(['TOTAL GENERAL', '', '', '', '', (ef + ya + pl).toFixed(2), `${list.length} cobros`]);

      downloadCSVFile(`prestafacil_cierre_${label}.csv`, rows);
      showToast('Reporte de cierre descargado (.csv Excel).');
    };

    window.exportPortfolioCSV = function() {
      const validIds = new Set((appData.clients || []).map(c => c.id));
      const activeLoans = (appData.loans || []).filter(l => l.status === 'activo' && validIds.has(l.clientId));
      if (!activeLoans.length) {
        showToast('No hay préstamos activos para exportar.', 'info');
        return;
      }
      const rows = [['Cliente', 'DNI', 'Teléfono', 'Dirección', 'Modalidad', 'Capital (S/)', 'Total (S/)', 'Pagado (S/)', 'Saldo (S/)', 'Cuota', 'Cuotas Pagadas', 'En Mora', 'Inicio', 'Fin']];
      activeLoans.forEach(l => {
        const c = appData.clients.find(x => x.id === l.clientId);
        const m = getLoanMetrics(l);
        rows.push([
          getClientNameParts(c).fullName,
          c?.dni || '',
          c?.phone || '',
          c?.address || '',
          m.freqMeta.label,
          Number(l.principal || 0).toFixed(2),
          Number(l.total || 0).toFixed(2),
          Number(l.paidAmount || 0).toFixed(2),
          m.remaining.toFixed(2),
          Number(l.dailyQuota || 0).toFixed(2),
          `${m.paidQuotasFull}/${m.totalCuotas}`,
          m.overdueQuotas,
          l.startDate,
          m.endDate
        ]);
      });
      downloadCSVFile(`prestafacil_cartera_${getLocalTodayStr()}.csv`, rows);
      showToast('Cartera activa descargada (.csv Excel).');
    };

    window.exportPrintableReportPDF = function(period = 'mes') {
      const { title, list } = getPaymentsForPeriod(period);
      const validIds = new Set((appData.clients || []).map(c => c.id));
      const activeLoans = (appData.loans || []).filter(l => l.status === 'activo' && validIds.has(l.clientId));

      let ef = 0, ya = 0, pl = 0;
      list.forEach(p => {
        const amt = Number(p.amount || 0);
        if (p.method === 'Efectivo') ef += amt;
        else if (p.method === 'Yape') ya += amt;
        else if (p.method === 'Plin') pl += amt;
      });
      const totalCobrado = ef + ya + pl;
      const saldoCalle = activeLoans.reduce((s, l) => s + getLoanMetrics(l).remaining, 0);
      const enMora = activeLoans.filter(l => getLoanMetrics(l).overdueQuotas > 0).length;

      const payRowsHtml = list.map(p => {
        const c = appData.clients.find(x => x.id === p.clientId);
        return `<tr><td>${escapeHTML(p.date)} ${escapeHTML(p.time || '')}</td><td>${escapeHTML(getClientNameParts(c).fullName)}</td><td>${escapeHTML(p.method)}</td><td style="text-align:right;font-weight:700">${money(p.amount)}</td><td>${escapeHTML(p.note || '')}</td></tr>`;
      }).join('') || '<tr><td colspan="5" style="text-align:center;color:#64748b">Sin cobros en este periodo</td></tr>';

      const win = window.open('', '_blank');
      if (!win) {
        showToast('Permite ventanas emergentes para generar el PDF.', 'error');
        return;
      }
      win.opener = null;
      win.document.write(`<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><title>Reporte Prestafácil</title>
        <style>
          body{font-family:-apple-system,BlinkMacSystemFont,Inter,sans-serif;color:#0f172a;padding:24px;max-width:820px;margin:0 auto}
          h1{margin:0;font-size:22px} .sub{color:#64748b;font-size:12px;margin-top:4px}
          .grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin:18px 0}
          .box{border:1px solid #e2e8f0;border-radius:12px;padding:12px;background:#f8fafc}
          .box small{display:block;color:#64748b;font-size:11px;font-weight:600}
          .box b{font-size:16px;color:#0f172a}
          table{width:100%;border-collapse:collapse;font-size:12px;margin-top:14px}
          th,td{border-bottom:1px solid #e2e8f0;padding:8px 6px;text-align:left}
          th{background:#f1f5f9;font-weight:700}
          @media print{.no-print{display:none}}
        </style></head><body>
        <div style="display:flex;justify-content:space-between;align-items:center">
          <div><h1>Prestafácil — ${escapeHTML(title)}</h1><p class="sub">Generado el ${getLocalTodayStr()} • ${list.length} cobros registrados</p></div>
          <button class="no-print" onclick="window.print()" style="background:#059669;color:#fff;border:none;border-radius:999px;padding:8px 16px;font-weight:700;cursor:pointer">Guardar PDF / Imprimir</button>
        </div>
        <div class="grid">
          <div class="box"><small>Total Cobrado</small><b>${money(totalCobrado)}</b></div>
          <div class="box"><small>Efectivo / Yape / Plin</small><b style="font-size:12px">${money(ef)} / ${money(ya)} / ${money(pl)}</b></div>
          <div class="box"><small>Saldo en Calle (${activeLoans.length})</small><b>${money(saldoCalle)}</b></div>
          <div class="box"><small>Préstamos en Mora</small><b style="color:#e11d48">${enMora}</b></div>
        </div>
        <h3 style="margin:18px 0 6px;font-size:14px">Detalle de Cobros</h3>
        <table><thead><tr><th>Fecha</th><th>Cliente</th><th>Medio</th><th style="text-align:right">Monto</th><th>Nota</th></tr></thead><tbody>${payRowsHtml}</tbody></table>
        <script>setTimeout(()=>window.print(),350);<\/script>
      </body></html>`);
      win.document.close();
    };

    /* ==================== ACTUALIZAR APLICACIÓN (VERIFICACIÓN REAL POR SEMVER + AUTO-ACTUALIZACIÓN) ==================== */
    const APP_VERSION = 'v1.1.2';
    const AUTO_UPDATE_PREF_KEY = 'pf_auto_update_enabled';
    let pendingRemoteVersion = null;
    let lastAutoUpdateCheckTs = 0;

    function isAutoAppUpdateEnabled() {
      const stored = localStorage.getItem(AUTO_UPDATE_PREF_KEY);
      return stored === null ? true : stored === '1';
    }

    window.toggleAutoAppUpdate = function(checked) {
      localStorage.setItem(AUTO_UPDATE_PREF_KEY, checked ? '1' : '0');
      const chk = document.getElementById('toggleAutoAppUpdate');
      if (chk) chk.checked = Boolean(checked);
      showToast(checked ? 'Actualización automática activada.' : 'Actualización automática desactivada.', 'info');
    };

    function syncAutoUpdateToggleUI() {
      const chk = document.getElementById('toggleAutoAppUpdate');
      if (chk) chk.checked = isAutoAppUpdateEnabled();
    }

    async function runSilentAutoUpdateCheck() {
      if (!isAutoAppUpdateEnabled() || !navigator.onLine) return;
      const now = Date.now();
      if (now - lastAutoUpdateCheckTs < 10 * 60 * 1000) return;
      // Never disrupt while user is inspecting Cierre de Caja modal or Empresa Resumen Cierre de Caja cards
      const cajaOpen = !document.getElementById('modalCajaHistory')?.classList.contains('hidden');
      const isAdminResumen = getStoredUser()?.role === 'admin' && !document.getElementById('admPanel-resumen')?.classList.contains('hidden');
      if (cajaOpen || isAdminResumen) return;
      lastAutoUpdateCheckTs = now;
      try {
        const vRes = await fetch(`./version.json?t=${now}`, { cache: 'no-store' });
        if (!vRes.ok) return;
        const vData = await vRes.json().catch(() => null);
        const remoteVer = typeof vData?.version === 'string' ? vData.version.trim() : null;
        if (remoteVer && compareSemverVersions(remoteVer, APP_VERSION) > 0) {
          pendingRemoteVersion = remoteVer;
          await window.applyPendingAppUpdate(null);
        }
      } catch {}
    }

    setTimeout(() => {
      syncAutoUpdateToggleUI();
      runSilentAutoUpdateCheck();
    }, 5500);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') runSilentAutoUpdateCheck();
    });

    function compareSemverVersions(a, b) {
      const pa = String(a || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
      const pb = String(b || '').replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
      const len = Math.max(pa.length, pb.length);
      for (let i = 0; i < len; i++) {
        const va = pa[i] || 0;
        const vb = pb[i] || 0;
        if (va > vb) return 1;
        if (va < vb) return -1;
      }
      return 0;
    }

    function renderAppChangelog() {
      // Historial de actualizaciones eliminado por diseño minimalista
    }

    window.checkAppUpdate = async function(btnEl = null) {
      if (!navigator.onLine) {
        showToast('Sin conexión a internet para buscar actualizaciones.', 'error');
        return;
      }
      if (btnEl) setButtonLoading(btnEl, true, 'Buscando...');
      try {
        let remoteVer = null;

        // 1. Fuente autoritativa: ./version.json sin caché
        try {
          const vRes = await fetch(`./version.json?t=${Date.now()}`, { cache: 'no-store' });
          if (vRes.ok) {
            const vData = await vRes.json().catch(() => null);
            if (vData && typeof vData.version === 'string' && vData.version.trim()) {
              remoteVer = vData.version.trim();
            }
          }
        } catch (e) {}

        // 2. Respaldo: leer CACHE_NAME en ./sw.js con regex real (prestafacil-saas-vX.Y.Z)
        if (!remoteVer) {
          try {
            const res = await fetch(`./sw.js?t=${Date.now()}`, { cache: 'no-store' });
            if (res.ok) {
              const text = await res.text();
              const match = text.match(/prestafacil-saas-(v[\d.]+)/);
              if (match && match[1]) {
                remoteVer = match[1];
              }
            }
          } catch (e) {}
        }

        const foundNew = Boolean(remoteVer && compareSemverVersions(remoteVer, APP_VERSION) > 0);
        const statusTxt = document.getElementById('appUpdateStatusText');
        const applyBtn = document.getElementById('applyAppUpdateBtn');
        const applyLbl = document.getElementById('applyAppUpdateLabel');

        if (foundNew) {
          pendingRemoteVersion = remoteVer;
          if ('serviceWorker' in navigator) {
            const regs = await navigator.serviceWorker.getRegistrations().catch(() => []);
            for (const reg of regs) {
              try { await reg.update(); } catch (e) {}
            }
          }
          if (statusTxt) statusTxt.textContent = `Hay una nueva versión disponible (${remoteVer}). Toca el botón verde para instalarla.`;
          if (applyLbl) applyLbl.textContent = `Actualizar a ${remoteVer} ahora`;
          if (applyBtn) applyBtn.classList.remove('hidden');
          showToast(`Nueva actualización disponible (${remoteVer})`, 'success');
        } else {
          pendingRemoteVersion = null;
          if (statusTxt) statusTxt.textContent = `Tu aplicación está al día (${APP_VERSION}). No hay actualizaciones pendientes.`;
          if (applyBtn) applyBtn.classList.add('hidden');
          showToast(`Ya tienes la última versión (${APP_VERSION})`, 'info');
        }
      } finally {
        if (btnEl) setButtonLoading(btnEl, false);
      }
    };

    window.applyPendingAppUpdate = async function(btnEl = null) {
      if (!pendingRemoteVersion || compareSemverVersions(pendingRemoteVersion, APP_VERSION) <= 0) {
        showToast(`Ya tienes la última versión (${APP_VERSION}).`, 'info');
        document.getElementById('applyAppUpdateBtn')?.classList.add('hidden');
        return;
      }
      if (btnEl) setButtonLoading(btnEl, true, 'Instalando...');
      try {
        if ('caches' in window) {
          const keys = await caches.keys();
          // Preservar mapas offline descargados por el usuario!
          await Promise.all(keys.filter(k => k !== 'prestafacil-map-tiles-v1').map(k => caches.delete(k)));
        }
        if ('serviceWorker' in navigator) {
          const regs = await navigator.serviceWorker.getRegistrations();
          let reloaded = false;
          navigator.serviceWorker.addEventListener('controllerchange', () => {
            if (!reloaded) {
              reloaded = true;
              window.location.reload();
            }
          }, { once: true });
          for (const reg of regs) {
            try {
              await reg.update();
              if (reg.waiting) reg.waiting.postMessage({ type: 'SKIP_WAITING' });
            } catch (e) {}
          }
          showToast(`Actualizando a ${pendingRemoteVersion}...`, 'success');
          setTimeout(() => {
            if (!reloaded) {
              reloaded = true;
              window.location.reload();
            }
          }, 1200);
        } else {
          window.location.reload();
        }
      } catch (e) {
        if (btnEl) setButtonLoading(btnEl, false);
        showToast('Error al aplicar actualización.', 'error');
      }
    };

    /* ==================== EMULADOR DE CRÉDITO (BUSCADOR EN NUEVO Y REFINANCIAR) ==================== */
    let activeEmulateMode = 'nuevo';
    let emuSelectedExistingClientId = null;

    window.setEmulateMode = function(mode) {
      activeEmulateMode = mode;
      const lens = document.getElementById('emuSegLens');
      if (lens) lens.style.transform = mode === 'refinanciar' ? 'translateX(100%)' : 'translateX(0%)';
      ['nuevo', 'refinanciar'].forEach(m => {
        const panel = document.getElementById('emuPanel-' + m);
        const btn = document.getElementById('emuTabBtn-' + m);
        if (panel) panel.classList.toggle('hidden', m !== mode);
        if (btn) btn.classList.toggle('active', m === mode);
      });
      if (mode === 'refinanciar') {
        renderEmulateRefLoanList(true);
      } else {
        updateEmulateNewPreview();
      }
      refreshIcons();
    };

    window.toggleEmulateProspectFields = function() {
      const acc = document.getElementById('emuProspectAcc');
      const chev = document.getElementById('emuProspectChev');
      if (!acc) return;
      const isOpen = acc.classList.toggle('is-open');
      if (chev) chev.style.transform = isOpen ? 'rotate(180deg)' : 'rotate(0deg)';
    };

    window.renderEmulateExistingClientResults = function() {
      const q = (document.getElementById('emuExistingClientSearch')?.value || '').trim().toLowerCase();
      const dd = document.getElementById('emuExistingClientDropdown');
      if (!dd) return;
      if (!q) {
        dd.classList.add('hidden');
        dd.innerHTML = '';
        return;
      }
      const hits = (appData.clients || []).filter(c => {
        const fullName = getClientNameParts(c).fullName.toLowerCase();
        return fullName.includes(q) || (c.dni || '').includes(q);
      }).slice(0, 5);

      if (!hits.length) {
        dd.classList.remove('hidden');
        dd.innerHTML = '<p class="text-[11px] text-slate-400 text-center py-2">Sin coincidencias. Puedes registrarlo abajo.</p>';
        return;
      }
      dd.classList.remove('hidden');
      dd.innerHTML = hits.map(c => `
        <button type="button" onclick="selectEmulateExistingClient('${escapeHTML(c.id)}')"
          class="w-full text-left px-2.5 py-2 rounded-xl hover:bg-emerald-500/12 flex items-center gap-2 transition">
          <img src="${safeImageSrc(c.photos?.photoProfile)}" alt="" class="w-7 h-7 rounded-lg object-cover shrink-0" />
          <div class="min-w-0 flex-1">
            <p class="text-xs font-bold text-slate-800 dark:text-slate-100 truncate">${escapeHTML(getClientNameParts(c).fullName)}</p>
            <p class="text-[10px] text-slate-500 dark:text-slate-400 truncate">DNI: ${escapeHTML(c.dni || '—')} • ${escapeHTML(c.phone || '')}</p>
          </div>
        </button>
      `).join('');
    };

    window.selectEmulateExistingClient = function(clientId) {
      const c = appData.clients.find(x => x.id === clientId);
      if (!c) return;
      emuSelectedExistingClientId = clientId;
      const searchInp = document.getElementById('emuExistingClientSearch');
      const dd = document.getElementById('emuExistingClientDropdown');
      const chip = document.getElementById('emuSelectedExistingChip');
      const chipName = document.getElementById('emuSelectedExistingName');
      const newFields = document.getElementById('emuNewProspectFieldsWrap');
      if (searchInp) searchInp.value = '';
      if (dd) dd.classList.add('hidden');
      if (chip) chip.classList.remove('hidden');
      if (chipName) chipName.textContent = `${getClientNameParts(c).fullName} (${c.phone || 'sin cel.'})`;
      if (newFields) newFields.classList.add('hidden');
      updateEmulateNewPreview();
    };

    window.clearEmulateSelectedExistingClient = function() {
      emuSelectedExistingClientId = null;
      const chip = document.getElementById('emuSelectedExistingChip');
      const newFields = document.getElementById('emuNewProspectFieldsWrap');
      if (chip) chip.classList.add('hidden');
      if (newFields) newFields.classList.remove('hidden');
      updateEmulateNewPreview();
    };

    window.openEmulateLoanModal = function() {
      emuSelectedExistingClientId = null;
      document.getElementById('emuPrincipal').value = '500';
      document.getElementById('emuInterest').value = '20';
      document.getElementById('emuStartDate').value = getLocalTodayStr();
      ['emuExistingClientSearch', 'emuProsFirstName', 'emuProsLastName', 'emuProsPhone', 'emuProsDni', 'emuProsAddress', 'emuRefSearchInput'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.value = '';
      });
      document.getElementById('emuSelectedExistingChip')?.classList.add('hidden');
      document.getElementById('emuExistingClientDropdown')?.classList.add('hidden');
      document.getElementById('emuNewProspectFieldsWrap')?.classList.remove('hidden');
      const acc = document.getElementById('emuProspectAcc');
      const chev = document.getElementById('emuProspectChev');
      if (acc) acc.classList.remove('is-open');
      if (chev) chev.style.transform = 'rotate(0deg)';
      document.getElementById('emuRefExtra').value = '0';
      document.getElementById('emuRefInterest').value = '20';
      document.getElementById('emuRefLoanSelect').value = '';
      document.getElementById('emuRefSelectedPill')?.classList.add('hidden');
      setEmulateMode('nuevo');
      openModalAtOrigin('modalEmulateLoan');
      refreshIcons();
    };

    window.updateEmulateNewPreview = function() {
      const p = parseFloat(document.getElementById('emuPrincipal')?.value) || 0;
      const i = parseFloat(document.getElementById('emuInterest')?.value) || 0;
      const start = document.getElementById('emuStartDate')?.value || getLocalTodayStr();
      const total = Math.round(p * (1 + i / 100) * 100) / 100;
      const daily = Math.round((total / 24) * 100) / 100;
      const sched = generate24Schedule(start);
      document.getElementById('emuNewTotal').textContent = money(total);
      document.getElementById('emuNewDaily').textContent = money(daily);
      document.getElementById('emuNewEndDate').textContent = formatShortDateEs(sched[sched.length - 1]);

      const hasProspect = !emuSelectedExistingClientId && Boolean((document.getElementById('emuProsFirstName')?.value || '').trim());
      const lbl = document.getElementById('emuNewActionLabel');
      if (lbl) lbl.textContent = hasProspect ? 'Crear y Activar' : 'Usar en Préstamo';
    };

    window.sendEmulateNewWhatsApp = function() {
      const p = parseFloat(document.getElementById('emuPrincipal')?.value) || 0;
      const i = parseFloat(document.getElementById('emuInterest')?.value) || 0;
      const start = document.getElementById('emuStartDate')?.value || getLocalTodayStr();
      const total = Math.round(p * (1 + i / 100) * 100) / 100;
      const daily = Math.round((total / 24) * 100) / 100;
      const sched = generate24Schedule(start);

      let fullName = '';
      let phone = '';
      if (emuSelectedExistingClientId) {
        const c = appData.clients.find(x => x.id === emuSelectedExistingClientId);
        if (c) {
          fullName = getClientNameParts(c).fullName;
          phone = c.phone || '';
        }
      } else {
        const fn = (document.getElementById('emuProsFirstName')?.value || '').trim();
        const ln = (document.getElementById('emuProsLastName')?.value || '').trim();
        fullName = [fn, ln].filter(Boolean).join(' ');
        phone = (document.getElementById('emuProsPhone')?.value || '').trim();
      }

      const lines = [
        '📊 *SIMULACIÓN DE CRÉDITO - PRESTAFÁCIL*',
        ...(fullName ? [`Cliente: ${fullName}`] : []),
        `Capital solicitado: *${money(p)}*`,
        `Interés: ${i}%`,
        `Total a pagar (24 cuotas): *${money(total)}*`,
        `Cuota diaria (Lun–Sáb sin dom.): *${money(daily)}*`,
        `Fecha inicio estimada: ${formatShortDateEs(start)}`,
        `Fecha fin estimada: *${formatShortDateEs(sched[23])}*`,
        '¡Avísanos si deseas activarlo hoy mismo!'
      ];
      const text = encodeURIComponent(lines.join('\n'));
      const url = phone ? `https://wa.me/${cleanWaPhone(phone)}?text=${text}` : `https://wa.me/?text=${text}`;
      window.open(url, '_blank');
    };

    window.applyEmulateNewAction = async function(btnEl = null) {
      const p = parseFloat(document.getElementById('emuPrincipal')?.value) || 0;
      const i = parseFloat(document.getElementById('emuInterest')?.value) || 0;
      const start = document.getElementById('emuStartDate')?.value || getLocalTodayStr();
      if (p <= 0) {
        showToast('Ingresa un capital válido.', 'error');
        return;
      }

      const preClientId = emuSelectedExistingClientId;
      const fn = (document.getElementById('emuProsFirstName')?.value || '').trim();
      const ln = (document.getElementById('emuProsLastName')?.value || '').trim();
      const phone = (document.getElementById('emuProsPhone')?.value || '').trim();
      const dni = (document.getElementById('emuProsDni')?.value || '').trim();
      const address = (document.getElementById('emuProsAddress')?.value || '').trim() || 'Sin dirección';

      if (!preClientId && fn) {
        if (btnEl) setButtonLoading(btnEl, true, 'Creando...');
        try {
          const newClientId = 'c_' + Date.now();
          const newClient = {
            id: newClientId,
            dni: dni || '—',
            firstName: fn,
            lastName: ln,
            name: [fn, ln].filter(Boolean).join(' '),
            phone: phone || '',
            address,
            lat: lastUserCoords ? lastUserCoords[0] : DEFAULT_LAT,
            lng: lastUserCoords ? lastUserCoords[1] : DEFAULT_LNG,
            photos: { photoProfile: DEFAULT_SVG_AVATAR },
            hasConfirmationVideo: false,
            createdAt: Date.now()
          };
          appData.clients.unshift(newClient);
          await syncDoc('clients', newClient);

          const total = Math.round(p * (1 + i / 100) * 100) / 100;
          const dailyQuota = Math.round((total / 24) * 100) / 100;
          const newLoan = {
            id: 'l_' + (Date.now() + 1),
            clientId: newClientId,
            principal: p,
            interest: i,
            total,
            dailyQuota,
            startDate: start,
            schedule: generate24Schedule(start),
            paidAmount: 0,
            status: 'activo',
            createdAt: Date.now()
          };
          appData.loans.unshift(newLoan);
          await syncDoc('loans', newLoan);

          closeModal('modalEmulateLoan');
          renderAll();
          showToast(`Cliente ${newClient.name} y préstamo creados.`);
        } finally {
          if (btnEl) setButtonLoading(btnEl, false);
        }
        return;
      }

      closeModal('modalEmulateLoan');
      setTimeout(() => {
        openNewLoanModal();
        const selEl = document.getElementById('loanClientSelect');
        const pEl = document.getElementById('loanPrincipal');
        const iEl = document.getElementById('loanInterest');
        const sEl = document.getElementById('loanStartDate');
        if (selEl && preClientId) selEl.value = preClientId;
        if (pEl) pEl.value = p;
        if (iEl) iEl.value = i;
        if (sEl) sEl.value = start;
        updateLoanPreview();
      }, 240);
    };

    window.clearEmulateRefSearch = function() {
      const inp = document.getElementById('emuRefSearchInput');
      if (inp) inp.value = '';
      renderEmulateRefLoanList(true);
    };

    window.renderEmulateRefLoanList = function(showAllIfEmpty = true) {
      const q = (document.getElementById('emuRefSearchInput')?.value || '').trim().toLowerCase();
      const clr = document.getElementById('emuRefClearSearchBtn');
      const dd = document.getElementById('emuRefLoanDropdown');
      if (clr) clr.classList.toggle('hidden', q.length === 0);
      if (!dd) return;

      const activeLoans = (appData.loans || []).filter(l => {
        if (l.status !== 'activo') return false;
        const c = appData.clients.find(x => x.id === l.clientId);
        if (!c) return false;
        if (!q) return true;
        return getClientNameParts(c).fullName.toLowerCase().includes(q) || (c.dni || '').includes(q);
      });

      if (!activeLoans.length) {
        dd.classList.remove('hidden');
        dd.innerHTML = '<p class="text-[11px] text-slate-400 text-center py-2.5">No se encontraron préstamos activos.</p>';
        updateEmulateRefPreview();
        return;
      }

      // Auto-seleccionar el primero si aún no hay ninguno elegido
      const curSel = document.getElementById('emuRefLoanSelect')?.value;
      if (!curSel && activeLoans.length) {
        selectEmulateRefLoan(activeLoans[0].id, false);
      }

      if (!showAllIfEmpty && !q) {
        dd.classList.add('hidden');
        return;
      }

      const selectedId = document.getElementById('emuRefLoanSelect')?.value;
      dd.classList.remove('hidden');
      dd.innerHTML = activeLoans.slice(0, 8).map(l => {
        const c = appData.clients.find(x => x.id === l.clientId);
        const m = getLoanMetrics(l);
        const isSel = l.id === selectedId;
        return `
          <button type="button" onclick="selectEmulateRefLoan('${escapeHTML(l.id)}', true)"
            class="w-full text-left px-2.5 py-2 rounded-xl flex items-center justify-between gap-2 transition ${isSel ? 'bg-emerald-500/15 border border-emerald-500/30' : 'hover:bg-slate-200/60 dark:hover:bg-white/10'}">
            <div class="min-w-0">
              <p class="text-xs font-bold text-slate-800 dark:text-slate-100 truncate">${escapeHTML(getClientNameParts(c).fullName)}</p>
              <p class="text-[10px] text-slate-500 dark:text-slate-400">Cuota ${m.paidQuotasFull}/24 • ${money(l.dailyQuota)}/d</p>
            </div>
            <span class="text-xs font-black text-rose-600 dark:text-rose-400 shrink-0">${money(m.remaining)}</span>
          </button>
        `;
      }).join('');
    };

    window.selectEmulateRefLoan = function(loanId, hideDropdown = true) {
      const loan = (appData.loans || []).find(l => l.id === loanId);
      if (!loan) return;
      const c = appData.clients.find(x => x.id === loan.clientId);
      const m = getLoanMetrics(loan);
      const hid = document.getElementById('emuRefLoanSelect');
      if (hid) hid.value = loanId;

      const pill = document.getElementById('emuRefSelectedPill');
      const nameEl = document.getElementById('emuRefSelectedName');
      const metaEl = document.getElementById('emuRefSelectedMeta');
      if (pill) pill.classList.remove('hidden');
      if (nameEl) nameEl.textContent = getClientNameParts(c).fullName;
      if (metaEl) metaEl.textContent = `Saldo: ${money(m.remaining)} • Avance: ${m.paidQuotasFull}/24 cuotas`;

      if (hideDropdown) {
        const dd = document.getElementById('emuRefLoanDropdown');
        if (dd) dd.classList.add('hidden');
      }
      updateEmulateRefPreview();
    };

    window.updateEmulateRefPreview = function() {
      const lid = document.getElementById('emuRefLoanSelect')?.value;
      const loan = (appData.loans || []).find(l => l.id === lid);
      const pending = loan ? getLoanMetrics(loan).remaining : 0;
      const extra = parseFloat(document.getElementById('emuRefExtra')?.value) || 0;
      const interest = parseFloat(document.getElementById('emuRefInterest')?.value) || 0;
      const base = Math.round((pending + extra) * 100) / 100;
      const total = Math.round(base * (1 + interest / 100) * 100) / 100;
      const daily = Math.round((total / 24) * 100) / 100;
      const sched = generate24Schedule(getLocalTodayStr());

      document.getElementById('emuRefPending').textContent = money(pending);
      document.getElementById('emuRefBase').textContent = money(base);
      document.getElementById('emuRefTotal').textContent = money(total);
      document.getElementById('emuRefDaily').textContent = money(daily);
      document.getElementById('emuRefEndDate').textContent = formatShortDateEs(sched[23]);
    };

    window.sendEmulateRefWhatsApp = function() {
      const lid = document.getElementById('emuRefLoanSelect')?.value;
      const loan = (appData.loans || []).find(l => l.id === lid);
      if (!loan) {
        showToast('Selecciona un préstamo activo primero.', 'error');
        return;
      }
      const client = appData.clients.find(c => c.id === loan.clientId);
      const pending = getLoanMetrics(loan).remaining;
      const extra = parseFloat(document.getElementById('emuRefExtra')?.value) || 0;
      const interest = parseFloat(document.getElementById('emuRefInterest')?.value) || 0;
      const base = Math.round((pending + extra) * 100) / 100;
      const total = Math.round(base * (1 + interest / 100) * 100) / 100;
      const daily = Math.round((total / 24) * 100) / 100;
      const sched = generate24Schedule(getLocalTodayStr());

      const text = [
        '🔁 *PROPUESTA DE REFINANCIAMIENTO - PRESTAFÁCIL*',
        `Cliente: ${getClientNameParts(client).fullName}`,
        `Saldo actual trasladado: *${money(pending)}*`,
        `Capital extra a recibir: *${money(extra)}*`,
        `Nuevo capital base: *${money(base)}* (${interest}%)`,
        `Nuevo total a pagar (24 cuotas): *${money(total)}*`,
        `Nueva cuota diaria (sin dom.): *${money(daily)}*`,
        `Finalización estimada: *${formatShortDateEs(sched[23])}*`,
        '¡Confírmanos si deseas aplicarlo hoy!'
      ].join('\n');

      window.open(`https://wa.me/${cleanWaPhone(client?.phone)}?text=${encodeURIComponent(text)}`, '_blank');
    };

    window.applyEmulateRefAction = function() {
      const lid = document.getElementById('emuRefLoanSelect')?.value;
      if (!lid) {
        showToast('Selecciona un préstamo activo primero.', 'error');
        return;
      }
      const extra = parseFloat(document.getElementById('emuRefExtra')?.value) || 0;
      const interest = parseFloat(document.getElementById('emuRefInterest')?.value) || 20;
      closeModal('modalEmulateLoan');
      setTimeout(() => {
        openRefinanceModal(lid);
        const eEl = document.getElementById('refExtraCapital');
        const iEl = document.getElementById('refNewInterest');
        if (eEl) eEl.value = extra;
        if (iEl) iEl.value = interest;
        updateRefinancePreview();
      }, 240);
    };

    window.openNewLoanForSelectedClient = function() {
      if (!selectedClientIdForDetail) return;
      const cid = selectedClientIdForDetail;
      closeModal('modalClientDetail');
      setTimeout(() => {
        openNewLoanModal();
        const sel = document.getElementById('loanClientSelect');
        if (sel) sel.value = cid;
      }, 240);
    };

    window.openClientNoteModal = function() {
      if (!selectedClientIdForDetail) return;
      setButtonLoading('saveClientNoteSubmitBtn', false);
      const c = appData.clients.find(x => x.id === selectedClientIdForDetail);
      document.getElementById('clientNoteSubtitle').textContent = c ? `${getClientNameParts(c).fullName} • DNI ${c.dni}` : 'Cliente';
      document.getElementById('clientNoteInput').value = '';
      openModalAtOrigin('modalClientNote');
      setTimeout(() => document.getElementById('clientNoteInput').focus(), 100);
    };

    window.saveClientNote = async function(e) {
      e.preventDefault();
      if (!selectedClientIdForDetail) return;
      const submitBtn = document.getElementById('saveClientNoteSubmitBtn');
      if (submitBtn && submitBtn.dataset.loading === '1') return;

      const noteText = document.getElementById('clientNoteInput').value.trim();
      if (!noteText) return;

      setButtonLoading(submitBtn, true, 'Guardando nota...');
      try {
        const c = appData.clients.find(x => x.id === selectedClientIdForDetail);
        const activeLoan = appData.loans.find(l => l.clientId === selectedClientIdForDetail && l.status === 'activo')
          || appData.loans.find(l => l.clientId === selectedClientIdForDetail);

        const newVisit = {
          id: 'v_' + Date.now(),
          loanId: activeLoan ? activeLoan.id : null,
          clientId: selectedClientIdForDetail,
          date: getLocalTodayStr(),
          time: new Date().toTimeString().slice(0, 5),
          note: noteText,
          createdAt: Date.now()
        };
        appData.visits.unshift(newVisit);
        await syncDoc('visits', newVisit);
        closeModal('modalClientNote');
        renderAll();
        openClientDetail(selectedClientIdForDetail);
        showToast(`Nota guardada para ${getClientNameParts(c).fullName}.`);
      } finally {
        setButtonLoading(submitBtn, false);
      }
    };

    window.forceSyncNow = async function(btnEl = null) {
      const btn = btnEl || document.getElementById('forceSyncBtn');
      if (btn && btn.dataset.loading === '1') return;
      setButtonLoading(btn, true, 'Sincronizando...');
      try {
        if (!navigator.onLine) {
          showToast('Sin internet. Quedará en cola para subir automáticamente.', 'info');
          openSyncHistoryModal();
          return;
        }
        await flushOfflineQueue();
        const ok = await syncFromCloudflare(false);
        if (!ok) throw new Error('Error sincronizando');
        addSyncLog('Sincronización forzada con Cloudflare D1 completada', 'ok');
        updateCloudUI(true);
        openSyncHistoryModal();
        showToast('Sincronización completada.');
      } catch (err) {
        console.error('Error en forzar sincronización:', err);
        addSyncLog('Error al forzar sincronización', 'error');
        updateCloudUI(false);
        openSyncHistoryModal();
        showToast('No se pudo completar la sincronización.', 'error');
      } finally {
        setButtonLoading(btn, false);
      }
    };

    window.exportBackupJSON = function() {
      const user = getStoredUser();
      if (user?.role === 'collector') {
        showToast('Solo el administrador puede exportar respaldos completos.', 'error');
        return;
      }
      const blob = new Blob([JSON.stringify(appData, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `prestafacil_respaldo_${getLocalTodayStr()}.json`;
      a.click();
      URL.revokeObjectURL(url);
      showToast('Respaldo descargado correctamente.');
    };

    window.importBackupJSON = function(input) {
      const user = getStoredUser();
      if (input) input.value = '';
      if (!user || user.role !== 'admin') {
        showToast('Solo el administrador puede importar respaldos .json.', 'error');
        return;
      }
      if (typeof window.closeActivityView === 'function') window.closeActivityView();
      openAdminHub('importar');
      showToast('Usa el importador seguro en 2 pasos (Vista previa + Commit idempotente).', 'info');
    };

    window.clearAllData = async function() {
      showToast('Operación deshabilitada en modo multi-empresa D1.', 'info');
    };

    window.resetDemoData = async function() {
      showToast('Datos de demostración deshabilitados en producción.', 'info');
    };

    /* ==================== TRANSPARENCIA LIQUID GLASS (CRISTAL PURO + 0%, 25%, 50%, 100%) ==================== */
    const GLASS_TRANSPARENCY_KEY = 'prestafacil_glass_transparency';
    const ANIM_SPEED_KEY = 'prestafacil_anim_speed';

    window.setGlassTransparency = function(level, save = true) {
      const pct = Math.max(0, Math.min(100, parseInt(level, 10) || 0));
      const t = pct / 100;
      const root = document.documentElement;

      const isDarkMode = root.classList.contains('dark');
      // 0% = sólido (0.96), 100% = cristal prácticamente sin relleno (0.03)
      const cardAlpha = (0.96 - t * 0.92).toFixed(2);
      const innerAlpha = (0.92 - t * 0.88).toFixed(2);
      const navAlpha = (0.94 - t * 0.91).toFixed(2);
      const modalAlpha = (isDarkMode ? (0.95 - t * 0.56) : (0.96 - t * 0.56)).toFixed(2);
      const headerAlpha = (0.94 - t * 0.88).toFixed(2);

      const cardBlurPx = Math.round(16 - t * 10);
      const navBlurPx = Math.round(14 - t * 9);
      const modalBlurPx = Math.round(22 - t * 8);
      const satPct = Math.round(145 + t * 75);

      root.style.setProperty('--lg-alpha', cardAlpha);
      root.style.setProperty('--lg-alpha-strong', navAlpha);
      root.style.setProperty('--lg-alpha-modal', modalAlpha);
      root.style.setProperty('--lg-header-alpha', headerAlpha);
      root.style.setProperty('--lg-blur', cardBlurPx + 'px');
      root.style.setProperty('--lg-nav-blur', navBlurPx + 'px');
      root.style.setProperty('--lg-modal-blur', modalBlurPx + 'px');
      root.style.setProperty('--lg-saturate', satPct + '%');

      const rgb = isDarkMode ? '24, 24, 27' : '255, 255, 255';
      const modalRgb = isDarkMode ? '18, 18, 21' : '255, 255, 255';
      root.style.setProperty('--lg-glass-bg', `rgba(${rgb}, ${cardAlpha})`);
      root.style.setProperty('--lg-glass-bg-strong', `rgba(${rgb}, ${navAlpha})`);
      root.style.setProperty('--lg-nav-bg', `rgba(${rgb}, ${navAlpha})`);
      root.style.setProperty('--lg-modal-bg', `rgba(${modalRgb}, ${modalAlpha})`);
      root.style.setProperty('--lg-inner-bg', `rgba(${rgb}, ${innerAlpha})`);

      const slider = document.getElementById('glassTransparencySlider');
      if (slider && parseInt(slider.value, 10) !== pct) slider.value = pct;

      const label = document.getElementById('glassTransparencyValue');
      if (label) label.textContent = pct + '%';

      document.querySelectorAll('.glass-preset-btn').forEach(btn => {
        const presetVal = parseInt(btn.getAttribute('data-glass-preset'), 10);
        const isActive = Math.abs(presetVal - pct) <= 3;
        btn.classList.toggle('bg-sky-500', isActive);
        btn.classList.toggle('text-white', isActive);
        btn.classList.toggle('shadow-sm', isActive);
        btn.classList.toggle('bg-slate-100/80', !isActive);
        btn.classList.toggle('dark:bg-slate-800/80', !isActive);
        btn.classList.toggle('text-slate-700', !isActive);
        btn.classList.toggle('dark:text-slate-200', !isActive);
      });

      if (save) {
        try { localStorage.setItem(GLASS_TRANSPARENCY_KEY, String(pct)); } catch (e) {}
      }
    };

    /* ==================== VELOCIDAD DE ANIMACIÓN (6 PUNTOS: MUY LENTA A MUY RÁPIDA) ==================== */
    const ANIM_SPEED_MAP = {
      1: { mult: 2.1, label: 'Muy lenta' },
      2: { mult: 1.6, label: 'Lenta' },
      3: { mult: 1.25, label: 'Suave' },
      4: { mult: 1.0, label: 'Normal' },
      5: { mult: 0.72, label: 'Rápida' },
      6: { mult: 0.48, label: 'Muy rápida' }
    };

    window.setAnimationSpeedLevel = function(lvl, save = true) {
      const point = Math.max(1, Math.min(6, parseInt(lvl, 10) || 4));
      const cfg = ANIM_SPEED_MAP[point] || ANIM_SPEED_MAP[4];
      document.documentElement.style.setProperty('--lg-speed-mult', String(cfg.mult));

      const slider = document.getElementById('animSpeedSlider');
      if (slider && parseInt(slider.value, 10) !== point) slider.value = point;

      const lbl = document.getElementById('animSpeedLabel');
      if (lbl) lbl.textContent = cfg.label;

      if (save) {
        try { localStorage.setItem(ANIM_SPEED_KEY, String(point)); } catch (e) {}
      }
    };

    function initAnimationSpeed() {
      let saved = 3;
      try {
        const raw = localStorage.getItem(ANIM_SPEED_KEY);
        if (raw !== null && !isNaN(parseInt(raw, 10))) saved = parseInt(raw, 10);
      } catch (e) {}
      setAnimationSpeedLevel(saved, false);
    }

    window.toggleActivitySection = function(sectionId) {
      const body = document.getElementById('actBody-' + sectionId);
      const chev = document.getElementById('actChev-' + sectionId);
      if (!body) return;
      const isHidden = body.classList.toggle('hidden');
      if (chev) chev.style.transform = isHidden ? 'rotate(0deg)' : 'rotate(180deg)';
      
      if (sectionId === 'storageUsage' && !isHidden) {
        refreshStorageMetrics(false);
      } else if (sectionId === 'videoManager' && !isHidden) {
        renderVideoManagerList();
      }
    };

    function initGlassTransparency() {
      let saved = 75;
      try {
        const raw = localStorage.getItem(GLASS_TRANSPARENCY_KEY);
        if (raw !== null && !isNaN(parseInt(raw, 10))) saved = parseInt(raw, 10);
      } catch (e) {}
      setGlassTransparency(saved, false);
    }

    /* ==================== MEJORAS DE UX, HÁPTICA, META DIARIA Y SWIPE ==================== */
    function triggerHaptic(ms = 12) {
      if (navigator.vibrate) {
        try { navigator.vibrate(ms); } catch (e) {}
      }
    }

    window.switchLoansSubView = function(view) {
      triggerHaptic(10);
      const isList = view === 'listado';
      const lens = document.getElementById('loansSegLens');
      const btnList = document.getElementById('loansSubBtn-listado');
      const btnCal = document.getElementById('loansSubBtn-calendario');
      const viewList = document.getElementById('loansSubView-listado');
      const viewCal = document.getElementById('loansSubView-calendario');

      if (lens) lens.style.transform = isList ? 'translateX(0%)' : 'translateX(100%)';
      if (viewList) viewList.classList.toggle('hidden', !isList);
      if (viewCal) viewCal.classList.toggle('hidden', isList);

      if (btnList && btnCal) {
        btnList.className = `loans-seg-btn ${isList ? 'text-slate-900 dark:text-white' : 'text-slate-500 dark:text-slate-400'}`;
        btnCal.className = `loans-seg-btn ${!isList ? 'text-slate-900 dark:text-white' : 'text-slate-500 dark:text-slate-400'}`;
      }
      if (!isList) renderWorkCalendar();
    };

    window.setQuickPayAmount = function(mode) {
      triggerHaptic(10);
      const loan = appData.loans.find(l => l.id === activePaymentLoanId);
      if (!loan) return;
      const m = getLoanMetrics(loan);
      const quota = Number(loan.dailyQuota || 0);
      let target = quota;

      if (mode === 'exact') target = Math.min(m.remaining, quota);
      else if (mode === 'double') target = Math.min(m.remaining, quota * 2);
      else if (mode === 'full') target = m.remaining;

      const inp = document.getElementById('payAmountInput');
      if (inp) inp.value = target.toFixed(2);
    };

    function updateDailyGoalUI(cobradoHoy, porCobrarHoy, isSundayToday = false) {
      const pctEl = document.getElementById('dailyGoalPercentLabel');
      const barEl = document.getElementById('dailyGoalProgressBar');
      const colEl = document.getElementById('dailyGoalCollectedSub');
      const tgtEl = document.getElementById('dailyGoalTargetSub');

      if (isSundayToday) {
        if (pctEl) pctEl.textContent = 'Domingo · Descanso';
        if (barEl) barEl.style.width = cobradoHoy > 0 ? '100%' : '0%';
        if (colEl) colEl.textContent = `${money(cobradoHoy)} (voluntario)`;
        if (tgtEl) tgtEl.textContent = 'No laborable';
        return;
      }

      const totalMeta = Math.round((cobradoHoy + porCobrarHoy) * 100) / 100;
      const pct = totalMeta > 0 ? Math.min(100, Math.round((cobradoHoy / totalMeta) * 100)) : 100;

      if (pctEl) pctEl.textContent = `${pct}%`;
      if (barEl) barEl.style.width = `${pct}%`;
      if (colEl) colEl.textContent = money(cobradoHoy);
      if (tgtEl) tgtEl.textContent = money(totalMeta);
    }

    /* ==================== MAPAS OFFLINE (DESCARGA DE MOSAICOS CON CONFIRMACIÓN) ==================== */
    const MAP_TILE_CACHE_NAME = 'prestafacil-map-tiles-v1';

    function lngLatToTile(lng, lat, zoom) {
      const n = Math.pow(2, zoom);
      const x = Math.floor(((lng + 180) / 360) * n);
      const latRad = (lat * Math.PI) / 180;
      const y = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n);
      return { x, y };
    }

    async function getOfflineMapTilesCount() {
      if (!('caches' in window)) return 0;
      try {
        const cache = await caches.open(MAP_TILE_CACHE_NAME);
        const keys = await cache.keys();
        return keys.length;
      } catch {
        return 0;
      }
    }

    window.openOfflineMapConfirm = async function() {
      if (!('caches' in window)) {
        showToast('Tu navegador no soporta caché de mapas offline.', 'error');
        return;
      }
      if (!navigator.onLine) {
        const cnt = await getOfflineMapTilesCount();
        showToast(cnt > 0 ? `Modo offline activo: ${cnt} zonas del mapa guardadas.` : 'Necesitas internet para descargar mapas primero.', 'info');
        return;
      }
      const existingCnt = await getOfflineMapTilesCount();
      const center = mapInstance ? mapInstance.getCenter() : { lng: lastUserCoords ? lastUserCoords[1] : DEFAULT_LNG, lat: lastUserCoords ? lastUserCoords[0] : DEFAULT_LAT };
      const msg = existingCnt > 0
        ? `Ya tienes ${existingCnt} mosaicos de mapa descargados. ¿Deseas descargar/actualizar el mapa offline de la zona visible actual (niveles 13–15, ~3 MB) para navegar sin internet?`
        : '¿Descargar el mapa de la zona visible actual (niveles 13–15, ~3 MB) en este celular para usar la Ruta GPS sin internet?';

      askConfirmAction(msg, async () => {
        const btnLbl = document.getElementById('offlineMapBtnLabel');
        if (btnLbl) btnLbl.textContent = 'Descargando...';
        try {
          const res = await storage.downloadAreaTiles({
            centerLat: center.lat,
            centerLng: center.lng,
            radiusDeg: 0.035,
            zooms: [13, 14, 15],
            maxTiles: 140,
            onProgress: ({ pct }) => {
              if (btnLbl) btnLbl.textContent = `${pct}%`;
            },
          });
          if (btnLbl) btnLbl.textContent = 'Offline ✓';
          showToast(`Mapa offline listo (${res.downloaded + res.skipped} zonas guardadas).`);
        } catch (err) {
          if (btnLbl) btnLbl.textContent = 'Mapa offline';
          showToast('No se pudo completar la descarga del mapa.', 'error');
        }
      });
    };

    /* ==================== CONFIRMACIÓN DE SALIDA DE LA APP (GESTO / BOTÓN ATRÁS) ==================== */
    (function initBackExitGuard() {
      let exitGuardActive = true;
      try {
        history.replaceState({ pfRoot: true }, '');
        history.pushState({ pfGuard: true }, '');
      } catch {}

      window.addEventListener('popstate', () => {
        if (!exitGuardActive) return;

        // 1. Si hay un modal abierto, cerrarlo primero
        const openModals = Array.from(document.querySelectorAll('.fixed[id^="modal"], #lightboxModal')).filter(
          (m) => !m.classList.contains('hidden') && !m.classList.contains('modal-closing')
        );
        if (openModals.length > 0) {
          const topModal = openModals[openModals.length - 1];
          if (topModal.id === 'lightboxModal' && typeof closeLightbox === 'function') closeLightbox();
          else if (typeof closeModal === 'function') closeModal(topModal.id);
          else topModal.classList.add('hidden');
          try { history.pushState({ pfGuard: true }, ''); } catch {}
          return;
        }

        // 2. Si está abierta la vista Actividad / Configuración, cerrarla suavemente
        const nubeSec = document.getElementById('tab-nube');
        if (nubeSec && !nubeSec.classList.contains('hidden')) {
          const setV = document.getElementById('activitySettingsView');
          if (setV && !setV.classList.contains('hidden')) closeActivitySettings();
          else closeActivityView();
          try { history.pushState({ pfGuard: true }, ''); } catch {}
          return;
        }

        // 3. Si el mapa está en pantalla completa, reducirlo
        if (isMapExpanded && typeof toggleMapExpanded === 'function') {
          toggleMapExpanded();
          try { history.pushState({ pfGuard: true }, ''); } catch {}
          return;
        }

        // 4. Si está en otra pestaña principal, volver a Inicio o confirmar salida
        if (currentActiveTab && currentActiveTab !== 'inicio') {
          switchTab('inicio', true);
          try { history.pushState({ pfGuard: true }, ''); } catch {}
          return;
        }

        // 5. En la raíz (Inicio): pedir confirmación antes de salir de la app
        try { history.pushState({ pfGuard: true }, ''); } catch {}
        askConfirmAction('¿Deseas salir de Prestafácil?', () => {
          exitGuardActive = false;
          history.go(-2);
        });
      });
    })();

    window.shareDailyCajaWhatsApp = function() {
      const today = getLocalTodayStr();
      const validIds = new Set((appData.clients || []).map(c => c.id));
      const todayPays = (appData.payments || []).filter(p => p.date === today && validIds.has(p.clientId));
      const todayLoans = (appData.loans || []).filter(l => l.startDate === today && validIds.has(l.clientId));

      let ef = 0, ya = 0, pl = 0;
      todayPays.forEach(p => {
        const amt = Math.round(Number(p.amount || 0) * 100) / 100;
        const mNorm = String(p.method || '').trim().toLowerCase();
        if (mNorm === 'efectivo') ef = Math.round((ef + amt) * 100) / 100;
        else if (mNorm === 'yape') ya = Math.round((ya + amt) * 100) / 100;
        else if (mNorm === 'plin') pl = Math.round((pl + amt) * 100) / 100;
      });
      const totalCobrado = Math.round((ef + ya + pl) * 100) / 100;
      const totalPrestado = Math.round(todayLoans.reduce((s, l) => s + Number(l.principal || 0), 0) * 100) / 100;
      const cajaNeta = Math.round((totalCobrado - totalPrestado) * 100) / 100;

      const detailLines = todayPays.map((p, idx) => {
        const cli = appData.clients.find(c => c.id === p.clientId);
        const sName = getClientNameParts(cli).shortName;
        return `${idx + 1}. ${sName}: ${money(p.amount)} (${p.method || 'Efectivo'})`;
      });

      const lines = [
        `📊 *CIERRE DE CAJA — PRESTAFÁCIL*`,
        `Fecha: *${formatShortDateEs(today)}* (${today})`,
        `Cobros registrados: *${todayPays.length}*`,
        `------------------------`,
        `💵 Efectivo: *${money(ef)}*`,
        `📱 Yape: *${money(ya)}*`,
        `📲 Plin: *${money(pl)}*`,
        `------------------------`,
        `✅ *TOTAL COBRADO: ${money(totalCobrado)}*`
      ];

      if (totalPrestado > 0) {
        lines.push(`📤 Prestado hoy: *${money(totalPrestado)}*`);
        lines.push(`💰 *CAJA NETA DEL DÍA: ${money(cajaNeta)}*`);
      }

      if (detailLines.length > 0) {
        lines.push(`------------------------`);
        lines.push(`*Detalle de cobros:*`);
        lines.push(...detailLines);
      }

      window.open(`https://wa.me/?text=${encodeURIComponent(lines.join('\n'))}`, '_blank', 'noopener,noreferrer');
    };

    (function initSwipeBetweenTabs() {
      const mainEl = document.querySelector('main');
      if (!mainEl) return;
      let startX = 0, startY = 0, tracking = false;

      mainEl.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) return;
        if (e.target.closest('#map, .wa-chip-row, input[type="range"]')) return;
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
        tracking = true;
      }, { passive: true });

      mainEl.addEventListener('touchend', (e) => {
        if (!tracking || !e.changedTouches.length) return;
        tracking = false;
        const dx = e.changedTouches[0].clientX - startX;
        const dy = e.changedTouches[0].clientY - startY;

        if (Math.abs(dx) > 68 && Math.abs(dx) > Math.abs(dy) * 1.6) {
          const idx = TAB_ORDER.indexOf(currentActiveTab);
          if (idx === -1) return;
          if (dx < 0 && idx < TAB_ORDER.length - 1) {
            triggerHaptic(10);
            switchTab(TAB_ORDER[idx + 1], true);
          } else if (dx > 0 && idx > 0) {
            triggerHaptic(10);
            switchTab(TAB_ORDER[idx - 1], true);
          }
        }
      }, { passive: true });
    })();

    async function handleAuthenticatedBoot(user) {
      await refreshSecuritySettingsUI();
      if (user.role === 'superadmin') {
        stopCollectorGpsHeartbeat();
        exitAdminEmpresaMode();
        await openSuperadminDashboard();
        if (isAppLockedFlag() && user.hasPin) await lockAppNow(true);
        return;
      }

      document.getElementById('superadminOverlay')?.classList.add('hidden');
      await initLocalDatabase();
      renderAll();
      if (navigator.onLine) {
        syncFromCloudflare(false).catch(() => {});
      } else {
        updateCloudUI(false);
      }
      startCloudAutoSyncLoop();

      if (user.role === 'admin') {
        stopCollectorGpsHeartbeat();
        await enterAdminEmpresaMode();
        // Tras terminar sync de clientes/préstamos, refresca Mora Crítica / Cartera en Resumen
        setTimeout(() => {
          if (typeof window.renderAdminOverviewFromCache === 'function') window.renderAdminOverviewFromCache();
        }, 650);
      } else {
        exitAdminEmpresaMode();
        startCollectorGpsHeartbeat(() => lastUserCoords);
        if (navigator.onLine) {
          setTimeout(() => {
            storage.maybeSmartDownloadFrequentRoute(appData.clients || []).catch(() => {});
          }, 3500);
        }
      }

      if (navigator.onLine && user.role !== 'superadmin') {
        setTimeout(() => {
          storage.maybeTriggerInitialCityDownload(user, (msg) => showToast(msg, 'info')).catch(() => {});
        }, 1800);
      }

      if (isAppLockedFlag() && user.hasPin) {
        await lockAppNow(true);
      }
    }

    function resetCollectorSessionState() {
      if (cloudSyncPollTimer) {
        clearInterval(cloudSyncPollTimer);
        cloudSyncPollTimer = null;
      }
      lastSyncModifiedEpoch = 0;
      appData = getEmptyState();
      offlineQueue = [];
      syncHistoryLog = [];
      pendingSyncCols.clear();
      skippedRouteClientIdsToday.clear();
      optimizedOrderIds = [];
      forcedTargetClientId = null;
      lastTicketPayload = null;
      bulkMoraQueue = [];
      bulkMoraIndex = 0;
      if (mapInstance) {
        try { mapInstance.remove(); } catch {}
        mapInstance = null;
        userGpsMarker = null;
        mapStyleLoaded = false;
      }
    }

    window.addEventListener('DOMContentLoaded', async () => {
      // Migración única de valores predeterminados (75% transparencia y velocidad Suave)
      try {
        if (!localStorage.getItem('prestafacil_prefs_v19_migrated')) {
          localStorage.setItem(GLASS_TRANSPARENCY_KEY, '75');
          localStorage.setItem(ANIM_SPEED_KEY, '3');
          localStorage.setItem('prestafacil_prefs_v19_migrated', '1');
        }
      } catch (e) {}
      initGlassTransparency();
      initAnimationSpeed();
      initWaTemplatesUI();
      initLiquidGlassDockGesture();
      initClientDetailSegGesture();
      positionNavGlassLens('inicio', false);
      updateThemeIcon();

      initRolesUI({
        showToast,
        getOfflineQueueCount: () => offlineQueue.length,
        getMapInstance: () => mapInstance,
        getAppData: () => appData,
        syncFromCloud: (notify) => syncFromCloudflare(notify),
        wipeLocalDataOnLogout: async () => {
          resetCollectorSessionState();
          await clearAllIDBOnLogout();
          renderAll();
        },
        onAuthenticated: async (user) => {
          await handleAuthenticatedBoot(user);
        },
      });

      setUnauthorizedHandler(async (reason) => {
        resetRoleCachesOnLogout();
        clearLocalSessionStorage();
        resetCollectorSessionState();
        await clearAllIDBOnLogout();
        renderAll();
        showAuthOverlay(reason || 'Tu sesión expiró o fue revocada.');
      });

      addSyncLog('Aplicación iniciada (Cloudflare D1 + R2)', 'ok');
      updateCloudUI(false);

      if (!getToken()) {
        showAuthOverlay('');
        return;
      }

      const cachedUser = getStoredUser();

      // Offline-first boot: si ya tenemos sesión en caché, abrir inmediatamente sin bloquear en red lenta o Safari sin datos
      if (cachedUser && !navigator.onLine) {
        hideAuthOverlay();
        await handleAuthenticatedBoot(cachedUser);
        return;
      }

      try {
        if (navigator.onLine) {
          const me = await cfRequest('/api/auth/me', { timeoutMs: 4500 });
          setSession(getToken(), me.user);
          hideAuthOverlay();
          await handleAuthenticatedBoot(me.user);
        } else {
          showAuthOverlay('Conéctate a internet para iniciar sesión por primera vez.');
        }
      } catch (err) {
        if (err && err.status === 401) {
          clearLocalSessionStorage();
          await clearAllIDBOnLogout();
          showAuthOverlay('Tu sesión expiró. Inicia sesión nuevamente.');
        } else if (cachedUser) {
          hideAuthOverlay();
          await handleAuthenticatedBoot(cachedUser);
        } else {
          showAuthOverlay('Error de conexión con el servidor.');
        }
      }
    });
