// repositories/inviteCodes.js —— 注册邀请码数据访问层
const db = require('../database/db');

// 邀请码统一大写存储/比较，去掉用户输入的首尾空白与内部空格
function normalizeCode(code) {
  return String(code || '').replace(/\s+/g, '').toUpperCase();
}

const ACTIVE_SQL = "disabled = 0 AND (expires_at IS NULL OR expires_at > datetime('now')) AND (max_uses = 0 OR used_count < max_uses)";

function listCodes({ keyword = '', limit = 50, offset = 0 } = {}) {
  const kw = String(keyword || '').trim();
  const where = kw ? 'WHERE code LIKE ? OR note LIKE ?' : '';
  const params = kw ? [`%${kw}%`, `%${kw}%`] : [];
  const total = db.prepare(`SELECT COUNT(*) AS c FROM invite_codes ${where}`).get(...params).c;
  const codes = db.prepare(`SELECT * FROM invite_codes ${where} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  return { total, codes };
}

function getById(id) {
  return db.prepare('SELECT * FROM invite_codes WHERE id = ?').get(id);
}

function findActive(code) {
  return db.prepare(`SELECT * FROM invite_codes WHERE code = ? AND ${ACTIVE_SQL}`).get(normalizeCode(code));
}

// 原子消费一次：并发注册时后到者 changes=0，由调用方判定为已用完
function consume(code) {
  return db.prepare(`UPDATE invite_codes SET used_count = used_count + 1, last_used_at = datetime('now') WHERE code = ? AND ${ACTIVE_SQL}`).run(normalizeCode(code));
}

// 批量插入邀请码；任一冲突（极小概率撞码）整批回滚，避免返回半个批次
function createMany(codes, { maxUses = 1, expiresAt = null, note = '', createdBy = null } = {}) {
  try {
    db.exec('BEGIN');
    const stmt = db.prepare('INSERT INTO invite_codes (code, max_uses, expires_at, note, created_by) VALUES (?, ?, ?, ?, ?)');
    for (const code of codes) stmt.run(code, maxUses, expiresAt, note, createdBy);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* 回滚失败不掩盖原始错误 */ }
    throw err;
  }
}

function setDisabled(id, disabled) {
  return db.prepare('UPDATE invite_codes SET disabled = ? WHERE id = ?').run(disabled ? 1 : 0, id);
}

function remove(id) {
  return db.prepare('DELETE FROM invite_codes WHERE id = ?').run(id);
}

module.exports = { normalizeCode, listCodes, getById, findActive, consume, createMany, setDisabled, remove };
