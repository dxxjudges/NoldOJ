// routes/learningPaths.js —— 学习路径（第 3 期第 14 项）
//   GET    /api/v1/learning-paths        列表（公开；教师可见全部）
//   GET    /api/v1/learning-paths/:id    详情 + 有序题目 + 本人完成进度
//   POST   /api/v1/learning-paths        新建（problem.edit）
//   PUT    /api/v1/learning-paths/:id    编辑（problem.edit）
//   DELETE /api/v1/learning-paths/:id    删除（problem.edit）
//   PUT    /api/v1/learning-paths/:id/items  整体替换有序题目（problem.edit）
'use strict';

const express = require('express');
const db = require('../database/db');
const { requireAuth, optionalAuth, requirePermission } = require('../middleware/auth');
const { hasPermission } = require('../utils/permissions');
const { sendNotFound } = require('../utils/apiErrors');
const { logError } = require('../utils/logger');
const { sanitizeLog } = require('../utils/securityHelpers');

const router = express.Router();
const MAX_ITEMS = 200;

function normalizeTitle(raw) {
  return String(raw == null ? '' : raw).trim().slice(0, 120);
}

function normalizeDescription(raw) {
  return String(raw == null ? '' : raw).trim().slice(0, 2000);
}

function normalizeIsPublic(raw) {
  if (raw === undefined || raw === null || raw === '') return 1;
  if (raw === 1 || raw === '1' || raw === true || raw === 'true') return 1;
  return 0;
}

function getPathRow(id) {
  return db.prepare('SELECT * FROM learning_paths WHERE id = ?').get(Number(id)) || null;
}

function canReadPath(req, path) {
  if (!path) return false;
  if (path.is_public) return true;
  if (!req.user) return false;
  return path.created_by === req.user.id || hasPermission(req.user, 'problem.edit');
}

function listItems(pathId, userId) {
  return db.prepare(`
    SELECT lpi.problem_id, lpi.sort_order, lpi.note,
           p.title, p.difficulty, p.is_public, p.is_hidden,
           (SELECT COUNT(DISTINCT s.user_id) FROM submissions s
             WHERE s.problem_id = p.id AND s.status = 'accepted' AND s.exam_id IS NULL) AS ac_users,
           CASE WHEN ? IS NULL THEN NULL ELSE EXISTS(
             SELECT 1 FROM submissions s2
             WHERE s2.problem_id = p.id AND s2.user_id = ? AND s2.status = 'accepted'
           ) END AS solved
    FROM learning_path_items lpi
    JOIN problems p ON p.id = lpi.problem_id
    WHERE lpi.path_id = ?
    ORDER BY lpi.sort_order ASC, lpi.id ASC
  `).all(userId, userId, Number(pathId));
}

function pathSummary(row) {
  return {
    ...row,
    problem_count: db.prepare('SELECT COUNT(*) AS c FROM learning_path_items WHERE path_id = ?').get(row.id).c
  };
}

// 列表：公开路径对所有人可见；教师/管理员额外可见私有路径
router.get('/', optionalAuth, (req, res) => {
  const isStaff = !!(req.user && hasPermission(req.user, 'problem.edit'));
  const rows = isStaff
    ? db.prepare('SELECT * FROM learning_paths ORDER BY updated_at DESC, id DESC').all()
    : db.prepare('SELECT * FROM learning_paths WHERE is_public = 1 ORDER BY updated_at DESC, id DESC').all();
  res.json({ total: rows.length, paths: rows.map(pathSummary) });
});

router.get('/:id', optionalAuth, (req, res) => {
  const row = getPathRow(req.params.id);
  if (!row || !canReadPath(req, row)) {
    return sendNotFound(res, 'Learning path not found.');
  }
  const userId = req.user ? req.user.id : null;
  const items = listItems(row.id, userId);
  const solved = userId ? items.filter(i => i.solved).length : null;
  res.json({
    ...pathSummary(row),
    items,
    progress: userId
      ? { solved, total: items.length, percent: items.length ? Math.round(solved / items.length * 100) : 0 }
      : null
  });
});

