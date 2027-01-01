// routes/exams/stats.js —— 试卷数据统计（教师始终可看；stats_public=1 时学生可看）
// 口径与排行榜一致：仅学生（role='user'）计入；每人取最佳一次尝试；封榜期间只统计封榜前交卷。
// 仅输出聚合数据，不下发任何个人成绩/答案，避免借统计页泄露排名细节。
const express = require('express');
const { optionalAuth, requireAuth, requireAnyPermission } = require('../../middleware/auth');
const { createRateLimit } = require('../../middleware/ratelimit');
const { resolveFreeze, toSqliteUtc } = require('../../utils/examWindow');
const { pickBestAttempts } = require('../../utils/standings');
const { hasPermission } = require('../../utils/permissions');
const repo = require('../../repositories/exams');
const { visibilityDeniedMessage, canView } = require('../_visibility');

const { sendNotFound, sendForbidden } = require('../../utils/apiErrors');

const router = express.Router();
const aiSummaryRateLimit = createRateLimit({ windowMs: 60000, max: 5 });

// 分数区间（按满分百分比，11 档：0–9% … 90–99%、100%）
const DIST_LABELS = [
  '0–9%', '10–19%', '20–29%', '30–39%', '40–49%', '50–59%',
  '60–69%', '70–79%', '80–89%', '90–99%', '100%'
];

function avg(nums) {
  if (nums.length === 0) return 0;
  return Math.round(nums.reduce((s, n) => s + n, 0) / nums.length * 10) / 10;
}

function median(sorted) {
  if (sorted.length === 0) return 0;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2 * 10) / 10;
}

// 百分比（保留 1 位小数），分母为 0 时返回 0
function rate(part, total) {
  return total > 0 ? Math.round(part * 1000 / total) / 10 : 0;
}

