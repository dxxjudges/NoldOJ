// repositories/community.js —— 社区治理域数据访问层（第 18 项勘误 / 第 19 项举报 / 第 20 项关注 Feed）
const db = require('../database/db');

// ═══ 18 文章勘误 ═══
function getArticleMeta(id) {
  return db.prepare('SELECT id, author_id, title, is_published, is_hidden FROM articles WHERE id = ?').get(id);
}

function insertErratum(articleId, userId, content) {
  return db.prepare('INSERT INTO article_errata (article_id, user_id, content) VALUES (?, ?, ?)').run(articleId, userId, content);
}

// 同一用户对同一文章只保留一条待处理勘误，避免重复提交
function findPendingErratum(articleId, userId) {
  return db.prepare("SELECT id FROM article_errata WHERE article_id = ? AND user_id = ? AND status = 'pending'").get(articleId, userId);
}

function getErratum(id) {
  return db.prepare(`
    SELECT e.*, a.title AS article_title, a.author_id AS article_author_id,
           u.username, u.nickname
    FROM article_errata e
    LEFT JOIN articles a ON a.id = e.article_id
    LEFT JOIN users u ON u.id = e.user_id
    WHERE e.id = ?
  `).get(id);
}

// onlyAccepted=true 时仅供非作者/非管理查看（只展示已采纳项）
function listArticleErrata(articleId, onlyAccepted) {
  return db.prepare(`
    SELECT e.id, e.article_id, e.user_id, e.content, e.status, e.handle_note, e.created_at, e.updated_at,
           u.username, u.nickname, h.username AS handler_username, h.nickname AS handler_nickname
    FROM article_errata e
    LEFT JOIN users u ON u.id = e.user_id
    LEFT JOIN users h ON h.id = e.handler_id
    WHERE e.article_id = ? ${onlyAccepted ? "AND e.status = 'accepted'" : ''}
    ORDER BY e.id DESC LIMIT 200
  `).all(articleId);
}

function listMyErrata(userId, limit, offset) {
  return db.prepare(`
    SELECT e.id, e.article_id, e.content, e.status, e.handle_note, e.created_at, e.updated_at,
           a.title AS article_title
    FROM article_errata e LEFT JOIN articles a ON a.id = e.article_id
    WHERE e.user_id = ? ORDER BY e.id DESC LIMIT ? OFFSET ?
  `).all(userId, limit, offset);
}

function countMyErrata(userId) {
  return db.prepare('SELECT COUNT(*) AS c FROM article_errata WHERE user_id = ?').get(userId).c;
}

function listErrataQueue(status, limit, offset) {
  return db.prepare(`
    SELECT e.id, e.article_id, e.user_id, e.content, e.status, e.created_at,
           a.title AS article_title, u.username, u.nickname
    FROM article_errata e
    LEFT JOIN articles a ON a.id = e.article_id
    LEFT JOIN users u ON u.id = e.user_id
    WHERE e.status = ? ORDER BY e.id ASC LIMIT ? OFFSET ?
  `).all(status, limit, offset);
}

function countErrataQueue(status) {
  return db.prepare('SELECT COUNT(*) AS c FROM article_errata WHERE status = ?').get(status).c;
}

function setErratumStatus(id, status, handlerId, note) {
  db.prepare("UPDATE article_errata SET status = ?, handler_id = ?, handle_note = ?, updated_at = datetime('now') WHERE id = ?")
    .run(status, handlerId, note || '', id);
}

// ═══ 19 内容举报 ═══
// 目标表白名单：target_type 已在表 CHECK 约束内限定，这里再做一层映射防注入
const TARGET_TABLES = {
  article: 'articles',
  comment: 'article_comments',
  discussion: 'discussions',
  reply: 'discussion_replies'
};

function targetExists(targetType, targetId) {
  const table = TARGET_TABLES[targetType];
  if (!table) return false;
  return !!db.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(targetId);
}

function getTargetMeta(targetType, targetId) {
  const table = TARGET_TABLES[targetType];
  if (!table) return null;
  if (targetType === 'article') {
    const row = db.prepare('SELECT id, title, author_id, substr(content, 1, 120) AS excerpt FROM articles WHERE id = ?').get(targetId);
    return row ? { ...row, title: row.title, excerpt: row.excerpt || '' } : null;
  }
  if (targetType === 'comment') {
    const row = db.prepare('SELECT id, article_id, user_id AS author_id, substr(content, 1, 120) AS excerpt FROM article_comments WHERE id = ?').get(targetId);
    return row ? { ...row, title: `文章 #${row.article_id} 的评论`, excerpt: row.excerpt || '' } : null;
  }
  if (targetType === 'discussion') {
    const row = db.prepare('SELECT id, title, author_id, substr(content, 1, 120) AS excerpt FROM discussions WHERE id = ?').get(targetId);
    return row ? { ...row, excerpt: row.excerpt || '' } : null;
  }
  const row = db.prepare('SELECT id, discussion_id, author_id, substr(content, 1, 120) AS excerpt FROM discussion_replies WHERE id = ?').get(targetId);
  return row ? { ...row, title: `讨论 #${row.discussion_id} 的回复`, excerpt: row.excerpt || '' } : null;
}

function insertReport(targetType, targetId, reporterId, reason, detail) {
  return db.prepare('INSERT INTO content_reports (target_type, target_id, reporter_id, reason, detail) VALUES (?, ?, ?, ?, ?)')
    .run(targetType, targetId, reporterId, reason, detail || '');
}

