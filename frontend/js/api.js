(function() {
  const savedTheme = localStorage.getItem('NoldOJ_theme') || 'light';
  if (savedTheme === 'dark') document.documentElement.classList.add('dark');
  else document.documentElement.classList.remove('dark');

  const style = document.createElement('style');
  style.textContent = `
    .prose { text-align: left !important; }
    .prose p, .prose div, .prose h1, .prose h2, .prose h3, .prose h4, .prose h5, .prose h6 { text-align: left !important; }
    .prose ul, .prose ol, .prose blockquote, .prose pre, .prose code { text-align: left !important; }
    textarea, input[type="text"], input:not([type]) { text-align: left !important; }
    .dark .katex, .dark .katex .mord, .dark .katex-display .katex { color: #e5e7eb !important; }
    .dark .katex .mtext { color: #d1d5db !important; }
    .dark .prose hr { border-color: #374151; }
    .dark .prose blockquote { border-color: #4b5563; color: #d1d5db; background-color: #1f2937; padding: 0.5rem 1rem; border-left-width: 4px; }
    .dark .prose table { color: #e5e7eb; border-color: #374151; border-collapse: collapse; }
    .dark .prose table th { background-color: #1f2937; border-color: #374151; padding: 0.5rem 0.75rem; border-width: 1px; }
    .dark .prose table td { border-color: #374151; padding: 0.5rem 0.75rem; border-width: 1px; }
    .dark .prose ol, .dark .prose ul { color: #e5e7eb; }
    .dark .prose ol li, .dark .prose ul li { margin: 0.25rem 0; }
    .dark .prose pre { color: #e5e7eb; background-color: #1f2937 !important; border: 1px solid #374151; }
    .dark .prose p { color: #e5e7eb; margin: 0.5rem 0; }
    .dark .prose strong { color: #f9fafb; }
    .dark .prose em { color: #e5e7eb; }
  `;
  document.head.appendChild(style);
})();

function toggleDarkMode() {
  const html = document.documentElement;
  const isDark = html.classList.toggle('dark');
  localStorage.setItem('NoldOJ_theme', isDark ? 'dark' : 'light');
  document.querySelectorAll('.dark-toggle-icon').forEach(icon => {
    icon.classList.toggle('hidden');
  });
}

const API_BASE = (typeof window !== 'undefined' && window.NOLDOJ_API_BASE)
  ? String(window.NOLDOJ_API_BASE).replace(/\/+$/, '')
  : '/api/v1';

let refreshPromise = null;

async function refreshAccessToken() {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    try {
      const res = await fetch(`${API_BASE}/auth/refresh`, { method: 'POST', credentials: 'include' });
      if (res.ok) {
        const data = await res.json();
        setToken(data.access_token);
        return data.access_token;
      }
      if (res.status === 403) {
        throw { status: 403, message: '账号已被封禁' };
      }
      throw { status: 401, message: '登录已过期，请重新登录' };
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

function getToken() {
  return localStorage.getItem('access_token');
}

function setToken(token) {
  localStorage.setItem('access_token', token);
}

function isTokenExpired() {
  const token = getToken();
  if (!token) return true;
  try {
    const payload = JSON.parse(atob(token.split('.')[1]));
    return payload.exp * 1000 < Date.now();
  } catch { return true; }
}

function clearToken() {
  localStorage.removeItem('access_token');
  localStorage.removeItem('user');
  const navEl = document.getElementById('nav');
  if (navEl && typeof renderNav === 'function') {
    const pathName = window.location.pathname;
    const page = pathName.split('/').pop().replace('.html', '');
    navEl.innerHTML = renderNav(page);
  }
}

function getUser() {
  const u = localStorage.getItem('user');
  return u ? JSON.parse(u) : null;
}

function setUser(user) {
  localStorage.setItem('user', JSON.stringify(user));
}

function packUserCache(u) {
  return {
    id: u.id,
    username: u.username,
    nickname: u.nickname,
    role: u.role,
    role_id: u.role_id || null,
    role_slug: u.role_slug || u.role,
    role_name: u.role_name || '',
    role_priority: typeof u.role_priority === 'number' ? u.role_priority : undefined,
    is_super: !!u.is_super || u.role === 'su',
    permissions: Array.isArray(u.permissions) ? u.permissions : undefined,
    rating: u.rating,
    preferred_language: u.preferred_language || ''
  };
}

// 细化权限前端检查：优先读取后端下发的 user.permissions；兼容仅有旧版 role 的缓存对象
const LEGACY_TEACHER_PERMS = new Set([
  'problem.view_hidden', 'problem.create', 'problem.edit', 'problem.delete', 'problem.testdata', 'problem.export',
  'submission.view_all', 'submission.rejudge', 'plagiarism.manage',
  'contest.view_hidden', 'contest.manage',
  'exam.view_hidden', 'exam.manage', 'exam.grade',
  'homework.view_hidden', 'homework.manage', 'homework.grade',
  'article.view_hidden', 'article.manage', 'announcement.manage',
  'discussion.moderate', 'problem_set.manage', 'tag.manage', 'upload.use'
]);
const LEGACY_ADMIN_EXTRA_PERMS = new Set([
  'problem.reindex', 'submission.delete', 'contest.unfreeze',
  'article.manage_all', 'announcement.manage_all', 'discussion.manage_all',
  'problem_set.manage_all', 'category.manage', 'upload.delete',
  'user.view_list', 'user.moderate', 'group.manage', 'visibility.manage', 'system.status'
]);
const ADMIN_NAV_PERMS = [
  'problem.create', 'problem.edit', 'problem.delete', 'problem.testdata', 'problem.reindex',
  'user.view_list', 'user.moderate', 'user.create', 'user.delete', 'group.manage',
  'article.manage', 'article.manage_all', 'upload.use', 'upload.delete',
  'contest.manage', 'contest.unfreeze', 'category.manage', 'tag.manage',
  'announcement.manage', 'announcement.manage_all', 'exam.manage', 'exam.grade',
  'homework.manage', 'homework.grade', 'permission.manage', 'system.status', 'system.settings', 'mod.manage', 'mod.store'
];

function hasPerm(perm, userObj) {
  const u = userObj || getUser();
  if (!u || !perm) return false;
  if (u.is_super || u.role === 'su') return true;
  if (Array.isArray(u.permissions)) return u.permissions.includes(perm);
  if (u.role === 'admin') return LEGACY_TEACHER_PERMS.has(perm) || LEGACY_ADMIN_EXTRA_PERMS.has(perm);
  if (u.role === 'teacher') return LEGACY_TEACHER_PERMS.has(perm);
  return false;
}

function hasAnyPerm(perms, userObj) {
  const u = userObj || getUser();
  if (!u || !Array.isArray(perms) || perms.length === 0) return false;
  if (u.is_super || u.role === 'su') return true;
  return perms.some(p => hasPerm(p, u));
}

function hasAdminPanelAccess(userObj) {
  return hasAnyPerm(ADMIN_NAV_PERMS, userObj);
}

async function refreshUser() {
  try {
    const u = await apiCall('GET', '/users/me');
    if (u) {
      setUser(packUserCache(u));
      const navEl = document.getElementById('nav');
      if (navEl && typeof renderNav === 'function') {
        const pathName = window.location.pathname;
        const page = pathName.split('/').pop().replace('.html', '');
        navEl.innerHTML = renderNav(page);
        if (typeof hydrateModNav === 'function') hydrateModNav();
      }
    }
    return u;
  } catch { return null; }
}

async function refreshRating() {
  try {
    const u = await apiCall('GET', '/users/me');
    if (u) {
      setUser(packUserCache(u));
      const el = document.getElementById('nav-rating');
      if (el) el.textContent = `R:${u.rating || 1500}`;
    }
  } catch {}
}

setInterval(() => { if (getToken()) refreshRating(); }, 30000);

async function apiCall(method, path, body = null) {
  const headers = { 'Content-Type': 'application/json' };
  const token = getToken();
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const opts = { method, headers, credentials: 'include' };
  if (body && method !== 'GET') opts.body = JSON.stringify(body);
  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, opts);
  } catch {
    throw { status: 0, message: 'Network error' };
  }
  let data;
  try { data = await res.json(); } catch { data = {}; }
  // 登录/刷新/注册/验证码等接口的 401/403 属于业务错误（如密码错误、验证码无效），
  // 不触发自动续期或 403A 跳转，否则真实错误信息会被覆盖
  const isAuthSemantic = path.startsWith('/auth/login')
    || path.startsWith('/auth/refresh')
    || path.startsWith('/auth/register')
    || path.startsWith('/auth/send-code')
    || path.startsWith('/auth/forgot-password')
    || path.startsWith('/auth/reset-password')
    || path.startsWith('/auth/change-password');
  if (res.status === 401 && data.reason === 'ERR_UNAUTHORIZED' && !isAuthSemantic) {
    try {
      const newToken = await refreshAccessToken();
      headers['Authorization'] = `Bearer ${newToken}`;
      const retryRes = await fetch(`${API_BASE}${path}`, { method, headers, credentials: 'include', body: opts.body });
      const retryData = await retryRes.json().catch(() => ({}));
      if (!retryRes.ok) throw { status: retryRes.status, ...retryData };
      if (path !== '/users/me') refreshUser().catch(() => {});
      return retryData;
    } catch (e) {
      if (e && e.status === 403 && e.message === '账号已被封禁') {
        clearToken();
        if (window.location.pathname !== '/pages/login.html') window.location.href = '/pages/login.html';
        throw e;
      }
      throw e;
    }
  }
  if (res.status === 403 && !isAuthSemantic) {
    const errPayload = { status: 403, ...data };
    const isBanned = data.reason === 'ERR_BANNED' || (data.message && data.message.includes('封禁'));
    const curPath = (typeof window !== 'undefined' && window.location && window.location.pathname) || '';
    const curSearch = (typeof window !== 'undefined' && window.location && window.location.search) || '';
    const onSpecialPage = curPath === '/pages/login.html' || curPath === '/pages/403A.html';
    if (isBanned) {
      clearToken();
      if (curPath !== '/pages/login.html') window.location.href = '/pages/login.html';
      throw { status: 403, message: data.message || '账号已被封禁' };
    }
    const loggedIn = Boolean(getToken() || getUser());
    if (!loggedIn) {
      if (!onSpecialPage) {
        const next = encodeURIComponent(curPath + curSearch);
        window.location.href = `/pages/login.html${next ? '?next=' + next : ''}`;
      }
      throw errPayload;
    }
    // 已登录：先尝试 refreshAccessToken()
    let newToken;
    try {
      newToken = await refreshAccessToken();
    } catch {
      clearToken();
      if (!onSpecialPage) {
        const next = encodeURIComponent(curPath + curSearch);
        window.location.href = `/pages/login.html${next ? '?next=' + next : ''}`;
      }
      throw errPayload;
    }
    // refresh 成功：重试原请求
    headers['Authorization'] = `Bearer ${newToken}`;
    const retryRes = await fetch(`${API_BASE}${path}`, { method, headers, credentials: 'include', body: opts.body });
    const retryData = await retryRes.json().catch(() => ({}));
    if (retryRes.ok) {
      if (path !== '/users/me') refreshUser().catch(() => {});
      return retryData;
    }
    if (retryRes.status === 403) {
      if (!onSpecialPage) {
        const from = encodeURIComponent(curPath + curSearch);
        const reason = encodeURIComponent(retryData.message || data.message || '');
        window.location.href = `/pages/403A.html?from=${from}${reason ? '&reason=' + reason : ''}`;
      }
      throw { status: 403, ...retryData };
    }
    throw { status: retryRes.status, ...retryData };
  }
  if (!res.ok) throw { status: res.status, ...data };
  return data;
}