router.get('/:id/stats', optionalAuth, (req, res) => {
  const exam = repo.getExam(req.params.id);
  if (!exam) {
    return sendNotFound(res, 'Exam not found.');
  }
  const staff = !!req.user && hasPermission(req.user, 'exam.view_hidden');
  // 隐藏/私有试卷与详情页同口径：非 staff 一律不可探测
  if (exam.is_hidden && !staff) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Exam not found.' });
  }
  if (!exam.is_public && !staff) {
    return res.status(403).json({ code: 6, reason: 'ERR_FORBIDDEN', message: 'Exam is not public.' });
  }
  // 实体可见性（用户组）：组外用户不得查看统计
  if (!canView(req, 'exam', exam.id)) {
    return sendForbidden(res, visibilityDeniedMessage('exam'));
  }
  // 统计开关：教师/管理员始终可看；学生仅在开关打开时可看
  if (!staff && !exam.stats_public) {
    return sendForbidden(res, '统计未公开，仅教师可见。');
  }

  // ── 问卷分支：无分数可统计，只出参与人数与逐题作答分布（作答行完全匿名，无个人维度）──
  if (exam.is_survey) {
    const questions = repo.listExamQuestionsForDetail(exam.id, false);
    const surveyAnswers = repo.listSurveyAnswers(exam.id);
    const surveyQuestions = questions.map(q => {
      const qa = surveyAnswers.filter(a => a.question_id === q.id);
      const item = {
        question_id: q.id,
        title: q.title,
        question_type: q.question_type,
        answered: qa.length,
        distribution: []
      };
      if (q.question_type === 'choice') {
        // 选择题：按选项字母聚合计数（选项内容下发，前端渲染分布）
        let options;
        try { options = JSON.parse(q.options || '[]'); } catch { options = []; }
        if (!Array.isArray(options)) options = [];
        item.options = options;
        item.distribution = options.map((opt, i) => ({
          label: `${String.fromCharCode(65 + i)}. ${opt}`,
          count: qa.filter(a => a.answer === String.fromCharCode(65 + i)).length
        }));
        // 落在选项字母范围之外的作答（异常值）单独计数，不计入任何选项
        const maxLetter = String.fromCharCode(64 + options.length);
        item.invalid = qa.filter(a => {
          const s = a.answer || '';
          return s.length !== 1 || s < 'A' || s > maxLetter;
        }).length;
      } else if (q.question_type === 'true_false') {
        item.distribution = [
          { label: '正确', count: qa.filter(a => a.answer === 'true').length },
          { label: '错误', count: qa.filter(a => a.answer === 'false').length }
        ];
      }
      // 填空/大题不聚合选项分布，也不下发原文（匿名保护），只给作答人数
      return item;
    });

    return res.json({
      exam_id: exam.id,
      title: exam.title,
      is_survey: true,
      is_anonymous: !!exam.is_anonymous,
      start_time: exam.start_time || null,
      end_time: exam.end_time || null,
      stats_public: !!exam.stats_public,
      summary: {
        participants: repo.countSurveySubmissions(exam.id)
      },
      questions: surveyQuestions
    });
  }

  const fz = resolveFreeze(exam);
  const cutoff = fz.frozen && fz.freeze_at ? toSqliteUtc(fz.freeze_at) : null;
  const rows = repo.getExamStatsRows(exam.id, cutoff);
  // 每人取最佳一次交卷（与排行榜选优规则共用 utils/standings）
  const bestRows = [...pickBestAttempts(rows).values()];
  const answers = repo.listAnswersForSubmissions(bestRows.map(r => r.id));

  const scores = bestRows.map(r => Number(r.total_score) || 0).sort((a, b) => a - b);
  const denom = Number(exam.total_score) > 0
    ? Number(exam.total_score)
    : (rows.length > 0 ? Number(rows[0].max_score) || 0 : 0);

  // 分数分布：按满分百分比分档
  const distribution = DIST_LABELS.map(label => ({ label, count: 0 }));
  for (const s of scores) {
    const pct = denom > 0 ? (s / denom) * 100 : 0;
    const idx = pct >= 100 ? 10 : Math.max(0, Math.min(9, Math.floor(pct / 10)));
    distribution[idx].count += 1;
  }

  const status = { submitted: 0, grading: 0, graded: 0 };
  for (const r of bestRows) {
    if (status[r.status] !== undefined) status[r.status] += 1;
  }

  const passScore = Number(exam.pass_score) || 0;
  const passCount = passScore > 0 ? scores.filter(s => s >= passScore).length : 0;

  // 逐题：答题人数/均分/满分人数/正确率/待批改数
  const questions = repo.listExamQuestionsForDetail(exam.id, false).map(q => {
    const qa = answers.filter(a => a.question_id === q.id);
    const answered = qa.length;
    const correctCount = qa.filter(a => a.is_correct === 1).length;
    const fullMarks = qa.filter(a => Number(a.score) >= Number(a.max_score) && Number(a.max_score) > 0).length;
    return {
      question_id: q.id,
      title: q.title,
      question_type: q.question_type,
      score: q.score,
      answered,
      average_score: avg(qa.map(a => Number(a.score) || 0)),
      full_marks: fullMarks,
      correct_count: correctCount,
      correct_rate: rate(correctCount, answered),
      pending: qa.filter(a => a.grading_status === 'pending').length
    };
  });

  res.json({
    exam_id: exam.id,
    title: exam.title,
    total_score: exam.total_score,
    pass_score: exam.pass_score,
    is_survey: !!exam.is_survey,
    is_anonymous: !!exam.is_anonymous,
    start_time: exam.start_time || null,
    end_time: exam.end_time || null,
    stats_public: !!exam.stats_public,
    frozen: !!fz.frozen,
    freeze_at: fz.freeze_at,
    freeze_source: fz.source,
    summary: {
      participants: bestRows.length,
      submissions: rows.length,
      submitted: status.submitted,
      grading: status.grading,
      graded: status.graded,
      average: avg(scores),
      median: median(scores),
      highest: scores.length ? scores[scores.length - 1] : 0,
      lowest: scores.length ? scores[0] : 0,
      full_score_count: denom > 0 ? scores.filter(s => s >= denom).length : 0,
      pass_count: passCount,
      pass_rate: passScore > 0 ? rate(passCount, scores.length) : 0
    },
    distribution,
    questions
  });
});

// AI 试卷总结（仅试卷完全结束后可用，带工具调用与上下文压缩）
router.post('/:id/ai-summary', requireAuth, requireAnyPermission('exam.manage', 'exam.grade'), aiSummaryRateLimit, async (req, res) => {
  try {
    const { generateExamAiSummary } = require('../../services/aiSummary');
    const result = await generateExamAiSummary(Number(req.params.id), {
      userId: req.user.id,
      // 教师端放宽：试卷未结束但已有交卷记录时也允许生成整卷总结
      allowBeforeEnd: true,
      maxToolRounds: req.body && Number(req.body.max_tool_rounds) ? Math.min(12, Math.max(1, Number(req.body.max_tool_rounds))) : 8
    });
    return res.json(result);
  } catch (err) {
    const status = err && err.status ? err.status : 500;
    const reason = status === 404 ? 'ERR_NOT_FOUND'
      : status === 400 ? 'ERR_INVALID_STATE'
        : status === 429 ? 'ERR_AI_QUOTA_EXCEEDED'
          : status === 503 ? 'ERR_SERVICE_UNAVAILABLE'
            : 'ERR_INTERNAL';
    return res.status(status).json({
      code: status === 404 ? 3 : status === 400 || status === 503 ? 1 : status === 429 ? 4 : 2,
      reason,
      message: (err && err.message) || 'AI 总结生成失败。'
    });
  }
});

