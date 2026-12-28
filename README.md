# Prestafácil SaaS — Microcréditos Diarios y Cobranza en Campo

PWA multi-empresa offline-first sobre **Cloudflare Workers + D1 + R2 privado**, diseñada con estándar visual nativo iOS/Android (**60-30-10 OLED**, tarjetas sólidas de alta legibilidad bajo luz solar y **Liquid Glass** exclusivo en barras flotantes y modales).

## Arquitectura
- **Backend (`worker/`)**: API REST modular en Cloudflare Workers:
  - `worker/index.js`: Enrutador principal, headers de seguridad y fallback a `ASSETS`.
  - `worker/lib/crypto.js`: PBKDF2-SHA256 (100,000 iteraciones) con comparación en tiempo constante y sesiones opacas de 256 bits almacenadas con SHA-256 en D1.
  - `worker/routes/auth.js`: Bootstrap de superadmin, login, logout y verificación de sesión.
  - `worker/routes/super.js`: CRUD de empresas, suspensión instantánea (revocando sesiones), límites de cobradores y R2, gestión de admins y métricas globales SaaS.
  - `worker/routes/admin.js`: Resumen ejecutivo, morosidad y alertas, mapa en vivo, cartera con reasignación individual/masiva, gestión de cobradores, cuadre de caja, gastos, auditoría paginada y exportación CSV/PDF.
  - `worker/routes/app.js`: Operación de cobrador y admin con aislamiento estricto por `company_id`, idempotencia por `mutation_id` (índice `UNIQUE` en D1), historial paginado y entrega privada de media en R2 con soporte `Range`.
- **Frontend (`public/`)**: ES Modules sin frameworks pesados, IndexedDB offline-first con cola de mutaciones idempotentes, MapLibre GL + OSRM (pantalla completa, brújula, Wake Lock, recálculo >45m, guía por voz), dictado por voz (`SpeechRecognition`), compresión de fotos en Canvas antes de subir a R2 y tickets PNG en Canvas con envío unificado por WhatsApp.

## Despliegue GitHub → Cloudflare
`wrangler.toml` conserva los bindings `DB` (`prestafacil-db`) y `MEDIA_BUCKET` (`prestafacil-media`).

1. **Instalación nueva en D1**:
   ```bash
   npx wrangler d1 execute prestafacil-db --remote --file=./worker/schema.sql
   ```
2. **Actualización desde v4/v5 (sin borrar datos)**:
   ```bash
   npx wrangler d1 execute prestafacil-db --remote --file=./worker/migration_v6.sql
   ```
3. **Configurar secreto de bootstrap inicial** (solo para crear el primer superadmin):
   ```bash
   npx wrangler secret put BOOTSTRAP_SECRET
   ```
4. Haz `git push` a tu repositorio conectado a Cloudflare Workers para despliegue automático.
