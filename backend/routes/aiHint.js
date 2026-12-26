const express = require('express');
const aiHintRepo = require('../repositories/aiHint');
const { requireAuth } = require('../middleware/auth');
const { problemVisibilityError } = require('../utils/visibility');
const { visibilityDeniedMessage, canView } = require('./_visibility');
const { sanitizeLog } = require('../utils/securityHelpers');
const { sanitizeAiContext, truncateForAi } = require('../utils/aiContext');

const { sendNotFound, sendForbidden } = require('../utils/apiErrors');
const { logError } = require('../utils/logger');

const router = express.Router();

// 冷却：内存 Map，user_id|problem_id -> 最近请求时间戳
const cooldown = new Map();
const COOLDOWN_MS = 60 * 1000; // 每分钟最多请求一次
// R9-8: 惰性 TTL——Map 无界增长是内存泄漏，达到阈值时清理所有已过期条目
const COOLDOWN_MAX = 10000;
function pruneCooldown() {
  if (cooldown.size < COOLDOWN_MAX) return;
  const now = Date.now();
  for (const [k, ts] of cooldown) {
    if (now - ts > COOLDOWN_MS) cooldown.delete(k);
  }
}

// 计算用户对该题已提交但未 AC 的次数（用于门槛）与最近一次提交：见 repositories/aiHint.js

const HINT_PROMPT = `你是一位温和的算法教练。请根据题目和用户代码，给出下一步的思路提示。

=== 重要规则 ===
1. 只给思路与方向，绝不直接给出可提交的完整题解代码。
2. 提示要具体：指出代码中可能导致 WA/TLE 的部分、更优的算法方向、需要检查的边界条件。
3. 若用户代码接近正确，只提示最关键的一处问题；若代码方向错误，则提示更合适的算法思路。
4. 语气鼓励，简洁，中文输出，300 字以内。`;

// 功能13：AI 代码思路提示（user+，需先失败多次）
// POST /api/v1/problems/:id/hint   body: {}
router.post('/:id/hint', requireAuth, async (req, res) => {
  const problemId = parseInt(req.params.id);
  const problem = aiHintRepo.getProblem(problemId);
  if (!problem) {
    return sendNotFound(res, 'Problem not found.');
  }

  // 可见性门禁（与 GET /problems/:id 同口径）：否则猜到 id 即可让 AI 把组内题的思路与
  // 用户代码送出，等于绕过详情页的 403。缺这道门时本接口只校验了"提交失败次数"门槛。
  const verr = problemVisibilityError(problem, req);
  if (verr) {
    return res.status(403).json(verr);
  }
  if (!canView(req, 'problem', problem.id)) {
    return sendForbidden(res, visibilityDeniedMessage('problem'));
  }

  // 比赛/虚拟比赛进行中默认禁用 AI 提示（公平性）；若该比赛在 AI 独立设置中显式开启了 hint 则允许
  const { resolveAiFeatureConfig } = require('../services/aiSettings');
  const activeContest = aiHintRepo.findActiveContest(req.user.id, problemId);
  let hintCfg;
  if (activeContest) {
    const contestHintCfg = resolveAiFeatureConfig('hint', { problemId, contestId: activeContest.id });
    if (contestHintCfg.explicitEnabled !== true) {
      return res.status(403).json({
        code: 6, reason: 'ERR_FORBIDDEN',
        message: `比赛「${activeContest.title}」进行中，AI 思路提示已禁用（结束时间 ${activeContest.end_time}）。`
      });
    }
    hintCfg = contestHintCfg;
  } else {
    hintCfg = resolveAiFeatureConfig('hint', { problemId });
    if (hintCfg.explicitDisabled) {
      return res.status(403).json({
        code: 6, reason: 'ERR_FORBIDDEN',
        message: '此题目已禁用 AI 思路提示。'
      });
    }
  }

  // 门槛：至少 2 次未 AC 的提交才能要提示
  const fails = aiHintRepo.countFailedAttempts(req.user.id, problemId);
  if (fails < 2) {
    return res.status(403).json({
      code: 6, reason: 'ERR_FORBIDDEN',
      message: `需要先尝试失败至少 2 次（当前 ${fails} 次）才能获取思路提示。`
    });
  }

  // 冷却
  const key = `${req.user.id}|${problemId}`;
  const now = Date.now();
  const last = cooldown.get(key) || 0;
  const waitSec = Math.ceil((COOLDOWN_MS - (now - last)) / 1000);
  if (waitSec > 0) {
    return res.status(429).json({ code: 4, reason: 'ERR_RATE_LIMITED', message: `提示获取太频繁，请 ${waitSec} 秒后再试。` });
  }
  pruneCooldown(); // R9-8: 保持有界

  const { aiEnabled, aiChat } = require('../services/aiClient');
  if (!aiEnabled(hintCfg)) {
    return res.status(503).json({ code: 2, reason: 'ERR_INVALID_STATE', message: 'AI 服务未启用，请先在 config/ai.txt 或该题目/比赛的 AI 设置中启用。' });
  }

  // 每日配额（第 33 项）：真正发起调用前预留一次用量，超限直接 429
  const quota = require('../services/aiQuota');
  const q = quota.reserve(req.user.id, 'hint');
  if (!q.allowed) {
    return quota.sendExceeded(res, q);
  }

  const sub = aiHintRepo.getLastSubmission(req.user.id, problemId);
  // 题面属于管理员可信内容，只截断不脱敏；选手代码先截断并脱敏，
  // 避免代码里夹带的令牌/邮箱/服务器路径等敏感信息被发送给外部模型。
  const safeCode = sanitizeAiContext(sub?.source_code || '', { maxChars: 6000 });
  const userMsg = `题目标题: ${truncateForAi(problem.title, 300)}
${problem.background ? `题目背景:\n${truncateForAi(problem.background, 2000)}\n\n` : ''}题目描述:
${truncateForAi(problem.description, 6000)}

输入格式:
${truncateForAi(problem.input_desc, 1500)}

输出格式:
${truncateForAi(problem.output_desc, 1500)}

数据范围/提示:
${truncateForAi(problem.hint, 1500)}

我的代码 (${sub?.language || 'unknown'}):
${safeCode}

请给出下一步思路提示。`;

  try {
    cooldown.set(key, now);
    const hint = await aiChat(HINT_PROMPT, userMsg, { cfg: hintCfg, numPredict: 1500, timeoutMs: 90000 });
    res.json({ hint: hint.trim() });
  } catch (err) {
    logError('AIHINT', `AI hint error for problem ${problemId}:`, sanitizeLog(String(err.message || err)));
    res.status(502).json({ code: 2, reason: 'ERR_INVALID_STATE', message: 'AI 提示生成失败，请检查 AI 服务是否可用。' });
  }
});

module.exports = router;