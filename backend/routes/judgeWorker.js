// routes/judgeWorker.js —— 远端评测机通信协议（多机部署：后端 <-> 独立评测机）
// 仅在 REMOTE_JUDGE_ENABLED=true 时启用，所有端点均通过 Authorization: Bearer <JUDGE_WORKER_TOKEN> 鉴权。
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const db = require('../database/db');
const config = require('../config/config');
const sandbox = require('../sandbox/executor');
const { finalizeJudgeResult, rejudgePrevStatus } = require('../services/judge/pipeline');
const { emitJudgeStatus } = require('../services/socket');
const { logInfo, logWarn } = require('../utils/logger');

const router = express.Router();

const ALLOWED_FINAL_STATUSES = new Set([
  'accepted',
  'wrong_answer',
  'time_limit_exceeded',
  'memory_limit_exceeded',
  'runtime_error',
  'compile_error',
  'system_error'
]);

const ALLOWED_DETAIL_STATUSES = new Set([
  'accepted',
  'wrong_answer',
  'time_limit_exceeded',
  'memory_limit_exceeded',
  'runtime_error',
  'compile_error',
  'system_error',
  'skipped',
  'pending'
]);

// 在线评测机状态表：workerId -> { worker_id, hostname, platform, active_jobs, max_threads, version, last_seen_at }
const workers = new Map();
// 租约追踪表：submissionId -> { workerId, expiresAt, prevStatus }
const activeClaims = new Map();

const WORKER_STALE_MS = 60 * 1000;
const INLINE_TESTDATA_MAX_BYTES = 256 * 1024; // 小于 256KB 的测试点直接内联下发，减少 HTTP 往返

function timingSafeEquals(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function requireRemoteJudge(req, res, next) {
  if (!config.judge || !config.judge.remoteEnabled) {
    return res.status(404).json({ code: 3, reason: 'ERR_NOT_FOUND', message: 'Remote judge protocol is disabled.' });
  }
  const expected = String(config.judge.workerToken || '').trim();
  if (!expected) {
    return res.status(503).json({ code: 2, reason: 'ERR_SERVICE_UNAVAILABLE', message: 'JUDGE_WORKER_TOKEN is not configured.' });
  }
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    return res.status(401).json({ code: 5, reason: 'ERR_UNAUTHORIZED', message: 'Missing worker bearer token.' });
  }
  const provided = header.slice(7).trim();
  if (!timingSafeEquals(provided, expected)) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Invalid worker token.' });
  }
  next();
}

function runTx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

router.use(requireRemoteJudge);

function getLeaseMs() {
  const sec = Number(config.judge && config.judge.leaseSeconds) || 120;
  return Math.max(15, sec) * 1000;
}

function reclaimExpiredLeases(nowMs = Date.now()) {
  let reclaimed = 0;
  for (const [subId, claim] of activeClaims.entries()) {
    if (claim.expiresAt <= nowMs) {
      activeClaims.delete(subId);
      const row = db.prepare('SELECT id, status FROM submissions WHERE id = ?').get(subId);
      if (row && row.status === 'judging') {
        db.prepare("UPDATE submissions SET status = 'pending' WHERE id = ?").run(subId);
        reclaimed += 1;
        logWarn('JUDGE-WORKER', `Lease expired for submission #${subId} (worker=${claim.workerId}), requeued.`);
      }
    }
  }
  return reclaimed;
}

function getWorkers() {
  const now = Date.now();
  const list = [];
  for (const w of workers.values()) {
    list.push({ ...w, online: (now - w.last_seen_at_ms) <= WORKER_STALE_MS });
  }
  return list;
}

// 规范化评测机上报的语言清单：[{ name, version }]，去重、限长、限数量
function normalizeLanguages(input) {
  if (!Array.isArray(input)) return [];
  const seen = new Map();
  for (const item of input) {
    if (item === null || item === undefined) continue;
    let name;
    let version;
    if (typeof item === 'string') {
      name = item;
      version = '';
    } else {
      name = String(item.name || '');
      version = String(item.version || '');
    }
    name = name.trim().slice(0, 64);
    if (!name || seen.has(name)) continue;
    seen.set(name, version.trim().slice(0, 32));
    if (seen.size >= 100) break;
  }
  return Array.from(seen.entries()).map(([name, version]) => ({ name, version }));
}

