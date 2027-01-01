// test/ai-summary.test.js —— AI 总结（结束时间门禁、工具封装、上下文压缩、多轮 tool_calls 与降级）
'use strict';

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('ai-summary');
const db = require('../database/db');
const {
  isContestEnded,
  isExamEnded,
  compactMessages,
  createContestTools,
  createExamTools,
  generateContestAiSummary,
  generateExamAiSummary
} = require('../services/aiSummary');

describe('AI 总结服务', () => {
  let uid;
  let pid;
  let endedContestId;
  let runningContestId;
  let endedExamId;
  let noEndExamId;

  before(async () => {
    await db.initDB();
    const tag = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    uid = Number(db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES (?, 'h', '小明', 'user')").run(`ai_stu_${tag}`).lastInsertRowid);
    pid = Number(db.prepare("INSERT INTO problems (title, description, time_limit, memory_limit, created_by) VALUES ('A+B', '求两数之和', 1000, 256, ?)").run(uid).lastInsertRowid);
    db.prepare("INSERT INTO test_cases (problem_id, input_data, output_data, score, sort_order) VALUES (?, '1 2', '3', 100, 1)").run(pid);
    db.prepare("INSERT INTO submissions (user_id, problem_id, language, source_code, status, score, created_at) VALUES (?, ?, 'cpp', 'int main(){}', 'accepted', 100, '2025-01-01 10:10:00')").run(uid, pid);

    endedContestId = Number(db.prepare("INSERT INTO contests (title, description, start_time, end_time, created_by) VALUES ('已结束比赛', 'desc', '2025-01-01T10:00:00Z', '2025-01-01T12:00:00Z', ?)").run(uid).lastInsertRowid);
    db.prepare("INSERT INTO contest_problems (contest_id, problem_id, sort_order, alias) VALUES (?, ?, 1, 'A')").run(endedContestId, pid);
    db.prepare("INSERT INTO contest_participants (contest_id, user_id) VALUES (?, ?)").run(endedContestId, uid);

    runningContestId = Number(db.prepare("INSERT INTO contests (title, description, start_time, end_time, created_by) VALUES ('未结束比赛', 'desc', '2025-01-01T10:00:00Z', '2099-01-01T12:00:00Z', ?)").run(uid).lastInsertRowid);

    endedExamId = Number(db.prepare("INSERT INTO exams (title, description, start_time, end_time, total_score, creator_id) VALUES ('已结束试卷', 'desc', '2025-01-01T10:00:00Z', '2025-01-01T11:00:00Z', 100, ?)").run(uid).lastInsertRowid);
    db.prepare("INSERT INTO exam_questions (exam_id, question_type, title, score, problem_id, sort_order) VALUES (?, 'program', '编程题1', 100, ?, 1)").run(endedExamId, pid);
    const subId = Number(db.prepare("INSERT INTO submissions (user_id, problem_id, language, source_code, status, score) VALUES (?, ?, 'cpp', '// exam code', 'wrong_answer', 40)").run(uid, pid).lastInsertRowid);
    const esId = Number(db.prepare("INSERT INTO exam_submissions (exam_id, user_id, total_score, max_score, status) VALUES (?, ?, 40, 100, 'graded')").run(endedExamId, uid).lastInsertRowid);
    const qid = db.prepare('SELECT id FROM exam_questions WHERE exam_id = ?').get(endedExamId).id;
    db.prepare("INSERT INTO exam_answers (submission_id, question_id, answer, score, max_score, code_submission_id, grading_status) VALUES (?, ?, '', 40, 100, ?, 'human_graded')").run(esId, qid, subId);

    noEndExamId = Number(db.prepare("INSERT INTO exams (title, description, total_score, creator_id) VALUES ('无结束时间试卷', 'desc', 100, ?)").run(uid).lastInsertRowid);
  });

  it('严格结束时间门禁：未结束或无 end_time 均拒绝', async () => {
    assert.equal(isContestEnded({ end_time: '2025-01-01T00:00:00Z' }, Date.parse('2026-01-01T00:00:00Z')), true);
    assert.equal(isContestEnded({ end_time: '2099-01-01T00:00:00Z' }, Date.parse('2026-01-01T00:00:00Z')), false);
    assert.equal(isExamEnded({ end_time: null }), false);

    await assert.rejects(() => generateContestAiSummary(runningContestId, { fetchImpl: async () => ({}) }), err => err.status === 400);
    await assert.rejects(() => generateExamAiSummary(noEndExamId, { fetchImpl: async () => ({}) }), err => err.status === 400);
  });

  it('上下文压缩器在超阈值时折叠历史工具消息并节省 token', async () => {
    const msgs = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: '请总结比赛' }
    ];
    for (let i = 0; i < 8; i++) {
      msgs.push({ role: 'tool', name: 'get_participant_code', content: JSON.stringify({ submission_id: i + 1, language: 'cpp', status: 'wrong_answer', score: 0, source_code: 'int x = 1;\n'.repeat(120) }) });
    }
    msgs.push({ role: 'assistant', content: '正在汇总' });
    const result = await compactMessages(msgs, 1200, { triggerRatio: 0.5, keepRecent: 2 });
    assert.equal(result.compacted, true);
    assert.ok(result.savedTokens > 0);
    assert.ok(result.messages.length < msgs.length);
  });

  it('比赛与试卷工具封装可准确读取题目、测试点与选手代码', () => {
    const cTools = createContestTools(endedContestId);
    const overview = cTools.execute('get_contest_overview', {});
    assert.equal(overview.problems.length, 1);
    const tc = cTools.execute('get_problem_testcases', { problem_id: pid });
    assert.equal(tc.test_cases.length, 1);
    const subs = cTools.execute('list_contest_submissions', { limit: 10 });
    assert.ok(subs.submissions.length >= 1);
    const code = cTools.execute('get_participant_code', { submission_id: subs.submissions[0].id });
    assert.ok(String(code.source_code).includes('main'));

    const eTools = createExamTools(endedExamId);
    const eOverview = eTools.execute('get_exam_overview', {});
    const eQuestions = eTools.execute('get_exam_questions', {});
    assert.equal(eOverview.questions.length, 1);
    const eSubs = eTools.execute('list_exam_submissions', { limit: 10 });
    assert.equal(eSubs.submissions.length, 1);
    const eCode = eTools.execute('get_exam_participant_code', {
      submission_id: eSubs.submissions[0].submission_id,
      question_id: eQuestions.questions[0].question_id
    });
    assert.ok(JSON.stringify(eCode).includes('exam code'));
  });

  it('多轮 tool_calls 执行与 400 自动降级 prefetch_fallback', async () => {
    let round = 0;
    const mockFetch = async () => {
      round += 1;
      if (round === 1) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{ id: 'tc1', function: { name: 'get_contest_overview', arguments: '{}' } }]
              }
            }]
          })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{ message: { role: 'assistant', content: '# 比赛总结\n整体表现良好。' } }]
        })
      };
    };
    const res = await generateContestAiSummary(endedContestId, {
      cfg: { enabled: true, url: 'http://mock/v1/chat/completions', model: 'mock', key: '', maxContextTokens: 8000 },
      fetchImpl: mockFetch
    });
    assert.equal(res.mode, 'tool_calling');
    assert.ok(res.toolsUsed.some(t => t.name === 'get_contest_overview'));
    assert.ok(res.summary.includes('比赛总结'));

    // HTTP 400 降级为 prefetch_fallback
    let fbCalls = 0;
    const fallbackFetch = async (_url, init) => {
      fbCalls += 1;
      const body = JSON.parse(init.body);
      if (Array.isArray(body.tools) && body.tools.length > 0) {
        return { ok: false, status: 400, text: async () => 'tools not supported' };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ message: { role: 'assistant', content: '# 试卷降级总结' } })
      };
    };
    const fbRes = await generateExamAiSummary(endedExamId, {
      cfg: { enabled: true, url: 'http://mock/api/chat', model: 'mock', key: '', maxContextTokens: 8000 },
      fetchImpl: fallbackFetch
    });
    assert.equal(fbRes.mode, 'prefetch_fallback');
    assert.ok(fbCalls >= 2);
    assert.ok(fbRes.summary.includes('降级总结'));
  });

  it('学生答卷 AI 分析：仅本人可分析，结束后带标准答案', async () => {
    const { generateExamAttemptAiSummary } = require('../services/aiSummary');
    const es = db.prepare('SELECT id FROM exam_submissions WHERE exam_id = ? AND user_id = ?').get(endedExamId, uid);
    const otherUid = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES (?, 'h', 'user')").run(`ai_other_${Date.now()}`).lastInsertRowid);

    let captured = '';
    const chatImpl = async (_system, user) => { captured = user; return '## 总览\n得分率 40%'; };
    const cfg = { enabled: true, url: 'http://mock/api/chat', model: 'mock', key: '' };

    const res = await generateExamAttemptAiSummary(endedExamId, es.id, { userId: uid, cfg, chatImpl });
    assert.equal(res.answer_revealed, 1);
    assert.equal(res.question_count, 1);
    assert.ok(res.analysis.includes('总览'));
    assert.ok(captured.includes('编程题1'));

    // 他人答卷：403
    await assert.rejects(
      () => generateExamAttemptAiSummary(endedExamId, es.id, { userId: otherUid, cfg, chatImpl }),
      err => err.status === 403
    );
    db.prepare('DELETE FROM users WHERE id = ?').run(otherUid);
  });

  it('学生答卷 AI 分析：考试进行中且未开放答案时不向模型提供标准答案', async () => {
    const { generateExamAttemptAiSummary } = require('../services/aiSummary');
    const runningExamId = Number(db.prepare("INSERT INTO exams (title, description, start_time, end_time, total_score, show_answer, creator_id) VALUES ('进行中试卷', 'desc', '2025-01-01T10:00:00Z', '2099-01-01T11:00:00Z', 10, 0, ?)").run(uid).lastInsertRowid);
    const qid = Number(db.prepare("INSERT INTO exam_questions (exam_id, question_type, title, options, correct_answer, score, sort_order) VALUES (?, 'choice', '秘密题', '[\"甲\",\"乙\"]', 'A', 10, 1)").run(runningExamId).lastInsertRowid);
    const sid = Number(db.prepare("INSERT INTO exam_submissions (exam_id, user_id, total_score, max_score, status) VALUES (?, ?, 0, 10, 'graded')").run(runningExamId, uid).lastInsertRowid);
    db.prepare("INSERT INTO exam_answers (submission_id, question_id, answer, score, max_score, is_correct) VALUES (?, ?, 'B', 0, 10, 0)").run(sid, qid);

    let captured = '';
    const chatImpl = async (_system, user) => { captured = user; return 'ok'; };
    const res = await generateExamAttemptAiSummary(runningExamId, sid, {
      userId: uid,
      cfg: { enabled: true, url: 'http://mock/api/chat', model: 'mock', key: '' },
      chatImpl
    });
    assert.equal(res.answer_revealed, 0);
    assert.ok(!captured.includes('标准答案'), '考试进行中不应把标准答案交给模型');
    assert.ok(captured.includes('秘密题'));
  });

  it('教师整卷总结放宽时机：未结束但有交卷记录可生成，无交卷记录仍拒绝', async () => {
    const runningExamId = Number(db.prepare("INSERT INTO exams (title, description, start_time, end_time, total_score, creator_id) VALUES ('进行中整卷', 'desc', '2025-01-01T10:00:00Z', '2099-01-01T11:00:00Z', 10, ?)").run(uid).lastInsertRowid);
    const cfg = { enabled: true, url: 'http://mock/api/chat', model: 'mock', key: '', maxContextTokens: 8000 };

    // 无交卷记录：即使 allowBeforeEnd 也拒绝
    await assert.rejects(
      () => generateExamAiSummary(runningExamId, { cfg, allowBeforeEnd: true, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ message: { content: 'x' } }) }) }),
      err => err.status === 400
    );

    db.prepare("INSERT INTO exam_submissions (exam_id, user_id, total_score, max_score, status) VALUES (?, ?, 5, 10, 'graded')").run(runningExamId, uid);
    const res = await generateExamAiSummary(runningExamId, {
      cfg,
      allowBeforeEnd: true,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ message: { role: 'assistant', content: '# 小结' } }) })
    });
    assert.ok(res.summary.length > 0);
  });
});