function escapeHtml(s) {
  // 必须转义引号：本函数的输出会被拼进属性上下文（如 placeholder="...${escapeHtml(x)}..."），
  // 仅转义 <>& 时，昵称里一个 " 即可闭合属性注入事件处理器（存储型 XSS → 账号接管，
  // token 在 localStorage）。与 markdown.js 内实现保持一致。
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function statusColor(status) {
  const colors = {
    accepted: 'text-green-600 dark:text-green-400 bg-green-50 dark:bg-green-900/30',
    wrong_answer: 'text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/30',
    time_limit_exceeded: 'text-orange-600 dark:text-orange-400 bg-orange-50 dark:bg-orange-900/30',
    memory_limit_exceeded: 'text-purple-600 dark:text-purple-400 bg-purple-50 dark:bg-purple-900/30',
    runtime_error: 'text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/30',
    compile_error: 'text-yellow-600 dark:text-yellow-400 bg-yellow-50 dark:bg-yellow-900/30',
    system_error: 'text-gray-600 dark:text-gray-400 bg-gray-50 dark:bg-gray-700',
    pending: 'text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/30',
    running: 'text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/30',
    judging: 'text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/30',
    compiling: 'text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/30',
    pending_review: 'text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/30',
    pending_rejudge: 'text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/30',
    skipped: 'text-gray-500 dark:text-gray-400 bg-gray-100 dark:bg-gray-800',
  };
  return colors[status] || 'text-gray-600 dark:text-gray-400 bg-gray-50 dark:bg-gray-700';
}

function statusText(status) {
  const texts = {
    accepted: '通过',
    wrong_answer: '答案错误',
    time_limit_exceeded: '时间超限',
    memory_limit_exceeded: '内存超限',
    runtime_error: '运行错误',
    compile_error: '编译错误',
    system_error: '系统错误',
    pending: '等待中',
    running: '运行中',
    judging: '评测中',
    compiling: '编译中',
    pending_rejudge: '等待重测',
    pending_review: '审查中',
    skipped: '已跳过',
  };
  return texts[status] || status;
}

function roleBadge(role, roleName) {
  const badges = {
    user: '<span class="px-2 py-1 text-xs rounded-full bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300">用户</span>',
    teacher: '<span class="px-2 py-1 text-xs rounded-full bg-blue-100 dark:bg-blue-900/30 text-blue-700 dark:text-blue-300">教师</span>',
    admin: '<span class="px-2 py-1 text-xs rounded-full bg-purple-100 dark:bg-purple-900/30 text-purple-700 dark:text-purple-300">管理员</span>',
    su: '<span class="px-2 py-1 text-xs rounded-full bg-red-100 dark:bg-red-900/30 text-red-700 dark:text-red-300">超级管理员</span>',
  };
  if (roleName && !['普通用户', '用户', '教师', '管理员', '超级管理员'].includes(roleName)) {
    return `<span class="px-2 py-1 text-xs rounded-full bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300">${escapeHtml(roleName)}</span>`;
  }
  return badges[role] || '';
}

const NAV_DROPDOWN_IDS = [
  'nav-dd-practice',
  'nav-dd-assessment',
  'nav-dd-community',
  'nav-dd-manage',
  'nav-dd-mods',
  'nav-dd-user',
];

function renderNav(activePage) {
  try {
    const user = getUser();
    const canManageLanguages = !!(user && hasPerm('language.manage', user));
    const canManageGroups = !!(user && hasPerm('group.manage', user));
    const canUseUpload = !!(user && hasPerm('upload.use', user));
    const canAccessAdmin = !!(user && hasAdminPanelAccess(user));
    // 第 5 期：系统运维页（告警/Webhook/配额）入口，与后端权限口径一致
    const canViewSystemOps = !!(user && (hasPerm('system.status', user) || hasPerm('user.manage_limits', user)));
    // 内容审核入口：任一类内容管理权限即可见（与后端 /reports 审核校验口径一致）
    const canModerateContent = !!(user && (hasPerm('article.manage_all', user)
      || hasPerm('discussion.manage_all', user) || hasPerm('discussion.moderate', user)));
    // aria-current: 只有当前页对应的导航项标记为 page，其余不输出属性（等价于非当前）
    const cur = (p) => (activePage === p ? ' aria-current="page"' : '');

    const isDark = document.documentElement.classList.contains('dark');
    const sunIcon = `<svg class="w-5 h-5 dark-toggle-icon ${isDark ? 'hidden' : ''}" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"/></svg>`;
    const moonIcon = `<svg class="w-5 h-5 dark-toggle-icon ${isDark ? '' : 'hidden'}" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z"/></svg>`;
    const chevronSvg = (id, extraCls = '') =>
      `<svg id="${id}" class="w-3.5 h-3.5 transition-transform duration-150 ${extraCls}" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 9l-7 7-7-7"/></svg>`;

    const categories = [
      {
        id: 'practice',
        label: '训练',
        items: [
          { key: 'problems', href: '/pages/problems.html', label: '题库' },
          { key: 'problem-sets', href: '/pages/problem-sets.html', label: '题单' },
          { key: 'knowledge-graph', href: '/pages/knowledge-graph.html', label: '知识点图谱' },
          { key: 'learning-paths', href: '/pages/learning-paths.html', label: '学习路径' },
          { key: 'submissions', href: '/pages/submissions.html', label: '提交记录' },
          { key: 'ide', href: '/pages/ide.html', label: '在线编程' },
          { key: 'search', href: '/pages/search.html', label: '搜索' },
        ],
      },
      {
        id: 'assessment',
        label: '竞赛测评',
        items: [
          { key: 'contests', href: '/pages/contests.html', label: '比赛' },
          { key: 'exams', href: '/pages/exams.html', label: '试卷' },
          { key: 'homeworks', href: '/pages/homeworks.html', label: '作业' },
        ],
      },
      {
        id: 'community',
        label: '社区数据',
        items: [
          { key: 'feed', href: '/pages/feed.html', label: '关注动态' },
          { key: 'articles', href: '/pages/articles.html', label: '文章' },
          { key: 'announcements', href: '/pages/announcements.html', label: '公告' },
          { key: 'rating', href: '/pages/rating.html', label: '排行' },
          { key: 'wordcloud', href: '/pages/wordcloud.html', label: '云图' },
        ],
      },
    ];

    const manageItems = [];
    if (canAccessAdmin) manageItems.push({ key: 'admin', href: '/pages/admin.html', label: '管理面板' });
    if (canModerateContent) manageItems.push({ key: 'moderation', href: '/pages/moderation.html', label: '内容审核' });
    if (canManageLanguages) manageItems.push({ key: 'languages', href: '/pages/languages.html', label: '语言管理' });
    if (canManageGroups) manageItems.push({ key: 'classes', href: '/pages/classes.html', label: '班级管理' });
    if (canViewSystemOps) manageItems.push({ key: 'system-ops', href: '/pages/system.html', label: '系统运维' });
    if (manageItems.length > 0) {
      categories.push({ id: 'manage', label: '站务管理', items: manageItems });
    }

    const userLearningItems = [
      { key: 'profile', href: '/pages/profile.html', label: '个人资料' },
      { key: 'dashboard', href: '/pages/dashboard.html', label: '数据看板' },
      { key: 'notebook', href: '/pages/notebook.html', label: '错题本' },
      { key: 'favorites', href: '/pages/favorites.html', label: '收藏' },
      { key: 'achievements', href: '/pages/achievements.html', label: '成就' },
    ];
    const userActive = ['profile', 'dashboard', 'notebook', 'favorites', 'achievements', 'settings'].includes(activePage);

    const desktopDropdownsHtml = categories.map(cat => {
      const ddId = `nav-dd-${cat.id}`;
      const catActive = cat.items.some(it => it.key === activePage);
      const triggerCls = catActive
        ? 'bg-indigo-50 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300'
        : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700';
      const linksHtml = cat.items.map(it => {
        const itemCls = activePage === it.key
          ? 'bg-indigo-50 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300 font-medium'
          : 'text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700';
        return `<a href="${it.href}" class="block px-3.5 py-2 text-sm transition-colors ${itemCls}"${cur(it.key)}>${it.label}</a>`;
      }).join('');
      return `
      <div class="relative" data-nav-dropdown-wrap="${ddId}">
        <button type="button" id="${ddId}Btn" onclick="toggleNavDropdown('${ddId}', event)" aria-expanded="false" aria-controls="${ddId}" class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-sm font-medium whitespace-nowrap transition-colors ${triggerCls}">
          <span>${cat.label}</span>
          ${chevronSvg(`${ddId}Icon`)}
        </button>
        <div id="${ddId}" data-nav-dropdown="${ddId}" class="hidden absolute left-0 mt-1.5 w-40 rounded-xl bg-white dark:bg-gray-800 shadow-lg border border-gray-100 dark:border-gray-700 py-1.5 z-50">
          ${linksHtml}
        </div>
      </div>`;
    }).join('');

    const mobileGroups = categories.slice();
    if (user) {
      mobileGroups.push({
        id: 'account',
        label: '个人中心',
        items: [
          ...userLearningItems,
          { key: 'notifications', href: '/pages/notifications.html', label: '通知中心' },
          { key: 'messages', href: '/pages/messages.html', label: '私信' },
          { key: 'settings', href: '/pages/settings.html', label: '设置' },
          ...(canUseUpload ? [{ key: 'upload', href: '/pages/settings.html#upload', label: '图床（设置）' }] : []),
        ],
      });
    }

    const mobileAccordionsHtml = mobileGroups.map((grp, idx) => {
      const grpId = `mobile-nav-${grp.id}`;
      const grpActive = grp.items.some(it => it.key === activePage);
      const open = grpActive || (!mobileGroups.some(g => g.items.some(it => it.key === activePage)) && idx === 0);
      const headCls = grpActive
        ? 'bg-indigo-50/70 dark:bg-indigo-900/20 text-indigo-700 dark:text-indigo-300'
        : 'bg-gray-50/70 dark:bg-gray-700/40 text-gray-700 dark:text-gray-200';
      const linksHtml = grp.items.map(it => {
        const itemCls = activePage === it.key
          ? 'bg-indigo-50 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300'
          : 'text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700';
        return `<a href="${it.href}" class="block px-3 py-1.5 rounded-lg text-sm font-medium ${itemCls}"${cur(it.key)}>${it.label}</a>`;
      }).join('');
      return `
      <div class="border border-gray-100 dark:border-gray-700 rounded-xl overflow-hidden">
        <button type="button" id="${grpId}Btn" onclick="toggleMobileNavGroup('${grpId}')" aria-expanded="${open ? 'true' : 'false'}" aria-controls="${grpId}" class="w-full flex items-center justify-between px-3 py-2 text-sm font-semibold transition-colors ${headCls}">
          <span>${grp.label}</span>
          ${chevronSvg(`${grpId}Icon`, open ? 'rotate-180' : '')}
        </button>
        <div id="${grpId}" class="${open ? '' : 'hidden '}px-2 py-1.5 space-y-0.5 bg-white dark:bg-gray-800">
          ${linksHtml}
        </div>
      </div>`;
    }).join('');

    return `
    <nav role="navigation" aria-label="主导航" class="bg-white dark:bg-gray-800 shadow-sm border-b border-gray-200 dark:border-gray-700 sticky top-0 z-50">
      <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8">
        <div class="flex justify-between h-14">
          <div class="flex items-center space-x-3 flex-shrink-0">
            <a href="/pages/index.html" class="flex items-center space-x-2">
              <svg class="w-7 h-7 text-indigo-600 dark:text-indigo-400" fill="currentColor" viewBox="0 0 24 24"><path d="M9.4 16.6L4.8 12l4.6-4.6L8 6l-6 6 6 6 1.4-1.4zm5.2 0l4.6-4.6-4.6-4.6L16 6l6 6-6 6-1.4-1.4z"/></svg>
              <span class="text-xl font-bold text-gray-900 dark:text-white">NoldOJ</span>
            </a>
            <button id="mobileMenuBtn" onclick="toggleMobileMenu()" aria-label="切换导航菜单" aria-expanded="false" aria-controls="mobileMenu" class="md:hidden p-2 rounded-lg text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700">
              <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h16M4 18h16"/></svg>
            </button>
            <div class="hidden md:flex items-center space-x-1 flex-shrink-0">
              ${desktopDropdownsHtml}
              <div id="navModDropdownWrap" class="relative hidden" data-nav-dropdown-wrap="nav-dd-mods">
                <button type="button" id="nav-dd-modsBtn" onclick="toggleNavDropdown('nav-dd-mods', event)" aria-expanded="false" aria-controls="nav-dd-mods" class="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-sm font-medium whitespace-nowrap transition-colors text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700">
                  <span>扩展模组</span>
                  ${chevronSvg('nav-dd-modsIcon')}
                </button>
                <div id="nav-dd-mods" data-nav-dropdown="nav-dd-mods" class="hidden absolute left-0 mt-1.5 w-44 rounded-xl bg-white dark:bg-gray-800 shadow-lg border border-gray-100 dark:border-gray-700 py-1.5 z-50">
                  <div id="modNavDesktop"></div>
                </div>
              </div>
            </div>
          </div>
          <div class="flex items-center space-x-2 flex-shrink-0">
            <button onclick="toggleDarkMode()" aria-label="切换深色模式" class="p-2 rounded-lg text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors" title="切换主题">
              ${sunIcon}${moonIcon}
            </button>
            <a href="/pages/announcements.html" onclick="clearAnnouncementUnread()" aria-label="公告" class="relative p-2 rounded-lg text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors" title="公告">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9"/></svg>
              <span id="annBadge" class="hidden absolute -top-1 -right-1 bg-red-500 text-white text-xs rounded-full px-1.5 min-w-[18px] text-center">0</span>
            </a>
            ${user ? `<a href="/pages/notifications.html" aria-label="通知" class="relative p-2 rounded-lg text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors" title="通知中心">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9"/></svg>
              <span id="notifBadge" class="hidden absolute -top-1 -right-1 bg-indigo-500 text-white text-xs rounded-full px-1.5 min-w-[18px] text-center">0</span>
            </a>
            <a href="/pages/messages.html" aria-label="私信" class="relative p-2 rounded-lg text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors" title="私信">
              <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z"/></svg>
              <span id="msgBadge" class="hidden absolute -top-1 -right-1 bg-emerald-500 text-white text-xs rounded-full px-1.5 min-w-[18px] text-center">0</span>
            </a>` : ''}
            ${user ? `
              <div class="relative flex-shrink-0" data-nav-dropdown-wrap="nav-dd-user">
                <button type="button" id="nav-dd-userBtn" onclick="toggleNavDropdown('nav-dd-user', event)" aria-expanded="false" aria-controls="nav-dd-user" class="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-sm font-medium transition-colors ${userActive ? 'bg-indigo-50 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300' : 'text-gray-700 dark:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700'}">
                  <span class="max-w-[96px] truncate">${escapeHtml(user.nickname || user.username || '')}</span>
                  <span id="nav-rating" class="px-1.5 py-0.5 text-xs rounded-full bg-yellow-100 dark:bg-yellow-900/30 text-yellow-700 dark:text-yellow-300">R:${user.rating || 1500}</span>
                  ${roleBadge(user.role, user.role_name)}
                  ${chevronSvg('nav-dd-userIcon', 'text-gray-400')}
                </button>
                <div id="nav-dd-user" data-nav-dropdown="nav-dd-user" class="hidden absolute right-0 mt-1.5 w-48 rounded-xl bg-white dark:bg-gray-800 shadow-lg border border-gray-100 dark:border-gray-700 py-1.5 z-50">
                  <div class="px-3.5 py-1 text-xs font-medium text-gray-400 dark:text-gray-500">学习中心</div>
                  ${userLearningItems.map(it => `<a href="${it.href}" class="block px-3.5 py-2 text-sm transition-colors ${activePage === it.key ? 'bg-indigo-50 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300 font-medium' : 'text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700'}"${cur(it.key)}>${it.label}</a>`).join('')}
                  <div class="my-1 border-t border-gray-100 dark:border-gray-700"></div>
                  <div class="px-3.5 py-1 text-xs font-medium text-gray-400 dark:text-gray-500">账号设置</div>
                  <a href="/pages/settings.html" class="block px-3.5 py-2 text-sm transition-colors ${activePage === 'settings' ? 'bg-indigo-50 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300 font-medium' : 'text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700'}"${cur('settings')}>设置</a>
                  ${canUseUpload ? `<a href="/pages/settings.html#upload" class="block px-3.5 py-2 text-sm transition-colors text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700">图床（设置）</a>` : ''}
                  <button type="button" onclick="logout()" class="w-full text-left block px-3.5 py-2 text-sm text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors">退出</button>
                </div>
              </div>
            ` : `
              <a href="/pages/login.html" class="text-sm text-indigo-600 dark:text-indigo-400 hover:text-indigo-800 dark:hover:text-indigo-300 font-medium">登录</a>
              <a href="/pages/register.html" class="px-4 py-2 bg-indigo-600 text-white text-sm rounded-lg hover:bg-indigo-700 font-medium">注册</a>
            `}
          </div>
        </div>
      </div>
    </nav>
    <div id="mobileMenu" role="navigation" aria-label="移动导航" class="hidden md:hidden bg-white dark:bg-gray-800 border-b border-gray-200 dark:border-gray-700">
      <div class="max-w-7xl mx-auto px-4 py-3 space-y-2">
        ${mobileAccordionsHtml}
        <div id="mobileModGroupWrap" class="hidden border border-gray-100 dark:border-gray-700 rounded-xl overflow-hidden">
          <button type="button" id="mobile-nav-modsBtn" onclick="toggleMobileNavGroup('mobile-nav-mods')" aria-expanded="false" aria-controls="mobile-nav-mods" class="w-full flex items-center justify-between px-3 py-2 text-sm font-semibold bg-gray-50/70 dark:bg-gray-700/40 text-gray-700 dark:text-gray-200">
            <span>扩展模组</span>
            ${chevronSvg('mobile-nav-modsIcon')}
          </button>
          <div id="mobile-nav-mods" class="hidden px-2 py-1.5 space-y-0.5 bg-white dark:bg-gray-800">
            <div id="modNavMobile"></div>
          </div>
        </div>
      </div>
    </div>
    <div id="passwordModal" role="dialog" aria-modal="true" aria-labelledby="passwordModalTitle" class="hidden fixed inset-0 bg-black bg-opacity-50 z-50 flex items-center justify-center">
      <div class="bg-white dark:bg-gray-800 rounded-xl shadow-xl p-6 w-full max-w-md">
        <h3 id="passwordModalTitle" class="text-lg font-semibold mb-4 text-gray-900 dark:text-white">修改密码</h3>
        <input id="oldPwd" type="password" placeholder="当前密码" aria-label="当前密码" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white rounded-lg mb-3 focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500">
        <input id="newPwd" type="password" placeholder="新密码" aria-label="新密码" class="w-full px-3 py-2 border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-700 text-gray-900 dark:text-white rounded-lg mb-4 focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500">
        <div class="flex justify-end space-x-3">
          <button onclick="closePasswordModal()" class="px-4 py-2 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg">取消</button>
          <button onclick="changePassword()" class="px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700">保存</button>
        </div>
      </div>
    </div>`;
  } catch(e) {
    console.error('renderNav error:', e);
    return `<nav role="navigation" aria-label="主导航" class="bg-white dark:bg-gray-800 shadow-sm border-b border-gray-200 dark:border-gray-700 sticky top-0 z-50"><div class="max-w-7xl mx-auto px-4 h-14 flex items-center"><a href="/pages/index.html" class="text-xl font-bold text-gray-900 dark:text-white">NoldOJ</a></div></nav>`;
  }
}

function showPasswordModal() { document.getElementById('passwordModal').classList.remove('hidden'); }
function closePasswordModal() { document.getElementById('passwordModal').classList.add('hidden'); }

function closeAllNavDropdowns(exceptId) {
  if (typeof document === 'undefined') return;
  const ids = new Set(NAV_DROPDOWN_IDS);
  if (typeof document.querySelectorAll === 'function') {
    for (const el of document.querySelectorAll('[data-nav-dropdown]')) {
      if (el && el.id) ids.add(el.id);
    }
  }
  for (const id of ids) {
    if (exceptId && id === exceptId) continue;
    const panel = document.getElementById(id);
    if (panel) panel.classList.add('hidden');
    const btn = document.getElementById(`${id}Btn`);
    if (btn) btn.setAttribute('aria-expanded', 'false');
    const icon = document.getElementById(`${id}Icon`);
    if (icon) icon.classList.remove('rotate-180');
  }
}

function toggleNavDropdown(id, ev) {
  if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
  if (typeof document === 'undefined') return;
  const panel = document.getElementById(id);
  if (!panel) return;
  const willOpen = panel.classList.contains('hidden');
  closeAllNavDropdowns(id);
  if (willOpen) {
    panel.classList.remove('hidden');
  } else {
    panel.classList.add('hidden');
  }
  const btn = document.getElementById(`${id}Btn`);
  if (btn) btn.setAttribute('aria-expanded', String(willOpen));
  const icon = document.getElementById(`${id}Icon`);
  if (icon) icon.classList.toggle('rotate-180', willOpen);
}

function toggleMobileNavGroup(id) {
  if (typeof document === 'undefined') return;
  const panel = document.getElementById(id);
  if (!panel) return;
  const isNowHidden = panel.classList.toggle('hidden');
  const expanded = !isNowHidden;
  const btn = document.getElementById(`${id}Btn`);
  if (btn) btn.setAttribute('aria-expanded', String(expanded));
  const icon = document.getElementById(`${id}Icon`);
  if (icon) icon.classList.toggle('rotate-180', expanded);
}

function toggleMobileMenu() {
  const menu = document.getElementById('mobileMenu');
  if (menu) menu.classList.toggle('hidden');
  // 仅同步 aria 状态（不影响渲染/行为）：折叠按钮需要 aria-expanded 让读屏软件知道菜单是否展开
  const btn = document.getElementById('mobileMenuBtn');
  if (btn && menu) btn.setAttribute('aria-expanded', String(!menu.classList.contains('hidden')));
}

// 异步拉取已启用 Mod 注册的导航栏项并挂载到 #modNavDesktop / #modNavMobile
async function hydrateModNav() {
  if (typeof fetch !== 'function' || typeof document === 'undefined') return;
  const desktop = document.getElementById('modNavDesktop');
  const mobile = document.getElementById('modNavMobile');
  const desktopWrap = document.getElementById('navModDropdownWrap');
  const mobileWrap = document.getElementById('mobileModGroupWrap');
  if (!desktop && !mobile) return;
  try {
    const token = getToken();
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const res = await fetch(`${API_BASE}/mods/public/ui`, { headers });
    if (!res.ok) return;
    const data = await res.json();
    const items = Array.isArray(data && data.navItems)
      ? data.navItems.filter(item => String(item && item.href || '').startsWith('/mods/'))
      : [];
    const curPath = (typeof window !== 'undefined' && window.location && window.location.pathname) || '';
    let hasActiveMod = false;
    if (desktop) {
      desktop.innerHTML = items.map(item => {
        const href = String(item.href || '');
        const active = curPath === href;
        if (active) hasActiveMod = true;
        return `<a href="${escapeHtml(href)}" class="block px-3.5 py-2 text-sm transition-colors ${active ? 'bg-indigo-50 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300 font-medium' : 'text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700'}"${active ? ' aria-current="page"' : ''}>${escapeHtml(item.label || item.modId)}</a>`;
      }).join('');
    }
    if (mobile) {
      mobile.innerHTML = items.map(item => {
        const href = String(item.href || '');
        const active = curPath === href;
        if (active) hasActiveMod = true;
        return `<a href="${escapeHtml(href)}" class="block px-3 py-1.5 rounded-lg text-sm font-medium ${active ? 'bg-indigo-50 dark:bg-indigo-900/30 text-indigo-700 dark:text-indigo-300' : 'text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700'}"${active ? ' aria-current="page"' : ''}>${escapeHtml(item.label || item.modId)}</a>`;
      }).join('');
    }
    if (desktopWrap) desktopWrap.classList.toggle('hidden', items.length === 0);
    if (mobileWrap) mobileWrap.classList.toggle('hidden', items.length === 0);
    if (hasActiveMod) {
      const modBtn = document.getElementById('nav-dd-modsBtn');
      if (modBtn) {
        modBtn.classList.add('bg-indigo-50', 'dark:bg-indigo-900/30', 'text-indigo-700', 'dark:text-indigo-300');
      }
    }
  } catch { /* 静默降级，不影响核心导航 */ }
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('DOMContentLoaded', () => {
    setTimeout(() => { hydrateModNav(); }, 0);
  });
  document.addEventListener('click', (ev) => {
    const target = ev && ev.target;
    if (target && typeof target.closest === 'function' && target.closest('[data-nav-dropdown-wrap]')) {
      return;
    }
    closeAllNavDropdowns();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev && ev.key === 'Escape') closeAllNavDropdowns();
  });
}

