// routes/problems/extras.js —— 讨论、查重、AI 测试点、导入导出等辅助路由
const express = require('express');
const path = require('path');
const fs = require('fs');
const AdmZip = require('adm-zip');
const { requireAuth, requirePermission, optionalAuth } = require('../../middleware/auth');
const { parsePageLimit } = require('../../utils/pagination');
// 题目可见性校验与提交接口共用（原为本文件私有，导致 POST /submissions 绕过校验）
const { problemVisibilityError } = require('../../utils/visibility');
const { visibilityDeniedMessage, canView } = require('../_visibility');
const { sanitizeLog } = require('../../utils/securityHelpers');
const { truncateForAi } = require('../../utils/aiContext');
const { createRateLimit } = require('../../middleware/ratelimit');
const config = require('../../config/config');
const db = require('../../database/db');
const { aiEnabled, aiChatJSON } = require('../../services/aiClient');
const repo = require('../../repositories/problems');
const { upload, normalizeSamples, normalizeTolerance, normalizeIoFileName,
  normalizeProblemType, normalizeCompareMode, normalizeSubtaskMode, resolveIoConfig,
  normalizeAnswerExt, normalizeEmbeddedCode, normalizeGraderFiles,
  normalizeSubtaskDependence, normalizeFloatTolerance } = require('./helpers');
const { logError } = require('../../utils/logger');

// R9-3: 查重任务创建限流（每分钟最多 10 次），防并发堆积耗尽 CPU
const plagiarismRateLimit = createRateLimit({ windowMs: 60000, max: 10 });
// 10.3: AI 测试点生成是昂贵操作（8192 tokens / 90s），限流防资源耗尽
const aiTestdataRateLimit = createRateLimit({ windowMs: 60000, max: 5 });
// 第 15 项：AI 出题限流（另有每日配额兜底，允许略高的瞬时上限便于连续预览）
const aiGenerateRateLimit = createRateLimit({ windowMs: 60000, max: 10 });

const { sendNotFound, sendForbidden } = require('../../utils/apiErrors');

const router = express.Router();

// 功能8：题目讨论列表
router.get('/:id/discussions', optionalAuth, (req, res) => {
  const { page = 1, size = 20 } = req.query;
  const { page: pageNum, limit: sizeNum, offset } = parsePageLimit(page, size, 20, 50);
  const problem = repo.getProblemById(req.params.id);
  if (!problem) {
    return sendNotFound(res, 'Problem not found.');
  }
  // R10-2: 隐藏题/非公开题不可见性校验，与 GET /:id 保持一致
  const verr = problemVisibilityError(problem, req);
  if (verr) {
    return res.status(403).json(verr);
  }
  // 实体可见性（用户组）：讨论列表与详情页同口径，避免组内题被旁路枚举
  if (!canView(req, 'problem', problem.id)) {
    return sendForbidden(res, visibilityDeniedMessage('problem'));
  }
  const total = repo.countDiscussions(req.params.id);
  const items = repo.listDiscussions(req.params.id, sizeNum, offset);
  res.json({ total, page: pageNum, size: sizeNum, discussions: items });
});

// 功能10：发起查重（admin/teacher，异步）
// POST /api/v1/problems/:id/plagiarism-check  返回 {task_id}
router.post('/:id/plagiarism-check', requireAuth, requirePermission('plagiarism.manage'), plagiarismRateLimit, (req, res) => {
  const problem = repo.getProblemId(req.params.id);
  if (!problem) {
    return sendNotFound(res, 'Problem not found.');
  }
  const { createTask } = require('../../services/plagiarism');
  // 第 32 项：normalize=true 时忽略变量名/数字字面量差异
  const normalize = req.body && (req.body.normalize === true || req.body.normalize === 1 || req.body.normalize === 'true');
  const taskId = createTask(parseInt(req.params.id), req.user.id, { normalize });
  res.status(202).json({ task_id: taskId, normalize: !!normalize, message: 'Plagiarism check started.' });
});

