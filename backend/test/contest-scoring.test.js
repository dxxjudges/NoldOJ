// test/contest-scoring.test.js —— 赛制细分：ACM 罚时 / OI 总分 / 渐进放题 / 字段校验
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('contest-scoring');
const express = require('express');
const db = require('../database/db');
const { generateAccessToken } = require('../utils/tokens');

describe('比赛赛制细分', () => {
  let server;
  let baseUrl;
  let suJwt;
  let aJwt;
  let cJwt;
  let userIds = {};
  let problemIds = [];
  let acmContestId;
  let releaseContestId;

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

  function sqliteUtc(ms) {
    return new Date(ms).toISOString().replace('T', ' ').substring(0, 19);
  }

  before(async () => {
    await db.initDB();
    db.prepare("DELETE FROM users WHERE username IN ('cs_su', 'cs_a', 'cs_b', 'cs_c')").run();
    const su = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('cs_su', 'h', 'cs_su', 'su')").run();
    const a = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('cs_a', 'h', 'A', 'user')").run();
    const b = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('cs_b', 'h', 'B', 'user')").run();
    const c = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('cs_c', 'h', 'C', 'user')").run();
    suJwt = generateAccessToken(Number(su.lastInsertRowid));
    aJwt = generateAccessToken(Number(a.lastInsertRowid));
    cJwt = generateAccessToken(Number(c.lastInsertRowid));
    userIds = { su: Number(su.lastInsertRowid), a: Number(a.lastInsertRowid), b: Number(b.lastInsertRowid), c: Number(c.lastInsertRowid) };

    problemIds = [];
    for (const title of ['CS_P1', 'CS_P2']) {
      const p = db.prepare('INSERT INTO problems (title) VALUES (?)').run(title);
      problemIds.push(Number(p.lastInsertRowid));
    }

    acmContestId = Number(db.prepare(`INSERT INTO contests (title, start_time, end_time, scoring_mode, penalty_minutes)
      VALUES ('CS_ACM', '2026-01-01T00:00:00.000Z', '2026-01-01T05:00:00.000Z', 'acm', 20)`).run().lastInsertRowid);
    releaseContestId = Number(db.prepare(`INSERT INTO contests (title, start_time, end_time, scoring_mode, penalty_minutes, release_mode, release_interval_minutes)
      VALUES ('CS_RELEASE', ?, ?, 'acm', 20, 'schedule', 10)`).run(
      sqliteUtc(Date.now() - 5 * 60000), sqliteUtc(Date.now() + 55 * 60000)).lastInsertRowid);

    for (const cid of [acmContestId, releaseContestId]) {
      problemIds.forEach((pid, i) => {
        db.prepare('INSERT INTO contest_problems (contest_id, problem_id, sort_order) VALUES (?, ?, ?)').run(cid, pid, i + 1);
      });
      for (const uid of [userIds.a, userIds.b, userIds.c]) {
        db.prepare('INSERT INTO contest_participants (contest_id, user_id) VALUES (?, ?)').run(cid, uid);
      }
    }

    // A：两次 WA 后 30 分钟 AC → 罚时 30 + 40 = 70；B：10 分钟直接 AC → 罚时 10
    const base = new Date('2026-01-01T00:00:00.000Z').getTime();
    const ins = db.prepare('INSERT INTO submissions (user_id, problem_id, language, status, score, time_used, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    ins.run(userIds.a, problemIds[0], 'cpp', 'wrong_answer', 0, 10, sqliteUtc(base + 5 * 60000));
    ins.run(userIds.a, problemIds[0], 'cpp', 'wrong_answer', 0, 10, sqliteUtc(base + 10 * 60000));
    ins.run(userIds.a, problemIds[0], 'cpp', 'accepted', 100, 12, sqliteUtc(base + 30 * 60000));
    ins.run(userIds.b, problemIds[0], 'cpp', 'accepted', 100, 8, sqliteUtc(base + 10 * 60000));

    const app = express();
    app.use(express.json());
    app.use('/api/v1/contests', require('../routes/contests'));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    for (const cid of [acmContestId, releaseContestId]) {
      db.prepare('DELETE FROM submissions WHERE problem_id IN (SELECT problem_id FROM contest_problems WHERE contest_id = ?)').run(cid);
      db.prepare('DELETE FROM contest_participants WHERE contest_id = ?').run(cid);
      db.prepare('DELETE FROM contest_problems WHERE contest_id = ?').run(cid);
      db.prepare('DELETE FROM contests WHERE id = ?').run(cid);
    }
    db.prepare("DELETE FROM submissions WHERE problem_id IN (SELECT id FROM problems WHERE title LIKE 'CS_P%')").run();
    db.prepare("DELETE FROM problems WHERE title LIKE 'CS_P%'").run();
    db.prepare("DELETE FROM users WHERE username IN ('cs_su', 'cs_a', 'cs_b', 'cs_c')").run();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('ACM 榜：按解题数 → 罚时排序，错误提交计入罚时', async () => {
    const res = await call('GET', `/api/v1/contests/${acmContestId}/leaderboard`, aJwt);
    assert.equal(res.status, 200);
    assert.equal(res.json.scoring_mode, 'acm');
    assert.equal(res.json.penalty_minutes, 20);
    const rows = res.json.leaderboard;
    assert.equal(rows[0].username, 'cs_b');
    assert.equal(rows[0].solved, 1);
    assert.equal(rows[0].penalty, 10);
    assert.equal(rows[1].username, 'cs_a');
    assert.equal(rows[1].solved, 1);
    assert.equal(rows[1].penalty, 70, '30 分钟 AC + 2 次错交 × 20 分钟');
    assert.equal(rows[1].problems[problemIds[0]].attempts, 2);
  });

  it('OI 榜：累计每题得分（含部分分），不看罚时', async () => {
    const upd = await call('PUT', `/api/v1/contests/${acmContestId}`, suJwt, { scoring_mode: 'oi' });
    assert.equal(upd.status, 200);
    // C 在两道题上拿到部分分：40 + 60
    const base = new Date('2026-01-01T00:00:00.000Z').getTime();
    const ins = db.prepare('INSERT INTO submissions (user_id, problem_id, language, status, score, time_used, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    ins.run(userIds.c, problemIds[0], 'cpp', 'wrong_answer', 40, 30, sqliteUtc(base + 60 * 60000));
    ins.run(userIds.c, problemIds[1], 'cpp', 'wrong_answer', 80, 30, sqliteUtc(base + 90 * 60000));

    const res = await call('GET', `/api/v1/contests/${acmContestId}/leaderboard`, aJwt);
    assert.equal(res.json.scoring_mode, 'oi');
    assert.equal(res.json.leaderboard[0].username, 'cs_c');
    assert.equal(res.json.leaderboard[0].total_score, 120);
    const aRow = res.json.leaderboard.find(r => r.username === 'cs_a');
    assert.equal(aRow.total_score, 100);
    assert.equal(aRow.penalty, 0, 'OI 赛制不算罚时');

    await call('PUT', `/api/v1/contests/${acmContestId}`, suJwt, { scoring_mode: 'acm' });
  });

  it('渐进放题：未解锁题目的提交不计入榜单，题目列表标记 locked', async () => {
    // 第 2 题在开场 10 分钟后才解锁；这条提交发生在解锁前
    db.prepare('INSERT INTO submissions (user_id, problem_id, language, status, score, time_used, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(userIds.c, problemIds[1], 'cpp', 'accepted', 100, 5, sqliteUtc(Date.now() - 60000));

    const lb = await call('GET', `/api/v1/contests/${releaseContestId}/leaderboard`, cJwt);
    assert.equal(lb.status, 200);
    assert.equal(lb.json.release_mode, 'schedule');
    assert.equal(lb.json.release_interval_minutes, 10);
    const unlockAt = lb.json.release_at[problemIds[1]];
    assert.ok(unlockAt > Date.now(), '第二题此刻应仍未解锁');
    assert.equal(lb.json.leaderboard.find(r => r.username === 'cs_c'), undefined, '解锁前的提交不得计入');

    const detail = await call('GET', `/api/v1/contests/${releaseContestId}`, cJwt);
    assert.equal(detail.status, 200);
    const list = detail.json.problems;
    assert.equal(list.length, 2);
    assert.equal(list[0].locked, false);
    assert.equal(list[1].locked, true);
    assert.equal(list[1].title, '', '锁定题目不得提前泄露标题');

    // staff 视角始终可见全部题目
    const staffView = await call('GET', `/api/v1/contests/${releaseContestId}`, suJwt);
    assert.equal(staffView.json.problems[1].title, 'CS_P2');
    assert.equal(staffView.json.problems[1].locked, false);
  });

  it('字段校验：非法赛制/越界罚时/缺放题间隔一律 400', async () => {
    const base = { title: 'CS_BAD', start_time: '2026-02-01T00:00:00.000Z', end_time: '2026-02-01T02:00:00.000Z' };
    for (const bad of [
      { scoring_mode: 'ioi' },
      { penalty_minutes: -1 },
      { penalty_minutes: 601 },
      { release_mode: 'later' },
      { release_mode: 'schedule', release_interval_minutes: 0 },
      { release_interval_minutes: 2000 }
    ]) {
      const res = await call('POST', '/api/v1/contests', suJwt, { ...base, ...bad });
      assert.equal(res.status, 400, JSON.stringify(bad));
    }
    const ok = await call('POST', '/api/v1/contests', suJwt, { ...base, scoring_mode: 'oi', penalty_minutes: 5 });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.scoring_mode, 'oi');
    assert.equal(ok.json.penalty_minutes, 5);
    db.prepare('DELETE FROM contests WHERE id = ?').run(ok.json.id);
  });
});
