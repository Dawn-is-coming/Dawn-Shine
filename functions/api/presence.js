/**
 * POST /api/presence  —— Paper 插件 DawnPresence 推送在线名单
 * GET  /api/presence?date=YYYY-MM-DD —— 读取某一天的快照
 * GET  /api/presence?days=7          —— 一次读取最近 N 天（1~7），减少请求数
 *
 * 存储：KV 绑定变量名 PRESENCE，一天一个 key，值为按时间升序的槽位数组。
 *      一天 288 格（每 5 分钟一格），同一格覆盖写，只留最后一次。
 *
 * 请求体：{"t":1767259200,"online":2,"max":100,"names":["Alice","Bob"]}
 * 返回：  {"ok":true,"date":"2027-01-01","count":12}
 *        {"ok":true,"days":[{"date":"2027-01-02","slots":[...]}, ...]}
 *        KV 未绑定时 {"ok":false,"reason":"no-kv"}
 */

const SLOT_SECONDS = 300;              // 5 分钟一格
const SLOTS_PER_DAY = 288;             // 24h * 12
const KEEP_TTL = 60 * 60 * 24 * 8;     // 存 8 天，覆盖「最近 7 天」回看
const BEIJING_OFFSET = 8 * 60 * 60 * 1000;
const MAX_NAMES = 200;
const MAX_NAME_LEN = 32;
const RANGE_MAX = 7;

export async function onRequest(context) {
  const { request, env } = context;
  const method = (request.method || 'GET').toUpperCase();

  // 插件和页面同源，实际用不到 CORS；留着方便本地调试
  if (method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  // 没绑 KV 时插件能据此明确提示「网站端没绑定 KV」
  if (!env || !env.PRESENCE) {
    return json({ ok: false, reason: 'no-kv' }, 200);
  }

  try {
    if (method === 'POST') return await handlePost(request, env);
    if (method === 'GET') return await handleGet(request, env);
    return json({ ok: false, reason: 'method-not-allowed' }, 405);
  } catch (err) {
    return json({ ok: false, reason: 'error', message: String((err && err.message) || err) }, 500);
  }
}

/* ---------------------------------------------------------------- POST */

async function handlePost(request, env) {
  const expected = (env.PRESENCE_TOKEN || '').trim();
  if (expected && (request.headers.get('x-dawn-token') || '') !== expected) {
    return json({ ok: false, reason: 'bad-token' }, 401);
  }

  let body;
  try {
    body = await request.json();
  } catch (e) {
    return json({ ok: false, reason: 'bad-json' }, 400);
  }
  if (!body || typeof body !== 'object') {
    return json({ ok: false, reason: 'bad-json' }, 400);
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const t = toInt(body.t, nowSec);
  // 服务器时钟离谱时以云端时间为准，避免把数据写进错误的日期
  const ts = Math.abs(nowSec - t) > 6 * 3600 ? nowSec : t;

  const slot = {
    t: ts,
    online: Math.max(0, toInt(body.online, 0)),
    max: Math.max(0, toInt(body.max, 0)),
    names: toNames(body.names)
  };

  const date = beijingDay(ts * 1000);
  const key = 'presence:' + date;
  const slots = await readSlots(env, key);

  // 同格覆盖：用 5 分钟对齐的时间片去重，保留真正的推送时间戳
  const slotIndex = Math.floor(ts / SLOT_SECONDS);
  const kept = slots.filter((s) => Math.floor(toInt(s && s.t, 0) / SLOT_SECONDS) !== slotIndex);
  kept.push(slot);
  kept.sort((a, b) => toInt(a.t, 0) - toInt(b.t, 0));
  const trimmed = kept.slice(-SLOTS_PER_DAY);

  await putSlots(env, key, JSON.stringify(trimmed));

  return json({ ok: true, date, count: trimmed.length });
}

/* ---------------------------------------------------------------- GET */

async function handleGet(request, env) {
  const url = new URL(request.url);
  const range = toInt(url.searchParams.get('days'), 0);

  // 批量模式：一次返回 N 天，页面只需 1 个请求
  if (range > 0) {
    const today = beijingDay(Date.now());
    const dates = [];
    for (let i = 0; i < Math.min(range, RANGE_MAX); i++) dates.push(shiftDay(today, -i));
    const days = await Promise.all(dates.map(async (date) => ({
      date,
      slots: await readSlots(env, 'presence:' + date)
    })));
    return json({ ok: true, today, days });
  }

  const raw = url.searchParams.get('date') || '';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : beijingDay(Date.now());
  const slots = await readSlots(env, 'presence:' + date);
  return json({ ok: true, date, slots });
}

/* ---------------------------------------------------------------- 工具 */

async function readSlots(env, key) {
  const raw = await env.PRESENCE.get(key);
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    return [];
  }
}

// KV 同键写入有频率限制，偶发失败时重试一次再放弃
async function putSlots(env, key, value) {
  try {
    await env.PRESENCE.put(key, value, { expirationTtl: KEEP_TTL });
  } catch (e) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    await env.PRESENCE.put(key, value, { expirationTtl: KEEP_TTL });
  }
}

function beijingDay(ms) {
  const d = new Date(ms + BEIJING_OFFSET);
  const p = (n) => (n < 10 ? '0' + n : String(n));
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
}

// 'YYYY-MM-DD' 平移 delta 天（按北京时间）
function shiftDay(date, delta) {
  const p = String(date).split('-');
  const ms = Date.UTC(toInt(p[0], 1970), toInt(p[1], 1) - 1, toInt(p[2], 1)) + delta * 86400000;
  return beijingDay(ms - BEIJING_OFFSET);
}

function toInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.floor(n) : fallback;
}

function toNames(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((n) => typeof n === 'string' && n)
    .map((n) => n.slice(0, MAX_NAME_LEN))
    .slice(0, MAX_NAMES);
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Dawn-Token'
  };
}

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders()
    }
  });
}
