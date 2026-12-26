// routes/problems/crud.js —— 题目 CRUD 与重编号（创建/编辑/删除/改号）
const express = require('express');
const path = require('path');
const fs = require('fs');
const { requireAuth, requirePermission } = require('../../middleware/auth');
const { buildUpdates } = require('../../utils/db');
const { sanitizeLog } = require('../../utils/securityHelpers');
const config = require('../../config/config');
const repo = require('../../repositories/problems');
const compileOptions = require('../../utils/compileOptions');
const { normalizeSamples, normalizeTolerance, normalizeIoFileName,
  normalizeProblemType, normalizeCompareMode, normalizeSubtaskMode, resolveIoConfig,
  normalizeAnswerExt, normalizeEmbeddedCode, normalizeGraderFiles, normalizeExternalExe,
  normalizeSubtaskDependence, normalizeFloatTolerance } = require('./helpers');

const { sendNotFound } = require('../../utils/apiErrors');
const { logError } = require('../../utils/logger');
const { ojEventBus, CORE_EVENTS } = require('../../mods/eventBus');

const router = express.Router();

// CliJudge 扩展字段归一化（create 全量应用；update 仅应用请求中出现的字段）。
// 返回 null 表示存在非法值，调用方统一返回 400。
function normalizeCliFields(body, problemType, ioIn, ioOut) {
  const compareMode = normalizeCompareMode(body.compare_mode);
  if (!compareMode) return null;
  const subtaskMode = normalizeSubtaskMode(body.subtask_mode);
  if (!subtaskMode) return null;
  const answerExt = normalizeAnswerExt(body.answer_file_extension);
  if (answerExt === null) return null;
  const interactorCode = normalizeEmbeddedCode(body.interactor_code);
  const generatorCode = normalizeEmbeddedCode(body.generator_code);
  if (interactorCode === null || generatorCode === null) return null;
  const graderFiles = normalizeGraderFiles(body.grader_files);
  if (graderFiles === null) return null;
  const dependence = normalizeSubtaskDependence(body.subtask_dependence);
  if (dependence === null) return null;
  const absTol = normalizeFloatTolerance(body.float_abs_tolerance);
  const relTol = normalizeFloatTolerance(body.float_rel_tolerance);
  if (absTol === null || relTol === null) return null;
  const externals = {};
  for (const key of ['special_judge_exe', 'interactor_data', 'generator_exe']) {
    const v = normalizeExternalExe(body[key], config.problemsDir);
    if (v === null) return null;
    externals[key] = v;
  }
  const sourceName = normalizeIoFileName(body.source_file_name);
  const interactorName = normalizeIoFileName(body.interactor_name);
  if (sourceName === null || interactorName === null) return null;
  return {
    compareMode, subtaskMode, answerExt, interactorCode, generatorCode, graderFiles,
    dependence, absTol, relTol, externals,
    sourceName: sourceName || '', interactorName: interactorName || '',
    io: resolveIoConfig(problemType, body.io_mode, ioIn, ioOut)
  };
}

