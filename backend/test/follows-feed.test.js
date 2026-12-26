// test/follows-feed.test.js —— 第 20 项：关注开关、关注/粉丝列表与关注动态聚合
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('follows-feed');
const express = require('express');
const db = require('../database/db');
const { generateAccessToken } = require('../utils/tokens');

describe('关注关系与关注 Feed', () => {
  let server;
  let baseUrl;
  let aJwt;
  let cJwt;
  let aId;
  let bId;

  function createUser(username) {
    const info = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES (?, 'h', ?, 'user')")
      .run(username, username);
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
    const ids = db.prepare("SELECT id FROM users WHERE username LIKE 'ff_%'").all().map(r => r.id);
    if (ids.length) {
      const ph = ids.map(() => '?').join(',');
      db.prepare(`DELETE FROM articles WHERE author_id IN (${ph})`).run(...ids);
      db.prepare(`DELETE FROM discussions WHERE author_id IN (${ph})`).run(...ids);
      db.prepare(`DELETE FROM user_follows WHERE follower_id IN (${ph}) OR followee_id IN (${ph})`).run(...ids, ...ids);
      db.prepare(`DELETE FROM users WHERE id IN (${ph})`).run(...ids);
    }
    aId = createUser('ff_alice');
    bId = createUser('ff_bob');
    const cId = createUser('ff_carol');
    aJwt = generateAccessToken(aId);
    cJwt = generateAccessToken(cId);

    // bob 的内容：1 篇公开文章 + 1 篇隐藏文章 + 1 个讨论
    db.prepare("INSERT INTO articles (title, content, author_id, is_published) VALUES ('FF_TEST bob 文章', '正文', ?, 1)").run(bId);
    db.prepare("INSERT INTO articles (title, content, author_id, is_published, is_hidden) VALUES ('FF_TEST bob 隐藏文章', '正文', ?, 1, 1)").run(bId);
    db.prepare("INSERT INTO discussions (title, content, author_id) VALUES ('FF_TEST bob 讨论', '正文', ?)").run(bId);
    // carol 的内容：不应出现在 alice 关注 bob 后的 Feed 中
    db.prepare("INSERT INTO articles (title, content, author_id, is_published) VALUES ('FF_TEST carol 文章', '正文', ?, 1)").run(cId);

    const app = express();
    app.use(express.json());
    app.use('/api/v1/feed', require('../routes/feed'));
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('Feed 需登录，关注自己与不存在的用户被拒绝', async () => {
    const anon = await call('GET', '/api/v1/feed');
    assert.equal(anon.status, 401);

    const self = await call('POST', `/api/v1/feed/follow/${aId}`, aJwt, {});
    assert.equal(self.status, 400);

    const missing = await call('POST', '/api/v1/feed/follow/99999999', aJwt, {});
    assert.equal(missing.status, 404);
  });

  it('关注后 Feed 聚合被关注者文章与讨论，隐藏文章除外', async () => {
    const follow = await call('POST', `/api/v1/feed/follow/${bId}`, aJwt, {});
    assert.equal(follow.status, 200);
    assert.equal(follow.json.following, true);
    assert.equal(follow.json.followers, 1);

    const status = await call('GET', `/api/v1/feed/status?user_id=${bId}`, aJwt);
    assert.equal(status.json.following, true);
    assert.equal(status.json.followers, 1);

    const feed = await call('GET', '/api/v1/feed', aJwt);
    assert.equal(feed.status, 200);
    assert.equal(feed.json.total, 2, '只应包含 bob 的 1 篇文章与 1 个讨论');
    assert.equal(feed.json.following_count, 1);
    const types = feed.json.items.map(it => it.type).sort();
    assert.deepEqual(types, ['article', 'discussion']);
    assert.ok(feed.json.items.every(it => it.title !== 'FF_TEST bob 隐藏文章'));
    assert.ok(feed.json.items.every(it => it.username === 'ff_bob'));
    assert.ok(feed.json.items.every(it => it.link.startsWith('/pages/')));
  });

  it('关注/粉丝列表可分页查看', async () => {
    const following = await call('GET', `/api/v1/feed/following?user_id=${aId}`);
    assert.equal(following.status, 200);
    assert.equal(following.json.total, 1);
    assert.equal(following.json.users[0].username, 'ff_bob');

    await call('POST', `/api/v1/feed/follow/${bId}`, cJwt, {});
    const followers = await call('GET', `/api/v1/feed/followers?user_id=${bId}`);
    assert.equal(followers.json.total, 2);
    const names = followers.json.users.map(u => u.username).sort();
    assert.deepEqual(names, ['ff_alice', 'ff_carol']);

    const own = await call('GET', '/api/v1/feed/following', aJwt);
    assert.equal(own.json.total, 1);
  });

  it('再次调用取关后 Feed 清空', async () => {
    const off = await call('POST', `/api/v1/feed/follow/${bId}`, aJwt, {});
    assert.equal(off.json.following, false);
    assert.equal(off.json.followers, 1);

    const feed = await call('GET', '/api/v1/feed', aJwt);
    assert.equal(feed.json.total, 0);
    assert.equal(feed.json.items.length, 0);
  });
});
