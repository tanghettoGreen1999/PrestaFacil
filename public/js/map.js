/**
 * MapLibre GL + OSRM GPS Engine (v6.2)
 * Collector Mode:
 * - Follow GPS + smart manual recenter pill when user drags map
 * - 2D / 3D driving tilt toggle, Compass, Wake Lock, Fullscreen
 * - >45m off-route auto-recalculation, Spanish voice guidance, Quick Jump to Next Stop
 * - Minimalist popup/target card with Cobrar, Llamar, WhatsApp, Ir (OSRM), Ficha
 * Admin Mode:
 * - Live collectors ("En ruta" vs "Sin señal reciente") + clients + focusCollector(id)
 */

import { escapeHTML, haversineMeters, formatDistance, relativeTime, toast, haptic } from './utils.js';
import { isDarkTheme } from './ui.js';
import { apiFetch } from './api.js';

const LIGHT_STYLE = 'https://basemaps.cartocdn.com/gl/positron-gl-style/style.json';
const DARK_STYLE = 'https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json';
const DEFAULT_CENTER = [-77.0428, -12.0464];

function getMapStyle() {
  return isDarkTheme() ? DARK_STYLE : LIGHT_STYLE;
}

function minDistanceToRouteMeters(lat, lng, coords) {
  if (!Array.isArray(coords) || coords.length === 0) return Infinity;
  let minDist = Infinity;
  for (let i = 0; i < coords.length; i++) {
    const [rLng, rLat] = coords[i];
    const d = haversineMeters(lat, lng, rLat, rLng);
    if (d < minDist) minDist = d;
  }
  return minDist;
}

function translateManeuver(step) {
  const m = step?.maneuver || {};
  const street = step?.name ? ` por ${step.name}` : '';
  const type = m.type || '';
  const mod = m.modifier || '';

  if (type === 'depart') return `Inicia el recorrido${street}`;
  if (type === 'arrive') return 'Has llegado al destino del cliente';
  if (type === 'roundabout' || type === 'rotary') return `Entra a la rotonda${street}`;
  if (mod.includes('left')) return `Gira a la izquierda${street}`;
  if (mod.includes('right')) return `Gira a la derecha${street}`;
  if (mod === 'uturn') return `Da la vuelta en U${street}`;
  return `Continúa recto${street}`;
}

export class CollectorGpsController {
  constructor({ onSelectClient, onPositionUpdate }) {
    this.map = null;
    this.markers = [];
    this.userMarker = null;
    this.userPos = null;
    this.targetClient = null;
    this.routeCoords = [];
    this.routeSteps = [];
    this.currentStepIdx = 0;
    this.lastRecalcAt = 0;
    this.lastPingAt = 0;
    this.watchId = null;
    this.wakeLock = null;
    this.voiceEnabled = true;
    this.compassEnabled = false;
    this.compassHeading = 0;
    this.is3D = false;
    this.followMode = true;
    this.fullscreen = false;
    this.onSelectClient = onSelectClient;
    this.onPositionUpdate = onPositionUpdate;
    this.clients = [];
    this.loans = [];
    this.payments = [];

    this._onOrientation = this._handleOrientation.bind(this);
    this._onThemeChange = () => {
      if (this.map) {
        this.map.setStyle(getMapStyle());
        this.map.once('styledata', () => this._drawRouteLayer());
      }
    };
    window.addEventListener('pf:theme-changed', this._onThemeChange);
  }

