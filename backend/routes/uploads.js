const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const uploadsRepo = require('../repositories/uploads');
const { requireAuth, requirePermission } = require('../middleware/auth');
const { parsePageLimit } = require('../utils/pagination');

const { sendNotFound } = require('../utils/apiErrors');

const router = express.Router();

const uploadDir = path.join(__dirname, '../../data/uploads');
fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname);
    cb(null, `${uuidv4()}${ext}`);
  }
});

const DEFAULT_MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
const DEFAULT_MAX_STORAGE = 2 * 1024 * 1024 * 1024; // 2GB

// 允许的扩展名白名单（移除 svg: SVG 可内嵌 <script>；移除 js: 源码不应经 /uploads 以 text/javascript 输出）
const ALLOWED_EXT = /\.(jpg|jpeg|png|gif|webp|pdf|zip|tar|gz|txt|md|csv|json|xml|cpp|c|py|java)$/i;

// 文件头 magic bytes 校验: 防止伪装扩展名
const MAGIC_BYTES = {
  jpg:  [{ offset: 0, bytes: [0xFF, 0xD8, 0xFF] }],
  jpeg: [{ offset: 0, bytes: [0xFF, 0xD8, 0xFF] }],
  png:  [{ offset: 0, bytes: [0x89, 0x50, 0x4E, 0x47] }],
  gif:  [{ offset: 0, bytes: [0x47, 0x49, 0x46, 0x38] }],
  webp: [{ offset: 0, bytes: [0x52, 0x49, 0x46, 0x46] }],
  pdf:  [{ offset: 0, bytes: [0x25, 0x50, 0x44, 0x46] }],
  zip:  [{ offset: 0, bytes: [0x50, 0x4B, 0x03, 0x04] }, { offset: 0, bytes: [0x50, 0x4B, 0x05, 0x06] }, { offset: 0, bytes: [0x50, 0x4B, 0x07, 0x08] }],
  gz:   [{ offset: 0, bytes: [0x1F, 0x8B] }]
};

function verifyMagicBytes(filePath, ext) {
  const key = ext.replace(/^\./, '').toLowerCase();
  const rules = MAGIC_BYTES[key];
  if (!rules) return true; // 纯文本类无 magic bytes，跳过
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    for (const rule of rules) {
      const buf = Buffer.alloc(rule.bytes.length);
      fs.readSync(fd, buf, 0, rule.bytes.length, rule.offset);
      const ok = buf.every((b, i) => b === rule.bytes[i]);
      if (ok) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* 句柄可能已被释放，关闭失败可忽略 */ }
    }
  }
}

const upload = multer({
  storage,
  limits: { fileSize: DEFAULT_MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_EXT.test(path.extname(file.originalname))) {
      cb(null, true);
    } else {
      cb(new Error('File type not allowed.'));
    }
  }
});

router.get('/', requireAuth, requirePermission('upload.use'), (req, res) => {
  const { page = 1, limit = 50 } = req.query;
  const { page: pageNum, limit: limitNum, offset } = parsePageLimit(page, limit, 50, 100);
  const total = uploadsRepo.countFiles();
  const files = uploadsRepo.listFiles(limitNum, offset);
  res.json({ total, page: pageNum, limit: limitNum, files });
});

router.post('/', requireAuth, requirePermission('upload.use'), upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'No file uploaded.' });
  }

  // 获取用户自定义限制
  const user = uploadsRepo.getUserUploadLimits(req.user.id);
  const maxFileSize = (user?.max_file_size > 0) ? user.max_file_size : DEFAULT_MAX_FILE_SIZE;
  const maxStorage = (user?.max_storage > 0) ? user.max_storage : DEFAULT_MAX_STORAGE;

  // 检查单文件大小限制
  if (req.file.size > maxFileSize) {
    fs.unlinkSync(req.file.path);
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: `单文件大小超过限制 (${(maxFileSize / 1024 / 1024).toFixed(1)}MB)。` });
  }

  // 检查用户总存储限制
  const userSize = uploadsRepo.getUserUsedStorage(req.user.id);
  if (userSize + req.file.size > maxStorage) {
    fs.unlinkSync(req.file.path);
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: `文件总大小超过限制 (${(maxStorage / 1024 / 1024 / 1024).toFixed(1)}GB)。` });
  }

  // magic bytes 校验: 防止伪装扩展名上传可执行文件
  const ext = path.extname(req.file.originalname);
  if (!verifyMagicBytes(req.file.path, ext)) {
    fs.unlinkSync(req.file.path);
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '文件内容与扩展名不匹配，疑似伪装文件。' });
  }

  uploadsRepo.insertFile(
    req.user.id, req.file.filename, req.file.originalname, req.file.mimetype, req.file.size
  );
  const url = `/uploads/${req.file.filename}`;
  res.json({ url, filename: req.file.filename, original_name: req.file.originalname, size: req.file.size });
});

// 路径安全校验: 防止路径遍历
function safePath(filename) {
  const resolved = path.resolve(uploadDir, filename);
  if (resolved !== uploadDir && !resolved.startsWith(uploadDir + path.sep)) return null;
  return resolved;
}

router.get('/:filename', requireAuth, (req, res) => {
  const filePath = safePath(req.params.filename);
  if (!filePath || !fs.existsSync(filePath)) {
    return sendNotFound(res, 'File not found.');
  }
  // 强制下载，避免浏览器内联渲染（如 HTML/SVG 触发 XSS）；
  // filename 转义引号，防止响应头注入
  const downName = String(path.basename(req.params.filename)).replace(/["\\\r\n]/g, '_');
  res.setHeader('Content-Disposition', `attachment; filename="${downName}"`);
  res.sendFile(filePath);
});

router.delete('/:id', requireAuth, requirePermission('upload.delete'), (req, res) => {
  const file = uploadsRepo.getFile(req.params.id);
  if (!file) {
    return sendNotFound(res, 'File not found.');
  }
  const filePath = path.join(uploadDir, file.filename);
  try { fs.unlinkSync(filePath); } catch { /* 磁盘删除尽力而为，DB 记录仍会删除 */ }
  uploadsRepo.deleteFile(file.id);
  res.json({ message: 'File deleted.' });
});

// multer 抛出的错误（扩展名不在白名单、超过 limits.fileSize）没有本路由级错误处理时，
// 会一路冒到 Express 默认兜底 handler，返回 500 纯文本而不是统一的 JSON 400
router.use((err, req, res, next) => {
  if (err && (err.name === 'MulterError' || err.message === 'File type not allowed.')) {
    const message = err.code === 'LIMIT_FILE_SIZE'
      ? '文件超过大小限制。'
      : (err.message || '文件上传失败。');
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message });
  }
  return next(err);
});

module.exports = router;
