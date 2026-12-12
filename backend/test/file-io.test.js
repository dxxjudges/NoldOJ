// 文件 IO 题：题目级输入/输出文件名
// 覆盖：文件名规范、题型归一化、数据库往返（含老库迁移后的列）
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
require('./_testdb')('file-io');
const db = require('../database/db');
const repo = require('../repositories/problems');
const { normalizeIoFileName, resolveIoFileNames } = require('../routes/problems/helpers');

describe('File IO problem', () => {
  let userId;
  const createdIds = [];

  before(async () => {
    await db.initDB();
    db.prepare("DELETE FROM users WHERE username = 'file_io_test_user'").run();
    userId = db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('file_io_test_user', 'hash', 'teacher')").run().lastInsertRowid;
  });

  after(() => {
    for (const id of createdIds) {
      try { repo.deleteProblem(id); } catch { /* 已删除则忽略 */ }
    }
    db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  });

  it('文件名规范化：拒绝路径穿越与非法字符，空值表示清空', () => {
    assert.equal(normalizeIoFileName(undefined), undefined);
    assert.equal(normalizeIoFileName(''), '');
    assert.equal(normalizeIoFileName('  data.in  '), 'data.in');
    assert.equal(normalizeIoFileName('a_b-c.1.txt'), 'a_b-c.1.txt');
    assert.equal(normalizeIoFileName('../out.txt'), null);
    assert.equal(normalizeIoFileName('dir/out.txt'), null);
    assert.equal(normalizeIoFileName('dir\\out.txt'), null);
    assert.equal(normalizeIoFileName('out file.txt'), null);
    assert.equal(normalizeIoFileName('.'), null);
    assert.equal(normalizeIoFileName('..'), null);
    assert.equal(normalizeIoFileName('a'.repeat(65)), null);
  });

  it('题型归一化：file_io 缺省 in.txt/out.txt，其它题型一律清空', () => {
    assert.deepEqual(resolveIoFileNames('file_io', undefined, undefined), { input_file: 'in.txt', output_file: 'out.txt' });
    assert.deepEqual(resolveIoFileNames('file_io', 'data.in', ''), { input_file: 'data.in', output_file: 'out.txt' });
    assert.deepEqual(resolveIoFileNames('traditional', 'a.in', 'a.out'), { input_file: '', output_file: '' });
    assert.deepEqual(resolveIoFileNames('interactive', 'a.in', 'a.out'), { input_file: '', output_file: '' });
  });

  it('数据库往返：file_io 题保存具体文件名并可读回', () => {
    const id = repo.findNextId('problems');
    createdIds.push(id);
    repo.insertProblem({
      id,
      title: '文件IO测试题',
      description: '',
      background: '',
      input_desc: '',
      output_desc: '',
      hint: '',
      time_limit: 1000,
      memory_limit: 256,
      problem_type: 'file_io',
      input_file: 'data.in',
      output_file: 'data.out',
      compare_mode: 'text_strict',
      real_number_tolerance: '{"absolute":0.001,"relative":0.001}',
      spj_code: '',
      allowed_languages: '[]',
      is_public: 1,
      provider: '',
      created_by: userId,
      sample_input: '',
      sample_output: '',
      subtask_mode: 'simple',
      difficulty: 0,
      is_hidden: 0
    });
    const row = repo.getProblemById(id);
    assert.equal(row.problem_type, 'file_io');
    assert.equal(row.input_file, 'data.in');
    assert.equal(row.output_file, 'data.out');
  });

  it('数据库往返：非 file_io 题不保留文件名', () => {
    const id = repo.findNextId('problems');
    createdIds.push(id);
    repo.insertProblem({
      id,
      title: '传统题',
      description: '',
      background: '',
      input_desc: '',
      output_desc: '',
      hint: '',
      time_limit: 1000,
      memory_limit: 256,
      problem_type: 'traditional',
      compare_mode: 'text_strict',
      real_number_tolerance: '{"absolute":0.001,"relative":0.001}',
      spj_code: '',
      allowed_languages: '[]',
      is_public: 1,
      provider: '',
      created_by: userId,
      sample_input: '',
      sample_output: '',
      subtask_mode: 'simple',
      difficulty: 0,
      is_hidden: 0
    });
    const row = repo.getProblemById(id);
    assert.equal(row.input_file, '');
    assert.equal(row.output_file, '');
  });
});
