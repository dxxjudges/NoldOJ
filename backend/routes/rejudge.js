const express = require('express');
const rejudgeService = require('../services/rejudge');
const { requireAuth, requirePermission } = require('../middleware/auth');
const { parsePageLimit } = require('../utils/pagination');
const { logInfo } = require('../utils/logger');
const { sanitizeLog } = require('../utils/securityHelpers');
const { sendNotFound } = require('../utils/apiErrors');

const router = express.Router();

router.use(requireAuth, requirePermission('submission.rejudge'));

function audit(req, action, detail) {
  logInfo('AUDIT', `${action}: operator=${sanitizeLog(req.user.username)}(id=${req.user.id}) ${sanitizeLog(detail || '')}`);
}

// 预览：只统计影响范围，供前端二次确认
router.post('/preview', (req, res) => {
  const result = rejudgeService.previewBatch(req.body || {});
  if (!result.ok) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: result.message });
  }
  res.json(result);
});

// 创建批次：真正开始重判（一期不联动 Rating）
router.post('/batches', (req, res) => {
  const result = rejudgeService.createBatch(req.body || {}, req.user.id);
  if (!result.ok) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: result.message });
  }
  audit(req, '创建批量重判', `batch=${result.batch_id} scope=${req.body.scope} total=${result.total}`);
  res.status(201).json(result);
});

router.get('/batches', (req, res) => {
  const { page, limit } = parsePageLimit(req.query);
  res.json(rejudgeService.listBatches(page, limit));
});

router.get('/batches/:id', (req, res) => {
  const batch = rejudgeService.getBatch(req.params.id);
  if (!batch) return sendNotFound(res, 'Batch not found.');
  const { page, limit } = parsePageLimit(req.query);
  const detail = rejudgeService.getItems(batch.id, page, Math.min(limit, 200));
  res.json({ batch, ...detail });
});

// 榜单变化量：创建时快照 vs 当前重算（人工确认，不写回分数）
router.get('/batches/:id/diff', (req, res) => {
  const result = rejudgeService.diffBatch(req.params.id);
  if (!result.ok) return sendNotFound(res, result.message);
  res.json(result);
});

// Rating 变化量：重判造成的评分变化（旧 → 新），只读、不写库
router.get('/batches/:id/rating-diff', (req, res) => {
  const result = rejudgeService.getRatingPlan(req.params.id);
  if (!result.ok) return sendNotFound(res, result.message);
  res.json(result);
});

// 应用 Rating 回填：一次性写入本批次推演出的新 Rating（幂等，已应用则 409）
router.post('/batches/:id/apply-rating', (req, res) => {
  const result = rejudgeService.applyRatingPlan(req.params.id, req.user.username);
  if (!result.ok) {
    if (result.applied) {
      return res.status(409).json({ code: 2, reason: 'ERR_ALREADY_APPLIED', message: result.message });
    }
    if (result.message === '批次不存在。') return sendNotFound(res, result.message);
    return res.status(409).json({ code: 2, reason: 'ERR_INVALID_STATE', message: result.message });
  }
  audit(req, '应用重判 Rating 回填', `batch=${req.params.id} users=${result.applied_count}`);
  res.json(result);
});

router.post('/batches/:id/cancel', (req, res) => {
  const result = rejudgeService.cancelBatch(req.params.id);
  if (!result.ok) {
    if (result.message === '批次不存在。') return sendNotFound(res, result.message);
    return res.status(409).json({ code: 2, reason: 'ERR_INVALID_STATE', message: result.message });
  }
  audit(req, '取消批量重判', `batch=${req.params.id}`);
  res.json(result);
});

module.exports = router;
