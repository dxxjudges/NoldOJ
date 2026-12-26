// services/backup.js —— 本地自动备份：VACUUM INTO 数据库快照 + 上传目录打包 + 保留份数轮转
// 不引入任何外部服务；备份目录默认与上传目录同级（data/backups），便于整体搬移。
const fs = require('fs');
const path = require('path');
const db = require('../database/db');
const { logInfo, logError } = require('../utils/logger');

const CONFIG_PATH = process.env.NoldOJ_BACKUP_CONFIG || path.join(__dirname, '..', '..', 'config', 'backup.txt');
const DATA_ROOT = path.join(__dirname, '..', '..', 'data');
const DEFAULT_UPLOAD_DIR = path.join(DATA_ROOT, 'uploads');
const DEFAULT_DIR = process.env.NoldOJ_BACKUP_DIR || path.join(DATA_ROOT, 'backups');
let uploadDir = DEFAULT_UPLOAD_DIR;

const STAMP_RE = /^\d{8}-\d{6}$/;

const settings = {
  enabled: true,
  intervalHours: 24,
  keep: 7,
  dir: DEFAULT_DIR
};

function loadSettings() {
  try {
    const content = fs.readFileSync(CONFIG_PATH, 'utf8');
    for (const line of content.split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      if (t.startsWith('BACKUP_ENABLED=')) settings.enabled = t.split('=').slice(1).join('=').trim() === 'true';
      if (t.startsWith('BACKUP_INTERVAL_HOURS=')) {
        const v = parseInt(t.split('=')[1], 10);
        if (v >= 1 && v <= 24 * 30) settings.intervalHours = v;
      }
      if (t.startsWith('BACKUP_KEEP=')) {
        const v = parseInt(t.split('=')[1], 10);
        if (v >= 1 && v <= 100) settings.keep = v;
      }
    }
  } catch {
    // config/backup.txt 缺失时使用默认值
  }
  return getSettings();
}

function getSettings() {
  return { enabled: settings.enabled, intervalHours: settings.intervalHours, keep: settings.keep, dir: settings.dir };
}

function saveSettings({ enabled, intervalHours, keep }) {
  if (typeof enabled === 'boolean') settings.enabled = enabled;
  if (Number.isInteger(intervalHours) && intervalHours >= 1 && intervalHours <= 24 * 30) settings.intervalHours = intervalHours;
  if (Number.isInteger(keep) && keep >= 1 && keep <= 100) settings.keep = keep;
  const content = [
    '# 自动备份：数据库 VACUUM INTO + 上传目录 ZIP，按保留份数轮转',
    `BACKUP_ENABLED=${settings.enabled ? 'true' : 'false'}`,
    `BACKUP_INTERVAL_HOURS=${settings.intervalHours}`,
    `BACKUP_KEEP=${settings.keep}`,
    ''
  ].join('\n');
  try {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, content, 'utf8');
  } catch (err) {
    throw new Error('写入备份配置失败: ' + (err && err.message ? err.message : err), { cause: err });
  }
  return getSettings();
}

function stampNow() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
}

// 目录内形如 NoldOJ-<stamp>.db / uploads-<stamp>.zip 的文件按时间戳归组
function listBackups() {
  const dir = settings.dir;
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const groups = new Map();
  for (const name of names) {
    const m = /^(NoldOJ|uploads)-(\d{8}-\d{6})\.(db|zip)$/.exec(name);
    if (!m) continue;
    const stamp = m[2];
    let info;
    try {
      const st = fs.statSync(path.join(dir, name));
      info = { name, size: st.size, mtime: st.mtime.toISOString() };
    } catch {
      continue;
    }
    if (!groups.has(stamp)) groups.set(stamp, { stamp, db: null, uploads: null });
    const g = groups.get(stamp);
    if (m[1] === 'NoldOJ') g.db = info;
    else g.uploads = info;
  }
  return [...groups.values()].sort((a, b) => b.stamp.localeCompare(a.stamp));
}

