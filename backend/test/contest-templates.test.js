// test/contest-templates.test.js —— 第 2 期第 10 项：多赛制模板（清单 / 创建套用 / 追加套用）
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('contest-templates');
const express = require('express');
const db = require('../database/db');
const { generateAccessToken } = require('../utils/tokens');

describe('多赛制模板', () => {
  let server;
  let baseUrl;
  let jwt;
  const created = [];

  async function call(method, url, body) {
    const res = await fetch(baseUrl + url, {
      method,
      headers: { 'Content-Type': 'application/json', ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}) },
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: res.status, json };
  }

  before(async () => {
    await db.initDB();
    db.prepare("DELETE FROM users WHERE username = 'ctpl_su'").run();
    const su = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('ctpl_su', 'h', 'ctpl_su', 'su')").run();
    jwt = generateAccessToken(Number(su.lastInsertRowid));

    const app = express();
    app.use(express.json());
    app.use('/api/v1/contests', require('../routes/contests'));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    for (const id of created) db.prepare('DELETE FROM contests WHERE id = ?').run(id);
    db.prepare("DELETE FROM users WHERE username = 'ctpl_su'").run();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('模板清单包含常见赛制', async () => {
    const res = await call('GET', '/api/v1/contests/templates');
    assert.equal(res.status, 200);
    const ids = res.json.templates.map(t => t.id);
    assert.ok(ids.includes('icpc') && ids.includes('oi') && ids.includes('ioi'));
    const icpc = res.json.templates.find(t => t.id === 'icpc');
    assert.equal(icpc.scoring_mode, 'acm');
    assert.equal(icpc.penalty_minutes, 20);
  });

  it('创建比赛时只传模板即可套用赛制字段', async () => {
    const res = await call('POST', '/api/v1/contests', {
      title: 'OI 模板赛',
      start_time: '2026-09-01T10:00:00.000Z',
      end_time: '2026-09-01T15:00:00.000Z',
      template: 'oi'
    });
    assert.equal(res.status, 201);
    created.push(res.json.id);
    assert.equal(res.json.scoring_mode, 'oi');
    assert.equal(res.json.penalty_minutes, 0);
    assert.equal(res.json.release_mode, 'all');
  });

  it('渐进放题模板写入 schedule 与间隔', async () => {
    const res = await call('POST', '/api/v1/contests', {
      title: 'IOI 模板赛',
      start_time: '2026-09-02T10:00:00.000Z',
      end_time: '2026-09-02T15:00:00.000Z',
      template: 'ioi'
    });
    assert.equal(res.status, 201);
    created.push(res.json.id);
    assert.equal(res.json.scoring_mode, 'oi');
    assert.equal(res.json.release_mode, 'schedule');
    assert.equal(res.json.release_interval_minutes, 30);
  });

  it('对已有比赛追加套用模板会覆盖四个赛制字段', async () => {
    const c = await call('POST', '/api/v1/contests', {
      title: '追加套用赛',
      start_time: '2026-09-03T10:00:00.000Z',
      end_time: '2026-09-03T15:00:00.000Z',
      template: 'oi'
    });
    created.push(c.json.id);
    const res = await call('POST', `/api/v1/contests/${c.json.id}/apply-template`, { template: 'icpc' });
    assert.equal(res.status, 200);
    assert.equal(res.json.scoring_mode, 'acm');
    assert.equal(res.json.penalty_minutes, 20);
    assert.equal(res.json.release_mode, 'all');
  });

  it('未知模板被拒绝', async () => {
    const res = await call('POST', '/api/v1/contests', {
      title: '坏模板赛',
      start_time: '2026-09-04T10:00:00.000Z',
      end_time: '2026-09-04T15:00:00.000Z',
      template: 'nope'
    });
    assert.equal(res.status, 400);
  });
});
