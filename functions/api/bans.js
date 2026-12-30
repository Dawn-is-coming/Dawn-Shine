// Cloudflare Pages Function —— 封禁名单，路径 /api/bans
// GET    /api/bans             公开：仅返回生效中的封禁
// GET    /api/bans?scope=all   后台：返回全部记录（含已到期）
// POST   /api/bans             后台：新增封禁
// DELETE /api/bans?id=xxx      后台：提前解封 / 删除记录
// DELETE /api/bans?expired=1   后台：清理全部已到期记录
import { json, kvMissing, readBans, writeBans, isExpired, publicView, clip } from '../_lib/bans-store.js';
import { isAuthorized } from '../_lib/auth.js';

export async function onRequest({ request, env }) {
  const method = request.method.toUpperCase();
  if (method === 'GET') return handleList(request, env);

  if (!(await isAuthorized(env, request))) {
    return json({ ok: false, code: 'UNAUTHORIZED', error: '登录已过期，请重新登录后台' }, 401);
  }

  if (method === 'POST') return handleCreate(request, env);
  if (method === 'DELETE') return handleDelete(request, env);
  return json({ ok: false, error: '不支持的请求方法' }, 405);
}

async function handleList(request, env) {
  if (!env.BANS_KV) return kvMissing();

  const url = new URL(request.url);
  const all = url.searchParams.get('scope') === 'all';
  if (all && !(await isAuthorized(env, request))) {
    return json({ ok: false, code: 'UNAUTHORIZED', error: '登录已过期，请重新登录后台' }, 401);
  }

  const list = await readBans(env);
  const now = Date.now();

  if (all) {
    const sorted = list.slice().sort((a, b) => (b.bannedAt || 0) - (a.bannedAt || 0));
    return json({
      ok: true,
      now,
      bans: sorted.map((b) => ({
        ...publicView(b),
        evidence: b.evidence || null,
        operator: b.operator || null,
        expired: isExpired(b, now),
      })),
    });
  }

  // 临时封禁按解封时间升序，永久封禁排在最后
  const active = list
    .filter((b) => !isExpired(b, now))
    .sort((a, b) => (a.expiresAt ?? Number.MAX_SAFE_INTEGER) - (b.expiresAt ?? Number.MAX_SAFE_INTEGER));

  return json({ ok: true, now, bans: active.map(publicView) });
}

async function handleCreate(request, env) {
  if (!env.BANS_KV) return kvMissing();

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: '请求内容不是合法 JSON' }, 400);
  }

  const player = clip(body.player, 32);
  const reason = clip(body.reason, 160);
  if (!player) return json({ ok: false, error: '请填写玩家名称' }, 400);
  if (!reason) return json({ ok: false, error: '请填写封禁原因' }, 400);

  const now = Date.now();
  let expiresAt = null;

  if (!body.permanent) {
    if (body.expiresAt != null && body.expiresAt !== '') {
      const ts = typeof body.expiresAt === 'number' ? body.expiresAt : Date.parse(body.expiresAt);
      if (!Number.isFinite(ts)) return json({ ok: false, error: '解封时间格式不正确' }, 400);
      if (ts <= now) return json({ ok: false, error: '解封时间必须晚于当前时间' }, 400);
      expiresAt = ts;
    } else {
      const hours = Number(body.hours);
      if (!Number.isFinite(hours) || hours < 0.01 || hours > 24 * 365 * 10) {
        return json({ ok: false, error: '封禁时长不正确' }, 400);
      }
      expiresAt = now + Math.round(hours * 3600 * 1000);
    }
  }

  const evidence = clip(body.evidence, 300);
  if (evidence && !/^https?:\/\//i.test(evidence)) {
    return json({ ok: false, error: '证据链接需以 http:// 或 https:// 开头' }, 400);
  }

  const list = await readBans(env);
  const dup = list.find((b) => !isExpired(b, now) && String(b.player).toLowerCase() === player.toLowerCase());
  if (dup) {
    return json({ ok: false, code: 'DUPLICATE', error: `玩家 ${dup.player} 已在封禁名单中，请先解封再重新添加` }, 409);
  }

  const ban = {
    id: crypto.randomUUID(),
    player,
    reason,
    bannedAt: now,
    expiresAt,
    evidence: evidence || null,
    operator: clip(body.operator, 32) || '管理组',
    source: 'manual',
  };

  list.push(ban);
  await writeBans(env, list);

  return json({ ok: true, ban: publicView(ban), message: `已将 ${player} 加入封禁名单` }, 201);
}

async function handleDelete(request, env) {
  if (!env.BANS_KV) return kvMissing();

  const url = new URL(request.url);
  const list = await readBans(env);

  if (url.searchParams.get('expired') === '1') {
    const now = Date.now();
    const kept = list.filter((b) => !isExpired(b, now));
    const removed = list.length - kept.length;
    if (removed) await writeBans(env, kept);
    return json({
      ok: true,
      removed,
      message: removed ? `已清理 ${removed} 条到期记录` : '没有可清理的到期记录',
    });
  }

  const id = url.searchParams.get('id') || '';
  const idx = list.findIndex((b) => b.id === id);
  if (idx === -1) return json({ ok: false, error: '未找到该封禁记录' }, 404);

  const [removed] = list.splice(idx, 1);
  await writeBans(env, list);

  return json({
    ok: true,
    removed: publicView(removed),
    message: `已解除对 ${removed.player} 的封禁`,
  });
}
