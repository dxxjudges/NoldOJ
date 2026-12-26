const db = require('../../database/db');
const { emitJudgeStatus, emitContestRanking } = require('../socket');
const { checkAchievements } = require('../achievements');
const examProgram = require('../examProgram');
const homeworkProgram = require('../homeworkProgram');
const { evaluateTestCases } = require('./runner');
const { logWarn, logError } = require('../../utils/logger');
const { ojEventBus, CORE_EVENTS } = require('../../mods/eventBus');
const rating = require('../rating');

// rejudge 任务入队时记录原始状态（在路由层已被改为 pending_rejudge，无法回读），
// 供评分发放去重判断（wasAccepted）
const rejudgePrevStatus = new Map();

// 批量重判（一期）：命中运行中批次的提交只更新判定与得分展示，不发放/扣除 Rating，也不抢首 AC 标记。
// 延迟 require 避免 pipeline ↔ rejudge 的循环依赖。
function isRatingSuppressed(submissionId) {
  try {
    return require('../rejudge').isRatingSuppressed(submissionId);
  } catch {
    return false;
  }
}

async function judgeSubmission(submissionId) {
  const submission = db.prepare('SELECT * FROM submissions WHERE id = ?').get(submissionId);
  if (!submission) return;

  // 记录判题前的状态，用于评分发放去重（rejudge 场景：路由层已把状态改为 pending_rejudge，
  // 原始状态需经 rejudgePrevStatus 传入，否则 wasAccepted 恒为 false）
  const prevStatus = rejudgePrevStatus.get(submissionId) || submission.status;

  db.prepare("UPDATE submissions SET status = 'judging' WHERE id = ?").run(submissionId);
  emitJudgeStatus(submissionId, submission.user_id, 'judging');
  // 每轮判题都从空白详情开始：rejudge 可能发生在上一轮尚未结束时，
  // 若不清理会出现"状态已更新但残留上一轮详情"或重复详情行。
  try {
    db.prepare('DELETE FROM submission_details WHERE submission_id = ?').run(submissionId);
  } catch (e) {
    // 清理失败会与本轮新插详情叠加成重复测试点行，必须可见
    logWarn('JUDGE', `清理旧评测详情失败 (submission ${submissionId}): ${e && e.message}`);
  }

  const problem = db.prepare('SELECT * FROM problems WHERE id = ?').get(submission.problem_id);
  if (!problem) {
    db.prepare("UPDATE submissions SET status = 'system_error' WHERE id = ?").run(submissionId);
    emitJudgeStatus(submissionId, submission.user_id, 'system_error');
    return;
  }

  const testCases = db.prepare('SELECT * FROM test_cases WHERE problem_id = ? ORDER BY sort_order, id').all(submission.problem_id);
  if (testCases.length === 0) {
    db.prepare("UPDATE submissions SET status = 'accepted', score = 0 WHERE id = ?").run(submissionId);
    emitJudgeStatus(submissionId, submission.user_id, 'accepted');
    // 试卷编程题防御性回填（正常路径下考试题必有测试点，见 exams.js 校验）
    if (problem.exam_id) {
      try { examProgram.writeBackAfterJudge(submissionId); } catch (e) {
        logError('JUDGE', `试卷答题回填失败 (submission ${submissionId}): ${e && e.message}`);
      }
    }
    // 作业编程题回填：无测试点也按 0 分收敛，避免作答行长期 pending
    if (submission.homework_id) {
      try { homeworkProgram.writeBackAfterJudge(submissionId); } catch (e) {
        logError('JUDGE', `作业答题回填失败 (submission ${submissionId}): ${e && e.message}`);
      }
    }
    return;
  }

  const timeLimitMs = problem.time_limit;
  await ojEventBus.post(CORE_EVENTS.JUDGE_BEFORE_RUN, {
    submissionId,
    userId: submission.user_id,
    problemId: submission.problem_id,
    language: submission.language
  });
  await evaluateTestCases(submission, submission.problem_id, testCases, timeLimitMs);
  await finalizeJudgeResult(submission, problem, prevStatus);
}