// 功能10：获取题目最近一次查重报告
// GET /api/v1/problems/:id/plagiarism-report
router.get('/:id/plagiarism-report', requireAuth, requirePermission('plagiarism.manage'), (req, res) => {
  const { getLatestTaskForProblem } = require('../../services/plagiarism');
  const task = getLatestTaskForProblem(parseInt(req.params.id));
  if (!task) {
    return sendNotFound(res, 'No plagiarism task found for this problem.');
  }
  res.json(task);
});

// 功能12：AI 智能测试点生成器（teacher+）
// POST /api/v1/problems/:id/ai-testdata
// body: { samples: 3, edge_cases: 3 }  生成普通样例 + 边界测试点并写入 test_cases
router.post('/:id/ai-testdata', requireAuth, requirePermission('problem.testdata'), aiTestdataRateLimit, async (req, res) => {
  const problem = repo.getProblemById(req.params.id);
  if (!problem) {
    return sendNotFound(res, 'Problem not found.');
  }
  const { resolveAiFeatureConfig } = require('../../services/aiSettings');
  const testdataCfg = resolveAiFeatureConfig('testdata', { problemId: problem.id });
  if (testdataCfg.explicitDisabled) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: '此题目已禁用 AI 测试数据生成。' });
  }
  if (!aiEnabled(testdataCfg)) {
    return res.status(503).json({ code: 2, reason: 'ERR_INVALID_STATE', message: 'AI 服务未启用，请先在 config/ai.txt 或该题目的 AI 设置中启用。' });
  }
  // 每日配额（第 33 项）：生成测试点前预留一次用量
  const quota = require('../../services/aiQuota');
  const quotaResult = quota.reserve(req.user.id, 'testdata');
  if (!quotaResult.allowed) {
    return quota.sendExceeded(res, quotaResult);
  }
  const samples = Math.min(Math.max(parseInt(req.body.samples) || 3, 1), 10);
  const edgeCases = Math.min(Math.max(parseInt(req.body.edge_cases) || 3, 0), 10);

  const prompt = `你是一位出题专家。请根据下面的题目信息，生成用于在线判题（OJ）的测试点。
题目信息：
- 标题: ${truncateForAi(problem.title, 300)}
- 描述: ${truncateForAi(problem.description, 8000)}
- 输入格式: ${truncateForAi(problem.input_desc, 2000)}
- 输出格式: ${truncateForAi(problem.output_desc, 2000)}
- 数据范围/提示: ${truncateForAi(problem.hint, 2000)}

要求：
1. 生成 ${samples} 组普通样例（覆盖常规输入）和 ${edgeCases} 组边界测试点（如最小/最大数据、空输入、重复元素、极端情况、可能导致整数溢出的边界等）。
2. 每个测试点包含 input 与 expected_output 两个字段，使用与题目描述一致的输入输出格式。
3. 输入与输出都用纯文本，多行用 \\n 分隔。
4. 只输出一个 JSON 对象，不要包含任何其他文字：
{"test_cases": [{"name": "case1", "input": "...", "expected_output": "..."}]}`;

  try {
    const result = await aiChatJSON(prompt, `请为这道题生成测试点。`, { cfg: testdataCfg, numPredict: 8192, timeoutMs: 90000 });
    const cases = Array.isArray(result.test_cases) ? result.test_cases : [];
    if (cases.length === 0) {
      return res.status(500).json({ code: 2, reason: 'ERR_INVALID_STATE', message: 'AI 未返回有效测试点，请重试。' });
    }
    const problemDir = path.join(config.problemsDir, String(problem.id));
    fs.mkdirSync(problemDir, { recursive: true });
    let order = repo.getMaxSortOrder(problem.id);
    let count = 0;
    const saved = [];
    for (const tc of cases) {
      const name = String(tc.name || `ai_${count + 1}`).replace(/[<>:"/\\|?*]/g, '_').slice(0, 50);
      const input = String(tc.input ?? '').replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trimEnd() + '\n';
      const output = String(tc.expected_output ?? '').replace(/\\n/g, '\n').replace(/\r\n/g, '\n').trimEnd() + '\n';
      order++;
      repo.insertTestCaseText(problem.id, input, output, order);
      // 同时写入磁盘文件（与 ZIP 导入一致，便于人工查看/复用）
      try {
        fs.writeFileSync(path.join(problemDir, `${name}.in`), input, 'utf8');
        fs.writeFileSync(path.join(problemDir, `${name}.out`), output, 'utf8');
      } catch {
        // 磁盘副本尽力而为：测试点已入库，缺文件不影响判题（判题读库）
      }
      count++;
      saved.push(name);
    }
    res.json({ message: `AI 生成 ${count} 个测试点并已保存。`, count, cases: saved });
  } catch (err) {
    logError('EXTRAS', `AI testdata error for problem ${problem.id}:`, sanitizeLog(String(err.message || err)));
    res.status(502).json({ code: 2, reason: 'ERR_INVALID_STATE', message: 'AI 测试点生成失败，请检查 AI 服务是否可用。' });
  }
});

