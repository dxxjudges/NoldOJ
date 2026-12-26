// test/sessions.test.js —— 第 5 期第 23 项：登录设备/会话管理
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('sessions');
const express = require('express');
const cookieParser = require('cookie-parser');
const bcrypt = require('bcryptjs');
const db = require('../database/db');
const config = require('../config/config');

const PASSWORD = 'Passw0rd!';
let server;
let base;

const jsonHeaders = () => ({ 'Content-Type': 'application/json' });

async function login() {
  const res = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: jsonHeaders(),
    body: JSON.stringify({ username: 'sess_alice', password: PASSWORD })
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [res.headers.get('set-cookie')];
  const cookie = raw.filter(Boolean).map(c => c.split(';')[0]).find(c => c.startsWith('refresh_token='));
  return { token: data.access_token, cookie };
}

function authHeaders(session, extra = {}) {
  const headers = { Authorization: `Bearer ${session.token}`, ...extra };
  if (session.cookie) headers.Cookie = session.cookie;
  return headers;
}

describe('登录设备与会话管理', () => {
  before(async () => {
    await db.initDB();
    config.captcha.enabled = false;
    db.prepare('DELETE FROM refresh_tokens').run();
    db.prepare('DELETE FROM personal_access_tokens').run();
    db.prepare("DELETE FROM users WHERE username LIKE 'sess_%'").run();
    const hash = bcrypt.hashSync(PASSWORD, 10);
    db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('sess_alice', ?, 'alice', 'user')").run(hash);

    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use('/api/v1/auth', require('../routes/auth'));
    app.use('/api/v1/users', require('../routes/users'));
    server = await new Promise(resolve => {
      const s = app.listen(0, () => resolve(s));
    });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
  });

  after(() => {
    if (server) server.close();
    config.captcha.enabled = true;
    db.prepare('DELETE FROM refresh_tokens').run();
    db.prepare('DELETE FROM personal_access_tokens').run();
    db.prepare("DELETE FROM users WHERE username LIKE 'sess_%'").run();
  });

  it('登录后可列出会话并标记当前设备', async () => {
    const s = await login();
    const res = await fetch(`${base}/users/me/sessions`, { headers: authHeaders(s) });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.sessions.length, 1);
    assert.equal(data.sessions[0].current, true);
    assert.equal(typeof data.sessions[0].user_agent, 'string');
    assert.ok(data.sessions[0].last_seen_at);
  });

  it('一键下线其它设备保留当前会话', async () => {
    // 清掉上一个用例留下的会话，保证计数确定
    db.prepare("DELETE FROM refresh_tokens WHERE user_id = (SELECT id FROM users WHERE username = 'sess_alice')").run();
    const first = await login();
    const second = await login();
    const res = await fetch(`${base}/users/me/sessions/revoke-others`, {
      method: 'POST',
      headers: authHeaders(second, jsonHeaders()),
      body: '{}'
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).revoked, 1);

    const list = await fetch(`${base}/users/me/sessions`, { headers: authHeaders(second) });
    const data = await list.json();
    assert.equal(data.sessions.length, 1);
    assert.equal(data.sessions[0].current, true);

    // 被下线的设备无法再刷新会话
    const refresh = await fetch(`${base}/auth/refresh`, {
      method: 'POST',
      headers: { Cookie: first.cookie }
    });
    assert.equal(refresh.status, 401);
  });

  it('下线当前设备会立即失效 access token', async () => {
    db.prepare("DELETE FROM refresh_tokens WHERE user_id = (SELECT id FROM users WHERE username = 'sess_alice')").run();
    const s = await login();
    const list = await fetch(`${base}/users/me/sessions`, { headers: authHeaders(s) });
    const current = (await list.json()).sessions.find(x => x.current);
    assert.ok(current, '应能识别当前会话');
    const sessionId = current.id;

    const revoke = await fetch(`${base}/users/me/sessions/${sessionId}/revoke`, {
      method: 'POST',
      headers: authHeaders(s, jsonHeaders()),
      body: '{}'
    });
    assert.equal(revoke.status, 200);
    assert.equal((await revoke.json()).logged_out, true);

    const me = await fetch(`${base}/users/me`, { headers: { Authorization: `Bearer ${s.token}` } });
    assert.equal(me.status, 401);
  });
});
