const express = require('express');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const usersRepo = require('../repositories/users');
const authRepo = require('../repositories/auth');
const config = require('../config/config');
const { requireAuth, requirePermission, optionalAuth } = require('../middleware/auth');
const { sanitizeLog, sanitizeText } = require('../utils/securityHelpers');
const { parsePageLimit } = require('../utils/pagination');
const { isValidRole, canManage } = require('../utils/roles');
const { hasPermission, resolveUserAccess } = require('../utils/permissions');
const permRepo = require('../repositories/permissions');
const { buildUpdates } = require('../utils/db');
const { generateAccessToken, hashRefreshToken } = require('../utils/tokens');
const { isStrongPassword } = require('../utils/validation');
const { verifyTotp } = require('../utils/totp');
const { createRateLimit } = require('../middleware/ratelimit');
const emailService = require('../services/email');
const { generateCode, saveCode, verifyCode } = emailService;

const { sendNotFound } = require('../utils/apiErrors');
const { logInfo } = require('../utils/logger');

const router = express.Router();

// 结构化审计日志: 记录敏感管理操作（操作者 → 目标），脱敏后输出
function audit(operator, action, target) {
  const t = target ? `${sanitizeLog(target.username)}(id=${target.id})` : 'n/a';
  logInfo('AUDIT', `${sanitizeLog(action)}: operator=${sanitizeLog(operator.username)}(id=${operator.id}) -> target=${t} at ${new Date().toISOString()}`);
}

// R12-3: 注册开关查询/热切换 (需要 system.settings 权限)。写在 /:id 之前避免被通配路由吞掉
router.get('/register-enabled', requireAuth, requirePermission('system.settings'), (req, res) => {
  res.json({ enabled: config.register.enabled });
});
router.put('/register-enabled', requireAuth, requirePermission('system.settings'), (req, res) => {
  const { enabled } = req.body;
  if (typeof enabled !== 'boolean') {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'enabled 必须为布尔值。' });
  }
  try {
    const content = '# 是否允许访客自行注册 (R12-3)\n# true = 开放注册 / false = 仅管理员创建账号\nREGISTER_ENABLED=' + (enabled ? 'true' : 'false') + '\n'
      + '# 自行注册是否必须携带邀请码\nINVITE_REQUIRED=' + (config.register.inviteRequired ? 'true' : 'false') + '\n';
    fs.writeFileSync(config.register.path, content, 'utf8');
  } catch (err) {
    return res.status(500).json({ code: 2, reason: 'ERR_INTERNAL', message: '写入配置失败: ' + sanitizeLog(String(err.message || err)) });
  }
  config.register.enabled = enabled; // 热更新内存态
  audit(req.user, enabled ? '开启自行注册' : '关闭自行注册', null);
  res.json({ enabled });
});

// 代码提交总开关查询/热切换（需要 system.settings 权限）。关闭后判题提交与 IDE 运行/审查一律拒绝
router.get('/submission-enabled', requireAuth, requirePermission('system.settings'), (req, res) => {
  res.json({ enabled: config.submission.enabled });
});
router.put('/submission-enabled', requireAuth, requirePermission('system.settings'), (req, res) => {
  const { enabled } = req.body;
  if (typeof enabled !== 'boolean') {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'enabled 必须为布尔值。' });
  }
  try {
    const content = '# 代码提交总开关（判题 + IDE）：true = 允许提交 / false = 全部拒绝\nSUBMISSION_ENABLED=' + (enabled ? 'true' : 'false') + '\n';
    fs.writeFileSync(config.submission.path, content, 'utf8');
  } catch (err) {
    return res.status(500).json({ code: 2, reason: 'ERR_INTERNAL', message: '写入配置失败: ' + sanitizeLog(String(err.message || err)) });
  }
  config.submission.enabled = enabled; // 热更新内存态
  audit(req.user, enabled ? '开启代码提交' : '关闭代码提交', null);
  res.json({ enabled });
});

