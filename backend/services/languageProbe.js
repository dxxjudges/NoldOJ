// services/languageProbe.js —— 语言矩阵自动检测（一期：本机探针）
//
// 设计边界（对齐路线图）：
//   - 只做「本机」检测：在服务器本机编译并运行 hello world，确认工具链真实可用；
//     评测机集群的语言清单交集留到二期（协议扩展：评测机上报语言+版本）。
//   - 探针为受信任的管理动作（language.manage），直接 spawn 本机编译器，不经沙箱内核；
//     沙箱只保护「用户代码」，而探针运行的是本模块内置的固定源码。
//   - 自动维护语义：auto=1 的行可被重检覆盖命令/启停；人工改过命令的行 auto=0，
//     重检只补版本，绝不覆盖人工配置。
//   - 历史提交的 language 是文本快照，不随语言行删除级联；只有「从未被提交引用」的
//     失效语言才会被物理删除，其余仅停用。
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const db = require('../database/db');
const { logInfo, logWarn } = require('../utils/logger');

const PROBE_MARKER = 'NOLDOJ_PROBE_OK';
const PROBE_TIMEOUT_MS = 20000;

// 内置候选矩阵：与 sandbox/executor.js 的 LANG_MAP 保持一致（一期只覆盖这 5 种）
const CANDIDATES = [
  {
    name: 'c',
    display_name: 'C',
    extension: '.c',
    compile_cmd: 'gcc -O2 -Wall -o "{exe}" "{src}"',
    run_cmd: '"{exe}"',
    run_unix: '{exe}',
    version_cmd: ['gcc', '--version'],
    source: '#include <stdio.h>\nint main(void){printf("' + PROBE_MARKER + '\\n");return 0;}\n'
  },
  {
    name: 'cpp',
    display_name: 'C++',
    extension: '.cpp',
    compile_cmd: 'g++ -O2 -Wall -std=c++17 -o "{exe}" "{src}"',
    run_cmd: '"{exe}"',
    run_unix: '{exe}',
    version_cmd: ['g++', '--version'],
    source: '#include <iostream>\nint main(){std::cout << "' + PROBE_MARKER + '" << std::endl;return 0;}\n'
  },
  {
    name: 'python3',
    display_name: 'Python 3',
    extension: '.py',
    compile_cmd: '',
    run_cmd: 'python "{src}"',
    run_unix: 'python3 "{src}"',
    version_cmd: process.platform === 'win32' ? ['python', '--version'] : ['python3', '--version'],
    source: 'print("' + PROBE_MARKER + '")\n'
  },
  {
    name: 'java',
    display_name: 'Java',
    extension: '.java',
    compile_cmd: 'javac "{src}" -d "{workdir}"',
    run_cmd: 'java -cp "{workdir}" Main',
    run_unix: 'java -cp "{workdir}" Main',
    version_cmd: ['javac', '--version'],
    source: 'public class Main{public static void main(String[] args){System.out.println("' + PROBE_MARKER + '");}}\n'
  },
  {
    name: 'javascript',
    display_name: 'JavaScript',
    extension: '.js',
    compile_cmd: '',
    run_cmd: 'node "{src}"',
    run_unix: 'node "{src}"',
    version_cmd: ['node', '--version'],
    source: 'console.log("' + PROBE_MARKER + '");\n'
  }
];

// 默认执行器：同步 spawn，20s 超时，捕获 stdout/stderr 文本。
// 测试通过 detect({ runner }) 注入替身，避免依赖真机工具链。
function defaultRunner(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    cwd: opts.cwd,
    timeout: PROBE_TIMEOUT_MS,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
    encoding: 'utf8'
  });
}

