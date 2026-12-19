// test/ai-settings.test.js —— 按题目 / 比赛 / 试卷独立设置 AI 功能单元测试
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('ai-settings');
const express = require('express');
const db = require('../database/db');
const { generateAccessToken } = require('../utils/tokens');
const { resolveAiFeatureConfig } = require('../services/aiSettings');
const { reviewCode } = require('../services/security');

describe('按题目 / 比赛 / 试卷独立配置 AI 功能', () => {
  let server;
  let baseUrl;
  let stuToken;
  let teacherToken;
  let problemId;
  let contestId;
  let examId;

  before(async () => {
    await db.initDB();
    const tag = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    const stuId = Number(db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES (?, 'h', 'Stu', 'user')").run(`ais_stu_${tag}`).lastInsertRowid);
    const tId = Number(db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES (?, 'h', 'Tea', 'teacher')").run(`ais_tea_${tag}`).lastInsertRowid);
    stuToken = generateAccessToken(stuId);
    teacherToken = generateAccessToken(tId);

    problemId = Number(db.prepare("INSERT INTO problems (title, description, time_limit, memory_limit, created_by) VALUES ('AI CFG P1', 'd', 1000, 256, ?)").run(tId).lastInsertRowid);
    contestId = Number(db.prepare("INSERT INTO contests (title, description, start_time, end_time, created_by) VALUES ('AI CFG C1', 'd', '2025-01-01T10:00:00Z', '2099-01-01T12:00:00Z', ?)").run(tId).lastInsertRowid);
    examId = Number(db.prepare("INSERT INTO exams (title, description, total_score, allow_ai_grading, creator_id) VALUES ('AI CFG E1', 'd', 100, 1, ?)").run(tId).lastInsertRowid);

    const app = express();
    app.use(express.json());
    app.use('/api/v1/ai-settings', require('../routes/aiSettings'));
    await new Promise(resolve => {
      server = app.listen(0, () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  after(() => {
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
    return { status: res.status, data: await res.json() };
  }

  it('无权限普通用户无法读取或修改实体 AI 设置', async () => {
    const g = await req('GET', `/api/v1/ai-settings/problem/${problemId}`, stuToken);
    assert.equal(g.status, 403);
    const p = await req('PUT', `/api/v1/ai-settings/problem/${problemId}`, stuToken, { settings: { hint: { enabled: false } } });
    assert.equal(p.status, 403);
  });

  it('校验非法实体类型、非法功能键、非法 URL 与非法 token 预算', async () => {
    const badEntity = await req('GET', '/api/v1/ai-settings/article/1', teacherToken);
    assert.equal(badEntity.status, 400);
    const badFeat = await req('PUT', `/api/v1/ai-settings/problem/${problemId}`, teacherToken, { settings: { grading: { enabled: false } } });
    assert.equal(badFeat.status, 400);
    const badUrl = await req('PUT', `/api/v1/ai-settings/problem/${problemId}`, teacherToken, { settings: { hint: { url: 'javascript:alert(1)' } } });
    assert.equal(badUrl.status, 400);
    const badCtx = await req('PUT', `/api/v1/ai-settings/contest/${contestId}`, teacherToken, { settings: { summary: { max_context_tokens: 100 } } });
    assert.equal(badCtx.status, 400);
  });

  it('题目 AI 独立设置：支持启停/模型/URL/API Key 覆盖且不回传明文 Key', async () => {
    const putRes = await req('PUT', `/api/v1/ai-settings/problem/${problemId}`, teacherToken, {
      settings: {
        hint: { enabled: true, url: 'https://api.example.com/v1/chat/completions', model: 'gpt-4o-mini', api_key: 'sk-secret-problem-key' },
        testdata: { enabled: false },
        security: { enabled: false }
      }
    });
    assert.equal(putRes.status, 200);
    const serialized = JSON.stringify(putRes.data);
    assert.ok(!serialized.includes('sk-secret-problem-key'), '响应不得泄露 API Key 明文');
    const hint = putRes.data.features.find(f => f.feature_key === 'hint');
    assert.equal(hint.override.enabled, true);
    assert.equal(hint.override.has_api_key, true);
    assert.equal(hint.effective.model, 'gpt-4o-mini');

    const resolvedHint = resolveAiFeatureConfig('hint', { problemId });
    assert.equal(resolvedHint.enabled, true);
    assert.equal(resolvedHint.model, 'gpt-4o-mini');
    assert.equal(resolvedHint.key, 'sk-secret-problem-key');

    const resolvedTestdata = resolveAiFeatureConfig('testdata', { problemId });
    assert.equal(resolvedTestdata.explicitDisabled, true);

    // 针对该题关闭 security 时 reviewCode 直接放行
    const secCfg = resolveAiFeatureConfig('security', { problemId });
    const review = await reviewCode('x'.repeat(100), 'cpp', secCfg);
    assert.equal(review.safe, true);

    // clear_api_key 可清除独立 Key
    const clr = await req('PUT', `/api/v1/ai-settings/problem/${problemId}`, teacherToken, {
      settings: { hint: { clear_api_key: true } }
    });
    assert.equal(clr.status, 200);
    assert.equal(clr.data.features.find(f => f.feature_key === 'hint').override.has_api_key, false);
  });

  it('比赛与试卷覆盖优先级高于题目，且试卷 grading 同步兼容旧字段 allow_ai_grading', async () => {
    // 比赛关闭 hint，优先于题目开启 hint
    const cRes = await req('PUT', `/api/v1/ai-settings/contest/${contestId}`, teacherToken, {
      settings: {
        hint: { enabled: false },
        summary: { enabled: true, model: 'qwen-max', max_context_tokens: 24000 }
      }
    });
    assert.equal(cRes.status, 200);
    const mergedHint = resolveAiFeatureConfig('hint', { problemId, contestId });
    assert.equal(mergedHint.explicitDisabled, true);

    const sumCfg = resolveAiFeatureConfig('summary', { contestId });
    assert.equal(sumCfg.enabled, true);
    assert.equal(sumCfg.model, 'qwen-max');
    assert.equal(sumCfg.maxContextTokens, 24000);

    // 试卷关闭 grading -> 同步 exams.allow_ai_grading = 0
    const eRes = await req('PUT', `/api/v1/ai-settings/exam/${examId}`, teacherToken, {
      settings: {
        grading: { enabled: false },
        summary: { enabled: false }
      }
    });
    assert.equal(eRes.status, 200);
    const examRow = db.prepare('SELECT allow_ai_grading FROM exams WHERE id = ?').get(examId);
    assert.equal(examRow.allow_ai_grading, 0);
    assert.equal(resolveAiFeatureConfig('grading', { examId }).explicitDisabled, true);
    assert.equal(resolveAiFeatureConfig('summary', { examId }).explicitDisabled, true);

    // 恢复为跟随全局（null）-> allow_ai_grading 恢复 1
    const eRestore = await req('PUT', `/api/v1/ai-settings/exam/${examId}`, teacherToken, {
      settings: { grading: { enabled: null } }
    });
    assert.equal(eRestore.status, 200);
    assert.equal(db.prepare('SELECT allow_ai_grading FROM exams WHERE id = ?').get(examId).allow_ai_grading, 1);
  });
});
