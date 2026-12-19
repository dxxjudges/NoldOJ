// repositories/permissions.js —— 细化权限管理数据访问层（角色预设、自定义角色、单用户权限覆盖）
const db = require('../database/db');
const { parsePermArray } = require('../utils/permissions');

function listRoles() {
  const roles = db.prepare('SELECT * FROM roles ORDER BY is_preset DESC, priority DESC, id ASC').all();
  const userCountsByRoleId = new Map();
  for (const r of db.prepare('SELECT role_id, COUNT(*) as c FROM users WHERE role_id IS NOT NULL GROUP BY role_id').all()) {
    userCountsByRoleId.set(r.role_id, r.c);
  }
  const userCountsBySlug = new Map();
  for (const r of db.prepare('SELECT role, COUNT(*) as c FROM users WHERE role_id IS NULL GROUP BY role').all()) {
    userCountsBySlug.set(r.role, r.c);
  }
  return roles.map(r => ({
    id: r.id,
    slug: r.slug,
    name: r.name,
    description: r.description || '',
    is_preset: !!r.is_preset,
    is_super: !!r.is_super,
    priority: Number(r.priority) || 0,
    permissions: parsePermArray(r.permissions),
    user_count: (userCountsByRoleId.get(r.id) || 0) + (r.is_preset ? (userCountsBySlug.get(r.slug) || 0) : 0),
    created_at: r.created_at,
    updated_at: r.updated_at
  }));
}

function getRoleById(id) {
  const r = db.prepare('SELECT * FROM roles WHERE id = ?').get(id);
  if (!r) return null;
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    description: r.description || '',
    is_preset: !!r.is_preset,
    is_super: !!r.is_super,
    priority: Number(r.priority) || 0,
    permissions: parsePermArray(r.permissions),
    created_at: r.created_at,
    updated_at: r.updated_at
  };
}

function getRoleBySlug(slug) {
  const r = db.prepare('SELECT * FROM roles WHERE slug = ?').get(slug);
  if (!r) return null;
  return {
    id: r.id,
    slug: r.slug,
    name: r.name,
    description: r.description || '',
    is_preset: !!r.is_preset,
    is_super: !!r.is_super,
    priority: Number(r.priority) || 0,
    permissions: parsePermArray(r.permissions),
    created_at: r.created_at,
    updated_at: r.updated_at
  };
}

function createRole({ slug, name, description, priority, permissions }) {
  const res = db.prepare(`
    INSERT INTO roles (slug, name, description, is_preset, is_super, priority, permissions)
    VALUES (?, ?, ?, 0, 0, ?, ?)
  `).run(slug, name, description || '', priority, JSON.stringify(permissions || []));
  return getRoleById(res.lastInsertRowid);
}

function updateRole(id, { name, description, priority, permissions }) {
  db.prepare(`
    UPDATE roles
    SET name = ?, description = ?, priority = ?, permissions = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(name, description || '', priority, JSON.stringify(permissions || []), id);
  return getRoleById(id);
}

function deleteCustomRole(id) {
  const userPreset = db.prepare("SELECT id FROM roles WHERE slug = 'user' AND is_preset = 1").get();
  try {
    db.exec('BEGIN');
    // 被删除自定义角色下的用户安全回退到 user 内置预设
    db.prepare("UPDATE users SET role = 'user', role_id = ?, updated_at = datetime('now') WHERE role_id = ?")
      .run(userPreset ? userPreset.id : null, id);
    db.prepare('DELETE FROM roles WHERE id = ? AND is_preset = 0').run(id);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* 忽略回滚失败 */ }
    throw err;
  }
}

function getUserOverrides(userId) {
  const rows = db.prepare('SELECT permission, effect FROM user_permission_overrides WHERE user_id = ? ORDER BY permission').all(userId);
  const grants = [];
  const denies = [];
  for (const r of rows) {
    if (r.effect === 'grant') grants.push(r.permission);
    else if (r.effect === 'deny') denies.push(r.permission);
  }
  return { grants, denies };
}

function setUserRoleAndOverrides(userId, { role, roleId, grants, denies, updateRoleFlag, updateOverridesFlag }) {
  try {
    db.exec('BEGIN');
    if (updateRoleFlag) {
      db.prepare("UPDATE users SET role = ?, role_id = ?, updated_at = datetime('now') WHERE id = ?")
        .run(role, roleId ?? null, userId);
    }
    if (updateOverridesFlag) {
      db.prepare('DELETE FROM user_permission_overrides WHERE user_id = ?').run(userId);
      const ins = db.prepare(`
        INSERT INTO user_permission_overrides (user_id, permission, effect, updated_at)
        VALUES (?, ?, ?, datetime('now'))
      `);
      for (const perm of grants || []) ins.run(userId, perm, 'grant');
      for (const perm of denies || []) ins.run(userId, perm, 'deny');
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* 忽略回滚失败 */ }
    throw err;
  }
}

module.exports = {
  listRoles,
  getRoleById,
  getRoleBySlug,
  createRole,
  updateRole,
  deleteCustomRole,
  getUserOverrides,
  setUserRoleAndOverrides
};
