// test/search.test.js —— FTS5 全站检索：题目/文章/公开 AC 代码，含可见性与权限过滤
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('search');
const express = require('express');
const db = require('../database/db');
const searchService = require('../services/search');
const { generateAccessToken } = require('../utils/tokens');

describe('全站检索', () => {
  let server;
  let baseUrl;
  let memberJwt;
  let outsiderJwt;
  let memberId;
  let outsiderId;
  let problemId;
  let privateCodeProblemId;

  function createUser(username, role) {
    const info = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES (?, 'h', ?, ?)")
      .run(username, username, role);
    return Number(info.lastInsertRowid);
  }

  async function call(url, jwt) {
    const res = await fetch(baseUrl + url, { headers: jwt ? { Authorization: `Bearer ${jwt}` } : {} });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: res.status, json };
  }

  before(async () => {
    await db.initDB();
    // 先清依赖行再删用户（FK 未设级联，顺序反了会 FOREIGN KEY constraint failed）
    db.prepare("DELETE FROM articles WHERE title LIKE 'SEARCHTEST%'").run();
    db.prepare("DELETE FROM submissions WHERE source_code LIKE '%SEARCHTEST_TOKEN%'").run();
    db.prepare("DELETE FROM problems WHERE title LIKE 'SEARCHTEST%'").run();
    db.prepare("DELETE FROM users WHERE username IN ('sr_member', 'sr_outsider', 'sr_author')").run();

    memberId = createUser('sr_member', 'user');
    outsiderId = createUser('sr_outsider', 'user');
    const authorId = createUser('sr_author', 'user');
    memberJwt = generateAccessToken(memberId);
    outsiderJwt = generateAccessToken(outsiderId);

    const p = db.prepare("INSERT INTO problems (title, description, created_by) VALUES (?, ?, ?)")
      .run('SEARCHTEST 动态规划入门', '背包问题与状态转移方程的推导', authorId);
    problemId = Number(p.lastInsertRowid);

    // 组可见题：仅 member 所在组可见
    const gp = db.prepare("INSERT INTO problems (title, description, visibility, created_by) VALUES (?, ?, 'groups', ?)")
      .run('SEARCHTEST 组内专属贪心题', '仅组员可见的贪心策略讲解', authorId);
    privateCodeProblemId = Number(gp.lastInsertRowid);
    const group = db.prepare("INSERT INTO groups (name, kind, owner_id, created_at) VALUES ('sr_group', 'custom', ?, datetime('now'))").run(authorId);
    db.prepare('INSERT INTO user_groups (user_id, group_id, joined_at) VALUES (?, ?, datetime(\'now\'))').run(memberId, Number(group.lastInsertRowid));
    db.prepare("INSERT INTO resource_group_access (resource_type, resource_id, group_id) VALUES ('problem', ?, ?)")
      .run(privateCodeProblemId, Number(group.lastInsertRowid));

    db.prepare("INSERT INTO articles (title, content, author_id, is_published) VALUES (?, ?, ?, 1)")
      .run('SEARCHTEST 题解：斜率优化', '用凸包维护决策单调性，复杂度降到线性', authorId);
    db.prepare("INSERT INTO articles (title, content, author_id, is_published) VALUES (?, ?, ?, 0)")
      .run('SEARCHTEST 草稿：未发布题解', '斜率优化草稿内容不应被检索到', authorId);
    db.prepare("INSERT INTO articles (title, content, author_id, is_published, is_hidden) VALUES (?, ?, ?, 1, 1)")
      .run('SEARCHTEST 隐藏：被隐藏的题解', '斜率优化隐藏内容不应被检索到', authorId);

    // 公开 AC 代码 / 私有 AC 代码 / 非 AC / 考试提交
    const insSub = db.prepare("INSERT INTO submissions (user_id, problem_id, language, source_code, status, exam_id) VALUES (?, ?, 'cpp', ?, ?, ?)");
    insSub.run(authorId, problemId, 'int main(){ /* SEARCHTEST_TOKEN public */ }', 'accepted', null);
    const privateId = Number(insSub.run(outsiderId, problemId, 'int main(){ /* SEARCHTEST_TOKEN private */ }', 'accepted', null).lastInsertRowid);
    db.prepare('UPDATE users SET public_code = 0 WHERE id = ?').run(outsiderId);
    insSub.run(authorId, problemId, 'int main(){ /* SEARCHTEST_TOKEN wa */ }', 'wrong_answer', null);

    const exam = db.prepare("INSERT INTO exams (title, creator_id) VALUES ('SEARCHTEST 考试', ?)").run(authorId);
    insSub.run(authorId, problemId, 'int main(){ /* SEARCHTEST_TOKEN exam */ }', 'accepted', Number(exam.lastInsertRowid));

    const app = express();
    app.use(express.json());
    app.use('/api/v1/search', require('../routes/search'));
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    // 索引由触发器维护；privateId 供后续断言使用
    assert.ok(privateId > 0);
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('题目：3 字以上走 FTS，2 字中文回退 LIKE', async () => {
    const fts = searchService.search({ q: '动态规划', user: null });
    assert.equal(fts.problems.some((p) => p.id === problemId), true);

    const like = searchService.search({ q: '规划', user: null });
    assert.equal(like.problems.some((p) => p.id === problemId), true);

    const miss = searchService.search({ q: '不存在的关键词xyz', user: null });
    assert.equal(miss.problems.length, 0);
  });

  it('题目更新后检索内容同步，删除后消失', async () => {
    db.prepare('UPDATE problems SET description = ? WHERE id = ?').run('改用单调队列优化，SEARCHTEST_UNIQUE_WORD', problemId);
    assert.equal(searchService.search({ q: 'SEARCHTEST_UNIQUE_WORD', user: null }).problems.length, 1);

    const tmp = db.prepare("INSERT INTO problems (title, description) VALUES ('SEARCHTEST 临时删除题', 'SEARCHTEST_DELETE_WORD')").run();
    const tmpId = Number(tmp.lastInsertRowid);
    assert.equal(searchService.search({ q: 'SEARCHTEST_DELETE_WORD', user: null }).problems.length, 1);
    db.prepare('DELETE FROM problems WHERE id = ?').run(tmpId);
    assert.equal(searchService.search({ q: 'SEARCHTEST_DELETE_WORD', user: null }).problems.length, 0);
  });

  it('文章：仅已发布且未隐藏的内容可检索', async () => {
    const hit = searchService.search({ q: '斜率优化', user: null });
    assert.equal(hit.articles.length, 1);
    assert.match(hit.articles[0].title, /题解/);

    const draft = searchService.search({ q: '草稿内容不应被检索到', user: null });
    assert.equal(draft.articles.length, 0);
    const hidden = searchService.search({ q: '隐藏内容不应被检索到', user: null });
    assert.equal(hidden.articles.length, 0);
  });

  it('组可见题目：非组员检索不到，组员可以', async () => {
    const memberUser = { id: memberId, role: 'user' };
    const outsiderUser = { id: outsiderId, role: 'user' };
    assert.equal(searchService.search({ q: '组内专属贪心题', user: outsiderUser }).problems.length, 0);
    assert.equal(searchService.search({ q: '组内专属贪心题', user: memberUser }).problems.length, 1);
    // 游客同样被组可见性挡住
    assert.equal(searchService.search({ q: '组内专属贪心题', user: null }).problems.length, 0);
  });

  it('AC 代码：仅公开且非考试提交可被他人检索，作者与管理员可见私有代码', async () => {
    const publicHit = searchService.search({ q: 'SEARCHTEST_TOKEN public', user: { id: memberId, role: 'user' } });
    assert.equal(publicHit.codes.length, 1);
    assert.equal(publicHit.codes[0].problem_title, 'SEARCHTEST 动态规划入门');

    const privateAsOther = searchService.search({ q: 'SEARCHTEST_TOKEN private', user: { id: memberId, role: 'user' } });
    assert.equal(privateAsOther.codes.length, 0);

    const privateAsOwner = searchService.search({ q: 'SEARCHTEST_TOKEN private', user: { id: outsiderId, role: 'user' } });
    assert.equal(privateAsOwner.codes.length, 1);

    const privateAsAdmin = searchService.search({ q: 'SEARCHTEST_TOKEN private', user: { id: 1, role: 'su' } });
    assert.equal(privateAsAdmin.codes.length, 1);

    assert.equal(searchService.search({ q: 'SEARCHTEST_TOKEN wa', user: { id: 1, role: 'su' } }).codes.length, 0);
    assert.equal(searchService.search({ q: 'SEARCHTEST_TOKEN exam', user: { id: 1, role: 'su' } }).codes.length, 0);
  });

  it('接口：游客可搜题目/文章但拿不到代码结果，非法 type 返回 400', async () => {
    const guest = await call('/api/v1/search?q=' + encodeURIComponent('动态规划'));
    assert.equal(guest.status, 200);
    assert.ok(guest.json.problems.length >= 1);
    assert.deepEqual(guest.json.codes, []);

    const logged = await call('/api/v1/search?q=' + encodeURIComponent('SEARCHTEST_TOKEN public'), memberJwt);
    assert.equal(logged.status, 200);
    assert.equal(logged.json.codes.length, 1);

    // 私有代码：作者本人可见，其他登录用户不可见
    const q = '/api/v1/search?q=' + encodeURIComponent('SEARCHTEST_TOKEN private');
    assert.equal((await call(q, outsiderJwt)).json.codes.length, 1);
    assert.equal((await call(q, memberJwt)).json.codes.length, 0);

    const bad = await call('/api/v1/search?q=x&type=nope');
    assert.equal(bad.status, 400);

    const empty = await call('/api/v1/search?q=');
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json.problems, []);
  });

  it('索引自愈：映射缺失时 ensureIndex 重建后可检索', async () => {
    db.exec('DELETE FROM search_fts');
    db.exec('DELETE FROM search_docs');
    assert.equal(searchService.search({ q: '动态规划', user: null }).problems.length, 0);
    const { rebuilt } = searchService.ensureIndex();
    assert.equal(rebuilt, true);
    assert.equal(searchService.search({ q: '动态规划', user: null }).problems.length, 1);
  });
});