router.post('/', requireAuth, requirePermission('problem.create'), (req, res) => {
  const { title, description, background, input_desc, output_desc, hint, time_limit, memory_limit, problem_type, input_file, output_file, real_number_tolerance, spj_code, allowed_languages, is_public, provider, sample_input, sample_output, difficulty, is_hidden } = req.body;
  if (!title) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'Title is required.' });
  }
  // D-M11: 拒绝超范围资源限制配置（与判题端硬上限一致）
  if (time_limit !== undefined && time_limit !== null && (!Number.isInteger(Number(time_limit)) || Number(time_limit) < 1 || Number(time_limit) > 10000)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'time_limit 必须在 1~10000 ms 之间。' });
  }
  if (memory_limit !== undefined && memory_limit !== null && (!Number.isInteger(Number(memory_limit)) || Number(memory_limit) < 1 || Number(memory_limit) > 1024)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'memory_limit 必须在 1~1024 MB 之间（判题端硬上限 1024MB）。' });
  }
  const newId = repo.findNextId('problems');
  const newTolerance = normalizeTolerance(real_number_tolerance);
  if (newTolerance === null) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'real_number_tolerance 必须是 {absolute, relative} 且为 0~1e9 的有限数值。' });
  }
  // R12-1: samples 数组存在时以首条双写旧字段, 全量入新表
  let samples = normalizeSamples(req.body.samples);
  if (samples === null && req.body.samples !== undefined) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'samples 必须为 [{input,output,note}] 数组。' });
  }
  const first = samples && samples[0] ? samples[0] : null;
  const pType = normalizeProblemType(problem_type);
  if (!pType) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'problem_type 非法。' });
  }
  // 文件 IO：file_io / self_interaction 必须带可写的纯文件名（缺省 in.txt / out.txt），其它题型按 io_mode 归一化
  const ioIn = normalizeIoFileName(input_file);
  const ioOut = normalizeIoFileName(output_file);
  if (ioIn === null || ioOut === null) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'input_file / output_file 必须是纯文件名（仅字母、数字、点、下划线、短横线，最长 64 字符）。' });
  }
  const cli = normalizeCliFields(req.body, pType, ioIn, ioOut);
  if (!cli) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '题目扩展字段非法（比较方式/子任务模式/容差/交互器/生成器/grader 或外部可执行文件路径）。' });
  }
  // 编译选项白名单：只接受枚举值（优化等级/标准版本/静态链接），拒绝任意编译参数
  const compileOpts = compileOptions.sanitize(req.body.compile_options);
  if (!compileOpts.ok) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: compileOpts.message });
  }
  repo.insertProblem({
    id: newId,
    title,
    description: description || '',
    background: background || '',
    input_desc: input_desc || '',
    output_desc: output_desc || '',
    hint: hint || '',
    time_limit: time_limit || 1000,
    memory_limit: memory_limit || 256,
    problem_type: pType,
    io_mode: cli.io.io_mode,
    input_file: cli.io.input_file,
    output_file: cli.io.output_file,
    compare_mode: cli.compareMode,
    real_number_tolerance: JSON.stringify(newTolerance || { absolute: 0.001, relative: 0.001 }),
    float_abs_tolerance: cli.absTol,
    float_rel_tolerance: cli.relTol,
    spj_code: spj_code || '',
    special_judge_exe: cli.externals.special_judge_exe,
    answer_file_extension: cli.answerExt,
    source_file_name: cli.sourceName,
    subtask_dependence: cli.dependence,
    interactor_code: cli.interactorCode,
    interactor_data: cli.externals.interactor_data,
    interactor_name: cli.interactorName,
    grader_files: cli.graderFiles,
    generator_code: cli.generatorCode,
    generator_exe: cli.externals.generator_exe,
    allowed_languages: JSON.stringify(allowed_languages || []),
    is_public: is_public !== undefined ? (is_public ? 1 : 0) : 1,
    provider: provider || '',
    created_by: req.user.id,
    sample_input: first ? first.input : (sample_input || ''),
    sample_output: first ? first.output : (sample_output || ''),
    subtask_mode: cli.subtaskMode,
    difficulty: difficulty !== undefined ? parseInt(difficulty) || 0 : 0,
    is_hidden: is_hidden !== undefined ? (is_hidden ? 1 : 0) : 0,
    compile_options: JSON.stringify(compileOpts.value)
  });
  if (samples && samples.length > 0) repo.replaceSamples(newId, samples);
  const problem = repo.getProblemById(newId);
  ojEventBus.postSync(CORE_EVENTS.PROBLEM_AFTER_CREATE, { problemId: newId, title: problem.title, userId: req.user.id });
  res.status(201).json(problem);
});

