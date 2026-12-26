// test/testdata-audit.test.js —— 测试数据体检：唯一性、范围极值、非法数据、checker 覆盖度
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('testdata-audit');
const express = require('express');
const db = require('../database/db');
const { auditTestdata, analyzeText } = require('../services/testdataAudit');
const { generateAccessToken } = require('../utils/tokens');

describe('测试数据体检', () => {
  let server;
  let baseUrl;
  let suJwt;
  let userJwt;
  let problemId;

  async function call(method, url, jwt) {
    const res = await fetch(baseUrl + url, {
      method,
      headers: { ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}) }
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: res.status, json };
  }

  before(async () => {
    await db.initDB();
    db.prepare("DELETE FROM users WHERE username IN ('ta_su', 'ta_user')").run();
    const su = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('ta_su', 'h', 'ta_su', 'su')").run();
    const u = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('ta_user', 'h', 'ta_user', 'user')").run();
    suJwt = generateAccessToken(Number(su.lastInsertRowid));
    userJwt = generateAccessToken(Number(u.lastInsertRowid));

    db.prepare("DELETE FROM problems WHERE title = 'TA_TEST'").run();
    const p = db.prepare("INSERT INTO problems (title, compare_mode) VALUES ('TA_TEST', 'text_strict')").run();
    problemId = Number(p.lastInsertRowid);
    db.prepare("INSERT INTO test_cases (problem_id, input_data, output_data, score, sort_order) VALUES (?, '1 2\n', '3\n', 50, 1)").run(problemId);
    db.prepare("INSERT INTO test_cases (problem_id, input_data, output_data, score, sort_order) VALUES (?, '1 2\n', '4\n', 50, 2)").run(problemId);
    db.prepare("INSERT INTO test_cases (problem_id, input_data, output_data, score, sort_order) VALUES (?, '4 5\n', '9\n', 0, 3)").run(problemId);

    const app = express();
    app.use(express.json());
    app.use('/api/v1/problems', require('../routes/problems'));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    db.prepare('DELETE FROM test_cases WHERE problem_id = ?').run(problemId);
    db.prepare('DELETE FROM problems WHERE id = ?').run(problemId);
    db.prepare("DELETE FROM users WHERE username IN ('ta_su', 'ta_user')").run();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('文本统计：数值区间、浮点、行尾空格、NUL', () => {
    const s = analyzeText('1 -2 3.5\nabc  \n');
    assert.equal(s.numbers.min, -2);
    assert.equal(s.numbers.max, 3.5);
    assert.equal(s.numbers.count, 3);
    assert.equal(s.floats, true);
    assert.equal(s.trailingSpaceLines, 1);
    assert.equal(s.nul, false);
    assert.equal(analyzeText('a\0b').nul, true);
  });

  it('同一输入多个标准输出 → MULTI_ANSWER；空输出 → EMPTY_OUTPUT', () => {
    const problem = { id: 990001, compare_mode: 'text_strict', problem_type: 'traditional' };
    const cases = [
      { id: 1, input_data: '1 2\n', output_data: '3\n', score: 50 },
      { id: 2, input_data: '1 2\n', output_data: '4\n', score: 50 },
      { id: 3, input_data: '5\n', output_data: '3.14\n', score: 0 },
      { id: 4, input_data: '6\n', output_data: '', score: 0 }
    ];
    const r = auditTestdata({ problem, testCases: cases, groups: [] });
    const codes = r.issues.map(i => i.code);
    assert.ok(codes.includes('MULTI_ANSWER'));
    assert.ok(codes.includes('EMPTY_OUTPUT'));
    assert.equal(r.duplicates.length, 1);
    assert.deepEqual(r.duplicates[0].case_ids, [1, 2]);
    assert.equal(r.duplicates[0].outputs, 2);

    // 严格比对 + 小数输出 → checker 覆盖不足
    const floatItem = r.checker.items.find(i => i.key === 'FLOAT');
    assert.equal(floatItem.ok, false);
    const uniqueItem = r.checker.items.find(i => i.key === 'UNIQUE_ANSWER');
    assert.equal(uniqueItem.ok, false);
    assert.equal(r.summary.cases, 4);
    assert.ok(r.summary.errors + r.summary.warnings >= 2);
  });

  it('无测试点直接报错；分组/分值配置冲突给提示', () => {
    const empty = auditTestdata({ problem: { id: 990002, compare_mode: 'text_strict' }, testCases: [], groups: [] });
    assert.ok(empty.issues.some(i => i.code === 'NO_TESTDATA' && i.level === 'error'));

    const zero = auditTestdata({
      problem: { id: 990003, compare_mode: 'text_strict' },
      testCases: [{ id: 1, input_data: '1\n', output_data: '1\n', score: 0 }],
      groups: []
    });
    assert.ok(zero.issues.some(i => i.code === 'ZERO_SCORE'));

    const groupIssue = auditTestdata({
      problem: { id: 990004, compare_mode: 'text_strict' },
      testCases: [{ id: 1, input_data: '1\n', output_data: '1\n', score: 100, group_id: 7 }],
      groups: [{ id: 7, subtask_id: 'A' }, { id: 8, subtask_id: 'B' }]
    });
    assert.ok(groupIssue.issues.some(i => i.code === 'EMPTY_GROUP'));
  });

  it('接口：需要 problem.testdata 权限，返回体检结果', async () => {
    const denied = await call('GET', `/api/v1/problems/${problemId}/testdata/audit`, userJwt);
    assert.equal(denied.status, 403);

    const ok = await call('GET', `/api/v1/problems/${problemId}/testdata/audit`, suJwt);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.summary.cases, 3);
    assert.equal(ok.json.summary.analyzed, 3);
    assert.ok(ok.json.issues.some(i => i.code === 'MULTI_ANSWER'));
    assert.equal(ok.json.checker.compare_mode, 'text_strict');
    assert.ok(Array.isArray(ok.json.cases));
    assert.ok(ok.json.ranges.input_bytes.max > 0);
  });
});
