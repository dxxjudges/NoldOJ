const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const authRepo = require('../repositories/auth');
const inviteCodesRepo = require('../repositories/inviteCodes');
const config = require('../config/config');
const { requireAuth } = require('../middleware/auth');
const { createRateLimit } = require('../middleware/ratelimit');
const { generateCode, sendVerificationEmail, sendPasswordResetEmail, saveCode, verifyCode } = require('../services/email');
const { generateCaptcha, verifyCaptcha } = require('../services/captcha');
const { generateAccessToken, generateRefreshToken, generateTwoFactorChallenge, verifyTwoFactorChallenge, hashRefreshToken } = require('../utils/tokens');
const { isStrongPassword } = require('../utils/validation');
const { sanitizeText } = require('../utils/securityHelpers');
const { resolveUserAccess } = require('../utils/permissions');
const { generateSecret, buildOtpauthUrl, verifyTotp, generateRecoveryCodes, hashRecoveryCode, verifyRecoveryCode, countRecoveryCodes } = require('../utils/totp');
const { ojEventBus, CORE_EVENTS } = require('../mods/eventBus');
const { dispatch: dispatchWebhook } = require('../services/webhooks');

const { sendNotFound } = require('../utils/apiErrors');

const router = express.Router();
const registerRateLimit = createRateLimit({ windowMs: 3600000, max: 1 });
const loginRateLimit = createRateLimit({ windowMs: 60000, max: 10 });
const refreshRateLimit = createRateLimit({ windowMs: 60000, max: 30 });
const changePasswordRateLimit = createRateLimit({ windowMs: 60000, max: 5 });
// 两步验证：校验挑战码按挑战令牌维度限流，防 6 位数字被枚举；配置接口按用户限流
const twoFactorVerifyRateLimit = createRateLimit({ windowMs: 60000, max: 10, key: req => `2fa:${String(req.body?.challenge_token || '').slice(-24) || req.ip}` });
const twoFactorManageRateLimit = createRateLimit({ windowMs: 60000, max: 10, key: req => `2fam:${req.user?.id || req.ip}` });

// D-L1: 用户不存在时也执行一次 bcrypt 对比，抹平计时侧信道（防用户名枚举）。
// 必须使用合法（60 字符）的 bcrypt 哈希：长度非法时 bcryptjs 会直接返回 false 而不做计算，
// 使不存在用户的登录耗时降到 ~0ms，防护反而失效。
const DUMMY_PASSWORD_HASH = '$2b$10$w88DJEj0ZZrTXuepknSKbuPrCZKE4Rw2qQy.sWvTlQ.LOaEqRLlZ2';

// 统一的登录成功响应体：登录与 2FA 校验共用，避免两处字段漂移
function buildLoginPayload(user, accessToken) {
  const access = resolveUserAccess(user);
  return {
    access_token: accessToken,
    user: {
      id: user.id,
      username: user.username,
      nickname: user.nickname,
      role: user.role,
      role_id: user.role_id || access.roleInfo.id,
      role_slug: access.roleInfo.slug,
      role_name: access.roleInfo.name,
      role_priority: access.roleInfo.priority,
      is_super: access.isSuper,
      permissions: access.permissions,
      rating: user.rating,
      preferred_language: user.preferred_language || ''
    }
  };
}

// 2FA 配置类接口只允许登录会话（PAT 已在鉴权中间件按 forbidden 拦截，这里再兜底一层）
function requireJwtOnly(req, res, next) {
  if (req.authType === 'pat') {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: '两步验证设置仅支持登录会话，私人令牌不可操作。' });
  }
  next();
}

// 验证码校验中间件（login/register 共用）
function requireCaptcha(req, res, next) {
  if (config.captcha.enabled) {
    const { captcha_id, captcha_code } = req.body;
    if (!captcha_id || !captcha_code) {
      return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: '请完成验证码。' });
    }
    const ok = verifyCaptcha(captcha_id, captcha_code);
    if (!ok) {
      return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: '验证码错误，请重试。' });
    }
  }
  next();
}

