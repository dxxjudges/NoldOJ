// services/search.js —— FTS5(trigram) 全文检索：题目 / 文章 / 公开 AC 代码
// 授权口径与各业务路由保持一致：
//   - 题目：is_public=1、未隐藏、且通过组可见性（visibilitySqlCondition）
//   - 文章：is_published=1 且未隐藏
//   - 代码：status=accepted、非考试提交、作者开启 public_code 或持有 submission.view_all，
//           且所属题目对当前用户可见；未登录用户不返回代码结果
const db = require('../database/db');
const { visibilitySqlCondition } = require('../utils/access');
const { hasPermission } = require('../utils/permissions');

const EXAM_PROBLEM_ID_BASE = 1000000;
const MAX_LIMIT = 50;

// 2 个字符的查询（常见中文词）低于 trigram 下限，退回 LIKE
function needsLikeFallback(q) {
  return Array.from(q).length < 3;
}

// 作为 FTS5 字符串字面量：内部双引号转义，整串按短语匹配
function toMatchQuery(q) {
  return `"${q.replace(/"/g, '""')}"`;
}

function likePattern(q) {
  return `%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`;
}

function searchProblems(q, user, limit, offset) {
  const { sql: visSql, params: visParams } = visibilitySqlCondition('problem', 'p', {
    userId: user ? user.id : null,
    staff: !!(user && hasPermission(user, 'problem.view_hidden'))
  });
  const baseWhere = `p.id < ${EXAM_PROBLEM_ID_BASE} AND p.is_public = 1 AND p.is_hidden = 0${visSql ? ' AND ' + visSql : ''}`;
  if (needsLikeFallback(q)) {
    const like = likePattern(q);
    return db.prepare(`
      SELECT p.id, p.title, substr(COALESCE(p.description, ''), 1, 160) AS snippet
      FROM problems p
      WHERE ${baseWhere} AND (p.title LIKE ? ESCAPE '\\' OR p.description LIKE ? ESCAPE '\\')
      ORDER BY p.id DESC LIMIT ? OFFSET ?
    `).all(...visParams, like, like, limit, offset);
  }
  return db.prepare(`
    SELECT p.id, p.title, snippet(search_fts, 1, '', '', '…', 12) AS snippet
    FROM search_fts
    JOIN search_docs d ON d.doc_id = search_fts.rowid AND d.kind = 'problem'
    JOIN problems p ON p.id = d.ref_id
    WHERE search_fts MATCH ? AND ${baseWhere}
    ORDER BY p.id DESC LIMIT ? OFFSET ?
  `).all(toMatchQuery(q), ...visParams, limit, offset);
}

function searchArticles(q, limit, offset) {
  if (needsLikeFallback(q)) {
    const like = likePattern(q);
    return db.prepare(`
      SELECT a.id, a.title, substr(COALESCE(a.content, ''), 1, 160) AS snippet
      FROM articles a
      WHERE a.is_published = 1 AND a.is_hidden = 0
        AND (a.title LIKE ? ESCAPE '\\' OR a.content LIKE ? ESCAPE '\\')
      ORDER BY a.id DESC LIMIT ? OFFSET ?
    `).all(like, like, limit, offset);
  }
  return db.prepare(`
    SELECT a.id, a.title, snippet(search_fts, 1, '', '', '…', 12) AS snippet
    FROM search_fts
    JOIN search_docs d ON d.doc_id = search_fts.rowid AND d.kind = 'article'
    JOIN articles a ON a.id = d.ref_id
    WHERE search_fts MATCH ? AND a.is_published = 1 AND a.is_hidden = 0
    ORDER BY a.id DESC LIMIT ? OFFSET ?
  `).all(toMatchQuery(q), limit, offset);
}

