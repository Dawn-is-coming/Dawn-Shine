// Cloudflare Pages Function —— 后台登录，路径 /api/admin-login
// 需要在 Pages 项目中配置环境变量 ADMIN_PASSWORD
import { json } from '../_lib/bans-store.js';
import { issueToken, TOKEN_TTL_MS, authSecret } from '../_lib/auth.js';

export async function onRequestPost({ request, env }) {
  if (!authSecret(env)) {
    return json({ ok: false, error: '未配置 ADMIN_PASSWORD 环境变量' }, 500);
  }

  const body = await request.json().catch(() => null);
  const password = body && typeof body.password === 'string' ? body.password : '';
  if (!password) return json({ ok: false, error: '请输入管理密码' }, 400);

  if (password !== env.ADMIN_PASSWORD) {
    await new Promise((resolve) => setTimeout(resolve, 600)); // 轻微延迟，降低暴力尝试
    return json({ ok: false, error: '管理密码错误' }, 401);
  }

  return json({ ok: true, token: await issueToken(env), expiresIn: TOKEN_TTL_MS });
}
