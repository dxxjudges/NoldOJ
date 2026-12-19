// 角色预设与层级共享常量（原四级权限已升级为 4 套内置预设 + 自定义角色 + 单用户细化权限）
const { hasPermission, hasAnyPermission, getUserPriority } = require('./permissions');

const ROLE_HIERARCHY = ['user', 'teacher', 'admin', 'su'];

function roleLevel(role) {
  return ROLE_HIERARCHY.indexOf(role);
}

function isValidRole(role) {
  return ROLE_HIERARCHY.includes(role);
}

// 兼容判定：角色预设或细化权限是否属于教职工级别
function isStaff(roleOrUser) {
  if (roleOrUser && typeof roleOrUser === 'object') {
    if (roleOrUser.role === 'teacher' || roleOrUser.role === 'admin' || roleOrUser.role === 'su') return true;
    return hasAnyPermission(roleOrUser, [
      'problem.view_hidden', 'contest.view_hidden', 'exam.view_hidden',
      'homework.view_hidden', 'article.view_hidden', 'submission.view_all'
    ]);
  }
  return roleOrUser === 'teacher' || roleOrUser === 'admin' || roleOrUser === 'su';
}

// 兼容判定：角色预设或细化权限是否属于管理员级别
function isAdminOrSu(roleOrUser) {
  if (roleOrUser && typeof roleOrUser === 'object') {
    if (roleOrUser.role === 'admin' || roleOrUser.role === 'su') return true;
    return hasAnyPermission(roleOrUser, ['user.view_list', 'user.moderate', 'visibility.manage', 'permission.manage']);
  }
  return roleOrUser === 'admin' || roleOrUser === 'su';
}

// 能否管理 target：target 优先级必须严格低于操作者，或同级且是自己（兼容自定义角色 priority）
function canManage(operator, target) {
  if (!operator || !target) return false;
  const myLevel = getUserPriority(operator);
  const targetLevel = getUserPriority(target);
  if (targetLevel > myLevel) return false;
  if (targetLevel === myLevel && String(target.id) !== String(operator.id)) return false;
  return true;
}

// 能否查看他人私有数据（成就/看板/收藏）:
// - 本人始终可看；持有 user.view_list 权限者始终可看
// - 其余用户仅在目标未开启对应 hide_* 开关时可见
function canViewUserData(operator, target, hideField) {
  if (!operator || !target) return false;
  if (String(operator.id) === String(target.id)) return true;
  if (hasPermission(operator, 'user.view_list')) return true;
  return !target[hideField];
}

module.exports = {
  ROLE_HIERARCHY,
  roleLevel,
  isValidRole,
  isStaff,
  isAdminOrSu,
  canManage,
  canViewUserData,
  hasPermission,
  hasAnyPermission
};