router.put('/:id', requireAuth, requirePermission('problem.edit'), (req, res) => {
  const problem = repo.getProblemById(req.params.id);
  if (!problem) {
    return sendNotFound(res, 'Problem not found.');
  }
  // 试卷内编程题只允许经试卷接口（exams.js）编辑，防止绕过试卷改题/改测试数据
  if (problem.exam_id) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '试卷内编程题请通过试卷编辑接口修改。' });
  }
  const inContest = repo.findContestProblem(problem.id);
  if (inContest) {
    return res.status(400).json({ code: 2, reason: 'ERR_INVALID_STATE', message: 'Cannot edit a problem that is part of a contest.' });
  }

  const fields = ['title', 'description', 'background', 'input_desc', 'output_desc', 'hint', 'time_limit', 'memory_limit', 'problem_type', 'io_mode', 'input_file', 'output_file', 'compare_mode', 'real_number_tolerance', 'float_abs_tolerance', 'float_rel_tolerance', 'spj_code', 'special_judge_exe', 'answer_file_extension', 'source_file_name', 'subtask_dependence', 'interactor_code', 'interactor_data', 'interactor_name', 'grader_files', 'generator_code', 'generator_exe', 'allowed_languages', 'is_public', 'provider', 'sample_input', 'sample_output', 'subtask_mode', 'difficulty', 'is_hidden', 'compile_options'];
  // 防御纵深：列名仅允许合法标识符，杜绝任何注入 SQL SET 子句的可能
  for (const field of fields) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(field)) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: `Invalid field: ${field}` });
    }
  }
  // D-M11: 更新时同样拒绝超范围资源限制
  const bodyTl = req.body.time_limit;
  const bodyMl = req.body.memory_limit;
  if (bodyTl !== undefined && bodyTl !== null && (!Number.isInteger(Number(bodyTl)) || Number(bodyTl) < 1 || Number(bodyTl) > 10000)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'time_limit 必须在 1~10000 ms 之间。' });
  }
  if (bodyMl !== undefined && bodyMl !== null && (!Number.isInteger(Number(bodyMl)) || Number(bodyMl) < 1 || Number(bodyMl) > 1024)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'memory_limit 必须在 1~1024 MB 之间（判题端硬上限 1024MB）。' });
  }
  const transformValue = (field, value) => {
    if (field === 'real_number_tolerance' || field === 'allowed_languages') return JSON.stringify(value);
    if (field === 'compile_options') return JSON.stringify(value);
    if (field === 'is_public' || field === 'is_hidden') return value ? 1 : 0;
    if (field === 'difficulty') return parseInt(value) || 0;
    return value;
  };
  // R12-1: samples 必须先校验再落库。原先放在 UPDATE 之后，
  // 一旦 samples 非法就返回 400，但其它字段已经提交 —— 客户端认为整次编辑失败，
  // 实际上题目已被改成一半（半次更新）。
  const samples = normalizeSamples(req.body.samples);
  if (samples === null && req.body.samples !== undefined) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'samples 必须为 [{input,output,note}] 数组。' });
  }
  if (req.body.real_number_tolerance !== undefined && req.body.real_number_tolerance !== null
      && normalizeTolerance(req.body.real_number_tolerance) === null) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'real_number_tolerance 必须是 {absolute, relative} 且为 0~1e9 的有限数值。' });
  }
  if (req.body.compile_options !== undefined) {
    const compileOpts = compileOptions.sanitize(req.body.compile_options);
    if (!compileOpts.ok) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: compileOpts.message });
    }
    req.body.compile_options = compileOpts.value;
  }
  // 文件 IO / 扩展字段：题型、io_mode、文件名或任一 CliJudge 字段变化时统一归一化
  const CLI_KEYS = ['io_mode', 'answer_file_extension', 'source_file_name', 'subtask_dependence', 'interactor_code', 'interactor_data', 'interactor_name', 'grader_files', 'generator_code', 'generator_exe', 'special_judge_exe', 'float_abs_tolerance', 'float_rel_tolerance'];
  const touchesCli = CLI_KEYS.some(k => req.body[k] !== undefined)
    || req.body.problem_type !== undefined || req.body.input_file !== undefined
    || req.body.output_file !== undefined || req.body.compare_mode !== undefined
    || req.body.subtask_mode !== undefined;
  if (touchesCli) {
    const effectiveType = req.body.problem_type !== undefined
      ? normalizeProblemType(req.body.problem_type)
      : problem.problem_type;
    if (!effectiveType) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'problem_type 非法。' });
    }
    const ioIn = normalizeIoFileName(req.body.input_file !== undefined ? req.body.input_file : problem.input_file);
    const ioOut = normalizeIoFileName(req.body.output_file !== undefined ? req.body.output_file : problem.output_file);
    if (ioIn === null || ioOut === null) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'input_file / output_file 必须是纯文件名（仅字母、数字、点、下划线、短横线，最长 64 字符）。' });
    }
    const body = { ...req.body };
    for (const key of CLI_KEYS) if (body[key] === undefined) body[key] = problem[key];
    body.compare_mode = req.body.compare_mode !== undefined ? req.body.compare_mode : problem.compare_mode;
    body.subtask_mode = req.body.subtask_mode !== undefined ? req.body.subtask_mode : problem.subtask_mode;
    body.io_mode = req.body.io_mode !== undefined ? req.body.io_mode : problem.io_mode;
    const cli = normalizeCliFields(body, effectiveType, ioIn, ioOut);
    if (!cli) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '题目扩展字段非法（比较方式/子任务模式/容差/交互器/生成器/grader 或外部可执行文件路径）。' });
    }
    req.body.problem_type = effectiveType;
    req.body.io_mode = cli.io.io_mode;
    req.body.input_file = cli.io.input_file;
    req.body.output_file = cli.io.output_file;
    req.body.compare_mode = cli.compareMode;
    req.body.subtask_mode = cli.subtaskMode;
    req.body.answer_file_extension = cli.answerExt;
    req.body.source_file_name = cli.sourceName;
    req.body.interactor_name = cli.interactorName;
    req.body.subtask_dependence = cli.dependence;
    req.body.interactor_code = cli.interactorCode;
    req.body.generator_code = cli.generatorCode;
    req.body.grader_files = cli.graderFiles;
    req.body.special_judge_exe = cli.externals.special_judge_exe;
    req.body.interactor_data = cli.externals.interactor_data;
    req.body.generator_exe = cli.externals.generator_exe;
    req.body.float_abs_tolerance = cli.absTol;
    req.body.float_rel_tolerance = cli.relTol;
  }
  const u = buildUpdates(fields.map(f => ({ key: f, value: req.body[f], transform: v => transformValue(f, v) })), { touchUpdatedAt: true });
  if (u.count === 0 && req.body.samples === undefined) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'No fields to update.' });
  }
  if (u.count > 0) {
    repo.updateProblem(problem.id, u);
  }
  // samples 数组存在即全量替换(含空数组=清空样例); 否则旧字段变化时同步回新表首条
  if (samples !== null) {
    repo.replaceSamples(problem.id, samples);
    // 同步旧字段到返回视图
    const first = samples[0] || { input: '', output: '' };
    repo.updateLegacySampleFields(problem.id, first.input, first.output);
  } else if (req.body.sample_input !== undefined || req.body.sample_output !== undefined) {
    const cur = repo.getLegacySampleFields(problem.id);
    repo.replaceSamples(problem.id, [{ input: cur.sample_input || '', output: cur.sample_output || '', note: '' }]);
  }

  const updated = repo.getProblemById(problem.id);
  ojEventBus.postSync(CORE_EVENTS.PROBLEM_AFTER_UPDATE, { problemId: problem.id, title: updated.title, userId: req.user.id });
  res.json(updated);
});

