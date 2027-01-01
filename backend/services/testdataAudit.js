// services/testdataAudit.js —— 测试数据体检（零依赖）
//
// 四类检查（对齐路线图第 4 项）：
//   1) 答案唯一性：同一输入对应多个不同输出 → 无 SPJ 时必然误判其中一种正确解；
//   2) 数据范围/极值：每点字节数、行数、数值区间与最大用例，用于判断是否压到时限/内存边界；
//   3) 非法数据告警：空输出、NUL/控制字符、CRLF、行尾空格、超大用例、分组与分值配置冲突；
//   4) checker 覆盖度：当前比较方式能否覆盖数据中的浮点数/行尾空白/多答案等形态。
// 只读分析，绝不改写测试数据；文件型测试点按题目目录解析，越界路径直接跳过。
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config/config');

const MAX_CASES = 500;
const MAX_CASE_BYTES = 2 * 1024 * 1024; // 单点超过 2MB 只统计大小，不做内容分析
const MAX_NUMBER_TOKENS = 200000;       // 防止超长数据在正则上耗时过长

function resolveDataFile(filePath, problemDir) {
  if (!filePath) return null;
  const root = path.resolve(config.problemsDir);
  const resolved = path.isAbsolute(filePath) ? path.normalize(filePath) : path.resolve(problemDir, filePath);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) return null;
  return resolved;
}

function readCaseData(inline, filePath, problemDir) {
  if (inline !== undefined && inline !== null && inline !== '') return { text: String(inline), from: 'inline' };
  const resolved = resolveDataFile(filePath, problemDir);
  if (!resolved) return { text: '', from: 'missing', missing: !!filePath };
  try {
    const stat = fs.statSync(resolved);
    if (stat.size > MAX_CASE_BYTES) return { text: '', from: 'file', tooLarge: true, bytes: stat.size };
    return { text: fs.readFileSync(resolved, 'utf8'), from: 'file', bytes: stat.size };
  } catch {
    return { text: '', from: 'missing', missing: true };
  }
}

function analyzeText(text) {
  const bytes = Buffer.byteLength(text, 'utf8');
  const lines = text === '' ? 0 : text.split('\n').length;
  const stats = {
    bytes,
    lines,
    numbers: { min: null, max: null, count: 0 },
    floats: false,
    trailingSpaceLines: 0,
    crlf: text.includes('\r\n'),
    nul: text.includes('\0'),
    control: 0
  };
  const matches = text.match(/-?\d+(?:\.\d+)?/g) || [];
  const limited = matches.length > MAX_NUMBER_TOKENS ? matches.slice(0, MAX_NUMBER_TOKENS) : matches;
  for (const raw of limited) {
    const v = Number(raw);
    if (!Number.isFinite(v)) continue;
    if (raw.includes('.')) stats.floats = true;
    stats.numbers.count += 1;
    if (stats.numbers.min === null || v < stats.numbers.min) stats.numbers.min = v;
    if (stats.numbers.max === null || v > stats.numbers.max) stats.numbers.max = v;
  }
  for (const line of text.split('\n')) {
    if (/[ \t]+$/.test(line)) stats.trailingSpaceLines += 1;
  }
  // 控制字符（除 \t \n \r）：粘贴二进制/富文本时常混入，严格比对会整点误判
  let control = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) control += 1;
  }
  stats.control = control;
  return stats;
}

function shortHash(text) {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 12);
}