async function changePassword() {
  const old_password = document.getElementById('oldPwd').value;
  const new_password = document.getElementById('newPwd').value;
  try {
    await apiCall('POST', '/auth/change-password', { old_password, new_password });
    showToast('密码修改成功', 'success');
    closePasswordModal();
  } catch (e) {
    showToast(e.message || '密码修改失败', 'error');
  }
}

async function logout() {
  const token = getToken();
  if (token) {
    try {
      await fetch(`${API_BASE}/auth/logout`, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
        credentials: 'include'
      });
    } catch {}
  }
  clearToken();
  window.location.href = '/pages/index.html';
}

// ── WebSocket 实时推送 (Socket.io) ──────────────────────────
let NoldOJSocket = null;
let announcementUnread = parseInt(localStorage.getItem('NoldOJ_ann_unread') || '0');

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) return resolve();
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = reject;
    document.head.appendChild(s);
  });
}

function showToast(message, type = 'info') {
  let container = document.getElementById('toastContainer');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toastContainer';
    container.className = 'fixed top-16 right-4 z-50 space-y-2';
    document.body.appendChild(container);
  }
  const colors = {
    info: 'bg-indigo-600',
    success: 'bg-green-600',
    warning: 'bg-yellow-600',
    error: 'bg-red-600'
  };
  const toast = document.createElement('div');
  toast.className = `${colors[type] || colors.info} text-white px-4 py-3 rounded-xl shadow-lg max-w-sm animate-pulse`;
  // 默认按纯文本渲染（alert 时代的调用方全部是纯文本，err.message/上传校验回显可能含用户输入，
  // innerHTML 会打开注入面）；pre-line 恢复消息里的换行显示
  toast.textContent = message;
  toast.style.whiteSpace = 'pre-line';
  container.appendChild(toast);
  setTimeout(() => {
    toast.style.transition = 'opacity 0.5s';
    toast.style.opacity = '0';
    setTimeout(() => toast.remove(), 500);
  }, 4000);
}

