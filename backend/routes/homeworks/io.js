// routes/homeworks/io.js —— 作业包导入 / 导出
// 作业包格式（version 1）：
// { version, type: 'noldoj-homework', homework: {...}, questions: [...] }
// 编程题可内嵌题目包（questions[].problem），导入时重建为新题目并自动关联。
const express = require('express');
const fs = require('fs');
const { requireAuth, requirePermission } = require('../../middleware/auth');
const { upload } = require('../problems/helpers');
const { buildProblemBundle, importProblemBundle, BundleError } = require('../problems/bundle');
const { normalizeHomeworkTime, validateHomeworkWindow } = require('../../utils/homeworkWindow');
const { logError } = require('../../utils/logger');
const { sanitizeLog } = require('../../utils/securityHelpers');
const { sendNotFound } = require('../../utils/apiErrors');
const repo = require('../../repositories/homeworks');
const { normalizeQuestions } = require('./crud');

const router = express.Router();

function cleanupTemp(file) {
  try {
    if (file && fs.existsSync(file.path)) fs.unlinkSync(file.path);
  } catch {
    // 临时上传文件清理尽力而为
  }
}

function parseOptions(value) {
  try {
    const o = typeof value === 'string' ? JSON.parse(value || '[]') : (value || []);
    return Array.isArray(o) ? o : [];
  } catch {
    return [];
  }
}

// 导出作业包（编程题内嵌题目包），需要 homework.manage
// GET /api/v1/homeworks/:id/export
router.get('/:id/export', requireAuth, requirePermission('homework.manage'), (req, res) => {
  const hw = repo.getHomework(req.params.id);
  if (!hw) {
    return sendNotFound(res, 'Homework not found.');
  }
  const questions = repo.listQuestionsRaw(hw.id).map(q => {
    const out = {
      question_type: q.question_type,
      title: q.title,
      options: parseOptions(q.options),
      correct_answer: q.correct_answer || '',
      score: Number(q.score) || 0,
      sort_order: q.sort_order,
      is_subjective: !!q.is_subjective,
      max_submissions: q.max_submissions || 0
    };
    if (q.question_type === 'program' && q.problem_id) {
      out.problem_id = q.problem_id;
      out.problem = buildProblemBundle(q.problem_id);
    }
    return out;
  });
  const bundle = {
    version: 1,
    type: 'noldoj-homework',
    exported_at: new Date().toISOString().replace(/\.\d{3}Z$/, ''),
    homework: {
      title: hw.title,
      description: hw.description || '',
      start_time: hw.start_time,
      end_time: hw.end_time,
      pass_score: Number(hw.pass_score) || 0,
      is_public: !!hw.is_public,
      is_hidden: !!hw.is_hidden,
      visibility: hw.visibility || 'public',
      leaderboard_enabled: !!hw.leaderboard_enabled,
      stats_public: !!hw.stats_public
    },
    questions
  };
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="homework_${hw.id}.json"`);
  res.json(bundle);
});

// 导入作业包，需要 homework.manage
// POST /api/v1/homeworks/import  multipart file=homework_xxx.json
router.post('/import', requireAuth, requirePermission('homework.manage'), upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'No file uploaded.' });
  }
  try {
    const fname = String(req.file.originalname || '').toLowerCase();
    if (!fname.endsWith('.json')) {
      throw new BundleError('仅支持 .json 作业包文件。');
    }
    const bundle = JSON.parse(fs.readFileSync(req.file.path, 'utf8'));
    const h = bundle && bundle.homework;
    if (!h || !String(h.title || '').trim()) {
      throw new BundleError('作业包缺少 homework.title。');
    }
    const start = normalizeHomeworkTime(h.start_time);
    const end = normalizeHomeworkTime(h.end_time);
    validateHomeworkWindow(start, end);
    const questions = Array.isArray(bundle.questions) ? bundle.questions : [];

    // 编程题若内嵌题目包，先重建题目，再把 problem_id 指向新题目
    for (let i = 0; i < questions.length; i += 1) {
      const q = questions[i] || {};
      if (q.question_type !== 'program') continue;
      if (!q.problem) continue;
      let created;
      try {
        created = importProblemBundle(q.problem, req.user.id);
      } catch (e) {
        const reason = e instanceof BundleError ? e.message : String(e.message || e);
        throw new BundleError(`第 ${i + 1} 题关联题目导入失败：${reason}`);
      }
      q.problem_id = created.id;
    }

    const normalized = normalizeQuestions(questions);
    const id = repo.createHomeworkWithQuestions({
      homework: {
        title: String(h.title).trim(),
        description: h.description || '',
        pass_score: h.pass_score,
        is_public: h.is_public,
        is_hidden: h.is_hidden,
        leaderboard_enabled: h.leaderboard_enabled,
        stats_public: h.stats_public
      },
      start,
      end,
      creatorId: req.user.id,
      questions: normalized
    });
    if (h.visibility === 'groups') repo.setVisibility(id, 'groups');
    cleanupTemp(req.file);
    res.status(201).json({
      message: `导入成功：作业 ID ${id}，共 ${questions.length} 题`,
      homework: repo.getHomework(id)
    });
  } catch (err) {
    logError('HOMEWORK_IO', 'Import homework error:', sanitizeLog(String(err.message || err)));
    cleanupTemp(req.file);
    const message = err instanceof BundleError ? err.message : `导入失败: ${err.message}`;
    res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message });
  }
});

module.exports = router;
