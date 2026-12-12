// mods/mixinManager.js —— NeoForge / SpongePowered 风格的 Mod Mixin 引擎
// 支持三类可热重载、可完整回滚、不修改磁盘源文件的内存注入：
//   1. method : 后端模块导出函数/方法切面注入（HEAD / RETURN / TAIL / AROUND / OVERWRITE，支持 CallbackInfo 取消与改参/改返回值，自动兼容同步与 async 函数）
//   2. code   : 源码级直接注入（后端 .js 模块 via Module._extensions['.js'] 内存钩子；前端 .html / .js / .css 响应流实时注入）
//   3. bytes  : 原始字节流 Buffer 直接注入/补丁/变换（支持 HEAD / TAIL / BEFORE / AFTER / REPLACE / SPLICE / TRANSFORM，支持 hex/base64/utf8/Buffer/文件，覆盖后端 .js、前端静态资源与 HTTP 响应字节流）
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');
const { logInfo, logWarn, logError } = require('../utils/logger');

const PROJECT_ROOT = path.resolve(__dirname, '../..');
const BACKEND_ROOT = path.resolve(__dirname, '..');
const FRONTEND_ROOT = path.resolve(__dirname, '../../frontend');
const SELF_REL_PATH = 'backend/mods/mixinManager.js';

const ORIGINAL_JS_LOADER = Module._extensions['.js'];

const VALID_TYPES = new Set(['method', 'code', 'bytes']);
const METHOD_AT_ALIASES = {
  HEAD: 'HEAD',
  BEFORE: 'HEAD',
  RETURN: 'RETURN',
  AFTER: 'RETURN',
  TAIL: 'TAIL',
  AROUND: 'AROUND',
  REDIRECT: 'AROUND',
  OVERWRITE: 'OVERWRITE'
};
const CODE_AT_SET = new Set(['HEAD', 'TAIL', 'HEAD_END', 'BODY_HEAD', 'BODY_END', 'BEFORE', 'AFTER', 'REPLACE', 'TRANSFORM']);
const BYTES_AT_ALIASES = {
  HEAD: 'HEAD',
  PREPEND: 'HEAD',
  TAIL: 'TAIL',
  APPEND: 'TAIL',
  BEFORE: 'BEFORE',
  AFTER: 'AFTER',
  REPLACE: 'REPLACE',
  SPLICE: 'SPLICE',
  TRANSFORM: 'TRANSFORM'
};

class CallbackInfo {
  constructor({ modId, mixinId, target, method, at, args, returnValue }) {
    this.modId = modId;
    this.mixinId = mixinId;
    this.target = target;
    this.method = method;
    this.at = at;
    this.args = Array.isArray(args) ? args : [];
    this.returnValue = returnValue;
    this._canceled = false;
  }

  isCanceled() {
    return this._canceled;
  }

  cancel(returnValue) {
    this._canceled = true;
    if (arguments.length >= 1) {
      this.returnValue = returnValue;
    }
  }

  getArg(index) {
    return this.args[index];
  }

  setArg(index, value) {
    this.args[index] = value;
  }

  setReturnValue(value) {
    this.returnValue = value;
  }
}

function safeModSubPath(modDir, relPath) {
  const clean = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || clean.includes('..') || /^[a-zA-Z]:/.test(clean)) {
    throw new Error(`Unsafe mixin file path: "${relPath}"`);
  }
  const resolved = path.resolve(modDir, clean);
  const root = path.resolve(modDir);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`Mixin file path escapes mod directory: "${relPath}"`);
  }
  return resolved;
}

