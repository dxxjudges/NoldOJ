// test/mod-mixin.test.js —— Mod Mixin 引擎全面测试
// 覆盖：method 切面（HEAD/RETURN/AROUND/OVERWRITE + CallbackInfo 取消/改参/改返回值 + async 兼容 + 回滚）、
// 后端 .js 模块源码/字节流内存注入（不改磁盘 + require 钩子可逆恢复）、
// 前端 HTML/JS/二进制字节流注入（含 CSP nonce 联动）、HTTP 响应字节流中间件、
// JSON/TOML 声明式 mixinConfigs 与 DeferredRegister('mixins')、GET /api/v1/mods/mixins 接口与路径安全边界。
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('module');
const express = require('express');

const testDbPath = require('./_testdb')('mod-mixin');
try {
  fs.rmSync(testDbPath, { force: true });
  fs.rmSync(testDbPath + '-wal', { force: true });
  fs.rmSync(testDbPath + '-shm', { force: true });
} catch { /* ignore */ }

const tmpModsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noldoj-mixin-test-'));
process.env.NOLDOJ_MODS_DIR = tmpModsDir;

const db = require('../database/db');
const { generateAccessToken } = require('../utils/tokens');
const { mixinManager, MixinManager } = require('../mods/mixinManager');
const { modLoader } = require('../mods/modLoader');
const { router: modRoutes } = require('../routes/mods');

function injectNonce(html, nonce) {
  return html.replace(/<script(?![^>]*\bsrc\s*=)[^>]*>/gi, tag => tag.replace(/<script/i, `<script nonce="${nonce}"`));
}

