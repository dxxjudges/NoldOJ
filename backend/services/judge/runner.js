const fs = require('fs');
const path = require('path');
const db = require('../../database/db');
const sandbox = require('../../sandbox/executor');
const config = require('../../config/config');
const { compareOutputEx } = require('./compare');
const { evaluateSimple, evaluateWithGroups, topoSortGroups } = require('./scoring');
const compileOptions = require('../../utils/compileOptions');

// 魔法数字常量: 评分规则 / 日志截断 / 资源限制
const MAX_OUTPUT_LOG_CHARS = 4096;
const MAX_TESTDATA_BYTES = 16 * 1024 * 1024; // 16MB 单测试数据文件上限
// D-M11: 测试点资源硬上限兜底（教师可配置任意值 → 服务端强制封顶，防判题线程被独占）
const MAX_TL_MS = 10000;     // 单测试点 ≤10s
// problem.memory_limit / test_cases.memory_limit 全链路存的是 **MB**
// （executor: memoryLimitMb*1024→KB；sandbox_runner: *1024*1024→bytes；前端默认 256、显示 "MB"）。
// 原先这里写成 1024*1024 并命名为 _KB，等于把封顶放到 1TB —— 形同虚设，
// 而且会成为"MLE 漏判"的根因之一：内存限制被放到天量后 Job Object 永不触发 OOM。
const MAX_ML_MB = 1024; // 单测试点 ≤1024MB
// 生成器 / 交互器 / grader 的固定资源上限（与 CliJudge 默认一致）
const AUX_TIME_LIMIT_MS = 10000;
const AUX_MEMORY_LIMIT_MB = 1024;

// D-M11: 服务端硬上限钳制（TLE≤10s、MLE≤1024MB）
function clampLimits(tl, ml) {
  const t = Number(tl) > 0 ? Number(tl) : null;
  const m = Number(ml) > 0 ? Number(ml) : null;
  return {
    tl: t === null ? null : Math.min(t, MAX_TL_MS),
    ml: m === null ? null : Math.min(m, MAX_ML_MB)
  };
}

// D-I5: 编译/判题错误信息可能含服务器内部路径，落库前用占位符替换，避免泄露目录结构
function stripInternalPaths(text, workDir) {
  if (!text) return text;
  let out = String(text);
  if (workDir) out = out.split(workDir).join('{sandbox}');
  return out;
}

const PROBLEMS_ROOT = config.problemsDir;

// 解析题目目录内的附属文件（交互器 / 生成器可执行文件），拒绝越出 problems 目录的路径。
function resolveProblemAsset(filePath, problemDir) {
  if (!filePath) return null;
  const problemsRoot = path.resolve(PROBLEMS_ROOT);
  const resolved = path.isAbsolute(filePath) ? path.normalize(filePath) : path.resolve(problemDir, filePath);
  if (resolved !== problemsRoot && !resolved.startsWith(problemsRoot + path.sep)) {
    throw new Error('Invalid problem asset path (outside problems directory)');
  }
  return fs.existsSync(resolved) ? resolved : null;
}

// 读取测试数据文件，限制单文件大小防止超大用例整读入内存导致 OOM。
// 路径包含校验：测试数据只允许位于 backend/../problems/ 目录内（判题进程以 backend 为 CWD）。
// 允许绝对路径（上传/zip 路由落库形式，path.join(problemDir,…)），但解析后必须仍在 problemsRoot 内；
// 相对路径（导入路由落库的 safeFileName 纯文件名）以 problemDir（problems/<id>/）为基准解析，
// 与导出侧 resolveFilePath 的基准一致（9.4），保证"仅有 input_file 且指向问题子目录相对路径"的用例可读。
// 拒绝越出 problemsRoot 的 .. 穿越，杜绝教师导入 output_file:"../../config/jwt.txt" 等任意文件读取（D-H2）。
function readTestdata(filePath, problemDir) {
  if (!filePath) return '';
  const problemsRoot = path.resolve(PROBLEMS_ROOT);
  const base = problemDir ? path.resolve(problemDir) : problemsRoot;
  const resolved = path.isAbsolute(filePath)
    ? path.normalize(filePath)
    : path.resolve(base, filePath);
  if (resolved !== problemsRoot && !resolved.startsWith(problemsRoot + path.sep)) {
    throw new Error('Invalid test data path (outside problems directory)');
  }
  try {
    const stat = fs.statSync(resolved);
    if (stat.size > MAX_TESTDATA_BYTES) {
      throw new Error('Test data file exceeds 16MB limit');
    }
    return fs.readFileSync(resolved, 'utf8');
  } catch (err) {
    throw new Error('Failed to read test data: ' + err.message, { cause: err });
  }
}

