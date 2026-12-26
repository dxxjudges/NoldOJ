const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const { logInfo, logError } = require('../utils/logger');

// R9-13/D-L15: Windows 上 fs mode 不生效，config 目录下的密钥文件（jwt/email/ai/cors）
// 默认继承宽松 DACL（Authenticated Users 可读）。统一用 icacls 收紧——
// 只保留当前用户 + SYSTEM + Administrators，移除 Everyone/Users 读权限。
function hardenConfigFileAcl(filePath) {
  if (!fs.existsSync(filePath)) return;
  if (process.platform !== 'win32') {
    try { fs.chmodSync(filePath, 0o600); } catch { /* Linux/Android 尽力收紧权限至 0600 */ }
    return;
  }
  const { execFileSync } = require('child_process');
  try {
    const user = `${process.env.USERDOMAIN || 'BUILTIN'}\\${process.env.USERNAME || 'Administrator'}`;
    execFileSync('icacls', [filePath, '/inheritance:r', '/grant:r', `${user}:(R,W)`, '/grant:r', 'SYSTEM:(F)', '/grant:r', 'Administrators:(F)'], { stdio: 'ignore', timeout: 10000 });
  } catch {
    // icacls 不可用/无权限时保持默认 ACL：尽力而为，不阻塞启动
  }
}

function loadEmailConfig() {
  const emailPath = path.join(__dirname, '..', '..', 'config', 'email.txt');
  const result = { enabled: false, apiKey: '', from: 'onboarding@resend.dev' };
  try {
    const content = fs.readFileSync(emailPath, 'utf8');
    for (const line of content.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith('RESEND_API_KEY=')) result.apiKey = trimmed.split('=').slice(1).join('=');
      if (trimmed.startsWith('EMAIL_FROM=')) result.from = trimmed.split('=').slice(1).join('=');
      if (trimmed.startsWith('EMAIL_ENABLED=')) result.enabled = trimmed.split('=')[1] === 'true';
    }
    if (result.apiKey && result.apiKey !== 're_xxxxxxxxx') result.enabled = true;
  } catch {
    // config/email.txt 缺失或不可读时使用内置默认值
  }
  hardenConfigFileAcl(emailPath); // R9-13
  return result;
}

const email = loadEmailConfig();

