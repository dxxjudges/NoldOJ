// test/rejudge-rating.test.js —— 批量重判二期：Rating 变化量推演 + 人工确认应用（幂等）
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('rejudge-rating');
const express = require('express');
const db = require('../database/db');
const rejudge = require('../services/rejudge');
const judgeQueue = require('../services/judge/queue');
const { generateAccessToken } = require('../utils/tokens');

describe('批量重判二期：Rating 联动与平滑回填', () => {
  let server;
  let baseUrl;
  let suJwt;
  let userA;
  let userB;
  let problemId;
  let batchId;
  const origEnqueue = judgeQueue.enqueueSubmission;

  async function call(method, url, jwt, body) {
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

  function ratingOf(id) {
    return db.prepare('SELECT rating FROM users WHERE id = ?').get(id).rating;
  }

  before(async () => {
    await db.initDB();
    db.prepare("DELETE FROM users WHERE username IN ('rr_su', 'rr_a', 'rr_b')").run();
    db.prepare("DELETE FROM problems WHERE title = 'RR_TEST'").run();
    const su = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('rr_su', 'h', 'rr_su', 'su')").run();
    const ua = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('rr_a', 'h', 'rr_a', 'user')").run();
    const ub = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('rr_b', 'h', 'rr_b', 'user')").run();
    suJwt = generateAccessToken(Number(su.lastInsertRowid));
    userA = Number(ua.lastInsertRowid);
    userB = Number(ub.lastInsertRowid);
    const p = db.prepare("INSERT INTO problems (title, difficulty) VALUES ('RR_TEST', 2)").run();
    problemId = Number(p.lastInsertRowid);

    // A：未解 → 重判后 AC（一场胜局）；B：已解 → 重判后 WA（一场负局）
    db.prepare("INSERT INTO submissions (id, user_id, problem_id, language, status, score) VALUES (982001, ?, ?, 'cpp', 'wrong_answer', 0)").run(userA, problemId);
    db.prepare("INSERT INTO submissions (id, user_id, problem_id, language, status, score) VALUES (982002, ?, ?, 'cpp', 'accepted', 100)").run(userB, problemId);

    judgeQueue.enqueueSubmission = (id) => {
      if (id === 982001) db.prepare("UPDATE submissions SET status = 'accepted', score = 100 WHERE id = ?").run(id);
      else db.prepare("UPDATE submissions SET status = 'wrong_answer', score = 0 WHERE id = ?").run(id);
    };

    const app = express();
    app.use(express.json());
    app.use('/api/v1/rejudge', require('../routes/rejudge'));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    judgeQueue.enqueueSubmission = origEnqueue;
    rejudge.stopWorker();
    db.prepare('DELETE FROM submissions WHERE id IN (982001, 982002)').run();
    db.prepare('DELETE FROM rejudge_batches WHERE problem_id = ?').run(problemId);
    db.prepare("DELETE FROM problems WHERE title = 'RR_TEST'").run();
    db.prepare("DELETE FROM users WHERE username IN ('rr_su', 'rr_a', 'rr_b')").run();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('创建批次时 Rating 尚未变化；批次结束后生成变化量计划（不自动写库）', async () => {
    const created = await call('POST', '/api/v1/rejudge/batches', suJwt, { scope: 'problem', problem_id: problemId });
    assert.equal(created.status, 201);
    batchId = created.json.batch_id;
    rejudge.stopWorker();

    assert.equal(ratingOf(userA), 1500, '重判进行中不应改动 Rating');
    assert.equal(ratingOf(userB), 1500, '重判进行中不应改动 Rating');

    rejudge.tick(); // 投递 982001
    rejudge.tick(); // 回填 982001，投递 982002
    rejudge.tick(); // 回填 982002，批次收敛 + 生成计划

    const batch = db.prepare('SELECT * FROM rejudge_batches WHERE id = ?').get(batchId);
    assert.equal(batch.status, 'done');
    assert.ok(batch.rating_plan, '批次结束应持久化 Rating 变化量计划');
    const plan = JSON.parse(batch.rating_plan);
    const rowA = plan.users.find(u => u.user_id === userA);
    const rowB = plan.users.find(u => u.user_id === userB);
    assert.ok(rowA && rowA.delta.rating > 0, 'A 由未解变已解，评分应上升');
    assert.ok(rowB && rowB.delta.rating < 0, 'B 由已解变未解，评分应下降');
    assert.equal(ratingOf(userA), 1500, '生成计划阶段不得写库');
  });

  it('rating-diff 只读展示推演结果，未应用前用户 Rating 不变', async () => {
    const res = await call('GET', `/api/v1/rejudge/batches/${batchId}/rating-diff`, suJwt);
    assert.equal(res.status, 200);
    assert.equal(res.json.applied, false);
    assert.equal(res.json.rows.length, 2);
    assert.equal(ratingOf(userA), 1500);
  });

  it('应用 Rating 回填：一次性写入，重复应用返回 409 且不叠加', async () => {
    const first = await call('POST', `/api/v1/rejudge/batches/${batchId}/apply-rating`, suJwt);
    assert.equal(first.status, 200);
    assert.equal(first.json.applied_count, 2);
    const afterA = ratingOf(userA);
    const afterB = ratingOf(userB);
    assert.ok(afterA > 1500, `A 应用后应上升，实际 ${afterA}`);
    assert.ok(afterB < 1500, `B 应用后应下降，实际 ${afterB}`);

    const again = await call('POST', `/api/v1/rejudge/batches/${batchId}/apply-rating`, suJwt);
    assert.equal(again.status, 409);
    assert.equal(ratingOf(userA), afterA, '重复应用不得再次改动 Rating');
    assert.equal(ratingOf(userB), afterB, '重复应用不得再次改动 Rating');

    // first_accepted 占位与推演对齐：A 的 AC 提交被标记，B 已无 AC 故清空
    assert.equal(db.prepare('SELECT first_accepted FROM submissions WHERE id = 982001').get().first_accepted, 1,
      'A 应用后应标记首 AC 占位，避免用户下次正常 AC 时重复计分');
    assert.equal(db.prepare('SELECT first_accepted FROM submissions WHERE id = 982002').get().first_accepted, 0,
      'B 应用后该题已无 AC，占位应清空');
  });

  it('已应用批次再次生成计划被拒绝', async () => {
    const plan = rejudge.computeRatingPlan(batchId);
    assert.equal(plan.ok, false);
    assert.equal(plan.applied, true);
  });
});
