// judge-worker/worker.js —— NoldOJ 独立远端评测机
// 零数据库依赖：通过 HTTP + Bearer Token 与后端 /api/v1/judge-worker/* 通信，
// 在本机使用 dxx-judge-kernel 安全沙箱编译和运行提交代码，并将结果回传给后端。
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

// 输出比对模块：在独立分支 deploy/judge 中位于 ./lib/compare.js；在主仓库中复用 ../backend/services/judge/compare.js
let compareMod;
try {
  compareMod = require('./lib/compare');
} catch {
  compareMod = require('../backend/services/judge/compare');
}
const { compareOutputEx } = compareMod;

let judgeKernel = null;
try {
  judgeKernel = require('dxx-judge-kernel');
} catch {
  judgeKernel = null;
}

function loadConfig() {
  const cfg = {
    backendUrl: (process.env.OJ_BACKEND_URL || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
    token: (process.env.JUDGE_WORKER_TOKEN || '').trim(),
    workerId: (process.env.JUDGE_WORKER_ID || '').trim() || `${os.hostname()}-${process.pid}`,
    maxThreads: Math.max(1, parseInt(process.env.JUDGE_MAX_THREADS || String(Math.max(1, Math.floor((os.cpus().length || 2) / 2))), 10) || 1),
    pollIntervalMs: Math.max(200, parseInt(process.env.JUDGE_POLL_INTERVAL_MS || '1000', 10) || 1000),
    heartbeatIntervalMs: Math.max(2000, parseInt(process.env.JUDGE_HEARTBEAT_INTERVAL_MS || '10000', 10) || 10000),
    tempDir: (process.env.SANDBOX_TEMP || '').trim() || path.join(os.tmpdir(), 'noldoj-worker'),
    allowNoSandbox: process.env.NoldOJ_ALLOW_NO_SANDBOX === '1',
    extraLanguages: (process.env.JUDGE_EXTRA_LANGUAGES || '').split(',').map(s => s.trim()).filter(Boolean)
  };

  const cfgPath = path.join(__dirname, 'config.txt');
  if (fs.existsSync(cfgPath)) {
    for (const line of fs.readFileSync(cfgPath, 'utf8').split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const idx = t.indexOf('=');
      if (idx === -1) continue;
      const k = t.slice(0, idx).trim();
      const v = t.slice(idx + 1).trim();
      if (k === 'OJ_BACKEND_URL' && v) cfg.backendUrl = v.replace(/\/+$/, '');
      else if (k === 'JUDGE_WORKER_TOKEN' && v) cfg.token = v;
      else if (k === 'JUDGE_WORKER_ID' && v) cfg.workerId = v;
      else if (k === 'JUDGE_MAX_THREADS' && parseInt(v, 10) > 0) cfg.maxThreads = parseInt(v, 10);
      else if (k === 'JUDGE_POLL_INTERVAL_MS' && parseInt(v, 10) >= 200) cfg.pollIntervalMs = parseInt(v, 10);
      else if (k === 'JUDGE_HEARTBEAT_INTERVAL_MS' && parseInt(v, 10) >= 2000) cfg.heartbeatIntervalMs = parseInt(v, 10);
      else if (k === 'SANDBOX_TEMP' && v) cfg.tempDir = v;
      else if (k === 'NoldOJ_ALLOW_NO_SANDBOX') cfg.allowNoSandbox = v === '1';
      else if (k === 'JUDGE_EXTRA_LANGUAGES') cfg.extraLanguages = v.split(',').map(s => s.trim()).filter(Boolean);
    }
  }
  return cfg;
}

const config = loadConfig();
const platform = process.platform;
const isWindows = platform === 'win32';
const isMac = platform === 'darwin';
// 平台标签：用于启动日志与失败提示（macOS 仅 Apple Silicon 有预编译内核）
const platformLabel = isWindows ? 'Windows' : (isMac ? 'macOS' : platform);
const activeJobs = new Set();
let stopping = false;
// 本机可用语言（名称 + 版本），启动时探测一次，随心跳上报给后端做交集
let workerLanguages = [];

// 内置语言探针：只用版本命令判断工具链是否存在（编译/运行模板由后端下发，无需在此定义）。
// 支持通过 JUDGE_EXTRA_LANGUAGES 追加后端管理员自定义的语言名（名称即可，版本留空）。
const LANG_PROBES = [
  { name: 'c', cmd: ['gcc', '--version'] },
  { name: 'cpp', cmd: ['g++', '--version'] },
  { name: 'python3', cmd: isWindows ? ['python', '--version'] : ['python3', '--version'] },
  { name: 'java', cmd: ['javac', '--version'] },
  { name: 'javascript', cmd: ['node', '--version'] }
];

function parseVersion(output) {
  const m = String(output || '').match(/\d+(?:\.\d+){1,3}/);
  return m ? m[0] : '';
}

// 探测本机语言：版本命令能执行即视为可用；ENOENT/超时/非零退出且无输出则跳过
function detectLanguages() {
  const found = [];
  for (const probe of LANG_PROBES) {
    try {
      const r = spawnSync(probe.cmd[0], probe.cmd.slice(1), {
        timeout: 8000,
        encoding: 'utf8',
        windowsHide: true
      });
      if (r.error || r.status === null) continue;
      const out = `${r.stdout || ''}\n${r.stderr || ''}`;
      if (r.status !== 0 && !out.trim()) continue;
      found.push({ name: probe.name, version: parseVersion(out) });
    } catch {
      // 单个工具链探测失败不影响其它语言
    }
  }
  const extras = Array.isArray(config.extraLanguages) ? config.extraLanguages : [];
  for (const name of extras) {
    if (name && !found.some(l => l.name === name)) found.push({ name, version: '' });
  }
  return found;
}


function getKernelBinaryPath() {
  if (!judgeKernel || typeof judgeKernel.binaryPath !== 'function') return null;
  try {
    const bin = judgeKernel.binaryPath();
    if (!bin || !fs.existsSync(bin)) return null;
    if (!isWindows) {
      try { fs.chmodSync(bin, 0o755); } catch { /* ignore */ }
    }
    return bin;
  } catch {
    return null;
  }
}

// 内核缺失时的排错提示：区分 macOS（仅 Apple Silicon 提供预编译内核）与其它平台
function kernelMissingHint() {
  if (isMac) {
    if (process.arch !== 'arm64') {
      return 'dxx-judge-kernel 未发布 macos-x64 预编译二进制，Intel Mac 需自行编译内核（https://github.com/dxxjudges/clijudge）或改用 Apple Silicon 设备';
    }
    return '请确认已安装 dxx-judge-kernel >= 1.5.0（该版本起提供 macOS arm64 预编译内核）';
  }
  return '请确认已安装 dxx-judge-kernel 并处于受支持平台（Windows / Linux / Android Termux / macOS arm64）';
}

function log(tag, msg) {
  console.log(`[${new Date().toISOString()}] [${tag}] ${msg}`);
}

async function apiPost(endpoint, body) {
  const res = await fetch(`${config.backendUrl}/api/v1/judge-worker${endpoint}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.token}`
    },
    body: JSON.stringify(body || {})
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${endpoint}: ${(data && data.message) || text}`);
  }
  return data;
}

async function fetchTestdataUrl(urlPath) {
  const fullUrl = urlPath.startsWith('http') ? urlPath : `${config.backendUrl}${urlPath}`;
  const res = await fetch(fullUrl, {
    headers: { Authorization: `Bearer ${config.token}` }
  });
  if (!res.ok) throw new Error(`Download testdata failed: HTTP ${res.status}`);
  return res.text();
}

function splitCmd(cmd) {
  const parts = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { parts.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

function expandCmd(template, workDir, srcFile, exeFile) {
  const actualExe = isWindows ? `${exeFile}.exe` : exeFile;
  return String(template || '')
    .replace(/\{src\}/g, srcFile)
    .replace(/\{exe\}/g, actualExe)
    .replace(/\{dir\}/g, workDir);
}

function compileSource(workDir, srcFile, exeFile, lang) {
  const compileTemplate = (!isWindows && lang.compileUnix) ? lang.compileUnix : lang.compile;
  if (!compileTemplate) return { ok: true, output: '' };
  const cmdStr = expandCmd(compileTemplate, workDir, srcFile, exeFile);
  const parts = splitCmd(cmdStr);
  if (parts.length === 0) return { ok: true, output: '' };
  const res = spawnSync(parts[0], parts.slice(1), {
    cwd: workDir,
    encoding: 'utf8',
    timeout: 30000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true
  });
  if (res.error) return { ok: false, output: String(res.error.message || res.error) };
  if (res.status !== 0) return { ok: false, output: `${res.stdout || ''}${res.stderr || ''}`.slice(0, 65536) };
  return { ok: true, output: `${res.stderr || ''}`.slice(0, 8192) };
}

function runWithKernel(workDir, srcFile, exeFile, lang, stdin, timeLimitMs, memoryLimitMb) {
  return new Promise((resolve, reject) => {
    const kernelBin = getKernelBinaryPath();
    if (!kernelBin) return reject(new Error('dxx-judge-kernel unavailable'));
    const runTemplate = (!isWindows && lang.runUnix) ? lang.runUnix : lang.run;
    const expanded = expandCmd(runTemplate || (isWindows ? `${exeFile}.exe` : exeFile), workDir, srcFile, exeFile);
    const parts = splitCmd(expanded);
    let execFile = parts[0];
    const execArgs = parts.slice(1);
    const requestedMemMb = Math.max(1, Number(memoryLimitMb) || 256);
    const isManagedUnix = !isWindows && lang && (lang.ext === '.js' || lang.ext === '.java');
    let kernelMemMb = requestedMemMb;
    if (isManagedUnix) {
      kernelMemMb = 0;
      if (lang.ext === '.js') {
        if (execFile === 'node') execFile = process.execPath;
        execArgs.unshift(`--max-old-space-size=${requestedMemMb}`);
      } else if (lang.ext === '.java') {
        execArgs.unshift(`-Xmx${requestedMemMb}m`);
      }
    }

    const req = {
      exe: execFile,
      args: execArgs,
      cwd: workDir,
      stdin: stdin || '',
      timeLimitMs: Math.max(1, Number(timeLimitMs) || 2000),
      memoryLimitMB: kernelMemMb,
      maxProcesses: 64,
      outputLimitBytes: 16 * 1024 * 1024,
      trusted: false
    };

    const kernelEnv = { ...process.env };
    if (isWindows && lang && lang.ext === '.js' && process.env.NoldOJ_FORCE_LOWIL !== '1') {
      kernelEnv.CLIJUDGE_NO_LOWIL = '1';
    }
    const proc = spawn(kernelBin, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: kernelEnv });
    const outChunks = [];
    let errText = '';
    let settled = false;
    const safetyTimer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      resolve({ status: 'time_limit_exceeded', timeMs: timeLimitMs, memoryKb: 0, stdout: '', stderr: 'Kernel safety timeout', exitCode: -1 });
    }, Math.max(5000, timeLimitMs * 3 + 5000));

    proc.stdout.on('data', chunk => outChunks.push(chunk));
    proc.stderr.on('data', chunk => { errText += chunk.toString('utf8'); });
    proc.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(safetyTimer);
      reject(err);
    });
    proc.on('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(safetyTimer);
      try {
        const raw = Buffer.concat(outChunks).toString('utf8').trim();
        const out = JSON.parse(raw);
        if (!out || !out.ok) {
          return reject(new Error((out && out.error) || `dxx-judge-kernel sandbox failed (signal ${(out && out.signal) || 'null'})`));
        }
        const rawSignal = (!out.signal || out.signal === 'null') ? null : String(out.signal);
        if (rawSignal === 'SANDBOX_ERROR') {
          return reject(new Error('dxx-judge-kernel sandbox isolation failed (SANDBOX_ERROR)'));
        }
        const stdout = Buffer.from(out.stdout || '', 'base64').toString('utf8');
        const stderr = Buffer.from(out.stderr || '', 'base64').toString('utf8');
        const timeMs = Math.max(0, Math.round(Number(out.timeMs ?? 0)));
        const memoryKb = Math.max(0, Math.round(Number(out.memoryKB ?? 0)));
        const exitCode = typeof out.exitCode === 'number' ? out.exitCode : -1;
        const outputExceeded = rawSignal === 'OUTPUT_LIMIT' || Boolean(out.stdoutTruncated) || Boolean(out.stderrTruncated);
        const oomByPeak = isManagedUnix && !rawSignal && memoryKb > requestedMemMb * 1024;
        let status = 'ok';
        if (rawSignal === 'MEMORY_LIMIT' || rawSignal === 'MLE' || oomByPeak) status = 'memory_limit_exceeded';
        else if (rawSignal === 'SIGKILL' || rawSignal === 'TIME_LIMIT' || rawSignal === 'TLE' || timeMs >= req.timeLimitMs) status = 'time_limit_exceeded';
        else if (outputExceeded || rawSignal === 'SECCOMP' || rawSignal === 'PROC_LIMIT' || (rawSignal && rawSignal !== 'null') || exitCode !== 0) status = 'runtime_error';
        resolve({ status, timeMs, memoryKb, stdout, stderr: stderr || errText || '', exitCode });
      } catch (err) {
        reject(new Error(`Invalid kernel output: ${err.message} (${errText.slice(0, 200)})`));
      }
    });
    proc.stdin.end(JSON.stringify(req));
  });
}

function runLegacy(workDir, srcFile, exeFile, lang, stdin, timeLimitMs) {
  return new Promise((resolve) => {
    const runTemplate = (!isWindows && lang.runUnix) ? lang.runUnix : lang.run;
    const expanded = expandCmd(runTemplate || (isWindows ? `${exeFile}.exe` : exeFile), workDir, srcFile, exeFile);
    const parts = splitCmd(expanded);
    const start = Date.now();
    const proc = spawn(parts[0], parts.slice(1), { cwd: workDir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    }, Math.max(100, timeLimitMs * 2));
    proc.stdout.on('data', d => { if (stdout.length < 16 * 1024 * 1024) stdout += d.toString('utf8'); });
    proc.stderr.on('data', d => { if (stderr.length < 64 * 1024) stderr += d.toString('utf8'); });
    proc.on('close', code => {
      clearTimeout(timer);
      const timeMs = Date.now() - start;
      let status = 'ok';
      if (killed || timeMs > timeLimitMs) status = 'time_limit_exceeded';
      else if (code !== 0) status = 'runtime_error';
      resolve({ status, timeMs, memoryKb: 0, stdout, stderr, exitCode: Number.isInteger(code) ? code : -1 });
    });
    proc.on('error', err => {
      clearTimeout(timer);
      resolve({ status: 'runtime_error', timeMs: 0, memoryKb: 0, stdout: '', stderr: err.message, exitCode: -1 });
    });
    proc.stdin.end(stdin || '');
  });
}

async function runUserCode(workDir, srcFile, exeFile, lang, stdin, timeLimitMs, memoryLimitMb) {
  if (getKernelBinaryPath()) {
    return runWithKernel(workDir, srcFile, exeFile, lang, stdin, timeLimitMs, memoryLimitMb);
  }
  if (!config.allowNoSandbox) {
    throw new Error(`dxx-judge-kernel unavailable (fail-closed) on ${platform}/${process.arch}. ${kernelMissingHint()}`);
  }
  return runLegacy(workDir, srcFile, exeFile, lang, stdin, timeLimitMs);
}

async function processJob(job) {
  const { submission, problem, language_config: lang, test_cases: testCases } = job;
  const workDir = path.join(config.tempDir, `sub-${submission.id}-${crypto.randomUUID().slice(0, 8)}`);
  fs.mkdirSync(workDir, { recursive: true });
  const ext = (lang && lang.ext) || '.txt';
  const srcFile = path.join(workDir, `main${ext}`);
  const exeFile = path.join(workDir, 'main');

  try {
    fs.writeFileSync(srcFile, submission.source_code || '', 'utf8');
    if (Array.isArray(submission.files)) {
      for (const f of submission.files) {
        if (!f.filename || f.filename.includes('..') || path.basename(f.filename) !== f.filename) continue;
        fs.writeFileSync(path.join(workDir, f.filename), f.content || '', 'utf8');
      }
    }

    const compiled = compileSource(workDir, srcFile, exeFile, lang || {});
    if (!compiled.ok) {
      await apiPost('/result', {
        worker_id: config.workerId,
        submission_id: submission.id,
        status: 'compile_error',
        score: 0,
        time_used: 0,
        memory_used: 0,
        compile_output: compiled.output,
        details: []
      });
      return;
    }

    if (!Array.isArray(testCases) || testCases.length === 0) {
      await apiPost('/result', {
        worker_id: config.workerId,
        submission_id: submission.id,
        status: 'accepted',
        score: 0,
        time_used: 0,
        memory_used: 0,
        compile_output: compiled.output,
        details: []
      });
      return;
    }

    const details = [];
    let totalScore = 0;
    let maxTime = 0;
    let maxMemory = 0;
    let finalStatus = 'accepted';

    for (const tc of testCases) {
      const stdin = tc.input_url ? await fetchTestdataUrl(tc.input_url) : (tc.input_data || '');
      const expected = tc.output_url ? await fetchTestdataUrl(tc.output_url) : (tc.expected_output || '');
      const tl = Math.min(10000, Math.max(100, Number(tc.time_limit || problem.time_limit) || 1000));
      const ml = Math.min(1024, Math.max(16, Number(tc.memory_limit || problem.memory_limit) || 256));

      const res = await runUserCode(workDir, srcFile, exeFile, lang || {}, stdin, tl, ml);
      maxTime = Math.max(maxTime, res.timeMs);
      maxMemory = Math.max(maxMemory, res.memoryKb);

      let tcStatus = res.status;
      let tcScore = 0;
      let checkerOut = '';
      if (tcStatus === 'ok') {
        const cmp = await compareOutputEx(expected, res.stdout, problem);
        if (cmp && cmp.checkerError) {
          tcStatus = 'system_error';
          checkerOut = String(cmp.checkerError);
        } else if (cmp && cmp.ok) {
          tcStatus = 'accepted';
          tcScore = Number(tc.score) || 0;
        } else {
          tcStatus = 'wrong_answer';
          checkerOut = '';
        }
      }
      totalScore += tcScore;
      if (finalStatus === 'accepted' && tcStatus !== 'accepted') finalStatus = tcStatus;

      details.push({
        test_case_id: tc.id,
        group_id: tc.group_id || null,
        subtask_id: tc.subtask_id || '',
        status: tcStatus,
        score: tcScore,
        time_used: res.timeMs,
        memory_used: res.memoryKb,
        stdout: String(res.stdout || '').slice(0, 4096),
        stderr: String(res.stderr || '').slice(0, 4096),
        exit_code: res.exitCode,
        checker_output: String(checkerOut || '').slice(0, 4096)
      });
    }

    await apiPost('/result', {
      worker_id: config.workerId,
      submission_id: submission.id,
      status: finalStatus,
      score: totalScore,
      time_used: maxTime,
      memory_used: maxMemory,
      compile_output: compiled.output,
      details
    });
    log('DONE', `Submission #${submission.id} => ${finalStatus} (score=${totalScore}, ${maxTime}ms)`);
  } catch (err) {
    log('ERROR', `Job #${submission.id} failed: ${err.message}`);
    try {
      await apiPost('/result', {
        worker_id: config.workerId,
        submission_id: submission.id,
        status: 'system_error',
        score: 0,
        time_used: 0,
        memory_used: 0,
        compile_output: String(err.message || err).slice(0, 4096),
        details: []
      });
    } catch (postErr) {
      log('ERROR', `Failed to report system_error for #${submission.id}: ${postErr.message}`);
    }
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function sendHeartbeat() {
  try {
    await apiPost('/heartbeat', {
      worker_id: config.workerId,
      hostname: os.hostname(),
      platform: `${process.platform}-${process.arch}`,
      active_jobs: activeJobs.size,
      max_threads: config.maxThreads,
      version: '3.0.0',
      languages: workerLanguages,
      active_submission_ids: [...activeJobs]
    });
  } catch (err) {
    log('HEARTBEAT', `Failed: ${err.message}`);
  }
}

async function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function main() {
  if (!config.token) {
    log('FATAL', 'JUDGE_WORKER_TOKEN is required (configure in config.txt or env var).');
    process.exit(1);
  }
  fs.mkdirSync(config.tempDir, { recursive: true });
  log('BOOT', `NoldOJ Judge Worker starting: id=${config.workerId}, backend=${config.backendUrl}, threads=${config.maxThreads}, platform=${platformLabel} ${process.arch}`);
  const kernelBin = getKernelBinaryPath();
  log('SANDBOX', kernelBin ? `dxx-judge-kernel ready: ${kernelBin}` : `WARNING: dxx-judge-kernel not found. ${kernelMissingHint()}`);

  workerLanguages = detectLanguages();
  log('LANG', `Detected ${workerLanguages.length} language(s): ${workerLanguages.map(l => l.name + (l.version ? `@${l.version}` : '')).join(', ') || 'none'}`);

  await sendHeartbeat();
  const hbTimer = setInterval(sendHeartbeat, config.heartbeatIntervalMs);
  hbTimer.unref();

  while (!stopping) {
    if (activeJobs.size >= config.maxThreads) {
      await sleep(200);
      continue;
    }
    try {
      const resp = await apiPost('/claim', { worker_id: config.workerId });
      if (!resp || !resp.job) {
        await sleep(config.pollIntervalMs);
        continue;
      }
      const subId = resp.job.submission.id;
      activeJobs.add(subId);
      processJob(resp.job).finally(() => activeJobs.delete(subId));
    } catch (err) {
      log('POLL', `Error: ${err.message}`);
      await sleep(Math.min(5000, config.pollIntervalMs * 2));
    }
  }
  clearInterval(hbTimer);
  log('SHUTDOWN', 'Waiting for active jobs to finish...');
  while (activeJobs.size > 0) await sleep(200);
  log('SHUTDOWN', 'Worker exited cleanly.');
}

process.on('SIGINT', () => { stopping = true; });
process.on('SIGTERM', () => { stopping = true; });

if (require.main === module) {
  main().catch(err => {
    log('FATAL', err.stack || err.message);
    process.exit(1);
  });
}

module.exports = { loadConfig, expandCmd, splitCmd, detectLanguages };