function loadAiConfig() {
  const aiPath = path.join(__dirname, '..', '..', 'config', 'ai.txt');
  const defaults = { enabled: false, url: 'http://localhost:11434/api/chat', model: 'qwen3:1.7b', key: '' };
  const result = {
    codeLengthLimit: 131072,
    security: { ...defaults },
    hint: { ...defaults },
    testdata: { ...defaults },
    summary: { ...defaults, maxContextTokens: 12000 },
    generate: { ...defaults },
    // 每日 AI 配额：daily 为默认上限（0=不限），perFeature 为单功能覆盖
    quota: { daily: 50, perFeature: {} }
  };
  // AI_QUOTA_<功能>= 覆盖项（0 表示该功能不限量）
  const quotaKeys = { AI_QUOTA_HINT: 'hint', AI_QUOTA_TESTDATA: 'testdata', AI_QUOTA_GRADING: 'grading', AI_QUOTA_SUMMARY: 'summary', AI_QUOTA_GENERATE: 'generate' };
  try {
    const content = fs.readFileSync(aiPath, 'utf8');
    for (const line of content.split('\n')) {
      const t = line.trim();
      if (t.startsWith('CODE_LENGTH_LIMIT=')) result.codeLengthLimit = parseInt(t.split('=')[1], 10) || 131072;
      // 安全审查
      if (t.startsWith('SECURITY_ENABLED=')) result.security.enabled = t.split('=')[1] === 'true';
      if (t.startsWith('SECURITY_URL=')) result.security.url = t.split('=').slice(1).join('=');
      if (t.startsWith('SECURITY_MODEL=')) result.security.model = t.split('=').slice(1).join('=');
      if (t.startsWith('SECURITY_KEY=')) result.security.key = t.split('=').slice(1).join('=');
      // AI 提示
      if (t.startsWith('HINT_ENABLED=')) result.hint.enabled = t.split('=')[1] === 'true';
      if (t.startsWith('HINT_URL=')) result.hint.url = t.split('=').slice(1).join('=');
      if (t.startsWith('HINT_MODEL=')) result.hint.model = t.split('=').slice(1).join('=');
      if (t.startsWith('HINT_KEY=')) result.hint.key = t.split('=').slice(1).join('=');
      // AI 测试数据
      if (t.startsWith('TESTDATA_ENABLED=')) result.testdata.enabled = t.split('=')[1] === 'true';
      if (t.startsWith('TESTDATA_URL=')) result.testdata.url = t.split('=').slice(1).join('=');
      if (t.startsWith('TESTDATA_MODEL=')) result.testdata.model = t.split('=').slice(1).join('=');
      if (t.startsWith('TESTDATA_KEY=')) result.testdata.key = t.split('=').slice(1).join('=');
      // AI 比赛/试卷总结
      if (t.startsWith('SUMMARY_ENABLED=')) result.summary.enabled = t.split('=')[1] === 'true';
      if (t.startsWith('SUMMARY_URL=')) result.summary.url = t.split('=').slice(1).join('=');
      if (t.startsWith('SUMMARY_MODEL=')) result.summary.model = t.split('=').slice(1).join('=');
      if (t.startsWith('SUMMARY_KEY=')) result.summary.key = t.split('=').slice(1).join('=');
      if (t.startsWith('SUMMARY_MAX_CONTEXT_TOKENS=')) {
        const v = parseInt(t.split('=')[1], 10);
        if (v >= 1024) result.summary.maxContextTokens = v;
      }
      // AI 出题
      if (t.startsWith('GENERATE_ENABLED=')) result.generate.enabled = t.split('=')[1] === 'true';
      if (t.startsWith('GENERATE_URL=')) result.generate.url = t.split('=').slice(1).join('=');
      if (t.startsWith('GENERATE_MODEL=')) result.generate.model = t.split('=').slice(1).join('=');
      if (t.startsWith('GENERATE_KEY=')) result.generate.key = t.split('=').slice(1).join('=');
      // 每日配额：0 = 不限量
      if (t.startsWith('AI_DAILY_QUOTA=')) {
        const v = parseInt(t.split('=')[1], 10);
        if (Number.isFinite(v) && v >= 0) result.quota.daily = v;
      }
      for (const [key, feature] of Object.entries(quotaKeys)) {
        if (!t.startsWith(`${key}=`)) continue;
        const v = parseInt(t.split('=')[1], 10);
        if (Number.isFinite(v) && v >= 0) result.quota.perFeature[feature] = v;
      }
    }
  } catch {
    // config/ai.txt 缺失或不可读时使用内置默认值
  }
  // 回退：未单独配置的字段继承 SECURITY_* 的值
  for (const sec of ['url', 'model', 'key']) {
    if (!result.hint[sec]) result.hint[sec] = result.security[sec];
    if (!result.testdata[sec]) result.testdata[sec] = result.security[sec];
    if (!result.summary[sec]) result.summary[sec] = result.security[sec];
    if (!result.generate[sec]) result.generate[sec] = result.security[sec];
  }
  hardenConfigFileAcl(aiPath); // R9-13
  return result;
}

const ai = loadAiConfig();

// ── 验证码开关: 从 config/captcha.txt 读取，默认开启 ──
function loadCaptchaConfig() {
  const result = { enabled: true };
  try {
    const p = path.join(__dirname, '..', '..', 'config', 'captcha.txt');
    const content = fs.readFileSync(p, 'utf8');
    for (const line of content.split('\n')) {
      const t = line.trim();
      if (t.startsWith('CAPTCHA_ENABLED=')) result.enabled = t.split('=')[1].trim() === 'true';
    }
  } catch {
    // config/captcha.txt 缺失或不可读时使用默认值
  }
  return result;
}

const captchaCfg = loadCaptchaConfig();

