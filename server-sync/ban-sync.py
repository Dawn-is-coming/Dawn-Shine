#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Dawn Shine · 黎明初露 —— 服务器封禁自动同步脚本

作用：
  读取 Minecraft 服务端的 banned-players.json，定时推送到网站后台。
  服务器里新封禁的玩家会自动出现在前台名单；服务器里解封后自动移出。
  后台手动添加的封禁记录不受影响。

依赖：仅 Python 3 标准库，无需 pip 安装。

使用前修改下面的配置（也可用环境变量覆盖）：
  BAN_SYNC_SERVER_DIR  服务端根目录（含 banned-players.json）
  BAN_SYNC_API         同步接口，默认 https://dawnshine.pages.dev/api/bans-sync
  BAN_SYNC_SECRET      同步密钥（Cloudflare 环境变量 BAN_SYNC_SECRET，未设置时用 ADMIN_PASSWORD）
  BAN_SYNC_INTERVAL    同步间隔秒数，默认 30

运行方式：
  常驻：python3 ban-sync.py
  一次：python3 ban-sync.py --once
  后台：nohup python3 ban-sync.py > ban-sync.log 2>&1 &
  定时：*/1 * * * * python3 /path/ban-sync.py --once
"""

import json
import os
import sys
import time
import urllib.error
import urllib.request

SERVER_DIR = os.environ.get('BAN_SYNC_SERVER_DIR', '/home/container')
API_URL = os.environ.get('BAN_SYNC_API', 'https://dawnshine.pages.dev/api/bans-sync')
SYNC_SECRET = os.environ.get('BAN_SYNC_SECRET', 'change-me')
INTERVAL = int(os.environ.get('BAN_SYNC_INTERVAL', '30'))

BAN_FILE = os.path.join(SERVER_DIR, 'banned-players.json')


def log(message):
    print(time.strftime('[%Y-%m-%d %H:%M:%S] ') + message, flush=True)


def load_bans():
    """读取封禁文件；文件不存在或格式不对时返回 None（避免误清空网站名单）"""
    if not os.path.isfile(BAN_FILE):
        return None
    with open(BAN_FILE, 'r', encoding='utf-8-sig') as handle:
        data = json.load(handle)
    if not isinstance(data, list):
        return None

    bans = []
    for item in data:
        if not isinstance(item, dict):
            continue
        name = str(item.get('name') or '').strip()
        if not name:
            continue
        bans.append({
            'uuid': item.get('uuid') or '',
            'name': name,
            'reason': item.get('reason') or '服务器封禁',
            'created': item.get('created') or '',
            'expires': item.get('expires') or 'forever',
        })
    return bans


def push(bans):
    body = json.dumps({'bans': bans}, ensure_ascii=False).encode('utf-8')
    request = urllib.request.Request(API_URL, data=body, method='POST', headers={
        'Content-Type': 'application/json; charset=utf-8',
        'X-Sync-Secret': SYNC_SECRET,
    })
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.loads(response.read().decode('utf-8'))


def sync_once():
    try:
        bans = load_bans()
    except (OSError, ValueError) as error:
        log('读取 %s 失败：%s' % (BAN_FILE, error))
        return False

    if bans is None:
        log('未找到有效的 %s，本次跳过（避免误清空名单）' % BAN_FILE)
        return False

    try:
        result = push(bans)
    except urllib.error.HTTPError as error:
        try:
            detail = error.read().decode('utf-8')
        except Exception:
            detail = ''
        log('同步失败 HTTP %s：%s' % (error.code, detail))
        return False
    except Exception as error:
        log('同步失败：%s' % error)
        return False

    if result.get('ok'):
        log('同步成功：服务器 %d 条 · 新增 %s · 更新 %s · 移除 %s' % (
            len(bans), result.get('added'), result.get('updated'), result.get('removed')))
        return True

    log('同步被拒绝：%s' % (result.get('error') or result))
    return False


def main():
    if '--once' in sys.argv:
        sys.exit(0 if sync_once() else 1)

    log('开始同步 %s -> %s，间隔 %ss' % (BAN_FILE, API_URL, INTERVAL))
    while True:
        sync_once()
        time.sleep(INTERVAL)


if __name__ == '__main__':
    try:
        main()
    except KeyboardInterrupt:
        log('已停止')
