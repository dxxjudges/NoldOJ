// routes/exams/io.js —— 试卷包导入 / 导出
// 试卷包格式（version 1）：
// { version, type: 'noldoj-exam', exam: {...}, questions: [...] }
// 编程题以内联 problem 配置 + testcases 携带，导入时由 examsRepo 重建内部题目与测试点。
const express = require('express');
const fs = require('fs');
const { requireAuth, requirePermission } = require('../../middleware/auth');
const { upload } = require('../problems/helpers');
const { normalizeProgramQuestion } = require('./questions');
const { clampInt } = require('./helpers');
const { normalizeExamTime, validateExamWindow } = require('../../utils/examWindow');
const { logError } = require('../../utils/logger');
const { sanitizeLog } = require('../../utils/securityHelpers');
const { sendNotFound } = require('../../utils/apiErrors');
const repo = require('../../repositories/exams');

const router = express.Router();

function cleanupTemp(file) {
  try {
    if (file && fs.existsSync(file.path)) file.unlinkSync(file.path);
  } catch {
    // 临时上传文件清理尽力而为
  }
}

function parseJson(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

// 编程题导出：内部题目配置 + 内联测试点（与 normalizeProgramQuestion 的入参结构一致）
function buildProgramPayload(problemId) {
  const problem = problemId ? repo.getProblem(problemId) : null;
  if (!problem) return null;
  const testcases = repo.listProgramTestcases(problemId).map(tc => ({
    input: tc.input || '',
    output: tc.output || '',
    score: Number(tc.score) || 0,
    subtask: tc.subtask || ''
  }));
  return {
    description: problem.description || '',
    background: problem.background || '',
    input_desc: problem.input_desc || '',
    output_desc: problem.output_desc || '',
    hint: problem.hint || '',
    time_limit: problem.time_limit || 1000,
    memory_limit: problem.memory_limit || 256,
    allowed_languages: parseJson(problem.allowed_languages, []),
    testcases
  };
}

// 导出试卷包，需要 exam.manage
// GET /api/v1/exams/:id/export
router.get('/:id/export', requireAuth, requirePermission('exam.manage'), (req, res) => {
  const exam = repo.getExam(req.params.id);
  if (!exam) {
    return sendNotFound(res, 'Exam not found.');
  }
  const questions = repo.listExamQuestionsRaw(exam.id).map(q => {
    const out = {
      question_type: q.question_type,
      title: q.title,
      options: parseJson(q.options, []),
      correct_answer: q.correct_answer || '',
      score: Number(q.score) || 0,
      sort_order: q.sort_order,
      is_subjective: !!q.is_subjective,
      ai_grading_prompt: q.ai_grading_prompt || ''
    };
    if (q.question_type === 'program') {
      out.problem_id = q.problem_id;
      out.problem = buildProgramPayload(q.problem_id);
    }
    return out;
  });
  const bundle = {
    version: 1,
    type: 'noldoj-exam',
    exported_at: new Date().toISOString().replace(/\.\d{3}Z$/, ''),
    exam: {
      title: exam.title,
      description: exam.description || '',
      time_limit: exam.time_limit || 0,
      pass_score: Number(exam.pass_score) || 0,
      max_attempts: exam.max_attempts === undefined ? 1 : exam.max_attempts,
      show_answer: !!exam.show_answer,
      is_public: !!exam.is_public,
      is_hidden: !!exam.is_hidden,
      visibility: exam.visibility || 'public',
      allow_ai_grading: !!exam.allow_ai_grading,
      start_time: exam.start_time,
      end_time: exam.end_time,
      freeze_minutes: exam.freeze_minutes || 0,
      leaderboard_enabled: !!exam.leaderboard_enabled,
      leaderboard_view_incomplete: !!exam.leaderboard_view_incomplete,
      stats_public: !!exam.stats_public,
      is_survey: !!exam.is_survey,
      is_anonymous: !!exam.is_anonymous
    },
    questions
  };
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="exam_${exam.id}.json"`);
  res.json(bundle);
});

// 导入试卷包，需要 exam.manage
// POST /api/v1/exams/import  multipart file=exam_xxx.json
router.post('/import', requireAuth, requirePermission('exam.manage'), upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'No file uploaded.' });
  }
  try {
    const fname = String(req.file.originalname || '').toLowerCase();
    if (!fname.endsWith('.json')) {
      throw new Error('仅支持 .json 试卷包文件。');
    }
    const bundle = JSON.parse(fs.readFileSync(req.file.path, 'utf8'));
    const e = bundle && bundle.exam;
    if (!e || !String(e.title || '').trim()) {
      throw new Error('试卷包缺少 exam.title。');
    }
    const questions = Array.isArray(bundle.questions) ? bundle.questions : [];
    const survey = !!e.is_survey;
    if (survey && questions.some(q => q && q.question_type === 'program')) {
      throw new Error('问卷模式不支持编程题（不判分）。');
    }

    let start;
    let end;
    try {
      start = normalizeExamTime(e.start_time);
      end = normalizeExamTime(e.end_time);
      validateExamWindow(start, end);
    } catch (err) {
      throw new Error(err.message, { cause: err });
    }

    // 编程题预解析（与创建接口一致），避免建出半套试卷
    const normalizedQuestions = questions.map(q => (q && q.question_type === 'program') ? normalizeProgramQuestion(q) : q);

    const examId = repo.createExamWithQuestions({
      exam: {
        title: String(e.title).trim(),
        description: e.description || '',
        time_limit: e.time_limit,
        pass_score: e.pass_score,
        max_attempts: e.max_attempts,
        show_answer: e.show_answer,
        is_public: e.is_public,
        is_hidden: e.is_hidden,
        allow_ai_grading: e.allow_ai_grading,
        leaderboard_enabled: e.leaderboard_enabled,
        leaderboard_view_incomplete: e.leaderboard_view_incomplete,
        stats_public: e.stats_public,
        is_survey: survey,
        is_anonymous: e.is_anonymous
      },
      start,
      end,
      freezeMinutes: clampInt(e.freeze_minutes, 0, 10080, 0),
      creatorId: req.user.id,
      questions: normalizedQuestions
    });
    if (e.visibility === 'groups') repo.setVisibility(examId, 'groups');
    cleanupTemp(req.file);
    res.status(201).json({
      message: `导入成功：试卷 ID ${examId}，共 ${questions.length} 题`,
      exam: repo.getExam(examId)
    });
  } catch (err) {
    logError('EXAM_IO', 'Import exam error:', sanitizeLog(String(err.message || err)));
    cleanupTemp(req.file);
    res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: `导入失败: ${err.message}` });
  }
});

module.exports = router;