// ── 注册开关: config/register.txt 的 REGISTER_ENABLED=，默认开启；可由超管面板热切换(R12-3)
//    INVITE_REQUIRED=true 时，自行注册必须携带有效邀请码 ──
const registerPath = path.join(__dirname, '..', '..', 'config', 'register.txt');
function loadRegisterConfig() {
  const result = { enabled: true, inviteRequired: false };
  try {
    const content = fs.readFileSync(registerPath, 'utf8');
    for (const line of content.split('\n')) {
      const t = line.trim();
      if (t.startsWith('REGISTER_ENABLED=')) result.enabled = t.split('=').slice(1).join('=').trim() === 'true';
      if (t.startsWith('INVITE_REQUIRED=')) result.inviteRequired = t.split('=').slice(1).join('=').trim() === 'true';
    }
  } catch {
    // config/register.txt 缺失或不可读时使用默认值
  }
  return result;
}
const registerCfg = loadRegisterConfig();
function reloadRegisterConfig() {
  const cfg = loadRegisterConfig();
  registerCfg.enabled = cfg.enabled;
  registerCfg.inviteRequired = cfg.inviteRequired;
  return cfg;
}

// ── 代码提交总开关: config/submission.txt 的 SUBMISSION_ENABLED=，默认开启；
//    由超管面板热切换，关闭后判题提交与 IDE 运行/审查一律拒绝 ──
const submissionPath = path.join(__dirname, '..', '..', 'config', 'submission.txt');
function loadSubmissionConfig() {
  const result = { enabled: true };
  try {
    const content = fs.readFileSync(submissionPath, 'utf8');
    for (const line of content.split('\n')) {
      const t = line.trim();
      if (t.startsWith('SUBMISSION_ENABLED=')) result.enabled = t.split('=').slice(1).join('=').trim() === 'true';
    }
  } catch {
    // config/submission.txt 缺失或不可读时使用默认值
  }
  return result;
}
const submissionCfg = loadSubmissionConfig();
function reloadSubmissionConfig() {
  const cfg = loadSubmissionConfig();
  submissionCfg.enabled = cfg.enabled;
  return cfg.enabled;
}

// ── 判题并发与远端评测机配置: config/judge.txt、config/judge-worker.txt 或环境变量 ──
function loadJudgeConfig() {
  const cpu = Math.max(1, (os.cpus() || []).length || 1);
  let maxThreads = Math.max(1, Math.floor((cpu + 1) / 2));
  const envVal = parseInt(process.env.NoldOJ_JUDGE_THREADS, 10);
  if (envVal && envVal > 0) maxThreads = envVal;
  let remoteEnabled = process.env.REMOTE_JUDGE_ENABLED === 'true' || process.env.REMOTE_JUDGE_ENABLED === '1';
  let workerToken = (process.env.JUDGE_WORKER_TOKEN || '').trim();
  let leaseSeconds = parseInt(process.env.JUDGE_WORKER_LEASE_SEC || '120', 10);
  if (!Number.isFinite(leaseSeconds) || leaseSeconds < 15) leaseSeconds = 120;

  try {
    const p = path.join(__dirname, '..', '..', 'config', 'judge.txt');
    const content = fs.readFileSync(p, 'utf8');
    for (const line of content.split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      if (t.startsWith('MAX_THREADS=')) {
        const v = parseInt(t.split('=')[1], 10);
        if (v && v > 0) maxThreads = v;
      }
      if (t.startsWith('REMOTE_JUDGE_ENABLED=')) remoteEnabled = t.split('=').slice(1).join('=').trim() === 'true';
      if (t.startsWith('JUDGE_WORKER_TOKEN=')) workerToken = t.split('=').slice(1).join('=').trim();
      if (t.startsWith('JUDGE_WORKER_LEASE_SEC=')) {
        const v = parseInt(t.split('=')[1], 10);
        if (Number.isFinite(v) && v >= 15) leaseSeconds = v;
      }
    }
  } catch {
    // config/judge.txt 缺失或不可读时使用默认并发数
  }

  const workerCfgPath = path.join(__dirname, '..', '..', 'config', 'judge-worker.txt');
  try {
    const content = fs.readFileSync(workerCfgPath, 'utf8');
    for (const line of content.split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      if (t.startsWith('REMOTE_JUDGE_ENABLED=')) remoteEnabled = t.split('=').slice(1).join('=').trim() === 'true';
      if (t.startsWith('JUDGE_WORKER_TOKEN=')) workerToken = t.split('=').slice(1).join('=').trim();
      if (t.startsWith('JUDGE_WORKER_LEASE_SEC=')) {
        const v = parseInt(t.split('=')[1], 10);
        if (Number.isFinite(v) && v >= 15) leaseSeconds = v;
      }
    }
  } catch {
    // config/judge-worker.txt 缺失时忽略
  }
  hardenConfigFileAcl(workerCfgPath);
  return { maxThreads, remoteEnabled, workerToken, leaseSeconds };
}

