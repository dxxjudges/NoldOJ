const jwt = require('jsonwebtoken');
const config = require('../config/config');
const db = require('../database/db');
const { ROLE_HIERARCHY } = require('../utils/roles');
const { attachUserAccess, hasPermission, hasAnyPermission, getUserPriority, PRESET_DEFINITIONS } = require('../utils/permissions');
const patRepo = require('../repositories/personalTokens');
const { isPatToken, verifyHash, parseScopes, parseResources, patResourceForPath, PAT_PREFIX_LEN } = require('../utils/personalTokens');

// JWT / 私人令牌统一鉴权中间件

const USER_FIELDS = 'id, username, nickname, role, role_id, banned, force_logout_at, token_version, submit_lock_exempt';

function authError(status, code, reason, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  err.reason = reason;
  return err;
}

function sendAuthError(res, err) {
  return res.status(err.status || 401).json({
    code: err.code || 5,
    reason: err.reason || 'ERR_UNAUTHORIZED',
    message: err.message
  });
}

function getBannedMessage() {
  return 'Account has been banned.';
}

function resolveJwt(token) {
  const payload = jwt.verify(token, config.jwt.accessSecret, { algorithms: ['HS256'] });
  // 两步验证挑战令牌（stage=2fa）只能用于 /auth/2fa/verify，不能当 access token 用
  if (payload.stage) {
    throw authError(401, 5, 'ERR_UNAUTHORIZED', 'Invalid token type.');
  }
  const user = db.prepare(`SELECT ${USER_FIELDS} FROM users WHERE id = ?`).get(payload.userId);
  if (!user) {
    throw authError(401, 5, 'ERR_UNAUTHORIZED', 'User not found.');
  }
  if (user.banned) {
    throw authError(403, 6, 'ERR_FORBIDDEN', getBannedMessage());
  }
  // 会话版本：强制登出/改密/关闭 2FA 后版本递增，旧 token 立即失效
  const currentVersion = Number.isInteger(user.token_version) ? user.token_version : 0;
  const tokenVersion = Number.isInteger(payload.ver) ? payload.ver : 0;
  if (tokenVersion !== currentVersion) {
    throw authError(401, 5, 'ERR_UNAUTHORIZED', 'You have been logged out.');
  }
  if (user.force_logout_at && payload.iat) {
    const forceTime = Math.floor(new Date(user.force_logout_at + 'Z').getTime() / 1000);
    if (payload.iat < forceTime) {
      throw authError(401, 5, 'ERR_UNAUTHORIZED', 'You have been logged out.');
    }
  }
  attachUserAccess(user);
  return { user, authType: 'jwt', scopes: null };
}

function resolvePat(token) {
  const candidates = patRepo.findByPrefix(token.slice(0, PAT_PREFIX_LEN));
  for (const row of candidates) {
    if (!verifyHash(token, row.token_hash)) continue;
    if (row.expires_at) {
      const expiresMs = Date.parse(`${row.expires_at.replace(' ', 'T')}Z`);
      if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
        throw authError(401, 5, 'ERR_UNAUTHORIZED', 'Token has expired.');
      }
    }
    const user = db.prepare(`SELECT ${USER_FIELDS} FROM users WHERE id = ?`).get(row.user_id);
    if (!user) {
      throw authError(401, 5, 'ERR_UNAUTHORIZED', 'User not found.');
    }
    if (user.banned) {
      throw authError(403, 6, 'ERR_FORBIDDEN', getBannedMessage());
    }
    patRepo.touchLastUsed(row.id); // 内部按 60 秒节流，避免每请求同步写库
    attachUserAccess(user);
    const scopes = parseScopes(row.scopes);
    const resources = parseResources(row.resources);
    return {
      user,
      authType: 'pat',
      scopes,
      resources,
      tokenId: row.id,
      patToken: {
        id: row.id,
        name: row.name,
        prefix: row.token_prefix,
        scopes,
        resources,
        expires_at: row.expires_at || null,
        permanent: !row.expires_at,
        last_used_at: row.last_used_at || null,
        created_at: row.created_at
      }
    };
  }
  throw authError(401, 5, 'ERR_UNAUTHORIZED', 'Invalid or expired token.');
}

function authenticate(token) {
  return isPatToken(token) ? resolvePat(token) : resolveJwt(token);
}

// 请求的规范化完整路径（baseUrl + path，去掉尾部斜杠）
function requestPath(req) {
  return `${req.baseUrl || ''}${req.path || ''}`.replace(/\/+$/, '') || '/';
}

