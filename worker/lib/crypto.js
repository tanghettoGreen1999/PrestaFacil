/**
 * Cryptographic primitives for Prestafácil SaaS
 * PBKDF2-SHA256 (100,000 iterations) + SHA-256 opaque session tokens + constant-time comparisons
 */

export const PBKDF2_ITERATIONS = 100000;
export const MAX_PBKDF2_ITERATIONS = 250000;
export const MAX_PASSWORD_LENGTH = 128;
export const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 7; // 7 days

// Static dummy PBKDF2 hash used to equalize timing when a login username does not exist
export const DUMMY_PBKDF2_HASH =
  'pbkdf2$100000$00112233445566778899aabbccddeeff$0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

export function toHex(buf) {
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function fromHex(hex) {
  if (!hex || hex.length % 2 !== 0) return new Uint8Array(0);
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

export function makeId(prefix = 'id') {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text)));
  return toHex(digest);
}

export async function timingSafeEqualStr(a, b) {
  const [ha, hb] = await Promise.all([sha256Hex(String(a ?? '')), sha256Hex(String(b ?? ''))]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) {
    diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  }
  return diff === 0;
}

export async function hashPassword(password) {
  const pwd = String(password || '');
  if (pwd.length > MAX_PASSWORD_LENGTH) {
    throw new Error('Password exceeds maximum allowed length');
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(pwd),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    key,
    256
  );
  return `pbkdf2$${PBKDF2_ITERATIONS}$${toHex(salt)}$${toHex(bits)}`;
}

export async function verifyPassword(password, storedHash) {
  const pwd = String(password || '');
  if (!pwd || pwd.length > MAX_PASSWORD_LENGTH) return false;
  if (!storedHash || !storedHash.startsWith('pbkdf2$')) return false;
  const parts = storedHash.split('$');
  if (parts.length !== 4) return false;
  const iter = parseInt(parts[1], 10);
  if (!Number.isFinite(iter) || iter < 10000 || iter > MAX_PBKDF2_ITERATIONS) return false;
  const salt = fromHex(parts[2]);
  const expectedHex = parts[3];
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(pwd),
    { name: 'PBKDF2' },
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: iter, hash: 'SHA-256' },
    key,
    256
  );
  const actualHex = toHex(bits);
  if (actualHex.length !== expectedHex.length) return false;
  let diff = 0;
  for (let i = 0; i < actualHex.length; i++) {
    diff |= actualHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
  }
  return diff === 0;
}

export function extractToken(request) {
  const auth = request.headers.get('Authorization') || '';
  if (auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  const cookie = request.headers.get('Cookie') || '';
  const match = cookie.match(/(?:^|;\s*)pf_session=([^;]+)/);
  return match ? decodeURIComponent(match[1].trim()) : null;
}

export function buildSessionCookie(request, rawToken, maxAgeSec) {
  const isHttps = request.url.startsWith('https://');
  const secureFlag = isHttps ? '; Secure' : '';
  return `pf_session=${encodeURIComponent(rawToken)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secureFlag}`;
}
