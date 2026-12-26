// routes/quotas.js —— 第 5 期第 29 项：配额分级管理
// 按角色配置提交频率上限（0 = 不限），限流在 submissions 提交接口上生效。
const express = require('express');
const quota = require('../services/quota');
const permRepo = require('../repositories/permissions');
const { requireAuth, requirePermission } = require('../middleware/auth');
const { sendNotFound } = require('../utils/apiErrors');

const router = express.Router();
const requireManage = [requireAuth, requirePermission('user.manage_limits')];

// 列出全部配额配置 + 可配置的角色清单
router.get('/', ...requireManage, (req, res) => {
  res.json({
    tiers: quota.listTiers(),
    roles: permRepo.listRoles().map(r => ({ slug: r.slug, name: r.name, priority: r.priority }))
  });
});

// 新建/更新某角色的配额
router.put('/:roleSlug', ...requireManage, (req, res) => {
  const roleSlug = String(req.params.roleSlug || '').trim();
  if (!roleSlug) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'roleSlug 不能为空。' });
  }
  const role = permRepo.getRoleBySlug(roleSlug);
  if (!role) {
    return sendNotFound(res, 'Role not found.');
  }
  const submitMax = parseInt(req.body.submit_max, 10);
  const windowSeconds = parseInt(req.body.submit_window_seconds, 10) || 60;
  if (!Number.isInteger(submitMax) || submitMax < 0 || submitMax > 100000) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'submit_max 须为 0-100000 的整数（0 表示不限）。' });
  }
  if (windowSeconds < 10 || windowSeconds > 86400) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'submit_window_seconds 须为 10-86400 的整数。' });
  }
  const note = String(req.body.note || '').slice(0, 200);
  quota.upsertTier(roleSlug, submitMax, windowSeconds, note);
  res.json({ role_slug: roleSlug, submit_max: submitMax, submit_window_seconds: windowSeconds, note });
});

// 删除配额配置（恢复为不限）
router.delete('/:roleSlug', ...requireManage, (req, res) => {
  const changed = quota.deleteTier(String(req.params.roleSlug || ''));
  if (changed === 0) {
    return sendNotFound(res, 'Quota tier not found.');
  }
  res.json({ deleted: true });
});

module.exports = router;
