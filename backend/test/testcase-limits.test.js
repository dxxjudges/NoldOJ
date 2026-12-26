// test/testcase-limits.test.js —— 单测试点差异化限制：边界校验与存储
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('testcase-limits');
const express = require('express');
const db = require('../database/db');
const { generateAccessToken } = require('../utils/tokens');

describe('单测试点限制', () => {
  let server;
  let baseUrl;
  let suJwt;
  let problemId;

  async function call(method, url, body) {
    const res = await fetch(baseUrl + url, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${suJwt}` },
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
    return { status: res.status, json };
  }

  before(async () => {
    await db.initDB();
    db.prepare("DELETE FROM problems WHERE title = 'TC_LIMIT_TEST'").run();
    db.prepare("DELETE FROM users WHERE username = 'tc_su'").run();
    const u = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('tc_su', 'h', 'tc_su', 'su')").run();
    suJwt = generateAccessToken(Number(u.lastInsertRowid));
    const p = db.prepare("INSERT INTO problems (title) VALUES ('TC_LIMIT_TEST')").run();
    problemId = Number(p.lastInsertRowid);

    const app = express();
    app.use(express.json());
    app.use('/api/v1/problems', require('../routes/problems'));
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('新增：合法单点时限/内存按原值保存，留空存 null', async () => {
    const ok = await call('POST', `/api/v1/problems/${problemId}/testcases`, {
      test_cases: [{ input_data: '1', output_data: '1', score: 10, time_limit: 500, memory_limit: 128 }]
    });
    assert.equal(ok.status, 200);

    const list = await call('GET', `/api/v1/problems/${problemId}/testdata`);
    const tc = list.json.find((x) => x.time_limit === 500);
    assert.equal(tc.memory_limit, 128);

    const nulls = await call('POST', `/api/v1/problems/${problemId}/testcases`, {
      test_cases: [{ input_data: '2', output_data: '2', score: 5 }]
    });
    assert.equal(nulls.status, 200);
  });

  it('新增：越界或非整数被拒绝，且整批不落库', async () => {
    const before = (await call('GET', `/api/v1/problems/${problemId}/testdata`)).json.length;

    for (const bad of [
      { time_limit: 0 },
      { time_limit: 10001 },
      { time_limit: 12.5 },
      { memory_limit: 0 },
      { memory_limit: 1025 }
    ]) {
      const res = await call('POST', `/api/v1/problems/${problemId}/testcases`, {
        test_cases: [{ input_data: 'x', output_data: 'x', score: 1 }, { input_data: 'y', output_data: 'y', score: 1, ...bad }]
      });
      assert.equal(res.status, 400, JSON.stringify(bad));
      assert.equal(res.json.code, 1);
    }

    const after = (await call('GET', `/api/v1/problems/${problemId}/testdata`)).json.length;
    assert.equal(after, before);
  });

  it('编辑与批量设置同样受边界约束', async () => {
    const list = await call('GET', `/api/v1/problems/${problemId}/testdata`);
    const target = list.json[0];

    assert.equal((await call('PUT', `/api/v1/problems/${problemId}/testcases/${target.id}`, { time_limit: 20000 })).status, 400);
    assert.equal((await call('PUT', `/api/v1/problems/${problemId}/testcases/${target.id}`, { memory_limit: -1 })).status, 400);

    const good = await call('PUT', `/api/v1/problems/${problemId}/testcases/${target.id}`, { time_limit: 2000, memory_limit: 512 });
    assert.equal(good.status, 200);
    const updated = (await call('GET', `/api/v1/problems/${problemId}/testdata`)).json.find((x) => x.id === target.id);
    assert.equal(updated.time_limit, 2000);
    assert.equal(updated.memory_limit, 512);

    assert.equal((await call('PUT', `/api/v1/problems/${problemId}/batch-testcases`, { time_limit: 10001 })).status, 400);
    assert.equal((await call('PUT', `/api/v1/problems/${problemId}/batch-testcases`, { memory_limit: 1025 })).status, 400);
    const batch = await call('PUT', `/api/v1/problems/${problemId}/batch-testcases`, { time_limit: 3000 });
    assert.equal(batch.status, 200);
    const all = (await call('GET', `/api/v1/problems/${problemId}/testdata`)).json;
    assert.equal(all.every((x) => x.time_limit === 3000), true);
  });
});