// 评测机语言交集：仅统计「在线且上报了非空语言清单」的评测机；
// 某语言出现在全部上报机器的清单里才算交集项；版本一致才回填 version，否则留空。
function getWorkerLanguageSummary() {
  const now = Date.now();
  const online = [];
  for (const w of workers.values()) {
    if ((now - w.last_seen_at_ms) <= WORKER_STALE_MS) online.push(w);
  }
  const reporting = online.filter(w => Array.isArray(w.languages) && w.languages.length > 0);
  const versionCounts = new Map(); // name -> Map(version -> 覆盖机器数)
  for (const w of reporting) {
    for (const l of w.languages) {
      if (!versionCounts.has(l.name)) versionCounts.set(l.name, new Map());
      const vm = versionCounts.get(l.name);
      const v = l.version || '';
      vm.set(v, (vm.get(v) || 0) + 1);
    }
  }
  const common = [];
  for (const [name, vm] of versionCounts) {
    const covered = Array.from(vm.values()).reduce((a, b) => a + b, 0);
    if (covered < reporting.length) continue;
    const versions = Array.from(vm.keys()).filter(Boolean);
    common.push({ name, version: versions.length === 1 ? versions[0] : '', versions });
  }
  return {
    online: online.length,
    reporting: reporting.length,
    common,
    workers: online.map(w => ({
      worker_id: w.worker_id,
      platform: w.platform,
      languages: Array.isArray(w.languages) ? w.languages : []
    }))
  };
}

function resolveProblemDir(problemId) {
  return path.resolve(config.problemsDir, String(problemId));
}

function safeFileMeta(problemId, filePath) {
  if (!filePath) return { name: null, inline: null, url: null };
  const problemsRoot = path.resolve(config.problemsDir);
  const problemDir = resolveProblemDir(problemId);
  const resolved = path.isAbsolute(filePath)
    ? path.normalize(filePath)
    : path.resolve(problemDir, filePath);
  if (resolved !== problemsRoot && !resolved.startsWith(problemsRoot + path.sep)) {
    return { name: null, inline: null, url: null };
  }
  const relName = path.basename(resolved);
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) return { name: null, inline: null, url: null };
    if (stat.size <= INLINE_TESTDATA_MAX_BYTES) {
      return {
        name: relName,
        inline: fs.readFileSync(resolved, 'utf8'),
        url: null
      };
    }
    return {
      name: relName,
      inline: null,
      url: `/api/v1/judge-worker/problems/${problemId}/testdata/${encodeURIComponent(relName)}`
    };
  } catch {
    return { name: null, inline: null, url: null };
  }
}

// ── 评测机心跳：保持在线状态与续租 ──
router.post('/heartbeat', (req, res) => {
  const body = req.body || {};
  const workerId = String(body.worker_id || '').trim().slice(0, 128);
  if (!workerId) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'worker_id is required.' });
  }
  const nowMs = Date.now();
  const entry = {
    worker_id: workerId,
    hostname: String(body.hostname || '').slice(0, 128),
    platform: String(body.platform || '').slice(0, 64),
    active_jobs: Math.max(0, parseInt(body.active_jobs, 10) || 0),
    max_threads: Math.max(1, parseInt(body.max_threads, 10) || 1),
    version: String(body.version || '1.0.0').slice(0, 32),
    languages: normalizeLanguages(body.languages),
    last_seen_at: new Date(nowMs).toISOString(),
    last_seen_at_ms: nowMs
  };
  workers.set(workerId, entry);

  // 为该 worker 当前持有的任务续租
  const activeIds = Array.isArray(body.active_submission_ids) ? body.active_submission_ids : [];
  const leaseMs = getLeaseMs();
  let renewed = 0;
  for (const rawId of activeIds) {
    const sid = Number(rawId);
    const claim = activeClaims.get(sid);
    if (claim && claim.workerId === workerId) {
      claim.expiresAt = nowMs + leaseMs;
      renewed += 1;
    }
  }
  reclaimExpiredLeases(nowMs);
  return res.json({ ok: true, renewed, lease_seconds: Math.round(leaseMs / 1000), server_time: new Date(nowMs).toISOString() });
});

// ── 查询在线评测机列表 ──
router.get('/workers', (req, res) => {
  reclaimExpiredLeases();
  return res.json({
    remote_enabled: true,
    workers: getWorkers(),
    active_claims: activeClaims.size,
    languages_summary: getWorkerLanguageSummary()
  });
});

