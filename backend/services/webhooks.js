// services/webhooks.js —— 第 5 期第 29 项：Webhook 订阅与投递
// - 管理员在后台配置订阅（URL + 事件白名单 + 签名密钥）
// - 事件发生时以 JSON POST 投递，带 HMAC-SHA256 签名头，接收方可校验来源
// - 投递失败自动重试一次，并按订阅记录投递历史与失败计数
const crypto = require('crypto');
const db = require('../database/db');
const { logInfo, logWarn } = require('../utils/logger');
const { sanitizeLog } = require('../utils/securityHelpers');

// 事件白名单：新增事件时同步文档（docs/api/APIuse.md）与前台勾选项
const EVENTS = [
  { key: 'submission.judged', label: '评测完成' },
  { key: 'user.registered', label: '用户注册' },
  { key: 'user.deleted', label: '账号注销/删除' },
  { key: 'content.reported', label: '内容被举报' },
  { key: 'system.alert', label: '系统告警' }
];
const EVENT_KEYS = EVENTS.map(e => e.key);

const DELIVERY_TIMEOUT_MS = 5000;
const MAX_PAYLOAD_BYTES = 64 * 1024;
const MAX_DELIVERIES_PER_HOOK = 100;

function parseEvents(raw) {
  try {
    const arr = JSON.parse(raw || '[]');
    return Array.isArray(arr) ? arr.filter(e => EVENT_KEYS.includes(e)) : [];
  } catch {
    return [];
  }
}

function normalizeEvents(input) {
  const arr = Array.isArray(input) ? input : [];
  return [...new Set(arr.map(String).filter(e => EVENT_KEYS.includes(e)))];
}

function sign(secret, body) {
  return 'sha256=' + crypto.createHmac('sha256', String(secret || '')).update(body).digest('hex');
}

function listEnabledHooks(event) {
  return db.prepare('SELECT * FROM webhooks WHERE enabled = 1 ORDER BY id ASC').all()
    .filter(h => parseEvents(h.events).includes(event));
}

function recordDelivery(webhookId, event, payload, statusCode, success, error, attempts) {
  db.prepare(`
    INSERT INTO webhook_deliveries (webhook_id, event, payload, status_code, success, error, attempts)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(webhookId, event, payload, statusCode, success ? 1 : 0, String(error || '').slice(0, 500), attempts);
  db.prepare(`
    UPDATE webhooks SET last_status = ?, last_delivery_at = datetime('now'),
      failure_count = CASE WHEN ? THEN 0 ELSE failure_count + 1 END,
      updated_at = datetime('now')
    WHERE id = ?
  `).run(statusCode, success ? 1 : 0, webhookId);
  // 每个订阅只保留最近 100 条投递记录，防止表无限膨胀
  db.prepare(`
    DELETE FROM webhook_deliveries WHERE webhook_id = ? AND id NOT IN (
      SELECT id FROM webhook_deliveries WHERE webhook_id = ? ORDER BY id DESC LIMIT ?
    )
  `).run(webhookId, webhookId, MAX_DELIVERIES_PER_HOOK);
}

async function postOnce(webhook, event, body) {
  const res = await fetch(webhook.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'NoldOJ-Webhook/1.0',
      'X-NoldOJ-Event': event,
      'X-NoldOJ-Signature': sign(webhook.secret, body)
    },
    body,
    signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS)
  });
  return { status: res.status, ok: res.ok };
}

// 向单个订阅投递（失败重试一次）；返回投递结果，供管理端"测试投递"复用
async function deliverTo(webhook, event, payload) {
  let body = JSON.stringify(payload ?? {});
  if (Buffer.byteLength(body, 'utf8') > MAX_PAYLOAD_BYTES) {
    body = JSON.stringify({ truncated: true, event });
  }
  let attempts = 0;
  let lastStatus = null;
  let lastError = '';
  while (attempts < 2) {
    attempts++;
    try {
      const r = await postOnce(webhook, event, body);
      lastStatus = r.status;
      if (r.ok) {
        recordDelivery(webhook.id, event, body, lastStatus, true, '', attempts);
        return { ok: true, status: lastStatus, attempts };
      }
      lastError = `HTTP ${r.status}`;
    } catch (e) {
      lastError = String(e && e.message ? e.message : e);
    }
    if (attempts < 2) await new Promise(r => setTimeout(r, 1000));
  }
  recordDelivery(webhook.id, event, body, lastStatus, false, lastError, attempts);
  logWarn('WEBHOOK', `投递失败 #${webhook.id} ${sanitizeLog(event)}: ${sanitizeLog(lastError)}`);
  return { ok: false, status: lastStatus, error: lastError, attempts };
}

// 事件分发：向所有订阅该事件的启用 Webhook 并发投递（不阻塞调用方）
function dispatch(event, payload) {
  if (!EVENT_KEYS.includes(event)) return Promise.resolve([]);
  let hooks;
  try {
    hooks = listEnabledHooks(event);
  } catch (e) {
    logWarn('WEBHOOK', `读取订阅失败: ${sanitizeLog(String(e && e.message || e))}`);
    return Promise.resolve([]);
  }
  if (hooks.length === 0) return Promise.resolve([]);
  const jobs = hooks.map(h => deliverTo(h, event, { event, timestamp: new Date().toISOString(), data: payload })
    .catch(e => ({ ok: false, error: String(e && e.message || e) })));
  return Promise.all(jobs).then(results => {
    const ok = results.filter(r => r.ok).length;
    if (ok !== results.length) logWarn('WEBHOOK', `事件 ${sanitizeLog(event)} 投递 ${ok}/${results.length} 成功`);
    else logInfo('WEBHOOK', `事件 ${sanitizeLog(event)} 已投递 ${ok} 个订阅`);
    return results;
  });
}

module.exports = { EVENTS, EVENT_KEYS, dispatch, deliverTo, sign, parseEvents, normalizeEvents, listEnabledHooks };
