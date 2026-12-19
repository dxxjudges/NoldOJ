// routes/problems/helpers.js —— 题目路由共用纯函数与上传实例（不碰 db）
const fs = require('fs');
const path = require('path');
const multer = require('multer');

// R9-5: testdata 的 multer 临时文件不能落到公开匿名可读的 /uploads 目录
// （崩溃残留会匿名泄露测试数据/源码 ZIP），改用独立非公开临时目录，
// 由 server.js 启动时统一清理。
const tmpUploadDir = path.join(__dirname, '../../../data/tmp-uploads');
fs.mkdirSync(tmpUploadDir, { recursive: true });
const upload = multer({ dest: tmpUploadDir, limits: { fileSize: 200 * 1024 * 1024 } });

// 纵深防御: 断言文件路径必须位于 baseDir 之内（ZIP 导入写入前调用）
function assertInsideProblemDir(baseDir, filePath) {
  const base = path.resolve(baseDir) + path.sep;
  if (!path.resolve(filePath).startsWith(base)) {
    throw new Error(`ZIP entry escapes problem directory: ${filePath}`);
  }
}

// R12-1: 多样例读写 helpers ─────────────────────────────
// 规范化客户端传入的 samples 数组; 非法结构返回 null(调用方决定报错/忽略)
function normalizeSamples(raw) {
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const s of raw) {
    if (!s || typeof s !== 'object') return null;
    const input = typeof s.input === 'string' ? s.input : '';
    const output = typeof s.output === 'string' ? s.output : '';
    const note = typeof s.note === 'string' ? s.note.slice(0, 500) : '';
    if (input.length > 65536 || output.length > 65536) return null;
    out.push({ input, output, note });
  }
  return out;
}

// real_number_tolerance 只接受 {absolute, relative} 且为有限非负数。
// 原先请求体原样 JSON.stringify 落库：compareRealNumber 用
//   if (absErr > tolerance.absolute && relErr > tolerance.relative) return false;
// 传入 1e300 这类超大容差会让两个条件恒假 → 任意答案全部判对（判题口径被静默放空）；
// 传负数/字符串/数组则会让整题恒判错。undefined → 返回 undefined（调用方用默认值）。
function normalizeTolerance(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const num = (v, dflt) => {
    if (v === undefined || v === null) return dflt;
    const n = Number(v);
    if (!isFinite(n) || n < 0 || n > 1e9) return NaN;
    return n;
  };
  const absolute = num(raw.absolute, 0.001);
  const relative = num(raw.relative, 0.001);
  if (!isFinite(absolute) || !isFinite(relative)) return null;
  return { absolute, relative };
}

// 公开脱敏视图: 移除 SPJ 脚本与评分脚本，防止泄露判题逻辑
function sanitizeProblem(p) {
  if (!p) return null;
  const result = { ...p };
  delete result.spj_code;
  delete result.scoring_script;
  return result;
}

// 安全读取 problems 目录内的文件（防路径穿越）
function safeReadFile(baseDir, fileName) {
  try {
    const fp = path.resolve(baseDir, fileName);
    const base = path.resolve(baseDir) + path.sep;
    if (!fp.startsWith(base)) return '';
    return fs.readFileSync(fp, 'utf8');
  } catch { return ''; }
}

// 文件 IO 文件名规范：仅允许纯文件名（无目录分隔符、非 . / ..），最长 64。
// 返回 undefined=未提供，''=清空，null=非法。
function normalizeIoFileName(raw) {
  if (raw === undefined) return undefined;
  if (raw === null) return '';
  const name = String(raw).trim();
  if (!name) return '';
  if (name.length > 64) return null;
  if (name === '.' || name === '..') return null;
  if (!/^[A-Za-z0-9._-]+$/.test(name)) return null;
  return name;
}

// 依据题型归一化最终文件名：file_io 缺省 in.txt / out.txt，其它题型一律清空
function resolveIoFileNames(problemType, inputFile, outputFile) {
  if (problemType !== 'file_io') return { input_file: '', output_file: '' };
  return {
    input_file: inputFile || 'in.txt',
    output_file: outputFile || 'out.txt'
  };
}

// ── CliJudge 兼容题型配置归一化 ─────────────────────────────
const PROBLEM_TYPES = new Set([
  'traditional', 'file_io', 'interactive', 'interaction', 'self_interaction',
  'communication', 'communication_exec', 'submit_answer', 'answers_only'
]);
const COMPARE_MODES = new Set([
  'text_strict', 'text_relaxed', 'real_number', 'spj',
  'text_line', 'text_no_space', 'float_abs', 'float_rel', 'float_all', 'spj_lemon', 'spj_testlib'
]);
const SUBTASK_MODES = new Set(['simple', 'advanced', 'group', 'all_or_nothing']);
const MAX_EMBEDDED_CODE = 256 * 1024;   // 单段内嵌源码上限
const MAX_GRADER_TOTAL = 1024 * 1024;   // grader_files 总大小上限

