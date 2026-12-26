/**
 * 答题卡悬浮面板（frontend/js/answer-sheet.js）与三处页面接入的回归护栏
 *
 *  1) formatDuration：秒 → mm:ss / h:mm:ss，是面板「剩余时间」的唯一格式化入口；
 *  2) 对外入口：render / setTime / toggle / destroy（页面与内联 onclick 依赖）；
 *  3) 试卷、比赛、作业详情页均引入该脚本；
 *  4) Tailwind 扫描列表包含该文件 —— 否则悬浮面板用到的类名不会进入构建产物。
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadScript } = require('./_frontend-harness');

const ROOT = path.join(__dirname, '..', '..');

function readRel(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function answerSheetApi() {
  return loadScript('answer-sheet.js').window.AnswerSheet;
}

describe('answer-sheet.js', () => {
  it('formatDuration 覆盖 mm:ss 与 h:mm:ss 边界', () => {
    const { formatDuration } = answerSheetApi();
    assert.equal(formatDuration(0), '00:00');
    assert.equal(formatDuration(59), '00:59');
    assert.equal(formatDuration(60), '01:00');
    assert.equal(formatDuration(3599), '59:59');
    assert.equal(formatDuration(3600), '1:00:00');
    assert.equal(formatDuration(3661), '1:01:01');
    // 非法/负数按 0 处理，避免面板出现 -1:59 之类的字符串
    assert.equal(formatDuration(-5), '00:00');
    assert.equal(formatDuration('abc'), '00:00');
  });

  it('暴露 render / setTime / toggle / destroy 入口', () => {
    const api = answerSheetApi();
    for (const key of ['render', 'setTime', 'toggle', 'destroy']) {
      assert.equal(typeof api[key], 'function', `缺少入口 ${key}`);
    }
  });

  it('试卷 / 比赛 / 作业详情页均引入答题卡脚本', () => {
    for (const page of ['frontend/pages/exam.html', 'frontend/pages/contest.html', 'frontend/pages/homework.html']) {
      assert.ok(readRel(page).includes('/js/answer-sheet.js'), `${page} 未引入 /js/answer-sheet.js`);
    }
  });

  it('Tailwind 扫描列表包含答题卡脚本', () => {
    assert.ok(
      readRel('backend/tailwind.config.js').includes('../frontend/js/answer-sheet.js'),
      'tailwind.config.js 未扫描 answer-sheet.js，面板类名会在构建后丢失'
    );
  });
});
