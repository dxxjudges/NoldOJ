// utils/permissions.js —— 细粒度权限目录、4 套内置预设（原四级权限）、自定义角色与单用户权限覆盖
//
// 权限计算顺序：
//   1. 若用户基础角色为 su（或所属角色 is_super=1），默认拥有全部权限（含动态注册的 Mod 权限），防止超管自锁。
//   2. 其余用户以所属角色（users.role_id 指向 roles.id；若为 NULL 则按 users.role 匹配内置预设 slug）的 permissions 为基线。
//   3. 叠加 user_permission_overrides：effect='grant' 额外授予；effect='deny' 单独禁用。
const db = require('../database/db');

const BUILTIN_PERMISSIONS = [
  // 题目管理
  { key: 'problem.view_hidden', group: '题目管理', name: '查看隐藏题目', description: '查看隐藏、未公开及受组可见性限制的题目', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'problem.create', group: '题目管理', name: '创建与导入题目', description: '新建题目、导入题目包', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'problem.edit', group: '题目管理', name: '编辑题目与标签绑定', description: '修改题目内容、关联题解、绑定分类与标签', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'problem.delete', group: '题目管理', name: '删除题目', description: '删除题库题目', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'problem.testdata', group: '题目管理', name: '管理测试数据与计分', description: '上传/编辑/删除测试点、子任务、计分脚本及 AI 生成测试数据', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'problem.export', group: '题目管理', name: '导出题目', description: '导出题目压缩包与测试数据', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'problem.reindex', group: '题目管理', name: '重排题目编号', description: '修改现有题目编号', defaultPresets: ['admin', 'su'] },

  // 提交与评测
  { key: 'submission.view_all', group: '提交与评测', name: '查看全部提交代码', description: '查看他人非公开代码及隐藏题目提交详情', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'submission.rejudge', group: '提交与评测', name: '重测提交', description: '重新评测指定代码提交', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'submission.delete', group: '提交与评测', name: '删除提交记录', description: '永久删除提交记录', defaultPresets: ['admin', 'su'] },
  { key: 'ide.view_all', group: '提交与评测', name: '查看他人 IDE 运行', description: '查看任意用户的在线编程运行记录', defaultPresets: ['su'] },
  { key: 'plagiarism.manage', group: '提交与评测', name: '代码查重管理', description: '发起题目/比赛查重并查看查重报告与代码对比', defaultPresets: ['teacher', 'admin', 'su'] },

  // 比赛管理
  { key: 'contest.view_hidden', group: '比赛管理', name: '查看隐藏比赛与真实榜', description: '查看隐藏比赛、未公开统计及封榜期间实时榜单', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'contest.manage', group: '比赛管理', name: '管理比赛', description: '创建/编辑/删除比赛、管理赛题、选手与队伍', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'contest.unfreeze', group: '比赛管理', name: '解冻比赛排行榜', description: '手动解冻封榜比赛的排行榜', defaultPresets: ['admin', 'su'] },

  // 试卷与作业
  { key: 'exam.view_hidden', group: '试卷与作业', name: '查看隐藏试卷与答案', description: '查看隐藏/未开始试卷、参考答案及跳过限时约束', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'exam.manage', group: '试卷与作业', name: '管理试卷', description: '创建/编辑/删除试卷与查看提交列表', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'exam.grade', group: '试卷与作业', name: '批改试卷与导出成绩', description: '人工/AI 批改试卷并导出全员成绩单', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'homework.view_hidden', group: '试卷与作业', name: '查看隐藏作业与统计', description: '查看隐藏/未公开作业及未公开统计数据', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'homework.manage', group: '试卷与作业', name: '管理作业', description: '创建/编辑/删除作业', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'homework.grade', group: '试卷与作业', name: '批改作业', description: '查看全体作答并进行人工评分', defaultPresets: ['teacher', 'admin', 'su'] },

  // 内容与社区
  { key: 'article.view_hidden', group: '内容与社区', name: '查看未发布/隐藏文章', description: '查看草稿与隐藏文章', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'article.manage', group: '内容与社区', name: '发布与管理本人文章', description: '创建、编辑、删除自己发布的文章', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'article.manage_all', group: '内容与社区', name: '管理他人文章', description: '编辑或删除任意用户的文章', defaultPresets: ['admin', 'su'] },
  { key: 'announcement.manage', group: '内容与社区', name: '发布与管理本人公告', description: '发布、编辑、删除自己发布的公告', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'announcement.manage_all', group: '内容与社区', name: '管理他人公告', description: '编辑或删除任意用户的公告', defaultPresets: ['admin', 'su'] },
  { key: 'discussion.moderate', group: '内容与社区', name: '管理讨论状态', description: '置顶、锁定讨论及标记官方题解', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'discussion.manage_all', group: '内容与社区', name: '管理他人讨论与回复', description: '编辑或删除任意用户的讨论和回复', defaultPresets: ['admin', 'su'] },
  { key: 'problem_set.manage', group: '内容与社区', name: '管理公开题单', description: '创建、编辑、删除公开题单', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'problem_set.manage_all', group: '内容与社区', name: '管理他人题单', description: '查看、编辑或删除任意用户的私有/公开题单', defaultPresets: ['admin', 'su'] },
  { key: 'tag.manage', group: '内容与社区', name: '管理题目标签', description: '创建、编辑、删除题目标签', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'category.manage', group: '内容与社区', name: '管理题目分类', description: '创建、编辑、删除题目分类', defaultPresets: ['admin', 'su'] },

  // 文件与图床
  { key: 'upload.use', group: '文件与图床', name: '使用图床上传', description: '上传文件并查看图床文件列表', defaultPresets: ['teacher', 'admin', 'su'] },
  { key: 'upload.delete', group: '文件与图床', name: '删除图床文件', description: '删除图床中的已上传文件', defaultPresets: ['admin', 'su'] },

  // 用户与分组
  { key: 'user.view_list', group: '用户与分组', name: '查看用户列表与私有数据', description: '查看后台用户列表、隐藏榜单及用户隐私数据', defaultPresets: ['admin', 'su'] },
  { key: 'user.moderate', group: '用户与分组', name: '封禁与强制登出用户', description: '封禁/解封用户、强制登出、设置隐藏 Rating', defaultPresets: ['admin', 'su'] },
  { key: 'user.create', group: '用户与分组', name: '创建用户账号', description: '在后台直接创建新用户', defaultPresets: ['su'] },
  { key: 'user.delete', group: '用户与分组', name: '删除用户账号', description: '永久删除低级别用户及其关联数据', defaultPresets: ['su'] },
  { key: 'user.reset_password', group: '用户与分组', name: '重置用户密码', description: '强制重置任意用户登录密码', defaultPresets: ['su'] },
  { key: 'user.manage_rating', group: '用户与分组', name: '修改用户 Rating', description: '直接调整用户 Rating 分数', defaultPresets: ['su'] },
  { key: 'user.manage_limits', group: '用户与分组', name: '管理用户限额与豁免', description: '设置提交锁豁免与图床容量限额', defaultPresets: ['su'] },
  { key: 'user.sudo_login', group: '用户与分组', name: '免密切换登录', description: '免密切换到指定用户身份登录', defaultPresets: ['su'] },
  { key: 'group.manage', group: '用户与分组', name: '管理用户组', description: '创建/编辑/删除用户组并管理组成员', defaultPresets: ['admin', 'su'] },
  { key: 'group.import', group: '用户与分组', name: 'Excel 批量导入组成员', description: '通过 Excel 导入并自动注册用户组成员', defaultPresets: ['su'] },
  { key: 'visibility.manage', group: '用户与分组', name: '管理资源可见性', description: '修改题目/比赛/试卷/题单/作业的用户组可见性', defaultPresets: ['admin', 'su'] },

  // 系统与扩展
  { key: 'permission.manage', group: '系统与扩展', name: '权限与角色管理', description: '管理内置预设、自定义角色及单用户细粒度权限', defaultPresets: ['su'] },
  { key: 'language.manage', group: '系统与扩展', name: '编程语言管理', description: '添加、编辑、启停、删除编程语言配置', defaultPresets: ['su'] },
  { key: 'system.status', group: '系统与扩展', name: '查看系统运行状态', description: '查看服务器状态、资源占用与判题队列仪表盘', defaultPresets: ['admin', 'su'] },
  { key: 'system.settings', group: '系统与扩展', name: '系统全局开关', description: '切换注册总开关、代码提交总开关等系统配置', defaultPresets: ['su'] },
  { key: 'mod.manage', group: '系统与扩展', name: 'Mod 模组管理', description: '安装、启停、配置和卸载内置 Mod', defaultPresets: ['su'] },
  { key: 'mod.store', group: '系统与扩展', name: '模组商店浏览与安装', description: '访问内置模组商店并从 GitHub / Gitee / GitCode 商店源一键安装/更新 Mod', defaultPresets: ['su'] },
];

