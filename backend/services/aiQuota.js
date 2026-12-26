// services/aiQuota.js —— AI 功能每日配额（第 3 期第 33 项）
// 口径：
//   · 按 UTC 自然日（YYYY-MM-DD）统计，跨天自动清零；
//   · 默认每日 50 次，config/ai.txt 的 AI_DAILY_QUOTA 可改；0 表示不限量；
//   · AI_QUOTA_HINT/SUMMARY/GRADING/TESTDATA/GENERATE 可按功能单独覆盖（0 亦为不限）；
//   · 仅统计"实际发起调用"的次数：被拒绝的请求不再累加，避免越限越多。
'use strict';

const db = require('../database/db');
const config = require('../config/config');

const FEATURES = ['hint', 'testdata', 'grading', 'summary', 'generate'];
const FEATURE_LABELS = {
  hint: 'AI 思路提示',
  testdata: 'AI 测试数据生成',
  grading: 'AI 主观题批改',
  summary: 'AI 赛后/考后总结',
  generate: 'AI 出题'
};

function currentDay(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

// 某功能当日上限；limit === 0 表示不限量
function getLimits(feature) {
  const quota = (config.ai && config.ai.quota) || {};
  const daily = Number.isInteger(quota.daily) && quota.daily >= 0 ? quota.daily : 50;
  const perFeature = quota.perFeature || {};
  const override = perFeature[feature];
  const limit = Number.isInteger(override) && override >= 0 ? override : daily;
  return { limit };
}

function readCount(userId, feature, day) {
  const row = db.prepare(
    'SELECT count FROM ai_usage WHERE user_id = ? AND feature = ? AND day = ?'
  ).get(Number(userId), feature, day);
  return Number(row && row.count) || 0;
}

function buildResult(feature, day, used, limit) {
  const unlimited = limit === 0;
  return {
    feature,
    label: FEATURE_LABELS[feature] || feature,
    day,
    used,
    limit,
    unlimited,
    remaining: unlimited ? null : Math.max(0, limit - used)
  };
}

// 只读查询（不消耗次数）
function peek(userId, feature, day = currentDay()) {
  const { limit } = getLimits(feature);
  return buildResult(feature, day, readCount(userId, feature, day), limit);
}

// 预留一次用量：未超限时 +1 并返回 allowed=true；超限返回 allowed=false 且不累加
function reserve(userId, feature, day = currentDay()) {
  const { limit } = getLimits(feature);
  const used = readCount(userId, feature, day);
  if (limit !== 0 && used >= limit) {
    return { ...buildResult(feature, day, used, limit), allowed: false };
  }
  db.prepare(`
    INSERT INTO ai_usage (user_id, feature, day, count) VALUES (?, ?, ?, 1)
    ON CONFLICT(user_id, feature, day) DO UPDATE SET count = count + 1
  `).run(Number(userId), feature, day);
  const after = used + 1;
  return { ...buildResult(feature, day, after, limit), allowed: true };
}

// 超限时统一返回 429（各 AI 入口复用，保证响应结构一致）
function sendExceeded(res, result) {
  return res.status(429).json({
    code: 4,
    reason: 'ERR_AI_QUOTA_EXCEEDED',
    message: `今日${result.label}用量已达上限（${result.limit} 次），请明日再试或联系管理员调整配额。`,
    feature: result.feature,
    used: result.used,
    limit: result.limit,
    remaining: 0
  });
}

// 汇总某用户当日各功能用量（GET /users/me/ai-usage）
function getUsage(userId, day = currentDay()) {
  return {
    day,
    features: FEATURES.map(f => peek(userId, f, day))
  };
}

module.exports = {
  FEATURES,
  currentDay,
  getLimits,
  peek,
  reserve,
  sendExceeded,
  getUsage
};
