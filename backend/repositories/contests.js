// repositories/contests.js —— 比赛域数据访问层（P1：db.prepare 不再散落在路由层）
// 含删比赛三连删事务
const db = require('../database/db');

function countList(where, params) {
  return db.prepare(`SELECT COUNT(*) as c FROM contests c ${where}`).get(...params).c;
}

function list(where, params, limit, offset) {
  return db.prepare(`
    SELECT c.*, u.username as creator_name,
      (SELECT COUNT(*) FROM contest_problems WHERE contest_id = c.id) as problem_count
    FROM contests c LEFT JOIN users u ON c.created_by = u.id
    ${where}
    ORDER BY c.id DESC LIMIT ? OFFSET ?
  `).all(...params, limit, offset);
}

function getWithCreator(id) {
  return db.prepare('SELECT c.*, u.username as creator_name FROM contests c LEFT JOIN users u ON c.created_by = u.id WHERE c.id = ?').get(id);
}

function get(id) {
  return db.prepare('SELECT * FROM contests WHERE id = ?').get(id);
}

function findContest(id) {
  return db.prepare('SELECT id FROM contests WHERE id = ?').get(id);
}

function listStaffProblems(contestId) {
  return db.prepare(`
    SELECT cp.sort_order, cp.alias, p.id, p.title, p.time_limit, p.memory_limit, p.is_public
    FROM contest_problems cp JOIN problems p ON cp.problem_id = p.id
    WHERE cp.contest_id = ? ORDER BY cp.sort_order
  `).all(contestId);
}

// hiddenFilter 片段（' AND p.is_hidden = 0' 或空串）由路由层按角色计算
function listProblems(contestId, hiddenFilter) {
  return db.prepare(`
      SELECT cp.sort_order, cp.alias, p.id, p.title, p.time_limit, p.memory_limit
      FROM contest_problems cp JOIN problems p ON cp.problem_id = p.id
      WHERE cp.contest_id = ?${hiddenFilter} ORDER BY cp.sort_order
    `).all(contestId);
}

function countParticipants(contestId) {
  return db.prepare('SELECT COUNT(*) as c FROM contest_participants WHERE contest_id = ?').get(contestId).c;
}

