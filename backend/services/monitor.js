// services/monitor.js —— 第 5 期第 27 项：系统监控阈值巡检与告警
// 周期性检查内存占用 / 磁盘剩余 / 判题积压，越阈值时写 system_alerts 并通知
// admin/su；指标恢复后自动关闭对应 open 告警。阈值可在 config/monitor.txt 覆盖，
// 缺省使用下方内置阈值（文件不存在也能正常运行）。
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../database/db');
const { logInfo, logWarn } = require('../utils/logger');
const { dispatch } = require('./webhooks');

const CONFIG_PATH = path.join(__dirname, '..', 'config', 'monitor.txt');

const DEFAULTS = {
  enabled: true,
  intervalSeconds: 60,
  memoryPercent: 90,
  diskFreeMinMb: 500,
  judgeQueueMax: 100
};

function loadConfig() {
  const cfg = { ...DEFAULTS };
  try {
    const text = fs.readFileSync(CONFIG_PATH, 'utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf('=');
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim().toUpperCase();
      const value = line.slice(idx + 1).trim();
      if (key === 'ENABLED') cfg.enabled = value === 'true' || value === '1';
      else if (key === 'INTERVAL_SECONDS') cfg.intervalSeconds = Math.max(10, parseInt(value, 10) || cfg.intervalSeconds);
      else if (key === 'MEMORY_PERCENT') cfg.memoryPercent = parseFloat(value) || cfg.memoryPercent;
      else if (key === 'DISK_FREE_MIN_MB') cfg.diskFreeMinMb = parseFloat(value) || cfg.diskFreeMinMb;
      else if (key === 'JUDGE_QUEUE_MAX') cfg.judgeQueueMax = parseFloat(value) || cfg.judgeQueueMax;
    }
  } catch {
    // 配置文件缺失时沿用内置缺省阈值
  }
  return cfg;
}

// 采集当前指标：内存百分比、数据库所在磁盘剩余 MB、判题中提交数
function collectMetrics() {
  const memoryPercent = (process.memoryUsage().rss / os.totalmem()) * 100;
  let diskFreeMb = null;
  try {
    const dir = path.dirname(require('../config/config').database.path);
    const st = fs.statfsSync(dir);
    diskFreeMb = (st.bavail * st.bsize) / (1024 * 1024);
  } catch {
    // 平台不支持 statfs 时跳过磁盘检查
  }
  const queue = db.prepare(
    "SELECT COUNT(*) as c FROM submissions WHERE status IN ('pending','running','compiling','judging')"
  ).get().c;
  return { memoryPercent, diskFreeMb, judgeQueue: queue };
}

function openAlert(type) {
  return db.prepare("SELECT id FROM system_alerts WHERE type = ? AND status = 'open' ORDER BY id DESC LIMIT 1").get(type);
}

// 管理员通知：只发给 admin/su，一条 INSERT ... SELECT 完成，避免逐用户循环
function notifyAdmins(title, content, link) {
  try {
    db.prepare(`
      INSERT INTO notifications (user_id, type, title, content, link)
      SELECT id, 'system_alert', ?, ?, ? FROM users WHERE role IN ('admin','su')
    `).run(title, content, link || '/pages/admin.html');
  } catch (e) {
    logWarn('MONITOR', `告警通知写入失败: ${e && e.message ? e.message : e}`);
  }
}

function raise(type, level, title, message, value, threshold) {
  if (openAlert(type)) return null; // 同一指标只保留一条未恢复告警，避免重复轰炸
  const result = db.prepare(`
    INSERT INTO system_alerts (type, level, title, message, metric_value, threshold, status)
    VALUES (?, ?, ?, ?, ?, ?, 'open')
  `).run(type, level, title, message, value, threshold);
  notifyAdmins(title, message);
  dispatch('system.alert', { id: Number(result.lastInsertRowid), type, level, title, message, value, threshold });
  logWarn('MONITOR', `[ALERT] ${type}: ${message}`);
  return Number(result.lastInsertRowid);
}

