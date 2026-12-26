// test/ai-quota.test.js —— 第 33 项 AI 每日配额：跨天滚动、功能覆盖、超限拒绝、0=不限
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('ai-quota');
const db = require('../database/db');
const config = require('../config/config');
const quota = require('../services/aiQuota');

describe('AI 每日配额', () => {
  let userId;
  const originalQuota = JSON.parse(JSON.stringify(config.ai.quota));

  before(async () => {
    await db.initDB();
    db.prepare("DELETE FROM users WHERE username = 'quota_user'").run();
    userId = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('quota_user', 'h', 'user')").run().lastInsertRowid);
    db.prepare('DELETE FROM ai_usage WHERE user_id = ?').run(userId);
  });

  after(() => {
    config.ai.quota.daily = originalQuota.daily;
    config.ai.quota.perFeature = { ...originalQuota.perFeature };
    db.prepare('DELETE FROM ai_usage WHERE user_id = ?').run(userId);
    db.prepare("DELETE FROM users WHERE username = 'quota_user'").run();
  });

  it('默认每日上限 50，初始用量为 0', () => {
    config.ai.quota.daily = 50;
    config.ai.quota.perFeature = {};
    const p = quota.peek(userId, 'hint', '2030-01-01');
    assert.equal(p.limit, 50);
    assert.equal(p.used, 0);
    assert.equal(p.remaining, 50);
    assert.equal(p.unlimited, false);
  });

  it('reserve 在未超限时累加用量', () => {
    config.ai.quota.daily = 3;
    config.ai.quota.perFeature = {};
    const a = quota.reserve(userId, 'hint', '2030-01-02');
    assert.equal(a.allowed, true);
    assert.equal(a.used, 1);
    const b = quota.reserve(userId, 'hint', '2030-01-02');
    assert.equal(b.allowed, true);
    assert.equal(b.used, 2);
    assert.equal(b.remaining, 1);
  });

  it('达到上限后拒绝且不再累加', () => {
    config.ai.quota.daily = 2; // 前一条用例已用满 2 次
    const denied = quota.reserve(userId, 'hint', '2030-01-02');
    assert.equal(denied.allowed, false);
    assert.equal(denied.used, 2);
    assert.equal(denied.remaining, 0);
    // 被拒绝的请求不应把计数推高
    assert.equal(quota.peek(userId, 'hint', '2030-01-02').used, 2);
  });

  it('按 UTC 日期滚动：跨天后用量清零', () => {
    assert.equal(quota.peek(userId, 'hint', '2030-01-03').used, 0);
    const next = quota.reserve(userId, 'hint', '2030-01-03');
    assert.equal(next.allowed, true);
    assert.equal(next.used, 1);
  });

  it('按功能单独覆盖：其他功能不受影响', () => {
    config.ai.quota.daily = 50;
    config.ai.quota.perFeature = { generate: 1 };
    const first = quota.reserve(userId, 'generate', '2030-01-04');
    assert.equal(first.allowed, true);
    assert.equal(first.limit, 1);
    const second = quota.reserve(userId, 'generate', '2030-01-04');
    assert.equal(second.allowed, false);
    // 未覆盖的 hint 仍按全局 50
    assert.equal(quota.peek(userId, 'hint', '2030-01-04').limit, 50);
  });

  it('上限为 0 表示不限量', () => {
    config.ai.quota.perFeature = { testdata: 0 };
    for (let i = 0; i < 5; i++) {
      const r = quota.reserve(userId, 'testdata', '2030-01-05');
      assert.equal(r.allowed, true);
    }
    const p = quota.peek(userId, 'testdata', '2030-01-05');
    assert.equal(p.unlimited, true);
    assert.equal(p.used, 5);
    assert.equal(p.remaining, null);
  });

  it('getUsage 汇总全部功能，sendExceeded 返回 429 结构', () => {
    const usage = quota.getUsage(userId, '2030-01-06');
    assert.equal(usage.day, '2030-01-06');
    assert.deepEqual(usage.features.map(f => f.feature), quota.FEATURES);
    assert.equal(usage.features.length, 5);

    let captured = null;
    const fakeRes = {
      status(code) { this._code = code; return this; },
      json(body) { captured = { code: this._code, body }; return this; }
    };
    quota.sendExceeded(fakeRes, { feature: 'hint', label: 'AI 思路提示', used: 50, limit: 50 });
    assert.equal(captured.code, 429);
    assert.equal(captured.body.reason, 'ERR_AI_QUOTA_EXCEEDED');
    assert.equal(captured.body.remaining, 0);
  });
});
