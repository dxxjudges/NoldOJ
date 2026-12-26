// test/invite-codes.test.js —— 注册邀请码：生成/停用/删除、原子消费、开关幂等
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
require('./_testdb')('invite-codes');
const express = require('express');
const db = require('../database/db');
const config = require('../config/config');
const { generateAccessToken } = require('../utils/tokens');

describe('注册邀请码', () => {
  let server;
  let baseUrl;
  let suJwt;
  let userJwt;
  let ipSeq = 0;
  const origConfig = {
    path: config.register.path,
    enabled: config.register.enabled,
    inviteRequired: config.register.inviteRequired,
    captcha: config.captcha.enabled
  };
  const tmpConfig = path.join(os.tmpdir(), `noldoj-register-${process.pid}.txt`);

  function createUser(username, role) {
    const info = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES (?, 'h', ?, ?)")
      .run(username, username, role);
    return Number(info.lastInsertRowid);
  }

  async function call(method, url, jwt, body, ip) {
    const res = await fetch(baseUrl + url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
        'X-Forwarded-For': ip || '10.0.0.1'
      },
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
    return { status: res.status, json, text };
  }

  // 每次注册换一个源 IP，避免命中 register 每小时 1 次的限流桶
  function nextIp() {
    ipSeq += 1;
    return `10.1.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`;
  }

  function register(body) {
    return call('POST', '/api/v1/auth/register', null, body, nextIp());
  }

  let usernameSeq = 0;
  const usernamePrefix = `iv_${Date.now().toString(36)}`;
  function regBody(extra = {}) {
    usernameSeq += 1;
    return { username: `${usernamePrefix}_${usernameSeq}`, password: 'Abcdefg1!', ...extra };
  }

  before(async () => {
    await db.initDB();
    db.prepare("DELETE FROM invite_codes").run();
    db.prepare("DELETE FROM users WHERE username IN ('iv_su', 'iv_plain')").run();
    suJwt = generateAccessToken(createUser('iv_su', 'su'));
    userJwt = generateAccessToken(createUser('iv_plain', 'user'));

    config.register.path = tmpConfig;
    config.register.enabled = true;
    config.register.inviteRequired = true;
    config.captcha.enabled = false;
    fs.writeFileSync(tmpConfig, 'REGISTER_ENABLED=true\nINVITE_REQUIRED=true\n', 'utf8');

    const app = express();
    app.set('trust proxy', true); // 测试用不同 X-Forwarded-For 隔离注册限流桶
    app.use(express.json());
    app.use('/api/v1/auth', require('../routes/auth'));
    app.use('/api/v1/users', require('../routes/users'));
    app.use('/api/v1/invite-codes', require('../routes/inviteCodes'));
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    config.register.path = origConfig.path;
    config.register.enabled = origConfig.enabled;
    config.register.inviteRequired = origConfig.inviteRequired;
    config.captcha.enabled = origConfig.captcha;
    try { fs.unlinkSync(tmpConfig); } catch { /* 不存在则忽略 */ }
    db.prepare("DELETE FROM invite_codes").run();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('仅超管可生成与查看邀请码', async () => {
    const denied = await call('POST', '/api/v1/invite-codes', userJwt, { count: 1 });
    assert.equal(denied.status, 403);
    const deniedList = await call('GET', '/api/v1/invite-codes', userJwt);
    assert.equal(deniedList.status, 403);

    const ok = await call('POST', '/api/v1/invite-codes', suJwt, { count: 2, max_uses: 1, note: '批次A' });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.codes.length, 2);
    for (const code of ok.json.codes) assert.match(code, /^[A-Z2-9]{5}-[A-Z2-9]{5}$/);

    const list = await call('GET', '/api/v1/invite-codes', suJwt);
    assert.equal(list.status, 200);
    assert.equal(list.json.total, 2);
    assert.equal(list.json.codes[0].note, '批次A');
  });

  it('参数校验：数量与次数越界返回 400', async () => {
    assert.equal((await call('POST', '/api/v1/invite-codes', suJwt, { count: 0 })).status, 400);
    assert.equal((await call('POST', '/api/v1/invite-codes', suJwt, { count: 51 })).status, 400);
    assert.equal((await call('POST', '/api/v1/invite-codes', suJwt, { count: 1, max_uses: -1 })).status, 400);
    assert.equal((await call('POST', '/api/v1/invite-codes', suJwt, { count: 1, expires_at: 'not-a-date' })).status, 400);
  });

  it('未携带邀请码时明确拒绝注册', async () => {
    const res = await register(regBody());
    assert.equal(res.status, 400);
    assert.equal(res.json.reason, 'ERR_INVITE_REQUIRED');
  });

  it('无效邀请码拒绝注册，且不消耗可用码', async () => {
    const res = await register(regBody({ invite_code: 'AAAAA-BBBBB' }));
    assert.equal(res.status, 400);
    assert.equal(res.json.reason, 'ERR_INVITE_INVALID');
    const active = db.prepare('SELECT COUNT(*) c FROM invite_codes WHERE used_count = 0').get();
    assert.ok(active.c >= 2);
  });

  it('单次邀请码注册成功后即耗尽，无法复用', async () => {
    const gen = await call('POST', '/api/v1/invite-codes', suJwt, { count: 1, max_uses: 1 });
    const code = gen.json.codes[0];

    const first = await register(regBody({ invite_code: code.toLowerCase() }));
    assert.equal(first.status, 201);
    const row = db.prepare('SELECT used_count FROM invite_codes WHERE code = ?').get(code);
    assert.equal(row.used_count, 1);

    const second = await register(regBody({ invite_code: code }));
    assert.equal(second.status, 400);
    assert.equal(second.json.reason, 'ERR_INVITE_INVALID');
    assert.equal(db.prepare('SELECT used_count FROM invite_codes WHERE code = ?').get(code).used_count, 1);
  });

  it('不限次邀请码可多次使用', async () => {
    const gen = await call('POST', '/api/v1/invite-codes', suJwt, { count: 1, max_uses: 0 });
    const code = gen.json.codes[0];
    const r1 = await register(regBody({ invite_code: code }));
    assert.equal(r1.status, 201, JSON.stringify(r1.json));
    const r2 = await register(regBody({ invite_code: code }));
    assert.equal(r2.status, 201, JSON.stringify(r2.json));
    assert.equal(db.prepare('SELECT used_count FROM invite_codes WHERE code = ?').get(code).used_count, 2);
  });

  it('停用与过期邀请码均不可注册，删除后从列表消失', async () => {
    const gen = await call('POST', '/api/v1/invite-codes', suJwt, { count: 2, max_uses: 0 });
    const [disabledCode, expiredCode] = gen.json.codes;
    const rows = db.prepare('SELECT id, code FROM invite_codes WHERE code IN (?, ?)').all(disabledCode, expiredCode);
    const disabledId = rows.find((r) => r.code === disabledCode).id;
    const expiredId = rows.find((r) => r.code === expiredCode).id;

    const dis = await call('PUT', `/api/v1/invite-codes/${disabledId}`, suJwt, { disabled: true });
    assert.equal(dis.status, 200);
    assert.equal(dis.json.disabled, 1);
    const r1 = await register(regBody({ invite_code: disabledCode }));
    assert.equal(r1.status, 400);
    assert.equal(r1.json.reason, 'ERR_INVITE_INVALID');

    db.prepare("UPDATE invite_codes SET expires_at = datetime('now', '-1 day') WHERE id = ?").run(expiredId);
    const r2 = await register(regBody({ invite_code: expiredCode }));
    assert.equal(r2.status, 400);
    assert.equal(r2.json.reason, 'ERR_INVITE_INVALID');

    assert.equal((await call('DELETE', `/api/v1/invite-codes/${disabledId}`, suJwt)).status, 200);
    assert.equal((await call('DELETE', `/api/v1/invite-codes/${disabledId}`, suJwt)).status, 404);
    const list = await call('GET', '/api/v1/invite-codes', suJwt);
    assert.equal(list.json.codes.some((c) => c.code === disabledCode), false);
  });

  it('注册开关与邀请码开关写入同一配置且互不覆盖', async () => {
    const setInvite = await call('PUT', '/api/v1/invite-codes/settings', suJwt, { invite_required: true });
    assert.equal(setInvite.status, 200);
    const off = await call('PUT', '/api/v1/users/register-enabled', suJwt, { enabled: false });
    assert.equal(off.status, 200);
    const content = fs.readFileSync(tmpConfig, 'utf8');
    assert.match(content, /REGISTER_ENABLED=false/);
    assert.match(content, /INVITE_REQUIRED=true/);

    // 反向：关闭邀请码后写回的内存态注册开关，两个键仍同时存在
    config.register.enabled = true;
    const inviteOff = await call('PUT', '/api/v1/invite-codes/settings', suJwt, { invite_required: false });
    assert.equal(inviteOff.status, 200);
    const content2 = fs.readFileSync(tmpConfig, 'utf8');
    assert.match(content2, /REGISTER_ENABLED=true/);
    assert.match(content2, /INVITE_REQUIRED=false/);
    config.register.inviteRequired = true;
  });

  it('公开配置暴露 invite_required，可供注册页条件渲染', async () => {
    const res = await call('GET', '/api/v1/auth/email-enabled', null, null, nextIp());
    assert.equal(res.status, 200);
    assert.equal(res.json.invite_required, true);
  });
});
