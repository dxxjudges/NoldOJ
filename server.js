// NoldOJ 纯前端静态服务 + 零依赖反向代理（deploy/frontend 分支）
'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.PORT || '8080', 10);
const BACKEND_URL = (process.env.BACKEND_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const FRONTEND_DIR = path.join(__dirname, 'frontend');
const PAGES_DIR = path.join(FRONTEND_DIR, 'pages');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.ico': 'image/x-icon'
};

function proxyRequest(req, res) {
  const target = new URL(req.url, BACKEND_URL);
  const client = target.protocol === 'https:' ? https : http;
  const headers = { ...req.headers, host: target.host };
  const pReq = client.request({
    hostname: target.hostname,
    port: target.port || (target.protocol === 'https:' ? 443 : 80),
    path: target.pathname + target.search,
    method: req.method,
    headers
  }, (pRes) => {
    res.writeHead(pRes.statusCode || 502, pRes.headers);
    pRes.pipe(res);
  });
  pReq.on('error', (err) => {
    res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ code: 2, reason: 'BAD_GATEWAY', message: 'Backend unreachable: ' + err.message }));
  });
  req.pipe(pReq);
}

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  if (urlPath.startsWith('/api/') || urlPath.startsWith('/socket.io/') || urlPath.startsWith('/uploads/') || urlPath.startsWith('/mods/')) {
    return proxyRequest(req, res);
  }
  let filePath = null;
  if (urlPath === '/' || urlPath === '/index.html') filePath = path.join(PAGES_DIR, 'index.html');
  else if (urlPath === '/favicon.svg') filePath = path.join(FRONTEND_DIR, 'favicon.svg');
  else if (urlPath.startsWith('/pages/')) filePath = path.join(PAGES_DIR, urlPath.slice('/pages/'.length));
  else if (/^\/(css|js|img)\//.test(urlPath)) filePath = path.join(FRONTEND_DIR, urlPath.slice(1));
  else if (urlPath.endsWith('.html')) filePath = path.join(PAGES_DIR, urlPath.replace(/^\/+/, ''));

  if (!filePath || filePath.includes('..')) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }
  const safeBase = path.resolve(FRONTEND_DIR);
  const resolved = path.resolve(filePath);
  if (!resolved.startsWith(safeBase + path.sep) || !fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }
  const ext = path.extname(resolved).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(resolved).pipe(res);
});

server.listen(PORT, () => {
  console.log(`NoldOJ Frontend Server listening on http://localhost:${PORT}`);
  console.log(`Proxying /api, /socket.io, /uploads, /mods -> ${BACKEND_URL}`);
});
