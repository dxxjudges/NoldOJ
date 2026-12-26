// 私人访问令牌工具：生成、摘要、校验、scope 规范化
const crypto = require('crypto');

const PAT_PREFIX = 'noldoj_pat_';
// 24 字节随机 -> base64url 恰好 32 字符
const PAT_RANDOM_BYTES = 24;
// 入库前缀：固定标识 + 13 位随机，用于索引定位候选行
const PAT_PREFIX_LEN = PAT_PREFIX.length + 13;
const SCOPES = ['read', 'submit', 'write', 'account'];
// 资源维度：令牌可进一步限制只能访问哪些模块；空数组 = 不限制（兼容旧令牌）
const RESOURCES = [
  'problems', 'submissions', 'contests', 'exams', 'homeworks',
  'users', 'content', 'files', 'discussions', 'notifications', 'mods', 'system'
];
const RESOURCE_LABELS = {
  problems: '题目与题库',
  submissions: '提交与 IDE 运行',
  contests: '比赛',
  exams: '试卷与考试',
  homeworks: '作业',
  users: '用户、用户组与权限',
  content: '文章、公告、分类、标签、题单',
  files: '文件上传',
  discussions: '讨论与私信',
  notifications: '通知中心',
  mods: '模组与模组商店',
  system: '系统设置与其他'
};
const MAX_TOKENS_PER_USER = 20;
const MAX_EXPIRES_DAYS = 3650;

function isPatToken(token) {
  return typeof token === 'string' && token.startsWith(PAT_PREFIX);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function generateToken() {
  const token = PAT_PREFIX + crypto.randomBytes(PAT_RANDOM_BYTES).toString('base64url');
  return { token, prefix: token.slice(0, PAT_PREFIX_LEN), hash: hashToken(token) };
}

// 摘要均为等长 hex，timingSafeEqual 前仍需校验长度避免抛错
function verifyHash(token, storedHash) {
  const actual = Buffer.from(hashToken(token), 'hex');
  const expected = Buffer.from(String(storedHash || ''), 'hex');
  if (actual.length !== expected.length || expected.length === 0) return false;
  return crypto.timingSafeEqual(actual, expected);
}

// 返回去重后的合法 scope 数组；出现未知 scope 或一个都没选时返回 null
function normalizeScopes(input) {
  if (!Array.isArray(input)) return null;
  const out = [];
  for (const raw of input) {
    const scope = String(raw ?? '').trim().toLowerCase();
    if (!SCOPES.includes(scope)) return null;
    if (!out.includes(scope)) out.push(scope);
  }
  return out.length > 0 ? out : null;
}

function parseScopes(json) {
  try {
    const value = JSON.parse(json || '[]');
    return Array.isArray(value) ? value.filter(s => SCOPES.includes(s)) : [];
  } catch {
    return [];
  }
}

function scopesToJson(scopes) {
  return JSON.stringify(scopes);
}

// 资源限制：undefined/空数组表示不限制；出现未知资源名时返回 null（拒绝创建）
function normalizeResources(input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) return null;
  const out = [];
  for (const raw of input) {
    const resource = String(raw ?? '').trim().toLowerCase();
    if (!RESOURCES.includes(resource)) return null;
    if (!out.includes(resource)) out.push(resource);
  }
  return out;
}

function parseResources(json) {
  try {
    const value = JSON.parse(json || '[]');
    return Array.isArray(value) ? value.filter(s => RESOURCES.includes(s)) : [];
  } catch {
    return [];
  }
}

function resourcesToJson(resources) {
  return JSON.stringify(resources || []);
}

// 请求路径 → 资源名。返回 null 表示该路径不受资源维度限制（登录态自查接口）。
function patResourceForPath(pathname) {
  const full = String(pathname || '').split('?')[0];
  if (full === '/api/v1/auth' || full.startsWith('/api/v1/auth/')) return null;
  if (full === '/api/v1/users/me' || full.startsWith('/api/v1/users/me/')) return null;
  const rules = [
    ['/api/v1/problems', 'problems'],
    ['/api/v1/plagiarism', 'problems'],
    ['/api/v1/favorites', 'problems'],
    ['/api/v1/notebook', 'problems'],
    ['/api/v1/daily', 'problems'],
    ['/api/v1/problem-sets', 'content'],
    ['/api/v1/submissions', 'submissions'],
    ['/api/v1/ide', 'submissions'],
    ['/api/v1/contests', 'contests'],
    ['/api/v1/virtual-contests', 'contests'],
    ['/api/v1/exams', 'exams'],
    ['/api/v1/homeworks', 'homeworks'],
    ['/api/v1/users', 'users'],
    ['/api/v1/groups', 'users'],
    ['/api/v1/permissions', 'users'],
    ['/api/v1/invite-codes', 'users'],
    ['/api/v1/backup', 'system'],
    ['/api/v1/search', 'content'],
    ['/api/v1/achievements', 'users'],
    ['/api/v1/statistics', 'users'],
    ['/api/v1/articles', 'content'],
    ['/api/v1/announcements', 'content'],
    ['/api/v1/categories', 'content'],
    ['/api/v1/tags', 'content'],
    ['/api/v1/uploads', 'files'],
    ['/api/v1/discussions', 'discussions'],
    ['/api/v1/messages', 'discussions'],
    ['/api/v1/notifications', 'notifications'],
    ['/api/v1/mods', 'mods'],
    ['/api/v1/mod-store', 'mods']
  ];
  for (const [prefix, resource] of rules) {
    if (full === prefix || full.startsWith(prefix + '/')) return resource;
  }
  return 'system';
}

// 0 = 永久（返回 null）；否则返回 UTC 'YYYY-MM-DD HH:MM:SS'
function expiresAtFromDays(days) {
  if (days === 0) return null;
  const date = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  return date.toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
}

module.exports = {
  PAT_PREFIX,
  PAT_PREFIX_LEN,
  SCOPES,
  RESOURCES,
  RESOURCE_LABELS,
  MAX_TOKENS_PER_USER,
  MAX_EXPIRES_DAYS,
  isPatToken,
  hashToken,
  generateToken,
  verifyHash,
  normalizeScopes,
  parseScopes,
  scopesToJson,
  normalizeResources,
  parseResources,
  resourcesToJson,
  patResourceForPath,
  expiresAtFromDays
};
