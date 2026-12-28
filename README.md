# Prestafácil SaaS v5 — Cloudflare Workers + D1 + R2

Versión modularizada con las funciones principales de tu app original integradas sobre D1 + R2:
- **Login, Superadmin, Admin de Empresa y Cobrador** con diseño Liquid Glass + modo oscuro OLED.
- **Cobro con modal**, **ticket visual en Canvas** y envío directo por **WhatsApp**.
- **Ficha de cliente** con **calendario interactivo de 24 cuotas (sin domingos)**, **refinanciamiento** y **expediente R2** (fotos/videos con **lightbox**).
- **Emulador de crédito** (24 días), **Mapa MapLibre** para cobrador y admin en vivo, **reasignación de rutas**, **cuadre de caja**, **gastos**, **auditoría** y **exportación CSV**.

## Actualización en tu repo GitHub / Cloudflare
1. Copia el contenido de `prestafacil-cloudflare-v5/` a tu carpeta del repositorio GitHub.
2. Si vienes de v3, corre una sola vez:
   ```bash
   npx wrangler d1 execute prestafacil-db --remote --file=./worker/migration_v4.sql
   ```
3. Haz `git add .`, `git commit -m "feat: prestafacil v5"` y `git push`.
