// 封禁名单存储层 —— Cloudflare KV
// 绑定要求：KV 命名空间变量名 BANS_KV
const KEY = 'bans:v1';

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

export function kvMissing() {
  return json({
    ok: false,
    code: 'KV_UNBOUND',
    error: '封禁名单存储未配置：请在 Pages 项目中绑定 KV 命名空间 BANS_KV',
  }, 503);
}

export async function readBans(env) {
  if (!env.BANS_KV) return [];
  const raw = await env.BANS_KV.get(KEY);
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export async function writeBans(env, list) {
  await env.BANS_KV.put(KEY, JSON.stringify(list));
}

export function isExpired(ban, now = Date.now()) {
  return typeof ban.expiresAt === 'number' && ban.expiresAt <= now;
}

// 对外只暴露必要的字段，证据链接与操作人不进入公开名单
export function publicView(ban) {
  return {
    id: ban.id,
    player: ban.player,
    reason: ban.reason,
    bannedAt: ban.bannedAt,
    expiresAt: typeof ban.expiresAt === 'number' ? ban.expiresAt : null,
    permanent: typeof ban.expiresAt !== 'number',
    source: ban.source === 'server' || ban.source === 'libertybans' ? ban.source : 'manual',
  };
}

// 去掉控制字符、首尾空白并截断，避免脏数据写进名单
export function clip(value, max) {
  return String(value == null ? '' : value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, max);
}
