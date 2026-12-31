// routes/problems/bundle.js —— 题目包构建与导入
// 供「题目 / 作业 / 比赛」导入导出复用：统一走 CliJudge 兼容的
// { version, problem, test_cases, test_groups, tags, categories } 结构。
const path = require('path');
const fs = require('fs');
const config = require('../../config/config');
const repo = require('../../repositories/problems');
const {
  normalizeSamples,
  normalizeTolerance,
  normalizeIoFileName,
  normalizeProblemType,
  normalizeCompareMode,
  normalizeSubtaskMode,
  normalizeAnswerExt,
  normalizeEmbeddedCode,
  normalizeGraderFiles,
  normalizeSubtaskDependence,
  normalizeFloatTolerance,
  resolveIoConfig
} = require('./helpers');

class BundleError extends Error {}

// 导出时把 NoldOJ 的旧别名映射成 CliJudge 的规范取值，保证导出的包可被 CliJudge 直接导入。
function exportProblemType(p) {
  if (p.problem_type === 'submit_answer') return 'answers_only';
  if (p.problem_type === 'interactive') return 'interaction';
  if (p.problem_type === 'file_io') return 'traditional';
  return p.problem_type || 'traditional';
}

function exportCompareMode(p) {
  if (p.compare_mode === 'text_relaxed') return 'text_line';
  if (p.compare_mode === 'real_number') return 'float_all';
  return p.compare_mode || 'text_strict';
}

function exportIoMode(p) {
  return (p.problem_type === 'file_io' || p.io_mode === 'file') ? 'file' : 'stdio';
}

function parseJson(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

// 构建单个题目的导出包；题目不存在时返回 null
function buildProblemBundle(problemId) {
  const problem = repo.getProblemById(problemId);
  if (!problem) return null;

  const testCases = repo.listTestCasesWithGroups(problem.id);
  const testGroups = repo.listTestGroups(problem.id);
  const tags = repo.listProblemTagNames(problem.id);
  const categories = repo.listProblemCategoryNames(problem.id);

  const tolerance = parseJson(problem.real_number_tolerance, { absolute: 0.001, relative: 0.001 });
  const floatAbs = Number(problem.float_abs_tolerance) || Number(tolerance.absolute) || 0;
  const floatRel = Number(problem.float_rel_tolerance) || Number(tolerance.relative) || 0;

  const problemOut = {
    title: problem.title,
    description: problem.description,
    background: problem.background || '',
    input_desc: problem.input_desc,
    output_desc: problem.output_desc,
    hint: problem.hint,
    time_limit: problem.time_limit,
    memory_limit: problem.memory_limit,
    is_public: !!problem.is_public,
    is_hidden: !!problem.is_hidden,
    sample_input: problem.sample_input,
    sample_output: problem.sample_output,
    subtask_mode: problem.subtask_mode || 'simple',
    problem_type: exportProblemType(problem),
    compare_mode: exportCompareMode(problem),
    io_mode: exportIoMode(problem),
    input_file: problem.input_file || '',
    output_file: problem.output_file || '',
    float_abs_tolerance: floatAbs,
    float_rel_tolerance: floatRel,
    spj_code: problem.spj_code || '',
    special_judge_exe: problem.special_judge_exe || '',
    answer_file_extension: problem.answer_file_extension || 'out',
    source_file_name: problem.source_file_name || '',
    subtask_dependence: parseJson(problem.subtask_dependence, {}),
    interactor_code: problem.interactor_code || '',
    interactor_data: problem.interactor_data || '',
    interactor_name: problem.interactor_name || '',
    grader_files: parseJson(problem.grader_files, {}),
    generator_code: problem.generator_code || '',
    generator_exe: problem.generator_exe || '',
    allowed_languages: parseJson(problem.allowed_languages, []),
    // NoldOJ 扩展字段（CliJudge 会原样保留，不影响其判题）
    real_number_tolerance: tolerance,
    scoring_script: problem.scoring_script || '',
    provider: problem.provider || '',
    difficulty: problem.difficulty || 0,
    samples: repo.getSamples(problem.id)
  };

  const problemDir = path.join(config.problemsDir, String(problem.id));
  // 测试点数据可能以内联文本或磁盘文件（input_file/output_file）形式存在，导出时统一内联
  const readCaseData = (filePath) => {
    if (!filePath) return '';
    const root = path.resolve(config.problemsDir);
    const resolved = path.isAbsolute(filePath) ? path.normalize(filePath) : path.resolve(problemDir, filePath);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) return '';
    try { return fs.readFileSync(resolved, 'utf8'); } catch { return ''; }
  };

  const casesOut = testCases.map((tc, i) => {
    const sortOrder = tc.sort_order || (i + 1);
    return {
      name: `case_${sortOrder}`,
      input_data: tc.input_data || readCaseData(tc.input_file),
      output_data: tc.output_data || readCaseData(tc.output_file),
      score: Number(tc.score) || 0,
      time_limit: tc.time_limit || problem.time_limit,
      memory_limit: tc.memory_limit || problem.memory_limit,
      sort_order: sortOrder,
      subtask_id: Number(tc.subtask_id) || 1
    };
  });

  return {
    version: 1,
    exported_at: new Date().toISOString().replace(/\.\d{3}Z$/, ''),
    problem: problemOut,
    test_cases: casesOut,
    // NoldOJ 扩展：分组/标签/分类（CliJudge 忽略未知顶层字段）
    test_groups: testGroups,
    tags,
    categories
  };
}