// 第 16 项：成绩预警（教师/管理员）
// GET /api/v1/exams/:id/warnings?threshold=60 或 threshold=60%（缺省取试卷及格分）
// 口径：仅 role='user' 的学生；每人取最佳一次交卷（与排行榜一致）；
// 低于阈值的学生按分差降序返回，并列出得分率 < 60% 的薄弱题目（最多 5 道）。
const WEAK_RATIO = 0.6;

function parseThreshold(raw, totalScore, defaultScore) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { type: 'score', value: Number(defaultScore) || 0, score_threshold: Number(defaultScore) || 0 };
  }
  const text = String(raw).trim();
  if (text.endsWith('%')) {
    const pct = Number(text.slice(0, -1));
    if (!Number.isFinite(pct) || pct < 0) return null;
    const scoreThreshold = Math.round(totalScore * pct) / 100;
    return { type: 'percent', value: pct, score_threshold: scoreThreshold };
  }
  const score = Number(text);
  if (!Number.isFinite(score) || score < 0) return null;
  return { type: 'score', value: score, score_threshold: score };
}

router.get('/:id/warnings', requireAuth, requireAnyPermission('exam.grade', 'exam.manage'), (req, res) => {
  const exam = repo.getExam(req.params.id);
  if (!exam) {
    return sendNotFound(res, 'Exam not found.');
  }
  if (exam.is_survey) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_STATE', message: '问卷没有成绩，无法做成绩预警。' });
  }
  const rows = repo.getLeaderboardRows(exam.id, null);
  const best = pickBestAttempts(rows);
  const submissions = Array.from(best.values());
  const totalScore = Number(exam.total_score) || submissions.reduce((m, r) => Math.max(m, Number(r.max_score) || 0), 0);
  const threshold = parseThreshold(req.query.threshold, totalScore, exam.pass_score);
  if (!threshold) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'threshold 必须是分数或百分比（如 60 或 60%）。' });
  }

  const answers = repo.listAnswersForSubmissions(submissions.map(r => r.id));
  const bySubmission = new Map();
  for (const a of answers) {
    if (!bySubmission.has(a.submission_id)) bySubmission.set(a.submission_id, []);
    bySubmission.get(a.submission_id).push(a);
  }
  const questionTitles = new Map(repo.listExamQuestionsRaw(exam.id).map(q => [q.id, q.title]));

  const warnings = [];
  for (const sub of submissions) {
    const total = Number(sub.total_score) || 0;
    if (total >= threshold.score_threshold) continue;
    const weak = (bySubmission.get(sub.id) || [])
      .filter(a => Number(a.max_score) > 0 && Number(a.score) < Number(a.max_score) * WEAK_RATIO)
      .map(a => ({
        question_id: a.question_id,
        title: String(questionTitles.get(a.question_id) || '').slice(0, 100),
        score: Number(a.score) || 0,
        max_score: Number(a.max_score) || 0,
        ratio: Math.round(Number(a.score) / Number(a.max_score) * 1000) / 1000
      }))
      .sort((x, y) => x.ratio - y.ratio)
      .slice(0, 5);
    warnings.push({
      user_id: sub.user_id,
      username: sub.username,
      nickname: sub.nickname,
      submission_id: sub.id,
      total_score: total,
      max_score: Number(sub.max_score) || totalScore,
      delta: Math.round((threshold.score_threshold - total) * 10) / 10,
      weak_questions: weak
    });
  }
  warnings.sort((a, b) => (b.delta - a.delta) || (a.user_id - b.user_id));

  res.json({
    exam: { id: exam.id, title: exam.title, total_score: totalScore, pass_score: Number(exam.pass_score) || 0 },
    threshold,
    total: submissions.length,
    warning_count: warnings.length,
    warnings
  });
});

module.exports = router;