// 题型归一化：interactive / submit_answer 为旧别名，统一按 CliJudge 语义执行
function normalizeType(raw) {
  if (raw === 'interactive') return 'interaction';
  if (raw === 'submit_answer') return 'answers_only';
  return raw || 'traditional';
}

// 以 CliJudge 附属可执行文件方式运行（生成器 / 交互器 / grader）
function runAuxExe(exePath, cwd, args, tl, ml, opts) {
  const lang = { run: '"{exe}"', runUnix: '{exe}', ext: '.aux' };
  return sandbox.runCode(cwd, '', 'aux', lang, (opts && opts.stdin) || '', tl, ml, process.platform === 'win32', 'traditional', {
    exePath,
    args: args || [],
    trusted: !!(opts && opts.trusted),
    env: (opts && opts.env) || undefined,
    maxProcesses: (opts && opts.maxProcesses) || undefined
  });
}

// 解析 testlib 风格的交互器输出：verdict ... / score ...
function parseTestlibVerdict(stderr) {
  const text = String(stderr || '');
  const verdict = text.match(/^\s*verdict\s+([A-Za-z_ ]+)/im);
  const score = text.match(/^\s*score\s+([\d.]+)/im);
  if (!verdict && !score) return null;
  const raw = verdict ? verdict[1].trim().toLowerCase() : '';
  let status = 'accepted';
  if (/wrong|wa\b/.test(raw)) status = 'wrong_answer';
  else if (/presentation|pe\b/.test(raw)) status = 'wrong_answer';
  else if (/fail|error|crash/.test(raw)) status = 'system_error';
  return { status, score: score ? Number(score[1]) : null };
}

