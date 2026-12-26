// test/webhooks.test.js —— 第 5 期第 29 项：Webhook 订阅、HMAC 签名投递与重试记录
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('webhooks');
const express = require('express');
const http = require('http');
const bcrypt = require('bcryptjs');
const db = require('../database/db');
const webhookService = require('../services/webhooks');
const { generateAccessToken } = require('../utils/tokens');

const SECRET = 'supersecret123';
let server;
let base;
let receiver;
let receiverPort;
let suId;
let suToken;
let received = [];

const req = (path, opts = {}) => fetch(`${base}${path}`, {
  ...opts,
  headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }
});
const auth = () => ({ Authorization: `Bearer ${suToken}` });

describe('Webhook 订阅与投递', () => {
  before(async () => {
    await db.initDB();
    db.prepare('DELETE FROM webhook_deliveries').run();
    db.prepare('DELETE FROM webhooks').run();
    db.prepare("DELETE FROM users WHERE username LIKE 'hook_%'").run();
    const hash = bcrypt.hashSync('Passw0rd!', 10);
    const info = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('hook_root', ?, 'root', 'su')").run(hash);
    suId = Number(info.lastInsertRowid);
    suToken = generateAccessToken(suId);

    // 本地接收端：记录请求体与签名头
    receiver = http.createServer((rq, rs) => {
      let body = '';
      rq.on('data', chunk => { body += chunk; });
      rq.on('end', () => {
        received.push({ body, signature: rq.headers['x-noldoj-signature'], event: rq.headers['x-noldoj-event'] });
        rs.writeHead(200, { 'Content-Type': 'text/plain' });
        rs.end('ok');
      });
    });
    await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
    receiverPort = receiver.address().port;

    const app = express();
    app.use(express.json());
    app.use('/api/v1/webhooks', require('../routes/webhooks'));
    server = await new Promise(resolve => {
      const s = app.listen(0, () => resolve(s));
    });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
  });

  after(async () => {
    if (server) server.close();
    if (receiver) await new Promise(resolve => receiver.close(resolve));
    db.prepare('DELETE FROM webhook_deliveries').run();
    db.prepare('DELETE FROM webhooks').run();
    db.prepare("DELETE FROM users WHERE username LIKE 'hook_%'").run();
  });

  it('创建订阅并列出事件白名单', async () => {
    const res = await req('/webhooks', {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({
        url: `http://127.0.0.1:${receiverPort}/hook`,
        secret: SECRET,
        events: ['user.registered', 'bogus.event']
      })
    });
    assert.equal(res.status, 201);
    const hook = await res.json();
    assert.deepEqual(hook.events, ['user.registered']);

    const list = await req('/webhooks', { headers: auth() });
    const data = await list.json();
    assert.equal(data.webhooks.length, 1);
    assert.ok(data.events.some(e => e.key === 'system.alert'));
  });

  it('事件分发带正确 HMAC 签名并记录投递', async () => {
    received = [];
    const results = await webhookService.dispatch('user.registered', { user_id: 1, username: 'u' });
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, true);
    assert.equal(received.length, 1);
    assert.equal(received[0].event, 'user.registered');
    assert.equal(received[0].signature, webhookService.sign(SECRET, received[0].body));

    const hook = db.prepare('SELECT id FROM webhooks LIMIT 1').get();
    const list = await req(`/webhooks/${hook.id}/deliveries`, { headers: auth() });
    const data = await list.json();
    assert.equal(data.deliveries.length, 1);
    assert.equal(data.deliveries[0].success, 1);
  });

  it('测试投递接口可用', async () => {
    const hook = db.prepare('SELECT id FROM webhooks LIMIT 1').get();
    const res = await req(`/webhooks/${hook.id}/test`, { method: 'POST', headers: auth(), body: '{}' });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);
  });

  it('停用订阅后不再投递，删除后列表为空', async () => {
    const hook = db.prepare('SELECT id FROM webhooks LIMIT 1').get();
    const off = await req(`/webhooks/${hook.id}`, { method: 'PUT', headers: auth(), body: JSON.stringify({ enabled: false }) });
    assert.equal(off.status, 200);
    received = [];
    await webhookService.dispatch('user.registered', { user_id: 2 });
    assert.equal(received.length, 0);

    const del = await req(`/webhooks/${hook.id}`, { method: 'DELETE', headers: auth() });
    assert.equal(del.status, 200);
    const list = await req('/webhooks', { headers: auth() });
    assert.equal((await list.json()).webhooks.length, 0);
  });

  it('非法 URL 与空事件被拒绝', async () => {
    const badUrl = await req('/webhooks', {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ url: 'ftp://example.com', events: ['user.registered'] })
    });
    assert.equal(badUrl.status, 400);
    const noEvents = await req('/webhooks', {
      method: 'POST',
      headers: auth(),
      body: JSON.stringify({ url: `http://127.0.0.1:${receiverPort}/hook`, events: [] })
    });
    assert.equal(noEvents.status, 400);
  });
});
