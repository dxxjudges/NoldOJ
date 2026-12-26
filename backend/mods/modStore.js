// mods/modStore.js —— 内置模组商店服务（基于 GitHub / Gitee / GitCode 商店源仓库 registry.json）
// 安全设计：
//   1. 所有商店接口均由路由层严格要求 mod.store 权限（仅授权用户可见与可操作）。
//   2. 商店源地址与下载地址强制校验 HTTPS + 阻断私网/回环/元数据地址（防 SSRF），并逐跳校验重定向。
//   3. 安装 .nmod 包前强制核验 SHA-256 完整性与 modId 命名空间一致，经 modLoader.installArchive 防 Zip-Slip 解压热加载。
'use strict';

const crypto = require('crypto');
const net = require('net');
const db = require('../database/db');
const { validateModId } = require('./resourceLocation');
const { modLoader, getModsDir } = require('./modLoader');
const { sanitizeText } = require('../utils/securityHelpers');

const DEFAULT_OFFICIAL_STORE_NAME = 'NoldOJ 官方模组商店 (GitHub)';
const DEFAULT_OFFICIAL_STORE_URL = 'https://raw.githubusercontent.com/dxxjudges/noldoj-mod-store/main/registry.json';
const CACHE_TTL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15000;
const MAX_REGISTRY_BYTES = 2 * 1024 * 1024;
const MAX_PACKAGE_BYTES = 16 * 1024 * 1024;
const MAX_REDIRECTS = 3;

const catalogCache = new Map(); // sourceUrl -> { fetchedAt, data }

function allowLocalStore() {
  return process.env.NOLDOJ_MOD_STORE_ALLOW_LOCAL === '1';
}

function getDefaultStoreUrl() {
  const envUrl = process.env.NOLDOJ_MOD_STORE_URL;
  if (!envUrl) return DEFAULT_OFFICIAL_STORE_URL;
  try {
    return normalizeStoreSourceUrl(envUrl);
  } catch {
    return envUrl;
  }
}

// 识别商店源平台类型（github / gitee / gitcode / custom）
function detectStoreProvider(rawUrl) {
  try {
    const host = new URL(String(rawUrl || '').trim()).hostname.toLowerCase();
    if (host === 'gitee.com' || host === 'www.gitee.com') return 'gitee';
    if (host === 'gitcode.com' || host === 'www.gitcode.com' || host === 'raw.gitcode.com') return 'gitcode';
    if (host === 'github.com' || host === 'www.github.com' || host === 'raw.githubusercontent.com') return 'github';
    return 'custom';
  } catch {
    return 'custom';
  }
}

// 支持将 GitHub / Gitee / GitCode 仓库主页 / .git / tree / blob / raw URL 自动规范化为可直拉的 registry.json 地址
function normalizeStoreSourceUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) throw new Error('商店源地址不能为空。');
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error('商店源地址不是合法的 URL。');
  }

  const host = u.hostname.toLowerCase();
  const segs = u.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);

  if (host === 'github.com' || host === 'www.github.com') {
    if (segs.length >= 2) {
      const owner = segs[0];
      const repo = segs[1].replace(/\.git$/i, '');
      if (segs.length === 2) {
        return `https://raw.githubusercontent.com/${owner}/${repo}/main/registry.json`;
      }
      if (segs.length >= 4 && segs[2] === 'tree') {
        const branch = segs[3];
        const sub = segs.slice(4).join('/');
        const suffix = sub ? `${sub.replace(/\/+$/, '')}/registry.json` : 'registry.json';
        return `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${suffix}`;
      }
      if (segs.length >= 5 && (segs[2] === 'blob' || segs[2] === 'raw')) {
        const branch = segs[3];
        const filePath = segs.slice(4).join('/');
        return `https://raw.githubusercontent.com/${owner}/${repo}/${branch}/${filePath}`;
      }
    }
  }

  if (host === 'gitee.com' || host === 'www.gitee.com') {
    if (segs.length >= 2) {
      const owner = segs[0];
      const repo = segs[1].replace(/\.git$/i, '');
      if (segs.length === 2) {
        return `https://gitee.com/${owner}/${repo}/raw/main/registry.json`;
      }
      if (segs.length >= 4 && segs[2] === 'tree') {
        const branch = segs[3];
        const sub = segs.slice(4).join('/');
        const suffix = sub ? `${sub.replace(/\/+$/, '')}/registry.json` : 'registry.json';
        return `https://gitee.com/${owner}/${repo}/raw/${branch}/${suffix}`;
      }
      if (segs.length >= 5 && (segs[2] === 'blob' || segs[2] === 'raw')) {
        const branch = segs[3];
        const filePath = segs.slice(4).join('/');
        return `https://gitee.com/${owner}/${repo}/raw/${branch}/${filePath}`;
      }
    }
  }

  if (host === 'gitcode.com' || host === 'www.gitcode.com') {
    if (segs.length >= 2) {
      const owner = segs[0];
      const repo = segs[1].replace(/\.git$/i, '');
      if (segs.length === 2) {
        return `https://gitcode.com/${owner}/${repo}/raw/main/registry.json`;
      }
      if (segs.length >= 4 && segs[2] === 'tree') {
        const branch = segs[3];
        const sub = segs.slice(4).join('/');
        const suffix = sub ? `${sub.replace(/\/+$/, '')}/registry.json` : 'registry.json';
        return `https://gitcode.com/${owner}/${repo}/raw/${branch}/${suffix}`;
      }
      if (segs.length >= 5 && (segs[2] === 'blob' || segs[2] === 'raw')) {
        const branch = segs[3];
        const filePath = segs.slice(4).join('/');
        return `https://gitcode.com/${owner}/${repo}/raw/${branch}/${filePath}`;
      }
    }
  }

  return u.toString();
}

