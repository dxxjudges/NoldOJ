// test/plagiarism-normalize.test.js —— 第 32 项 token 归一化查重：改名代码相似度显著提高
'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('plagiarism-normalize');
const db = require('../database/db');
const plagiarism = require('../services/plagiarism');

const CODE_A = `
#include <iostream>
#include <vector>
using namespace std;
long long solve(vector<int>& nums) {
  long long total = 0;
  for (int i = 0; i < (int)nums.size(); i++) {
    if (nums[i] % 2 == 0) {
      total += nums[i] * 2;
    } else {
      total -= nums[i];
    }
  }
  return total;
}
int main() {
  int n;
  cin >> n;
  vector<int> nums(n);
  for (int i = 0; i < n; i++) cin >> nums[i];
  cout << solve(nums) << endl;
  return 0;
}`;

const CODE_B = `
#include <iostream>
#include <vector>
using namespace std;
long long calc(vector<int>& arr) {
  long long answer = 0;
  for (int k = 0; k < (int)arr.size(); k++) {
    if (arr[k] % 2 == 0) {
      answer += arr[k] * 2;
    } else {
      answer -= arr[k];
    }
  }
  return answer;
}
int main() {
  int m;
  cin >> m;
  vector<int> arr(m);
  for (int k = 0; k < m; k++) cin >> arr[k];
  cout << calc(arr) << endl;
  return 0;
}`;

const CODE_C = `
#include <iostream>
using namespace std;
int fib(int x) {
  if (x <= 1) return x;
  return fib(x - 1) + fib(x - 2);
}
int main() {
  int q;
  cin >> q;
  cout << fib(q) << endl;
  return 0;
}`;

describe('token 归一化查重', () => {
  let pA;
  let pB;
  let pC;
  let problemId;

  before(async () => {
    await db.initDB();
    db.prepare("DELETE FROM users WHERE username IN ('pn_a', 'pn_b', 'pn_c')").run();
    pA = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('pn_a', 'h', 'user')").run().lastInsertRowid);
    pB = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('pn_b', 'h', 'user')").run().lastInsertRowid);
    pC = Number(db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('pn_c', 'h', 'user')").run().lastInsertRowid);
    db.prepare("DELETE FROM problems WHERE title = 'PNTEST 归一化'").run();
    problemId = Number(db.prepare("INSERT INTO problems (title, description) VALUES ('PNTEST 归一化', 'd')").run().lastInsertRowid);

    const insSub = db.prepare(`
      INSERT INTO submissions (user_id, problem_id, language, source_code, status)
      VALUES (?, ?, 'cpp', ?, 'accepted')
    `);
    insSub.run(pA, problemId, CODE_A);
    insSub.run(pB, problemId, CODE_B);
    insSub.run(pC, problemId, CODE_C);
  });

  after(() => {
    db.prepare('DELETE FROM plagiarism_pairs WHERE task_id IN (SELECT id FROM plagiarism_tasks WHERE problem_id = ?)').run(problemId);
    db.prepare('DELETE FROM plagiarism_tasks WHERE problem_id = ?').run(problemId);
    db.prepare('DELETE FROM submissions WHERE problem_id = ?').run(problemId);
    db.prepare('DELETE FROM problems WHERE id = ?').run(problemId);
    db.prepare("DELETE FROM users WHERE username IN ('pn_a', 'pn_b', 'pn_c')").run();
  });

  it('normalizeTokens 保留关键字、数字归一、标识符按出现顺序映射', () => {
    const tokens = plagiarism.tokenize('int a = 1; int b = a + 2; for (int i = 0; i < b; i++) a += i;', 'cpp', { normalize: true });
    assert.ok(tokens.includes('for') && tokens.includes('int'));
    assert.equal(tokens.filter(t => t === 'num').length, 3);
    // 同一个变量名在多次出现时映射相同，不同变量名映射不同
    const ids = tokens.filter(t => /^id\d+$/.test(t));
    assert.ok(new Set(ids).size >= 3);
  });

  it('默认（不归一化）行为不变，变量名保留', () => {
    const tokens = plagiarism.tokenize('int foo = 42;', 'cpp');
    assert.deepEqual(tokens, ['int', 'foo', '=', '42', ';']);
  });

  it('仅改变量名的两份代码：归一化后相似度提高', () => {
    const rawA = plagiarism.tokenize(CODE_A, 'cpp');
    const rawB = plagiarism.tokenize(CODE_B, 'cpp');
    const normA = plagiarism.tokenize(CODE_A, 'cpp', { normalize: true });
    const normB = plagiarism.tokenize(CODE_B, 'cpp', { normalize: true });
    const rawSim = plagiarism.jaccardSimilarity(rawA, rawB);
    const normSim = plagiarism.jaccardSimilarity(normA, normB);
    assert.ok(normSim > rawSim, `归一化应提高相似度（raw=${rawSim}, norm=${normSim}）`);
    assert.ok(normSim >= plagiarism.HIGH_THRESHOLD, `归一化后应判定为高度相似（实际 ${normSim}）`);
  });

  it('任务按 normalize 选项执行并把结果写入 pairs', async () => {
    const taskId = plagiarism.createTask(problemId, pA, { normalize: true });
    let task = null;
    for (let i = 0; i < 100; i++) {
      task = plagiarism.getTask(taskId);
      if (task && (task.status === 'done' || task.status === 'failed')) break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(task.status, 'done');
    assert.equal(Number(task.normalize), 1);
    const pair = task.pairs.find(p => (p.user_a === pA && p.user_b === pB) || (p.user_a === pB && p.user_b === pA));
    assert.ok(pair, '改名代码应被识别为相似对');
    assert.equal(pair.level, 'high');
    // 递归解法与其余代码差异大，不应被判为高度相似
    const unrelated = task.pairs.filter(p => p.user_a === pC || p.user_b === pC);
    assert.ok(unrelated.every(p => p.level !== 'high'));
  });
});