function prune(keep) {
  const groups = listBackups();
  const removed = [];
  for (const g of groups.slice(keep)) {
    for (const f of [g.db, g.uploads]) {
      if (!f) continue;
      try {
        fs.unlinkSync(path.join(settings.dir, f.name));
        removed.push(f.name);
      } catch (err) {
        logError('BACKUP', `删除过期备份失败 ${f.name}: ${err && err.message}`);
      }
    }
  }
  return removed;
}

let running = false;
let lastRunAt = 0;

// reason 仅用于日志；返回本次产出，供接口回显
function createBackup(reason = 'manual') {
  if (running) {
    const err = new Error('已有备份任务正在执行，请稍后再试。');
    err.code = 'ERR_BACKUP_BUSY';
    throw err;
  }
  running = true;
  try {
    const { dir, keep } = settings;
    fs.mkdirSync(dir, { recursive: true });
    const stamp = stampNow();
    const dbFile = path.join(dir, `NoldOJ-${stamp}.db`);
    if (fs.existsSync(dbFile)) fs.unlinkSync(dbFile);
    // VACUUM INTO 生成一致快照（无需停服），路径单引号转义
    db.exec(`VACUUM INTO '${dbFile.replace(/'/g, "''")}'`);

    let uploadsFile = null;
    let uploadsSize = 0;
    if (fs.existsSync(uploadDir)) {
      const AdmZip = require('adm-zip');
      const zip = new AdmZip();
      zip.addLocalFolder(uploadDir);
      const target = path.join(dir, `uploads-${stamp}.zip`);
      zip.writeZip(target);
      uploadsFile = target;
      uploadsSize = fs.statSync(target).size;
    }

    const removed = prune(keep);
    lastRunAt = Date.now();
    const result = {
      stamp,
      database: { name: path.basename(dbFile), size: fs.statSync(dbFile).size },
      uploads: uploadsFile ? { name: path.basename(uploadsFile), size: uploadsSize } : null,
      pruned: removed
    };
    logInfo('BACKUP', `备份完成(${reason}) stamp=${stamp} db=${result.database.size}B uploads=${uploadsSize}B pruned=${removed.length}`);
    return result;
  } finally {
    running = false;
  }
}

function deleteBackup(stamp) {
  if (!STAMP_RE.test(String(stamp || ''))) {
    const err = new Error('备份标识无效。');
    err.code = 'ERR_INVALID_STAMP';
    throw err;
  }
  const removed = [];
  for (const name of [`NoldOJ-${stamp}.db`, `uploads-${stamp}.zip`]) {
    const file = path.join(settings.dir, name);
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      removed.push(name);
    }
  }
  return removed;
}

// 最近一次备份时间：以目录内最新 db 文件为准（重启后无需额外状态文件）
function lastBackupAt() {
  const groups = listBackups();
  if (groups.length === 0) return 0;
  const newest = groups[0].db || groups[0].uploads;
  if (!newest) return 0;
  const t = Date.parse(newest.mtime);
  return Number.isFinite(t) ? t : 0;
}

let timer = null;

async function tick() {
  if (!settings.enabled) return;
  if (running) return;
  const last = Math.max(lastBackupAt(), lastRunAt);
  if (last && Date.now() - last < settings.intervalHours * 3600 * 1000) return;
  try {
    createBackup('scheduled');
  } catch (err) {
    if (err.code !== 'ERR_BACKUP_BUSY') logError('BACKUP', `定时备份失败: ${err && err.message}`);
  }
}

function startScheduler() {
  if (timer) return;
  loadSettings();
  // 每分钟检查一次是否到点；备份本身较重，不放在启动同步路径上
  timer = setInterval(() => { tick(); }, 60 * 1000);
  if (timer.unref) timer.unref();
  if (settings.enabled) setTimeout(() => { tick(); }, 10 * 1000).unref?.();
}

function stopScheduler() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

// 供测试覆盖备份目录（不落盘配置）
function setDirForTest(dir, nextUploadDir) {
  settings.dir = dir;
  if (nextUploadDir) uploadDir = nextUploadDir;
}

module.exports = {
  getSettings,
  saveSettings,
  loadSettings,
  listBackups,
  createBackup,
  deleteBackup,
  startScheduler,
  stopScheduler,
  setDirForTest
};
