// test/account-export-delete.test.js —— 第 5 期第 24 项：个人数据导出与自助注销
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('account-export');
const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../database/db');
const { generateAccessToken } = require('../utils/tokens');

const PASSWORD = 'Passw0rd!';
let server;
let base;
let userId;
let suId;
let token;
let suToken;

const req = (path, opts = {}) => fetch(`${base}${path}`, {
  ...opts,
  headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }
});

describe('个人数据导出与自助注销', () => {
  before(async () => {
    await db.initDB();
    db.prepare('DELETE FROM refresh_tokens').run();
    db.prepare("DELETE FROM users WHERE username LIKE 'acct_%'").run();
    const hash = bcrypt.hashSync(PASSWORD, 10);
    const info = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('acct_alice', ?, 'alice', 'user')").run(hash);
    userId = Number(info.lastInsertRowid);
    const suInfo = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('acct_root', ?, 'root', 'su')").run(hash);
    suId = Number(suInfo.lastInsertRowid);
    token = generateAccessToken(userId);
    suToken = generateAccessToken(suId);

    const app = express();
    app.use(express.json());
    app.use('/api/v1/users', require('../routes/users'));
    server = await new Promise(resolve => {
      const s = app.listen(0, () => resolve(s));
    });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
  });

  after(() => {
    if (server) server.close();
    db.prepare('DELETE FROM refresh_tokens').run();
    db.prepare("DELETE FROM users WHERE username LIKE 'acct_%'").run();
  });

  it('导出的 JSON 包含本人资料且不含敏感字段', async () => {
    const res = await req('/users/me/export', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition') || '', /attachment/);
    const data = await res.json();
    assert.equal(data.profile.username, 'acct_alice');
    assert.ok(!('password_hash' in data.profile));
    assert.ok(Array.isArray(data.submissions));
    assert.ok(Array.isArray(data.articles));
    assert.ok(!JSON.stringify(data).includes('password_hash'));
  });

  it('密码错误时拒绝注销', async () => {
    const res = await req('/users/me/delete', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ password: 'wrong-pass' })
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).reason, 'ERR_FORBIDDEN');
    const still = db.prepare('SELECT id FROM users WHERE id = ?').get(userId);
    assert.ok(still);
  });

  it('超级管理员不能自助注销', async () => {
    const res = await req('/users/me/delete', {
      method: 'POST',
      headers: { Authorization: `Bearer ${suToken}` },
      body: JSON.stringify({ password: PASSWORD })
    });
    assert.equal(res.status, 403);
    assert.ok(db.prepare('SELECT id FROM users WHERE id = ?').get(suId));
  });

  it('密码正确时永久删除账号', async () => {
    const res = await req('/users/me/delete', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ password: PASSWORD })
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).deleted, true);
    assert.equal(db.prepare('SELECT id FROM users WHERE id = ?').get(userId), undefined);
    // 已删除账号的旧 access token 也随之失效
    const me = await req('/users/me', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(me.status, 401);
  });
});
