// routes/webhooks.js —— 第 5 期第 29 项：Webhook 订阅管理（仅 system.settings 管理员）
const express = require('express');
const crypto = require('crypto');
const db = require('../database/db');
const webhooks = require('../services/webhooks');
const { requireAuth, requirePermission } = require('../middleware/auth');
const { sendNotFound } = require('../utils/apiErrors');

const router = express.Router();
const requireManage = [requireAuth, requirePermission('system.settings')];

function publicHook(row) {
  return {
    id: row.id,
    url: row.url,
    description: row.description,
    events: webhooks.parseEvents(row.events),
    enabled: !!row.enabled,
    secret: row.secret,
    failure_count: row.failure_count,
    last_status: row.last_status,
    last_delivery_at: row.last_delivery_at,
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function validateUrl(raw) {
  try {
    const u = new URL(String(raw));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.toString();
  } catch {
    return null;
  }
}

router.get('/', ...requireManage, (req, res) => {
  const rows = db.prepare('SELECT * FROM webhooks ORDER BY id DESC').all();
  res.json({ webhooks: rows.map(publicHook), events: webhooks.EVENTS });
});

router.post('/', ...requireManage, (req, res) => {
  const url = validateUrl(req.body.url);
  if (!url) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Webhook URL 必须是合法的 http/https 地址。' });
  }
  const events = webhooks.normalizeEvents(req.body.events);
  if (events.length === 0) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '请至少订阅一个事件。' });
  }
  const description = String(req.body.description || '').slice(0, 200);
  const secret = String(req.body.secret || '').trim() || crypto.randomBytes(24).toString('hex');
  const info = db.prepare(`
    INSERT INTO webhooks (url, secret, description, events, enabled, created_by)
    VALUES (?, ?, ?, ?, 1, ?)
  `).run(url, secret, description, JSON.stringify(events), req.user.id);
  const row = db.prepare('SELECT * FROM webhooks WHERE id = ?').get(Number(info.lastInsertRowid));
  res.status(201).json(publicHook(row));
});

router.put('/:id', ...requireManage, (req, res) => {
  const id = parseInt(req.params.id, 10);
  const row = db.prepare('SELECT * FROM webhooks WHERE id = ?').get(id);
  if (!row) {
    return sendNotFound(res, 'Webhook not found.');
  }
  const next = {
    url: row.url,
    secret: row.secret,
    description: row.description,
    events: row.events,
    enabled: row.enabled
  };
  if (req.body.url !== undefined) {
    const url = validateUrl(req.body.url);
    if (!url) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Webhook URL 必须是合法的 http/https 地址。' });
    }
    next.url = url;
  }
  if (req.body.events !== undefined) {
    const events = webhooks.normalizeEvents(req.body.events);
    if (events.length === 0) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '请至少订阅一个事件。' });
    }
    next.events = JSON.stringify(events);
  }
  if (req.body.description !== undefined) next.description = String(req.body.description).slice(0, 200);
  if (req.body.secret !== undefined) {
    const secret = String(req.body.secret).trim();
    if (!secret || secret.length < 8) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '签名密钥至少 8 个字符。' });
    }
    next.secret = secret;
  }
  if (req.body.enabled !== undefined) next.enabled = req.body.enabled ? 1 : 0;
  db.prepare(`
    UPDATE webhooks SET url = ?, secret = ?, description = ?, events = ?, enabled = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(next.url, next.secret, next.description, next.events, next.enabled, id);
  res.json(publicHook(db.prepare('SELECT * FROM webhooks WHERE id = ?').get(id)));
});

router.delete('/:id', ...requireManage, (req, res) => {
  const result = db.prepare('DELETE FROM webhooks WHERE id = ?').run(parseInt(req.params.id, 10));
  if (result.changes === 0) {
    return sendNotFound(res, 'Webhook not found.');
  }
  res.json({ deleted: true });
});

// 测试投递：向该订阅发送一条 test 事件（不计入事件白名单，仅用于连通性验证）
router.post('/:id/test', ...requireManage, async (req, res) => {
  const row = db.prepare('SELECT * FROM webhooks WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!row) {
    return sendNotFound(res, 'Webhook not found.');
  }
  const result = await webhooks.deliverTo(row, 'test', {
    event: 'test',
    timestamp: new Date().toISOString(),
    data: { message: 'NoldOJ Webhook 测试投递' }
  });
  res.json(result);
});

router.get('/:id/deliveries', ...requireManage, (req, res) => {
  const hook = db.prepare('SELECT id FROM webhooks WHERE id = ?').get(parseInt(req.params.id, 10));
  if (!hook) {
    return sendNotFound(res, 'Webhook not found.');
  }
  const rows = db.prepare('SELECT * FROM webhook_deliveries WHERE webhook_id = ? ORDER BY id DESC LIMIT 100').all(hook.id);
  res.json({ deliveries: rows });
});

module.exports = router;