// 公开排行榜。show_hidden=1 需要登录且持有 user.view_list 权限
router.get('/rating', optionalAuth, (req, res) => {
  const { page = 1, limit = 50, show_hidden = '' } = req.query;
  const { page: pageNum, limit: limitNum, offset } = parsePageLimit(page, limit, 50, 100);
  let where = 'WHERE hide_rating = 0';
  if (show_hidden === '1') {
    if (!req.user || !hasPermission(req.user, 'user.view_list')) {
      return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'show_hidden requires admin or su role.' });
    }
    where = '';
  }
  const total = usersRepo.countUsers(where);
  const users = usersRepo.listRating(where, limitNum, offset);
  res.json({ total, page: pageNum, limit: limitNum, users });
});

// 公开用户资料 API（所有人可访问）
// 返回隐私开关，供前端决定是否展示成就/看板/收藏入口
router.get('/:id/profile', (req, res) => {
  // hide_rating 一并返回：与 hide_achievements / hide_dashboard / hide_favorites 一样，
  // 由前端据此决定是否展示 Rating（排行榜本身已过滤，个人页此前漏了这一项）
  const user = usersRepo.getProfile(req.params.id);
  if (!user) {
    return sendNotFound(res, 'User not found.');
  }
  res.json(user);
});

router.get('/me', requireAuth, (req, res) => {
  const user = usersRepo.getMe(req.user.id);
  const access = resolveUserAccess(user);
  res.json({
    ...user,
    role_id: user.role_id || access.roleInfo.id,
    role_slug: access.roleInfo.slug,
    role_name: access.roleInfo.name,
    role_priority: access.roleInfo.priority,
    is_super: access.isSuper,
    permissions: access.permissions
  });
});

// 功能9：我的虚拟比赛列表
router.get('/me/virtual-contests', requireAuth, (req, res) => {
  const { myVirtualContests } = require('./virtual-contests');
  myVirtualContests(req, res);
});

// 第 33 项：查询本人当日各 AI 功能的用量与剩余额度
router.get('/me/ai-usage', requireAuth, (req, res) => {
  const quota = require('../services/aiQuota');
  res.json(quota.getUsage(req.user.id));
});

// ── 第 5 期第 23 项：登录设备 / 会话管理 ──

// 从 refresh_token cookie 反查当前会话 id；无从判断（如仅 PAT 调用）时返回 null
function resolveCurrentSessionId(req, userId) {
  const raw = req.cookies?.refresh_token;
  if (!raw) return null;
  const incomingHash = hashRefreshToken(raw);
  for (const t of authRepo.listRefreshTokenHashes(userId)) {
    if (t.token_sha256 ? t.token_sha256 === incomingHash : bcrypt.compareSync(raw, t.token_hash)) return t.id;
  }
  return null;
}

router.get('/me/sessions', requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const currentId = resolveCurrentSessionId(req, req.user.id);
  const sessions = authRepo.listSessions(req.user.id).map(s => ({
    ...s,
    current: s.id === currentId
  }));
  res.json({ sessions, current_session_id: currentId });
});

// 吊销指定会话；吊销当前会话时同步递增会话版本并清除 cookie，立即退出登录
router.post('/me/sessions/:id/revoke', requireAuth, (req, res) => {
  const sessionId = parseInt(req.params.id, 10);
  if (!Number.isInteger(sessionId) || sessionId <= 0) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '无效的会话编号。' });
  }
  const session = authRepo.getSession(req.user.id, sessionId);
  if (!session) {
    return sendNotFound(res, 'Session not found.');
  }
  const currentId = resolveCurrentSessionId(req, req.user.id);
  authRepo.deleteSession(req.user.id, sessionId);
  let loggedOut = false;
  if (sessionId === currentId) {
    // 当前会话被吊销：让已签发的 access token 立刻失效，避免最长 15 分钟的残留
    authRepo.bumpTokenVersion(req.user.id);
    res.clearCookie('refresh_token');
    loggedOut = true;
  }
  res.json({ revoked: true, logged_out: loggedOut });
});

