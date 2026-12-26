// repositories/articles.js —— 文章/题解域数据访问层（P1：db.prepare 不再散落在路由层）
const db = require('../database/db');

function countList(where, params) {
  return db.prepare(`SELECT COUNT(*) as c FROM articles a ${where}`).get(...params).c;
}

function list(where, params, limit, offset) {
  return db.prepare(`
    SELECT a.id, a.title, a.author_id, a.provider, a.is_published, a.is_hidden, a.created_at, a.updated_at,
           u.username, u.nickname
    FROM articles a LEFT JOIN users u ON a.author_id = u.id
    ${where} ORDER BY a.id DESC LIMIT ? OFFSET ?
  `).all(...params, limit, offset);
}

function getWithAuthor(id) {
  return db.prepare(`
    SELECT a.*, u.username, u.nickname
    FROM articles a LEFT JOIN users u ON a.author_id = u.id
    WHERE a.id = ?
  `).get(id);
}

function get(id) {
  return db.prepare('SELECT * FROM articles WHERE id = ?').get(id);
}

function insert(title, content, author_id, provider, is_published, is_hidden) {
  return db.prepare('INSERT INTO articles (title, content, author_id, provider, is_published, is_hidden) VALUES (?, ?, ?, ?, ?, ?)').run(
    title, content, author_id, provider, is_published, is_hidden
  );
}

// 动态 SET 片段由路由层 buildUpdates 生成，此处整体拼接执行
function update(id, u) {
  db.prepare(`UPDATE articles SET ${u.clause} WHERE id = ?`).run(...u.values, id);
}

function deleteSolutions(articleId) {
  db.prepare('DELETE FROM problem_solutions WHERE article_id = ?').run(articleId);
}

function remove(id) {
  db.prepare('DELETE FROM articles WHERE id = ?').run(id);
}

// ── 文章评论 / 点赞 ──
function countComments(articleId) {
  return db.prepare('SELECT COUNT(*) AS c FROM article_comments WHERE article_id = ?').get(articleId).c;
}

function listComments(articleId, limit, offset) {
  return db.prepare(`
    SELECT c.id, c.article_id, c.user_id, c.parent_id, c.content, c.created_at,
           u.username, u.nickname
    FROM article_comments c LEFT JOIN users u ON u.id = c.user_id
    WHERE c.article_id = ? ORDER BY c.id ASC LIMIT ? OFFSET ?
  `).all(articleId, limit, offset);
}

function getComment(id) {
  return db.prepare('SELECT * FROM article_comments WHERE id = ?').get(id);
}

function insertComment(articleId, userId, parentId, content) {
  return db.prepare('INSERT INTO article_comments (article_id, user_id, parent_id, content) VALUES (?, ?, ?, ?)').run(articleId, userId, parentId, content);
}

function removeComment(id) {
  db.prepare('DELETE FROM article_comments WHERE id = ?').run(id);
}

function countLikes(articleId) {
  return db.prepare('SELECT COUNT(*) AS c FROM article_likes WHERE article_id = ?').get(articleId).c;
}

function isLiked(articleId, userId) {
  if (!userId) return false;
  return !!db.prepare('SELECT 1 FROM article_likes WHERE article_id = ? AND user_id = ?').get(articleId, userId);
}

// 点赞开关：一条 INSERT OR IGNORE 判定是否已赞，已赞则删行（并发下以主键约束为准）
function toggleLike(articleId, userId) {
  const ins = db.prepare('INSERT OR IGNORE INTO article_likes (article_id, user_id) VALUES (?, ?)').run(articleId, userId);
  if (ins.changes === 0) {
    db.prepare('DELETE FROM article_likes WHERE article_id = ? AND user_id = ?').run(articleId, userId);
    return false;
  }
  return true;
}

module.exports = {
  countList, list, getWithAuthor, get, insert, update, deleteSolutions, remove,
  countComments, listComments, getComment, insertComment, removeComment,
  countLikes, isLiked, toggleLike
};