const judgeCfg = loadJudgeConfig();

// ── JWT 密钥: 从 config/jwt.txt 读取，首次启动自动生成强随机密钥 ──
function loadJwtConfig() {
  const jwtPath = path.join(__dirname, '..', '..', 'config', 'jwt.txt');
  const read = () => {
    const content = fs.readFileSync(jwtPath, 'utf8');
    const obj = { accessSecret: '', refreshSecret: '', emailCodeSecret: '' };
    for (const line of content.split('\n')) {
      const t = line.trim();
      if (t.startsWith('JWT_ACCESS_SECRET=')) obj.accessSecret = t.split('=').slice(1).join('=').trim();
      if (t.startsWith('JWT_REFRESH_SECRET=')) obj.refreshSecret = t.split('=').slice(1).join('=').trim();
      if (t.startsWith('EMAIL_CODE_SECRET=')) obj.emailCodeSecret = t.split('=').slice(1).join('=').trim();
    }
    return obj;
  };
  try {
    const obj = read();
    if (obj.accessSecret && obj.refreshSecret && obj.emailCodeSecret) return obj;
  } catch {
    // config/jwt.txt 缺失/不可读/字段不全：落入下方首次启动生成分支
  }
  // 首次启动: 生成 64 字节强随机密钥并写入文件
  const generated = {
    accessSecret: crypto.randomBytes(64).toString('hex'),
    refreshSecret: crypto.randomBytes(64).toString('hex'),
    emailCodeSecret: crypto.randomBytes(64).toString('hex')
  };
  const fileContent =
    `# JWT 密钥配置 - 自动生成，请勿提交到公开仓库\n` +
    `# 修改后所有已签发的 token 将失效\n` +
    `JWT_ACCESS_SECRET=${generated.accessSecret}\n` +
    `JWT_REFRESH_SECRET=${generated.refreshSecret}\n` +
    `EMAIL_CODE_SECRET=${generated.emailCodeSecret}\n`;
  try {
    fs.mkdirSync(path.dirname(jwtPath), { recursive: true });
    fs.writeFileSync(jwtPath, fileContent, { mode: 0o600 });
    // D-L15/R9-13: Windows 上 fs mode 不生效（仅 Unix），用 icacls 收紧 ACL
    hardenConfigFileAcl(jwtPath);
    logInfo('CONFIG', 'Generated config/jwt.txt with random secrets');
  } catch (e) {
    logError('CONFIG', 'Failed to write jwt.txt:', e.message);
  }
  return generated;
}

const jwt = loadJwtConfig();

// ── CORS 配置: config/cors.txt ──
// CORS_RESTRICTED=true 启用白名单（仅允许内置+列出的源携带凭据）；false 放开限制
//（反射任意 Origin 并允许凭据，供 @[url](URL) 内嵌网页跨源调用 OJ API 的场景）。
// 内嵌页受 SameSite=strict Cookie 与 localStorage Token 双约束，放开后凭证不随第三方页自动带出。
function loadCorsConfig() {
  let restricted = true;
  const origins = new Set([
    'http://localhost',
    'http://localhost:3000',
    'http://127.0.0.1',
    'http://127.0.0.1:3000'
  ]);
  try {
    const p = path.join(__dirname, '..', '..', 'config', 'cors.txt');
    const content = fs.readFileSync(p, 'utf8');
    for (const line of content.split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      if (/^CORS_RESTRICTED=/i.test(t)) {
        restricted = t.split('=')[1].trim() !== 'false';
      } else {
        origins.add(t.replace(/\/$/, ''));
      }
    }
  } catch {
    // config/cors.txt 缺失或不可读时使用内置默认源
  }
  hardenConfigFileAcl(path.join(__dirname, '..', '..', 'config', 'cors.txt')); // R9-13
  return { restricted, origins: Array.from(origins) };
}

const corsCfg = loadCorsConfig();