// 一键下线其它设备：保留当前会话，不动 token_version（否则会连自己一起踢出）
router.post('/me/sessions/revoke-others', requireAuth, (req, res) => {
  const currentId = resolveCurrentSessionId(req, req.user.id);
  if (!currentId) {
    return res.status(400).json({ code: 2, reason: 'ERR_INVALID_STATE', message: '无法识别当前会话，请重新登录后再试。' });
  }
  const revoked = authRepo.deleteOtherSessions(req.user.id, currentId);
  res.json({ revoked });
});

// ── 第 5 期第 24 项：个人数据导出 ──
router.get('/me/export', requireAuth, (req, res) => {
  const me = usersRepo.get(req.user.id);
  if (!me) {
    return sendNotFound(res, 'User not found.');
  }
  const data = usersRepo.exportUserData(req.user.id);
  const filename = `noldoj-export-${me.username}-${new Date().toISOString().slice(0, 10)}.json`;
  res.set('Cache-Control', 'no-store');
  res.set('Content-Disposition', `attachment; filename="${filename}"`);
  res.type('application/json').send(JSON.stringify(data, null, 2));
});

// ── 第 5 期第 24 项：自助注销（永久删除账号及其关联数据）──
// 安全约束：需登录会话（中间件已禁止 PAT）、密码校验，启用 2FA 时还需动态验证码；
// su 账号与"最后一个管理员"不允许自助注销，避免站内失去管理入口。
router.post('/me/delete', requireAuth, async (req, res) => {
  const { password, code } = req.body || {};
  const me = usersRepo.get(req.user.id);
  if (!me) {
    return sendNotFound(res, 'User not found.');
  }
  if (me.role === 'su') {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: '超级管理员账号不能自助注销，请先移交超级管理员权限。' });
  }
  if (me.role === 'admin' && usersRepo.countAdmins() <= 1) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: '不能注销最后一个管理员账号。' });
  }
  if (!password || !bcrypt.compareSync(String(password), me.password_hash)) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: '登录密码不正确，无法注销账号。' });
  }
  if (me.totp_enabled && !verifyTotp(me.totp_secret, String(code || '').replace(/\s+/g, ''))) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: '请输入当前动态验证码以确认注销。' });
  }

  // 与管理员删除用户一致：先取文件清单，事务提交后再清磁盘（事务失败只留孤儿文件）
  const uploadDir = path.join(__dirname, '../../data/uploads');
  const files = usersRepo.listUserFiles(me.id);
  usersRepo.deleteUserCascade(me);
  for (const f of files) {
    try {
      const fp = path.resolve(uploadDir, path.basename(String(f.filename)));
      if (fp.startsWith(uploadDir) && fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {
      // 磁盘清理尽力而为
    }
  }
  audit(me, 'self-delete', me);
  require('../services/webhooks').dispatch('user.deleted', { user_id: me.id, username: me.username, self: true });
  res.clearCookie('refresh_token');
  res.json({ deleted: true, message: '账号及关联数据已永久删除。' });
});

