// mods/manifest.js —— 解析与校验 Mod 清单（支持 noldoj.mod.json 与 NeoForge 风格 META-INF/noldoj.mods.toml）
'use strict';

const fs = require('fs');
const path = require('path');
const { validateModId } = require('./resourceLocation');

// 轻量级 TOML 子集解析器（覆盖 NeoForge mods.toml 的基础键值、数组、[[mods]] / [[dependencies.<id>]]）
function parseSimpleToml(text) {
  const root = {};
  let current = root;
  const lines = String(text || '').split(/\r?\n/);

  function parseValue(raw) {
    const v = raw.trim();
    if (v === 'true') return true;
    if (v === 'false') return false;
    if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      return v.slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    if (v.startsWith('[') && v.endsWith(']')) {
      const inner = v.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(',').map(item => parseValue(item));
    }
    return v;
  }

  function stripComment(line) {
    let inStr = false;
    let quote = '';
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (!inStr && (ch === '"' || ch === "'")) { inStr = true; quote = ch; }
      else if (inStr && ch === quote && line[i - 1] !== '\\') { inStr = false; }
      else if (!inStr && ch === '#') return line.slice(0, i);
    }
    return line;
  }

  for (const rawLine of lines) {
    const line = stripComment(rawLine).trim();
    if (!line) continue;
    if (line.startsWith('[[') && line.endsWith(']]')) {
      const keys = line.slice(2, -2).trim().split('.');
      let obj = root;
      for (let i = 0; i < keys.length - 1; i++) {
        if (!obj[keys[i]] || typeof obj[keys[i]] !== 'object') obj[keys[i]] = {};
        obj = obj[keys[i]];
      }
      const last = keys[keys.length - 1];
      if (!Array.isArray(obj[last])) obj[last] = [];
      const item = {};
      obj[last].push(item);
      current = item;
      continue;
    }
    if (line.startsWith('[') && line.endsWith(']')) {
      const keys = line.slice(1, -1).trim().split('.');
      let obj = root;
      for (const k of keys) {
        if (!obj[k] || typeof obj[k] !== 'object') obj[k] = {};
        obj = obj[k];
      }
      current = obj;
      continue;
    }
    const eq = line.indexOf('=');
    if (eq > 0) {
      const k = line.slice(0, eq).trim();
      const v = line.slice(eq + 1).trim();
      current[k] = parseValue(v);
    }
  }
  return root;
}