router.post('/', requireAuth, requirePermission('problem.edit'), (req, res) => {
  const title = normalizeTitle(req.body && req.body.title);
  if (!title) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'title 不能为空。' });
  }
  const info = db.prepare('INSERT INTO learning_paths (title, description, is_public, created_by) VALUES (?, ?, ?, ?)')
    .run(title, normalizeDescription(req.body.description), normalizeIsPublic(req.body.is_public), req.user.id);
  res.status(201).json(pathSummary(getPathRow(info.lastInsertRowid)));
});

router.put('/:id', requireAuth, requirePermission('problem.edit'), (req, res) => {
  const row = getPathRow(req.params.id);
  if (!row) {
    return sendNotFound(res, 'Learning path not found.');
  }
  const title = req.body && req.body.title !== undefined ? normalizeTitle(req.body.title) : row.title;
  if (!title) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'title 不能为空。' });
  }
  const description = req.body && req.body.description !== undefined
    ? normalizeDescription(req.body.description)
    : row.description;
  const isPublic = req.body && req.body.is_public !== undefined
    ? normalizeIsPublic(req.body.is_public)
    : row.is_public;
  db.prepare("UPDATE learning_paths SET title = ?, description = ?, is_public = ?, updated_at = datetime('now') WHERE id = ?")
    .run(title, description, isPublic, row.id);
  res.json(pathSummary(getPathRow(row.id)));
});

router.delete('/:id', requireAuth, requirePermission('problem.edit'), (req, res) => {
  const row = getPathRow(req.params.id);
  if (!row) {
    return sendNotFound(res, 'Learning path not found.');
  }
  db.prepare('DELETE FROM learning_path_items WHERE path_id = ?').run(row.id);
  db.prepare('DELETE FROM learning_paths WHERE id = ?').run(row.id);
  res.json({ message: '学习路径已删除。', id: row.id });
});

// 整体替换有序题目：items 顺序即学习顺序
router.put('/:id/items', requireAuth, requirePermission('problem.edit'), (req, res) => {
  const row = getPathRow(req.params.id);
  if (!row) {
    return sendNotFound(res, 'Learning path not found.');
  }
  const raw = req.body && req.body.items;
  if (!Array.isArray(raw)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'items 必须为数组。' });
  }
  if (raw.length > MAX_ITEMS) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: `单条路径最多 ${MAX_ITEMS} 道题。` });
  }
  // 保序去重（同一题只保留第一次出现的位置）
  const seen = new Set();
  const cleaned = [];
  for (const it of raw) {
    const pid = parseInt(it && it.problem_id, 10);
    if (!Number.isInteger(pid) || pid <= 0 || seen.has(pid)) continue;
    seen.add(pid);
    cleaned.push({ problem_id: pid, note: String((it && it.note) || '').trim().slice(0, 300) });
  }
  if (cleaned.length !== raw.length) {
    const invalid = raw.filter(it => !it || !Number.isInteger(parseInt(it.problem_id, 10)) || parseInt(it.problem_id, 10) <= 0);
    if (invalid.length > 0) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '存在无效的 problem_id。' });
    }
  }
  if (cleaned.length > 0) {
    const placeholders = cleaned.map(() => '?').join(',');
    const found = db.prepare(`SELECT id FROM problems WHERE id IN (${placeholders})`).all(...cleaned.map(c => c.problem_id));
    if (found.length !== cleaned.length) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '存在不存在的题目 ID。' });
    }
  }
  try {
    db.exec('BEGIN');
    db.prepare('DELETE FROM learning_path_items WHERE path_id = ?').run(row.id);
    const insert = db.prepare('INSERT INTO learning_path_items (path_id, problem_id, sort_order, note) VALUES (?, ?, ?, ?)');
    cleaned.forEach((item, index) => insert.run(row.id, item.problem_id, index + 1, item.note));
    db.prepare("UPDATE learning_paths SET updated_at = datetime('now') WHERE id = ?").run(row.id);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* 回滚失败时保留原始错误 */ }
    logError('LPATH', '替换路径题目失败:', sanitizeLog(String(err.message || err)));
    return res.status(500).json({ code: 2, reason: 'ERR_INTERNAL', message: '保存路径题目失败。' });
  }
  res.json({ path_id: row.id, items: listItems(row.id, req.user.id) });
});

module.exports = router;