router.put('/me', requireAuth, (req, res) => {
  const { nickname, signature, bio, hide_rating, hide_achievements, hide_dashboard, hide_favorites, public_code, preferred_language } = req.body;
  // 10.3: preferred_language 必须是已启用语言名之一，且限长，防止任意值/超长字符串入库
  if (preferred_language !== undefined && preferred_language !== null && preferred_language !== '') {
    const lang = String(preferred_language).slice(0, 32);
    const exists = usersRepo.findEnabledLanguage(lang);
    if (!exists) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'preferred_language 必须是已启用的语言。' });
    }
    if (preferred_language !== lang) req.body.preferred_language = lang;
  }
  const u = buildUpdates([
    { key: 'nickname', value: nickname, transform: v => sanitizeText(String(v ?? '').slice(0, 50)) },
    { key: 'signature', value: signature, transform: v => sanitizeText(String(v ?? '').slice(0, 1000)) },
    { key: 'bio', value: bio, transform: v => sanitizeText(String(v ?? '').slice(0, 100000)) },
    { key: 'hide_rating', value: hide_rating, transform: v => v ? 1 : 0 },
    { key: 'hide_achievements', value: hide_achievements, transform: v => v ? 1 : 0 },
    { key: 'hide_dashboard', value: hide_dashboard, transform: v => v ? 1 : 0 },
    { key: 'hide_favorites', value: hide_favorites, transform: v => v ? 1 : 0 },
    { key: 'public_code', value: public_code, transform: v => (v === 0 || v === false || v === '0') ? 0 : 1 },
    { key: 'preferred_language', value: req.body.preferred_language }
  ], { touchUpdatedAt: true });
  if (u.count === 0) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'No fields to update.' });
  }
  usersRepo.updateMe(req.user.id, u);
  const user = usersRepo.getMeSettings(req.user.id);
  res.json(user);
});

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const emailChangeSendLimit = createRateLimit({ windowMs: 60000, max: 3, key: req => `ec-send:${req.user?.id || ''}` });
const emailChangeVerifyLimit = createRateLimit({ windowMs: 60000, max: 10, key: req => `ec-verify:${req.user?.id || ''}` });

function requireJwtForEmailChange(req, res, next) {
  if (req.authType === 'pat') {
    return res.status(403).json({
      code: 6,
      reason: 'ERR_FORBIDDEN',
      message: '更换邮箱必须使用登录会话，不能使用私人访问令牌。'
    });
  }
  next();
}

function maskEmail(email) {
  const s = String(email || '');
  const idx = s.indexOf('@');
  if (idx <= 0) return s;
  const local = s.slice(0, idx);
  const domain = s.slice(idx);
  if (local.length <= 2) return local[0] + '***' + domain;
  return local.slice(0, 2) + '***' + local.slice(-1) + domain;
}

// 更换邮箱第一步：同时向旧邮箱（如已绑定）和新邮箱各发送独立验证码
router.post('/me/email/send-codes', requireAuth, requireJwtForEmailChange, emailChangeSendLimit, async (req, res) => {
  const newEmail = String(req.body?.new_email || '').trim().toLowerCase();
  if (!newEmail || newEmail.length > 120 || !EMAIL_RE.test(newEmail)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '请输入有效的新邮箱地址。' });
  }
  const currentUser = usersRepo.get(req.user.id);
  if (!currentUser) return sendNotFound(res, 'User not found.');
  const oldEmail = String(currentUser.email || '').trim().toLowerCase();
  if (oldEmail && oldEmail === newEmail) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '新邮箱不能与当前邮箱相同。' });
  }
  const occupied = usersRepo.findUserByEmail(newEmail);
  if (occupied && occupied.id !== currentUser.id) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '该新邮箱已被其他账号绑定。' });
  }
  if (!config.email.enabled || !config.email.apiKey) {
    return res.status(500).json({ code: 2, reason: 'ERR_INVALID_STATE', message: '邮件服务未启用，无法发送邮箱验证码。' });
  }

  const newKey = `change-new:${currentUser.id}:${newEmail}`;
  const newCode = generateCode();
  saveCode(newKey, newCode);
  const sentNew = await emailService.sendEmailChangeEmail(newEmail, newCode, 'new');
  if (!sentNew) {
    return res.status(500).json({ code: 2, reason: 'ERR_INVALID_STATE', message: '新邮箱验证码发送失败，请稍后重试。' });
  }

  if (oldEmail) {
    const oldKey = `change-old:${currentUser.id}:${oldEmail}`;
    const oldCode = generateCode();
    saveCode(oldKey, oldCode);
    const sentOld = await emailService.sendEmailChangeEmail(oldEmail, oldCode, 'old');
    if (!sentOld) {
      return res.status(500).json({ code: 2, reason: 'ERR_INVALID_STATE', message: '原邮箱验证码发送失败，请稍后重试。' });
    }
    return res.json({
      message: '验证码已同时发送至原邮箱和新邮箱，请分别查收并同时填写。',
      requires_old_code: true,
      old_email_masked: maskEmail(oldEmail),
      new_email: newEmail
    });
  }

  return res.json({
    message: '验证码已发送至新邮箱，请查收。',
    requires_old_code: false,
    old_email_masked: '',
    new_email: newEmail
  });
});