function normalizeProblemType(raw) {
  const v = String(raw || 'traditional').trim();
  return PROBLEM_TYPES.has(v) ? v : null;
}

function normalizeCompareMode(raw) {
  const v = String(raw || 'text_strict').trim();
  return COMPARE_MODES.has(v) ? v : null;
}

function normalizeSubtaskMode(raw) {
  const v = String(raw || 'simple').trim();
  return SUBTASK_MODES.has(v) ? v : null;
}

// io_mode：file_io/self_interaction 强制 file；其它题型按传入值，缺省 stdio。
// io_mode=file 时必须有可写的纯文件名（缺省 in.txt / out.txt）。
function resolveIoConfig(problemType, ioMode, inputFile, outputFile) {
  let mode = ioMode === 'file' ? 'file' : 'stdio';
  if (problemType === 'file_io' || problemType === 'self_interaction') mode = 'file';
  if (mode !== 'file') return { io_mode: 'stdio', input_file: '', output_file: '' };
  return {
    io_mode: 'file',
    input_file: inputFile || 'in.txt',
    output_file: outputFile || 'out.txt'
  };
}

// 答案扩展名：纯字母数字，最长 16，空值回退 out
function normalizeAnswerExt(raw) {
  if (raw === undefined || raw === null || raw === '') return 'out';
  const v = String(raw).trim().replace(/^\./, '');
  if (!/^[A-Za-z0-9]{1,16}$/.test(v)) return null;
  return v;
}

// 内嵌源码（SPJ / 交互器 / 生成器）：字符串 + 大小上限，非字符串返回 null
function normalizeEmbeddedCode(raw) {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') return null;
  if (raw.length > MAX_EMBEDDED_CODE) return null;
  return raw;
}

// grader_files：{ 相对路径: 源码 }；拒绝绝对路径、盘符与 .. 穿越，限制总大小
function normalizeGraderFiles(raw) {
  if (raw === undefined || raw === null || raw === '') return '{}';
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return null; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const out = {};
  let total = 0;
  for (const [key, value] of Object.entries(obj)) {
    const name = String(key).replace(/\\/g, '/');
    if (!name || name.startsWith('/') || name.includes(':') || name.split('/').some(p => p === '..' || p === '')) return null;
    if (typeof value !== 'string') return null;
    total += Buffer.byteLength(value, 'utf8');
    if (total > MAX_GRADER_TOTAL) return null;
    out[name] = value;
  }
  return JSON.stringify(out);
}

// 外部可执行文件（special_judge_exe / interactor_data / generator_exe）路径校验：
// 仅允许 problems 目录内的路径，防止通过题目配置指定任意系统程序执行。
function normalizeExternalExe(raw, problemsDir) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value) return '';
  const path = require('path');
  const base = path.resolve(problemsDir) + path.sep;
  const resolved = path.isAbsolute(value) ? path.normalize(value) : path.resolve(problemsDir, value);
  if (!resolved.startsWith(base)) return null;
  return value;
}

// subtask_dependence：{"子任务id": [依赖id,...]}，序列化为 JSON 字符串
function normalizeSubtaskDependence(raw) {
  if (raw === undefined || raw === null || raw === '') return '{}';
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch { return null; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!/^\d+$/.test(key)) return null;
    if (!Array.isArray(value)) return null;
    const deps = value.map(Number).filter(n => Number.isInteger(n) && n >= 0);
    if (deps.length !== value.length) return null;
    out[key] = deps;
  }
  return JSON.stringify(out);
}

// 浮点容差：有限非负数，上限 1e9（与 real_number_tolerance 同口径）
function normalizeFloatTolerance(raw) {
  if (raw === undefined || raw === null || raw === '') return 0;
  const n = Number(raw);
  if (!isFinite(n) || n < 0 || n > 1e9) return null;
  return n;
}

module.exports = {
  upload, assertInsideProblemDir, normalizeSamples, normalizeTolerance, sanitizeProblem, safeReadFile,
  normalizeIoFileName, resolveIoFileNames,
  normalizeProblemType, normalizeCompareMode, normalizeSubtaskMode, resolveIoConfig,
  normalizeAnswerExt, normalizeEmbeddedCode, normalizeGraderFiles, normalizeExternalExe,
  normalizeSubtaskDependence, normalizeFloatTolerance,
  PROBLEM_TYPES, COMPARE_MODES
};