function parseSemver(v) {
  const m = String(v || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function satisfiesVersionRange(version, range) {
  if (!range || range === '*' || range === 'any') return true;
  const parts = String(range).trim().split(/[\s,]+/).filter(Boolean);
  for (const part of parts) {
    const m = part.match(/^(>=|<=|>|<|=|\^|~)?(.+)$/);
    if (!m) return false;
    const op = m[1] || '=';
    const target = m[2];
    const cmp = compareSemver(version, target);
    if (op === '>=' && cmp < 0) return false;
    if (op === '<=' && cmp > 0) return false;
    if (op === '>' && cmp <= 0) return false;
    if (op === '<' && cmp >= 0) return false;
    if (op === '=' && cmp !== 0) return false;
    if (op === '^') {
      const pv = parseSemver(version);
      const pt = parseSemver(target);
      if (!pv || !pt || cmp < 0 || pv[0] !== pt[0]) return false;
    }
    if (op === '~') {
      const pv = parseSemver(version);
      const pt = parseSemver(target);
      if (!pv || !pt || cmp < 0 || pv[0] !== pt[0] || pv[1] !== pt[1]) return false;
    }
  }
  return true;
}

function normalizeManifest(raw, sourceFile) {
  if (!raw || typeof raw !== 'object') {
    throw new Error(`Invalid manifest in ${sourceFile}`);
  }
  const modIdRaw = raw.modId || raw.id;
  const check = validateModId(modIdRaw);
  if (!check.ok) throw new Error(check.error);

  // 强制命名空间等于 modId（类似 NeoForge 约定），防止跨命名空间伪造
  const namespace = raw.namespace ? String(raw.namespace).trim() : check.modId;
  if (namespace !== check.modId) {
    throw new Error(`Mod "${check.modId}" 的 namespace ("${namespace}") 必须与其 modId 一致。`);
  }

  const version = String(raw.version || '1.0.0').trim();
  if (!parseSemver(version)) {
    throw new Error(`Mod "${check.modId}" 的版本号 "${version}" 须符合语义化版本 (如 1.0.0)。`);
  }

  const dependencies = Array.isArray(raw.dependencies) ? raw.dependencies.map(d => ({
    modId: String(d.modId || '').trim(),
    versionRange: String(d.versionRange || '*').trim(),
    mandatory: d.mandatory !== false,
    ordering: ['BEFORE', 'AFTER', 'NONE'].includes(String(d.ordering || '').toUpperCase())
      ? String(d.ordering).toUpperCase()
      : 'AFTER'
  })).filter(d => d.modId) : [];

  return {
    schemaVersion: Number(raw.schemaVersion || 1),
    modId: check.modId,
    namespace,
    name: String(raw.name || raw.displayName || check.modId).trim(),
    version,
    description: String(raw.description || '').trim(),
    authors: Array.isArray(raw.authors) ? raw.authors.map(String) : (raw.author ? [String(raw.author)] : []),
    license: String(raw.license || 'MIT').trim(),
    noldojVersion: String(raw.noldojVersion || '>=2.0.0').trim(),
    entry: raw.entry ? String(raw.entry).trim() : 'backend/index.js',
    frontendDir: raw.frontendDir ? String(raw.frontendDir).trim() : 'frontend',
    dependencies,
    permissions: Array.isArray(raw.permissions) ? raw.permissions : [],
    navItems: Array.isArray(raw.navItems) ? raw.navItems : [],
    pages: Array.isArray(raw.pages) ? raw.pages : [],
    tables: Array.isArray(raw.tables) ? raw.tables : [],
    mixins: Array.isArray(raw.mixins) ? raw.mixins : [],
    mixinConfigs: Array.isArray(raw.mixinConfigs) ? raw.mixinConfigs.map(String) : [],
    defaultConfig: (raw.defaultConfig && typeof raw.defaultConfig === 'object') ? raw.defaultConfig : {},
    sourceFile
  };
}

function loadModManifest(modDir) {
  const jsonPath = path.join(modDir, 'noldoj.mod.json');
  if (fs.existsSync(jsonPath)) {
    const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    return normalizeManifest(raw, 'noldoj.mod.json');
  }
  const tomlPath = path.join(modDir, 'META-INF', 'noldoj.mods.toml');
  if (fs.existsSync(tomlPath)) {
    const parsed = parseSimpleToml(fs.readFileSync(tomlPath, 'utf8'));
    const modEntry = Array.isArray(parsed.mods) && parsed.mods[0] ? parsed.mods[0] : parsed;
    const modId = modEntry.modId || modEntry.id;
    const deps = (parsed.dependencies && modId && Array.isArray(parsed.dependencies[modId]))
      ? parsed.dependencies[modId]
      : (Array.isArray(parsed.dependencies) ? parsed.dependencies : []);
    const tomlMixinConfigs = Array.isArray(parsed.mixins)
      ? parsed.mixins.map(m => (typeof m === 'string' ? m : (m && m.config ? String(m.config) : ''))).filter(Boolean)
      : [];
    return normalizeManifest({
      ...modEntry,
      dependencies: deps,
      mixinConfigs: tomlMixinConfigs.length > 0 ? tomlMixinConfigs : modEntry.mixinConfigs,
      noldojVersion: modEntry.noldojVersion || parsed.noldojVersion || '>=2.0.0'
    }, 'META-INF/noldoj.mods.toml');
  }
  return null;
}

module.exports = {
  parseSimpleToml,
  parseSemver,
  compareSemver,
  satisfiesVersionRange,
  normalizeManifest,
  loadModManifest
};