// 更换邮箱第二步：旧邮箱验证码（如已绑定）与新邮箱验证码必须同时校验通过才更新
router.post('/me/email/change', requireAuth, requireJwtForEmailChange, emailChangeVerifyLimit, (req, res) => {
  const newEmail = String(req.body?.new_email || '').trim().toLowerCase();
  const newCode = String(req.body?.new_code || '').trim();
  const oldCode = String(req.body?.old_code || '').trim();
  if (!newEmail || newEmail.length > 120 || !EMAIL_RE.test(newEmail)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '请输入有效的新邮箱地址。' });
  }
  if (!newCode) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '请填写新邮箱验证码。' });
  }
  const currentUser = usersRepo.get(req.user.id);
  if (!currentUser) return sendNotFound(res, 'User not found.');
  const oldEmail = String(currentUser.email || '').trim().toLowerCase();
  if (oldEmail && oldEmail === newEmail) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '新邮箱不能与当前邮箱相同。' });
  }
  const occupied = usersRepo.findUserByEmail(newEmail);
  if (occupied && occupied.id !== currentUser.id) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '该新邮箱已被其他账号绑定。' });
  }

  const newKey = `change-new:${currentUser.id}:${newEmail}`;
  if (oldEmail) {
    if (!oldCode) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '必须同时填写原邮箱验证码和新邮箱验证码。' });
    }
    const oldKey = `change-old:${currentUser.id}:${oldEmail}`;
    // 先预校验两者，避免一个错误导致另一个正确验证码被提前核销
    const oldOk = verifyCode(oldKey, oldCode, { consume: false });
    const newOk = verifyCode(newKey, newCode, { consume: false });
    if (!oldOk && !newOk) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '原邮箱和新邮箱验证码均无效或已过期。' });
    }
    if (!oldOk) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '原邮箱验证码无效或已过期。' });
    }
    if (!newOk) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '新邮箱验证码无效或已过期。' });
    }
    verifyCode(oldKey, oldCode, { consume: true });
    verifyCode(newKey, newCode, { consume: true });
  } else {
    const newOk = verifyCode(newKey, newCode, { consume: true });
    if (!newOk) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '新邮箱验证码无效或已过期。' });
    }
  }

  usersRepo.updateEmail(currentUser.id, newEmail);
  audit(req.user, '更换绑定邮箱', { username: currentUser.username, id: currentUser.id });
  res.json({
    message: '邮箱已成功更换并完成验证。',
    email: newEmail,
    email_verified: 1
  });
});

router.put('/:id/rating', requireAuth, requirePermission('user.manage_rating'), (req, res) => {
  const { rating } = req.body;
  // D-L8: Number.isFinite 拦截 NaN/Infinity（typeof NaN === 'number'）
  if (typeof rating !== 'number' || !Number.isFinite(rating)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'rating must be a finite number.' });
  }
  const user = usersRepo.get(req.params.id);
  if (!user) {
    return sendNotFound(res, 'User not found.');
  }
  if (!canManage(req.user, user)) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Cannot modify a user with equal or higher privileges (except yourself).' });
  }
  usersRepo.setRating(req.params.id, Math.round(rating));
  res.json({ message: 'Rating updated.', rating: Math.round(rating) });
});

