const express = require('express');
const os = require('os');
const fs = require('fs');
const statusRepo = require('../repositories/status');
const db = require('../database/db');
const config = require('../config/config');
const pkg = require('../package.json');
const { getSandboxStatus } = require('../sandbox/executor');
const { requireAuth, requirePermission } = require('../middleware/auth');
const { getWorkerLanguageSummary } = require('./judgeWorker');
const monitor = require('../services/monitor');
const { sendNotFound } = require('../utils/apiErrors');

const router = express.Router();

const BOOT_TIME = Date.now();
const START_MEM = process.memoryUsage().rss;

// 功能16：系统运行状态仪表盘（admin+）
// GET /api/v1/system/status
router.get('/status', requireAuth, requirePermission('system.status'), (req, res) => {

  const uptimeMs = Date.now() - BOOT_TIME;
  const mem = process.memoryUsage();
  const dbSize = (() => {
    try { return fs.statSync(config.database.path).size; } catch { return 0; }
  })();

  const counts = statusRepo.getSystemCounts();

  // 判题队列：最近处理中的提交
  const queue = statusRepo.getJudgeQueue();

  const today = new Date().toISOString().slice(0, 10);
  const todayStats = statusRepo.getTodayStats(today);

  const sandboxStatus = getSandboxStatus();

  res.json({
    ok: true,
    version: pkg.version,
    ts: Date.now(),
    uptime_ms: uptimeMs,
    started_at: new Date(BOOT_TIME).toISOString(),
    hostname: os.hostname(),
    platform: `${sandboxStatus.platform} ${os.arch()} (${os.release()})`,
    sandbox: {
      available: sandboxStatus.available,
      engine: sandboxStatus.engine
    },
    cpu_cores: os.cpus().length,
    cpu_model: os.cpus()[0]?.model || '',
    loadavg: os.loadavg(),
    totalmem: os.totalmem(),
    freemem: os.freemem(),
    memory: {
      rss: mem.rss,
      heap_total: mem.heapTotal,
      heap_used: mem.heapUsed,
      start_rss: START_MEM
    },
    node: process.version,
    db_size: dbSize,
    counts,
    today_stats: {
      submits: todayStats.today_submits,
      accepted: todayStats.today_ac,
      new_users: todayStats.today_users
    },
    queue,
    workers: getWorkerLanguageSummary()
  });
});

// ── 第 5 期第 27 项：监控告警 ──

// 告警列表（默认返回最近 100 条），附当前 open 数量摘要
router.get('/alerts', requireAuth, requirePermission('system.status'), (req, res) => {
  const status = String(req.query.status || '');
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 200);
  let where = '';
  const params = [];
  if (status === 'open' || status === 'resolved') {
    where = 'WHERE status = ?';
    params.push(status);
  }
  const alerts = db.prepare(`SELECT * FROM system_alerts ${where} ORDER BY id DESC LIMIT ?`).all(...params, limit);
  const openByType = db.prepare("SELECT type, COUNT(*) as c FROM system_alerts WHERE status = 'open' GROUP BY type").all();
  res.set('Cache-Control', 'no-store').json({
    alerts,
    open_count: openByType.reduce((sum, r) => sum + r.c, 0),
    open_by_type: openByType
  });
});

// 手动触发一次巡检（便于管理员验证阈值配置，无需等待周期任务）
router.post('/alerts/check', requireAuth, requirePermission('system.settings'), (req, res) => {
  const result = monitor.runCheck();
  res.json(result);
});

// 人工关闭告警（例如已扩容或确认误报）
router.post('/alerts/:id/resolve', requireAuth, requirePermission('system.settings'), (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '无效的告警编号。' });
  }
  const alert = db.prepare('SELECT id, status FROM system_alerts WHERE id = ?').get(id);
  if (!alert) {
    return sendNotFound(res, 'Alert not found.');
  }
  db.prepare("UPDATE system_alerts SET status = 'resolved', resolved_by = ?, resolved_at = datetime('now') WHERE id = ?")
    .run(req.user.id, id);
  res.json({ resolved: true });
});

module.exports = router;