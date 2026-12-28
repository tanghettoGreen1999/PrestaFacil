# Prestafácil — Cloudflare Native v3 (Multi-Tenant SaaS)

Arquitectura sin Firestore usando **Cloudflare Workers + D1 + R2** con 3 roles:
- `superadmin`: crea/suspende empresas y administra sus usuarios `admin`.
- `admin`: ve KPIs de su empresa, rendimiento por cobrador y gestiona cobradores (crear, cambiar clave, desactivar).
- `collector`: pestañas **Agenda Hoy**, **Clientes** (crear + subir fotos/videos a R2), **Préstamos** (24 días sin domingos) y **Pagos**.

## Despliegue en Cloudflare

1. `npx wrangler d1 create prestafacil-db` (pega el `database_id` en `wrangler.toml`)
2. `npx wrangler d1 execute prestafacil-db --remote --file=./worker/schema.sql`
3. `npx wrangler r2 bucket create prestafacil-media`
4. `npx wrangler secret put BOOTSTRAP_SECRET`
5. `npx wrangler deploy`
6. Crear superadmin inicial (una sola vez):
   ```bash
   curl -X POST https://TU-DOMINIO.workers.dev/api/auth/bootstrap \
     -H "Content-Type: application/json" \
     -d '{"secret":"TU_BOOTSTRAP_SECRET","username":"superadmin","password":"TuPasswordSegura123","fullName":"Dueño SaaS"}'
   ```