router.delete('/:id', requireAuth, requirePermission('problem.delete'), (req, res) => {
  const problem = repo.getProblemById(req.params.id);
  if (!problem) {
    return sendNotFound(res, 'Problem not found.');
  }
  // 试卷内编程题随试卷一起删除（exams.js 级联），禁止单独删
  if (problem.exam_id) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '试卷内编程题请通过试卷删除接口移除。' });
  }
  const inContest = repo.findContestProblem(problem.id);
  if (inContest) {
    return res.status(400).json({ code: 2, reason: 'ERR_INVALID_STATE', message: 'Cannot delete a problem that is part of a contest.' });
  }
  try {
    repo.deleteTestCases(problem.id);
    repo.deleteTestGroups(problem.id);
    repo.deleteSamples(problem.id);
    repo.deleteProblem(problem.id);
    // R11-?: 同步清理磁盘 testdata 目录，避免删题后残留孤儿目录
    const problemDir = path.join(config.problemsDir, String(problem.id));
    try {
      if (fs.existsSync(problemDir)) fs.rmSync(problemDir, { recursive: true, force: true });
    } catch (e) {
      logError('CRUD', `Failed to remove problem testdata dir for ${problem.id}:`, sanitizeLog(String(e.message || e)));
    }
    ojEventBus.postSync(CORE_EVENTS.PROBLEM_AFTER_DELETE, { problemId: problem.id, userId: req.user.id });
    res.json({ message: 'Problem deleted.' });
  } catch (e) {
    logError('CRUD', `Failed to delete problem ${problem.id}:`, sanitizeLog(String(e.message || e)));
    res.status(500).json({ code: 1, reason: 'ERR_INTERNAL', message: 'Failed to delete problem.' });
  }
});

