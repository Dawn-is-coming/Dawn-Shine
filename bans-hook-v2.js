// Cloudflare Pages Function —— LibertyBans webhook 接收端，路径 /api/bans-hook
// 在 plugins/LibertyBans/addons/webhook.yml 里把 webhook-url 指向本接口：
//   https://<站点域名>/api/bans-hook?key=<BAN_HOOK_SECRET 或后台密码>
// 支持 LibertyBans 发来的 key=value|... 文本，也兼容 JSON。
import { json, kvMissing, readBans, writeBans, clip } from '../_lib/bans-store.js';

export async function onRequest({ request, env }) {
  const method = request.method.toUpperCase();
  if (!env.BANS_KV) return kvMissing();

  const secret = env.BAN_HOOK_SECRET || env.BAN_SYNC_SECRET || env.ADMIN_PASSWORD || '';
  if (!secret) return json({ ok: false, error: '未配置 BAN_HOOK_SECRET' }, 500);

  const provided = new URL(request.url).searchParams.get('key') || request.headers.get('X-Hook-Secret') || '';

  // GET 带 key 用于自检：直接浏览器打开就能确认密钥是否正确
  if (method === 'GET') {
    if (!provided) return json({ ok: false, error: '不支持的请求方法' }, 405);
    return safeEqual(provided, secret)
      ? json({ ok: true, message: '接口已就绪，密钥正确' })
      : json({ ok: false, error: '同步密钥错误' }, 401);
  }
  if (method !== 'POST') {
    return json({ ok: false, error: '不支持的请求方法' }, 405);
  }

  const raw = await request.text();
  const data = parsePayload(raw);
  const action = String(data.action || '').toLowerCase();
  console.log('[bans-hook] action=' + action + ' type=' + data.type + ' player=' + (data.player || data.victim) + ' duration=' + data.duration + ' len=' + raw.length);

  if (!safeEqual(provided, secret)) return json({ ok: false, error: '同步密钥错误' }, 401);
  if (!action) return json({ ok: false, error: '缺少 action 字段' }, 400);

  return action === 'pardon' ? handlePardon(env, data) : handlePunish(env, data);
}

function safeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// LibertyBans 的 json-payload 会把占位符直接替换成文本，遇到引号会破坏 JSON，
// 所以推荐用 key=value 竖线分隔的格式；这里两种都能解析。
function parsePayload(raw) {
  const text = (raw || '').trim();
  if (!text) return {};

  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // 继续按 key=value 解析
    }
  }

  const out = {};
  let lastKey = null;
  for (const part of text.split('|')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      const key = part.slice(0, eq).trim();
      if (/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(key)) {
        out[key] = part.slice(eq + 1);
        lastKey = key;
        continue;
      }
    }
    if (lastKey) out[lastKey] += '|' + part;
  }
  return out;
}

// LibertyBans 默认日期格式 dd/MM/yyyy kk:mm（服务器时区）。
// 默认按东八区解释，可用环境变量 BAN_HOOK_UTC_OFFSET 调整（如 UTC 填 0）。
function parseHookDate(value, offsetHours) {
  if (value == null || value === '') return undefined;
  const text = String(value).trim();
  if (!/\d/.test(text)) return null; // permanent / 永久 / never

  let match = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})[ ,]+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (match) {
    return toTimestamp(+match[3], +match[2], +match[1], +match[4], +match[5], +(match[6] || 0), offsetHours);
  }
  match = text.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?/);
  if (match) {
    return toTimestamp(+match[1], +match[2], +match[3], +match[4], +match[5], +(match[6] || 0), offsetHours);
  }
  match = text.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})[ ,]+(\d{1,2}):(\d{2})/);
  if (match) {
    return toTimestamp(+match[3], +match[2], +match[1], +match[4], +match[5], 0, offsetHours);
  }
  const ts = Date.parse(text);
  return Number.isFinite(ts) ? ts : null;
}

function toTimestamp(y, mo, d, h, mi, s, offsetHours) {
  const ts = Date.UTC(y, mo - 1, d, h - offsetHours, mi, s);
  return Number.isFinite(ts) ? ts : null;
}

function matchesPlayer(ban, player, uuid) {
  if (uuid && ban.uuid === uuid) return true;
  return String(ban.player).toLowerCase() === player.toLowerCase();
}

