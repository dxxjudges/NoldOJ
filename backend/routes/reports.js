// routes/reports.js —— 第 19 项：内容举报与审核队列
// 普通用户可举报文章/文章评论/讨论/讨论回复；具备内容管理权限者处理举报（通过/驳回），
// 处理结果经通知中心回传举报人。
const express = require('express');
const communityRepo = require('../repositories/community');
const { requireAuth, requireAnyPermission } = require('../middleware/auth');
const { parsePageLimit } = require('../utils/pagination');
const { createRateLimit } = require('../middleware/ratelimit');
const { notifyUser } = require('../services/notifications');
const { sanitizeText } = require('../utils/securityHelpers');
const { sendNotFound } = require('../utils/apiErrors');

const router = express.Router();
const reportRateLimit = createRateLimit({ windowMs: 60000, max: 10 });

const TARGET_TYPES = Object.keys(communityRepo.TARGET_TABLES);
const MAX_REASON = 200;
const MAX_DETAIL = 1000;

// 举报处理权限：管理他人文章 / 管理他人讨论 / 讨论状态管理
const requireModerator = requireAnyPermission('article.manage_all', 'discussion.manage_all', 'discussion.moderate');

// 目标内容跳转链接（评论/回复跳到所属文章、讨论页）
function targetLink(targetType, meta) {
  if (!meta) return '';
  if (targetType === 'article') return `/pages/article.html?id=${meta.id}`;
  if (targetType === 'comment') return `/pages/article.html?id=${meta.article_id}`;
  if (targetType === 'discussion') return `/pages/discussion.html?id=${meta.id}`;
  return `/pages/discussion.html?id=${meta.discussion_id}`;
}

// 提交举报（登录用户）
router.post('/', requireAuth, reportRateLimit, (req, res) => {
  const targetType = String(req.body.target_type || '');
  const targetId = Number(req.body.target_id);
  if (!TARGET_TYPES.includes(targetType)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '举报目标类型不合法。' });
  }
  if (!Number.isInteger(targetId) || targetId <= 0) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '举报目标 ID 不合法。' });
  }
  const reason = sanitizeText(String(req.body.reason || '').trim());
  if (!reason || Array.from(reason).length > MAX_REASON) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: `举报理由长度须为 1-${MAX_REASON} 字。` });
  }
  const detail = sanitizeText(String(req.body.detail || '').trim()).slice(0, MAX_DETAIL);
  const meta = communityRepo.getTargetMeta(targetType, targetId);
  if (!meta) {
    return sendNotFound(res, '举报目标不存在。');
  }
  if (meta.author_id === req.user.id) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '不能举报自己发布的内容。' });
  }
  if (communityRepo.findPendingReport(targetType, targetId, req.user.id)) {
    return res.status(400).json({ code: 1, reason: 'ERR_DUPLICATE', message: '你已举报过该内容，请等待处理。' });
  }
  const result = communityRepo.insertReport(targetType, targetId, req.user.id, reason, detail);
  // 第 5 期第 29 项：举报事件对外投递（便于外部审核系统对接）
  require('../services/webhooks').dispatch('content.reported', {
    report_id: Number(result.lastInsertRowid),
    target_type: targetType,
    target_id: targetId,
    reason
  });
  res.status(201).json({ id: Number(result.lastInsertRowid), status: 'pending', message: '举报已提交，感谢你的反馈。' });
});

// 审核队列（管理端）
router.get('/', requireAuth, requireModerator, (req, res) => {
  const status = ['pending', 'resolved', 'rejected'].includes(String(req.query.status)) ? String(req.query.status) : 'pending';
  const { page = 1, limit = 20 } = req.query;
  const { page: pageNum, limit: limitNum, offset } = parsePageLimit(page, limit, 20, 100);
  const reports = communityRepo.listReports(status, limitNum, offset).map(r => {
    const target = communityRepo.getTargetMeta(r.target_type, r.target_id);
    return { ...r, target, link: targetLink(r.target_type, target) };
  });
  res.json({ total: communityRepo.countReports(status), status, page: pageNum, limit: limitNum, reports });
});

// 处理举报：resolved=确认违规，rejected=驳回举报
function handleReport(req, res, status) {
  const report = communityRepo.getReport(req.params.id);
  if (!report) {
    return sendNotFound(res, 'Report not found.');
  }
  if (report.status !== 'pending') {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_STATE', message: '该举报已被处理。' });
  }
  const note = sanitizeText(String(req.body.note || '').trim()).slice(0, 500);
  communityRepo.setReportStatus(report.id, status, req.user.id, note);
  const meta = communityRepo.getTargetMeta(report.target_type, report.target_id);
  notifyUser(report.reporter_id, {
    type: 'system',
    title: status === 'resolved' ? '你的举报已处理' : '你的举报未被采纳',
    content: note || (status === 'resolved' ? '经核查，相关内容已处理，感谢你的反馈。' : '经核查，暂未发现违规，感谢你的反馈。'),
    link: targetLink(report.target_type, meta)
  });
  res.json(communityRepo.getReport(report.id));
}

router.post('/:id/resolve', requireAuth, requireModerator, (req, res) => handleReport(req, res, 'resolved'));
router.post('/:id/reject', requireAuth, requireModerator, (req, res) => handleReport(req, res, 'rejected'));

module.exports = router;
