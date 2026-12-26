// test/ai-context.test.js —— AI 上下文截断与脱敏
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  redactSensitive,
  truncateForAi,
  sanitizeAiContext,
  DEFAULT_MAX_CHARS
} = require('../utils/aiContext');

describe('AI 上下文脱敏', () => {
  it('屏蔽 JWT、私人令牌与 Bearer 头', () => {
    const text = 'a eyJhbGciOiJIUzI1NiJ9.eyJ1c2VySWQiOjF9.abcdefghij b '
      + 'noldoj_pat_abcdefghijklmnop Authorization: Bearer abc.def.ghi';
    const out = redactSensitive(text);
    assert.match(out, /\[REDACTED_TOKEN\]/);
    assert.match(out, /Bearer \[REDACTED\]/);
    assert.ok(!out.includes('eyJhbGciOiJIUzI1NiJ9'));
    assert.ok(!out.includes('noldoj_pat_abcdefghijklmnop'));
  });

  it('屏蔽 PEM 私钥块', () => {
    const text = '-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAK\n-----END RSA PRIVATE KEY-----';
    assert.equal(redactSensitive(text), '[REDACTED_PRIVATE_KEY]');
  });

  it('屏蔽邮箱、手机号、IPv4 与绝对路径', () => {
    const text = 'mail: alice@example.com, tel: 13800138000, ip: 10.20.30.40, '
      + 'file: C:\\Users\\alice\\secret\\main.cpp, unix: /home/alice/project/a.cpp';
    const out = redactSensitive(text);
    assert.match(out, /\[REDACTED_EMAIL\]/);
    assert.match(out, /\[REDACTED_PHONE\]/);
    assert.match(out, /\[REDACTED_IP\]/);
    assert.match(out, /\[REDACTED_PATH\]/);
    assert.ok(!out.includes('alice@example.com'));
    assert.ok(!out.includes('13800138000'));
    assert.ok(!out.includes('10.20.30.40'));
    assert.ok(!out.includes('C:\\Users\\alice'));
    assert.ok(!out.includes('/home/alice'));
  });

  it('屏蔽 password / token / api_key 之类的赋值', () => {
    const text = 'password = "hunter2"; api_key: sk-123456789; token=abcdef123456;';
    const out = redactSensitive(text);
    assert.ok(!out.includes('hunter2'));
    assert.ok(!out.includes('sk-123456789'));
    assert.ok(!out.includes('abcdef123456'));
    assert.match(out, /\[REDACTED\]/);
  });

  it('普通算法代码不被误伤', () => {
    const code = [
      '#include <iostream>',
      'int main() {',
      '  int a, b;',
      '  std::cin >> a >> b;',
      '  std::cout << a + b << "\\n";',
      '  return 0;',
      '}'
    ].join('\n');
    assert.equal(redactSensitive(code), code);
  });
});

describe('AI 上下文截断', () => {
  it('短文本原样返回', () => {
    assert.equal(truncateForAi('short text', 100), 'short text');
    assert.equal(sanitizeAiContext('hello', { maxChars: 100 }), 'hello');
  });

  it('超长文本保留头尾并标注截断', () => {
    const text = `${'H'.repeat(1000)}MIDDLE${'T'.repeat(200)}`;
    const out = truncateForAi(text, 200);
    assert.match(out, /已截断 \d+ 字符/);
    assert.ok(out.startsWith('H'));
    assert.ok(out.endsWith('T'));
    assert.ok(out.length < text.length);
  });

  it('可关闭脱敏只做截断（用于管理员可信的题面内容）', () => {
    const text = `alice@example.com ${'x'.repeat(500)}`;
    const out = sanitizeAiContext(text, { maxChars: 100, redact: false });
    assert.ok(out.startsWith('alice@example.com'));
    assert.ok(!out.includes('[REDACTED_EMAIL]'));
  });

  it('默认上限为 8000 字符', () => {
    assert.equal(DEFAULT_MAX_CHARS, 8000);
    const out = sanitizeAiContext('a'.repeat(20000), {});
    assert.ok(out.length < 20000);
  });

  it('空值安全返回空字符串', () => {
    assert.equal(sanitizeAiContext(null), '');
    assert.equal(sanitizeAiContext(undefined), '');
    assert.equal(redactSensitive(null), '');
  });
});