// 解析 LibertyBans %DURATION% 的显示值，如 "1 day"、"2 hours 30 minutes"、"1天2小时"、"permanent"
// 返回 null 表示永久，undefined 表示无法识别，数字表示毫秒
const DURATION_UNITS = {
  s: 1000, sec: 1000, secs: 1000, second: 1000, seconds: 1000,
  m: 60000, min: 60000, mins: 60000, minute: 60000, minutes: 60000,
  h: 3600000, hr: 3600000, hrs: 3600000, hour: 3600000, hours: 3600000,
  d: 86400000, day: 86400000, days: 86400000,
  w: 604800000, week: 604800000, weeks: 604800000,
  mo: 2592000000, mon: 2592000000, month: 2592000000, months: 2592000000,
  y: 31536000000, year: 31536000000, years: 31536000000,
  '秒': 1000, '分钟': 60000, '分': 60000, '小时': 3600000, '时': 3600000,
  '天': 86400000, '日': 86400000, '周': 604800000, '星期': 604800000,
  '个月': 2592000000, '月': 2592000000, '年': 31536000000
};

function parseDurationMs(value) {
  if (value == null) return undefined;
  const text = String(value).trim();
  if (!text) return undefined;
  if (/permanent|forever|never|永久|永封|不解除|无限期/i.test(text)) return null;

  const re = /(\d+(?:\.\d+)?)\s*(seconds?|secs?|sec|minutes?|mins?|min|hours?|hrs?|hr|days?|weeks?|months?|mons?|mon|years?|年|个月|月|周|星期|天|日|小时|时|分钟|分|秒|secs?|s|m|h|d|w|y|mo)/gi;
  let total = 0;
  let matched = false;
  let match;
  while ((match = re.exec(text)) !== null) {
    const unit = DURATION_UNITS[match[2].toLowerCase()];
    if (!unit) continue;
    total += parseFloat(match[1]) * unit;
    matched = true;
  }
  return matched ? Math.round(total) : undefined;
}

async function handlePunish(env, data) {
  const type = String(data.type || 'BAN').toUpperCase();
  if (type !== 'BAN') return json({ ok: true, ignored: true, reason: '非封禁类型：' + type });

  const player = clip(data.player ?? data.victim, 32);
  if (!player) return json({ ok: false, error: '缺少玩家名称' }, 400);
  const uuid = clip(data.uuid ?? data.victim_id, 64) || null;
  const reason = clip(data.reason, 160) || '服务器封禁';
  const operator = clip(data.operator, 32) || 'LibertyBans';

  const offset = Number.isFinite(Number(env.BAN_HOOK_UTC_OFFSET)) ? Number(env.BAN_HOOK_UTC_OFFSET) : 8;
  const now = Date.now();
  // 1.2.0+ 的 webhook 会提供 start/end 时间；1.1.x 只有 %DURATION%，用收到事件的时刻加时长推算
  let expiresAt = parseHookDate(data.end ?? data.expires ?? data.end_date, offset);
  if (expiresAt === undefined) {
    const duration = parseDurationMs(data.duration);
    if (duration !== undefined) expiresAt = duration === null ? null : now + duration;
  }
  const bannedAt = parseHookDate(data.start, offset) ?? now;

  const list = await readBans(env);
  const existing = list.find((b) => matchesPlayer(b, player, uuid));

  if (existing && existing.source !== 'libertybans') {
    return json({
      ok: true,
      ignored: true,
      reason: existing.source === 'server' ? '已有服务器文件同步记录' : '后台已有手动封禁，保持手动记录',
    });
  }

  if (expiresAt != null && expiresAt <= now) {
    if (existing && existing.source === 'libertybans') {
      await writeBans(env, list.filter((b) => b !== existing));
    }
    return json({ ok: true, ignored: true, reason: '封禁已到期' });
  }

  if (existing) {
    existing.player = player;
    existing.reason = reason;
    existing.bannedAt = bannedAt;
    existing.expiresAt = expiresAt ?? null;
    existing.uuid = uuid;
    existing.operator = operator;
    existing.source = 'libertybans';
  } else {
    list.push({
      id: crypto.randomUUID(),
      player,
      reason,
      bannedAt,
      expiresAt: expiresAt ?? null,
      uuid,
      source: 'libertybans',
      operator,
      evidence: null,
    });
  }

  await writeBans(env, list);
  return json({
    ok: true,
    updated: Boolean(existing),
    ban: { player, reason, expiresAt: expiresAt ?? null },
    message: `${player} 已同步到封禁名单`,
  });
}

async function handlePardon(env, data) {
  const type = String(data.type || 'BAN').toUpperCase();
  if (type !== 'BAN') return json({ ok: true, ignored: true, reason: '非封禁类型：' + type });

  const player = clip(data.player ?? data.victim, 32);
  const uuid = clip(data.uuid ?? data.victim_id, 64) || null;
  if (!player && !uuid) return json({ ok: false, error: '缺少玩家信息' }, 400);

  const list = await readBans(env);
  const next = list.filter((b) => !(b.source === 'libertybans' && matchesPlayer(b, player, uuid)));
  const removed = list.length - next.length;
  if (removed) await writeBans(env, next);

  return json({
    ok: true,
    removed,
    message: removed ? `${player || uuid} 已解封并从名单移除` : '没有需要移除的封禁记录',
  });
}
