// test/quotas.test.js —— 第 5 期第 29 项：配额分级（按角色提交限流）
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('quotas');
const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../database/db');
const quota = require('../services/quota');
const { generateAccessToken } = require('../utils/tokens');

let server;
let base;
let suId;
let suToken;

const req = (path, opts = {}) => fetch(`${base}${path}`, {
  ...opts,
  headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }
});
const auth = () => ({ Authorization: `Bearer ${suToken}` });

describe('配额分级', () => {
  before(async () => {
    await db.initDB();
    db.prepare('DELETE FROM quota_tiers').run();
    db.prepare("DELETE FROM users WHERE username LIKE 'quota_%'").run();
    const hash = bcrypt.hashSync('Passw0rd!', 10);
    const info = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('quota_root', ?, 'root', 'su')").run(hash);
    suId = Number(info.lastInsertRowid);
    suToken = generateAccessToken(suId);
    quota.invalidate();

    const app = express();
    app.use(express.json());
    app.use('/api/v1/quotas', require('../routes/quotas'));
    server = await new Promise(resolve => {
      const s = app.listen(0, () => resolve(s));
    });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
  });

  after(() => {
    if (server) server.close();
    db.prepare('DELETE FROM quota_tiers').run();
    db.prepare("DELETE FROM users WHERE username LIKE 'quota_%'").run();
    quota.invalidate();
  });

  it('保存角色配额并生效', async () => {
    const res = await req('/quotas/user', {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ submit_max: 2, submit_window_seconds: 60 })
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.submit_max, 2);

    quota.invalidate();
    const userId = 987654;
    assert.equal(quota.consume(userId, 'user').allowed, true);
    assert.equal(quota.consume(userId, 'user').allowed, true);
    const third = quota.consume(userId, 'user');
    assert.equal(third.allowed, false);
    assert.ok(third.retryAfterSeconds > 0);
    // 未配置配额的角色不受限
    assert.equal(quota.consume(userId, 'teacher').allowed, true);
  });

  it('列表接口返回全部角色与已配置配额', async () => {
    const res = await req('/quotas', { headers: auth() });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.tiers.some(t => t.role_slug === 'user' && t.submit_max === 2));
    assert.ok(data.roles.some(r => r.slug === 'admin'));
  });

  it('参数校验与未知角色', async () => {
    const bad = await req('/quotas/user', {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ submit_max: -1, submit_window_seconds: 60 })
    });
    assert.equal(bad.status, 400);
    const unknown = await req('/quotas/not-a-role', {
      method: 'PUT',
      headers: auth(),
      body: JSON.stringify({ submit_max: 1, submit_window_seconds: 60 })
    });
    assert.equal(unknown.status, 404);
  });

  it('删除配额后恢复不限', async () => {
    const res = await req('/quotas/user', { method: 'DELETE', headers: auth() });
    assert.equal(res.status, 200);
    quota.invalidate();
    assert.equal(quota.consume(987654, 'user').allowed, true);
    const again = await req('/quotas/user', { method: 'DELETE', headers: auth() });
    assert.equal(again.status, 404);
  });
});