// 导入题目包（内联测试数据），返回新建的题目记录；非法数据抛 BundleError
function importProblemBundle(bundle, userId) {
  if (!bundle || !bundle.problem || !bundle.problem.title) {
    throw new BundleError('文件内容缺少 problem.title。');
  }
  const p = bundle.problem;
  // 导入包是任意 JSON：容差/资源限制原样落库会把判题口径放空或撑爆判题线程
  const importTolerance = normalizeTolerance(p.real_number_tolerance);
  if (importTolerance === null) {
    throw new BundleError('problem.real_number_tolerance 非法。');
  }
  const importTl = Math.min(10000, Math.max(1, Number(p.time_limit) || 1000));
  const importMl = Math.min(1024, Math.max(1, Number(p.memory_limit) || 256));
  const importIoIn = normalizeIoFileName(p.input_file);
  const importIoOut = normalizeIoFileName(p.output_file);
  if (importIoIn === null || importIoOut === null) {
    throw new BundleError('problem.input_file / problem.output_file 必须是纯文件名。');
  }
  // CliJudge 规范字段：题型 / 比较方式 / 子任务模式 / io_mode / 容差 / 交互器 / 生成器 / grader
  const pType = normalizeProblemType(p.problem_type || 'traditional');
  const pCompare = normalizeCompareMode(p.compare_mode || 'text_strict');
  const pSubtask = normalizeSubtaskMode(p.subtask_mode || 'simple');
  const pAnswerExt = normalizeAnswerExt(p.answer_file_extension);
  const pInteractorCode = normalizeEmbeddedCode(p.interactor_code);
  const pGeneratorCode = normalizeEmbeddedCode(p.generator_code);
  const pGraderFiles = normalizeGraderFiles(p.grader_files);
  const pDependence = normalizeSubtaskDependence(p.subtask_dependence);
  const pAbsTol = normalizeFloatTolerance(p.float_abs_tolerance);
  const pRelTol = normalizeFloatTolerance(p.float_rel_tolerance);
  if (!pType || !pCompare || !pSubtask || pAnswerExt === null || pInteractorCode === null
    || pGeneratorCode === null || pGraderFiles === null || pDependence === null
    || pAbsTol === null || pRelTol === null) {
    throw new BundleError('导入包中的题型/比较方式/子任务模式/容差/交互器/生成器/grader 字段非法。');
  }
  const importIo = resolveIoConfig(pType, p.io_mode, importIoIn, importIoOut);
  // 外部可执行文件路径只在本地 problems 目录内有效，否则清空（跨机器路径无意义）
  const keepLocalExe = (value) => {
    if (!value || typeof value !== 'string') return '';
    const resolved = path.isAbsolute(value) ? path.normalize(value) : path.resolve(config.problemsDir, value);
    return fs.existsSync(resolved) ? value : '';
  };
  const newId = repo.findNextId('problems');
  repo.insertImportedProblem({
    id: newId,
    title: p.title,
    description: p.description || '',
    background: p.background || '',
    input_desc: p.input_desc || '',
    output_desc: p.output_desc || '',
    hint: p.hint || '',
    time_limit: importTl,
    memory_limit: importMl,
    problem_type: pType,
    io_mode: importIo.io_mode,
    input_file: importIo.input_file,
    output_file: importIo.output_file,
    compare_mode: pCompare,
    real_number_tolerance: JSON.stringify(importTolerance || { absolute: 0.001, relative: 0.001 }),
    float_abs_tolerance: pAbsTol,
    float_rel_tolerance: pRelTol,
    spj_code: p.spj_code || '',
    special_judge_exe: keepLocalExe(p.special_judge_exe),
    answer_file_extension: pAnswerExt,
    source_file_name: normalizeIoFileName(p.source_file_name) || '',
    subtask_dependence: pDependence,
    interactor_code: pInteractorCode,
    interactor_data: keepLocalExe(p.interactor_data),
    interactor_name: normalizeIoFileName(p.interactor_name) || '',
    grader_files: pGraderFiles,
    generator_code: pGeneratorCode,
    generator_exe: keepLocalExe(p.generator_exe),
    scoring_script: p.scoring_script || '',
    allowed_languages: JSON.stringify(Array.isArray(p.allowed_languages) ? p.allowed_languages : []),
    is_public: p.is_public !== undefined ? (p.is_public ? 1 : 0) : 1,
    provider: p.provider || '',
    created_by: userId,
    sample_input: p.sample_input || '',
    sample_output: p.sample_output || '',
    subtask_mode: pSubtask,
    difficulty: p.difficulty !== undefined ? parseInt(p.difficulty) || 0 : 0,
    is_hidden: p.is_hidden !== undefined ? (p.is_hidden ? 1 : 0) : 0
  });

  // 写入分组（先建分组，便于 test_cases 的 group_id 重映射到新 id）
  const groups = Array.isArray(bundle.test_groups) ? bundle.test_groups : [];
  const groupIdMap = {};
  const subtaskGroupMap = {};
  for (const g of groups) {
    const r = repo.insertTestGroup(newId, g.subtask_id || null, g.score || 0, g.aggregator || 'sum', typeof g.dependency === 'string' ? g.dependency : JSON.stringify(g.dependency || []), g.scoring_script || '');
    groupIdMap[g.id] = r.lastInsertRowid;
    if (g.subtask_id != null) subtaskGroupMap[String(g.subtask_id)] = r.lastInsertRowid;
  }

  // CliJudge 包没有 test_groups：按测试点 subtask_id 自动建组，保证分组计分与导出可往返
  const rawTcs = Array.isArray(bundle.test_cases) ? bundle.test_cases : [];
  if (groups.length === 0 && rawTcs.some(tc => tc.subtask_id !== undefined)) {
    const sums = new Map();
    for (const tc of rawTcs) {
      const sid = tc.subtask_id !== undefined ? String(tc.subtask_id) : '1';
      sums.set(sid, (sums.get(sid) || 0) + (Number(tc.score) || 0));
    }
    for (const [sid, totalScore] of sums) {
      const r = repo.insertTestGroup(newId, sid, totalScore, 'sum', '[]', '');
      subtaskGroupMap[sid] = r.lastInsertRowid;
    }
  }

  // 导入多样例（旧格式无 samples 字段则跳过，旧字段已随 INSERT 写入）
  const importSamples = normalizeSamples(p.samples);
  if (importSamples && importSamples.length > 0) repo.replaceSamples(newId, importSamples);

  // 写入测试点；文件引用仅保留纯文件名，避免穿越 problems 目录
  const safeFileName = (f) => {
    if (!f || typeof f !== 'string') return '';
    const base = f.replace(/\\/g, '/').split('/').pop();
    return /^[\w.-]+$/.test(base) ? base : '';
  };
  rawTcs.forEach((tc, i) => {
    let mappedGroup = null;
    if (tc.group_id != null && groupIdMap[tc.group_id]) mappedGroup = groupIdMap[tc.group_id];
    else if (tc.subtask_id !== undefined && subtaskGroupMap[String(tc.subtask_id)]) mappedGroup = subtaskGroupMap[String(tc.subtask_id)];
    repo.insertImportedTestCase({
      problem_id: newId,
      input_data: tc.input_data || '',
      output_data: tc.output_data || '',
      score: tc.score || 0,
      sort_order: tc.sort_order || (i + 1),
      group_id: mappedGroup,
      time_limit: tc.time_limit || null,
      memory_limit: tc.memory_limit || null,
      input_file: (!tc.input_data && tc.input_file) ? safeFileName(tc.input_file) : '',
      output_file: (!tc.output_data && tc.output_file) ? safeFileName(tc.output_file) : ''
    });
  });

  // 标签与分类（存在则复用，不存在则创建）
  for (const name of bundle.tags || []) {
    if (!name) continue;
    let tag = repo.getTagByName(name);
    if (!tag) {
      tag = { id: repo.findNextId('tags') };
      repo.insertTag(tag.id, name);
    }
    repo.linkProblemTag(newId, tag.id);
  }
  for (const name of bundle.categories || []) {
    if (!name) continue;
    let cat = repo.getCategoryByName(name);
    if (!cat) {
      cat = { id: repo.findNextId('categories') };
      repo.insertCategory(cat.id, name);
    }
    repo.linkProblemCategory(newId, cat.id);
  }

  return repo.getProblemById(newId);
}

module.exports = { buildProblemBundle, importProblemBundle, BundleError };
