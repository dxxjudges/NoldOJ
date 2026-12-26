// test/certificate.test.js —— 第 21 项参赛证书：结束校验、权限、未参赛 404、字段完整
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('certificate');
const express = require('express');
const db = require('../database/db');
const contestRoutes = require('../routes/contests');
const { generateAccessToken } = require('../utils/tokens');

describe('参赛证书', () => {
  let server;
  let base;
  let memberTok;
  let strangerTok;
  let teacherTok;
  let contestId;
  let runningContestId;
  let memberId;
  let strangerId;

  async function api(p, token) {
    const res = await fetch(base + p, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON */ }
    return { status: res.status, data };
  }

  const hour = 3600 * 1000;

  before(async () => {
    await db.initDB();
    const app = express();
    app.use(express.json());
    app.use('/api/v1/contests', contestRoutes);
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;

    db.prepare("DELETE FROM users WHERE username IN ('ct_member', 'ct_stranger', 'ct_teacher')").run();
    memberId = Number(db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('ct_member', 'h', '参赛者', 'user')").run().lastInsertRowid);
    strangerId = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('ct_stranger', 'h', 'user')").run().lastInsertRowid);
    const teacherId = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('ct_teacher', 'h', 'teacher')").run().lastInsertRowid);
    memberTok = generateAccessToken(memberId);
    strangerTok = generateAccessToken(strangerId);
    teacherTok = generateAccessToken(teacherId);

    db.prepare("DELETE FROM contests WHERE title LIKE 'CTTES%'").run();
    db.prepare("DELETE FROM problems WHERE title LIKE 'CTTES%'").run();
    const p1 = Number(db.prepare("INSERT INTO problems (title, description) VALUES ('CTTES A', 'd')").run().lastInsertRowid);

    const start = Date.now() - 2 * hour;
    const end = Date.now() - hour;
    contestId = Number(db.prepare('INSERT INTO contests (title, start_time, end_time, created_by) VALUES (?, ?, ?, ?)')
      .run('CTTES 已结束', new Date(start).toISOString(), new Date(end).toISOString(), teacherId).lastInsertRowid);
    db.prepare('INSERT INTO contest_problems (contest_id, problem_id, sort_order) VALUES (?, ?, 1)').run(contestId, p1);
    db.prepare('INSERT INTO contest_participants (contest_id, user_id) VALUES (?, ?)').run(contestId, memberId);

    runningContestId = Number(db.prepare('INSERT INTO contests (title, start_time, end_time, created_by) VALUES (?, ?, ?, ?)')
      .run('CTTES 进行中', new Date(Date.now() - hour).toISOString(), new Date(Date.now() + hour).toISOString(), teacherId).lastInsertRowid);
    db.prepare('INSERT INTO contest_problems (contest_id, problem_id, sort_order) VALUES (?, ?, 1)').run(runningContestId, p1);
    db.prepare('INSERT INTO contest_participants (contest_id, user_id) VALUES (?, ?)').run(runningContestId, memberId);

    db.prepare(`
      INSERT INTO submissions (user_id, problem_id, language, source_code, status, score, created_at)
      VALUES (?, ?, 'cpp', 'code', 'accepted', 100, ?)
    `).run(memberId, p1, new Date(start + 30 * 60000).toISOString().replace('T', ' ').substring(0, 19));
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
    const contests = db.prepare("SELECT id FROM contests WHERE title LIKE 'CTTES%'").all().map(r => r.id);
    if (contests.length) {
      const ph = contests.map(() => '?').join(',');
      db.prepare(`DELETE FROM contest_problems WHERE contest_id IN (${ph})`).run(...contests);
      db.prepare(`DELETE FROM contest_participants WHERE contest_id IN (${ph})`).run(...contests);
      db.prepare(`DELETE FROM contests WHERE id IN (${ph})`).run(...contests);
    }
    db.prepare("DELETE FROM submissions WHERE source_code = 'code'").run();
    db.prepare("DELETE FROM problems WHERE title LIKE 'CTTES%'").run();
    db.prepare("DELETE FROM users WHERE username IN ('ct_member', 'ct_stranger', 'ct_teacher')").run();
  });

  it('本人可获取证书：名次/解题数/总分与榜单一致', async () => {
    const res = await api(`/api/v1/contests/${contestId}/certificate/me`, memberTok);
    assert.equal(res.status, 200);
    assert.equal(res.data.user.id, memberId);
    assert.equal(res.data.user.nickname, '参赛者');
    assert.equal(res.data.rank, 1);
    assert.equal(res.data.solved, 1);
    assert.equal(res.data.score, 100);
    assert.equal(res.data.contest.title, 'CTTES 已结束');
    assert.equal(res.data.contest.scoring_mode, 'acm');
    assert.equal(res.data.total_participants, 1);
    assert.ok(res.data.issued_at);
  });

  it('未登录 /me 401；他人无权查看，教师可查看', async () => {
    assert.equal((await api(`/api/v1/contests/${contestId}/certificate/me`)).status, 401);
    assert.equal((await api(`/api/v1/contests/${contestId}/certificate/${memberId}`, strangerTok)).status, 403);
    const staff = await api(`/api/v1/contests/${contestId}/certificate/${memberId}`, teacherTok);
    assert.equal(staff.status, 200);
    assert.equal(staff.data.user.id, memberId);
  });

  it('比赛未结束 400；未参赛用户 404', async () => {
    assert.equal((await api(`/api/v1/contests/${runningContestId}/certificate/me`, memberTok)).status, 400);
    assert.equal((await api(`/api/v1/contests/${contestId}/certificate/me`, strangerTok)).status, 404);
  });
});
