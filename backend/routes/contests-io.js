// routes/contests-io.js —— 比赛包导入 / 导出
// 比赛包格式（version 1）：
// { version, type: 'noldoj-contest', contest: {...}, problems: [{ alias, sort_order, problem: <题目包> }] }
// 题目以内嵌题目包形式携带，导入时逐个重建为新题目，跨站点/跨实例可用。
const express = require('express');
const fs = require('fs');
const { requireAuth, requirePermission } = require('../middleware/auth');
const { upload } = require('./problems/helpers');
const { buildProblemBundle, importProblemBundle, BundleError } = require('./problems/bundle');
const { parseScoringFields } = require('./contests');
const { logError } = require('../utils/logger');
const { sanitizeLog } = require('../utils/securityHelpers');
const { sendNotFound } = require('../utils/apiErrors');
const { ojEventBus, CORE_EVENTS } = require('../mods/eventBus');
const contestsRepo = require('../repositories/contests');

const router = express.Router();

const MAX_PROBLEMS = 100;

function cleanupTemp(file) {
  try {
    if (file && fs.existsSync(file.path)) fs.unlinkSync(file.path);
  } catch {
    // 临时上传文件清理尽力而为
  }
}

function readJsonUpload(req) {
  const fname = String(req.file.originalname || '').toLowerCase();
  if (!fname.endsWith('.json')) {
    throw new BundleError('仅支持 .json 比赛包文件。');
  }
  return JSON.parse(fs.readFileSync(req.file.path, 'utf8'));
}

// 导出比赛包（含内嵌题目包），需要 contest.manage
// GET /api/v1/contests/:id/export
router.get('/:id/export', requireAuth, requirePermission('contest.manage'), (req, res) => {
  const contest = contestsRepo.get(req.params.id);
  if (!contest) {
    return sendNotFound(res, 'Contest not found.');
  }
  const problems = contestsRepo.listStaffProblems(contest.id);
  const bundle = {
    version: 1,
    type: 'noldoj-contest',
    exported_at: new Date().toISOString().replace(/\.\d{3}Z$/, ''),
    contest: {
      title: contest.title,
      description: contest.description || '',
      start_time: contest.start_time,
      end_time: contest.end_time,
      is_virtual: !!contest.is_virtual,
      freeze_minutes: contest.freeze_minutes || 0,
      is_hidden: !!contest.is_hidden,
      stats_public: !!contest.stats_public,
      team_mode: !!contest.team_mode,
      max_team_size: contest.max_team_size || 3,
      scoring_mode: contest.scoring_mode || 'acm',
      penalty_minutes: contest.penalty_minutes === undefined ? 20 : contest.penalty_minutes,
      release_mode: contest.release_mode || 'all',
      release_interval_minutes: contest.release_interval_minutes || 0,
      visibility: contest.visibility || 'public'
    },
    problems: problems.map(p => ({
      alias: p.alias || '',
      sort_order: p.sort_order || 0,
      problem: buildProblemBundle(p.id)
    })).filter(p => p.problem)
  };
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="contest_${contest.id}.json"`);
  res.json(bundle);
});

// 导入比赛包，需要 contest.manage
// POST /api/v1/contests/import  multipart file=contest_xxx.json
router.post('/import', requireAuth, requirePermission('contest.manage'), upload.single('file'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message: 'No file uploaded.' });
  }
  try {
    const bundle = readJsonUpload(req);
    const c = bundle && bundle.contest;
    if (!c || !String(c.title || '').trim()) {
      throw new BundleError('比赛包缺少 contest.title。');
    }
    if (!c.start_time || !c.end_time) {
      throw new BundleError('比赛包缺少 contest.start_time / end_time。');
    }
    const startMs = new Date(c.start_time).getTime();
    const endMs = new Date(c.end_time).getTime();
    if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
      throw new BundleError('contest.end_time 必须晚于 start_time。');
    }
    const scoring = parseScoringFields({
      scoring_mode: c.scoring_mode,
      penalty_minutes: c.penalty_minutes,
      release_mode: c.release_mode,
      release_interval_minutes: c.release_interval_minutes
    });
    if (scoring.error) throw new BundleError(scoring.error);

    const items = Array.isArray(bundle.problems) ? bundle.problems : [];
    if (items.length > MAX_PROBLEMS) {
      throw new BundleError(`比赛题目数量不能超过 ${MAX_PROBLEMS} 道。`);
    }
    items.forEach((it, i) => {
      if (!it || !it.problem || !it.problem.problem || !it.problem.problem.title) {
        throw new BundleError(`第 ${i + 1} 个题目缺少题目包（problem.title）。`);
      }
    });

    // 逐个重建题目；失败时已导入的题目保留（文档中已说明非事务）
    const imported = [];
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      let created;
      try {
        created = importProblemBundle(it.problem, req.user.id);
      } catch (e) {
        const reason = e instanceof BundleError ? e.message : String(e.message || e);
        throw new BundleError(`第 ${i + 1} 题（${it.alias || '无别名'}）导入失败：${reason}`);
      }
      imported.push({ alias: it.alias || '', sort_order: it.sort_order, problem_id: created.id, title: created.title });
    }

    const result = contestsRepo.insert(
      String(c.title).trim(),
      c.description || '',
      c.start_time,
      c.end_time,
      c.is_virtual ? 1 : 0,
      Math.max(0, parseInt(c.freeze_minutes) || 0),
      c.is_hidden ? 1 : 0,
      req.user.id,
      c.stats_public ? 1 : 0,
      c.team_mode ? 1 : 0,
      Math.min(10, Math.max(1, parseInt(c.max_team_size) || 3)),
      scoring.scoring_mode,
      scoring.penalty_minutes,
      scoring.release_mode,
      scoring.release_interval_minutes
    );
    const contestId = result.lastInsertRowid;
    if (c.visibility === 'groups') contestsRepo.setVisibility(contestId, 'groups');
    imported.forEach((p, i) => {
      contestsRepo.insertContestProblem(contestId, p.problem_id, Number(p.sort_order) || (i + 1), p.alias || '');
    });

    const contest = contestsRepo.get(contestId);
    ojEventBus.postSync(CORE_EVENTS.CONTEST_AFTER_CREATE, { contestId, title: contest.title, userId: req.user.id });
    cleanupTemp(req.file);
    res.status(201).json({
      message: `导入成功：比赛 ID ${contestId}，共 ${imported.length} 道题`,
      contest,
      problems: imported
    });
  } catch (err) {
    logError('CONTEST_IO', 'Import contest error:', sanitizeLog(String(err.message || err)));
    cleanupTemp(req.file);
    const message = err instanceof BundleError ? err.message : `导入失败: ${err.message}`;
    res.status(400).json({ code: 1, reason: 'ERR_INVALID_ARGUMENT', message });
  }
});

module.exports = router;
