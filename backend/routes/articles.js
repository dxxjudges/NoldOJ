const express = require('express');
const articlesRepo = require('../repositories/articles');
const communityRepo = require('../repositories/community');
const { requireAuth, requirePermission, optionalAuth } = require('../middleware/auth');
const { parsePageLimit } = require('../utils/pagination');
const { hasPermission } = require('../utils/permissions');
const { buildUpdates } = require('../utils/db');
const { sanitizeText } = require('../utils/securityHelpers');
const { createRateLimit } = require('../middleware/ratelimit');
const { notifyUser } = require('../services/notifications');
const { checkContent } = require('../services/sensitive');

const { sendNotFound, sendForbidden } = require('../utils/apiErrors');

const router = express.Router();
const commentRateLimit = createRateLimit({ windowMs: 60000, max: 20 });
// 勘误提交限速：防止对同一篇文章刷勘误
const errataRateLimit = createRateLimit({ windowMs: 60000, max: 10 });

// 文章可见性：隐藏文章仅作者/管理可见；未发布仅作者/管理可见
function articleVisibleTo(article, user) {
  const staff = !!user && hasPermission(user, 'article.view_hidden');
  if (article.is_hidden && !(staff || (user && user.id === article.author_id))) return false;
  if (!article.is_published && (!user || (user.id !== article.author_id && !staff))) return false;
  return true;
}

// 勘误处理权：文章作者或具备「管理他人文章」权限
function canHandleErrata(user, article) {
  return !!user && (user.id === article.author_id || hasPermission(user, 'article.manage_all'));
}

// ── 第 18 项：文章勘误闭环 ──

// 我的勘误提交记录（须置于 /:id 之前，避免被当作文章 ID）
router.get('/errata/mine', requireAuth, (req, res) => {
  const { page = 1, limit = 20 } = req.query;
  const { page: pageNum, limit: limitNum, offset } = parsePageLimit(page, limit, 20, 100);
  res.json({
    total: communityRepo.countMyErrata(req.user.id),
    page: pageNum,
    limit: limitNum,
    errata: communityRepo.listMyErrata(req.user.id, limitNum, offset)
  });
});

// 全站待处理勘误队列（管理员）
router.get('/errata/queue', requireAuth, requirePermission('article.manage_all'), (req, res) => {
  const status = ['pending', 'accepted', 'rejected'].includes(String(req.query.status)) ? String(req.query.status) : 'pending';
  const { page = 1, limit = 20 } = req.query;
  const { page: pageNum, limit: limitNum, offset } = parsePageLimit(page, limit, 20, 100);
  res.json({
    total: communityRepo.countErrataQueue(status),
    status,
    page: pageNum,
    limit: limitNum,
    errata: communityRepo.listErrataQueue(status, limitNum, offset)
  });
});

// 文章勘误列表：作者/管理员可见全部状态，其他读者仅见已采纳
router.get('/:id/errata', optionalAuth, (req, res) => {
  const article = communityRepo.getArticleMeta(req.params.id);
  if (!article) {
    return sendNotFound(res, 'Article not found.');
  }
  if (!articleVisibleTo(article, req.user)) {
    return sendForbidden(res, 'Article not found.');
  }
  const errata = communityRepo.listArticleErrata(article.id, !canHandleErrata(req.user, article));
  res.json({ total: errata.length, errata });
});

// 提交勘误（登录用户）
router.post('/:id/errata', requireAuth, errataRateLimit, (req, res) => {
  const article = communityRepo.getArticleMeta(req.params.id);
  if (!article) {
    return sendNotFound(res, 'Article not found.');
  }
  if (!articleVisibleTo(article, req.user)) {
    return sendForbidden(res, 'Article not found.');
  }
  const content = sanitizeText(String(req.body.content || '').trim());
  const len = Array.from(content).length;
  if (len < 1 || len > 1000) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '勘误内容长度须为 1-1000 字。' });
  }
  const sensitive = checkContent(content);
  if (sensitive) return res.status(400).json(sensitive);
  if (communityRepo.findPendingErratum(article.id, req.user.id)) {
    return res.status(400).json({ code: 1, reason: 'ERR_DUPLICATE', message: '你已提交过待处理的勘误，请等待处理。' });
  }
  const result = communityRepo.insertErratum(article.id, req.user.id, content);
  if (article.author_id !== req.user.id) {
    notifyUser(article.author_id, {
      type: 'system',
      title: `文章「${article.title}」收到新勘误`,
      content: content.slice(0, 120),
      link: `/pages/article.html?id=${article.id}`
    });
  }
  res.status(201).json(communityRepo.getErratum(result.lastInsertRowid));
});

