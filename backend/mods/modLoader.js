// mods/modLoader.js —— 参考 NeoForge 实现的 NoldOJ 内置 Mod 加载器
// 生命周期：DISCOVERY → VALIDATE & RESOLVE (依赖拓扑排序) → CONSTRUCT → REGISTER → COMMON_SETUP → READY / UNLOAD
// 命名空间强制隔离：每个 Mod 拥有唯一 modId，API、页面、导航、SQLite 表、权限、自定义事件全部隔离在其命名空间下。
'use strict';

const fs = require('fs');
const path = require('path');
const express = require('express');
const AdmZip = require('adm-zip');
const db = require('../database/db');
const pkg = require('../package.json');
const { requireAuth, optionalAuth, requirePermission, requireAnyPermission } = require('../middleware/auth');
const { registerPermission, unregisterModPermissions, hasPermission } = require('../utils/permissions');
const { logInfo, logWarn, logError } = require('../utils/logger');
const { validateModId, ResourceLocation } = require('./resourceLocation');
const { loadModManifest, satisfiesVersionRange } = require('./manifest');
const { EventBus, ojEventBus, CORE_EVENTS } = require('./eventBus');
const { DeferredRegister } = require('./deferredRegister');
const { createScopedDb } = require('./scopedDb');
const { mixinManager, CallbackInfo } = require('./mixinManager');

const NOLDOJ_VERSION = pkg.version || '3.0.0';
const ALLOWED_HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete']);

function getModsDir() {
  return process.env.NOLDOJ_MODS_DIR || path.resolve(__dirname, '../../mods');
}

function safeSubPath(baseDir, relPath) {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || clean.includes('..') || clean.startsWith('/')) {
    throw new Error(`Unsafe relative path: "${relPath}"`);
  }
  const resolved = path.resolve(baseDir, clean);
  const root = path.resolve(baseDir);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`Path escapes mod directory: "${relPath}"`);
  }
  return resolved;
}

// 防止 Zip Slip 路径穿越的安全解压
function extractZipSafe(zipBufferOrPath, targetDir) {
  const zip = new AdmZip(zipBufferOrPath);
  const entries = zip.getEntries();
  if (entries.length === 0) throw new Error('Mod 压缩包为空。');
  if (entries.length > 500) throw new Error('Mod 压缩包内文件过多（上限 500）。');

  // 检测是否包在单个顶层文件夹内
  const nonMac = entries.filter(e => !e.entryName.startsWith('__MACOSX/'));
  let stripPrefix = '';
  const hasRootManifest = nonMac.some(e => e.entryName === 'noldoj.mod.json' || e.entryName === 'META-INF/noldoj.mods.toml');
  if (!hasRootManifest) {
    const firstSegs = new Set(nonMac.map(e => e.entryName.split('/')[0]).filter(Boolean));
    if (firstSegs.size === 1) {
      const only = Array.from(firstSegs)[0];
      if (nonMac.some(e => e.entryName === `${only}/noldoj.mod.json` || e.entryName === `${only}/META-INF/noldoj.mods.toml`)) {
        stripPrefix = `${only}/`;
      }
    }
  }

  fs.mkdirSync(targetDir, { recursive: true });
  const rootAbs = path.resolve(targetDir);
  let totalBytes = 0;
  const MAX_TOTAL = 32 * 1024 * 1024; // 32MB

  for (const entry of nonMac) {
    const rawName = entry.rawEntryName ? entry.rawEntryName.toString('utf8') : entry.entryName;
    if (rawName.includes('..') || /^[a-zA-Z]:/.test(rawName) || rawName.startsWith('/') || rawName.startsWith('\\')) {
      throw new Error(`压缩包包含非法路径（疑似 Zip Slip）: ${rawName}`);
    }
    let rel = entry.entryName.replace(/\\/g, '/');
    if (stripPrefix && rel.startsWith(stripPrefix)) rel = rel.slice(stripPrefix.length);
    rel = rel.replace(/^\/+/, '');
    if (!rel) continue;
    if (rel.includes('..') || /^[a-zA-Z]:/.test(rel)) {
      throw new Error(`压缩包包含非法路径（疑似 Zip Slip）: ${entry.entryName}`);
    }
    const dest = path.resolve(rootAbs, rel);
    if (dest !== rootAbs && !dest.startsWith(rootAbs + path.sep)) {
      throw new Error(`压缩包路径越界: ${entry.entryName}`);
    }
    if (entry.isDirectory) {
      fs.mkdirSync(dest, { recursive: true });
    } else {
      const data = entry.getData();
      totalBytes += data.length;
      if (totalBytes > MAX_TOTAL) throw new Error('Mod 解压总大小超过 32MB 限制。');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, data);
    }
  }
}