function insert(title, description, start_time, end_time, is_virtual, freeze_minutes, is_hidden, created_by, stats_public = 0, team_mode = 0, max_team_size = 3, scoring_mode = 'acm', penalty_minutes = 20, release_mode = 'all', release_interval_minutes = 0) {
  return db.prepare(`INSERT INTO contests (title, description, start_time, end_time, is_virtual, freeze_minutes, is_hidden, stats_public, team_mode, max_team_size, scoring_mode, penalty_minutes, release_mode, release_interval_minutes, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    title, description, start_time, end_time, is_virtual, freeze_minutes, is_hidden, stats_public ? 1 : 0, team_mode ? 1 : 0, max_team_size,
    scoring_mode, penalty_minutes, release_mode, release_interval_minutes, created_by
  );
}

// 动态 SET 片段由路由层 buildUpdates 生成，此处整体拼接执行
function update(id, u) {
  db.prepare(`UPDATE contests SET ${u.clause} WHERE id = ?`).run(...u.values, id);
}

// 实体可见性（用户组维度）：仅由 routes/_visibility.js 的 PUT 写入，值受 CHECK 约束
// （contests 表无 updated_at 列，故不触碰更新时间）
function setVisibility(id, visibility) {
  db.prepare('UPDATE contests SET visibility = ? WHERE id = ?').run(visibility, id);
}

function findProblem(id) {
  return db.prepare('SELECT id FROM problems WHERE id = ?').get(id);
}

function findContestProblem(contestId, problemId) {
  return db.prepare('SELECT id FROM contest_problems WHERE contest_id = ? AND problem_id = ?').get(contestId, problemId);
}

function maxSortOrder(contestId) {
  return db.prepare('SELECT MAX(sort_order) as m FROM contest_problems WHERE contest_id = ?').get(contestId)?.m || 0;
}

function insertContestProblem(contestId, problemId, sort_order, alias) {
  db.prepare('INSERT INTO contest_problems (contest_id, problem_id, sort_order, alias) VALUES (?, ?, ?, ?)').run(contestId, problemId, sort_order, alias);
}

function deleteContestProblem(contestId, problemId) {
  db.prepare('DELETE FROM contest_problems WHERE contest_id = ? AND problem_id = ?').run(contestId, problemId);
}

// 三张表同生共死：中途失败不得留下"题与人已删、比赛行还在"的残缺比赛
function deleteCascade(contestId) {
  try {
    db.exec('BEGIN');
    db.exec('PRAGMA defer_foreign_keys = ON');
    db.prepare('DELETE FROM contest_problems WHERE contest_id = ?').run(contestId);
    db.prepare('DELETE FROM contest_participants WHERE contest_id = ?').run(contestId);
    db.prepare('DELETE FROM contests WHERE id = ?').run(contestId);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* 回滚失败不掩盖原始错误（外层已 rethrow） */ }
    throw err;
  }
}

function getUser(id) {
  return db.prepare('SELECT id, username FROM users WHERE id = ?').get(id);
}

function findParticipant(contestId, userId) {
  return db.prepare('SELECT id FROM contest_participants WHERE contest_id = ? AND user_id = ?').get(contestId, userId);
}

function inviteParticipant(contestId, userId, invitedBy) {
  db.prepare('INSERT INTO contest_participants (contest_id, user_id, invited_by) VALUES (?, ?, ?)').run(contestId, userId, invitedBy);
}

function joinParticipant(contestId, userId) {
  db.prepare('INSERT INTO contest_participants (contest_id, user_id) VALUES (?, ?)').run(contestId, userId);
}

function listParticipants(contestId) {
  return db.prepare(`
    SELECT cp.user_id, u.username, u.nickname, u.role, cp.joined_at, inv.username as invited_by_name
    FROM contest_participants cp
    LEFT JOIN users u ON cp.user_id = u.id
    LEFT JOIN users inv ON cp.invited_by = inv.id
    WHERE cp.contest_id = ? ORDER BY cp.joined_at
  `).all(contestId);
}

function removeParticipant(contestId, userId) {
  db.prepare('DELETE FROM contest_participants WHERE contest_id = ? AND user_id = ?').run(contestId, userId);
}

// timeFilter 片段与 params（含 problemIds）由路由层按冻结/时间窗拼好后传入
function getLeaderboardSubmissions(problemIds, timeFilter, params) {
  const placeholders = problemIds.map(() => '?').join(',');
  return db.prepare(`
    SELECT s.id, s.user_id, s.problem_id, s.score, s.time_used, s.status, s.created_at, u.username, u.nickname
    FROM submissions s
    LEFT JOIN users u ON s.user_id = u.id
    WHERE s.problem_id IN (${placeholders})
      AND s.status IN ('accepted', 'wrong_answer', 'time_limit_exceeded', 'memory_limit_exceeded', 'runtime_error', 'skipped')
      ${timeFilter}
  `).all(...params);
}

// 第 8 项：比赛回放事件流（比赛时间窗内的有效提交，按发生顺序返回）
function listReplaySubmissions(problemIds, startIso, endIso) {
  if (!Array.isArray(problemIds) || problemIds.length === 0) return [];
  const placeholders = problemIds.map(() => '?').join(',');
  return db.prepare(`
    SELECT s.id, s.user_id, u.username, u.nickname, s.problem_id, s.status, s.score, s.time_used, s.created_at
    FROM submissions s
    LEFT JOIN users u ON u.id = s.user_id
    WHERE s.problem_id IN (${placeholders})
      AND s.exam_id IS NULL AND s.virtual_contest_id IS NULL
      AND s.status NOT IN ('pending','running','compiling','judging','system_error','pending_rejudge','pending_review')
      AND datetime(s.created_at) >= datetime(?) AND datetime(s.created_at) <= datetime(?)
    ORDER BY datetime(s.created_at) ASC, s.id ASC
  `).all(...problemIds, startIso, endIso);
}

function unfreeze(id, unfrozenAt) {  db.prepare("UPDATE contests SET unfrozen = 1, unfrozen_at = ? WHERE id = ?").run(unfrozenAt, id);
}

function listAnnouncements(contestId) {
  return db.prepare(`
    SELECT a.id, a.title, a.content, a.pinned, a.author_id, a.created_at, a.updated_at,
           u.username, u.nickname
    FROM announcements a LEFT JOIN users u ON a.author_id = u.id
    WHERE a.type = 'contest' AND a.contest_id = ?
    ORDER BY a.pinned DESC, a.id DESC
  `).all(contestId);
}

function listProblemIds(contestId) {
  return db.prepare('SELECT problem_id, sort_order FROM contest_problems WHERE contest_id = ? ORDER BY sort_order, problem_id').all(contestId);
}

function countDiscussions(contestId) {
  return db.prepare('SELECT COUNT(*) as c FROM discussions WHERE contest_id = ?').get(contestId).c;
}

function listDiscussions(contestId, limit, offset) {
  return db.prepare(`
    SELECT d.id, d.title, d.is_official, d.pinned, d.locked, d.created_at,
           u.username, u.nickname, u.role,
           (SELECT COUNT(*) FROM discussion_replies WHERE discussion_id = d.id) as reply_count
    FROM discussions d LEFT JOIN users u ON d.author_id = u.id
    WHERE d.contest_id = ?
    ORDER BY d.pinned DESC, d.is_official DESC, d.id DESC
    LIMIT ? OFFSET ?
  `).all(contestId, limit, offset);
}

// ── 比赛组队（team_mode=1 时可用）──
function findUserTeam(contestId, userId) {
  return db.prepare(`
    SELECT t.* FROM contest_teams t
    JOIN contest_team_members m ON m.team_id = t.id
    WHERE m.contest_id = ? AND m.user_id = ?
  `).get(contestId, userId);
}

function findTeamById(teamId) {
  return db.prepare('SELECT * FROM contest_teams WHERE id = ?').get(teamId);
}

function findTeamByName(contestId, name) {
  return db.prepare('SELECT id FROM contest_teams WHERE contest_id = ? AND name = ?').get(contestId, name);
}

function findTeamByCode(inviteCode) {
  return db.prepare('SELECT * FROM contest_teams WHERE invite_code = ?').get(inviteCode);
}

function insertTeam(contestId, name, inviteCode, ownerId) {
  return db.prepare('INSERT INTO contest_teams (contest_id, name, invite_code, owner_id) VALUES (?, ?, ?, ?)')
    .run(contestId, name, inviteCode, ownerId);
}

function deleteTeam(teamId) {
  db.prepare('DELETE FROM contest_teams WHERE id = ?').run(teamId);
}

function countTeamMembers(teamId) {
  return db.prepare('SELECT COUNT(*) as c FROM contest_team_members WHERE team_id = ?').get(teamId).c;
}

function addTeamMember(teamId, contestId, userId) {
  db.prepare('INSERT INTO contest_team_members (team_id, contest_id, user_id) VALUES (?, ?, ?)').run(teamId, contestId, userId);
}

function removeTeamMember(contestId, userId) {
  db.prepare('DELETE FROM contest_team_members WHERE contest_id = ? AND user_id = ?').run(contestId, userId);
}

function teamMembers(teamId) {
  return db.prepare(`
    SELECT m.user_id, m.joined_at, u.username, u.nickname, u.role
    FROM contest_team_members m LEFT JOIN users u ON u.id = m.user_id
    WHERE m.team_id = ? ORDER BY m.joined_at, m.user_id
  `).all(teamId);
}

function listTeams(contestId) {
  return db.prepare(`
    SELECT t.id, t.name, t.invite_code, t.owner_id, t.created_at,
      (SELECT COUNT(*) FROM contest_team_members m WHERE m.team_id = t.id) as member_count
    FROM contest_teams t WHERE t.contest_id = ? ORDER BY t.id
  `).all(contestId);
}

// 榜单聚合用：整场比赛的「队伍 → 成员」映射行
function listTeamMemberRows(contestId) {
  return db.prepare(`
    SELECT m.team_id, m.user_id, u.username, u.nickname
    FROM contest_team_members m LEFT JOIN users u ON u.id = m.user_id
    WHERE m.contest_id = ? ORDER BY m.team_id, m.joined_at
  `).all(contestId);
}

function transferOwner(teamId, userId) {
  db.prepare('UPDATE contest_teams SET owner_id = ? WHERE id = ?').run(userId, teamId);
}

module.exports = {
  countList, list, getWithCreator, get, findContest, listStaffProblems, listProblems, countParticipants,
  insert, update, setVisibility, findProblem, findContestProblem, maxSortOrder, insertContestProblem, deleteContestProblem,
  deleteCascade, getUser, findParticipant, inviteParticipant, joinParticipant, listParticipants, removeParticipant,
  getLeaderboardSubmissions, listReplaySubmissions, unfreeze, listAnnouncements, listProblemIds, countDiscussions, listDiscussions,
  findUserTeam, findTeamById, findTeamByName, findTeamByCode, insertTeam, deleteTeam, countTeamMembers,
  addTeamMember, removeTeamMember, teamMembers, listTeams, listTeamMemberRows, transferOwner
};
