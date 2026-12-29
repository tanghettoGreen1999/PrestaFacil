# Prestafácil SaaS (`v1.1.0`) — Microcréditos Diarios y Cobranza en Campo

PWA multi-empresa offline-first sobre **Cloudflare Workers + D1 + R2 privado**, compilada con **Vite + Tailwind CSS v4** (sin CDNs bloqueantes en producción).

## Arquitectura Modular

- **Frontend (`index.html`, `src/`, `public/`)**:
  - **Vite + Tailwind CSS v4 compilado**: CSS precompilado (`src/styles/tailwind.css`, `app.css`, `roles.css`), `lucide` empaquetado localmente y `maplibre-gl` cargado de forma diferida (`lazy-load`) al abrir vistas de mapa.
  - **`src/lib/`**: Módulos compartidos (`peru-dates.js` UTC-5 unificado, `utils.js`, `idb.js` con conexión cacheada, `platform-adapter.js`, `cf-bridge.js`, `icons.js`, `maplibre-loader.js`).
  - **`src/collector/`**: Operación de campo de cobradores, agenda diaria, préstamos, pagos, recibos PNG, mapa GPS + OSRM.
  - **`src/roles/`**: Autenticación, bloqueo por PIN (4–6 dígitos) + biometría, panel Admin Empresa y panel Superadmin (Cuadre de Caja eliminado).
  - **`public/`**: Activos PWA estáticos (`manifest.json`, `version.json`, `sw.js` con límite LRU de tiles offline e iconos).
- **Backend (`worker/`)**:
  - `worker/index.js`: Enrutador REST, lista blanca CORS, cabeceras de seguridad (`CSP`, `HSTS`, `X-Frame-Options`) en API y assets, y **Cron Trigger horario** para purga de sesiones expiradas e historial GPS.
  - `worker/routes/auth.js`: Bootstrap atómico con comparación en tiempo constante, bloqueo por fuerza bruta en login, verificación atómica de PIN y sesiones `HttpOnly`.
  - `worker/routes/super.js`: CRUD multi-empresa con selector de ciudad, consultas agregadas sin subconsultas N+1 y eliminación segura D1->R2 en lote.
  - `worker/routes/admin.js`: Resumen ejecutivo (solo préstamos aprobados y gastos reales), morosidad, mapa en vivo (CTE `ROW_NUMBER()`), ficha de cobrador, papelera recuperable, exportación CSV protegida contra inyección de fórmulas e importador JSON por lotes.
  - `worker/routes/app.js`: Operación de cobrador/admin con RBAC estricto, pagos y refinanciaciones atómicas en D1, validación de magic bytes + `CSP: sandbox` en media R2 y recorrido GPS preciso.

## Desarrollo, Pruebas y Despliegue

```bash
# Instalar dependencias
npm install

# Desarrollo local (Vite + proxy /api -> wrangler dev en :8787)
npm run dev

# Compilar frontend para producción (genera ./dist)
npm run build

# Ejecutar pruebas unitarias y verificación sintáctica del Worker
npm test
npm run check:worker
```

## Base de Datos D1

1. **Instalación nueva en D1**:
   ```bash
   npx wrangler d1 execute prestafacil-db --remote --file=./worker/schema.sql
   ```
2. **Actualización desde v1.0.0.6+ a v1.1.0** (crea tablas GPS faltantes, columnas de seguridad, índices críticos y elimina `cash_closures`):
   ```bash
   npx wrangler d1 execute prestafacil-db --remote --file=./worker/migration_v1_0_0_7.sql
   ```
3. **Configurar secreto de bootstrap inicial**:
   ```bash
   npx wrangler secret put BOOTSTRAP_SECRET
   ```
4. **Compilar y desplegar**:
   ```bash
   npm run build
   npx wrangler deploy
   ```
