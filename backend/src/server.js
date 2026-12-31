const http = require('http');
const express = require('express');
// 必须紧跟 express 加载：给 Express 4 的 async 路由处理器补上错误边界。
// 之前 async handler 同步抛错（如 db.prepare 失败）会变成 unhandledRejection，
// 直接命中 server.js 末尾的 process.exit(1) 导致全站停服（P0）；
// 接入后统一转发到下方错误中间件返回 500 JSON。
require('express-async-errors');
const multer = require('multer');
const cors = require('cors');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const fs = require('fs');
const config = require('../config/config');
const pkg = require('../package.json');
const { initDB } = require('../database/db');
const db = require('../database/db');
// 日志实现统一抽到 utils/logger.js（输出格式与历史逐字一致）
const { log, logInfo, logWarn, logError } = require('../utils/logger');
const { sendNotFound } = require('../utils/apiErrors');

// 日志脱敏逻辑集中到 utils/securityHelpers.js，各路由共享
const { sanitizeLog } = require('../utils/securityHelpers');

// 仅给内联 <script>（无 src 属性）注入 CSP nonce，使页面可在无 unsafe-inline 下执行
function injectNonce(html, nonce) {
  return html.replace(/<script(?![^>]*\bsrc\s*=)[^>]*>/gi, (tag) => {
    return tag.replace(/<script/i, `<script nonce="${nonce}"`);
  });
}