// ── 网页内嵌输入弹窗（替代 window.prompt）──────────────────
// 用法：const val = await showInputModal({ title, label, value, multiline, type });
// 返回输入字符串；取消/关闭时返回 null。
let __inputModalStyleReady = false;
function showInputModal(options = {}) {
  const cfg = Object.assign({
    title: '请输入',
    label: '',
    value: '',
    placeholder: '',
    multiline: false,
    type: 'text',
    okText: '确定',
    cancelText: '取消',
    rows: 8
  }, options || {});

  return new Promise((resolve) => {
    if (!__inputModalStyleReady) {
      __inputModalStyleReady = true;
      const style = document.createElement('style');
      style.id = 'inputModalStyle';
      style.textContent = `
        #ojInputModal .oj-modal-card { background:#fff; color:#374151; }
        #ojInputModal .oj-modal-title { color:#111827; }
        #ojInputModal .oj-modal-label { color:#4b5563; }
        #ojInputModal .oj-modal-input { background:#fff; color:#111827; border:1px solid #d1d5db; }
        #ojInputModal .oj-modal-input:focus { outline:none; border-color:#6366f1; box-shadow:0 0 0 3px rgba(99,102,241,.15); }
        #ojInputModal .oj-modal-cancel { background:#fff; color:#374151; border:1px solid #d1d5db; }
        #ojInputModal .oj-modal-ok { background:#4f46e5; color:#fff; }
        .dark #ojInputModal .oj-modal-card { background:#1f2937; color:#d1d5db; }
        .dark #ojInputModal .oj-modal-title { color:#f9fafb; }
        .dark #ojInputModal .oj-modal-label { color:#9ca3af; }
        .dark #ojInputModal .oj-modal-input { background:#111827; color:#f3f4f6; border:1px solid #4b5563; }
        .dark #ojInputModal .oj-modal-cancel { background:#374151; color:#e5e7eb; border:1px solid #4b5563; }
      `;
      document.head.appendChild(style);
    }

    const overlay = document.createElement('div');
    overlay.id = 'ojInputModal';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.style.cssText = 'position:fixed;inset:0;z-index:99990;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(17,24,39,.55);';

    const wrap = document.createElement('div');
    wrap.className = 'oj-modal-card';
    wrap.style.cssText = 'width:100%;max-width:520px;border-radius:14px;padding:20px;box-shadow:0 20px 45px rgba(0,0,0,.25);font-size:14px;';

    const title = document.createElement('h3');
    title.className = 'oj-modal-title';
    title.style.cssText = 'margin:0 0 10px;font-size:16px;font-weight:700;';
    title.textContent = cfg.title;
    wrap.appendChild(title);

    if (cfg.label) {
      const label = document.createElement('div');
      label.className = 'oj-modal-label';
      label.style.cssText = 'margin:0 0 6px;font-size:13px;white-space:pre-line;';
      label.textContent = cfg.label;
      wrap.appendChild(label);
    }

    const field = document.createElement(cfg.multiline ? 'textarea' : 'input');
    field.className = 'oj-modal-input';
    if (cfg.multiline) {
      field.rows = cfg.rows;
      field.style.cssText = 'width:100%;box-sizing:border-box;border-radius:8px;padding:10px 12px;font-size:13px;font-family:ui-monospace,Consolas,monospace;resize:vertical;';
    } else {
      field.type = cfg.type;
      field.style.cssText = 'width:100%;box-sizing:border-box;border-radius:8px;padding:9px 12px;font-size:14px;';
    }
    field.value = cfg.value == null ? '' : String(cfg.value);
    if (cfg.placeholder) field.placeholder = cfg.placeholder;
    wrap.appendChild(field);

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:10px;justify-content:flex-end;margin-top:16px;';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'oj-modal-cancel';
    cancelBtn.style.cssText = 'padding:8px 16px;border-radius:8px;font-size:14px;cursor:pointer;';
    cancelBtn.textContent = cfg.cancelText;

    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'oj-modal-ok';
    okBtn.style.cssText = 'padding:8px 16px;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer;';
    okBtn.textContent = cfg.okText;

    actions.appendChild(cancelBtn);
    actions.appendChild(okBtn);
    wrap.appendChild(actions);
    overlay.appendChild(wrap);
    document.body.appendChild(overlay);

    let settled = false;
    const close = (val) => {
      if (settled) return;
      settled = true;
      overlay.remove();
      document.removeEventListener('keydown', onKeydown, true);
      resolve(val);
    };
    const onKeydown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close(null);
      } else if (e.key === 'Enter' && (!cfg.multiline || e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        close(field.value);
      }
    };

    cancelBtn.addEventListener('click', () => close(null));
    okBtn.addEventListener('click', () => close(field.value));
    overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(null); });
    document.addEventListener('keydown', onKeydown, true);

    field.focus();
    if (field.select) field.select();
  });
}

