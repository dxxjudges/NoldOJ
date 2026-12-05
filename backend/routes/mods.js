// routes/mods.js —— Mod 管理接口、公开导航/UI 元数据接口、动态命名空间 API 分发器、以及前端页面/资源服务
'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const { requireAuth, optionalAuth, requirePermission } = require('../middleware/auth');
const { modLoader } = require('../mods/modLoader');
const { validateModId } = require('../mods/resourceLocation');
const { CORE_EVENTS } = require('../mods/eventBus');
const { sendNotFound } = require('../utils/apiErrors');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 16 * 1024 * 1024 }
});

const router = express.Router();

// 1. 公开 UI 元数据：供前端 renderNav() 动态挂载已启用 Mod 的导航栏项
router.get('/public/ui', optionalAuth, (req, res) => {
  res.json(modLoader.getPublicUiForUser(req.user));
});

// 2. 可用核心事件目录（供 Studio / 开发者查阅）
router.get('/events', requireAuth, requirePermission('mod.manage'), (req, res) => {
  res.json({ events: Object.values(CORE_EVENTS) });
});

// 3. 列出所有已发现 Mod（含状态、命名空间、表、接口、页面、导航项、钩子）
router.get('/', requireAuth, requirePermission('mod.manage'), (req, res) => {
  res.json({ mods: modLoader.listSummary() });
});

// 4. 上传安装 .nmod / .zip 模组包并热重载
router.post('/upload', requireAuth, requirePermission('mod.manage'), upload.single('file'), async (req, res) => {
  if (!req.file || !req.file.buffer) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '请上传 .nmod 或 .zip 模组包。' });
  }
  const orig = String(req.file.originalname || '').toLowerCase();
  if (!orig.endsWith('.nmod') && !orig.endsWith('.zip')) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '仅支持 .nmod 或 .zip 格式的模组压缩包。' });
  }
  try {
    const installed = await modLoader.installArchive(req.file.buffer);
    res.status(201).json({ message: 'Mod 安装成功并已加载。', mod: installed });
  } catch (err) {
    res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: err.message || 'Mod 安装失败。' });
  }
});

// 5. 热重载 mods/ 目录
router.post('/reload', requireAuth, requirePermission('mod.manage'), async (req, res) => {
  const mods = await modLoader.loadAll();
  res.json({ message: 'Mod 已重新加载。', mods });
});

// 6. 启停指定 Mod
router.put('/:modId/toggle', requireAuth, requirePermission('mod.manage'), async (req, res) => {
  const { enabled } = req.body || {};
  if (typeof enabled !== 'boolean') {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'enabled 必须为布尔值。' });
  }
  try {
    const mod = await modLoader.setModEnabled(req.params.modId, enabled);
    res.json({ message: enabled ? 'Mod 已启用。' : 'Mod 已禁用。', mod });
  } catch (err) {
    if (String(err.message || '').includes('not found')) return sendNotFound(res, err.message);
    res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: err.message });
  }
});

// 7. 更新指定 Mod 的独立配置 JSON
router.put('/:modId/config', requireAuth, requirePermission('mod.manage'), async (req, res) => {
  try {
    const mod = await modLoader.updateModConfig(req.params.modId, req.body?.config);
    res.json({ message: 'Mod 配置已保存并生效。', mod });
  } catch (err) {
    if (String(err.message || '').includes('not found')) return sendNotFound(res, err.message);
    res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: err.message });
  }
});

// 8. 卸载指定 Mod（可选 drop_tables=1 清理 mod_<modId>_* 表）
router.delete('/:modId', requireAuth, requirePermission('mod.manage'), async (req, res) => {
  try {
    const dropTables = req.query.drop_tables === '1' || req.query.drop_tables === 'true';
    const result = await modLoader.uninstallMod(req.params.modId, { dropTables });
    res.json({ message: 'Mod 已卸载。', ...result });
  } catch (err) {
    if (String(err.message || '').includes('not found')) return sendNotFound(res, err.message);
    res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: err.message });
  }
});

// 9. 查询单个 Mod 详情
router.get('/:modId/meta', requireAuth, requirePermission('mod.manage'), (req, res) => {
  const found = modLoader.listSummary().find(m => m.modId === req.params.modId);
  if (!found) return sendNotFound(res, 'Mod not found.');
  res.json({ mod: found });
});

// 10. 动态命名空间 API 分发器：/api/v1/mods/:modId/*
router.use('/:modId', (req, res, next) => {
  const check = validateModId(req.params.modId);
  if (!check.ok) return next();
  const rec = modLoader.getLoadedMod(check.modId);
  if (!rec || !rec.router) {
    return sendNotFound(res, `Mod "${check.modId}" is not loaded.`);
  }
  return rec.router(req, res, next);
});

// 11. Mod 前端页面与静态资源中间件：挂载在 /mods/:modId/*
// 自动对 HTML 页面注入 CSP nonce 与 window.NOLDOJ_MOD 命名空间元信息
function createModFrontendMiddleware(injectNonce) {
  const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif'
  };

  return (req, res, _next) => {
    const parts = req.path.replace(/^\/+/, '').split('/');
    const modId = parts[0];
    const check = validateModId(modId);
    if (!check.ok) return sendNotFound(res, 'Invalid mod namespace.');

    const rec = modLoader.getLoadedMod(check.modId);
    if (!rec) return sendNotFound(res, `Mod "${check.modId}" is not loaded.`);

    const rel = parts.slice(1).join('/') || 'index.html';
    if (rel.includes('..') || rel.includes('\\') || rel.split('/').some(seg => seg.startsWith('.'))) {
      return sendNotFound(res, 'Invalid mod asset path.');
    }

    const frontendRoot = path.resolve(rec.modDir, rec.manifest.frontendDir || 'frontend');
    const filePath = path.resolve(frontendRoot, rel);
    if (filePath !== frontendRoot && !filePath.startsWith(frontendRoot + path.sep)) {
      return sendNotFound(res, 'Invalid mod asset path.');
    }
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return sendNotFound(res, 'Mod page or asset not found.');
    }

    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.html') {
      const nonce = res.locals.cspNonce || '';
      const rawHtml = fs.readFileSync(filePath, 'utf8');
      const bootstrap = `<script nonce="${nonce}">window.NOLDOJ_MOD=${JSON.stringify({
        modId: rec.modId,
        namespace: rec.namespace,
        name: rec.manifest.name,
        version: rec.manifest.version,
        apiBase: `/api/v1/mods/${rec.modId}`,
        pageBase: `/mods/${rec.modId}`
      })};</script>`;
      let html = typeof injectNonce === 'function' ? injectNonce(rawHtml, nonce) : rawHtml;
      if (/<\/head>/i.test(html)) html = html.replace(/<\/head>/i, `${bootstrap}\n</head>`);
      else html = bootstrap + '\n' + html;
      return res.type('html').send(html);
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (MIME_TYPES[ext]) res.setHeader('Content-Type', MIME_TYPES[ext]);
    return res.sendFile(filePath);
  };
}

module.exports = {
  router,
  createModFrontendMiddleware
};