async function evaluateTestCases(submission, problemId, testCases, timeLimitMs) {
  const problem = db.prepare('SELECT * FROM problems WHERE id = ?').get(problemId);
  if (!problem) return;

  const pType = normalizeType(problem.problem_type);
  // 文件 IO：file_io 题型或 io_mode=file 时程序按 input_file/output_file 读写工作目录文件。
  const isFileIo = problem.problem_type === 'file_io' || problem.io_mode === 'file';
  const ioInputName = isFileIo ? (problem.input_file || 'in.txt') : '';
  const ioOutputName = isFileIo ? (problem.output_file || 'out.txt') : '';

  // 9.4: 相对路径 testdata 以本题目目录为基准（与导出侧 resolveFilePath 一致）
  const problemDir = path.join(PROBLEMS_ROOT, String(problemId));

  const updateDetail = db.prepare(`UPDATE submission_details SET status=?, score=?, time_used=?, memory_used=?, stdout=?, stderr=?, exit_code=?, checker_output=? WHERE id=?`);
  const updateSubmission = db.prepare(`UPDATE submissions SET status=?, score=?, time_used=?, memory_used=?, compile_output=? WHERE id=?`);
  const insertDetail = db.prepare('INSERT INTO submission_details (submission_id, test_case_id, group_id, subtask_id, status) VALUES (?, ?, ?, ?, ?)');

  const langConfig = sandbox.loadLanguageConfig();
  const lang = langConfig[submission.language] || { compile: '', run: '', ext: '.txt' };
  // 题目级编译选项（白名单枚举）：只影响编译命令，不改变评测语义与运行参数
  const compileFlags = compileOptions.flagsFor(submission.language, problem.compile_options);
  let workDir, srcFile, exeFile, isWindows, isMultiFile = false;

  const groups = db.prepare('SELECT * FROM test_groups WHERE problem_id = ? ORDER BY id').all(problemId);
  const hasGroups = groups.length > 0;

  // 检查是否有多文件记录
  const subFiles = db.prepare('SELECT filename, content FROM submission_files WHERE submission_id = ? ORDER BY id').all(submission.id);

  // answers_only 题型：无需编译运行，直接比较提交的 answer_data 与预期输出
  if (pType === 'answers_only') {
    const tcResults = [];
    for (const tc of testCases) {
      const detail = insertDetail.run(submission.id, tc.id, tc.group_id || null, tc.subtask_id || '', 'running');
      const detailId = detail.lastInsertRowid;
      let expected;
      try {
        expected = tc.output_data || readTestdata(tc.output_file, problemDir);
      } catch (err) {
        updateDetail.run('system_error', 0, 0, 0, '', err.message, -1, '', detailId);
        tcResults.push({ tcId: tc.id, groupId: tc.group_id, subtaskId: tc.subtask_id || '', status: 'system_error', score: 0, timeUsed: 0, memoryUsed: 0, stdout: '', stderr: err.message, exitCode: -1, detailId });
        continue;
      }
      const answer = submission.answer_data || '';
      const cmp = await compareOutputEx(expected, answer, problem);
      // 比较器故障（容差配置非法 / SPJ 出错）不得记成学生的"答案错误"
      const status = cmp.ok ? 'accepted' : (cmp.checkerError ? 'system_error' : 'wrong_answer');
      const checkerError = cmp.checkerError || '';
      updateDetail.run(status, 0, 0, 0, answer.slice(0, MAX_OUTPUT_LOG_CHARS), '', 0, checkerError.slice(0, MAX_OUTPUT_LOG_CHARS), detailId);
      tcResults.push({ tcId: tc.id, groupId: tc.group_id, subtaskId: tc.subtask_id || '', status, score: tc.score, timeUsed: 0, memoryUsed: 0, stdout: answer.slice(0, MAX_OUTPUT_LOG_CHARS), stderr: '', exitCode: 0, detailId, checkerOutput: checkerError });
    }

    let finalScore, finalStatus, finalTime, finalMemory;
    if (hasGroups) {
      const result = evaluateWithGroups(problem, groups, tcResults);
      finalScore = result.score; finalStatus = result.status; finalTime = result.time; finalMemory = result.memory;
    } else {
      const result = evaluateSimple(problem, tcResults);
      finalScore = result.score; finalStatus = result.status; finalTime = result.time; finalMemory = result.memory;
    }
    for (const tc of tcResults) {
      updateDetail.run(tc.status, tc.status === 'accepted' ? tc.score : 0, tc.timeUsed, tc.memoryUsed, tc.stdout || '', tc.stderr || '', typeof tc.exitCode === 'number' ? tc.exitCode : -1, tc.checkerOutput || '', tc.detailId);
    }
    updateSubmission.run(finalStatus, finalScore, finalTime, finalMemory, '', submission.id);
    return;
  }

  try {
    let prepared;
    if (subFiles && subFiles.length > 0) {
      prepared = sandbox.prepareWorkDirMulti(submission.language, subFiles);
      isMultiFile = prepared.isMultiFile;
    } else {
      prepared = sandbox.prepareWorkDir(submission.language, submission.source_code);
    }
    workDir = prepared.workDir;
    srcFile = prepared.srcFile;
    exeFile = prepared.exeFile;
    isWindows = prepared.isWindows;

    // 写入 grader_files（communication / communication_exec），返回主 grader 源文件
    const writeGraderFiles = () => {
      let graderMain = null;
      let raw;
      try { raw = JSON.parse(problem.grader_files || '{}'); } catch { raw = {}; }
      for (const [key, content] of Object.entries(raw)) {
        if (typeof content !== 'string') continue;
        const rel = String(key).replace(/\\/g, '/');
        if (!rel || rel.startsWith('/') || rel.includes(':') || rel.split('/').some(p => p === '..' || p === '')) continue;
        const outPath = path.join(workDir, '.grader', rel);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, content, 'utf8');
        const base = path.basename(rel);
        if (!graderMain && /^grader\.(c|cc|cpp|cxx)$/i.test(base)) graderMain = outPath;
      }
      return graderMain;
    };

    // 交互器 / 中间程序：interaction 题型作为对端进程，self_interaction 题型作为链式中间程序
    const prepareInteractorExe = () => {
      if (problem.interactor_code && problem.interactor_code.trim()) {
        const iSrc = path.join(workDir, 'interactor.cpp');
        fs.writeFileSync(iSrc, problem.interactor_code, 'utf8');
        const iCr = sandbox.compileCppSources([iSrc], workDir, 'interactor');
        if (!iCr.success) return { error: 'Interactor compile failed:\n' + iCr.output };
        return { exe: iCr.exePath };
      }
      if (problem.interactor_data) {
        const resolved = resolveProblemAsset(problem.interactor_data, problemDir);
        if (!resolved) return { error: 'interactor_data not found: ' + problem.interactor_data };
        return { exe: resolved };
      }
      return { exe: null };
    };

    // 编译准备：不同题型产出不同的可执行文件与附属组件
    let compileResult;
    let interactorExe = null;
    let commExecGrader = null;
    if (pType === 'communication') {
      const graderMain = writeGraderFiles();
      const sources = fs.readdirSync(workDir)
        .filter(f => /\.(c|cc|cpp|cxx)$/i.test(f))
        .map(f => path.join(workDir, f));
      if (graderMain && !sources.includes(graderMain)) sources.push(graderMain);
      compileResult = sandbox.compileCppSources(sources, workDir, 'Main');
      if (compileResult.success) exeFile = compileResult.exePath.replace(/\.exe$/i, '');
    } else if (pType === 'communication_exec') {
      const graderMain = writeGraderFiles();
      if (!graderMain) {
        const detail = insertDetail.run(submission.id, null, null, '', 'running');
        updateDetail.run('compile_error', 0, 0, 0, '', 'Main grader (grader.*) cannot be found', -1, '', detail.lastInsertRowid);
        updateSubmission.run('compile_error', 0, 0, 0, 'Main grader (grader.*) cannot be found', submission.id);
        sandbox.cleanupWorkDir(workDir);
        return;
      }
      compileResult = sandbox.compile(workDir, srcFile, exeFile, lang, isWindows, isMultiFile, compileFlags);
      if (compileResult.success) {
        const gCr = sandbox.compileCppSources([graderMain], workDir, 'grader');
        if (!gCr.success) {
          compileResult = { success: false, output: 'Grader compile failed:\n' + gCr.output };
        } else {
          commExecGrader = gCr.exePath;
        }
      }
    } else if (pType === 'interaction') {
      const graderMain = writeGraderFiles();
      if (graderMain) {
        // Lemon 交互题：grader 作为选手侧附带源码一并编译
        const sources = [srcFile, graderMain];
        compileResult = sandbox.compileCppSources(sources, workDir, 'program');
        if (compileResult.success) exeFile = compileResult.exePath.replace(/\.exe$/i, '');
      } else {
        compileResult = sandbox.compile(workDir, srcFile, exeFile, lang, isWindows, isMultiFile, compileFlags);
      }
      if (compileResult.success) {
        const it = prepareInteractorExe();
        if (it.error) compileResult = { success: false, output: it.error };
        else interactorExe = it.exe;
      }
    } else if (pType === 'self_interaction') {
      compileResult = sandbox.compile(workDir, srcFile, exeFile, lang, isWindows, isMultiFile, compileFlags);
      // 自交互题可选中间程序：内核 1.6.0 起支持链式运行（选手 stdout → 中间程序 → 对端选手 stdin）
      if (compileResult.success) {
        const it = prepareInteractorExe();
        if (it.error) compileResult = { success: false, output: it.error };
        else interactorExe = it.exe;
      }
    } else {
      compileResult = sandbox.compile(workDir, srcFile, exeFile, lang, isWindows, isMultiFile, compileFlags);
    }

    if (!compileResult.success) {
      const safeOutput = stripInternalPaths(compileResult.output, workDir);
      const detail = insertDetail.run(submission.id, null, null, '', 'running');
      updateDetail.run('compile_error', 0, 0, 0, '', safeOutput, -1, '', detail.lastInsertRowid);
      updateSubmission.run('compile_error', 0, 0, 0, safeOutput, submission.id);
      sandbox.cleanupWorkDir(workDir);
      return;
    }

    // 测试点生成器：编译内嵌源码或使用外部可执行文件
    let generator = null;
    if (pType !== 'answers_only' && pType !== 'interaction') {
      if (problem.generator_code && problem.generator_code.trim()) {
        const gSrc = path.join(workDir, 'generator.cpp');
        fs.writeFileSync(gSrc, problem.generator_code, 'utf8');
        const gCr = sandbox.compileCppSources([gSrc], workDir, 'generator');
        if (!gCr.success) {
          const msg = 'Generator compile failed:\n' + gCr.output;
          const detail = insertDetail.run(submission.id, null, null, '', 'running');
          updateDetail.run('system_error', 0, 0, 0, '', stripInternalPaths(msg, workDir), -1, '', detail.lastInsertRowid);
          updateSubmission.run('system_error', 0, 0, 0, stripInternalPaths(msg, workDir), submission.id);
          sandbox.cleanupWorkDir(workDir);
          return;
        }
        generator = { exePath: gCr.exePath };
      } else if (problem.generator_exe) {
        const resolved = resolveProblemAsset(problem.generator_exe, problemDir);
        if (!resolved) {
          const msg = 'generator_exe not found: ' + problem.generator_exe;
          const detail = insertDetail.run(submission.id, null, null, '', 'running');
          updateDetail.run('system_error', 0, 0, 0, '', msg, -1, '', detail.lastInsertRowid);
          updateSubmission.run('system_error', 0, 0, 0, msg, submission.id);
          sandbox.cleanupWorkDir(workDir);
          return;
        }
        generator = { exePath: resolved };
      }
    }

    // 生成器：以测试点 id 为参数运行，读取 data.in / data.out
    const generateCaseData = async (tc) => {
      const dataDir = path.join(workDir, `.data_${tc.id}`);
      fs.mkdirSync(dataDir, { recursive: true });
      const g = await runAuxExe(generator.exePath, dataDir, [String(tc.id)], AUX_TIME_LIMIT_MS, AUX_MEMORY_LIMIT_MB, { trusted: true });
      if (g.signal || g.exitCode !== 0) {
        throw new Error('generator failed on test point ' + tc.id + (g.stderr ? ': ' + g.stderr.slice(0, 500) : ''));
      }
      const inPath = path.join(dataDir, 'data.in');
      const outPath = path.join(dataDir, 'data.out');
      if (!fs.existsSync(inPath)) throw new Error('generator did not create data.in (test point ' + tc.id + ')');
      if (!fs.existsSync(outPath)) throw new Error('generator did not create data.out (test point ' + tc.id + ')');
      const input = fs.readFileSync(inPath, 'utf8');
      const output = fs.readFileSync(outPath, 'utf8');
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch { /* 清理尽力而为 */ }
      return { input, output };
    };

    const tcResults = [];

    // 单个测试点的执行与结果落库（分组 / 未分组 / 无分组三种路径共用）
    // 返回该测试点是否 accepted
    const runOneTestCase = async (tc) => {
      const detail = insertDetail.run(submission.id, tc.id, tc.group_id || null, tc.subtask_id || '', 'running');
      const detailId = detail.lastInsertRowid;
      try {
        let stdin = tc.input_data || readTestdata(tc.input_file, problemDir);
        let expected = tc.output_data || readTestdata(tc.output_file, problemDir);
        // 生成器数据覆盖测试点内联数据（与 CliJudge 一致）
        if (generator) {
          const generated = await generateCaseData(tc);
          stdin = generated.input;
          expected = generated.output;
        }
        const { tl: tcTimeLimit, ml: tcMemLimit } = clampLimits(tc.time_limit || timeLimitMs, tc.memory_limit || problem.memory_limit);

        let result;
        let actual;

        if (pType === 'self_interaction') {
          // 自交互：输入写入 input_file，双方通过 stdio 互连，从 output_file 读答案
          const inName = ioInputName || 'in.txt';
          const outName = ioOutputName || 'out.txt';
          fs.writeFileSync(path.join(workDir, inName), stdin, 'utf8');
          try { fs.rmSync(path.join(workDir, outName), { force: true }); } catch { /* 不存在则忽略 */ }
          const selfInteraction = { args0: ['0'], args1: ['1'], env0: { CLIJUDGE_ROLE: '0' }, env1: { CLIJUDGE_ROLE: '1' } };
          if (interactorExe) {
            // 中间程序（与交互题一致：测试数据放在选手工作目录之外，仅作为中间程序参数传入）
            const dataDir = path.join(workDir, `.in_${tc.id}`);
            fs.mkdirSync(dataDir, { recursive: true });
            const inputPath = path.join(dataDir, 'test_input.txt');
            fs.writeFileSync(inputPath, stdin, 'utf8');
            selfInteraction.middle = { exe: interactorExe, args: [inputPath] };
          }
          result = await sandbox.runCode(workDir, srcFile, exeFile, lang, '', tcTimeLimit, tcMemLimit, isWindows, 'self_interaction', {
            selfInteraction
          });
          try {
            const st = fs.statSync(path.join(workDir, outName));
            actual = st.size > MAX_TESTDATA_BYTES ? '' : fs.readFileSync(path.join(workDir, outName), 'utf8');
          } catch {
            actual = '';
          }
        } else if (pType === 'interaction' && interactorExe) {
          // 交互：输入写到选手工作目录之外，作为交互器参数传入
          const dataDir = path.join(workDir, `.in_${tc.id}`);
          fs.mkdirSync(dataDir, { recursive: true });
          const inputPath = path.join(dataDir, 'test_input.txt');
          fs.writeFileSync(inputPath, stdin, 'utf8');
          result = await sandbox.runCode(workDir, srcFile, exeFile, lang, '', tcTimeLimit, tcMemLimit, isWindows, 'interaction', {
            interactor: { exe: interactorExe, args: [inputPath] }
          });
          actual = '';
        } else if (pType === 'communication_exec' && commExecGrader) {
          // grader 为主进程：两者拷入独立目录，grader 以相对名启动选手
          const caseDir = path.join(workDir, `.comm_${tc.id}`);
          fs.mkdirSync(caseDir, { recursive: true });
          const gDst = path.join(caseDir, path.basename(commExecGrader));
          const contestantName = problem.source_file_name || path.basename(exeFile);
          const cDst = path.join(caseDir, contestantName + (isWindows ? '.exe' : ''));
          fs.copyFileSync(commExecGrader, gDst);
          fs.copyFileSync(isWindows ? exeFile + '.exe' : exeFile, cDst);
          result = await runAuxExe(gDst, caseDir, [], tcTimeLimit, tcMemLimit, { trusted: true, maxProcesses: config.sandbox.maxProcesses || 64, stdin });
          actual = result.stdout;
        } else {
          // 传统题 / file_io / interaction 无交互器回退 / communication（已合并编译）
          if (isFileIo && ioInputName) {
            fs.writeFileSync(path.join(workDir, ioInputName), stdin, 'utf8');
            if (ioOutputName) {
              try { fs.rmSync(path.join(workDir, ioOutputName), { force: true }); } catch { /* 不存在则忽略 */ }
            }
          }
          result = await sandbox.runCode(workDir, srcFile, exeFile, lang, stdin, tcTimeLimit, tcMemLimit, isWindows, problem.problem_type);
          if (isFileIo && ioOutputName) {
            const outPath = path.join(workDir, ioOutputName);
            try {
              const st = fs.statSync(outPath);
              if (st.size > MAX_TESTDATA_BYTES) {
                result.signal = 'OUTPUT_LIMIT';
                result.stdout = '';
              } else {
                result.stdout = fs.readFileSync(outPath, 'utf8');
              }
            } catch {
              result.stdout = ''; // 未生成输出文件 → 按空输出比较
            }
          }
          actual = result.stdout;
        }

        const timeUsed = result.timeUsed;
        // 双进程题型的判定由对端进程决定
        let status;
        let checkerOut = '';
        if (pType === 'interaction' && interactorExe) {
          const cBad = result.signal && result.signal !== 'OUTPUT_LIMIT';
          if (cBad) {
            status = result.signal === 'MEMORY_LIMIT' ? 'memory_limit_exceeded'
              : (result.signal === 'SIGKILL' || timeUsed >= tcTimeLimit) ? 'time_limit_exceeded' : 'runtime_error';
          } else if (!result.peer) {
            status = 'system_error';
          } else if (result.peer.signal || result.peer.exitCode !== 0) {
            const verdict = parseTestlibVerdict(result.peer.stderr);
            if (verdict) {
              status = verdict.status;
            } else if (result.peer.signal) {
              status = 'system_error';
            } else {
              status = result.peer.exitCode === 1 || result.peer.exitCode === 2 ? 'wrong_answer' : 'system_error';
            }
          } else {
            status = 'accepted';
          }
        } else if (pType === 'self_interaction') {
          const mid = result.middle;
          const midBad = mid && (mid.signal || mid.exitCode !== 0);
          const bad = (result.signal && result.signal !== 'OUTPUT_LIMIT' && result.signal !== null)
            || (result.peer && result.peer.signal && result.peer.signal !== 'OUTPUT_LIMIT');
          if (midBad) {
            // 中间程序由题库提供（可信）：优先采信其 testlib 风格 verdict，否则判为系统错误
            const verdict = parseTestlibVerdict(mid.stderr);
            status = verdict ? verdict.status : 'system_error';
          } else if (bad) {
            const sig = (result.signal && result.signal !== 'OUTPUT_LIMIT') ? result.signal : result.peer.signal;
            status = sig === 'MEMORY_LIMIT' ? 'memory_limit_exceeded'
              : (sig === 'SIGKILL' || timeUsed >= tcTimeLimit) ? 'time_limit_exceeded' : 'runtime_error';
          } else {
            const cmp = await compareOutputEx(expected, actual, problem);
            checkerOut = cmp.checkerError || '';
            status = cmp.ok ? 'accepted' : (checkerOut ? 'system_error' : 'wrong_answer');
          }
        } else {
          const cmp = await compareOutputEx(expected, actual, problem);
          const passed = cmp.ok;
          checkerOut = cmp.checkerError || '';
          status = passed ? 'accepted' : 'wrong_answer';
          if (result.signal === 'MEMORY_LIMIT') status = 'memory_limit_exceeded';
          // 输出超限是独立状态: 若并入 SIGKILL 分支会被误报成 TLE
          else if (result.signal === 'OUTPUT_LIMIT') status = passed ? 'accepted' : 'wrong_answer';
          else if (result.signal === 'SIGKILL' || timeUsed >= tcTimeLimit) status = 'time_limit_exceeded';
          else if (result.signal === 'SECCOMP' || result.signal === 'PROC_LIMIT' || result.exitCode !== 0) status = 'runtime_error';
          // 比较器自身故障只能归为 system_error；放在最后表示仅在"其它原因都解释不了"时兜底
          else if (checkerOut) status = 'system_error';
        }

        const memKB = result.memoryUsed || 0;
        const logOut = (actual || '').slice(0, MAX_OUTPUT_LOG_CHARS);
        const logErr = (result.stderr || '').slice(0, MAX_OUTPUT_LOG_CHARS);
        updateDetail.run(status, 0, timeUsed, memKB, logOut, logErr, result.exitCode ?? -1, checkerOut.slice(0, MAX_OUTPUT_LOG_CHARS), detailId);
        tcResults.push({
          tcId: tc.id, groupId: tc.group_id, subtaskId: tc.subtask_id || '', status,
          score: tc.score, timeUsed, memoryUsed: memKB,
          stdout: logOut, stderr: logErr,
          exitCode: result.exitCode ?? -1, detailId, checkerOutput: checkerOut
        });
        return status === 'accepted';
      } catch (err) {
        const msg = stripInternalPaths(err.message || String(err), workDir);
        updateDetail.run('system_error', 0, 0, 0, '', msg, -1, '', detailId);
        tcResults.push({ tcId: tc.id, groupId: tc.group_id, subtaskId: tc.subtask_id || '', status: 'system_error', score: 0, timeUsed: 0, memoryUsed: 0, stdout: '', stderr: msg, exitCode: -1, detailId });
        return false;
      }
    };

    // 依赖子任务：被依赖组失败则整组跳过（与 scoring.topoSortGroups 顺序一致）
    if (hasGroups) {
      const order = topoSortGroups(groups);
      const groupMap = new Map(groups.map(g => [g.id, g]));
      const groupStatus = new Map();
      for (const gid of order) {
        const g = groupMap.get(gid);
        if (!g) continue;
        let deps = [];
        try { deps = JSON.parse(g.dependency || '[]'); } catch { deps = []; }
        const blocked = deps.some(d => groupStatus.get(Number(d)) !== 'accepted');
        if (blocked) {
          groupStatus.set(gid, 'skipped');
          for (const tc of testCases.filter(t => t.group_id === gid)) {
            const detail = insertDetail.run(submission.id, tc.id, gid, tc.subtask_id || '', 'skipped');
            updateDetail.run('skipped', 0, 0, 0, '', '', -1, '', detail.lastInsertRowid);
            tcResults.push({ tcId: tc.id, groupId: gid, subtaskId: tc.subtask_id || '', status: 'skipped', score: 0, timeUsed: 0, memoryUsed: 0, stdout: '', stderr: '', exitCode: -1, detailId: detail.lastInsertRowid });
          }
          continue;
        }
        let groupOk = true;
        for (const tc of testCases.filter(t => t.group_id === gid)) {
          const ok = await runOneTestCase(tc);
          if (!ok) groupOk = false;
        }
        groupStatus.set(gid, groupOk ? 'accepted' : 'failed');
      }

      // 未分组测试点（group_id 为空）不属于任何 test_group，必须单独执行并计分
      for (const tc of testCases.filter(t => !t.group_id)) await runOneTestCase(tc);
    } else {
      for (const tc of testCases) await runOneTestCase(tc);
    }

    let finalScore, finalStatus, finalTime, finalMemory;
    if (hasGroups) {
      const result = evaluateWithGroups(problem, groups, tcResults);
      finalScore = result.score; finalStatus = result.status; finalTime = result.time; finalMemory = result.memory;
    } else {
      const result = evaluateSimple(problem, tcResults);
      finalScore = result.score; finalStatus = result.status; finalTime = result.time; finalMemory = result.memory;
    }
    // 统一回写测试点详情（accepted 才计入该点分数）
    for (const tc of tcResults) {
      updateDetail.run(tc.status, tc.status === 'accepted' ? tc.score : 0, tc.timeUsed, tc.memoryUsed, tc.stdout || '', tc.stderr || '', typeof tc.exitCode === 'number' ? tc.exitCode : -1, tc.checkerOutput || '', tc.detailId);
    }
    updateSubmission.run(finalStatus, finalScore, finalTime, finalMemory, '', submission.id);
    if (workDir) sandbox.cleanupWorkDir(workDir);
  } catch (err) {
    // 无论编译/判题是否深入，只要建过 workDir 就清理，避免临时文件残留
    if (workDir) sandbox.cleanupWorkDir(workDir);
    updateSubmission.run('system_error', 0, 0, 0, stripInternalPaths(err.message, workDir), submission.id);
  }
}

module.exports = { evaluateTestCases };
