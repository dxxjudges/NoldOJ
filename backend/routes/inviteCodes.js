const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const inviteCodesRepo = require('../repositories/inviteCodes');
const config = require('../config/config');
const { requireAuth, requirePermission } = require('../middleware/auth');
const { parsePageLimit } = require('../utils/pagination');
const { sanitizeText, sanitizeLog } = require('../utils/securityHelpers');
const { sendNotFound } = require('../utils/apiErrors');
const { logInfo } = require('../utils/logger');

const router = express.Router();

// 去掉易混淆字符（I/O/0/1），便于口头或手抄分发
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function generateCode() {
  const bytes = crypto.randomBytes(10);
  let raw = '';
  for (let i = 0; i < 10; i++) raw += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}

function generateUniqueCodes(count) {
  const codes = new Set();
  let guard = 0;
  while (codes.size < count && guard < count * 20) {
    guard++;
    codes.add(generateCode());
  }
  return [...codes];
}

function audit(req, action, detail) {
  logInfo('AUDIT', `${action}: operator=${sanitizeLog(req.user.username)}(id=${req.user.id}) ${sanitizeLog(detail || '')}`);
}

// 顶栏开关：自行注册是否需要邀请码（system.settings）
router.get('/settings', requireAuth, requirePermission('system.settings'), (req, res) => {
  res.json({ invite_required: config.register.inviteRequired, register_enabled: config.register.enabled });
});

router.put('/settings', requireAuth, requirePermission('system.settings'), (req, res) => {
  const { invite_required } = req.body;
  if (typeof invite_required !== 'boolean') {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'invite_required 必须为布尔值。' });
  }
  try {
    const lines = [
      '# 是否允许访客自行注册 (R12-3)',
      '# true = 开放注册 / false = 仅管理员创建账号',
      `REGISTER_ENABLED=${config.register.enabled ? 'true' : 'false'}`,
      '# 自行注册是否必须携带邀请码',
      `INVITE_REQUIRED=${invite_required ? 'true' : 'false'}`,
      ''
    ];
    fs.writeFileSync(config.register.path, lines.join('\n'), 'utf8');
  } catch (err) {
    return res.status(500).json({ code: 2, reason: 'ERR_INTERNAL', message: '写入配置失败: ' + sanitizeLog(String(err.message || err)) });
  }
  config.register.inviteRequired = invite_required;
  audit(req, invite_required ? '开启注册邀请码' : '关闭注册邀请码', '');
  res.json({ invite_required });
});

// 列表：仅超管（邀请码等同于建号凭证）
router.get('/', requireAuth, requirePermission('user.create'), (req, res) => {
  const { page = 1, limit = 50, keyword = '' } = req.query;
  const { page: pageNum, limit: limitNum, offset } = parsePageLimit(page, limit, 50, 200);
  const { total, codes } = inviteCodesRepo.listCodes({ keyword, limit: limitNum, offset });
  res.json({ total, page: pageNum, limit: limitNum, codes });
});

router.post('/', requireAuth, requirePermission('user.create'), (req, res) => {
  const { count = 1, max_uses = 1, expires_at = null, note = '' } = req.body || {};
  const countNum = parseInt(count, 10);
  if (!Number.isInteger(countNum) || countNum < 1 || countNum > 50) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '一次最多生成 50 个邀请码。' });
  }
  const maxUsesNum = parseInt(max_uses, 10);
  if (!Number.isInteger(maxUsesNum) || maxUsesNum < 0 || maxUsesNum > 10000) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '可用次数须为 0-10000 的整数（0 表示不限）。' });
  }
  let expiresAt = null;
  if (expires_at) {
    // 只给日期时按当天结束计算，避免用户以为"当天仍有效"却提前失效
    const raw = /^\d{4}-\d{2}-\d{2}$/.test(String(expires_at)) ? `${expires_at} 23:59:59` : expires_at;
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '过期时间格式无效。' });
    }
    expiresAt = d.toISOString().slice(0, 19).replace('T', ' ');
  }
  const codes = generateUniqueCodes(countNum);
  inviteCodesRepo.createMany(codes, {
    maxUses: maxUsesNum,
    expiresAt,
    note: sanitizeText(note || '', 200),
    createdBy: req.user.id
  });
  audit(req, '生成注册邀请码', `count=${codes.length} max_uses=${maxUsesNum}`);
  res.status(201).json({ codes });
});

router.put('/:id', requireAuth, requirePermission('user.create'), (req, res) => {
  const code = inviteCodesRepo.getById(req.params.id);
  if (!code) return sendNotFound(res, 'Invite code not found.');
  const { disabled } = req.body || {};
  if (typeof disabled === 'boolean') {
    inviteCodesRepo.setDisabled(code.id, disabled);
    audit(req, disabled ? '禁用注册邀请码' : '启用注册邀请码', `id=${code.id}`);
  }
  const updated = inviteCodesRepo.getById(code.id);
  res.json(updated);
});

router.delete('/:id', requireAuth, requirePermission('user.create'), (req, res) => {
  const code = inviteCodesRepo.getById(req.params.id);
  if (!code) return sendNotFound(res, 'Invite code not found.');
  inviteCodesRepo.remove(code.id);
  audit(req, '删除注册邀请码', `id=${code.id}`);
  res.json({ message: 'Invite code deleted.' });
});

module.exports = router;
