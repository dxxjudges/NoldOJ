// test/knowledge-graph.test.js —— 第 12 项知识点图谱：CRUD、题目打标、图谱节点/边
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('knowledge-graph');
const express = require('express');
const db = require('../database/db');
const knowledgeRoutes = require('../routes/knowledgePoints');
const problemRoutes = require('../routes/problems');
const { generateAccessToken } = require('../utils/tokens');

describe('知识点图谱', () => {
  let server;
  let baseUrl;
  let teacherJwt;
  let memberJwt;
  let teacherId;
  let problemA;
  let problemB;
  const kp = {};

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
    app.use('/api/v1/knowledge-points', knowledgeRoutes);
    app.use('/api/v1/problems', problemRoutes);
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;

    db.prepare("DELETE FROM users WHERE username IN ('kg_teacher', 'kg_member')").run();
    teacherId = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('kg_teacher', 'h', 'teacher')").run().lastInsertRowid);
    const memberId = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('kg_member', 'h', 'user')").run().lastInsertRowid);
    teacherJwt = generateAccessToken(teacherId);
    memberJwt = generateAccessToken(memberId);

    db.prepare("DELETE FROM problems WHERE title LIKE 'KGTEST%'").run();
    problemA = Number(db.prepare("INSERT INTO problems (title, description, created_by) VALUES ('KGTEST A', 'd', ?)").run(teacherId).lastInsertRowid);
    problemB = Number(db.prepare("INSERT INTO problems (title, description, created_by) VALUES ('KGTEST B', 'd', ?)").run(teacherId).lastInsertRowid);
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.prepare('DELETE FROM problem_knowledge_points WHERE problem_id IN (?, ?)').run(problemA, problemB);
    db.prepare("DELETE FROM knowledge_points WHERE name LIKE 'KGTEST%'").run();
    db.prepare("DELETE FROM problems WHERE title LIKE 'KGTEST%'").run();
    db.prepare("DELETE FROM users WHERE username IN ('kg_teacher', 'kg_member')").run();
  });

  it('教师可创建知识点，普通用户被拒绝，重名返回 409', async () => {
    const denied = await call('POST', '/api/v1/knowledge-points', memberJwt, { name: 'KGTEST-图论' });
    assert.equal(denied.status, 403);

    for (const name of ['KGTEST-图论', 'KGTEST-动态规划', 'KGTEST-贪心']) {
      const res = await call('POST', '/api/v1/knowledge-points', teacherJwt, { name });
      assert.equal(res.status, 201);
      kp[name.split('-')[1]] = res.json.id;
    }
    const dup = await call('POST', '/api/v1/knowledge-points', teacherJwt, { name: 'KGTEST-图论' });
    assert.equal(dup.status, 409);
    const empty = await call('POST', '/api/v1/knowledge-points', teacherJwt, { name: '   ' });
    assert.equal(empty.status, 400);
  });

  it('题目打标：非法校验、整体替换与重复调用幂等', async () => {
    const bad = await call('PUT', `/api/v1/problems/${problemA}/knowledge-points`, teacherJwt, { knowledge_point_ids: [99999999] });
    assert.equal(bad.status, 400);

    const first = await call('PUT', `/api/v1/problems/${problemA}/knowledge-points`, teacherJwt, {
      knowledge_point_ids: [kp['图论'], kp['动态规划'], kp['图论']]
    });
    assert.equal(first.status, 200);
    assert.equal(first.json.knowledge_points.length, 2);

    // 重复提交同样内容不应产生重复关联
    const again = await call('PUT', `/api/v1/problems/${problemA}/knowledge-points`, teacherJwt, {
      knowledge_point_ids: [kp['图论'], kp['动态规划']]
    });
    assert.equal(again.json.knowledge_points.length, 2);

    const second = await call('PUT', `/api/v1/problems/${problemB}/knowledge-points`, teacherJwt, {
      knowledge_point_ids: [kp['动态规划'], kp['贪心']]
    });
    assert.equal(second.status, 200);

    const detail = await call('GET', `/api/v1/problems/${problemA}/knowledge-points`, null);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.knowledge_points.length, 2);
  });

  it('列表返回关联题目数', async () => {
    const res = await call('GET', '/api/v1/knowledge-points', null);
    assert.equal(res.status, 200);
    const dp = res.json.knowledge_points.find(p => p.id === kp['动态规划']);
    const graph = res.json.knowledge_points.find(p => p.id === kp['图论']);
    assert.equal(dp.problem_count, 2);
    assert.equal(graph.problem_count, 1);
  });

  it('图谱返回节点与同题共现边', async () => {
    const res = await call('GET', '/api/v1/knowledge-points/graph', null);
    assert.equal(res.status, 200);
    const ids = res.json.nodes.map(n => n.id);
    assert.ok(ids.includes(kp['图论']) && ids.includes(kp['动态规划']) && ids.includes(kp['贪心']));

    const only = res.json.edges.filter(e =>
      [e.source, e.target].every(id => [kp['图论'], kp['动态规划'], kp['贪心']].includes(id))
    );
    assert.deepEqual(only.map(e => [e.source, e.target, e.weight]), [
      [kp['图论'], kp['动态规划'], 1],
      [kp['动态规划'], kp['贪心'], 1]
    ]);
  });

  it('删除知识点会清理题目关联与共现边', async () => {
    const res = await call('DELETE', `/api/v1/knowledge-points/${kp['动态规划']}`, teacherJwt);
    assert.equal(res.status, 200);
    const left = db.prepare('SELECT COUNT(*) AS c FROM problem_knowledge_points WHERE knowledge_point_id = ?').get(kp['动态规划']);
    assert.equal(left.c, 0);

    const graph = await call('GET', '/api/v1/knowledge-points/graph', null);
    const ids = graph.json.nodes.map(n => n.id);
    assert.ok(!ids.includes(kp['动态规划']));
    assert.equal(graph.json.edges.filter(e => e.source === kp['动态规划'] || e.target === kp['动态规划']).length, 0);
    const relinked = await call('GET', `/api/v1/problems/${problemA}/knowledge-points`, null);
    assert.equal(relinked.json.knowledge_points.length, 1);
  });
});
