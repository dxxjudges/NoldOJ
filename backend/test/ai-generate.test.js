// test/ai-generate.test.js —— 第 15 项 AI 出题：参数校验、未启用 503、权限、配额 429、落库
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('ai-generate');
const express = require('express');
const db = require('../database/db');
const config = require('../config/config');
const problemRoutes = require('../routes/problems');
const { generateAccessToken } = require('../utils/tokens');

describe('AI 出题', () => {
  let server;
  let base;
  let teacherTok;
  let memberTok;
  const originalGenerate = { ...config.ai.generate };
  const originalQuota = JSON.parse(JSON.stringify(config.ai.quota));
  const realFetch = globalThis.fetch;

  async function api(method, p, token, body) {
    const res = await realFetch(base + p, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON */ }
    return { status: res.status, data };
  }

  before(async () => {
    await db.initDB();
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    app.use('/api/v1/problems', problemRoutes);
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
    db.prepare("DELETE FROM users WHERE username IN ('ag_teacher', 'ag_member')").run();
    const teacherId = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('ag_teacher', 'h', 'teacher')").run().lastInsertRowid);
    const memberId = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('ag_member', 'h', 'user')").run().lastInsertRowid);
    teacherTok = generateAccessToken(teacherId);
    memberTok = generateAccessToken(memberId);
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
    config.ai.generate.enabled = originalGenerate.enabled;
    config.ai.generate.url = originalGenerate.url;
    config.ai.generate.model = originalGenerate.model;
    config.ai.quota.daily = originalQuota.daily;
    config.ai.quota.perFeature = { ...originalQuota.perFeature };
    globalThis.fetch = realFetch;
    db.prepare("DELETE FROM problems WHERE provider = 'AI 生成' AND created_by IN (SELECT id FROM users WHERE username = 'ag_teacher')").run();
    db.prepare("DELETE FROM ai_usage WHERE user_id IN (SELECT id FROM users WHERE username = 'ag_teacher')").run();
    db.prepare("DELETE FROM users WHERE username IN ('ag_teacher', 'ag_member')").run();
  });

  it('AI 未启用返回 503，普通用户无权限 403', async () => {
    config.ai.generate.enabled = false;
    const disabled = await api('POST', '/api/v1/problems/ai-generate', teacherTok, { topic: '最短路' });
    assert.equal(disabled.status, 503);

    config.ai.generate.enabled = true;
    const denied = await api('POST', '/api/v1/problems/ai-generate', memberTok, { topic: '最短路' });
    assert.equal(denied.status, 403);
  });

  it('参数校验：缺主题或题型非法返回 400', async () => {
    config.ai.generate.enabled = true;
    assert.equal((await api('POST', '/api/v1/problems/ai-generate', teacherTok, { topic: '  ' })).status, 400);
    assert.equal((await api('POST', '/api/v1/problems/ai-generate', teacherTok, { topic: '最短路', problem_type: 'nope' })).status, 400);
  });

  it('配额耗尽返回 429，且被拒绝的请求不消耗用量', async () => {
    config.ai.generate.enabled = true;
    config.ai.generate.url = 'http://127.0.0.1:1/api/chat';
    config.ai.quota.perFeature = { generate: 1 };
    db.prepare("DELETE FROM ai_usage WHERE feature = 'generate'").run();

    const first = await api('POST', '/api/v1/problems/ai-generate', teacherTok, { topic: '最短路' });
    assert.equal(first.status, 502);

    const second = await api('POST', '/api/v1/problems/ai-generate', teacherTok, { topic: '最短路' });
    assert.equal(second.status, 429);
    assert.equal(second.data.reason, 'ERR_AI_QUOTA_EXCEEDED');

    const used = db.prepare("SELECT count FROM ai_usage WHERE feature = 'generate'").get();
    assert.equal(Number(used.count), 1);
  });

  it('AI 返回草稿可预览，create=true 时落库为隐藏题目并写入样例', async () => {
    config.ai.quota.perFeature = {};
    config.ai.generate.url = 'http://127.0.0.1:1/api/chat'; // 由下方 fetch 补丁接管
    globalThis.fetch = async (url, opts) => {
      if (String(url).startsWith(base)) return realFetch(url, opts);
      const payload = {
        message: {
          content: JSON.stringify({
            problems: [{
              title: 'AGTEST AI 题目',
              description: '给定 n 个点 m 条边，求最短路。',
              input_desc: '第一行 n m',
              output_desc: '输出最短距离',
              hint: '使用 Dijkstra',
              samples: [{ input: '3 2\\n1 2 1\\n', output: '1\\n' }],
              tags: ['图论']
            }]
          })
        }
      };
      return { ok: true, json: async () => payload };
    };

    const preview = await api('POST', '/api/v1/problems/ai-generate', teacherTok, { topic: '最短路', difficulty: 4 });
    assert.equal(preview.status, 200);
    assert.equal(preview.data.created, false);
    assert.equal(preview.data.drafts.length, 1);
    assert.equal(preview.data.drafts[0].title, 'AGTEST AI 题目');

    const created = await api('POST', '/api/v1/problems/ai-generate', teacherTok, { topic: '最短路', difficulty: 4, create: true });
    assert.equal(created.status, 201);
    assert.equal(created.data.created, true);
    const pid = created.data.problem_ids[0];
    const row = db.prepare('SELECT id, title, difficulty, is_hidden, provider FROM problems WHERE id = ?').get(pid);
    assert.equal(row.title, 'AGTEST AI 题目');
    assert.equal(row.difficulty, 4);
    assert.equal(row.is_hidden, 1);
    assert.equal(row.provider, 'AI 生成');
    const samples = db.prepare('SELECT input, output FROM problem_samples WHERE problem_id = ?').all(pid);
    assert.equal(samples.length, 1);
    assert.equal(samples[0].input, '3 2\n1 2 1\n');
    // 清理样例题，避免污染其他用例
    db.prepare('DELETE FROM problem_samples WHERE problem_id = ?').run(pid);
    db.prepare('DELETE FROM problems WHERE id = ?').run(pid);
  });
});
