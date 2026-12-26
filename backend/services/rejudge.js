// services/rejudge.js —— 批量重判
//
// 一期边界（路线图明确要求）：
//   - 只改判定与得分展示，**不联动 Rating**（judge/pipeline 通过 isRatingSuppressed 跳过评分与首 AC 占位）。
//   - 复用既有单条重判链路（resetForRejudge + clearDetails + enqueueSubmission），不重写评测内核。
//   - 限速：全局每个 tick（1s）最多投递 1 条，重判风暴不会饿死正常提交队列。
//   - 幂等：rejudge_items 上 UNIQUE(batch_id, submission_id)，重启/重试不会重复计入审计。
//   - 审计：每条保留「旧判定/旧得分 → 新判定/新得分」对照；批次创建时固化榜单快照（解题数/得分），
//     结束后用同一聚合口径重算，输出变化量供人工确认。
//
// 二期（Rating 联动 + 平滑回填）：
//   - 批次结束时生成「Rating 变化量计划」（rating_plan）：按重判造成的「解题状态变化」推演
//     Glicko-2 对局，给出每个受影响用户的 旧 Rating → 新 Rating，**不自动写库**。
//   - 管理员确认后调用 applyRatingPlan 一次性应用；rating_applied_at 非空即幂等，不会重复叠加。
'use strict';

const db = require('../database/db');
const repo = require('../repositories/submissions');
const ratingService = require('./rating');
const { logInfo, logWarn } = require('../utils/logger');

// 判定中的提交不参与重判挑选（等这一轮结束后再手动/下一批次处理）
const ACTIVE_STATUSES = ['pending', 'pending_rejudge', 'pending_review', 'running', 'compiling', 'judging'];
const MAX_BATCH_SIZE = 2000;
const TICK_MS = 1000;

let timer = null;

function scopeClause(scope, ids) {
  if (scope === 'contest') {
    return { sql: 's.exam_id IS NULL AND s.problem_id IN (SELECT problem_id FROM contest_problems WHERE contest_id = ?)', params: [ids.contestId] };
  }
  if (scope === 'user') {
    return { sql: 's.exam_id IS NULL AND s.user_id = ?', params: [ids.userId] };
  }
  return { sql: 's.exam_id IS NULL AND s.problem_id = ?', params: [ids.problemId] };
}

function normalizeScopePayload(body) {
  const scope = String((body && body.scope) || 'problem');
  if (!['problem', 'contest', 'user'].includes(scope)) {
    return { ok: false, message: 'scope 必须是 problem / contest / user。' };
  }
  const toInt = v => (v === undefined || v === null || v === '' ? null : Number(v));
  const ids = { problemId: toInt(body.problem_id), contestId: toInt(body.contest_id), userId: toInt(body.user_id) };
  const need = scope === 'problem' ? 'problem_id' : (scope === 'contest' ? 'contest_id' : 'user_id');
  const val = scope === 'problem' ? ids.problemId : (scope === 'contest' ? ids.contestId : ids.userId);
  if (!Number.isInteger(val) || val <= 0) {
    return { ok: false, message: `${need} 必须是正整数。` };
  }
  if (scope === 'problem' && !db.prepare('SELECT id FROM problems WHERE id = ?').get(val)) {
    return { ok: false, message: '题目不存在。' };
  }
  if (scope === 'contest' && !db.prepare('SELECT id FROM contests WHERE id = ?').get(val)) {
    return { ok: false, message: '比赛不存在。' };
  }
  if (scope === 'user' && !db.prepare('SELECT id FROM users WHERE id = ?').get(val)) {
    return { ok: false, message: '用户不存在。' };
  }
  return { ok: true, scope, ...ids };
}