  speak(text) {
    if (!this.voiceEnabled || !text || typeof window.speechSynthesis === 'undefined') return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(text);
      utter.lang = 'es-PE';
      utter.rate = 1.04;
      window.speechSynthesis.speak(utter);
    } catch {}
  }

  startTracking(sendServerPings = true) {
    if (!navigator.geolocation || this.watchId !== null) return;
    this.watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const { latitude: lat, longitude: lng, accuracy, heading } = pos.coords;
        this.userPos = { lat, lng, accuracy, heading: Number.isFinite(heading) ? heading : this.compassHeading };
        this._updateUserMarker();

        if (this.followMode && this.map && this.targetClient) {
          this.map.easeTo({ center: [lng, lat], duration: 500 });
        }

        if (typeof this.onPositionUpdate === 'function') {
          this.onPositionUpdate(this.userPos);
        }

        if (sendServerPings && Date.now() - this.lastPingAt > 45000) {
          this.lastPingAt = Date.now();
          apiFetch('/api/app/location', {
            method: 'POST',
            body: JSON.stringify({ lat, lng, accuracy }),
          }).catch(() => {});
        }

        if (this.targetClient && this.routeCoords.length > 0) {
          this._checkRouteProgress(lat, lng);
        }
      },
      () => {},
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
    );
  }

  stopTracking() {
    if (this.watchId !== null && navigator.geolocation) {
      navigator.geolocation.clearWatch(this.watchId);
      this.watchId = null;
    }
    this.disableWakeLock();
    this.disableCompass();
    this.fullscreen = false;
    document.body.classList.remove('map-expanded-mode');
    document.getElementById('collectorMapShell')?.classList.remove('fullscreen');
  }

  async toggleWakeLock() {
    if (this.wakeLock) {
      await this.disableWakeLock();
      toast('Pantalla activa desactivada', 'ok');
      return false;
    }
    if (!('wakeLock' in navigator)) {
      toast('Tu navegador no soporta Wake Lock', 'warn');
      return false;
    }
    try {
      this.wakeLock = await navigator.wakeLock.request('screen');
      this.wakeLock.addEventListener('release', () => {
        this.wakeLock = null;
        document.getElementById('btnMapWake')?.classList.remove('active');
      });
      document.getElementById('btnMapWake')?.classList.add('active');
      toast('Pantalla siempre activa (Wake Lock)', 'ok');
      haptic(12);
      return true;
    } catch {
      toast('No se pudo activar Wake Lock', 'warn');
      return false;
    }
  }

  async disableWakeLock() {
    if (this.wakeLock) {
      try {
        await this.wakeLock.release();
      } catch {}
      this.wakeLock = null;
      document.getElementById('btnMapWake')?.classList.remove('active');
    }
  }

  async toggleCompass() {
    if (this.compassEnabled) {
      this.disableCompass();
      return false;
    }
    try {
      if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
        const perm = await DeviceOrientationEvent.requestPermission();
        if (perm !== 'granted') {
          toast('Permiso de brújula denegado', 'warn');
          return false;
        }
      }
      window.addEventListener('deviceorientation', this._onOrientation, true);
      this.compassEnabled = true;
      document.getElementById('btnMapCompass')?.classList.add('active');
      toast('Brújula GPS activada', 'ok');
      haptic(10);
      return true;
    } catch {
      toast('Brújula no disponible en este dispositivo', 'warn');
      return false;
    }
  }

  disableCompass() {
    window.removeEventListener('deviceorientation', this._onOrientation, true);
    this.compassEnabled = false;
    document.getElementById('btnMapCompass')?.classList.remove('active');
    if (this.map) this.map.easeTo({ bearing: 0, duration: 300 });
  }

  _handleOrientation(e) {
    const heading =
      typeof e.webkitCompassHeading === 'number'
        ? e.webkitCompassHeading
        : typeof e.alpha === 'number'
          ? (360 - e.alpha) % 360
          : null;
    if (heading === null || !Number.isFinite(heading)) return;
    this.compassHeading = heading;
    const arrow = document.getElementById('mapCompassArrow');
    if (arrow) arrow.style.transform = `rotate(${Math.round(heading)}deg)`;
    if (this.compassEnabled && this.map) {
      this.map.setBearing(heading);
    }
  }

  toggle3DMode() {
    if (!this.map) return;
    this.is3D = !this.is3D;
    this.map.easeTo({ pitch: this.is3D ? 55 : 0, duration: 380 });
    document.getElementById('btnMap3D')?.classList.toggle('active', this.is3D);
    haptic(8);
    toast(this.is3D ? 'Vista conducción 3D' : 'Vista general 2D', 'ok', 1600);
  }

  toggleVoice() {
    this.voiceEnabled = !this.voiceEnabled;
    document.getElementById('btnMapVoice')?.classList.toggle('active', this.voiceEnabled);
    haptic(10);
    toast(this.voiceEnabled ? 'Guía por voz activada' : 'Guía por voz silenciada', 'ok');
    if (this.voiceEnabled) this.speak('Guía por voz activada');
  }

  toggleFullscreen() {
    const shell = document.getElementById('collectorMapShell');
    if (!shell) return;
    this.fullscreen = !this.fullscreen;
    shell.classList.toggle('fullscreen', this.fullscreen);
    document.body.classList.toggle('map-expanded-mode', this.fullscreen);
    document.getElementById('btnMapFullscreen')?.classList.toggle('active', this.fullscreen);
    haptic(10);
    setTimeout(() => this.map?.resize(), 80);
  }

  recenter() {
    if (!this.map) return;
    this.followMode = true;
    document.getElementById('btnMapManualRecenter')?.classList.add('hidden');
    haptic(8);
    if (this.userPos) {
      this.map.flyTo({ center: [this.userPos.lng, this.userPos.lat], zoom: 16, duration: 550 });
    } else {
      const valid = this.clients.find((c) => Number.isFinite(Number(c.lat)) && Number.isFinite(Number(c.lng)));
      if (valid) this.map.flyTo({ center: [Number(valid.lng), Number(valid.lat)], zoom: 14, duration: 550 });
    }
  }

  jumpToNextStop() {
    const today = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
    const pendingWithGps = this.clients.filter((c) => {
      const lat = Number(c.lat);
      const lng = Number(c.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return false;
      const hasActive = this.loans.some((l) => l.client_id === c.id && l.status === 'activo');
      const paidToday = this.payments.some((p) => p.client_id === c.id && p.paid_date === today);
      return hasActive && !paidToday;
    });

    const pool = pendingWithGps.length
      ? pendingWithGps
      : this.clients.filter((c) => Number.isFinite(Number(c.lat)) && Number.isFinite(Number(c.lng)) && (Number(c.lat) !== 0 || Number(c.lng) !== 0));

    if (!pool.length) {
      toast('No hay paradas pendientes con GPS.', 'warn');
      return;
    }

    const sorted = pool
      .map((c) => ({
        c,
        dist: this.userPos ? haversineMeters(this.userPos.lat, this.userPos.lng, Number(c.lat), Number(c.lng)) : 0,
      }))
      .sort((a, b) => a.dist - b.dist);

    let next = sorted[0].c;
    if (this.targetClient && sorted.length > 1) {
      const curIdx = sorted.findIndex((x) => x.c.id === this.targetClient.id);
      next = sorted[(curIdx + 1) % sorted.length].c;
    }

    haptic(10);
    this.selectClient(next);
    this.routeToClient(next, true);
  }

  mount(clients, loans, payments) {
    this.clients = clients || [];
    this.loans = loans || [];
    this.payments = payments || [];

    if (!window.maplibregl) return;
    const container = document.getElementById('collectorLiveMap');
    if (!container) return;

    if (!this.map) {
      this.map = new maplibregl.Map({
        container: 'collectorLiveMap',
        style: getMapStyle(),
        center: this.userPos ? [this.userPos.lng, this.userPos.lat] : DEFAULT_CENTER,
        zoom: 13,
      });
      this.map.on('load', () => {
        this._drawRouteLayer();
        this._updateUserMarker();
      });
      // Show smart "Centrar" pill whenever user manually drags/pans the map
      this.map.on('dragstart', () => {
        this.followMode = false;
        document.getElementById('btnMapManualRecenter')?.classList.remove('hidden');
      });
    }

    this.map.resize();
    this._renderClientMarkers();
    this._updateUserMarker();
  }

  _renderClientMarkers() {
    if (!this.map) return;
    this.markers.forEach((m) => m.remove());
    this.markers = [];

    const today = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
    const bounds = new maplibregl.LngLatBounds();
    let hasBounds = false;

    for (const c of this.clients) {
      const lat = Number(c.lat);
      const lng = Number(c.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) continue;

      const cliLoans = this.loans.filter((l) => l.client_id === c.id && l.status === 'activo');
      const paidToday = this.payments.some((p) => p.client_id === c.id && p.paid_date === today);
      let isOverdue = false;
      for (const l of cliLoans) {
        try {
          const sched = JSON.parse(l.schedule_json || '[]');
          const paidFull = Math.floor(Number(l.paid_amount || 0) / Math.max(0.01, Number(l.daily_quota || 1)) + 0.001);
          if (sched.filter((d) => d < today).length > paidFull) isOverdue = true;
        } catch {}
      }

      const color = paidToday ? '#10B981' : isOverdue ? '#E11D48' : '#F59E0B';
      const marker = new maplibregl.Marker({ color }).setLngLat([lng, lat]).addTo(this.map);
      marker.getElement().style.cursor = 'pointer';
      marker.getElement().addEventListener('click', (e) => {
        e.stopPropagation();
        haptic(10);
        this.selectClient(c);
      });
      this.markers.push(marker);
      bounds.extend([lng, lat]);
      hasBounds = true;
    }

    if (this.userPos) {
      bounds.extend([this.userPos.lng, this.userPos.lat]);
      hasBounds = true;
    }

    if (hasBounds && !this.targetClient) {
      try {
        this.map.fitBounds(bounds, { padding: 56, maxZoom: 15, duration: 400 });
      } catch {}
    }
  }

  _updateUserMarker() {
    if (!this.map || !this.userPos) return;
    if (!this.userMarker) {
      const el = document.createElement('div');
      el.style.cssText =
        'width:18px;height:18px;border-radius:50%;background:#0284C7;border:3px solid #fff;box-shadow:0 0 0 6px rgba(2,132,199,0.28);';
      this.userMarker = new maplibregl.Marker({ element: el }).setLngLat([this.userPos.lng, this.userPos.lat]).addTo(this.map);
    } else {
      this.userMarker.setLngLat([this.userPos.lng, this.userPos.lat]);
    }
  }

  selectClient(client) {
    this.targetClient = client;
    if (typeof this.onSelectClient === 'function') {
      this.onSelectClient(client, this.userPos);
    }
  }

  async routeToClient(client, announce = true) {
    if (!client) return;
    const destLat = Number(client.lat);
    const destLng = Number(client.lng);
    if (!Number.isFinite(destLat) || !Number.isFinite(destLng)) {
      toast('Este cliente no tiene coordenadas GPS guardadas.', 'warn');
      return;
    }

    this.targetClient = client;
    this.lastRecalcAt = Date.now();

    if (!this.userPos) {
      toast('Obteniendo tu ubicación GPS...', 'ok');
      this.map?.flyTo({ center: [destLng, destLat], zoom: 16 });
      return;
    }

    const banner = document.getElementById('mapNavBanner');
    const stepText = document.getElementById('mapNavStep');
    const stepMeta = document.getElementById('mapNavMeta');
    if (banner) banner.classList.remove('hidden');
    if (stepText) stepText.textContent = 'Calculando ruta OSRM...';

    try {
      const osrmUrl = `https://router.project-osrm.org/route/v1/driving/${this.userPos.lng},${this.userPos.lat};${destLng},${destLat}?overview=full&geometries=geojson&steps=true`;
      const res = await fetch(osrmUrl);
      const data = await res.json();
      const route = data?.routes?.[0];
      if (!route) throw new Error('Sin ruta disponible');

      this.routeCoords = route.geometry?.coordinates || [];
      this.routeSteps = route.legs?.[0]?.steps || [];
      this.currentStepIdx = 0;

      this._drawRouteLayer();

      const distText = formatDistance(route.distance);
      const etaMin = Math.max(1, Math.round((route.duration || 0) / 60));
      const firstInstr = this.routeSteps[0] ? translateManeuver(this.routeSteps[0]) : `Dirígete hacia ${client.first_name}`;

      if (stepText) stepText.textContent = firstInstr;
      if (stepMeta) stepMeta.textContent = `${distText} · ${etaMin} min hacia ${client.first_name} ${client.last_name}`;

      if (announce) {
        this.speak(`Ruta hacia ${client.first_name}. ${distText}, aproximadamente ${etaMin} minutos. ${firstInstr}`);
      }

      if (this.map && this.routeCoords.length > 1) {
        const b = new maplibregl.LngLatBounds();
        this.routeCoords.forEach((pt) => b.extend(pt));
        this.map.fitBounds(b, { padding: 64, duration: 500 });
      }
    } catch {
      if (stepText) stepText.textContent = `Destino: ${client.first_name} ${client.last_name}`;
      if (stepMeta) {
        const straight = haversineMeters(this.userPos.lat, this.userPos.lng, destLat, destLng);
        stepMeta.textContent = `Línea recta: ${formatDistance(straight)} (OSRM no disponible)`;
      }
    }
  }

  clearRoute() {
    this.targetClient = null;
    this.routeCoords = [];
    this.routeSteps = [];
    document.getElementById('mapNavBanner')?.classList.add('hidden');
    document.getElementById('mapTargetCard')?.classList.add('hidden');
    if (this.map?.getSource('osrm-route')) {
      this.map.getSource('osrm-route').setData({ type: 'FeatureCollection', features: [] });
    }
  }

  _drawRouteLayer() {
    if (!this.map || !this.map.isStyleLoaded()) return;
    const geojson = {
      type: 'Feature',
      geometry: {
        type: 'LineString',
        coordinates: this.routeCoords || [],
      },
    };
    if (this.map.getSource('osrm-route')) {
      this.map.getSource('osrm-route').setData(geojson);
    } else {
      this.map.addSource('osrm-route', { type: 'geojson', data: geojson });
      this.map.addLayer({
        id: 'osrm-route-line',
        type: 'line',
        source: 'osrm-route',
        layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: {
          'line-color': '#10B981',
          'line-width': 5,
          'line-opacity': 0.92,
        },
      });
    }
  }

  _checkRouteProgress(lat, lng) {
    const destDist = haversineMeters(lat, lng, Number(this.targetClient.lat), Number(this.targetClient.lng));
    if (destDist < 35) {
      const stepText = document.getElementById('mapNavStep');
      if (stepText) stepText.textContent = `Llegaste a ${this.targetClient.first_name}`;
      this.speak(`Has llegado donde ${this.targetClient.first_name}`);
      this.routeCoords = [];
      return;
    }

    const offRouteMeters = minDistanceToRouteMeters(lat, lng, this.routeCoords);
    if (offRouteMeters > 45 && Date.now() - this.lastRecalcAt > 12000) {
      this.speak('Te desviaste de la ruta. Recalculando.');
      this.routeToClient(this.targetClient, false);
      return;
    }

    const nextStep = this.routeSteps[this.currentStepIdx + 1];
    if (nextStep?.maneuver?.location) {
      const [sLng, sLat] = nextStep.maneuver.location;
      const distToTurn = haversineMeters(lat, lng, sLat, sLng);
      if (distToTurn < 35) {
        this.currentStepIdx++;
        const instr = translateManeuver(nextStep);
        const stepText = document.getElementById('mapNavStep');
        if (stepText) stepText.textContent = instr;
        this.speak(instr);
      }
    }
  }
}