function normalizeTarget(rawTarget, type) {
  const raw = String(rawTarget || '').trim();
  if (!raw) throw new Error('Mixin target is required.');

  if (raw.startsWith('http:')) {
    const p = raw.slice(5).trim() || '*';
    return { scope: 'http', pattern: p, raw };
  }

  let clean = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  if (!clean || clean.includes('..') || /^[a-zA-Z]:/.test(clean)) {
    throw new Error(`Invalid mixin target path: "${rawTarget}"`);
  }

  if (clean.startsWith('frontend/')) {
    return { scope: 'frontend', pattern: clean, raw };
  }
  if (clean.startsWith('pages/') || clean.startsWith('js/') || clean.startsWith('css/') || clean.startsWith('img/')) {
    return { scope: 'frontend', pattern: `frontend/${clean}`, raw };
  }
  if (clean.startsWith('backend/')) {
    return { scope: 'backend', pattern: clean, raw };
  }
  // 缺省按后端模块路径解析（如 services/judge/compare.js、utils/roles）
  if (type === 'method' || type === 'code' || type === 'bytes') {
    return { scope: 'backend', pattern: `backend/${clean}`, raw };
  }
  throw new Error(`Unsupported mixin target: "${rawTarget}"`);
}

function wildcardToRegExp(pattern) {
  const escaped = String(pattern).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

function matchTargetPattern(pattern, candidate) {
  if (pattern === candidate) return true;
  if (!pattern.includes('*')) return false;
  return wildcardToRegExp(pattern).test(candidate);
}

function resolveBackendTargetFile(pattern) {
  if (pattern.includes('*')) return null;
  const rel = pattern.startsWith('backend/') ? pattern.slice(8) : pattern;
  const base = path.resolve(BACKEND_ROOT, rel);
  if (base !== BACKEND_ROOT && !base.startsWith(BACKEND_ROOT + path.sep)) {
    throw new Error(`Backend mixin target escapes backend directory: "${pattern}"`);
  }
  if (fs.existsSync(base) && fs.statSync(base).isFile()) return base;
  if (fs.existsSync(base + '.js') && fs.statSync(base + '.js').isFile()) return base + '.js';
  if (fs.existsSync(path.join(base, 'index.js'))) return path.join(base, 'index.js');
  return base.endsWith('.js') ? base : base + '.js';
}

function toBuffer(value, encoding = 'utf8') {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (Array.isArray(value)) return Buffer.from(value);
  if (value === undefined || value === null) return Buffer.alloc(0);
  const enc = String(encoding || 'utf8').toLowerCase();
  if (enc === 'hex') {
    const cleaned = String(value).replace(/\s+/g, '');
    if (cleaned.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(cleaned)) {
      throw new Error('Invalid hex byte payload.');
    }
    return Buffer.from(cleaned, 'hex');
  }
  if (enc === 'base64') {
    return Buffer.from(String(value), 'base64');
  }
  return Buffer.from(String(value), 'utf8');
}

function bufferReplaceAll(src, search, replacement, all) {
  if (!search || search.length === 0) return src;
  const chunks = [];
  let offset = 0;
  let replaced = false;
  while (offset <= src.length) {
    const idx = src.indexOf(search, offset);
    if (idx === -1) {
      chunks.push(src.subarray(offset));
      break;
    }
    chunks.push(src.subarray(offset, idx));
    chunks.push(replacement);
    offset = idx + search.length;
    replaced = true;
    if (!all) {
      chunks.push(src.subarray(offset));
      break;
    }
  }
  return replaced ? Buffer.concat(chunks) : src;
}

function bufferInsertAround(src, search, payload, position, all) {
  if (!search || search.length === 0) return src;
  const chunks = [];
  let offset = 0;
  let matched = false;
  while (offset <= src.length) {
    const idx = src.indexOf(search, offset);
    if (idx === -1) {
      chunks.push(src.subarray(offset));
      break;
    }
    if (position === 'BEFORE') {
      chunks.push(src.subarray(offset, idx));
      chunks.push(payload);
      chunks.push(search);
    } else {
      chunks.push(src.subarray(offset, idx + search.length));
      chunks.push(payload);
    }
    offset = idx + search.length;
    matched = true;
    if (!all) {
      chunks.push(src.subarray(offset));
      break;
    }
  }
  return matched ? Buffer.concat(chunks) : src;
}

function applyCodeMixinToString(source, entry, meta) {
  if (typeof entry.transform === 'function') {
    const out = entry.transform(source, meta);
    return typeof out === 'string' ? out : source;
  }

  const snippet = String(entry.code || '');
  const at = entry.at;

  if (at === 'HEAD') return snippet + source;
  if (at === 'TAIL') return source + snippet;
  if (at === 'HEAD_END') {
    if (/<\/head>/i.test(source)) return source.replace(/<\/head>/i, `${snippet}\n</head>`);
    return snippet + '\n' + source;
  }
  if (at === 'BODY_HEAD') {
    if (/<body[^>]*>/i.test(source)) return source.replace(/<body[^>]*>/i, (m) => `${m}\n${snippet}`);
    return snippet + '\n' + source;
  }
  if (at === 'BODY_END') {
    if (/<\/body>/i.test(source)) return source.replace(/<\/body>/i, `${snippet}\n</body>`);
    return source + '\n' + snippet;
  }

  if (at === 'BEFORE' || at === 'AFTER' || at === 'REPLACE') {
    const anchor = entry.anchor;
    if (!anchor) throw new Error(`Code mixin "${entry.id}" with at=${at} requires an anchor.`);

    if (anchor instanceof RegExp) {
      const flags = entry.all && !anchor.flags.includes('g') ? anchor.flags + 'g' : anchor.flags;
      const re = new RegExp(anchor.source, flags);
      if (at === 'REPLACE') return source.replace(re, snippet);
      if (at === 'BEFORE') return source.replace(re, (m) => snippet + m);
      return source.replace(re, (m) => m + snippet);
    }

    const needle = String(anchor);
    if (!source.includes(needle)) return source;
    if (at === 'REPLACE') {
      return entry.all ? source.split(needle).join(snippet) : source.replace(needle, () => snippet);
    }
    if (at === 'BEFORE') {
      return entry.all ? source.split(needle).join(snippet + needle) : source.replace(needle, () => snippet + needle);
    }
    return entry.all ? source.split(needle).join(needle + snippet) : source.replace(needle, () => needle + snippet);
  }

  return source;
}

function applyBytesMixinToBuffer(buf, entry, meta) {
  if (typeof entry.transform === 'function') {
    const out = entry.transform(Buffer.from(buf), meta);
    if (Buffer.isBuffer(out)) return out;
    if (out instanceof Uint8Array) return Buffer.from(out);
    throw new Error(`Bytes mixin "${entry.id}" transform must return a Buffer or Uint8Array.`);
  }

  const payload = entry.payloadBuf || Buffer.alloc(0);
  const at = entry.at;

  if (at === 'HEAD') return Buffer.concat([payload, buf]);
  if (at === 'TAIL') return Buffer.concat([buf, payload]);
  if (at === 'SPLICE') {
    const start = Math.max(0, Math.min(buf.length, Number.isFinite(entry.offset) ? Math.trunc(entry.offset) : 0));
    const delCount = Math.max(0, Math.min(buf.length - start, Number.isFinite(entry.deleteCount) ? Math.trunc(entry.deleteCount) : 0));
    return Buffer.concat([buf.subarray(0, start), payload, buf.subarray(start + delCount)]);
  }
  if (at === 'BEFORE' || at === 'AFTER') {
    if (!entry.searchBuf || entry.searchBuf.length === 0) {
      throw new Error(`Bytes mixin "${entry.id}" with at=${at} requires search bytes.`);
    }
    return bufferInsertAround(buf, entry.searchBuf, payload, at, !!entry.all);
  }
  if (at === 'REPLACE') {
    if (!entry.searchBuf || entry.searchBuf.length === 0) {
      throw new Error(`Bytes mixin "${entry.id}" with at=REPLACE requires search bytes.`);
    }
    return bufferReplaceAll(buf, entry.searchBuf, payload, !!entry.all);
  }
  return buf;
}

function resolveDottedTarget(rootObj, methodPath) {
  const parts = String(methodPath || '').split('.').map(s => s.trim()).filter(Boolean);
  if (parts.length === 0) throw new Error('Mixin method name is required.');
  let obj = rootObj;
  for (let i = 0; i < parts.length - 1; i++) {
    if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) {
      throw new Error(`Cannot resolve method path "${methodPath}": "${parts[i]}" is not an object.`);
    }
    obj = obj[parts[i]];
  }
  const prop = parts[parts.length - 1];
  if (!obj || typeof obj[prop] !== 'function') {
    throw new Error(`Target method "${methodPath}" is not a function.`);
  }
  return { container: obj, prop };
}