// 题目重编号（admin/su）：将题目 id 改到指定的空位置。
// 需要同步所有引用 problem_id 的表 + 磁盘 testdata 目录，全在事务内完成。
// 使用 defer_foreign_keys 将外键校验推迟到 COMMIT（SQLite 3.23+，node:sqlite 自带新版）。
router.put('/:id/reindex', requireAuth, requirePermission('problem.reindex'), (req, res) => {
  const problem = repo.getProblemById(req.params.id);
  if (!problem) {
    return sendNotFound(res, 'Problem not found.');
  }
  // 试卷内编程题占用 EXAM_PROBLEM_ID_BASE 号段，不允许改到普通号段（反之亦然）
  if (problem.exam_id || Number(req.body.new_id) >= repo.EXAM_PROBLEM_ID_BASE) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '试卷内编程题与题库题目不可跨号段重编号。' });
  }
  const newId = Number(req.body.new_id);
  if (!Number.isInteger(newId) || newId < 1 || String(newId) !== String(req.body.new_id)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'new_id 必须是正整数。' });
  }
  if (newId === problem.id) {
    return res.status(400).json({ code: 2, reason: 'ERR_INVALID_STATE', message: '目标编号与当前编号相同。' });
  }
  // 目标编号必须为空位置（不能被其它题目占用）
  const clash = repo.getProblemId(newId);
  if (clash) {
    return res.status(400).json({ code: 2, reason: 'ERR_INVALID_STATE', message: `编号 ${newId} 已被占用。` });
  }

  // 磁盘 testdata 目录迁移
  const oldDir = path.join(config.problemsDir, String(problem.id));
  const newDir = path.join(config.problemsDir, String(newId));
  if (fs.existsSync(newDir)) {
    return res.status(409).json({ code: 2, reason: 'ERR_INVALID_STATE', message: `目标目录 ${newId} 已存在，无法迁移测试数据。` });
  }

  try {
    repo.rekeyProblem(problem.id, newId, oldDir, newDir);
  } catch (err) {
    logError('problems', 'reindex failed:', sanitizeLog(String(err && err.message || err)));
    return res.status(500).json({ code: 2, reason: 'ERR_INVALID_STATE', message: '重编号失败，请重试。' });
  }

  const updated = repo.getProblemById(newId);
  res.json({ ...updated, old_id: problem.id });
});

module.exports = router;
