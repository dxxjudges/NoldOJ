// test/article-comments.test.js —— 文章评论与点赞：权限、回复归并、可见性
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('article-comments');
const express = require('express');
const db = require('../database/db');
const { generateAccessToken } = require('../utils/tokens');

describe('文章评论与点赞', () => {
  let server;
  let baseUrl;
  let authorJwt;
  let readerJwt;
  let suJwt;
  let articleId;
  let hiddenArticleId;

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
    db.prepare("DELETE FROM articles WHERE title LIKE 'AC_TEST%'").run();
    db.prepare("DELETE FROM users WHERE username IN ('ac_author', 'ac_reader', 'ac_su')").run();
    const authorId = createUser('ac_author', 'user');
    const readerId = createUser('ac_reader', 'user');
    const suId = createUser('ac_su', 'su');
    authorJwt = generateAccessToken(authorId);
    readerJwt = generateAccessToken(readerId);
    suJwt = generateAccessToken(suId);

    articleId = Number(db.prepare("INSERT INTO articles (title, content, author_id, is_published) VALUES ('AC_TEST 公开文章', '正文', ?, 1)")
      .run(authorId).lastInsertRowid);
    hiddenArticleId = Number(db.prepare("INSERT INTO articles (title, content, author_id, is_published, is_hidden) VALUES ('AC_TEST 隐藏文章', '正文', ?, 1, 1)")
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

  it('游客可读评论但不可发表', async () => {
    const list = await call('GET', `/api/v1/articles/${articleId}/comments`);
    assert.equal(list.status, 200);
    assert.equal(list.json.total, 0);

    const post = await call('POST', `/api/v1/articles/${articleId}/comments`, null, { content: 'hi' });
    assert.equal(post.status, 401);
  });

  it('发表评论后列表与计数同步', async () => {
    const post = await call('POST', `/api/v1/articles/${articleId}/comments`, readerJwt, { content: '写得很好' });
    assert.equal(post.status, 201);
    assert.ok(post.json.id > 0);

    const list = await call('GET', `/api/v1/articles/${articleId}/comments`, null);
    assert.equal(list.json.total, 1);
    assert.equal(list.json.comments[0].content, '写得很好');
    assert.equal(list.json.comments[0].username, 'ac_reader');

    const article = await call('GET', `/api/v1/articles/${articleId}`, null);
    assert.equal(article.json.comment_count, 1);
    assert.equal(article.json.likes, 0);
    assert.equal(article.json.liked, false);
  });

  it('回复归并到顶层评论，回复的回复仍挂在同一父级', async () => {
    const top = await call('POST', `/api/v1/articles/${articleId}/comments`, authorJwt, { content: '顶层评论' });
    const reply = await call('POST', `/api/v1/articles/${articleId}/comments`, readerJwt, { content: '一层回复', parent_id: top.json.id });
    assert.equal(reply.status, 201);
    assert.equal(reply.json.parent_id, top.json.id);

    const nested = await call('POST', `/api/v1/articles/${articleId}/comments`, authorJwt, { content: '回复的回复', parent_id: reply.json.id });
    assert.equal(nested.status, 201);
    assert.equal(nested.json.parent_id, top.json.id);

    const list = await call('GET', `/api/v1/articles/${articleId}/comments`, null);
    const nestedRow = list.json.comments.find((c) => c.content === '回复的回复');
    assert.equal(nestedRow.parent_id, top.json.id);
  });

  it('内容校验：空白、超长、父评论不存在均 400', async () => {
    assert.equal((await call('POST', `/api/v1/articles/${articleId}/comments`, readerJwt, { content: '   ' })).status, 400);
    assert.equal((await call('POST', `/api/v1/articles/${articleId}/comments`, readerJwt, { content: 'a'.repeat(2001) })).status, 400);
    assert.equal((await call('POST', `/api/v1/articles/${articleId}/comments`, readerJwt, { content: 'x', parent_id: 999999 })).status, 400);
  });

  it('删除评论：他人 403，本人与超管可删', async () => {
    const mine = await call('POST', `/api/v1/articles/${articleId}/comments`, readerJwt, { content: '待删除' });
    const other = await call('DELETE', `/api/v1/articles/comments/${mine.json.id}`, authorJwt);
    assert.equal(other.status, 403);

    const own = await call('DELETE', `/api/v1/articles/comments/${mine.json.id}`, readerJwt);
    assert.equal(own.status, 200);

    const another = await call('POST', `/api/v1/articles/${articleId}/comments`, authorJwt, { content: '超管可删' });
    const bySu = await call('DELETE', `/api/v1/articles/comments/${another.json.id}`, suJwt);
    assert.equal(bySu.status, 200);
    assert.equal((await call('DELETE', `/api/v1/articles/comments/${another.json.id}`, suJwt)).status, 404);
  });

  it('点赞为开关语义，文章详情返回点赞数与本人状态', async () => {
    const first = await call('POST', `/api/v1/articles/${articleId}/like`, readerJwt, {});
    assert.equal(first.status, 200);
    assert.equal(first.json.liked, true);
    assert.equal(first.json.likes, 1);

    const asReader = await call('GET', `/api/v1/articles/${articleId}`, readerJwt);
    assert.equal(asReader.json.likes, 1);
    assert.equal(asReader.json.liked, true);

    const asAuthor = await call('GET', `/api/v1/articles/${articleId}`, authorJwt);
    assert.equal(asAuthor.json.liked, false);

    const second = await call('POST', `/api/v1/articles/${articleId}/like`, readerJwt, {});
    assert.equal(second.json.liked, false);
    assert.equal(second.json.likes, 0);
  });

  it('隐藏文章：非作者不可评论/点赞，作者与超管可见评论', async () => {
    assert.equal((await call('GET', `/api/v1/articles/${hiddenArticleId}/comments`, null)).status, 403);
    assert.equal((await call('POST', `/api/v1/articles/${hiddenArticleId}/comments`, readerJwt, { content: 'x' })).status, 403);
    assert.equal((await call('POST', `/api/v1/articles/${hiddenArticleId}/like`, readerJwt, {})).status, 403);

    assert.equal((await call('GET', `/api/v1/articles/${hiddenArticleId}/comments`, authorJwt)).status, 200);
    assert.equal((await call('GET', `/api/v1/articles/${hiddenArticleId}/comments`, suJwt)).status, 200);
  });
});