// 榜单快照口径：按用户聚合「通过题数 + 通过题得分」（不含考试提交）
function computeSnapshot(scope, ids) {
  const { sql, params } = scopeClause(scope, ids);
  const rows = db.prepare(`
    SELECT s.user_id,
           SUM(CASE WHEN s.status = 'accepted' THEN 1 ELSE 0 END) AS solved,
           SUM(CASE WHEN s.status = 'accepted' THEN s.score ELSE 0 END) AS score
    FROM submissions s
    WHERE ${sql} AND s.status NOT IN (${ACTIVE_STATUSES.map(() => '?').join(',')})
    GROUP BY s.user_id
  `).all(...params, ...ACTIVE_STATUSES);

  const sorted = pickOrder(rows);
  const users = {};
  for (const r of sorted) {
    users[String(r.user_id)] = { rank: r.rank, solved: Number(r.solved) || 0, score: Number(r.score) || 0 };
  }
  return { at: new Date().toISOString(), users };
}

// 排序：通过题数降序 → 得分降序 → user_id 升序（保证同分并列时稳定）
function pickOrder(rows) {
  const sorted = [...rows].sort((a, b) =>
    (Number(b.solved) - Number(a.solved)) ||
    (Number(b.score) - Number(a.score)) ||
    (Number(a.user_id) - Number(b.user_id)));
  return sorted.map((r, i) => ({ ...r, rank: i + 1 }));
}

function pickSubmissions(scope, ids) {
  const { sql, params } = scopeClause(scope, ids);
  return db.prepare(`
    SELECT s.id, s.user_id, s.problem_id, s.status, s.score
    FROM submissions s
    WHERE ${sql} AND s.status NOT IN (${ACTIVE_STATUSES.map(() => '?').join(',')})
    ORDER BY s.id
  `).all(...params, ...ACTIVE_STATUSES);
}

function previewBatch(input) {
  const norm = normalizeScopePayload(input || {});
  if (!norm.ok) return norm;
  const rows = pickSubmissions(norm.scope, norm);
  return {
    ok: true,
    count: rows.length,
    over_limit: rows.length > MAX_BATCH_SIZE,
    max_batch_size: MAX_BATCH_SIZE,
    sample: rows.slice(0, 10).map(r => ({ id: r.id, user_id: r.user_id, problem_id: r.problem_id, status: r.status }))
  };
}

function createBatch(input, createdBy) {
  const norm = normalizeScopePayload(input || {});
  if (!norm.ok) return norm;
  const rows = pickSubmissions(norm.scope, norm);
  if (rows.length === 0) {
    return { ok: false, message: '没有符合条件的提交（判定中的提交不会被纳入）。' };
  }
  if (rows.length > MAX_BATCH_SIZE) {
    return { ok: false, message: `单批次最多 ${MAX_BATCH_SIZE} 条提交，请缩小筛选范围。` };
  }

  const snapshot = computeSnapshot(norm.scope, norm);
  const batch = db.prepare(`INSERT INTO rejudge_batches (scope, problem_id, contest_id, user_id, status, total, snapshot, created_by)
    VALUES (?, ?, ?, ?, 'running', ?, ?, ?)`)
    .run(norm.scope, norm.problemId, norm.contestId, norm.userId, rows.length, JSON.stringify(snapshot), createdBy || null);
  const batchId = Number(batch.lastInsertRowid);

  const ins = db.prepare(`INSERT OR IGNORE INTO rejudge_items (batch_id, submission_id, old_status, old_score, state)
    VALUES (?, ?, ?, ?, 'pending')`);
  for (const r of rows) ins.run(batchId, r.id, r.status || '', Number(r.score) || 0);

  startWorker();
  logInfo('REJUDGE', `批次 ${batchId} 已创建: scope=${norm.scope} total=${rows.length}`);
  return { ok: true, batch_id: batchId, total: rows.length, snapshot };
}

function getBatch(id) {
  return db.prepare('SELECT * FROM rejudge_batches WHERE id = ?').get(id);
}

