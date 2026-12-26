// test/judge-worker.test.js —— 远端评测机协议鉴权、原子领任务、心跳与结果回传
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('judge-worker');
const express = require('express');
const db = require('../database/db');
const config = require('../config/config');

describe('远端评测机协议', () => {
  let server;
  let baseUrl;
  let subId;
  let tcId;
  let origRemote;
  let origToken;
  const TOKEN = 'worker-secret-test-token-12345';

  before(async () => {
    await db.initDB();
    const tag = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    db.prepare("DELETE FROM submissions WHERE status IN ('pending','pending_rejudge','pending_review','judging')").run();
    origRemote = config.judge.remoteEnabled;
    origToken = config.judge.workerToken;
    config.judge.remoteEnabled = true;
    config.judge.workerToken = TOKEN;

    const uid = Number(db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES (?, 'h', 'W', 'user')").run(`jw_u_${tag}`).lastInsertRowid);
    const pid = Number(db.prepare("INSERT INTO problems (title, description, time_limit, memory_limit, created_by) VALUES ('JW P1', 'd', 1000, 256, ?)").run(uid).lastInsertRowid);
    tcId = Number(db.prepare("INSERT INTO test_cases (problem_id, input_data, output_data, score, sort_order) VALUES (?, '1', '1', 100, 1)").run(pid).lastInsertRowid);
    subId = Number(db.prepare("INSERT INTO submissions (user_id, problem_id, language, source_code, status) VALUES (?, ?, 'cpp', 'int main(){}', 'pending')").run(uid, pid).lastInsertRowid);

    const app = express();
    app.use(express.json());
    app.use('/api/v1/judge-worker', require('../routes/judgeWorker'));
    await new Promise(resolve => {
      server = app.listen(0, () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        resolve();
      });
    });
  });

  after(() => {
    config.judge.remoteEnabled = origRemote;
    config.judge.workerToken = origToken;
    if (server) server.close();
  });

  async function call(method, path, token, body) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    return { status: res.status, data: await res.json() };
  }

  it('缺少或错误 Token 被拒绝', async () => {
    const noTok = await call('POST', '/api/v1/judge-worker/claim', null, { worker_id: 'w1' });
    assert.equal(noTok.status, 401);
    const badTok = await call('POST', '/api/v1/judge-worker/claim', 'wrong-token', { worker_id: 'w1' });
    assert.equal(badTok.status, 403);
  });

  it('完整流程：heartbeat -> claim 原子领取 -> 再次 claim 为空 -> result 回传更新 DB', async () => {
    const hb = await call('POST', '/api/v1/judge-worker/heartbeat', TOKEN, { worker_id: 'node-a', hostname: 'h1', max_threads: 2 });
    assert.equal(hb.status, 200);
    assert.equal(hb.data.ok, true);

    const c1 = await call('POST', '/api/v1/judge-worker/claim', TOKEN, { worker_id: 'node-a' });
    assert.equal(c1.status, 200);
    assert.ok(c1.data.job);
    assert.equal(c1.data.job.submission.id, subId);
    assert.equal(c1.data.job.test_cases.length, 1);

    const c2 = await call('POST', '/api/v1/judge-worker/claim', TOKEN, { worker_id: 'node-b' });
    assert.equal(c2.status, 200);
    assert.equal(c2.data.job, null);

    const wrongOwner = await call('POST', '/api/v1/judge-worker/result', TOKEN, {
      worker_id: 'node-b',
      submission_id: subId,
      status: 'accepted',
      score: 100
    });
    assert.equal(wrongOwner.status, 409);

    const okRes = await call('POST', '/api/v1/judge-worker/result', TOKEN, {
      worker_id: 'node-a',
      submission_id: subId,
      status: 'accepted',
      score: 100,
      time_used: 12,
      memory_used: 2048,
      details: [{
        test_case_id: tcId,
        status: 'accepted',
        score: 100,
        time_used: 12,
        memory_used: 2048,
        stdout: '1',
        stderr: '',
        exit_code: 0
      }]
    });
    assert.equal(okRes.status, 200);

    const row = db.prepare('SELECT status, score, time_used FROM submissions WHERE id = ?').get(subId);
    assert.equal(row.status, 'accepted');
    assert.equal(row.score, 100);
    assert.equal(row.time_used, 12);

    const detCount = db.prepare('SELECT COUNT(*) as c FROM submission_details WHERE submission_id = ?').get(subId).c;
    assert.equal(detCount, 1);

    const ws = await call('GET', '/api/v1/judge-worker/workers', TOKEN);
    assert.equal(ws.status, 200);
    assert.ok(ws.data.workers.some(w => w.worker_id === 'node-a' && w.online));
  });

  it('语言上报：在线评测机语言取交集，版本一致才回填', async () => {
    await call('POST', '/api/v1/judge-worker/heartbeat', TOKEN, {
      worker_id: 'lang-a',
      languages: [{ name: 'cpp', version: '13.2' }, { name: 'python3', version: '3.11' }]
    });
    await call('POST', '/api/v1/judge-worker/heartbeat', TOKEN, {
      worker_id: 'lang-b',
      languages: [{ name: 'cpp', version: '13.2' }, { name: 'java', version: '17' }]
    });

    let ws = await call('GET', '/api/v1/judge-worker/workers', TOKEN);
    let summary = ws.data.languages_summary;
    assert.equal(summary.common.length, 1, '只有 cpp 同时被两台评测机支持');
    assert.equal(summary.common[0].name, 'cpp');
    assert.equal(summary.common[0].version, '13.2');

    // 版本不一致时交集项保留但 version 留空
    await call('POST', '/api/v1/judge-worker/heartbeat', TOKEN, {
      worker_id: 'lang-b',
      languages: [{ name: 'cpp', version: '14.0' }, { name: 'java', version: '17' }]
    });
    ws = await call('GET', '/api/v1/judge-worker/workers', TOKEN);
    summary = ws.data.languages_summary;
    const cpp = summary.common.find(l => l.name === 'cpp');
    assert.ok(cpp);
    assert.equal(cpp.version, '');
    assert.deepEqual(cpp.versions.sort(), ['13.2', '14.0']);
    assert.ok(summary.online >= 2);
    assert.ok(summary.reporting >= 2);
  });
});