router.put('/:id/hide-rating', requireAuth, requirePermission('user.moderate'), (req, res) => {
  const { hide_rating } = req.body;
  const target = usersRepo.get(req.params.id);
  if (!target) {
    return sendNotFound(res, 'User not found.');
  }
  if (!canManage(req.user, target)) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Cannot modify a user with equal or higher privileges (except yourself).' });
  }
  usersRepo.setHideRating(req.params.id, hide_rating ? 1 : 0);
  res.json({ message: 'Hide rating updated.', hide_rating: hide_rating ? 1 : 0 });
});

router.put('/:id/submit-lock-exempt', requireAuth, requirePermission('user.manage_limits'), (req, res) => {
  const { submit_lock_exempt } = req.body;
  const target = usersRepo.get(req.params.id);
  if (!target) {
    return sendNotFound(res, 'User not found.');
  }
  if (!canManage(req.user, target)) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Cannot modify a user with equal or higher privileges (except yourself).' });
  }
  usersRepo.setSubmitLockExempt(req.params.id, submit_lock_exempt ? 1 : 0);
  res.json({ message: 'Submit lock exempt updated.', submit_lock_exempt: submit_lock_exempt ? 1 : 0 });
});

router.put('/:id/upload-limits', requireAuth, requirePermission('user.manage_limits'), (req, res) => {
  const { max_file_size, max_storage } = req.body;
  const target = usersRepo.get(req.params.id);
  if (!target) {
    return sendNotFound(res, 'User not found.');
  }
  if (!canManage(req.user, target)) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Cannot modify a user with equal or higher privileges (except yourself).' });
  }
  const fileSize = (typeof max_file_size === 'number' && max_file_size >= 0) ? Math.floor(max_file_size) : 0;
  const storage = (typeof max_storage === 'number' && max_storage >= 0) ? Math.floor(max_storage) : 0;
  usersRepo.setUploadLimits(req.params.id, fileSize, storage);
  res.json({ message: 'Upload limits updated.', max_file_size: fileSize, max_storage: storage });
});

router.get('/', requireAuth, requirePermission('user.view_list'), (req, res) => {
  const { page = 1, limit = 50, search = '', role = '' } = req.query;
  const { page: pageNum, limit: limitNum, offset } = parsePageLimit(page, limit, 50, 100);
  let where = 'WHERE 1=1';
  const params = [];
  if (search) {
    // 转义 LIKE 通配符，防止 % _ \ 被当作模式匹配
    const esc = String(search).replace(/[\\%_]/g, m => `\\${m}`);
    where += ' AND (u.username LIKE ? ESCAPE ? OR u.nickname LIKE ? ESCAPE ?)';
    params.push(`%${esc}%`, '\\', `%${esc}%`, '\\');
  }
  if (role) {
    where += ' AND COALESCE(r.slug, u.role) = ?';
    params.push(role);
  }
  const countWhere = where.replace(/\bu\./g, '').replace('COALESCE(r.slug, role) = ?', 'role = ?');
  const total = role
    ? usersRepo.countUsers('LEFT JOIN roles r ON r.id = users.role_id ' + where.replace(/\bu\./g, 'users.'), params)
    : usersRepo.countUsers(countWhere, params);
  const users = usersRepo.listUsers(where, params, limitNum, offset);
  res.json({ total, page: pageNum, limit: limitNum, users });
});

router.get('/:id', requireAuth, requirePermission('user.view_list'), (req, res) => {
  const user = usersRepo.getAdmin(req.params.id);
  if (!user) {
    return sendNotFound(res, 'User not found.');
  }
  const access = resolveUserAccess(user);
  res.json({
    ...user,
    role_slug: access.roleInfo.slug,
    role_name: access.roleInfo.name,
    permissions: access.permissions
  });
});

