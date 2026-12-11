// test/edit-pages-and-docs.test.js —— 全量功能文档 docs/functions 与题目/比赛/作业/题单/公告独立编辑页守卫测试
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..', '..');

function readRel(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function assertInlineScriptsParse(relPath) {
  const html = readRel(relPath);
  const re = /<script(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  let count = 0;
  while ((m = re.exec(html)) !== null) {
    count++;
    const code = m[1];
    assert.doesNotThrow(
      () => new vm.Script(code, { filename: `${relPath}#script-${count}` }),
      `${relPath} 第 ${count} 个内联 <script> 存在语法错误`
    );
  }
  assert.ok(count > 0, `${relPath} 应包含至少一个内联脚本`);
}

describe('全量功能文档 docs/functions 与官网超链接', () => {
  it('docs/functions/functions.md 覆盖全站核心模块', () => {
    const md = readRel('docs/functions/functions.md');
    assert.ok(md.length > 3000, '全量功能列表应内容充实');
    for (const kw of [
      'CliJudge',
      '侧边 IDE',
      'problem-edit.html',
      'contest-edit.html',
      'homework-edit.html',
      'problem-set-edit.html',
      '细化权限',
      'NeoForge',
      'Gitee',
      'update.bat'
    ]) {
      assert.ok(md.includes(kw), `functions.md 缺少关键特性说明: ${kw}`);
    }
  });

  it('docs/functions/index.html 仿照 docs/api/index.html 实时渲染 functions.md 且脚本合法', () => {
    const html = readRel('docs/functions/index.html');
    assert.ok(html.includes("fetch('functions.md')"));
    assert.ok(html.includes('marked.parse('));
    assert.ok(html.includes('id="toc-list"'));
    assert.ok(html.includes('href="functions.md"'));
    assert.ok(html.includes('../api/index.html'));
    assertInlineScriptsParse('docs/functions/index.html');
  });

  it('官网首页、支持中心、API 文档与 README 均已添加全量功能列表超链接', () => {
    assert.ok(readRel('docs/index.html').includes('functions/index.html'));
    assert.ok(readRel('docs/support.html').includes('functions/index.html'));
    assert.ok(readRel('docs/api/index.html').includes('../functions/index.html'));
    assert.ok(readRel('README.md').includes('https://nold.dxxj.de5.net/functions/'));
  });
});

describe('题目 / 比赛 / 作业 / 题单 / 公告 / 文章独立编辑页与右侧实时预览', () => {
  const editPages = [
    { file: 'frontend/pages/problem-edit.html', previewId: 'problemPreviewBody' },
    { file: 'frontend/pages/contest-edit.html', previewId: 'contestPreviewBody' },
    { file: 'frontend/pages/homework-edit.html', previewId: 'hwPreviewBody' },
    { file: 'frontend/pages/problem-set-edit.html', previewId: 'psPreviewBody' },
    { file: 'frontend/pages/announcement-edit.html', previewId: 'annPreviewBody' },
    { file: 'frontend/pages/article-edit.html', previewId: 'artPreviewBody' }
  ];

  for (const { file, previewId } of editPages) {
    it(`${path.basename(file)} 包含右侧实时 Markdown+KaTeX 预览框且内联脚本无语法错误`, () => {
      const html = readRel(file);
      assert.ok(html.includes(`id="${previewId}"`), `${file} 缺少右侧预览容器 #${previewId}`);
      assert.ok(html.includes('/js/markdown.js'), `${file} 应引入 markdown.js`);
      assert.ok(html.includes('/js/purify.min.js'), `${file} 应引入 purify.min.js`);
      assert.ok(html.includes('/js/katex/auto-render.min.js'), `${file} 应引入 KaTeX auto-render`);
      assert.ok(html.includes('renderMarkdown('), `${file} 应调用 renderMarkdown 实时渲染`);
      assert.ok(html.includes('renderMathDefaults('), `${file} 应调用 renderMathDefaults 渲染公式`);
      assertInlineScriptsParse(file);
    });
  }

  it('后台与各列表/详情页均跳转到独立编辑页，无残留内联新建表单', () => {
    const adminHtml = readRel('frontend/pages/admin.html');
    const adminJs = readRel('frontend/js/admin.js');
    assert.ok(!adminHtml.includes('id="createProblemForm"'), 'admin.html 不应再保留内联题目表单');
    assert.ok(!adminHtml.includes('id="createContestForm"'), 'admin.html 不应再保留内联比赛表单');
    assert.ok(!adminHtml.includes('id="createAnnouncementForm"'), 'admin.html 不应再保留内联公告表单');
    assert.ok(adminHtml.includes('/pages/problem-edit.html'));
    assert.ok(adminHtml.includes('/pages/contest-edit.html'));
    assert.ok(adminHtml.includes('/pages/announcement-edit.html'));
    assert.ok(adminJs.includes('/pages/problem-edit.html?id='));
    assert.ok(adminJs.includes('/pages/contest-edit.html?id='));
    assert.ok(adminJs.includes('/pages/announcement-edit.html?id='));

    assert.ok(readRel('frontend/pages/problems.html').includes('/pages/problem-edit.html'));
    assert.ok(readRel('frontend/pages/problem.html').includes('/pages/problem-edit.html?id='));
    assert.ok(readRel('frontend/pages/contests.html').includes('/pages/contest-edit.html'));
    assert.ok(readRel('frontend/pages/contest.html').includes('/pages/contest-edit.html?id='));
    assert.ok(readRel('frontend/pages/homeworks.html').includes('/pages/homework-edit.html'));
    assert.ok(readRel('frontend/pages/homework.html').includes('/pages/homework-edit.html?id='));
    assert.ok(readRel('frontend/pages/problem-sets.html').includes('/pages/problem-set-edit.html'));
    assert.ok(readRel('frontend/pages/problem-set.html').includes('/pages/problem-set-edit.html?id='));
    assert.ok(readRel('frontend/pages/announcements.html').includes('/pages/announcement-edit.html'));
    assert.ok(readRel('frontend/pages/announcement.html').includes('/pages/announcement-edit.html?id='));

    // 同步检查被修改的公共页面内联脚本语法
    for (const rel of [
      'frontend/pages/problems.html',
      'frontend/pages/problem.html',
      'frontend/pages/contests.html',
      'frontend/pages/contest.html',
      'frontend/pages/homeworks.html',
      'frontend/pages/homework.html',
      'frontend/pages/problem-sets.html',
      'frontend/pages/problem-set.html',
      'frontend/pages/announcements.html',
      'frontend/pages/announcement.html'
    ]) {
      assertInlineScriptsParse(rel);
    }
  });
});
