// test/monitor-alerts.test.js —— 第 5 期第 27 项：监控告警巡检与接口
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('monitor-alerts');
const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('../database/db');
const monitor = require('../services/monitor');
const { generateAccessToken } = require('../utils/tokens');

let server;
let base;
let suId;
let suToken;

const req = (path, opts = {}) => fetch(`${base}${path}`, {
  ...opts,
  headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }
});
const auth = () => ({ Authorization: `Bearer ${suToken}` });

describe('监控告警', () => {
  before(async () => {
    await db.initDB();
    db.prepare('DELETE FROM system_alerts').run();
    db.prepare("DELETE FROM notifications WHERE type = 'system_alert'").run();
    db.prepare("DELETE FROM users WHERE username LIKE 'mon_%'").run();
    const hash = bcrypt.hashSync('Passw0rd!', 10);
    const info = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('mon_root', ?, 'root', 'su')").run(hash);
    suId = Number(info.lastInsertRowid);
    suToken = generateAccessToken(suId);

    const app = express();
    app.use(express.json());
    app.use('/api/v1/system', require('../routes/status'));
    server = await new Promise(resolve => {
      const s = app.listen(0, () => resolve(s));
    });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
  });

  after(() => {
    if (server) server.close();
    db.prepare('DELETE FROM system_alerts').run();
    db.prepare("DELETE FROM notifications WHERE type = 'system_alert'").run();
    db.prepare("DELETE FROM users WHERE username LIKE 'mon_%'").run();
  });

  it('越过阈值时生成三类告警并通知管理员', async () => {
    const result = monitor.runCheck({
      thresholds: { memoryPercent: 0, diskFreeMinMb: 1e12, judgeQueueMax: 0 }
    });
    assert.equal(result.created_alerts.length, 3);
    const types = db.prepare("SELECT type FROM system_alerts WHERE status = 'open'").all().map(r => r.type).sort();
    assert.deepEqual(types, ['disk', 'judge_queue', 'memory']);
    const notified = db.prepare("SELECT COUNT(*) as c FROM notifications WHERE type = 'system_alert' AND user_id = ?").get(suId).c;
    assert.ok(notified >= 3);
  });

  it('同一指标不会重复生成 open 告警', () => {
    const before = db.prepare("SELECT COUNT(*) as c FROM system_alerts WHERE status = 'open'").get().c;
    monitor.runCheck({ thresholds: { memoryPercent: 0, diskFreeMinMb: 1e12, judgeQueueMax: 0 } });
    const after = db.prepare("SELECT COUNT(*) as c FROM system_alerts WHERE status = 'open'").get().c;
    assert.equal(after, before);
  });

  it('告警列表接口返回未恢复数量', async () => {
    const res = await req('/system/alerts', { headers: auth() });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.open_count, 3);
    assert.equal(data.alerts.length >= 3, true);
  });

  it('人工标记恢复后 open 数量减少', async () => {
    const row = db.prepare("SELECT id FROM system_alerts WHERE status = 'open' LIMIT 1").get();
    const res = await req(`/system/alerts/${row.id}/resolve`, { method: 'POST', headers: auth(), body: '{}' });
    assert.equal(res.status, 200);
    const list = await req('/system/alerts', { headers: auth() });
    assert.equal((await list.json()).open_count, 2);
  });

  it('手动巡检接口可执行并返回指标', async () => {
    const res = await req('/system/alerts/check', { method: 'POST', headers: auth(), body: '{}' });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(typeof data.metrics.memory_percent, 'number');
    assert.equal(typeof data.metrics.judge_queue, 'number');
  });
});
