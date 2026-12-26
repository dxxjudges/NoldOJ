// utils/compileOptions.js —— 编译选项白名单（按题 × 语言）
//
// 立场：绝不允许教师直接写编译参数（等价于任意命令注入），只接受枚举值，
// 由本模块翻译成固定的 argv，判题侧仅把结果追加给编译器。
// 一期只覆盖 gcc/g++ 两个编译型语言；脚本语言与 javac 没有这些选项位。
'use strict';

const SUPPORTED_LANGUAGES = ['c', 'cpp'];
const OPTIMIZE_LEVELS = ['O0', 'O1', 'O2', 'O3'];
const STANDARDS = {
  c: ['c11', 'c17'],
  cpp: ['c++17', 'c++20', 'c++23']
};

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

// 校验并归一化：{ cpp: { optimize:'O0', std:'c++20', static:true } }
// 返回 { ok, value } 或 { ok:false, message }。空对象表示「全部沿用语言默认」。
function sanitize(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: {} };
  let obj = raw;
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw); } catch {
      return { ok: false, message: 'compile_options 必须是 JSON 对象。' };
    }
  }
  if (!isPlainObject(obj)) return { ok: false, message: 'compile_options 必须是 JSON 对象。' };

  const out = {};
  for (const [lang, opts] of Object.entries(obj)) {
    if (!SUPPORTED_LANGUAGES.includes(lang)) {
      return { ok: false, message: `compile_options 不支持语言 ${lang}（仅支持 ${SUPPORTED_LANGUAGES.join('/')}）。` };
    }
    if (!isPlainObject(opts)) return { ok: false, message: `compile_options.${lang} 必须是对象。` };
    const clean = {};
    if (opts.optimize !== undefined && opts.optimize !== null && opts.optimize !== '') {
      const v = String(opts.optimize);
      if (!OPTIMIZE_LEVELS.includes(v)) {
        return { ok: false, message: `优化等级必须是 ${OPTIMIZE_LEVELS.join('/')} 之一。` };
      }
      clean.optimize = v;
    }
    if (opts.std !== undefined && opts.std !== null && opts.std !== '') {
      const v = String(opts.std);
      if (!(STANDARDS[lang] || []).includes(v)) {
        return { ok: false, message: `${lang} 的标准版本必须是 ${(STANDARDS[lang] || []).join('/')} 之一。` };
      }
      clean.std = v;
    }
    if (opts.static !== undefined && opts.static !== null) {
      if (typeof opts.static !== 'boolean') return { ok: false, message: 'compile_options 的 static 必须是布尔值。' };
      clean.static = opts.static;
    }
    if (Object.keys(clean).length > 0) out[lang] = clean;
  }
  return { ok: true, value: out };
}

function parse(raw) {
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw || '{}') : raw;
    return isPlainObject(v) ? v : {};
  } catch {
    return {};
  }
}

// 语言 + 题目选项 → 追加给编译器的 argv（顺序：优化等级 → 标准 → 静态链接）
// 未配置任何选项时返回空数组，判题行为与未引入本功能时完全一致。
function flagsFor(language, raw) {
  if (!SUPPORTED_LANGUAGES.includes(language)) return [];
  const all = parse(raw);
  const opts = all[language];
  if (!isPlainObject(opts)) return [];
  const flags = [];
  if (opts.optimize && OPTIMIZE_LEVELS.includes(opts.optimize)) flags.push(`-${opts.optimize}`);
  if (opts.std && (STANDARDS[language] || []).includes(opts.std)) flags.push(`-std=${opts.std}`);
  if (opts.static === true) flags.push('-static');
  return flags;
}

module.exports = { SUPPORTED_LANGUAGES, OPTIMIZE_LEVELS, STANDARDS, sanitize, parse, flagsFor };
