// routes/aiSettings.js —— 按题目 / 比赛 / 试卷管理每项 AI 功能的独立设置
'use strict';

const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { hasPermission } = require('../utils/permissions');
const { sendNotFound, sendForbidden } = require('../utils/apiErrors');
const { logInfo } = require('../utils/logger');
const { sanitizeLog } = require('../utils/securityHelpers');
const {
  isValidEntityType,
  entityExists,
  getEntityAiSettingsView,
  saveEntityAiSettings
} = require('../services/aiSettings');

const router = express.Router();

const REQUIRED_PERMISSION = {
  problem: 'problem.edit',
  contest: 'contest.manage',
  exam: 'exam.manage'
};

function authorizeEntity(req, res, next) {
  const entityType = String(req.params.entityType || '').trim();
  const entityId = Number(req.params.entityId);
  if (!isValidEntityType(entityType)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Invalid entity type (must be problem, contest, or exam).' });
  }
  if (!Number.isInteger(entityId) || entityId <= 0) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Invalid entity id.' });
  }
  const perm = REQUIRED_PERMISSION[entityType];
  if (!hasPermission(req.user, perm)) {
    return sendForbidden(res, `需要权限 ${perm} 才能管理该实体的 AI 设置。`);
  }
  if (!entityExists(entityType, entityId)) {
    return sendNotFound(res, `${entityType} #${entityId} not found.`);
  }
  req.aiEntityType = entityType;
  req.aiEntityId = entityId;
  next();
}

router.get('/:entityType/:entityId', requireAuth, authorizeEntity, (req, res) => {
  return res.json(getEntityAiSettingsView(req.aiEntityType, req.aiEntityId));
});

router.put('/:entityType/:entityId', requireAuth, authorizeEntity, (req, res) => {
  try {
    const settings = (req.body && req.body.settings) || {};
    const view = saveEntityAiSettings(req.aiEntityType, req.aiEntityId, settings, req.user.id);
    logInfo('AUDIT', `更新 AI 独立设置: operator=${sanitizeLog(req.user.username)}(id=${req.user.id}) -> ${req.aiEntityType}#${req.aiEntityId} keys=${Object.keys(settings).join(',')}`);
    return res.json(view);
  } catch (err) {
    const status = err && err.status ? err.status : 500;
    return res.status(status).json({
      code: status === 400 ? 1 : 2,
      reason: status === 400 ? 'ERR_INVALID_ARGUMENT' : 'ERR_INTERNAL',
      message: (err && err.message) || '保存 AI 设置失败。'
    });
  }
});

module.exports = router;
