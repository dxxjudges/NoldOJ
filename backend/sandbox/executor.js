const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const config = require('../config/config');
const db = require('../database/db');
const { logInfo, logWarn } = require('../utils/logger');

// ── 安全沙箱运行器 (dxx-judge-kernel 优先，兼容本地 sandbox_runner.exe) ──
// 默认使用 npm 包 dxx-judge-kernel（CliJudge 独立沙箱内核，跨平台预编译二进制）：
//   Windows: Job Object + 受限令牌 (LUA + write-restricted) + 低完整性级别
//   Linux/Android: namespaces + seccomp + RLIMIT_*
//   macOS (Apple Silicon): Seatbelt (sandbox_init + SBPL) + RLIMIT_*
// 若极端平台缺少预编译内核，则回退到本地编译的 sandbox_runner.exe；否则默认 fail-closed。
let judgeKernel = null;
try {
  judgeKernel = require('dxx-judge-kernel');
} catch {
  judgeKernel = null;
}

const SANDBOX_RUNNER_PATH = path.join(__dirname, 'sandbox_runner.exe');
const hasSandboxRunner = process.platform === 'win32' && fs.existsSync(SANDBOX_RUNNER_PATH);

function getKernelBinaryPath() {
  if (!judgeKernel || typeof judgeKernel.binaryPath !== 'function') return null;
  try {
    const bin = judgeKernel.binaryPath();
    if (!bin || !fs.existsSync(bin)) return null;
    if (process.platform !== 'win32') {
      try { fs.chmodSync(bin, 0o755); } catch { /* 尽力补齐可执行权限 */ }
    }
    return bin;
  } catch {
    return null;
  }
}

function isAndroidEnv() {
  return process.platform === 'android'
    || !!process.env.TERMUX_VERSION
    || fs.existsSync('/system/bin/linker64')
    || fs.existsSync('/system/bin/linker');
}

function getSandboxStatus() {
  const platform = isAndroidEnv() ? 'android' : process.platform;
  const kernelBin = getKernelBinaryPath();
  if (kernelBin) {
    return { available: true, engine: 'dxx-judge-kernel', platform, arch: process.arch, binaryPath: kernelBin };
  }
  if (hasSandboxRunner) {
    return { available: true, engine: 'sandbox_runner', platform, arch: process.arch, binaryPath: SANDBOX_RUNNER_PATH };
  }
  return { available: false, engine: 'none', platform, arch: process.arch, binaryPath: null };
}

function isSandboxAvailable() {
  return getSandboxStatus().available;
}

const LANG_MAP = {
  // {exe} 由 prepareWorkDir 给出的是绝对路径，runUnix 不能加 './' 前缀，
  // 否则 Linux 下会拼成 .//home/... 的非法路径导致 spawn ENOENT。
  c: { compile: 'gcc -O2 -Wall -o "{exe}" "{src}"', run: '"{exe}"', ext: '.c', runUnix: '{exe}', compiled: true },
  cpp: { compile: 'g++ -O2 -Wall -std=c++17 -o "{exe}" "{src}"', run: '"{exe}"', ext: '.cpp', runUnix: '{exe}', compiled: true },
  python3: { compile: '', run: 'python "{src}"', runUnix: 'python3 "{src}"', ext: '.py' },
  java: { compile: 'javac "{src}" -d "{workdir}"', run: 'java -cp "{workdir}" Main', ext: '.java', compiled: true },
  javascript: { compile: '', run: 'node "{src}"', ext: '.js' }
};

function loadLanguageConfig() {
  const rows = db.prepare('SELECT name, compile_cmd, run_cmd, extension FROM languages WHERE is_enabled = 1').all();
  const map = {};
  for (const row of rows) {
    const base = LANG_MAP[row.name] || {};
    map[row.name] = {
      compile: row.compile_cmd || base.compile || '',
      run: row.run_cmd || base.run || '',
      ext: row.extension || base.ext || '.txt',
      runUnix: base.runUnix,
      compiled: base.compiled || false
    };
  }
  return { ...LANG_MAP, ...map };
}

function prepareWorkDir(language, sourceCode) {
  const id = uuidv4();
  const workDir = path.join(config.sandbox.tempDir, id);
  fs.mkdirSync(workDir, { recursive: true });

  const langConfig = loadLanguageConfig();
  const lang = langConfig[language];
  if (!lang) {
    throw new Error(`Unsupported language: ${language}`);
  }

  const srcFile = path.join(workDir, `Main${lang.ext}`);
  fs.writeFileSync(srcFile, sourceCode, 'utf8');

  const isWindows = process.platform === 'win32';
  const exeFile = path.join(workDir, 'Main');

  return { workDir, srcFile, exeFile, lang, isWindows };
}