router.put('/:id/role', requireAuth, requirePermission('permission.manage'), (req, res) => {
  const { role, role_id } = req.body;
  let chosenRole;
  if (role_id !== undefined && role_id !== null && role_id !== '') {
    chosenRole = permRepo.getRoleById(parseInt(role_id, 10));
    if (!chosenRole) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Invalid role.' });
    }
  } else {
    chosenRole = permRepo.getRoleBySlug(role);
    if (!chosenRole && !isValidRole(role)) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Invalid role.' });
    }
  }
  const user = usersRepo.get(req.params.id);
  if (!user) {
    return sendNotFound(res, 'User not found.');
  }
  if (user.id === req.user.id) {
    return res.status(400).json({ code: 2, reason: 'ERR_INVALID_STATE', message: 'Cannot change your own role.' });
  }
  const nextIsSuper = chosenRole ? chosenRole.is_super : (role === 'su');
  if (user.role === 'su' && !nextIsSuper) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Cannot demote another super administrator.' });
  }
  if (nextIsSuper && !req.user.isSuper && req.user.role !== 'su') {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Only super administrators can assign su role.' });
  }
  const nextRoleCol = chosenRole ? (chosenRole.is_preset ? chosenRole.slug : 'user') : role;
  const nextRoleId = chosenRole ? chosenRole.id : null;
  usersRepo.setRole(req.params.id, nextRoleCol, nextRoleId);
  audit(req.user, 'change-role', { ...user, username: user.username, id: user.id });
  res.json({
    message: 'Role updated.',
    user: {
      id: user.id,
      username: user.username,
      role: nextRoleCol,
      role_id: nextRoleId,
      role_slug: chosenRole ? chosenRole.slug : nextRoleCol,
      role_name: chosenRole ? chosenRole.name : nextRoleCol
    }
  });
});

router.post('/:id/ban', requireAuth, requirePermission('user.moderate'), (req, res) => {
  const target = usersRepo.get(req.params.id);
  if (!target) {
    return sendNotFound(res, 'User not found.');
  }
  if (!canManage(req.user, target)) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Cannot ban a user with equal or higher privileges (except yourself).' });
  }
  usersRepo.ban(target.id);
  audit(req.user, 'ban', target);
  res.json({ message: 'User banned and logged out.' });
});

router.post('/:id/unban', requireAuth, requirePermission('user.moderate'), (req, res) => {
  const target = usersRepo.get(req.params.id);
  if (!target) {
    return sendNotFound(res, 'User not found.');
  }
  // 与 force-logout / ban 保持一致：管理员不得解封同级或更高权限的账号（su 账号）
  if (!canManage(req.user, target)) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Cannot unban a user with equal or higher privileges (except yourself).' });
  }
  usersRepo.unban(target.id);
  audit(req.user, 'unban', target);
  res.json({ message: 'User unbanned.' });
});

router.post('/:id/force-logout', requireAuth, requirePermission('user.moderate'), (req, res) => {
  const target = usersRepo.get(req.params.id);
  if (!target) {
    return sendNotFound(res, 'User not found.');
  }
  if (!canManage(req.user, target)) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Cannot force logout a user with equal or higher privileges (except yourself).' });
  }
  usersRepo.forceLogout(target.id);
  audit(req.user, 'force-logout', target);
  res.json({ message: 'User forced to logout.' });
});

router.post('/:id/reset-password', requireAuth, requirePermission('user.reset_password'), (req, res) => {
  const { new_password } = req.body;
  // 与注册/改密一致的强度要求: 至少 8 位，含字母，且含数字或符号；bcrypt 前 72 字节截断防御
  if (!isStrongPassword(new_password)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '密码至少 8 位，且须包含字母与数字或符号。' });
  }
  const user = usersRepo.get(req.params.id);
  if (!user) {
    return sendNotFound(res, 'User not found.');
  }
  if (!canManage(req.user, user)) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Cannot modify a user with equal or higher privileges (except yourself).' });
  }
  const hash = bcrypt.hashSync(new_password, 10);
  usersRepo.resetPassword(req.params.id, hash);
  audit(req.user, 'reset-password', user);
  res.json({ message: 'Password reset successfully.' });
});

