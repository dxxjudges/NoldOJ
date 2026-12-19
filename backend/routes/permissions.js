// routes/permissions.js —— 细化权限管理路由（预设管理、自定义角色 CRUD、单用户权限覆盖）
const express = require('express');
const { requireAuth, requirePermission, requireAnyPermission } = require('../middleware/auth');
const permRepo = require('../repositories/permissions');
const usersRepo = require('../repositories/users');
const {
  PRESET_SLUGS,
  getAllPermissions,
  isKnownPermission,
  getPresetDefaultPermissions,
  resolveUserAccess
} = require('../utils/permissions');
const { sanitizeText, sanitizeLog } = require('../utils/securityHelpers');
const { sendNotFound } = require('../utils/apiErrors');
const { logInfo } = require('../utils/logger');

const router = express.Router();

function audit(operator, action, detail) {
  logInfo('AUDIT', `${sanitizeLog(action)}: operator=${sanitizeLog(operator.username)}(id=${operator.id}) detail=${sanitizeLog(String(detail || ''))} at ${new Date().toISOString()}`);
}

function validatePermissionsArray(list) {
  if (!Array.isArray(list)) {
    return { error: 'permissions 必须为字符串数组。' };
  }
  const unique = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string' || !isKnownPermission(item)) {
      return { error: `未知的权限项: ${String(item)}` };
    }
    if (!seen.has(item)) {
      seen.add(item);
      unique.push(item);
    }
  }
  return { permissions: unique };
}

// 权限目录（按分组聚合）与内置预设列表
router.get('/catalog', requireAuth, requireAnyPermission('permission.manage', 'user.view_list'), (req, res) => {
  const all = getAllPermissions();
  const groupMap = new Map();
  for (const p of all) {
    if (!groupMap.has(p.group)) groupMap.set(p.group, []);
    groupMap.get(p.group).push({
      key: p.key,
      name: p.name,
      description: p.description,
      default_presets: p.defaultPresets || [],
      builtin: !!p.builtin,
      mod_id: p.modId || null
    });
  }
  const groups = Array.from(groupMap.entries()).map(([name, items]) => ({ name, permissions: items }));
  res.json({
    presets: PRESET_SLUGS,
    groups,
    total: all.length
  });
});

// 列出全部角色（4 套内置预设 + 所有自定义角色）
router.get('/roles', requireAuth, requireAnyPermission('permission.manage', 'user.view_list'), (req, res) => {
  res.json({ roles: permRepo.listRoles() });
});

// 创建自定义角色
router.post('/roles', requireAuth, requirePermission('permission.manage'), (req, res) => {
  const rawSlug = String(req.body?.slug || '').trim().toLowerCase();
  const rawName = sanitizeText(String(req.body?.name || '').trim(), 64);
  const rawDesc = sanitizeText(String(req.body?.description || '').trim(), 256);
  const rawPriority = req.body?.priority === undefined ? 10 : Number(req.body.priority);

  if (!rawName) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '角色名称不能为空。' });
  }
  const slug = rawSlug || `custom_${Date.now().toString(36)}`;
  if (!/^[a-z][a-z0-9_-]{1,47}$/.test(slug)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '角色标识须以小写字母开头，长度 2-48，仅含小写字母、数字、下划线和连字符。' });
  }
  if (PRESET_SLUGS.includes(slug)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '不能使用内置预设标识创建自定义角色。' });
  }
  if (!Number.isInteger(rawPriority) || rawPriority < 0 || rawPriority > 99) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '自定义角色优先级必须为 0-99 的整数（100 保留给超级管理员）。' });
  }
  if (permRepo.getRoleBySlug(slug)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '角色标识已存在。' });
  }

  const check = validatePermissionsArray(req.body?.permissions || []);
  if (check.error) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: check.error });
  }

  const created = permRepo.createRole({
    slug,
    name: rawName,
    description: rawDesc,
    priority: rawPriority,
    permissions: check.permissions
  });
  audit(req.user, 'create-role', `${created.slug}(id=${created.id}) perms=${created.permissions.length}`);
  res.status(201).json({ role: created });
});