// 多文件提交：将所有文件写入工作目录，返回主文件路径用于编译/运行
function prepareWorkDirMulti(language, files) {
  const id = uuidv4();
  const workDir = path.join(config.sandbox.tempDir, id);
  fs.mkdirSync(workDir, { recursive: true });

  const langConfig = loadLanguageConfig();
  const lang = langConfig[language];
  if (!lang) {
    throw new Error(`Unsupported language: ${language}`);
  }

  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('No files provided for multi-file submission');
  }
  // 限制单次提交文件数与总大小，防止磁盘耗尽
  const MAX_FILES = config.sandbox.maxFilesPerSubmission || 64;
  const MAX_TOTAL_BYTES = config.sandbox.maxSubmissionBytes || 1024 * 1024; // 默认 1MB
  if (files.length > MAX_FILES) {
    throw new Error(`Too many files (max ${MAX_FILES})`);
  }
  let totalBytes = 0;
  for (const f of files) {
    totalBytes += Buffer.byteLength(String(f.content || ''), 'utf8');
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new Error(`Total source size exceeds ${MAX_TOTAL_BYTES} bytes`);
    }
  }

  // 写入所有文件
  const sanitizeFile = (name) => {
    // Windows 保留设备名 (CON/NUL/PRN/AUX/COM1-9/LPT1-9/CONIN$/CONOUT$) 及其带扩展名形式不允许
    const base = String(name).replace(/[<>:"/\\|?*]/g, '_').replace(/^\.+/, '');
    const stem = base.replace(/\.[^.]+$/, '').replace(/\$$/, '');
    const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9]|conin|conout)$/i;
    return RESERVED.test(stem) ? '_' + base : base;
  };
  const writtenNames = new Map(); // 原始名 → 净化后名
  for (const f of files) {
    const safeName = sanitizeFile(path.basename(f.filename)) || '_';
    writtenNames.set(path.basename(f.filename), safeName);
    const filePath = path.join(workDir, safeName);
    fs.writeFileSync(filePath, f.content, 'utf8');
  }

  // 确定主文件（用于运行入口）
  const defaultMain = defaultMainFilename(language);
  let mainFile = files.find(f => path.basename(f.filename).toLowerCase() === defaultMain.toLowerCase());
  if (!mainFile) mainFile = files[0];
  // D-L11: 用净化后的文件名定位主文件，确保与实际落盘路径一致，避免编译/运行定位失败
  const srcFile = path.join(workDir, writtenNames.get(path.basename(mainFile.filename)) || sanitizeFile(path.basename(mainFile.filename)));

  const isWindows = process.platform === 'win32';
  const exeFile = path.join(workDir, 'Main');

  return { workDir, srcFile, exeFile, lang, isWindows, isMultiFile: files.length > 1 };
}

function defaultMainFilename(language) {
  const map = { c: 'main.c', cpp: 'main.cpp', python3: 'main.py', java: 'Main.java', javascript: 'main.js' };
  return map[language] || 'main.txt';
}

function compile(workDir, srcFile, exeFile, lang, isWindows, isMultiFile, extraFlags) {
  if (!lang.compile) return { success: true, output: '' };

  try {
    return _doCompile(workDir, srcFile, exeFile, lang, isWindows, isMultiFile, extraFlags);
  } finally {
    // no sandbox cleanup needed
  }
}