router.post('/sudo-login', requireAuth, requirePermission('user.sudo_login'), (req, res) => {
  const { user_id } = req.body;
  if (!user_id) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'user_id is required.' });
  }
  const target = usersRepo.get(user_id);
  if (!target) {
    return sendNotFound(res, 'User not found.');
  }
  // 封禁用户不允许 sudo 登录，防止绕过封禁
  if (target.banned) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: '该用户已被封禁，无法登录。' });
  }
  if (!canManage(req.user, target)) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Cannot modify a user with equal or higher privileges (except yourself).' });
  }
  const token = generateAccessToken(target.id);
  const access = resolveUserAccess(target);
  audit(req.user, 'sudo-login', target);
  res.json({
    access_token: token,
    user: {
      id: target.id,
      username: target.username,
      nickname: target.nickname,
      role: target.role,
      role_id: target.role_id || access.roleInfo.id,
      role_slug: access.roleInfo.slug,
      role_name: access.roleInfo.name,
      is_super: access.isSuper,
      permissions: access.permissions
    }
  });
});

router.post('/', requireAuth, requirePermission('user.create'), (req, res) => {
  const { username, password, nickname, role, role_id } = req.body;
  if (!username || !password) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Username and password are required.' });
  }
  // 与注册接口一致的强度要求
  if (!isStrongPassword(password)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '密码至少 8 位，且须包含字母与数字或符号。' });
  }
  // 与注册接口一致的字符集限制
  if (!/^[a-zA-Z0-9_.-]+$/.test(username)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Username may only contain letters, digits, underscore, dot and dash.' });
  }
  let chosenRole = null;
  if (role_id !== undefined && role_id !== null && role_id !== '') {
    chosenRole = permRepo.getRoleById(parseInt(role_id, 10));
    if (!chosenRole) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Invalid role.' });
    }
  } else if (role) {
    chosenRole = permRepo.getRoleBySlug(role);
    if (!chosenRole && !isValidRole(role)) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Invalid role.' });
    }
  }
  const existing = usersRepo.findUserByUsername(username);
  if (existing) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Username already exists.' });
  }
  const hash = bcrypt.hashSync(password, 10);
  const roleCol = chosenRole ? (chosenRole.is_preset ? chosenRole.slug : 'user') : (role || 'user');
  const roleIdVal = chosenRole ? chosenRole.id : null;
  const newId = usersRepo.createUser(username, hash, nickname || username, roleCol, roleIdVal);
  res.status(201).json({
    message: 'User created.',
    user: { id: newId, username, role: roleCol, role_id: roleIdVal }
  });
});

router.delete('/:id', requireAuth, requirePermission('user.delete'), (req, res) => {
  const target = usersRepo.get(req.params.id);
  if (!target) {
    return sendNotFound(res, 'User not found.');
  }
  // D-L7: 同级（su）不可互删，仅可管理严格低级别
  if (!canManage(req.user, target)) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Cannot delete a user with equal or higher privileges.' });
  }
  if (target.role === 'su') {
    const suCount = usersRepo.countSuperAdmins();
    if (suCount <= 1) {
      return res.status(400).json({ code: 2, reason: 'ERR_INVALID_STATE', message: 'Cannot delete the last super administrator.' });
    }
  }
  // R9-20: 先取待删文件清单（读操作留在路由层、位于事务之前）；磁盘删除挪到事务提交之后
  //（DB 原子性优先，单个文件删失败只留磁盘孤儿）
  const uploadDir = path.join(__dirname, '../../data/uploads');
  const files = usersRepo.listUserFiles(target.id);

  // 18 条连删的原子事务整体封装在 repositories/users.js 的 deleteUserCascade 中
  usersRepo.deleteUserCascade(target);

  for (const f of files) {
    try {
      const fp = path.resolve(uploadDir, path.basename(String(f.filename)));
      if (fp.startsWith(uploadDir) && fs.existsSync(fp)) fs.unlinkSync(fp);
    } catch {
      // 磁盘清理尽力而为：事务已提交，失败仅留孤儿文件
    }
  }
  audit(req.user, 'delete-user', target);
  res.json({ message: 'User deleted.' });
});

module.exports = router;