// 私人令牌的权限判定：null=无需限制；'forbidden'=禁止 PAT 访问；其余为所需 scope
function requiredPatScope(req) {
  const full = requestPath(req);
  const method = req.method.toUpperCase();

  // 凭据自检接口无需任何 scope：任何有效令牌都可以查询自己
  if (full === '/api/v1/auth/tokeninfo') return null;

  // 凭证签发/管理类接口一律只允许登录会话，防止 PAT 自我提权或换出 JWT
  if (full === '/api/v1/users/me/tokens' || full.startsWith('/api/v1/users/me/tokens/')) return 'forbidden';
  if (full === '/api/v1/users/me/email' || full.startsWith('/api/v1/users/me/email/')) return 'forbidden';
  if (full === '/api/v1/auth/change-password') return 'forbidden';
  // 两步验证的配置与挑战接口一律只允许登录会话，防止 PAT 提权或绕过二次验证
  if (full === '/api/v1/auth/2fa' || full.startsWith('/api/v1/auth/2fa/')) return 'forbidden';
  if (full === '/api/v1/users/sudo-login') return 'forbidden';
  if (/^\/api\/v1\/users\/\d+\/reset-password$/.test(full)) return 'forbidden';
  // 注销账号是永久性操作，必须由登录会话 + 密码/2FA 二次确认，禁止 PAT 调用
  if (full === '/api/v1/users/me/delete') return 'forbidden';

  if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return 'read';
  // 本人账户相关的写操作统一归入 account（令牌管理已在上面按 forbidden 拦截）
  if (full === '/api/v1/users/me' || full.startsWith('/api/v1/users/me/')) return 'account';
  if (method === 'POST' && full === '/api/v1/submissions') return 'submit';
  if (/^\/api\/v1\/ide(\/|$)/.test(full) && method !== 'GET') return 'submit';
  if (method === 'POST' && /^\/api\/v1\/exams\/\d+\/submit$/.test(full)) return 'submit';
  if (method === 'POST' && /^\/api\/v1\/homeworks\/\d+\/questions\/\d+\/submit$/.test(full)) return 'submit';
  return 'write';
}

function denyPat(req, res, auth) {
  const needed = requiredPatScope(req);
  if (needed === 'forbidden') {
    res.status(403).json({
      code: 6,
      reason: 'ERR_FORBIDDEN',
      message: 'This endpoint requires a login session; personal access tokens cannot be used here.'
    });
    return true;
  }
  if (needed && !auth.scopes.includes(needed)) {
    res.status(403).json({
      code: 6,
      reason: 'ERR_FORBIDDEN',
      message: `Token missing required scope: ${needed}.`
    });
    return true;
  }
  // 资源维度细化：令牌配置了资源白名单时，请求必须落在白名单内
  const resource = patResourceForPath(requestPath(req));
  if (resource && Array.isArray(auth.resources) && auth.resources.length > 0 && !auth.resources.includes(resource)) {
    res.status(403).json({
      code: 6,
      reason: 'ERR_FORBIDDEN',
      message: `Token not allowed for resource: ${resource}.`
    });
    return true;
  }
  return false;
}

function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: 'Missing or invalid authorization header.' });
  }
  const token = authHeader.slice(7);
  let auth;
  try {
    auth = authenticate(token);
  } catch (err) {
    return sendAuthError(res, err);
  }
  if (auth.authType === 'pat' && denyPat(req, res, auth)) return;
  req.user = auth.user;
  req.authType = auth.authType;
  req.patScopes = auth.scopes;
  req.patResources = auth.resources || [];
  req.patToken = auth.patToken || null;
  next();
}

function optionalAuth(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    req.user = null;
    return next();
  }
  const token = authHeader.slice(7);
  try {
    const auth = authenticate(token);
    // PAT 在公开/可选鉴权路由上权限不足时退化为匿名，而不是报错
    if (auth.authType === 'pat') {
      const needed = requiredPatScope(req);
      const resource = patResourceForPath(requestPath(req));
      const resourceDenied = resource && Array.isArray(auth.resources)
        && auth.resources.length > 0 && !auth.resources.includes(resource);
      if (needed === 'forbidden' || (needed && !auth.scopes.includes(needed)) || resourceDenied) {
        req.user = null;
        req.authType = null;
        req.patScopes = null;
        req.patResources = [];
        req.patToken = null;
        return next();
      }
    }
    req.user = auth.user;
    req.authType = auth.authType;
    req.patScopes = auth.scopes;
    req.patResources = auth.resources || [];
    req.patToken = auth.patToken || null;
  } catch {
    req.user = null;
    req.authType = null;
    req.patScopes = null;
    req.patResources = [];
    req.patToken = null;
  }
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: 'Authentication required.' });
    }
    // 兼容按预设层级检查：同时考虑自定义角色的 priority
    const priorities = roles
      .filter(r => ROLE_HIERARCHY.includes(r))
      .map(r => (PRESET_DEFINITIONS[r] ? PRESET_DEFINITIONS[r].priority : 0));
    if (priorities.length === 0) return next();
    const minPriority = Math.min(...priorities);
    const userPriority = getUserPriority(req.user);
    if (userPriority < minPriority) {
      return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Insufficient permissions.' });
    }
    next();
  };
}

// 细化权限校验中间件：要求用户同时具备全部指定权限点
function requirePermission(...perms) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: 'Authentication required.' });
    }
    for (const p of perms) {
      if (!hasPermission(req.user, p)) {
        return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Insufficient permissions.' });
      }
    }
    next();
  };
}

// 细化权限校验中间件：要求用户至少具备指定权限点之一
function requireAnyPermission(...perms) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: 'Authentication required.' });
    }
    if (!hasAnyPermission(req.user, perms)) {
      return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Insufficient permissions.' });
    }
    next();
  };
}

module.exports = { requireAuth, optionalAuth, requireRole, requirePermission, requireAnyPermission };