// R9-20: security.txt 联系方式：可写 config/security.txt（CONTACT=），缺省回退仓库地址
function loadSecurityContact() {
  try {
    const p = path.join(__dirname, '..', '..', 'config', 'security.txt');
    const content = fs.readFileSync(p, 'utf8');
    for (const line of content.split('\n')) {
      const t = line.trim();
      if (t.startsWith('CONTACT=')) {
        const v = t.split('=').slice(1).join('=').trim();
        if (v) return v;
      }
    }
  } catch {
    // config/security.txt 缺失或不可读时使用仓库默认地址
  }
  return 'https://github.com/dxxjudges/NoldOJ';
}

module.exports = {
  port: parseInt(process.env.PORT || '3000', 10),
  apiOnly: process.env.API_ONLY === 'true' || process.env.API_ONLY === '1',
  jwt: {
    accessSecret: jwt.accessSecret,
    refreshSecret: jwt.refreshSecret,
    accessExpiry: '15m',
    refreshExpiry: '7d',
    refreshExpiryMs: 7 * 24 * 60 * 60 * 1000
  },
  cors: {
    restricted: corsCfg.restricted,
    origins: corsCfg.origins
  },
  cookie: {
    // 生产环境（HTTPS）应设为 true；本地 HTTP 部署保持 false
    secure: process.env.COOKIE_SECURE === 'true' || false
  },
  database: {
    path: process.env.DB_PATH || path.join(__dirname, '..', 'data', 'NoldOJ.db')
  },
  sandbox: {
    timeLimitMultiplier: 2,
    maxProcesses: 64,
    tempDir: process.env.SANDBOX_TEMP || path.join(os.tmpdir(), 'NoldOJ-sandbox'),
    // 输出上限需 >= 期望输出上限(judge.js MAX_TESTDATA_BYTES = 16MB)，
    // 否则大输出题的正确程序在 64KB 处被 kill 且被误判成 TLE，永无 AC。
    maxOutputSize: 16 * 1024 * 1024,
    maxSourceSize: 64 * 1024,
    // 安全沙箱: 编译 sandbox_runner.cpp 后自动启用 Job Object + 受限令牌隔离
    // Windows 未编译时默认 fail-closed 拒绝判题（NoldOJ_ALLOW_NO_SANDBOX=1 才回退传统模式）
    networkIsolation: true,   // 断网: 通过受限令牌剥离网络相关特权
    killOnJobClose: true,     // Job 关闭时杀死整棵进程树
    noBreakaway: true,        // 禁止子进程脱离沙箱
  },
  // 问题测试数据目录: 与数据库同级，便于备份 (默认 backend/data/problems)
  problemsDir: process.env.NoldOJ_PROBLEMS_DIR || path.join(__dirname, '..', 'data', 'problems'),
  judge: judgeCfg,
  ide: {
    timeLimitMs: 10000,
    memoryLimitMb: 256
  },
  rateLimit: {
    submissions: { windowMs: 60000, max: 10 },
    ideRun: { windowMs: 60000, max: 20 }
  },
  security: {
    enabled: ai.security.enabled,
    url: ai.security.url,
    model: ai.security.model,
    key: ai.security.key,
    codeLengthLimit: ai.codeLengthLimit,
    // R9-20: security.txt contact 可由 config/security.txt 配置，缺省回退仓库地址
    contact: loadSecurityContact()
  },
  ai: {
    security: ai.security,
    hint: ai.hint,
    testdata: ai.testdata,
    summary: ai.summary,
    generate: ai.generate,
    quota: ai.quota
  },
  captcha: {
    enabled: captchaCfg.enabled
  },
  register: {
    // R12-3: 注册开关, 默认开放; registerPath/reloadRegisterConfig 供管理接口热切换
    get enabled() { return registerCfg.enabled; },
    set enabled(v) { registerCfg.enabled = !!v; },
    get inviteRequired() { return registerCfg.inviteRequired; },
    set inviteRequired(v) { registerCfg.inviteRequired = !!v; },
    reload: reloadRegisterConfig,
    path: registerPath
  },
  submission: {
    // 代码提交总开关（含 IDE），默认开启；供超管接口热切换
    get enabled() { return submissionCfg.enabled; },
    set enabled(v) { submissionCfg.enabled = !!v; },
    reload: reloadSubmissionConfig,
    path: submissionPath
  },
  email: {
    enabled: email.enabled,
    apiKey: email.apiKey,
    from: email.from
  }
};