// 第 12 项：题目知识点打标
// GET 公开（与题目详情同口径做可见性校验），PUT 需 problem.edit
function listProblemKnowledgePoints(problemId) {
  return db.prepare(`
    SELECT kp.id, kp.name, kp.description, kp.parent_id
    FROM problem_knowledge_points pk
    JOIN knowledge_points kp ON kp.id = pk.knowledge_point_id
    WHERE pk.problem_id = ?
    ORDER BY kp.name COLLATE NOCASE ASC, kp.id ASC
  `).all(Number(problemId));
}

router.get('/:id/knowledge-points', optionalAuth, (req, res) => {
  const problem = repo.getProblemById(req.params.id);
  if (!problem) {
    return sendNotFound(res, 'Problem not found.');
  }
  const verr = problemVisibilityError(problem, req);
  if (verr) {
    return res.status(403).json(verr);
  }
  if (!canView(req, 'problem', problem.id)) {
    return sendForbidden(res, visibilityDeniedMessage('problem'));
  }
  res.json({ problem_id: problem.id, knowledge_points: listProblemKnowledgePoints(problem.id) });
});

router.put('/:id/knowledge-points', requireAuth, requirePermission('problem.edit'), (req, res) => {
  const problem = repo.getProblemById(req.params.id);
  if (!problem) {
    return sendNotFound(res, 'Problem not found.');
  }
  const raw = req.body && req.body.knowledge_point_ids;
  if (!Array.isArray(raw)) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'knowledge_point_ids 必须为数组。' });
  }
  const ids = Array.from(new Set(raw.map(v => parseInt(v, 10)).filter(n => Number.isInteger(n) && n > 0)));
  if (ids.length > 0) {
    const placeholders = ids.map(() => '?').join(',');
    const found = db.prepare(`SELECT id FROM knowledge_points WHERE id IN (${placeholders})`).all(...ids);
    if (found.length !== ids.length) {
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '存在无效的知识点 ID。' });
    }
  }
  db.prepare('DELETE FROM problem_knowledge_points WHERE problem_id = ?').run(problem.id);
  const insert = db.prepare('INSERT OR IGNORE INTO problem_knowledge_points (problem_id, knowledge_point_id) VALUES (?, ?)');
  for (const id of ids) insert.run(problem.id, id);
  res.json({ problem_id: problem.id, knowledge_points: listProblemKnowledgePoints(problem.id) });
});

