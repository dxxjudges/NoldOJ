// services/quota.js —— 第 5 期第 29 项：配额分级（按角色配置提交限流）
// 与全局 IP 限流（middleware/ratelimit）互补：这里按"角色 + 用户"维度限制提交频率，
// 便于给不同角色（如普通用户/教师）配置不同配额；0 / 未配置表示不限。
const db = require('../database/db');
const { resolveUserAccess } = require('../utils/permissions');
const { logInfo } = require('../utils/logger');

let cache = null; // { [roleSlug]: { max, windowSeconds } }
const counters = new Map(); // `${roleSlug}:${userId}` -> { windowStart, count }

function loadTiers(force = false) {
  if (cache && !force) return cache;
  const map = {};
  try {
    const rows = db.prepare('SELECT role_slug, submit_max, submit_window_seconds FROM quota_tiers WHERE submit_max > 0').all();
    for (const r of rows) {
      const windowSeconds = Math.max(10, Number(r.submit_window_seconds) || 60);
      map[r.role_slug] = { max: Number(r.submit_max) || 0, windowSeconds };
    }
  } catch {
    // 表未就绪时视为无配额限制
  }
  cache = map;
  return map;
}

function invalidate() {
  cache = null;
}

// 消耗一次配额；返回 { allowed, remaining, retryAfterSeconds }
function consume(userId, roleSlug, now = Date.now()) {
  const tier = loadTiers()[roleSlug];
  if (!tier || tier.max <= 0) return { allowed: true, remaining: Infinity, retryAfterSeconds: 0, unlimited: true };
  const windowMs = tier.windowSeconds * 1000;
  const key = `${roleSlug}:${userId}`;
  let bucket = counters.get(key);
  if (!bucket || now - bucket.windowStart > windowMs) {
    bucket = { windowStart: now, count: 0 };
    counters.set(key, bucket);
  }
  bucket.count++;
  if (bucket.count > tier.max) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((bucket.windowStart + windowMs - now) / 1000)),
      limit: tier.max,
      windowSeconds: tier.windowSeconds
    };
  }
  return { allowed: true, remaining: tier.max - bucket.count, limit: tier.max, windowSeconds: tier.windowSeconds };
}

// 提交接口的配额中间件：按用户当前生效角色取配额
function submitQuotaLimiter(req, res, next) {
  const tiers = loadTiers();
  if (Object.keys(tiers).length === 0) return next();
  let slug = req.user?.role || 'user';
  try {
    slug = resolveUserAccess(req.user).roleInfo.slug || slug;
  } catch {
    // 角色解析失败时退回 users.role
  }
  const result = consume(req.user.id, slug);
  if (!result.allowed) {
    res.set('Retry-After', String(result.retryAfterSeconds));
    return res.status(429).json({
      code: 4,
      reason: 'ERR_QUOTA_EXCEEDED',
      message: `当前角色提交配额已用尽（${result.limit} 次 / ${result.windowSeconds} 秒），请 ${result.retryAfterSeconds} 秒后再试。`
    });
  }
  next();
}

// 清理过期计数桶，避免长期运行时 Map 无限增长
const cleanupTimer = setInterval(() => {
  const now = Date.now();
  const tiers = loadTiers();
  for (const [key, bucket] of counters) {
    const slug = key.slice(0, key.lastIndexOf(':'));
    const windowMs = (tiers[slug]?.windowSeconds || 60) * 1000;
    if (now - bucket.windowStart > windowMs) counters.delete(key);
  }
}, 60000);
if (cleanupTimer.unref) cleanupTimer.unref();

function listTiers() {
  return db.prepare('SELECT * FROM quota_tiers ORDER BY role_slug').all();
}

function upsertTier(roleSlug, submitMax, windowSeconds, note) {
  db.prepare(`
    INSERT INTO quota_tiers (role_slug, submit_max, submit_window_seconds, note, updated_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT(role_slug) DO UPDATE SET
      submit_max = excluded.submit_max,
      submit_window_seconds = excluded.submit_window_seconds,
      note = excluded.note,
      updated_at = datetime('now')
  `).run(roleSlug, submitMax, windowSeconds, note || '');
  invalidate();
  logInfo('QUOTA', `配额分级更新: ${roleSlug} -> ${submitMax} 次 / ${windowSeconds}s`);
}

function deleteTier(roleSlug) {
  const result = db.prepare('DELETE FROM quota_tiers WHERE role_slug = ?').run(roleSlug);
  invalidate();
  return result.changes;
}

module.exports = { loadTiers, invalidate, consume, submitQuotaLimiter, listTiers, upsertTier, deleteTier };
