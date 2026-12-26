// utils/standings.js ——「每题最佳成绩排行榜」共享组装逻辑（纯函数：结果行 → 榜单结构，无路由/DB 依赖）
//
// 使用方（原三处各自维护一份雷同的榜单构建逻辑，已合并到本模块）：
//   1. routes/contests.js          GET /api/v1/contests/:id/leaderboard       —— 多人榜 + 封榜时间窗
//   2. routes/virtual-contests.js  GET /api/v1/virtual-contests/:id/ranking   —— 单人榜（只返回自己）
//   3. routes/exams/leaderboard.js GET /api/v1/exams/:id/leaderboard          —— 每人最佳一次交卷 + 封榜
//
// 三处差异（字段名、封榜行为、额外字段）由调用方传参保留，本模块不强行抹平：
//   - 封榜：比赛榜与考试榜都在 SQL 层截断提交（contests 拼时间窗、exams 走 utils/examWindow），
//     本模块只负责产出带封榜状态的榜单外壳占位（无数据时 leaderboard 为空）
//   - 每题明细只存在于比赛榜与虚拟榜（{ score, time_used, status }）；
//     考试榜按人取最佳一次整行（{ total_score, max_score, attempts, status, submitted_at }）
//   - SQL 查询仍留在各 repositories 中原样不动，这里只做「结果行 → 榜单结构」的 JS 组装

// 比较两条「每题成绩」谁更优：AC 优先 → 同 AC 比分数 → 同分数比用时，
// 防止 AC 被同分更快的 WA 顶成 0 分
function betterThan(cur, next) {
  if (!cur) return true;
  const curAc = cur.status === 'accepted';
  const nextAc = next.status === 'accepted';
  return (nextAc && !curAc) ||
    (nextAc === curAc && (next.score > cur.score || (next.score === cur.score && next.time_used < cur.time_used)));
}

// 把一条提交并入「每题最佳成绩」映射：
function applyBest(problems, s) {
  if (betterThan(problems[s.problem_id], s)) {
    problems[s.problem_id] = { score: s.score, time_used: s.time_used, status: s.status };
  }
}

// 合并两支「每题最佳成绩」映射（组队榜：队伍内各成员逐题择优），不改动 source
function mergeBest(target, source) {
  for (const pid of Object.keys(source)) {
    if (betterThan(target[pid], source[pid])) target[pid] = { ...source[pid] };
  }
  return target;
}

// 单个用户：submissions 聚合行 → problems[problem_id] = { score, time_used, status }（虚拟比赛榜用）
function buildProblemMap(rows) {
  const problems = {};
  for (const s of rows) {
    applyBest(problems, s);
  }
  return problems;
}

// 多个用户：按 user_id 分组（比赛榜用），每行含 user_id/username/nickname 与该用户的 problems 映射
function buildUserProblemMap(rows) {
  const userMap = {};
  for (const s of rows) {
    if (!userMap[s.user_id]) {
      userMap[s.user_id] = { user_id: s.user_id, username: s.username, nickname: s.nickname, total_score: 0, total_time: 0, problems: {} };
    }
    applyBest(userMap[s.user_id].problems, s);
  }
  return userMap;
}

// 总分/总用时只累计已 AC 的题目（未通过的题不计入名次）
function acceptedTotals(problems, problemIds) {
  let total_score = 0;
  let total_time = 0;
  for (const pid of problemIds) {
    const p = problems[pid];
    if (p && p.status === 'accepted') {
      total_score += p.score;
      total_time += p.time_used;
    }
  }
  return { total_score, total_time };
}

// ── 赛制细分（第 6 项）：ACM 罚时 / OI 总分 ──

// SQLite 的 created_at 是 UTC 文本 'YYYY-MM-DD HH:MM:SS'
function sqliteUtcMs(text) {
  if (!text) return 0;
  const t = Date.parse(String(text).replace(' ', 'T') + 'Z');
  return Number.isFinite(t) ? t : 0;
}