// 编辑角色（内置预设可改名称/描述/默认权限，不可降级超管；自定义角色可改优先级）
router.put('/roles/:id', requireAuth, requirePermission('permission.manage'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Invalid role id.' });
  }
  const existing = permRepo.getRoleById(id);
  if (!existing) {
    return sendNotFound(res, 'Role not found.');
  }

  if (existing.is_super) {
    return res.status(400).json({ code: 2, reason: 'ERR_INVALID_STATE', message: '超级管理员预设始终拥有全部权限，防止后台自锁，不允许缩减其权限。' });
  }

  const name = req.body?.name !== undefined ? sanitizeText(String(req.body.name).trim(), 64) : existing.name;
  const description = req.body?.description !== undefined ? sanitizeText(String(req.body.description).trim(), 256) : existing.description;
  if (!name) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '角色名称不能为空。' });
  }

  let priority = existing.priority;
  if (!existing.is_preset && req.body?.priority !== undefined) {
    const p = Number(req.body.priority);
    if (!Number.isInteger(p) || p < 0 || p > 99) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '自定义角色优先级必须为 0-99 的整数。' });
    }
    priority = p;
  }

  let permissions = existing.permissions;
  if (req.body?.permissions !== undefined) {
    const check = validatePermissionsArray(req.body.permissions);
    if (check.error) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: check.error });
    }
    permissions = check.permissions;
  }

  const updated = permRepo.updateRole(id, { name, description, priority, permissions });
  audit(req.user, 'update-role', `${updated.slug}(id=${updated.id}) perms=${updated.permissions.length}`);
  res.json({ role: updated });
});

// 将内置预设（user/teacher/admin）恢复为出厂默认权限
router.post('/roles/:id/reset', requireAuth, requirePermission('permission.manage'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  const existing = permRepo.getRoleById(id);
  if (!existing) {
    return sendNotFound(res, 'Role not found.');
  }
  if (!existing.is_preset) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '仅内置预设支持恢复出厂默认权限。' });
  }
  const defaults = getPresetDefaultPermissions(existing.slug);
  const updated = permRepo.updateRole(id, {
    name: existing.name,
    description: existing.description,
    priority: existing.priority,
    permissions: defaults
  });
  audit(req.user, 'reset-preset-role', `${updated.slug}(id=${updated.id})`);
  res.json({ role: updated });
});

// 删除自定义角色（内置预设禁止删除）
router.delete('/roles/:id', requireAuth, requirePermission('permission.manage'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  const existing = permRepo.getRoleById(id);
  if (!existing) {
    return sendNotFound(res, 'Role not found.');
  }
  if (existing.is_preset) {
    return res.status(400).json({ code: 2, reason: 'ERR_INVALID_STATE', message: '内置预设角色不可删除。' });
  }
  permRepo.deleteCustomRole(id);
  audit(req.user, 'delete-role', `${existing.slug}(id=${existing.id})`);
  res.json({ message: '自定义角色已删除，原属于该角色的用户已回退为普通用户预设。' });
});

// 查询指定用户的角色预设、单用户覆盖及最终生效权限
router.get('/users/:userId', requireAuth, requirePermission('permission.manage'), (req, res) => {
  const target = usersRepo.get(req.params.userId);
  if (!target) {
    return sendNotFound(res, 'User not found.');
  }
  const access = resolveUserAccess(target);
  const baseRole = access.roleInfo.id ? permRepo.getRoleById(access.roleInfo.id) : permRepo.getRoleBySlug(target.role);
  res.json({
    user: {
      id: target.id,
      username: target.username,
      nickname: target.nickname,
      role: target.role,
      role_id: target.role_id || (baseRole ? baseRole.id : null),
      role_slug: access.roleInfo.slug,
      role_name: access.roleInfo.name,
      is_super: access.isSuper
    },
    base_permissions: baseRole ? baseRole.permissions : [],
    overrides: access.overrides,
    effective_permissions: access.permissions
  });
});