function resolveType(type) {
  const result = db.prepare(
    "UPDATE system_alerts SET status = 'resolved', resolved_at = datetime('now') WHERE type = ? AND status = 'open'"
  ).run(type);
  if (result.changes > 0) logInfo('MONITOR', `[RESOLVED] ${type}: ${result.changes} 条告警已自动恢复`);
  return result.changes;
}

// 执行一次巡检；options.thresholds 可覆盖阈值（自动化测试注入极端阈值用）
function runCheck(options = {}) {
  const cfg = { ...loadConfig(), ...(options.thresholds || {}) };
  const created = [];
  const resolved = { memory: 0, disk: 0, judge_queue: 0 };
  const metrics = collectMetrics();

  if (metrics.memoryPercent >= cfg.memoryPercent) {
    const level = metrics.memoryPercent >= Math.min(99, cfg.memoryPercent + 5) ? 'critical' : 'warning';
    const id = raise('memory', level, '内存占用过高',
      `服务进程 RSS 已占用系统内存 ${metrics.memoryPercent.toFixed(1)}%（阈值 ${cfg.memoryPercent}%）`,
      Number(metrics.memoryPercent.toFixed(2)), cfg.memoryPercent);
    if (id) created.push(id);
  } else {
    resolved.memory = resolveType('memory');
  }

  if (metrics.diskFreeMb !== null) {
    if (metrics.diskFreeMb <= cfg.diskFreeMinMb) {
      const level = metrics.diskFreeMb <= cfg.diskFreeMinMb / 2 ? 'critical' : 'warning';
      const id = raise('disk', level, '磁盘剩余空间不足',
        `数据库所在磁盘剩余 ${metrics.diskFreeMb.toFixed(0)} MB（阈值 ${cfg.diskFreeMinMb} MB）`,
        Number(metrics.diskFreeMb.toFixed(2)), cfg.diskFreeMinMb);
      if (id) created.push(id);
    } else {
      resolved.disk = resolveType('disk');
    }
  }

  if (metrics.judgeQueue >= cfg.judgeQueueMax) {
    const id = raise('judge_queue', 'warning', '判题队列积压',
      `当前排队/判题中的提交 ${metrics.judgeQueue} 条（阈值 ${cfg.judgeQueueMax}）`,
      metrics.judgeQueue, cfg.judgeQueueMax);
    if (id) created.push(id);
  } else {
    resolved.judge_queue = resolveType('judge_queue');
  }

  return {
    checked_at: new Date().toISOString(),
    thresholds: {
      memory_percent: cfg.memoryPercent,
      disk_free_min_mb: cfg.diskFreeMinMb,
      judge_queue_max: cfg.judgeQueueMax
    },
    metrics: {
      memory_percent: Number(metrics.memoryPercent.toFixed(2)),
      disk_free_mb: metrics.diskFreeMb === null ? null : Number(metrics.diskFreeMb.toFixed(2)),
      judge_queue: metrics.judgeQueue
    },
    created_alerts: created,
    resolved
  };
}

let timer = null;
function startScheduler() {
  if (timer) return;
  const cfg = loadConfig();
  if (!cfg.enabled) {
    logInfo('MONITOR', '监控告警已禁用（config/monitor.txt ENABLED=false）');
    return;
  }
  timer = setInterval(() => {
    try {
      runCheck();
    } catch (e) {
      logWarn('MONITOR', `巡检失败: ${e && e.message ? e.message : e}`);
    }
  }, cfg.intervalSeconds * 1000);
  if (timer.unref) timer.unref();
  logInfo('MONITOR', `监控巡检已启动（间隔 ${cfg.intervalSeconds}s）`);
}

function stopScheduler() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = { runCheck, collectMetrics, loadConfig, startScheduler, stopScheduler, CONFIG_PATH };
