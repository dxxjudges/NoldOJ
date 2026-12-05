// 内置 Mod 系统集成与安全测试（参考 NeoForge 架构 + 强制独立命名空间）
// 覆盖：ResourceLocation 命名空间校验、SQLite 命名空间强隔离、JSON/TOML 双格式清单、
// 依赖拓扑排序与循环/冲突隔离、EventBus 优先级与可取消拦截、DeferredRegister 冻结、
// 动态 API 路由、前端页面 CSP nonce 注入、导航栏公开接口、.nmod 上传与 Zip-Slip 防护、热启停与卸载清表。
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');

const testDbPath = require('./_testdb')('mods');
try { fs.rmSync(testDbPath, { force: true }); fs.rmSync(testDbPath + '-wal', { force: true }); fs.rmSync(testDbPath + '-shm', { force: true }); } catch { /* ignore */ }

const tmpModsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'noldoj-mods-test-'));
process.env.NOLDOJ_MODS_DIR = tmpModsDir;

const express = require('express');
const db = require('../database/db');
const { generateAccessToken } = require('../utils/tokens');
const { validateModId, ResourceLocation } = require('../mods/resourceLocation');
const { createScopedDb, assertScopedSql } = require('../mods/scopedDb');
const { EventBus, ojEventBus, CORE_EVENTS } = require('../mods/eventBus');
const { modLoader } = require('../mods/modLoader');
const { router: modRoutes, createModFrontendMiddleware } = require('../routes/mods');

function injectNonce(html, nonce) {
  return html.replace(/<script(?![^>]*\bsrc\s*=)[^>]*>/gi, tag => tag.replace(/<script/i, `<script nonce="${nonce}"`));
}

