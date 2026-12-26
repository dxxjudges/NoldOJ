// test/batch-rejudge.test.js —— 批量重判（一期）：范围筛选、幂等、限速调度、判定对照、榜单变化量
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('batch-rejudge');
const express = require('express');
const db = require('../database/db');
const rejudge = require('../services/rejudge');
const judgeQueue = require('../services/judge/queue');
const { generateAccessToken } = require('../utils/tokens');

describe('批量重判（一期，不联动 Rating）', () => {
  let server;
  let baseUrl;
  let suJwt;
  let userJwt;
  let problemId;
  let userA;
  let userB;
  const origEnqueue = judgeQueue.enqueueSubmission;
  let enqueued = [];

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

  before(async () => {
    await db.initDB();
    db.prepare("DELETE FROM users WHERE username IN ('rj_su', 'rj_a', 'rj_b')").run();
    db.prepare("DELETE FROM problems WHERE title = 'RJ_TEST'").run();
    const su = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('rj_su', 'h', 'rj_su', 'su')").run();
    const ua = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('rj_a', 'h', 'rj_a', 'user')").run();
    const ub = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('rj_b', 'h', 'rj_b', 'user')").run();
    suJwt = generateAccessToken(Number(su.lastInsertRowid));
    userJwt = generateAccessToken(Number(ua.lastInsertRowid));
    userA = Number(ua.lastInsertRowid);
    userB = Number(ub.lastInsertRowid);
    const p = db.prepare("INSERT INTO problems (title) VALUES ('RJ_TEST')").run();
    problemId = Number(p.lastInsertRowid);

    db.prepare("INSERT INTO submissions (id, user_id, problem_id, language, status, score) VALUES (980001, ?, ?, 'cpp', 'accepted', 100)").run(userA, problemId);
    db.prepare("INSERT INTO submissions (id, user_id, problem_id, language, status, score) VALUES (980002, ?, ?, 'cpp', 'wrong_answer', 0)").run(userB, problemId);
    db.prepare("INSERT INTO submissions (id, user_id, problem_id, language, status, score) VALUES (980003, ?, ?, 'cpp', 'pending', 0)").run(userB, problemId);

    // 判题链路替身：入队即视为已判完，便于在不启动沙箱的情况下驱动 tick
    judgeQueue.enqueueSubmission = (id) => {
      enqueued.push(id);
      const target = id === 980002 ? 'accepted' : 'accepted';
      db.prepare('UPDATE submissions SET status = ?, score = 100 WHERE id = ?').run(target, id);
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
    db.prepare('DELETE FROM submissions WHERE id IN (980001, 980002, 980003)').run();
    db.prepare("DELETE FROM rejudge_batches WHERE problem_id = ?").run(problemId);
    db.prepare("DELETE FROM problems WHERE title = 'RJ_TEST'").run();
    db.prepare("DELETE FROM users WHERE username IN ('rj_su', 'rj_a', 'rj_b')").run();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('仅 submission.rejudge 持有人可用', async () => {
    const denied = await call('POST', '/api/v1/rejudge/preview', userJwt, { scope: 'problem', problem_id: problemId });
    assert.equal(denied.status, 403);
  });

  it('预览只统计已结束判定的提交', async () => {
    const res = await call('POST', '/api/v1/rejudge/preview', suJwt, { scope: 'problem', problem_id: problemId });
    assert.equal(res.status, 200);
    assert.equal(res.json.count, 2, 'pending 中的提交不应纳入');
    assert.equal(res.json.over_limit, false);

    const bad = await call('POST', '/api/v1/rejudge/preview', suJwt, { scope: 'problem' });
    assert.equal(bad.status, 400);
  });

  it('创建批次：落库条目 + 旧判定对照 + 幂等唯一约束', async () => {
    const res = await call('POST', '/api/v1/rejudge/batches', suJwt, { scope: 'problem', problem_id: problemId });
    assert.equal(res.status, 201);
    rejudge.stopWorker(); // 测试内手动驱动 tick，避免后台定时器干扰断言
    assert.equal(res.json.total, 2);
    const batchId = res.json.batch_id;

    const items = db.prepare('SELECT * FROM rejudge_items WHERE batch_id = ? ORDER BY id').all(batchId);
    assert.equal(items.length, 2);
    assert.equal(items[0].old_status, 'accepted');
    assert.equal(items[1].old_status, 'wrong_answer');
    assert.equal(items[1].old_score, 0);

    // 同一批次内重复插入同一条提交：唯一约束兜底，不会重复审计
    assert.throws(() => {
      db.prepare("INSERT INTO rejudge_items (batch_id, submission_id, old_status, state) VALUES (?, 980002, 'wrong_answer', 'pending')").run(batchId);
    });
    db.prepare("INSERT OR IGNORE INTO rejudge_items (batch_id, submission_id, old_status, state) VALUES (?, 980002, 'wrong_answer', 'pending')").run(batchId);
    assert.equal(db.prepare('SELECT COUNT(*) AS c FROM rejudge_items WHERE batch_id = ?').get(batchId).c, 2);

    // 判定中提交不参与：换成 user 维度也一样
    const byUser = await call('POST', '/api/v1/rejudge/preview', suJwt, { scope: 'user', user_id: userB });
    assert.equal(byUser.json.count, 1);
  });

  it('调度：每秒一条、判完回填新旧对照、批次收敛为 done', async () => {
    const batchId = db.prepare('SELECT MAX(id) AS m FROM rejudge_batches').get().m;
    assert.ok(rejudge.isRatingSuppressed(980001) === true, '待重判提交应抑制 Rating');

    enqueued = [];
    rejudge.tick();
    assert.deepEqual(enqueued, [980001], '一个 tick 只投递一条（限速）');
    assert.equal(db.prepare("SELECT state FROM rejudge_items WHERE submission_id = 980001 AND batch_id = ?").get(batchId).state, 'queued');

    rejudge.tick(); // 回填 980001，再投递 980002
    assert.equal(db.prepare("SELECT state FROM rejudge_items WHERE submission_id = 980001 AND batch_id = ?").get(batchId).state, 'done');
    assert.deepEqual(enqueued, [980001, 980002]);

    rejudge.tick(); // 回填 980002，批次收敛
    const batch = db.prepare('SELECT * FROM rejudge_batches WHERE id = ?').get(batchId);
    assert.equal(batch.status, 'done');
    assert.equal(batch.finished, 2);
    assert.ok(batch.finished_at);

    const item = db.prepare('SELECT * FROM rejudge_items WHERE submission_id = 980002 AND batch_id = ?').get(batchId);
    assert.equal(item.state, 'done');
    assert.equal(item.old_status, 'wrong_answer');
    assert.equal(item.new_status, 'accepted');
    assert.equal(item.new_score, 100);
    assert.equal(rejudge.isRatingSuppressed(980001), false, '批次结束后不再抑制 Rating');
  });

  it('榜单变化量：快照 vs 当前，只看变化用户', async () => {
    const batchId = db.prepare('SELECT MAX(id) AS m FROM rejudge_batches').get().m;
    const res = await call('GET', `/api/v1/rejudge/batches/${batchId}/diff`, suJwt);
    assert.equal(res.status, 200);
    assert.ok(res.json.changed >= 1);
    const row = res.json.rows.find(r => r.user_id === userB);
    assert.ok(row, 'WA→AC 的用户必须出现在变化量里');
    assert.equal(row.before.solved, 0);
    assert.equal(row.after.solved, 1);
    assert.equal(row.delta.score, 100);
  });

  it('批次列表与详情可读，取消后剩余条目标记 failed', async () => {
    const list = await call('GET', '/api/v1/rejudge/batches', suJwt);
    assert.equal(list.status, 200);
    assert.ok(list.json.total >= 1);

    const batchId = db.prepare('SELECT MAX(id) AS m FROM rejudge_batches').get().m;
    const detail = await call('GET', `/api/v1/rejudge/batches/${batchId}`, suJwt);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.batch.id, batchId);
    assert.equal(detail.json.items.length, 2);

    assert.equal((await call('POST', `/api/v1/rejudge/batches/${batchId}/cancel`, suJwt)).status, 409);

    const again = await call('POST', '/api/v1/rejudge/batches', suJwt, { scope: 'problem', problem_id: problemId });
    assert.equal(again.status, 201);
    rejudge.stopWorker();
    const cancelled = await call('POST', `/api/v1/rejudge/batches/${again.json.batch_id}/cancel`, suJwt);
    assert.equal(cancelled.status, 200);
    const left = db.prepare("SELECT COUNT(*) AS c FROM rejudge_items WHERE batch_id = ? AND state = 'failed'").get(again.json.batch_id).c;
    assert.equal(left, 2);
  });
});