// 运行期权限注册表（内置 + Mod 动态注册）
const permissionRegistry = new Map();
for (const p of BUILTIN_PERMISSIONS) {
  permissionRegistry.set(p.key, { ...p, builtin: true });
}

// 4 套内置预设的出厂定义（取代原先硬编码的四级权限）
const PRESET_DEFINITIONS = {
  user: {
    slug: 'user',
    name: '普通用户',
    description: '默认预设：普通参赛与学习用户，无后台管理权限',
    priority: 0,
    is_super: 0,
    defaultPermissions: () => []
  },
  teacher: {
    slug: 'teacher',
    name: '教师',
    description: '默认预设：可管理题目、测试数据、比赛、试卷、作业、文章、公告与查重',
    priority: 10,
    is_super: 0,
    defaultPermissions: () => getAllPermissions().filter(p => (p.defaultPresets || []).includes('teacher')).map(p => p.key)
  },
  admin: {
    slug: 'admin',
    name: '管理员',
    description: '默认预设：拥有教师权限及用户封禁、用户组、可见性、分类与全局内容管理权限',
    priority: 20,
    is_super: 0,
    defaultPermissions: () => getAllPermissions().filter(p => (p.defaultPresets || []).includes('admin')).map(p => p.key)
  },
  su: {
    slug: 'su',
    name: '超级管理员',
    description: '默认预设：拥有系统全部权限（含权限管理、语言管理、系统开关与 Mod 管理），不可自锁',
    priority: 100,
    is_super: 1,
    defaultPermissions: () => getAllPermissionKeys()
  }
};

