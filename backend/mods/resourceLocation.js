// mods/resourceLocation.js —— 参考 NeoForge ResourceLocation，强制每个 Mod 拥有独立命名空间
'use strict';

const MOD_ID_REGEX = /^[a-z][a-z0-9_]{1,31}$/;
const PATH_REGEX = /^[a-z0-9_./-]{1,128}$/;
const TABLE_SHORT_REGEX = /^[a-z][a-z0-9_]{0,47}$/;

const RESERVED_MOD_IDS = new Set([
  'noldoj', 'core', 'system', 'admin', 'auth', 'api', 'mods', 'mod',
  'public', 'pages', 'static', 'assets', 'uploads', 'internal', 'default', 'store'
]);

function validateModId(modId) {
  const id = String(modId || '').trim();
  if (!MOD_ID_REGEX.test(id)) {
    return { ok: false, error: `modId "${id}" 非法：须以小写字母开头，长度 2-32，仅含小写字母、数字和下划线。` };
  }
  if (RESERVED_MOD_IDS.has(id)) {
    return { ok: false, error: `modId "${id}" 为系统保留命名空间，不可使用。` };
  }
  return { ok: true, modId: id };
}

function validateTableShortName(name) {
  const s = String(name || '').trim();
  if (!TABLE_SHORT_REGEX.test(s)) {
    return { ok: false, error: `数据表短名 "${s}" 非法：须以小写字母开头，长度 1-48，仅含小写字母、数字和下划线。` };
  }
  return { ok: true, name: s };
}

function tablePrefixFor(modId) {
  const check = validateModId(modId);
  if (!check.ok) throw new Error(check.error);
  return `mod_${check.modId}_`;
}

function physicalTableName(modId, shortName) {
  const tc = validateTableShortName(shortName);
  if (!tc.ok) throw new Error(tc.error);
  return `${tablePrefixFor(modId)}${tc.name}`;
}

class ResourceLocation {
  constructor(namespace, resourcePath) {
    const ns = String(namespace || '').trim();
    const rp = String(resourcePath || '').trim();
    if (!MOD_ID_REGEX.test(ns)) {
      throw new Error(`Invalid ResourceLocation namespace: "${ns}"`);
    }
    if (!PATH_REGEX.test(rp) || rp.includes('..')) {
      throw new Error(`Invalid ResourceLocation path: "${rp}"`);
    }
    this.namespace = ns;
    this.path = rp;
    Object.freeze(this);
  }

  static fromNamespaceAndPath(namespace, resourcePath) {
    return new ResourceLocation(namespace, resourcePath);
  }

  static parse(raw, defaultNamespace = 'noldoj') {
    const str = String(raw || '').trim();
    const idx = str.indexOf(':');
    if (idx === -1) return new ResourceLocation(defaultNamespace, str);
    return new ResourceLocation(str.slice(0, idx), str.slice(idx + 1));
  }

  toString() {
    return `${this.namespace}:${this.path}`;
  }

  equals(other) {
    return other instanceof ResourceLocation
      && this.namespace === other.namespace
      && this.path === other.path;
  }
}

module.exports = {
  MOD_ID_REGEX,
  PATH_REGEX,
  TABLE_SHORT_REGEX,
  RESERVED_MOD_IDS,
  validateModId,
  validateTableShortName,
  tablePrefixFor,
  physicalTableName,
  ResourceLocation
};