// 采纳/驳回勘误（文章作者或管理他人文章）
function handleErrata(req, res, status) {
  const erratum = communityRepo.getErratum(req.params.eid);
  if (!erratum) {
    return sendNotFound(res, 'Erratum not found.');
  }
  const article = communityRepo.getArticleMeta(erratum.article_id);
  if (!article) {
    return sendNotFound(res, 'Article not found.');
  }
  if (!canHandleErrata(req.user, article)) {
    return sendForbidden(res, '只有文章作者或管理员可以处理勘误。');
  }
  if (erratum.status !== 'pending') {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_STATE', message: '该勘误已被处理。' });
  }
  const note = sanitizeText(String(req.body.note || '').trim()).slice(0, 500);
  communityRepo.setErratumStatus(erratum.id, status, req.user.id, note);
  if (erratum.user_id !== req.user.id) {
    notifyUser(erratum.user_id, {
      type: 'system',
      title: status === 'accepted' ? `你对「${article.title}」的勘误已被采纳` : `你对「${article.title}」的勘误未被采纳`,
      content: note || (status === 'accepted' ? '感谢你的贡献！' : '感谢反馈，编辑已核对原文。'),
      link: `/pages/article.html?id=${article.id}`
    });
  }
  res.json(communityRepo.getErratum(erratum.id));
}

router.post('/errata/:eid/accept', requireAuth, (req, res) => handleErrata(req, res, 'accepted'));
router.post('/errata/:eid/reject', requireAuth, (req, res) => handleErrata(req, res, 'rejected'));

router.get('/', optionalAuth, (req, res) => {
  const { page = 1, limit = 20, search = '' } = req.query;
  const { page: pageNum, limit: limitNum, offset } = parsePageLimit(page, limit, 20, 100);
  let where = '';
  let params = [];
  if (!req.user || !hasPermission(req.user, 'article.view_hidden')) {
    where = 'WHERE a.is_published = 1 AND a.is_hidden = 0';
  }
  if (search) {
    const fuzzy = '%' + search.replace(/\s+/g, '') + '%';
    where += where ? ' AND ' : 'WHERE ';
    where += '(REPLACE(a.title, \' \', \'\') LIKE ? OR REPLACE(IFNULL(a.provider, \'\'), \' \', \'\') LIKE ?)';
    params.push(fuzzy, fuzzy);
  }
  const total = articlesRepo.countList(where, params);
  const articles = articlesRepo.list(where, params, limitNum, offset);
  res.json({ total, page: pageNum, limit: limitNum, articles });
});

router.get('/:id', optionalAuth, (req, res) => {
  const article = articlesRepo.getWithAuthor(req.params.id);
  if (!article) {
    return sendNotFound(res, 'Article not found.');
  }
  if (!articleVisibleTo(article, req.user)) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Article not found.' });
  }
  article.likes = articlesRepo.countLikes(article.id);
  article.liked = articlesRepo.isLiked(article.id, req.user && req.user.id);
  article.comment_count = articlesRepo.countComments(article.id);
  res.json(article);
});

// 评论列表：与文章同口径的可见性校验
router.get('/:id/comments', optionalAuth, (req, res) => {
  const article = articlesRepo.getWithAuthor(req.params.id);
  if (!article) {
    return sendNotFound(res, 'Article not found.');
  }
  if (!articleVisibleTo(article, req.user)) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Article not found.' });
  }
  const { page = 1, limit = 50 } = req.query;
  const { page: pageNum, limit: limitNum, offset } = parsePageLimit(page, limit, 50, 100);
  res.json({
    total: articlesRepo.countComments(article.id),
    page: pageNum,
    limit: limitNum,
    comments: articlesRepo.listComments(article.id, limitNum, offset)
  });
});

