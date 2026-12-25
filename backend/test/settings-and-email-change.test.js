// test/settings-and-email-change.test.js —— 设置页整合与双邮箱换绑验证
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('settings-email-change');
const express = require('express');
const db = require('../database/db');
const usersRepo = require('../repositories/users');
const patRepo = require('../repositories/personalTokens');
const emailService = require('../services/email');
const { generateAccessToken } = require('../utils/tokens');

describe('设置页整合与双邮箱换绑', () => {
  let server;
  let baseUrl;
  let userId;
  let unboundUserId;
  let otherUserId;
  let jwtToken;
  let unboundJwt;
  let patToken;
  const sentCodes = [];
  const config = require('../config/config');
  let origSendEmailChange;
  let origEmailEnabled;
  let origEmailApiKey;

  before(async () => {
    await db.initDB();
    db.prepare("DELETE FROM email_codes WHERE email LIKE '%@example.com'").run();
    db.prepare("DELETE FROM personal_access_tokens WHERE user_id IN (SELECT id FROM users WHERE username IN ('ec_u1','ec_u2','ec_u3'))").run();
    db.prepare("DELETE FROM users WHERE username IN ('ec_u1','ec_u2','ec_u3')").run();
    origEmailEnabled = config.email.enabled;
    origEmailApiKey = config.email.apiKey;
    config.email.enabled = true;
    config.email.apiKey = 're_test_key';
    origSendEmailChange = emailService.sendEmailChangeEmail;
    emailService.sendEmailChangeEmail = async (email, code, kind) => {
      sentCodes.push({ email, code, kind });
      return { ok: true };
    };

    const u1 = db.prepare("INSERT INTO users (username, password_hash, nickname, role, email, email_verified) VALUES ('ec_u1', 'h', 'Alice', 'user', 'old@example.com', 1)").run();
    userId = Number(u1.lastInsertRowid);
    const u2 = db.prepare("INSERT INTO users (username, password_hash, nickname, role, email, email_verified) VALUES ('ec_u2', 'h', 'Bob', 'user', NULL, 0)").run();
    unboundUserId = Number(u2.lastInsertRowid);
    const u3 = db.prepare("INSERT INTO users (username, password_hash, nickname, role, email, email_verified) VALUES ('ec_u3', 'h', 'Carol', 'user', 'taken@example.com', 1)").run();
    otherUserId = Number(u3.lastInsertRowid);

    jwtToken = generateAccessToken(userId);
    unboundJwt = generateAccessToken(unboundUserId);
    const pat = patRepo.create(userId, 'test-pat', ['read', 'account', 'write', 'submit'], null);
    patToken = pat.token;

    const app = express();
    app.use(express.json());
    app.use('/api/v1/users', require('../routes/users'));
    await new Promise(resolve => {
      server = app.listen(0, () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  after(() => {
    emailService.sendEmailChangeEmail = origSendEmailChange;
    config.email.enabled = origEmailEnabled;
    config.email.apiKey = origEmailApiKey;
    if (server) server.close();
  });

  async function req(method, path, token, body) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const data = await res.json();
    return { status: res.status, data };
  }

  it('getMe 返回本人邮箱，公开 getProfile 不泄露邮箱', () => {
    const me = usersRepo.getMe(userId);
    const pub = usersRepo.getProfile(userId);
    assert.equal(me.email, 'old@example.com');
    assert.equal(pub.email, undefined);
    assert.ok(otherUserId > 0);
  });

  it('PAT 访问换绑邮箱接口会被 403 拒绝', async () => {
    const r = await req('POST', '/api/v1/users/me/email/send-codes', patToken, { new_email: 'x@example.com' });
    assert.equal(r.status, 403);
    const r2 = await req('POST', '/api/v1/users/me/email/change', patToken, { new_email: 'x@example.com', old_code: '123456', new_code: '123456' });
    assert.equal(r2.status, 403);
  });

  it('目标邮箱已被占用时拒绝发送验证码', async () => {
    const r = await req('POST', '/api/v1/users/me/email/send-codes', jwtToken, { new_email: 'taken@example.com' });
    assert.equal(r.status, 400);
  });

  it('双邮箱换绑：缺一不可，且一个错码不会消耗另一个有效验证码', async () => {
    sentCodes.length = 0;
    const sendRes = await req('POST', '/api/v1/users/me/email/send-codes', jwtToken, { new_email: 'new@example.com' });
    assert.equal(sendRes.status, 200);
    assert.equal(sendRes.data.requires_old_code, true);
    const oldSent = sentCodes.find(s => s.kind === 'old' && s.email === 'old@example.com');
    const newSent = sentCodes.find(s => s.kind === 'new' && s.email === 'new@example.com');
    assert.ok(oldSent && newSent, '应同时向旧邮箱和新邮箱发送验证码');

    // 缺少旧邮箱验证码
    const missOld = await req('POST', '/api/v1/users/me/email/change', jwtToken, {
      new_email: 'new@example.com',
      new_code: newSent.code
    });
    assert.equal(missOld.status, 400);

    // 新码正确但旧码错误 -> 失败，且不应消耗新码
    const badOld = await req('POST', '/api/v1/users/me/email/change', jwtToken, {
      new_email: 'new@example.com',
      old_code: '000000',
      new_code: newSent.code
    });
    assert.equal(badOld.status, 400);

    // 使用正确双码再次提交 -> 成功更新邮箱
    const okRes = await req('POST', '/api/v1/users/me/email/change', jwtToken, {
      new_email: 'new@example.com',
      old_code: oldSent.code,
      new_code: newSent.code
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.data.email, 'new@example.com');
    assert.equal(usersRepo.getMe(userId).email, 'new@example.com');

    // 重放已消费的验证码必须失败
    const replay = await req('POST', '/api/v1/users/me/email/change', jwtToken, {
      new_email: 'new@example.com',
      old_code: oldSent.code,
      new_code: newSent.code
    });
    assert.equal(replay.status, 400);
  });

  it('未绑定旧邮箱账号仅需校验新邮箱验证码', async () => {
    sentCodes.length = 0;
    const sendRes = await req('POST', '/api/v1/users/me/email/send-codes', unboundJwt, { new_email: 'first@example.com' });
    assert.equal(sendRes.status, 200);
    assert.equal(sendRes.data.requires_old_code, false);
    const newSent = sentCodes.find(s => s.kind === 'new' && s.email === 'first@example.com');
    assert.ok(newSent);

    const changeRes = await req('POST', '/api/v1/users/me/email/change', unboundJwt, {
      new_email: 'first@example.com',
      new_code: newSent.code
    });
    assert.equal(changeRes.status, 200);
    assert.equal(usersRepo.getMe(unboundUserId).email, 'first@example.com');
  });
});
