// test/bundle-io.test.js —— 作业包 / 比赛包导入导出
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('bundle-io');
const express = require('express');
const db = require('../database/db');
const hwRepo = require('../repositories/homeworks');
const contestsRepo = require('../repositories/contests');
const { generateAccessToken } = require('../utils/tokens');

let server;
let base;
let suToken;
let userToken;
let suId;
let userId;
let problemId;
let homeworkId;
let contestId;
const createdProblemIds = [];
const createdHomeworkIds = [];
const createdContestIds = [];
const createdExamIds = [];

const req = (path, opts = {}) => fetch(`${base}${path}`, opts);
const auth = (token = suToken) => ({ Authorization: `Bearer ${token}` });

function uploadJson(path, bundle, token = suToken, filename = 'bundle.json') {
  const fd = new FormData();
  fd.append('file', new Blob([JSON.stringify(bundle)], { type: 'application/json' }), filename);
  return req(path, { method: 'POST', headers: auth(token), body: fd });
}

describe('作业包与比赛包导入导出', () => {
  before(async () => {
    await db.initDB();
    db.prepare("DELETE FROM users WHERE username IN ('bundle_su', 'bundle_user')").run();
    suId = Number(db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('bundle_su', 'h', 'SU', 'su')").run().lastInsertRowid);
    userId = Number(db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('bundle_user', 'h', 'U', 'user')").run().lastInsertRowid);
    suToken = generateAccessToken(suId);
    userToken = generateAccessToken(userId);

    problemId = Number(db.prepare(`
      INSERT INTO problems (title, description, input_desc, output_desc, time_limit, memory_limit, is_public, is_hidden)
      VALUES ('包导入测试题', 'desc', 'in', 'out', 1000, 128, 1, 0)
    `).run().lastInsertRowid);
    createdProblemIds.push(problemId);
    db.prepare('INSERT INTO test_cases (problem_id, input_data, output_data, score, sort_order) VALUES (?, ?, ?, 100, 1)')
      .run(problemId, '1 2\n', '3\n');
    db.prepare("INSERT INTO tags (id, name) VALUES (?, '包测试')").run(db.findNextId('tags'));
    const tag = db.prepare("SELECT id FROM tags WHERE name = '包测试'").get();
    db.prepare('INSERT INTO problem_tags (problem_id, tag_id) VALUES (?, ?)').run(problemId, tag.id);

    homeworkId = hwRepo.createHomeworkWithQuestions({
      homework: { title: '作业包测试', description: 'desc', pass_score: 60 },
      start: null,
      end: null,
      creatorId: suId,
      questions: [
        { question_type: 'choice', title: '选择题', options: ['甲', '乙'], correct_answer: 'A', score: 10 },
        { question_type: 'program', title: '编程题', score: 90, problem_id: problemId }
      ]
    });
    createdHomeworkIds.push(homeworkId);

    contestId = Number(contestsRepo.insert('比赛包测试', 'desc', '2026-09-01 10:00:00', '2026-09-01 15:00:00',
      0, 0, 0, suId, 0, 0, 3, 'acm', 20, 'all', 0).lastInsertRowid);
    createdContestIds.push(contestId);
    contestsRepo.insertContestProblem(contestId, problemId, 1, 'A');

    const app = express();
    app.use(express.json());
    app.use('/api/v1/contests', require('../routes/contests-io'));
    app.use('/api/v1/homeworks', require('../routes/homeworks'));
    app.use('/api/v1/exams', require('../routes/exams/io'));
    server = await new Promise(resolve => {
      const s = app.listen(0, () => resolve(s));
    });
    base = `http://127.0.0.1:${server.address().port}/api/v1`;
  });

  after(() => {
    if (server) server.close();
    createdHomeworkIds.forEach(id => { try { hwRepo.deleteHomeworkCascade(id); } catch {} });
    createdContestIds.forEach(id => { try { contestsRepo.deleteCascade(id); } catch {} });
    createdExamIds.forEach(id => {
      try {
        db.prepare('DELETE FROM problems WHERE exam_id = ?').run(id);
        db.prepare('DELETE FROM exams WHERE id = ?').run(id);
      } catch {}
    });
    createdProblemIds.forEach(id => {
      db.prepare('DELETE FROM test_cases WHERE problem_id = ?').run(id);
      db.prepare('DELETE FROM problem_tags WHERE problem_id = ?').run(id);
      db.prepare('DELETE FROM problems WHERE id = ?').run(id);
    });
    db.prepare("DELETE FROM tags WHERE name = '包测试'").run();
    db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(suId, userId);
  });

  it('导出作业包：包含题面、题型与内嵌题目包', async () => {
    const res = await req(`/homeworks/${homeworkId}/export`, { headers: auth() });
    assert.equal(res.status, 200);
    const bundle = await res.json();
    assert.equal(bundle.type, 'noldoj-homework');
    assert.equal(bundle.homework.title, '作业包测试');
    assert.equal(bundle.questions.length, 2);
    const program = bundle.questions.find(q => q.question_type === 'program');
    assert.ok(program.problem && program.problem.problem.title === '包导入测试题');
    assert.equal(program.problem.test_cases.length, 1);
  });

  it('导入作业包：重建作业与编程题，题数与总分一致', async () => {
    const exportRes = await req(`/homeworks/${homeworkId}/export`, { headers: auth() });
    const bundle = await exportRes.json();
    const res = await uploadJson('/homeworks/import', bundle);
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.ok(data.homework && data.homework.id);
    createdHomeworkIds.push(data.homework.id);
    assert.equal(Number(data.homework.total_score), 100);
    const questions = hwRepo.listQuestionsRaw(data.homework.id);
    assert.equal(questions.length, 2);
    const program = questions.find(q => q.question_type === 'program');
    assert.ok(program.problem_id > 0 && program.problem_id !== problemId);
    createdProblemIds.push(program.problem_id);
    const newProblem = db.prepare('SELECT title FROM problems WHERE id = ?').get(program.problem_id);
    assert.equal(newProblem.title, '包导入测试题');
  });

  it('导入作业包：缺 title 返回 400', async () => {
    const res = await uploadJson('/homeworks/import', { version: 1, questions: [] });
    assert.equal(res.status, 400);
    const data = await res.json();
    assert.match(data.message, /homework\.title/);
  });

  it('导出比赛包：包含比赛设置与逐题题目包', async () => {
    const res = await req(`/contests/${contestId}/export`, { headers: auth() });
    assert.equal(res.status, 200);
    const bundle = await res.json();
    assert.equal(bundle.type, 'noldoj-contest');
    assert.equal(bundle.contest.title, '比赛包测试');
    assert.equal(bundle.problems.length, 1);
    assert.equal(bundle.problems[0].alias, 'A');
    assert.equal(bundle.problems[0].problem.problem.title, '包导入测试题');
  });

  it('导入比赛包：重建比赛、题目与别名', async () => {
    const exportRes = await req(`/contests/${contestId}/export`, { headers: auth() });
    const bundle = await exportRes.json();
    const res = await uploadJson('/contests/import', bundle);
    assert.equal(res.status, 201);
    const data = await res.json();
    assert.ok(data.contest && data.contest.id);
    createdContestIds.push(data.contest.id);
    assert.equal(data.problems.length, 1);
    createdProblemIds.push(data.problems[0].problem_id);
    const rows = contestsRepo.listStaffProblems(data.contest.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].alias, 'A');
    assert.equal(rows[0].id, data.problems[0].problem_id);
  });

  it('导入比赛包：时间非法返回 400', async () => {
    const bad = {
      version: 1,
      contest: { title: 'bad', start_time: '2026-09-01 15:00:00', end_time: '2026-09-01 10:00:00' },
      problems: []
    };
    const res = await uploadJson('/contests/import', bad);
    assert.equal(res.status, 400);
    assert.match((await res.json()).message, /end_time/);
  });

  it('导入试卷包：重建试卷、题目与编程题测试点', async () => {
    const bundle = {
      version: 1,
      type: 'noldoj-exam',
      exam: { title: '试卷包测试', description: 'desc', pass_score: 60, max_attempts: 2, is_public: true, leaderboard_enabled: true },
      questions: [
        { question_type: 'choice', title: '选择', options: ['A', 'B'], correct_answer: 'A', score: 10 },
        {
          question_type: 'program',
          title: '编程',
          score: 90,
          problem: {
            description: '编程题',
            input_desc: 'in',
            output_desc: 'out',
            time_limit: 1000,
            memory_limit: 128,
            testcases: [{ input: '1 2\n', output: '3\n', score: 90 }]
          }
        }
      ]
    };
    const res = await uploadJson('/exams/import', bundle);
    assert.equal(res.status, 201);
    const data = await res.json();
    createdExamIds.push(data.exam.id);
    assert.equal(Number(data.exam.total_score), 100);
    assert.equal(data.exam.max_attempts, 2);
    const qs = db.prepare('SELECT * FROM exam_questions WHERE exam_id = ?').all(data.exam.id);
    assert.equal(qs.length, 2);
    const program = qs.find(q => q.question_type === 'program');
    assert.ok(program.problem_id > 0);
    const tc = db.prepare('SELECT COUNT(*) AS c FROM test_cases WHERE problem_id = ?').get(program.problem_id);
    assert.equal(tc.c, 1);
  });

  it('导出试卷包：含内联测试点，可再次导入往返一致', async () => {
    const examId = createdExamIds[0];
    const res = await req(`/exams/${examId}/export`, { headers: auth() });
    assert.equal(res.status, 200);
    const bundle = await res.json();
    assert.equal(bundle.type, 'noldoj-exam');
    assert.equal(bundle.exam.title, '试卷包测试');
    assert.equal(bundle.questions.length, 2);
    const program = bundle.questions.find(q => q.question_type === 'program');
    assert.equal(program.problem.testcases.length, 1);
    assert.equal(program.problem.testcases[0].output, '3\n');

    const importRes = await uploadJson('/exams/import', bundle);
    assert.equal(importRes.status, 201);
    const data = await importRes.json();
    createdExamIds.push(data.exam.id);
    assert.equal(Number(data.exam.total_score), 100);
  });

  it('导入试卷包：问卷模式带编程题返回 400', async () => {
    const bundle = {
      version: 1,
      type: 'noldoj-exam',
      exam: { title: '问卷带编程', is_survey: true },
      questions: [{ question_type: 'program', title: 'p', problem: { testcases: [{ input: '1', output: '1' }] } }]
    };
    const res = await uploadJson('/exams/import', bundle);
    assert.equal(res.status, 400);
    assert.match((await res.json()).message, /问卷/);
  });

  it('普通用户无权导入导出比赛包、作业包与试卷包', async () => {
    const expC = await req(`/contests/${contestId}/export`, { headers: auth(userToken) });
    assert.equal(expC.status, 403);
    const expH = await req(`/homeworks/${homeworkId}/export`, { headers: auth(userToken) });
    assert.equal(expH.status, 403);
    const impC = await uploadJson('/contests/import', { version: 1 }, userToken);
    assert.equal(impC.status, 403);
    const expE = await req(`/exams/${createdExamIds[0]}/export`, { headers: auth(userToken) });
    assert.equal(expE.status, 403);
    const impE = await uploadJson('/exams/import', { version: 1 }, userToken);
    assert.equal(impE.status, 403);
  });
});
