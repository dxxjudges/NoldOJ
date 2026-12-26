// test/compile-options.test.js —— 编译选项白名单：枚举校验、题目级落库、判题 argv 注入
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
require('./_testdb')('compile-options');
const express = require('express');
const db = require('../database/db');
const compileOptions = require('../utils/compileOptions');
const sandbox = require('../sandbox/executor');
const { generateAccessToken } = require('../utils/tokens');

describe('编译选项白名单', () => {
  let server;
  let baseUrl;
  let suJwt;

  async function call(method, url, body) {
    const res = await fetch(baseUrl + url, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${suJwt}` },
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: res.status, json };
  }

  before(async () => {
    await db.initDB();
    db.prepare("DELETE FROM users WHERE username = 'co_su'").run();
    const u = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('co_su', 'h', 'co_su', 'su')").run();
    suJwt = generateAccessToken(Number(u.lastInsertRowid));

    const app = express();
    app.use(express.json());
    app.use('/api/v1/problems', require('../routes/problems'));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    db.prepare("DELETE FROM problems WHERE title LIKE 'CO_%'").run();
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('只接受枚举值，拒绝任意编译参数与未知语言', () => {
    assert.equal(compileOptions.sanitize({ cpp: { optimize: 'O0', std: 'c++20', static: true } }).ok, true);
    assert.deepEqual(compileOptions.sanitize({ cpp: { optimize: 'O0' } }).value, { cpp: { optimize: 'O0' } });

    for (const bad of [
      { cpp: { optimize: '-O2 -fno-strict-aliasing' } },
      { cpp: { optimize: 'O9' } },
      { cpp: { std: 'c++11' } },
      { c: { std: 'c++17' } },
      { python3: { optimize: 'O2' } },
      { cpp: { static: 'yes' } },
      { cpp: 'not-an-object' }
    ]) {
      assert.equal(compileOptions.sanitize(bad).ok, false, JSON.stringify(bad));
    }
    assert.equal(compileOptions.sanitize('{bad json').ok, false);
    assert.deepEqual(compileOptions.sanitize(undefined).value, {});
  });

  it('flagsFor 只对 C/C++ 产出固定 argv，未配置时为空', () => {
    assert.deepEqual(compileOptions.flagsFor('cpp', '{"cpp":{"optimize":"O0","std":"c++23","static":true}}'),
      ['-O0', '-std=c++23', '-static']);
    assert.deepEqual(compileOptions.flagsFor('c', { c: { std: 'c17' } }), ['-std=c17']);
    assert.deepEqual(compileOptions.flagsFor('python3', { cpp: { optimize: 'O0' } }), []);
    assert.deepEqual(compileOptions.flagsFor('cpp', '{}'), []);
    assert.deepEqual(compileOptions.flagsFor('cpp', 'not json'), []);
  });

  it('题目接口：非法选项 400，合法选项落库并可更新', async () => {
    const bad = await call('POST', '/api/v1/problems', {
      title: 'CO_BAD', compile_options: { cpp: { optimize: '-O2 -w' } }
    });
    assert.equal(bad.status, 400);

    const ok = await call('POST', '/api/v1/problems', {
      title: 'CO_OK', compile_options: { cpp: { optimize: 'O1', std: 'c++20' }, c: { static: true } }
    });
    assert.equal(ok.status, 201);
    const stored = JSON.parse(ok.json.compile_options);
    assert.deepEqual(stored, { cpp: { optimize: 'O1', std: 'c++20' }, c: { static: true } });

    const id = ok.json.id;
    const upd = await call('PUT', `/api/v1/problems/${id}`, { compile_options: { cpp: { optimize: 'O3' } } });
    assert.equal(upd.status, 200);
    assert.deepEqual(JSON.parse(upd.json.compile_options), { cpp: { optimize: 'O3' } });

    const badUpd = await call('PUT', `/api/v1/problems/${id}`, { compile_options: { rust: { optimize: 'O2' } } });
    assert.equal(badUpd.status, 400);
    const after = await call('GET', `/api/v1/problems/${id}`);
    assert.deepEqual(JSON.parse(after.json.compile_options), { cpp: { optimize: 'O3' } });
  });

  it('判题编译：额外 argv 追加到编译命令末尾', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'noldoj-compile-args-'));
    try {
      const script = path.join(dir, 'echoargs.js');
      fs.writeFileSync(script, 'const fs=require("fs");fs.writeFileSync(process.argv[2]+".args.json",JSON.stringify(process.argv.slice(2)));\n', 'utf8');
      const src = path.join(dir, 'Main.cpp');
      fs.writeFileSync(src, 'int main(){return 0;}\n', 'utf8');
      const lang = { compile: `node "${script}" "{src}"`, run: '"{exe}"', ext: '.cpp' };
      const res = sandbox.compile(dir, src, path.join(dir, 'Main'), lang, process.platform === 'win32', false, ['-O0', '-std=c++20']);
      assert.equal(res.success, true);
      const written = JSON.parse(fs.readFileSync(src + '.args.json', 'utf8'));
      assert.deepEqual(written.slice(-2), ['-O0', '-std=c++20']);

      // 不传选项时行为与传统路径完全一致（不追加任何参数）
      const res2 = sandbox.compile(dir, src, path.join(dir, 'Main'), lang, process.platform === 'win32', false);
      assert.equal(res2.success, true);
      const written2 = JSON.parse(fs.readFileSync(src + '.args.json', 'utf8'));
      assert.deepEqual(written2, [src]);
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败忽略 */ }
    }
  });
});