function auditTestdata({ problem, testCases = [], groups = [] }) {
  const issues = [];
  const push = (level, code, message, caseIds) => issues.push({ level, code, message, case_ids: caseIds || [] });
  const problemDir = path.join(config.problemsDir, String(problem.id));
  const cases = testCases.slice(0, MAX_CASES);
  const skipped = Math.max(0, testCases.length - cases.length);

  if (testCases.length === 0) push('error', 'NO_TESTDATA', '题目没有任何测试点，任何提交都会被直接判为通过。');
  if (skipped > 0) push('info', 'TRUNCATED', `测试点过多，仅分析了前 ${MAX_CASES} 个（共 ${testCases.length} 个）。`);

  const details = [];
  const inputMap = new Map();
  let totalBytes = 0;

  for (const tc of cases) {
    const inputRes = readCaseData(tc.input_data, tc.input_file, problemDir);
    const outputRes = readCaseData(tc.output_data, tc.output_file, problemDir);
    if (inputRes.missing) push('error', 'INPUT_MISSING', `测试点 #${tc.id} 的输入文件不可读（路径非法或不存在）。`, [tc.id]);
    if (outputRes.missing) push('error', 'OUTPUT_MISSING', `测试点 #${tc.id} 的标准输出文件不可读（路径非法或不存在）。`, [tc.id]);
    if (inputRes.tooLarge || outputRes.tooLarge) {
      push('info', 'CASE_TOO_LARGE', `测试点 #${tc.id} 数据超过 2MB，仅统计大小、未做内容分析。`, [tc.id]);
    }

    const inStats = analyzeText(inputRes.text);
    const outStats = analyzeText(outputRes.text);
    totalBytes += inStats.bytes + outStats.bytes;

    if (outputRes.text === '' && !outputRes.missing) {
      push('warn', 'EMPTY_OUTPUT', `测试点 #${tc.id} 标准输出为空：非空输出会被判错，请确认是否为预期。`, [tc.id]);
    }
    for (const [side, stats] of [['输入', inStats], ['输出', outStats]]) {
      if (stats.nul) push('error', 'NUL_BYTE', `测试点 #${tc.id} 的${side}含 NUL 字节（二进制数据混入文本测试点）。`, [tc.id]);
      if (stats.control > 0) push('warn', 'CONTROL_CHAR', `测试点 #${tc.id} 的${side}含 ${stats.control} 个不可见控制字符。`, [tc.id]);
      if (stats.crlf) push('info', 'CRLF', `测试点 #${tc.id} 的${side}使用 CRLF 换行，严格比对时容易被判为格式错误。`, [tc.id]);
      if (stats.trailingSpaceLines > 0) {
        push('info', 'TRAILING_SPACE', `测试点 #${tc.id} 的${side}有 ${stats.trailingSpaceLines} 行行尾空格，建议使用忽略行尾空白的比较方式。`, [tc.id]);
      }
    }

    const inputKey = shortHash(inputRes.text.replace(/\s+$/, ''));
    if (!inputMap.has(inputKey)) inputMap.set(inputKey, []);
    inputMap.get(inputKey).push({ id: tc.id, outputKey: shortHash(outputRes.text.replace(/\s+$/, '')) });

    details.push({
      id: tc.id,
      input_bytes: inStats.bytes,
      input_lines: inStats.lines,
      output_bytes: outStats.bytes,
      output_lines: outStats.lines,
      number_min: inStats.numbers.min,
      number_max: inStats.numbers.max,
      has_float_output: outStats.floats
    });
  }

  // 1) 答案唯一性 / 重复测试点
  const duplicates = [];
  for (const [, items] of inputMap.entries()) {
    if (items.length < 2) continue;
    const outputSet = new Set(items.map(i => i.outputKey));
    duplicates.push({ case_ids: items.map(i => i.id), outputs: outputSet.size });
    if (outputSet.size > 1) {
      push('warn', 'MULTI_ANSWER', `测试点 ${items.map(i => `#${i.id}`).join('/')} 输入相同但标准输出不同：若无 SPJ，必然误判其中一种正确解。`, items.map(i => i.id));
    } else {
      push('info', 'DUPLICATE_CASE', `测试点 ${items.map(i => `#${i.id}`).join('/')} 完全重复，可考虑合并。`, items.map(i => i.id));
    }
  }

  // 2) 数据范围 / 极值
  const inputBytes = details.map(d => d.input_bytes);
  const outputBytes = details.map(d => d.output_bytes);
  const nums = details.filter(d => d.number_min !== null);
  const ranges = {
    input_bytes: inputBytes.length ? { min: Math.min(...inputBytes), max: Math.max(...inputBytes) } : { min: 0, max: 0 },
    output_bytes: outputBytes.length ? { min: Math.min(...outputBytes), max: Math.max(...outputBytes) } : { min: 0, max: 0 },
    numbers: nums.length
      ? { min: Math.min(...nums.map(d => d.number_min)), max: Math.max(...nums.map(d => d.number_max)) }
      : { min: null, max: null },
    largest: [...details].sort((a, b) => b.input_bytes - a.input_bytes).slice(0, 5)
      .map(d => ({ id: d.id, input_bytes: d.input_bytes, input_lines: d.input_lines }))
  };

  // 3) 分组与分值配置
  if (groups.length > 0) {
    const grouped = new Set(cases.filter(c => c.group_id).map(c => c.group_id));
    const emptyGroups = groups.filter(g => !grouped.has(g.id));
    if (emptyGroups.length > 0) {
      push('warn', 'EMPTY_GROUP', `子任务 ${emptyGroups.map(g => g.subtask_id).join('/')} 没有任何测试点。`);
    }
    const ungrouped = cases.filter(c => !c.group_id);
    if (ungrouped.length > 0) {
      push('info', 'UNGROUPED_CASE', `有 ${ungrouped.length} 个测试点不属于任何子任务，将单独计分。`, ungrouped.map(c => c.id));
    }
  } else {
    const sum = cases.reduce((s, c) => s + (Number(c.score) || 0), 0);
    if (cases.length > 0 && sum === 0) push('warn', 'ZERO_SCORE', '所有测试点分数均为 0：通过后总分也为 0。');
    else if (cases.length > 0 && Math.abs(sum - 100) > 0.01) push('info', 'SCORE_SUM', `测试点分值合计 ${sum}（非 100），请确认是否为预期。`);
  }

  // 4) checker 覆盖度
  const mode = String(problem.compare_mode || 'text_strict');
  const hasFloatOutput = details.some(d => d.has_float_output);
  const checkerItems = [];
  const item = (key, ok, message, level = 'warn') => checkerItems.push({ key, ok, message, level });
  if (mode.startsWith('spj')) {
    const configured = !!(String(problem.spj_code || '').trim() || String(problem.special_judge_exe || '').trim());
    item('SPJ', configured, configured ? 'SPJ 已配置。' : '比较方式为 SPJ，但未提供 SPJ 代码或可执行文件。', 'error');
  } else if (mode === 'real_number' || mode.startsWith('float')) {
    item('FLOAT', true, '使用浮点容差比较。');
  } else {
    item('FLOAT', !hasFloatOutput, hasFloatOutput
      ? '标准输出含小数，但当前为严格文本比对：建议改为浮点容差或 SPJ。'
      : '标准输出不含小数，严格文本比对可用。');
  }
  const anyMultiAnswer = duplicates.some(d => d.outputs > 1);
  item('UNIQUE_ANSWER', !anyMultiAnswer, anyMultiAnswer
    ? '存在同一输入多个标准答案，需要 SPJ 才能正确判题。'
    : '同一输入的标准输出唯一。');
  const hasTrailingIssue = issues.some(i => i.code === 'TRAILING_SPACE');
  item('WHITESPACE', !hasTrailingIssue || mode === 'text_no_space' || mode === 'text_line',
    hasTrailingIssue && mode !== 'text_no_space' && mode !== 'text_line'
      ? '数据含行尾空格，建议改用「忽略空白」或「逐行比对」。'
      : '空白敏感度与比较方式匹配。');
  const cmpMode = String(problem.problem_type || '');
  if (cmpMode === 'interaction' || cmpMode === 'self_interaction' || cmpMode === 'interactive') {
    const isSelfInteraction = cmpMode === 'self_interaction';
    const hasInteractor = !!(String(problem.interactor_code || '').trim() || String(problem.interactor_data || '').trim());
    item('INTERACTOR', isSelfInteraction || hasInteractor, hasInteractor
      ? (isSelfInteraction ? '自交互题已配置中间程序（链式运行）。' : '交互器已配置。')
      : (isSelfInteraction ? '自交互题未配置中间程序，按双角色直连 stdio 运行。' : '交互题未配置交互器。'),
    isSelfInteraction ? 'info' : 'error');
  }

  const summary = {
    cases: testCases.length,
    analyzed: details.length,
    skipped,
    total_bytes: totalBytes,
    errors: issues.filter(i => i.level === 'error').length,
    warnings: issues.filter(i => i.level === 'warn').length,
    infos: issues.filter(i => i.level === 'info').length
  };

  return {
    generated_at: new Date().toISOString(),
    summary,
    issues,
    duplicates,
    ranges,
    checker: { compare_mode: mode, items: checkerItems },
    cases: details
  };
}

module.exports = { auditTestdata, analyzeText, shortHash, MAX_CASES };