function _doCompile(workDir, srcFile, exeFile, lang, isWindows, isMultiFile, extraFlags) {
  const actualExe = isWindows ? exeFile + '.exe' : exeFile;
  // 题目级编译选项（白名单枚举，由 utils/compileOptions 翻译成 argv）追加在末尾：
  // gcc/g++ 对 -O / -std 取最后一次出现的值，因此可覆盖语言默认命令里的同名参数。
  const flags = Array.isArray(extraFlags) ? extraFlags.filter(Boolean) : [];

  // 多文件 C++: 参数数组直传 spawnSync，不经 shell/token 化，杜绝参数注入。
  if (isMultiFile && lang.ext === '.cpp') {
    const extraSources = collectExtraSources(workDir, srcFile);
    const gppArgs = ['-O2', '-Wall', '-std=c++17', ...flags, '-o', actualExe, ...extraSources, srcFile];
    try {
      const result = spawnSync('g++', gppArgs, {
        cwd: workDir, timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true
      });
      if (result.status === 0) return { success: true, output: String(result.stdout || '') };
      return { success: false, output: String(result.stderr || result.stdout || errMsg(result)) };
    } catch (err) {
      return { success: false, output: String(err.message || 'Compilation failed') };
    }
  }

  let cmd = lang.compile;
  cmd = cmd
    .replace('{src}', srcFile)
    .replace('{exe}', actualExe)
    .replace('{workdir}', workDir);

  const parts = cmd.match(/(?:[^\s"]+|"[^"]*")+/g) || [cmd];
  const compiler = parts[0].replace(/^"|"$/g, '');
  const argTokens = parts.slice(1).map(a => a.replace(/^"|"$/g, '')).concat(flags);

  try {
    const result = spawnSync(compiler, argTokens, {
      cwd: workDir, timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true
    });
    if (result.status === 0) {
      return { success: true, output: String(result.stdout || '') };
    }
    return { success: false, output: String(result.stderr || result.stdout || errMsg(result)) };
  } catch (err) {
    return { success: false, output: String(err.stderr || err.stdout || err.message || 'Compilation failed') };
  }
  function errMsg(result) { return 'Compilation failed (exit ' + (result.status ?? '?') + ')'; }
}

// 收集工作目录下的额外 .cpp 源文件。文件名必须为安全字符（无空白/引号/前导 -），
// 否则跳过，防止把上传文件名当作 gcc 编译选项注入。
function collectExtraSources(workDir, srcFile) {
  const candidates = [workDir, path.join(workDir, 'main')];
  const seen = new Set();
  const extraSources = [];
  for (const dir of candidates) {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.cpp')) continue;
      const full = path.join(dir, f);
      if (seen.has(full)) continue;
      seen.add(full);
      // 主文件已作为 srcFile 单独传入，避免重复编译同一文件
      if (path.resolve(full) === path.resolve(srcFile)) continue;
      if (f.startsWith('-') || !/^[A-Za-z0-9_.-]+$/.test(f)) continue;
      extraSources.push(full);
    }
  }
  return extraSources;
}

function killProc(proc, isWindows) {
  try {
    if (isWindows && proc.pid) {
      // D-M12: taskkill 由 spawnSync 改为异步 spawn（fire-and-forget），
      // 消除超时杀进程时对事件循环的同步阻塞；进程树清理由 taskkill /T 完成。
      const killer = spawn('taskkill', ['/F', '/PID', String(proc.pid), '/T'], { windowsHide: true, stdio: 'ignore' });
      killer.unref();
    } else {
      proc.kill('SIGKILL');
    }
  } catch {
    // 进程可能已退出，kill 失败可忽略
  }
}

// ── 安全沙箱模式 (主路径): 使用 dxx-judge-kernel ───────────
// 注意: dxx-judge-kernel 自带的 run()/runAsync() 底层使用 spawnSync，会阻塞 Node.js 事件循环。
// 这里通过 judgeKernel.binaryPath() 异步 spawn 其预编译内核，并使用完全一致的 stdin/stdout JSON 协议，
// 既直接复用 dxx-judge-kernel 的沙箱与跨平台能力，又保证 Express 服务与并发判题不卡顿。
const MAX_KERNEL_JSON_BYTES = 64 * 1024 * 1024; // 16MB stdout + 16MB stderr base64 编码后约 43MB

function resolveRunCommand(workDir, srcFile, exeFile, lang, isWindows) {
  const actualExe = isWindows ? exeFile + '.exe' : exeFile;
  const runCmd = (!isWindows && lang.runUnix) ? lang.runUnix : lang.run;
  const cmd = runCmd
    .replace('{src}', srcFile)
    .replace('{exe}', actualExe)
    .replace('{workdir}', workDir);
  const parts = cmd.match(/(?:[^\s"]+|"[^"]*")+/g) || [cmd];
  const execFile = parts[0].replace(/^"|"$/g, '');
  const execArgs = parts.slice(1).map(a => a.replace(/^"|"$/g, ''));
  return { execFile, execArgs };
}

function runCodeWithKernel(workDir, srcFile, exeFile, lang, stdin, timeLimitMs, memoryLimitMb, isWindows, extra) {
  return new Promise((resolve, reject) => {
    const kernelBin = getKernelBinaryPath();
    if (!kernelBin) {
      return reject(new Error('dxx-judge-kernel 预编译二进制缺失或不支持当前平台'));
    }

    const resolvedCmd = resolveRunCommand(workDir, srcFile, exeFile, lang, isWindows);
    let execFile = (extra && extra.exePath) ? extra.exePath : resolvedCmd.execFile;
    const execArgs = (extra && Array.isArray(extra.args)) ? [...extra.args] : [...resolvedCmd.execArgs];
    const maxProcs = config.sandbox.maxProcesses || 64;
    const outputLimitBytes = config.sandbox.maxOutputSize || (16 * 1024 * 1024);
    const requestedMemMb = Math.max(1, Number(memoryLimitMb) || 256);

    // Linux 下 dxx-judge-kernel 按 memoryLimitMB 设置 RLIMIT_AS=2×mem 与 RLIMIT_STACK=1×mem；
    // V8 (Node.js) 与 JVM 需保留多 GB 虚拟地址空间且 glibc 线程栈默认继承 RLIMIT_STACK，
    // 会触发虚拟内存耗尽/线程初始化死锁直至 TLE。对非 Windows 的 .js/.java 改用运行时堆上限
    // (--max-old-space-size / -Xmx) 配合进程回收后的物理峰值 memoryKB 复核实施 MLE 判定。
    const isManagedRuntimeOnUnix = !isWindows && lang && (lang.ext === '.js' || lang.ext === '.java');
    let kernelMemMb = requestedMemMb;
    if (isManagedRuntimeOnUnix) {
      kernelMemMb = 0;
      if (lang.ext === '.js') {
        if (execFile === 'node') execFile = process.execPath;
        if (!execArgs.some(a => a.startsWith('--max-old-space-size'))) {
          execArgs.unshift(`--max-old-space-size=${requestedMemMb}`);
        }
      } else if (lang.ext === '.java') {
        if (!execArgs.some(a => a.startsWith('-Xmx'))) {
          execArgs.unshift(`-Xmx${requestedMemMb}m`);
        }
      }
    }

    const req = {
      exe: execFile,
      args: execArgs,
      cwd: workDir,
      stdin: stdin || '',
      timeLimitMs: Math.max(1, Number(timeLimitMs) || 2000),
      memoryLimitMB: kernelMemMb,
      maxProcesses: maxProcs,
      outputLimitBytes,
      trusted: false
    };
    // CliJudge 题型扩展：交互器 / 自交互 / checker / 可信运行（grader）
    if (extra) {
      if (extra.interactor) req.interactor = extra.interactor;
      if (extra.selfInteraction) req.selfInteraction = extra.selfInteraction;
      if (extra.checker) req.checker = extra.checker;
      if (extra.env) req.env = extra.env;
      if (extra.maxProcesses) req.maxProcesses = extra.maxProcesses;
      if (extra.outputLimitBytes) req.outputLimitBytes = extra.outputLimitBytes;
      if (extra.trusted) req.trusted = true;
    }

    const startTime = Date.now();
    // Windows 下 Node.js 24 在 Low IL 令牌下初始化系统 DLL 会报 0xC0000142 (STATUS_DLL_INIT_FAILED)。
    // 仅对 Windows 的 .js 运行传递 dxx-judge-kernel 内置开关 CLIJUDGE_NO_LOWIL=1（仍完整保留
    // Job Object / LUA_TOKEN / WRITE_RESTRICTED / 最小环境变量隔离）；如需强制开启可设 NoldOJ_FORCE_LOWIL=1。
    const kernelEnv = { ...process.env };
    if (isWindows && lang && lang.ext === '.js' && process.env.NoldOJ_FORCE_LOWIL !== '1') {
      kernelEnv.CLIJUDGE_NO_LOWIL = '1';
    }
    // Android (Termux) 非 root 环境内核/SELinux 通常禁止非特权 user namespace，
    // 默认开启降级（仍完整保留 seccomp、RLIMIT 资源限制与进程组击杀），除非显式设为 0。
    if (!isWindows && isAndroidEnv() && process.env.CLIJUDGE_SANDBOX_ALLOW_DEGRADED !== '0') {
      kernelEnv.CLIJUDGE_SANDBOX_ALLOW_DEGRADED = '1';
    }

    const proc = spawn(kernelBin, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: kernelEnv
    });

    const outChunks = [];
    let outLen = 0;
    let errText = '';
    let settled = false;
    let safetyKilled = false;

    const doneResolve = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(safetyTimer);
      resolve(val);
    };
    const doneReject = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(safetyTimer);
      reject(err);
    };

    // 内核兜底超时：防止异常挂起
    const safetyTimer = setTimeout(() => {
      safetyKilled = true;
      killProc(proc, isWindows);
    }, req.timeLimitMs + 10000);

    proc.stdout.on('data', (chunk) => {
      outLen += chunk.length;
      if (outLen > MAX_KERNEL_JSON_BYTES) {
        killProc(proc, isWindows);
        return doneReject(new Error('dxx-judge-kernel response exceeded capture limit'));
      }
      outChunks.push(chunk);
    });

    proc.stderr.on('data', (chunk) => {
      if (errText.length < 4096) errText += chunk.toString('utf8');
    });

    proc.stdin.on('error', () => {});
    proc.stdin.end(JSON.stringify(req));

    proc.on('error', (err) => {
      doneReject(new Error('dxx-judge-kernel spawn error: ' + (err.message || err)));
    });

    proc.on('close', () => {
      if (settled) return;
      if (safetyKilled) {
        return doneResolve({
          stdout: '',
          stderr: errText || 'Sandbox kernel timeout',
          exitCode: -1,
          timeUsed: Math.max(req.timeLimitMs, Date.now() - startTime),
          memoryUsed: 0,
          signal: 'SIGKILL'
        });
      }

      const raw = Buffer.concat(outChunks).toString('utf8').trim();
      let res;
      try {
        res = JSON.parse(raw);
      } catch {
        return doneReject(new Error('dxx-judge-kernel invalid JSON response: ' + (raw || errText).slice(0, 200)));
      }

      if (!res || !res.ok) {
        const msg = (res && res.error) || `dxx-judge-kernel sandbox failed (signal ${(res && res.signal) || 'null'})`;
        const err = new Error(msg);
        err.signal = res && res.signal;
        return doneReject(err);
      }

      const rawSignal = (!res.signal || res.signal === 'null') ? null : res.signal;
      if (rawSignal === 'SANDBOX_ERROR') {
        const err = new Error('dxx-judge-kernel sandbox isolation failed (SANDBOX_ERROR)');
        err.signal = 'SANDBOX_ERROR';
        return doneReject(err);
      }

      const stdout = Buffer.from(res.stdout || '', 'base64').toString('utf8');
      const stderr = Buffer.from(res.stderr || '', 'base64').toString('utf8');
      const memoryUsed = typeof res.memoryKB === 'number' ? res.memoryKB : 0;
      const oomByPeak = isManagedRuntimeOnUnix && !rawSignal && memoryUsed > requestedMemMb * 1024;
      const outputExceeded = rawSignal === 'OUTPUT_LIMIT' || !!res.stdoutTruncated || !!res.stderrTruncated;
      const signal = outputExceeded ? 'OUTPUT_LIMIT' : (oomByPeak ? 'MEMORY_LIMIT' : rawSignal);

      const decodeSide = (side) => side ? ({
        exitCode: typeof side.exitCode === 'number' ? side.exitCode : -1,
        signal: (!side.signal || side.signal === 'null') ? null : side.signal,
        timeMs: typeof side.timeMs === 'number' ? side.timeMs : 0,
        memoryKB: typeof side.memoryKB === 'number' ? side.memoryKB : 0,
        stdout: Buffer.from(side.stdout || '', 'base64').toString('utf8'),
        stderr: Buffer.from(side.stderr || '', 'base64').toString('utf8')
      }) : null;

      doneResolve({
        stdout,
        stderr,
        exitCode: typeof res.exitCode === 'number' ? res.exitCode : -1,
        timeUsed: typeof res.timeMs === 'number' ? res.timeMs : (Date.now() - startTime),
        memoryUsed,
        signal,
        peer: decodeSide(res.peer),
        middle: decodeSide(res.middle),
        checker: decodeSide(res.checker),
        pairMode: res.pairMode || null
      });
    });
  });
}

