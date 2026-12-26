// js/i18n.js —— 第 5 期第 28 项：前端国际化（零依赖）
// 用法：
//   1) 页面 <script src="/js/i18n.js"></script>（放在 api.js 之后）
//   2) 文案元素加 data-i18n="key"（textContent）或 data-i18n-placeholder="key"（placeholder）
//   3) 切换语言调用 i18n.setLanguage('en-US')，选择存 localStorage，刷新后保持
(function () {
  const SUPPORTED = ['zh-CN', 'en-US'];
  const STORE_KEY = 'noldoj_lang';
  const cache = {};
  let current = localStorage.getItem(STORE_KEY) || 'zh-CN';
  if (!SUPPORTED.includes(current)) current = 'zh-CN';
  let dict = {};
  let ready = null;

  function load(lang) {
    if (cache[lang]) return Promise.resolve(cache[lang]);
    return fetch(`/js/locales/${lang}.json`, { cache: 'no-cache' })
      .then(res => (res.ok ? res.json() : {}))
      .then(data => { cache[lang] = data || {}; return cache[lang]; })
      .catch(() => ({}));
  }

  function t(key, fallback) {
    return (dict && dict[key]) || fallback || key;
  }

  function apply() {
    document.querySelectorAll('[data-i18n]').forEach(el => {
      const key = el.getAttribute('data-i18n');
      const val = dict[key];
      if (val) el.textContent = val;
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
      const key = el.getAttribute('data-i18n-placeholder');
      const val = dict[key];
      if (val) el.setAttribute('placeholder', val);
    });
    document.documentElement.lang = current;
    document.dispatchEvent(new CustomEvent('i18n:applied', { detail: { lang: current } }));
  }

  function setLanguage(lang) {
    if (!SUPPORTED.includes(lang)) lang = 'zh-CN';
    current = lang;
    localStorage.setItem(STORE_KEY, lang);
    return load(lang).then(data => {
      dict = data;
      apply();
      return current;
    });
  }

  function init() {
    if (ready) return ready;
    ready = load(current).then(data => {
      dict = data;
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', apply, { once: true });
      } else {
        apply();
      }
      return current;
    });
    return ready;
  }

  window.i18n = {
    t,
    apply,
    init,
    setLanguage,
    getLanguage: () => current,
    supported: SUPPORTED.slice()
  };
  init();
})();
