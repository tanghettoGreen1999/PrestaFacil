/**
 * PRESTAFÁCIL SAAS v1.1.0 — CLOUDFLARE WORKER ENTRYPOINT
 * Modular REST API | Multi-Tenant D1 | Private R2 | PBKDF2-100k + SHA-256 Sessions + Cron Maintenance
 */

import {
  json,
  unauthorized,
  notFound,
  resolveCorsHeaders,
  applyAssetSecurityHeaders,
} from './lib/http.js';
import { getSession, runScheduledMaintenance } from './lib/db.js';
import { handlePublicAuthRoutes, handleProtectedAuthRoutes } from './routes/auth.js';
import { handleSuperRoutes } from './routes/super.js';
import { handleAdminRoutes } from './routes/admin.js';
import { handleAppRoutes } from './routes/app.js';

function attachCors(response, corsHeaders) {
  if (!corsHeaders || Object.keys(corsHeaders).length === 0) return response;
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(corsHeaders)) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    const corsHeaders = resolveCorsHeaders(request, env);

    if (method === 'OPTIONS' && path.startsWith('/api/')) {
      return new Response(null, {
        status: 204,
        headers: {
          ...corsHeaders,
          'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type,Authorization,X-Client-Platform',
          'Access-Control-Max-Age': '86400',
        },
      });
    }

    if (!path.startsWith('/api/')) {
      const assetRes = await env.ASSETS.fetch(request);
      return applyAssetSecurityHeaders(assetRes, url);
    }

    try {
      // Public auth endpoints (bootstrap, login, logout)
      const publicRes = await handlePublicAuthRoutes(path, method, request, env);
      if (publicRes) return attachCors(publicRes, corsHeaders);

      // Authenticate opaque session token (HttpOnly cookie or Bearer for native apps)
      const session = await getSession(request, env);
      if (!session) return attachCors(unauthorized(), corsHeaders);

      // Protected endpoints by domain
      const authRes = await handleProtectedAuthRoutes(path, method, request, env, session);
      if (authRes) return attachCors(authRes, corsHeaders);

      const superRes = await handleSuperRoutes(path, method, request, env, session);
      if (superRes) return attachCors(superRes, corsHeaders);

      const adminRes = await handleAdminRoutes(path, method, request, env, session);
      if (adminRes) return attachCors(adminRes, corsHeaders);

      const appRes = await handleAppRoutes(path, method, request, env, session);
      if (appRes) return attachCors(appRes, corsHeaders);

      return attachCors(notFound('Endpoint API no encontrado.'), corsHeaders);
    } catch (err) {
      console.error('[Prestafacil Worker Error]', path, err);
      return attachCors(json({ ok: false, error: 'Error interno del servidor' }, 500), corsHeaders);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduledMaintenance(env));
  },
};
