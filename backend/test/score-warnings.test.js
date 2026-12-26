// test/score-warnings.test.js —— 第 16 项成绩预警：阈值默认/自定义/百分比、薄弱题、权限
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('score-warnings');
const express = require('express');
const db = require('../database/db');
const examRoutes = require('../routes/exams');
const homeworkRoutes = require('../routes/homeworks');
const { generateAccessToken } = require('../utils/tokens');

describe('成绩预警', () => {
  let server;
  let base;
  let teacherTok;
  let memberTok;
  let examId;
  let surveyExamId;
  let homeworkId;
  let q1;
  let q2;
  let hq1;
  let hq2;
  const ids = {};

  async function api(method, p, token, body) {
    const res = await fetch(base + p, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON */ }
    return { status: res.status, data };
  }

  function addExamSubmission(userId, totalScore, answers = []) {
    const sid = db.prepare(`
      INSERT INTO exam_submissions (exam_id, user_id, status, total_score, max_score)
      VALUES (?, ?, 'graded', ?, 100)
    `).run(examId, userId, totalScore).lastInsertRowid;
    const stmt = db.prepare(`
      INSERT INTO exam_answers (submission_id, question_id, answer, score, max_score, is_correct, is_subjective, grading_status)
      VALUES (?, ?, '', ?, ?, 0, 1, 'human_graded')
    `);
    for (const a of answers) stmt.run(sid, a.qid, a.score, a.max);
    return sid;
  }

  before(async () => {
    await db.initDB();
    const app = express();
    app.use(express.json());
    app.use('/api/v1/exams', examRoutes);
    app.use('/api/v1/homeworks', homeworkRoutes);
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;

    db.prepare("DELETE FROM users WHERE username LIKE 'sw_%'").run();
    const teacherId = Number(db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('sw_teacher', 'h', '预警教师', 'teacher')").run().lastInsertRowid);
    ids.low = Number(db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('sw_low', 'h', '低分生', 'user')").run().lastInsertRowid);
    ids.mid = Number(db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('sw_mid', 'h', '中分生', 'user')").run().lastInsertRowid);
    const memberId = Number(db.prepare("INSERT INTO users (username, password_hash, nickname, role) VALUES ('sw_member', 'h', '普通生', 'user')").run().lastInsertRowid);
    teacherTok = generateAccessToken(teacherId);
    memberTok = generateAccessToken(memberId);

    examId = Number(db.prepare("INSERT INTO exams (title, total_score, pass_score, creator_id) VALUES ('SWTEST 试卷', 100, 60, ?)").run(teacherId).lastInsertRowid);
    q1 = Number(db.prepare("INSERT INTO exam_questions (exam_id, question_type, title, score, sort_order, is_subjective) VALUES (?, 'long_answer', 'SWTEST 简答一', 60, 1, 1)").run(examId).lastInsertRowid);
    q2 = Number(db.prepare("INSERT INTO exam_questions (exam_id, question_type, title, score, sort_order, is_subjective) VALUES (?, 'long_answer', 'SWTEST 简答二', 40, 2, 1)").run(examId).lastInsertRowid);

    surveyExamId = Number(db.prepare("INSERT INTO exams (title, is_survey, creator_id) VALUES ('SWTEST 问卷', 1, ?)").run(teacherId).lastInsertRowid);

    addExamSubmission(ids.low, 40, [{ qid: q1, score: 20, max: 60 }, { qid: q2, score: 20, max: 40 }]);
    addExamSubmission(ids.mid, 70, [{ qid: q1, score: 50, max: 60 }, { qid: q2, score: 20, max: 40 }]);

    homeworkId = Number(db.prepare("INSERT INTO homeworks (title, total_score, pass_score, creator_id) VALUES ('SWTEST 作业', 100, 60, ?)").run(teacherId).lastInsertRowid);
    hq1 = Number(db.prepare("INSERT INTO homework_questions (homework_id, question_type, title, score, sort_order, is_subjective) VALUES (?, 'long_answer', 'SWTEST 作业题一', 50, 1, 1)").run(homeworkId).lastInsertRowid);
    hq2 = Number(db.prepare("INSERT INTO homework_questions (homework_id, question_type, title, score, sort_order, is_subjective) VALUES (?, 'long_answer', 'SWTEST 作业题二', 50, 2, 1)").run(homeworkId).lastInsertRowid);

    const addHw = (userId, questionId, score, max) => db.prepare(`
      INSERT INTO homework_submissions (homework_id, question_id, user_id, score, max_score, is_subjective, grading_status)
      VALUES (?, ?, ?, ?, ?, 1, 'graded')
    `).run(homeworkId, questionId, userId, score, max);
    addHw(ids.low, hq1, 10, 50);
    addHw(ids.low, hq2, 20, 50);
    addHw(ids.mid, hq1, 50, 50);
    addHw(ids.mid, hq2, 40, 50);
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.prepare("DELETE FROM exam_answers WHERE submission_id IN (SELECT id FROM exam_submissions WHERE exam_id = ?)").run(examId);
    db.prepare('DELETE FROM exam_submissions WHERE exam_id = ?').run(examId);
    db.prepare('DELETE FROM exam_questions WHERE exam_id IN (?, ?)').run(examId, surveyExamId);
    db.prepare('DELETE FROM exams WHERE title LIKE ?').run('SWTEST%');
    db.prepare('DELETE FROM homework_submissions WHERE homework_id = ?').run(homeworkId);
    db.prepare('DELETE FROM homework_questions WHERE homework_id = ?').run(homeworkId);
    db.prepare('DELETE FROM homeworks WHERE title LIKE ?').run('SWTEST%');
    db.prepare("DELETE FROM users WHERE username LIKE 'sw_%'").run();
  });

  it('默认阈值取及格分，仅低于及格分的学生入围，并列出薄弱题', async () => {
    const res = await api('GET', `/api/v1/exams/${examId}/warnings`, teacherTok);
    assert.equal(res.status, 200);
    assert.equal(res.data.threshold.type, 'score');
    assert.equal(res.data.threshold.score_threshold, 60);
    assert.equal(res.data.total, 2);
    assert.equal(res.data.warning_count, 1);
    const w = res.data.warnings[0];
    assert.equal(w.user_id, ids.low);
    assert.equal(w.total_score, 40);
    assert.equal(w.delta, 20);
    assert.deepEqual(w.weak_questions.map(x => x.question_id), [q1, q2]);
  });

  it('自定义分数阈值与百分比阈值都生效，按分差降序', async () => {
    const byScore = await api('GET', `/api/v1/exams/${examId}/warnings?threshold=80`, teacherTok);
    assert.equal(byScore.data.warning_count, 2);
    assert.deepEqual(byScore.data.warnings.map(w => [w.user_id, w.delta]), [[ids.low, 40], [ids.mid, 10]]);

    const byPercent = await api('GET', `/api/v1/exams/${examId}/warnings?threshold=${encodeURIComponent('90%')}`, teacherTok);
    assert.equal(byPercent.data.threshold.type, 'percent');
    assert.equal(byPercent.data.threshold.score_threshold, 90);
    assert.equal(byPercent.data.warning_count, 2);
  });

  it('非法阈值 400、问卷 400、学生无权访问 403', async () => {
    assert.equal((await api('GET', `/api/v1/exams/${examId}/warnings?threshold=abc`, teacherTok)).status, 400);
    assert.equal((await api('GET', `/api/v1/exams/${surveyExamId}/warnings`, teacherTok)).status, 400);
    assert.equal((await api('GET', `/api/v1/exams/${examId}/warnings`, memberTok)).status, 403);
  });

  it('作业预警：总分按每题最高分求和，阈值可自定义', async () => {
    const res = await api('GET', `/api/v1/homeworks/${homeworkId}/warnings`, teacherTok);
    assert.equal(res.status, 200);
    assert.equal(res.data.threshold.score_threshold, 60);
    assert.equal(res.data.warning_count, 1);
    const w = res.data.warnings[0];
    assert.equal(w.user_id, ids.low);
    assert.equal(w.total_score, 30);
    assert.deepEqual(w.weak_questions.map(x => [x.question_id, x.score, x.max_score]), [[hq1, 10, 50], [hq2, 20, 50]]);

    const higher = await api('GET', `/api/v1/homeworks/${homeworkId}/warnings?threshold=95`, teacherTok);
    assert.equal(higher.data.warning_count, 2);
    // 中分生每题得分率都在 60% 以上，不列入薄弱题
    assert.equal(higher.data.warnings[1].weak_questions.length, 0);
    assert.deepEqual(higher.data.warnings[0].weak_questions.map(x => x.question_id), [hq1, hq2]);
  });
});