class MixinManager {
  constructor() {
    this._mixins = [];               // Array<MixinEntry>
    this._seq = 0;
    this._jsHookInstalled = false;
    this._patchedBackendFiles = new Set(); // 已因 code/bytes mixin 清理或编译过的绝对路径
    this._methodSlots = new Map();   // container -> Map<prop, { original, descriptor, entries: [] }>
  }

  _normalizeEntry(modId, name, def, options = {}) {
    if (!def || typeof def !== 'object') {
      throw new Error(`[mod:${modId}] Invalid mixin definition "${name}".`);
    }
    const type = String(def.type || (def.method ? 'method' : (def.payload !== undefined || def.payloadFile ? 'bytes' : 'code'))).toLowerCase();
    if (!VALID_TYPES.has(type)) {
      throw new Error(`[mod:${modId}] Unsupported mixin type "${type}". Allowed: method, code, bytes.`);
    }

    const id = String(name || def.id || `${modId}:mixin_${this._seq + 1}`);
    const priority = Number.isFinite(Number(def.priority)) ? Number(def.priority) : 1000;
    const required = !!def.required;
    const modDir = options.modDir || null;
    const ctx = options.ctx || null;

    const entry = {
      id,
      modId,
      type,
      priority,
      seq: this._seq++,
      required,
      applied: false,
      error: null,
      reload: def.reload !== false,
      httpMethod: def.httpMethod ? String(def.httpMethod).toUpperCase() : null,
      all: !!def.all
    };

    if (type === 'method') {
      const rawAt = String(def.at || 'HEAD').toUpperCase();
      const at = METHOD_AT_ALIASES[rawAt];
      if (!at) {
        throw new Error(`[mod:${modId}] Unsupported method mixin "at": "${def.at}".`);
      }
      entry.at = at;
      entry.method = String(def.method || '').trim();
      if (!entry.method) throw new Error(`[mod:${modId}] Method mixin "${id}" requires "method".`);

      if (def.targetObject && (typeof def.targetObject === 'object' || typeof def.targetObject === 'function')) {
        entry.targetObject = def.targetObject;
        entry.target = String(def.target || '<object>');
        entry.scope = 'object';
      } else {
        const t = normalizeTarget(def.target, 'method');
        if (t.scope !== 'backend') {
          throw new Error(`[mod:${modId}] Method mixin "${id}" must target a backend module.`);
        }
        entry.scope = 'backend';
        entry.target = t.pattern;
        entry.resolvedFile = resolveBackendTargetFile(t.pattern);
      }

      if (typeof def.handler === 'function') {
        entry.handler = def.handler;
      } else if (def.code || def.codeFile) {
        const src = def.codeFile
          ? fs.readFileSync(safeModSubPath(modDir, def.codeFile), 'utf8')
          : String(def.code);
        const compiled = (at === 'AROUND' || at === 'OVERWRITE')
          ? new Function('original', 'args', 'ctx', src)
          : new Function('args', 'ci', 'ctx', src);
        entry.handler = (at === 'AROUND' || at === 'OVERWRITE')
          ? (original, ...args) => compiled(original, args, ctx)
          : (args, ci) => compiled(args, ci, ctx);
      } else {
        throw new Error(`[mod:${modId}] Method mixin "${id}" requires a handler function or code/codeFile.`);
      }
    } else if (type === 'code') {
      const t = normalizeTarget(def.target, 'code');
      entry.scope = t.scope;
      entry.target = t.pattern;
      if (t.scope === 'backend') {
        if (t.pattern === SELF_REL_PATH || t.pattern === 'backend/mods/mixinManager') {
          throw new Error(`[mod:${modId}] Cannot apply source mixin to mixinManager itself.`);
        }
        entry.resolvedFile = resolveBackendTargetFile(t.pattern);
      }
      const rawAt = String(def.at || (typeof def.transform === 'function' ? 'TRANSFORM' : 'TAIL')).toUpperCase();
      if (!CODE_AT_SET.has(rawAt)) {
        throw new Error(`[mod:${modId}] Unsupported code mixin "at": "${def.at}".`);
      }
      entry.at = rawAt;

      if (typeof def.transform === 'function') {
        entry.transform = def.transform;
      } else if (def.codeFile) {
        if (!modDir) throw new Error(`[mod:${modId}] codeFile requires modDir.`);
        entry.code = fs.readFileSync(safeModSubPath(modDir, def.codeFile), 'utf8');
      } else if (def.code !== undefined) {
        entry.code = String(def.code);
      } else {
        throw new Error(`[mod:${modId}] Code mixin "${id}" requires code, codeFile, or transform.`);
      }

      if (def.anchor instanceof RegExp) {
        entry.anchor = def.anchor;
      } else if (def.anchor && typeof def.anchor === 'object' && def.anchor.pattern) {
        entry.anchor = new RegExp(def.anchor.pattern, def.anchor.flags || '');
      } else if (def.anchor !== undefined && def.anchor !== null) {
        entry.anchor = def.regex ? new RegExp(String(def.anchor), def.flags || '') : String(def.anchor);
      }
    } else if (type === 'bytes') {
      const t = normalizeTarget(def.target, 'bytes');
      entry.scope = t.scope;
      entry.target = t.pattern;
      if (t.scope === 'backend') {
        if (t.pattern === SELF_REL_PATH || t.pattern === 'backend/mods/mixinManager') {
          throw new Error(`[mod:${modId}] Cannot apply bytes mixin to mixinManager itself.`);
        }
        entry.resolvedFile = resolveBackendTargetFile(t.pattern);
      }
      const rawAt = String(def.at || (typeof def.transform === 'function' ? 'TRANSFORM' : 'TAIL')).toUpperCase();
      const at = BYTES_AT_ALIASES[rawAt];
      if (!at) {
        throw new Error(`[mod:${modId}] Unsupported bytes mixin "at": "${def.at}".`);
      }
      entry.at = at;
      entry.encoding = String(def.encoding || 'utf8').toLowerCase();

      if (typeof def.transform === 'function') {
        entry.transform = def.transform;
      } else if (def.payloadFile) {
        if (!modDir) throw new Error(`[mod:${modId}] payloadFile requires modDir.`);
        entry.payloadBuf = fs.readFileSync(safeModSubPath(modDir, def.payloadFile));
      } else if (def.payload !== undefined) {
        entry.payloadBuf = toBuffer(def.payload, entry.encoding);
      } else if (at === 'SPLICE') {
        entry.payloadBuf = Buffer.alloc(0);
      } else {
        throw new Error(`[mod:${modId}] Bytes mixin "${id}" requires payload, payloadFile, or transform.`);
      }

      if (def.search !== undefined && def.search !== null) {
        entry.searchBuf = toBuffer(def.search, def.searchEncoding || entry.encoding);
      }
      if (def.offset !== undefined) entry.offset = Number(def.offset);
      if (def.deleteCount !== undefined) entry.deleteCount = Number(def.deleteCount);
    }

    return entry;
  }