// 会话元数据：用于"登录设备"展示（IP / User-Agent）
function sessionMeta(req) {
  return { ip: req.ip, userAgent: req.headers['user-agent'] || '' };
}

// 设置 refresh_token httpOnly cookie（login/register/refresh 共用）
function setRefreshCookie(res, refreshToken) {
  res.cookie('refresh_token', refreshToken, {
    httpOnly: true,
    secure: config.cookie.secure,
    sameSite: 'strict',
    maxAge: config.jwt.refreshExpiryMs
  });
}

router.get('/captcha', (req, res) => {
  if (!config.captcha.enabled) {
    return sendNotFound(res, 'Captcha disabled');
  }
  const captcha = generateCaptcha();
  // NoldOJ_CAPTCHA_DEBUG=1 时 generateCaptcha 返回 code（仅测试用），其余情况只有 id/svg
  res.json(captcha);
});

const emailCodeRateLimit = createRateLimit({ windowMs: 60000, max: 3, key: req => String(req.body?.email || '').toLowerCase() });
// 验证码校验接口独立限流，防止 6 位验证码被暴力枚举；限流键同时包含邮箱维度（D-M3）
const verifyCodeRateLimit = createRateLimit({ windowMs: 60000, max: 10, key: req => String(req.body?.email || '').toLowerCase() });
// 密码找回: 请求重置邮件独立限流，防止用他人邮箱轰炸
const forgotPasswordRateLimit = createRateLimit({ windowMs: 60000, max: 5, key: req => String(req.body?.email || '').toLowerCase() });
const resetPasswordRateLimit = createRateLimit({ windowMs: 60000, max: 10, key: req => String(req.body?.email || '').toLowerCase() });

router.post('/send-code', emailCodeRateLimit, requireCaptcha, async (req, res) => {
  const { email } = req.body;
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '请输入有效的邮箱地址。' });
  }
  // 不区分邮箱是否已注册，统一响应，防止枚举已注册邮箱
  const code = generateCode();
  saveCode(email, code);
  const sent = await sendVerificationEmail(email, code);
  if (!sent) {
    return res.status(500).json({ code: 2, reason: 'ERR_INVALID_STATE', message: '验证码发送失败，请稍后重试。' });
  }
  res.json({ message: '验证码已发送。' });
});

router.post('/verify-code', verifyCodeRateLimit, (req, res) => {
  const { email, code } = req.body;
  if (!email || !code) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '邮箱和验证码不能为空。' });
  }
  const ok = verifyCode(email, code, { consume: false });
  if (!ok) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '验证码无效或已过期。' });
  }
  res.json({ message: '验证成功。' });
});

// 密码找回第一步：校验用户名+邮箱匹配，向绑定邮箱发送重置验证码。
// 未绑定邮箱 / 用户名不存在 / 邮箱不匹配 → 发送失败（不泄露账号是否存在）
router.post('/forgot-password', forgotPasswordRateLimit, requireCaptcha, async (req, res) => {
  const { username, email } = req.body;
  if (!username || !email) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '用户名和邮箱不能为空。' });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '请输入有效的邮箱地址。' });
  }
  const user = authRepo.getUserAuth(username);
  // 用户不存在、未绑定邮箱、邮箱不匹配均视为发送失败，返回同一提示，防止枚举已注册账号
  if (!user || !user.email || !user.email_verified || user.email !== email) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '未找到与用户名匹配且已验证的邮箱，无法发送重置邮件。' });
  }
  if (!config.email.enabled || !config.email.apiKey) {
    return res.status(500).json({ code: 2, reason: 'ERR_INVALID_STATE', message: '邮件服务未启用，无法发送重置邮件。' });
  }
  const code = generateCode();
  saveCode(email, code);
  const sent = await sendPasswordResetEmail(email, code);
  if (!sent) {
    return res.status(500).json({ code: 2, reason: 'ERR_INVALID_STATE', message: '重置邮件发送失败，请稍后重试。' });
  }
  res.json({ message: '重置邮件已发送，请查收。' });
});