// 命令模板 → argv：与 executor._doCompile 相同的分词规则，避免引号/空格歧义
function tokenizeCommand(cmd) {
  const parts = String(cmd || '').match(/(?:[^\s"]+|"[^"]*")+/g) || [];
  return parts.map(p => p.replace(/^"|"$/g, '')).filter(Boolean);
}

// 从版本输出里取第一段形如 1.2 / 1.2.3 的版本号
function parseVersion(output) {
  const m = String(output || '').match(/\d+(?:\.\d+){1,3}/);
  return m ? m[0] : '';
}

function expandTemplate(template, vars) {
  return String(template || '')
    .replace('{src}', vars.src)
    .replace('{exe}', vars.exe)
    .replace('{workdir}', vars.workdir);
}

// 单个语言探针：写固定源码 → 编译（如有）→ 运行 → 校验输出标记
function probeCandidate(candidate, { runner = defaultRunner, tmpRoot } = {}) {
  const root = tmpRoot || os.tmpdir();
  const workdir = fs.mkdtempSync(path.join(root, `noldoj-langprobe-${candidate.name}-`));
  const src = path.join(workdir, `Main${candidate.extension}`);
  const exe = path.join(workdir, 'Main');
  const result = {
    name: candidate.name,
    display_name: candidate.display_name,
    extension: candidate.extension,
    compile_cmd: candidate.compile_cmd,
    run_cmd: candidate.run_cmd,
    version: '',
    available: false,
    compile_ok: false,
    run_ok: false,
    detail: ''
  };

  try {
    fs.writeFileSync(src, candidate.source, 'utf8');

    // 版本仅供参考，取不到不算失败（部分裁剪版工具链 --version 输出异常）
    try {
      const vRes = runner(candidate.version_cmd[0], candidate.version_cmd.slice(1), { cwd: workdir });
      result.version = parseVersion(`${vRes.stdout || ''}\n${vRes.stderr || ''}`);
    } catch {
      result.version = '';
    }

    const vars = { src, exe: process.platform === 'win32' ? `${exe}.exe` : exe, workdir };

    if (candidate.compile_cmd) {
      const tokens = tokenizeCommand(expandTemplate(candidate.compile_cmd, vars));
      if (tokens.length === 0) {
        result.detail = '编译命令为空';
        return result;
      }
      const compiled = safeRun(runner, tokens[0], tokens.slice(1), workdir);
      result.compile_ok = compiled.status === 0;
      if (!result.compile_ok) {
        result.detail = `编译失败: ${firstLine(compiled.stderr || compiled.stdout || compiled.error)}`;
        return result;
      }
    } else {
      result.compile_ok = true;
    }

    const runTemplate = process.platform === 'win32'
      ? candidate.run_cmd
      : (candidate.run_unix || candidate.run_cmd);
    const runTokens = tokenizeCommand(expandTemplate(runTemplate, vars));
    const ran = safeRun(runner, runTokens[0], runTokens.slice(1), workdir);
    const stdout = String(ran.stdout || '');
    result.run_ok = ran.status === 0 && stdout.includes(PROBE_MARKER);
    result.available = result.compile_ok && result.run_ok;
    if (!result.available) {
      result.detail = `运行未通过: ${firstLine(ran.stderr || ran.error || stdout) || '无输出'}`;
    }
    return result;
  } catch (e) {
    result.detail = `探针异常: ${e && e.message}`;
    return result;
  } finally {
    try { fs.rmSync(workdir, { recursive: true, force: true }); } catch { /* 临时目录清理失败不影响检测结论 */ }
  }
}

function safeRun(runner, cmd, args, cwd) {
  try {
    return runner(cmd, args, { cwd }) || {};
  } catch (e) {
    return { status: -1, error: e && e.message };
  }
}

function firstLine(text) {
  return String(text || '').split(/\r?\n/).find(l => l.trim()) || '';
}

function submissionRefCount(name) {
  try {
    return db.prepare('SELECT COUNT(*) AS c FROM submissions WHERE language = ?').get(name)?.c || 0;
  } catch {
    return 0;
  }
}

// 只算计划、不落库：给前端「影响范围 → 二次确认」使用
function buildPlan(results) {
  const rows = db.prepare('SELECT * FROM languages').all();
  const byName = new Map(rows.map(r => [r.name, r]));
  const plan = [];

  for (const r of results) {
    const row = byName.get(r.name);
    if (r.available) {
      if (!row) {
        plan.push({ action: 'add', name: r.name, display_name: r.display_name, version: r.version, message: '新增（本机检测可用）' });
      } else if (row.auto) {
        plan.push({ action: 'update', name: r.name, display_name: r.display_name, version: r.version, message: '刷新版本与命令' });
      } else {
        plan.push({ action: 'skip', name: r.name, display_name: row.display_name, version: r.version, message: '人工配置，仅补版本号' });
      }
      continue;
    }
    if (!row) continue;
    if (!row.auto) {
      plan.push({ action: 'skip', name: r.name, display_name: row.display_name, version: r.version, message: '本机未检出，但为人工配置，保持不变' });
      continue;
    }
    const refs = submissionRefCount(r.name);
    if (refs > 0) {
      plan.push({ action: 'disable', name: r.name, display_name: row.display_name, version: r.version, message: `本机未检出，已停用（保留 ${refs} 条历史提交）` });
    } else {
      plan.push({ action: 'remove', name: r.name, display_name: row.display_name, version: r.version, message: '本机未检出且无历史提交，删除' });
    }
  }
  return plan;
}

function applyPlan(plan, results) {
  const rowOf = name => db.prepare('SELECT * FROM languages WHERE name = ?').get(name);
  const byName = new Map(results.map(r => [r.name, r]));
  for (const item of plan) {
    const r = byName.get(item.name);
    const row = rowOf(item.name);
    if (item.action === 'add') {
      db.prepare(`INSERT INTO languages (name, display_name, compile_cmd, run_cmd, extension, is_enabled, version, auto, probed_at)
        VALUES (?, ?, ?, ?, ?, 1, ?, 1, datetime('now'))`)
        .run(r.name, r.display_name, r.compile_cmd, r.run_cmd, r.extension, r.version || '');
    } else if (item.action === 'update' && row) {
      db.prepare(`UPDATE languages SET display_name = ?, compile_cmd = ?, run_cmd = ?, extension = ?,
        is_enabled = 1, version = ?, auto = 1, probed_at = datetime('now') WHERE id = ?`)
        .run(r.display_name, r.compile_cmd, r.run_cmd, r.extension, r.version || '', row.id);
    } else if (item.action === 'skip' && row) {
      db.prepare("UPDATE languages SET version = ?, probed_at = datetime('now') WHERE id = ?")
        .run(r.version || row.version || '', row.id);
    } else if (item.action === 'disable' && row) {
      db.prepare("UPDATE languages SET is_enabled = 0, probed_at = datetime('now') WHERE id = ?").run(row.id);
    } else if (item.action === 'remove' && row) {
      db.prepare('DELETE FROM languages WHERE id = ?').run(row.id);
    }
  }
}

// 检测入口：dry-run（apply=false）只返回影响范围；apply=true 才落库
function detect({ runner = defaultRunner, candidates = CANDIDATES, apply = false, tmpRoot } = {}) {
  const results = candidates.map(c => probeCandidate(c, { runner, tmpRoot }));
  const plan = buildPlan(results);
  if (apply) applyPlan(plan, results);
  return { results, plan, applied: !!apply };
}

// 首次启动自动检测：仅当所有语言都还没有 probed_at（从未检测过）时执行一次。
// 延迟执行且不阻塞启动流程；失败只记警告，绝不阻断服务。
function autoDetectOnStartup() {
  if (process.env.NOLDOJ_SKIP_LANG_PROBE === '1') return;
  try {
    const row = db.prepare('SELECT MAX(probed_at) AS last FROM languages').get();
    if (row && row.last) return;
  } catch {
    return;
  }
  const timer = setTimeout(() => {
    try {
      const { plan } = detect({ apply: true });
      logInfo('LANG', `首次语言检测完成：${plan.map(p => `${p.name}:${p.action}`).join(', ') || '无候选'}`);
    } catch (e) {
      logWarn('LANG', `首次语言检测失败: ${e && e.message}`);
    }
  }, 5000);
  timer.unref?.();
}

module.exports = {
  PROBE_MARKER,
  CANDIDATES,
  defaultRunner,
  tokenizeCommand,
  parseVersion,
  probeCandidate,
  buildPlan,
  detect,
  autoDetectOnStartup
};