  register(modId, name, def, options = {}) {
    const entry = this._normalizeEntry(modId, name, def, options);
    this._mixins.push(entry);
    this._mixins.sort((a, b) => (a.priority - b.priority) || (a.seq - b.seq));

    if (entry.type === 'method') {
      this._applyMethodMixin(entry);
    } else if (entry.scope === 'backend') {
      this._ensureJsHookInstalled();
      if (entry.resolvedFile && entry.reload) {
        this._evictBackendCache(entry.resolvedFile);
      }
      entry.applied = true;
    } else {
      // frontend / http mixin 在每次响应时动态生效
      entry.applied = true;
    }

    return entry;
  }

  _evictBackendCache(absPath) {
    if (!absPath) return;
    const resolved = path.resolve(absPath);
    this._patchedBackendFiles.add(resolved);
    if (require.cache[resolved]) {
      delete require.cache[resolved];
    }
  }

  _ensureJsHookInstalled() {
    if (this._jsHookInstalled) return;
    const manager = this;
    Module._extensions['.js'] = function noldojMixinJsLoader(mod, filename) {
      const abs = path.resolve(filename);
      const rel = path.relative(PROJECT_ROOT, abs).replace(/\\/g, '/');
      if (!rel.startsWith('backend/') || rel === SELF_REL_PATH) {
        return ORIGINAL_JS_LOADER(mod, filename);
      }
      const matching = manager.getMatchingBufferMixins('backend', rel, abs);
      if (matching.length === 0) {
        return ORIGINAL_JS_LOADER(mod, filename);
      }
      const rawBuf = fs.readFileSync(abs);
      const transformed = manager.runBufferPipeline(matching, rawBuf, {
        scope: 'backend',
        target: rel,
        filename: abs
      });
      manager._patchedBackendFiles.add(abs);
      let code = transformed.toString('utf8');
      if (code.charCodeAt(0) === 0xFEFF) code = code.slice(1);
      mod._compile(code, filename);
    };
    this._jsHookInstalled = true;
  }