const PRESET_SLUGS = ['user', 'teacher', 'admin', 'su'];

// 供阶段 3 Mod 系统动态注册命名空间权限，如 mod:<modId>:<action>
function registerPermission(def) {
  if (!def || typeof def.key !== 'string' || !/^[a-z0-9][a-z0-9._:-]{1,95}$/.test(def.key)) {
    throw new Error(`Invalid permission key: ${def && def.key}`);
  }
  permissionRegistry.set(def.key, {
    key: def.key,
    group: String(def.group || '模组扩展'),
    name: String(def.name || def.key),
    description: String(def.description || ''),
    defaultPresets: Array.isArray(def.defaultPresets) ? def.defaultPresets : ['su'],
    builtin: false,
    modId: def.modId || null
  });
}

function unregisterModPermissions(modId) {
  for (const [k, v] of permissionRegistry.entries()) {
    if (v.modId === modId) permissionRegistry.delete(k);
  }
}

function getAllPermissions() {
  return Array.from(permissionRegistry.values());
}

function getAllPermissionKeys() {
  return Array.from(permissionRegistry.keys());
}

function isKnownPermission(key) {
  return permissionRegistry.has(String(key || ''));
}

function getPresetDefaultPermissions(slug) {
  const def = PRESET_DEFINITIONS[slug];
  return def ? def.defaultPermissions() : [];
}

