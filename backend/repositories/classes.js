// repositories/classes.js —— 班级数据访问层（第 2 期第 11 项）
// 班级引用一个专属 group 承载成员：班级成员 == 该 group 的成员，
// 从而直接复用题目/比赛/试卷/作业等的 groups 可见性与既有组队能力。
const db = require('../database/db');

function list() {
  return db.prepare(`
    SELECT c.*, g.name AS group_name,
           (SELECT COUNT(*) FROM user_groups ug WHERE ug.group_id = c.group_id) AS member_count
    FROM classes c
    LEFT JOIN groups g ON g.id = c.group_id
    ORDER BY c.id
  `).all();
}

function get(id) {
  return db.prepare(`
    SELECT c.*, g.name AS group_name,
           (SELECT COUNT(*) FROM user_groups ug WHERE ug.group_id = c.group_id) AS member_count
    FROM classes c
    LEFT JOIN groups g ON g.id = c.group_id
    WHERE c.id = ?
  `).get(id);
}

function findByName(name) {
  return db.prepare('SELECT * FROM classes WHERE name = ?').get(name);
}

function members(classId) {
  return db.prepare(`
    SELECT u.id, u.username, u.nickname, u.role
    FROM classes c
    JOIN user_groups ug ON ug.group_id = c.group_id
    JOIN users u ON u.id = ug.user_id
    WHERE c.id = ?
    ORDER BY u.id
  `).all(classId);
}

// 创建班级 + 专属 group（事务：任一失败都不留下孤立组/班级）
function create(name, description, createdBy) {
  try {
    db.exec('BEGIN');
    const group = db.prepare("INSERT INTO groups (name, description, kind, owner_id, created_at) VALUES (?, ?, 'custom', NULL, datetime('now'))")
      .run(name, description || '');
    const groupId = Number(group.lastInsertRowid);
    const cls = db.prepare('INSERT INTO classes (name, description, group_id, created_by) VALUES (?, ?, ?, ?)')
      .run(name, description || '', groupId, createdBy || null);
    db.exec('COMMIT');
    return { id: Number(cls.lastInsertRowid), group_id: groupId };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
}

function update(id, name, description) {
  const cls = get(id);
  if (!cls) return null;
  db.prepare("UPDATE classes SET name = ?, description = ?, updated_at = datetime('now') WHERE id = ?")
    .run(name, description || '', id);
  // 组名与班级名保持同步（组合名会显示在可见性选择等场景）
  db.prepare('UPDATE groups SET name = ? WHERE id = ?').run(name, cls.group_id);
  return get(id);
}

// 删除班级：一并清理成员关系与可见性绑定，随后删除 group（classes 通过 FK 级联删除）
function remove(id) {
  const cls = get(id);
  if (!cls) return false;
  try {
    db.exec('BEGIN');
    db.prepare('DELETE FROM user_groups WHERE group_id = ?').run(cls.group_id);
    db.prepare('DELETE FROM resource_group_access WHERE group_id = ?').run(cls.group_id);
    db.prepare('DELETE FROM groups WHERE id = ?').run(cls.group_id);
    db.prepare('DELETE FROM classes WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw e;
  }
  return true;
}

function addMember(groupId, userId) {
  db.prepare("INSERT OR IGNORE INTO user_groups (user_id, group_id, joined_at) VALUES (?, ?, datetime('now'))")
    .run(userId, groupId);
}

function removeMember(groupId, userId) {
  db.prepare('DELETE FROM user_groups WHERE group_id = ? AND user_id = ?').run(groupId, userId);
}

module.exports = { list, get, findByName, members, create, update, remove, addMember, removeMember };