// 第 15 项：AI 出题（teacher+）
// POST /api/v1/problems/ai-generate
// body: { topic, difficulty=3, problem_type='traditional', count=1, create=false }
// 返回生成的题目草稿；create=true 时直接落库并返回 problem_ids。
router.post('/ai-generate', requireAuth, requirePermission('problem.create'), aiGenerateRateLimit, async (req, res) => {
  const { resolveAiFeatureConfig } = require('../../services/aiSettings');
  const genCfg = resolveAiFeatureConfig('generate', {});
  if (!aiEnabled(genCfg)) {
    return res.status(503).json({ code: 2, reason: 'ERR_INVALID_STATE', message: 'AI 出题服务未启用，请先在 config/ai.txt 中配置 GENERATE_ENABLED=true。' });
  }
  const topic = truncateForAi(String(req.body.topic || '').trim(), 2000);
  if (!topic) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'topic 不能为空。' });
  }
  const difficulty = Math.min(5, Math.max(1, parseInt(req.body.difficulty, 10) || 3));
  const count = Math.min(3, Math.max(1, parseInt(req.body.count, 10) || 1));
  const pType = normalizeProblemType(req.body.problem_type || 'traditional');
  if (!pType) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'problem_type 非法。' });
  }
  const create = req.body.create === true || req.body.create === 1 || req.body.create === 'true';

  // 每日配额（第 33 项）
  const quota = require('../../services/aiQuota');
  const q = quota.reserve(req.user.id, 'generate');
  if (!q.allowed) {
    return quota.sendExceeded(res, q);
  }

  const prompt = `你是一位经验丰富的算法竞赛出题人。请围绕主题「${topic}」生成 ${count} 道难度为 ${difficulty}（1 最易，5 最难）的题目草稿。
要求：
1. 题面完整：包含背景/描述、输入格式、输出格式、数据范围与提示。
2. 每道题给出 1-2 组样例（input/output 必须严格匹配格式，纯文本，多行用 \\n 分隔）。
3. 只输出一个 JSON 对象，不要输出任何解释文字：
{"problems":[{"title":"...","description":"...","input_desc":"...","output_desc":"...","hint":"...","samples":[{"input":"...","output":"..."}],"tags":["动态规划"]}]}`;

  try {
    const result = await aiChatJSON(prompt, `请生成 ${count} 道关于「${topic}」的题目草稿。`, { cfg: genCfg, numPredict: 8192, timeoutMs: 120000 });
    const raw = Array.isArray(result.problems) ? result.problems : [];
    const drafts = raw.slice(0, count).map((p, i) => {
      const samples = (Array.isArray(p.samples) ? p.samples : [])
        .slice(0, 5)
        .map(s => ({
          input: String((s && s.input) ?? '').replace(/\\n/g, '\n').slice(0, 10000),
          output: String((s && s.output) ?? '').replace(/\\n/g, '\n').slice(0, 10000),
          note: ''
        }));
      return {
        title: String(p.title || `AI 生成题目 ${i + 1}`).trim().slice(0, 200),
        description: String(p.description || '').slice(0, 20000),
        input_desc: String(p.input_desc || '').slice(0, 5000),
        output_desc: String(p.output_desc || '').slice(0, 5000),
        hint: String(p.hint || '').slice(0, 5000),
        tags: (Array.isArray(p.tags) ? p.tags : []).slice(0, 10).map(t => String(t).slice(0, 32)),
        samples
      };
    });
    if (drafts.length === 0) {
      return res.status(502).json({ code: 2, reason: 'ERR_INVALID_STATE', message: 'AI 未返回有效题目，请调整主题后重试。' });
    }

    if (!create) {
      return res.json({ created: false, drafts });
    }

    const problemIds = [];
    for (const d of drafts) {
      const newId = repo.findNextId('problems');
      const first = d.samples[0] || { input: '', output: '' };
      repo.insertProblem({
        id: newId,
        title: d.title,
        description: d.description,
        background: '',
        input_desc: d.input_desc,
        output_desc: d.output_desc,
        hint: d.hint,
        time_limit: 1000,
        memory_limit: 256,
        problem_type: pType,
        io_mode: 'stdio',
        input_file: '',
        output_file: '',
        compare_mode: 'text_strict',
        real_number_tolerance: JSON.stringify({ absolute: 0.001, relative: 0.001 }),
        spj_code: '',
        allowed_languages: JSON.stringify([]),
        is_public: 1,
        provider: 'AI 生成',
        created_by: req.user.id,
        sample_input: first.input,
        sample_output: first.output,
        subtask_mode: 'simple',
        difficulty,
        is_hidden: 1
      });
      if (d.samples.length > 0) repo.replaceSamples(newId, d.samples);
      problemIds.push(newId);
    }
    return res.status(201).json({ created: true, problem_ids: problemIds, drafts });
  } catch (err) {
    logError('EXTRAS', 'AI generate error:', sanitizeLog(String(err.message || err)));
    res.status(502).json({ code: 2, reason: 'ERR_INVALID_STATE', message: 'AI 出题失败，请检查 AI 服务是否可用。' });
  }
});