// ── 兼容沙箱模式: 本地编译的 sandbox_runner.exe ──────────────
// 流程: Node.js ↔ sandbox_runner.exe (Job Object + 受限令牌 + 低完整性级别) ↔ 子进程
// sandbox_runner.exe 负责: CREATE_SUSPENDED + Job 绑定 + 内存/时间监控 + 进程树清理 + Low IL
// fileIoMode: 文件IO题目模式，传递 --file-io 强制 workDir 降为 Low IL
function runCodeSandboxed(workDir, srcFile, exeFile, lang, stdin, timeLimitMs, memoryLimitMb, isWindows, fileIoMode) {
  return new Promise((resolve) => {
    const actualExe = isWindows ? exeFile + '.exe' : exeFile;
    const runCmd = (!isWindows && lang.runUnix) ? lang.runUnix : lang.run;
    const cmd = runCmd
      .replace('{src}', srcFile)
      .replace('{exe}', actualExe)
      .replace('{workdir}', workDir);

    const parts = cmd.match(/(?:[^\s"]+|"[^"]*")+/g) || [cmd];
    const execFile = parts[0].replace(/^"|"$/g, '');
    const execArgs = parts.slice(1).map(a => a.replace(/^"|"$/g, ''));

    // 判题元数据必须放在 workDir **之外**：
    // 用户程序的 cwd 就是 workDir，若 _meta.json 落在里面，恶意提交可以先写入伪造的
    // {"exit_code":0,"time_used":1,"signal":"null"} 再置为只读属性（workDir 默认被降为
    // Low IL，子进程可在其中创建文件），使 runner 的 fopen("w") 静默失败，
    // 从而把 TLE/MLE/RE 伪装成 AC。workDir 的父目录仍是 Medium IL，低完整性子进程写不进去。
    const metaFile = path.join(config.sandbox.tempDir, path.basename(workDir) + '.meta.json');
    try { fs.rmSync(metaFile, { force: true }); } catch { /* 预清理尽力而为，runner 会以 "w" 覆盖重写 */ }
    const maxProcs = config.sandbox.maxProcesses || 64;

    // sandbox_runner.exe [--file-io] <time_ms> <mem_mb> <max_proc> <meta_file> <exe> [args...]
    const runnerArgs = [];
    if (fileIoMode) runnerArgs.push('--file-io');
    runnerArgs.push(
      String(timeLimitMs),
      String(memoryLimitMb),
      String(maxProcs),
      metaFile,
      execFile,
      ...execArgs
    );

    const startTime = Date.now();
    let stdout = '';
    let stderr = '';
    let killed = false;
    // 输出超限与超时是两回事: 必须区分, 否则被 kill 的大输出程序会被误判成 TLE
    let outputExceeded = false;

    const proc = spawn(SANDBOX_RUNNER_PATH, runnerArgs, {
      cwd: workDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      // 供 sandbox_runner 判定语言特性（如 CPython 不兼容 WRITE_RESTRICTED）
      env: { ...process.env, NoldOJ_SANDBOX_EXT: lang.ext || '' }
    });

    // 超时保险: 即使 sandbox_runner.exe 自身卡住也要杀掉
    const safetyTimer = setTimeout(() => {
      killed = true;
      killProc(proc, isWindows);
    }, timeLimitMs + 5000);

    proc.stdout.on('data', (data) => {
      stdout += data.toString();
      if (stdout.length > config.sandbox.maxOutputSize) {
        killed = true;
        outputExceeded = true;
        killProc(proc, isWindows);
      }
    });

    proc.stderr.on('data', (data) => {
      stderr += data.toString();
      if (stderr.length > config.sandbox.maxOutputSize) {
        killed = true;
        outputExceeded = true;
        killProc(proc, isWindows);
      }
    });

    // 子进程提前退出/启动失败时, stdin 写入会以 EPIPE 在该 stream 上 emit 'error';
    // 没有监听器会冒泡成 uncaughtException → server.js 直接 process.exit(1) 整站重启
    proc.stdin.on('error', () => {});
    if (stdin) {
      proc.stdin.write(stdin);
    }
    proc.stdin.end();

    proc.on('close', (code) => {
      clearTimeout(safetyTimer);
      const timeUsed = Date.now() - startTime;

      // 读取元数据文件
      let meta = null;
      try {
        const metaRaw = fs.readFileSync(metaFile, 'utf8');
        meta = JSON.parse(metaRaw);
      } catch {
        // 无元数据时回退 exit_code/timeUsed 兜底（下方 resolve 按 meta 是否为 null 分支）
      }
      try { fs.rmSync(metaFile, { force: true }); } catch { /* 元数据已读取，删除失败可忽略 */ }

      resolve({
        stdout,
        stderr,
        exitCode: meta ? meta.exit_code : (code !== null ? code : -1),
        timeUsed: meta ? meta.time_used : timeUsed,
        memoryUsed: meta ? meta.memory_used : 0,
        signal: outputExceeded
          ? 'OUTPUT_LIMIT'
          : (meta ? (meta.signal === 'null' ? null : meta.signal) : (killed ? 'SIGKILL' : null))
      });
    });

    proc.on('error', (err) => {
      clearTimeout(safetyTimer);
      resolve({
        stdout,
        stderr: stderr + '\n' + (err.message || 'Process error'),
        exitCode: -1,
        timeUsed: Date.now() - startTime,
        memoryUsed: 0,
        signal: null
      });
    });
  });
}

// ── 传统模式: 直接 spawn (回退) ─────────────────────────────
function runCodeLegacy(workDir, srcFile, exeFile, lang, stdin, timeLimitMs, memoryLimitMb, isWindows) {
  return new Promise((resolve) => {
    const actualExe = isWindows ? exeFile + '.exe' : exeFile;
    const runCmd = (!isWindows && lang.runUnix) ? lang.runUnix : lang.run;
    const cmd = runCmd
      .replace('{src}', srcFile)
      .replace('{exe}', actualExe)
      .replace('{workdir}', workDir);

    const parts = cmd.match(/(?:[^\s"]+|"[^"]*")+/g) || [cmd];
    const execFile = parts[0].replace(/^"|"$/g, '');
    const execArgs = parts.slice(1).map(a => a.replace(/^"|"$/g, ''));

    const startTime = Date.now();
    let killed = false;
    let outputExceeded = false;
    let peakMemoryKB = 0;
    let memoryLimitKB = memoryLimitMb * 1024;

    const proc = spawn(execFile, execArgs, {
      cwd: workDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (data) => {
      stdout += data.toString();
      if (stdout.length > config.sandbox.maxOutputSize) {
        killed = true;
        outputExceeded = true;
        killProc(proc, isWindows);
      }
    });

    proc.stderr.on('data', (data) => {
      stderr += data.toString();
      if (stderr.length > config.sandbox.maxOutputSize) {
        killed = true;
        outputExceeded = true;
        killProc(proc, isWindows);
      }
    });

    // EPIPE 未监听会冒泡成 uncaughtException → 整站 process.exit(1)
    proc.stdin.on('error', () => {});
    if (stdin) {
      proc.stdin.write(stdin);
    }
    proc.stdin.end();

    const timer = setTimeout(() => {
      killed = true;
      killProc(proc, isWindows);
    }, timeLimitMs);

    // 传统模式无 sandbox_runner.exe 做内存监控: Windows 上用 tasklist 轮询内存，
    // 一旦超过 memoryLimitMb 即终止进程，保证内存限制生效
    let memPollTimer = null;
    if (isWindows && memoryLimitKB > 0) {
      memPollTimer = setInterval(() => {
        try {
          if (!Number.isInteger(proc.pid) || proc.pid <= 0) return;
          // 参数数组形式，不经 shell 拼接，杜绝命令注入
          const memRes = spawnSync('tasklist', ['/FI', `PID eq ${proc.pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 3000 });
          const out = (memRes.stdout || '').trim().split('\n')[0] || '';
          const match = out.match(/,"([\d,.]+)\s*K"/);
          if (match) {
            const kb = Math.round(parseFloat(match[1].replace(/,/g, '')));
            if (kb > peakMemoryKB) peakMemoryKB = kb;
            if (peakMemoryKB > memoryLimitKB) {
              killed = true;
              killProc(proc, isWindows);
            }
          }
        } catch {
          // 单次内存采样失败不影响下一轮轮询
        }
      }, 150);
    }

    proc.on('close', (code) => {
      clearTimeout(timer);
      if (memPollTimer) clearInterval(memPollTimer);
      const timeUsed = Date.now() - startTime;
      const oom = memoryLimitKB > 0 && peakMemoryKB > memoryLimitKB;
      resolve({
        stdout,
        stderr,
        exitCode: code !== null ? code : -1,
        timeUsed,
        memoryUsed: peakMemoryKB,
        signal: outputExceeded ? 'OUTPUT_LIMIT' : (killed ? (oom ? 'MEMORY_LIMIT' : 'SIGKILL') : null)
      });
    });

    proc.on('error', (err) => {
      clearTimeout(timer);
      if (memPollTimer) clearInterval(memPollTimer);
      resolve({
        stdout,
        stderr: stderr + '\n' + (err.message || 'Process error'),
        exitCode: -1,
        timeUsed: Date.now() - startTime,
        memoryUsed: peakMemoryKB,
        signal: null
      });
    });
  });
}

// ── 统一入口: 优先使用 dxx-judge-kernel 安全沙箱 ────────────
// 优先级: dxx-judge-kernel (跨平台预编译内核) → 本地 sandbox_runner.exe (Windows 兼容)
// 默认 fail-closed: 两者均不可用时拒绝判题，不静默回退裸跑。
// 本地开发确需裸跑时显式设 NoldOJ_ALLOW_NO_SANDBOX=1（不安全）。
const allowNoSandbox = process.env.NoldOJ_ALLOW_NO_SANDBOX === '1';
function runCode(workDir, srcFile, exeFile, lang, stdin, timeLimitMs, memoryLimitMb, isWindows, problemType, extra) {
  if (getKernelBinaryPath()) {
    return runCodeWithKernel(workDir, srcFile, exeFile, lang, stdin, timeLimitMs, memoryLimitMb, isWindows, extra);
  }
  if (hasSandboxRunner && isWindows) {
    return runCodeSandboxed(workDir, srcFile, exeFile, lang, stdin, timeLimitMs, memoryLimitMb, isWindows, problemType === 'file_io');
  }
  if (!allowNoSandbox) {
    return Promise.reject(new Error('安全沙箱内核不可用（默认 fail-closed），已拒绝执行。请确认已安装 dxx-judge-kernel（npm install）并处于受支持平台，或显式设置 NoldOJ_ALLOW_NO_SANDBOX=1 以无沙箱运行（不安全，仅限本地开发）。'));
  }
  return runCodeLegacy(workDir, srcFile, exeFile, lang, stdin, timeLimitMs, memoryLimitMb, isWindows);
}

function cleanupWorkDir(workDir) {
  // 顺带清理可能残留的判题元数据（位于 workDir 同级，正常在 close 时已删）
  try {
    fs.rmSync(path.join(config.sandbox.tempDir, path.basename(workDir) + '.meta.json'), { force: true });
  } catch {
    // 判题元数据残留清理尽力而为，正常路径在 close 时已删
  }
  try {
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 3 });
  } catch (e) {
    logWarn('SANDBOX', `清理工作目录失败 ${workDir}: ${e && e.message}`);
  }
}

// D-M13: 服务重启后回收上次崩溃遗留的孤儿进程与临时目录
// （上次运行崩溃/强杀时，spawn 的子进程可能残留继续占用 CPU/内存）。
// 仅回收命令行引用沙箱临时目录的进程，绝不误杀无关进程。
// D-L14/8.4.1: PowerShell 查询改为参数化——tempDir 经 stdin/环境变量传入，
// 避免直接把路径拼进脚本字符串，杜绝含单引号/通配符的路径破坏查询或误匹配。
function cleanupOrphanProcesses() {
  const tempDir = config.sandbox.tempDir;
  try {
    if (!fs.existsSync(tempDir)) return;
    const orphans = [];
    if (process.platform === 'win32') {
      // tempDir 通过环境变量注入，脚本内不拼接用户路径；匹配转义后的字面路径
      const escaped = tempDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const q =
        'Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.ProcessId -ne $env:NoldOJ_PARENT_PID -and $_.CommandLine -match $env:NoldOJ_TMP_ESC } | Select-Object -ExpandProperty ProcessId';
      const res = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', q], {
        encoding: 'utf8', windowsHide: true, timeout: 15000,
        env: { ...process.env, NoldOJ_PARENT_PID: String(process.pid), NoldOJ_TMP_ESC: escaped }
      });
      if (res.status === 0 && res.stdout) {
        for (const line of res.stdout.split(/\r?\n/)) {
          const pid = parseInt(line.trim(), 10);
          if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) orphans.push(pid);
        }
      }
      for (const pid of orphans) {
        spawn('taskkill', ['/F', '/PID', String(pid), '/T'], { windowsHide: true, stdio: 'ignore' }).unref();
      }
    } else {
      // 非 Windows: 由 Job Object/KILL_ON_JOB_CLOSE 兜底，这里仅清理临时目录
      spawnSync('pkill', ['-f', tempDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')], { stdio: 'ignore', timeout: 5000 });
    }
    // 清理遗留临时工作目录
    for (const entry of fs.readdirSync(tempDir)) {
      const full = path.join(tempDir, entry);
      try { fs.rmSync(full, { recursive: true, force: true, maxRetries: 3 }); } catch { /* 临时目录清理尽力而为 */ }
    }
    if (orphans.length > 0) {
      logInfo('ORPHAN', `Killed ${orphans.length} orphaned sandbox process(es) from previous run`);
    }
  } catch {
    // 清理失败不影响启动，仅记录
  }
}

// ── CliJudge 附属组件编译 ───────────────────────────────────
// 交互器 / 生成器 / grader / communication 合并编译都要求 C++ 工具链，
// 与 C++ 判题共用同一台编译环境；失败信息原样返回给调用方。
function compileCppSources(sources, workDir, exeName, withPthread) {
  const isWindows = process.platform === 'win32';
  const actualExe = path.join(workDir, exeName + (isWindows ? '.exe' : ''));
  const args = ['-O2', '-Wall', '-std=c++17'];
  if (withPthread) args.push('-pthread');
  args.push('-o', actualExe, ...sources);
  try {
    const r = spawnSync('g++', args, { cwd: workDir, timeout: 60000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
    if (r.status === 0) return { success: true, output: String(r.stdout || ''), exePath: actualExe };
    return { success: false, output: String(r.stderr || r.stdout || 'Compilation failed'), exePath: actualExe };
  } catch (err) {
    return { success: false, output: String(err.message || 'Compilation failed'), exePath: actualExe };
  }
}

module.exports = {
  prepareWorkDir,
  prepareWorkDirMulti,
  compile,
  compileCppSources,
  runCode,
  cleanupWorkDir,
  loadLanguageConfig,
  cleanupOrphanProcesses,
  getSandboxStatus,
  isSandboxAvailable,
  isAndroidEnv
};