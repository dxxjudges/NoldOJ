const express = require('express');
const backupService = require('../services/backup');
const { requireAuth, requirePermission } = require('../middleware/auth');
const { logInfo } = require('../utils/logger');
const { sanitizeLog } = require('../utils/securityHelpers');

const router = express.Router();

router.use(requireAuth, requirePermission('system.settings'));

function audit(req, action, detail) {
  logInfo('AUDIT', `${action}: operator=${sanitizeLog(req.user.username)}(id=${req.user.id}) ${sanitizeLog(detail || '')}`);
}

router.get('/', (req, res) => {
  res.json({ settings: backupService.getSettings(), backups: backupService.listBackups() });
});

router.put('/settings', (req, res) => {
  const { enabled, interval_hours, keep } = req.body || {};
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'enabled 必须为布尔值。' });
  }
  if (interval_hours !== undefined && (!Number.isInteger(interval_hours) || interval_hours < 1 || interval_hours > 720)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '备份间隔须为 1-720 小时。' });
  }
  if (keep !== undefined && (!Number.isInteger(keep) || keep < 1 || keep > 100)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '保留份数须为 1-100。' });
  }
  try {
    const settings = backupService.saveSettings({ enabled, intervalHours: interval_hours, keep });
    audit(req, '修改自动备份设置', `enabled=${settings.enabled} interval=${settings.intervalHours}h keep=${settings.keep}`);
    res.json(settings);
  } catch (err) {
    res.status(500).json({ code: 2, reason: 'ERR_INTERNAL', message: sanitizeLog(String(err.message || err)) });
  }
});

router.post('/run', (req, res) => {
  try {
    const result = backupService.createBackup('manual');
    audit(req, '手动触发备份', `stamp=${result.stamp}`);
    res.status(201).json(result);
  } catch (err) {
    if (err.code === 'ERR_BACKUP_BUSY') {
      return res.status(409).json({ code: 2, reason: 'ERR_CONFLICT', message: err.message });
    }
    res.status(500).json({ code: 2, reason: 'ERR_INTERNAL', message: sanitizeLog(String(err.message || err)) });
  }
});

router.delete('/:stamp', (req, res) => {
  try {
    const removed = backupService.deleteBackup(req.params.stamp);
    audit(req, '删除备份', `stamp=${req.params.stamp} files=${removed.length}`);
    res.json({ removed });
  } catch (err) {
    if (err.code === 'ERR_INVALID_STAMP') {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: err.message });
    }
    res.status(500).json({ code: 2, reason: 'ERR_INTERNAL', message: sanitizeLog(String(err.message || err)) });
  }
});

module.exports = router;
