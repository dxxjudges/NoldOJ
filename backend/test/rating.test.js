// test/rating.test.js —— Glicko-2 评分服务 + 判题收口联动（首 AC 加分 / CE 不扣分）
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('rating');
const db = require('../database/db');
const rating = require('../services/rating');
const usersRepo = require('../repositories/users');
const pipeline = require('../services/judge/pipeline');

describe('Glicko-2 评分服务与判题联动', () => {
  let userId;
  let problemId;
  let problem;

  before(async () => {
    await db.initDB();
    db.prepare("DELETE FROM users WHERE username = 'rt_u'").run();
    db.prepare("DELETE FROM problems WHERE title = 'RATING_TEST'").run();
    const u = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('rt_u', 'h', 'rt_u', 'user')").run();
    userId = Number(u.lastInsertRowid);
    const p = db.prepare("INSERT INTO problems (title, difficulty) VALUES ('RATING_TEST', 3)").run();
    problemId = Number(p.lastInsertRowid);
    problem = db.prepare('SELECT * FROM problems WHERE id = ?').get(problemId);
  });

  after(() => {
    db.prepare("DELETE FROM submissions WHERE user_id = ?").run(userId);
    db.prepare("DELETE FROM notifications WHERE user_id = ?").run(userId);
    db.prepare('DELETE FROM problems WHERE id = ?').run(problemId);
    db.prepare("DELETE FROM users WHERE username = 'rt_u'").run();
  });

  it('难度 → 题目 Rating 映射：未设置取中性 1500', () => {
    assert.equal(rating.problemRating(0), 1500);
    assert.equal(rating.problemRating(3), 1440);
    assert.equal(rating.problemRating(5), 1600);
    assert.equal(rating.problemRating(null), 1500);
  });

  it('首 AC 触发 Glicko-2 对局：评分上升、RD 收窄、记录更新时间', async () => {
    const before0 = rating.getPlayer(userId);
    assert.equal(Math.round(before0.rating), 1500);
    assert.equal(Math.round(before0.deviation), 350);

    db.prepare("INSERT INTO submissions (id, user_id, problem_id, language, status, score, first_accepted) VALUES (970001, ?, ?, 'cpp', 'accepted', 100, 0)")
      .run(userId, problemId);
    const sub = db.prepare('SELECT * FROM submissions WHERE id = 970001').get();
    await pipeline.finalizeJudgeResult(sub, problem, 'pending');

    const after1 = rating.getPlayer(userId);
    assert.ok(after1.rating > 1500, `首 AC 后评分应上升，实际 ${after1.rating}`);
    assert.ok(after1.deviation < 350, `首 AC 后 RD 应收窄，实际 ${after1.deviation}`);
    const row = db.prepare('SELECT rating_updated_at FROM users WHERE id = ?').get(userId);
    assert.ok(row.rating_updated_at, '应记录 rating_updated_at');
  });

  it('同题第二道 AC 不再加分（first_accepted 已占位）', async () => {
    const mid = rating.getPlayer(userId);
    db.prepare("INSERT INTO submissions (id, user_id, problem_id, language, status, score, first_accepted) VALUES (970002, ?, ?, 'cpp', 'accepted', 100, 0)")
      .run(userId, problemId);
    const sub = db.prepare('SELECT * FROM submissions WHERE id = 970002').get();
    await pipeline.finalizeJudgeResult(sub, problem, 'wrong_answer');
    const after2 = rating.getPlayer(userId);
    assert.equal(after2.rating, mid.rating, '重复 AC 不应再次触发评分');
  });

  it('编译错误不再扣分（Glicko-2 取代 CE -2）', async () => {
    const mid = rating.getPlayer(userId);
    db.prepare("INSERT INTO submissions (id, user_id, problem_id, language, status, score, first_accepted) VALUES (970003, ?, ?, 'cpp', 'compile_error', 0, 0)")
      .run(userId, problemId);
    const sub = db.prepare('SELECT * FROM submissions WHERE id = 970003').get();
    await pipeline.finalizeJudgeResult(sub, problem, 'pending');
    const after3 = rating.getPlayer(userId);
    assert.equal(after3.rating, mid.rating, 'CE 不应改动 Rating');
  });

  it('管理端手动改分重置 RD/波动率为新用户水平', () => {
    usersRepo.setRating(userId, 1800);
    const u = db.prepare('SELECT rating, rating_deviation, rating_volatility FROM users WHERE id = ?').get(userId);
    assert.equal(u.rating, 1800);
    assert.equal(Math.round(u.rating_deviation), 350);
    assert.ok(Math.abs(u.rating_volatility - 0.06) < 1e-9);
  });
});