function listBatches(page = 1, limit = 20) {
  const total = db.prepare('SELECT COUNT(*) AS c FROM rejudge_batches').get().c;
  const rows = db.prepare('SELECT * FROM rejudge_batches ORDER BY id DESC LIMIT ? OFFSET ?')
    .all(limit, (page - 1) * limit);
  return { total, batches: rows };
}

function getItems(batchId, page = 1, limit = 50) {
  const total = db.prepare('SELECT COUNT(*) AS c FROM rejudge_items WHERE batch_id = ?').get(batchId).c;
  const items = db.prepare(`
    SELECT ri.*, s.user_id, s.problem_id, u.username, p.title AS problem_title
    FROM rejudge_items ri
    LEFT JOIN submissions s ON s.id = ri.submission_id
    LEFT JOIN users u ON u.id = s.user_id
    LEFT JOIN problems p ON p.id = s.problem_id
    WHERE ri.batch_id = ?
    ORDER BY ri.id
    LIMIT ? OFFSET ?
  `).all(batchId, limit, (page - 1) * limit);
  return { total, items };
}

function cancelBatch(id) {
  const batch = getBatch(id);
  if (!batch) return { ok: false, message: '批次不存在。' };
  if (batch.status !== 'running') return { ok: false, message: '批次已结束，无法取消。' };
  db.prepare("UPDATE rejudge_batches SET status = 'cancelled', finished_at = datetime('now') WHERE id = ?").run(id);
  // 未投递的条目不再执行；已投递的（queued）会自然判完并回填结果
  db.prepare("UPDATE rejudge_items SET state = 'failed', updated_at = datetime('now') WHERE batch_id = ? AND state = 'pending'").run(id);
  logInfo('REJUDGE', `批次 ${id} 已取消`);
  return { ok: true };
}

// 批次结算时是否需要抑制 Rating：judge/pipeline 在判题结束时调用
function isRatingSuppressed(submissionId) {
  try {
    return !!db.prepare(`
      SELECT 1 FROM rejudge_items ri
      JOIN rejudge_batches rb ON rb.id = ri.batch_id
      WHERE ri.submission_id = ? AND rb.status = 'running' AND ri.state IN ('pending', 'queued')
      LIMIT 1
    `).get(submissionId);
  } catch {
    return false;
  }
}

// 榜单变化量：创建时快照 vs 当前重算（一期只做展示与人工确认，不写回任何分数）
function diffBatch(id) {
  const batch = getBatch(id);
  if (!batch) return { ok: false, message: '批次不存在。' };
  let before = {};
  try { before = JSON.parse(batch.snapshot || '{}'); } catch { /* 快照损坏时按空快照处理 */ }
  const beforeUsers = (before && before.users) || {};
  const after = computeSnapshot(batch.scope, {
    problemId: batch.problem_id,
    contestId: batch.contest_id,
    userId: batch.user_id
  });
  const afterUsers = after.users || {};

  const userIds = new Set([...Object.keys(beforeUsers), ...Object.keys(afterUsers)]);
  const names = new Map();
  for (const uid of userIds) {
    const u = db.prepare('SELECT username FROM users WHERE id = ?').get(uid);
    names.set(uid, u ? u.username : `#${uid}`);
  }

  const rows = [];
  for (const uid of userIds) {
    const b = beforeUsers[uid] || { rank: null, solved: 0, score: 0 };
    const a = afterUsers[uid] || { rank: null, solved: 0, score: 0 };
    if (b.rank === a.rank && b.solved === a.solved && b.score === a.score) continue;
    rows.push({
      user_id: Number(uid),
      username: names.get(uid),
      before: b,
      after: a,
      delta: {
        rank: (b.rank === null || a.rank === null) ? null : b.rank - a.rank,
        solved: a.solved - b.solved,
        score: a.score - b.score
      }
    });
  }
  rows.sort((x, y) => Math.abs(y.delta.solved) - Math.abs(x.delta.solved)
    || Math.abs(y.delta.score) - Math.abs(x.delta.score));
  return { ok: true, batch_id: batch.id, status: batch.status, snapshot_at: before.at || null, rows, changed: rows.length };
}

