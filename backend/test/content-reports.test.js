// test/content-reports.test.js —— 第 19 项：举报提交/审核队列/处理通知/敏感词拦截
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('content-reports');
const express = require('express');
const db = require('../database/db');
const { generateAccessToken } = require('../utils/tokens');

describe('内容举报与审核', () => {
  let server;
  let baseUrl;
  let reporterJwt;
  let authorJwt;
  let otherJwt;
  let modJwt;
  let reporterId;
  let articleId;
  let discussionId;
  let problemId;
  let resolvedReportId;

  function createUser(username, role) {
    const info = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES (?, 'h', ?, ?)")
      .run(username, username, role);
    return Number(info.lastInsertRowid);
  }

  async function call(method, url, jwt, body) {
    const res = await fetch(baseUrl + url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(jwt ? { Authorization: `Bearer ${jwt}` } : {})
      },
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON 响应 */ }
    return { status: res.status, json };
  }

  before(async () => {
    await db.initDB();
    const ids = db.prepare("SELECT id FROM users WHERE username LIKE 'rp_%'").all().map(r => r.id);
    if (ids.length) {
      const ph = ids.map(() => '?').join(',');
      // 举报/勘误的处理人、回复作者同样引用 users，需一并清理后再删用户
      db.prepare(`DELETE FROM content_reports WHERE reporter_id IN (${ph}) OR handler_id IN (${ph})`).run(...ids, ...ids);
      db.prepare(`DELETE FROM article_errata WHERE user_id IN (${ph}) OR handler_id IN (${ph})`).run(...ids, ...ids);
      db.prepare(`DELETE FROM discussion_replies WHERE author_id IN (${ph})`).run(...ids);
      db.prepare(`DELETE FROM articles WHERE author_id IN (${ph})`).run(...ids);
      db.prepare(`DELETE FROM discussions WHERE author_id IN (${ph})`).run(...ids);
      db.prepare(`DELETE FROM problems WHERE created_by IN (${ph})`).run(...ids);
      db.prepare(`DELETE FROM notifications WHERE user_id IN (${ph})`).run(...ids);
      db.prepare(`DELETE FROM users WHERE id IN (${ph})`).run(...ids);
    }
    db.prepare("DELETE FROM problems WHERE title LIKE 'RP_TEST%'").run();
    reporterId = createUser('rp_reporter', 'user');
    const authorId = createUser('rp_author', 'user');
    const otherId = createUser('rp_other', 'user');
    const modId = createUser('rp_mod', 'admin');
    reporterJwt = generateAccessToken(reporterId);
    authorJwt = generateAccessToken(authorId);
    otherJwt = generateAccessToken(otherId);
    modJwt = generateAccessToken(modId);

    articleId = Number(db.prepare("INSERT INTO articles (title, content, author_id, is_published) VALUES ('RP_TEST 被举报文章', '正文', ?, 1)")
      .run(authorId).lastInsertRowid);
    discussionId = Number(db.prepare("INSERT INTO discussions (title, content, author_id) VALUES ('RP_TEST 被举报讨论', '正文', ?)")
      .run(authorId).lastInsertRowid);
    problemId = Number(db.prepare("INSERT INTO problems (title, created_by) VALUES ('RP_TEST 题目', ?)").run(authorId).lastInsertRowid);

    const app = express();
    app.use(express.json());
    app.use('/api/v1/articles', require('../routes/articles'));
    app.use('/api/v1/discussions', require('../routes/discussions'));
    app.use('/api/v1/reports', require('../routes/reports'));
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('未登录不可举报，参数与目标校验生效', async () => {
    const anon = await call('POST', '/api/v1/reports', null, { target_type: 'article', target_id: articleId, reason: '违规' });
    assert.equal(anon.status, 401);

    const badType = await call('POST', '/api/v1/reports', reporterJwt, { target_type: 'problem', target_id: 1, reason: '违规' });
    assert.equal(badType.status, 400);

    const missing = await call('POST', '/api/v1/reports', reporterJwt, { target_type: 'article', target_id: 99999999, reason: '违规' });
    assert.equal(missing.status, 404);

    const self = await call('POST', '/api/v1/reports', authorJwt, { target_type: 'article', target_id: articleId, reason: '自己的' });
    assert.equal(self.status, 400);
  });

  it('提交举报成功且不允许重复提交待处理举报', async () => {
    const ok = await call('POST', '/api/v1/reports', reporterJwt, {
      target_type: 'article', target_id: articleId, reason: '包含广告', detail: '正文第二段'
    });
    assert.equal(ok.status, 201);
    resolvedReportId = ok.json.id;

    const dup = await call('POST', '/api/v1/reports', reporterJwt, { target_type: 'article', target_id: articleId, reason: '再举报一次' });
    assert.equal(dup.status, 400);
    assert.equal(dup.json.reason, 'ERR_DUPLICATE');
  });

  it('审核队列仅内容管理者可见，并附带目标信息与跳转链接', async () => {
    const denied = await call('GET', '/api/v1/reports', reporterJwt);
    assert.equal(denied.status, 403);

    const queue = await call('GET', '/api/v1/reports?status=pending', modJwt);
    assert.equal(queue.status, 200);
    assert.ok(queue.json.total >= 1);
    const row = queue.json.reports.find(r => r.id === resolvedReportId);
    assert.ok(row, '队列中应包含刚提交的举报');
    assert.equal(row.target_type, 'article');
    assert.equal(row.target.title, 'RP_TEST 被举报文章');
    assert.ok(row.link.includes('/pages/article.html?id='));
    assert.equal(row.username, 'rp_reporter');
  });

  it('处理举报后状态流转并通知举报人', async () => {
    const ok = await call('POST', `/api/v1/reports/${resolvedReportId}/resolve`, modJwt, { note: '已下架' });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.status, 'resolved');
    assert.equal(ok.json.handle_note, '已下架');

    const notified = db.prepare("SELECT * FROM notifications WHERE user_id = ? AND title LIKE '%举报已处理%'").get(reporterId);
    assert.ok(notified, '处理举报应通知举报人');

    const again = await call('POST', `/api/v1/reports/${resolvedReportId}/reject`, modJwt, {});
    assert.equal(again.status, 400);
  });

  it('驳回举报同样通知举报人', async () => {
    const again = await call('POST', '/api/v1/reports', reporterJwt, { target_type: 'discussion', target_id: discussionId, reason: '内容不当' });
    assert.equal(again.status, 201);
    const rejected = await call('POST', `/api/v1/reports/${again.json.id}/reject`, modJwt, { note: '未发现违规' });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.json.status, 'rejected');

    const notified = db.prepare("SELECT * FROM notifications WHERE user_id = ? AND title LIKE '%举报未被采纳%'").get(reporterId);
    assert.ok(notified);
  });

  it('文章评论与讨论发布命中敏感词被拒绝', async () => {
    const comment = await call('POST', `/api/v1/articles/${articleId}/comments`, otherJwt, { content: '出售冰毒' });
    assert.equal(comment.status, 400);
    assert.equal(comment.json.reason, 'ERR_SENSITIVE_CONTENT');

    const disc = await call('POST', '/api/v1/discussions', otherJwt, {
      problem_id: problemId, title: '这里有法轮功内容', content: '正常内容'
    });
    assert.equal(disc.status, 400);
    assert.equal(disc.json.reason, 'ERR_SENSITIVE_CONTENT');

    const reply = await call('POST', `/api/v1/discussions/${discussionId}/replies`, otherJwt, { content: '办证刷单 了解一下' });
    assert.equal(reply.status, 400);
    assert.equal(reply.json.reason, 'ERR_SENSITIVE_CONTENT');
  });
});