  _uninstallJsHookIfIdle() {
    const hasBackendBuf = this._mixins.some(m => (m.type === 'code' || m.type === 'bytes') && m.scope === 'backend');
    if (!hasBackendBuf && this._jsHookInstalled) {
      Module._extensions['.js'] = ORIGINAL_JS_LOADER;
      this._jsHookInstalled = false;
    }
  }

  _applyMethodMixin(entry) {
    try {
      const targetRoot = entry.targetObject || require(entry.resolvedFile);
      const { container, prop } = resolveDottedTarget(targetRoot, entry.method);

      let propMap = this._methodSlots.get(container);
      if (!propMap) {
        propMap = new Map();
        this._methodSlots.set(container, propMap);
      }
      let slot = propMap.get(prop);
      if (!slot) {
        const descriptor = Object.getOwnPropertyDescriptor(container, prop);
        slot = {
          container,
          prop,
          original: container[prop],
          descriptor,
          entries: []
        };
        propMap.set(prop, slot);
      }
      slot.entries.push(entry);
      slot.entries.sort((a, b) => (a.priority - b.priority) || (a.seq - b.seq));
      this._rebuildMethodWrapper(slot);
      entry.applied = true;
      entry.error = null;
    } catch (err) {
      entry.applied = false;
      entry.error = err && err.message ? err.message : String(err);
      logError('MOD-MIXIN', `[mod:${entry.modId}] Failed to apply method mixin "${entry.id}" on ${entry.target}#${entry.method}: ${entry.error}`);
      if (entry.required) {
        throw err;
      }
    }
  }

