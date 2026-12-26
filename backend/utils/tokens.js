// 共享 Token 签发逻辑（access/refresh），auth 与 users(sudo-login) 复用

const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const db = require('../database/db');
const config = require('../config/config');

// 读取用户当前会话版本；库中缺失（老库极端情况）时按 0 处理
function getTokenVersion(userId) {
  const row = db.prepare('SELECT token_version FROM users WHERE id = ?').get(userId);
  return row && Number.isInteger(row.token_version) ? row.token_version : 0;
}

// access token 内嵌会话版本 ver：强制登出/改密/关闭 2FA 时递增用户版本，
// 旧 token 在校验时版本不匹配即被拒绝（解决 force_logout_at 秒级时间戳的同秒竞态）。
// opts.amr 用于标记认证方式（如 ['pwd','totp']），便于审计。
function generateAccessToken(userId, opts = {}) {
  const ver = Number.isInteger(opts.tokenVersion) ? opts.tokenVersion : getTokenVersion(userId);
  const payload = { userId, ver };
  if (Array.isArray(opts.amr) && opts.amr.length > 0) payload.amr = opts.amr;
  return jwt.sign(payload, config.jwt.accessSecret, { expiresIn: config.jwt.accessExpiry, algorithm: 'HS256' });
}

function generateRefreshToken(userId) {
  const token = jwt.sign({ userId }, config.jwt.refreshSecret, { expiresIn: config.jwt.refreshExpiry, algorithm: 'HS256' });
  const hash = bcrypt.hashSync(token, 10);
  const prefix = token.slice(0, 24);
  const expiresAt = new Date(Date.now() + config.jwt.refreshExpiryMs).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
  db.prepare('INSERT INTO refresh_tokens (user_id, token_hash, token_prefix, expires_at) VALUES (?, ?, ?, ?)').run(userId, hash, prefix, expiresAt);
  return token;
}

// 两步验证挑战令牌：短期（5 分钟），带 stage 标记。
// 鉴权中间件会明确拒绝 stage 为 '2fa' 的令牌，确保它只能用于 /auth/2fa/verify。
function generateTwoFactorChallenge(userId) {
  return jwt.sign({ userId, stage: '2fa' }, config.jwt.accessSecret, { expiresIn: '5m', algorithm: 'HS256' });
}

function verifyTwoFactorChallenge(token) {
  const payload = jwt.verify(token, config.jwt.accessSecret, { algorithms: ['HS256'] });
  if (payload.stage !== '2fa') {
    const err = new Error('Invalid two-factor challenge token.');
    err.code = 'ERR_INVALID_CHALLENGE';
    throw err;
  }
  return payload;
}

module.exports = { generateAccessToken, generateRefreshToken, getTokenVersion, generateTwoFactorChallenge, verifyTwoFactorChallenge };