// 比赛榜的每题单元：比 buildProblemMap 多记录「错误提交次数 / 首 AC 时刻 / 罚时」，
// 并按渐进放题时间过滤掉未解锁题目的提交。releaseAt[problem_id] 为解锁的 UTC 毫秒。
function buildContestUserMap(rows, { startMs = 0, penaltyMinutes = 20, releaseAt = {} } = {}) {
  const userMap = {};
  // 必须按时间顺序归并：罚时依赖「AC 之前有多少次错交」，SQL 返回顺序不保证按时间
  const ordered = [...rows].sort((x, y) =>
    String(x.created_at || '').localeCompare(String(y.created_at || '')) || ((Number(x.id) || 0) - (Number(y.id) || 0)));
  for (const s of ordered) {
    const release = releaseAt[s.problem_id] || 0;
    if (release > 0 && s.created_at && sqliteUtcMs(s.created_at) < release) continue;
    if (!userMap[s.user_id]) {
      userMap[s.user_id] = { user_id: s.user_id, username: s.username, nickname: s.nickname, problems: {} };
    }
    const problems = userMap[s.user_id].problems;
    const cell = problems[s.problem_id] || (problems[s.problem_id] = {
      score: 0, time_used: 0, status: '', accepted: false, attempts: 0, accepted_at: 0, penalty: 0
    });

    if (s.status === 'accepted') {
      const acMin = Math.max(0, Math.round((sqliteUtcMs(s.created_at) - startMs) / 60000));
      if (!cell.accepted) {
        cell.accepted = true;
        cell.status = 'accepted';
        cell.score = s.score;
        cell.time_used = s.time_used;
        cell.accepted_at = acMin;
        cell.penalty = acMin + cell.attempts * penaltyMinutes;
      } else if (s.score > cell.score || (s.score === cell.score && s.time_used < cell.time_used)) {
        cell.score = s.score;
        cell.time_used = s.time_used;
        cell.penalty = Math.min(cell.penalty, acMin + cell.attempts * penaltyMinutes);
      }
    } else {
      cell.attempts += 1;
      if (!cell.accepted && (s.score > cell.score || (s.score === cell.score && s.time_used < cell.time_used))) {
        cell.score = s.score;
        cell.time_used = s.time_used;
        cell.status = s.status;
      }
    }
  }
  return userMap;
}

// 赛制相关的合计：OI 累计每题得分（含部分分），ACM 只算 AC 题并累计罚时
function contestTotals(problems, problemIds, mode = 'acm') {
  let total_score = 0;
  let total_time = 0;
  let solved = 0;
  let penalty = 0;
  for (const pid of problemIds) {
    const c = problems[pid];
    if (!c) continue;
    if (mode === 'oi') {
      total_score += Number(c.score) || 0;
      total_time += Number(c.time_used) || 0;
      if (c.accepted) solved += 1;
    } else if (c.accepted) {
      total_score += Number(c.score) || 0;
      total_time += Number(c.time_used) || 0;
      solved += 1;
      penalty += Number(c.penalty) || 0;
    }
  }
  return { total_score, total_time, solved, penalty };
}

// 比赛榜排序：ACM = 解题数降序 → 罚时升序 → 用时升序；OI = 总分降序 → 用时升序
function compareContestEntries(mode) {
  return (a, b) => {
    if (mode === 'oi') {
      return (b.total_score - a.total_score) || (a.total_time - b.total_time) || (a.user_id - b.user_id);
    }
    return (b.solved - a.solved) || (a.penalty - b.penalty) || (a.total_time - b.total_time) || (a.user_id - b.user_id);
  };
}

// 每人取最佳一次交卷记录：分数降序，同分先交卷者靠前（考试榜用）
function pickBestAttempts(rows) {
  const best = new Map();
  for (const r of rows) {
    const cur = best.get(r.user_id);
    if (!cur || r.total_score > cur.total_score ||
        (r.total_score === cur.total_score && String(r.submitted_at) < String(cur.submitted_at))) {
      best.set(r.user_id, r);
    }
  }
  return best;
}

// 榜单通用排序：总分降序，同分再走 tieBreak（比赛比用时升序，考试比交卷时间升序）
function compareByScore(a, b, tieBreak) {
  return (b.total_score - a.total_score) || (tieBreak ? tieBreak(a, b) : 0);
}

// 排序并统一补齐 rank（1 起）。入参不被改动，返回新数组 + 新对象
function buildStandings(entries, compare) {
  const sorted = compare ? [...entries].sort(compare) : [...entries];
  return sorted.map((e, i) => ({ ...e, rank: i + 1 }));
}

// 榜单外壳 { leaderboard, problem_ids, frozen?, freeze_at? }（contests 与 virtual-contests 共用）：
// 封榜占位（空榜 + 封榜状态）与正常响应共用同一形状；无封榜概念的调用方不传 frozen/freeze_at，
// 这两个键不会写入对象；exams 响应字段不同，外壳仍由其自行组装。
function standingsPayload({ leaderboard = [], problem_ids = [], frozen, freeze_at }) {
  const payload = { leaderboard, problem_ids };
  if (frozen !== undefined) payload.frozen = frozen;
  if (freeze_at !== undefined) payload.freeze_at = freeze_at;
  return payload;
}

module.exports = {
  buildProblemMap,
  buildUserProblemMap,
  buildContestUserMap,
  contestTotals,
  compareContestEntries,
  mergeBest,
  acceptedTotals,
  pickBestAttempts,
  compareByScore,
  buildStandings,
  standingsPayload
};