function findPendingReport(targetType, targetId, reporterId) {
  return db.prepare("SELECT id FROM content_reports WHERE target_type = ? AND target_id = ? AND reporter_id = ? AND status = 'pending'")
    .get(targetType, targetId, reporterId);
}

function getReport(id) {
  return db.prepare(`
    SELECT r.*, u.username, u.nickname, h.username AS handler_username, h.nickname AS handler_nickname
    FROM content_reports r
    LEFT JOIN users u ON u.id = r.reporter_id
    LEFT JOIN users h ON h.id = r.handler_id
    WHERE r.id = ?
  `).get(id);
}

function listReports(status, limit, offset) {
  return db.prepare(`
    SELECT r.*, u.username, u.nickname, h.username AS handler_username, h.nickname AS handler_nickname
    FROM content_reports r
    LEFT JOIN users u ON u.id = r.reporter_id
    LEFT JOIN users h ON h.id = r.handler_id
    WHERE r.status = ? ORDER BY r.id ASC LIMIT ? OFFSET ?
  `).all(status, limit, offset);
}

function countReports(status) {
  return db.prepare('SELECT COUNT(*) AS c FROM content_reports WHERE status = ?').get(status).c;
}

function setReportStatus(id, status, handlerId, note) {
  db.prepare("UPDATE content_reports SET status = ?, handler_id = ?, handle_note = ?, updated_at = datetime('now') WHERE id = ?")
    .run(status, handlerId, note || '', id);
}

// ═══ 20 关注与 Feed ═══
function userExists(id) {
  return !!db.prepare('SELECT id FROM users WHERE id = ?').get(id);
}

function isFollowing(followerId, followeeId) {
  return !!db.prepare('SELECT 1 FROM user_follows WHERE follower_id = ? AND followee_id = ?').get(followerId, followeeId);
}

// 关注开关：INSERT OR IGNORE 判定是否已关注，已关注则删行
function toggleFollow(followerId, followeeId) {
  const ins = db.prepare('INSERT OR IGNORE INTO user_follows (follower_id, followee_id) VALUES (?, ?)').run(followerId, followeeId);
  if (ins.changes === 0) {
    db.prepare('DELETE FROM user_follows WHERE follower_id = ? AND followee_id = ?').run(followerId, followeeId);
    return false;
  }
  return true;
}

function countFollowers(userId) {
  return db.prepare('SELECT COUNT(*) AS c FROM user_follows WHERE followee_id = ?').get(userId).c;
}

function countFollowing(userId) {
  return db.prepare('SELECT COUNT(*) AS c FROM user_follows WHERE follower_id = ?').get(userId).c;
}

function listFollowers(userId, limit, offset) {
  return db.prepare(`
    SELECT u.id, u.username, u.nickname, u.role, f.created_at
    FROM user_follows f JOIN users u ON u.id = f.follower_id
    WHERE f.followee_id = ? ORDER BY f.created_at DESC, u.id DESC LIMIT ? OFFSET ?
  `).all(userId, limit, offset);
}

function listFollowing(userId, limit, offset) {
  return db.prepare(`
    SELECT u.id, u.username, u.nickname, u.role, f.created_at
    FROM user_follows f JOIN users u ON u.id = f.followee_id
    WHERE f.follower_id = ? ORDER BY f.created_at DESC, u.id DESC LIMIT ? OFFSET ?
  `).all(userId, limit, offset);
}

function countFeed(followerId) {
  const articleCount = db.prepare(`
    SELECT COUNT(*) AS c FROM articles a
    JOIN user_follows f ON f.followee_id = a.author_id AND f.follower_id = ?
    WHERE a.is_published = 1 AND a.is_hidden = 0
  `).get(followerId).c;
  const discussionCount = db.prepare(`
    SELECT COUNT(*) AS c FROM discussions d
    JOIN user_follows f ON f.followee_id = d.author_id AND f.follower_id = ?
  `).get(followerId).c;
  return articleCount + discussionCount;
}

// 聚合被关注用户的已发布文章与讨论，按时间倒序；type 供前端分流跳转
function listFeed(followerId, limit, offset) {
  return db.prepare(`
    SELECT * FROM (
      SELECT 'article' AS type, a.id AS id, a.title AS title, substr(a.content, 1, 120) AS excerpt,
             a.created_at AS created_at, a.author_id AS user_id, u.username, u.nickname
      FROM articles a
      JOIN user_follows f ON f.followee_id = a.author_id AND f.follower_id = ?
      LEFT JOIN users u ON u.id = a.author_id
      WHERE a.is_published = 1 AND a.is_hidden = 0
      UNION ALL
      SELECT 'discussion' AS type, d.id AS id, d.title AS title, substr(d.content, 1, 120) AS excerpt,
             d.created_at AS created_at, d.author_id AS user_id, u.username, u.nickname
      FROM discussions d
      JOIN user_follows f ON f.followee_id = d.author_id AND f.follower_id = ?
      LEFT JOIN users u ON u.id = d.author_id
    )
    ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?
  `).all(followerId, followerId, limit, offset);
}

module.exports = {
  getArticleMeta,
  insertErratum, findPendingErratum, getErratum, listArticleErrata,
  listMyErrata, countMyErrata, listErrataQueue, countErrataQueue, setErratumStatus,
  TARGET_TABLES, targetExists, getTargetMeta,
  insertReport, findPendingReport, getReport, listReports, countReports, setReportStatus,
  userExists, isFollowing, toggleFollow,
  countFollowers, countFollowing, listFollowers, listFollowing,
  countFeed, listFeed
};
