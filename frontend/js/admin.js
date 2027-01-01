    document.getElementById('nav').innerHTML = renderNav('admin');

    // ── 各选项卡搜索：为每个面板注入搜索框，按行文本过滤表格 ──
    function applyPanelFilter(panel, keyword) {
      const kw = String(keyword || '').trim().toLowerCase();
      let visible = 0;
      panel.querySelectorAll('tbody tr').forEach(tr => {
        const match = !kw || tr.textContent.toLowerCase().includes(kw);
        tr.style.display = match ? '' : 'none';
        if (match) visible++;
      });
      let hint = panel.querySelector('.panel-search-empty');
      if (kw && visible === 0) {
        if (!hint) {
          hint = document.createElement('p');
          hint.className = 'panel-search-empty text-sm text-gray-400 dark:text-gray-500 py-4 text-center';
          hint.textContent = '没有匹配的记录';
          const table = panel.querySelector('table');
          if (table && table.parentNode) table.parentNode.appendChild(hint);
          else panel.appendChild(hint);
        }
        hint.classList.remove('hidden');
      } else if (hint) {
        hint.remove();
      }
    }

    function initPanelSearch() {
      document.querySelectorAll('[id^="panel-"]').forEach(panel => {
        if (panel.querySelector('.panel-search-input')) return;
        const wrap = document.createElement('div');
        wrap.className = 'mb-4';
        wrap.innerHTML = `
          <div class="relative">
            <svg class="w-4 h-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M21 21l-4.35-4.35M17 10.5A6.5 6.5 0 1 1 4 10.5a6.5 6.5 0 0 1 13 0z"/></svg>
            <input type="search" class="panel-search-input w-full pl-9 pr-3 py-2 rounded-xl border border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-sm text-gray-700 dark:text-gray-200 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-indigo-500" placeholder="搜索当前选项卡…" aria-label="搜索当前选项卡">
          </div>`;
        panel.insertBefore(wrap, panel.firstChild);
        const input = wrap.querySelector('input');
        input.addEventListener('input', () => applyPanelFilter(panel, input.value));
      });
    }
    initPanelSearch();

    let currentProblemId = null;
    let currentGroups = [];
    let currentTestCases = [];
    let editingTcId = null;
    let adminProblemsCache = [];
    let adminContestsCache = [];

    const ADMIN_TAB_CATEGORY_MAP = {
      problems: 'content',
      categories: 'content',
      tags: 'content',
      contests: 'content',
      exams: 'content',
      homeworks: 'content',
      problemSets: 'content',
      users: 'users',
      groups: 'users',
      permissions: 'users',
      invites: 'users',
      articles: 'media',
      announcements: 'media',
      files: 'media',
      mods: 'system',
      modstore: 'system',
      backup: 'system',
      rejudge: 'system',
    };
    const ADMIN_CAT_STORAGE_KEY = 'NoldOJ_admin_nav_collapsed';
    const ADMIN_TAB_ACTIVE_CLS = 'w-full text-left px-3 py-2 rounded-xl text-sm font-medium bg-indigo-600 text-white shadow-sm transition-colors';
    const ADMIN_TAB_IDLE_CLS = 'w-full text-left px-3 py-2 rounded-xl text-sm font-medium text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors';

    function getCollapsedAdminCats() {
      try {
        const raw = localStorage.getItem(ADMIN_CAT_STORAGE_KEY);
        const arr = raw ? JSON.parse(raw) : [];
        return new Set(Array.isArray(arr) ? arr : []);
      } catch {
        return new Set();
      }
    }

    function saveCollapsedAdminCats(set) {
      try {
        localStorage.setItem(ADMIN_CAT_STORAGE_KEY, JSON.stringify(Array.from(set)));
      } catch {}
    }

    function setAdminCategoryExpanded(catId, expanded, persist) {
      const body = document.getElementById(`admin-cat-${catId}`);
      if (!body) return;
      body.classList.toggle('hidden', !expanded);
      const btn = document.getElementById(`admin-cat-${catId}Btn`);
      if (btn) btn.setAttribute('aria-expanded', String(expanded));
      const icon = document.getElementById(`admin-cat-${catId}Icon`);
      if (icon) icon.classList.toggle('rotate-180', expanded);
      if (persist) {
        const collapsed = getCollapsedAdminCats();
        if (expanded) collapsed.delete(catId);
        else collapsed.add(catId);
        saveCollapsedAdminCats(collapsed);
      }
    }

    function toggleAdminCategory(catId) {
      const body = document.getElementById(`admin-cat-${catId}`);
      if (!body) return;
      setAdminCategoryExpanded(catId, body.classList.contains('hidden'), true);
    }

    function toggleAdminSidebar() {
      const nav = document.getElementById('adminSidebarNav');
      if (!nav) return;
      const isNowHidden = nav.classList.toggle('hidden');
      const expanded = !isNowHidden;
      const btn = document.getElementById('adminSidebarToggleBtn');
      if (btn) btn.setAttribute('aria-expanded', String(expanded));
      const icon = document.getElementById('adminSidebarToggleIcon');
      if (icon) icon.classList.toggle('rotate-180', expanded);
    }

    function closeAdminSidebarMobile() {
      if (typeof window !== 'undefined' && window.innerWidth >= 1024) return;
      const nav = document.getElementById('adminSidebarNav');
      if (nav && !nav.classList.contains('hidden')) {
        nav.classList.add('hidden');
        const btn = document.getElementById('adminSidebarToggleBtn');
        if (btn) btn.setAttribute('aria-expanded', 'false');
        const icon = document.getElementById('adminSidebarToggleIcon');
        if (icon) icon.classList.remove('rotate-180');
      }
    }

    function setAdminFooter(id, text) {
      const el = document.getElementById(id);
      if (el) el.innerHTML = `<span>${escapeHtml(text)}</span>`;
    }

    function showTab(tab) {
      ['problems','users','groups','articles','files','contests','categories','tags','announcements','permissions','invites','mods','modstore','backup','rejudge','exams','homeworks','problemSets'].forEach(t => {
        const panel = document.getElementById(`panel-${t}`);
        if (panel) panel.classList.toggle('hidden', t !== tab);
        const btn = document.getElementById(`tab-${t}`);
        if (!btn) return;
        const wasHidden = btn.classList.contains('hidden');
        btn.className = (t === tab ? ADMIN_TAB_ACTIVE_CLS : ADMIN_TAB_IDLE_CLS) + (wasHidden ? ' hidden' : '');
        btn.setAttribute('aria-selected', String(t === tab));
      });
      const cat = ADMIN_TAB_CATEGORY_MAP[tab];
      if (cat) setAdminCategoryExpanded(cat, true, false);
      closeAdminSidebarMobile();
      if (tab === 'users') { loadUsers(); initUserAdminTools(); }
      if (tab === 'groups') { loadUserGroups(); initUserGroupImportTools(); }
      if (tab === 'articles') loadAdminArticles();
      if (tab === 'files') loadAdminFiles();
      if (tab === 'contests') loadContests();
      if (tab === 'exams') loadAdminExams();
      if (tab === 'homeworks') loadAdminHomeworks();
      if (tab === 'problemSets') loadAdminProblemSets();
      if (tab === 'problems') loadAdminProblems();
      if (tab === 'categories') loadAdminCategories();
      if (tab === 'tags') loadAdminTags();
      if (tab === 'announcements') loadAdminAnnouncements();
      if (tab === 'permissions') loadPermissionsPanel();
      if (tab === 'invites') { loadInviteCodes(); initInviteTools(); }
      if (tab === 'mods') loadAdminMods();
      if (tab === 'modstore') loadModStore(false);
      if (tab === 'backup') loadBackupPanel();
      if (tab === 'rejudge') loadRejudgePanel();
    }
    function showCreateContest() {
      window.location.href = '/pages/contest-edit.html?from=admin';
    }

    async function loadAdminAnnouncements() {
      const tbody = document.getElementById('adminAnnouncements');
      try {
        const data = await apiCall('GET', '/announcements?type=global&page=1&size=50');
        const list = data.announcements || [];
        setAdminFooter('announcementsFooter', `共 ${data.total ?? list.length} 条公告`);
        if (list.length === 0) {
          tbody.innerHTML = '<tr><td colspan="6" class="px-4 py-8 text-center text-sm text-gray-400 dark:text-gray-500">暂无公告</td></tr>';
          return;
        }
        tbody.innerHTML = list.map(a => `
          <tr class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td class="px-4 py-3 text-sm">${a.id}</td>
            <td class="px-4 py-3 text-sm font-medium">
              <a href="/pages/announcement.html?id=${a.id}" class="text-indigo-600 dark:text-indigo-400 hover:underline">${escapeHtml(a.title)}</a>
            </td>
            <td class="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">${escapeHtml(a.nickname || a.username || '-')}</td>
            <td class="px-4 py-3 text-center">
              ${a.pinned ? '<span class="px-2 py-0.5 text-xs rounded-full bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300">置顶</span>' : '<span class="text-xs text-gray-400 dark:text-gray-500">普通</span>'}
            </td>
            <td class="px-4 py-3 text-center text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">${new Date(a.created_at).toLocaleString()}</td>
            <td class="px-4 py-3 text-center space-x-2 whitespace-nowrap">
              <button onclick="toggleAnnPinned(${a.id}, ${a.pinned ? 0 : 1})" class="text-xs hover:underline ${a.pinned ? 'text-gray-500 dark:text-gray-400' : 'text-yellow-600 dark:text-yellow-400'}">${a.pinned ? '取消置顶' : '置顶'}</button>
              <a href="/pages/announcement-edit.html?id=${a.id}&from=admin" class="text-blue-600 dark:text-blue-400 text-xs hover:underline">编辑</a>
              <button onclick="deleteAnnouncement(${a.id})" class="text-red-600 dark:text-red-400 text-xs hover:underline">删除</button>
            </td>
          </tr>
        `).join('');
      } catch (err) {
        if (tbody) tbody.innerHTML = `<tr><td colspan="6" class="px-4 py-8 text-center text-sm text-red-500 dark:text-red-400">${escapeHtml(err.message) || '加载失败'}</td></tr>`;
      }
    }
    function showCreateAnnouncement() {
      window.location.href = '/pages/announcement-edit.html?from=admin';
    }
    function editAnnouncement(id) {
      window.location.href = `/pages/announcement-edit.html?id=${id}&from=admin`;
    }
    async function toggleAnnPinned(id, pinned) {
      try {
        await apiCall('PUT', `/announcements/${id}`, { pinned });
        loadAdminAnnouncements();
      } catch (err) { showToast(err.message || '操作失败', 'error'); }
    }
    async function deleteAnnouncement(id) {
      if (!confirm('确定删除该公告？此操作不可撤销。')) return;
      try {
        await apiCall('DELETE', `/announcements/${id}`);
        loadAdminAnnouncements();
      } catch (err) { showToast(err.message || '删除失败', 'error'); }
    }

    async function loadAdminProblems() {
      const tbody = document.getElementById('adminProblems');
      try {
        const data = await apiCall('GET', '/problems?limit=100');
        adminProblemsCache = data.problems || [];
        const curUser = getUser();
        const canReindex = curUser && hasPerm('problem.reindex', curUser);
        setAdminFooter('problemsFooter', `共 ${data.total ?? adminProblemsCache.length} 道题目`);
        if (adminProblemsCache.length === 0) {
          tbody.innerHTML = '<tr><td colspan="8" class="px-4 py-8 text-center text-sm text-gray-400 dark:text-gray-500">暂无题目</td></tr>';
          return;
        }
        tbody.innerHTML = adminProblemsCache.map(p => `
          <tr class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td class="px-4 py-3 text-sm">${p.id}</td>
            <td class="px-4 py-3 text-sm font-medium"><a href="/pages/problem.html?id=${p.id}" class="text-indigo-600 dark:text-indigo-400 hover:underline">${escapeHtml(p.title)}</a></td>
            <td class="px-4 py-3 text-center text-sm">${(p.categories || []).length ? (p.categories || []).map(c => `<span class="px-1.5 py-0.5 text-xs rounded bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-400 mr-1">${escapeHtml(c.name)}</span>`).join('') : '<span class="text-gray-300 dark:text-gray-600">-</span>'}</td>
            <td class="px-4 py-3 text-center text-sm text-gray-600 dark:text-gray-300">${p.problem_type === 'traditional' ? '传统题' : escapeHtml(p.problem_type)}</td>
            <td class="px-4 py-3 text-center text-sm text-gray-600 dark:text-gray-300">${p.subtask_mode === 'advanced' ? '分组' : '简单'}</td>
            <td class="px-4 py-3 text-center text-sm" id="tc-count-${p.id}">-</td>
            <td class="px-4 py-3 text-center text-sm">${p.is_public ? '<span class="text-green-600 dark:text-green-400">是</span>' : '<span class="text-red-600 dark:text-red-400">否</span>'}</td>
            <td class="px-4 py-3 text-center space-x-2 whitespace-nowrap">
              <a href="/pages/problem.html?id=${p.id}" class="text-indigo-600 dark:text-indigo-400 text-xs hover:underline">查看</a>
              <a href="/pages/problem-edit.html?id=${p.id}&from=admin" class="text-blue-600 dark:text-blue-400 text-xs hover:underline">编辑</a>
              <button onclick="openTestManager(${p.id})" class="text-green-600 dark:text-green-400 text-xs hover:underline">测试点</button>
              <button onclick="startPlagiarismCheck(${p.id})" class="text-purple-600 dark:text-purple-400 text-xs hover:underline" title="代码查重">查重</button>
              <button onclick="exportProblem(${p.id})" class="text-orange-600 dark:text-orange-400 text-xs hover:underline" title="导出为 ZIP">导出</button>
              ${canReindex ? `<button onclick="reindexProblem(${p.id})" class="text-cyan-600 dark:text-cyan-400 text-xs hover:underline" title="改编号到指定空位置">改号</button>` : ''}
              <button onclick="deleteProblem(${p.id})" class="text-red-600 dark:text-red-400 text-xs hover:underline">删除</button>
            </td>
          </tr>
        `).join('');
        for (const p of adminProblemsCache) {
          try {
            const tcs = await apiCall('GET', `/problems/${p.id}/testdata`);
            const el = document.getElementById(`tc-count-${p.id}`);
            if (el) el.textContent = tcs.length;
          } catch {}
        }
      } catch (err) {
        console.error(err);
        if (tbody) tbody.innerHTML = `<tr><td colspan="8" class="px-4 py-8 text-center text-sm text-red-500 dark:text-red-400">${escapeHtml(err.message) || '加载失败'}</td></tr>`;
      }
    }

    let allCategoriesCache = [];

    async function loadAllCategories() {
      try {
        allCategoriesCache = await apiCall('GET', '/categories');
      } catch (err) { console.error(err); }
    }

    let allTagsCache = [];

    async function loadAllTags() {
      try {
        allTagsCache = await apiCall('GET', '/tags');
      } catch (err) { console.error(err); }
    }

    async function loadAdminCategories() {
      const tbody = document.getElementById('categoryList');
      try {
        const cats = await apiCall('GET', '/categories');
        setAdminFooter('categoriesFooter', `共 ${cats.length} 个分类`);
        if (cats.length === 0) {
          tbody.innerHTML = '<tr><td colspan="6" class="px-4 py-8 text-center text-sm text-gray-400 dark:text-gray-500">暂无分类</td></tr>';
          return;
        }
        tbody.innerHTML = cats.map(c => `
          <tr class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td class="px-4 py-3 text-sm">${c.id}</td>
            <td class="px-4 py-3 text-sm font-medium">${escapeHtml(c.name)}</td>
            <td class="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">${c.description ? escapeHtml(c.description) : '<span class="text-gray-300 dark:text-gray-600">-</span>'}</td>
            <td class="px-4 py-3 text-center text-sm">${c.problem_count || 0}</td>
            <td class="px-4 py-3 text-center text-sm">${c.sort_order || 0}</td>
            <td class="px-4 py-3 text-center space-x-2 whitespace-nowrap">
              <button onclick="editCategory(${c.id})" class="text-blue-600 dark:text-blue-400 text-xs hover:underline">编辑</button>
              <button onclick="deleteCategory(${c.id})" class="text-red-600 dark:text-red-400 text-xs hover:underline">删除</button>
            </td>
          </tr>
        `).join('');
      } catch (err) {
        console.error(err);
        if (tbody) tbody.innerHTML = `<tr><td colspan="6" class="px-4 py-8 text-center text-sm text-red-500 dark:text-red-400">${escapeHtml(err.message) || '加载失败'}</td></tr>`;
      }
    }

    let editingCategoryId = null;

    function showCreateCategory() {
      editingCategoryId = null;
      document.getElementById('categoryFormTitle').textContent = '新建分类';
      document.getElementById('categorySaveBtn').textContent = '创建';
      document.getElementById('catName').value = '';
      document.getElementById('catDesc').value = '';
      document.getElementById('catOrder').value = '0';
      document.getElementById('createCategoryForm').classList.remove('hidden');
    }
    function hideCreateCategory() { document.getElementById('createCategoryForm').classList.add('hidden'); editingCategoryId = null; }

    async function editCategory(id) {
      try {
        const c = await apiCall('GET', `/categories/${id}`);
        editingCategoryId = id;
        document.getElementById('categoryFormTitle').textContent = `编辑分类 #${id}`;
        document.getElementById('categorySaveBtn').textContent = '保存';
        document.getElementById('catName').value = c.name || '';
        document.getElementById('catDesc').value = c.description || '';
        document.getElementById('catOrder').value = c.sort_order || 0;
        document.getElementById('createCategoryForm').classList.remove('hidden');
      } catch (err) { showToast(err.message, 'error'); }
    }

    async function saveCategory() {
      const data = {
        name: document.getElementById('catName').value,
        description: document.getElementById('catDesc').value,
        sort_order: parseInt(document.getElementById('catOrder').value) || 0
      };
      try {
        if (editingCategoryId) {
          await apiCall('PUT', `/categories/${editingCategoryId}`, data);
        } else {
          await apiCall('POST', '/categories', data);
        }
        hideCreateCategory();
        loadAdminCategories();
        loadAllCategories();
      } catch (err) { showToast(err.message || '操作失败', 'error'); }
    }

    async function deleteCategory(id) {
      if (!confirm('确定删除此分类？分类下的题目不会被删除，但关联关系将被移除。')) return;
      try {
        await apiCall('DELETE', `/categories/${id}`);
        loadAdminCategories();
        loadAllCategories();
      } catch (err) { showToast(err.message, 'error'); }
    }

    // ── 标签管理 ─────────────────────────────
    let editingTagId = null;

    async function loadAdminTags() {
      const tbody = document.getElementById('tagList');
      try {
        const tags = await apiCall('GET', '/tags');
        setAdminFooter('tagsFooter', `共 ${tags.length} 个标签`);
        if (tags.length === 0) {
          tbody.innerHTML = '<tr><td colspan="4" class="px-4 py-8 text-center text-sm text-gray-400 dark:text-gray-500">暂无标签</td></tr>';
          return;
        }
        tbody.innerHTML = tags.map(t => `
          <tr class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td class="px-4 py-3 text-sm">${t.id}</td>
            <td class="px-4 py-3 text-sm"><span class="px-2 py-0.5 text-xs rounded-full" style="background-color: ${escapeHtml(t.color)}20; color: ${escapeHtml(t.color)}">${escapeHtml(t.name)}</span></td>
            <td class="px-4 py-3 text-center text-sm">${t.problem_count || 0}</td>
            <td class="px-4 py-3 text-center space-x-2 whitespace-nowrap">
              <button onclick="editTag(${t.id})" class="text-blue-600 dark:text-blue-400 text-xs hover:underline">编辑</button>
              <button onclick="deleteTag(${t.id})" class="text-red-600 dark:text-red-400 text-xs hover:underline">删除</button>
            </td>
          </tr>
        `).join('');
      } catch (err) {
        console.error(err);
        if (tbody) tbody.innerHTML = `<tr><td colspan="4" class="px-4 py-8 text-center text-sm text-red-500 dark:text-red-400">${escapeHtml(err.message) || '加载失败'}</td></tr>`;
      }
    }

    function updateTagPreview() {
      const c = document.getElementById('tagColor').value;
      const p = document.getElementById('tagColorPreview');
      if (p) { p.style.backgroundColor = c + '20'; p.style.color = c; }
    }

    function showCreateTag() {
      editingTagId = null;
      document.getElementById('tagFormTitle').textContent = '新建标签';
      document.getElementById('tagSaveBtn').textContent = '创建';
      document.getElementById('tagName').value = '';
      document.getElementById('tagColor').value = '#6366f1';
      updateTagPreview();
      document.getElementById('createTagForm').classList.remove('hidden');
    }
    function hideCreateTag() { document.getElementById('createTagForm').classList.add('hidden'); editingTagId = null; }

    async function editTag(id) {
      try {
        const t = allTagsCache.find(x => x.id === id) || await apiCall('GET', `/tags/${id}`);
        editingTagId = id;
        document.getElementById('tagFormTitle').textContent = `编辑标签 #${id}`;
        document.getElementById('tagSaveBtn').textContent = '保存';
        document.getElementById('tagName').value = t.name || '';
        document.getElementById('tagColor').value = /^#[0-9a-fA-F]{6}$/.test(t.color || '') ? t.color : '#6366f1';
        updateTagPreview();
        document.getElementById('createTagForm').classList.remove('hidden');
      } catch (err) { showToast(err.message, 'error'); }
    }

    async function saveTag() {
      const name = document.getElementById('tagName').value.trim();
      if (!name) { showToast('请输入标签名称', 'info'); return; }
      const color = document.getElementById('tagColor').value;
      const data = { name, color };
      try {
        if (editingTagId) {
          await apiCall('PUT', `/tags/${editingTagId}`, data);
        } else {
          await apiCall('POST', '/tags', data);
        }
        hideCreateTag();
        loadAdminTags();
        loadAllTags();
      } catch (err) { showToast(err.message || '操作失败', 'error'); }
    }

    async function deleteTag(id) {
      if (!confirm('确定删除此标签？该标签将从所有题目上移除，不影响题目本身。')) return;
      try {
        await apiCall('DELETE', `/tags/${id}`);
        loadAdminTags();
        loadAllTags();
      } catch (err) { showToast(err.message, 'error'); }
    }

    function showCreateProblem() {
      window.location.href = '/pages/problem-edit.html?from=admin';
    }

    function editProblem(id) {
      window.location.href = `/pages/problem-edit.html?id=${id}&from=admin`;
    }

    async function deleteProblem(id) {
      if (!confirm('确定删除此题目？')) return;
      try { await apiCall('DELETE', `/problems/${id}`); loadAdminProblems(); } catch (err) { showToast(err.message, 'error'); }
    }

    async function reindexProblem(id) {
      const input = await showInputModal({
        title: '题目重编号',
        label: `将题目 #${id} 重编号为（必须是未被占用的正整数）`,
        type: 'number'
      });
      if (input === null) return;
      const newId = input.trim();
      if (!/^\d+$/.test(newId) || parseInt(newId, 10) < 1) { showToast('请输入有效的正整数编号', 'info'); return; }
      if (parseInt(newId, 10) === id) { showToast('目标编号与当前编号相同', 'info'); return; }
      if (!confirm(`确定将题目 #${id} 重编号为 #${newId}？\n将同步更新所有提交、测试点、收藏、讨论等关联数据，且不可撤销。`)) return;
      try {
        const res = await apiCall('PUT', `/problems/${id}/reindex`, { new_id: parseInt(newId, 10) });
        showToast(`重编号成功：#${res.old_id} → #${res.id}`, 'success');
        loadAdminProblems();
      } catch (err) { showToast(err.message || '重编号失败', 'error'); }
    }

    async function deleteUser(uid) {
      const currentUser = getUser();
      const msg = uid === currentUser?.id ? '确定删除自己的账户？删除后将立即退出登录！' : '确定删除此用户？';
      if (!confirm(msg)) return;
      try {
        const res = await apiCall('DELETE', `/users/${uid}`);
        if (res.self) {
          clearToken();
          window.location.href = '/pages/index.html';
          return;
        }
        loadUsers();
      } catch (err) { showToast(err.message, 'error'); }
    }

    async function sudoLogin(uid, username) {
      if (!confirm(`免密登录到用户 ${username}？`)) return;
      try {
        const res = await apiCall('POST', `/users/sudo-login`, { user_id: uid });
        setToken(res.access_token);
        setUser(res.user);
        window.location.href = '/pages/index.html';
      } catch (err) { showToast(err.message, 'error'); }
    }

    async function openTestManager(pid) {
      currentProblemId = pid;
      document.getElementById('testManager').classList.remove('hidden');
      const cached = (adminProblemsCache.find(x => x.id === pid) || { title: '' }).title;
      document.getElementById('testManagerTitle').textContent = `测试点管理 - #${pid} ${cached}`;
      await loadGroups();
      await loadTestCases();
    }

    function hideTestManager() {
      document.getElementById('testManager').classList.add('hidden');
      currentProblemId = null;
    }

    async function loadGroups() {
      try {
        currentGroups = await apiCall('GET', `/problems/${currentProblemId}/groups`);
      } catch { currentGroups = []; }
      renderGroups();
    }

    function renderGroups() {
      const el = document.getElementById('groupsList');
      if (currentGroups.length === 0) {
        el.innerHTML = '<div class="text-sm text-gray-400 dark:text-gray-500 dark:text-gray-400 py-2">无分组（简单模式）</div>';
        return;
      }
      el.innerHTML = currentGroups.map(g => `
        <div class="flex items-center justify-between p-3 bg-gray-50 dark:bg-gray-700 rounded-xl">
          <div class="flex items-center space-x-3">
            <span class="text-sm font-mono text-indigo-600 dark:text-indigo-400">#${g.id}</span>
            <span class="text-sm font-medium">${escapeHtml(g.subtask_id)}</span>
            <span class="text-xs text-gray-500 dark:text-gray-400 dark:text-gray-500">满分: ${g.score}</span>
            <span class="text-xs text-gray-500 dark:text-gray-400 dark:text-gray-500">聚合: ${g.aggregator}</span>
            ${g.dependency.length > 0 ? `<span class="text-xs text-orange-600 dark:text-orange-400">依赖: [${g.dependency.join(', ')}]</span>` : ''}
            ${g.scoring_script ? '<span class="text-xs text-green-600 dark:text-green-400">有计分脚本</span>' : ''}
          </div>
          <div class="flex space-x-2">
            <button onclick="showGroupEditor(${g.id})" class="text-xs text-indigo-600 dark:text-indigo-400 hover:underline">编辑</button>
            <button onclick="deleteGroup(${g.id})" class="text-xs text-red-600 dark:text-red-400 hover:underline">删除</button>
          </div>
        </div>
      `).join('');
    }

    let editingGroupId = null;

    function showGroupEditor(gid) {
      editingGroupId = gid || null;
      const el = document.getElementById('groupEditor');
      el.classList.remove('hidden');
      if (gid) {
        const g = currentGroups.find(x => x.id === gid);
        if (!g) return;
        document.getElementById('groupEditorTitle').textContent = `编辑分组 #${gid}`;
        document.getElementById('gSubtaskId').value = g.subtask_id;
        document.getElementById('gScore').value = g.score;
        document.getElementById('gAggregator').value = g.aggregator;
        document.getElementById('gDependency').value = g.dependency.join(', ');
        document.getElementById('gScript').value = g.scoring_script || '';
      } else {
        document.getElementById('groupEditorTitle').textContent = '添加分组';
        document.getElementById('gSubtaskId').value = '';
        document.getElementById('gScore').value = '0';
        document.getElementById('gAggregator').value = 'sum';
        document.getElementById('gDependency').value = '';
        document.getElementById('gScript').value = '';
      }
    }

    function hideGroupEditor() {
      document.getElementById('groupEditor').classList.add('hidden');
      editingGroupId = null;
    }

    async function saveGroup() {
      const subtask_id = document.getElementById('gSubtaskId').value.trim();
      if (!subtask_id) { showToast('请输入 Subtask ID', 'info'); return; }
      const score = parseFloat(document.getElementById('gScore').value) || 0;
      const aggregator = document.getElementById('gAggregator').value;
      const depStr = document.getElementById('gDependency').value.trim();
      const dependency = depStr ? depStr.split(',').map(s => parseInt(s.trim())).filter(n => !isNaN(n)) : [];
      const scoring_script = document.getElementById('gScript').value;

      try {
        if (editingGroupId) {
          await apiCall('PUT', `/problems/${currentProblemId}/groups/${editingGroupId}`, {
            subtask_id, score, aggregator, dependency, scoring_script
          });
        } else {
          await apiCall('POST', `/problems/${currentProblemId}/groups`, {
            subtask_id, score, aggregator, dependency, scoring_script
          });
        }
        hideGroupEditor();
        await loadGroups();
      } catch (err) { showToast(err.message, 'error'); }
    }

    async function deleteGroup(gid) {
      if (!confirm('确定删除此分组？')) return;
      try {
        await apiCall('DELETE', `/problems/${currentProblemId}/groups/${gid}`);
        await loadGroups();
        await loadTestCases();
      } catch (err) { showToast(err.message, 'error'); }
    }

    function toggleProblemScript() {
      const wrap = document.getElementById('problemScriptWrap');
      const btn = document.getElementById('probScriptBtn');
      wrap.classList.toggle('hidden');
      btn.textContent = wrap.classList.contains('hidden') ? '展开' : '收起';
    }

    async function saveProblemScript() {
      const script = document.getElementById('problemScript').value;
      try {
        await apiCall('PUT', `/problems/${currentProblemId}/scoring-script`, { scoring_script: script });
        showToast('计分脚本已保存', 'success');
      } catch (err) { showToast(err.message, 'error'); }
    }

    async function loadTestCases() {
      try {
        currentTestCases = await apiCall('GET', `/problems/${currentProblemId}/testdata`);
      } catch { currentTestCases = []; }
      renderTestCases();
    }

    function renderTestCases() {
      const el = document.getElementById('testCasesList');
      if (currentTestCases.length === 0) {
        el.innerHTML = '<div class="text-sm text-gray-400 dark:text-gray-500 dark:text-gray-400 py-2">暂无测试点</div>';
        return;
      }
      el.innerHTML = currentTestCases.map((tc) => {
        const group = currentGroups.find(g => g.id === tc.group_id);
        return `
          <div class="flex items-center justify-between p-3 bg-gray-50 dark:bg-gray-700 rounded-xl">
            <div class="flex items-center space-x-3">
              <span class="text-sm font-mono text-gray-500 dark:text-gray-400 dark:text-gray-500">#${tc.id}</span>
              <span class="text-xs text-gray-400 dark:text-gray-500 dark:text-gray-400">排序: ${tc.sort_order}</span>
              <span class="text-xs px-2 py-0.5 bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300 rounded">分数: ${tc.score}</span>
              <span class="text-xs px-2 py-0.5 ${tc.time_limit ? 'bg-orange-100 dark:bg-orange-900/30 text-orange-700 dark:text-orange-300' : 'bg-gray-100 dark:bg-gray-600 text-gray-400 dark:text-gray-500'} rounded">${tc.time_limit ? tc.time_limit + 'ms' : '默认时限'}</span>
              <span class="text-xs px-2 py-0.5 ${tc.memory_limit ? 'bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300' : 'bg-gray-100 dark:bg-gray-600 text-gray-400 dark:text-gray-500'} rounded">${tc.memory_limit ? tc.memory_limit + 'MB' : '默认内存'}</span>
              ${group ? `<span class="text-xs px-2 py-0.5 bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 rounded">分组: ${group.subtask_id}</span>` : '<span class="text-xs text-gray-400 dark:text-gray-500 dark:text-gray-400">无分组</span>'}
              <span class="text-xs text-gray-400 dark:text-gray-500 dark:text-gray-400 max-w-[200px] truncate">输入: ${escapeHtml(tc.input_data || tc.input_file || '(空)').slice(0, 30)}</span>
              <span class="text-xs text-gray-400 dark:text-gray-500 dark:text-gray-400 max-w-[200px] truncate">输出: ${escapeHtml(tc.output_data || tc.output_file || '(空)').slice(0, 30)}</span>
            </div>
            <div class="flex space-x-2">
              <button onclick="editTestCase(${tc.id})" class="text-xs text-indigo-600 dark:text-indigo-400 hover:underline">编辑</button>
              <button onclick="deleteSingleTC(${tc.id})" class="text-xs text-red-600 dark:text-red-400 hover:underline">删除</button>
            </div>
          </div>
        `;
      }).join('');
      updateGroupSelect();
    }

    // 测试数据体检：答案唯一性 / 范围极值 / 非法数据 / checker 覆盖度（只读）
    async function auditTestdata() {
      const box = document.getElementById('testdataAuditBox');
      const btn = document.getElementById('testdataAuditBtn');
      box.classList.remove('hidden');
      box.innerHTML = '<div class="text-sm text-gray-500 dark:text-gray-400">正在分析测试数据…</div>';
      if (btn) btn.disabled = true;
      try {
        const r = await apiCall('GET', `/problems/${currentProblemId}/testdata/audit`);
        const levelCls = {
          error: 'bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300',
          warn: 'bg-amber-50 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300',
          info: 'bg-gray-50 dark:bg-gray-700 text-gray-600 dark:text-gray-300'
        };
        const levelLabel = { error: '错误', warn: '警告', info: '提示' };
        const issues = (r.issues || []).map(i => `
          <div class="flex items-start gap-2 px-2 py-1.5 rounded-lg ${levelCls[i.level] || levelCls.info}">
            <span class="text-xs font-semibold shrink-0">${levelLabel[i.level] || i.level}</span>
            <span class="text-xs">${escapeHtml(i.message)}</span>
          </div>`).join('') || '<div class="text-xs text-gray-500 dark:text-gray-400">未发现异常。</div>';
        const checker = (r.checker.items || []).map(c => `
          <li class="${c.ok ? 'text-green-600 dark:text-green-400' : (c.level === 'error' ? 'text-red-600 dark:text-red-400' : 'text-amber-600 dark:text-amber-400')}">${c.ok ? '✓' : '✗'} ${escapeHtml(c.message)}</li>`).join('');
        box.innerHTML = `
          <div class="flex items-center gap-2 flex-wrap mb-2 text-xs">
            <span class="font-semibold text-gray-700 dark:text-gray-200">共 ${r.summary.cases} 个测试点（已分析 ${r.summary.analyzed}）</span>
            <span class="px-2 py-0.5 rounded-full bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300">错误 ${r.summary.errors}</span>
            <span class="px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300">警告 ${r.summary.warnings}</span>
            <span class="px-2 py-0.5 rounded-full bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300">提示 ${r.summary.infos}</span>
          </div>
          <div class="space-y-1.5 mb-3">${issues}</div>
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs text-gray-600 dark:text-gray-300">
            <div class="bg-white/60 dark:bg-gray-800/60 rounded-lg p-2">
              <div class="font-semibold mb-1">数据范围 / 极值</div>
              <div>输入字节：${r.ranges.input_bytes.min} ~ ${r.ranges.input_bytes.max}</div>
              <div>输出字节：${r.ranges.output_bytes.min} ~ ${r.ranges.output_bytes.max}</div>
              <div>数值区间：${r.ranges.numbers.min === null ? '无数字' : `${r.ranges.numbers.min} ~ ${r.ranges.numbers.max}`}</div>
              ${r.ranges.largest.length ? `<div class="mt-1">最大用例：${r.ranges.largest.map(c => `#${c.id}(${c.input_bytes}B)`).join('、')}</div>` : ''}
            </div>
            <div class="bg-white/60 dark:bg-gray-800/60 rounded-lg p-2">
              <div class="font-semibold mb-1">Checker 覆盖度（${escapeHtml(r.checker.compare_mode)}）</div>
              <ul class="space-y-0.5">${checker}</ul>
            </div>
          </div>`;
      } catch (err) {
        box.innerHTML = `<div class="text-sm text-red-500 dark:text-red-400">${escapeHtml(err.message) || '分析失败'}</div>`;
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    function updateGroupSelect() {      const sel = document.getElementById('tcGroup');
      sel.innerHTML = '<option value="">无分组</option>' +
        currentGroups.map(g => `<option value="${g.id}">${g.subtask_id} (#${g.id})</option>`).join('');
    }

    function addTestCase() {
      editingTcId = null;
      document.getElementById('tcEditorTitle').textContent = '添加测试点';
      document.getElementById('tcInput').value = '';
      document.getElementById('tcOutput').value = '';
      document.getElementById('tcScore').value = '0';
      document.getElementById('tcTimeLimit').value = '';
      document.getElementById('tcMemLimit').value = '';
      document.getElementById('tcGroup').value = '';
      document.getElementById('tcEditor').classList.remove('hidden');
      updateGroupSelect();
    }

    function editTestCase(tcid) {
      const tc = currentTestCases.find(x => x.id === tcid);
      if (!tc) return;
      editingTcId = tcid;
      document.getElementById('tcEditorTitle').textContent = `编辑测试点 #${tcid}`;
      document.getElementById('tcInput').value = tc.input_data || '';
      document.getElementById('tcOutput').value = tc.output_data || '';
      document.getElementById('tcScore').value = tc.score;
      document.getElementById('tcTimeLimit').value = tc.time_limit || '';
      document.getElementById('tcMemLimit').value = tc.memory_limit || '';
      document.getElementById('tcGroup').value = tc.group_id || '';
      document.getElementById('tcEditor').classList.remove('hidden');
      updateGroupSelect();
    }

    function cancelEditTC() {
      document.getElementById('tcEditor').classList.add('hidden');
      editingTcId = null;
    }

    async function saveTestCase() {
      const input = document.getElementById('tcInput').value;
      const output = document.getElementById('tcOutput').value;
      const score = parseFloat(document.getElementById('tcScore').value) || 0;
      const timeLimit = document.getElementById('tcTimeLimit').value;
      const memLimit = document.getElementById('tcMemLimit').value;
      const group_id = document.getElementById('tcGroup').value || null;

      // 单点限制与判题端硬上限一致：越界在本地就拦下，避免存进去后被静默钳制
      if (timeLimit) {
        const tl = parseInt(timeLimit, 10);
        if (!Number.isInteger(tl) || tl < 1 || tl > 10000) { showToast('时间限制必须在 1~10000 ms 之间', 'error'); return; }
      }
      if (memLimit) {
        const ml = parseInt(memLimit, 10);
        if (!Number.isInteger(ml) || ml < 1 || ml > 1024) { showToast('内存限制必须在 1~1024 MB 之间', 'error'); return; }
      }

      if (editingTcId) {
        await apiCall('PUT', `/problems/${currentProblemId}/testcases/${editingTcId}`, {
          input_data: input, output_data: output, score, group_id,
          time_limit: timeLimit ? parseInt(timeLimit) : null,
          memory_limit: memLimit ? parseInt(memLimit) : null
        });
      } else {
        await apiCall('POST', `/problems/${currentProblemId}/testcases`, { test_cases: [{
          input_data: input, output_data: output, score, group_id,
          time_limit: timeLimit ? parseInt(timeLimit) : null,
          memory_limit: memLimit ? parseInt(memLimit) : null
        }] });
      }
      cancelEditTC();
      await loadTestCases();
    }

    async function deleteSingleTC(tcid) {
      if (!confirm('确定删除此测试点？')) return;
      try {
        await apiCall('DELETE', `/problems/${currentProblemId}/testcases/${tcid}`);
        await loadTestCases();
      } catch (err) { showToast(err.message, 'error'); }
    }

    async function batchAddTestCases() {
      const data = await showInputModal({
        title: '批量添加测试点',
        label: 'JSON 数组示例：\n[{"input_data":"1 2","output_data":"3","score":25,"group_id":1},...]',
        multiline: true,
        rows: 12
      });
      if (!data) return;
      try {
        const arr = JSON.parse(data);
        apiCall('POST', `/problems/${currentProblemId}/testcases`, { test_cases: arr }).then(r => {
          showToast(r.message, 'success');
          loadTestCases();
        }).catch(e => showToast(e.message, 'error'));
      } catch (e) { showToast('JSON 格式错误: ' + e.message, 'error'); }
    }

    async function aiGenerateTestdata() {
      if (!currentProblemId) { showToast('请先选择题目', 'info'); return; }
      const samples = await showInputModal({ title: 'AI 生成测试点', label: '普通样例数量（1-10，默认 3）', value: '3', type: 'number' });
      if (samples === null) return;
      const edgeCases = await showInputModal({ title: 'AI 生成测试点', label: '边界测试点数量（0-10，默认 3）', value: '3', type: 'number' });
      if (edgeCases === null) return;
      try {
        const res = await apiCall('POST', `/problems/${currentProblemId}/ai-testdata`, {
          samples: parseInt(samples) || 3,
          edge_cases: parseInt(edgeCases) || 3
        });
        showToast(res.message, 'success');
        loadTestCases();
      } catch (err) { showToast(err.message || 'AI 生成失败', 'error'); }
    }

    async function uploadZip(file) {
      if (!file) return;
      if (!currentProblemId) { showToast('请先选择题目', 'info'); return; }
      if (!file.name.toLowerCase().endsWith('.zip')) { showToast('请上传 .zip 文件', 'info'); return; }
      const formData = new FormData();
      formData.append('file', file);
      try {
        const res = await fetch(`/api/v1/problems/${currentProblemId}/testdata-zip`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${getToken()}` },
          credentials: 'include',
          body: formData
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (res.status === 401 || res.status === 403) {
            clearToken();
            window.location.href = '/pages/login.html';
            return;
          }
          throw new Error(data.message || '上传失败');
        }
        showToast(data.message || '上传成功', 'success');
        await loadGroups();
        await loadTestCases();
      } catch (err) {
        showToast(err.message || '上传失败', 'error');
      }
      document.getElementById('zipInput').value = '';
    }

    // ── R12-2/R12-3: 用户管理工具条(创建用户 / Excel 导入 / 注册开关, 仅超管) ──
    let userToolsInited = false;
    function initUserAdminTools() {
      const currentUser = getUser();
      const canCreate = hasPerm('user.create', currentUser);
      const canSettings = hasPerm('system.settings', currentUser);
      const showTools = canCreate || canSettings;
      const tools = document.getElementById('userAdminTools');
      if (!tools) return;
      tools.classList.toggle('hidden', !showTools);
      tools.classList.toggle('flex', showTools);
      if (!canSettings || userToolsInited) return;
      userToolsInited = true;
      const wrap = document.getElementById('registerToggleWrap');
      wrap.classList.remove('hidden');
      wrap.classList.add('inline-flex');
      refreshRegisterToggle();
      const subWrap = document.getElementById('submissionToggleWrap');
      subWrap.classList.remove('hidden');
      subWrap.classList.add('inline-flex');
      refreshSubmissionToggle();
    }
    async function refreshRegisterToggle() {
      try {
        const data = await apiCall('GET', '/users/register-enabled');
        paintRegisterToggle(data.enabled);
      } catch { document.getElementById('registerToggleBtn').textContent = '?'; }
    }
    function paintRegisterToggle(enabled) {
      const btn = document.getElementById('registerToggleBtn');
      btn.dataset.enabled = enabled ? '1' : '0';
      btn.textContent = enabled ? '已开放' : '已关闭';
      btn.className = 'font-semibold ' + (enabled ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400');
    }
    async function toggleRegister() {
      const btn = document.getElementById('registerToggleBtn');
      const next = btn.dataset.enabled !== '1';
      if (!confirm(next ? '确定开放访客自行注册？' : '确定关闭自行注册？此后新用户只能由超管创建。')) return;
      try {
        const res = await apiCall('PUT', '/users/register-enabled', { enabled: next });
        paintRegisterToggle(res.enabled);
      } catch (err) { showToast(err.message || '操作失败', 'error'); refreshRegisterToggle(); }
    }
    async function refreshSubmissionToggle() {
      try {
        const data = await apiCall('GET', '/users/submission-enabled');
        paintSubmissionToggle(data.enabled);
      } catch { document.getElementById('submissionToggleBtn').textContent = '?'; }
    }
    function paintSubmissionToggle(enabled) {
      const btn = document.getElementById('submissionToggleBtn');
      btn.dataset.enabled = enabled ? '1' : '0';
      btn.textContent = enabled ? '已开放' : '已关闭';
      btn.className = 'font-semibold ' + (enabled ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400');
    }
    async function toggleSubmission() {
      const btn = document.getElementById('submissionToggleBtn');
      const next = btn.dataset.enabled !== '1';
      if (!confirm(next ? '确定开放代码提交？' : '确定关闭所有代码提交？（判题与 IDE 运行将立即被拒绝）')) return;
      try {
        const res = await apiCall('PUT', '/users/submission-enabled', { enabled: next });
        paintSubmissionToggle(res.enabled);
      } catch (err) { showToast(err.message || '操作失败', 'error'); refreshSubmissionToggle(); }
    }

    // ── 注册邀请码：生成 / 停用 / 删除 / 注册需邀请码开关 ──
    let inviteToolsInited = false;
    async function loadInviteCodes() {
      const tbody = document.getElementById('adminInvites');
      if (!tbody) return;
      try {
        const data = await apiCall('GET', '/invite-codes?page=1&limit=100');
        const list = data.codes || [];
        setAdminFooter('invitesFooter', `共 ${data.total ?? list.length} 个邀请码`);
        if (list.length === 0) {
          tbody.innerHTML = '<tr><td colspan="7" class="px-4 py-8 text-center text-sm text-gray-400 dark:text-gray-500">暂无邀请码</td></tr>';
          return;
        }
        tbody.innerHTML = list.map(c => {
          const expired = c.expires_at && new Date(c.expires_at.replace(' ', 'T') + 'Z') <= new Date();
          const usedUp = c.max_uses > 0 && c.used_count >= c.max_uses;
          const state = c.disabled ? '已停用' : expired ? '已过期' : usedUp ? '已用完' : '可用';
          const stateCls = state === '可用' ? 'text-green-600 dark:text-green-400' : 'text-gray-400 dark:text-gray-500';
          return `
          <tr class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td class="px-4 py-3 text-sm">${c.id}</td>
            <td class="px-4 py-3 text-sm font-mono">${escapeHtml(c.code)}</td>
            <td class="px-4 py-3 text-center text-sm text-gray-500 dark:text-gray-400">${c.used_count} / ${c.max_uses === 0 ? '∞' : c.max_uses}</td>
            <td class="px-4 py-3 text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">${c.expires_at ? escapeHtml(c.expires_at) : '不限'}</td>
            <td class="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">${escapeHtml(c.note || '-')}</td>
            <td class="px-4 py-3 text-center text-sm ${stateCls}">${state}</td>
            <td class="px-4 py-3 text-center space-x-2 whitespace-nowrap">
              <button onclick="toggleInviteCode(${c.id}, ${c.disabled ? 0 : 1})" class="text-xs hover:underline text-gray-600 dark:text-gray-300">${c.disabled ? '启用' : '停用'}</button>
              <button onclick="deleteInviteCode(${c.id})" class="text-red-600 dark:text-red-400 text-xs hover:underline">删除</button>
            </td>
          </tr>`;
        }).join('');
      } catch (err) {
        tbody.innerHTML = `<tr><td colspan="7" class="px-4 py-8 text-center text-sm text-red-500 dark:text-red-400">${escapeHtml(err.message) || '加载失败'}</td></tr>`;
      }
    }
    function initInviteTools() {
      const currentUser = getUser();
      const canCreate = hasPerm('user.create', currentUser);
      const canSettings = hasPerm('system.settings', currentUser);
      document.getElementById('generateInviteBtn').classList.toggle('hidden', !canCreate);
      const wrap = document.getElementById('inviteRequiredWrap');
      wrap.classList.toggle('hidden', !canSettings);
      wrap.classList.toggle('inline-flex', canSettings);
      if (!canSettings || inviteToolsInited) return;
      inviteToolsInited = true;
      refreshInviteRequired();
    }
    async function refreshInviteRequired() {
      try {
        const data = await apiCall('GET', '/invite-codes/settings');
        paintInviteRequired(data.invite_required);
      } catch { document.getElementById('inviteRequiredBtn').textContent = '?'; }
    }
    function paintInviteRequired(enabled) {
      const btn = document.getElementById('inviteRequiredBtn');
      btn.dataset.enabled = enabled ? '1' : '0';
      btn.textContent = enabled ? '已开启' : '已关闭';
      btn.className = 'font-semibold ' + (enabled ? 'text-green-600 dark:text-green-400' : 'text-gray-500 dark:text-gray-400');
    }
    async function toggleInviteRequired() {
      const btn = document.getElementById('inviteRequiredBtn');
      const next = btn.dataset.enabled !== '1';
      if (!confirm(next ? '开启后，自行注册必须填写有效邀请码。确定开启？' : '关闭后，任何人无需邀请码即可注册。确定关闭？')) return;
      try {
        const res = await apiCall('PUT', '/invite-codes/settings', { invite_required: next });
        paintInviteRequired(res.invite_required);
      } catch (err) { showToast(err.message || '操作失败', 'error'); refreshInviteRequired(); }
    }
    function showGenerateInvites() {
      document.getElementById('generateInviteForm').classList.remove('hidden');
      document.getElementById('inviteGeneratedResult').classList.add('hidden');
    }
    function hideGenerateInvites() { document.getElementById('generateInviteForm').classList.add('hidden'); }
    async function generateInviteCodes() {
      const btn = document.getElementById('generateInviteSubmitBtn');
      btn.disabled = true;
      try {
        const data = await apiCall('POST', '/invite-codes', {
          count: parseInt(document.getElementById('inviteCount').value, 10) || 1,
          max_uses: parseInt(document.getElementById('inviteMaxUses').value, 10) || 0,
          expires_at: document.getElementById('inviteExpires').value || null,
          note: document.getElementById('inviteNote').value.trim()
        });
        const box = document.getElementById('inviteGeneratedResult');
        box.textContent = `已生成 ${data.codes.length} 个：${data.codes.join('  ')}`;
        box.classList.remove('hidden');
        loadInviteCodes();
      } catch (err) { showToast(err.message || '生成失败', 'error'); }
      btn.disabled = false;
    }
    async function toggleInviteCode(id, disabled) {
      try {
        await apiCall('PUT', `/invite-codes/${id}`, { disabled: !!disabled });
        loadInviteCodes();
      } catch (err) { showToast(err.message || '操作失败', 'error'); }
    }
    async function deleteInviteCode(id) {
      if (!confirm('确定删除该邀请码？已注册用户不受影响。')) return;
      try {
        await apiCall('DELETE', `/invite-codes/${id}`);
        loadInviteCodes();
      } catch (err) { showToast(err.message || '删除失败', 'error'); }
    }

    // ── 自动备份：设置 / 立即备份 / 列表 / 删除 ──
    function formatBytes(n) {
      if (!n) return '0 B';
      const units = ['B', 'KB', 'MB', 'GB'];
      let i = 0;
      let v = n;
      while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
      return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
    }
    async function loadBackupPanel() {
      const tbody = document.getElementById('backupList');
      if (!tbody) return;
      try {
        const data = await apiCall('GET', '/backup');
        paintBackupSettings(data.settings);
        const list = data.backups || [];
        setAdminFooter('backupFooter', `共 ${list.length} 份备份`);
        if (list.length === 0) {
          tbody.innerHTML = '<tr><td colspan="4" class="px-4 py-8 text-center text-sm text-gray-400 dark:text-gray-500">暂无备份</td></tr>';
          return;
        }
        tbody.innerHTML = list.map(b => `
          <tr class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td class="px-4 py-3 text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">${escapeHtml(b.stamp)}</td>
            <td class="px-4 py-3 text-sm">${b.db ? escapeHtml(b.db.name) + ` <span class="text-xs text-gray-400">(${formatBytes(b.db.size)})</span>` : '-'}</td>
            <td class="px-4 py-3 text-sm">${b.uploads ? escapeHtml(b.uploads.name) + ` <span class="text-xs text-gray-400">(${formatBytes(b.uploads.size)})</span>` : '<span class="text-xs text-gray-400">无</span>'}</td>
            <td class="px-4 py-3 text-center whitespace-nowrap">
              <button onclick="deleteBackup('${escapeHtml(b.stamp)}')" class="text-red-600 dark:text-red-400 text-xs hover:underline">删除</button>
            </td>
          </tr>
        `).join('');
      } catch (err) {
        tbody.innerHTML = `<tr><td colspan="4" class="px-4 py-8 text-center text-sm text-red-500 dark:text-red-400">${escapeHtml(err.message) || '加载失败'}</td></tr>`;
      }
    }
    function paintBackupSettings(s) {
      if (!s) return;
      const btn = document.getElementById('backupEnabledBtn');
      btn.dataset.enabled = s.enabled ? '1' : '0';
      btn.textContent = s.enabled ? '已开启' : '已关闭';
      btn.className = 'font-semibold text-sm ' + (s.enabled ? 'text-green-600 dark:text-green-400' : 'text-gray-500 dark:text-gray-400');
      document.getElementById('backupInterval').value = s.intervalHours;
      document.getElementById('backupKeep').value = s.keep;
      document.getElementById('backupDirHint').textContent = `备份目录：${s.dir}`;
    }
    async function toggleBackupEnabled() {
      const btn = document.getElementById('backupEnabledBtn');
      const next = btn.dataset.enabled !== '1';
      try {
        const s = await apiCall('PUT', '/backup/settings', { enabled: next });
        paintBackupSettings(s);
        showToast(next ? '已开启自动备份' : '已关闭自动备份', 'success');
      } catch (err) { showToast(err.message || '操作失败', 'error'); }
    }
    async function saveBackupSettings() {
      try {
        const s = await apiCall('PUT', '/backup/settings', {
          interval_hours: parseInt(document.getElementById('backupInterval').value, 10),
          keep: parseInt(document.getElementById('backupKeep').value, 10)
        });
        paintBackupSettings(s);
        showToast('设置已保存', 'success');
      } catch (err) { showToast(err.message || '保存失败', 'error'); }
    }
    async function runBackupNow() {
      const btn = document.getElementById('backupRunBtn');
      btn.disabled = true; btn.textContent = '备份中...';
      try {
        const res = await apiCall('POST', '/backup/run', {});
        showToast(`备份完成：${res.stamp}`, 'success');
        loadBackupPanel();
      } catch (err) { showToast(err.message || '备份失败', 'error'); }
      btn.disabled = false; btn.textContent = '立即备份';
    }
    async function deleteBackup(stamp) {
      if (!confirm(`确定删除备份 ${stamp}？该操作不可恢复。`)) return;
      try {
        await apiCall('DELETE', `/backup/${stamp}`);
        loadBackupPanel();
      } catch (err) { showToast(err.message || '删除失败', 'error'); }
    }

    // ── 批量重判（一期：判定与得分；二期：Rating 变化量人工确认后应用）──
    const REJUDGE_SCOPE_LABEL = { problem: '题目', contest: '比赛', user: '用户' };
    let rejudgePreviewCount = -1;

    function syncRejudgeScope() {
      const scope = document.getElementById('rejudgeScope').value;
      document.getElementById('rejudgeTargetLabel').textContent = `${REJUDGE_SCOPE_LABEL[scope] || ''} ID`;
      rejudgePreviewCount = -1;
      document.getElementById('rejudgeCreateBtn').disabled = true;
      document.getElementById('rejudgePreviewHint').textContent = '';
    }

    function rejudgeScopePayload() {
      const scope = document.getElementById('rejudgeScope').value;
      const id = parseInt(document.getElementById('rejudgeTargetId').value, 10);
      if (!Number.isInteger(id) || id <= 0) throw new Error('请填写有效的目标 ID');
      const payload = { scope };
      if (scope === 'problem') payload.problem_id = id;
      else if (scope === 'contest') payload.contest_id = id;
      else payload.user_id = id;
      return payload;
    }

    async function previewRejudgeBatch() {
      const hint = document.getElementById('rejudgePreviewHint');
      let payload;
      try { payload = rejudgeScopePayload(); } catch (e) { return showToast(e.message, 'error'); }
      try {
        const res = await apiCall('POST', '/rejudge/preview', payload);
        rejudgePreviewCount = res.count;
        const limitHint = res.over_limit ? `，超过单批次上限 ${res.max_batch_size}，请缩小范围` : '';
        hint.textContent = `将重判 ${res.count} 条提交${limitHint}。判定中的提交不会被纳入。`;
        hint.className = 'mt-3 text-xs ' + (res.over_limit || res.count === 0 ? 'text-red-500 dark:text-red-400' : 'text-gray-500 dark:text-gray-400');
        document.getElementById('rejudgeCreateBtn').disabled = res.over_limit || res.count === 0;
      } catch (err) { showToast(err.message || '预览失败', 'error'); }
    }

    async function createRejudgeBatch() {
      if (rejudgePreviewCount <= 0) return showToast('请先预览影响范围', 'error');
      if (!confirm(`确认对 ${rejudgePreviewCount} 条提交发起批量重判？\n创建后只更新判定与得分；由此产生的 Rating 变化量需在批次结束后人工确认后应用。`)) return;
      let payload;
      try { payload = rejudgeScopePayload(); } catch (e) { return showToast(e.message, 'error'); }
      try {
        await apiCall('POST', '/rejudge/batches', payload);
        showToast('重判批次已创建', 'success');
        rejudgePreviewCount = -1;
        document.getElementById('rejudgeCreateBtn').disabled = true;
        loadRejudgePanel();
      } catch (err) { showToast(err.message || '创建失败', 'error'); }
    }

    async function loadRejudgePanel() {
      const tbody = document.getElementById('rejudgeList');
      if (!tbody) return;
      try {
        const data = await apiCall('GET', '/rejudge/batches');
        const list = data.batches || [];
        setAdminFooter('rejudgeFooter', `共 ${data.total ?? list.length} 个批次`);
        if (list.length === 0) {
          tbody.innerHTML = '<tr><td colspan="5" class="px-4 py-8 text-center text-sm text-gray-400 dark:text-gray-500">暂无重判批次</td></tr>';
          return;
        }
        const statusLabel = { running: '运行中', done: '已完成', cancelled: '已取消' };
        const statusCls = { running: 'text-indigo-600 dark:text-indigo-400', done: 'text-green-600 dark:text-green-400', cancelled: 'text-gray-500 dark:text-gray-400' };
        tbody.innerHTML = list.map(b => `
          <tr class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td class="px-4 py-3 text-sm">#${b.id}</td>
            <td class="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">${REJUDGE_SCOPE_LABEL[b.scope] || b.scope} ${b.problem_id || b.contest_id || b.user_id}</td>
            <td class="px-4 py-3 text-sm text-center">${b.finished}/${b.total}</td>
            <td class="px-4 py-3 text-sm text-center ${statusCls[b.status] || ''}">${statusLabel[b.status] || b.status}</td>
            <td class="px-4 py-3 text-center whitespace-nowrap">
              <button onclick="showRejudgeDiff(${b.id})" class="text-indigo-600 dark:text-indigo-400 text-xs hover:underline">变化量</button>
              <button onclick="showRejudgeRatingDiff(${b.id})" class="ml-2 text-purple-600 dark:text-purple-400 text-xs hover:underline">Rating</button>
              ${b.status === 'running' ? `<button onclick="cancelRejudgeBatch(${b.id})" class="ml-2 text-red-600 dark:text-red-400 text-xs hover:underline">取消</button>` : ''}
            </td>
          </tr>
        `).join('');
      } catch (err) {
        tbody.innerHTML = `<tr><td colspan="5" class="px-4 py-8 text-center text-sm text-red-500 dark:text-red-400">${escapeHtml(err.message) || '加载失败'}</td></tr>`;
      }
    }

    async function cancelRejudgeBatch(id) {
      if (!confirm(`确定取消批次 #${id}？未投递的条目将不再执行。`)) return;
      try {
        await apiCall('POST', `/rejudge/batches/${id}/cancel`, {});
        showToast('批次已取消', 'success');
        loadRejudgePanel();
      } catch (err) { showToast(err.message || '取消失败', 'error'); }
    }

    async function showRejudgeDiff(id) {
      const box = document.getElementById('rejudgeDiffBox');
      const body = document.getElementById('rejudgeDiffBody');
      box.classList.remove('hidden');
      body.innerHTML = '加载中…';
      try {
        const res = await apiCall('GET', `/rejudge/batches/${id}/diff`);
        if (!res.rows || res.rows.length === 0) {
          body.innerHTML = '<p class="text-sm text-gray-500 dark:text-gray-400">榜单没有变化。</p>';
          return;
        }
        body.innerHTML = `
          <p class="text-xs text-gray-500 dark:text-gray-400 mb-2">快照时间（UTC）：${escapeHtml(res.snapshot_at || '-')}</p>
          <table class="w-full text-sm">
            <thead><tr class="text-xs text-gray-500 dark:text-gray-400 border-b border-gray-100 dark:border-gray-700">
              <th class="py-2 text-left">用户</th><th class="text-center">解题数</th><th class="text-center">得分</th><th class="text-center">名次变化</th>
            </tr></thead>
            <tbody>${res.rows.map(r => `
              <tr class="border-b border-gray-50 dark:border-gray-700/50">
                <td class="py-2">${escapeHtml(r.username)}</td>
                <td class="text-center">${r.before.solved} → ${r.after.solved} <span class="${r.delta.solved >= 0 ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}">(${r.delta.solved >= 0 ? '+' : ''}${r.delta.solved})</span></td>
                <td class="text-center">${r.before.score} → ${r.after.score} <span class="${r.delta.score >= 0 ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}">(${r.delta.score >= 0 ? '+' : ''}${r.delta.score})</span></td>
                <td class="text-center">${r.delta.rank === null ? '-' : (r.delta.rank > 0 ? `↑${r.delta.rank}` : (r.delta.rank < 0 ? `↓${-r.delta.rank}` : '持平'))}</td>
              </tr>`).join('')}
            </tbody>
          </table>`;
      } catch (err) {
        body.innerHTML = `<p class="text-sm text-red-500 dark:text-red-400">${escapeHtml(err.message) || '加载失败'}</p>`;
      }
    }

    async function showRejudgeRatingDiff(id) {
      const box = document.getElementById('rejudgeDiffBox');
      const body = document.getElementById('rejudgeDiffBody');
      box.classList.remove('hidden');
      body.innerHTML = '加载中…';
      try {
        const res = await apiCall('GET', `/rejudge/batches/${id}/rating-diff`);
        if (!res.rows || res.rows.length === 0) {
          body.innerHTML = '<p class="text-sm text-gray-500 dark:text-gray-400">重判未造成 Rating 变化。</p>';
          return;
        }
        const appliedNote = res.applied
          ? `<p class="text-xs text-green-600 dark:text-green-400 mb-2">该批次的 Rating 回填已应用${res.applied_at ? `（${escapeHtml(res.applied_at)}）` : ''}。</p>`
          : '';
        const applyBtn = (!res.applied && res.status === 'done')
          ? `<div class="mt-3"><button onclick="applyRejudgeRating(${id})" class="px-3 py-2 bg-purple-600 text-white rounded-xl text-sm font-semibold hover:bg-purple-700">应用 Rating 回填（${res.rows.length} 人）</button></div>`
          : '';
        body.innerHTML = `
          ${appliedNote}
          <p class="text-xs text-gray-500 dark:text-gray-400 mb-2">推演时间（UTC）：${escapeHtml(res.snapshot_at || '-')}，仅展示重判造成的解题状态变化所对应的评分变动。</p>
          <table class="w-full text-sm">
            <thead><tr class="text-xs text-gray-500 dark:text-gray-400 border-b border-gray-100 dark:border-gray-700">
              <th class="py-2 text-left">用户</th><th class="text-center">旧 Rating</th><th class="text-center">新 Rating</th><th class="text-center">变化</th>
            </tr></thead>
            <tbody>${res.rows.map(r => `
              <tr class="border-b border-gray-50 dark:border-gray-700/50">
                <td class="py-2">${escapeHtml(r.username)}</td>
                <td class="text-center">${r.before.rating}</td>
                <td class="text-center">${r.after.rating}</td>
                <td class="text-center ${r.delta.rating >= 0 ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'}">${r.delta.rating >= 0 ? '+' : ''}${r.delta.rating}</td>
              </tr>`).join('')}
            </tbody>
          </table>
          ${applyBtn}`;
      } catch (err) {
        body.innerHTML = `<p class="text-sm text-red-500 dark:text-red-400">${escapeHtml(err.message) || '加载失败'}</p>`;
      }
    }

    async function applyRejudgeRating(id) {
      if (!confirm(`确认应用批次 #${id} 的 Rating 回填？\n这将把推演出的新 Rating 一次性写入受影响用户，且不可重复应用。`)) return;
      try {
        const res = await apiCall('POST', `/rejudge/batches/${id}/apply-rating`, {});
        showToast(`已应用 Rating 回填：${res.applied_count} 人`, 'success');
        showRejudgeRatingDiff(id);
      } catch (err) { showToast(err.message || '应用失败', 'error'); }
    }

    function showCreateUser() {
      document.getElementById('createUserTitle').textContent = '创建用户';
      document.getElementById('createUserBtn').textContent = '创建';
      document.getElementById('cUsername').value = '';
      document.getElementById('cNickname').value = '';
      document.getElementById('cPassword').value = genPassword();
      document.getElementById('cRole').value = 'user';
      document.getElementById('importProgress').classList.add('hidden');
      document.getElementById('createUserForm').classList.remove('hidden');
    }
    function hideCreateUser() { document.getElementById('createUserForm').classList.add('hidden'); }
    function genPassword() {
      // 随机强密码: 10 位, 含大小写/数字/符号
      const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghjkmnpqrstuvwxyz', '23456789', '!@#$%'];
      let out = sets.map(s => s[Math.floor(Math.random() * s.length)]).join('');
      const all = sets.join('');
      while (out.length < 10) out += all[Math.floor(Math.random() * all.length)];
      return out.split('').sort(() => Math.random() - 0.5).join('');
    }
    async function createUser(silent) {
      const data = {
        username: document.getElementById('cUsername').value.trim(),
        nickname: document.getElementById('cNickname').value.trim(),
        password: document.getElementById('cPassword').value,
        role: document.getElementById('cRole').value
      };
      try {
        await apiCall('POST', '/users', data);
        if (!silent) {
          hideCreateUser();
          showToast(`用户 ${data.username} 创建成功\n初始密码: ${data.password}\n请妥善保存并转告用户首次登录后修改。`, 'success');
        }
        loadUsers();
        return true;
      } catch (err) {
        if (!silent) showToast(err.message || '创建失败', 'error');
        throw err;
      }
    }

    // Excel 导入: SheetJS 解析 → 表头映射(中英文) → 逐个调创建接口 → 结果汇总
    const ROLE_ALIAS = { 'user': 'user', 'teacher': 'teacher', 'admin': 'admin', 'su': 'su',
      '用户': 'user', '学生': 'user', '教师': 'teacher', '老师': 'teacher', '管理员': 'admin', '超级管理员': 'su' };
    const HEADER_ALIAS = {
      'username': 'username', '用户名': 'username', '账号': 'username',
      'password': 'password', '密码': 'password', '初始密码': 'password',
      'nickname': 'nickname', '昵称': 'nickname', '姓名': 'nickname',
      'role': 'role', '角色': 'role', '权限': 'role'
    };
    async function handleExcelImport(input) {
      const file = input.files && input.files[0];
      input.value = '';
      if (!file) return;
      if (typeof XLSX === 'undefined') { showToast('Excel 解析库未加载, 请检查网络后刷新重试', 'error'); return; }
      try {
        const buf = await file.arrayBuffer();
        const wb = XLSX.read(buf, { type: 'array' });
        const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
        if (!rows.length) { showToast('表格为空', 'error'); return; }
        // 表头映射: 首行按列名识别; 无法识别表头时按固定顺序 用户名|密码|昵称|角色
        let map = {};
        const head = rows[0].map(c => String(c).trim().toLowerCase());
        const recognized = head.some(h => HEADER_ALIAS[h]);
        if (recognized) {
          head.forEach((h, i) => { if (HEADER_ALIAS[h]) map[HEADER_ALIAS[h]] = i; });
        } else {
          // 无表头: 按固定列序 用户名|密码|昵称|角色
          map = { username: 0, password: 1, nickname: 2, role: 3 };
        }
        if (map.username === undefined || map.password === undefined) { showToast('缺少「用户名」或「密码」列', 'error'); return; }
        const users = rows.slice(recognized ? 1 : 0).map(r => ({
          username: String(r[map.username] ?? '').trim(),
          password: String(r[map.password] ?? '').trim(),
          nickname: map.nickname !== undefined ? String(r[map.nickname] ?? '').trim() : '',
          role: ROLE_ALIAS[String(r[map.role] ?? '').trim()] || 'user'
        })).filter(u => u.username && u.password);
        if (!users.length) { showToast('未解析到有效数据行 (需要用户名与密码两列)', 'error'); return; }
        if (!confirm(`解析到 ${users.length} 个账号，确认批量创建？`)) return;

        const prog = document.getElementById('importProgress');
        prog.classList.remove('hidden');
        let ok = 0; const failed = [];
        for (const u of users) {
          try {
            await apiCall('POST', '/users', u);
            ok++;
          } catch (err) {
            failed.push(`${u.username}: ${err.message || '失败'}`);
          }
          prog.innerHTML = `导入中… ${ok + failed.length}/${users.length} (成功 ${ok}, 失败 ${failed.length})`;
        }
        prog.innerHTML = `<b>导入完成</b>: 成功 ${ok} 个${failed.length ? `, 失败 ${failed.length} 个:<br>` + failed.map(f => `<span class="text-red-500 dark:text-red-400">${escapeHtml(f)}</span>`).join('<br>') : ''}`;
        loadUsers();
      } catch (err) {
        showToast('Excel 解析失败: ' + (err.message || err), 'error');
      }
    }

    let usersPage = 1;
    async function loadUsers(page) {
      if (page) usersPage = page;
      const currentUser = getUser();
      const canManagePerm = hasPerm('permission.manage', currentUser);
      const canModerate = hasPerm('user.moderate', currentUser);
      const canManageRating = hasPerm('user.manage_rating', currentUser);
      const canResetPwd = hasPerm('user.reset_password', currentUser);
      const canSudo = hasPerm('user.sudo_login', currentUser);
      const canDeleteUser = hasPerm('user.delete', currentUser);
      const canManageLimits = hasPerm('user.manage_limits', currentUser);
      const myPriority = currentUser && typeof currentUser.role_priority === 'number'
        ? currentUser.role_priority
        : ({ user: 0, teacher: 10, admin: 20, su: 100 }[currentUser?.role] ?? 0);
      try {
        if (canManagePerm && permRolesCache.length === 0) {
          try {
            const rr = await apiCall('GET', '/permissions/roles');
            permRolesCache = rr.roles || [];
          } catch {}
        }
        // 后端 parsePageLimit 把 limit 硬封顶在 100，之前固定拉第一页且没有翻页控件，
        // 第 101 位之后的用户在管理台里根本看不到、也搜不到
        const data = await apiCall('GET', `/users?page=${usersPage}&limit=100`);
        if (!data.users.length && usersPage > 1) {
          return loadUsers(usersPage - 1);
        }
        const total = data.total || data.users.length;
        const pageSize = data.limit || 100;
        const totalPages = Math.max(1, Math.ceil(total / pageSize));
        const pager = document.getElementById('usersPager');
        if (pager) {
          const btn = (target, label) => `
            <button ${target < 1 || target > totalPages ? 'disabled' : ''} onclick="loadUsers(${target})"
              class="px-3 py-1 rounded-lg border border-gray-300 dark:border-gray-600 ${target < 1 || target > totalPages ? 'opacity-40 cursor-not-allowed' : 'hover:bg-gray-100 dark:hover:bg-gray-700'} text-gray-700 dark:text-gray-300">${label}</button>`;
          pager.innerHTML = `
            <span class="text-gray-500 dark:text-gray-400">共 ${total} 位用户 · 第 ${usersPage}/${totalPages} 页</span>
            <span class="space-x-2">${btn(usersPage - 1, '上一页')}${btn(usersPage + 1, '下一页')}</span>`;
        }
        document.getElementById('adminUsers').innerHTML = data.users.map(u => {
          const targetPriority = typeof u.role_priority === 'number'
            ? u.role_priority
            : ({ user: 0, teacher: 10, admin: 20, su: 100 }[u.role] ?? 0);
          const canOperate = canModerate && u.id !== currentUser.id && myPriority > targetPriority;
          const canHideRating = canModerate && (myPriority > targetPriority || u.id === currentUser.id);
          const curRoleSlug = u.role_slug || u.role;
          const roleOptions = permRolesCache.length > 0
            ? permRolesCache.map(r => `<option value="${escapeHtml(r.slug)}" ${curRoleSlug === r.slug ? 'selected' : ''}>${escapeHtml(r.name)}${r.is_preset ? '' : ' (自定义)'}</option>`).join('')
            : `
              <option value="user" ${curRoleSlug==='user'?'selected':''}>用户</option>
              <option value="teacher" ${curRoleSlug==='teacher'?'selected':''}>教师</option>
              <option value="admin" ${curRoleSlug==='admin'?'selected':''}>管理员</option>
              <option value="su" ${curRoleSlug==='su'?'selected':''}>超级管理员</option>
            `;
          return `
          <tr class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td class="px-4 py-3 text-sm">${u.id}</td>
            <td class="px-4 py-3 text-sm font-medium"><a href="profile.html?id=${u.id}" class="text-indigo-600 dark:text-indigo-400 hover:underline">${escapeHtml(u.username)}</a></td>
            <td class="px-4 py-3 text-sm"><a href="profile.html?id=${u.id}" class="text-indigo-600 dark:text-indigo-400 hover:underline">${escapeHtml(u.nickname)}</a></td>
            <td class="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">${u.email ? escapeHtml(u.email) : '<span class="text-gray-300 dark:text-gray-600">-</span>'}</td>
            <td class="px-4 py-3 text-center">
              ${canManagePerm && u.id !== currentUser.id ? `
                <select onchange="changeRole(${u.id}, this.value)" aria-label="${escapeHtml(u.username || u.nickname || '用户')} 的角色" class="px-2 py-1 border border-gray-300 dark:border-gray-600 rounded-lg text-xs focus:ring-2 focus:ring-indigo-500 outline-none dark:bg-gray-800 dark:text-white">
                  ${roleOptions}
                </select>
              ` : roleBadge(u.role, u.role_name)}
              ${u.override_count > 0 ? `<span class="ml-1 px-1.5 py-0.5 text-[10px] rounded bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300" title="含 ${u.override_count} 项单独权限覆盖">微调 ${u.override_count}</span>` : ''}
            </td>
            <td class="px-4 py-3 text-center text-sm">${u.rating || 1500}</td>
            <td class="px-4 py-3 text-center">${u.banned ? '<span class="text-red-600 dark:text-red-400 text-sm">已封禁</span>' : '<span class="text-green-600 dark:text-green-400 text-sm">正常</span>'}</td>
            <td class="px-4 py-3 text-center">
              ${canHideRating ? `
                <button onclick="toggleHideRating(${u.id}, ${u.hide_rating ? 0 : 1})" class="text-xs px-2 py-1 rounded ${u.hide_rating ? 'bg-yellow-100 dark:bg-yellow-900/30 text-yellow-700 dark:text-yellow-300' : 'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300'} hover:opacity-80">
                  ${u.hide_rating ? '已隐藏' : '显示'}
                </button>
              ` : (u.hide_rating ? '<span class="text-xs text-yellow-600 dark:text-yellow-400">已隐藏</span>' : '<span class="text-xs text-gray-400 dark:text-gray-500">显示</span>')}
            </td>
            <td class="px-4 py-3 text-center space-x-1 whitespace-nowrap">
              ${canManagePerm ? `<button onclick="openUserPermModal(${u.id})" class="text-emerald-600 dark:text-emerald-400 text-xs hover:underline font-medium">权限</button>` : ''}
              ${canManageRating ? `<button onclick="setRating(${u.id})" class="text-yellow-600 dark:text-yellow-400 text-xs hover:underline">Rating</button>` : ''}
              ${canOperate ? (u.banned ? `<button onclick="unbanUser(${u.id})" class="text-green-600 dark:text-green-400 text-xs hover:underline">解封</button>` : `<button onclick="banUser(${u.id})" class="text-red-600 dark:text-red-400 text-xs hover:underline">封禁</button>`) : ''}
              ${canOperate ? `<button onclick="forceLogout(${u.id})" class="text-orange-600 dark:text-orange-400 text-xs hover:underline">登出</button>` : ''}
              ${canResetPwd ? `<button onclick="resetPassword(${u.id})" class="text-blue-600 dark:text-blue-400 text-xs hover:underline">重置密码</button>` : ''}
              ${canSudo && u.id !== currentUser.id ? `<button data-sudo-id="${u.id}" data-sudo-name="${escapeHtml(u.username)}" class="sudo-login-btn text-purple-600 dark:text-purple-400 text-xs hover:underline">免密</button>` : ''}
              ${canDeleteUser && u.id !== currentUser.id && myPriority > targetPriority ? `<button onclick="deleteUser(${u.id})" class="text-red-600 dark:text-red-400 text-xs hover:underline">删除</button>` : ''}
              ${canManageLimits && u.id !== currentUser.id ? `<button onclick="toggleSubmitExempt(${u.id}, ${u.submit_lock_exempt ? 0 : 1})" class="text-xs hover:underline ${u.submit_lock_exempt ? 'text-green-600 dark:text-green-400' : 'text-gray-400 dark:text-gray-500'}">${u.submit_lock_exempt ? '已豁免' : '豁免'}</button>` : ''}
              ${canManageLimits ? `<button onclick="setUploadLimits(${u.id})" class="text-xs text-indigo-600 dark:text-indigo-400 hover:underline">图床</button>` : ''}
            </td>
          </tr>
        `}).join('');
        // D-H5: sudo 按钮改用 data-* + 事件委托，杜绝内联 onclick 用户名注入
        document.querySelectorAll('#adminUsers .sudo-login-btn').forEach(btn => {
          btn.addEventListener('click', () => sudoLogin(parseInt(btn.dataset.sudoId, 10), btn.dataset.sudoName || `#${btn.dataset.sudoId}`));
        });
      } catch (err) { console.error(err); }
    }

    async function changeRole(uid, role) {
      if (!confirm(`确定将用户 #${uid} 的角色更改为 ${role}？`)) { loadUsers(); return; }
      try {
        await apiCall('PUT', `/users/${uid}/role`, { role });
        loadUsers();
      } catch (err) { showToast(err.message, 'error'); loadUsers(); }
    }

    async function setRating(uid) {
      const rating = await showInputModal({ title: '设置 Rating', label: 'Rating 值（整数）', type: 'number' });
      if (rating === null) return;
      try {
        await apiCall('PUT', `/users/${uid}/rating`, { rating: parseInt(rating) || 0 });
        await refreshUser();
        document.getElementById('nav').innerHTML = renderNav('admin');
        if (typeof hydrateModNav === 'function') hydrateModNav();
        loadUsers();
      } catch (err) { showToast(err.message, 'error'); }
    }

    async function toggleHideRating(uid, hide) {
      try {
        await apiCall('PUT', `/users/${uid}/hide-rating`, { hide_rating: hide });
        loadUsers();
      } catch (err) { showToast(err.message, 'error'); }
    }

    async function loadAdminArticles() {
      const tbody = document.getElementById('adminArticles');
      try {
        const data = await apiCall('GET', '/articles?limit=100');
        const list = data.articles || [];
        setAdminFooter('articlesFooter', `共 ${data.total ?? list.length} 篇文章`);
        if (list.length === 0) {
          tbody.innerHTML = '<tr><td colspan="6" class="px-4 py-8 text-center text-sm text-gray-400 dark:text-gray-500">暂无文章</td></tr>';
          return;
        }
        tbody.innerHTML = list.map(a => `
          <tr class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td class="px-4 py-3 text-sm">${a.id}</td>
            <td class="px-4 py-3 text-sm font-medium">
              <a href="/pages/article.html?id=${a.id}" class="text-indigo-600 dark:text-indigo-400 hover:underline">${escapeHtml(a.title)}</a>
            </td>
            <td class="px-4 py-3 text-sm">
              <a href="profile.html?id=${a.author_id}" class="text-indigo-600 dark:text-indigo-400 hover:underline">${escapeHtml(a.nickname || a.username || '-')}</a>
            </td>
            <td class="px-4 py-3 text-center">
              ${a.is_published ? '<span class="text-green-600 dark:text-green-400 text-sm">已发布</span>' : '<span class="text-yellow-600 dark:text-yellow-400 text-sm">未发布</span>'}
            </td>
            <td class="px-4 py-3 text-center text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">${new Date(a.created_at).toLocaleString()}</td>
            <td class="px-4 py-3 text-center space-x-2 whitespace-nowrap">
              <a href="/pages/article.html?id=${a.id}" class="text-indigo-600 dark:text-indigo-400 text-xs hover:underline">查看</a>
              <a href="/pages/article-edit.html?id=${a.id}" class="text-blue-600 dark:text-blue-400 text-xs hover:underline">编辑</a>
              <button onclick="deleteArticle(${a.id})" class="text-red-600 dark:text-red-400 text-xs hover:underline">删除</button>
            </td>
          </tr>
        `).join('');
      } catch (err) {
        console.error(err);
        if (tbody) tbody.innerHTML = `<tr><td colspan="6" class="px-4 py-8 text-center text-sm text-red-500 dark:text-red-400">${escapeHtml(err.message) || '加载失败'}</td></tr>`;
      }
    }

    async function deleteArticle(id) {
      if (!confirm('确定删除此文章？')) return;
      try { await apiCall('DELETE', `/articles/${id}`); loadAdminArticles(); } catch (err) { showToast(err.message, 'error'); }
    }

    async function loadAdminFiles() {
      const tbody = document.getElementById('adminFiles');
      try {
        const data = await apiCall('GET', '/uploads?limit=100');
        const list = data.files || [];
        setAdminFooter('filesFooter', `共 ${data.total ?? list.length} 个文件`);
        if (list.length === 0) {
          tbody.innerHTML = '<tr><td colspan="6" class="px-4 py-8 text-center text-sm text-gray-400 dark:text-gray-500">暂无文件</td></tr>';
          return;
        }
        tbody.innerHTML = list.map(f => `
          <tr class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td class="px-4 py-3 text-sm">${f.id}</td>
            <td class="px-4 py-3 text-sm font-medium">
              <a href="/uploads/${encodeURIComponent(f.filename)}" target="_blank" class="text-indigo-600 dark:text-indigo-400 hover:underline">${escapeHtml(f.original_name)}</a>
            </td>
            <td class="px-4 py-3 text-center text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">${(f.size / 1024).toFixed(1)} KB</td>
            <td class="px-4 py-3 text-sm">
              <a href="profile.html?id=${f.user_id}" class="text-indigo-600 dark:text-indigo-400 hover:underline">${escapeHtml(f.username || '匿名')}</a>
            </td>
            <td class="px-4 py-3 text-center text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">${new Date(f.created_at).toLocaleString()}</td>
            <td class="px-4 py-3 text-center space-x-2 whitespace-nowrap">
              <a href="/uploads/${encodeURIComponent(f.filename)}" target="_blank" class="text-indigo-600 dark:text-indigo-400 text-xs hover:underline">查看</a>
              <button data-id="${f.id}" data-filename="${encodeURIComponent(f.filename)}" class="delete-file-btn text-red-600 dark:text-red-400 text-xs hover:underline">删除</button>
            </td>
          </tr>
        `).join('');
        // 10.3: 不用内联 onclick 拼接用户数据，改 data-* + 事件委托
        tbody.querySelectorAll('.delete-file-btn').forEach(btn => {
          btn.onclick = () => {
            const id = Number(btn.dataset.id);
            const filename = decodeURIComponent(btn.dataset.filename);
            deleteFile(id, filename);
          };
        });
      } catch (err) {
        console.error(err);
        if (tbody) tbody.innerHTML = `<tr><td colspan="6" class="px-4 py-8 text-center text-sm text-red-500 dark:text-red-400">${escapeHtml(err.message) || '加载失败'}</td></tr>`;
      }
    }

    async function deleteFile(id, _filename) {
      if (!confirm('确定删除此文件？')) return;
      try { await apiCall('DELETE', `/uploads/${id}`); loadAdminFiles(); } catch (err) { showToast(err.message, 'error'); }
    }

async function banUser(id) { try { await apiCall('POST', `/users/${id}/ban`); loadUsers(); } catch (err) { showToast(err.message, 'error'); } }
    async function toggleSubmitExempt(id, val) {
      try { await apiCall('PUT', `/users/${id}/submit-lock-exempt`, { submit_lock_exempt: val }); loadUsers(); } catch (err) { showToast(err.message, 'error'); }
    }
    async function setUploadLimits(id) {
      const maxFileSize = await showInputModal({ title: '上传限制', label: '单文件大小限制（字节，0=默认10MB）', value: '0', type: 'number' });
      if (maxFileSize === null) return;
      const maxStorage = await showInputModal({ title: '上传限制', label: '总存储限制（字节，0=默认2GB）', value: '0', type: 'number' });
      if (maxStorage === null) return;
      try {
        await apiCall('PUT', `/users/${id}/upload-limits`, { max_file_size: parseInt(maxFileSize) || 0, max_storage: parseInt(maxStorage) || 0 });
        showToast('已更新', 'success');
      } catch (err) { showToast(err.message, 'error'); }
    }
    async function unbanUser(id) {
      if (!confirm('确定解封此用户？')) return;
      try { await apiCall('POST', `/users/${id}/unban`); loadUsers(); } catch (err) { showToast(err.message, 'error'); }
    }
    async function forceLogout(id) {
      if (!confirm('确定强制登出此用户？')) return;
      try {
        const res = await apiCall('POST', `/users/${id}/force-logout`);
        showToast(res.message || '已强制登出', 'success');
        loadUsers();
      } catch (err) { showToast(err.message, 'error'); }
    }
    async function resetPassword(id) {
      const pwd = await showInputModal({ title: '重置密码', label: '新密码（至少 6 位）', type: 'password' });
      if (!pwd) return;
      try { await apiCall('POST', `/users/${id}/reset-password`, { new_password: pwd }); showToast('密码已重置', 'success'); } catch (err) { showToast(err.message, 'error'); }
    }

    let currentContestId = null;

    async function loadContests() {
      const tbody = document.getElementById('adminContests');
      try {
        const data = await apiCall('GET', '/contests?limit=100');
        adminContestsCache = data.contests || [];
        const user = getUser();
        const isAdmin = user && hasPerm('upload.delete', user);
        setAdminFooter('contestsFooter', `共 ${data.total ?? adminContestsCache.length} 场比赛`);
        if (adminContestsCache.length === 0) {
          tbody.innerHTML = '<tr><td colspan="6" class="px-4 py-8 text-center text-sm text-gray-400 dark:text-gray-500">暂无比赛</td></tr>';
          return;
        }
        tbody.innerHTML = adminContestsCache.map(c => {
          const ended = new Date(c.end_time).getTime() < Date.now();
          const frozen = c.freeze_minutes > 0 && !c.unfrozen && ended;
          const freezeBadge = c.freeze_minutes > 0
            ? (c.unfrozen
                ? '<span class="ml-1 px-1.5 py-0.5 text-xs rounded bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300">已解冻</span>'
                : (frozen
                    ? '<span class="ml-1 px-1.5 py-0.5 text-xs rounded bg-yellow-100 dark:bg-yellow-900/30 text-yellow-700 dark:text-yellow-300">冻结中</span>'
                    : '<span class="ml-1 px-1.5 py-0.5 text-xs rounded bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300">冻结' + c.freeze_minutes + 'min</span>'))
            : '';
          const statsBadge = c.stats_public
            ? '<span class="ml-1 px-1.5 py-0.5 text-xs rounded bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300">统计公开</span>'
            : '';
          return `
          <tr class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td class="px-4 py-3 text-sm">${c.id}</td>
            <td class="px-4 py-3 text-sm font-medium"><a href="/pages/contest.html?id=${c.id}" class="text-indigo-600 dark:text-indigo-400 hover:underline">${escapeHtml(c.title)}</a>${freezeBadge}${statsBadge}</td>
            <td class="px-4 py-3 text-center text-sm">${c.problem_count || 0}</td>
            <td class="px-4 py-3 text-center text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">${new Date(c.start_time).toLocaleString()}</td>
            <td class="px-4 py-3 text-center text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">${new Date(c.end_time).toLocaleString()}</td>
            <td class="px-4 py-3 text-center space-x-2 whitespace-nowrap">
              <a href="/pages/contest.html?id=${c.id}" class="text-indigo-600 dark:text-indigo-400 text-xs hover:underline">查看</a>
              <a href="/pages/contest-edit.html?id=${c.id}&from=admin" class="text-blue-600 dark:text-blue-400 text-xs hover:underline">编辑</a>
              <a href="/pages/stats.html?type=contest&id=${c.id}" class="text-emerald-600 dark:text-emerald-400 text-xs hover:underline">统计</a>
              <button onclick="toggleContestStats(${c.id})" class="text-emerald-600 dark:text-emerald-400 text-xs hover:underline" title="切换学生是否可查看统计">${c.stats_public ? '关闭统计' : '公开统计'}</button>
              <button onclick="showContestProblemManager(${c.id})" class="text-green-600 dark:text-green-400 text-xs hover:underline">管理题目</button>
              <button onclick="startContestPlagiarismCheck(${c.id})" class="text-purple-600 dark:text-purple-400 text-xs hover:underline" title="一键全部查重">一键查重</button>
              ${isAdmin && c.freeze_minutes > 0 && !c.unfrozen ? `<button onclick="unfreezeContest(${c.id})" class="text-yellow-600 dark:text-yellow-400 text-xs hover:underline">解冻</button>` : ''}
              <button onclick="deleteContest(${c.id})" class="text-red-600 dark:text-red-400 text-xs hover:underline">删除</button>
            </td>
          </tr>
        `;}).join('');
      } catch (err) {
        console.error(err);
        if (tbody) tbody.innerHTML = `<tr><td colspan="6" class="px-4 py-8 text-center text-sm text-red-500 dark:text-red-400">${escapeHtml(err.message) || '加载失败'}</td></tr>`;
      }
    }

    async function deleteContest(id) {
      if (!confirm('确定删除此比赛？')) return;
      try { await apiCall('DELETE', `/contests/${id}`); loadContests(); } catch (err) { showToast(err.message, 'error'); }
    }

    // 统计开关：教师可随时切换，学生端据此显示统计入口
    async function toggleContestStats(id) {
      const contest = adminContestsCache.find(x => x.id === id);
      if (!contest) return;
      const next = !contest.stats_public;
      try {
        await apiCall('PUT', `/contests/${id}`, { stats_public: next });
        showToast(next ? '已允许学生查看统计' : '已关闭学生统计查看', 'success');
        loadContests();
      } catch (err) { showToast(err.message, 'error'); }
    }

    async function unfreezeContest(id) {
      if (!confirm('确定解冻此比赛排行榜？解冻后将展示最终排名。')) return;
      try {
        await apiCall('POST', `/contests/${id}/unfreeze`);
        showToast('已解冻', 'success');
        loadContests();
      } catch (err) { showToast(err.message, 'error'); }
    }

    async function showContestProblemManager(cid) {
      currentContestId = cid;
      document.getElementById('contestProblemManager').classList.remove('hidden');
      const cached = (adminContestsCache.find(x => x.id === cid) || { title: '' }).title;
      document.getElementById('contestProblemTitle').textContent = `管理比赛 - #${cid} ${cached}`;
      await Promise.all([loadContestProblems(), loadContestParticipants()]);
    }

    function hideContestProblemManager() {
      document.getElementById('contestProblemManager').classList.add('hidden');
      currentContestId = null;
    }

    async function loadContestParticipants() {
      try {
        const data = await apiCall('GET', `/contests/${currentContestId}/participants`);
        document.getElementById('participantCount').textContent = data.total;
        const el = document.getElementById('participantList');
        if (data.participants.length === 0) {
          el.innerHTML = '<div class="text-sm text-gray-400 dark:text-gray-500 dark:text-gray-400 py-1">暂无参赛用户</div>';
          return;
        }
        el.innerHTML = data.participants.map(p => `
          <div class="flex items-center justify-between p-2 bg-gray-50 dark:bg-gray-700 rounded-lg">
            <div class="flex items-center space-x-3">
              <span class="text-sm font-mono text-gray-500 dark:text-gray-400 dark:text-gray-500">#${p.user_id}</span>
              <span class="text-sm font-medium"><a href="profile.html?id=${p.user_id}" class="text-indigo-600 dark:text-indigo-400 hover:underline">${escapeHtml(p.nickname || p.username)}</a></span>
              ${roleBadge(p.role)}
              ${p.invited_by_name ? `<span class="text-xs text-gray-400 dark:text-gray-500 dark:text-gray-400">被 ${escapeHtml(p.invited_by_name)} 邀请</span>` : '<span class="text-xs text-gray-400 dark:text-gray-500 dark:text-gray-400">自行加入</span>'}
            </div>
            <button onclick="removeContestParticipant(${p.user_id})" class="text-xs text-red-600 dark:text-red-400 hover:underline">移除</button>
          </div>
        `).join('');
      } catch (err) { console.error(err); }
    }

    async function inviteContestUser() {
      const userId = parseInt(document.getElementById('cpUserId').value);
      if (!userId) { showToast('请输入用户 ID', 'error'); return; }
      try {
        await apiCall('POST', `/contests/${currentContestId}/invite`, { user_id: userId });
        document.getElementById('cpUserId').value = '';
        await loadContestParticipants();
      } catch (err) { showToast(err.message, 'error'); }
    }

    async function removeContestParticipant(uid) {
      if (!confirm('确定移除此用户？')) return;
      try {
        await apiCall('DELETE', `/contests/${currentContestId}/participants/${uid}`);
        await loadContestParticipants();
      } catch (err) { showToast(err.message, 'error'); }
    }

    async function loadContestProblems() {
      try {
        const data = await apiCall('GET', `/contests/${currentContestId}`);
        const el = document.getElementById('contestProblemsList');
        if (!data.problems || data.problems.length === 0) {
          el.innerHTML = '<div class="text-sm text-gray-400 dark:text-gray-500 dark:text-gray-400 py-2">暂无题目</div>';
          return;
        }
        el.innerHTML = data.problems.map(p => `
          <div class="flex items-center justify-between p-3 bg-gray-50 dark:bg-gray-700 rounded-xl">
            <div class="flex items-center space-x-3">
              <span class="text-sm font-mono text-indigo-600 dark:text-indigo-400">#${p.id}</span>
              <span class="text-sm font-medium">${escapeHtml(p.title)}</span>
              ${p.alias ? `<span class="text-xs px-2 py-0.5 bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300 rounded">别名: ${escapeHtml(p.alias)}</span>` : ''}
              ${p.is_public === 0 ? '<span class="text-xs px-2 py-0.5 bg-orange-100 dark:bg-orange-900/30 text-orange-700 dark:text-orange-300 rounded">非公开</span>' : ''}
              <span class="text-xs text-gray-400 dark:text-gray-500 dark:text-gray-400">排序: ${p.sort_order}</span>
            </div>
            <button onclick="removeContestProblem(${p.id})" class="text-xs text-red-600 dark:text-red-400 hover:underline">移除</button>
          </div>
        `).join('');
      } catch (err) { console.error(err); }
    }

    async function addContestProblem() {
      const problemId = parseInt(document.getElementById('cpProblemId').value);
      if (!problemId) { showToast('请输入题目 ID', 'error'); return; }
      const alias = document.getElementById('cpAlias').value.trim();
      try {
        await apiCall('POST', `/contests/${currentContestId}/problems`, { problem_id: problemId, alias: alias || undefined });
        document.getElementById('cpProblemId').value = '';
        document.getElementById('cpAlias').value = '';
        await loadContestProblems();
        loadContests();
      } catch (err) { showToast(err.message, 'error'); }
    }

    async function removeContestProblem(problemId) {
      if (!confirm('确定从此比赛中移除此题目？')) return;
      try {
        await apiCall('DELETE', `/contests/${currentContestId}/problems/${problemId}`);
        await loadContestProblems();
        loadContests();
      } catch (err) { showToast(err.message, 'error'); }
    }

    function showBatchSetModal() {
      document.getElementById('batchScore').value = '';
      document.getElementById('batchTimeLimit').value = '';
      document.getElementById('batchMemLimit').value = '';
      document.getElementById('batchSetModal').classList.remove('hidden');
    }

    function hideBatchSetModal() {
      document.getElementById('batchSetModal').classList.add('hidden');
    }

    async function applyBatchSettings() {
      if (!currentProblemId) { showToast('请先选择题目', 'info'); return; }
      const score = document.getElementById('batchScore').value;
      const timeLimit = document.getElementById('batchTimeLimit').value;
      const memLimit = document.getElementById('batchMemLimit').value;

      if (!score && !timeLimit && !memLimit) {
        showToast('请至少填写一项', 'error');
        return;
      }
      if (timeLimit) {
        const tl = parseInt(timeLimit, 10);
        if (!Number.isInteger(tl) || tl < 1 || tl > 10000) { showToast('时间限制必须在 1~10000 ms 之间', 'error'); return; }
      }
      if (memLimit) {
        const ml = parseInt(memLimit, 10);
        if (!Number.isInteger(ml) || ml < 1 || ml > 1024) { showToast('内存限制必须在 1~1024 MB 之间', 'error'); return; }
      }

      try {
        await apiCall('PUT', `/problems/${currentProblemId}/batch-testcases`, {
          score: score ? parseInt(score) : null,
          time_limit: timeLimit ? parseInt(timeLimit) : null,
          memory_limit: memLimit ? parseInt(memLimit) : null
        });
        hideBatchSetModal();
        await loadTestCases();
        showToast('批量设置已应用', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    }

    // 功能10：单题查重 - 发起后跳转到报告页轮询进度
    async function startPlagiarismCheck(problemId) {
      if (!confirm(`确定对题目 #${problemId} 发起代码查重？将比较所有用户的最新提交。`)) return;
      // 第 32 项：可选忽略变量名差异（token 归一化）
      const normalize = confirm('是否忽略变量名与数字字面量差异？\n确定 = 归一化比较（更易发现改名抄袭），取消 = 按原始 token 比较。');
      try {
        const res = await apiCall('POST', `/problems/${problemId}/plagiarism-check`, { normalize });
        window.location.href = `/pages/plagiarism-report.html?problem=${problemId}&task=${res.task_id}`;
      } catch (err) {
        showToast(err.message || '发起查重失败', 'error');
      }
    }

    // 功能14：导出题目为 ZIP 下载
    async function exportProblem(problemId) {
      try {
        const res = await fetch(`/api/v1/problems/${problemId}/export?format=zip`, {
          method: 'GET',
          headers: { 'Authorization': `Bearer ${getToken()}`, 'Origin': location.origin },
          credentials: 'include'
        });
        if (!res.ok) {
          const d = await res.json().catch(() => ({}));
          throw new Error(d.message || '导出失败');
        }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `problem_${problemId}.zip`;
        a.click();
        URL.revokeObjectURL(url);
      } catch (err) {
        showToast(err.message || '导出失败', 'error');
      }
    }

    // 功能15：导入题目（ZIP 或 JSON，支持多选，逐个导入后汇总结果）
    async function importProblem(files) {
      // 兼容三种入参：FileList（多选）、File（旧版页面的单文件传参）、数组
      const list = (files instanceof Blob)
        ? [files]
        : Array.from(files || []).filter(f => f instanceof Blob);
      const input = document.getElementById('importProblemInput');
      if (list.length === 0) {
        // 页面与脚本版本不一致（如浏览器缓存了旧版 admin.js）或未选中文件时走到这里
        showToast('未获取到文件，请强制刷新页面（Ctrl+F5）后重试', 'error');
        if (input) input.value = '';
        return;
      }
      const tip = list.length === 1
        ? '导入将创建一道新题目，确定继续？'
        : `将依次导入 ${list.length} 个文件，每个文件创建一道新题目，确定继续？`;
      if (!confirm(tip)) { if (input) input.value = ''; return; }

      let ok = 0;
      let lastMessage = '';
      const failed = [];
      try {
        for (let i = 0; i < list.length; i++) {
          const file = list[i];
          if (list.length > 1) showToast(`正在导入 ${i + 1}/${list.length}：${file.name}`, 'info');
          const formData = new FormData();
          formData.append('file', file);
          try {
            const res = await fetch('/api/v1/problems/import', {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${getToken()}`, 'Origin': location.origin },
              credentials: 'include',
              body: formData
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok) {
              if (res.status === 401 || res.status === 403) { clearToken(); window.location.href = '/pages/login.html'; return; }
              throw new Error(data.message || '导入失败');
            }
            ok++;
            lastMessage = data.message || '';
          } catch (err) {
            failed.push(`${file.name}：${err.message || '导入失败'}`);
          }
        }

        if (failed.length === 0) {
          showToast(list.length === 1 ? (lastMessage || '导入成功') : `成功导入 ${ok} 道题目`, 'success');
        } else if (ok === 0) {
          showToast(`导入失败：${failed.join('；')}`, 'error');
        } else {
          showToast(`成功导入 ${ok} 道，失败 ${failed.length} 道：${failed.join('；')}`, 'error');
        }
        loadAdminProblems();
      } finally {
        if (input) input.value = '';
      }
    }

    // 功能10：比赛一键查重 - 对比赛所有题目发起查重
    async function startContestPlagiarismCheck(contestId) {
      if (!confirm(`确定对比赛 #${contestId} 的所有题目一键查重？将在后台异步执行。`)) return;
      const normalize = confirm('是否忽略变量名与数字字面量差异？\n确定 = 归一化比较，取消 = 原始 token 比较。');
      try {
        const res = await apiCall('POST', `/contests/${contestId}/plagiarism-check`, { normalize });
        showToast(`已对 ${res.total} 道题目发起查重，可在题目管理点击"查重"查看各题进度。`, 'success');
      } catch (err) {
        showToast(err.message || '发起查重失败', 'error');
      }
    }

    // ── 用户组（实体可见性分组）─────────────────────────────
    // 命名一律带 UserGroup 前缀：本文件的 currentGroups/loadGroups/renderGroups/
    // showGroupEditor/saveGroup/deleteGroup 已被测试点(Subtask)分组占用，不能重名。
    let userGroupsCache = [];
    let editingUserGroupId = null;
    let currentUserGroupId = null;
    let userGroupMembersPage = 1;
    const USER_GROUP_SYSTEM_TIP = '系统组不可变更';

    function isSystemUserGroup(g) { return !!g && g.kind !== 'custom'; }

    function userGroupKindBadge(g) {
      if (g.kind === 'all_users') {
        return '<span class="px-2 py-0.5 text-xs rounded-full font-bold bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300 ring-1 ring-amber-400" title="系统组：站内全部用户">所有用户</span>';
      }
      if (g.kind === 'personal') {
        return '<span class="px-2 py-0.5 text-xs rounded-full bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300" title="系统组：个人私有组">个人组</span>';
      }
      return '<span class="px-2 py-0.5 text-xs rounded-full bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300">自定义</span>';
    }

    // 系统组的操作按钮渲染为 disabled + title 提示，UI 上不可操作
    function userGroupActionBtn(label, onclick, sys, cls) {
      const base = `text-xs hover:underline ${cls}`;
      if (sys) return `<button disabled title="${USER_GROUP_SYSTEM_TIP}" class="${base} opacity-40 cursor-not-allowed">${label}</button>`;
      return `<button onclick="${onclick}" class="${base}">${label}</button>`;
    }

    async function loadUserGroups() {
      const tbody = document.getElementById('userGroupList');
      try {
        const data = await apiCall('GET', '/groups');
        // 兼容裸数组与 {groups:[...]} 两种返回
        userGroupsCache = Array.isArray(data) ? data : (data.groups || data.data || []);
        renderUserGroups();
      } catch (err) {
        if (tbody) tbody.innerHTML = `<tr><td colspan="7" class="px-4 py-6 text-center text-sm text-red-500 dark:text-red-400">${escapeHtml(err.message) || '加载失败'}</td></tr>`;
      }
    }

    function renderUserGroups() {
      const tbody = document.getElementById('userGroupList');
      renderUserGroupImportTargets();
      setAdminFooter('groupsFooter', `共 ${userGroupsCache.length} 个用户组`);
      if (!tbody) return;
      if (userGroupsCache.length === 0) {
        tbody.innerHTML = '<tr><td colspan="7" class="px-4 py-8 text-center text-sm text-gray-400 dark:text-gray-500">暂无用户组</td></tr>';
        return;
      }
      tbody.innerHTML = userGroupsCache.map(g => {
        const sys = isSystemUserGroup(g);
        const owner = g.kind === 'personal' ? `<span class="ml-1 text-xs text-gray-400 dark:text-gray-500">用户 #${g.owner_id ?? ''}</span>` : '';
        const desc = g.description
          ? escapeHtml(g.description)
          : '<span class="text-gray-300 dark:text-gray-600">-</span>';
        return `
          <tr class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td class="px-4 py-3 text-sm">${g.id}</td>
            <td class="px-4 py-3 text-sm font-medium">${escapeHtml(g.name || '')}${owner}</td>
            <td class="px-4 py-3 text-center">${userGroupKindBadge(g)}</td>
            <td class="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">${desc}</td>
            <td class="px-4 py-3 text-center text-sm">${g.member_count || 0}</td>
            <td class="px-4 py-3 text-center text-sm ${g.resource_count ? 'text-orange-600 dark:text-orange-400' : ''}">${g.resource_count || 0}</td>
            <td class="px-4 py-3 text-center space-x-2 whitespace-nowrap">
              ${userGroupActionBtn('改名/描述', `showUserGroupForm(${g.id})`, sys, 'text-blue-600 dark:text-blue-400')}
              ${userGroupActionBtn('成员', `openUserGroupMembers(${g.id})`, sys, 'text-indigo-600 dark:text-indigo-400')}
              ${userGroupActionBtn('删除', `deleteUserGroup(${g.id})`, sys, 'text-red-600 dark:text-red-400')}
            </td>
          </tr>
        `;
      }).join('');
    }

    function showUserGroupForm(gid) {
      const g = gid ? userGroupsCache.find(x => x.id === gid) : null;
      if (gid && isSystemUserGroup(g)) { showToast(USER_GROUP_SYSTEM_TIP, 'error'); return; }
      editingUserGroupId = gid || null;
      document.getElementById('userGroupFormTitle').textContent = g ? `编辑用户组 #${gid}` : '新建用户组';
      document.getElementById('userGroupSaveBtn').textContent = g ? '保存' : '创建';
      document.getElementById('ugName').value = g ? (g.name || '') : '';
      document.getElementById('ugDesc').value = g ? (g.description || '') : '';
      document.getElementById('createUserGroupForm').classList.remove('hidden');
    }

    function hideUserGroupForm() {
      document.getElementById('createUserGroupForm').classList.add('hidden');
      editingUserGroupId = null;
    }

    async function createUserGroup() {
      const name = document.getElementById('ugName').value.trim();
      const description = document.getElementById('ugDesc').value.trim();
      if (!name) { showToast('请输入组名', 'info'); return; }
      const btn = document.getElementById('userGroupSaveBtn');
      if (btn) { btn.disabled = true; btn.textContent = '保存中...'; }
      try {
        if (editingUserGroupId) {
          await apiCall('PUT', `/groups/${editingUserGroupId}`, { name, description });
          showToast('已保存', 'success');
        } else {
          await apiCall('POST', '/groups', { name, description });
          showToast('用户组已创建', 'success');
        }
        hideUserGroupForm();
        await loadUserGroups();
      } catch (err) { showToast(err.message || '操作失败', 'error'); }
      finally { if (btn) { btn.disabled = false; btn.textContent = editingUserGroupId ? '保存' : '创建'; } }
    }

    // force=1 时后端先把关联实体回退为 visibility='public' 再删组
    async function deleteUserGroup(id, force) {
      const g = userGroupsCache.find(x => x.id === id);
      if (isSystemUserGroup(g)) { showToast(USER_GROUP_SYSTEM_TIP, 'error'); return; }
      const label = g ? g.name : `#${id}`;
      const bound = (g && g.resource_count) || 0;
      if (force) {
        if (!confirm(`强制删除用户组「${label}」？\n该组关联的实体会被恢复为公开可见，此操作不可撤销。`)) return;
      } else if (bound > 0) {
        if (!confirm(`用户组「${label}」仍关联着 ${bound} 个实体，普通删除会被拒绝。\n是否强制删除（关联实体会恢复为公开）？`)) return;
        return deleteUserGroup(id, true);
      } else if (!confirm(`确定删除用户组「${label}」？此操作不可撤销。`)) return;

      try {
        await apiCall('DELETE', `/groups/${id}?force=${force ? 1 : 0}`);
        showToast('用户组已删除', 'success');
        if (editingUserGroupId === id) hideUserGroupForm();
        if (currentUserGroupId === id) closeUserGroupMembers();
        await loadUserGroups();
      } catch (err) {
        // 契约：绑定实体且 force 非 1 → 403/409 ERR_INVALID_STATE，message 里列出实体
        if (!force && err && err.reason === 'ERR_INVALID_STATE') {
          showToast(err.message || '该用户组仍绑定着实体', 'error');
          if (confirm('是否改用强制删除？\n强制删除会把关联实体的可见性恢复为公开。')) deleteUserGroup(id, true);
          return;
        }
        showToast(err.message || '操作失败', 'error');
      }
    }

    function openUserGroupMembers(id) {
      const g = userGroupsCache.find(x => x.id === id);
      if (isSystemUserGroup(g)) { showToast(USER_GROUP_SYSTEM_TIP, 'error'); return; }
      currentUserGroupId = id;
      document.getElementById('userGroupMembersTitle').textContent = `成员管理 - ${g ? g.name : '#' + id}`;
      document.getElementById('ugMembersHint').textContent = '按用户 ID 添加成员（后端按 user_id 匹配）';
      document.getElementById('userGroupMembers').classList.remove('hidden');
      loadUserGroupMembers(1);
    }

    function closeUserGroupMembers() {
      document.getElementById('userGroupMembers').classList.add('hidden');
      currentUserGroupId = null;
    }

    async function loadUserGroupMembers(page) {
      if (page) userGroupMembersPage = page;
      const gid = currentUserGroupId;
      if (!gid) return;
      const listEl = document.getElementById('userGroupMemberList');
      const pagerEl = document.getElementById('userGroupMembersPager');
      try {
        const data = await apiCall('GET', `/groups/${gid}/members?page=${userGroupMembersPage}&limit=20`);
        const members = Array.isArray(data) ? data : (data.members || data.users || []);
        const total = (data && data.total) || members.length;
        const pageSize = (data && (data.limit || data.page_size)) || 20;
        const totalPages = Math.max(1, Math.ceil(total / pageSize));
        if (pagerEl) {
          const btn = (target, label) => `
            <button ${target < 1 || target > totalPages ? 'disabled' : ''} onclick="loadUserGroupMembers(${target})"
              class="px-3 py-1 rounded-lg border border-gray-300 dark:border-gray-600 ${target < 1 || target > totalPages ? 'opacity-40 cursor-not-allowed' : 'hover:bg-gray-100 dark:hover:bg-gray-700'} text-gray-700 dark:text-gray-300">${label}</button>`;
          pagerEl.innerHTML = `
            <span class="text-gray-500 dark:text-gray-400 dark:text-gray-400">共 ${total} 位成员 · 第 ${userGroupMembersPage}/${totalPages} 页</span>
            <span class="space-x-2">${btn(userGroupMembersPage - 1, '上一页')}${btn(userGroupMembersPage + 1, '下一页')}</span>`;
        }
        if (members.length === 0) {
          listEl.innerHTML = '<div class="text-sm text-gray-400 dark:text-gray-500 dark:text-gray-400 py-2">暂无成员</div>';
          return;
        }
        const g = userGroupsCache.find(x => x.id === gid);
        const sys = isSystemUserGroup(g);
        listEl.innerHTML = members.map(m => {
          const uid = m.id != null ? m.id : m.user_id;
          const isOwner = !!g && g.kind === 'personal' && uid === g.owner_id;
          const removeCell = isOwner
            ? '<span class="text-xs text-gray-400 dark:text-gray-500 dark:text-gray-400" title="个人组成员恒为创建者，不可移除">所有者（只读）</span>'
            : userGroupActionBtn('移除', `removeUserGroupMember(${gid}, ${uid})`, sys, 'text-red-600 dark:text-red-400');
          return `
          <div class="flex items-center justify-between p-2 bg-gray-50 dark:bg-gray-700 rounded-lg">
            <div class="flex items-center space-x-3 flex-wrap">
              <span class="text-sm font-mono text-gray-500 dark:text-gray-400 dark:text-gray-400">#${uid}</span>
              <a href="profile.html?id=${uid}" class="text-indigo-600 dark:text-indigo-400 hover:underline">${escapeHtml(m.nickname || m.username || '')}</a>
              <span class="text-xs text-gray-400 dark:text-gray-500 dark:text-gray-400">@${escapeHtml(m.username || '')}</span>
              ${roleBadge(m.role)}
              ${isOwner ? '<span class="text-xs px-1.5 py-0.5 rounded bg-amber-100 dark:bg-amber-900/30 text-amber-700 dark:text-amber-300">所有者</span>' : ''}
            </div>
            ${removeCell}
          </div>`;
        }).join('');
      } catch (err) {
        listEl.innerHTML = `<p class="text-sm text-red-500 dark:text-red-400 py-2">${escapeHtml(err.message) || '加载失败'}</p>`;
      }
    }

    // 契约：POST /groups/:id/members 只收 {user_id}，故这里只做 ID 输入
    async function addUserGroupMember() {
      const gid = currentUserGroupId;
      if (!gid) { showToast('请先打开某个用户组的成员管理', 'info'); return; }
      const g = userGroupsCache.find(x => x.id === gid);
      if (isSystemUserGroup(g)) { showToast(USER_GROUP_SYSTEM_TIP, 'error'); return; }
      const raw = document.getElementById('ugMemberId').value.trim();
      const userId = parseInt(raw, 10);
      if (!/^\d+$/.test(raw) || !(userId > 0)) { showToast('请输入有效的用户 ID', 'info'); return; }
      const btn = document.getElementById('ugAddMemberBtn');
      if (btn) { btn.disabled = true; btn.textContent = '添加中...'; }
      try {
        await apiCall('POST', `/groups/${gid}/members`, { user_id: userId });
        document.getElementById('ugMemberId').value = '';
        showToast('已添加成员', 'success');
        await loadUserGroupMembers();
        await loadUserGroups();
      } catch (err) { showToast(err.message || '操作失败', 'error'); }
      finally { if (btn) { btn.disabled = false; btn.textContent = '添加成员'; } }
    }

    async function removeUserGroupMember(gid, userId) {
      const g = userGroupsCache.find(x => x.id === gid);
      if (isSystemUserGroup(g)) { showToast(USER_GROUP_SYSTEM_TIP, 'error'); return; }
      if (!confirm('确定将该用户移出此用户组？')) return;
      try {
        await apiCall('DELETE', `/groups/${gid}/members/${userId}`);
        showToast('已移除成员', 'success');
        await loadUserGroupMembers();
        await loadUserGroups();
      } catch (err) { showToast(err.message || '操作失败', 'error'); }
    }

    // ── 用户组 Excel 导入（契约：POST /groups/:id/import，仅超级管理员）────────────
    const USER_GROUP_IMPORT_MAX = 500;
    const USER_GROUP_IMPORT_SU_TIP = '含未注册用户自动注册，需超级管理员';
    const USER_GROUP_IMPORT_PWD_RULE = '至少 8 位，且须同时包含字母与数字（或字母与符号）';
    const USER_GROUP_IMPORT_USERNAME_RE = /^[a-zA-Z0-9_.-]+$/;
    // 表头别名：与 group-sample.xlsx「填写说明」一致（用户名/username/账号、昵称/nickname/姓名）
    const USER_GROUP_HEADER_ALIAS = {
      username: 'username', '用户名': 'username', '账号': 'username',
      nickname: 'nickname', '昵称': 'nickname', '姓名': 'nickname'
    };
    let userGroupImportRows = [];
    let userGroupImportGroupId = null;
    let userGroupImportSubmitting = false;

    function userGroupImportAllowed() {
      const me = getUser();
      return !!me && hasPerm('group.import', me);
    }

    // admin/su 可见该工具条；admin 的「Excel 导入」渲染为 disabled + title 说明原因，
    // 其它角色（理论上进不了本 tab）整块不渲染
    function initUserGroupImportTools() {
      const tools = document.getElementById('userGroupImportTools');
      if (!tools) return;
      const me = getUser();
      const role = me && me.role;
      if (role !== 'su' && role !== 'admin') { tools.classList.add('hidden'); return; }
      tools.classList.remove('hidden');
      tools.classList.add('flex');
      // 目标组下拉只有 su 用得上
      const label = document.getElementById('userGroupImportGroupLabel');
      const sel = document.getElementById('userGroupImportGroup');
      if (label) label.classList.toggle('hidden', role !== 'su');
      if (sel) sel.classList.toggle('hidden', role !== 'su');
      paintUserGroupImportBtn(false);
    }

    function paintUserGroupImportBtn(busy) {
      const btn = document.getElementById('userGroupImportBtn');
      if (!btn) return;
      const su = userGroupImportAllowed();
      btn.disabled = !!busy || !su;
      btn.classList.toggle('opacity-40', !su);
      btn.classList.toggle('cursor-not-allowed', !su || !!busy);
      btn.textContent = busy ? '解析中...' : 'Excel 导入';
      if (su) btn.removeAttribute('title');
      else btn.title = USER_GROUP_IMPORT_SU_TIP;
    }

    // 导入目标组来自工具条下拉（接口是按组的），只列自定义组：系统组不可导入
    function renderUserGroupImportTargets() {
      const sel = document.getElementById('userGroupImportGroup');
      if (!sel) return;
      const prev = sel.value;
      const options = userGroupsCache.filter(g => !isSystemUserGroup(g));
      sel.innerHTML = options.length
        ? options.map(g => `<option value="${g.id}">${escapeHtml(g.name || '')} (#${g.id})</option>`).join('')
        : '<option value="">暂无可导入的自定义组</option>';
      if (prev && options.some(g => String(g.id) === prev)) sel.value = prev;
    }

    function userGroupImportTargetId() {
      const sel = document.getElementById('userGroupImportGroup');
      const raw = sel ? String(sel.value || '') : '';
      if (!/^\d+$/.test(raw)) return null;
      const gid = parseInt(raw, 10);
      return gid > 0 ? gid : null;
    }

    // 与后端 default_password 同规则：≥8 位、含字母，且含数字或符号
    function isStrongUserGroupImportPwd(pw) {
      if (!pw || pw.length < 8) return false;
      if (!/[a-zA-Z]/.test(pw)) return false;
      return /\d/.test(pw) || /[^a-zA-Z0-9]/.test(pw);
    }

    // file input onchange 入口：解析 + 本地清洗/预检，通过后再问默认密码（绝不上传文件）
    async function handleUserGroupImportFile(input) {
      const file = input.files && input.files[0];
      input.value = '';
      if (!file) return;
      if (!userGroupImportAllowed()) { showToast(USER_GROUP_IMPORT_SU_TIP, 'error'); return; }
      if (typeof XLSX === 'undefined') { showToast('Excel 解析库未加载, 请检查网络后刷新重试', 'error'); return; }
      const gid = userGroupImportTargetId();
      if (!gid) { showToast('请先在「目标组」中选择要导入的用户组', 'info'); return; }
      const g = userGroupsCache.find(x => x.id === gid);
      if (isSystemUserGroup(g)) { showToast(USER_GROUP_SYSTEM_TIP, 'error'); return; }

      paintUserGroupImportBtn(true);
      try {
        const buf = await file.arrayBuffer();
        const wb = XLSX.read(buf, { type: 'array' });
        // 导入器只读第一个 sheet
        const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' });
        if (!rows.length) { showToast('表格为空', 'error'); return; }

        // 表头映射: 首行按列名识别; 无法识别表头时按固定列序 用户名|昵称
        let map = {};
        const head = rows[0].map(c => String(c).trim().toLowerCase());
        const recognized = head.some(h => USER_GROUP_HEADER_ALIAS[h]);
        if (recognized) {
          head.forEach((h, i) => { if (USER_GROUP_HEADER_ALIAS[h]) map[USER_GROUP_HEADER_ALIAS[h]] = i; });
        } else {
          map = { username: 0, nickname: 1 };
        }
        if (map.username === undefined) { showToast('缺少「用户名」列', 'error'); return; }

        // 行级清洗: 去空行、去重（保留首次）。本地能判的先给行号提示，
        // 但非法用户名等仍照原样发给后端——注册与最终校验由后端说了算。
        const users = [];
        const seen = new Set();
        const notices = [];
        rows.slice(recognized ? 1 : 0).forEach((r, i) => {
          const lineNo = (recognized ? 1 : 0) + i + 1;
          const username = String(r[map.username] ?? '').trim();
          const nickname = map.nickname !== undefined ? String(r[map.nickname] ?? '').trim() : '';
          if (!username && !nickname) return;
          if (!username) { notices.push(`第 ${lineNo} 行：缺少用户名，已跳过`); return; }
          if (seen.has(username)) { notices.push(`第 ${lineNo} 行：用户名「${username}」重复，已保留首次出现的行`); return; }
          seen.add(username);
          if (!USER_GROUP_IMPORT_USERNAME_RE.test(username)) {
            notices.push(`第 ${lineNo} 行：用户名「${username}」含非法字符（仅允许字母/数字/_/./-），仍会提交，由后端判失败`);
          }
          users.push(nickname ? { username, nickname } : { username });
        });
        if (!users.length) { showToast('未解析到有效数据行 (需要「用户名」列)', 'error'); return; }
        if (users.length > USER_GROUP_IMPORT_MAX) {
          showToast(`解析到 ${users.length} 行，超过单次导入上限 ${USER_GROUP_IMPORT_MAX} 行，请拆分后再导入`, 'error');
          return;
        }

        userGroupImportRows = users;
        userGroupImportGroupId = gid;
        openUserGroupImportModal(gid, users, notices);
      } catch (err) {
        showToast('Excel 解析失败: ' + (err.message || err), 'error');
      } finally {
        paintUserGroupImportBtn(false);
      }
    }

    function openUserGroupImportModal(gid, users, notices) {
      const g = userGroupsCache.find(x => x.id === gid);
      document.getElementById('groupImportModalTitle').textContent = `Excel 导入 - ${g ? g.name : '#' + gid}`;
      document.getElementById('groupImportSummary').textContent =
        `已解析 ${users.length} 行，目标用户组「${g ? g.name : '#' + gid}」；单次上限 ${USER_GROUP_IMPORT_MAX} 行。`;
      const noticeBox = document.getElementById('groupImportNotices');
      const list = notices || [];
      noticeBox.classList.toggle('hidden', !list.length);
      if (list.length) noticeBox.innerHTML = list.map(n => `<div>${escapeHtml(n)}</div>`).join('');
      const pwd = document.getElementById('groupImportPassword');
      const pwd2 = document.getElementById('groupImportPassword2');
      pwd.value = '';
      pwd2.value = '';
      document.getElementById('groupImportModal').classList.remove('hidden');
      document.addEventListener('keydown', onUserGroupImportKeydown);
      updateUserGroupImportStrength();
      pwd.focus();
    }

    function closeUserGroupImportModal() {
      const modal = document.getElementById('groupImportModal');
      if (modal) modal.classList.add('hidden');
      document.removeEventListener('keydown', onUserGroupImportKeydown);
      // 取消即丢弃本次解析结果，不发任何请求；顺带清掉 DOM 里的明文
      userGroupImportRows = [];
      userGroupImportGroupId = null;
      const pwd = document.getElementById('groupImportPassword');
      const pwd2 = document.getElementById('groupImportPassword2');
      if (pwd) pwd.value = '';
      if (pwd2) pwd2.value = '';
      const noticeBox = document.getElementById('groupImportNotices');
      if (noticeBox) { noticeBox.innerHTML = ''; noticeBox.classList.add('hidden'); }
      paintUserGroupImportSubmitBtn(false);
    }

    function onUserGroupImportKeydown(e) {
      if (e.key === 'Escape') { e.preventDefault(); closeUserGroupImportModal(); }
    }

    // 实时强度提示：两个输入框的 input 事件都调它；不合规/不一致时禁用确认按钮
    function updateUserGroupImportStrength() {
      const pwd = document.getElementById('groupImportPassword').value;
      const pwd2 = document.getElementById('groupImportPassword2').value;
      const hint = document.getElementById('groupImportStrength');
      const touched = !!pwd || !!pwd2;
      let ok = false;
      let msg = `密码要求：${USER_GROUP_IMPORT_PWD_RULE}`;
      if (touched) {
        if (!isStrongUserGroupImportPwd(pwd)) msg = `密码强度不足：${USER_GROUP_IMPORT_PWD_RULE}`;
        else if (pwd2 && pwd2 !== pwd) msg = '两次输入的密码不一致';
        else if (!pwd2) msg = `强度合格，请再输入一次确认（${USER_GROUP_IMPORT_PWD_RULE}）`;
        else { msg = '强度合格，可以开始导入'; ok = true; }
      }
      hint.textContent = msg;
      hint.className = 'text-xs ' + (ok
        ? 'text-green-600 dark:text-green-400'
        : (touched ? 'text-red-500 dark:text-red-400' : 'text-gray-500 dark:text-gray-400'));
      paintUserGroupImportSubmitBtn(ok);
    }

    // 确认按钮：可提交才给 hover 反馈，禁用态统一 opacity-40 + not-allowed
    function paintUserGroupImportSubmitBtn(ok) {
      const btn = document.getElementById('groupImportSubmitBtn');
      if (!btn) return;
      const enabled = !!ok && !userGroupImportSubmitting;
      btn.disabled = !enabled;
      btn.className = 'px-4 py-2 text-white rounded-lg bg-indigo-600 ' +
        (enabled ? 'hover:bg-indigo-700' : 'opacity-40 cursor-not-allowed');
    }

    function userGroupImportSummaryText(res) {
      const total = (res && res.total) || 0;
      const added = (res && res.added) || 0;
      const registered = (res && res.registered) || 0;
      const skipped = (res && res.skipped) || 0;
      return `共 ${total} 行：新增成员 ${added} 人（其中自动注册 ${registered} 人），已在组内 ${skipped} 人`;
    }

    function renderUserGroupImportResult(res) {
      const prog = document.getElementById('groupImportProgress');
      if (!prog) return;
      const failed = (res && Array.isArray(res.failed)) ? res.failed : [];
      const summary = userGroupImportSummaryText(res);
      prog.classList.remove('hidden');
      prog.innerHTML = `<b>导入完成</b>: ${escapeHtml(summary)}` + (failed.length
        ? `<br>失败 ${failed.length} 条:<br>` + failed.map(f =>
          `<span class="text-red-500 dark:text-red-400">${escapeHtml(`${f.username || ''}: ${f.reason || '失败'}`)}</span>`).join('<br>')
        : '');
      showToast(failed.length
        ? `${summary}\n失败 ${failed.length} 条，明细见下方结果框`
        : summary, failed.length ? 'info' : 'success');
    }

    // 契约：{ users:[{username, nickname?}], default_password? }，整单 200/400，
    // 行级失败在响应 failed 里，403 = 系统组 或 非 su
    async function submitUserGroupImport() {
      if (userGroupImportSubmitting) return;
      const gid = userGroupImportGroupId;
      const users = userGroupImportRows;
      if (!gid || !users.length) { showToast('请先选择要导入的 Excel 文件', 'info'); return; }
      const pwd = document.getElementById('groupImportPassword').value;
      const pwd2 = document.getElementById('groupImportPassword2').value;
      if (!isStrongUserGroupImportPwd(pwd)) { showToast(`默认密码强度不足：${USER_GROUP_IMPORT_PWD_RULE}`, 'error'); return; }
      if (pwd !== pwd2) { showToast('两次输入的密码不一致', 'error'); return; }

      const btn = document.getElementById('groupImportSubmitBtn');
      userGroupImportSubmitting = true;
      if (btn) { btn.disabled = true; btn.textContent = '导入中...'; }
      try {
        const res = await apiCall('POST', `/groups/${gid}/import`, { users, default_password: pwd });
        closeUserGroupImportModal();
        renderUserGroupImportResult(res);
        await loadUserGroups();
        if (currentUserGroupId === gid) loadUserGroupMembers();
      } catch (err) {
        // 契约 400：整单拒绝（空表/超限/未提供默认密码/密码强度不足），message 已是中文文案
        if (err && err.status === 400) {
          showToast(err.message || '导入参数不合法', 'error');
        } else if (err && err.status === 403) {
          const g = userGroupsCache.find(x => x.id === gid);
          showToast(isSystemUserGroup(g)
            ? '系统组不可导入（个人组与「所有用户」由系统维护）'
            : (err.message || '需超级管理员权限才能导入'), 'error');
        } else {
          showToast(err.message || '导入失败', 'error');
        }
      } finally {
        userGroupImportSubmitting = false;
        if (btn) btn.textContent = '开始导入';
        updateUserGroupImportStrength();
      }
    }

    // ── 细化权限管理面板（4 套内置预设 + 自定义角色 + 单用户权限覆盖）──
    let permCatalogCache = null;
    let permRolesCache = [];
    let editingRoleId = null;
    let editingUserPermId = null;
    let editingUserPermBase = new Set();
    let editingUserPermState = {};

    async function ensurePermCatalogAndRoles(force) {
      if (!permCatalogCache || force) {
        permCatalogCache = await apiCall('GET', '/permissions/catalog');
      }
      if (!permRolesCache.length || force) {
        const res = await apiCall('GET', '/permissions/roles');
        permRolesCache = res.roles || [];
      }
    }

    async function loadPermissionsPanel() {
      const tbody = document.getElementById('permRolesList');
      if (!tbody) return;
      try {
        await ensurePermCatalogAndRoles(true);
        const presetCount = permRolesCache.filter(r => r.is_preset).length;
        const customCount = permRolesCache.length - presetCount;
        setAdminFooter('permissionsFooter', `共 ${permRolesCache.length} 个角色（内置预设 ${presetCount} · 自定义 ${customCount}）`);
        if (permRolesCache.length === 0) {
          tbody.innerHTML = '<tr><td colspan="8" class="px-4 py-8 text-center text-sm text-gray-400 dark:text-gray-500">暂无角色</td></tr>';
          return;
        }
        tbody.innerHTML = permRolesCache.map(r => {
          const permsPreview = r.is_super
            ? '<span class="px-2 py-0.5 text-xs rounded-full bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300">全部系统权限（含 Mod 扩展，防自锁）</span>'
            : (r.permissions.length
              ? `<div class="flex flex-wrap gap-1 items-center">${r.permissions.slice(0, 4).map(p => `<span class="text-[11px] px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300">${escapeHtml(p)}</span>`).join('')}${r.permissions.length > 4 ? `<span class="text-[11px] px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-900/30 text-indigo-600 dark:text-indigo-300">+${r.permissions.length - 4} 项</span>` : ''}</div>`
              : '<span class="text-xs text-gray-400 dark:text-gray-500">无管理权限</span>');
          return `
          <tr class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td class="px-4 py-3 text-sm">${r.id}</td>
            <td class="px-4 py-3 text-sm">
              <div class="font-medium text-gray-900 dark:text-white">${escapeHtml(r.name)}</div>
              ${r.description ? `<div class="text-xs text-gray-500 dark:text-gray-400 mt-0.5">${escapeHtml(r.description)}</div>` : ''}
            </td>
            <td class="px-4 py-3 text-sm"><code class="text-xs px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300">${escapeHtml(r.slug)}</code></td>
            <td class="px-4 py-3 text-center whitespace-nowrap">
              ${r.is_preset ? '<span class="px-2 py-0.5 text-xs rounded-full bg-indigo-100 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300">内置预设</span>' : '<span class="px-2 py-0.5 text-xs rounded-full bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300">自定义</span>'}
            </td>
            <td class="px-4 py-3 text-center text-sm">${r.priority}</td>
            <td class="px-4 py-3 text-center text-sm">${r.user_count || 0}</td>
            <td class="px-4 py-3 text-sm">${permsPreview}</td>
            <td class="px-4 py-3 text-center space-x-2 whitespace-nowrap">
              ${!r.is_super ? `<button onclick="openRoleModal(${r.id})" class="text-indigo-600 dark:text-indigo-400 text-xs hover:underline">编辑权限(${r.permissions.length})</button>` : '<span class="text-xs text-gray-400 dark:text-gray-500">受保护</span>'}
              ${r.is_preset && !r.is_super ? `<button onclick="resetPresetRole(${r.id})" class="text-amber-600 dark:text-amber-400 text-xs hover:underline">恢复默认</button>` : ''}
              ${!r.is_preset ? `<button onclick="deleteCustomRole(${r.id})" class="text-red-600 dark:text-red-400 text-xs hover:underline">删除</button>` : ''}
            </td>
          </tr>
        `;
        }).join('');
      } catch (err) {
        tbody.innerHTML = `<tr><td colspan="8" class="px-4 py-8 text-center text-sm text-red-500 dark:text-red-400">${escapeHtml(err.message || '加载权限列表失败（需 permission.manage 权限）')}</td></tr>`;
      }
    }

    async function openRoleModal(roleId) {
      await ensurePermCatalogAndRoles(false);
      editingRoleId = roleId;
      const role = roleId ? permRolesCache.find(r => r.id === roleId) : null;
      document.getElementById('roleEditorTitle').textContent = role ? `编辑角色：${role.name}` : '新建自定义角色';
      const slugInput = document.getElementById('roleSlugInput');
      const prioInput = document.getElementById('rolePriorityInput');
      slugInput.value = role ? role.slug : '';
      slugInput.disabled = !!role;
      document.getElementById('roleNameInput').value = role ? role.name : '';
      document.getElementById('roleDescInput').value = role ? role.description : '';
      prioInput.value = role ? role.priority : 10;
      prioInput.disabled = !!(role && role.is_preset);
      renderRolePermCheckboxes(new Set(role ? role.permissions : []));
      document.getElementById('roleEditorModal').classList.remove('hidden');
    }

    function closeRoleModal() {
      document.getElementById('roleEditorModal').classList.add('hidden');
    }

    function renderRolePermCheckboxes(selectedSet) {
      const box = document.getElementById('rolePermGroupsBox');
      if (!box || !permCatalogCache) return;
      box.innerHTML = (permCatalogCache.groups || []).map(g => `
        <div class="border border-gray-200 dark:border-gray-700 rounded-xl p-3">
          <div class="text-xs font-semibold text-gray-700 dark:text-gray-300 mb-2">${escapeHtml(g.name)}</div>
          <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
            ${g.permissions.map(p => `
              <label class="flex items-start gap-2 p-1.5 rounded hover:bg-gray-50 dark:hover:bg-gray-700/50 cursor-pointer">
                <input type="checkbox" class="role-perm-cb mt-0.5 rounded text-indigo-600" value="${escapeHtml(p.key)}" ${selectedSet.has(p.key) ? 'checked' : ''}>
                <span class="text-xs">
                  <span class="font-medium text-gray-800 dark:text-gray-200">${escapeHtml(p.name)}</span>
                  <code class="ml-1 text-[10px] text-gray-400">${escapeHtml(p.key)}</code>
                  <span class="block text-[11px] text-gray-400">${escapeHtml(p.description || '')}</span>
                </span>
              </label>
            `).join('')}
          </div>
        </div>
      `).join('');
    }

    function applyRolePresetTemplate(slug) {
      if (slug === 'user') {
        renderRolePermCheckboxes(new Set());
        return;
      }
      const preset = permRolesCache.find(r => r.slug === slug);
      renderRolePermCheckboxes(new Set(preset ? preset.permissions : []));
    }

    async function saveRoleModal() {
      const slug = document.getElementById('roleSlugInput').value.trim();
      const name = document.getElementById('roleNameInput').value.trim();
      const description = document.getElementById('roleDescInput').value.trim();
      const priority = parseInt(document.getElementById('rolePriorityInput').value, 10);
      const permissions = Array.from(document.querySelectorAll('#rolePermGroupsBox .role-perm-cb:checked')).map(el => el.value);
      try {
        if (editingRoleId) {
          await apiCall('PUT', `/permissions/roles/${editingRoleId}`, { name, description, priority, permissions });
          showToast('角色已更新', 'success');
        } else {
          await apiCall('POST', '/permissions/roles', { slug, name, description, priority, permissions });
          showToast('自定义角色已创建', 'success');
        }
        closeRoleModal();
        await loadPermissionsPanel();
      } catch (err) {
        showToast(err.message || '保存失败', 'error');
      }
    }

    async function resetPresetRole(id, name) {
      const role = permRolesCache.find(r => r.id === id);
      const label = name || (role && role.name) || `#${id}`;
      if (!confirm(`确定将内置预设「${label}」恢复为出厂默认权限？`)) return;
      try {
        await apiCall('POST', `/permissions/roles/${id}/reset`);
        showToast('已恢复出厂默认权限', 'success');
        await loadPermissionsPanel();
      } catch (err) { showToast(err.message || '操作失败', 'error'); }
    }

    async function deleteCustomRole(id, name) {
      const role = permRolesCache.find(r => r.id === id);
      const label = name || (role && role.name) || `#${id}`;
      if (!confirm(`确定删除自定义角色「${label}」？该角色下的用户将回退为普通用户预设。`)) return;
      try {
        await apiCall('DELETE', `/permissions/roles/${id}`);
        showToast('自定义角色已删除', 'success');
        await loadPermissionsPanel();
      } catch (err) { showToast(err.message || '删除失败', 'error'); }
    }

    async function openUserPermModal(userId) {
      // 弹窗模板位于「权限管理」面板内；从「用户管理」点“权限”时该面板 display:none，
      // 弹窗自身的 hidden 去掉了也仍然不可见。因此首次打开时把它挂到 body 下，
      // 这样任意标签页都能直接打开，不需要先手动切到「权限管理」。
      const modal = document.getElementById('userPermModal');
      if (modal && modal.parentElement !== document.body) document.body.appendChild(modal);
      try {
        await ensurePermCatalogAndRoles(false);
        const detail = await apiCall('GET', `/permissions/users/${userId}`);
        editingUserPermId = userId;
        document.getElementById('userPermModalTitle').textContent = `用户细粒度权限：${detail.user.username}`;
        document.getElementById('userPermModalSub').textContent = `当前角色：${detail.user.role_name} (${detail.user.role_slug}) · 生效权限 ${detail.effective_permissions.length} 项`;
        const sel = document.getElementById('userPermRoleSelect');
        sel.innerHTML = permRolesCache.map(r => `<option value="${r.id}" ${Number(detail.user.role_id) === Number(r.id) ? 'selected' : ''}>${escapeHtml(r.name)}${r.is_preset ? ' (预设)' : ' (自定义)'}</option>`).join('');
        editingUserPermBase = new Set(detail.base_permissions || []);
        editingUserPermState = {};
        for (const p of detail.overrides?.grants || []) editingUserPermState[p] = 'grant';
        for (const p of detail.overrides?.denies || []) editingUserPermState[p] = 'deny';
        renderUserPermMatrix();
        document.getElementById('userPermModal').classList.remove('hidden');
      } catch (err) {
        showToast(err.message || '加载用户权限失败', 'error');
      }
    }

    function closeUserPermModal() {
      document.getElementById('userPermModal').classList.add('hidden');
    }

    function onUserPermRoleChanged() {
      const rid = parseInt(document.getElementById('userPermRoleSelect').value, 10);
      const role = permRolesCache.find(r => r.id === rid);
      editingUserPermBase = new Set(role ? role.permissions : []);
      renderUserPermMatrix();
    }

    function clearUserPermOverrides() {
      editingUserPermState = {};
      renderUserPermMatrix();
    }

    function setUserPermOverride(key, mode) {
      if (mode === 'inherit') delete editingUserPermState[key];
      else editingUserPermState[key] = mode;
      renderUserPermMatrix();
    }

    function renderUserPermMatrix() {
      const box = document.getElementById('userPermGroupsBox');
      if (!box || !permCatalogCache) return;
      box.innerHTML = (permCatalogCache.groups || []).map(g => `
        <div class="border border-gray-200 dark:border-gray-700 rounded-xl p-3">
          <div class="text-xs font-semibold text-gray-700 dark:text-gray-300 mb-2">${escapeHtml(g.name)}</div>
          <div class="space-y-1.5">
            ${g.permissions.map(p => {
              const mode = editingUserPermState[p.key] || 'inherit';
              const inheritedOn = editingUserPermBase.has(p.key);
              const effectiveOn = mode === 'grant' || (mode === 'inherit' && inheritedOn);
              const btnCls = (target, activeCls) => `px-2 py-0.5 rounded text-[11px] border ${mode === target ? activeCls : 'border-gray-200 dark:border-gray-600 text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700'}`;
              return `
              <div class="flex items-center justify-between gap-2 py-1 border-b border-gray-100 dark:border-gray-700/60 last:border-0">
                <div class="min-w-0">
                  <span class="inline-block w-2 h-2 rounded-full mr-1.5 ${effectiveOn ? 'bg-green-500' : 'bg-gray-300 dark:bg-gray-600'}"></span>
                  <span class="text-xs font-medium text-gray-800 dark:text-gray-200">${escapeHtml(p.name)}</span>
                  <code class="ml-1 text-[10px] text-gray-400">${escapeHtml(p.key)}</code>
                </div>
                <div class="flex items-center gap-1 flex-shrink-0">
                  <button type="button" onclick="setUserPermOverride('${escapeHtml(p.key)}', 'inherit')" class="${btnCls('inherit', 'bg-gray-200 dark:bg-gray-600 border-gray-400 text-gray-900 dark:text-white font-semibold')}">继承(${inheritedOn ? '开' : '关'})</button>
                  <button type="button" onclick="setUserPermOverride('${escapeHtml(p.key)}', 'grant')" class="${btnCls('grant', 'bg-green-600 border-green-600 text-white font-semibold')}">+授予</button>
                  <button type="button" onclick="setUserPermOverride('${escapeHtml(p.key)}', 'deny')" class="${btnCls('deny', 'bg-red-600 border-red-600 text-white font-semibold')}">-禁止</button>
                </div>
              </div>`;
            }).join('')}
          </div>
        </div>
      `).join('');
    }

    async function saveUserPermModal() {
      if (!editingUserPermId) return;
      const role_id = parseInt(document.getElementById('userPermRoleSelect').value, 10);
      const grants = Object.entries(editingUserPermState).filter(([, v]) => v === 'grant').map(([k]) => k);
      const denies = Object.entries(editingUserPermState).filter(([, v]) => v === 'deny').map(([k]) => k);
      try {
        const me = getUser();
        const payload = { grants, denies };
        if (me && editingUserPermId !== me.id) payload.role_id = role_id;
        await apiCall('PUT', `/permissions/users/${editingUserPermId}`, payload);
        showToast('用户细粒度权限已保存', 'success');
        closeUserPermModal();
        loadUsers();
      } catch (err) {
        showToast(err.message || '保存失败', 'error');
      }
    }

    // ── 内置 Mod 模组管理面板 ──
    let adminModsCache = [];

    function toggleModDetail(idx) {
      const row = document.getElementById(`mod-detail-${idx}`);
      if (row) row.classList.toggle('hidden');
    }

    async function loadAdminMods() {
      const tbody = document.getElementById('adminModsList');
      if (!tbody) return;
      try {
        const data = await apiCall('GET', '/mods');
        const mods = data.mods || [];
        adminModsCache = mods;
        const loadedCount = mods.filter(m => m.status === 'loaded').length;
        const mixinTotal = mods.reduce((sum, m) => sum + ((m.mixins && m.mixins.length) || 0), 0);
        setAdminFooter('modsFooter', `共 ${mods.length} 个模组 · 已加载 ${loadedCount} 个 · 生效 Mixin ${mixinTotal} 项`);
        if (mods.length === 0) {
          tbody.innerHTML = '<tr><td colspan="6" class="px-4 py-8 text-center text-sm text-gray-400 dark:text-gray-500">当前未安装任何 Mod。可点击右上角上传 .nmod / .zip 模组包，或将 Mod 文件夹放入 mods/ 目录后点击「重新加载」。</td></tr>';
          return;
        }
        const statusBadge = (st) => {
          if (st === 'loaded') return '<span class="px-2 py-0.5 text-xs rounded-full bg-green-100 dark:bg-green-900/40 text-green-700 dark:text-green-300">已加载</span>';
          if (st === 'disabled') return '<span class="px-2 py-0.5 text-xs rounded-full bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300">已禁用</span>';
          return '<span class="px-2 py-0.5 text-xs rounded-full bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300">加载异常</span>';
        };
        tbody.innerHTML = mods.map((m, idx) => {
          const routes = m.routes || [];
          const tables = m.tables || [];
          const pages = m.pages || [];
          const hooks = m.hooks || [];
          const mixins = m.mixins || [];
          return `
          <tr class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td class="px-4 py-3 text-sm">
              <div class="font-medium text-gray-900 dark:text-white">${escapeHtml(m.name)}</div>
              <div class="text-xs text-gray-500 dark:text-gray-400 mt-0.5">${escapeHtml(m.description || '无描述')}${m.authors && m.authors.length ? ` · 作者：${escapeHtml(m.authors.join(', '))}` : ''}</div>
              ${m.error ? `<div class="text-xs text-red-600 dark:text-red-400 mt-0.5">错误：${escapeHtml(m.error)}</div>` : ''}
            </td>
            <td class="px-4 py-3 text-sm whitespace-nowrap">
              <code class="text-xs px-2 py-0.5 rounded bg-indigo-50 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300">ns: ${escapeHtml(m.namespace)}</code>
            </td>
            <td class="px-4 py-3 text-center text-sm whitespace-nowrap">v${escapeHtml(m.version)}</td>
            <td class="px-4 py-3 text-center whitespace-nowrap">${statusBadge(m.status)}</td>
            <td class="px-4 py-3 text-xs">
              <div class="flex flex-wrap gap-1.5">
                <span class="px-2 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300">接口 ${routes.length}</span>
                <span class="px-2 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300">表 ${tables.length}</span>
                <span class="px-2 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300">页面 ${pages.length}</span>
                <span class="px-2 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300">钩子 ${hooks.length}</span>
                <span class="px-2 py-0.5 rounded ${mixins.length ? 'bg-purple-100 dark:bg-purple-900/40 text-purple-700 dark:text-purple-300 font-medium' : 'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300'}">Mixin ${mixins.length}</span>
              </div>
            </td>
            <td class="px-4 py-3 text-center space-x-2 whitespace-nowrap">
              <button onclick="toggleModDetail(${idx})" class="text-indigo-600 dark:text-indigo-400 text-xs hover:underline">明细</button>
              <button onclick="toggleMod('${escapeHtml(m.modId)}', ${!m.enabled})" class="text-xs hover:underline ${m.enabled ? 'text-amber-600 dark:text-amber-400' : 'text-green-600 dark:text-green-400'}">${m.enabled ? '禁用' : '启用'}</button>
              <button onclick="editModConfig('${escapeHtml(m.modId)}')" class="text-blue-600 dark:text-blue-400 text-xs hover:underline">配置</button>
              <button onclick="uninstallMod('${escapeHtml(m.modId)}')" class="text-red-600 dark:text-red-400 text-xs hover:underline">卸载</button>
            </td>
          </tr>
          <tr id="mod-detail-${idx}" class="hidden bg-gray-50/70 dark:bg-gray-900/30">
            <td colspan="6" class="px-4 py-3 text-xs">
              <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-3">
                <div>
                  <div class="font-semibold text-gray-500 dark:text-gray-400 mb-1">后端接口 (${routes.length})</div>
                  ${routes.length ? routes.map(r => `<div class="font-mono text-[11px] text-gray-700 dark:text-gray-300 truncate">${escapeHtml(r.method)} ${escapeHtml(r.fullPath)}</div>`).join('') : '<span class="text-gray-400">无</span>'}
                </div>
                <div>
                  <div class="font-semibold text-gray-500 dark:text-gray-400 mb-1">SQLite 表 (${tables.length})</div>
                  ${tables.length ? tables.map(t => `<div class="font-mono text-[11px] text-gray-700 dark:text-gray-300 truncate">${escapeHtml(t)}</div>`).join('') : '<span class="text-gray-400">无</span>'}
                </div>
                <div>
                  <div class="font-semibold text-gray-500 dark:text-gray-400 mb-1">前端页面 (${pages.length})</div>
                  ${pages.length ? pages.map(p => `<div><a href="${escapeHtml(p.url)}" target="_blank" class="text-indigo-600 dark:text-indigo-400 hover:underline font-mono text-[11px]">${escapeHtml(p.url)}</a></div>`).join('') : '<span class="text-gray-400">无</span>'}
                </div>
                <div>
                  <div class="font-semibold text-gray-500 dark:text-gray-400 mb-1">事件钩子 (${hooks.length})</div>
                  ${hooks.length ? hooks.map(h => `<div class="font-mono text-[11px] text-gray-700 dark:text-gray-300 truncate">${escapeHtml(h.event)}</div>`).join('') : '<span class="text-gray-400">无</span>'}
                </div>
                <div>
                  <div class="font-semibold text-gray-500 dark:text-gray-400 mb-1">Mixin 注入 (${mixins.length})</div>
                  ${mixins.length ? mixins.map(mx => `<div class="font-mono text-[11px] text-purple-700 dark:text-purple-300 truncate" title="${escapeHtml(mx.target || '')}">[${escapeHtml(mx.type)}:${escapeHtml(mx.point || mx.operation || '')}] ${escapeHtml(mx.target || '')}${mx.method ? '#' + escapeHtml(mx.method) : ''}</div>`).join('') : '<span class="text-gray-400">无</span>'}
                </div>
              </div>
            </td>
          </tr>
        `;
        }).join('');
      } catch (err) {
        tbody.innerHTML = `<tr><td colspan="6" class="px-4 py-8 text-center text-sm text-red-500 dark:text-red-400">${escapeHtml(err.message || '加载模组列表失败')}</td></tr>`;
      }
    }

    async function uploadModArchive(file) {
      if (!file) return;
      const fd = new FormData();
      fd.append('file', file);
      try {
        const res = await fetch('/api/v1/mods/upload', {
          method: 'POST',
          headers: { Authorization: `Bearer ${getToken()}` },
          body: fd
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.message || '安装失败');
        showToast(`Mod「${data.mod.name}」安装成功`, 'success');
        await loadAdminMods();
        if (typeof hydrateModNav === 'function') hydrateModNav();
      } catch (err) {
        showToast(err.message || '上传安装失败', 'error');
      } finally {
        const inp = document.getElementById('modUploadInput');
        if (inp) inp.value = '';
      }
    }

    async function reloadAllMods() {
      try {
        await apiCall('POST', '/mods/reload');
        showToast('已重新加载全部 Mod', 'success');
        await loadAdminMods();
        if (typeof hydrateModNav === 'function') hydrateModNav();
      } catch (err) { showToast(err.message || '重载失败', 'error'); }
    }

    async function toggleMod(modId, enabled) {
      try {
        await apiCall('PUT', `/mods/${encodeURIComponent(modId)}/toggle`, { enabled });
        showToast(enabled ? 'Mod 已启用' : 'Mod 已禁用', 'success');
        await loadAdminMods();
        if (typeof hydrateModNav === 'function') hydrateModNav();
      } catch (err) { showToast(err.message || '操作失败', 'error'); }
    }

    async function editModConfig(modId) {
      try {
        const meta = await apiCall('GET', `/mods/${encodeURIComponent(modId)}/meta`);
        const raw = await showInputModal({
          title: `编辑 Mod 配置：${modId}`,
          label: '配置 JSON',
          value: JSON.stringify(meta.mod.config || {}, null, 2),
          multiline: true,
          rows: 12
        });
        if (raw === null) return;
        const parsed = JSON.parse(raw);
        await apiCall('PUT', `/mods/${encodeURIComponent(modId)}/config`, { config: parsed });
        showToast('配置已更新并热重载', 'success');
        await loadAdminMods();
      } catch (err) {
        showToast(err.message || '配置格式非法或保存失败', 'error');
      }
    }

    async function uninstallMod(modId, name) {
      const m = adminModsCache.find(x => x.modId === modId);
      const label = name || (m && m.name) || modId;
      if (!confirm(`确定卸载 Mod「${label}」(${modId})？`)) return;
      const dropTables = confirm(`是否同时删除该 Mod 创建的命名空间表 (mod_${modId}_*)？\n点「确定」删除数据表，点「取消」保留数据表。`);
      try {
        await apiCall('DELETE', `/mods/${encodeURIComponent(modId)}?drop_tables=${dropTables ? '1' : '0'}`);
        showToast('Mod 已卸载', 'success');
        await loadAdminMods();
        if (typeof hydrateModNav === 'function') hydrateModNav();
      } catch (err) { showToast(err.message || '卸载失败', 'error'); }
    }

    // ── 内置模组商店（GitHub / Gitee / GitCode 源，仅 mod.store 权限用户可见）──
    let modStoreCatalogCache = { mods: [], sources: [], categories: [] };

    async function loadModStore(forceRefresh) {
      const tbody = document.getElementById('modStoreGrid');
      const statusEl = document.getElementById('modStoreSourcesStatus');
      const srcBtn = document.getElementById('btnModStoreSources');
      if (srcBtn) srcBtn.classList.toggle('hidden', !hasPerm('mod.manage'));
      if (!tbody) return;
      tbody.innerHTML = '<tr><td colspan="6" class="px-4 py-8 text-center text-sm text-gray-400 dark:text-gray-500">正在从模组商店拉取目录...</td></tr>';
      try {
        const qs = forceRefresh ? '?refresh=1' : '';
        const data = await apiCall('GET', `/mods/store/catalog${qs}`);
        modStoreCatalogCache = data || { mods: [], sources: [], categories: [] };

        const catSel = document.getElementById('modStoreCategory');
        if (catSel) {
          const prev = catSel.value || 'all';
          const cats = modStoreCatalogCache.categories || [];
          catSel.innerHTML = '<option value="all">全部分类</option>' +
            cats.map(c => `<option value="${escapeHtml(c)}" ${c === prev ? 'selected' : ''}>${escapeHtml(c)}</option>`).join('');
        }

        if (statusEl) {
          const okCount = (modStoreCatalogCache.sources || []).filter(s => s.ok).length;
          const totalSrc = (modStoreCatalogCache.sources || []).length;
          const errs = (modStoreCatalogCache.sources || []).filter(s => !s.ok);
          statusEl.innerHTML = errs.length
            ? `<span class="text-amber-600 dark:text-amber-400">商店源 ${okCount}/${totalSrc} 可用（${escapeHtml(errs[0].error || '部分拉取失败')}）</span>`
            : `已连接 ${okCount}/${totalSrc} 个商店源`;
        }
        renderModStoreCards();
      } catch (err) {
        tbody.innerHTML = `<tr><td colspan="6" class="px-4 py-8 text-center text-sm text-red-500 dark:text-red-400">${escapeHtml(err.message || '加载模组商店失败')}</td></tr>`;
      }
    }

    function renderModStoreCards() {
      const tbody = document.getElementById('modStoreGrid');
      const countEl = document.getElementById('modStoreCount');
      if (!tbody) return;
      const kw = (document.getElementById('modStoreSearch')?.value || '').trim().toLowerCase();
      const cat = document.getElementById('modStoreCategory')?.value || 'all';
      const totalAll = (modStoreCatalogCache.mods || []).length;
      const list = (modStoreCatalogCache.mods || []).filter(m => {
        if (cat !== 'all' && m.category !== cat) return false;
        if (!kw) return true;
        return m.modId.toLowerCase().includes(kw) ||
          (m.name || '').toLowerCase().includes(kw) ||
          (m.description || '').toLowerCase().includes(kw) ||
          (m.tags || []).some(t => String(t).toLowerCase().includes(kw));
      });
      if (countEl) {
        countEl.textContent = list.length === totalAll
          ? `共 ${totalAll} 个可用模组`
          : `显示 ${list.length} / ${totalAll} 个模组`;
      }

      if (!list.length) {
        tbody.innerHTML = '<tr><td colspan="6" class="px-4 py-8 text-center text-sm text-gray-400 dark:text-gray-500">当前筛选条件下暂无可用模组</td></tr>';
        return;
      }

      tbody.innerHTML = list.map(m => {
        const stateBadge = m.hasUpdate
          ? `<span class="px-2 py-0.5 text-xs rounded-full bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300">可更新 (本地 v${escapeHtml(m.installedVersion)})</span>`
          : (m.installed
            ? '<span class="px-2 py-0.5 text-xs rounded-full bg-green-100 dark:bg-green-900/40 text-green-700 dark:text-green-300">已安装</span>'
            : '<span class="px-2 py-0.5 text-xs rounded-full bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300">未安装</span>');
        const btnLabel = m.hasUpdate ? `更新到 v${escapeHtml(m.version)}` : (m.installed ? '重装' : '一键安装');
        const btnCls = m.hasUpdate
          ? 'text-amber-600 dark:text-amber-400 font-medium'
          : (m.installed ? 'text-gray-600 dark:text-gray-300' : 'text-indigo-600 dark:text-indigo-400 font-medium');
        const kb = m.sizeBytes ? `${(m.sizeBytes / 1024).toFixed(1)} KB` : '';

        return `
          <tr class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td class="px-4 py-3 text-sm">
              <div class="font-medium text-gray-900 dark:text-white">${escapeHtml(m.name)}</div>
              <div class="text-xs text-gray-500 dark:text-gray-400 mt-0.5">${escapeHtml(m.description || '暂无描述')}</div>
              <div class="flex flex-wrap items-center gap-1 mt-1">
                ${(m.tags || []).map(t => `<span class="text-[11px] px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-300">#${escapeHtml(t)}</span>`).join('')}
                <span class="text-[11px] text-gray-400">作者：${escapeHtml((m.authors || []).join(', ') || '匿名')}${kb ? ` · ${escapeHtml(kb)}` : ''}</span>
              </div>
            </td>
            <td class="px-4 py-3 text-xs whitespace-nowrap">
              <div><code class="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300">ns: ${escapeHtml(m.namespace)}</code></div>
              <div class="mt-1"><span class="px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300">${escapeHtml(m.category || '扩展')}</span></div>
            </td>
            <td class="px-4 py-3 text-center text-sm whitespace-nowrap">
              <div>v${escapeHtml(m.version)}</div>
              <div class="text-[11px] text-gray-400 font-mono">${escapeHtml(m.noldojVersion || '>=2.0.0')}</div>
            </td>
            <td class="px-4 py-3 text-xs text-gray-500 dark:text-gray-400 whitespace-nowrap">
              <div>${escapeHtml(m.sourceName || '模组商店')}</div>
              <div class="text-[11px] text-gray-400">SHA-256 校验</div>
            </td>
            <td class="px-4 py-3 text-center whitespace-nowrap">${stateBadge}</td>
            <td class="px-4 py-3 text-center space-x-2 whitespace-nowrap">
              ${m.pageUrl ? `<a href="${escapeHtml(m.pageUrl)}" target="_blank" class="text-blue-600 dark:text-blue-400 text-xs hover:underline">页面</a>` : ''}
              <button onclick="installStoreMod('${escapeHtml(m.modId)}', ${Number(m.sourceId) || 0}, this)" class="text-xs hover:underline ${btnCls}">${btnLabel}</button>
            </td>
          </tr>
        `;
      }).join('');
    }

    async function installStoreMod(modId, sourceId, btnEl) {
      const origText = btnEl ? btnEl.textContent : '';
      if (btnEl) { btnEl.disabled = true; btnEl.textContent = '安装中...'; }
      try {
        const res = await apiCall('POST', '/mods/store/install', { modId, sourceId: sourceId || undefined });
        showToast(res.message || `模组 ${modId} 安装成功`, 'success');
        await loadModStore(false);
        if (typeof hydrateModNav === 'function') hydrateModNav();
      } catch (err) {
        showToast(err.message || '从商店安装失败', 'error');
        if (btnEl) { btnEl.disabled = false; btnEl.textContent = origText; }
      }
    }

    async function openModStoreSourcesModal() {
      const modal = document.getElementById('modStoreSourcesModal');
      if (!modal) return;
      modal.classList.remove('hidden');
      await loadModStoreSourcesList();
    }

    function closeModStoreSourcesModal() {
      const modal = document.getElementById('modStoreSourcesModal');
      if (modal) modal.classList.add('hidden');
    }

    async function loadModStoreSourcesList() {
      const box = document.getElementById('modStoreSourcesList');
      if (!box) return;
      try {
        const data = await apiCall('GET', '/mods/store/sources');
        const list = data.sources || [];
        if (!list.length) {
          box.innerHTML = '<p class="text-xs text-gray-400 text-center py-4">暂无商店源，可点击「恢复官方源」。</p>';
          return;
        }
        box.innerHTML = list.map(s => {
          const providerTag = s.provider === 'gitee'
            ? '<span class="text-[11px] px-1.5 py-0.5 rounded bg-rose-100 dark:bg-rose-900/40 text-rose-700 dark:text-rose-300">Gitee</span>'
            : (s.provider === 'gitcode'
              ? '<span class="text-[11px] px-1.5 py-0.5 rounded bg-orange-100 dark:bg-orange-900/40 text-orange-700 dark:text-orange-300">GitCode</span>'
              : (s.provider === 'github'
                ? '<span class="text-[11px] px-1.5 py-0.5 rounded bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300">GitHub</span>'
                : '<span class="text-[11px] px-1.5 py-0.5 rounded bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300">自定义</span>'));
          return `
          <div class="p-3 rounded-xl border border-gray-200 dark:border-gray-700 flex items-center justify-between gap-3">
            <div class="min-w-0">
              <div class="flex items-center gap-2 flex-wrap">
                <span class="text-sm font-medium text-gray-900 dark:text-white">${escapeHtml(s.name)}</span>
                ${providerTag}
                ${s.is_official ? '<span class="text-[11px] px-1.5 py-0.5 rounded bg-indigo-100 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300">官方源</span>' : ''}
                ${s.enabled ? '<span class="text-[11px] text-green-600 dark:text-green-400">已启用</span>' : '<span class="text-[11px] text-gray-400">已停用</span>'}
              </div>
              <div class="text-xs font-mono text-gray-500 dark:text-gray-400 truncate mt-0.5">${escapeHtml(s.url)}</div>
            </div>
            <div class="flex items-center gap-2 flex-shrink-0 text-xs">
              <button onclick="toggleModStoreSource(${s.id}, ${!s.enabled})" class="px-2.5 py-1 rounded-lg bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:opacity-80">${s.enabled ? '停用' : '启用'}</button>
              <button onclick="deleteModStoreSource(${s.id})" class="px-2.5 py-1 rounded-lg bg-red-50 dark:bg-red-900/30 text-red-600 dark:text-red-300 hover:opacity-80">删除</button>
            </div>
          </div>
        `;
        }).join('');
      } catch (err) {
        box.innerHTML = `<p class="text-xs text-red-500">${escapeHtml(err.message || '加载失败')}</p>`;
      }
    }

    async function addModStoreSource() {
      const name = (document.getElementById('storeSourceNameInput')?.value || '').trim();
      const url = (document.getElementById('storeSourceUrlInput')?.value || '').trim();
      if (!name || !url) return showToast('请填写商店源名称与 GitHub / Gitee / GitCode 地址', 'warning');
      try {
        await apiCall('POST', '/mods/store/sources', { name, url });
        document.getElementById('storeSourceNameInput').value = '';
        document.getElementById('storeSourceUrlInput').value = '';
        showToast('商店源已添加', 'success');
        await loadModStoreSourcesList();
        await loadModStore(true);
      } catch (err) {
        showToast(err.message || '添加商店源失败', 'error');
      }
    }

    async function toggleModStoreSource(id, enabled) {
      try {
        await apiCall('PUT', `/mods/store/sources/${id}`, { enabled });
        await loadModStoreSourcesList();
        await loadModStore(true);
      } catch (err) { showToast(err.message || '切换失败', 'error'); }
    }

    async function deleteModStoreSource(id) {
      if (!confirm('确定删除该模组商店源？')) return;
      try {
        await apiCall('DELETE', `/mods/store/sources/${id}`);
        showToast('商店源已删除', 'success');
        await loadModStoreSourcesList();
        await loadModStore(true);
      } catch (err) { showToast(err.message || '删除失败', 'error'); }
    }

    async function resetOfficialModStoreSource() {
      try {
        await apiCall('POST', '/mods/store/sources/reset');
        showToast('已恢复官方 GitHub 模组商店源', 'success');
        await loadModStoreSourcesList();
        await loadModStore(true);
      } catch (err) { showToast(err.message || '恢复失败', 'error'); }
    }

    // 按当前用户细化权限控制可见的管理标签，并同步折叠分组状态
    (function initAdminTabsVisibility() {
      const tabPermMap = {
        problems: ['problem.create', 'problem.edit', 'problem.delete', 'problem.testdata', 'problem.reindex'],
        users: ['user.view_list'],
        groups: ['group.manage'],
        articles: ['article.manage', 'article.manage_all'],
        files: ['upload.use', 'upload.delete'],
        contests: ['contest.manage', 'contest.unfreeze'],
        categories: ['category.manage'],
        tags: ['tag.manage'],
        announcements: ['announcement.manage', 'announcement.manage_all'],
        permissions: ['permission.manage'],
        mods: ['mod.manage'],
        modstore: ['mod.store']
      };
      let firstVisible = null;
      for (const [tab, perms] of Object.entries(tabPermMap)) {
        const btn = document.getElementById(`tab-${tab}`);
        if (!btn) continue;
        const ok = hasAnyPerm(perms);
        btn.classList.toggle('hidden', !ok);
        if (ok && !firstVisible) firstVisible = tab;
      }

      // 隐藏没有可见子项的分类分组
      document.querySelectorAll('[data-admin-cat]').forEach(section => {
        const catId = section.getAttribute('data-admin-cat');
        const body = document.getElementById(`admin-cat-${catId}`);
        if (!body) return;
        const items = Array.from(body.querySelectorAll('button[role="tab"], a'));
        const anyVisible = items.some(el => !el.classList.contains('hidden'));
        section.classList.toggle('hidden', !anyVisible);
      });

      // 恢复持久化的分类折叠状态
      const collapsed = getCollapsedAdminCats();
      for (const catId of collapsed) {
        setAdminCategoryExpanded(catId, false, false);
      }

      const urlTab = new URLSearchParams(window.location.search).get('tab');
      if (urlTab && tabPermMap[urlTab] && hasAnyPerm(tabPermMap[urlTab])) {
        showTab(urlTab);
      } else if (firstVisible && firstVisible !== 'problems') {
        showTab(firstVisible);
      } else if (firstVisible) {
        const cat = ADMIN_TAB_CATEGORY_MAP[firstVisible];
        if (cat) setAdminCategoryExpanded(cat, true, false);
      }
    })();

    loadAdminProblems();
    loadAllCategories();
    loadAllTags();
    initUserGroupImportTools();

    // ── 试卷 / 作业 / 题单管理（内联面板，不再跳转独立页面）──────────────
    let adminExamsCache = [];
    let adminHomeworksCache = [];
    let adminProblemSetsCache = [];

    function fmtAdminTime(v) {
      return v ? new Date(v).toLocaleString('zh-CN') : '—';
    }

    function adminEmptyRow(cols, text) {
      return `<tr><td colspan="${cols}" class="px-4 py-8 text-center text-sm text-gray-400 dark:text-gray-500">${text}</td></tr>`;
    }

    function adminErrorRow(cols, err) {
      return `<tr><td colspan="${cols}" class="px-4 py-8 text-center text-sm text-red-500 dark:text-red-400">${escapeHtml((err && err.message) || '加载失败')}</td></tr>`;
    }

    const ADMIN_VIS_PUBLIC = '<span class="px-2 py-0.5 text-xs rounded bg-green-100 dark:bg-green-900/30 text-green-700 dark:text-green-300">公开</span>';
    const ADMIN_VIS_PRIVATE = '<span class="px-2 py-0.5 text-xs rounded bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300">私有</span>';
    const ADMIN_HIDDEN_BADGE = '<span class="ml-1 px-1.5 py-0.5 text-xs rounded bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400">隐藏</span>';

    // 导出包：导出接口需要 Bearer 鉴权，不能用普通 <a> 直接下载，改由 fetch 取 blob 后触发保存
    async function downloadAdminBundle(kind, id) {
      const cache = kind === 'exams' ? adminExamsCache : adminHomeworksCache;
      const item = cache.find(x => Number(x.id) === Number(id));
      const prefix = kind === 'exams' ? 'exam' : 'homework';
      const safeTitle = String((item && item.title) || id).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40);
      try {
        const res = await fetch(`/api/v1/${kind}/${id}/export`, {
          headers: { 'Authorization': `Bearer ${getToken()}` },
          credentials: 'include'
        });
        if (!res.ok) throw new Error('导出失败');
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${prefix}-${id}-${safeTitle}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (err) {
        showToast((err && err.message) || '导出失败', 'error');
      }
    }

    // 导入试卷包 / 作业包（JSON）
    async function importAdminBundle(kind, input) {
      const file = input.files && input.files[0];
      input.value = '';
      if (!file) return;
      const fd = new FormData();
      fd.append('file', file);
      try {
        const res = await fetch(`/api/v1/${kind}/import`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${getToken()}` },
          credentials: 'include',
          body: fd
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.message || '导入失败');
        showToast(data.message || '导入成功', 'success');
        if (kind === 'exams') loadAdminExams();
        else loadAdminHomeworks();
      } catch (err) {
        showToast((err && err.message) || '导入失败', 'error');
      }
    }

    async function loadAdminExams() {
      const tbody = document.getElementById('adminExams');
      if (!tbody) return;
      try {
        const data = await apiCall('GET', '/exams?page=1&limit=100');
        adminExamsCache = data.exams || [];
        setAdminFooter('examsFooter', `共 ${data.total ?? adminExamsCache.length} 份试卷`);
        if (adminExamsCache.length === 0) {
          tbody.innerHTML = adminEmptyRow(6, '暂无试卷');
          return;
        }
        tbody.innerHTML = adminExamsCache.map(e => {
          const surveyBadge = e.is_survey ? '<span class="ml-1 px-1.5 py-0.5 text-xs rounded bg-violet-100 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300">问卷</span>' : '';
          return `
          <tr class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td class="px-4 py-3 text-sm">${e.id}</td>
            <td class="px-4 py-3 text-sm font-medium">
              <a href="/pages/exam.html?id=${e.id}" class="text-indigo-600 dark:text-indigo-400 hover:underline">${escapeHtml(e.title)}</a>${surveyBadge}${e.is_hidden ? ADMIN_HIDDEN_BADGE : ''}
              <div class="text-xs text-gray-500 dark:text-gray-400 mt-0.5">${escapeHtml(String(e.description || '').slice(0, 60))}</div>
            </td>
            <td class="px-4 py-3 text-center text-sm">${e.question_count || 0}</td>
            <td class="px-4 py-3 text-center text-sm">${e.submission_count || 0}</td>
            <td class="px-4 py-3 text-center text-sm">${e.is_public ? ADMIN_VIS_PUBLIC : ADMIN_VIS_PRIVATE}</td>
            <td class="px-4 py-3 text-center space-x-2 whitespace-nowrap">
              <a href="/pages/exam.html?id=${e.id}" class="text-indigo-600 dark:text-indigo-400 text-xs hover:underline">查看</a>
              <a href="/pages/exam-edit.html?id=${e.id}&from=admin" class="text-blue-600 dark:text-blue-400 text-xs hover:underline">编辑</a>
              <a href="/pages/stats.html?type=exam&id=${e.id}" class="text-emerald-600 dark:text-emerald-400 text-xs hover:underline">统计</a>
              <a href="/pages/exam-leaderboard.html?id=${e.id}" class="text-amber-600 dark:text-amber-400 text-xs hover:underline">排行榜</a>
              <button onclick="downloadAdminBundle('exams', ${e.id})" class="text-gray-600 dark:text-gray-300 text-xs hover:underline">导出</button>
              <button onclick="deleteAdminExam(${e.id})" class="text-red-600 dark:text-red-400 text-xs hover:underline">删除</button>
            </td>
          </tr>`;
        }).join('');
      } catch (err) {
        tbody.innerHTML = adminErrorRow(6, err);
      }
    }

    async function deleteAdminExam(id) {
      if (!confirm('确定删除此试卷？删除后其答题记录与成绩将一并清除。')) return;
      try {
        await apiCall('DELETE', `/exams/${id}`);
        showToast('试卷已删除', 'success');
        loadAdminExams();
      } catch (err) { showToast(err.message, 'error'); }
    }

    async function loadAdminHomeworks() {
      const tbody = document.getElementById('adminHomeworks');
      if (!tbody) return;
      try {
        const data = await apiCall('GET', '/homeworks?page=1&limit=100');
        adminHomeworksCache = data.homeworks || [];
        setAdminFooter('homeworksFooter', `共 ${data.total ?? adminHomeworksCache.length} 份作业`);
        if (adminHomeworksCache.length === 0) {
          tbody.innerHTML = adminEmptyRow(6, '暂无作业');
          return;
        }
        tbody.innerHTML = adminHomeworksCache.map(h => {
          const deadline = (!h.start_time && !h.end_time)
            ? '不限时'
            : `${fmtAdminTime(h.start_time)} ~ ${fmtAdminTime(h.end_time)}`;
          return `
          <tr class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td class="px-4 py-3 text-sm">${h.id}</td>
            <td class="px-4 py-3 text-sm font-medium">
              <a href="/pages/homework.html?id=${h.id}" class="text-indigo-600 dark:text-indigo-400 hover:underline">${escapeHtml(h.title)}</a>${h.is_hidden ? ADMIN_HIDDEN_BADGE : ''}
              <div class="text-xs text-gray-500 dark:text-gray-400 mt-0.5">${escapeHtml(String(h.description || '').slice(0, 60))}</div>
            </td>
            <td class="px-4 py-3 text-center text-sm">${h.question_count || 0}</td>
            <td class="px-4 py-3 text-center text-sm">${h.participant_count || 0}</td>
            <td class="px-4 py-3 text-center text-sm text-gray-500 dark:text-gray-400 whitespace-nowrap">${escapeHtml(deadline)}</td>
            <td class="px-4 py-3 text-center space-x-2 whitespace-nowrap">
              <a href="/pages/homework.html?id=${h.id}" class="text-indigo-600 dark:text-indigo-400 text-xs hover:underline">查看</a>
              <a href="/pages/homework-edit.html?id=${h.id}&from=admin" class="text-blue-600 dark:text-blue-400 text-xs hover:underline">编辑</a>
              <button onclick="downloadAdminBundle('homeworks', ${h.id})" class="text-gray-600 dark:text-gray-300 text-xs hover:underline">导出</button>
              <button onclick="deleteAdminHomework(${h.id})" class="text-red-600 dark:text-red-400 text-xs hover:underline">删除</button>
            </td>
          </tr>`;
        }).join('');
      } catch (err) {
        tbody.innerHTML = adminErrorRow(6, err);
      }
    }

    async function deleteAdminHomework(id) {
      if (!confirm('确定删除此作业？删除后其作答与批改记录将一并清除。')) return;
      try {
        await apiCall('DELETE', `/homeworks/${id}`);
        showToast('作业已删除', 'success');
        loadAdminHomeworks();
      } catch (err) { showToast(err.message, 'error'); }
    }

    async function loadAdminProblemSets() {
      const tbody = document.getElementById('adminProblemSets');
      if (!tbody) return;
      try {
        const data = await apiCall('GET', '/problem-sets?page=1&size=50');
        adminProblemSetsCache = data.problem_sets || [];
        setAdminFooter('problemSetsFooter', `共 ${data.total ?? adminProblemSetsCache.length} 个题单`);
        if (adminProblemSetsCache.length === 0) {
          tbody.innerHTML = adminEmptyRow(6, '暂无题单');
          return;
        }
        const user = getUser();
        tbody.innerHTML = adminProblemSetsCache.map(ps => {
          const canEdit = hasPerm('problem_set.manage_all') || (user && user.id === ps.creator_id && hasPerm('problem_set.manage'));
          return `
          <tr class="hover:bg-gray-50 dark:hover:bg-gray-700/50">
            <td class="px-4 py-3 text-sm">${ps.id}</td>
            <td class="px-4 py-3 text-sm font-medium">
              <a href="/pages/problem-set.html?id=${ps.id}" class="text-indigo-600 dark:text-indigo-400 hover:underline">${escapeHtml(ps.title)}</a>
              <div class="text-xs text-gray-500 dark:text-gray-400 mt-0.5">${escapeHtml(String(ps.description || '').slice(0, 60))}</div>
            </td>
            <td class="px-4 py-3 text-center text-sm">${ps.problem_count || 0}</td>
            <td class="px-4 py-3 text-center text-sm">${ps.is_public ? ADMIN_VIS_PUBLIC : ADMIN_VIS_PRIVATE}</td>
            <td class="px-4 py-3 text-sm text-gray-500 dark:text-gray-400">${escapeHtml(ps.creator_name || '匿名')}</td>
            <td class="px-4 py-3 text-center space-x-2 whitespace-nowrap">
              <a href="/pages/problem-set.html?id=${ps.id}" class="text-indigo-600 dark:text-indigo-400 text-xs hover:underline">查看</a>
              ${canEdit ? `<a href="/pages/problem-set-edit.html?id=${ps.id}" class="text-blue-600 dark:text-blue-400 text-xs hover:underline">编辑</a>` : ''}
              ${canEdit ? `<button onclick="deleteAdminProblemSet(${ps.id})" class="text-red-600 dark:text-red-400 text-xs hover:underline">删除</button>` : ''}
            </td>
          </tr>`;
        }).join('');
      } catch (err) {
        tbody.innerHTML = adminErrorRow(6, err);
      }
    }

    async function deleteAdminProblemSet(id) {
      if (!confirm('确定删除此题单？')) return;
      try {
        await apiCall('DELETE', `/problem-sets/${id}`);
        showToast('题单已删除', 'success');
        loadAdminProblemSets();
      } catch (err) { showToast(err.message, 'error'); }
    }