  _rebuildMethodWrapper(slot) {
    const { container, prop, original, entries } = slot;
    if (entries.length === 0) {
      if (slot.descriptor) {
        Object.defineProperty(container, prop, slot.descriptor);
      } else {
        container[prop] = original;
      }
      return;
    }

    const heads = entries.filter(e => e.at === 'HEAD');
    const returns = entries.filter(e => e.at === 'RETURN' || e.at === 'TAIL');
    const arounds = entries.filter(e => e.at === 'AROUND' || e.at === 'OVERWRITE');

    const invokeCore = function invokeCore(thisArg, callArgs) {
      let currentFn = (...a) => original.apply(thisArg, a);
      // AROUND / OVERWRITE 按 priority 由外向内包裹，priority 小的先拦截
      for (let i = arounds.length - 1; i >= 0; i--) {
        const item = arounds[i];
        const nextFn = currentFn;
        currentFn = (...a) => {
          try {
            return item.handler.call(thisArg, nextFn, ...a);
          } catch (err) {
            logError('MOD-MIXIN', `[mod:${item.modId}] AROUND mixin "${item.id}" threw: ${err && err.message ? err.message : err}`);
            if (item.required) throw err;
            return nextFn(...a);
          }
        };
      }
      return currentFn(...callArgs);
    };

    const runReturns = (thisArg, callArgs, initialRet) => {
      let ret = initialRet;
      for (const item of returns) {
        const ci = new CallbackInfo({
          modId: item.modId,
          mixinId: item.id,
          target: item.target,
          method: item.method,
          at: item.at,
          args: callArgs,
          returnValue: ret
        });
        try {
          item.handler.call(thisArg, callArgs, ci);
          ret = ci.returnValue;
        } catch (err) {
          logError('MOD-MIXIN', `[mod:${item.modId}] ${item.at} mixin "${item.id}" threw: ${err && err.message ? err.message : err}`);
          if (item.required) throw err;
        }
      }
      return ret;
    };

    container[prop] = function noldojMixinWrapper(...rawArgs) {
      const callArgs = [...rawArgs];
      for (const item of heads) {
        const ci = new CallbackInfo({
          modId: item.modId,
          mixinId: item.id,
          target: item.target,
          method: item.method,
          at: 'HEAD',
          args: callArgs,
          returnValue: undefined
        });
        try {
          item.handler.call(this, callArgs, ci);
        } catch (err) {
          logError('MOD-MIXIN', `[mod:${item.modId}] HEAD mixin "${item.id}" threw: ${err && err.message ? err.message : err}`);
          if (item.required) throw err;
        }
        if (ci.isCanceled()) {
          return ci.returnValue;
        }
      }

      const result = invokeCore(this, callArgs);
      if (returns.length === 0) return result;

      if (result && typeof result.then === 'function') {
        return result.then(resolved => runReturns(this, callArgs, resolved));
      }
      return runReturns(this, callArgs, result);
    };
  }

