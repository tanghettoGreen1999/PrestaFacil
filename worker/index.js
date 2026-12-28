/**
 * PRESTAFÁCIL SAAS — CLOUDFLARE WORKER ENTRYPOINT
 * Modular REST API | Multi-Tenant D1 | Private R2 | PBKDF2-100k + SHA-256 Sessions
 */

import { json, unauthorized, notFound } from './lib/http.js';
import { getSession } from './lib/db.js';
import { handlePublicAuthRoutes, handleProtectedAuthRoutes } from './routes/auth.js';
import { handleSuperRoutes } from './routes/super.js';
import { handleAdminRoutes } from './routes/admin.js';
import { handleAppRoutes } from './routes/app.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    // CORS preflight for API routes
    if (method === 'OPTIONS' && path.startsWith('/api/')) {
      const origin = request.headers.get('Origin') || '';
      return new Response(null, {
        status: 204,
        headers: {
          ...(origin ? { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Credentials': 'true' } : {}),
          'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type,Authorization',
          'Access-Control-Max-Age': '86400',
        },
      });
    }

    // Serve static PWA assets for all non-API paths
    if (!path.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }

    try {
      // Public auth endpoints (bootstrap, login, logout)
      const publicRes = await handlePublicAuthRoutes(path, method, request, env);
      if (publicRes) return publicRes;

      // Authenticate opaque session token (Bearer or HttpOnly cookie)
      const session = await getSession(request, env);
      if (!session) return unauthorized();

      // Protected endpoints by domain
      const authRes = await handleProtectedAuthRoutes(path, method, session);
      if (authRes) return authRes;

      const superRes = await handleSuperRoutes(path, method, request, env, session);
      if (superRes) return superRes;

      const adminRes = await handleAdminRoutes(path, method, request, env, session);
      if (adminRes) return adminRes;

      const appRes = await handleAppRoutes(path, method, request, env, session);
      if (appRes) return appRes;

      return notFound('Endpoint API no encontrado.');
    } catch (err) {
      console.error('[Prestafacil Worker Error]', path, err);
      return json({ ok: false, error: 'Error interno del servidor' }, 500);
    }
  },
};
