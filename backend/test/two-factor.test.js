// test/two-factor.test.js —— 两步验证（TOTP）登录二步校验 + 会话版本吊销
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('two-factor');
const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../database/db');
const config = require('../config/config');
const { generateAccessToken } = require('../utils/tokens');
const { generateTotp } = require('../utils/totp');
const { requireAuth } = require('../middleware/auth');
const usersRepo = require('../repositories/users');

const PASSWORD = 'Passw0rd!';
let server;
let base;
let userId;
let accessToken;
let secret;
let recoveryCodes = [];

const req = (path, opts = {}) => fetch(`${base}${path}`, {
  ...opts,
  headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }
});
const auth = token => ({ Authorization: `Bearer ${token}` });

async function login() {
  const res = await req('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ username: '2fa_alice', password: PASSWORD })
  });
  const data = await res.json();
  return { res, data };
}

describe('两步验证与强制登出联动', () => {
  before(async () => {
    await db.initDB();
    config.captcha.enabled = false; // 测试环境关闭图形验证码
    db.prepare("DELETE FROM users WHERE username LIKE '2fa_%'").run();
    db.prepare('DELETE FROM personal_access_tokens').run();
    db.prepare('DELETE FROM refresh_tokens').run();
    const hash = bcrypt.hashSync(PASSWORD, 10);
    const info = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('2fa_alice', ?, 'alice', 'user')").run(hash);
    userId = Number(info.lastInsertRowid);
    accessToken = generateAccessToken(userId);

    const app = express();
    app.use(express.json());
    app.use('/api/v1/auth', require('../routes/auth'));
    app.use('/api/v1/users/me/tokens', require('../routes/tokens'));
    app.get('/api/v1/echo', requireAuth, (r, res) => res.json({ id: r.user.id, authType: r.authType }));
    server = await new Promise(resolve => {
      const s = app.listen(0, () => resolve(s));
    });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
  });

  after(() => {
    if (server) server.close();
    config.captcha.enabled = true;
    db.prepare('DELETE FROM personal_access_tokens').run();
    db.prepare('DELETE FROM refresh_tokens').run();
    db.prepare("DELETE FROM users WHERE username LIKE '2fa_%'").run();
  });

  it('初始未启用，生成密钥后需验证码才能启用', async () => {
    const status = await req('/auth/2fa/status', { headers: auth(accessToken) });
    assert.equal(status.status, 200);
    assert.equal((await status.json()).enabled, false);

    const setup = await req('/auth/2fa/setup', { method: 'POST', headers: auth(accessToken), body: '{}' });
    assert.equal(setup.status, 200);
    const data = await setup.json();
    assert.match(data.secret, /^[A-Z2-7]+$/);
    assert.ok(data.otpauth_url.startsWith('otpauth://totp/'));
    secret = data.secret;

    const wrong = await req('/auth/2fa/enable', {
      method: 'POST', headers: auth(accessToken), body: JSON.stringify({ code: '000000' })
    });
    assert.equal(wrong.status, 400);

    const code = generateTotp(secret);
    const enable = await req('/auth/2fa/enable', {
      method: 'POST', headers: auth(accessToken), body: JSON.stringify({ code })
    });
    assert.equal(enable.status, 200);
    const enabled = await enable.json();
    assert.equal(enabled.enabled, true);
    assert.equal(enabled.recovery_codes.length, 10);
    recoveryCodes = enabled.recovery_codes;
  });

  it('登录第一步返回挑战令牌而不是 access token', async () => {
    const { res, data } = await login();
    assert.equal(res.status, 200);
    assert.equal(data.two_factor_required, true);
    assert.ok(data.challenge_token);
    assert.equal(data.access_token, undefined);

    // 挑战令牌不能当 access token 使用
    const echo = await req('/echo', { headers: auth(data.challenge_token) });
    assert.equal(echo.status, 401);
  });

  it('校验码错误被拒绝，正确 TOTP 换取正式会话', async () => {
    const { data: first } = await login();
    const wrong = await req('/auth/2fa/verify', {
      method: 'POST',
      body: JSON.stringify({ challenge_token: first.challenge_token, code: '000000' })
    });
    assert.equal(wrong.status, 401);

    const { data: second } = await login();
    const ok = await req('/auth/2fa/verify', {
      method: 'POST',
      body: JSON.stringify({ challenge_token: second.challenge_token, code: generateTotp(secret) })
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.ok(body.access_token);
    assert.equal(body.user.id, userId);

    const echo = await req('/echo', { headers: auth(body.access_token) });
    assert.equal(echo.status, 200);
    assert.equal((await echo.json()).authType, 'jwt');
    accessToken = body.access_token;
  });

  it('恢复码可替代 TOTP 登录且只能使用一次', async () => {
    const { data } = await login();
    const first = await req('/auth/2fa/verify', {
      method: 'POST',
      body: JSON.stringify({ challenge_token: data.challenge_token, recovery_code: recoveryCodes[0] })
    });
    assert.equal(first.status, 200);

    const { data: second } = await login();
    const reuse = await req('/auth/2fa/verify', {
      method: 'POST',
      body: JSON.stringify({ challenge_token: second.challenge_token, recovery_code: recoveryCodes[0] })
    });
    assert.equal(reuse.status, 401);
  });

  it('启用 2FA 后创建令牌需附加动态验证码', async () => {
    const denied = await req('/users/me/tokens', {
      method: 'POST',
      headers: auth(accessToken),
      body: JSON.stringify({ name: 'ci', expires_in_days: 7, scopes: ['read'] })
    });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).reason, 'ERR_TOTP_REQUIRED');

    const created = await req('/users/me/tokens', {
      method: 'POST',
      headers: auth(accessToken),
      body: JSON.stringify({ name: 'ci', expires_in_days: 7, scopes: ['read'], totp_code: generateTotp(secret) })
    });
    assert.equal(created.status, 201);
  });

  it('管理员强制登出递增会话版本，已签发 access token 立即失效', async () => {
    const before = await req('/echo', { headers: auth(accessToken) });
    assert.equal(before.status, 200);

    usersRepo.forceLogout(userId);

    const afterLogout = await req('/echo', { headers: auth(accessToken) });
    assert.equal(afterLogout.status, 401);
  });

  it('关闭 2FA 需二次确认，关闭后吊销全部会话且登录不再二次验证', async () => {
    // 先重新走一遍 2FA 登录拿到新的会话
    const { data } = await login();
    const verified = await req('/auth/2fa/verify', {
      method: 'POST',
      body: JSON.stringify({ challenge_token: data.challenge_token, code: generateTotp(secret) })
    });
    assert.equal(verified.status, 200);
    const victimToken = (await verified.json()).access_token;

    const denied = await req('/auth/2fa/disable', {
      method: 'POST', headers: auth(victimToken), body: JSON.stringify({ password: 'wrong-password' })
    });
    assert.equal(denied.status, 403);

    const disabled = await req('/auth/2fa/disable', {
      method: 'POST', headers: auth(victimToken), body: JSON.stringify({ password: PASSWORD })
    });
    assert.equal(disabled.status, 200);

    // 关闭后旧会话被吊销
    assert.equal((await req('/echo', { headers: auth(victimToken) })).status, 401);

    // 再次登录直接返回 access token，不再要求 2FA
    const { res, data: plain } = await login();
    assert.equal(res.status, 200);
    assert.ok(plain.access_token);
    assert.equal(plain.two_factor_required, undefined);
  });
});