// 密码找回第二步：校验验证码后设置新密码，并使该账号所有会话失效
router.post('/reset-password', resetPasswordRateLimit, (req, res) => {
  const { username, email, code, new_password } = req.body;
  if (!username || !email || !code || !new_password) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '用户名、邮箱、验证码和新密码不能为空。' });
  }
  if (!isStrongPassword(new_password)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '密码至少 8 位，且须包含字母与数字或符号。' });
  }
  const user = authRepo.getUserAuth(username);
  if (!user || !user.email || !user.email_verified || user.email !== email) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '用户名与邮箱不匹配。' });
  }
  if (!verifyCode(email, code)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '验证码无效或已过期。' });
  }
  const hash = bcrypt.hashSync(new_password, 10);
  authRepo.resetPassword(user.id, hash);
  res.json({ message: '密码已重置，请使用新密码登录。' });
});

router.get('/email-enabled', (req, res) => {
  res.json({ enabled: config.email.enabled, invite_required: config.register.inviteRequired });
});

router.post('/login', loginRateLimit, requireCaptcha, async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Username and password are required.' });
  }

  const user = authRepo.getUserForLogin(username);
  // D-L1: 用户不存在时也执行一次 bcrypt 对比，抹平计时侧信道（防用户名枚举）
  if (!user) {
    bcrypt.compareSync(password, DUMMY_PASSWORD_HASH);
    return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: 'Invalid username or password.' });
  }
  if (!bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: 'Invalid username or password.' });
  }
  if (user.banned) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: '此账号已被封禁，请联系管理员解封。' });
  }
  const beforeLoginEvt = await ojEventBus.post(CORE_EVENTS.USER_BEFORE_LOGIN, {
    userId: user.id,
    username: user.username,
    ip: req.ip
  }, { cancelable: true });
  if (beforeLoginEvt.isCanceled()) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: beforeLoginEvt.getCancelReason() || '登录已被扩展模组拦截。' });
  }
  // 已启用两步验证：密码通过后先下发短期挑战令牌，TOTP/恢复码校验通过才签发正式会话
  if (user.totp_enabled) {
    return res.json({
      two_factor_required: true,
      challenge_token: generateTwoFactorChallenge(user.id)
    });
  }
  const accessToken = generateAccessToken(user.id, { amr: ['pwd'] });
  const refreshToken = generateRefreshToken(user.id, sessionMeta(req));

  setRefreshCookie(res, refreshToken);

  await ojEventBus.post(CORE_EVENTS.USER_AFTER_LOGIN, { userId: user.id, username: user.username, role: user.role });
  res.json(buildLoginPayload(user, accessToken));
});

// R12-3: 注册开关守卫——置于最前, 关闭时不消耗限流配额且优先返回明确错误
function requireRegisterOpen(req, res, next) {
  if (!config.register.enabled) {
    return res.status(403).json({ code: 6, reason: 'ERR_REGISTER_DISABLED', message: '本站已关闭自行注册，请联系管理员创建账号。' });
  }
  next();
}