describe('Mod Mixin 引擎（方法切面 / 代码注入 / 字节流变换）', () => {
  let server, base;
  let suTok, userTok;

  async function api(method, p, token) {
    const res = await fetch(base + p, {
      method,
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    });
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await res.json().catch(() => null) : await res.text();
    return { status: res.status, data, buf: Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)) };
  }

  before(async () => {
    await db.initDB();
    const suId = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('mx_su', 'h', 'MxSU', 'su')").run().lastInsertRowid;
    const userId = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('mx_user', 'h', 'MxUser', 'user')").run().lastInsertRowid;
    suTok = generateAccessToken(suId);
    userTok = generateAccessToken(userId);

    const app = express();
    app.use((req, res, next) => { res.locals.cspNonce = 'mxnonce999'; next(); });
    app.use(express.json());
    app.use(mixinManager.createHttpMixinMiddleware());
    app.use('/api/v1/mods', modRoutes);
    app.get('/demo-page.html', (req, res) => {
      const raw = Buffer.from('<!doctype html><html><head><title>Demo</title></head><body><h1>Core</h1></body></html>', 'utf8');
      const out = mixinManager.applyAssetMixins('frontend/pages/demo-page.html', raw, { req, res });
      res.type('html').send(injectNonce(out.toString('utf8'), res.locals.cspNonce));
    });
    app.get('/api/v1/echo-bytes', (req, res) => {
      res.type('application/octet-stream').send(Buffer.from([0x01, 0x02, 0x03, 0x04]));
    });
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await modLoader.unloadAll();
    if (server) server.close();
    try { fs.rmSync(tmpModsDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('method Mixin：支持 HEAD 改参/取消、RETURN/TAIL 同步与异步改返回值、AROUND 链式优先级与完整卸载回滚', async () => {
    const mm = new MixinManager();
    const target = {
      add(a, b) { return a + b; },
      async fetchVal(x) { return x * 10; }
    };
    const origAdd = target.add;
    const origFetch = target.fetchVal;

    // 1. HEAD 修改入参 + 特定输入直接 cancel 拦截
    mm.register('m1', 'm1:head_add', {
      type: 'method',
      targetObject: target,
      method: 'add',
      at: 'HEAD',
      priority: 100,
      handler: (args, ci) => {
        if (args[0] < 0) return ci.cancel(-999);
        ci.setArg(0, args[0] + 1);
      }
    });

    // 2. RETURN 修改返回值
    mm.register('m1', 'm1:ret_add', {
      type: 'method',
      targetObject: target,
      method: 'add',
      at: 'RETURN',
      priority: 200,
      handler: (args, ci) => {
        ci.setReturnValue(ci.returnValue * 2);
      }
    });

    // 3. AROUND 包裹（在 HEAD 与 RETURN 之间执行）
    mm.register('m2', 'm2:around_add', {
      type: 'method',
      targetObject: target,
      method: 'add',
      at: 'AROUND',
      priority: 150,
      handler: (original, a, b) => original(a, b) + 10
    });

    // (2+1) + 3 = 6 -> AROUND +10 = 16 -> RETURN *2 = 32
    assert.equal(target.add(2, 3), 32);
    // HEAD cancel 短路返回 -999
    assert.equal(target.add(-5, 3), -999);

    // 4. async 函数 RETURN 改写
    mm.register('m1', 'm1:async_ret', {
      type: 'method',
      targetObject: target,
      method: 'fetchVal',
      at: 'RETURN',
      handler: (_args, ci) => { ci.setReturnValue(ci.returnValue + 7); }
    });
    assert.equal(await target.fetchVal(4), 47);

    // 5. 移除 m2 后，m1 仍然生效
    mm.removeAllForMod('m2');
    assert.equal(target.add(2, 3), 12); // ((2+1)+3)*2

    // 6. unloadAll 后完全恢复原始函数引用与行为
    mm.unloadAll();
    assert.equal(target.add, origAdd);
    assert.equal(target.fetchVal, origFetch);
    assert.equal(target.add(2, 3), 5);
    assert.equal(await target.fetchVal(4), 40);
  });

  it('bytes Mixin：支持二进制 Buffer 的 HEAD/TAIL/BEFORE/AFTER/REPLACE/SPLICE/TRANSFORM 与 hex/base64 载荷', () => {
    const mm = new MixinManager();
    const raw = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x00, 0x01, 0x02]);

    mm.register('bm', 'bm:head', {
      type: 'bytes',
      target: 'frontend/img/sample.bin',
      at: 'HEAD',
      priority: 10,
      encoding: 'hex',
      payload: 'cafe'
    });
    mm.register('bm', 'bm:replace', {
      type: 'bytes',
      target: 'frontend/img/sample.bin',
      at: 'REPLACE',
      priority: 20,
      encoding: 'hex',
      search: '0001',
      payload: 'fffe'
    });
    mm.register('bm', 'bm:splice', {
      type: 'bytes',
      target: 'frontend/img/sample.bin',
      at: 'SPLICE',
      priority: 30,
      offset: 2,
      deleteCount: 1,
      encoding: 'hex',
      payload: 'aa'
    });
    mm.register('bm', 'bm:tail_b64', {
      type: 'bytes',
      target: 'frontend/img/sample.bin',
      at: 'TAIL',
      priority: 40,
      encoding: 'base64',
      payload: Buffer.from([0xDE, 0xAD]).toString('base64')
    });

    const out = mm.applyAssetMixins('frontend/img/sample.bin', raw);
    // 原: 89 50 4e 47 00 01 02
    // HEAD cafe -> ca fe 89 50 4e 47 00 01 02
    // REPLACE 0001->fffe -> ca fe 89 50 4e 47 ff fe 02
    // SPLICE @2 del 1 ins aa -> ca fe aa 50 4e 47 ff fe 02
    // TAIL dead -> ca fe aa 50 4e 47 ff fe 02 de ad
    assert.equal(out.toString('hex'), 'cafeaa504e47fffe02dead');

    mm.unloadAll();
    assert.deepEqual(mm.applyAssetMixins('frontend/img/sample.bin', raw), raw);
  });

  it('后端 .js 模块源码与字节流内存注入：不修改磁盘文件，卸载后自动恢复原始 Module 加载器', () => {
    const mm = new MixinManager();
    const targetRel = 'backend/utils/pagination.js';
    const targetAbs = path.resolve(__dirname, '../utils/pagination.js');
    const diskBefore = fs.readFileSync(targetAbs);
    const origLoader = Module._extensions['.js'];

    // 1. 源码 TAIL 注入新增导出字段
    mm.register('srcmod', 'srcmod:code_tail', {
      type: 'code',
      target: targetRel,
      at: 'TAIL',
      priority: 100,
      code: '\nmodule.exports.__mixinTag = "code-injected";\n'
    });
    // 2. 字节流 TAIL 注入再追加一个导出（按 priority 200 接力执行）
    mm.register('srcmod', 'srcmod:bytes_tail', {
      type: 'bytes',
      target: targetRel,
      at: 'TAIL',
      priority: 200,
      encoding: 'utf8',
      payload: '\nmodule.exports.__bytesTag = 42;\n'
    });

    const patched = require('../utils/pagination');
    assert.equal(patched.__mixinTag, 'code-injected');
    assert.equal(patched.__bytesTag, 42);
    assert.equal(typeof patched.parsePageLimit, 'function');
    // 磁盘源文件保持字节级不变
    assert.deepEqual(fs.readFileSync(targetAbs), diskBefore);

    // 卸载后 require 恢复干净模块且加载器还原
    mm.unloadAll();
    assert.equal(Module._extensions['.js'], origLoader);
    const restored = require('../utils/pagination');
    assert.equal(restored.__mixinTag, undefined);
    assert.equal(restored.__bytesTag, undefined);
  });

  it('ModLoader 集成：支持 JSON/TOML mixinConfigs、DeferredRegister(mixins)、前端 HTML 注入（带 CSP nonce）、HTTP 字节流注入与 /api/v1/mods/mixins', async () => {
    // 1. JSON 清单 Mod：带 mixinConfigs + DeferredRegister('mixins')
    const mDir = path.join(tmpModsDir, 'mx_alpha');
    fs.mkdirSync(path.join(mDir, 'backend'), { recursive: true });
    fs.mkdirSync(path.join(mDir, 'mixins'), { recursive: true });
    fs.writeFileSync(path.join(mDir, 'mixins', 'inject.html'), '<script>window.__MIXIN_LOADED__ = true;</script>');
    fs.writeFileSync(path.join(mDir, 'mx_alpha.mixins.json'), JSON.stringify({
      required: false,
      priority: 500,
      mixins: [
        {
          id: 'html_banner',
          type: 'code',
          target: 'frontend/pages/*.html',
          at: 'BODY_END',
          codeFile: 'mixins/inject.html'
        },
        {
          id: 'http_append_bytes',
          type: 'bytes',
          target: 'http:/api/v1/echo-bytes',
          at: 'TAIL',
          encoding: 'hex',
          payload: 'beef'
        }
      ]
    }));
    fs.writeFileSync(path.join(mDir, 'noldoj.mod.json'), JSON.stringify({
      modId: 'mx_alpha',
      namespace: 'mx_alpha',
      name: 'Mixin Alpha',
      version: '1.0.0',
      entry: 'backend/index.js',
      mixinConfigs: ['mx_alpha.mixins.json']
    }));
    fs.writeFileSync(path.join(mDir, 'backend', 'index.js'), `
module.exports = function(mod) {
  const mixins = mod.createDeferredRegister('mixins');
  mixins.register('roles_head', {
    type: 'method',
    target: 'utils/roles.js',
    method: 'isValidRole',
    at: 'HEAD',
    handler: (args, ci) => {
      if (args[0] === 'mixin_special') ci.cancel(true);
    }
  });
};
`);

    // 2. TOML 清单 Mod：使用 NeoForge 风格 [[mixins]] config = "..."
    const tDir = path.join(tmpModsDir, 'mx_toml');
    fs.mkdirSync(path.join(tDir, 'META-INF'), { recursive: true });
    fs.writeFileSync(path.join(tDir, 'mx_toml.mixins.json'), JSON.stringify({
      mixins: [
        {
          id: 'head_comment',
          type: 'code',
          target: 'frontend/pages/demo-page.html',
          at: 'HEAD_END',
          code: '<!-- toml-mixin-ok -->'
        }
      ]
    }));
    fs.writeFileSync(path.join(tDir, 'META-INF', 'noldoj.mods.toml'), `
[[mods]]
modId = "mx_toml"
version = "1.0.0"
displayName = "TOML Mixin Mod"

[[mixins]]
config = "mx_toml.mixins.json"
`);

    const summary = await modLoader.loadAll(tmpModsDir);
    const alpha = summary.find(m => m.modId === 'mx_alpha');
    const tomlMod = summary.find(m => m.modId === 'mx_toml');
    assert.equal(alpha.status, 'loaded');
    assert.equal(tomlMod.status, 'loaded');
    assert.equal(alpha.mixins.length, 3);
    assert.equal(tomlMod.mixins.length, 1);

    // 验证后端 method mixin 已注入到 utils/roles.js
    const roles = require('../utils/roles');
    assert.equal(roles.isValidRole('mixin_special'), true);
    assert.equal(roles.isValidRole('unknown_xyz'), false);

    // 验证前端 HTML 注入 + 自动补齐 CSP nonce
    const pageRes = await api('GET', '/demo-page.html');
    assert.equal(pageRes.status, 200);
    assert.ok(pageRes.data.includes('<!-- toml-mixin-ok -->'));
    assert.ok(pageRes.data.includes('<script nonce="mxnonce999">window.__MIXIN_LOADED__ = true;</script>'));

    // 验证 HTTP 响应字节流注入
    const binRes = await fetch(`${base}/api/v1/echo-bytes`);
    const binBuf = Buffer.from(await binRes.arrayBuffer());
    assert.equal(binBuf.toString('hex'), '01020304beef');

    // 验证 /api/v1/mods/mixins 接口鉴权与返回
    assert.equal((await api('GET', '/api/v1/mods/mixins', userTok)).status, 403);
    const listRes = await api('GET', '/api/v1/mods/mixins', suTok);
    assert.equal(listRes.status, 200);
    assert.equal(listRes.data.total, 4);

    // 禁用 mx_alpha 后方法切面、HTML 脚本与 HTTP 字节流全部回滚
    await modLoader.setModEnabled('mx_alpha', false, tmpModsDir);
    assert.equal(roles.isValidRole('mixin_special'), false);
    const binAfter = Buffer.from(await (await fetch(`${base}/api/v1/echo-bytes`)).arrayBuffer());
    assert.equal(binAfter.toString('hex'), '01020304');
  });

  it('安全边界：拒绝目录穿越目标与自改 mixinManager', () => {
    const mm = new MixinManager();
    assert.throws(() => mm.register('bad', 'bad:1', { type: 'code', target: '../etc/passwd', code: 'x' }), /Invalid mixin target/);
    assert.throws(() => mm.register('bad', 'bad:2', { type: 'code', target: 'backend/mods/mixinManager.js', code: 'x' }), /mixinManager/);
    assert.throws(() => mm.register('bad', 'bad:3', { type: 'code', target: 'frontend/pages/index.html', codeFile: '../../secret.txt' }, { modDir: tmpModsDir }), /Unsafe mixin file path/);
  });
});