  getMatchingBufferMixins(scope, targetPath, absFile = null) {
    const out = [];
    for (const m of this._mixins) {
      if (m.type !== 'code' && m.type !== 'bytes') continue;
      if (m.scope !== scope) continue;
      if (absFile && m.resolvedFile && path.resolve(m.resolvedFile) === path.resolve(absFile)) {
        out.push(m);
        continue;
      }
      if (matchTargetPattern(m.target, targetPath)) {
        out.push(m);
      }
    }
    return out;
  }

  runBufferPipeline(entries, rawBuffer, meta = {}) {
    let buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(String(rawBuffer || ''), 'utf8');
    for (const entry of entries) {
      try {
        if (entry.type === 'bytes') {
          buf = applyBytesMixinToBuffer(buf, entry, meta);
        } else if (entry.type === 'code') {
          const str = buf.toString('utf8');
          const nextStr = applyCodeMixinToString(str, entry, meta);
          buf = Buffer.from(nextStr, 'utf8');
        }
        entry.applied = true;
        entry.error = null;
      } catch (err) {
        entry.error = err && err.message ? err.message : String(err);
        logError('MOD-MIXIN', `[mod:${entry.modId}] Mixin "${entry.id}" failed on ${meta.target || entry.target}: ${entry.error}`);
        if (entry.required) throw err;
      }
    }
    return buf;
  }