router.post('/register', requireRegisterOpen, registerRateLimit, requireCaptcha, async (req, res) => {
  const { username, password, nickname, email, email_code, invite_code } = req.body;
  if (!username || !password) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Username and password are required.' });
  }

  // 邀请码前置校验：先给出明确失败原因，真正的原子消费发生在建号事务内
  if (config.register.inviteRequired) {
    if (!invite_code || !String(invite_code).trim()) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVITE_REQUIRED', message: '本站注册需要邀请码。' });
    }
    if (!inviteCodesRepo.findActive(invite_code)) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVITE_INVALID', message: '邀请码无效、已禁用或已被用完。' });
    }
  }

  if (config.email.enabled) {
    if (!email || !email_code) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '请先验证邮箱。' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '请输入有效的邮箱地址。' });
    }
    const emailExists = authRepo.findUserByEmail(email);
    if (emailExists) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '注册信息不可用，请更换用户名或邮箱后重试。' });
    }
    const codeOk = verifyCode(email, email_code);
    if (!codeOk) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '验证码无效或已过期。' });
    }
  }

  if (username.length < 3 || username.length > 32) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Username must be 3-32 characters.' });
  }
  // 限制字符集，防止控制字符/HTML 标记进入存储触发存储型 XSS
  if (!/^[a-zA-Z0-9_.-]+$/.test(username)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Username may only contain letters, digits, underscore, dot and dash.' });
  }
  if (!isStrongPassword(password)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '密码至少 8 位，且须包含字母与数字或符号。' });
  }
  const existing = authRepo.findUserByUsername(username);
  if (existing) {
    // 与格式错误返回相同信息，避免枚举已有用户名
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '注册信息不可用，请更换用户名或邮箱后重试。' });
  }
  const hash = bcrypt.hashSync(password, 10);
  const emailVerified = config.email.enabled && email ? 1 : 0;
  const safeNickname = sanitizeText(nickname || username, 50) || username;
  let registered;
  try {
    registered = authRepo.registerUser(username, hash, safeNickname, email || '', emailVerified, config.register.inviteRequired ? invite_code : null, sessionMeta(req));
  } catch (err) {
    if (err.code === 'ERR_INVITE_INVALID') {
      return res.status(400).json({ code: 1, reason: 'ERR_INVITE_INVALID', message: '邀请码无效、已禁用或已被用完。' });
    }
    throw err;
  }
  const newId = registered.id;
  const accessToken = registered.accessToken;
  const refreshToken = registered.refreshToken;

  setRefreshCookie(res, refreshToken);

  const regAccess = resolveUserAccess({ id: newId, role: 'user', role_id: null });
  await ojEventBus.post(CORE_EVENTS.USER_AFTER_REGISTER, { userId: newId, username, nickname: safeNickname });
  // 第 5 期第 29 项：注册事件对外投递（不阻塞注册响应）
  dispatchWebhook('user.registered', { user_id: newId, username, nickname: safeNickname });
  res.status(201).json({
    access_token: accessToken,
    user: {
      id: newId,
      username,
      nickname: safeNickname,
      role: 'user',
      role_id: regAccess.roleInfo.id,
      role_slug: regAccess.roleInfo.slug,
      role_name: regAccess.roleInfo.name,
      role_priority: regAccess.roleInfo.priority,
      is_super: false,
      permissions: regAccess.permissions,
      rating: 1500,
      preferred_language: ''
    }
  });
});

router.post('/refresh', refreshRateLimit, (req, res) => {
  const refreshToken = req.cookies?.refresh_token;
  if (!refreshToken) {
    return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: 'No refresh token provided.' });
  }
  try {
    const payload = jwt.verify(refreshToken, config.jwt.refreshSecret, { algorithms: ['HS256'] });
    const user = authRepo.getUserRefreshInfo(payload.userId);
    if (!user) {
      return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: 'User not found.' });
    }
    if (user.banned) {
      authRepo.deleteRefreshTokensByUser(payload.userId);
      return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Account has been banned.' });
    }
    if (user.force_logout_at && payload.iat) {
      const forceTime = Math.floor(new Date(user.force_logout_at + 'Z').getTime() / 1000);
      if (payload.iat < forceTime) {
        authRepo.deleteRefreshTokensByUser(payload.userId);
        return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: 'You have been logged out.' });
      }
    }
    const tokens = authRepo.listActiveRefreshTokens(payload.userId, refreshToken.slice(0, 24));
    const incomingHash = hashRefreshToken(refreshToken);
    let validToken = null;
    for (const t of tokens) {
      // 新行用 SHA-256 精确匹配；老行（token_sha256 为空）回退 bcrypt
      if (t.token_sha256 ? t.token_sha256 === incomingHash : bcrypt.compareSync(refreshToken, t.token_hash)) {
        validToken = t;
        break;
      }
    }
    if (!validToken) {
      return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: 'Invalid refresh token.' });
    }
    const rotated = authRepo.rotateRefreshToken(payload.userId, validToken.id);
    if (rotated.alreadyUsed) {
      return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: 'Refresh token already used, please login again.' });
    }
    setRefreshCookie(res, rotated.refreshToken);

    res.json({ access_token: rotated.accessToken });
  } catch {
    return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: 'Invalid or expired refresh token.' });
  }
});

