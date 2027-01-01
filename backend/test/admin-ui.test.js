/**
 * test/admin-ui.test.js —— 管理面板分类折叠侧栏与“用户管理”统一表格卡片风格回归测试
 */
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { FakeElement } = require('./_frontend-harness');

const ROOT = path.join(__dirname, '..', '..');
const adminHtml = fs.readFileSync(path.join(ROOT, 'frontend', 'pages', 'admin.html'), 'utf8');
const adminJs = fs.readFileSync(path.join(ROOT, 'frontend', 'js', 'admin.js'), 'utf8');

function countTags(html, tag) {
  const open = (html.match(new RegExp(`<${tag}\\b`, 'gi')) || []).length;
  const close = (html.match(new RegExp(`</${tag}>`, 'gi')) || []).length;
  return { open, close };
}

describe('admin.html 结构完整性与分类折叠侧栏', () => {
  it('核心块级标签严格配对，避免多余 </div> 破坏容器布局', () => {
    for (const tag of ['div', 'table', 'thead', 'tbody', 'aside', 'main']) {
      const { open, close } = countTags(adminHtml, tag);
      assert.equal(open, close, `<${tag}> 开闭数量不匹配：open=${open}, close=${close}`);
    }
  });

  it('左侧分类折叠侧栏包含 4 大分组、15 个管理标签页与 1 个外链入口', () => {
    assert.ok(adminHtml.includes('id="adminSidebarToggleBtn"'));
    assert.ok(adminHtml.includes('id="adminSidebarNav"'));
    for (const cat of ['content', 'users', 'media', 'system']) {
      assert.ok(adminHtml.includes(`data-admin-cat="${cat}"`), `缺少分类分组 ${cat}`);
      assert.ok(adminHtml.includes(`onclick="toggleAdminCategory('${cat}')"`), `缺少折叠触发 ${cat}`);
      assert.ok(adminHtml.includes(`id="admin-cat-${cat}"`), `缺少折叠容器 admin-cat-${cat}`);
    }
    const allTabs = [
      'problems', 'categories', 'tags', 'contests', 'exams', 'homeworks', 'problemSets',
      'users', 'groups', 'permissions',
      'articles', 'announcements', 'files',
      'mods', 'modstore',
    ];
    for (const t of allTabs) {
      assert.ok(adminHtml.includes(`id="tab-${t}"`), `缺少侧栏标签 tab-${t}`);
      assert.ok(adminHtml.includes(`id="panel-${t}"`), `缺少子面板 panel-${t}`);
    }
    // 试卷 / 作业 / 题单已内联为面板，不再作为外链跳转
    for (const href of ['/pages/exams.html', '/pages/homeworks.html', '/pages/problem-sets.html']) {
      assert.ok(!adminHtml.includes(`href="${href}"`), `面板 ${href} 应内联，不应保留外链跳转`);
    }
    assert.ok(adminHtml.includes('href="/pages/status.html"'), '侧栏缺少外链入口 /pages/status.html');
  });

  it('全部 15 个子面板位于 <main> 内，并统一为“用户管理”表格卡片与底栏风格', () => {
    const mainMatch = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(adminHtml);
    assert.ok(mainMatch, '应存在 <main> 主内容区');
    const mainHtml = mainMatch[1];

    const panelDefs = [
      { panel: 'problems', tbody: 'adminProblems', footer: 'problemsFooter' },
      { panel: 'users', tbody: 'adminUsers', footer: 'usersPager' },
      { panel: 'groups', tbody: 'userGroupList', footer: 'groupsFooter' },
      { panel: 'contests', tbody: 'adminContests', footer: 'contestsFooter' },
      { panel: 'exams', tbody: 'adminExams', footer: 'examsFooter' },
      { panel: 'homeworks', tbody: 'adminHomeworks', footer: 'homeworksFooter' },
      { panel: 'problemSets', tbody: 'adminProblemSets', footer: 'problemSetsFooter' },
      { panel: 'articles', tbody: 'adminArticles', footer: 'articlesFooter' },
      { panel: 'files', tbody: 'adminFiles', footer: 'filesFooter' },
      { panel: 'categories', tbody: 'categoryList', footer: 'categoriesFooter' },
      { panel: 'tags', tbody: 'tagList', footer: 'tagsFooter' },
      { panel: 'announcements', tbody: 'adminAnnouncements', footer: 'announcementsFooter' },
      { panel: 'permissions', tbody: 'permRolesList', footer: 'permissionsFooter' },
      { panel: 'mods', tbody: 'adminModsList', footer: 'modsFooter' },
      { panel: 'modstore', tbody: 'modStoreGrid', footer: 'modStoreCount' },
    ];

    for (const { panel, tbody, footer } of panelDefs) {
      assert.ok(mainHtml.includes(`id="panel-${panel}"`), `panel-${panel} 应位于 <main> 内`);
      const start = mainHtml.indexOf(`id="panel-${panel}"`);
      const nextIdx = mainHtml.indexOf('id="panel-', start + 10);
      const slice = nextIdx > 0 ? mainHtml.slice(start, nextIdx) : mainHtml.slice(start);
      assert.ok(slice.includes('<table class="w-full">'), `panel-${panel} 应采用统一表格布局`);
      assert.ok(slice.includes('<thead class="bg-gray-50 dark:bg-gray-700'), `panel-${panel} 应采用统一表头样式`);
      assert.ok(slice.includes(`<tbody id="${tbody}"`), `panel-${panel} 应包含 <tbody id="${tbody}">`);
      assert.ok(slice.includes(`id="${footer}"`), `panel-${panel} 应包含统一底栏 #${footer}`);
    }

    // 用户管理表头顺序修复：状态列在榜单列之前（与 admin.js 单元格一致）
    const usersStart = mainHtml.indexOf('id="panel-users"');
    const usersSlice = mainHtml.slice(usersStart, mainHtml.indexOf('id="panel-groups"'));
    assert.ok(
      usersSlice.indexOf('>状态</th>') < usersSlice.indexOf('>榜单</th>'),
      '用户管理表头顺序应为“状态”在前、“榜单”在后'
    );
  });

  it('全屏弹窗均挂载于子面板之外，避免被隐藏面板遮挡', () => {
    const mainEnd = adminHtml.indexOf('</main>');
    assert.ok(mainEnd > 0);
    const afterMain = adminHtml.slice(mainEnd);
    for (const modalId of ['batchSetModal', 'groupImportModal', 'roleEditorModal', 'userPermModal', 'modStoreSourcesModal']) {
      assert.ok(afterMain.includes(`id="${modalId}"`), `弹窗 #${modalId} 应位于 </main> 之后`);
    }
  });
});

