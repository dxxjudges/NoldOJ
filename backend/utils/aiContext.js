// AI 上下文安全处理：截断 + 脱敏
// AI 错误诊断/审查/提示需要把选手代码、评测详情、作答内容拼进 prompt 送往外部模型。
// 这里统一做两件事：
//   1. 截断超长内容，避免把整份大文件/巨量输出塞进上下文（既省 token 又防上下文污染）；
//   2. 脱敏，屏蔽代码或输出中可能夹带的令牌、密钥、邮箱、手机号、内网 IP 与服务器绝对路径，
//      防止用户/他人的敏感信息被发送给模型。
// 注意：题目描述等管理员可信内容可传 { redact: false } 只做截断。

const DEFAULT_MAX_CHARS = 8000;

// 按顺序应用的脱敏规则；顺序有讲究（先整体结构，再局部模式）
const REDACT_RULES = [
  // PEM 私钥块（多行）
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, to: '[REDACTED_PRIVATE_KEY]' },
  // JWT（header.payload.signature）
  { re: /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g, to: '[REDACTED_TOKEN]' },
  // NoldOJ 私人访问令牌
  { re: /\bnoldoj_pat_[A-Za-z0-9_-]+/g, to: '[REDACTED_TOKEN]' },
  // Authorization: Bearer xxx
  { re: /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, to: '$1[REDACTED]' },
  // 形如 password=xxx / api_key: "xxx" / token=xxx 的赋值
  { re: /((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key)\s*[=:]\s*)(['"]?)[^\s'";,]{3,}\2/gi, to: '$1[REDACTED]' },
  // 邮箱
  { re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, to: '[REDACTED_EMAIL]' },
  // 中国大陆手机号（避免误伤更长的数字串）
  { re: /(?<!\d)1[3-9]\d{9}(?!\d)/g, to: '[REDACTED_PHONE]' },
  // Windows 盘符绝对路径
  { re: /\b[A-Za-z]:\\[^\s"'`<>|]*/g, to: '[REDACTED_PATH]' },
  // UNC 网络路径
  { re: /\\\\[^\s\\]+\\[^\s"'`<>|]*/g, to: '[REDACTED_PATH]' },
  // Unix 常见私有目录绝对路径
  { re: /(?<![\w.-])\/(?:home|Users|root|tmp|var|opt|mnt|srv)\/[^\s"'`]*/g, to: '[REDACTED_PATH]' },
  // IPv4 地址
  { re: /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![\d.])/g, to: '[REDACTED_IP]' }
];

// 对文本做敏感信息脱敏；非字符串输入先安全转字符串
function redactSensitive(input) {
  if (input === null || input === undefined) return '';
  let out = String(input);
  if (!out) return '';
  for (const rule of REDACT_RULES) out = out.replace(rule.re, rule.to);
  return out;
}

// 截断到指定字符数：保留头部 65% 与尾部，尽量让模型仍能看到代码结尾与错误信息
function truncateForAi(input, maxChars = DEFAULT_MAX_CHARS) {
  const s = input === null || input === undefined ? '' : String(input);
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : DEFAULT_MAX_CHARS;
  if (s.length <= limit) return s;
  if (limit <= 48) return s.slice(0, limit);
  const head = Math.floor(limit * 0.65);
  const tail = Math.max(0, limit - head - 32);
  return `${s.slice(0, head)}\n...[已截断 ${s.length - head - tail} 字符]...\n${tail > 0 ? s.slice(-tail) : ''}`;
}

// 统一入口：先脱敏（可选）再截断
function sanitizeAiContext(input, opts = {}) {
  const maxChars = Number.isFinite(opts.maxChars) && opts.maxChars > 0 ? opts.maxChars : DEFAULT_MAX_CHARS;
  const raw = input === null || input === undefined ? '' : String(input);
  const redacted = opts.redact === false ? raw : redactSensitive(raw);
  return truncateForAi(redacted, maxChars);
}

module.exports = {
  DEFAULT_MAX_CHARS,
  redactSensitive,
  truncateForAi,
  sanitizeAiContext
};