router.post('/logout', (req, res) => {
  const refreshToken = req.cookies?.refresh_token;
  if (refreshToken) {
    try {
      const payload = jwt.verify(refreshToken, config.jwt.refreshSecret, { algorithms: ['HS256'] });
      // 删除当前 refresh token，并递增会话版本：已签发的 access token（含已通过 2FA 的会话）
      // 立即失效，而不是再存活最长 15 分钟。
      const tokens = authRepo.listRefreshTokenHashes(payload.userId);
      const incomingHash = hashRefreshToken(refreshToken);
      for (const t of tokens) {
        if (t.token_sha256 ? t.token_sha256 === incomingHash : bcrypt.compareSync(refreshToken, t.token_hash)) {
          authRepo.deleteRefreshToken(t.id);
          break;
        }
      }
      authRepo.bumpTokenVersion(payload.userId);
    } catch {
      // 注销尽力而为：无效/过期 token 或删除失败都不阻塞登出
    }
  }
  res.clearCookie('refresh_token');
  res.json({ message: 'Logged out successfully.' });
});

// ── 两步验证（TOTP）──
// 状态查询：是否已启用、是否有待确认密钥、剩余恢复码数量
router.get('/2fa/status', requireAuth, requireJwtOnly, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const info = authRepo.getTwoFactorInfo(req.user.id);
  res.json({
    enabled: !!(info && info.totp_enabled),
    enabled_at: info && info.totp_enabled_at ? info.totp_enabled_at : null,
    pending_secret: !!(info && info.totp_secret && !info.totp_enabled),
    recovery_codes_remaining: info ? countRecoveryCodes(info.totp_recovery_codes) : 0
  });
});

// 生成密钥：只写入待确认状态，用户需用认证器扫描/输入后提交 6 位验证码才会真正启用
router.post('/2fa/setup', requireAuth, requireJwtOnly, twoFactorManageRateLimit, (req, res) => {
  const user = authRepo.getUserById(req.user.id);
  if (!user) {
    return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: 'User not found.' });
  }
  if (user.totp_enabled) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_STATE', message: '两步验证已启用，如需重置请先关闭。' });
  }
  const secret = generateSecret();
  authRepo.setPendingTotpSecret(user.id, secret);
  res.set('Cache-Control', 'no-store').json({
    secret,
    otpauth_url: buildOtpauthUrl(secret, { issuer: 'NoldOJ', account: user.username }),
    issuer: 'NoldOJ',
    account: user.username
  });
});

// 启用：校验一次 TOTP 后置为启用，并一次性返回 10 个恢复码
router.post('/2fa/enable', requireAuth, requireJwtOnly, twoFactorManageRateLimit, (req, res) => {
  const code = String(req.body?.code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(code)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '请输入认证器中的 6 位动态验证码。' });
  }
  const user = authRepo.getUserById(req.user.id);
  if (!user) {
    return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: 'User not found.' });
  }
  if (user.totp_enabled) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_STATE', message: '两步验证已启用。' });
  }
  if (!user.totp_secret) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_STATE', message: '请先获取两步验证密钥。' });
  }
  if (!verifyTotp(user.totp_secret, code)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '动态验证码错误或已过期，请重试。' });
  }
  const recoveryCodes = generateRecoveryCodes(10);
  authRepo.enableTotp(user.id, JSON.stringify(recoveryCodes.map(hashRecoveryCode)));
  res.set('Cache-Control', 'no-store').json({
    enabled: true,
    recovery_codes: recoveryCodes,
    message: '两步验证已启用，请妥善保存恢复码（每个只能使用一次）。'
  });
});

