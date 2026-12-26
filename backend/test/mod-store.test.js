// test/mod-store.test.js —— 内置模组商店权限控制、SSRF 防护、SHA-256 完整性校验与一键热安装测试
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const express = require('express');
const AdmZip = require('adm-zip');

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'noldoj-modstore-test-'));
const dbFile = path.join(tmpBase, 'modstore.db');
const modsDir = path.join(tmpBase, 'mods');
fs.mkdirSync(modsDir, { recursive: true });

process.env.DB_PATH = dbFile;
process.env.NOLDOJ_MODS_DIR = modsDir;

const db = require('../database/db');
const { generateAccessToken } = require('../utils/tokens');
const { validateModId } = require('../mods/resourceLocation');
const { modLoader } = require('../mods/modLoader');
const modStore = require('../mods/modStore');
const { router: modsRouter } = require('../routes/mods');

function buildModZip({ modId, name, version = '1.0.0' }) {
  const zip = new AdmZip();
  const manifest = {
    schemaVersion: 1,
    modId,
    namespace: modId,
    name: name || modId,
    version,
    description: `Store test mod ${modId}`,
    entry: 'backend/index.js',
    frontendDir: 'frontend',
    pages: [{ id: 'index', path: 'index.html', title: name || modId }],
    navItems: [{ id: 'main', label: name || modId, page: 'index.html', order: 100 }]
  };
  const backendJs = `'use strict';
module.exports = function init(mod) {
  const routes = mod.createDeferredRegister('routes');
  routes.register('ping', {
    method: 'GET',
    path: '/ping',
    auth: 'none',
    handler: (req, res) => res.json({ ok: true, modId: mod.modId, version: '${version}' })
  });
};
`;
  zip.addFile('noldoj.mod.json', Buffer.from(JSON.stringify(manifest, null, 2), 'utf8'));
  zip.addFile('backend/index.js', Buffer.from(backendJs, 'utf8'));
  zip.addFile('frontend/index.html', Buffer.from('<html><body>store mod</body></html>', 'utf8'));
  return zip.toBuffer();
}

