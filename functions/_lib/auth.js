// 后台登录令牌 —— HMAC-SHA256 签名，无状态，无需额外存储
// 密钥优先取 ADMIN_SESSION_SECRET，否则退回 ADMIN_PASSWORD
// 令牌长期有效（10 年），后台登录一次后无需反复输入密码
const TOKEN_TTL = 10 * 365 * 24 * 60 * 60 * 1000;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(bytes) {
  let str = '';
  for (let i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
  return btoa(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value) {
  const bin = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function authSecret(env) {
  return env.ADMIN_SESSION_SECRET || env.ADMIN_PASSWORD || '';
}

async function sign(secret, data) {
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
  return toBase64Url(new Uint8Array(sig));
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function issueToken(env) {
  const secret = authSecret(env);
  if (!secret) throw new Error('AUTH_UNCONFIGURED');
  const payload = toBase64Url(encoder.encode(JSON.stringify({
    exp: Date.now() + TOKEN_TTL,
    n: crypto.randomUUID(),
  })));
  return payload + '.' + await sign(secret, payload);
}

export async function isAuthorized(env, request) {
  const secret = authSecret(env);
  if (!secret) return false;

  const header = request.headers.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const dot = token.indexOf('.');
  if (dot < 1) return false;

  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = await sign(secret, payload);
  if (!safeEqual(sig, expected)) return false;

  try {
    const data = JSON.parse(decoder.decode(fromBase64Url(payload)));
    return typeof data.exp === 'number' && data.exp > Date.now();
  } catch {
    return false;
  }
}

export const TOKEN_TTL_MS = TOKEN_TTL;
