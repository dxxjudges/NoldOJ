// services/aiSummary.js —— AI 总结比赛/试卷服务
// 特性：
//   1. 严格结束时间校验：比赛或试卷必须完全结束（存在合法 end_time 且 <= now）后才允许调用；
//   2. 工具封装：将题目、测试点、选手提交/代码、榜单统计封装为标准 OpenAI Function Calling 只读工具；
//   3. 上下文压缩（ContextCompactor）：估算 token 预算，超过阈值时将较早的工具观察记录折叠为结构化摘要；
//   4. 兼容 OpenAI /v1/chat/completions 与 Ollama /api/chat，且不支持 tool_calls 的模型自动降级为工具预取 + 压缩总结。
'use strict';

const fs = require('fs');
const path = require('path');
const db = require('../database/db');
const config = require('../config/config');
const { sanitizeAiContext } = require('../utils/aiContext');

// ── 1. 严格结束校验 ──
function parseEndTimeMs(endTime) {
  if (!endTime) return null;
  const raw = String(endTime).trim();
  if (!raw) return null;
  const normalized = raw.includes('T') ? raw : (raw.replace(' ', 'T') + (raw.endsWith('Z') ? '' : 'Z'));
  const ms = Date.parse(normalized);
  if (Number.isFinite(ms)) return ms;
  const fallback = Date.parse(raw);
  return Number.isFinite(fallback) ? fallback : null;
}

function isContestEnded(contest, nowMs = Date.now()) {
  if (!contest) return false;
  const endMs = parseEndTimeMs(contest.end_time);
  if (endMs === null) return false;
  return endMs <= nowMs;
}

function isExamEnded(exam, nowMs = Date.now()) {
  if (!exam) return false;
  const endMs = parseEndTimeMs(exam.end_time);
  if (endMs === null) return false;
  return endMs <= nowMs;
}

// ── 2. 上下文压缩器（ContextCompactor）──
function estimateTokens(input) {
  const str = typeof input === 'string' ? input : JSON.stringify(input ?? '');
  if (!str) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) < 128) ascii++;
    else nonAscii++;
  }
  return Math.ceil(ascii / 4 + nonAscii / 1.5);
}

function estimateMessagesTokens(messages) {
  if (!Array.isArray(messages)) return 0;
  return messages.reduce((sum, msg) => sum + 4 + estimateTokens(msg.content) + estimateTokens(msg.tool_calls), 0);
}

function truncateText(text, maxChars = 1500) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return s;
  const head = Math.floor(maxChars * 0.65);
  const tail = Math.max(0, maxChars - head - 40);
  return `${s.slice(0, head)}\n...[已截断 ${s.length - head - tail} 字符]...\n${tail > 0 ? s.slice(-tail) : ''}`;
}

function summarizeToolMessage(msg) {
  const name = msg.name || 'tool';
  let content = String(msg.content || '');
  try {
    const obj = JSON.parse(content);
    if (obj && typeof obj === 'object') {
      if (obj.title || obj.contest?.title || obj.exam?.title) {
        const title = obj.title || obj.contest?.title || obj.exam?.title;
        const extra = [];
        if (Array.isArray(obj.problems)) extra.push(`题目${obj.problems.length}道`);
        if (Array.isArray(obj.questions)) extra.push(`试题${obj.questions.length}道`);
        if (Array.isArray(obj.test_cases)) extra.push(`测试点${obj.test_cases.length}个`);
        if (Array.isArray(obj.submissions)) extra.push(`提交${obj.submissions.length}条`);
        if (obj.status) extra.push(`状态=${obj.status}`);
        if (obj.score !== undefined) extra.push(`得分=${obj.score}`);
        return `- [${name}] ${title}${extra.length ? '（' + extra.join(', ') + '）' : ''}`;
      }
      if (Array.isArray(obj.test_cases)) {
        const totalScore = obj.test_cases.reduce((a, tc) => a + (Number(tc.score) || 0), 0);
        return `- [${name}] 题目#${obj.problem_id}: 测试点 ${obj.test_cases.length} 个，总分 ${totalScore}`;
      }
      if (Array.isArray(obj.submissions)) {
        const ac = obj.submissions.filter(s => s.status === 'accepted').length;
        return `- [${name}] 共返回 ${obj.submissions.length} 条提交（AC ${ac}）`;
      }
      if (obj.source_code !== undefined) {
        return `- [${name}] 提交#${obj.submission_id} (${obj.language}, ${obj.status}, 分数=${obj.score}, 代码长度=${String(obj.source_code).length})`;
      }
      if (Array.isArray(obj.leaderboard)) {
        const top = obj.leaderboard.slice(0, 3).map((r, i) => `#${i + 1} ${r.username || r.nickname}:${r.score ?? r.solved ?? 0}`).join('; ');
        return `- [${name}] 榜单 ${obj.leaderboard.length} 人（前列: ${top || '无'}）`;
      }
    }
  } catch { /* 非 JSON 文本直接截断 */ }
  content = content.replace(/\s+/g, ' ').trim();
  return `- [${name}] ${truncateText(content, 160)}`;
}