function parsePermArray(raw) {
  if (Array.isArray(raw)) return raw.filter(x => typeof x === 'string');
  try {
    const arr = JSON.parse(raw || '[]');
    return Array.isArray(arr) ? arr.filter(x => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

// 在 db.initDB() 中调用：幂等确保 4 套内置预设角色存在
function seedPresetRoles(sqlDb) {
  const insert = sqlDb.prepare(`
    INSERT OR IGNORE INTO roles (slug, name, description, is_preset, is_super, priority, permissions)
    VALUES (?, ?, ?, 1, ?, ?, ?)
  `);
  for (const slug of PRESET_SLUGS) {
    const def = PRESET_DEFINITIONS[slug];
    insert.run(
      def.slug,
      def.name,
      def.description,
      def.is_super,
      def.priority,
      JSON.stringify(def.defaultPermissions())
    );
  }
}

function getRoleRowById(roleId) {
  if (!roleId) return null;
  try {
    return db.prepare('SELECT * FROM roles WHERE id = ?').get(roleId) || null;
  } catch {
    return null;
  }
}

function getRoleRowBySlug(slug) {
  if (!slug) return null;
  try {
    return db.prepare('SELECT * FROM roles WHERE slug = ?').get(slug) || null;
  } catch {
    return null;
  }
}

// 解析用户的最终角色元数据与生效权限集合
function resolveUserAccess(user) {
  if (!user) {
    return {
      roleInfo: { id: null, slug: 'guest', name: '游客', is_preset: 1, is_super: 0, priority: -1 },
      isSuper: false,
      permissions: [],
      permissionSet: new Set(),
      overrides: { grants: [], denies: [] }
    };
  }

  let roleRow = null;
  if (user.role_id) {
    roleRow = getRoleRowById(user.role_id);
  }
  if (!roleRow && user.role) {
    roleRow = getRoleRowBySlug(user.role);
  }

  // 兜底：若测试/极早期阶段数据库未初始化 roles 表，直接按出厂预设内存计算
  let roleInfo;
  let basePerms;
  if (roleRow) {
    roleInfo = {
      id: roleRow.id,
      slug: roleRow.slug,
      name: roleRow.name,
      is_preset: !!roleRow.is_preset,
      is_super: !!roleRow.is_super,
      priority: Number(roleRow.priority) || 0
    };
    basePerms = parsePermArray(roleRow.permissions);
  } else {
    const slug = PRESET_DEFINITIONS[user.role] ? user.role : 'user';
    const def = PRESET_DEFINITIONS[slug];
    roleInfo = {
      id: null,
      slug: def.slug,
      name: def.name,
      is_preset: true,
      is_super: !!def.is_super,
      priority: def.priority
    };
    basePerms = def.defaultPermissions();
  }

  const isSuper = user.role === 'su' || roleInfo.is_super;
  const grants = [];
  const denies = [];

  if (user.id) {
    try {
      const rows = db.prepare('SELECT permission, effect FROM user_permission_overrides WHERE user_id = ?').all(user.id);
      for (const r of rows) {
        if (r.effect === 'grant') grants.push(r.permission);
        else if (r.effect === 'deny') denies.push(r.permission);
      }
    } catch {
      // 表未就绪时忽略覆盖
    }
  }

  let permSet;
  if (isSuper) {
    // 超管始终持有全部已注册权限（含 Mod 动态权限），防止误操作锁死后台
    permSet = new Set(getAllPermissionKeys());
  } else {
    permSet = new Set(basePerms);
    for (const g of grants) permSet.add(g);
    for (const d of denies) permSet.delete(d);
  }

  return {
    roleInfo,
    isSuper,
    permissions: Array.from(permSet),
    permissionSet: permSet,
    overrides: { grants, denies }
  };
}

function attachUserAccess(user) {
  if (!user) return null;
  const resolved = resolveUserAccess(user);
  user.roleInfo = resolved.roleInfo;
  user.role_name = resolved.roleInfo.name;
  user.role_slug = resolved.roleInfo.slug;
  user.isSuper = resolved.isSuper;
  user.permissions = resolved.permissions;
  user.permissionSet = resolved.permissionSet;
  return user;
}

function hasPermission(user, perm) {
  if (!user || !perm) return false;
  if (user.isSuper || user.role === 'su') return true;
  if (user.permissionSet instanceof Set) {
    return user.permissionSet.has(perm);
  }
  const resolved = resolveUserAccess(user);
  return resolved.isSuper || resolved.permissionSet.has(perm);
}

function hasAnyPermission(user, perms) {
  if (!user || !Array.isArray(perms) || perms.length === 0) return false;
  if (user.isSuper || user.role === 'su') return true;
  for (const p of perms) {
    if (hasPermission(user, p)) return true;
  }
  return false;
}

function hasAllPermissions(user, perms) {
  if (!user || !Array.isArray(perms)) return false;
  if (user.isSuper || user.role === 'su') return true;
  for (const p of perms) {
    if (!hasPermission(user, p)) return false;
  }
  return true;
}

// 获取用户权限优先级（用于 canManage 防止越权操作同级或更高级账号）
function getUserPriority(user) {
  if (!user) return -1;
  if (user.role === 'su') return 100;
  if (user.roleInfo && typeof user.roleInfo.priority === 'number') {
    return user.roleInfo.priority;
  }
  const resolved = resolveUserAccess(user);
  return resolved.roleInfo.priority;
}

// 后台任一管理权限（用于判断是否展示管理面板入口或记录审计日志）
const ADMIN_PANEL_PERMISSIONS = [
  'problem.create', 'problem.edit', 'problem.delete', 'problem.testdata', 'problem.reindex',
  'user.view_list', 'user.moderate', 'user.create', 'user.delete',
  'group.manage', 'group.import',
  'article.manage', 'article.manage_all',
  'upload.use', 'upload.delete',
  'contest.manage', 'contest.unfreeze',
  'category.manage', 'tag.manage',
  'announcement.manage', 'announcement.manage_all',
  'exam.manage', 'exam.grade',
  'homework.manage', 'homework.grade',
  'permission.manage', 'language.manage', 'system.settings', 'mod.manage'
];

module.exports = {
  BUILTIN_PERMISSIONS,
  PRESET_DEFINITIONS,
  PRESET_SLUGS,
  ADMIN_PANEL_PERMISSIONS,
  registerPermission,
  unregisterModPermissions,
  getAllPermissions,
  getAllPermissionKeys,
  isKnownPermission,
  getPresetDefaultPermissions,
  parsePermArray,
  seedPresetRoles,
  getRoleRowById,
  getRoleRowBySlug,
  resolveUserAccess,
  attachUserAccess,
  hasPermission,
  hasAnyPermission,
  hasAllPermissions,
  getUserPriority
};