// Gitee 仓库常以 master 为默认分支，GitHub 镜像多为 main；404 时在 main <-> master 间自动回退一次
function getBranchFallbackUrl(urlStr) {
  let u;
  try {
    u = new URL(String(urlStr || '').trim());
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const segs = u.pathname.replace(/^\/+|\/+$/g, '').split('/').filter(Boolean);

  if (host === 'raw.githubusercontent.com' && segs.length >= 4) {
    const branch = segs[2];
    if (branch === 'main' || branch === 'master') {
      const alt = branch === 'main' ? 'master' : 'main';
      return `${u.origin}/${segs[0]}/${segs[1]}/${alt}/${segs.slice(3).join('/')}${u.search}`;
    }
  }

  // gitee.com / gitcode.com / raw.gitcode.com 的 /<owner>/<repo>/raw/<branch>/... 形式
  // （以及测试模式下本地模拟 /<owner>/<repo>/raw/<branch>/...）
  const isGitee = host === 'gitee.com' || host === 'www.gitee.com';
  const isGitCode = host === 'gitcode.com' || host === 'www.gitcode.com' || host === 'raw.gitcode.com';
  const isLocalMock = allowLocalStore() && (host === '127.0.0.1' || host === 'localhost');
  if ((isGitee || isGitCode || isLocalMock) && segs.length >= 5 && segs[2] === 'raw') {
    const branch = segs[3];
    if (branch === 'main' || branch === 'master') {
      const alt = branch === 'main' ? 'master' : 'main';
      return `${u.origin}/${segs[0]}/${segs[1]}/raw/${alt}/${segs.slice(4).join('/')}${u.search}`;
    }
  }

  return null;
}

function isBlockedHostname(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) {
    return true;
  }
  const ipVer = net.isIP(h);
  if (ipVer === 4) {
    const parts = h.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  if (ipVer === 6) {
    if (h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) {
      return true;
    }
    if (h.startsWith('::ffff:')) {
      return isBlockedHostname(h.slice(7));
    }
  }
  return false;
}

function validateStoreUrl(urlStr) {
  let u;
  try {
    u = new URL(String(urlStr || '').trim());
  } catch {
    throw new Error(`非法 URL: ${urlStr}`);
  }
  const localOk = allowLocalStore();
  if (u.protocol !== 'https:') {
    if (!(localOk && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost'))) {
      throw new Error('模组商店仅允许使用 HTTPS 协议地址。');
    }
  }
  if (u.username || u.password) {
    throw new Error('商店 URL 不允许包含内嵌凭据。');
  }
  if (!localOk && isBlockedHostname(u.hostname)) {
    throw new Error('出于安全限制，商店地址禁止指向本地或内网地址。');
  }
  return u;
}

async function fetchBufferSafe(rawUrl, maxBytes) {
  let currentUrl = validateStoreUrl(rawUrl).toString();
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const res = await fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: { 'User-Agent': 'NoldOJ-ModStore/1.0' }
      });

      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        if (hop === MAX_REDIRECTS) throw new Error('商店请求重定向次数过多。');
        const nextUrl = new URL(res.headers.get('location'), currentUrl).toString();
        currentUrl = validateStoreUrl(nextUrl).toString();
        continue;
      }

      if (!res.ok) {
        const httpErr = new Error(`拉取商店资源失败 (HTTP ${res.status})`);
        httpErr.httpStatus = res.status;
        throw httpErr;
      }

      const contentLen = Number(res.headers.get('content-length') || 0);
      if (contentLen > maxBytes) {
        throw new Error(`商店资源超过大小限制 (${maxBytes} 字节)。`);
      }

      const chunks = [];
      let total = 0;
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch { /* ignore */ }
            throw new Error(`商店资源超过大小限制 (${maxBytes} 字节)。`);
          }
          chunks.push(Buffer.from(value));
        }
      } else {
        const ab = await res.arrayBuffer();
        if (ab.byteLength > maxBytes) {
          throw new Error(`商店资源超过大小限制 (${maxBytes} 字节)。`);
        }
        chunks.push(Buffer.from(ab));
      }

      return Buffer.concat(chunks);
    } catch (err) {
      if (err && err.name === 'AbortError') {
        throw new Error('连接模组商店超时，请稍后重试。', { cause: err });
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('商店请求未能完成。');
}

function compareSemver(a, b) {
  const parse = (v) => String(v || '0.0.0').replace(/^v/i, '').split('-')[0].split('.').map(n => parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

function clearStoreCache() {
  catalogCache.clear();
}

function listSources() {
  return db.prepare('SELECT id, name, url, enabled, is_official, created_at, updated_at FROM mod_store_sources ORDER BY is_official DESC, id ASC').all()
    .map(r => ({
      id: r.id,
      name: r.name,
      url: r.url,
      provider: detectStoreProvider(r.url),
      enabled: r.enabled === 1,
      is_official: r.is_official === 1,
      created_at: r.created_at,
      updated_at: r.updated_at
    }));
}

function addSource({ name, url }) {
  const cleanName = sanitizeText(String(name || '').trim(), 64);
  if (!cleanName) throw new Error('商店源名称不能为空。');
  const normalizedUrl = normalizeStoreSourceUrl(url);
  validateStoreUrl(normalizedUrl);

  const dup = db.prepare('SELECT id FROM mod_store_sources WHERE url = ?').get(normalizedUrl);
  if (dup) throw new Error('该商店源地址已存在。');

  const r = db.prepare(
    'INSERT INTO mod_store_sources (name, url, enabled, is_official) VALUES (?, ?, 1, 0)'
  ).run(cleanName, normalizedUrl);
  clearStoreCache();
  return listSources().find(s => s.id === Number(r.lastInsertRowid));
}

function updateSource(id, { name, url, enabled }) {
  const numId = parseInt(id, 10);
  const existing = db.prepare('SELECT * FROM mod_store_sources WHERE id = ?').get(numId);
  if (!existing) {
    const err = new Error('商店源不存在。');
    err.status = 404;
    throw err;
  }
  const nextName = name !== undefined ? sanitizeText(String(name).trim(), 64) : existing.name;
  if (!nextName) throw new Error('商店源名称不能为空。');
  const nextUrl = url !== undefined ? normalizeStoreSourceUrl(url) : existing.url;
  validateStoreUrl(nextUrl);
  const nextEnabled = enabled !== undefined ? (enabled ? 1 : 0) : existing.enabled;

  const conflict = db.prepare('SELECT id FROM mod_store_sources WHERE url = ? AND id != ?').get(nextUrl, numId);
  if (conflict) throw new Error('已有其他商店源使用相同 URL。');

  db.prepare(
    "UPDATE mod_store_sources SET name = ?, url = ?, enabled = ?, updated_at = datetime('now') WHERE id = ?"
  ).run(nextName, nextUrl, nextEnabled, numId);
  clearStoreCache();
  return listSources().find(s => s.id === numId);
}

function deleteSource(id) {
  const numId = parseInt(id, 10);
  const existing = db.prepare('SELECT * FROM mod_store_sources WHERE id = ?').get(numId);
  if (!existing) {
    const err = new Error('商店源不存在。');
    err.status = 404;
    throw err;
  }
  db.prepare('DELETE FROM mod_store_sources WHERE id = ?').run(numId);
  clearStoreCache();
  return { deleted: true, id: numId };
}

function resetOfficialSource() {
  const officialUrl = getDefaultStoreUrl();
  const existing = db.prepare('SELECT id FROM mod_store_sources WHERE is_official = 1').get();
  if (existing) {
    db.prepare(
      "UPDATE mod_store_sources SET name = ?, url = ?, enabled = 1, updated_at = datetime('now') WHERE id = ?"
    ).run(DEFAULT_OFFICIAL_STORE_NAME, officialUrl, existing.id);
  } else {
    db.prepare(
      'INSERT OR REPLACE INTO mod_store_sources (name, url, enabled, is_official) VALUES (?, ?, 1, 1)'
    ).run(DEFAULT_OFFICIAL_STORE_NAME, officialUrl);
  }
  clearStoreCache();
  return listSources();
}

function normalizeRegistryEntry(raw, source) {
  if (!raw || typeof raw !== 'object') return null;
  const check = validateModId(raw.modId);
  if (!check.ok) return null;
  const modId = check.modId;
  if (raw.namespace && String(raw.namespace).trim() !== modId) return null;
  const version = String(raw.version || '').trim();
  if (!/^\d+\.\d+\.\d+/.test(version)) return null;
  const rawDl = String(raw.downloadUrl || '').trim();
  if (!rawDl || rawDl.includes('..')) return null;

  let resolvedDownloadUrl;
  try {
    let candidate = new URL(rawDl, source.url).toString();
    // 兼容 registry.json 中直接填写 GitHub / Gitee 的 /blob/ 文件链接，自动转为直链
    if (/^https:\/\/(www\.)?(github|gitee)\.com\/[^/]+\/[^/]+\/(blob|raw)\//i.test(candidate)) {
      candidate = normalizeStoreSourceUrl(candidate);
    }
    resolvedDownloadUrl = validateStoreUrl(candidate).toString();
  } catch {
    return null;
  }

  const sha256 = String(raw.sha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(sha256)) return null;

  return {
    modId,
    namespace: modId,
    name: String(raw.name || modId).slice(0, 80),
    version,
    description: String(raw.description || '').slice(0, 500),
    authors: Array.isArray(raw.authors) ? raw.authors.map(a => String(a).slice(0, 64)) : [],
    license: String(raw.license || 'MIT').slice(0, 32),
    noldojVersion: String(raw.noldojVersion || '>=2.0.0').slice(0, 32),
    category: String(raw.category || '扩展功能').slice(0, 32),
    tags: Array.isArray(raw.tags) ? raw.tags.map(t => String(t).slice(0, 24)).slice(0, 8) : [],
    downloadUrl: resolvedDownloadUrl,
    sha256,
    sizeBytes: Number(raw.sizeBytes) || 0,
    permissions: Array.isArray(raw.permissions) ? raw.permissions.map(String) : [],
    tables: Array.isArray(raw.tables) ? raw.tables.map(String) : [],
    navItems: Array.isArray(raw.navItems) ? raw.navItems.map(String) : [],
    events: Array.isArray(raw.events) ? raw.events.map(String) : [],
    sourceId: source.id,
    sourceName: source.name,
    sourceUrl: source.url,
    isOfficialSource: source.is_official
  };
}

async function fetchSourceRegistry(source, forceRefresh = false) {
  const normalizedUrl = normalizeStoreSourceUrl(source.url);
  const cached = catalogCache.get(normalizedUrl);
  if (!forceRefresh && cached && (Date.now() - cached.fetchedAt) < CACHE_TTL_MS) {
    return cached.data;
  }
  let effectiveUrl = normalizedUrl;
  let buf;
  try {
    buf = await fetchBufferSafe(normalizedUrl, MAX_REGISTRY_BYTES);
  } catch (err) {
    const fallbackUrl = (err && err.httpStatus === 404) ? getBranchFallbackUrl(normalizedUrl) : null;
    if (!fallbackUrl) throw err;
    buf = await fetchBufferSafe(fallbackUrl, MAX_REGISTRY_BYTES);
    effectiveUrl = fallbackUrl;
  }
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch {
    throw new Error('商店索引 registry.json 不是合法的 JSON 格式（请确认仓库公开且存在 registry.json）。');
  }
  if (!parsed || !Array.isArray(parsed.mods)) {
    throw new Error('商店索引缺少 mods 数组。');
  }
  const effectiveSource = effectiveUrl === source.url ? source : { ...source, url: effectiveUrl };
  const entries = parsed.mods
    .map(item => normalizeRegistryEntry(item, effectiveSource))
    .filter(Boolean);
  const data = {
    storeName: String(parsed.storeName || source.name),
    repo: String(parsed.repo || ''),
    updatedAt: String(parsed.updatedAt || ''),
    resolvedUrl: effectiveUrl,
    entries
  };
  catalogCache.set(normalizedUrl, { fetchedAt: Date.now(), data });
  return data;
}

async function getStoreCatalog({ q = '', category = '', refresh = false } = {}) {
  const sources = listSources().filter(s => s.enabled);
  const installedMap = new Map(modLoader.listSummary().map(m => [m.modId, m]));

  const sourceResults = [];
  const merged = new Map();

  for (const src of sources) {
    try {
      const reg = await fetchSourceRegistry(src, !!refresh);
      sourceResults.push({
        id: src.id,
        name: src.name,
        url: src.url,
        provider: src.provider || detectStoreProvider(src.url),
        is_official: src.is_official,
        ok: true,
        count: reg.entries.length,
        updatedAt: reg.updatedAt,
        repo: reg.repo
      });
      for (const entry of reg.entries) {
        if (!merged.has(entry.modId)) {
          merged.set(entry.modId, entry);
        }
      }
    } catch (err) {
      sourceResults.push({
        id: src.id,
        name: src.name,
        url: src.url,
        provider: src.provider || detectStoreProvider(src.url),
        is_official: src.is_official,
        ok: false,
        error: err && err.message ? err.message : String(err),
        count: 0
      });
    }
  }

  let items = Array.from(merged.values()).map(entry => {
    const local = installedMap.get(entry.modId);
    const installed = !!local;
    const installedVersion = local ? local.version : null;
    const hasUpdate = installed && compareSemver(entry.version, installedVersion) > 0;
    const pageUrl = (local && local.status === 'loaded' && Array.isArray(local.pages) && local.pages[0])
      ? local.pages[0].url
      : null;
    return {
      ...entry,
      installed,
      installedVersion,
      localStatus: local ? local.status : null,
      enabled: local ? !!local.enabled : false,
      hasUpdate,
      pageUrl
    };
  });

  const categories = Array.from(new Set(items.map(i => i.category).filter(Boolean)));
  const kw = String(q || '').trim().toLowerCase();
  if (kw) {
    items = items.filter(i =>
      i.modId.toLowerCase().includes(kw) ||
      i.name.toLowerCase().includes(kw) ||
      i.description.toLowerCase().includes(kw) ||
      i.tags.some(t => t.toLowerCase().includes(kw))
    );
  }
  const cat = String(category || '').trim();
  if (cat && cat !== 'all') {
    items = items.filter(i => i.category === cat);
  }

  return {
    sources: sourceResults,
    categories,
    total: items.length,
    mods: items
  };
}

async function installFromStore({ modId, sourceId = null, forceRefresh = false, modsDir = getModsDir() }) {
  const check = validateModId(modId);
  if (!check.ok) throw new Error(check.error);

  const sources = listSources().filter(s => s.enabled && (sourceId ? s.id === Number(sourceId) : true));
  if (sources.length === 0) {
    throw new Error('没有可用的已启用模组商店源。');
  }

  let targetEntry = null;
  for (const src of sources) {
    try {
      const reg = await fetchSourceRegistry(src, !!forceRefresh);
      const found = reg.entries.find(e => e.modId === check.modId);
      if (found) {
        targetEntry = found;
        break;
      }
    } catch {
      // 尝试下一个可用源
    }
  }

  if (!targetEntry) {
    const err = new Error(`模组商店中未找到 "${check.modId}"。`);
    err.status = 404;
    throw err;
  }

  const archiveBuf = await fetchBufferSafe(targetEntry.downloadUrl, MAX_PACKAGE_BYTES);
  const actualSha256 = crypto.createHash('sha256').update(archiveBuf).digest('hex');
  if (actualSha256 !== targetEntry.sha256) {
    throw new Error(`模组包 SHA-256 完整性校验失败（期望 ${targetEntry.sha256.slice(0, 12)}...，实际 ${actualSha256.slice(0, 12)}...），已拒绝安装。`);
  }

  const installed = await modLoader.installArchive(archiveBuf, modsDir, { expectedModId: targetEntry.modId });
  return {
    mod: installed,
    source: { id: targetEntry.sourceId, name: targetEntry.sourceName, url: targetEntry.sourceUrl },
    sha256: actualSha256
  };
}

module.exports = {
  DEFAULT_OFFICIAL_STORE_NAME,
  DEFAULT_OFFICIAL_STORE_URL,
  detectStoreProvider,
  normalizeStoreSourceUrl,
  getBranchFallbackUrl,
  validateStoreUrl,
  compareSemver,
  clearStoreCache,
  listSources,
  addSource,
  updateSource,
  deleteSource,
  resetOfficialSource,
  getStoreCatalog,
  installFromStore
};
