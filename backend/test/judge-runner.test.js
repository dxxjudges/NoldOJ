// 判题执行链路：CliJudge 各题型的真实编译/运行
// 覆盖：traditional / answers_only / interaction / communication / 动态生成器
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('judge-runner');
const db = require('../database/db');
const { evaluateTestCases } = require('../services/judge/runner');

const CPP_TL = 4000;

function insertProblem(fields) {
  const cols = Object.keys(fields);
  const sql = `INSERT INTO problems (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`;
  return db.prepare(sql).run(...cols.map(c => fields[c])).lastInsertRowid;
}

function insertCase(problemId, input, output, order) {
  return db.prepare('INSERT INTO test_cases (problem_id, input_data, output_data, score, sort_order) VALUES (?, ?, ?, ?, ?)')
    .run(problemId, input, output, 10, order).lastInsertRowid;
}

function insertSubmission(userId, problemId, source, answer) {
  return db.prepare('INSERT INTO submissions (user_id, problem_id, language, source_code, answer_data, status) VALUES (?, ?, ?, ?, ?, ?)')
    .run(userId, problemId, 'cpp', source || '', answer || '', 'pending').lastInsertRowid;
}

describe('Judge runner: CliJudge problem types', () => {
  let userId;
  const problemIds = [];
  const submissionIds = [];

  before(async () => {
    await db.initDB();
    userId = db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('judge_runner_user', 'hash', 'user')").run().lastInsertRowid;
  });

  after(() => {
    for (const id of submissionIds) {
      try { db.prepare('DELETE FROM submission_details WHERE submission_id = ?').run(id); } catch { /* ignore */ }
      try { db.prepare('DELETE FROM submissions WHERE id = ?').run(id); } catch { /* ignore */ }
    }
    for (const id of problemIds) {
      try { db.prepare('DELETE FROM test_cases WHERE problem_id = ?').run(id); } catch { /* ignore */ }
      try { db.prepare('DELETE FROM test_groups WHERE problem_id = ?').run(id); } catch { /* ignore */ }
      try { db.prepare('DELETE FROM problems WHERE id = ?').run(id); } catch { /* ignore */ }
    }
    try { db.prepare('DELETE FROM users WHERE id = ?').run(userId); } catch { /* ignore */ }
  });

  it('traditional：正常编译运行并 AC', async () => {
    const pid = insertProblem({ id: 900001, title: 'traditional', time_limit: CPP_TL, memory_limit: 256, problem_type: 'traditional', compare_mode: 'text_strict' });
    problemIds.push(pid);
    insertCase(pid, '1 2\n', '3\n', 1);
    const sid = insertSubmission(userId, pid, '#include <cstdio>\nint main(){int a,b;scanf("%d%d",&a,&b);printf("%d\\n",a+b);return 0;}');
    submissionIds.push(sid);
    const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(sid);
    const tcs = db.prepare('SELECT * FROM test_cases WHERE problem_id = ? ORDER BY sort_order').all(pid);
    await evaluateTestCases(sub, pid, tcs, CPP_TL);
    const updated = db.prepare('SELECT status, score FROM submissions WHERE id = ?').get(sid);
    assert.equal(updated.status, 'accepted');
  });

  it('answers_only：直接比较答案数据', async () => {
    const pid = insertProblem({ id: 900002, title: 'answers', time_limit: CPP_TL, memory_limit: 256, problem_type: 'answers_only', compare_mode: 'text_strict' });
    problemIds.push(pid);
    insertCase(pid, '', '42\n', 1);
    const sid = insertSubmission(userId, pid, '', '42\n');
    submissionIds.push(sid);
    const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(sid);
    const tcs = db.prepare('SELECT * FROM test_cases WHERE problem_id = ? ORDER BY sort_order').all(pid);
    await evaluateTestCases(sub, pid, tcs, CPP_TL);
    assert.equal(db.prepare('SELECT status FROM submissions WHERE id = ?').get(sid).status, 'accepted');
  });

  it('interaction：交互器与选手双向管道判定', async () => {
    const interactor = [
      '#include <cstdio>',
      'int main(int argc, char** argv) {',
      '  FILE* f = fopen(argv[1], "r"); int a, b; if (!f || fscanf(f, "%d%d", &a, &b) != 2) return 3; fclose(f);',
      '  printf("%d %d\\n", a, b); fflush(stdout);',
      '  int c; if (scanf("%d", &c) != 1) return 3;',
      '  return c == a + b ? 0 : 1;',
      '}'
    ].join('\n');
    const pid = insertProblem({ id: 900003, title: 'interaction', time_limit: CPP_TL, memory_limit: 256, problem_type: 'interaction', compare_mode: 'text_strict', interactor_code: interactor });
    problemIds.push(pid);
    insertCase(pid, '2 5\n', '', 1);
    const sid = insertSubmission(userId, pid, '#include <cstdio>\nint main(){int a,b;scanf("%d%d",&a,&b);printf("%d\\n",a+b);fflush(stdout);return 0;}');
    submissionIds.push(sid);
    const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(sid);
    const tcs = db.prepare('SELECT * FROM test_cases WHERE problem_id = ? ORDER BY sort_order').all(pid);
    await evaluateTestCases(sub, pid, tcs, CPP_TL);
    assert.equal(db.prepare('SELECT status FROM submissions WHERE id = ?').get(sid).status, 'accepted');
  });

  it('communication：grader 源码与选手合并编译', async () => {
    const pid = insertProblem({
      id: 900004, title: 'communication', time_limit: CPP_TL, memory_limit: 256,
      problem_type: 'communication', compare_mode: 'text_strict',
      grader_files: JSON.stringify({ 'grader.cpp': 'int add(int a, int b) { return a + b; }' })
    });
    problemIds.push(pid);
    insertCase(pid, '3 4\n', '7\n', 1);
    const sid = insertSubmission(userId, pid, '#include <cstdio>\nint add(int, int);\nint main(){int a,b;scanf("%d%d",&a,&b);printf("%d\\n",add(a,b));return 0;}');
    submissionIds.push(sid);
    const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(sid);
    const tcs = db.prepare('SELECT * FROM test_cases WHERE problem_id = ? ORDER BY sort_order').all(pid);
    await evaluateTestCases(sub, pid, tcs, CPP_TL);
    assert.equal(db.prepare('SELECT status FROM submissions WHERE id = ?').get(sid).status, 'accepted');
  });

  it('动态生成器：按测试点编号生成 data.in / data.out', async () => {
    const generator = [
      '#include <cstdio>',
      '#include <cstdlib>',
      'int main(int argc, char** argv) {',
      '  int id = argc > 1 ? atoi(argv[1]) : 1;',
      '  FILE* in = fopen("data.in", "w"); FILE* out = fopen("data.out", "w");',
      '  if (!in || !out) return 1;',
      '  fprintf(in, "%d %d\\n", id, id + 1); fprintf(out, "%d\\n", 2 * id + 1);',
      '  fclose(in); fclose(out); return 0;',
      '}'
    ].join('\n');
    const pid = insertProblem({ id: 900005, title: 'generator', time_limit: CPP_TL, memory_limit: 256, problem_type: 'traditional', compare_mode: 'text_strict', generator_code: generator });
    problemIds.push(pid);
    insertCase(pid, '', '', 1);
    const sid = insertSubmission(userId, pid, '#include <cstdio>\nint main(){int a,b;scanf("%d%d",&a,&b);printf("%d\\n",a+b);return 0;}');
    submissionIds.push(sid);
    const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(sid);
    const tcs = db.prepare('SELECT * FROM test_cases WHERE problem_id = ? ORDER BY sort_order').all(pid);
    await evaluateTestCases(sub, pid, tcs, CPP_TL);
    assert.equal(db.prepare('SELECT status FROM submissions WHERE id = ?').get(sid).status, 'accepted');
  });

  it('self_interaction：同一程序双角色互连并读取输出文件', async () => {
    const source = [
      '#include <cstdio>',
      '#include <cstdlib>',
      'int main(int argc, char** argv) {',
      '  int role = argc > 1 ? atoi(argv[1]) : 0;',
      '  if (role == 0) { FILE* f = fopen("in.txt", "r"); int a, b; fscanf(f, "%d%d", &a, &b); fclose(f); printf("%d\\n", a + b); fflush(stdout); }',
      '  else { int c; if (scanf("%d", &c) != 1) return 1; FILE* f = fopen("out.txt", "w"); fprintf(f, "%d\\n", c); fclose(f); }',
      '  return 0;',
      '}'
    ].join('\n');
    const pid = insertProblem({
      id: 900006, title: 'self', time_limit: CPP_TL, memory_limit: 256,
      problem_type: 'self_interaction', compare_mode: 'text_strict',
      io_mode: 'file', input_file: 'in.txt', output_file: 'out.txt'
    });
    problemIds.push(pid);
    insertCase(pid, '3 4\n', '7\n', 1);
    const sid = insertSubmission(userId, pid, source);
    submissionIds.push(sid);
    const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(sid);
    const tcs = db.prepare('SELECT * FROM test_cases WHERE problem_id = ? ORDER BY sort_order').all(pid);
    await evaluateTestCases(sub, pid, tcs, CPP_TL);
    assert.equal(db.prepare('SELECT status FROM submissions WHERE id = ?').get(sid).status, 'accepted');
  });

  it('self_interaction：配置中间程序时按链式运行（选手 → 中间程序 → 对端选手）', async () => {
    const source = [
      '#include <cstdio>',
      '#include <cstdlib>',
      'int main(int argc, char** argv) {',
      '  int role = argc > 1 ? atoi(argv[1]) : 0;',
      '  if (role == 0) { FILE* f = fopen("in.txt", "r"); int a, b; fscanf(f, "%d%d", &a, &b); fclose(f); printf("%d\\n", a + b); fflush(stdout); }',
      '  else { int c; if (scanf("%d", &c) != 1) return 1; FILE* f = fopen("out.txt", "w"); fprintf(f, "%d\\n", c); fclose(f); }',
      '  return 0;',
      '}'
    ].join('\n');
    // 中间程序：读取对端输出并 +10 后转发给另一角色
    const middle = '#include <cstdio>\nint main(){int x;if(scanf("%d",&x)!=1)return 1;printf("%d\\n",x+10);fflush(stdout);return 0;}';
    const pid = insertProblem({
      id: 900008, title: 'self_middle', time_limit: CPP_TL, memory_limit: 256,
      problem_type: 'self_interaction', compare_mode: 'text_strict',
      io_mode: 'file', input_file: 'in.txt', output_file: 'out.txt',
      interactor_code: middle
    });
    problemIds.push(pid);
    insertCase(pid, '3 4\n', '17\n', 1);
    const sid = insertSubmission(userId, pid, source);
    submissionIds.push(sid);
    const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(sid);
    const tcs = db.prepare('SELECT * FROM test_cases WHERE problem_id = ? ORDER BY sort_order').all(pid);
    await evaluateTestCases(sub, pid, tcs, CPP_TL);
    assert.equal(db.prepare('SELECT status FROM submissions WHERE id = ?').get(sid).status, 'accepted');
  });

  it('communication_exec：grader 作为主进程读取测试输入并输出', async () => {
    const grader = '#include <cstdio>\nint main(){int a,b;if(scanf("%d%d",&a,&b)!=2)return 1;printf("%d\\n",a+b);return 0;}';
    const pid = insertProblem({
      id: 900007, title: 'comm_exec', time_limit: CPP_TL, memory_limit: 256,
      problem_type: 'communication_exec', compare_mode: 'text_strict',
      grader_files: JSON.stringify({ 'grader.cpp': grader })
    });
    problemIds.push(pid);
    insertCase(pid, '5 6\n', '11\n', 1);
    const sid = insertSubmission(userId, pid, '#include <cstdio>\nint main(){int a,b;scanf("%d%d",&a,&b);printf("%d\\n",a+b);return 0;}');
    submissionIds.push(sid);
    const sub = db.prepare('SELECT * FROM submissions WHERE id = ?').get(sid);
    const tcs = db.prepare('SELECT * FROM test_cases WHERE problem_id = ? ORDER BY sort_order').all(pid);
    await evaluateTestCases(sub, pid, tcs, CPP_TL);
    assert.equal(db.prepare('SELECT status FROM submissions WHERE id = ?').get(sid).status, 'accepted');
  });
});
