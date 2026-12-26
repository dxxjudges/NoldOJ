// routes/feed.js —— 第 20 项：关注关系与关注动态 Feed
// 关注/取关为开关式接口；Feed 聚合被关注用户的已发布文章与讨论，按时间倒序分页。
const express = require('express');
const communityRepo = require('../repositories/community');
const { requireAuth, optionalAuth } = require('../middleware/auth');
const { parsePageLimit } = require('../utils/pagination');
const { sendNotFound } = require('../utils/apiErrors');

const router = express.Router();

function parseUserId(raw) {
  const id = Number(raw);
  return Number.isInteger(id) && id > 0 ? id : null;
}

// 关注状态（用于资料页关注按钮）：未登录时 following 恒为 false
router.get('/status', optionalAuth, (req, res) => {
  const targetId = parseUserId(req.query.user_id);
  if (!targetId) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'user_id 不合法。' });
  }
  if (!communityRepo.userExists(targetId)) {
    return sendNotFound(res, 'User not found.');
  }
  res.json({
    user_id: targetId,
    following: !!(req.user && communityRepo.isFollowing(req.user.id, targetId)),
    followers: communityRepo.countFollowers(targetId),
    following_count: communityRepo.countFollowing(targetId)
  });
});

// 关注/取关开关：重复调用即取关
router.post('/follow/:userId', requireAuth, (req, res) => {
  const targetId = parseUserId(req.params.userId);
  if (!targetId) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '用户 ID 不合法。' });
  }
  if (targetId === req.user.id) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '不能关注自己。' });
  }
  if (!communityRepo.userExists(targetId)) {
    return sendNotFound(res, 'User not found.');
  }
  const following = communityRepo.toggleFollow(req.user.id, targetId);
  res.json({
    following,
    followers: communityRepo.countFollowers(targetId),
    following_count: communityRepo.countFollowing(targetId)
  });
});

// 关注列表：user_id 缺省为当前登录用户
router.get('/following', optionalAuth, (req, res) => {
  const targetId = parseUserId(req.query.user_id) || (req.user && req.user.id);
  if (!targetId) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'user_id 不合法。' });
  }
  const { page = 1, limit = 20 } = req.query;
  const { page: pageNum, limit: limitNum, offset } = parsePageLimit(page, limit, 20, 100);
  res.json({
    total: communityRepo.countFollowing(targetId),
    page: pageNum,
    limit: limitNum,
    users: communityRepo.listFollowing(targetId, limitNum, offset)
  });
});

// 粉丝列表
router.get('/followers', optionalAuth, (req, res) => {
  const targetId = parseUserId(req.query.user_id) || (req.user && req.user.id);
  if (!targetId) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'user_id 不合法。' });
  }
  const { page = 1, limit = 20 } = req.query;
  const { page: pageNum, limit: limitNum, offset } = parsePageLimit(page, limit, 20, 100);
  res.json({
    total: communityRepo.countFollowers(targetId),
    page: pageNum,
    limit: limitNum,
    users: communityRepo.listFollowers(targetId, limitNum, offset)
  });
});

// 关注动态：被关注用户的文章/讨论聚合流（仅登录用户）
router.get('/', requireAuth, (req, res) => {
  const { page = 1, limit = 20 } = req.query;
  const { page: pageNum, limit: limitNum, offset } = parsePageLimit(page, limit, 20, 100);
  const items = communityRepo.listFeed(req.user.id, limitNum, offset).map(it => ({
    ...it,
    link: it.type === 'article' ? `/pages/article.html?id=${it.id}` : `/pages/discussion.html?id=${it.id}`
  }));
  res.json({
    total: communityRepo.countFeed(req.user.id),
    page: pageNum,
    limit: limitNum,
    following_count: communityRepo.countFollowing(req.user.id),
    items
  });
});

module.exports = router;