async function main() {
  logInfo('BOOT', '==========================================');
  logInfo('BOOT', `  NoldOJ Server v${pkg.version} Starting`);
  logInfo('BOOT', '==========================================');
  const { isAndroidEnv } = require('../sandbox/executor');
  const platTag = isAndroidEnv() ? 'android (Termux)' : os.platform();
  logInfo('BOOT', `Platform: ${platTag} ${os.arch()}`);
  logInfo('BOOT', `Node.js: ${process.version}`);
  logInfo('BOOT', `CPU: ${os.cpus()[0]?.model || 'unknown'} (${os.cpus().length} cores)`);
  logInfo('BOOT', `Memory: ${(os.totalmem() / 1024 / 1024).toFixed(0)} MB total`);
  logInfo('BOOT', `Workdir: ${process.cwd()}`);

  logInfo('DB', 'Initializing database...');
  await initDB();
  logInfo('DB', 'Database initialized.');

  // 本地自动备份调度（VACUUM INTO + 上传目录 ZIP），配置见 config/backup.txt
  require('../services/backup').startScheduler();

  // 第 5 期第 27 项：监控告警阈值巡检（配置见 config/monitor.txt，缺省内置阈值）
  require('../services/monitor').startScheduler();

  // 语言矩阵首次自动检测（本机探针）：仅在从未检测过时执行，延迟且不阻塞启动
  require('../services/languageProbe').autoDetectOnStartup();

  // 批量重判调度：恢复重启前未完成的批次（限速 1 条/秒，低优先级）
  require('../services/rejudge').startWorker();

  // FTS5 检索索引自愈：升级库/手工改库导致索引缺失时整体重建
  try {
    const { rebuilt } = require('../services/search').ensureIndex();
    if (rebuilt) logInfo('SEARCH', 'FTS index rebuilt.');
  } catch (e) {
    logWarn('SEARCH', `FTS 索引初始化失败: ${sanitizeLog(String(e && e.message || e))}`);
  }

  // 提前初始化内置 Mod 与 Mixin 引擎（NeoForge 风格分阶段加载），
  // 确保针对后端路由/服务的 code/bytes/method Mixin 在业务模块首次 require 前即已就位。
  const { modLoader } = require('../mods/modLoader');
  const { mixinManager } = require('../mods/mixinManager');
  const { ojEventBus, CORE_EVENTS } = require('../mods/eventBus');
  try {
    await modLoader.loadAll();
  } catch (e) {
    logError('MODS', `Mod 加载器初始化异常: ${sanitizeLog(String(e && e.message || e))}`);
  }

  const app = express();

  // 反向代理（cloudflared 等本地隧道）情况下才信任最近一跳，使 req.ip 取到真实客户端 IP。
  // 必须显式设置 TRUST_PROXY=1：默认不信任任何代理头，避免客户端自造 X-Forwarded-For
  // 劫持限流/审计（D-H1）。trust proxy 仅信任 1 跳，避免伪造链。
  const trustProxy = process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true';
  if (trustProxy) {
    app.set('trust proxy', 1);
  }
  const { setTrustProxy } = require('../middleware/ratelimit');
  setTrustProxy(trustProxy);

  app.use((req, res, next) => {
    const start = process.hrtime.bigint();
    const reqId = crypto.randomUUID().slice(0, 8);
    res.on('finish', () => {
      const diff = Number(process.hrtime.bigint() - start) / 1e6;
      const color = res.statusCode < 300 ? 32 : res.statusCode < 400 ? 33 : res.statusCode < 500 ? 31 : 35;
      const line = `[${reqId}] ${req.method.padEnd(6)} ${String(sanitizeLog(req.originalUrl || '')).padEnd(40)} ${String(res.statusCode).padStart(3)} ${diff.toFixed(1)}ms`;
      log('INFO', 'REQ', `\x1b[${color}m${line}\x1b[0m`);
    });
    res.locals.reqId = reqId;
    next();
  });

  // 安全 HTTP 头: 每请求生成唯一 nonce 供 CSP 使用, 摆脱 scriptSrc unsafe-inline
  app.use((req, res, next) => {
    res.locals.cspNonce = crypto.randomBytes(16).toString('base64');
    next();
  });

  app.use(helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: [
          "'self'",
          (req, res) => `'nonce-${res.locals.cspNonce}'`,
          "https://cdnjs.cloudflare.com",
          "https://cdn.jsdelivr.net"
        ],
        // 覆盖 helmet 默认 script-src-attr 'none'：全站 41 个页面 194 处内联事件属性
        // （onsubmit/onclick 等）是既有架构，'none' 会使其全部失效（登录表单 onsubmit 被
        // 阻止 → 点击登录走原生提交并刷新页面）。脚本主体仍受 nonce + 'self' 约束，
        // 内联事件处理器仅允许调用已定义函数（R9-1 已对事件处理做 XSS 收敛）。
        scriptSrcAttr: ["'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'",
                    "https://cdnjs.cloudflare.com"],
        imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
        connectSrc: ["'self'"],
        fontSrc: ["'self'", 'data:', "https://cdnjs.cloudflare.com"],
        objectSrc: ["'none'"],
        // 允许 https 嵌入（bilibili 视频 / @[url] 嵌入），禁止 http 明文 iframe/媒体
        frameSrc: ["'self'", "https:"],
        mediaSrc: ["'self'", "https:"],
        // 'self' 而非 'none'：@[url] 需要把本站页面（题解/文档）嵌进正文，
        // 'none' 会让所有同源 iframe 被拒（Chrome 显示破图标）。第三方站点仍被拒绝。
        frameAncestors: ["'self'"]
      }
    },
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: false
  }));

  // CORS: restricted 时仅允许配置的源携带凭据；放开时反射任意 Origin（供 @[url] 内嵌网页跨源调用）
  const allowedOrigins = new Set(config.cors.origins);
  // 无 Origin 的写请求若携带凭据直接拒绝, 阻断 DNS rebinding / 无源 CSRF。
  // 同源浏览器导航与 curl 裸调 GET/HEAD/OPTIONS 不受影响。
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const authHeader = req.headers.authorization || '';
    const hasCreds = !!(req.headers.cookie || /^Bearer\b/i.test(authHeader));
    // 私人令牌供 CLI/脚本使用，天然不依赖 Cookie；远端评测机使用 Bearer worker token；均免 Origin 校验。
    const isPatRequest = !req.headers.cookie && /^Bearer\s+noldoj_pat_[A-Za-z0-9_-]{32}$/.test(authHeader.trim());
    const isJudgeWorkerRequest = !req.headers.cookie && req.path.startsWith('/api/v1/judge-worker') && /^Bearer\s+/i.test(authHeader);
    if (!origin && hasCreds && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !isPatRequest && !isJudgeWorkerRequest) {
      return res.status(403).json({ code: 4, reason: 'ERR_FORBIDDEN', message: 'Origin header is required for credentialed requests.' });
    }
    next();
  });
  app.use(cors({
    origin: (origin, cb) => {
      if (!origin) return cb(null, true);
      if (!config.cors.restricted) return cb(null, true);
      if (allowedOrigins.has(origin)) return cb(null, true);
      return cb(null, false);
    },
    credentials: true
  }));
  app.use(cookieParser());
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  // 静态资源仅暴露安全子目录，避免整个前端目录被遍历
  const frontendRoot = path.join(__dirname, '../../frontend');
  const pagesRoot = path.join(frontendRoot, 'pages');
  const STATIC_MIME = {
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf'
  };
  function serveWithAssetMixin(mountName, baseDir) {
    const absBase = path.resolve(baseDir);
    return (req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      const rel = String(req.path || '').replace(/^\/+/, '');
      if (!rel || rel.includes('..') || rel.includes('\\') || rel.split('/').some(seg => seg.startsWith('.'))) {
        return next();
      }
      const assetKey = `frontend/${mountName}/${rel}`;
      if (!mixinManager.hasAssetMixinsFor(assetKey)) return next();
      const filePath = path.resolve(absBase, rel);
      if (filePath !== absBase && !filePath.startsWith(absBase + path.sep)) return next();
      fs.readFile(filePath, (err, rawBuf) => {
        if (err) return next();
        const transformed = mixinManager.applyAssetMixins(assetKey, rawBuf, { req, res });
        const ext = path.extname(filePath).toLowerCase();
        if (STATIC_MIME[ext]) res.setHeader('Content-Type', STATIC_MIME[ext]);
        res.send(transformed);
      });
    };
  }
  app.use('/css', serveWithAssetMixin('css', path.join(frontendRoot, 'css')), express.static(path.join(frontendRoot, 'css'), { dotfiles: 'deny' }));
  app.use('/js', serveWithAssetMixin('js', path.join(frontendRoot, 'js')), express.static(path.join(frontendRoot, 'js'), { dotfiles: 'deny' }));
  app.use('/img', serveWithAssetMixin('img', path.join(frontendRoot, 'img')), express.static(path.join(frontendRoot, 'img'), { dotfiles: 'deny' }));
  // HTML 页面经 Mixin 字节流/源码注入与 CSP nonce 注入中间件，使注入的脚本与页面内联脚本均可安全执行；
  // 其余静态资源（css/js/img 外的）回退到 express.static。
  app.use((req, res, next) => {
    let rel = null;
    if (req.path === '/') rel = 'index.html';
    else if (req.path.endsWith('.html')) rel = req.path.replace(/^\/pages\//, '').replace(/^\//, '');
    if (!rel || /\.\.|\\/.test(rel)) return next();
    fs.readFile(path.join(pagesRoot, rel), (err, rawBuf) => {
      if (err) return next();
      const assetKey = `frontend/pages/${rel}`;
      const transformedBuf = mixinManager.hasAssetMixinsFor(assetKey)
        ? mixinManager.applyAssetMixins(assetKey, rawBuf, { req, res, mimeType: 'text/html' })
        : rawBuf;
      const nonce = res.locals.cspNonce;
      res.type('html').send(injectNonce(transformedBuf.toString('utf8'), nonce));
    });
  });
  app.use(express.static(pagesRoot, { dotfiles: 'deny' }));
  app.get('/favicon.svg', (req, res) => res.sendFile(path.join(frontendRoot, 'favicon.svg')));

  // 第 5 期第 31 项：PWA。manifest 与 Service Worker 必须从站点根路径提供，
  // SW 需带 no-cache（升级后立即生效）与 Service-Worker-Allowed 头以控制全站作用域。
  app.get('/manifest.webmanifest', (req, res) => {
    res.type('application/manifest+json');
    res.sendFile(path.join(frontendRoot, 'manifest.webmanifest'));
  });
  app.get('/service-worker.js', (req, res) => {
    res.set('Cache-Control', 'no-cache');
    res.set('Service-Worker-Allowed', '/');
    res.type('application/javascript');
    res.sendFile(path.join(frontendRoot, 'service-worker.js'));
  });
  // 操作日志中间件：记录 admin/su 用户的操作到 OJ_LOG_DIR/admin.log
  const { adminLogger } = require('../middleware/adminLogger');
  app.use(adminLogger);
  // 安全公告文件 (RFC 9116)
  const securityContact = config.security?.contact || 'https://github.com/dxxjudges/NoldOJ.mimo'; 
  const securityTxt = `Contact: ${securityContact}\nPreferred-Languages: zh\nCanonical: /security.txt\n`;
  app.get('/security.txt', (req, res) => { res.type('text/plain'); res.send(securityTxt); });
  app.get('/.well-known/security.txt', (req, res) => { res.type('text/plain'); res.send(securityTxt); });

  // 健康检查端点: 前端旧逻辑直接 GET /output.txt 探测服务是否在线，
  // 除以明确 404 防止根目录同名文件被当作被测数据外，还提供专用探针。
  app.get('/api/v1/health', (req, res) => res.json({ ok: true, ts: Date.now() }));
  app.get('/output.txt', (req, res) => sendNotFound(res, 'Use /api/v1/health instead.'));

  // 上传文件静态服务: nosniff 防 MIME 嗅探；仅图片内联，其余类型强制下载防 HTML/JS 内联执行
  app.use('/uploads', express.static(path.join(__dirname, '../../data/uploads'), {
    setHeaders: (res, filePath) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      const ext = path.extname(filePath).toLowerCase();
      if (!/\.(png|jpe?g|gif|webp)$/.test(ext)) {
        res.setHeader('Content-Disposition', 'attachment');
      }
    }
  }));

  const authRoutes = require('../routes/auth');
  const problemRoutes = require('../routes/problems');
  const submissionRoutes = require('../routes/submissions');
  const ideRoutes = require('../routes/ide');
  const userRoutes = require('../routes/users');
  const tokenRoutes = require('../routes/tokens');
  const languageRoutes = require('../routes/languages');
  const contestRoutes = require('../routes/contests');
  const contestIoRoutes = require('../routes/contests-io');
  const articleRoutes = require('../routes/articles');
  const uploadRoutes = require('../routes/uploads');
  const tagRoutes = require('../routes/tags');
  const categoryRoutes = require('../routes/categories');
  const announcementRoutes = require('../routes/announcements');
  const problemSetRoutes = require('../routes/problem-sets');
  const discussionRoutes = require('../routes/discussions');
  const { router: virtualContestRoutes } = require('../routes/virtual-contests');
  const plagiarismRoutes = require('../routes/plagiarism');
  const favoriteRoutes = require('../routes/favorites');
  const achievementRoutes = require('../routes/achievements');
  const statisticRoutes = require('../routes/statistics');
  const aiHintRoutes = require('../routes/aiHint');
  const aiSettingsRoutes = require('../routes/aiSettings');
  const statusRoutes = require('../routes/status');
  const examRoutes = require('../routes/exams');
  const homeworkRoutes = require('../routes/homeworks');
  const groupRoutes = require('../routes/groups');
  const classRoutes = require('../routes/classes');
  const notificationRoutes = require('../routes/notifications');
  const notebookRoutes = require('../routes/notebook');
  const dailyRoutes = require('../routes/daily');
  const messageRoutes = require('../routes/messages');
  const permissionRoutes = require('../routes/permissions');
  const inviteCodeRoutes = require('../routes/inviteCodes');
  const backupRoutes = require('../routes/backup');
  const rejudgeRoutes = require('../routes/rejudge');
  const searchRoutes = require('../routes/search');
  const knowledgePointRoutes = require('../routes/knowledgePoints');
  const learningPathRoutes = require('../routes/learningPaths');
  const judgeWorkerRoutes = require('../routes/judgeWorker');
  const reportRoutes = require('../routes/reports');
  const feedRoutes = require('../routes/feed');
  const webhookRoutes = require('../routes/webhooks');
  const quotaRoutes = require('../routes/quotas');
  const { router: modRoutes, createModFrontendMiddleware } = require('../routes/mods');

  // HTTP 响应字节流 Mixin 中间件（无 http:* mixin 时为 O(1) 零开销直通）
  app.use(mixinManager.createHttpMixinMiddleware());

  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/problems', problemRoutes);
  app.use('/api/v1/submissions', submissionRoutes);
  app.use('/api/v1/rejudge', rejudgeRoutes);
  app.use('/api/v1/ide', ideRoutes);
  // 令牌管理路由挂在更具体的路径上，且必须先于 /users 注册
  app.use('/api/v1/users/me/tokens', tokenRoutes);
  app.use('/api/v1/users', userRoutes);
  app.use('/api/v1/languages', languageRoutes);
  app.use('/api/v1/contests', contestIoRoutes);
  app.use('/api/v1/contests', contestRoutes);
  app.use('/api/v1/articles', articleRoutes);
  app.use('/api/v1/uploads', uploadRoutes);
  app.use('/api/v1/tags', tagRoutes);
  app.use('/api/v1/categories', categoryRoutes);
  app.use('/api/v1/announcements', announcementRoutes);
  app.use('/api/v1/problem-sets', problemSetRoutes);
  app.use('/api/v1/discussions', discussionRoutes);
  app.use('/api/v1/virtual-contests', virtualContestRoutes);
  app.use('/api/v1/plagiarism', plagiarismRoutes);
  app.use('/api/v1/favorites', favoriteRoutes);
  app.use('/api/v1/achievements', achievementRoutes);
  app.use('/api/v1/statistics', statisticRoutes);
  app.use('/api/v1/problems', aiHintRoutes);
  app.use('/api/v1/ai-settings', aiSettingsRoutes);
  app.use('/api/v1/system', statusRoutes);
  app.use('/api/v1/exams', examRoutes);
  app.use('/api/v1/homeworks', homeworkRoutes);
  app.use('/api/v1/groups', groupRoutes);
  app.use('/api/v1/classes', classRoutes);
  app.use('/api/v1/notifications', notificationRoutes);
  app.use('/api/v1/notebook', notebookRoutes);
  app.use('/api/v1/daily', dailyRoutes);
  app.use('/api/v1/messages', messageRoutes);
  app.use('/api/v1/permissions', permissionRoutes);
  app.use('/api/v1/invite-codes', inviteCodeRoutes);
  app.use('/api/v1/backup', backupRoutes);
  app.use('/api/v1/search', searchRoutes);
  app.use('/api/v1/knowledge-points', knowledgePointRoutes);
  app.use('/api/v1/learning-paths', learningPathRoutes);
  app.use('/api/v1/judge-worker', judgeWorkerRoutes);
  app.use('/api/v1/reports', reportRoutes);
  app.use('/api/v1/feed', feedRoutes);
  app.use('/api/v1/webhooks', webhookRoutes);
  app.use('/api/v1/quotas', quotaRoutes);
  app.use('/api/v1/mods', modRoutes);
  app.use('/mods', createModFrontendMiddleware(injectNonce));

  const routeList = [
    ['/api/v1/auth', '认证'],
    ['/api/v1/problems', '题目'],
    ['/api/v1/submissions', '提交'],
    ['/api/v1/ide', 'IDE'],
    ['/api/v1/users', '用户'],
    ['/api/v1/languages', '语言'],
    ['/api/v1/contests', '比赛'],
    ['/api/v1/articles', '文章'],
    ['/api/v1/uploads', '上传'],
    ['/api/v1/tags', '标签'],
    ['/api/v1/categories', '分类'],
    ['/api/v1/announcements', '公告'],
    ['/api/v1/problem-sets', '题单'],
    ['/api/v1/discussions', '讨论'],
    ['/api/v1/virtual-contests', '虚拟比赛'],
    ['/api/v1/plagiarism', '查重'],
    ['/api/v1/favorites', '题目收藏'],
    ['/api/v1/achievements', '成就'],
    ['/api/v1/statistics', '个人数据看板'],
    ['/api/v1/system', '系统状态'],
    ['/api/v1/ai-settings', 'AI 独立设置'],
    ['/api/v1/exams', '试卷'],
    ['/api/v1/classes', '班级'],
    ['/api/v1/notifications', '通知中心'],
    ['/api/v1/notebook', '错题本'],
    ['/api/v1/daily', '每日一题'],
    ['/api/v1/messages', '私信'],
    ['/api/v1/permissions', '细化权限管理'],
    ['/api/v1/invite-codes', '注册邀请码'],
    ['/api/v1/backup', '自动备份'],
    ['/api/v1/search', '全文检索'],
    ['/api/v1/knowledge-points', '知识点图谱'],
    ['/api/v1/learning-paths', '学习路径'],
    ['/api/v1/judge-worker', '远端评测机协议'],
    ['/api/v1/reports', '内容举报'],
    ['/api/v1/feed', '关注动态'],
    ['/api/v1/webhooks', 'Webhook 订阅'],
    ['/api/v1/quotas', '配额分级'],
    ['/api/v1/mods', '内置 Mod 系统'],
  ];
  logInfo('ROUTER', `Registered ${routeList.length} route groups:`);
  for (const [path, name] of routeList) {
    logInfo('ROUTER', `  ${path}  (${name})`);
  }

  // /api/v1/stats 首页高频接口: 30s TTL 短时缓存
  let statsCache = null;
  let statsCacheAt = 0;
  app.get('/api/v1/stats', (req, res) => {
    const now = Date.now();
    if (statsCache && now - statsCacheAt < 30000) {
      return res.json(statsCache);
    }
    const problems = db.prepare('SELECT COUNT(*) as c FROM problems WHERE is_public = 1 AND is_hidden = 0').get().c;
    const submissions = db.prepare('SELECT COUNT(*) as c FROM submissions WHERE exam_id IS NULL').get().c;
    const users = db.prepare('SELECT COUNT(*) as c FROM users').get().c;
    const languages = db.prepare('SELECT COUNT(*) as c FROM languages WHERE is_enabled = 1').get().c;
    statsCache = { problems, submissions, users, languages };
    statsCacheAt = now;
    logInfo('STATS', `Problems: ${problems}, Submissions: ${submissions}, Users: ${users}, Languages: ${languages}`);
    res.json(statsCache);
  });

  app.get('/api/v1/jobs', (req, res) => res.redirect('/api/v1/submissions'));
  app.get('/api/v1/jobs/:id', (req, res) => res.redirect(`/api/v1/submissions/${req.params.id}`));

  app.get('*', (req, res) => {
    if (req.path.startsWith('/api/')) {
      return sendNotFound(res, 'API endpoint not found.');
    }
    fs.readFile(path.join(pagesRoot, 'index.html'), (err, rawBuf) => {
      if (err) return res.status(404).send('Not found');
      const assetKey = 'frontend/pages/index.html';
      const transformedBuf = mixinManager.hasAssetMixinsFor(assetKey)
        ? mixinManager.applyAssetMixins(assetKey, rawBuf, { req, res, mimeType: 'text/html' })
        : rawBuf;
      const nonce = res.locals.cspNonce;
      res.type('html').send(injectNonce(transformedBuf.toString('utf8'), nonce));
    });
  });

  app.use((err, req, res, _next) => {
    const reqId = res.locals.reqId || 'unknown';
    const msg = sanitizeLog(String(err.message || err));
    const stack = sanitizeLog(String(err.stack || err));
    // R9-16: multer 错误有明确语义，不应笼统返回 500
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ code: 4, reason: 'ERR_FILE_TOO_LARGE', message: 'File too large.' });
      }
      if (err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Too many files or unexpected field.' });
      }
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: `Upload error: ${sanitizeLog(String(err.code || 'unknown'))}` });
    }
    if (err && err.code === 400 && err.message) {
      // 业务层自定义 400（如文件类型不允许）
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: msg });
    }
    logError('ERROR', `[${reqId}] ${req.method} ${sanitizeLog(req.originalUrl || '')} => ${msg}`);
    logError('ERROR', stack);
    res.status(500).json({ code: 2, reason: 'ERR_INVALID_STATE', message: 'Internal server error.' });
  });

  logInfo('CONFIG', `Port: ${config.port}`);
  logInfo('CONFIG', `DB: ${config.database.path}`);
  logInfo('CONFIG', `AI Review: ${config.security.enabled ? 'ON' : 'OFF'} (${config.security.model} @ ${config.security.url})`);
  logInfo('CONFIG', `Email: ${config.email.enabled ? 'ON' : 'OFF'} (${config.email.from})`);
  logInfo('CONFIG', `Captcha: ${config.captcha.enabled ? 'ON' : 'OFF'}`);
  logInfo('CONFIG', `JWT Access TTL: ${config.jwt.accessExpiry}, Refresh TTL: ${config.jwt.refreshExpiry}`);
  logInfo('CONFIG', `Sandbox Temp: ${config.sandbox.tempDir}`);
  logInfo('CONFIG', `Judge Mode: ${config.judge.remoteEnabled ? 'REMOTE (workers via /api/v1/judge-worker)' : `LOCAL (${config.judge.maxThreads} threads)`}`);
  if (config.apiOnly) logInfo('CONFIG', 'Server Mode: API_ONLY (frontend served separately)');

  // ── 安全水位告警：这些状态会显著削弱隔离/边界，启动时必须可见 ──
  const { getSandboxStatus, cleanupOrphanProcesses } = require('../sandbox/executor');
  const sandboxStatus = getSandboxStatus();
  const allowNoSandbox = process.env.NoldOJ_ALLOW_NO_SANDBOX === '1';
  if (sandboxStatus.available) {
    logInfo('SANDBOX', `Sandbox engine: ${sandboxStatus.engine} (${sandboxStatus.binaryPath})`);
  } else if (!allowNoSandbox) {
    logWarn('SANDBOX', '安全沙箱内核不可用: 默认 fail-closed，判题将被拒绝执行');
    logWarn('SANDBOX', '  修复: 在 backend 目录执行 npm install 安装 dxx-judge-kernel；或显式设 NoldOJ_ALLOW_NO_SANDBOX=1 改为不安全裸跑（仅限本地开发）');
  } else {
    logWarn('SANDBOX', 'NoldOJ_ALLOW_NO_SANDBOX=1: 缺沙箱内核时将以传统模式裸跑用户代码（无隔离防护）');
  }
  if (!config.cors.restricted) {
    logWarn('CORS', 'CORS_RESTRICTED=false: 任意 Origin 可携带凭据调用 API，仅限本地/内网演示环境');
  }

  const server = http.createServer(app);
  // 初始化 Socket.io 实时推送
  const { initSocket } = require('../services/socket');
  initSocket(server);

  // 重启后回收上次崩溃遗留的孤儿判题进程/临时目录（D-M13）
  try { cleanupOrphanProcesses(); } catch (e) { logWarn('SANDBOX', `清理孤儿进程失败: ${sanitizeLog(String(e && e.message || e))}`); }

  // R9-5: 清理崩溃残留的 testdata 临时上传文件（独立非公开目录，非 /uploads）
  try {
    const tmpUploadDir = path.join(__dirname, '../../data/tmp-uploads');
    if (fs.existsSync(tmpUploadDir)) {
      fs.rmSync(tmpUploadDir, { recursive: true, force: true });
      fs.mkdirSync(tmpUploadDir, { recursive: true });
    }
  } catch (e) { logWarn('BOOT', `清理残留上传失败: ${sanitizeLog(String(e && e.message || e))}`); }

  // 重启后恢复中断的判题任务（内存队列在进程退出时丢失）
  const { recoverInterruptedSubmissions } = require('../services/judge');
  const recovered = recoverInterruptedSubmissions();
  if (recovered > 0) logInfo('JUDGE', `Recovered ${recovered} interrupted submission(s).`);

  // IDE 运行队列同样只在内存中，残留中间态必须收敛，否则永远显示"运行中"
  const { recoverInterruptedIdeRuns } = require('../services/ideJudge');
  const recoveredRuns = recoverInterruptedIdeRuns();
  if (recoveredRuns > 0) logInfo('IDE', `Marked ${recoveredRuns} interrupted IDE run(s) as system_error.`);

  server.listen(config.port, () => {
    logInfo('READY', `==========================================`);
    logInfo('READY', `  NoldOJ Server is READY`);
    logInfo('READY', `  URL: http://localhost:${config.port}`);
    logInfo('READY', `  初始管理员密码在数据库首次初始化时已显示，请勿在日志中明文记录凭据`);
    logInfo('READY', `==========================================`);
    ojEventBus.post(CORE_EVENTS.SERVER_STARTED, { port: config.port }).catch(() => {});
  });

  setInterval(() => {
    const mem = process.memoryUsage();
    log('DEBUG', 'MEM', `RSS: ${(mem.rss / 1024 / 1024).toFixed(1)}MB, Heap: ${(mem.heapUsed / 1024 / 1024).toFixed(1)}MB`);
  }, 60 * 1000);

  let shuttingDown = false;
  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logWarn('SHUTDOWN', `Received ${signal}, shutting down...`);
    ojEventBus.postSync(CORE_EVENTS.SERVER_STOPPING, { signal });
    const db = require('../database/db');
    server.close(() => {
      logInfo('SHUTDOWN', 'Server closed.');
      db.closeDB();
      process.exit(0);
    });
    // 强制超时兜底，防止活动连接未关闭阻塞退出
    setTimeout(() => {
      logWarn('SHUTDOWN', 'Forced exit after shutdown timeout.');
      db.closeDB();
      process.exit(1);
    }, 5000).unref();
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  process.on('uncaughtException', (err) => {
    logError('FATAL', `Uncaught exception: ${sanitizeLog(String(err && err.message))}`);
    logError('FATAL', sanitizeLog(String(err && err.stack)));
    // 致命异常后进程状态不可信，退出让进程管理器（systemd/PM2）拉起，避免半死状态
    process.exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    logError('FATAL', `Unhandled rejection: ${sanitizeLog(String(reason))}`);
    process.exit(1);
  });
}

main().catch(err => {
  logError('BOOT', `Failed to start server: ${sanitizeLog(String(err && err.stack || err))}`);
  process.exit(1);
});
