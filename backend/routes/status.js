const express = require('express');
const os = require('os');
const fs = require('fs');
const statusRepo = require('../repositories/status');
const config = require('../config/config');
const pkg = require('../package.json');
const { getSandboxStatus } = require('../sandbox/executor');
const { requireAuth, requirePermission } = require('../middleware/auth');
const { getWorkerLanguageSummary } = require('./judgeWorker');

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

module.exports = router;