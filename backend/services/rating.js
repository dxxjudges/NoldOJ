// services/rating.js —— Rating 合并层（Glicko-2）
//
// 设计口径（第 2 期批 1）：
//   - 用 Glicko-2 取代历史上「首 AC +10 / CE -2」的固定加减分：只有「用户在某题首次 AC」才触发
//     一次对局（胜），对手是题目本身（按难度映射出的题目 Rating）。CE 不再扣分——Glicko-2 侧重
//     由「解出了多难的题」驱动，而非「编译错了几次」。
//   - 每题对局前后 RD 按 Glicko-2 规则通胀，长期不活跃的用户不确定性自然增长。
//   - 批量重判（一期）通过 pipeline 的 ratingSuppressed 跳过本模块；重判结束后的 Rating 变化
//     由 rejudge 侧生成「变化量计划」，需管理员显式确认后才写入（不静默回填）。
'use strict';

const db = require('../database/db');
const glicko2 = require('../utils/glicko2');

const DEFAULT_RATING = 1500;
const DEFAULT_RD = 350;
const DEFAULT_VOLATILITY = 0.06;
const PROBLEM_RD = 80;      // 题目作为对手的固定 RD（中等置信度）
const PROBLEM_RATING_BASE = 1200;
const PROBLEM_RATING_STEP = 80;

// 难度 → 题目 Rating：d≤0（未设置）取中性 1500；难级越高对手越强，越级 AC 收益越大。
function problemRating(difficulty) {
  const d = Number(difficulty);
  if (!Number.isFinite(d) || d <= 0) return DEFAULT_RATING;
  const r = PROBLEM_RATING_BASE + Math.round(d) * PROBLEM_RATING_STEP;
  return Math.max(800, Math.min(3000, r));
}

function getPlayer(userId) {
  const row = db.prepare('SELECT rating, rating_deviation, rating_volatility FROM users WHERE id = ?').get(userId);
  if (!row) return null;
  const deviation = Number(row.rating_deviation);
  const volatility = Number(row.rating_volatility);
  return {
    rating: Number(row.rating) || DEFAULT_RATING,
    deviation: Number.isFinite(deviation) && deviation > 0 ? deviation : DEFAULT_RD,
    volatility: Number.isFinite(volatility) && volatility > 0 ? volatility : DEFAULT_VOLATILITY
  };
}

function writePlayer(userId, p) {
  db.prepare(`UPDATE users SET rating = ?, rating_deviation = ?, rating_volatility = ?,
    rating_updated_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`)
    .run(Math.round(p.rating), p.deviation, p.volatility, userId);
}

// 单次对局：玩家 vs 题目（固定对手），返回更新后的状态，不落库
function playMatch(player, difficulty, win) {
  const opponent = { rating: problemRating(difficulty), deviation: PROBLEM_RD };
  return glicko2.update(player, opponent, win ? 1 : 0);
}

// 顺序回放一组对局（用于重判 Rating 计划：在内存里推演，不写库）
function simulateEvents(player, events) {
  let p = player;
  for (const ev of events) p = playMatch(p, ev.difficulty, ev.win);
  return p;
}

// 首 AC 落库：返回 { before, after }，失败时抛出由调用方兜底
function onFirstAccepted(userId, problem) {
  const before = getPlayer(userId);
  if (!before) return null;
  const after = playMatch(before, problem && problem.difficulty, true);
  writePlayer(userId, after);
  return { before, after };
}

// 管理端手动覆盖：重置 RD/波动率到默认"新用户"水平，等价于重新评估
function resetDeviation(userId) {
  db.prepare(`UPDATE users SET rating_deviation = ?, rating_volatility = ?,
    rating_updated_at = datetime('now'), updated_at = datetime('now') WHERE id = ?`)
    .run(DEFAULT_RD, DEFAULT_VOLATILITY, userId);
}

function roundPlayer(p) {
  return {
    rating: Math.round(p.rating),
    deviation: Math.round(p.deviation * 100) / 100,
    volatility: Math.round(p.volatility * 1e6) / 1e6
  };
}

module.exports = {
  DEFAULT_RATING,
  DEFAULT_RD,
  DEFAULT_VOLATILITY,
  PROBLEM_RD,
  problemRating,
  getPlayer,
  writePlayer,
  playMatch,
  simulateEvents,
  onFirstAccepted,
  resetDeviation,
  roundPlayer
};