// ── CliJudge 导入导出兼容 ───────────────────────────────────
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

// 功能14：导出题目（JSON/ZIP，teacher+）
// GET /api/v1/problems/:id/export?format=json|zip
// 导出结构以 CliJudge 为准：{version, exported_at, problem, test_cases}；
// ZIP 额外提供 testdata/case_N.in|.out 并把测试点改成文件引用。
router.get('/:id/export', requireAuth, requirePermission('problem.export'), (req, res) => {
  const problem = repo.getProblemById(req.params.id);
  if (!problem) {
    return sendNotFound(res, 'Problem not found.');
  }
  const format = (req.query.format || 'zip').toLowerCase();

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

  const bundle = {
    version: 1,
    exported_at: new Date().toISOString().replace(/\.\d{3}Z$/, ''),
    problem: problemOut,
    test_cases: casesOut,
    // NoldOJ 扩展：分组/标签/分类（CliJudge 忽略未知顶层字段）
    test_groups: testGroups,
    tags,
    categories
  };

  if (format === 'json') {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename="problem_${problem.id}.json"`);
    return res.json(bundle);
  }

  // ZIP 模式：problem.json + testdata/case_N.in|.out，测试点改为文件引用
  fs.mkdirSync(problemDir, { recursive: true });
  const zip = new AdmZip();
  const zipBundle = {
    ...bundle,
    test_cases: casesOut.map((tc) => {
      const copy = { ...tc };
      const input = copy.input_data || '';
      const output = copy.output_data || '';
      delete copy.input_data;
      delete copy.output_data;
      copy.input_file = `testdata/${tc.name}.in`;
      copy.output_file = `testdata/${tc.name}.out`;
      zip.addFile(`testdata/${tc.name}.in`, Buffer.from(input, 'utf8'));
      zip.addFile(`testdata/${tc.name}.out`, Buffer.from(output, 'utf8'));
      return copy;
    })
  };
  zip.addFile('problem.json', Buffer.from(JSON.stringify(zipBundle, null, 2), 'utf8'));
  const buf = zip.toBuffer();
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="problem_${problem.id}.zip"`);
  res.send(buf);
});

