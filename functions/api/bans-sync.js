// Cloudflare Pages Function —— 服务器封禁名单同步，路径 /api/bans-sync
// POST { bans: [{ uuid, name, reason, created, expires }] }
//   - expires 为 "forever" / null 表示永久，其余为 "2026-12-30 12:00:00 +0800" 形式
//   - 只对账 source=server 的记录：新增 / 更新 / 删除，后台手动封禁的记录完全不动
// 鉴权：请求头 X-Sync-Secret 与 BAN_SYNC_SECRET（未配置时依次回退 BAN_HOOK_SECRET、ADMIN_PASSWORD）一致，
//       或携带后台登录令牌（方便在管理页粘贴导入）
// GET ?key=xxx 用于自检密钥是否正确
import { json, kvMissing, readBans, writeBans, clip } from '../_lib/bans-store.js';
import { isAuthorized } from '../_lib/auth.js';

const MAX_SYNC = 1000;

export async function onRequest({ request, env }) {
  if (!env.BANS_KV) return kvMissing();

  const method = request.method.toUpperCase();
  if (method === 'GET') {
    const key = new URL(request.url).searchParams.get('key') || '';
    if (!key) return json({ ok: false, error: '不支持的请求方法' }, 405);
    return checkSyncSecret(env, request)
      ? json({ ok: true, message: '同步密钥正确' })
      : json({ ok: false, code: 'UNAUTHORIZED', error: '同步密钥错误' }, 401);
  }
  if (method !== 'POST') {
    return json({ ok: false, error: '不支持的请求方法' }, 405);
  }

  const authorized = (await isAuthorized(env, request)) || (await checkSyncSecret(env, request));
  if (!authorized) {
    return json({ ok: false, code: 'UNAUTHORIZED', error: '同步密钥错误' }, 401);
  }

  const body = await request.json().catch(() => null);
  const incoming = body && Array.isArray(body.bans) ? body.bans : null;
  if (!incoming) return json({ ok: false, error: '请求体缺少 bans 数组' }, 400);
  if (incoming.length > MAX_SYNC) {
    return json({ ok: false, error: `单次同步最多 ${MAX_SYNC} 条` }, 400);
  }

  return applySync(env, incoming);
}

function syncSecret(env) {
  return env.BAN_SYNC_SECRET || env.BAN_HOOK_SECRET || env.ADMIN_PASSWORD || '';
}

function checkSyncSecret(env, request) {
  const secret = syncSecret(env);
  if (!secret) return false;
  const header = request.headers.get('X-Sync-Secret') || '';
  const bearer = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  const query = new URL(request.url).searchParams.get('key') || '';
  return safeEqual(header, secret) || safeEqual(bearer, secret) || safeEqual(query, secret);
}

function safeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// 解析 Java 版封禁时间："2026-12-30 12:00:00 +0800"，无时区按 UTC 处理
function parseJavaDate(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = String(value).trim();
  if (/^forever$/i.test(text)) return null;
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})\s*([+-]\d{4})?$/);
  if (match) {
    const zone = match[7] ? `${match[7].slice(0, 3)}:${match[7].slice(3)}` : 'Z';
    const ts = Date.parse(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${zone}`);
    return Number.isFinite(ts) ? ts : null;
  }
  const ts = Date.parse(text);
  return Number.isFinite(ts) ? ts : null;
}

async function applySync(env, incoming) {
  const now = Date.now();
  const list = await readBans(env);
  const manual = list.filter((b) => b.source !== 'server');
  const synced = list.filter((b) => b.source === 'server');
  const manualNames = new Set(manual.map((b) => String(b.player).toLowerCase()));

  let added = 0;
  let updated = 0;
  const kept = [];
  const keptIds = new Set();
  const seenKeys = new Set();

  for (const raw of incoming) {
    if (!raw || typeof raw !== 'object') continue;
    const name = clip(raw.name ?? raw.player, 32);
    if (!name) continue;

    const uuid = clip(raw.uuid, 64);
    const key = (uuid || name).toLowerCase();
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    // 后台手动封禁优先，避免同一玩家出现两条
    if (manualNames.has(name.toLowerCase())) continue;

    const expiresAt = parseJavaDate(raw.expires ?? raw.expiresAt);
    if (expiresAt !== null && expiresAt <= now) continue; // 已到期，等服务器自行清理
    const bannedAt = parseJavaDate(raw.created ?? raw.bannedAt) ?? now;
    const reason = clip(raw.reason, 160) || '服务器封禁';

    const existing = synced.find(
      (b) => (uuid && b.uuid === uuid) || String(b.player).toLowerCase() === name.toLowerCase(),
    );

    if (existing) {
      if (keptIds.has(existing.id)) continue;
      keptIds.add(existing.id);
      if (
        existing.player !== name ||
        existing.reason !== reason ||
        existing.expiresAt !== expiresAt ||
        existing.bannedAt !== bannedAt ||
        existing.uuid !== (uuid || null)
      ) {
        Object.assign(existing, {
          player: name,
          reason,
          bannedAt,
          expiresAt,
          uuid: uuid || null,
        });
        updated++;
      }
      kept.push(existing);
      continue;
    }

    kept.push({
      id: crypto.randomUUID(),
      player: name,
      reason,
      bannedAt,
      expiresAt,
      uuid: uuid || null,
      source: 'server',
      operator: '服务器同步',
      evidence: null,
    });
    added++;
  }

  const removed = synced.filter((b) => !keptIds.has(b.id)).length;
  const result = manual.concat(kept);

  // 无变化时不写 KV，避免无意义写入
  if (added || updated || removed) await writeBans(env, result);

  return json({
    ok: true,
    added,
    updated,
    removed,
    total: result.length,
    message: `同步完成：新增 ${added}，更新 ${updated}，移除 ${removed}`,
  });
}
