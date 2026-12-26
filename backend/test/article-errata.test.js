// test/article-errata.test.js —— 第 18 项：文章勘误闭环（提交/权限/采纳驳回/通知/敏感词）
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('article-errata');
const express = require('express');
const db = require('../database/db');
const { generateAccessToken } = require('../utils/tokens');

describe('文章勘误闭环', () => {
  let server;
  let baseUrl;
  let authorJwt;
  let readerJwt;
  let otherJwt;
  let adminJwt;
  let articleId;
  let hiddenArticleId;
  let acceptedErrataId;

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
    // 清理上次运行残留（外键顺序：先子表后用户）
    const ids = db.prepare("SELECT id FROM users WHERE username LIKE 'ae_%'").all().map(r => r.id);
    if (ids.length) {
      const ph = ids.map(() => '?').join(',');
      db.prepare(`DELETE FROM articles WHERE author_id IN (${ph})`).run(...ids);
      db.prepare(`DELETE FROM discussions WHERE author_id IN (${ph})`).run(...ids);
      db.prepare(`DELETE FROM notifications WHERE user_id IN (${ph})`).run(...ids);
      db.prepare(`DELETE FROM users WHERE id IN (${ph})`).run(...ids);
    }
    const authorId = createUser('ae_author', 'user');
    const readerId = createUser('ae_reader', 'user');
    const otherId = createUser('ae_other', 'user');
    const adminId = createUser('ae_admin', 'admin');
    authorJwt = generateAccessToken(authorId);
    readerJwt = generateAccessToken(readerId);
    otherJwt = generateAccessToken(otherId);
    adminJwt = generateAccessToken(adminId);

    articleId = Number(db.prepare("INSERT INTO articles (title, content, author_id, is_published) VALUES ('AE_TEST 公开文章', '正文', ?, 1)")
      .run(authorId).lastInsertRowid);
    hiddenArticleId = Number(db.prepare("INSERT INTO articles (title, content, author_id, is_published, is_hidden) VALUES ('AE_TEST 隐藏文章', '正文', ?, 1, 1)")
      .run(authorId).lastInsertRowid);

    const app = express();
    app.use(express.json());
    app.use('/api/v1/articles', require('../routes/articles'));
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('未登录不可提交勘误，游客户可查看已采纳勘误', async () => {
    const anon = await call('POST', `/api/v1/articles/${articleId}/errata`, null, { content: '这里写错了' });
    assert.equal(anon.status, 401);

    const list = await call('GET', `/api/v1/articles/${articleId}/errata`);
    assert.equal(list.status, 200);
    assert.equal(list.json.total, 0);
  });

  it('读者提交勘误后为待处理，作者可见但游客不可见', async () => {
    const post = await call('POST', `/api/v1/articles/${articleId}/errata`, readerJwt, { content: '第三段公式有误' });
    assert.equal(post.status, 201);
    assert.equal(post.json.status, 'pending');
    acceptedErrataId = post.json.id;

    const mine = await call('GET', '/api/v1/articles/errata/mine', readerJwt);
    assert.equal(mine.status, 200);
    assert.equal(mine.json.total, 1);
    assert.equal(mine.json.errata[0].article_title, 'AE_TEST 公开文章');

    // 游客只看已采纳项
    const anon = await call('GET', `/api/v1/articles/${articleId}/errata`);
    assert.equal(anon.json.total, 0);

    // 作者可见全部状态
    const authorView = await call('GET', `/api/v1/articles/${articleId}/errata`, authorJwt);
    assert.equal(authorView.json.total, 1);
    assert.equal(authorView.json.errata[0].username, 'ae_reader');
  });

  it('重复提交待处理勘误被拒绝', async () => {
    const dup = await call('POST', `/api/v1/articles/${articleId}/errata`, readerJwt, { content: '再补一条' });
    assert.equal(dup.status, 400);
    assert.equal(dup.json.reason, 'ERR_DUPLICATE');
  });

  it('敏感词勘误被拒绝', async () => {
    const bad = await call('POST', `/api/v1/articles/${articleId}/errata`, otherJwt, { content: '这里有法轮功内容' });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.reason, 'ERR_SENSITIVE_CONTENT');
  });

  it('隐藏文章对非作者不可提交勘误', async () => {
    const res = await call('POST', `/api/v1/articles/${hiddenArticleId}/errata`, otherJwt, { content: '看不到还提交' });
    assert.equal(res.status, 403);
  });

  it('非作者无权采纳，作者采纳后通知提交者并对外可见', async () => {
    const denied = await call('POST', `/api/v1/articles/errata/${acceptedErrataId}/accept`, otherJwt, {});
    assert.equal(denied.status, 403);

    const ok = await call('POST', `/api/v1/articles/errata/${acceptedErrataId}/accept`, authorJwt, { note: '已修正' });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.status, 'accepted');
    assert.equal(ok.json.handle_note, '已修正');

    const anon = await call('GET', `/api/v1/articles/${articleId}/errata`);
    assert.equal(anon.json.total, 1);
    assert.equal(anon.json.errata[0].status, 'accepted');

    const notified = db.prepare("SELECT * FROM notifications WHERE user_id = (SELECT id FROM users WHERE username = 'ae_reader') AND title LIKE '%勘误已被采纳%'").get();
    assert.ok(notified, '采纳后应通知提交者');

    // 已处理过的勘误不可重复处理
    const again = await call('POST', `/api/v1/articles/errata/${acceptedErrataId}/reject`, authorJwt, {});
    assert.equal(again.status, 400);
  });

  it('管理员可驳回勘误，驳回项不对外展示', async () => {
    const post = await call('POST', `/api/v1/articles/${articleId}/errata`, otherJwt, { content: '我认为这里有误' });
    assert.equal(post.status, 201);
    const rejected = await call('POST', `/api/v1/articles/errata/${post.json.id}/reject`, adminJwt, { note: '核对无误' });
    assert.equal(rejected.status, 200);
    assert.equal(rejected.json.status, 'rejected');

    const anon = await call('GET', `/api/v1/articles/${articleId}/errata`);
    assert.equal(anon.json.total, 1, '游客只应看到已采纳的 1 条');

    const mine = await call('GET', '/api/v1/articles/errata/mine', otherJwt);
    assert.equal(mine.json.total, 1);
    assert.equal(mine.json.errata[0].status, 'rejected');
  });

  it('管理端勘误队列仅管理员可访问，按状态筛选', async () => {
    const denied = await call('GET', '/api/v1/articles/errata/queue', readerJwt);
    assert.equal(denied.status, 403);

    const queue = await call('GET', '/api/v1/articles/errata/queue?status=accepted', adminJwt);
    assert.equal(queue.status, 200);
    assert.ok(queue.json.total >= 1);
    assert.ok(queue.json.errata.every(e => e.status === 'accepted'));
    assert.ok(queue.json.errata.every(e => typeof e.article_title === 'string'));
  });
});