// ── Rating 变化量计划（二期：重判 → 人工确认 → 应用，不静默回填）──
//
// 一期重判不写 Rating。二期在批次结束后推断「重判把哪些 (用户, 题目) 的解题状态改写了」：
//   - 旧判定非 AC、新判定 AC → 该题由未解变已解（一场胜局）
//   - 旧判定 AC、新判定非 AC → 该题由已解变未解（一场负局）
// 以「非本批次的 AC 提交」为基准，避免与尚未重判的其它提交重复计数；同一 (用户, 题目) 只算一次。
// 对每个受影响的用户，从当前 Rating 起在内存里顺序回放这些对局，得到推演后的 Rating。
function computeRatingPlan(batchId) {
  const batch = getBatch(batchId);
  if (!batch) return { ok: false, message: '批次不存在。' };
  if (batch.rating_applied_at) return { ok: false, applied: true, message: 'Rating 回填已应用，不能重复生成。' };

  const items = db.prepare(`
    SELECT ri.submission_id, ri.old_status, ri.new_status, s.user_id, s.problem_id
    FROM rejudge_items ri
    JOIN submissions s ON s.id = ri.submission_id
    WHERE ri.batch_id = ? AND ri.state = 'done'
  `).all(batchId);

  // 按 (用户, 题目) 归并，记录旧/新判定中是否出现过 accepted
  const pairs = new Map();
  for (const it of items) {
    const key = `${it.user_id}:${it.problem_id}`;
    if (!pairs.has(key)) {
      pairs.set(key, { user_id: it.user_id, problem_id: it.problem_id, oldAccepted: false, newAccepted: false, ids: [] });
    }
    const p = pairs.get(key);
    p.ids.push(it.submission_id);
    if (it.old_status === 'accepted') p.oldAccepted = true;
    if (it.new_status === 'accepted') p.newAccepted = true;
  }

  const eventsByUser = new Map();
  for (const p of pairs.values()) {
    const ph = p.ids.map(() => '?').join(',');
    const nonBatch = db.prepare(`SELECT COUNT(*) AS c FROM submissions
      WHERE user_id = ? AND problem_id = ? AND status = 'accepted' AND id NOT IN (${ph})`)
      .get(p.user_id, p.problem_id, ...p.ids).c;
    const oldSolved = p.oldAccepted || nonBatch > 0;
    const newSolved = p.newAccepted || nonBatch > 0;
    if (oldSolved === newSolved) continue; // 解题状态没变，不触发 Rating
    const prob = db.prepare('SELECT difficulty FROM problems WHERE id = ?').get(p.problem_id);
    if (!eventsByUser.has(p.user_id)) eventsByUser.set(p.user_id, []);
    eventsByUser.get(p.user_id).push({
      problem_id: p.problem_id,
      difficulty: prob ? Number(prob.difficulty) || 0 : 0,
      win: newSolved
    });
  }

  const users = [];
  for (const [userId, events] of eventsByUser) {
    events.sort((a, b) => a.problem_id - b.problem_id);
    const before = ratingService.getPlayer(userId);
    if (!before) continue;
    const after = ratingService.simulateEvents(before, events);
    const u = db.prepare('SELECT username FROM users WHERE id = ?').get(userId);
    const beforeR = ratingService.roundPlayer(before);
    const afterR = ratingService.roundPlayer(after);
    users.push({
      user_id: userId,
      username: u ? u.username : `#${userId}`,
      before: beforeR,
      after: afterR,
      delta: { rating: afterR.rating - beforeR.rating },
      events
    });
  }
  users.sort((a, b) => Math.abs(b.delta.rating) - Math.abs(a.delta.rating));
  return { ok: true, at: new Date().toISOString(), users };
}