describe('内置 Mod 系统（NeoForge 风格 + 独立命名空间）', () => {
  let server, base;
  let suId, userId, suTok, userTok;

  async function api(method, p, token, body) {
    const res = await fetch(base + p, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await res.json().catch(() => null) : await res.text();
    return { status: res.status, data };
  }

  before(async () => {
    await db.initDB();
    suId = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('mod_su', 'h', 'ModSU', 'su')").run().lastInsertRowid;
    userId = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('mod_user', 'h', 'ModUser', 'user')").run().lastInsertRowid;
    suTok = generateAccessToken(suId);
    userTok = generateAccessToken(userId);

    const app = express();
    app.use((req, res, next) => { res.locals.cspNonce = 'testnonce123'; next(); });
    app.use(express.json({ limit: '4mb' }));
    app.use('/api/v1/mods', modRoutes);
    app.use('/mods', createModFrontendMiddleware(injectNonce));
    server = app.listen(0);
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await modLoader.unloadAll();
    if (server) server.close();
    try { fs.rmSync(tmpModsDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('ResourceLocation 与命名空间校验：拦截非法与保留命名空间', () => {
    assert.equal(validateModId('hello_board').ok, true);
    assert.equal(validateModId('a1').ok, true);
    assert.equal(validateModId('UpperCase').ok, false);
    assert.equal(validateModId('bad-dash').ok, false);
    assert.equal(validateModId('noldoj').ok, false);
    assert.equal(validateModId('admin').ok, false);

    const rl = ResourceLocation.fromNamespaceAndPath('hello_board', 'pages/index');
    assert.equal(rl.toString(), 'hello_board:pages/index');
    assert.throws(() => ResourceLocation.fromNamespaceAndPath('hello_board', '../escape'));
  });

  it('SQLite 命名空间隔离：仅允许访问 mod_<modId>_*，阻断跨表/核心表/PRAGMA/多语句', () => {
    const sdb = createScopedDb('alpha_mod');
    const tbl = sdb.createTable('notes', [
      { name: 'id', type: 'INTEGER PRIMARY KEY AUTOINCREMENT' },
      { name: 'body', type: 'TEXT NOT NULL' }
    ]);
    assert.equal(tbl, 'mod_alpha_mod_notes');

    sdb.prepare(`INSERT INTO ${tbl} (body) VALUES (?)`).run('ok');
    const row = sdb.prepare(`SELECT body FROM ${tbl}`).get();
    assert.equal(row.body, 'ok');

    // 越权访问核心 users 表或其他 Mod 表一律拒绝
    assert.throws(() => assertScopedSql('alpha_mod', 'SELECT * FROM users'), /Cross-namespace/);
    assert.throws(() => assertScopedSql('alpha_mod', 'UPDATE users SET role = \'su\''), /Cross-namespace/);
    assert.throws(() => assertScopedSql('alpha_mod', 'SELECT * FROM mod_beta_mod_notes'), /Cross-namespace/);
    assert.throws(() => assertScopedSql('alpha_mod', 'PRAGMA table_info(users)'), /Forbidden SQL/);
    assert.throws(() => assertScopedSql('alpha_mod', 'ATTACH DATABASE \':memory:\' AS x'), /Forbidden SQL/);
    assert.throws(() => assertScopedSql('alpha_mod', `SELECT * FROM ${tbl}; DROP TABLE users`), /Multiple SQL/);

    sdb.dropAllOwnedTables();
    assert.deepEqual(sdb.listTables(), []);
  });

  it('EventBus 支持优先级顺序、可取消事件拦截及监听器异常隔离', async () => {
    const bus = new EventBus('test');
    const trace = [];
    bus.addListener('demo:act', () => { trace.push('low'); }, { priority: 'LOW', modId: 'm1' });
    bus.addListener('demo:act', (e) => { trace.push('highest'); e.setCanceled(true, 'blocked'); }, { priority: 'HIGHEST', modId: 'm2' });
    bus.addListener('demo:act', () => { trace.push('normal'); }, { priority: 'NORMAL', modId: 'm3' });
    bus.addListener('demo:act', () => { trace.push('observer'); }, { priority: 'LOWEST', receiveCanceled: true, modId: 'm4' });

    const evt = await bus.post('demo:act', { x: 1 }, { cancelable: true });
    assert.equal(evt.isCanceled(), true);
    assert.equal(evt.getCancelReason(), 'blocked');
    assert.deepEqual(trace, ['highest', 'observer']);

    // 异常隔离：坏监听器不影响其他监听器执行
    const trace2 = [];
    bus.addListener('demo:err', () => { throw new Error('boom'); }, { priority: 'HIGH', modId: 'bad' });
    bus.addListener('demo:err', () => { trace2.push('survived'); }, { priority: 'LOW', modId: 'good' });
    await bus.post('demo:err');
    assert.deepEqual(trace2, ['survived']);
  });

  it('支持 JSON 与 NeoForge TOML 双清单格式、依赖拓扑排序、循环依赖与缺依赖隔离', async () => {
    // 1. base_lib (TOML 清单)
    const baseDir = path.join(tmpModsDir, 'base_lib');
    fs.mkdirSync(path.join(baseDir, 'META-INF'), { recursive: true });
    fs.mkdirSync(path.join(baseDir, 'backend'), { recursive: true });
    fs.writeFileSync(path.join(baseDir, 'META-INF', 'noldoj.mods.toml'), `
[[mods]]
modId = "base_lib"
version = "1.2.0"
displayName = "Base Library"
description = "Shared library mod"
entry = "backend/index.js"
`);
    fs.writeFileSync(path.join(baseDir, 'backend', 'index.js'), `
module.exports = function(mod) {
  mod.exposeApi({ double: (n) => n * 2 });
};
`);

    // 2. app_mod (JSON 清单，依赖 base_lib >=1.0.0)
    const appDir = path.join(tmpModsDir, 'app_mod');
    fs.mkdirSync(path.join(appDir, 'backend'), { recursive: true });
    fs.mkdirSync(path.join(appDir, 'frontend'), { recursive: true });
    fs.writeFileSync(path.join(appDir, 'noldoj.mod.json'), JSON.stringify({
      modId: 'app_mod',
      namespace: 'app_mod',
      name: 'App Mod',
      version: '1.0.0',
      entry: 'backend/index.js',
      dependencies: [{ modId: 'base_lib', versionRange: '>=1.0.0', mandatory: true, ordering: 'AFTER' }],
      permissions: [{ action: 'secret', name: '秘密接口权限', defaultPresets: ['su'] }],
      navItems: [{ id: 'home', label: '应用页', page: 'index.html', order: 50 }],
      pages: [{ id: 'index', path: 'index.html', title: 'App Mod' }],
      tables: [{ name: 'logs', columns: [{ name: 'id', type: 'INTEGER PRIMARY KEY AUTOINCREMENT' }, { name: 'msg', type: 'TEXT' }] }]
    }));
    fs.writeFileSync(path.join(appDir, 'backend', 'index.js'), `
module.exports = function(mod) {
  const routes = mod.createDeferredRegister('routes');
  const hooks = mod.createDeferredRegister('hooks');
  const tbl = mod.db.tableName('logs');

  routes.register('calc', {
    method: 'GET',
    path: '/calc',
    auth: 'none',
    handler: (req, res) => {
      const api = mod.services.getModApi('base_lib');
      res.json({ namespace: mod.namespace, doubled: api.double(Number(req.query.n || 3)) });
    }
  });

  routes.register('secret', {
    method: 'GET',
    path: '/secret',
    auth: 'required',
    permission: 'secret',
    handler: (req, res) => res.json({ ok: true, by: req.user.username })
  });

  hooks.register('on_judge', {
    event: mod.CORE_EVENTS.JUDGE_AFTER_FINISH,
    handler: (evt) => {
      mod.db.prepare('INSERT INTO ' + tbl + ' (msg) VALUES (?)').run('judge:' + evt.status);
    }
  });
};
`);
    fs.writeFileSync(path.join(appDir, 'frontend', 'index.html'), '<!doctype html><html><head><title>App</title></head><body><script>window._x=1;</script>Hello App Mod</body></html>');

    // 3. broken_dep (缺少前置依赖，应被隔离为 error 不影响其他 Mod)
    const brokenDir = path.join(tmpModsDir, 'broken_dep');
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.writeFileSync(path.join(brokenDir, 'noldoj.mod.json'), JSON.stringify({
      modId: 'broken_dep',
      name: 'Broken Dep',
      version: '1.0.0',
      dependencies: [{ modId: 'nonexistent_lib', versionRange: '>=1.0.0', mandatory: true }]
    }));

    // 4. 循环依赖 cyc_a <-> cyc_b
    for (const [selfId, depId] of [['cyc_a', 'cyc_b'], ['cyc_b', 'cyc_a']]) {
      const d = path.join(tmpModsDir, selfId);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'noldoj.mod.json'), JSON.stringify({
        modId: selfId,
        name: selfId,
        version: '1.0.0',
        dependencies: [{ modId: depId, mandatory: true, ordering: 'AFTER' }]
      }));
    }

    const summary = await modLoader.loadAll(tmpModsDir);
    const byId = new Map(summary.map(m => [m.modId, m]));

    assert.equal(byId.get('base_lib').status, 'loaded');
    assert.equal(byId.get('app_mod').status, 'loaded');
    assert.equal(byId.get('broken_dep').status, 'error');
    assert.match(byId.get('broken_dep').error, /nonexistent_lib/);
    assert.equal(byId.get('cyc_a').status, 'error');
    assert.match(byId.get('cyc_a').error, /循环依赖/);

    // 拓扑顺序：base_lib 必须在 app_mod 之前
    assert.ok(modLoader.loadOrder.indexOf('base_lib') < modLoader.loadOrder.indexOf('app_mod'));

    // 动态 API 路由调用（跨 Mod API 协同）
    const calcRes = await api('GET', '/api/v1/mods/app_mod/calc?n=21');
    assert.equal(calcRes.status, 200);
    assert.equal(calcRes.data.namespace, 'app_mod');
    assert.equal(calcRes.data.doubled, 42);

    // Mod 命名空间权限校验：普通用户 403，超管 200
    assert.equal((await api('GET', '/api/v1/mods/app_mod/secret', userTok)).status, 403);
    assert.equal((await api('GET', '/api/v1/mods/app_mod/secret', suTok)).status, 200);

    // 后端钩子响应核心事件并写入命名空间 SQLite 表
    await ojEventBus.post(CORE_EVENTS.JUDGE_AFTER_FINISH, { status: 'accepted', userId, problemId: 1 });
    const rows = db.prepare('SELECT msg FROM mod_app_mod_logs').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].msg, 'judge:accepted');

    // 前端页面服务：自动注入 CSP nonce 与 window.NOLDOJ_MOD
    const pageRes = await api('GET', '/mods/app_mod/index.html');
    assert.equal(pageRes.status, 200);
    assert.ok(pageRes.data.includes('nonce="testnonce123"'));
    assert.ok(pageRes.data.includes('window.NOLDOJ_MOD='));
    assert.ok(pageRes.data.includes('"/api/v1/mods/app_mod"'));

    // 导航栏公开接口返回已注册导航项
    const uiRes = await api('GET', '/api/v1/mods/public/ui');
    assert.equal(uiRes.status, 200);
    assert.ok(uiRes.data.navItems.some(n => n.modId === 'app_mod' && n.href === '/mods/app_mod/index.html'));
  });

  it('支持 .nmod 包上传安装、Zip-Slip 拦截、热禁/启用以及卸载并清理命名空间表', async () => {
    // 1. 构造真实带 ../ 路径条目的恶意 Zip-Slip 压缩包（绕过 AdmZip.addFile 自动清洗）→ 必须拒绝
    const evilZip = new AdmZip();
    evilZip.addFile('placeholder.txt', Buffer.from('pwn'));
    evilZip.addFile('noldoj.mod.json', Buffer.from(JSON.stringify({ modId: 'evil_mod', version: '1.0.0' })));
    const evilBuf = Buffer.from(evilZip.toBuffer().toString('latin1').replaceAll('placeholder.txt', '../evil_out.txt'), 'latin1');
    const evilForm = new FormData();
    evilForm.append('file', new Blob([evilBuf]), 'evil.nmod');
    const evilRes = await fetch(`${base}/api/v1/mods/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${suTok}` },
      body: evilForm
    });
    assert.equal(evilRes.status, 400);

    // 2. 构造合法 .nmod 压缩包上传安装
    const goodZip = new AdmZip();
    goodZip.addFile('noldoj.mod.json', Buffer.from(JSON.stringify({
      modId: 'zip_demo',
      namespace: 'zip_demo',
      name: 'Zip Demo Mod',
      version: '1.0.0',
      entry: 'backend/index.js',
      tables: [{ name: 'items', columns: [{ name: 'id', type: 'INTEGER PRIMARY KEY AUTOINCREMENT' }] }],
      defaultConfig: { greeting: 'hello' }
    })));
    goodZip.addFile('backend/index.js', Buffer.from(`
module.exports = function(mod) {
  const routes = mod.createDeferredRegister('routes');
  routes.register('ping', {
    method: 'GET',
    path: '/ping',
    handler: (req, res) => res.json({ pong: mod.config.greeting, ns: mod.namespace })
  });
};
`));
    const goodForm = new FormData();
    goodForm.append('file', new Blob([goodZip.toBuffer()]), 'zip_demo.nmod');
    const upRes = await fetch(`${base}/api/v1/mods/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${suTok}` },
      body: goodForm
    });
    assert.equal(upRes.status, 201);

    // 安装后立即可用（热加载）
    const p1 = await api('GET', '/api/v1/mods/zip_demo/ping');
    assert.equal(p1.status, 200);
    assert.equal(p1.data.pong, 'hello');

    // 修改配置并热生效
    const cfgRes = await api('PUT', '/api/v1/mods/zip_demo/config', suTok, { config: { greeting: 'updated' } });
    assert.equal(cfgRes.status, 200);
    const p2 = await api('GET', '/api/v1/mods/zip_demo/ping');
    assert.equal(p2.data.pong, 'updated');

    // 热禁用 → 立即返回 404
    const disRes = await api('PUT', '/api/v1/mods/zip_demo/toggle', suTok, { enabled: false });
    assert.equal(disRes.status, 200);
    assert.equal((await api('GET', '/api/v1/mods/zip_demo/ping')).status, 404);

    // 重新启用 → 恢复 200
    await api('PUT', '/api/v1/mods/zip_demo/toggle', suTok, { enabled: true });
    assert.equal((await api('GET', '/api/v1/mods/zip_demo/ping')).status, 200);

    // 卸载并清理命名空间表
    const delRes = await api('DELETE', '/api/v1/mods/zip_demo?drop_tables=1', suTok);
    assert.equal(delRes.status, 200);
    const tblExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='mod_zip_demo_items'").get();
    assert.equal(tblExists, undefined);
  });
});