// 关闭：需密码或当前 TOTP 二次确认；关闭后递增会话版本并吊销全部会话，强制重新登录
router.post('/2fa/disable', requireAuth, requireJwtOnly, twoFactorManageRateLimit, (req, res) => {
  const { password, code } = req.body || {};
  const user = authRepo.getUserById(req.user.id);
  if (!user) {
    return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: 'User not found.' });
  }
  if (!user.totp_enabled) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_STATE', message: '当前未启用两步验证。' });
  }
  const pwdOk = !!password && bcrypt.compareSync(String(password), user.password_hash);
  const codeOk = !!code && verifyTotp(user.totp_secret, code);
  if (!pwdOk && !codeOk) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: '请提供正确的登录密码或当前动态验证码以确认关闭。' });
  }
  authRepo.disableTotp(user.id);
  authRepo.revokeAllSessions(user.id);
  res.clearCookie('refresh_token');
  res.json({ disabled: true, message: '两步验证已关闭，所有会话已注销，请重新登录。' });
});

// 登录第二步：用挑战令牌 + TOTP/恢复码换取正式会话
router.post('/2fa/verify', twoFactorVerifyRateLimit, async (req, res) => {
  const { challenge_token, code, recovery_code } = req.body || {};
  if (!challenge_token) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '缺少两步验证挑战令牌。' });
  }
  let payload;
  try {
    payload = verifyTwoFactorChallenge(challenge_token);
  } catch {
    return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: '两步验证挑战已过期，请重新登录。' });
  }
  const user = authRepo.getUserById(payload.userId);
  if (!user || !user.totp_enabled || !user.totp_secret) {
    return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: '该账号未启用两步验证。' });
  }
  if (user.banned) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: '此账号已被封禁，请联系管理员解封。' });
  }
  let remaining = null;
  let ok = false;
  if (recovery_code) {
    const result = verifyRecoveryCode(user.totp_recovery_codes, recovery_code);
    if (result.ok) {
      ok = true;
      remaining = result.remaining;
    }
  } else if (verifyTotp(user.totp_secret, code)) {
    ok = true;
  }
  if (!ok) {
    return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: '动态验证码或恢复码错误，请重试。' });
  }
  if (remaining !== null) {
    authRepo.updateRecoveryCodes(user.id, remaining);
  }
  const accessToken = generateAccessToken(user.id, { amr: ['pwd', 'totp'] });
  const refreshToken = generateRefreshToken(user.id, sessionMeta(req));
  setRefreshCookie(res, refreshToken);
  await ojEventBus.post(CORE_EVENTS.USER_AFTER_LOGIN, { userId: user.id, username: user.username, role: user.role });
  res.json(buildLoginPayload(user, accessToken));
});

// 凭据自检：返回当前使用的凭据类型、对应用户；PAT 额外返回权限范围与到期信息。
// 该接口不对 scope 设限，任何有效凭据都可以查询自己。
router.get('/tokeninfo', requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const payload = {
    auth_type: req.authType,
    user: {
      id: req.user.id,
      username: req.user.username,
      nickname: req.user.nickname,
      role: req.user.role
    },
    token: req.authType === 'pat' ? { ...req.patToken } : null
  };
  if (payload.token) {
    const expiresMs = payload.token.expires_at
      ? Date.parse(`${payload.token.expires_at.replace(' ', 'T')}Z`)
      : null;
    payload.token.expired = !!expiresMs && expiresMs <= Date.now();
  }
  res.json(payload);
});

router.post('/change-password', requireAuth, changePasswordRateLimit, (req, res) => {
  const { old_password, new_password } = req.body;
  if (!old_password || !new_password) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Old and new password are required.' });
  }
  if (!isStrongPassword(new_password)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '密码至少 8 位，且须包含字母与数字或符号。' });
  }
  const user = authRepo.getUserById(req.user.id);
  if (!bcrypt.compareSync(old_password, user.password_hash)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Old password is incorrect.' });
  }
  const hash = bcrypt.hashSync(new_password, 10);
  authRepo.changePassword(req.user.id, hash);
  res.json({ message: 'Password changed successfully.' });
});

module.exports = router;