// 本地评测与远端评测机共用：收口状态推送、事件总线、考试/作业回填、通知、成就、Rating、首 AC 与榜单更新。
async function finalizeJudgeResult(submission, problem, prevStatus) {
  const submissionId = submission.id;
  const wasAccepted = prevStatus === 'accepted';
  const ratingSuppressed = isRatingSuppressed(submissionId);

  try {
    const updated = db.prepare('SELECT status, score, created_at FROM submissions WHERE id = ?').get(submissionId);
    if (!updated) return;

    // 推送最终评测状态
    emitJudgeStatus(submissionId, submission.user_id, updated.status);

    // 派发 Mod 判题完成事件钩子（非阻塞安全隔离）
    await ojEventBus.post(CORE_EVENTS.JUDGE_AFTER_FINISH, {
      submissionId,
      userId: submission.user_id,
      problemId: submission.problem_id,
      language: submission.language,
      status: updated.status,
      score: updated.score,
      examId: problem.exam_id || null,
      homeworkId: submission.homework_id || null
    });

    // 第 5 期第 29 项：向订阅 Webhook 投递评测完成事件（异步，不阻塞判题后处理）
    // 考试提交与站内数据隔离，不对外投递，避免经 Webhook 泄露试题提交信息
    if (!problem.exam_id) {
      try {
        require('../webhooks').dispatch('submission.judged', {
          submission_id: submissionId,
          user_id: submission.user_id,
          problem_id: submission.problem_id,
          problem_title: problem.title,
          language: submission.language,
          status: updated.status,
          score: updated.score
        });
      } catch (e) {
        logWarn('JUDGE', `Webhook 事件投递失败 (submission ${submissionId}): ${e && e.message}`);
      }
    }

    // 作业编程题：回填本次作答得分（作业提交仍正常计入成就/通知/统计）
    if (submission.homework_id) {
      try {
        homeworkProgram.writeBackAfterJudge(submissionId);
      } catch (e) {
        logError('JUDGE', `作业答题回填失败 (submission ${submissionId}): ${e && e.message}`);
      }
    }

    // 试卷编程题：回填 exam_answers 折算分并重算试卷提交总分（状态同步为 graded）
    if (problem.exam_id) {
      try {
        examProgram.writeBackAfterJudge(submissionId);
      } catch (e) {
        logError('JUDGE', `试卷答题回填失败 (submission ${submissionId}): ${e && e.message}`);
      }
      // 考试提交完全隔离：不计成就、不发 Rating、不进比赛榜单与题单进度
      return;
    }

    // 通知中心：非考试提交的最终结果推送给本人（考试结果不进个人通知，避免泄露试题）
    try {
      const { notifyUser } = require('../notifications');
      const STATUS_LABEL = {
        accepted: '通过',
        wrong_answer: '答案错误',
        time_limit_exceeded: '时间超限',
        memory_limit_exceeded: '内存超限',
        runtime_error: '运行错误',
        compile_error: '编译错误',
        system_error: '系统错误',
        skipped: '跳过'
      };
      notifyUser(submission.user_id, {
        type: 'judge',
        title: `${updated.status === 'accepted' ? '题目通过' : '评测完成'}：${problem.title}`,
        content: `提交 #${submissionId} 结果：${STATUS_LABEL[updated.status] || updated.status}`,
        link: `/pages/submission.html?id=${submissionId}`
      });
    } catch (e) {
      logWarn('JUDGE', `通知推送失败 (submission ${submissionId}): ${e && e.message}`);
    }

    // 成就检查（每次评测结束触发，含非 AC，用于连续做题天数的累计）
    try {
      checkAchievements(submission.user_id, submission.problem_id, submission.language, updated.created_at || submission.created_at);
    } catch (e) {
      logWarn('JUDGE', `成就检查失败 (submission ${submissionId}): ${e && e.message}`);
    }

    // Glicko-2：编译错误不再扣分（Rating 由「解出了多难的题」驱动，见 services/rating.js）

    if (updated.status === 'accepted') {
      // 批量重判期间不联动 Rating：ratingSuppressed 时跳过首 AC 占位与评分，仅保留榜单推送与题单进度
      // （重判结束后的 Rating 变化由 rejudge 生成变化量、管理员确认后统一回填）
      if (!ratingSuppressed) {
        // R9-12/R10-1: 首 AC 加分竞态——原子占位防重复发分
        const claimed = db.prepare(`
          UPDATE submissions SET first_accepted = 1
          WHERE user_id = ? AND problem_id = ? AND status = 'accepted' AND first_accepted = 0
            AND NOT EXISTS (
              SELECT 1 FROM submissions
              WHERE user_id = ? AND problem_id = ? AND first_accepted = 1
            )
        `).run(submission.user_id, submission.problem_id, submission.user_id, submission.problem_id);
        const firstAccepted = claimed.changes > 0 && !wasAccepted;
        if (firstAccepted) {
          // Glicko-2：首次 AC = 与「题目」对局一场（胜），按难度决定收益
          try {
            rating.onFirstAccepted(submission.user_id, problem);
          } catch (e) {
            logWarn('JUDGE', `Glicko-2 评分更新失败 (submission ${submissionId}): ${e && e.message}`);
          }
        }
      }
      // 推送比赛排行榜更新（若该题目属于某比赛）
      const contestProblem = db.prepare('SELECT cp.contest_id FROM contest_problems cp WHERE cp.problem_id = ?').get(submission.problem_id);
      if (contestProblem) {
        emitContestRanking(contestProblem.contest_id, {
          user_id: submission.user_id,
          submission_id: submissionId,
          problem_id: submission.problem_id,
          status: 'accepted'
        });
      }
      // 自动更新题单进度（功能7）：将该题所在的题单中标记为已解决
      try {
        const sets = db.prepare('SELECT DISTINCT set_id FROM problem_set_items WHERE problem_id = ?').all(submission.problem_id);
        if (sets.length > 0) {
          const upsert = db.prepare(`
            INSERT INTO problem_set_progress (user_id, set_id, problem_id, solved, solved_at)
            VALUES (?, ?, ?, 1, datetime('now'))
            ON CONFLICT(user_id, set_id, problem_id) DO UPDATE SET solved = 1, solved_at = datetime('now')
          `);
          for (const s of sets) upsert.run(submission.user_id, s.set_id, submission.problem_id);
        }
      } catch (e) {
        logWarn('JUDGE', `题单进度更新失败 (submission ${submissionId}): ${e && e.message}`);
      }
    }
  } catch (e) {
    // 评测后处理（推送/加分/榜单/题单）失败不能吞掉：它直接表现为"判完但分数没动"
    logError('JUDGE', `评测后处理失败 (submission ${submissionId}): ${e && e.message}`);
  }
}

module.exports = { judgeSubmission, finalizeJudgeResult, rejudgePrevStatus };