// ── 原子领取一条待评测任务 ──
router.post('/claim', (req, res) => {
  const body = req.body || {};
  const workerId = String(body.worker_id || '').trim().slice(0, 128);
  if (!workerId) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'worker_id is required.' });
  }
  const nowMs = Date.now();
  reclaimExpiredLeases(nowMs);

  let claimed = null;
  let prevStatus = 'pending';
  runTx(() => {
    const row = db.prepare(
      "SELECT * FROM submissions WHERE status IN ('pending','pending_rejudge','pending_review') ORDER BY id ASC LIMIT 1"
    ).get();
    if (!row) return;
    prevStatus = rejudgePrevStatus.get(row.id) || row.status;
    const upd = db.prepare(
      "UPDATE submissions SET status = 'judging' WHERE id = ? AND status IN ('pending','pending_rejudge','pending_review')"
    ).run(row.id);
    if (upd.changes !== 1) return;
    db.prepare('DELETE FROM submission_details WHERE submission_id = ?').run(row.id);
    claimed = row;
  });

  if (!claimed) {
    return res.json({ job: null });
  }

  const leaseMs = getLeaseMs();
  activeClaims.set(claimed.id, { workerId, expiresAt: nowMs + leaseMs, prevStatus });
  emitJudgeStatus(claimed.id, claimed.user_id, 'judging');

  const problem = db.prepare('SELECT * FROM problems WHERE id = ?').get(claimed.problem_id);
  if (!problem) {
    activeClaims.delete(claimed.id);
    db.prepare("UPDATE submissions SET status = 'system_error' WHERE id = ?").run(claimed.id);
    emitJudgeStatus(claimed.id, claimed.user_id, 'system_error');
    return res.json({ job: null });
  }

  const rawCases = db.prepare('SELECT * FROM test_cases WHERE problem_id = ? ORDER BY sort_order, id').all(problem.id);
  const testCases = rawCases.map(tc => {
    const inMeta = safeFileMeta(problem.id, tc.input_file);
    const outMeta = safeFileMeta(problem.id, tc.output_file);
    return {
      id: tc.id,
      group_id: tc.group_id || null,
      subtask_id: tc.subtask_id || '',
      score: tc.score,
      time_limit: tc.time_limit || problem.time_limit,
      memory_limit: tc.memory_limit || problem.memory_limit,
      is_sample: tc.is_sample || 0,
      input_data: inMeta.inline !== null ? inMeta.inline : (tc.input_data || ''),
      expected_output: outMeta.inline !== null ? outMeta.inline : (tc.output_data || ''),
      input_file_name: inMeta.name,
      output_file_name: outMeta.name,
      input_url: inMeta.url,
      output_url: outMeta.url
    };
  });

  let testGroups = [];
  try {
    testGroups = db.prepare('SELECT * FROM test_groups WHERE problem_id = ? ORDER BY id').all(problem.id);
  } catch { /* 兼容不含 test_groups 数据的环境 */ }

  let submissionFiles = [];
  try {
    submissionFiles = db.prepare('SELECT filename, content FROM submission_files WHERE submission_id = ? ORDER BY id').all(claimed.id);
  } catch { /* ignore */ }

  const langConfig = sandbox.loadLanguageConfig();
  const lang = langConfig[claimed.language] || { compile: '', run: '', ext: '.txt' };

  logInfo('JUDGE-WORKER', `Claimed submission #${claimed.id} (problem #${problem.id}) by worker=${workerId}`);
  return res.json({
    job: {
      submission: {
        id: claimed.id,
        user_id: claimed.user_id,
        problem_id: claimed.problem_id,
        language: claimed.language,
        source_code: claimed.source_code || '',
        answer_data: claimed.answer_data || '',
        files: submissionFiles
      },
      language_config: lang,
      problem: {
        id: problem.id,
        title: problem.title,
        problem_type: problem.problem_type || 'traditional',
        time_limit: problem.time_limit,
        memory_limit: problem.memory_limit,
        compare_mode: problem.compare_mode || 'text_strict',
        float_abs_tolerance: problem.float_abs_tolerance,
        float_rel_tolerance: problem.float_rel_tolerance,
        real_number_tolerance: problem.real_number_tolerance,
        spj_code: problem.spj_code || '',
        spj_language: problem.spj_language || ''
      },
      test_cases: testCases,
      test_groups: testGroups,
      lease_seconds: Math.round(leaseMs / 1000),
      claimed_at: new Date(nowMs).toISOString()
    }
  });
});

