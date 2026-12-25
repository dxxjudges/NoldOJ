// CliJudge 兼容：题型/比较方式归一化与比较器行为
const test = require('node:test');
const assert = require('node:assert');
const {
  normalizeProblemType, normalizeCompareMode, normalizeSubtaskMode, resolveIoConfig,
  normalizeAnswerExt, normalizeGraderFiles, normalizeSubtaskDependence, normalizeFloatTolerance,
  normalizeEmbeddedCode
} = require('../routes/problems/helpers');
const { compareOutputEx } = require('../services/judge/compare');

test('题型归一化：接受 CliJudge 与旧别名，拒绝未知值', () => {
  for (const t of ['traditional', 'file_io', 'interaction', 'self_interaction', 'communication', 'communication_exec', 'answers_only', 'interactive', 'submit_answer']) {
    assert.strictEqual(normalizeProblemType(t), t);
  }
  assert.strictEqual(normalizeProblemType('nope'), null);
  assert.strictEqual(normalizeProblemType(undefined), 'traditional');
});

test('比较方式归一化：CliJudge 全部模式可用', () => {
  for (const m of ['text_strict', 'text_line', 'text_no_space', 'float_abs', 'float_rel', 'float_all', 'spj', 'spj_lemon', 'spj_testlib']) {
    assert.strictEqual(normalizeCompareMode(m), m);
  }
  assert.strictEqual(normalizeCompareMode('bad'), null);
});

test('子任务模式与 io_mode 归一化', () => {
  assert.strictEqual(normalizeSubtaskMode('all_or_nothing'), 'all_or_nothing');
  assert.strictEqual(normalizeSubtaskMode('bad'), null);
  assert.deepStrictEqual(resolveIoConfig('file_io', 'stdio', '', ''), { io_mode: 'file', input_file: 'in.txt', output_file: 'out.txt' });
  assert.deepStrictEqual(resolveIoConfig('self_interaction', '', 'x.in', 'x.out'), { io_mode: 'file', input_file: 'x.in', output_file: 'x.out' });
  assert.deepStrictEqual(resolveIoConfig('traditional', 'stdio', 'a', 'b'), { io_mode: 'stdio', input_file: '', output_file: '' });
  assert.deepStrictEqual(resolveIoConfig('traditional', 'file', '', ''), { io_mode: 'file', input_file: 'in.txt', output_file: 'out.txt' });
});

test('答案扩展名：去点、只允许字母数字', () => {
  assert.strictEqual(normalizeAnswerExt(''), 'out');
  assert.strictEqual(normalizeAnswerExt('.ans'), 'ans');
  assert.strictEqual(normalizeAnswerExt('../x'), null);
});

test('grader_files：拒绝穿越与绝对路径，超限拒绝', () => {
  assert.strictEqual(normalizeGraderFiles(''), '{}');
  assert.strictEqual(normalizeGraderFiles({ 'grader.cpp': 'int main(){}' }), JSON.stringify({ 'grader.cpp': 'int main(){}' }));
  assert.strictEqual(normalizeGraderFiles({ '../grader.cpp': 'x' }), null);
  assert.strictEqual(normalizeGraderFiles({ '/etc/passwd': 'x' }), null);
  assert.strictEqual(normalizeGraderFiles({ 'a.cpp': 'x'.repeat(1024 * 1024 + 1) }), null);
});

test('subtask_dependence 与浮点容差', () => {
  assert.strictEqual(normalizeSubtaskDependence({ 1: [], 2: [1] }), JSON.stringify({ 1: [], 2: [1] }));
  assert.strictEqual(normalizeSubtaskDependence({ a: [] }), null);
  assert.strictEqual(normalizeFloatTolerance('1e-6'), 1e-6);
  assert.strictEqual(normalizeFloatTolerance(-1), null);
  assert.strictEqual(normalizeFloatTolerance('1e300'), null);
  assert.strictEqual(normalizeEmbeddedCode(123), null);
});

test('比较器：text_line / text_no_space / float_all', async () => {
  const lineMode = { compare_mode: 'text_line' };
  assert.strictEqual((await compareOutputEx('1 2\n3', '1 2  \n3\n', lineMode)).ok, true);
  assert.strictEqual((await compareOutputEx('1 2\n3', '1 2\n4', lineMode)).ok, false);

  const spaceMode = { compare_mode: 'text_no_space' };
  assert.strictEqual((await compareOutputEx('1 2\n3', '1\n2 3', spaceMode)).ok, true);
  assert.strictEqual((await compareOutputEx('1 2\n3', '1 2', spaceMode)).ok, false);

  const floatAll = { compare_mode: 'float_all', float_abs_tolerance: 0.01, float_rel_tolerance: 0.01 };
  assert.strictEqual((await compareOutputEx('1.000 2.0', '1.001 2.0', floatAll)).ok, true);
  assert.strictEqual((await compareOutputEx('1.000 2.0', '1.1 2.0', floatAll)).ok, false);
});