describe('内置模组商店（GitHub / Gitee / GitCode 源 + mod.store 权限隔离）', () => {
  let appServer;
  let apiBase;
  let mockStoreServer;
  let mockStoreBase;
  let suToken;
  let adminToken;
  let storeOnlyToken;
  let userToken;
  let storeDemoVersion = '1.0.0';
  let storeDemoZip;
  let giteeDemoZip;
  let tamperedZip;
  let hijackZip;

  async function req(method, urlPath, { token, body } = {}) {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    let payload;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${apiBase}${urlPath}`, { method, headers, body: payload });
    const json = await res.json().catch(() => null);
    return { status: res.status, json };
  }

  before(async () => {
    await db.initDB();
    await modLoader.loadAll(modsDir);

    // 创建测试账号：su(id=1 已有 admin), 普通 admin, 仅拥 mod.store 覆写的普通用户, 无权限普通用户
    const suRow = db.prepare("SELECT id FROM users WHERE username = 'admin'").get();
    suToken = generateAccessToken(suRow.id);

    const rAdmin = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('store_admin', 'x', 'Admin', 'admin')").run();
    adminToken = generateAccessToken(Number(rAdmin.lastInsertRowid));

    const rStoreUser = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('store_delegate', 'x', 'Delegate', 'user')").run();
    const storeUserId = Number(rStoreUser.lastInsertRowid);
    db.prepare("INSERT INTO user_permission_overrides (user_id, permission, effect) VALUES (?, 'mod.store', 'grant')").run(storeUserId);
    storeOnlyToken = generateAccessToken(storeUserId);

    const rPlain = db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('store_plain', 'x', 'Plain', 'user')").run();
    userToken = generateAccessToken(Number(rPlain.lastInsertRowid));

    // 构建测试 .nmod 包
    storeDemoZip = buildModZip({ modId: 'store_demo', name: '商店示例模组', version: '1.0.0' });
    giteeDemoZip = buildModZip({ modId: 'gitee_demo', name: 'Gitee 镜像示例模组', version: '1.0.0' });
    tamperedZip = buildModZip({ modId: 'tampered_mod', name: '被篡改模组', version: '1.0.0' });
    hijackZip = buildModZip({ modId: 'real_other_mod', name: '冒名模组', version: '1.0.0' });

    // 启动本地模拟 GitHub Raw 商店服务器
    mockStoreServer = http.createServer((request, response) => {
      const url = (request.url || '/').split('?')[0];
      if (url === '/registry.json') {
        const demoBuf = storeDemoVersion === '1.1.0'
          ? buildModZip({ modId: 'store_demo', name: '商店示例模组', version: '1.1.0' })
          : storeDemoZip;
        const demoSha = crypto.createHash('sha256').update(demoBuf).digest('hex');
        const hijackSha = crypto.createHash('sha256').update(hijackZip).digest('hex');
        const reg = {
          schemaVersion: 1,
          storeName: 'Mock GitHub Store',
          updatedAt: '2026-12-05T12:30:00Z',
          mods: [
            {
              modId: 'store_demo',
              namespace: 'store_demo',
              name: '商店示例模组',
              version: storeDemoVersion,
              description: '用于验证一键安装与版本更新',
              authors: ['dxxjudges'],
              category: '学习工具',
              tags: ['demo', 'test'],
              downloadUrl: `packages/store_demo-${storeDemoVersion}.nmod`,
              sha256: demoSha,
              sizeBytes: demoBuf.length
            },
            {
              modId: 'tampered_mod',
              namespace: 'tampered_mod',
              name: '篡改校验测试',
              version: '1.0.0',
              description: 'SHA-256 故意不匹配',
              category: '安全测试',
              downloadUrl: 'packages/tampered_mod-1.0.0.nmod',
              sha256: '0'.repeat(64),
              sizeBytes: tamperedZip.length
            },
            {
              modId: 'hijack_mod',
              namespace: 'hijack_mod',
              name: '命名空间冒名测试',
              version: '1.0.0',
              description: '包内 modId 与商店声明不符',
              category: '安全测试',
              downloadUrl: 'packages/hijack_mod-1.0.0.nmod',
              sha256: hijackSha,
              sizeBytes: hijackZip.length
            }
          ]
        };
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return response.end(JSON.stringify(reg));
      }
      if (url === '/packages/store_demo-1.0.0.nmod') {
        response.writeHead(200, { 'Content-Type': 'application/zip' });
        return response.end(storeDemoZip);
      }
      if (url === '/packages/store_demo-1.1.0.nmod') {
        response.writeHead(200, { 'Content-Type': 'application/zip' });
        return response.end(buildModZip({ modId: 'store_demo', name: '商店示例模组', version: '1.1.0' }));
      }
      if (url === '/packages/tampered_mod-1.0.0.nmod') {
        response.writeHead(200, { 'Content-Type': 'application/zip' });
        return response.end(tamperedZip);
      }
      if (url === '/packages/hijack_mod-1.0.0.nmod') {
        response.writeHead(200, { 'Content-Type': 'application/zip' });
        return response.end(hijackZip);
      }
      // 模拟仅存在 master 分支的 Gitee 仓库源（main 返回 404，自动回退到 master）
      if (url === '/dxx114514/gitee-store/raw/master/registry.json') {
        const giteeSha = crypto.createHash('sha256').update(giteeDemoZip).digest('hex');
        const reg = {
          schemaVersion: 1,
          storeName: 'Mock Gitee Store',
          repo: 'https://gitee.com/dxx114514/gitee-store',
          updatedAt: '2026-12-06T12:00:00Z',
          mods: [
            {
              modId: 'gitee_demo',
              namespace: 'gitee_demo',
              name: 'Gitee 镜像示例模组',
              version: '1.0.0',
              description: '验证 Gitee master 分支自动回退与相对路径解析',
              authors: ['dxxjudges'],
              category: '镜像测试',
              tags: ['gitee', 'mirror'],
              downloadUrl: 'packages/gitee_demo-1.0.0.nmod',
              sha256: giteeSha,
              sizeBytes: giteeDemoZip.length
            }
          ]
        };
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        return response.end(JSON.stringify(reg));
      }
      if (url === '/dxx114514/gitee-store/raw/master/packages/gitee_demo-1.0.0.nmod') {
        response.writeHead(200, { 'Content-Type': 'application/zip' });
        return response.end(giteeDemoZip);
      }
      response.writeHead(404);
      response.end('Not found');
    });

    await new Promise(resolve => mockStoreServer.listen(0, '127.0.0.1', resolve));
    mockStoreBase = `http://127.0.0.1:${mockStoreServer.address().port}`;

    const app = express();
    app.use(express.json());
    app.use('/api/v1/mods', modsRouter);
    appServer = await new Promise(resolve => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    apiBase = `http://127.0.0.1:${appServer.address().port}`;
  });

  after(async () => {
    delete process.env.NOLDOJ_MOD_STORE_ALLOW_LOCAL;
    await modLoader.unloadAll();
    if (appServer) await new Promise(r => appServer.close(r));
    if (mockStoreServer) await new Promise(r => mockStoreServer.close(r));
    try { db.closeDB(); } catch { /* ignore */ }
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('store 为系统保留命名空间，且 GitHub / Gitee / GitCode URL 规范化、分支回退与 SSRF 防护生效', () => {
    assert.equal(validateModId('store').ok, false);
    assert.equal(
      modStore.normalizeStoreSourceUrl('https://github.com/dxxjudges/noldoj-mod-store'),
      'https://raw.githubusercontent.com/dxxjudges/noldoj-mod-store/main/registry.json'
    );
    assert.equal(
      modStore.normalizeStoreSourceUrl('https://github.com/dxxjudges/noldoj-mod-store.git'),
      'https://raw.githubusercontent.com/dxxjudges/noldoj-mod-store/main/registry.json'
    );
    assert.equal(
      modStore.normalizeStoreSourceUrl('https://github.com/dxxjudges/noldoj-mod-store/blob/dev/registry.json'),
      'https://raw.githubusercontent.com/dxxjudges/noldoj-mod-store/dev/registry.json'
    );

    // Gitee 仓库主页 / .git / tree / blob / raw 规范化
    assert.equal(
      modStore.normalizeStoreSourceUrl('https://gitee.com/dxx114514/noldoj-mod-store'),
      'https://gitee.com/dxx114514/noldoj-mod-store/raw/main/registry.json'
    );
    assert.equal(
      modStore.normalizeStoreSourceUrl('https://gitee.com/dxx114514/noldoj-mod-store.git'),
      'https://gitee.com/dxx114514/noldoj-mod-store/raw/main/registry.json'
    );
    assert.equal(
      modStore.normalizeStoreSourceUrl('https://www.gitee.com/dxx114514/noldoj-mod-store/tree/master'),
      'https://gitee.com/dxx114514/noldoj-mod-store/raw/master/registry.json'
    );
    assert.equal(
      modStore.normalizeStoreSourceUrl('https://gitee.com/dxx114514/noldoj-mod-store/tree/dev/sub'),
      'https://gitee.com/dxx114514/noldoj-mod-store/raw/dev/sub/registry.json'
    );
    assert.equal(
      modStore.normalizeStoreSourceUrl('https://gitee.com/dxx114514/noldoj-mod-store/blob/master/registry.json'),
      'https://gitee.com/dxx114514/noldoj-mod-store/raw/master/registry.json'
    );
    assert.equal(
      modStore.normalizeStoreSourceUrl('https://gitee.com/dxx114514/noldoj-mod-store/raw/master/registry.json'),
      'https://gitee.com/dxx114514/noldoj-mod-store/raw/master/registry.json'
    );

    // GitCode 仓库主页 / .git / tree / blob / raw 规范化
    assert.equal(
      modStore.normalizeStoreSourceUrl('https://gitcode.com/dxxjudges/noldoj-mod-store'),
      'https://gitcode.com/dxxjudges/noldoj-mod-store/raw/main/registry.json'
    );
    assert.equal(
      modStore.normalizeStoreSourceUrl('https://gitcode.com/dxxjudges/noldoj-mod-store.git'),
      'https://gitcode.com/dxxjudges/noldoj-mod-store/raw/main/registry.json'
    );
    assert.equal(
      modStore.normalizeStoreSourceUrl('https://www.gitcode.com/dxxjudges/noldoj-mod-store/tree/master'),
      'https://gitcode.com/dxxjudges/noldoj-mod-store/raw/master/registry.json'
    );
    assert.equal(
      modStore.normalizeStoreSourceUrl('https://gitcode.com/dxxjudges/noldoj-mod-store/tree/dev/sub'),
      'https://gitcode.com/dxxjudges/noldoj-mod-store/raw/dev/sub/registry.json'
    );
    assert.equal(
      modStore.normalizeStoreSourceUrl('https://gitcode.com/dxxjudges/noldoj-mod-store/blob/master/registry.json'),
      'https://gitcode.com/dxxjudges/noldoj-mod-store/raw/master/registry.json'
    );
    assert.equal(
      modStore.normalizeStoreSourceUrl('https://gitcode.com/dxxjudges/noldoj-mod-store/raw/master/registry.json'),
      'https://gitcode.com/dxxjudges/noldoj-mod-store/raw/master/registry.json'
    );

    // 平台识别与 main <-> master 自动回退
    assert.equal(modStore.detectStoreProvider('https://gitcode.com/dxxjudges/noldoj-mod-store/raw/main/registry.json'), 'gitcode');
    assert.equal(modStore.detectStoreProvider('https://raw.gitcode.com/dxxjudges/noldoj-mod-store/raw/main/registry.json'), 'gitcode');
    assert.equal(
      modStore.getBranchFallbackUrl('https://gitcode.com/dxxjudges/noldoj-mod-store/raw/main/registry.json'),
      'https://gitcode.com/dxxjudges/noldoj-mod-store/raw/master/registry.json'
    );
    assert.equal(
      modStore.getBranchFallbackUrl('https://gitcode.com/dxxjudges/noldoj-mod-store/raw/master/registry.json'),
      'https://gitcode.com/dxxjudges/noldoj-mod-store/raw/main/registry.json'
    );
    assert.equal(
      modStore.getBranchFallbackUrl('https://raw.gitcode.com/dxxjudges/noldoj-mod-store/raw/main/registry.json'),
      'https://raw.gitcode.com/dxxjudges/noldoj-mod-store/raw/master/registry.json'
    );

    // 其余平台识别、main <-> master 自动回退与 SSRF 防护
    assert.equal(modStore.detectStoreProvider('https://gitee.com/dxx114514/noldoj-mod-store/raw/main/registry.json'), 'gitee');
    assert.equal(modStore.detectStoreProvider('https://raw.githubusercontent.com/dxxjudges/noldoj-mod-store/main/registry.json'), 'github');
    assert.equal(modStore.detectStoreProvider('https://mods.example.edu/registry.json'), 'custom');
    assert.equal(
      modStore.getBranchFallbackUrl('https://gitee.com/dxx114514/noldoj-mod-store/raw/main/registry.json'),
      'https://gitee.com/dxx114514/noldoj-mod-store/raw/master/registry.json'
    );
    assert.equal(
      modStore.getBranchFallbackUrl('https://gitee.com/dxx114514/noldoj-mod-store/raw/master/registry.json'),
      'https://gitee.com/dxx114514/noldoj-mod-store/raw/main/registry.json'
    );
    assert.equal(
      modStore.getBranchFallbackUrl('https://raw.githubusercontent.com/dxxjudges/noldoj-mod-store/main/registry.json'),
      'https://raw.githubusercontent.com/dxxjudges/noldoj-mod-store/master/registry.json'
    );

    delete process.env.NOLDOJ_MOD_STORE_ALLOW_LOCAL;
    assert.throws(() => modStore.validateStoreUrl('http://example.com/registry.json'), /HTTPS/);
    assert.throws(() => modStore.validateStoreUrl('https://127.0.0.1/registry.json'), /本地或内网/);
    assert.throws(() => modStore.validateStoreUrl('https://169.254.169.254/latest/meta-data'), /本地或内网/);
    assert.throws(() => modStore.validateStoreUrl('https://10.0.0.5/registry.json'), /本地或内网/);
    assert.doesNotThrow(() => modStore.validateStoreUrl('https://raw.githubusercontent.com/dxxjudges/noldoj-mod-store/main/registry.json'));
    assert.doesNotThrow(() => modStore.validateStoreUrl('https://gitee.com/dxx114514/noldoj-mod-store/raw/master/registry.json'));
    assert.doesNotThrow(() => modStore.validateStoreUrl('https://gitcode.com/dxxjudges/noldoj-mod-store/raw/main/registry.json'));
  });

  it('默认已初始化官方 GitHub 商店源，且严格按 mod.store 权限隔离（无权限返回 401/403）', async () => {
    // 匿名 -> 401
    assert.equal((await req('GET', '/api/v1/mods/store/sources')).status, 401);
    assert.equal((await req('GET', '/api/v1/mods/store/catalog')).status, 401);
    assert.equal((await req('POST', '/api/v1/mods/store/install', { body: { modId: 'store_demo' } })).status, 401);

    // 普通用户与默认 admin 预设均无 mod.store -> 403
    assert.equal((await req('GET', '/api/v1/mods/store/sources', { token: userToken })).status, 403);
    assert.equal((await req('GET', '/api/v1/mods/store/catalog', { token: userToken })).status, 403);
    assert.equal((await req('POST', '/api/v1/mods/store/install', { token: userToken, body: { modId: 'store_demo' } })).status, 403);
    assert.equal((await req('GET', '/api/v1/mods/store/catalog', { token: adminToken })).status, 403);

    // 仅被单独授予 mod.store 的用户可读取商店源，但不可修改商店源（需 mod.manage）
    const srcRes = await req('GET', '/api/v1/mods/store/sources', { token: storeOnlyToken });
    assert.equal(srcRes.status, 200);
    assert.equal(srcRes.json.sources.length, 1);
    assert.equal(srcRes.json.sources[0].url, 'https://raw.githubusercontent.com/dxxjudges/noldoj-mod-store/main/registry.json');

    const denyAddSrc = await req('POST', '/api/v1/mods/store/sources', {
      token: storeOnlyToken,
      body: { name: '非法源', url: 'https://raw.githubusercontent.com/foo/bar/main/registry.json' }
    });
    assert.equal(denyAddSrc.status, 403);
  });

  it('支持拉取商店目录、拦截 SHA-256 篡改与命名空间冒名，并完成一键热安装与版本更新识别', async () => {
    process.env.NOLDOJ_MOD_STORE_ALLOW_LOCAL = '1';

    // 超管先停用官方外网源，添加本地模拟 GitHub 源
    const listBefore = await req('GET', '/api/v1/mods/store/sources', { token: suToken });
    const officialId = listBefore.json.sources[0].id;
    await req('PUT', `/api/v1/mods/store/sources/${officialId}`, { token: suToken, body: { enabled: false } });
    const addRes = await req('POST', '/api/v1/mods/store/sources', {
      token: suToken,
      body: { name: '测试 GitHub 商店', url: `${mockStoreBase}/registry.json` }
    });
    assert.equal(addRes.status, 201, JSON.stringify(addRes.json));

    // 仅拥有 mod.store 的委托用户可浏览商店目录并按分类/关键词筛选
    const catRes = await req('GET', '/api/v1/mods/store/catalog?refresh=1', { token: storeOnlyToken });
    assert.equal(catRes.status, 200);
    assert.equal(catRes.json.mods.length, 3);
    assert.equal(catRes.json.mods.find(m => m.modId === 'store_demo').installed, false);

    const searchRes = await req('GET', '/api/v1/mods/store/catalog?q=demo', { token: storeOnlyToken });
    assert.equal(searchRes.status, 200);
    assert.equal(searchRes.json.mods.length, 1);

    // 1. 拦截 SHA-256 篡改包
    const badSha = await req('POST', '/api/v1/mods/store/install', {
      token: storeOnlyToken,
      body: { modId: 'tampered_mod' }
    });
    assert.equal(badSha.status, 400);
    assert.ok(badSha.json.message.includes('SHA-256'));

    // 2. 拦截命名空间冒名包
    const badNs = await req('POST', '/api/v1/mods/store/install', {
      token: storeOnlyToken,
      body: { modId: 'hijack_mod' }
    });
    assert.equal(badNs.status, 400);
    assert.ok(badNs.json.message.includes('不一致'));

    // 3. 合法包一键热安装并立即可访问其命名空间路由
    const inst = await req('POST', '/api/v1/mods/store/install', {
      token: storeOnlyToken,
      body: { modId: 'store_demo' }
    });
    assert.equal(inst.status, 201, JSON.stringify(inst.json));
    assert.equal(inst.json.mod.modId, 'store_demo');
    assert.equal(inst.json.mod.status, 'loaded');

    const ping = await req('GET', '/api/v1/mods/store_demo/ping');
    assert.equal(ping.status, 200);
    assert.equal(ping.json.version, '1.0.0');

    // 4. 商店目录自动标注已安装；商店发布 1.1.0 后自动识别可更新并支持一键升级
    const catAfter = await req('GET', '/api/v1/mods/store/catalog', { token: storeOnlyToken });
    const entry1 = catAfter.json.mods.find(m => m.modId === 'store_demo');
    assert.equal(entry1.installed, true);
    assert.equal(entry1.installedVersion, '1.0.0');
    assert.equal(entry1.hasUpdate, false);

    storeDemoVersion = '1.1.0';
    const catUpgrade = await req('GET', '/api/v1/mods/store/catalog?refresh=1', { token: storeOnlyToken });
    const entry2 = catUpgrade.json.mods.find(m => m.modId === 'store_demo');
    assert.equal(entry2.hasUpdate, true);
    assert.equal(entry2.version, '1.1.0');

    const upgRes = await req('POST', '/api/v1/mods/store/install', {
      token: storeOnlyToken,
      body: { modId: 'store_demo', refresh: true }
    });
    assert.equal(upgRes.status, 201);
    const ping2 = await req('GET', '/api/v1/mods/store_demo/ping');
    assert.equal(ping2.status, 200);
    assert.equal(ping2.json.version, '1.1.0');
  });

  it('Gitee 商店源在 main 分支 404 时自动回退 master 并正确解析相对包地址完成热安装', async () => {
    process.env.NOLDOJ_MOD_STORE_ALLOW_LOCAL = '1';

    const addGitee = await req('POST', '/api/v1/mods/store/sources', {
      token: suToken,
      body: {
        name: '模拟 Gitee 商店',
        url: `${mockStoreBase}/dxx114514/gitee-store/raw/main/registry.json`
      }
    });
    assert.equal(addGitee.status, 201, JSON.stringify(addGitee.json));
    const giteeSourceId = addGitee.json.source.id;

    const catRes = await req('GET', '/api/v1/mods/store/catalog?refresh=1', { token: storeOnlyToken });
    assert.equal(catRes.status, 200);
    const giteeEntry = catRes.json.mods.find(m => m.modId === 'gitee_demo');
    assert.ok(giteeEntry, '应通过 main -> master 回退拉取到 gitee_demo');
    assert.equal(
      giteeEntry.downloadUrl,
      `${mockStoreBase}/dxx114514/gitee-store/raw/master/packages/gitee_demo-1.0.0.nmod`
    );

    const instRes = await req('POST', '/api/v1/mods/store/install', {
      token: storeOnlyToken,
      body: { modId: 'gitee_demo', sourceId: giteeSourceId }
    });
    assert.equal(instRes.status, 201, JSON.stringify(instRes.json));
    assert.equal(instRes.json.mod.modId, 'gitee_demo');

    const ping = await req('GET', '/api/v1/mods/gitee_demo/ping');
    assert.equal(ping.status, 200);
    assert.equal(ping.json.modId, 'gitee_demo');
  });
});
