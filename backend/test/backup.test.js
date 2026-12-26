// test/backup.test.js —— 本地自动备份：VACUUM INTO 快照、上传目录打包、保留份数、权限与删除
'use strict';

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const tmpRoot = path.join(os.tmpdir(), `noldoj-backup-${process.pid}`);
process.env.NoldOJ_BACKUP_DIR = path.join(tmpRoot, 'backups');
process.env.NoldOJ_BACKUP_CONFIG = path.join(tmpRoot, 'backup.txt');

require('./_testdb')('backup');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const db = require('../database/db');
const backupService = require('../services/backup');
const { generateAccessToken } = require('../utils/tokens');

const uploadDir = path.join(tmpRoot, 'uploads');

describe('自动备份', () => {
  let server;
  let baseUrl;
  let suJwt;
  let userJwt;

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
    return { status: res.status, json, text };
  }

  before(async () => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.mkdirSync(uploadDir, { recursive: true });
    fs.writeFileSync(path.join(uploadDir, 'avatar.txt'), 'hello-backup', 'utf8');

    await db.initDB();
    db.prepare("DELETE FROM users WHERE username IN ('bk_su', 'bk_user')").run();
    suJwt = generateAccessToken(createUser('bk_su', 'su'));
    userJwt = generateAccessToken(createUser('bk_user', 'user'));

    backupService.setDirForTest(process.env.NoldOJ_BACKUP_DIR, uploadDir);

    const app = express();
    app.use(express.json());
    app.use('/api/v1/backup', require('../routes/backup'));
    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('仅持有 system.settings 的角色可访问备份接口', async () => {
    assert.equal((await call('GET', '/api/v1/backup', userJwt)).status, 403);
    assert.equal((await call('POST', '/api/v1/backup/run', userJwt, {})).status, 403);

    const ok = await call('GET', '/api/v1/backup', suJwt);
    assert.equal(ok.status, 200);
    assert.equal(ok.json.settings.enabled, true);
    assert.deepEqual(ok.json.backups, []);
  });

  it('手动备份生成可打开的数据库快照与上传目录 ZIP', async () => {
    const res = await call('POST', '/api/v1/backup/run', suJwt, {});
    assert.equal(res.status, 201);
    const { stamp, database, uploads } = res.json;
    assert.match(stamp, /^\d{8}-\d{6}$/);
    assert.ok(database.size > 0);
    assert.ok(uploads && uploads.size > 0);

    // 快照应是一致可读的库：能查到 users 表与数据
    const snapshot = new DatabaseSync(path.join(process.env.NoldOJ_BACKUP_DIR, database.name), { readOnly: true });
    try {
      const row = snapshot.prepare("SELECT COUNT(*) c FROM users WHERE username = 'bk_su'").get();
      assert.equal(row.c, 1);
      assert.ok(snapshot.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='invite_codes'").get());
    } finally {
      snapshot.close();
    }

    const list = await call('GET', '/api/v1/backup', suJwt);
    assert.equal(list.json.backups.length, 1);
    assert.equal(list.json.backups[0].stamp, stamp);
    assert.ok(list.json.backups[0].uploads);
  });

  it('设置校验与持久化：非法值 400，合法值写入配置文件', async () => {
    assert.equal((await call('PUT', '/api/v1/backup/settings', suJwt, { interval_hours: 0 })).status, 400);
    assert.equal((await call('PUT', '/api/v1/backup/settings', suJwt, { keep: 0 })).status, 400);
    assert.equal((await call('PUT', '/api/v1/backup/settings', suJwt, { enabled: 'yes' })).status, 400);

    const res = await call('PUT', '/api/v1/backup/settings', suJwt, { enabled: false, interval_hours: 12, keep: 2 });
    assert.equal(res.status, 200);
    assert.equal(res.json.enabled, false);
    assert.equal(res.json.intervalHours, 12);
    assert.equal(res.json.keep, 2);

    const saved = fs.readFileSync(process.env.NoldOJ_BACKUP_CONFIG, 'utf8');
    assert.match(saved, /BACKUP_ENABLED=false/);
    assert.match(saved, /BACKUP_INTERVAL_HOURS=12/);
    assert.match(saved, /BACKUP_KEEP=2/);

    const reloaded = backupService.loadSettings();
    assert.equal(reloaded.enabled, false);
    assert.equal(reloaded.keep, 2);
    backupService.saveSettings({ enabled: true, intervalHours: 12, keep: 2 });
  });

  it('超出保留份数时自动清理最旧的备份', async () => {
    const dir = process.env.NoldOJ_BACKUP_DIR;
    // 造两组更旧的备份（含 db 与 zip），与上一测试的真实备份共 3 组；keep=2
    fs.writeFileSync(path.join(dir, 'NoldOJ-20200101-000000.db'), 'old');
    fs.writeFileSync(path.join(dir, 'uploads-20200101-000000.zip'), 'old');
    fs.writeFileSync(path.join(dir, 'NoldOJ-20200102-000000.db'), 'old');

    // 时间戳精度为秒，等待超过 1s 确保本次备份独立成组
    await new Promise((r) => setTimeout(r, 1100));
    const res = await call('POST', '/api/v1/backup/run', suJwt, {});
    assert.equal(res.status, 201);
    assert.equal(res.json.pruned.length, 3); // 最旧组 db+zip、次旧组 db

    const list = await call('GET', '/api/v1/backup', suJwt);
    assert.equal(list.json.backups.length, 2);
    assert.equal(list.json.backups[0].stamp, res.json.stamp);
    assert.equal(fs.existsSync(path.join(dir, 'NoldOJ-20200101-000000.db')), false);
  });

  it('删除备份：非法标识 400，合法标识移除 db 与 zip', async () => {
    assert.equal((await call('DELETE', '/api/v1/backup/..%2Fetc', suJwt)).status, 400);
    const list = await call('GET', '/api/v1/backup', suJwt);
    const target = list.json.backups[0];
    const res = await call('DELETE', `/api/v1/backup/${target.stamp}`, suJwt);
    assert.equal(res.status, 200);
    assert.equal(res.json.removed.length, 2);
    assert.equal(fs.existsSync(path.join(process.env.NoldOJ_BACKUP_DIR, target.db.name)), false);
    assert.equal(fs.existsSync(path.join(process.env.NoldOJ_BACKUP_DIR, target.uploads.name)), false);
    const after = await call('GET', '/api/v1/backup', suJwt);
    assert.equal(after.json.backups.some((b) => b.stamp === target.stamp), false);
  });
});
