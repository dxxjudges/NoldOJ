// test/contest-replay.test.js —— 第 8 项比赛回放：事件时间序、时间窗过滤、结束/权限门禁
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('contest-replay');
const express = require('express');
const db = require('../database/db');
const contestRoutes = require('../routes/contests');
const { generateAccessToken } = require('../utils/tokens');

describe('比赛回放', () => {
  let server;
  let base;
  let memberTok;
  let teacherTok;
  let contestId;
  let runningContestId;
  let p1;
  let p2;
  let memberId;

  async function api(method, p, token) {
    const res = await fetch(base + p, {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    });
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON */ }
    return { status: res.status, data };
  }

  const sqliteUtc = (ms) => new Date(ms).toISOString().replace('T', ' ').substring(0, 19);
  const hour = 3600 * 1000;

  before(async () => {
    await db.initDB();
    const app = express();
    app.use(express.json());
    app.use('/api/v1/contests', contestRoutes);
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;

    db.prepare("DELETE FROM users WHERE username IN ('rp_member', 'rp_teacher')").run();
    memberId = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('rp_member', 'h', 'user')").run().lastInsertRowid);
    const teacherId = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('rp_teacher', 'h', 'teacher')").run().lastInsertRowid);
    memberTok = generateAccessToken(memberId);
    teacherTok = generateAccessToken(teacherId);

    db.prepare("DELETE FROM contests WHERE title LIKE 'RPTEST%'").run();
    db.prepare("DELETE FROM problems WHERE title LIKE 'RPTEST%'").run();
    p1 = Number(db.prepare("INSERT INTO problems (title, description) VALUES ('RPTEST A', 'd')").run().lastInsertRowid);
    p2 = Number(db.prepare("INSERT INTO problems (title, description) VALUES ('RPTEST B', 'd')").run().lastInsertRowid);

    // 起点对齐到整秒：submissions.created_at 只存到秒，若 start 带毫秒会因截断产生 599/600 抖动
    const start = Math.floor(Date.now() / 1000) * 1000 - 2 * hour;
    const end = start + hour;
    contestId = Number(db.prepare('INSERT INTO contests (title, start_time, end_time, created_by) VALUES (?, ?, ?, ?)')
      .run('RPTEST 已结束', new Date(start).toISOString(), new Date(end).toISOString(), teacherId).lastInsertRowid);
    db.prepare("INSERT INTO contest_problems (contest_id, problem_id, sort_order, alias) VALUES (?, ?, 1, 'A')").run(contestId, p1);
    db.prepare("INSERT INTO contest_problems (contest_id, problem_id, sort_order, alias) VALUES (?, ?, 2, 'B')").run(contestId, p2);

    runningContestId = Number(db.prepare('INSERT INTO contests (title, start_time, end_time, created_by) VALUES (?, ?, ?, ?)')
      .run('RPTEST 进行中', new Date(Date.now() - hour).toISOString(), new Date(Date.now() + hour).toISOString(), teacherId).lastInsertRowid);
    db.prepare("INSERT INTO contest_problems (contest_id, problem_id, sort_order) VALUES (?, ?, 1)").run(runningContestId, p1);

    const ins = db.prepare(`
      INSERT INTO submissions (user_id, problem_id, language, source_code, status, score, created_at)
      VALUES (?, ?, 'cpp', 'code', ?, ?, ?)
    `);
    // 比赛窗口内：先 WA 后 AC（p1），再 AC（p2）
    ins.run(memberId, p1, 'wrong_answer', 0, sqliteUtc(start + 10 * 60000));
    ins.run(memberId, p1, 'accepted', 100, sqliteUtc(start + 20 * 60000));
    ins.run(memberId, p2, 'accepted', 100, sqliteUtc(start + 30 * 60000));
    // 窗口外：比赛开始前 10 分钟
    ins.run(memberId, p1, 'accepted', 100, sqliteUtc(start - 10 * 60000));
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
    const contests = db.prepare("SELECT id FROM contests WHERE title LIKE 'RPTEST%'").all().map(r => r.id);
    if (contests.length) {
      const ph = contests.map(() => '?').join(',');
      db.prepare(`DELETE FROM contest_problems WHERE contest_id IN (${ph})`).run(...contests);
      db.prepare(`DELETE FROM contests WHERE id IN (${ph})`).run(...contests);
    }
    db.prepare("DELETE FROM submissions WHERE source_code = 'code'").run();
    db.prepare("DELETE FROM problems WHERE title LIKE 'RPTEST%'").run();
    db.prepare("DELETE FROM users WHERE username IN ('rp_member', 'rp_teacher')").run();
  });

  it('已结束比赛：按时间升序返回窗口内事件，含 elapsed 与别名', async () => {
    const res = await api('GET', `/api/v1/contests/${contestId}/replay`);
    assert.equal(res.status, 200);
    assert.equal(res.data.ended, true);
    assert.equal(res.data.total_events, 3);
    const events = res.data.events;
    assert.deepEqual(events.map(e => e.status), ['wrong_answer', 'accepted', 'accepted']);
    assert.deepEqual(events.map(e => e.elapsed_seconds), [600, 1200, 1800]);
    assert.equal(events[0].alias, 'A');
    assert.equal(events[2].alias, 'B');
    assert.equal(events[1].accepted, true);
    assert.equal(events[0].accepted, false);
    assert.equal(res.data.contest.scoring_mode, 'acm');
  });

  it('进行中比赛：普通用户 403，staff 可看已发生事件', async () => {
    const denied = await api('GET', `/api/v1/contests/${runningContestId}/replay`, memberTok);
    assert.equal(denied.status, 403);
    const staffView = await api('GET', `/api/v1/contests/${runningContestId}/replay`, teacherTok);
    assert.equal(staffView.status, 200);
    assert.equal(staffView.data.ended, false);
  });

  it('不存在的比赛返回 404', async () => {
    assert.equal((await api('GET', '/api/v1/contests/99999999/replay')).status, 404);
  });
});