// ── 大测试数据文件下载（严格限制在 problems/<problemId>/ 内）──
router.get('/problems/:problemId/testdata/:filename', (req, res) => {
  const problemId = String(req.params.problemId || '').trim();
  const filename = String(req.params.filename || '').trim();
  if (!/^\d+$/.test(problemId) || !filename || path.basename(filename) !== filename || filename.includes('..') || filename.includes('\\')) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Invalid problemId or filename.' });
  }
  const problemsRoot = path.resolve(config.problemsDir);
  const problemDir = path.resolve(problemsRoot, problemId);
  const filePath = path.resolve(problemDir, filename);
  if (!filePath.startsWith(problemDir + path.sep) || !filePath.startsWith(problemsRoot + path.sep)) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Path traversal denied.' });
  }
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return res.status(404).json({ code: 3, reason: 'ERR_NOT_FOUND', message: 'Testdata file not found.' });
  }
  res.setHeader('Content-Type', 'application/octet-stream');
  return res.sendFile(filePath);
});

// ── 上报最终评测结果 ──
router.post('/result', async (req, res) => {
  const body = req.body || {};
  const workerId = String(body.worker_id || '').trim().slice(0, 128);
  const submissionId = Number(body.submission_id);
  const status = String(body.status || 'system_error').trim();
  if (!workerId || !Number.isInteger(submissionId) || submissionId <= 0) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'worker_id and submission_id are required.' });
  }
  const normalizedStatus = ALLOWED_FINAL_STATUSES.has(status) ? status : 'system_error';
  const score = Number.isFinite(Number(body.score)) ? Number(body.score) : 0;
  const timeUsed = Math.max(0, Math.round(Number(body.time_used ?? body.max_time ?? 0) || 0));
  const memoryUsed = Math.max(0, Math.round(Number(body.memory_used ?? body.max_memory ?? 0) || 0));
  const compileOutput = String(body.compile_output || '').slice(0, 65536);
  const details = Array.isArray(body.details) ? body.details : [];

  const submission = db.prepare('SELECT * FROM submissions WHERE id = ?').get(submissionId);
  if (!submission) {
    activeClaims.delete(submissionId);
    return res.status(404).json({ code: 3, reason: 'ERR_NOT_FOUND', message: 'Submission not found.' });
  }

  const claim = activeClaims.get(submissionId);
  if (claim && claim.workerId !== workerId) {
    return res.status(409).json({ code: 2, reason: 'ERR_INVALID_STATE', message: 'Submission is claimed by another worker.' });
  }
  const prevStatus = (claim && claim.prevStatus) || rejudgePrevStatus.get(submissionId) || submission.status;

  runTx(() => {
    db.prepare('DELETE FROM submission_details WHERE submission_id = ?').run(submissionId);
    const insertDetail = db.prepare(`
      INSERT INTO submission_details
        (submission_id, test_case_id, group_id, subtask_id, status, score, time_used, memory_used, stdout, stderr, exit_code, checker_output)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const d of details) {
      const ds = ALLOWED_DETAIL_STATUSES.has(String(d.status || '')) ? String(d.status) : 'system_error';
      insertDetail.run(
        submissionId,
        d.test_case_id ? Number(d.test_case_id) : null,
        d.group_id ? Number(d.group_id) : null,
        String(d.subtask_id || ''),
        ds,
        Number.isFinite(Number(d.score)) ? Number(d.score) : 0,
        Math.max(0, Math.round(Number(d.time_used) || 0)),
        Math.max(0, Math.round(Number(d.memory_used) || 0)),
        String(d.stdout || '').slice(0, 4096),
        String(d.stderr || '').slice(0, 4096),
        Number.isInteger(Number(d.exit_code)) ? Number(d.exit_code) : -1,
        String(d.checker_output || '').slice(0, 4096)
      );
    }
    db.prepare(
      'UPDATE submissions SET status = ?, score = ?, time_used = ?, memory_used = ?, compile_output = ? WHERE id = ?'
    ).run(normalizedStatus, score, timeUsed, memoryUsed, compileOutput, submissionId);
  });

  activeClaims.delete(submissionId);
  rejudgePrevStatus.delete(submissionId);

  const problem = db.prepare('SELECT * FROM problems WHERE id = ?').get(submission.problem_id);
  if (problem) {
    await finalizeJudgeResult(submission, problem, prevStatus);
  } else {
    emitJudgeStatus(submissionId, submission.user_id, normalizedStatus);
  }

  logInfo('JUDGE-WORKER', `Result submitted for #${submissionId}: ${normalizedStatus} (score=${score}, worker=${workerId})`);
  return res.json({ ok: true, submission_id: submissionId, status: normalizedStatus, score });
});

module.exports = router;
module.exports.getWorkers = getWorkers;
module.exports.getWorkerLanguageSummary = getWorkerLanguageSummary;
module.exports.reclaimExpiredLeases = reclaimExpiredLeases;