describe('admin.js 侧栏折叠与状态持久化逻辑', () => {
  it('toggleAdminCategory / toggleAdminSidebar / toggleModDetail 正确同步状态与 localStorage', () => {
    // 语法检查
    assert.doesNotThrow(() => new vm.Script(adminJs, { filename: 'admin.js' }));

    const storage = new Map();
    const byId = new Map();
    const reg = (tag, id, cls = []) => {
      const el = new FakeElement(tag);
      el.setAttribute('id', id);
      for (const c of cls) el.classList.add(c);
      byId.set(id, el);
      return el;
    };

    reg('div', 'nav');
    const catBody = reg('div', 'admin-cat-content');
    const catBtn = reg('button', 'admin-cat-contentBtn');
    catBtn.setAttribute('aria-expanded', 'true');
    const catIcon = reg('svg', 'admin-cat-contentIcon', ['rotate-180']);
    const sidebar = reg('aside', 'adminSidebarNav', ['hidden']);
    const sidebarBtn = reg('button', 'adminSidebarToggleBtn');
    sidebarBtn.setAttribute('aria-expanded', 'false');
    const sidebarIcon = reg('svg', 'adminSidebarToggleIcon');
    const modDetail = reg('tr', 'mod-detail-0', ['hidden']);

    const sandbox = {
      document: {
        getElementById: (id) => byId.get(id) || null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {},
        body: new FakeElement('body'),
      },
      localStorage: {
        getItem: (k) => (storage.has(k) ? storage.get(k) : null),
        setItem: (k, v) => storage.set(k, String(v)),
        removeItem: (k) => storage.delete(k),
      },
      window: { location: { search: '', pathname: '/pages/admin.html', href: '' }, innerWidth: 800 },
      URLSearchParams,
      console: { log() {}, warn() {}, error() {} },
      renderNav: () => '<nav></nav>',
      hasAnyPerm: () => true,
      hasPerm: () => true,
      getUser: () => ({ id: 1, role: 'su', is_super: true }),
      escapeHtml: (s) => String(s ?? ''),
      apiCall: async () => ({ problems: [], total: 0 }),
    };
    const ctx = vm.createContext(sandbox);
    vm.runInContext(adminJs, ctx, { filename: 'admin.js' });

    // 折叠“题库与教学”分组并落盘 localStorage
    ctx.toggleAdminCategory('content');
    assert.equal(catBody.classList.contains('hidden'), true);
    assert.equal(catBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(catIcon.classList.contains('rotate-180'), false);
    assert.deepEqual(JSON.parse(storage.get('NoldOJ_admin_nav_collapsed')), ['content']);

    // 再次点击展开
    ctx.toggleAdminCategory('content');
    assert.equal(catBody.classList.contains('hidden'), false);
    assert.equal(catBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(catIcon.classList.contains('rotate-180'), true);
    assert.deepEqual(JSON.parse(storage.get('NoldOJ_admin_nav_collapsed')), []);

    // 移动端侧栏抽屉开关
    ctx.toggleAdminSidebar();
    assert.equal(sidebar.classList.contains('hidden'), false);
    assert.equal(sidebarBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(sidebarIcon.classList.contains('rotate-180'), true);

    // 模组 Mixin 明细行展开/折叠
    ctx.toggleModDetail(0);
    assert.equal(modDetail.classList.contains('hidden'), false);
    ctx.toggleModDetail(0);
    assert.equal(modDetail.classList.contains('hidden'), true);
  });
});