// 读取已持久化的计划；没有则现场推演（兼容一期遗留批次）
function getRatingPlan(id) {
  const batch = getBatch(id);
  if (!batch) return { ok: false, message: '批次不存在。' };
  let plan = null;
  if (batch.rating_plan) {
    try { plan = JSON.parse(batch.rating_plan); } catch { plan = null; }
  }
  if (!plan) {
    const gen = computeRatingPlan(id);
    if (!gen.ok) {
      if (gen.applied) return { ok: true, applied: true, batch_id: batch.id, users: [], changed: 0 };
      return gen;
    }
    plan = { at: gen.at, users: gen.users };
  }
  const users = plan.users || [];
  return {
    ok: true,
    batch_id: batch.id,
    status: batch.status,
    snapshot_at: plan.at || null,
    applied: !!batch.rating_applied_at,
    applied_at: batch.rating_applied_at || null,
    rows: users,
    changed: users.length
  };
}

// 应用时对齐 first_accepted 占位：Rating 计划按「解题状态」推演，但只要真正提交一次 AC，
// judge/pipeline 就会靠 first_accepted 原子占位再触发一次 Glicko-2。若这里不同步，等到用户下次
// 正常 AC 时会重复计分。因此应用时：
//   - 胜局：确保该 (用户, 题目) 恰有一条 AC 提交带 first_accepted=1；
//   - 负局：该 (用户, 题目) 已无 AC，清空残留的 first_accepted=1（允许日后重新解题再计分）。
function reconcileFirstAccepted(userId, problemId, solved) {
  if (solved) {
    const has = db.prepare("SELECT 1 FROM submissions WHERE user_id = ? AND problem_id = ? AND status = 'accepted' AND first_accepted = 1 LIMIT 1")
      .get(userId, problemId);
    if (has) return;
    const cand = db.prepare("SELECT id FROM submissions WHERE user_id = ? AND problem_id = ? AND status = 'accepted' ORDER BY id LIMIT 1")
      .get(userId, problemId);
    if (cand) db.prepare('UPDATE submissions SET first_accepted = 1 WHERE id = ?').run(cand.id);
  } else {
    db.prepare("UPDATE submissions SET first_accepted = 0 WHERE user_id = ? AND problem_id = ? AND first_accepted = 1")
      .run(userId, problemId);
  }
}

// 应用 Rating 变化量：整批一次性写入，事务保证原子；已应用则幂等拒绝。
// 关键：应用时按当前库状态「重新推演」而不是照搬旧计划——若批次结束后用户又产生了新的 AC，
// 该题已不再是「状态翻转」，重新推演会自然剔除，避免重复计分。
function applyRatingPlan(id, operatorName) {
  const batch = getBatch(id);
  if (!batch) return { ok: false, message: '批次不存在。' };
  if (batch.status !== 'done') return { ok: false, message: '仅已完成的批次可以应用 Rating 回填。' };
  if (batch.rating_applied_at) {
    return { ok: false, applied: true, message: `Rating 回填已于 ${batch.rating_applied_at} 应用。` };
  }
  const fresh = computeRatingPlan(id);
  if (!fresh.ok) return fresh;
  const users = fresh.users || [];
  const planJson = JSON.stringify({ at: fresh.at, users });

  try {
    db.exec('BEGIN');
    for (const u of users) {
      ratingService.writePlayer(u.user_id, {
        rating: u.after.rating,
        deviation: u.after.deviation,
        volatility: u.after.volatility
      });
      for (const ev of u.events || []) reconcileFirstAccepted(u.user_id, ev.problem_id, ev.win);
    }
    db.prepare("UPDATE rejudge_batches SET rating_plan = ?, rating_applied_at = datetime('now') WHERE id = ?")
      .run(planJson, id);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 回滚失败不掩盖原始错误 */ }
    throw e;
  }
  logInfo('REJUDGE', `批次 ${id} Rating 回填已应用: users=${users.length} operator=${operatorName || 'n/a'}`);
  return { ok: true, applied_count: users.length, users };
}