function searchCodes(q, user, limit, offset) {
  if (!user) return [];
  const { sql: visSql, params: visParams } = visibilitySqlCondition('problem', 'p', {
    userId: user.id,
    staff: hasPermission(user, 'problem.view_hidden')
  });
  const viewAll = hasPermission(user, 'submission.view_all');
  const ownerCond = viewAll ? '1 = 1' : '(u.public_code = 1 OR s.user_id = ?)';
  const ownerParams = viewAll ? [] : [user.id];
  const baseWhere = `s.status = 'accepted' AND s.exam_id IS NULL AND p.id < ${EXAM_PROBLEM_ID_BASE} AND p.is_public = 1 AND p.is_hidden = 0${visSql ? ' AND ' + visSql : ''}`;

  if (needsLikeFallback(q)) {
    const like = likePattern(q);
    return db.prepare(`
      SELECT s.id, s.user_id, s.problem_id, s.language, p.title AS problem_title,
             u.username, u.nickname, substr(COALESCE(s.source_code, ''), 1, 160) AS snippet
      FROM submissions s
      JOIN problems p ON p.id = s.problem_id
      JOIN users u ON u.id = s.user_id
      WHERE ${baseWhere} AND ${ownerCond} AND s.source_code LIKE ? ESCAPE '\\'
      ORDER BY s.id DESC LIMIT ? OFFSET ?
    `).all(...visParams, ...ownerParams, like, limit, offset);
  }
  return db.prepare(`
    SELECT s.id, s.user_id, s.problem_id, s.language, p.title AS problem_title,
           u.username, u.nickname, snippet(search_fts, 1, '', '', '…', 12) AS snippet
    FROM search_fts
    JOIN search_docs d ON d.doc_id = search_fts.rowid AND d.kind = 'submission'
    JOIN submissions s ON s.id = d.ref_id
    JOIN problems p ON p.id = s.problem_id
    JOIN users u ON u.id = s.user_id
    WHERE search_fts MATCH ? AND ${baseWhere} AND ${ownerCond}
    ORDER BY s.id DESC LIMIT ? OFFSET ?
  `).all(toMatchQuery(q), ...visParams, ...ownerParams, limit, offset);
}

function search({ q, type = 'all', user = null, page = 1, limit = 20 }) {
  const keyword = String(q || '').trim();
  const pageNum = Math.max(1, parseInt(page, 10) || 1);
  const limitNum = Math.min(MAX_LIMIT, Math.max(1, parseInt(limit, 10) || 20));
  const offset = (pageNum - 1) * limitNum;
  const result = { q: keyword, page: pageNum, limit: limitNum, problems: [], articles: [], codes: [] };
  if (!keyword) return result;

  const want = (k) => type === 'all' || type === k;
  // 多取一条判断是否还有下一页（可见性过滤后可能不足一页）
  const probe = limitNum + 1;

  if (want('problem')) result.problems = searchProblems(keyword, user, probe, offset).slice(0, limitNum);
  if (want('article')) result.articles = searchArticles(keyword, probe, offset).slice(0, limitNum);
  if (want('code')) result.codes = searchCodes(keyword, user, probe, offset).slice(0, limitNum);
  return result;
}

// 索引一致性：任一 kind 的映射数量或 FTS 行数不符即整体重建（升级/手工改库后的自愈）
function ensureIndex() {
  const counts = db.prepare("SELECT kind, COUNT(*) AS c FROM search_docs GROUP BY kind").all();
  const indexed = Object.fromEntries(counts.map((r) => [r.kind, r.c]));
  const expected = {
    problem: db.prepare(`SELECT COUNT(*) c FROM problems WHERE id < ${EXAM_PROBLEM_ID_BASE}`).get().c,
    article: db.prepare('SELECT COUNT(*) c FROM articles').get().c,
    submission: db.prepare("SELECT COUNT(*) c FROM submissions WHERE status = 'accepted' AND exam_id IS NULL").get().c
  };
  const ftsRows = db.prepare('SELECT COUNT(*) c FROM search_fts').get().c;
  const totalIndexed = Object.values(indexed).reduce((a, b) => a + b, 0);
  const consistent = ftsRows === totalIndexed
    && ['problem', 'article', 'submission'].every((k) => (indexed[k] || 0) === expected[k]);
  if (consistent) return { rebuilt: false };
  rebuildIndex();
  return { rebuilt: true };
}

function rebuildIndex() {
  try {
    db.exec('BEGIN');
    db.exec('DELETE FROM search_fts');
    db.exec('DELETE FROM search_docs');
    db.exec("INSERT INTO search_docs (kind, ref_id) SELECT 'problem', id FROM problems WHERE id < " + EXAM_PROBLEM_ID_BASE);
    db.exec("INSERT INTO search_docs (kind, ref_id) SELECT 'article', id FROM articles");
    db.exec("INSERT INTO search_docs (kind, ref_id) SELECT 'submission', id FROM submissions WHERE status = 'accepted' AND exam_id IS NULL");
    db.exec(`INSERT INTO search_fts (rowid, title, body)
      SELECT d.doc_id, p.title, COALESCE(p.description, '') FROM search_docs d JOIN problems p ON p.id = d.ref_id WHERE d.kind = 'problem'`);
    db.exec(`INSERT INTO search_fts (rowid, title, body)
      SELECT d.doc_id, a.title, COALESCE(a.content, '') FROM search_docs d JOIN articles a ON a.id = d.ref_id WHERE d.kind = 'article'`);
    db.exec(`INSERT INTO search_fts (rowid, title, body)
      SELECT d.doc_id, s.language, COALESCE(s.source_code, '') FROM search_docs d JOIN submissions s ON s.id = d.ref_id WHERE d.kind = 'submission'`);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* 回滚失败不掩盖原始错误 */ }
    throw err;
  }
}

module.exports = { search, ensureIndex, rebuildIndex };