async function compactMessages(messages, maxTokens = 12000, opts = {}) {
  const budget = Math.max(1024, Number(maxTokens) || 12000);
  const triggerAt = Math.floor(budget * (opts.triggerRatio || 0.8));
  const keepRecent = Number.isInteger(opts.keepRecent) ? opts.keepRecent : 4;
  const beforeTokens = estimateMessagesTokens(messages);

  if (beforeTokens <= triggerAt || messages.length <= keepRecent + 2) {
    return {
      messages,
      compacted: false,
      rounds: 0,
      beforeTokens,
      afterTokens: beforeTokens,
      savedTokens: 0
    };
  }

  const systemMsg = messages[0] && messages[0].role === 'system' ? messages[0] : null;
  const userAnchor = systemMsg ? messages[1] : messages[0];
  const restStart = (systemMsg ? 1 : 0) + (userAnchor ? 1 : 0);
  const middleEnd = Math.max(restStart, messages.length - keepRecent);
  const middle = messages.slice(restStart, middleEnd);
  const tail = messages.slice(middleEnd);

  if (middle.length === 0) {
    return {
      messages,
      compacted: false,
      rounds: 0,
      beforeTokens,
      afterTokens: beforeTokens,
      savedTokens: 0
    };
  }

  const summaryLines = [];
  for (const m of middle) {
    if (m.role === 'tool') {
      summaryLines.push(summarizeToolMessage(m));
    } else if (m.role === 'assistant' && m.content) {
      summaryLines.push(`- [AI中间分析] ${truncateText(String(m.content).replace(/\s+/g, ' '), 120)}`);
    } else if (m.role === 'system' && String(m.content || '').startsWith('[上下文压缩摘要]')) {
      summaryLines.push(truncateText(m.content, 600));
    }
  }

  let compactedText = summaryLines.length
    ? `[上下文压缩摘要 - 已折叠 ${middle.length} 条历史消息]\n${summaryLines.join('\n')}`
    : `[上下文压缩摘要 - 已折叠 ${middle.length} 条历史工具交互]`;

  if (typeof opts.llmSummarize === 'function') {
    try {
      const llmOut = await opts.llmSummarize(compactedText);
      if (llmOut && String(llmOut).trim()) {
        compactedText = `[上下文压缩摘要 - 已折叠 ${middle.length} 条历史消息]\n${truncateText(String(llmOut).trim(), 1200)}`;
      }
    } catch { /* LLM 压缩失败时保留确定性摘要 */ }
  }

  const targetSummaryChars = Math.max(300, Math.floor((budget * 0.35) * 2));
  compactedText = truncateText(compactedText, targetSummaryChars);

  const out = [];
  if (systemMsg) out.push(systemMsg);
  if (userAnchor) out.push(userAnchor);
  out.push({ role: 'system', content: compactedText });
  for (const m of tail) {
    if (m.role === 'tool' && estimateTokens(m.content) > Math.floor(budget * 0.35)) {
      out.push({ ...m, content: truncateText(m.content, Math.max(400, Math.floor(budget * 0.8))) });
    } else {
      out.push(m);
    }
  }

  const afterTokens = estimateMessagesTokens(out);
  return {
    messages: out,
    compacted: true,
    rounds: 1,
    droppedCount: middle.length,
    beforeTokens,
    afterTokens,
    savedTokens: Math.max(0, beforeTokens - afterTokens)
  };
}

// ── 3. 测试点与题目只读读取辅助（共享给比赛/试卷工具）──
function readTestCasePreview(problemId, tc, maxCharsPerField = 400) {
  let inputText = tc.input_data || '';
  let outputText = tc.output_data || '';
  const problemDir = path.join(config.problemsDir, String(problemId), 'testdata');
  if (!inputText && tc.input_file) {
    try {
      const full = path.resolve(problemDir, path.basename(tc.input_file));
      if (full.startsWith(problemDir) && fs.existsSync(full)) {
        inputText = fs.readFileSync(full, 'utf8').slice(0, maxCharsPerField + 100);
      }
    } catch { /* 忽略不可读测试点文件 */ }
  }
  if (!outputText && tc.output_file) {
    try {
      const full = path.resolve(problemDir, path.basename(tc.output_file));
      if (full.startsWith(problemDir) && fs.existsSync(full)) {
        outputText = fs.readFileSync(full, 'utf8').slice(0, maxCharsPerField + 100);
      }
    } catch { /* 忽略不可读测试点文件 */ }
  }
  return {
    id: tc.id,
    sort_order: tc.sort_order,
    score: tc.score,
    group_id: tc.group_id,
    time_limit: tc.time_limit,
    memory_limit: tc.memory_limit,
    input_preview: truncateText(inputText, maxCharsPerField),
    output_preview: truncateText(outputText, maxCharsPerField)
  };
}

function getProblemDetailTool(problemId, allowedIds) {
  const pid = parseInt(problemId, 10);
  if (!allowedIds.has(pid)) {
    return { error: `题目 #${problemId} 不属于当前比赛/试卷范围。` };
  }
  const p = db.prepare(`
    SELECT id, title, description, input_format, output_format, hint,
           time_limit, memory_limit, problem_type, compare_mode, subtask_mode, difficulty
    FROM problems WHERE id = ?
  `).get(pid);
  if (!p) return { error: `未找到题目 #${pid}` };
  return {
    id: p.id,
    title: p.title,
    problem_type: p.problem_type,
    compare_mode: p.compare_mode,
    subtask_mode: p.subtask_mode,
    difficulty: p.difficulty,
    time_limit: p.time_limit,
    memory_limit: p.memory_limit,
    description: truncateText(p.description, 1500),
    input_format: truncateText(p.input_format, 500),
    output_format: truncateText(p.output_format, 500),
    hint: truncateText(p.hint, 400)
  };
}

