// routes/knowledgePoints.js —— 知识点图谱（第 3 期第 12 项）
//   GET    /api/v1/knowledge-points        公开列表（含关联题目数）
//   GET    /api/v1/knowledge-points/graph  公开图谱（节点 + 同题共现边）
//   POST   /api/v1/knowledge-points        新建（教师）
//   PUT    /api/v1/knowledge-points/:id    编辑（教师）
//   DELETE /api/v1/knowledge-points/:id    删除（教师）
// 题目打标接口在 routes/problems/extras.js（PUT /problems/:id/knowledge-points）。
'use strict';

const express = require('express');
const db = require('../database/db');
const { requireAuth, requirePermission } = require('../middleware/auth');
const { sendNotFound } = require('../utils/apiErrors');
const { logError } = require('../utils/logger');
const { sanitizeLog } = require('../utils/securityHelpers');

const router = express.Router();

function normalizeName(raw) {
  return String(raw == null ? '' : raw).trim().slice(0, 64);
}

function normalizeDescription(raw) {
  return String(raw == null ? '' : raw).trim().slice(0, 500);
}

function normalizeParentId(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const n = parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function getPoint(id) {
  return db.prepare(`
    SELECT kp.*,
           (SELECT COUNT(*) FROM problem_knowledge_points pk WHERE pk.knowledge_point_id = kp.id) AS problem_count
    FROM knowledge_points kp WHERE kp.id = ?
  `).get(Number(id));
}

// 知识点列表（公开）：按名称排序，附带关联题目数
router.get('/', (req, res) => {
  const rows = db.prepare(`
    SELECT kp.id, kp.name, kp.description, kp.parent_id, kp.created_at,
           (SELECT COUNT(*) FROM problem_knowledge_points pk WHERE pk.knowledge_point_id = kp.id) AS problem_count
    FROM knowledge_points kp
    ORDER BY kp.name COLLATE NOCASE ASC, kp.id ASC
  `).all();
  res.json({ total: rows.length, knowledge_points: rows });
});

// 图谱（公开）：节点为知识点本身，边为"同一道题上共同出现"的强弱
router.get('/graph', (req, res) => {
  const nodes = db.prepare(`
    SELECT kp.id, kp.name, kp.parent_id,
           (SELECT COUNT(*) FROM problem_knowledge_points pk WHERE pk.knowledge_point_id = kp.id) AS count
    FROM knowledge_points kp
    ORDER BY kp.id ASC
  `).all();
  // 只保留两端都存在（防御历史脏数据）的共现边
  const edges = db.prepare(`
    SELECT a.knowledge_point_id AS source, b.knowledge_point_id AS target, COUNT(*) AS weight
    FROM problem_knowledge_points a
    JOIN problem_knowledge_points b
      ON a.problem_id = b.problem_id AND a.knowledge_point_id < b.knowledge_point_id
    GROUP BY a.knowledge_point_id, b.knowledge_point_id
    ORDER BY weight DESC, source ASC, target ASC
  `).all();
  res.json({ nodes, edges });
});

router.post('/', requireAuth, requirePermission('problem.edit'), (req, res) => {
  const name = normalizeName(req.body && req.body.name);
  if (!name) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'name 不能为空。' });
  }
  const parentId = normalizeParentId(req.body.parent_id);
  if (parentId !== null && !db.prepare('SELECT id FROM knowledge_points WHERE id = ?').get(parentId)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'parent_id 不存在。' });
  }
  try {
    const info = db.prepare('INSERT INTO knowledge_points (name, description, parent_id) VALUES (?, ?, ?)')
      .run(name, normalizeDescription(req.body.description), parentId);
    res.status(201).json(getPoint(info.lastInsertRowid));
  } catch (err) {
    if (/UNIQUE/i.test(String(err.message))) {
      return res.status(409).json({ code: 1, reason: 'ERR_ALREADY_EXISTS', message: '同名知识点已存在。' });
    }
    logError('KP', '创建知识点失败:', sanitizeLog(String(err.message || err)));
    res.status(500).json({ code: 2, reason: 'ERR_INTERNAL', message: '创建知识点失败。' });
  }
});

router.put('/:id', requireAuth, requirePermission('problem.edit'), (req, res) => {
  const existing = getPoint(req.params.id);
  if (!existing) {
    return sendNotFound(res, 'Knowledge point not found.');
  }
  const name = req.body && req.body.name !== undefined ? normalizeName(req.body.name) : existing.name;
  if (!name) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'name 不能为空。' });
  }
  const parentId = req.body && req.body.parent_id !== undefined ? normalizeParentId(req.body.parent_id) : existing.parent_id;
  if (parentId !== null) {
    if (parentId === existing.id) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'parent_id 不能指向自身。' });
    }
    if (!db.prepare('SELECT id FROM knowledge_points WHERE id = ?').get(parentId)) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'parent_id 不存在。' });
    }
  }
  const description = req.body && req.body.description !== undefined
    ? normalizeDescription(req.body.description)
    : existing.description;
  try {
    db.prepare('UPDATE knowledge_points SET name = ?, description = ?, parent_id = ? WHERE id = ?')
      .run(name, description, parentId, existing.id);
    res.json(getPoint(existing.id));
  } catch (err) {
    if (/UNIQUE/i.test(String(err.message))) {
      return res.status(409).json({ code: 1, reason: 'ERR_ALREADY_EXISTS', message: '同名知识点已存在。' });
    }
    logError('KP', '更新知识点失败:', sanitizeLog(String(err.message || err)));
    res.status(500).json({ code: 2, reason: 'ERR_INTERNAL', message: '更新知识点失败。' });
  }
});

router.delete('/:id', requireAuth, requirePermission('problem.edit'), (req, res) => {
  const existing = getPoint(req.params.id);
  if (!existing) {
    return sendNotFound(res, 'Knowledge point not found.');
  }
  db.prepare('DELETE FROM problem_knowledge_points WHERE knowledge_point_id = ?').run(existing.id);
  db.prepare('DELETE FROM knowledge_points WHERE id = ?').run(existing.id);
  res.json({ message: '知识点已删除。', id: existing.id });
});

module.exports = router;