  hasAssetMixinsFor(assetRelPath) {
    const clean = String(assetRelPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    return this._mixins.some(m => (m.type === 'code' || m.type === 'bytes') && m.scope === 'frontend' && matchTargetPattern(m.target, clean));
  }

  applyAssetMixins(assetRelPath, rawBuffer, meta = {}) {
    const clean = String(assetRelPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const matching = this.getMatchingBufferMixins('frontend', clean);
    if (matching.length === 0) {
      return Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(String(rawBuffer || ''), 'utf8');
    }
    return this.runBufferPipeline(matching, rawBuffer, { ...meta, scope: 'frontend', target: clean });
  }

  hasHttpMixins() {
    return this._mixins.some(m => (m.type === 'code' || m.type === 'bytes') && m.scope === 'http');
  }

  applyHttpMixins(reqPath, rawBuffer, meta = {}) {
    const method = meta.req && meta.req.method ? String(meta.req.method).toUpperCase() : null;
    const matching = this._mixins.filter(m =>
      (m.type === 'code' || m.type === 'bytes') &&
      m.scope === 'http' &&
      (!m.httpMethod || !method || m.httpMethod === method) &&
      matchTargetPattern(m.target, reqPath)
    );
    if (matching.length === 0) return rawBuffer;
    return this.runBufferPipeline(matching, rawBuffer, { ...meta, scope: 'http', target: reqPath });
  }

  createHttpMixinMiddleware() {
    const manager = this;
    return function noldojHttpMixinMiddleware(req, res, next) {
      if (!manager.hasHttpMixins()) return next();
      const reqPath = req.path || req.originalUrl || '/';
      const method = String(req.method || 'GET').toUpperCase();
      const matching = manager._mixins.filter(m =>
        (m.type === 'code' || m.type === 'bytes') &&
        m.scope === 'http' &&
        (!m.httpMethod || m.httpMethod === method) &&
        matchTargetPattern(m.target, reqPath)
      );
      if (matching.length === 0) return next();

      const origSend = res.send.bind(res);
      let applied = false;
      res.send = function patchedSend(body) {
        if (applied) return origSend(body);
        applied = true;
        try {
          let buf;
          if (Buffer.isBuffer(body)) {
            buf = body;
          } else if (typeof body === 'string') {
            buf = Buffer.from(body, 'utf8');
          } else if (body !== undefined && body !== null) {
            if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
            buf = Buffer.from(JSON.stringify(body), 'utf8');
          } else {
            return origSend(body);
          }
          const outBuf = manager.runBufferPipeline(matching, buf, { scope: 'http', target: reqPath, req, res });
          return origSend(outBuf);
        } catch (err) {
          logWarn('MOD-MIXIN', `HTTP byte-stream mixin error on ${reqPath}: ${err && err.message ? err.message : err}`);
          return origSend(body);
        }
      };
      next();
    };
  }

  removeAllForMod(modId) {
    const removed = this._mixins.filter(m => m.modId === modId);
    if (removed.length === 0) return;
    this._mixins = this._mixins.filter(m => m.modId !== modId);

    // 1. 回滚该 Mod 挂载的全部方法 Mixin
    for (const [container, propMap] of this._methodSlots.entries()) {
      for (const [prop, slot] of propMap.entries()) {
        const before = slot.entries.length;
        slot.entries = slot.entries.filter(e => e.modId !== modId);
        if (slot.entries.length !== before) {
          this._rebuildMethodWrapper(slot);
          if (slot.entries.length === 0) propMap.delete(prop);
        }
      }
      if (propMap.size === 0) this._methodSlots.delete(container);
    }

    // 2. 清理被该 Mod 源码/字节流补丁过的 require 缓存，确保恢复磁盘原始模块
    for (const m of removed) {
      if (m.resolvedFile && require.cache[m.resolvedFile]) {
        delete require.cache[m.resolvedFile];
      }
    }

    this._uninstallJsHookIfIdle();
  }

  unloadAll() {
    // 1. 恢复全部被包裹的方法
    for (const [, propMap] of this._methodSlots.entries()) {
      for (const [, slot] of propMap.entries()) {
        slot.entries = [];
        this._rebuildMethodWrapper(slot);
      }
    }
    this._methodSlots.clear();

    // 2. 恢复原始 require('.js') 加载器，并清空所有受影响模块缓存
    if (this._jsHookInstalled) {
      Module._extensions['.js'] = ORIGINAL_JS_LOADER;
      this._jsHookInstalled = false;
    }
    for (const abs of this._patchedBackendFiles) {
      if (require.cache[abs]) {
        delete require.cache[abs];
      }
    }
    this._patchedBackendFiles.clear();
    this._mixins = [];
    logInfo('MOD-MIXIN', 'Unloaded and reverted all mod mixins.');
  }

  listForMod(modId) {
    return this._mixins
      .filter(m => m.modId === modId)
      .map(m => this._summarize(m));
  }

  listAll() {
    return this._mixins.map(m => this._summarize(m));
  }

  _summarize(m) {
    return {
      id: m.id,
      modId: m.modId,
      type: m.type,
      scope: m.scope,
      target: m.target,
      method: m.method || null,
      at: m.at,
      priority: m.priority,
      required: m.required,
      applied: m.applied,
      error: m.error
    };
  }
}

const mixinManager = new MixinManager();

module.exports = {
  CallbackInfo,
  MixinManager,
  mixinManager,
  normalizeTarget,
  toBuffer,
  PROJECT_ROOT,
  BACKEND_ROOT,
  FRONTEND_ROOT
};