// ── 低优先级重判调度 ──
function tick() {
  try {
    // 1) 回填已判完的条目（按提交的最终状态收敛，兼容远端评测机）
    const queued = db.prepare("SELECT * FROM rejudge_items WHERE state = 'queued'").all();
    for (const item of queued) {
      const sub = db.prepare('SELECT status, score FROM submissions WHERE id = ?').get(item.submission_id);
      if (!sub) {
        db.prepare("UPDATE rejudge_items SET state = 'failed', updated_at = datetime('now') WHERE id = ?").run(item.id);
        continue;
      }
      if (ACTIVE_STATUSES.includes(sub.status)) continue;
      db.prepare(`UPDATE rejudge_items SET state = 'done', new_status = ?, new_score = ?, updated_at = datetime('now') WHERE id = ?`)
        .run(sub.status, Number(sub.score) || 0, item.id);
      db.prepare('UPDATE rejudge_batches SET finished = finished + 1 WHERE id = ?').run(item.batch_id);
    }

    // 2) 为运行中的批次投递下一条（全局每 tick 最多 1 条，天然限速）
    const runningBatches = db.prepare("SELECT * FROM rejudge_batches WHERE status = 'running' ORDER BY id").all();
    for (const batch of runningBatches) {
      const pending = db.prepare("SELECT * FROM rejudge_items WHERE batch_id = ? AND state = 'pending' ORDER BY id LIMIT 1").get(batch.id);
      if (pending) {
        const sub = db.prepare('SELECT id, status FROM submissions WHERE id = ?').get(pending.submission_id);
        if (!sub) {
          db.prepare("UPDATE rejudge_items SET state = 'failed', updated_at = datetime('now') WHERE id = ?").run(pending.id);
        } else if (!ACTIVE_STATUSES.includes(sub.status)) {
          repo.resetForRejudge(sub.id);
          repo.clearDetails(sub.id);
          db.prepare("UPDATE rejudge_items SET state = 'queued', updated_at = datetime('now') WHERE id = ?").run(pending.id);
          require('./judge/queue').enqueueSubmission(sub.id, sub.status);
          break; // 本 tick 不再投递其它批次
        }
      }
      // 3) 收敛批次状态：没有 pending/queued 即视为完成
      const left = db.prepare("SELECT COUNT(*) AS c FROM rejudge_items WHERE batch_id = ? AND state IN ('pending', 'queued')").get(batch.id).c;
      if (left === 0) {
        db.prepare("UPDATE rejudge_batches SET status = 'done', finished_at = datetime('now') WHERE id = ?").run(batch.id);
        // 二期：结算时固化 Rating 变化量计划（不写库，等管理员确认后应用）
        if (!batch.rating_applied_at && !batch.rating_plan) {
          try {
            const plan = computeRatingPlan(batch.id);
            if (plan.ok) {
              db.prepare('UPDATE rejudge_batches SET rating_plan = ? WHERE id = ?')
                .run(JSON.stringify({ at: plan.at, users: plan.users }), batch.id);
            }
          } catch (e) {
            logWarn('REJUDGE', `批次 ${batch.id} Rating 变化量生成失败: ${e && e.message}`);
          }
        }
        logInfo('REJUDGE', `批次 ${batch.id} 已完成`);
      }
    }
  } catch (e) {
    logWarn('REJUDGE', `重判调度失败: ${e && e.message}`);
  }
}

function startWorker() {
  if (timer) return;
  timer = setInterval(tick, TICK_MS);
  timer.unref?.();
}

function stopWorker() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = {
  MAX_BATCH_SIZE,
  previewBatch,
  createBatch,
  getBatch,
  listBatches,
  getItems,
  cancelBatch,
  diffBatch,
  computeRatingPlan,
  getRatingPlan,
  applyRatingPlan,
  isRatingSuppressed,
  startWorker,
  stopWorker,
  tick
};
