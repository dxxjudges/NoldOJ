// test/totp.test.js —— TOTP（RFC 6238）与恢复码实现
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  base32Encode,
  base32Decode,
  generateHotp,
  generateTotp,
  verifyTotp,
  generateSecret,
  buildOtpauthUrl,
  generateRecoveryCodes,
  hashRecoveryCode,
  verifyRecoveryCode,
  countRecoveryCodes
} = require('../utils/totp');

// RFC 6238 附录 B 的 SHA1 测试密钥（ASCII "12345678901234567890"）
const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890'));

describe('TOTP 核心算法', () => {
  it('base32 编解码可往返', () => {
    assert.equal(RFC_SECRET, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    const raw = crypto.randomBytes(32);
    assert.deepEqual(base32Decode(base32Encode(raw)), raw);
  });

  it('HOTP 计数器 0 生成固定值', () => {
    // RFC 4226 附录 D：secret="12345678901234567890", counter=0 → 755224（6 位）
    assert.equal(generateHotp(RFC_SECRET, 0), '755224');
  });

  it('符合 RFC 6238 测试向量（6 位）', () => {
    assert.equal(generateTotp(RFC_SECRET, { now: 59 * 1000 }), '287082');
    assert.equal(generateTotp(RFC_SECRET, { now: 1111111109 * 1000 }), '081804');
    assert.equal(generateTotp(RFC_SECRET, { now: 1234567890 * 1000 }), '005924');
  });

  it('verifyTotp 校验当前窗口并拒绝错误码', () => {
    const now = 1234567890 * 1000;
    const code = generateTotp(RFC_SECRET, { now });
    assert.equal(verifyTotp(RFC_SECRET, code, { now, window: 0 }), true);
    assert.equal(verifyTotp(RFC_SECRET, '000000', { now, window: 0 }), false);
    assert.equal(verifyTotp(RFC_SECRET, '12345', { now }), false);
    assert.equal(verifyTotp(RFC_SECRET, 'abcdef', { now }), false);
  });

  it('允许 ±1 个时间窗的时钟漂移', () => {
    const previousWindow = generateTotp(RFC_SECRET, { now: 59 * 1000 });
    // 89 秒属于下一个窗口，窗口 1 仍应接受上一窗口的验证码
    assert.equal(verifyTotp(RFC_SECRET, previousWindow, { now: 89 * 1000, window: 1 }), true);
    assert.equal(verifyTotp(RFC_SECRET, previousWindow, { now: 89 * 1000, window: 0 }), false);
  });

  it('生成密钥与 otpauth 链接', () => {
    const secret = generateSecret();
    assert.match(secret, /^[A-Z2-7]+$/);
    const url = buildOtpauthUrl(secret, { issuer: 'NoldOJ', account: 'alice' });
    assert.ok(url.startsWith('otpauth://totp/NoldOJ%3Aalice?'));
    assert.ok(url.includes(`secret=${secret}`));
    assert.ok(url.includes('algorithm=SHA1'));
    assert.equal(verifyTotp(secret, generateTotp(secret)), true);
  });
});

describe('恢复码', () => {
  it('恢复码一次性消费且不重复', () => {
    const codes = generateRecoveryCodes(3);
    assert.equal(codes.length, 3);
    const stored = JSON.stringify(codes.map(hashRecoveryCode));
    assert.equal(countRecoveryCodes(stored), 3);

    const first = verifyRecoveryCode(stored, codes[1]);
    assert.equal(first.ok, true);
    assert.equal(countRecoveryCodes(first.remaining), 2);

    const reused = verifyRecoveryCode(first.remaining, codes[1]);
    assert.equal(reused.ok, false);

    const other = verifyRecoveryCode(first.remaining, codes[0]);
    assert.equal(other.ok, true);
  });

  it('格式容错：忽略连字符与大小写', () => {
    const code = 'ABCDE-12345';
    const stored = JSON.stringify([hashRecoveryCode(code)]);
    assert.equal(verifyRecoveryCode(stored, 'abcde12345').ok, true);
  });

  it('无效存储或无效码返回失败', () => {
    assert.equal(verifyRecoveryCode('not-json', 'x').ok, false);
    assert.equal(verifyRecoveryCode('[]', '').ok, false);
    assert.equal(verifyRecoveryCode(JSON.stringify(['deadbeef']), '123456').ok, false);
  });
});