// ── 第 19 项：内容举报（文章 / 文章评论 / 讨论 / 讨论回复）──
// 用法：await reportContent('article', 12, '文章')；未登录会跳转登录页。
async function reportContent(targetType, targetId, targetLabel) {
  if (!getUser()) { window.location.href = '/pages/login.html'; return; }
  const reason = await showInputModal({
    title: '举报内容',
    label: `举报${targetLabel || '该内容'}（请简要说明违规原因）`,
    multiline: true,
    rows: 3,
    placeholder: '例如：广告推广、人身攻击、泄露题解等',
    okText: '提交举报'
  });
  if (!reason || !reason.trim()) return;
  try {
    await apiCall('POST', '/reports', {
      target_type: targetType,
      target_id: Number(targetId),
      reason: reason.trim()
    });
    showToast('举报已提交，感谢你的反馈', 'success');
  } catch (err) {
    showToast(err.message || '举报失败', 'error');
  }
}

function updateAnnouncementBadge() {
  const badge = document.getElementById('annBadge');
  if (badge) {
    if (announcementUnread > 0) {
      badge.textContent = announcementUnread > 99 ? '99+' : announcementUnread;
      badge.classList.remove('hidden');
    } else {
      badge.classList.add('hidden');
    }
  }
}

// 通知中心未读角标：数值由服务端返回，避免本地计数漂移
function updateNotifBadge(count) {
  const badge = document.getElementById('notifBadge');
  if (!badge) return;
  const n = Number(count) || 0;
  if (n > 0) {
    badge.textContent = n > 99 ? '99+' : String(n);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

async function refreshNotifBadge() {
  if (!getToken()) return;
  try {
    const r = await apiCall('GET', '/notifications/unread-count');
    updateNotifBadge(r && r.unread);
  } catch {
    // 角标不是关键路径，失败静默
  }
}

// 私信未读角标（导航信封图标）
function updateMsgBadge(count) {
  const badge = document.getElementById('msgBadge');
  if (!badge) return;
  const n = Number(count) || 0;
  if (n > 0) {
    badge.textContent = n > 99 ? '99+' : String(n);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }
}

async function refreshMsgBadge() {
  if (!getToken()) return;
  try {
    const r = await apiCall('GET', '/messages/unread-count');
    updateMsgBadge(r && r.unread);
  } catch {
    // 角标不是关键路径，失败静默
  }
}

// 导出 CSV：带 Authorization 拉取 blob 后触发下载（Content-Disposition 中的中文文件名优先）
async function downloadCsv(path, fallbackName) {
  const doFetch = () => {
    const headers = {};
    const token = getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(`${API_BASE}${path}`, { headers, credentials: 'include' });
  };
  let res = await doFetch();
  if (res.status === 401) {
    await refreshAccessToken();
    res = await doFetch();
  }
  if (!res.ok) {
    let data = null;
    try { data = await res.json(); } catch { /* 非 JSON 响应 */ }
    throw (data || { status: res.status, message: `导出失败 (${res.status})` });
  }
  const blob = await res.blob();
  let filename = fallbackName || 'export.csv';
  const cd = res.headers.get('Content-Disposition') || '';
  const m = /filename\*=UTF-8''([^;]+)/i.exec(cd);
  if (m) {
    try { filename = decodeURIComponent(m[1]); } catch { /* 保留回退名 */ }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function initSocket() {
  const token = getToken();
  if (!token) return;
  try {
    await loadScript('/js/socket.io-client.min.js');
    NoldOJSocket = io({
      auth: { token },
      transports: ['websocket', 'polling']
    });

    NoldOJSocket.on('connect', () => {});

    NoldOJSocket.on('connect_error', (err) => {
      console.warn('[Socket] Connection error:', err.message);
    });

    NoldOJSocket.on('disconnect', () => {});

    // 公告推送
    NoldOJSocket.on('announcement', (msg) => {
      if (msg && msg.data) {
        announcementUnread++;
        localStorage.setItem('NoldOJ_ann_unread', announcementUnread);
        updateAnnouncementBadge();
        showToast(`📢 新公告: ${msg.data.title}`, 'info');
      }
    });

    // 个人通知推送
    NoldOJSocket.on('notification', (msg) => {
      if (msg && msg.data) {
        showToast(`🔔 ${msg.data.title}`, 'info');
        refreshNotifBadge();
      }
    });

    // 私信推送（发送者与接收者都会收到，页面按 message.id 去重）
    NoldOJSocket.on('message', (msg) => {
      if (!msg || !msg.data) return;
      const m = msg.data;
      const me = getUser();
      if (me && m.sender_id !== me.id) {
        showToast(`✉️ ${m.sender_nickname || m.sender_username || '新私信'}: ${String(m.content || '').slice(0, 40)}`, 'info');
      }
      refreshMsgBadge();
      if (typeof window.onPrivateMessage === 'function') {
        window.onPrivateMessage(m);
      }
    });

    // 评测状态推送 (全局监听, 页面可覆盖 onJudgeStatus)
    NoldOJSocket.on('judge_status', (msg) => {
      if (typeof window.onJudgeStatus === 'function') {
        window.onJudgeStatus(msg);
      }
    });

    // 比赛排行榜推送
    NoldOJSocket.on('contest_ranking_update', (msg) => {
      if (typeof window.onContestRankingUpdate === 'function') {
        window.onContestRankingUpdate(msg);
      }
    });

    updateAnnouncementBadge();
    refreshNotifBadge();
    refreshMsgBadge();
  } catch (err) {
    console.warn('[Socket] Init failed:', err.message);
  }
}

function joinSubmissionRoom(submissionId) {
  if (NoldOJSocket && NoldOJSocket.connected) {
    NoldOJSocket.emit('join_submission', { submission_id: submissionId });
  }
}

function leaveSubmissionRoom(submissionId) {
  if (NoldOJSocket && NoldOJSocket.connected) {
    NoldOJSocket.emit('leave_submission', { submission_id: submissionId });
  }
}

function joinContestRankingRoom(contestId) {
  if (NoldOJSocket && NoldOJSocket.connected) {
    NoldOJSocket.emit('join_contest_ranking', { contest_id: contestId });
  }
}

function leaveContestRankingRoom(contestId) {
  if (NoldOJSocket && NoldOJSocket.connected) {
    NoldOJSocket.emit('leave_contest_ranking', { contest_id: contestId });
  }
}

function clearAnnouncementUnread() {
  announcementUnread = 0;
  localStorage.setItem('NoldOJ_ann_unread', '0');
  updateAnnouncementBadge();
}

// 加载验证码（login/register 共用）：成功则展示 SVG 并返回 {id, enabled}。
// onLoaded 回调在每次加载（含点击刷新）后触发，页面据此同步 captchaId，防止刷新后携带旧 id 提交失败
async function loadCaptcha(onLoaded) {
  const state = { id: '', enabled: false };
  try {
    const data = await apiCall('GET', '/auth/captcha');
    state.id = data.id;
    state.enabled = true;
    const section = document.getElementById('captchaSection');
    if (section) section.classList.remove('hidden');
    const container = document.getElementById('captchaImg');
    if (container) {
      container.innerHTML = data.svg;
      container.onclick = () => loadCaptcha(onLoaded);
    }
  } catch {
    state.enabled = false;
    const section = document.getElementById('captchaSection');
    if (section) section.classList.add('hidden');
  }
  if (typeof onLoaded === 'function') onLoaded(state);
  return state;
}

// 页面加载后初始化 socket
if (getToken()) {
  initSocket();
}

// ── 公共组件工具函数 (P1) ──────────────────────────────────

function requireAuth(redirectUrl) {
  if (!getToken()) {
    window.location.href = redirectUrl || '/pages/login.html';
    return false;
  }
  return true;
}

function requireRole(roles, redirectUrl) {
  if (!requireAuth(redirectUrl)) return false;
  const user = getUser();
  if (!user || !roles.includes(user.role)) {
    window.location.href = redirectUrl || '/pages/problems.html';
    return false;
  }
  return true;
}

// datetime-local 输入值（本地墙钟、无时区信息）→ ISO8601（UTC）。
// 裸值直接发给后端时，服务端 new Date() 按"服务器时区"解析，而页面展示按"浏览器时区"解析，
// 服务器与客户端时区不一致就整段错位（考试创建早已转换，比赛创建此前漏了）。
function localInputToIso(v) {
  if (!v) return null;
  const ms = Date.parse(v);
  return isNaN(ms) ? null : new Date(ms).toISOString();
}

function showError(elId, message) {
  const el = typeof elId === 'string' ? document.getElementById(elId) : elId;
  if (!el) return;
  el.textContent = message || '操作失败';
  el.classList.remove('hidden');
}

function hideError(elId) {
  const el = typeof elId === 'string' ? document.getElementById(elId) : elId;
  if (el) el.classList.add('hidden');
}

function showEmpty(elId) {
  const el = typeof elId === 'string' ? document.getElementById(elId) : elId;
  if (el) el.classList.remove('hidden');
}

function hideEmpty(elId) {
  const el = typeof elId === 'string' ? document.getElementById(elId) : elId;
  if (el) el.classList.add('hidden');
}

function renderPagination(containerId, totalPages, currentPage, loadFn) {
  const el = typeof containerId === 'string' ? document.getElementById(containerId) : containerId;
  if (!el || totalPages <= 1) { if (el) el.innerHTML = ''; return; }
  let html = '';
  const prev = Math.max(1, currentPage - 1);
  const next = Math.min(totalPages, currentPage + 1);
  html += `<button onclick="${loadFn}(${prev})" class="px-3 py-1 rounded-lg text-sm ${currentPage===1?'opacity-50 pointer-events-none':''} bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700">上一页</button>`;
  const start = Math.max(1, currentPage - 2);
  const end = Math.min(totalPages, currentPage + 2);
  if (start > 1) html += `<button onclick="${loadFn}(1)" class="px-3 py-1 rounded-lg text-sm bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700">1</button>`;
  if (start > 2) html += `<span class="px-2 text-gray-400">...</span>`;
  for (let i = start; i <= end; i++) {
    // aria-current="page"：读屏软件据此播报“当前页，第 N 页”，纯属性不改变渲染与点击行为
  html += `<button onclick="${loadFn}(${i})"${i===currentPage?' aria-current="page"':''} class="px-3 py-1 rounded-lg text-sm ${i===currentPage?'bg-indigo-600 text-white':'bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700'}">${i}</button>`;
  }
  if (end < totalPages - 1) html += `<span class="px-2 text-gray-400">...</span>`;
  if (end < totalPages) html += `<button onclick="${loadFn}(${totalPages})" class="px-3 py-1 rounded-lg text-sm bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700">${totalPages}</button>`;
  html += `<button onclick="${loadFn}(${next})" class="px-3 py-1 rounded-lg text-sm ${currentPage===totalPages?'opacity-50 pointer-events-none':''} bg-white dark:bg-gray-800 border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-400 hover:bg-gray-50 dark:hover:bg-gray-700">下一页</button>`;
  el.innerHTML = html;
}

function renderMathDefaults(rootEl) {
  if (!window.renderMathInElement) return;
  try {
    renderMathInElement(rootEl || document.body, {
      delimiters: [
        { left: '$$', right: '$$', display: true },
        { left: '\\[', right: '\\]', display: true },
        { left: '\\(', right: '\\)', display: false },
        { left: '$', right: '$', display: false }
      ]
    });
  } catch {}
}

// ── 实体可见性（用户组维度）─────────────────────────────
// 契约：GET/PUT /api/v1/{problems|contests|exams|problem-sets}/:id/visibility
//      GET /api/v1/groups  仅 admin/su 可用（批量拿组列表）
// 只有 admin/su 能读写可见性；teacher 看不到控件、不发 PUT，实体保持 public。
function canManageVisibility() {
  const u = getUser();
  return !!u && hasPerm('visibility.manage', u);
}

function visibilityKindText(kind) {
  const texts = { custom: '自定义', personal: '个人组', all_users: '所有用户' };
  return texts[kind] || kind || '自定义';
}

function visibilityGroupLabel(g) {
  const owner = g.kind === 'personal' ? ` · 用户 #${g.owner_id}` : '';
  return `${g.name || '未命名'}（${visibilityKindText(g.kind)}${owner}）`;
}

let visibilityGroupsCache = null;

// 懒加载一次全站组列表；后端可能返回裸数组或 {groups:[...]}，两种都兼容
async function ensureVisibilityGroups(force) {
  if (visibilityGroupsCache && !force) return visibilityGroupsCache;
  try {
    const data = await apiCall('GET', '/groups');
    visibilityGroupsCache = Array.isArray(data) ? data : (data.groups || data.data || []);
  } catch (err) {
    visibilityGroupsCache = [];
    console.error(err);
  }
  return visibilityGroupsCache;
}

// 把组列表灌进 <select multiple>；keepSelection=true 时保留已勾选项
async function loadVisibilityGroupOptions(selId, keepSelection) {
  const sel = typeof selId === 'string' ? document.getElementById(selId) : selId;
  if (!sel) return [];
  const groups = await ensureVisibilityGroups(false);
  if (keepSelection) {
    const kept = new Set(Array.from(sel.selectedOptions).map(o => o.value));
    sel.innerHTML = groups.map(g => `<option value="${g.id}"${kept.has(String(g.id)) ? ' selected' : ''}>${escapeHtml(visibilityGroupLabel(g))}</option>`).join('');
  } else {
    sel.innerHTML = groups.map(g => `<option value="${g.id}">${escapeHtml(visibilityGroupLabel(g))}</option>`).join('');
  }
  syncVisibilityGroupsInput(sel.dataset.visibilityRadio || '', sel.id);
  return groups;
}

// 仅 admin/su 显示可见性控件（HTML 里默认 hidden）；不拉数据，避免与回填并发写同一个 select
function showVisibilityControl(boxId, selId) {
  const box = typeof boxId === 'string' ? document.getElementById(boxId) : boxId;
  if (!box) return false;
  if (!canManageVisibility()) { box.classList.add('hidden'); return false; }
  box.classList.remove('hidden');
  const sel = typeof selId === 'string' ? document.getElementById(selId) : selId;
  syncVisibilityGroupsInput(sel ? sel.dataset.visibilityRadio : '', sel ? sel.id : '');
  return true;
}

// 新建页/新建表单入口：显示控件 + 灌一次组选项 + 复位为“公开”
async function initVisibilityControl(boxId, radioName, selId) {
  if (!showVisibilityControl(boxId, selId)) return false;
  await loadVisibilityGroupOptions(selId, false);
  resetVisibilityControl(radioName, selId);
  return true;
}

// radio 切到“公开”时禁用组多选，避免误提交
function syncVisibilityGroupsInput(radioName, selId) {
  const sel = typeof selId === 'string' ? document.getElementById(selId) : selId;
  if (!sel || !radioName) return;
  const checked = document.querySelector(`input[name="${radioName}"]:checked`);
  const on = !!checked && checked.value === 'groups';
  sel.disabled = !on;
  sel.classList.toggle('hidden', !on);
}

// 回填：GET /:type/:id/visibility → {visibility, groups:[{id,...}]}
async function loadEntityVisibility(type, id, radioName, selId) {
  const sel = typeof selId === 'string' ? document.getElementById(selId) : selId;
  if (sel) await loadVisibilityGroupOptions(sel, true);
  try {
    const data = await apiCall('GET', `/${type}/${id}/visibility`);
    const vis = data && data.visibility === 'groups' ? 'groups' : 'public';
    document.querySelectorAll(`input[name="${radioName}"]`).forEach(r => { r.checked = r.value === vis; });
    if (sel) {
      const ids = ((data && data.groups) || []).map(g => g.id);
      Array.from(sel.options).forEach(o => { o.selected = ids.includes(parseInt(o.value, 10)); });
    }
    syncVisibilityGroupsInput(radioName, sel ? sel.id : selId);
    return data;
  } catch (err) {
    console.error(err);
    return null;
  }
}

function collectVisibilityPayload(radioName, selId) {
  const sel = typeof selId === 'string' ? document.getElementById(selId) : selId;
  const checked = document.querySelector(`input[name="${radioName}"]:checked`);
  const visibility = checked && checked.value === 'groups' ? 'groups' : 'public';
  const groupIds = sel ? Array.from(sel.selectedOptions).map(o => parseInt(o.value, 10)).filter(n => !isNaN(n)) : [];
  return { visibility, group_ids: visibility === 'groups' ? groupIds : [] };
}

// 主表单保存成功后调用；失败时 toast「主数据已保存，可见性设置失败」并返回 false
async function saveEntityVisibility(type, id, radioName, selId) {
  if (!canManageVisibility() || !id) return false;
  const payload = collectVisibilityPayload(radioName, selId);
  if (payload.visibility === 'groups' && payload.group_ids.length === 0) {
    showToast('已选择“仅指定用户组”，但没有勾选任何用户组，可见性未保存', 'error');
    return false;
  }
  try {
    await apiCall('PUT', `/${type}/${id}/visibility`, payload);
    return true;
  } catch (err) {
    showToast(`主数据已保存，可见性设置失败：${err.message || '操作失败'}`, 'error');
    return false;
  }
}

// 新建/重开表单时复位为“公开”
function resetVisibilityControl(radioName, selId) {
  const pub = document.querySelector(`input[name="${radioName}"][value="public"]`);
  if (pub) pub.checked = true;
  const sel = typeof selId === 'string' ? document.getElementById(selId) : selId;
  if (sel) Array.from(sel.options).forEach(o => { o.selected = false; });
  syncVisibilityGroupsInput(radioName, sel ? sel.id : selId);
}


// ── EULA 首次访问同意 ──────────────────────────────────────
// 修改 EULA_VERSION 会让所有已同意用户重新确认一次协议。
const EULA_VERSION = '1';
const EULA_STORAGE_KEY = 'NoldOJ_eula_agreed';

function hasAcceptedEula() {
  try {
    return localStorage.getItem(EULA_STORAGE_KEY) === EULA_VERSION;
  } catch {
    return false;
  }
}

function markEulaAccepted() {
  try {
    localStorage.setItem(EULA_STORAGE_KEY, EULA_VERSION);
  } catch {
    // 隐私模式或存储被禁用时无法持久化，本次会话内仍允许继续使用
  }
}

// 首次访问时展示不可绕过的同意弹窗；未同意前阻止页面交互。
function showEulaGate() {
  if (hasAcceptedEula()) return;
  // 协议页面本身不弹窗，便于用户完整阅读
  if (/\/pages\/eula\.html$/i.test(window.location.pathname)) return;
  if (document.getElementById('eulaGate')) return;

  if (!document.getElementById('eulaGateStyle')) {
    const style = document.createElement('style');
    style.id = 'eulaGateStyle';
    style.textContent = `
      #eulaGate .eula-card { background:#fff; color:#374151; }
      #eulaGate .eula-title { color:#111827; }
      #eulaGate .eula-muted { color:#6b7280; }
      #eulaGate .eula-list { color:#374151; }
      #eulaGate .eula-link { color:#4f46e5; }
      #eulaGate .eula-decline { background:#fff; color:#374151; border:1px solid #d1d5db; }
      #eulaGate .eula-agree { background:#4f46e5; color:#fff; }
      #eulaGate .eula-warn { color:#b45309; background:#fffbeb; border:1px solid #fde68a; }
      .dark #eulaGate .eula-card { background:#1f2937; color:#d1d5db; }
      .dark #eulaGate .eula-title { color:#f9fafb; }
      .dark #eulaGate .eula-muted { color:#9ca3af; }
      .dark #eulaGate .eula-list { color:#d1d5db; }
      .dark #eulaGate .eula-link { color:#a5b4fc; }
      .dark #eulaGate .eula-decline { background:#374151; color:#e5e7eb; border:1px solid #4b5563; }
      .dark #eulaGate .eula-warn { color:#fcd34d; background:#3f2d12; border:1px solid #78350f; }
    `;
    document.head.appendChild(style);
  }

  const overlay = document.createElement('div');
  overlay.id = 'eulaGate';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-labelledby', 'eulaGateTitle');
  overlay.style.cssText = 'position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(17,24,39,.62);';
  overlay.innerHTML = `
    <div class="eula-card" style="width:100%;max-width:560px;max-height:88vh;overflow:auto;border-radius:16px;padding:24px;box-shadow:0 20px 50px rgba(0,0,0,.3);font-size:14px;line-height:1.7;">
      <h2 id="eulaGateTitle" class="eula-title" style="margin:0 0 4px;font-size:20px;font-weight:700;">最终用户许可协议（EULA）</h2>
      <p class="eula-muted" style="margin:0 0 16px;font-size:12px;">首次使用前，请阅读并同意以下条款。</p>
      <ul class="eula-list" style="margin:0 0 16px;padding-left:20px;">
        <li>NoldOJ 是自托管软件，你访问的站点由其部署运营方独立运营并承担相应责任。</li>
        <li>软件按「现状」提供，不保证评测结果绝对准确，也不对间接或后果性损失承担责任。</li>
        <li>你可以部署、修改、导入导出题目与安装模组，但不得攻击沙箱、越权访问数据或用于违法用途。</li>
        <li>模组以主进程权限运行；第三方源模组由源提供方负责，生产环境建议仅使用官方源。</li>
      </ul>
      <p class="eula-muted" style="margin:0 0 8px;">
        完整条款见
        <a class="eula-link" href="/pages/eula.html" target="_blank" rel="noopener">《最终用户许可协议》</a>，
        并同时适用
        <a class="eula-link" href="/pages/terms.html" target="_blank" rel="noopener">《用户协议》</a>与
        <a class="eula-link" href="/pages/privacy.html" target="_blank" rel="noopener">《隐私政策》</a>。
      </p>
      <p id="eulaDeclineHint" class="eula-warn" style="display:none;margin:0 0 12px;padding:8px 12px;border-radius:8px;">
        需要同意本协议后才能继续使用。你可以先阅读完整条款，再返回此处确认。
      </p>
      <div style="display:flex;gap:12px;justify-content:flex-end;flex-wrap:wrap;">
        <button type="button" id="eulaDeclineBtn" class="eula-decline" style="padding:9px 18px;border-radius:8px;font-size:14px;cursor:pointer;">不同意</button>
        <button type="button" id="eulaAgreeBtn" class="eula-agree" style="padding:9px 18px;border-radius:8px;font-size:14px;font-weight:600;cursor:pointer;">同意并继续</button>
      </div>
    </div>
  `;
  document.body.appendChild(overlay);
  document.body.style.overflow = 'hidden';

  const agreeBtn = document.getElementById('eulaAgreeBtn');
  const declineBtn = document.getElementById('eulaDeclineBtn');
  const declineHint = document.getElementById('eulaDeclineHint');
  // 极简 DOM 环境（如测试夹具的桩）不解析 innerHTML，取不到按钮时放弃弹窗
  if (!agreeBtn || !declineBtn || !declineHint) {
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    document.body.style.overflow = '';
    return;
  }

  agreeBtn.addEventListener('click', () => {
    markEulaAccepted();
    overlay.remove();
    document.body.style.overflow = '';
  });
  declineBtn.addEventListener('click', () => {
    declineHint.style.display = 'block';
  });
  agreeBtn.focus();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', showEulaGate);
} else {
  showEulaGate();
}

// 第 5 期第 31 项：PWA Service Worker 注册（失败静默；仅 http/https 同源环境）
if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/service-worker.js').catch(() => {});
  });
}

