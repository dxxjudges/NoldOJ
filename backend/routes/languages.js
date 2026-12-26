const express = require('express');
const languagesRepo = require('../repositories/languages');
const languageProbe = require('../services/languageProbe');
const { requireAuth, requirePermission, optionalAuth } = require('../middleware/auth');
const { buildUpdates } = require('../utils/db');
const { hasPermission } = require('../utils/permissions');
const { createRateLimit } = require('../middleware/ratelimit');
const { logInfo } = require('../utils/logger');
const { sanitizeLog } = require('../utils/securityHelpers');

const { sendNotFound } = require('../utils/apiErrors');

const router = express.Router();

// 语言检测要逐个编译运行探针，成本较高：每分钟最多 3 次
const detectRateLimit = createRateLimit({ windowMs: 60000, max: 3 });

function audit(req, action, detail) {
  logInfo('AUDIT', `${action}: operator=${sanitizeLog(req.user.username)}(id=${req.user.id}) ${sanitizeLog(detail || '')}`);
}

router.get('/', optionalAuth, (req, res) => {
  // 公开接口只暴露非敏感字段，不泄露 compile_cmd/run_cmd；
  // 持有 language.manage 的管理员额外拿到命令、auto 标记与探针时间（管理页编辑用）
  if (req.user && hasPermission(req.user, 'language.manage')) {
    return res.json(languagesRepo.listLanguagesAdmin());
  }
  const languages = languagesRepo.listLanguages();
  res.json(languages);
});

// 远端评测机语言矩阵（交集）：在线评测机各上报的语言与版本，取其公共交集。
// 仅语言管理持有者可读；远端评测未启用时返回 online=0 的空汇总。
router.get('/workers', requireAuth, requirePermission('language.manage'), (req, res) => {
  const { getWorkerLanguageSummary } = require('./judgeWorker');
  res.json(getWorkerLanguageSummary());
});

// 语言矩阵自动检测（一期：本机探针）。
// 默认 dry-run，只返回「影响范围」供前端二次确认；body.apply=true 才落库。
router.post('/detect', requireAuth, requirePermission('language.manage'), detectRateLimit, (req, res) => {
  const apply = req.body && req.body.apply === true;
  const { results, plan, applied } = languageProbe.detect({ apply });
  if (applied) {
    const changed = plan.filter(p => p.action !== 'skip');
    audit(req, '重新检测编程语言', `apply=1 changes=${changed.map(p => `${p.name}:${p.action}`).join(',') || 'none'}`);
  }
  res.json({ applied, plan, results });
});

router.post('/', requireAuth, requirePermission('language.manage'), (req, res) => {
  const { name, display_name, compile_cmd, run_cmd, extension } = req.body;
  if (!name || !display_name || !run_cmd || !extension) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'name, display_name, run_cmd, and extension are required.' });
  }
  const existing = languagesRepo.findByName(name);
  if (existing) {
    return res.status(409).json({ code: 2, reason: 'ERR_CONFLICT', message: 'Language already exists.' });
  }
  const result = languagesRepo.insertLanguage(name, display_name, compile_cmd, run_cmd, extension);
  const lang = languagesRepo.findById(result.lastInsertRowid);
  audit(req, '新增编程语言', `name=${name}`);
  res.status(201).json(lang);
});

router.put('/:id', requireAuth, requirePermission('language.manage'), (req, res) => {
  const lang = languagesRepo.findById(req.params.id);
  if (!lang) {
    return sendNotFound(res, 'Language not found.');
  }
  const { name, display_name, compile_cmd, run_cmd, extension, is_enabled } = req.body;
  // 人工改过命令/扩展名即摘除自动维护标记（auto=0），后续重检不再覆盖这些配置
  const manualEdit = [name, display_name, compile_cmd, run_cmd, extension].some(v => v !== undefined);
  const u = buildUpdates([
    { key: 'name', value: name },
    { key: 'display_name', value: display_name },
    { key: 'compile_cmd', value: compile_cmd },
    { key: 'run_cmd', value: run_cmd },
    { key: 'extension', value: extension },
    { key: 'is_enabled', value: is_enabled, transform: v => v ? 1 : 0 },
    { key: 'auto', value: manualEdit ? 0 : undefined }
  ]);

  if (u.count === 0) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'No fields to update.' });
  }
  languagesRepo.updateLanguage(lang.id, u);
  const updated = languagesRepo.findById(lang.id);
  res.json(updated);
});

router.delete('/:id', requireAuth, requirePermission('language.manage'), (req, res) => {
  const lang = languagesRepo.findById(req.params.id);
  if (!lang) {
    return sendNotFound(res, 'Language not found.');
  }
  languagesRepo.deleteLanguage(lang.id);
  audit(req, '删除编程语言', `name=${lang.name}`);
  res.json({ message: 'Language deleted.' });
});

module.exports = router;
