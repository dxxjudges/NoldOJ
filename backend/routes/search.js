const express = require('express');
const searchService = require('../services/search');
const { optionalAuth } = require('../middleware/auth');

const router = express.Router();

const TYPES = new Set(['all', 'problem', 'article', 'code']);

// 公开检索：题目与已发布文章对游客可见；AC 代码仅登录用户可见（逐条按 public_code 过滤）
router.get('/', optionalAuth, (req, res) => {
  const { q = '', type = 'all', page = 1, limit = 20 } = req.query;
  if (!TYPES.has(type)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'type 仅支持 all / problem / article / code。' });
  }
  if (!String(q).trim()) {
    return res.json({ q: '', page: 1, limit: 20, problems: [], articles: [], codes: [] });
  }
  res.json(searchService.search({ q, type, user: req.user, page, limit }));
});

module.exports = router;