/* ---------- ADMIN LIVE MAP (EN RUTA / SIN SEÑAL RECIENTE + FOCUS) ---------- */
export class AdminLiveMapController {
  constructor() {
    this.map = null;
    this.markers = [];
    this.collectorMarkersMap = new Map();
    window.addEventListener('pf:theme-changed', () => {
      if (this.map) this.map.setStyle(getMapStyle());
    });
  }

  focusCollector(collectorId) {
    const entry = this.collectorMarkersMap.get(collectorId);
    if (!entry || !this.map) return false;
    this.map.flyTo({ center: [entry.lng, entry.lat], zoom: 16, duration: 550 });
    try {
      entry.marker.togglePopup();
    } catch {}
    return true;
  }

  render({ locations = [], clients = [], loans = [], collectorFilter = 'all' }) {
    if (!window.maplibregl) return;
    const container = document.getElementById('adminLiveMap');
    if (!container) return;

    if (!this.map) {
      this.map = new maplibregl.Map({
        container: 'adminLiveMap',
        style: getMapStyle(),
        center: DEFAULT_CENTER,
        zoom: 12,
      });
    }
    this.map.resize();
    this.markers.forEach((m) => m.remove());
    this.markers = [];
    this.collectorMarkersMap.clear();

    const bounds = new maplibregl.LngLatBounds();
    let hasPoints = false;
    const today = new Date(Date.now() - 5 * 3600 * 1000).toISOString().slice(0, 10);
    const now = Date.now();

    const filteredClients =
      collectorFilter === 'all' ? clients : clients.filter((c) => c.assigned_collector_id === collectorFilter);

    for (const c of filteredClients) {
      const lat = Number(c.lat);
      const lng = Number(c.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) continue;

      const activeLoans = loans.filter((l) => l.client_id === c.id && l.status === 'activo');
      let overdue = false;
      for (const l of activeLoans) {
        try {
          const sched = JSON.parse(l.schedule_json || '[]');
          const paidFull = Math.floor(Number(l.paid_amount || 0) / Math.max(0.01, Number(l.daily_quota || 1)) + 0.001);
          if (sched.filter((d) => d < today).length > paidFull) overdue = true;
        } catch {}
      }
      const el = document.createElement('div');
      el.style.cssText = `width:13px;height:13px;border-radius:50%;background:${overdue ? '#E11D48' : '#F59E0B'};border:2px solid #fff;box-shadow:0 2px 6px rgba(0,0,0,0.35);cursor:pointer;`;
      const popup = new maplibregl.Popup({ offset: 14 }).setHTML(
        `<div style="color:#0F172A;font-size:12px;"><strong>${escapeHTML(c.first_name)} ${escapeHTML(c.last_name)}</strong><br/>${escapeHTML(c.address || 'Sin dirección')}</div>`
      );
      const m = new maplibregl.Marker({ element: el }).setLngLat([lng, lat]).setPopup(popup).addTo(this.map);
      this.markers.push(m);
      bounds.extend([lng, lat]);
      hasPoints = true;
    }

    const filteredLocs =
      collectorFilter === 'all' ? locations : locations.filter((l) => l.user_id === collectorFilter);

    for (const loc of filteredLocs) {
      const lat = Number(loc.lat);
      const lng = Number(loc.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

      const isLive = loc.is_live !== undefined ? Boolean(loc.is_live) : now - Number(loc.updated_at || 0) < 20 * 60 * 1000;
      const pinBg = isLive ? '#10B981' : '#64748B';
      const halo = isLive ? 'rgba(16,185,129,0.36)' : 'rgba(100,116,139,0.28)';
      const statusText = isLive ? 'En ruta' : 'Sin señal reciente';

      const el = document.createElement('div');
      el.style.cssText = `width:22px;height:22px;border-radius:50%;background:${pinBg};border:3px solid #fff;box-shadow:0 0 0 6px ${halo};cursor:pointer;`;
      const popup = new maplibregl.Popup({ offset: 16 }).setHTML(
        `<div style="color:#0F172A;font-size:12px;"><strong>${escapeHTML(loc.full_name)}</strong> (@${escapeHTML(loc.username)})<br/><span style="font-weight:700;color:${isLive ? '#047857' : '#B45309'};">${statusText}</span> · ${escapeHTML(relativeTime(loc.updated_at))} (±${Math.round(loc.accuracy || 0)}m)</div>`
      );
      const m = new maplibregl.Marker({ element: el }).setLngLat([lng, lat]).setPopup(popup).addTo(this.map);
      this.markers.push(m);
      this.collectorMarkersMap.set(loc.user_id, { marker: m, lat, lng });
      bounds.extend([lng, lat]);
      hasPoints = true;
    }

    if (hasPoints) {
      try {
        this.map.fitBounds(bounds, { padding: 54, maxZoom: 15, duration: 400 });
      } catch {}
    }
  }
}