// 修改指定用户的角色/预设及单用户单独授予/禁止覆盖
router.put('/users/:userId', requireAuth, requirePermission('permission.manage'), (req, res) => {
  const target = usersRepo.get(req.params.userId);
  if (!target) {
    return sendNotFound(res, 'User not found.');
  }

  const hasRoleInput = req.body?.role_id !== undefined || req.body?.role !== undefined;
  const hasOverrideInput = req.body?.grants !== undefined || req.body?.denies !== undefined;
  if (!hasRoleInput && !hasOverrideInput) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '请提供要更新的角色或权限覆盖项。' });
  }

  let nextRole = target.role;
  let nextRoleId = target.role_id;
  if (hasRoleInput) {
    let chosenRole = null;
    if (req.body.role_id !== undefined && req.body.role_id !== null && req.body.role_id !== '') {
      chosenRole = permRepo.getRoleById(parseInt(req.body.role_id, 10));
    } else if (req.body.role !== undefined) {
      chosenRole = permRepo.getRoleBySlug(String(req.body.role).trim());
    }
    if (!chosenRole) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '指定的角色或预设不存在。' });
    }
    if (target.id === req.user.id) {
      return res.status(400).json({ code: 2, reason: 'ERR_INVALID_STATE', message: '不能修改自己的角色。' });
    }
    if (target.role === 'su' && !chosenRole.is_super) {
      return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Cannot demote another super administrator.' });
    }
    if (chosenRole.is_super && !req.user.isSuper && req.user.role !== 'su') {
      return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: '仅超级管理员可授予超级管理员预设。' });
    }
    // 兼容旧列 users.role：内置预设同步写入 slug，自定义角色保持 'user' 避免触发隐式高权
    nextRole = chosenRole.is_preset ? chosenRole.slug : 'user';
    nextRoleId = chosenRole.id;
  }

  let grants = [];
  let denies = [];
  if (hasOverrideInput) {
    const existingOverrides = permRepo.getUserOverrides(target.id);
    const gCheck = validatePermissionsArray(req.body.grants !== undefined ? req.body.grants : existingOverrides.grants);
    if (gCheck.error) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: gCheck.error });
    }
    const dCheck = validatePermissionsArray(req.body.denies !== undefined ? req.body.denies : existingOverrides.denies);
    if (dCheck.error) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: dCheck.error });
    }
    grants = gCheck.permissions;
    denies = dCheck.permissions;

    const grantSet = new Set(grants);
    for (const d of denies) {
      if (grantSet.has(d)) {
        return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: `权限项 ${d} 不能同时出现在授予和禁止列表中。` });
      }
    }
    if (target.id === req.user.id && denies.includes('permission.manage')) {
      return res.status(400).json({ code: 2, reason: 'ERR_INVALID_STATE', message: '不能禁止自己的权限管理权限，以防后台自锁。' });
    }
    if (target.role === 'su' && target.id !== req.user.id && denies.length > 0) {
      return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: '不能对其他超级管理员添加禁止覆盖。' });
    }
  }

  permRepo.setUserRoleAndOverrides(target.id, {
    role: nextRole,
    roleId: nextRoleId,
    grants,
    denies,
    updateRoleFlag: hasRoleInput,
    updateOverridesFlag: hasOverrideInput
  });

  const refreshed = usersRepo.get(target.id);
  const access = resolveUserAccess(refreshed);
  audit(req.user, 'update-user-permissions', `target=${target.username}(id=${target.id}) role=${access.roleInfo.slug} grants=${access.overrides.grants.length} denies=${access.overrides.denies.length}`);

  res.json({
    message: '用户权限已更新。',
    user: {
      id: refreshed.id,
      username: refreshed.username,
      nickname: refreshed.nickname,
      role: refreshed.role,
      role_id: refreshed.role_id,
      role_slug: access.roleInfo.slug,
      role_name: access.roleInfo.name,
      is_super: access.isSuper
    },
    overrides: access.overrides,
    effective_permissions: access.permissions
  });
});

module.exports = router;
