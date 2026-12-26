// test/learning-paths.test.js —— 第 14 项学习路径：CRUD、排序替换、公开/私有、完成进度
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('learning-paths');
const express = require('express');
const db = require('../database/db');
const learningPathRoutes = require('../routes/learningPaths');
const { generateAccessToken } = require('../utils/tokens');

describe('学习路径', () => {
  let server;
  let baseUrl;
  let teacherJwt;
  let memberJwt;
  let memberId;
  let p1;
  let p2;
  let publicPathId;
  let privatePathId;

  async function call(method, url, jwt, body) {
    const res = await fetch(baseUrl + url, {
      method,
      headers: {
        ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: res.status, json };
  }

  before(async () => {
    await db.initDB();
    const app = express();
    app.use(express.json());
    app.use('/api/v1/learning-paths', learningPathRoutes);
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    db.prepare("DELETE FROM users WHERE username IN ('lp_teacher', 'lp_member')").run();
    const teacherId = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('lp_teacher', 'h', 'teacher')").run().lastInsertRowid);
    memberId = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('lp_member', 'h', 'user')").run().lastInsertRowid);
    teacherJwt = generateAccessToken(teacherId);
    memberJwt = generateAccessToken(memberId);

    db.prepare("DELETE FROM problems WHERE title LIKE 'LPTEST%'").run();
    p1 = Number(db.prepare("INSERT INTO problems (title, description, created_by) VALUES ('LPTEST 第一题', 'd', ?)").run(teacherId).lastInsertRowid);
    p2 = Number(db.prepare("INSERT INTO problems (title, description, created_by) VALUES ('LPTEST 第二题', 'd', ?)").run(teacherId).lastInsertRowid);
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.prepare("DELETE FROM learning_paths WHERE title LIKE 'LPTEST%'").run();
    db.prepare('DELETE FROM submissions WHERE user_id = ?').run(memberId);
    db.prepare("DELETE FROM problems WHERE title LIKE 'LPTEST%'").run();
    db.prepare("DELETE FROM users WHERE username IN ('lp_teacher', 'lp_member')").run();
  });

  it('普通用户不能创建路径，教师可以创建公开与私有路径', async () => {
    const denied = await call('POST', '/api/v1/learning-paths', memberJwt, { title: 'LPTEST 拒绝' });
    assert.equal(denied.status, 403);

    const pub = await call('POST', '/api/v1/learning-paths', teacherJwt, { title: 'LPTEST 入门', is_public: true });
    assert.equal(pub.status, 201);
    publicPathId = pub.json.id;
    const priv = await call('POST', '/api/v1/learning-paths', teacherJwt, { title: 'LPTEST 内部', is_public: false });
    assert.equal(priv.status, 201);
    privatePathId = priv.json.id;

    const emptyTitle = await call('POST', '/api/v1/learning-paths', teacherJwt, { title: '  ' });
    assert.equal(emptyTitle.status, 400);
  });

  it('有序题目整体替换：顺序生效、重复与不存在 ID 被处理', async () => {
    const res = await call('PUT', `/api/v1/learning-paths/${publicPathId}/items`, teacherJwt, {
      items: [
        { problem_id: p2, note: '先做这题' },
        { problem_id: p1 },
        { problem_id: p2, note: '重复项应被忽略' }
      ]
    });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.items.map(i => i.problem_id), [p2, p1]);

    const detail = await call('GET', `/api/v1/learning-paths/${publicPathId}`, null);
    assert.equal(detail.json.items.length, 2);
    assert.equal(detail.json.items[0].sort_order, 1);
    assert.equal(detail.json.items[0].note, '先做这题');
    assert.equal(detail.json.progress, null);

    const bad = await call('PUT', `/api/v1/learning-paths/${publicPathId}/items`, teacherJwt, {
      items: [{ problem_id: 99999999 }]
    });
    assert.equal(bad.status, 400);
  });

  it('登录用户查看详情带本人完成进度', async () => {
    db.prepare("INSERT INTO submissions (user_id, problem_id, language, source_code, status) VALUES (?, ?, 'cpp', 'int main(){}', 'accepted')")
      .run(memberId, p1);
    const res = await call('GET', `/api/v1/learning-paths/${publicPathId}`, memberJwt);
    assert.equal(res.status, 200);
    assert.equal(res.json.progress.solved, 1);
    assert.equal(res.json.progress.total, 2);
    assert.equal(res.json.progress.percent, 50);
    const solvedFlags = res.json.items.map(i => [i.problem_id, i.solved]);
    assert.deepEqual(solvedFlags, [[p2, 0], [p1, 1]]);
  });

  it('私有路径仅教师可见，公开路径所有人可见', async () => {
    const asMember = await call('GET', `/api/v1/learning-paths/${privatePathId}`, memberJwt);
    assert.equal(asMember.status, 404);
    const asTeacher = await call('GET', `/api/v1/learning-paths/${privatePathId}`, teacherJwt);
    assert.equal(asTeacher.status, 200);

    const memberList = await call('GET', '/api/v1/learning-paths', memberJwt);
    assert.ok(memberList.json.paths.every(p => p.is_public === 1));
    assert.ok(memberList.json.paths.some(p => p.id === publicPathId));
    assert.ok(!memberList.json.paths.some(p => p.id === privatePathId));

    const teacherList = await call('GET', '/api/v1/learning-paths', teacherJwt);
    assert.ok(teacherList.json.paths.some(p => p.id === privatePathId));
  });

  it('替换为空数组可清空路径，编辑与删除生效', async () => {
    const updated = await call('PUT', `/api/v1/learning-paths/${publicPathId}`, teacherJwt, { title: 'LPTEST 入门（改）', is_public: true });
    assert.equal(updated.json.title, 'LPTEST 入门（改）');

    const cleared = await call('PUT', `/api/v1/learning-paths/${publicPathId}/items`, teacherJwt, { items: [] });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.json.items.length, 0);

    const del = await call('DELETE', `/api/v1/learning-paths/${privatePathId}`, teacherJwt);
    assert.equal(del.status, 200);
    assert.equal((await call('GET', `/api/v1/learning-paths/${privatePathId}`, teacherJwt)).status, 404);
  });
});
