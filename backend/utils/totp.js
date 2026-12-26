// 两步验证（TOTP，RFC 6238）最小实现：仅依赖 Node 内置 crypto，不引入外部包。
// - base32 编解码（RFC 4648，无填充）
// - HOTP/TOTP 生成与校验（HMAC-SHA1，6 位，30 秒步长，允许 ±1 个时间窗）
// - 恢复码生成与一次性校验（只存 SHA-256 摘要）
const crypto = require('crypto');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const DEFAULT_DIGITS = 6;
const DEFAULT_STEP = 30;
const DEFAULT_WINDOW = 1;
const SECRET_BYTES = 20; // 160 bit，与主流认证器一致

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error('Invalid base32 character');
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function asSecretBuffer(secret) {
  if (Buffer.isBuffer(secret)) return secret;
  return base32Decode(secret);
}

// HOTP：HMAC-SHA1 + 动态截断（RFC 4226）
function generateHotp(secret, counter, digits = DEFAULT_DIGITS) {
  const key = asSecretBuffer(secret);
  const msg = Buffer.alloc(8);
  const high = Math.floor(counter / 0x100000000);
  msg.writeUInt32BE(high >>> 0, 0);
  msg.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  const mod = 10 ** digits;
  return String(binary % mod).padStart(digits, '0');
}

function currentCounter(nowMs = Date.now(), step = DEFAULT_STEP) {
  return Math.floor(nowMs / 1000 / step);
}

function generateTotp(secret, opts = {}) {
  const digits = opts.digits || DEFAULT_DIGITS;
  const step = opts.step || DEFAULT_STEP;
  const nowMs = Number.isFinite(opts.now) ? opts.now : Date.now();
  return generateHotp(secret, currentCounter(nowMs, step), digits);
}

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifyTotp(secret, code, opts = {}) {
  const clean = String(code ?? '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean)) return false;
  let key;
  try { key = asSecretBuffer(secret); } catch { return false; }
  if (!key || key.length === 0) return false;
  const step = opts.step || DEFAULT_STEP;
  const window = Number.isInteger(opts.window) ? opts.window : DEFAULT_WINDOW;
  const nowMs = Number.isFinite(opts.now) ? opts.now : Date.now();
  const center = currentCounter(nowMs, step);
  for (let i = -window; i <= window; i++) {
    if (timingSafeEqualStr(generateHotp(key, center + i, DEFAULT_DIGITS), clean)) return true;
  }
  return false;
}

function generateSecret(bytes = SECRET_BYTES) {
  return base32Encode(crypto.randomBytes(bytes));
}

function buildOtpauthUrl(secret, opts = {}) {
  const issuer = opts.issuer || 'NoldOJ';
  const account = opts.account || 'user';
  const label = encodeURIComponent(`${issuer}:${account}`);
  const params = new URLSearchParams({
    secret: String(secret || ''),
    issuer,
    algorithm: 'SHA1',
    digits: String(DEFAULT_DIGITS),
    period: String(DEFAULT_STEP)
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

function normalizeRecoveryCode(code) {
  return String(code ?? '').toLowerCase().replace(/[^0-9a-f]/g, '');
}

function hashRecoveryCode(code) {
  const normalized = normalizeRecoveryCode(code);
  if (!normalized) return '';
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

// 生成 n 个一次性恢复码（xxxxx-xxxxx 形式，10 位十六进制）
function generateRecoveryCodes(count = 10) {
  const codes = [];
  for (let i = 0; i < count; i++) {
    const raw = crypto.randomBytes(5).toString('hex');
    codes.push(`${raw.slice(0, 5)}-${raw.slice(5)}`);
  }
  return codes;
}

// 校验并原子消费一个恢复码：成功时返回剔除该码后的 JSON，失败时原样返回
function verifyRecoveryCode(storedJson, code) {
  const hashed = hashRecoveryCode(code);
  if (!hashed) return { ok: false, remaining: storedJson };
  let list;
  try {
    list = JSON.parse(storedJson || '[]');
  } catch {
    return { ok: false, remaining: storedJson };
  }
  if (!Array.isArray(list)) return { ok: false, remaining: storedJson };
  const idx = list.indexOf(hashed);
  if (idx === -1) return { ok: false, remaining: storedJson };
  list.splice(idx, 1);
  return { ok: true, remaining: JSON.stringify(list) };
}

function countRecoveryCodes(storedJson) {
  try {
    const list = JSON.parse(storedJson || '[]');
    return Array.isArray(list) ? list.length : 0;
  } catch {
    return 0;
  }
}

module.exports = {
  BASE32_ALPHABET,
  DEFAULT_DIGITS,
  DEFAULT_STEP,
  DEFAULT_WINDOW,
  base32Encode,
  base32Decode,
  generateHotp,
  generateTotp,
  verifyTotp,
  generateSecret,
  buildOtpauthUrl,
  hashRecoveryCode,
  normalizeRecoveryCode,
  generateRecoveryCodes,
  verifyRecoveryCode,
  countRecoveryCodes
};
