// test/problem-ide.test.js —— 题目界面侧边 IDE 纯逻辑与页面挂载守卫测试
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadScript } = require('./_frontend-harness');

function freshSideIde(opts) {
  return loadScript('problem-ide.js', opts);
}

describe('题目界面侧边 IDE 纯工具函数', () => {
  it('样例输出比对支持精确匹配、忽略行末空白/CRLF 与差异检出', () => {
    const { sideIdeCompareSampleOutput, sideIdeNormalizeOutput } = freshSideIde();
    assert.deepEqual({ ...sideIdeCompareSampleOutput('42\n', '42\n') }, { matched: true, exact: true });
    assert.deepEqual({ ...sideIdeCompareSampleOutput('1 2  \r\n3\r\n\r\n', '1 2\n3') }, { matched: true, exact: false });
    assert.deepEqual({ ...sideIdeCompareSampleOutput('41\n', '42\n') }, { matched: false, exact: false });
    assert.equal(sideIdeNormalizeOutput('a  \r\nb\t\n\n'), 'a\nb');
  });

  it('允许语言解析兼容数组、JSON 字符串、逗号分隔与空值', () => {
    const { sideIdeParseAllowedLanguages } = freshSideIde();
    assert.deepEqual(Array.from(sideIdeParseAllowedLanguages(['cpp', 'python3'])), ['cpp', 'python3']);
    assert.deepEqual(Array.from(sideIdeParseAllowedLanguages('["c","cpp"]')), ['c', 'cpp']);
    assert.deepEqual(Array.from(sideIdeParseAllowedLanguages('cpp, java , python3')), ['cpp', 'java', 'python3']);
    assert.deepEqual(Array.from(sideIdeParseAllowedLanguages('')), []);
    assert.deepEqual(Array.from(sideIdeParseAllowedLanguages(null)), []);
  });

  it('默认文件名、语言模板、草稿存储键与分栏比例边界正确', () => {
    const {
      sideIdeDefaultFilename,
      sideIdeBuildTemplate,
      sideIdeDraftKey,
      sideIdeClampRatio
    } = freshSideIde();

    assert.equal(sideIdeDefaultFilename('cpp'), 'main.cpp');
    assert.equal(sideIdeDefaultFilename('java'), 'Main.java');
    assert.equal(sideIdeDefaultFilename('unknown'), 'main.txt');

    assert.ok(sideIdeBuildTemplate('cpp').includes('int main()'));
    assert.ok(sideIdeBuildTemplate('python3').includes('sys.stdin'));
    assert.equal(sideIdeBuildTemplate('unknown'), '');

    assert.equal(sideIdeDraftKey(1001, 'cpp'), 'NoldOJ_side_ide_draft_p1001_cpp');
    assert.equal(sideIdeClampRatio(10), 30);
    assert.equal(sideIdeClampRatio(95), 70);
    assert.equal(sideIdeClampRatio(52.34), 52.3);
    assert.equal(sideIdeClampRatio('invalid'), 48);
  });
});

describe('题目详情页 problem.html 侧边 IDE 集成守卫', () => {
  const htmlPath = path.join(__dirname, '..', '..', 'frontend', 'pages', 'problem.html');
  const html = fs.readFileSync(htmlPath, 'utf8');

  it('正确引入 problem-ide.js 与侧边 IDE 容器/开关/样例载入入口', () => {
    assert.ok(html.includes('<script src="/js/problem-ide.js"></script>'));
    assert.ok(html.includes('id="problemWorkbench"'));
    assert.ok(html.includes('id="problemLeftPane"'));
    assert.ok(html.includes('id="sideIdeResizer"'));
    assert.ok(html.includes('id="sideIdePane"'));
    assert.ok(html.includes('id="toggleSideIdeBtn"'));
    assert.ok(html.includes('loadSampleIntoSideIde('));
    assert.ok(html.includes('initProblemSideIde('));
  });

  it('KaTeX 公式渲染限定在左侧题面容器，避免误解析侧边 IDE 中的 $ 符号', () => {
    assert.ok(
      html.includes("renderMathDefaults(document.getElementById('problemLeftPane')"),
      'renderMathDefaults 应作用在 problemLeftPane 而非整个 content'
    );
  });
});