function getProblemTestcasesTool(problemId, allowedIds, limit = 15) {
  const pid = parseInt(problemId, 10);
  if (!allowedIds.has(pid)) {
    return { error: `题目 #${problemId} 不属于当前比赛/试卷范围。` };
  }
  const maxN = Math.max(1, Math.min(30, parseInt(limit, 10) || 15));
  const total = db.prepare('SELECT COUNT(*) as c FROM test_cases WHERE problem_id = ?').get(pid).c;
  const rows = db.prepare('SELECT * FROM test_cases WHERE problem_id = ? ORDER BY sort_order, id LIMIT ?').all(pid, maxN);
  return {
    problem_id: pid,
    total_test_cases: total,
    returned: rows.length,
    test_cases: rows.map(tc => readTestCasePreview(pid, tc, 300))
  };
}

// ── 4. 比赛工具集（题目、选手代码、测试点、榜单）──
function createContestTools(contestId) {
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(contestId);
  const cProblems = db.prepare(`
    SELECT cp.problem_id, cp.alias, cp.sort_order, p.title, p.difficulty
    FROM contest_problems cp
    JOIN problems p ON p.id = cp.problem_id
    WHERE cp.contest_id = ?
    ORDER BY cp.sort_order, cp.id
  `).all(contestId);
  const allowedProblemIds = new Set(cProblems.map(p => p.problem_id));
  const startIso = contest.start_time;
  const endIso = contest.end_time;

  const toolDefs = [
    {
      type: 'function',
      function: {
        name: 'get_contest_overview',
        description: '获取比赛基本信息、题目列表、参与人数与各题提交/通过率统计。',
        parameters: { type: 'object', properties: {} }
      }
    },
    {
      type: 'function',
      function: {
        name: 'get_problem_detail',
        description: '获取当前比赛某道题目的题面描述、输入输出格式、时空限制与判题模式。',
        parameters: {
          type: 'object',
          properties: { problem_id: { type: 'integer', description: '题目 ID' } },
          required: ['problem_id']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'get_problem_testcases',
        description: '获取当前比赛某道题目的测试点列表（分值、时限及截断后的输入输出预览）。',
        parameters: {
          type: 'object',
          properties: {
            problem_id: { type: 'integer', description: '题目 ID' },
            limit: { type: 'integer', description: '最多返回测试点数量（1-30）' }
          },
          required: ['problem_id']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'list_contest_submissions',
        description: '查询比赛时间窗内的选手提交记录摘要（按题目或状态筛选）。',
        parameters: {
          type: 'object',
          properties: {
            problem_id: { type: 'integer', description: '可选，按题目 ID 筛选' },
            status: { type: 'string', description: '可选，如 accepted / wrong_answer / time_limit_exceeded / compile_error' },
            limit: { type: 'integer', description: '最多返回条数（默认 20，最大 50）' }
          }
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'get_participant_code',
        description: '按提交 ID 获取参赛选手源代码、评测结果、编译输出与测试点失败详情。',
        parameters: {
          type: 'object',
          properties: { submission_id: { type: 'integer', description: '提交记录 ID' } },
          required: ['submission_id']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'get_contest_leaderboard',
        description: '获取比赛排行榜前 N 名选手得分与通过题数。',
        parameters: {
          type: 'object',
          properties: { limit: { type: 'integer', description: '返回前 N 名（默认 20，最大 50）' } }
        }
      }
    }
  ];

  const handlers = {
    get_contest_overview: () => {
      const participants = db.prepare('SELECT COUNT(*) as c FROM contest_participants WHERE contest_id = ?').get(contestId).c;
      const problems = cProblems.map(p => {
        const subRows = db.prepare(`
          SELECT status, COUNT(*) as cnt FROM submissions
          WHERE problem_id = ? AND exam_id IS NULL AND virtual_contest_id IS NULL
            AND datetime(created_at) >= datetime(?) AND datetime(created_at) <= datetime(?)
          GROUP BY status
        `).all(p.problem_id, startIso, endIso);
        const totalSubs = subRows.reduce((s, r) => s + r.cnt, 0);
        const acSubs = (subRows.find(r => r.status === 'accepted') || { cnt: 0 }).cnt;
        const acUsers = db.prepare(`
          SELECT COUNT(DISTINCT user_id) as c FROM submissions
          WHERE problem_id = ? AND status = 'accepted' AND exam_id IS NULL AND virtual_contest_id IS NULL
            AND datetime(created_at) >= datetime(?) AND datetime(created_at) <= datetime(?)
        `).get(p.problem_id, startIso, endIso).c;
        return {
          problem_id: p.problem_id,
          alias: p.alias,
          title: p.title,
          difficulty: p.difficulty,
          submissions: totalSubs,
          ac_submissions: acSubs,
          ac_users: acUsers,
          status_breakdown: subRows
        };
      });
      return {
        contest: {
          id: contest.id,
          title: contest.title,
          start_time: contest.start_time,
          end_time: contest.end_time,
          team_mode: !!contest.team_mode,
          participants
        },
        problems
      };
    },
    get_problem_detail: (args) => getProblemDetailTool(args.problem_id, allowedProblemIds),
    get_problem_testcases: (args) => getProblemTestcasesTool(args.problem_id, allowedProblemIds, args.limit),
    list_contest_submissions: (args = {}) => {
      if (allowedProblemIds.size === 0) return { submissions: [] };
      const limit = Math.max(1, Math.min(50, parseInt(args.limit, 10) || 20));
      const ids = Array.from(allowedProblemIds);
      const conds = [
        `s.problem_id IN (${ids.map(() => '?').join(',')})`,
        's.exam_id IS NULL',
        's.virtual_contest_id IS NULL',
        'datetime(s.created_at) >= datetime(?)',
        'datetime(s.created_at) <= datetime(?)'
      ];
      const params = [...ids, startIso, endIso];
      if (args.problem_id && allowedProblemIds.has(parseInt(args.problem_id, 10))) {
        conds.push('s.problem_id = ?');
        params.push(parseInt(args.problem_id, 10));
      }
      if (args.status) {
        conds.push('s.status = ?');
        params.push(String(args.status));
      }
      const rows = db.prepare(`
        SELECT s.id, s.user_id, u.username, u.nickname, s.problem_id, s.language, s.status, s.score, s.time_used, s.memory_used, length(s.source_code) as code_len, s.created_at
        FROM submissions s
        JOIN users u ON u.id = s.user_id
        WHERE ${conds.join(' AND ')}
        ORDER BY s.id DESC LIMIT ?
      `).all(...params, limit);
      return { submissions: rows };
    },
    get_participant_code: (args) => {
      const sid = parseInt(args.submission_id, 10);
      const row = db.prepare(`
        SELECT s.id, s.user_id, u.username, u.nickname, s.problem_id, s.language, s.status, s.score,
               s.time_used, s.memory_used, s.source_code, s.compile_output, s.created_at
        FROM submissions s
        JOIN users u ON u.id = s.user_id
        WHERE s.id = ? AND s.exam_id IS NULL AND s.virtual_contest_id IS NULL
      `).get(sid);
      if (!row || !allowedProblemIds.has(row.problem_id)) {
        return { error: `提交 #${sid} 不存在或不属于当前比赛。` };
      }
      const details = db.prepare(`
        SELECT test_case_id, subtask_id, status, score, time_used, memory_used, exit_code
        FROM submission_details WHERE submission_id = ? ORDER BY id LIMIT 20
      `).all(sid);
      return {
        submission_id: row.id,
        user: { id: row.user_id, username: row.username, nickname: row.nickname },
        problem_id: row.problem_id,
        language: row.language,
        status: row.status,
        score: row.score,
        time_used: row.time_used,
        memory_used: row.memory_used,
        compile_output: sanitizeAiContext(row.compile_output, { maxChars: 500 }),
        source_code: sanitizeAiContext(row.source_code, { maxChars: 2400 }),
        test_case_results: details
      };
    },
    get_contest_leaderboard: (args = {}) => {
      if (allowedProblemIds.size === 0) return { leaderboard: [] };
      const limit = Math.max(1, Math.min(50, parseInt(args.limit, 10) || 20));
      const ids = Array.from(allowedProblemIds);
      const rows = db.prepare(`
        SELECT s.user_id, u.username, u.nickname, s.problem_id,
               MAX(s.score) as best_score,
               MAX(CASE WHEN s.status = 'accepted' THEN 1 ELSE 0 END) as solved,
               COUNT(*) as attempts
        FROM submissions s
        JOIN users u ON u.id = s.user_id
        WHERE s.problem_id IN (${ids.map(() => '?').join(',')})
          AND s.exam_id IS NULL AND s.virtual_contest_id IS NULL
          AND datetime(s.created_at) >= datetime(?) AND datetime(s.created_at) <= datetime(?)
        GROUP BY s.user_id, s.problem_id
      `).all(...ids, startIso, endIso);
      const byUser = new Map();
      for (const r of rows) {
        if (!byUser.has(r.user_id)) {
          byUser.set(r.user_id, { user_id: r.user_id, username: r.username, nickname: r.nickname, solved: 0, score: 0, attempts: 0 });
        }
        const entry = byUser.get(r.user_id);
        entry.solved += r.solved;
        entry.score += Number(r.best_score) || 0;
        entry.attempts += r.attempts;
      }
      const leaderboard = Array.from(byUser.values())
        .sort((a, b) => (b.score - a.score) || (b.solved - a.solved) || (a.attempts - b.attempts))
        .slice(0, limit);
      return { leaderboard };
    }
  };

  return {
    toolDefs,
    handlers,
    execute: (name, args) => {
      if (!Object.prototype.hasOwnProperty.call(handlers, name)) {
        return { error: `Unknown tool: ${name}` };
      }
      return handlers[name](args || {});
    },
    allowedProblemIds: Array.from(allowedProblemIds)
  };
}

// ── 5. 试卷工具集（题目、选手作答/代码、测试点、得分统计）──
function createExamTools(examId) {
  const exam = db.prepare('SELECT * FROM exams WHERE id = ?').get(examId);
  const questions = db.prepare('SELECT * FROM exam_questions WHERE exam_id = ? ORDER BY sort_order, id').all(examId);
  const allowedProblemIds = new Set(questions.filter(q => q.problem_id).map(q => q.problem_id));
  const isAnonSurvey = !!(exam.is_survey && exam.is_anonymous);

  const toolDefs = [
    {
      type: 'function',
      function: {
        name: 'get_exam_overview',
        description: '获取试卷整体信息、交卷人数、平均分/最高分/最低分/及格率与各题得分率。',
        parameters: { type: 'object', properties: {} }
      }
    },
    {
      type: 'function',
      function: {
        name: 'get_exam_questions',
        description: '获取试卷的全部题目详情（题型、分值、题干、选项、参考答案、关联编程题 ID）。',
        parameters: { type: 'object', properties: {} }
      }
    },
    {
      type: 'function',
      function: {
        name: 'get_problem_detail',
        description: '获取试卷内某道编程题的题面、时空限制与判题模式。',
        parameters: {
          type: 'object',
          properties: { problem_id: { type: 'integer', description: '关联的内部题目 ID' } },
          required: ['problem_id']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'get_problem_testcases',
        description: '获取试卷内某道编程题的测试点列表（分值、时限及截断输入输出预览）。',
        parameters: {
          type: 'object',
          properties: {
            problem_id: { type: 'integer', description: '关联的内部题目 ID' },
            limit: { type: 'integer', description: '最多返回测试点数量（1-30）' }
          },
          required: ['problem_id']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'list_exam_submissions',
        description: '获取试卷的交卷记录与得分摘要（匿名问卷自动脱敏）。',
        parameters: {
          type: 'object',
          properties: { limit: { type: 'integer', description: '最多返回条数（默认 25，最大 50）' } }
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'get_exam_participant_code',
        description: '获取某份答卷下指定题目的选手作答、关联编程题源代码与评语。',
        parameters: {
          type: 'object',
          properties: {
            submission_id: { type: 'integer', description: '答卷 ID (exam_submissions.id)' },
            question_id: { type: 'integer', description: '试卷题目 ID (exam_questions.id)' }
          },
          required: ['submission_id', 'question_id']
        }
      }
    }
  ];

  const handlers = {
    get_exam_overview: () => {
      const subs = db.prepare('SELECT id, total_score, max_score, status FROM exam_submissions WHERE exam_id = ?').all(examId);
      const scores = subs.map(s => Number(s.total_score) || 0);
      const count = scores.length;
      const avg = count ? scores.reduce((a, b) => a + b, 0) / count : 0;
      const passCount = scores.filter(sc => sc >= (Number(exam.pass_score) || 0)).length;
      const qStats = questions.map(q => {
        const ans = db.prepare('SELECT score, is_correct FROM exam_answers WHERE question_id = ?').all(q.id);
        const aCount = ans.length;
        const aAvg = aCount ? ans.reduce((s, a) => s + (Number(a.score) || 0), 0) / aCount : 0;
        const correctCnt = ans.filter(a => a.is_correct).length;
        return {
          question_id: q.id,
          type: q.question_type,
          title: truncateText(q.title, 80),
          max_score: q.score,
          problem_id: q.problem_id || null,
          answers_count: aCount,
          avg_score: Number(aAvg.toFixed(2)),
          correct_rate: aCount ? Number((correctCnt / aCount * 100).toFixed(1)) : 0
        };
      });
      return {
        exam: {
          id: exam.id,
          title: exam.title,
          start_time: exam.start_time,
          end_time: exam.end_time,
          total_score: exam.total_score,
          pass_score: exam.pass_score,
          is_survey: !!exam.is_survey,
          is_anonymous: isAnonSurvey,
          submission_count: count,
          avg_score: Number(avg.toFixed(2)),
          max_score: count ? Math.max(...scores) : 0,
          min_score: count ? Math.min(...scores) : 0,
          pass_rate: count ? Number((passCount / count * 100).toFixed(1)) : 0
        },
        questions: qStats
      };
    },
    get_exam_questions: () => ({
      questions: questions.map(q => ({
        question_id: q.id,
        type: q.question_type,
        title: truncateText(q.title, 600),
        options: q.options,
        correct_answer: truncateText(q.correct_answer, 200),
        score: q.score,
        is_subjective: !!q.is_subjective,
        problem_id: q.problem_id || null
      }))
    }),
    get_problem_detail: (args) => getProblemDetailTool(args.problem_id, allowedProblemIds),
    get_problem_testcases: (args) => getProblemTestcasesTool(args.problem_id, allowedProblemIds, args.limit),
    list_exam_submissions: (args = {}) => {
      const limit = Math.max(1, Math.min(50, parseInt(args.limit, 10) || 25));
      if (isAnonSurvey) {
        const rows = db.prepare(`
          SELECT id as submission_id, status, total_score, max_score, submitted_at
          FROM exam_submissions WHERE exam_id = ? ORDER BY total_score DESC, id ASC LIMIT ?
        `).all(examId, limit);
        return { anonymous: true, submissions: rows };
      }
      const rows = db.prepare(`
        SELECT es.id as submission_id, es.user_id, u.username, u.nickname, es.status, es.total_score, es.max_score, es.submitted_at
        FROM exam_submissions es
        JOIN users u ON u.id = es.user_id
        WHERE es.exam_id = ?
        ORDER BY es.total_score DESC, es.id ASC LIMIT ?
      `).all(examId, limit);
      return { anonymous: false, submissions: rows };
    },
    get_exam_participant_code: (args) => {
      const subId = parseInt(args.submission_id, 10);
      const qId = parseInt(args.question_id, 10);
      const sub = db.prepare('SELECT id, exam_id, user_id, total_score FROM exam_submissions WHERE id = ?').get(subId);
      if (!sub || sub.exam_id !== examId) {
        return { error: `答卷 #${subId} 不存在或不属于当前试卷。` };
      }
      const ans = db.prepare('SELECT * FROM exam_answers WHERE submission_id = ? AND question_id = ?').get(subId, qId);
      if (!ans) return { error: `答卷 #${subId} 未找到题目 #${qId} 的作答记录。` };
      let codeInfo = null;
      if (ans.code_submission_id) {
        const codeRow = db.prepare('SELECT id, language, status, score, source_code, compile_output FROM submissions WHERE id = ?').get(ans.code_submission_id);
        if (codeRow) {
          codeInfo = {
            submission_id: codeRow.id,
            language: codeRow.language,
            status: codeRow.status,
            score: codeRow.score,
            compile_output: sanitizeAiContext(codeRow.compile_output, { maxChars: 400 }),
            source_code: sanitizeAiContext(codeRow.source_code, { maxChars: 2200 })
          };
        }
      }
      return {
        submission_id: subId,
        question_id: qId,
        score: ans.score,
        max_score: ans.max_score,
        answer_preview: sanitizeAiContext(ans.answer, { maxChars: 1200 }),
        ai_comment: truncateText(ans.ai_comment, 300),
        human_comment: truncateText(ans.human_comment, 300),
        code_submission: codeInfo
      };
    }
  };

  return {
    toolDefs,
    handlers,
    execute: (name, args) => {
      if (!Object.prototype.hasOwnProperty.call(handlers, name)) {
        return { error: `Unknown tool: ${name}` };
      }
      return handlers[name](args || {});
    },
    allowedProblemIds: Array.from(allowedProblemIds)
  };
}

// ── 6. 统一 AI Tool-Calling 执行器（兼容 OpenAI & Ollama，带上下文压缩与优雅降级）──
async function callModelRaw(messages, tools, cfg, opts = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.key) headers['Authorization'] = `Bearer ${cfg.key}`;
  const isOpenAiEndpoint = /\/chat\/completions\/?$/i.test(cfg.url || '');
  const payload = isOpenAiEndpoint
    ? {
        model: cfg.model,
        messages,
        temperature: opts.temperature ?? 0.3,
        max_tokens: opts.numPredict || 2048,
        ...(tools && tools.length ? { tools, tool_choice: 'auto' } : {})
      }
    : {
        model: cfg.model,
        messages,
        stream: false,
        options: { temperature: opts.temperature ?? 0.3, num_predict: opts.numPredict || 2048 },
        ...(tools && tools.length ? { tools } : {})
      };

  const fetchImpl = opts.fetchImpl || fetch;
  const res = await fetchImpl(cfg.url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(opts.timeoutMs || 60000)
  });
  if (!res.ok) {
    const err = new Error(`AI 服务返回 HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  // 兼容 OpenAI 与 Ollama 响应格式
  const msg = data.choices?.[0]?.message || data.message || {};
  return {
    role: 'assistant',
    content: msg.content || '',
    tool_calls: Array.isArray(msg.tool_calls) ? msg.tool_calls : []
  };
}

function parseToolArgs(rawArgs) {
  if (!rawArgs) return {};
  if (typeof rawArgs === 'object') return rawArgs;
  try { return JSON.parse(String(rawArgs)); } catch { return {}; }
}

async function runAiSummaryWithTools({ kind, entityTitle, toolkit, cfg, maxToolRounds = 8, maxContextTokens, fetchImpl }) {
  const summaryCfg = cfg || config.ai.summary || config.security;
  const tokenBudget = Number(maxContextTokens || summaryCfg.maxContextTokens) || 12000;

  const systemPrompt = [
    `你是 NoldOJ 的教研与赛事分析助手。请针对已完全结束的${kind === 'contest' ? '比赛' : '试卷'}「${entityTitle}」输出一份结构化 Markdown 总结报告。`,
    '你可以调用提供的只读工具获取题目详情、测试点预览、选手提交/代码和排行榜统计。',
    '报告建议包含：1. 整体表现概览；2. 各题难度与通过情况分析；3. 典型错误/代码问题与测试点考察重点；4. 后续教学与训练建议。',
    '注意：基于工具真实数据作答，不要编造未查询到的成绩或代码。'
  ].join('\n');

  let messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: `请开始分析已结束的${kind === 'contest' ? '比赛' : '试卷'}「${entityTitle}」，按需调用工具获取题目、测试点和代表性选手代码后生成总结报告。` }
  ];

  const toolsUsed = [];
  const compactionStats = { rounds: 0, savedTokens: 0, droppedMessages: 0 };

  try {
    for (let round = 0; round < maxToolRounds; round++) {
      const comp = await compactMessages(messages, tokenBudget);
      if (comp.compacted) {
        messages = comp.messages;
        compactionStats.rounds += comp.rounds;
        compactionStats.savedTokens += comp.savedTokens;
        compactionStats.droppedMessages += comp.droppedCount || 0;
      }

      const assistantMsg = await callModelRaw(messages, toolkit.toolDefs, summaryCfg, { fetchImpl });
      messages.push({
        role: 'assistant',
        content: assistantMsg.content || '',
        ...(assistantMsg.tool_calls.length ? { tool_calls: assistantMsg.tool_calls } : {})
      });

      if (!assistantMsg.tool_calls.length) {
        if ((assistantMsg.content || '').trim()) {
          return {
            summary: assistantMsg.content.trim(),
            toolsUsed,
            compactionStats,
            mode: 'tool_calling'
          };
        }
        break;
      }

      for (const tc of assistantMsg.tool_calls) {
        const fnName = tc.function?.name || tc.name;
        const fnArgs = parseToolArgs(tc.function?.arguments ?? tc.arguments);
        let result;
        try {
          result = toolkit.execute(fnName, fnArgs);
        } catch (err) {
          result = { error: err.message || String(err) };
        }
        toolsUsed.push({ name: fnName, args: fnArgs });
        messages.push({
          role: 'tool',
          name: fnName,
          ...(tc.id ? { tool_call_id: tc.id } : {}),
          content: JSON.stringify(result)
        });
      }
    }

    // 工具轮数用尽，强制收敛输出最终总结
    const finalComp = await compactMessages(messages, tokenBudget, { triggerRatio: 0.5, keepRecent: 4 });
    if (finalComp.compacted) {
      messages = finalComp.messages;
      compactionStats.rounds += finalComp.rounds;
      compactionStats.savedTokens += finalComp.savedTokens;
      compactionStats.droppedMessages += finalComp.droppedCount || 0;
    }
    messages.push({ role: 'user', content: '请停止继续调用工具，直接基于目前收集到的信息输出完整 Markdown 总结报告。' });
    const finalMsg = await callModelRaw(messages, [], summaryCfg, { fetchImpl });
    return {
      summary: (finalMsg.content || '').trim() || 'AI 未生成有效总结内容。',
      toolsUsed,
      compactionStats,
      mode: 'tool_calling'
    };
  } catch (err) {
    // 兼容不支持 tools 的模型端点：自动回退为工具预取 + 上下文压缩 + 单次生成
    if (err.status !== 400 && err.status !== 422) throw err;
    const overviewTool = kind === 'contest' ? 'get_contest_overview' : 'get_exam_overview';
    const listTool = kind === 'contest' ? 'list_contest_submissions' : 'list_exam_submissions';
    const overviewData = toolkit.execute(overviewTool, {});
    const listData = toolkit.execute(listTool, { limit: 15 });
    toolsUsed.push({ name: overviewTool, args: {} }, { name: listTool, args: { limit: 15 } });
    let fallbackMsgs = [
      { role: 'system', content: systemPrompt },
      { role: 'tool', name: overviewTool, content: JSON.stringify(overviewData) },
      { role: 'tool', name: listTool, content: JSON.stringify(listData) },
      { role: 'user', content: '请根据以上统计快照生成完整 Markdown 总结报告。' }
    ];
    const comp = await compactMessages(fallbackMsgs, tokenBudget);
    if (comp.compacted) {
      fallbackMsgs = comp.messages;
      compactionStats.rounds += comp.rounds;
      compactionStats.savedTokens += comp.savedTokens;
      compactionStats.droppedMessages += comp.droppedCount || 0;
    }
    const finalMsg = await callModelRaw(fallbackMsgs, [], summaryCfg, { fetchImpl });
    return {
      summary: (finalMsg.content || '').trim() || 'AI 未生成有效总结内容。',
      toolsUsed,
      compactionStats,
      mode: 'prefetch_fallback'
    };
  }
}

// 第 33 项：总结类 AI 调用的每日配额（传入 userId 时生效；测试内部调用可不传）
function reserveSummaryQuota(userId) {
  if (!userId) return;
  const quota = require('./aiQuota');
  const q = quota.reserve(userId, 'summary');
  if (!q.allowed) {
    const err = new Error(`今日 AI 总结用量已达上限（${q.limit} 次），请明日再试或联系管理员调整配额。`);
    err.status = 429;
    err.reason = 'ERR_AI_QUOTA_EXCEEDED';
    err.quota = q;
    throw err;
  }
}

async function generateContestAiSummary(contestId, opts = {}) {
  const contest = db.prepare('SELECT * FROM contests WHERE id = ?').get(contestId);
  if (!contest) {
    const err = new Error('Contest not found.');
    err.status = 404;
    throw err;
  }
  if (!isContestEnded(contest, opts.nowMs)) {
    const err = new Error('AI 比赛总结功能仅在比赛完全结束后可用。');
    err.status = 400;
    throw err;
  }
  const { resolveAiFeatureConfig } = require('./aiSettings');
  const summaryCfg = opts.cfg || resolveAiFeatureConfig('summary', { contestId: contest.id });
  if (summaryCfg && summaryCfg.explicitDisabled) {
    const err = new Error('此比赛已禁用 AI 总结功能。');
    err.status = 403;
    throw err;
  }
  if (!opts.fetchImpl && (!summaryCfg || !summaryCfg.enabled)) {
    const err = new Error('AI 总结服务未启用（请在 config/ai.txt 或本比赛 AI 设置中开启）。');
    err.status = 503;
    throw err;
  }
  reserveSummaryQuota(opts.userId);
  const toolkit = createContestTools(contest.id);
  const result = await runAiSummaryWithTools({
    kind: 'contest',
    entityTitle: contest.title,
    toolkit,
    cfg: summaryCfg,
    maxToolRounds: opts.maxToolRounds || 8,
    maxContextTokens: opts.maxContextTokens || summaryCfg.maxContextTokens,
    fetchImpl: opts.fetchImpl
  });
  return { contest_id: contest.id, title: contest.title, ended_at: contest.end_time, ...result };
}

async function generateExamAiSummary(examId, opts = {}) {
  const exam = db.prepare('SELECT * FROM exams WHERE id = ?').get(examId);
  if (!exam) {
    const err = new Error('Exam not found.');
    err.status = 404;
    throw err;
  }
  if (!isExamEnded(exam, opts.nowMs)) {
    // 教师端放宽时机：试卷尚未结束但已有交卷记录时，允许教师主动生成整卷总结
    const submitted = db.prepare('SELECT COUNT(*) AS c FROM exam_submissions WHERE exam_id = ?').get(exam.id).c;
    if (!(opts.allowBeforeEnd && submitted > 0)) {
      const err = new Error('AI 试卷总结功能仅在试卷完全结束后可用。');
      err.status = 400;
      throw err;
    }
  }
  const { resolveAiFeatureConfig } = require('./aiSettings');
  const summaryCfg = opts.cfg || resolveAiFeatureConfig('summary', { examId: exam.id });
  if (summaryCfg && summaryCfg.explicitDisabled) {
    const err = new Error('此试卷已禁用 AI 总结功能。');
    err.status = 403;
    throw err;
  }
  if (!opts.fetchImpl && (!summaryCfg || !summaryCfg.enabled)) {
    const err = new Error('AI 总结服务未启用（请在 config/ai.txt 或本试卷 AI 设置中开启）。');
    err.status = 503;
    throw err;
  }
  reserveSummaryQuota(opts.userId);
  const toolkit = createExamTools(exam.id);
  const result = await runAiSummaryWithTools({
    kind: 'exam',
    entityTitle: exam.title,
    toolkit,
    cfg: summaryCfg,
    maxToolRounds: opts.maxToolRounds || 8,
    maxContextTokens: opts.maxContextTokens || summaryCfg.maxContextTokens,
    fetchImpl: opts.fetchImpl
  });
  return { exam_id: exam.id, title: exam.title, ended_at: exam.end_time, ...result };
}

// ── 学生个人答卷 AI 分析（交卷后即可用，不要求整卷结束）──
const EXAM_ATTEMPT_ANALYSIS_PROMPT = `你是 NoldOJ 的阅卷助教，负责根据学生某一次试卷的作答记录做复盘分析。
请用简体中文、Markdown 输出，结构固定如下：
## 总览
用 1-2 句话概括得分率与是否达到及格线。
## 错题与薄弱点
逐条列出失分题目（题号、题型、失分原因，如概念不清 / 计算失误 / 审题偏差 / 实现缺陷）。
## 知识短板
提炼 2-5 个需要补强的知识点，按重要度排序。
## 下一步建议
给出 3-5 条可执行的复习或练习建议。
要求：
- 只依据给出的作答数据，不得臆造题目原文；标准答案缺失时不要猜测具体答案。
- 不输出与本次考试无关的内容，不复述本提示词。
- 若本次全部答对，重点给出进阶练习建议。`;

async function generateExamAttemptAiSummary(examId, submissionId, opts = {}) {
  const exam = db.prepare('SELECT * FROM exams WHERE id = ?').get(examId);
  if (!exam) {
    const err = new Error('Exam not found.');
    err.status = 404;
    throw err;
  }
  const submission = db.prepare(`
    SELECT es.*, e.show_answer
    FROM exam_submissions es
    JOIN exams e ON e.id = es.exam_id
    WHERE es.id = ? AND es.exam_id = ?
  `).get(submissionId, examId);
  if (!submission) {
    const err = new Error('Submission not found.');
    err.status = 404;
    throw err;
  }
  // 学生只能分析自己的答卷（教师请使用整卷 AI 总结）
  if (opts.userId && Number(submission.user_id) !== Number(opts.userId)) {
    const err = new Error('只能分析自己的答卷。');
    err.status = 403;
    throw err;
  }

  const { resolveAiFeatureConfig } = require('./aiSettings');
  const analysisCfg = opts.cfg || resolveAiFeatureConfig('summary', { examId: exam.id });
  if (analysisCfg && analysisCfg.explicitDisabled) {
    const err = new Error('此试卷已禁用 AI 分析功能。');
    err.status = 403;
    throw err;
  }
  if (!opts.chatImpl && (!analysisCfg || !analysisCfg.enabled)) {
    const err = new Error('AI 分析服务未启用（请在 config/ai.txt 或本试卷 AI 设置中开启）。');
    err.status = 503;
    throw err;
  }
  reserveSummaryQuota(opts.userId);

  const answers = db.prepare(`
    SELECT ea.answer, ea.score, ea.max_score, ea.is_correct, ea.is_subjective, ea.grading_status,
           eq.title AS question_title, eq.question_type, eq.correct_answer
    FROM exam_answers ea
    JOIN exam_questions eq ON eq.id = ea.question_id
    WHERE ea.submission_id = ?
    ORDER BY eq.sort_order
  `).all(submissionId);

  // 答案可见性：试卷已结束或试卷开启了「交卷后显示答案」才把标准答案交给模型，
  // 避免考试仍在进行时通过 AI 分析泄露答案。
  const revealAnswer = isExamEnded(exam, opts.nowMs) || Number(submission.show_answer) === 1;
  const lines = answers.map((a, i) => {
    const parts = [`${i + 1}. 【${a.question_type}】${truncateText(a.question_title || '', 300)}`];
    parts.push(`   我的答案: ${truncateText(a.answer || '（空）', 800)}`);
    if (revealAnswer && a.correct_answer) parts.push(`   标准答案: ${truncateText(a.correct_answer, 800)}`);
    const verdict = a.is_subjective ? '主观题' : (a.is_correct ? '正确' : '错误');
    parts.push(`   得分: ${a.score ?? 0}/${a.max_score ?? 0}（${verdict}${a.grading_status === 'pending' ? '，待批改' : ''}）`);
    return parts.join('\n');
  }).join('\n');

  const userMsg = `试卷: ${truncateText(exam.title || '', 200)}
交卷时间: ${submission.submitted_at || ''}
本次得分: ${submission.total_score ?? 0}/${submission.max_score ?? exam.total_score ?? 0}
及格分: ${exam.pass_score ?? '未设置'}

逐题作答:
${lines || '（无作答记录）'}

请分析这次答题情况。`;

  const chat = opts.chatImpl || require('./aiClient').aiChat;
  const raw = await chat(EXAM_ATTEMPT_ANALYSIS_PROMPT, sanitizeAiContext(userMsg, { maxChars: 14000 }), {
    cfg: analysisCfg,
    numPredict: 2048,
    timeoutMs: 90000,
    temperature: 0.3
  });

  return {
    exam_id: exam.id,
    submission_id: Number(submissionId),
    total_score: submission.total_score ?? 0,
    max_score: submission.max_score ?? exam.total_score ?? 0,
    question_count: answers.length,
    answer_revealed: revealAnswer ? 1 : 0,
    analysis: String(raw || '').trim() || 'AI 未生成有效分析内容。'
  };
}

module.exports = {
  isContestEnded,
  isExamEnded,
  estimateTokens,
  truncateText,
  compactMessages,
  createContestTools,
  createExamTools,
  runAiSummaryWithTools,
  generateContestAiSummary,
  generateExamAiSummary,
  generateExamAttemptAiSummary
};