// 功能15：导入题目（JSON 或 ZIP，teacher+）
// POST /api/v1/problems/import  multipart file=problem.json|problem.zip
router.post('/import', requireAuth, requirePermission('problem.create'), upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'No file uploaded.' });
  }
  const cleanup = () => {
    try {
      if (req.file && fs.existsSync(req.file.path)) fs.unlinkSync(req.file.path);
    } catch {
      // 临时上传文件清理尽力而为
    }
  };
  try {
    const fname = req.file.originalname.toLowerCase();
    let bundle;
    if (fname.endsWith('.zip')) {
      const zip = new AdmZip(req.file.path);
      // Zip Bomb 防御：限制条目数与解压总大小（与 testdata-zip 一致，D-M6）
      const entries = zip.getEntries();
      const MAX_IMPORT_ENTRIES = 2000;
      const MAX_IMPORT_TOTAL_BYTES = 200 * 1024 * 1024;
      let totalBytes = 0;
      for (const e of entries) {
        if (e.isDirectory) continue;
        totalBytes += e.header.size;
        if (entries.length > MAX_IMPORT_ENTRIES || totalBytes > MAX_IMPORT_TOTAL_BYTES) {
          cleanup();
          return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'ZIP 文件过大或条目过多。' });
        }
      }
      const entry = entries.find(e => !e.isDirectory && e.entryName.replace(/\\/g, '/').split('/').pop() === 'problem.json');
      if (!entry) {
        cleanup();
        return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'ZIP 中缺少 problem.json。' });
      }
      bundle = JSON.parse(entry.getData().toString('utf8'));
      if (bundle && bundle.problem) {
        // 按测试点 input_file/output_file 引用回读 ZIP 内文件（与 CliJudge ZIP 导入一致）
        const entryMap = new Map();
        for (const e of entries) {
          if (!e.isDirectory) entryMap.set(e.entryName.replace(/\\/g, '/'), e);
        }
        for (const tc of bundle.test_cases || []) {
          if (!tc.input_data && tc.input_file) {
            const ref = String(tc.input_file).replace(/\\/g, '/');
            const e = entryMap.get(ref);
            if (!e) {
              cleanup();
              return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: `ZIP 中缺少测试点文件: ${ref}` });
            }
            tc.input_data = e.getData().toString('utf8');
            delete tc.input_file;
          }
          if (!tc.output_data && tc.output_file) {
            const ref = String(tc.output_file).replace(/\\/g, '/');
            const e = entryMap.get(ref);
            if (!e) {
              cleanup();
              return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: `ZIP 中缺少测试点文件: ${ref}` });
            }
            tc.output_data = e.getData().toString('utf8');
            delete tc.output_file;
          }
        }
      }
    } else if (fname.endsWith('.json') || fname.endsWith('.json.gz')) {
      bundle = JSON.parse(fs.readFileSync(req.file.path, 'utf8'));
    } else {
      cleanup();
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '仅支持 .zip 或 .json 文件。' });
    }

    if (!bundle || !bundle.problem || !bundle.problem.title) {
      cleanup();
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '文件内容缺少 problem.title。' });
    }
    const p = bundle.problem;
    // 导入包是任意 JSON：容差/资源限制原样落库会把判题口径放空或撑爆判题线程
    const importTolerance = normalizeTolerance(p.real_number_tolerance);
    if (importTolerance === null) {
      cleanup();
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'problem.real_number_tolerance 非法。' });
    }
    const importTl = Math.min(10000, Math.max(1, Number(p.time_limit) || 1000));
    const importMl = Math.min(1024, Math.max(1, Number(p.memory_limit) || 256));
    const importIoIn = normalizeIoFileName(p.input_file);
    const importIoOut = normalizeIoFileName(p.output_file);
    if (importIoIn === null || importIoOut === null) {
      cleanup();
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'problem.input_file / problem.output_file 必须是纯文件名。' });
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
      cleanup();
      return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: '导入包中的题型/比较方式/子任务模式/容差/交互器/生成器/grader 字段非法。' });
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
      created_by: req.user.id,
      sample_input: p.sample_input || '',
      sample_output: p.sample_output || '',
      subtask_mode: pSubtask,
      difficulty: p.difficulty !== undefined ? parseInt(p.difficulty) || 0 : 0,
      is_hidden: p.is_hidden !== undefined ? (p.is_hidden ? 1 : 0) : 0
    });

    // 写入分组（先建分组，便于 test_cases 的 group_id 重映射到新 id，D-M8）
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

    // R12-1: 导入多样例(Array.isArray 校验; 旧格式无 samples 字段则跳过, 旧字段已随 INSERT 写入)
    const importSamples = normalizeSamples(p.samples);
    if (importSamples && importSamples.length > 0) repo.replaceSamples(newId, importSamples);

    // 写入测试点
    // 文件引用消毒：仅允许纯文件名（无分隔符/..），避免穿越 problems 目录（D-H2/D-M8）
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

    const created = repo.getProblemById(newId);
    cleanup();
    res.status(201).json({ message: `导入成功，新题目 ID: ${newId}`, problem: created });
  } catch (err) {
    logError('EXTRAS', 'Import problem error:', sanitizeLog(String(err.message || err)));
    cleanup();
    res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: `导入失败: ${err.message}` });
  }
});

module.exports = router;
