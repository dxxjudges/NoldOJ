/* global self, caches, Request, URL, fetch */
// service-worker.js —— 第 5 期第 31 项：PWA 离线缓存（降级定位：首页可离线打开，静态资源缓存优先）
// 说明：
//   - 只缓存同源 GET 的静态资源与页面导航结果；/api/ 与 /uploads/ 永不缓存（避免脏数据与鉴权问题）
//   - 版本号变更后 activate 阶段清理旧缓存；SW 文件本身由服务端 no-cache 提供
const CACHE_NAME = 'noldoj-v1';
const PRECACHE = ['/', '/css/tailwind.css', '/js/api.js', '/favicon.svg', '/manifest.webmanifest'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(PRECACHE.map(url => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/uploads/')) return;

  // 页面导航：网络优先，失败时回退到缓存的首页壳
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(CACHE_NAME).then(cache => cache.put('/', copy)).catch(() => {});
        return res;
      }).catch(() => caches.match('/'))
    );
    return;
  }

  // 静态资源：缓存优先，未命中再请求网络并回填缓存
  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(req, copy)).catch(() => {});
        }
        return res;
      });
    })
  );
});