router.post('/:id/comments', requireAuth, commentRateLimit, (req, res) => {
  const article = articlesRepo.getWithAuthor(req.params.id);
  if (!article) {
    return sendNotFound(res, 'Article not found.');
  }
  if (!articleVisibleTo(article, req.user)) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Article not found.' });
  }
  const content = sanitizeText(String(req.body.content || '').trim());
  if (!content || Array.from(content).length > 2000) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '评论内容长度须为 1-2000 字。' });
  }
  const sensitive = checkContent(content);
  if (sensitive) return res.status(400).json(sensitive);
  // 回复只保留一层：回复一条回复时归到同一顶层评论下
  let parentId = null;
  if (req.body.parent_id !== undefined && req.body.parent_id !== null && req.body.parent_id !== '') {
    const parent = articlesRepo.getComment(req.body.parent_id);
    if (!parent || parent.article_id !== article.id) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '被回复的评论不存在。' });
    }
    parentId = parent.parent_id || parent.id;
  }
  const result = articlesRepo.insertComment(article.id, req.user.id, parentId, content);
  res.status(201).json({ id: Number(result.lastInsertRowid), parent_id: parentId, content });
});

router.delete('/comments/:cid', requireAuth, (req, res) => {
  const comment = articlesRepo.getComment(req.params.cid);
  if (!comment) {
    return sendNotFound(res, 'Comment not found.');
  }
  if (comment.user_id !== req.user.id && !hasPermission(req.user, 'article.manage_all')) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Cannot delete other users\' comments.' });
  }
  articlesRepo.removeComment(comment.id);
  res.json({ message: 'Comment deleted.' });
});

// 点赞开关：同一用户重复调用即取消点赞
router.post('/:id/like', requireAuth, (req, res) => {
  const article = articlesRepo.getWithAuthor(req.params.id);
  if (!article) {
    return sendNotFound(res, 'Article not found.');
  }
  if (!articleVisibleTo(article, req.user)) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Article not found.' });
  }
  const liked = articlesRepo.toggleLike(article.id, req.user.id);
  res.json({ liked, likes: articlesRepo.countLikes(article.id) });
});

router.post('/', requireAuth, requirePermission('article.manage'), (req, res) => {
  const { title, content, provider, is_published, is_hidden } = req.body;
  if (!title) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Title is required.' });
  }
  const sensitive = checkContent(`${title}\n${content || ''}`);
  if (sensitive) return res.status(400).json(sensitive);
  const result = articlesRepo.insert(
    sanitizeText(title), sanitizeText(content || ''), req.user.id, provider || '', is_published ? 1 : 0, is_hidden ? 1 : 0
  );
  const article = articlesRepo.get(result.lastInsertRowid);
  res.status(201).json(article);
});

router.put('/:id', requireAuth, requirePermission('article.manage'), (req, res) => {
  const article = articlesRepo.get(req.params.id);
  if (!article) {
    return sendNotFound(res, 'Article not found.');
  }
  if (req.user.id !== article.author_id && !hasPermission(req.user, 'article.manage_all')) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Cannot edit other users\' articles.' });
  }
  const { title, content, provider, is_published, is_hidden } = req.body;
  // 敏感词校验只覆盖本次提交的文本字段，避免未修改的历史内容阻断保存
  const sensitive = checkContent(`${title !== undefined ? title : ''}\n${content !== undefined ? content : ''}`);
  if (sensitive) return res.status(400).json(sensitive);
  const u = buildUpdates([
    { key: 'title', value: title !== undefined ? sanitizeText(title) : undefined },
    { key: 'content', value: content !== undefined ? sanitizeText(content) : undefined },
    { key: 'provider', value: provider },
    { key: 'is_published', value: is_published, transform: v => v ? 1 : 0 },
    { key: 'is_hidden', value: is_hidden, transform: v => v ? 1 : 0 }
  ], { touchUpdatedAt: true });
  if (u.count === 0) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'No fields to update.' });
  }
  articlesRepo.update(article.id, u);
  const updated = articlesRepo.get(article.id);
  res.json(updated);
});

router.delete('/:id', requireAuth, requirePermission('article.manage'), (req, res) => {
  const article = articlesRepo.get(req.params.id);
  if (!article) {
    return sendNotFound(res, 'Article not found.');
  }
  if (req.user.id !== article.author_id && !hasPermission(req.user, 'article.manage_all')) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Cannot delete other users\' articles.' });
  }
  articlesRepo.deleteSolutions(article.id);
  articlesRepo.remove(article.id);
  res.json({ message: 'Article deleted.' });
});

module.exports = router;