function clearRequireCacheUnder(dir) {
  const root = path.resolve(dir) + path.sep;
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(root)) {
      delete require.cache[key];
    }
  }
}

class ModLoader {
  constructor() {
    this.mods = new Map();       // modId -> ModRecord
    this.loadOrder = [];         // 拓扑排序后的已加载 modId 列表
    this.exposedApis = new Map();// modId -> exposed API object
    this.initialized = false;
  }

  _getPersistedState(modId) {
    try {
      const row = db.prepare('SELECT enabled, config_json FROM mods_state WHERE mod_id = ?').get(modId);
      if (row) {
        let cfg = {};
        try { cfg = JSON.parse(row.config_json || '{}'); } catch { cfg = {}; }
        return { exists: true, enabled: row.enabled !== 0, config: cfg };
      }
    } catch { /* 数据库尚未初始化 mods_state 表时降级 */ }
    return { exists: false, enabled: true, config: {} };
  }

  _ensurePersistedState(modId, defaultConfig = {}) {
    try {
      db.prepare(`
        INSERT OR IGNORE INTO mods_state (mod_id, enabled, config_json)
        VALUES (?, 1, ?)
      `).run(modId, JSON.stringify(defaultConfig || {}));
    } catch { /* ignore */ }
  }

  // ── 阶段 1: DISCOVERY（发现 mods/ 目录下的文件夹与 .nmod/.zip 包）──
  discover(modsDir = getModsDir()) {
    const discovered = [];
    if (!fs.existsSync(modsDir)) return discovered;

    const entries = fs.readdirSync(modsDir, { withFileTypes: true });
    const unpackBase = path.join(modsDir, '.unpacked');

    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const fullPath = path.join(modsDir, ent.name);

      if (ent.isDirectory()) {
        try {
          const manifest = loadModManifest(fullPath);
          if (!manifest) continue;
          discovered.push({ modId: manifest.modId, manifest, modDir: fullPath, sourcePath: fullPath, sourceType: 'directory', error: null });
        } catch (err) {
          discovered.push({
            modId: ent.name,
            manifest: null,
            modDir: fullPath,
            sourcePath: fullPath,
            sourceType: 'directory',
            error: `清单解析失败: ${err.message}`
          });
        }
      } else if (ent.isFile() && /\.(nmod|zip)$/i.test(ent.name)) {
        const stem = ent.name.replace(/\.(nmod|zip)$/i, '');
        const unpackDir = path.join(unpackBase, stem);
        try {
          fs.rmSync(unpackDir, { recursive: true, force: true });
          extractZipSafe(fullPath, unpackDir);
          const manifest = loadModManifest(unpackDir);
          if (!manifest) throw new Error('未找到 noldoj.mod.json 或 META-INF/noldoj.mods.toml');
          discovered.push({ modId: manifest.modId, manifest, modDir: unpackDir, sourcePath: fullPath, sourceType: 'archive', error: null });
        } catch (err) {
          discovered.push({
            modId: stem,
            manifest: null,
            modDir: unpackDir,
            sourcePath: fullPath,
            sourceType: 'archive',
            error: `压缩包加载失败: ${err.message}`
          });
        }
      }
    }
    return discovered;
  }

  // ── 阶段 2: VALIDATE & RESOLVE（版本校验、重复冲突、强制依赖、拓扑排序）──
  resolveDependencies(discovered) {
    const records = new Map();
    const validCandidates = new Map();

    for (const item of discovered) {
      const id = item.modId;
      if (records.has(id)) {
        records.get(id).status = 'error';
        records.get(id).error = `命名空间冲突：存在多个相同 modId ("${id}") 的 Mod。`;
        validCandidates.delete(id);
        continue;
      }

      const persisted = item.manifest ? this._getPersistedState(id) : { exists: false, enabled: false, config: {} };
      const rec = {
        modId: id,
        namespace: item.manifest ? item.manifest.namespace : id,
        manifest: item.manifest,
        modDir: item.modDir,
        sourcePath: item.sourcePath,
        sourceType: item.sourceType,
        enabled: item.error ? false : persisted.enabled,
        config: item.manifest ? { ...item.manifest.defaultConfig, ...persisted.config } : {},
        status: item.error ? 'error' : (persisted.enabled ? 'pending' : 'disabled'),
        error: item.error || null,
        router: null,
        routes: [],
        tables: [],
        navItems: [],
        pages: [],
        permissions: [],
        hooks: [],
        mixins: [],
        modEventBus: null,
        scopedDb: null
      };
      records.set(id, rec);

      if (rec.status === 'pending') {
        this._ensurePersistedState(id, item.manifest.defaultConfig);
        if (!satisfiesVersionRange(NOLDOJ_VERSION, item.manifest.noldojVersion)) {
          rec.status = 'error';
          rec.error = `需要 NoldOJ ${item.manifest.noldojVersion}，当前版本为 ${NOLDOJ_VERSION}。`;
          continue;
        }
        validCandidates.set(id, rec);
      }
    }

    // 迭代校验强制依赖（级联剔除缺依赖或版本不满足的 Mod）
    let changed = true;
    while (changed) {
      changed = false;
      for (const [id, rec] of validCandidates.entries()) {
        for (const dep of rec.manifest.dependencies || []) {
          if (dep.modId === 'noldoj') {
            if (!satisfiesVersionRange(NOLDOJ_VERSION, dep.versionRange)) {
              rec.status = 'error';
              rec.error = `依赖 noldoj ${dep.versionRange} 不满足（当前 ${NOLDOJ_VERSION}）。`;
              validCandidates.delete(id);
              changed = true;
              break;
            }
            continue;
          }
          const target = validCandidates.get(dep.modId);
          if (!target) {
            if (dep.mandatory) {
              rec.status = 'error';
              rec.error = `缺少必需前置 Mod "${dep.modId}" (${dep.versionRange}) 或该前置未启用。`;
              validCandidates.delete(id);
              changed = true;
              break;
            }
            continue;
          }
          if (!satisfiesVersionRange(target.manifest.version, dep.versionRange)) {
            if (dep.mandatory) {
              rec.status = 'error';
              rec.error = `前置 Mod "${dep.modId}" 版本 ${target.manifest.version} 不满足要求 ${dep.versionRange}。`;
              validCandidates.delete(id);
              changed = true;
              break;
            }
          }
        }
      }
    }

    // Kahn 拓扑排序（处理 AFTER / BEFORE 加载顺序与循环依赖检测）
    const inDeg = new Map();
    const adj = new Map();
    for (const id of validCandidates.keys()) {
      inDeg.set(id, 0);
      adj.set(id, new Set());
    }

    const addEdge = (from, to) => {
      if (from === to || !adj.has(from) || !adj.has(to)) return;
      if (!adj.get(from).has(to)) {
        adj.get(from).add(to);
        inDeg.set(to, inDeg.get(to) + 1);
      }
    };

    for (const [id, rec] of validCandidates.entries()) {
      for (const dep of rec.manifest.dependencies || []) {
        if (!validCandidates.has(dep.modId)) continue;
        if (dep.ordering === 'BEFORE') addEdge(id, dep.modId);
        else if (dep.ordering !== 'NONE') addEdge(dep.modId, id); // 默认 AFTER：dep 先于 id
      }
    }

    const queue = Array.from(validCandidates.keys()).filter(id => inDeg.get(id) === 0).sort();
    const order = [];
    while (queue.length > 0) {
      const cur = queue.shift();
      order.push(cur);
      for (const nxt of adj.get(cur)) {
        inDeg.set(nxt, inDeg.get(nxt) - 1);
        if (inDeg.get(nxt) === 0) queue.push(nxt);
      }
    }

    if (order.length < validCandidates.size) {
      for (const [id, rec] of validCandidates.entries()) {
        if (!order.includes(id)) {
          rec.status = 'error';
          rec.error = `检测到循环依赖，无法确定 "${id}" 的加载顺序。`;
        }
      }
    }

    return { records, order };
  }

  _buildModContext(rec, deferredRegisters) {
    const modId = rec.modId;
    const modEventBus = new EventBus(`mod:${modId}`);
    const scopedDb = createScopedDb(modId);
    rec.modEventBus = modEventBus;
    rec.scopedDb = scopedDb;

    const scopedOjBus = {
      addListener: (eventName, fn, opts = {}) => ojEventBus.addListener(eventName, fn, { ...opts, modId }),
      removeListener: (eventName, fn) => ojEventBus.removeListener(eventName, fn),
      post: (eventName, payload, opts) => {
        const key = String(eventName).includes(':') ? eventName : `${modId}:${eventName}`;
        return ojEventBus.post(key, payload, opts);
      },
      postSync: (eventName, payload, opts) => {
        const key = String(eventName).includes(':') ? eventName : `${modId}:${eventName}`;
        return ojEventBus.postSync(key, payload, opts);
      }
    };

    const permKey = (action) => {
      const clean = String(action || '').trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9_.-]{0,47}$/.test(clean)) {
        throw new Error(`[mod:${modId}] Invalid permission action: "${action}"`);
      }
      return `mod:${modId}:${clean}`;
    };

    const ctx = {
      modId,
      namespace: modId,
      version: rec.manifest.version,
      manifest: rec.manifest,
      modDir: rec.modDir,
      apiBase: `/api/v1/mods/${modId}`,
      pageBase: `/mods/${modId}`,
      config: rec.config,
      CORE_EVENTS,
      CallbackInfo,
      rl: (resourcePath) => ResourceLocation.fromNamespaceAndPath(modId, resourcePath),
      db: scopedDb,
      modEventBus,
      ojEventBus: scopedOjBus,
      mixins: {
        register: (nameOrDef, maybeDef) => {
          const idStr = typeof nameOrDef === 'string' ? `${modId}:${nameOrDef}` : `${modId}:${(nameOrDef && nameOrDef.id) || 'mixin'}`;
          const def = typeof nameOrDef === 'string' ? maybeDef : nameOrDef;
          return mixinManager.register(modId, idStr, def, { modDir: rec.modDir, ctx });
        },
        list: () => mixinManager.listForMod(modId),
        all: () => mixinManager.listAll()
      },
      createDeferredRegister: (type) => {
        const dr = new DeferredRegister(type, modId);
        deferredRegisters.push(dr);
        return dr;
      },
      auth: {
        requireAuth,
        optionalAuth,
        requirePermission,
        requireAnyPermission,
        requireModPermission: (action) => requirePermission(permKey(action)),
        hasPermission
      },
      permissions: {
        key: permKey,
        register: (action, def = {}) => {
          const fullKey = permKey(action);
          registerPermission({
            key: fullKey,
            group: `模组: ${rec.manifest.name} (${modId})`,
            name: def.name || fullKey,
            description: def.description || '',
            defaultPresets: Array.isArray(def.defaultPresets) ? def.defaultPresets : ['su'],
            modId
          });
          if (!rec.permissions.includes(fullKey)) rec.permissions.push(fullKey);
          return fullKey;
        }
      },
      services: {
        getUser: (userId) => db.prepare('SELECT id, username, nickname, role, rating, created_at FROM users WHERE id = ?').get(userId) || null,
        getProblem: (problemId) => db.prepare('SELECT id, title, difficulty, time_limit, memory_limit, is_public, is_hidden FROM problems WHERE id = ?').get(problemId) || null,
        notifyUser: (userId, payload) => {
          const { notifyUser } = require('../services/notifications');
          return notifyUser(userId, payload);
        },
        getModApi: (otherModId) => this.exposedApis.get(otherModId) || null
      },
      exposeApi: (apiObj) => {
        this.exposedApis.set(modId, apiObj);
      },
      logger: {
        info: (msg) => logInfo(`MOD:${modId}`, String(msg)),
        warn: (msg) => logWarn(`MOD:${modId}`, String(msg)),
        error: (msg) => logError(`MOD:${modId}`, String(msg))
      }
    };
    return ctx;
  }

  _registerItemsForMod(rec, ctx, deferredRegisters) {
    const router = express.Router();
    const modId = rec.modId;

    const registerTableDef = (def) => {
      if (!def || !def.name) return;
      const fullName = ctx.db.createTable(def.name, def.columns || def.sql, def.indexes || []);
      if (!rec.tables.includes(fullName)) rec.tables.push(fullName);
    };

    const registerPermDef = (def) => {
      if (!def) return;
      const action = def.action || def.name;
      if (action) ctx.permissions.register(action, def);
    };

    const registerPageDef = (idStr, def) => {
      const rel = String(def.path || def.file || 'index.html').replace(/^\/+/, '');
      if (rel.includes('..')) throw new Error(`Invalid page path: ${rel}`);
      const pageEntry = {
        id: idStr,
        path: rel,
        url: `/mods/${modId}/${rel}`,
        title: String(def.title || rec.manifest.name)
      };
      if (!rec.pages.some(p => p.url === pageEntry.url)) rec.pages.push(pageEntry);
    };

    const registerNavDef = (idStr, def) => {
      const page = String(def.page || 'index.html').replace(/^\/+/, '');
      if (page.includes('..')) throw new Error(`Invalid nav page: ${page}`);
      const rawPerm = def.permission ? String(def.permission).trim() : null;
      const resolvedPerm = rawPerm
        ? (rawPerm.includes(':') || rawPerm.includes('.') ? rawPerm : ctx.permissions.key(rawPerm))
        : null;
      const navEntry = {
        id: idStr,
        modId,
        namespace: modId,
        label: String(def.label || rec.manifest.name).slice(0, 32),
        href: `/mods/${modId}/${page}`,
        order: Number.isFinite(Number(def.order)) ? Number(def.order) : 100,
        requiresAuth: !!def.requiresAuth,
        permission: resolvedPerm
      };
      if (!rec.navItems.some(n => n.id === navEntry.id)) rec.navItems.push(navEntry);
    };

    const registerRouteDef = (idStr, def) => {
      const method = String(def.method || 'GET').toLowerCase();
      if (!ALLOWED_HTTP_METHODS.has(method)) {
        throw new Error(`Unsupported route method "${def.method}" in mod "${modId}"`);
      }
      let routePath = String(def.path || '/').trim();
      if (!routePath.startsWith('/')) routePath = '/' + routePath;
      if (typeof def.handler !== 'function') {
        throw new Error(`Route "${method.toUpperCase()} ${routePath}" in mod "${modId}" requires a handler function.`);
      }

      const middlewares = [];
      const authMode = String(def.auth || (def.permission ? 'required' : 'none')).toLowerCase();
      if (authMode === 'required') middlewares.push(requireAuth);
      else if (authMode === 'optional') middlewares.push(optionalAuth);

      if (def.permission) {
        const pKey = (def.permission.includes(':') || def.permission.includes('.'))
          ? def.permission
          : ctx.permissions.key(def.permission);
        middlewares.push(requirePermission(pKey));
      }
      if (Array.isArray(def.middlewares)) {
        for (const mw of def.middlewares) {
          if (typeof mw === 'function') middlewares.push(mw);
        }
      }

      router[method](routePath, ...middlewares, async (req, res, next) => {
        try {
          await def.handler(req, res, ctx);
        } catch (err) {
          next(err);
        }
      });

      rec.routes.push({
        id: idStr,
        method: method.toUpperCase(),
        path: routePath,
        fullPath: `/api/v1/mods/${modId}${routePath === '/' ? '' : routePath}`,
        auth: authMode,
        permission: def.permission || null
      });
    };

    const registerHookDef = (idStr, def) => {
      if (!def || !def.event || typeof def.handler !== 'function') return;
      ctx.ojEventBus.addListener(def.event, def.handler, {
        priority: def.priority || 'NORMAL',
        receiveCanceled: !!def.receiveCanceled
      });
    };

    const loadMixinConfigFile = (cfgRel) => {
      const cfgPath = safeSubPath(rec.modDir, cfgRel);
      const rawCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const list = Array.isArray(rawCfg) ? rawCfg : (Array.isArray(rawCfg && rawCfg.mixins) ? rawCfg.mixins : []);
      const defaultRequired = !!(rawCfg && rawCfg.required);
      const defaultPriority = rawCfg && Number.isFinite(Number(rawCfg.priority)) ? Number(rawCfg.priority) : 1000;
      list.forEach((item, idx) => {
        if (!item || typeof item !== 'object') return;
        const mId = `${modId}:${item.id || `${path.basename(cfgRel, '.json')}_${idx}`}`;
        mixinManager.register(modId, mId, {
          required: defaultRequired,
          priority: defaultPriority,
          ...item
        }, { modDir: rec.modDir, ctx });
      });
    };

    const registerMixinDef = (idStr, def) => {
      if (!def) return;
      if (typeof def === 'string') {
        loadMixinConfigFile(def);
        return;
      }
      mixinManager.register(modId, idStr, def, { modDir: rec.modDir, ctx });
    };

    // 1. 处理 manifest 声明式元素（表、权限、页面、导航项、Mixin 配置）
    for (const t of rec.manifest.tables || []) registerTableDef(t);
    for (const p of rec.manifest.permissions || []) registerPermDef(p);
    for (const pg of rec.manifest.pages || []) registerPageDef(`${modId}:${pg.id || pg.path}`, pg);
    for (const nv of rec.manifest.navItems || []) registerNavDef(`${modId}:${nv.id || nv.label}`, nv);
    for (const cfgRel of rec.manifest.mixinConfigs || []) loadMixinConfigFile(cfgRel);
    (rec.manifest.mixins || []).forEach((mx, idx) => {
      if (typeof mx === 'string') loadMixinConfigFile(mx);
      else registerMixinDef(`${modId}:${(mx && mx.id) || `manifest_mixin_${idx}`}`, mx);
    });

    // 2. 派发 NeoForge 风格 RegisterEvent（命令式注册入口）
    rec.modEventBus.postSync('noldoj:register', {
      modId,
      registerRoute: (name, def) => registerRouteDef(`${modId}:${name}`, def),
      registerTable: (def) => registerTableDef(def),
      registerNavItem: (name, def) => registerNavDef(`${modId}:${name}`, def),
      registerPage: (name, def) => registerPageDef(`${modId}:${name}`, def),
      registerPermission: (action, def) => ctx.permissions.register(action, def),
      registerHook: (name, def) => registerHookDef(`${modId}:${name}`, def),
      registerMixin: (name, def) => registerMixinDef(`${modId}:${name}`, def)
    });

    // 3. 冻结并收集全部 DeferredRegister
    for (const dr of deferredRegisters) {
      const items = dr.freezeAndCollect();
      for (const { id, value } of items) {
        const idStr = id.toString();
        if (dr.registryType === 'tables') registerTableDef({ name: id.path, ...value });
        else if (dr.registryType === 'permissions') ctx.permissions.register(id.path, value);
        else if (dr.registryType === 'pages') registerPageDef(idStr, value);
        else if (dr.registryType === 'nav_items') registerNavDef(idStr, value);
        else if (dr.registryType === 'routes') registerRouteDef(idStr, value);
        else if (dr.registryType === 'hooks') registerHookDef(idStr, value);
        else if (dr.registryType === 'mixins') registerMixinDef(idStr, value);
      }
    }

    // 记录实际存在的表、事件钩子与 Mixin 快照
    rec.tables = ctx.db.listTables();
    rec.hooks = ojEventBus.listForMod(modId);
    rec.mixins = mixinManager.listForMod(modId);
    rec.router = router;
  }

  async unloadAll() {
    for (const modId of [...this.loadOrder].reverse()) {
      const rec = this.mods.get(modId);
      if (rec && rec.modEventBus) {
        try {
          await rec.modEventBus.post('noldoj:unload', { modId });
        } catch (err) {
          logWarn(`MOD:${modId}`, `Unload hook error: ${err && err.message}`);
        }
      }
      ojEventBus.removeAllForMod(modId);
      mixinManager.removeAllForMod(modId);
      unregisterModPermissions(modId);
      if (rec && rec.modDir) clearRequireCacheUnder(rec.modDir);
    }
    mixinManager.unloadAll();
    this.mods.clear();
    this.loadOrder = [];
    this.exposedApis.clear();
  }

  async loadAll(modsDir = getModsDir()) {
    await this.unloadAll();
    const discovered = this.discover(modsDir);
    const { records, order } = this.resolveDependencies(discovered);
    this.mods = records;

    const contexts = new Map();
    const registerLists = new Map();

    // ── 阶段 3: CONSTRUCT ──
    const constructedOrder = [];
    for (const modId of order) {
      const rec = records.get(modId);
      const deferredRegisters = [];
      try {
        const ctx = this._buildModContext(rec, deferredRegisters);
        contexts.set(modId, ctx);
        registerLists.set(modId, deferredRegisters);

        if (rec.manifest.entry) {
          const entryPath = safeSubPath(rec.modDir, rec.manifest.entry);
          if (fs.existsSync(entryPath)) {
            clearRequireCacheUnder(rec.modDir);
            const modExport = require(entryPath);
            if (typeof modExport === 'function') {
              await modExport(ctx);
            } else if (modExport && typeof modExport.init === 'function') {
              await modExport.init(ctx);
            } else if (modExport && typeof modExport.setup === 'function') {
              await modExport.setup(ctx);
            }
          }
        }
        constructedOrder.push(modId);
      } catch (err) {
        rec.status = 'error';
        rec.error = `构造阶段失败: ${err && err.message ? err.message : err}`;
        ojEventBus.removeAllForMod(modId);
        mixinManager.removeAllForMod(modId);
        unregisterModPermissions(modId);
        logError(`MOD:${modId}`, rec.error);
      }
    }

    // ── 阶段 4: REGISTER ──
    const registeredOrder = [];
    for (const modId of constructedOrder) {
      const rec = records.get(modId);
      try {
        this._registerItemsForMod(rec, contexts.get(modId), registerLists.get(modId));
        registeredOrder.push(modId);
      } catch (err) {
        rec.status = 'error';
        rec.error = `注册阶段失败: ${err && err.message ? err.message : err}`;
        ojEventBus.removeAllForMod(modId);
        mixinManager.removeAllForMod(modId);
        unregisterModPermissions(modId);
        rec.router = null;
        logError(`MOD:${modId}`, rec.error);
      }
    }

    // ── 阶段 5: COMMON_SETUP ──
    const readyOrder = [];
    for (const modId of registeredOrder) {
      const rec = records.get(modId);
      try {
        await rec.modEventBus.post('noldoj:common_setup', { modId, ctx: contexts.get(modId) });
        rec.hooks = ojEventBus.listForMod(modId);
        rec.mixins = mixinManager.listForMod(modId);
        rec.status = 'loaded';
        readyOrder.push(modId);
        logInfo('MODS', `Loaded mod "${rec.manifest.name}" (${modId}@${rec.manifest.version}) [routes=${rec.routes.length}, tables=${rec.tables.length}, nav=${rec.navItems.length}, hooks=${rec.hooks.length}, mixins=${rec.mixins.length}]`);
      } catch (err) {
        rec.status = 'error';
        rec.error = `初始化阶段失败: ${err && err.message ? err.message : err}`;
        ojEventBus.removeAllForMod(modId);
        mixinManager.removeAllForMod(modId);
        unregisterModPermissions(modId);
        rec.router = null;
        logError(`MOD:${modId}`, rec.error);
      }
    }

    this.loadOrder = readyOrder;
    this.initialized = true;
    return this.listSummary();
  }

  getLoadedMod(modId) {
    const rec = this.mods.get(modId);
    return (rec && rec.status === 'loaded') ? rec : null;
  }

  getMod(modId) {
    return this.mods.get(modId) || null;
  }

  listSummary() {
    return Array.from(this.mods.values()).map(rec => ({
      modId: rec.modId,
      namespace: rec.namespace,
      name: rec.manifest ? rec.manifest.name : rec.modId,
      version: rec.manifest ? rec.manifest.version : '0.0.0',
      description: rec.manifest ? rec.manifest.description : '',
      authors: rec.manifest ? rec.manifest.authors : [],
      license: rec.manifest ? rec.manifest.license : '',
      noldojVersion: rec.manifest ? rec.manifest.noldojVersion : '',
      dependencies: rec.manifest ? rec.manifest.dependencies : [],
      sourceType: rec.sourceType,
      enabled: rec.enabled,
      status: rec.status,
      error: rec.error,
      apiBase: `/api/v1/mods/${rec.modId}`,
      pageBase: `/mods/${rec.modId}`,
      tablePrefix: `mod_${rec.modId}_`,
      routes: rec.routes,
      tables: rec.tables,
      navItems: rec.navItems,
      pages: rec.pages,
      permissions: rec.permissions,
      hooks: rec.hooks,
      mixins: rec.mixins || [],
      config: rec.config
    }));
  }

  getPublicUiForUser(user) {
    const navItems = [];
    const mods = [];
    for (const modId of this.loadOrder) {
      const rec = this.mods.get(modId);
      if (!rec || rec.status !== 'loaded') continue;
      mods.push({
        modId: rec.modId,
        namespace: rec.namespace,
        name: rec.manifest.name,
        version: rec.manifest.version,
        pageBase: `/mods/${rec.modId}`,
        apiBase: `/api/v1/mods/${rec.modId}`
      });
      for (const item of rec.navItems) {
        if (item.requiresAuth && !user) continue;
        if (item.permission && (!user || !hasPermission(user, item.permission))) continue;
        navItems.push(item);
      }
    }
    navItems.sort((a, b) => (a.order - b.order) || a.label.localeCompare(b.label));
    return { mods, navItems };
  }

  async setModEnabled(modId, enabled, modsDir = getModsDir()) {
    const check = validateModId(modId);
    if (!check.ok) throw new Error(check.error);
    if (!this.mods.has(modId)) throw new Error(`Mod "${modId}" not found.`);
    db.prepare(`
      INSERT INTO mods_state (mod_id, enabled, updated_at)
      VALUES (?, ?, datetime('now'))
      ON CONFLICT(mod_id) DO UPDATE SET enabled = excluded.enabled, updated_at = datetime('now')
    `).run(modId, enabled ? 1 : 0);
    await this.loadAll(modsDir);
    return this.listSummary().find(m => m.modId === modId);
  }

  async updateModConfig(modId, configObj, modsDir = getModsDir()) {
    const check = validateModId(modId);
    if (!check.ok) throw new Error(check.error);
    if (!this.mods.has(modId)) throw new Error(`Mod "${modId}" not found.`);
    if (!configObj || typeof configObj !== 'object' || Array.isArray(configObj)) {
      throw new Error('config 必须是 JSON 对象。');
    }
    db.prepare(`
      INSERT INTO mods_state (mod_id, enabled, config_json, updated_at)
      VALUES (?, 1, ?, datetime('now'))
      ON CONFLICT(mod_id) DO UPDATE SET config_json = excluded.config_json, updated_at = datetime('now')
    `).run(modId, JSON.stringify(configObj));
    await this.loadAll(modsDir);
    return this.listSummary().find(m => m.modId === modId);
  }

  async installArchive(buffer, modsDir = getModsDir(), options = {}) {
    const tmpDir = path.join(modsDir, '.staging_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8));
    try {
      extractZipSafe(buffer, tmpDir);
      const manifest = loadModManifest(tmpDir);
      if (!manifest) throw new Error('Mod 包缺少 noldoj.mod.json 或 META-INF/noldoj.mods.toml。');
      if (options && options.expectedModId && manifest.modId !== options.expectedModId) {
        throw new Error(`商店声明的 modId ("${options.expectedModId}") 与压缩包实际清单 ("${manifest.modId}") 不一致，已中止安装。`);
      }
      const finalDir = path.join(modsDir, manifest.modId);
      // 先卸载旧版本并替换目录
      await this.unloadAll();
      fs.rmSync(finalDir, { recursive: true, force: true });
      fs.renameSync(tmpDir, finalDir);
      db.prepare(`
        INSERT INTO mods_state (mod_id, enabled, config_json, updated_at)
        VALUES (?, 1, ?, datetime('now'))
        ON CONFLICT(mod_id) DO UPDATE SET enabled = 1, updated_at = datetime('now')
      `).run(manifest.modId, JSON.stringify(manifest.defaultConfig || {}));
      await this.loadAll(modsDir);
      return this.listSummary().find(m => m.modId === manifest.modId);
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  async uninstallMod(modId, { dropTables = false, modsDir = getModsDir() } = {}) {
    const check = validateModId(modId);
    if (!check.ok) throw new Error(check.error);
    const rec = this.mods.get(modId);
    if (!rec) throw new Error(`Mod "${modId}" not found.`);
    const sourcePath = rec.sourcePath;
    const modDir = rec.modDir;

    await this.unloadAll();
    if (dropTables) {
      createScopedDb(modId).dropAllOwnedTables();
    }
    db.prepare('DELETE FROM mods_state WHERE mod_id = ?').run(modId);
    if (sourcePath && fs.existsSync(sourcePath)) {
      fs.rmSync(sourcePath, { recursive: true, force: true });
    }
    if (modDir && modDir !== sourcePath && fs.existsSync(modDir)) {
      fs.rmSync(modDir, { recursive: true, force: true });
    }
    await this.loadAll(modsDir);
    return { uninstalled: modId, droppedTables: !!dropTables };
  }
}

const modLoader = new ModLoader();

module.exports = {
  ModLoader,
  modLoader,
  getModsDir,
  extractZipSafe,
  NOLDOJ_VERSION
};
