// frontend/js/problem-ide.js —— 题目详情页侧边 IDE 工作台（边读题、边写代码、一键测样例、直接提交评测）
/* global CodeMirror, statusColor, statusText */

const SIDE_IDE_PREF_KEY = 'NoldOJ_problem_side_ide';
const SIDE_IDE_RATIO_KEY = 'NoldOJ_problem_ide_ratio';
const SIDE_IDE_LANG_PREFIX = 'NoldOJ_side_ide_lang_';
const SIDE_IDE_DRAFT_PREFIX = 'NoldOJ_side_ide_draft_';

const SIDE_IDE_LANG_MODES = {
  c: 'text/x-csrc',
  cpp: 'text/x-c++src',
  python3: 'text/x-python',
  java: 'text/x-java',
  javascript: 'javascript'
};

const SIDE_IDE_DEFAULT_FILENAMES = {
  c: 'main.c',
  cpp: 'main.cpp',
  python3: 'main.py',
  java: 'Main.java',
  javascript: 'main.js'
};

const SIDE_IDE_TEMPLATES = {
  cpp: `#include <bits/stdc++.h>
using namespace std;

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);

    return 0;
}
`,
  c: `#include <stdio.h>

int main(void) {

    return 0;
}
`,
  python3: `import sys

def main():
    data = sys.stdin.read().split()
    if not data:
        return

if __name__ == '__main__':
    main()
`,
  java: `import java.io.*;
import java.util.*;

public class Main {
    public static void main(String[] args) throws Exception {
        BufferedReader br = new BufferedReader(new InputStreamReader(System.in));
        String line = br.readLine();
        if (line != null) {
            System.out.println(line);
        }
    }
}
`,
  javascript: `'use strict';
const fs = require('fs');
const input = fs.readFileSync(0, 'utf8').trim();
`
};

const sideIdeState = {
  initialized: false,
  open: false,
  problem: null,
  samples: [],
  contestId: null,
  vcId: null,
  homeworkId: null,
  homeworkQId: null,
  languages: [],
  currentLang: 'cpp',
  fileTabs: [],
  activeTabIndex: 0,
  editor: null,
  fallbackTextarea: null,
  activeSampleIndex: null,
  drawerTab: 'input',
  drawerCollapsed: false,
  isRunning: false,
  isSubmitting: false,
  submitPollSeq: 0,
  saveTimer: null,
  themeObserver: null,
  leftRatio: 48
};

// ── 纯工具函数（亦供单元测试覆盖）──

function sideIdeDefaultFilename(lang) {
  return SIDE_IDE_DEFAULT_FILENAMES[lang] || 'main.txt';
}

function sideIdeBuildTemplate(lang) {
  return SIDE_IDE_TEMPLATES[lang] || '';
}

function sideIdeParseAllowedLanguages(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map(x => String(x || '').trim()).filter(Boolean);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map(x => String(x || '').trim()).filter(Boolean);
      }
    } catch {
      return trimmed.split(',').map(x => x.trim()).filter(Boolean);
    }
  }
  return [];
}

function sideIdeNormalizeOutput(text) {
  return String(text ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n+$/g, '');
}

function sideIdeCompareSampleOutput(actual, expected) {
  const rawActual = String(actual ?? '').replace(/\r\n/g, '\n');
  const rawExpected = String(expected ?? '').replace(/\r\n/g, '\n');
  if (rawActual === rawExpected) {
    return { matched: true, exact: true };
  }
  const normActual = sideIdeNormalizeOutput(rawActual);
  const normExpected = sideIdeNormalizeOutput(rawExpected);
  return {
    matched: normActual === normExpected,
    exact: false
  };
}

function sideIdeDraftKey(problemId, lang) {
  return `${SIDE_IDE_DRAFT_PREFIX}p${problemId}_${lang}`;
}

function sideIdeClampRatio(ratio) {
  const n = Number(ratio);
  if (!Number.isFinite(n)) return 48;
  return Math.max(30, Math.min(70, Math.round(n * 10) / 10));
}

function sideIdeIsDark() {
  return document.documentElement.classList.contains('dark');
}

// ── 编辑器读写与草稿自动保存 ──

function sideIdeGetEditorValue() {
  if (sideIdeState.editor) return sideIdeState.editor.getValue();
  if (sideIdeState.fallbackTextarea) return sideIdeState.fallbackTextarea.value;
  return '';
}

function sideIdeSetEditorValue(val) {
  const text = String(val ?? '');
  if (sideIdeState.editor) {
    if (sideIdeState.editor.getValue() !== text) {
      sideIdeState.editor.setValue(text);
    }
  } else if (sideIdeState.fallbackTextarea) {
    sideIdeState.fallbackTextarea.value = text;
  }
}

function sideIdeRefreshEditor() {
  if (sideIdeState.editor) {
    setTimeout(() => {
      if (sideIdeState.editor) sideIdeState.editor.refresh();
    }, 30);
  }
}

function sideIdeSaveCurrentTabToMemory() {
  const tab = sideIdeState.fileTabs[sideIdeState.activeTabIndex];
  if (tab) {
    tab.content = sideIdeGetEditorValue();
  }
}

function sideIdePersistDraftNow() {
  if (!sideIdeState.problem) return;
  sideIdeSaveCurrentTabToMemory();
  const key = sideIdeDraftKey(sideIdeState.problem.id, sideIdeState.currentLang);
  try {
    localStorage.setItem(key, JSON.stringify({
      files: sideIdeState.fileTabs,
      activeIndex: sideIdeState.activeTabIndex,
      updatedAt: Date.now()
    }));
    const badge = document.getElementById('sideIdeSaveStatus');
    if (badge) {
      badge.textContent = '草稿已自动保存';
      badge.classList.remove('opacity-0');
    }
  } catch {}
}

function sideIdeScheduleDraftSave() {
  if (sideIdeState.saveTimer) clearTimeout(sideIdeState.saveTimer);
  sideIdeState.saveTimer = setTimeout(() => {
    sideIdePersistDraftNow();
  }, 350);
}

function sideIdeLoadDraftForLang(lang) {
  const fallback = [{ filename: sideIdeDefaultFilename(lang), content: '' }];
  if (!sideIdeState.problem) return { files: fallback, activeIndex: 0 };
  const key = sideIdeDraftKey(sideIdeState.problem.id, lang);
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return { files: fallback, activeIndex: 0 };
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.files) && parsed.files.length > 0) {
      const files = parsed.files.map(f => ({
        filename: String(f.filename || sideIdeDefaultFilename(lang)).slice(0, 64),
        content: String(f.content ?? '')
      }));
      const idx = Math.max(0, Math.min(files.length - 1, parseInt(parsed.activeIndex, 10) || 0));
      return { files, activeIndex: idx };
    }
  } catch {}
  return { files: fallback, activeIndex: 0 };
}

// ── 多文件标签渲染与操作 ──

function sideIdeRenderFileTabs() {
  const bar = document.getElementById('sideIdeFileTabs');
  if (!bar) return;
  bar.innerHTML = sideIdeState.fileTabs.map((f, i) => `
    <div role="tab" aria-selected="${i === sideIdeState.activeTabIndex ? 'true' : 'false'}" tabindex="0"
      class="side-ide-file-tab ${i === sideIdeState.activeTabIndex ? 'active' : ''} px-2.5 py-1 rounded-t-lg text-xs font-mono font-medium flex items-center gap-1.5 cursor-pointer select-none"
      onclick="sideIdeSwitchFileTab(${i})">
      <span ondblclick="event.stopPropagation();sideIdeRenameFileTab(${i})" title="双击重命名">${escapeHtml(f.filename)}</span>
      ${sideIdeState.fileTabs.length > 1 ? `<button type="button" onclick="event.stopPropagation();sideIdeRemoveFileTab(${i})" aria-label="删除文件 ${escapeHtml(f.filename)}" class="opacity-70 hover:opacity-100 hover:text-red-400 leading-none" title="删除">×</button>` : ''}
    </div>
  `).join('') + `
    <button type="button" onclick="sideIdeAddFileTab()" aria-label="添加源文件" class="px-2 py-1 text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-900/30 rounded-t-lg transition" title="添加多文件">+</button>
  `;
}

function sideIdeSwitchFileTab(idx) {
  if (idx < 0 || idx >= sideIdeState.fileTabs.length) return;
  sideIdeSaveCurrentTabToMemory();
  sideIdeState.activeTabIndex = idx;
  sideIdeSetEditorValue(sideIdeState.fileTabs[idx].content);
  sideIdeRenderFileTabs();
  sideIdePersistDraftNow();
}

async function sideIdeAddFileTab() {
  const base = sideIdeDefaultFilename(sideIdeState.currentLang);
  const suggested = base.replace(/(\.\w+)$/, '_2$1');
  const name = await showInputModal({ title: '新建文件', label: '请输入新文件名', value: suggested });
  if (!name) return;
  const clean = name.trim();
  if (!clean) return;
  if (sideIdeState.fileTabs.some(f => f.filename === clean)) {
    showToast('文件名已存在', 'error');
    return;
  }
  sideIdeSaveCurrentTabToMemory();
  sideIdeState.fileTabs.push({ filename: clean, content: '' });
  sideIdeState.activeTabIndex = sideIdeState.fileTabs.length - 1;
  sideIdeSetEditorValue('');
  sideIdeRenderFileTabs();
  sideIdePersistDraftNow();
}

function sideIdeRemoveFileTab(idx) {
  if (sideIdeState.fileTabs.length <= 1) {
    showToast('至少保留一个源文件', 'error');
    return;
  }
  sideIdeSaveCurrentTabToMemory();
  sideIdeState.fileTabs.splice(idx, 1);
  if (sideIdeState.activeTabIndex >= sideIdeState.fileTabs.length) {
    sideIdeState.activeTabIndex = sideIdeState.fileTabs.length - 1;
  }
  sideIdeSetEditorValue(sideIdeState.fileTabs[sideIdeState.activeTabIndex].content);
  sideIdeRenderFileTabs();
  sideIdePersistDraftNow();
}

async function sideIdeRenameFileTab(idx) {
  const tab = sideIdeState.fileTabs[idx];
  if (!tab) return;
  const name = await showInputModal({ title: '重命名文件', label: '请输入新文件名', value: tab.filename });
  if (!name) return;
  const clean = name.trim();
  if (!clean) return;
  if (sideIdeState.fileTabs.some((f, i) => i !== idx && f.filename === clean)) {
    showToast('文件名已存在', 'error');
    return;
  }
  tab.filename = clean;
  sideIdeRenderFileTabs();
  sideIdePersistDraftNow();
}

function sideIdeChangeLang() {
  const sel = document.getElementById('sideIdeLang');
  if (!sel) return;
  const nextLang = sel.value;
  if (!nextLang || nextLang === sideIdeState.currentLang) return;

  sideIdePersistDraftNow();
  sideIdeState.currentLang = nextLang;
  if (sideIdeState.problem) {
    try { localStorage.setItem(`${SIDE_IDE_LANG_PREFIX}${sideIdeState.problem.id}`, nextLang); } catch {}
  }

  const draft = sideIdeLoadDraftForLang(nextLang);
  sideIdeState.fileTabs = draft.files;
  sideIdeState.activeTabIndex = draft.activeIndex;
  sideIdeSetEditorValue(draft.files[draft.activeIndex].content);
  if (sideIdeState.editor) {
    sideIdeState.editor.setOption('mode', SIDE_IDE_LANG_MODES[nextLang] || 'text/plain');
  }
  sideIdeRenderFileTabs();
  sideIdeRefreshEditor();
}

function sideIdeInsertTemplate() {
  const tpl = sideIdeBuildTemplate(sideIdeState.currentLang);
  if (!tpl) {
    showToast('当前语言暂无内置模板', 'info');
    return;
  }
  const cur = sideIdeGetEditorValue();
  if (cur.trim() && !confirm('当前编辑器已有代码，确定用模板覆盖当前文件吗？')) {
    return;
  }
  sideIdeSetEditorValue(tpl);
  sideIdePersistDraftNow();
  if (sideIdeState.editor) sideIdeState.editor.focus();
}

function sideIdeClearCode() {
  const cur = sideIdeGetEditorValue();
  if (cur.trim() && !confirm('确定清空当前文件代码吗？')) {
    return;
  }
  sideIdeSetEditorValue('');
  sideIdePersistDraftNow();
  if (sideIdeState.editor) sideIdeState.editor.focus();
}

// ── 底部抽屉与样例管理 ──

function sideIdeSwitchDrawerTab(tab) {
  sideIdeState.drawerTab = tab;
  if (sideIdeState.drawerCollapsed) {
    sideIdeToggleDrawerCollapse(false);
  }
  ['input', 'output', 'submit'].forEach(t => {
    const btn = document.getElementById(`sideIdeTab-${t}`);
    const panel = document.getElementById(`sideIdePanel-${t}`);
    const active = t === tab;
    if (btn) {
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      btn.className = active
        ? 'px-3 py-1.5 text-xs font-semibold rounded-lg bg-indigo-600 text-white transition'
        : 'px-3 py-1.5 text-xs font-medium rounded-lg text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 transition';
    }
    if (panel) {
      panel.classList.toggle('hidden', !active);
    }
  });
}

function sideIdeToggleDrawerCollapse(forceCollapsed) {
  const next = typeof forceCollapsed === 'boolean' ? forceCollapsed : !sideIdeState.drawerCollapsed;
  sideIdeState.drawerCollapsed = next;
  const body = document.getElementById('sideIdeDrawerBody');
  const icon = document.getElementById('sideIdeDrawerToggleBtn');
  if (body) body.classList.toggle('hidden', next);
  if (icon) {
    icon.textContent = next ? '▲ 展开面板' : '▼ 收起';
    icon.setAttribute('aria-expanded', next ? 'false' : 'true');
  }
  sideIdeRefreshEditor();
}

function sideIdeUpdateSampleBadge() {
  const badge = document.getElementById('sideIdeSampleMatchBadge');
  if (!badge) return;
  if (sideIdeState.activeSampleIndex !== null && sideIdeState.samples[sideIdeState.activeSampleIndex]) {
    badge.textContent = `对比样例 #${sideIdeState.activeSampleIndex + 1}`;
    badge.className = 'text-[11px] px-2 py-0.5 rounded-full bg-indigo-50 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300 font-medium';
  } else {
    badge.textContent = '自定义输入';
    badge.className = 'text-[11px] px-2 py-0.5 rounded-full bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400';
  }
  document.querySelectorAll('[data-side-sample-btn]').forEach(btn => {
    const idx = parseInt(btn.getAttribute('data-side-sample-btn'), 10);
    const active = idx === sideIdeState.activeSampleIndex;
    btn.className = active
      ? 'px-2 py-0.5 text-xs rounded-md bg-indigo-600 text-white font-medium transition'
      : 'px-2 py-0.5 text-xs rounded-md bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300 hover:bg-indigo-50 dark:hover:bg-indigo-900/30 transition';
  });
}

function sideIdeSelectSample(idx) {
  const sample = sideIdeState.samples[idx];
  if (!sample) return;
  sideIdeState.activeSampleIndex = idx;
  const ta = document.getElementById('sideIdeStdin');
  if (ta) ta.value = sample.input || '';
  sideIdeUpdateSampleBadge();
}

function sideIdeClearStdin() {
  sideIdeState.activeSampleIndex = null;
  const ta = document.getElementById('sideIdeStdin');
  if (ta) ta.value = '';
  sideIdeUpdateSampleBadge();
}

function sideIdeOnStdinInput() {
  const ta = document.getElementById('sideIdeStdin');
  if (!ta) return;
  const val = ta.value;
  const matchedIdx = sideIdeState.samples.findIndex(s => (s.input || '') === val);
  sideIdeState.activeSampleIndex = matchedIdx >= 0 ? matchedIdx : null;
  sideIdeUpdateSampleBadge();
}

function loadSampleIntoSideIde(sampleIdx, autoRun) {
  if (!sideIdeState.initialized) return;
  if (!sideIdeState.open) {
    toggleProblemSideIde(true);
  }
  sideIdeSelectSample(sampleIdx);
  if (autoRun) {
    sideIdeRunCode();
  } else {
    sideIdeSwitchDrawerTab('input');
    showToast(`已将样例 #${sampleIdx + 1} 填入侧边 IDE 输入框`, 'info');
  }
  const pane = document.getElementById('sideIdePane');
  if (pane && window.innerWidth < 1024) {
    pane.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

// ── 在线运行调试（复用 /api/v1/ide/review + /api/v1/ide/run）──

async function sideIdeExecuteOnce(language, sourceCode, stdin, onStage) {
  const createRes = await apiCall('POST', '/ide/run', { language, source_code: sourceCode, stdin });
  const runId = createRes.run_id;
  const statusTexts = {
    pending: '等待中...',
    pending_review: '审查中...',
    compiling: '编译中...',
    running: '运行中...'
  };
  if (onStage) onStage('编译中...');
  for (let attempts = 0; attempts < 120; attempts++) {
    await new Promise(r => setTimeout(r, 400));
    const data = await apiCall('GET', `/ide/run/${runId}`);
    if (!['pending', 'pending_review', 'compiling', 'running'].includes(data.status)) {
      return data;
    }
    if (onStage) onStage(statusTexts[data.status] || data.status);
  }
  throw new Error('等待运行结果超时，请稍后重试');
}

function sideIdeSetRunButtonsBusy(busy, label) {
  const runBtn = document.getElementById('sideIdeRunBtn');
  const allBtn = document.getElementById('sideIdeRunAllBtn');
  if (runBtn) {
    runBtn.disabled = busy;
    runBtn.innerHTML = busy
      ? `<span class="inline-block w-3.5 h-3.5 border-2 border-white/40 border-t-white rounded-full animate-spin"></span><span>${escapeHtml(label || '运行中...')}</span>`
      : '<span>▶ 运行调试</span>';
  }
  if (allBtn) {
    allBtn.disabled = busy;
  }
}

async function sideIdeRunCode() {
  if (sideIdeState.isRunning) return;
  if (!getToken()) {
    showToast('请先登录后再运行调试代码', 'warning');
    return;
  }
  sideIdeSaveCurrentTabToMemory();
  const sourceCode = sideIdeGetEditorValue();
  if (!sourceCode.trim()) {
    showToast('请先输入源代码', 'warning');
    return;
  }

  sideIdeState.isRunning = true;
  sideIdeSwitchDrawerTab('output');
  const outBox = document.getElementById('sideIdeOutputArea');
  const metaBox = document.getElementById('sideIdeRunMeta');
  if (metaBox) metaBox.innerHTML = '';
  if (outBox) {
    outBox.innerHTML = '<div class="text-xs text-gray-400 font-mono p-3">代码安全审查中...</div>';
  }
  sideIdeSetRunButtonsBusy(true, '审查中...');

  const language = sideIdeState.currentLang;
  const stdin = document.getElementById('sideIdeStdin')?.value || '';
  const sampleIdx = sideIdeState.activeSampleIndex;
  const activeSample = sampleIdx !== null ? sideIdeState.samples[sampleIdx] : null;

  try {
    const reviewRes = await apiCall('POST', '/ide/review', { language, source_code: sourceCode });
    if (!reviewRes.safe) {
      if (outBox) {
        outBox.innerHTML = `<pre class="bg-gray-900 text-red-400 p-3 rounded-xl font-mono text-xs overflow-auto whitespace-pre-wrap">安全审查未通过: ${escapeHtml(reviewRes.reason || '检测到高危行为')}</pre>`;
      }
      return;
    }

    const data = await sideIdeExecuteOnce(language, sourceCode, stdin, stage => {
      sideIdeSetRunButtonsBusy(true, stage);
      if (outBox) {
        outBox.innerHTML = `<div class="text-xs text-gray-400 font-mono p-3">${escapeHtml(stage)}</div>`;
      }
    });

    if (metaBox) {
      metaBox.innerHTML = `
        <span>退出码: <b>${escapeHtml(data.exit_code)}</b></span>
        <span>耗时: <b>${escapeHtml(data.time_used ?? 0)}ms</b></span>
        <span>内存: <b>${escapeHtml(data.memory_used ?? 0)}KB</b></span>
      `;
    }

    let compareHtml = '';
    if (data.status === 'compile_error') {
      const msg = data.compile_output || data.stderr || '编译错误';
      if (outBox) {
        outBox.innerHTML = `<pre class="bg-gray-900 text-red-400 p-3 rounded-xl font-mono text-xs overflow-auto whitespace-pre-wrap">编译错误:\n${escapeHtml(msg)}</pre>`;
      }
      return;
    }

    if (data.status === 'accepted' && activeSample && activeSample.output) {
      const cmp = sideIdeCompareSampleOutput(data.stdout || '', activeSample.output);
      if (cmp.matched) {
        compareHtml = `
          <div class="mb-2 px-3 py-1.5 rounded-lg text-xs font-medium bg-green-50 dark:bg-green-900/30 text-green-700 dark:text-green-300 border border-green-200 dark:border-green-800">
            ✓ 与样例 #${sampleIdx + 1} 期望输出一致${cmp.exact ? '' : '（忽略行末空白与末尾换行）'}
          </div>
        `;
      } else {
        compareHtml = `
          <div class="mb-2 p-2.5 rounded-lg text-xs bg-amber-50 dark:bg-amber-900/20 text-amber-800 dark:text-amber-200 border border-amber-200 dark:border-amber-800 space-y-2">
            <div class="font-semibold">✗ 与样例 #${sampleIdx + 1} 期望输出不一致</div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <div>
                <div class="text-[11px] opacity-80 mb-0.5">期望输出</div>
                <pre class="bg-gray-900 text-green-300 p-2 rounded-lg font-mono text-xs overflow-auto max-h-28 whitespace-pre-wrap">${escapeHtml(activeSample.output)}</pre>
              </div>
              <div>
                <div class="text-[11px] opacity-80 mb-0.5">实际输出</div>
                <pre class="bg-gray-900 text-amber-300 p-2 rounded-lg font-mono text-xs overflow-auto max-h-28 whitespace-pre-wrap">${escapeHtml(data.stdout || '（无输出）')}</pre>
              </div>
            </div>
          </div>
        `;
      }
    }

    let textColor = 'text-green-400';
    let bodyText = '';
    if (data.status === 'accepted') {
      bodyText = data.stdout || '程序执行成功（无输出）';
      if (data.stderr) bodyText += `\n\n[标准错误]\n${data.stderr}`;
      if (data.exit_code !== 0) textColor = 'text-yellow-400';
    } else {
      bodyText = data.stderr || `运行异常 (${data.status})`;
      if (data.exit_code !== undefined && data.exit_code !== -1) {
        bodyText += `\n退出码: ${data.exit_code}`;
      }
      textColor = 'text-red-400';
    }

    if (outBox) {
      outBox.innerHTML = `${compareHtml}<pre class="bg-gray-900 ${textColor} p-3 rounded-xl font-mono text-xs overflow-auto whitespace-pre-wrap">${escapeHtml(bodyText)}</pre>`;
    }
  } catch (err) {
    if (outBox) {
      outBox.innerHTML = `<pre class="bg-gray-900 text-red-400 p-3 rounded-xl font-mono text-xs overflow-auto whitespace-pre-wrap">错误: ${escapeHtml(err.message || '运行失败')}</pre>`;
    }
  } finally {
    sideIdeState.isRunning = false;
    sideIdeSetRunButtonsBusy(false);
  }
}

async function sideIdeRunAllSamples() {
  if (sideIdeState.isRunning) return;
  if (!sideIdeState.samples.length) {
    showToast('当前题目没有样例数据', 'info');
    return;
  }
  if (!getToken()) {
    showToast('请先登录后再测试样例', 'warning');
    return;
  }
  sideIdeSaveCurrentTabToMemory();
  const sourceCode = sideIdeGetEditorValue();
  if (!sourceCode.trim()) {
    showToast('请先输入源代码', 'warning');
    return;
  }

  sideIdeState.isRunning = true;
  sideIdeSwitchDrawerTab('output');
  const outBox = document.getElementById('sideIdeOutputArea');
  const metaBox = document.getElementById('sideIdeRunMeta');
  if (metaBox) metaBox.innerHTML = '';

  const language = sideIdeState.currentLang;
  const maxSamples = Math.min(sideIdeState.samples.length, 10);
  const results = [];

  const renderProgress = (summaryText) => {
    if (!outBox) return;
    const rows = results.map(r => {
      const badgeCls = r.passed
        ? 'bg-green-100 dark:bg-green-900/40 text-green-700 dark:text-green-300'
        : 'bg-red-100 dark:bg-red-900/40 text-red-700 dark:text-red-300';
      return `
        <div class="p-2.5 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/40 space-y-1.5">
          <div class="flex items-center justify-between gap-2 text-xs">
            <div class="flex items-center gap-2">
              <span class="font-semibold text-gray-800 dark:text-gray-200">样例 #${r.index + 1}</span>
              <span class="px-2 py-0.5 rounded-full text-[11px] font-medium ${badgeCls}">${escapeHtml(r.label)}</span>
            </div>
            <span class="text-[11px] text-gray-500 dark:text-gray-400">${r.timeUsed != null ? `${escapeHtml(r.timeUsed)}ms / ${escapeHtml(r.memUsed || 0)}KB` : ''}</span>
          </div>
          ${r.detailHtml || ''}
        </div>
      `;
    }).join('');
    outBox.innerHTML = `
      <div class="text-xs font-medium text-gray-700 dark:text-gray-300 mb-2">${escapeHtml(summaryText)}</div>
      <div class="space-y-2">${rows}</div>
    `;
  };

  try {
    sideIdeSetRunButtonsBusy(true, '审查中...');
    renderProgress('正在进行代码安全审查...');
    const reviewRes = await apiCall('POST', '/ide/review', { language, source_code: sourceCode });
    if (!reviewRes.safe) {
      if (outBox) {
        outBox.innerHTML = `<pre class="bg-gray-900 text-red-400 p-3 rounded-xl font-mono text-xs overflow-auto whitespace-pre-wrap">安全审查未通过: ${escapeHtml(reviewRes.reason || '检测到高危行为')}</pre>`;
      }
      return;
    }

    let passedCount = 0;
    for (let i = 0; i < maxSamples; i++) {
      const s = sideIdeState.samples[i];
      sideIdeSetRunButtonsBusy(true, `样例 ${i + 1}/${maxSamples}`);
      renderProgress(`正在测试样例 #${i + 1} / ${maxSamples}...`);

      const data = await sideIdeExecuteOnce(language, sourceCode, s.input || '');
      if (data.status === 'compile_error') {
        const msg = data.compile_output || data.stderr || '编译错误';
        results.push({
          index: i,
          passed: false,
          label: '编译错误',
          timeUsed: data.time_used,
          memUsed: data.memory_used,
          detailHtml: `<pre class="bg-gray-900 text-red-400 p-2 rounded-lg font-mono text-[11px] overflow-auto max-h-32 whitespace-pre-wrap">${escapeHtml(msg)}</pre>`
        });
        renderProgress(`编译失败，已终止后续样例测试`);
        return;
      }

      if (data.status === 'accepted') {
        if (s.output) {
          const cmp = sideIdeCompareSampleOutput(data.stdout || '', s.output);
          if (cmp.matched) {
            passedCount++;
            results.push({
              index: i,
              passed: true,
              label: '✓ 通过',
              timeUsed: data.time_used,
              memUsed: data.memory_used
            });
          } else {
            results.push({
              index: i,
              passed: false,
              label: '✗ 输出不一致',
              timeUsed: data.time_used,
              memUsed: data.memory_used,
              detailHtml: `
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <div>
                    <div class="text-[11px] text-gray-500 mb-0.5">期望输出</div>
                    <pre class="bg-gray-900 text-green-300 p-2 rounded-lg font-mono text-[11px] overflow-auto max-h-24 whitespace-pre-wrap">${escapeHtml(s.output)}</pre>
                  </div>
                  <div>
                    <div class="text-[11px] text-gray-500 mb-0.5">实际输出</div>
                    <pre class="bg-gray-900 text-amber-300 p-2 rounded-lg font-mono text-[11px] overflow-auto max-h-24 whitespace-pre-wrap">${escapeHtml(data.stdout || '（无输出）')}</pre>
                  </div>
                </div>
              `
            });
          }
        } else {
          passedCount++;
          results.push({
            index: i,
            passed: true,
            label: '✓ 已运行',
            timeUsed: data.time_used,
            memUsed: data.memory_used,
            detailHtml: `<pre class="bg-gray-900 text-green-300 p-2 rounded-lg font-mono text-[11px] overflow-auto max-h-24 whitespace-pre-wrap">${escapeHtml(data.stdout || '（无输出）')}</pre>`
          });
        }
      } else {
        results.push({
          index: i,
          passed: false,
          label: statusText(data.status),
          timeUsed: data.time_used,
          memUsed: data.memory_used,
          detailHtml: `<pre class="bg-gray-900 text-red-400 p-2 rounded-lg font-mono text-[11px] overflow-auto max-h-24 whitespace-pre-wrap">${escapeHtml(data.stderr || `退出码: ${data.exit_code}`)}</pre>`
        });
      }
    }

    const suffix = sideIdeState.samples.length > maxSamples ? `（仅展示前 ${maxSamples} 组）` : '';
    renderProgress(`样例自测完成：${passedCount} / ${maxSamples} 通过${suffix}`);
  } catch (err) {
    renderProgress(`样例自测中断：${err.message || '请求失败'}`);
  } finally {
    sideIdeState.isRunning = false;
    sideIdeSetRunButtonsBusy(false);
  }
}

// ── 直接提交评测与实时结果回显 ──

function sideIdeRenderSubmissionStatus(sub, linkHref) {
  const box = document.getElementById('sideIdeSubmitArea');
  if (!box) return;
  const details = Array.isArray(sub.details) ? sub.details : [];
  const pills = details.length > 0
    ? `<div class="flex flex-wrap gap-1.5 mt-2">${details.map((d, idx) => `
        <span class="px-2 py-0.5 rounded-md text-[11px] font-mono ${statusColor(d.status)}" title="测试点 #${idx + 1}: ${escapeHtml(statusText(d.status))} (${escapeHtml(d.time_used ?? 0)}ms / ${escapeHtml(d.memory_used ?? 0)}KB)">
          #${idx + 1} ${escapeHtml(statusText(d.status))}
        </span>
      `).join('')}</div>`
    : '';

  const compileBox = sub.compile_output
    ? `<pre class="mt-2 bg-gray-900 text-red-400 p-2.5 rounded-xl font-mono text-xs overflow-auto max-h-36 whitespace-pre-wrap">${escapeHtml(sub.compile_output)}</pre>`
    : '';

  box.innerHTML = `
    <div class="p-3 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-900/40 space-y-2">
      <div class="flex items-center justify-between gap-2 flex-wrap">
        <div class="flex items-center gap-2">
          <span class="text-xs font-semibold text-gray-800 dark:text-gray-200">提交 #${escapeHtml(sub.id)}</span>
          <span class="px-2.5 py-0.5 rounded-full text-xs font-semibold ${statusColor(sub.status)}">${escapeHtml(statusText(sub.status))}</span>
        </div>
        <a href="${escapeHtml(linkHref)}" target="_blank" rel="noopener" class="text-xs text-indigo-600 dark:text-indigo-400 hover:underline font-medium">查看完整详情 ↗</a>
      </div>
      <div class="flex items-center gap-4 text-xs text-gray-600 dark:text-gray-400 flex-wrap">
        <span>得分: <b class="text-gray-900 dark:text-white">${escapeHtml(sub.score ?? 0)}</b></span>
        <span>耗时: <b class="text-gray-900 dark:text-white">${escapeHtml(sub.time_used ?? 0)}ms</b></span>
        <span>内存: <b class="text-gray-900 dark:text-white">${escapeHtml(sub.memory_used ?? 0)}KB</b></span>
        <span>语言: <b>${escapeHtml(sub.language || sideIdeState.currentLang)}</b></span>
      </div>
      ${pills}
      ${compileBox}
    </div>
  `;
}

async function sideIdeSubmitCode() {
  if (sideIdeState.isSubmitting || !sideIdeState.problem) return;
  if (!getToken()) {
    showToast('请先登录后再提交代码', 'warning');
    return;
  }

  sideIdeSaveCurrentTabToMemory();
  const hasAnyCode = sideIdeState.fileTabs.some(f => String(f.content || '').trim().length > 0);
  if (!hasAnyCode) {
    showToast('请先编写代码后再提交', 'warning');
    return;
  }

  sideIdeState.isSubmitting = true;
  const submitBtn = document.getElementById('sideIdeSubmitBtn');
  if (submitBtn) {
    submitBtn.disabled = true;
    submitBtn.textContent = '提交中...';
  }
  sideIdeSwitchDrawerTab('submit');

  const box = document.getElementById('sideIdeSubmitArea');
  if (box) {
    box.innerHTML = '<div class="text-xs text-gray-400 p-3">正在提交代码到评测队列...</div>';
  }

  const pollSeq = ++sideIdeState.submitPollSeq;

  try {
    const payload = {
      problem_id: parseInt(sideIdeState.problem.id, 10),
      language: sideIdeState.currentLang,
      files: sideIdeState.fileTabs.map(f => ({ filename: f.filename, content: f.content }))
    };
    if (sideIdeState.vcId) {
      payload.virtual_contest_id = parseInt(sideIdeState.vcId, 10);
    } else if (sideIdeState.contestId) {
      payload.contest_id = parseInt(sideIdeState.contestId, 10);
    }
    if (sideIdeState.homeworkId) {
      payload.homework_id = parseInt(sideIdeState.homeworkId, 10);
      payload.homework_question_id = parseInt(sideIdeState.homeworkQId, 10);
    }

    const created = await apiCall('POST', '/submissions', payload);
    const sid = created.submission_id;
    const linkHref = sideIdeState.homeworkId
      ? `/pages/submission.html?id=${sid}&hw=${encodeURIComponent(sideIdeState.homeworkId)}`
      : `/pages/submission.html?id=${sid}`;

    sideIdeRenderSubmissionStatus({
      id: sid,
      status: 'pending',
      score: 0,
      time_used: 0,
      memory_used: 0,
      language: sideIdeState.currentLang
    }, linkHref);

    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = '提交评测';
    }
    sideIdeState.isSubmitting = false;

    const terminal = new Set([
      'accepted', 'wrong_answer', 'time_limit_exceeded',
      'memory_limit_exceeded', 'runtime_error', 'compile_error', 'system_error'
    ]);

    for (let i = 0; i < 120; i++) {
      if (pollSeq !== sideIdeState.submitPollSeq) return;
      await new Promise(r => setTimeout(r, 700));
      if (pollSeq !== sideIdeState.submitPollSeq) return;
      try {
        const sub = await apiCall('GET', `/submissions/${sid}`);
        sideIdeRenderSubmissionStatus(sub, linkHref);
        if (terminal.has(sub.status)) {
          if (sub.status === 'accepted') {
            showToast(`提交 #${sid} 通过 (AC)！`, 'success');
          }
          return;
        }
      } catch {
        return;
      }
    }
  } catch (err) {
    if (box) {
      box.innerHTML = `<div class="p-3 rounded-xl bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300 text-xs">${escapeHtml(err.message || '提交失败')}</div>`;
    }
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = '提交评测';
    }
    sideIdeState.isSubmitting = false;
  }
}

// ── 分栏宽度拖拽与显隐切换 ──

function sideIdeApplySplitWidth() {
  const leftPane = document.getElementById('problemLeftPane');
  if (!leftPane) return;
  if (sideIdeState.open && window.innerWidth >= 1024) {
    leftPane.style.width = `${sideIdeState.leftRatio}%`;
  } else {
    leftPane.style.width = '';
  }
}

function sideIdeInitResizer() {
  const resizer = document.getElementById('sideIdeResizer');
  const workbench = document.getElementById('problemWorkbench');
  if (!resizer || !workbench || resizer.dataset.bound === '1') return;
  resizer.dataset.bound = '1';

  let dragging = false;
  resizer.addEventListener('mousedown', (e) => {
    if (!sideIdeState.open || window.innerWidth < 1024) return;
    dragging = true;
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
    e.preventDefault();
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const rect = workbench.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = ((e.clientX - rect.left) / rect.width) * 100;
    sideIdeState.leftRatio = sideIdeClampRatio(ratio);
    sideIdeApplySplitWidth();
  });

  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
    try { localStorage.setItem(SIDE_IDE_RATIO_KEY, String(sideIdeState.leftRatio)); } catch {}
    sideIdeRefreshEditor();
  });

  resizer.addEventListener('dblclick', () => {
    sideIdeState.leftRatio = 48;
    sideIdeApplySplitWidth();
    try { localStorage.setItem(SIDE_IDE_RATIO_KEY, '48'); } catch {}
    sideIdeRefreshEditor();
  });

  window.addEventListener('resize', sideIdeApplySplitWidth);
}

function toggleProblemSideIde(forceOpen) {
  const next = typeof forceOpen === 'boolean' ? forceOpen : !sideIdeState.open;
  sideIdeState.open = next;

  const container = document.getElementById('problemPageContainer');
  const workbench = document.getElementById('problemWorkbench');
  const idePane = document.getElementById('sideIdePane');
  const resizer = document.getElementById('sideIdeResizer');
  const headerBtn = document.getElementById('toggleSideIdeBtn');
  const actionBtn = document.getElementById('sidebarToggleIdeBtn');

  if (container) {
    container.classList.toggle('max-w-7xl', !next);
    container.classList.toggle('max-w-[1680px]', next);
  }
  if (workbench) {
    workbench.classList.toggle('side-ide-open', next);
  }
  if (idePane) {
    idePane.classList.toggle('hidden', !next);
  }
  if (resizer) {
    resizer.classList.toggle('hidden', !next);
    resizer.classList.toggle('flex', next);
  }
  if (headerBtn) {
    headerBtn.textContent = next ? '✕ 收起侧边 IDE' : '💻 侧边 IDE';
    headerBtn.setAttribute('aria-pressed', next ? 'true' : 'false');
    headerBtn.className = next
      ? 'px-3.5 py-2 bg-indigo-600 text-white rounded-xl text-sm font-semibold hover:bg-indigo-700 transition'
      : 'px-3.5 py-2 bg-indigo-50 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-700 rounded-xl text-sm font-semibold hover:bg-indigo-100 dark:hover:bg-indigo-900/60 transition';
  }
  if (actionBtn) {
    actionBtn.textContent = next ? '✕ 收起侧边 IDE' : '💻 打开侧边 IDE';
  }

  try {
    localStorage.setItem(SIDE_IDE_PREF_KEY, next ? 'open' : 'closed');
  } catch {}

  sideIdeApplySplitWidth();
  if (next) {
    sideIdeRefreshEditor();
  }
}

// ── 侧边 IDE 初始化入口 ──

function sideIdeMountEditor() {
  const host = document.getElementById('sideIdeEditorHost');
  if (!host) return;
  host.innerHTML = '';

  const initialCode = sideIdeState.fileTabs[sideIdeState.activeTabIndex]?.content || '';
  const mode = SIDE_IDE_LANG_MODES[sideIdeState.currentLang] || 'text/plain';

  if (typeof CodeMirror !== 'undefined') {
    const cm = CodeMirror(host, {
      value: initialCode,
      mode,
      theme: sideIdeIsDark() ? 'dracula' : 'default',
      lineNumbers: true,
      matchBrackets: true,
      autoCloseBrackets: true,
      styleActiveLine: true,
      indentUnit: 4,
      tabSize: 4,
      indentWithTabs: false,
      lineWrapping: false,
      extraKeys: {
        Tab: (inst) => {
          if (inst.somethingSelected()) {
            inst.indentSelection('add');
          } else {
            inst.replaceSelection('    ', 'end');
          }
        },
        'Ctrl-Enter': () => sideIdeRunCode(),
        'Cmd-Enter': () => sideIdeRunCode(),
        'Ctrl-Shift-Enter': () => sideIdeSubmitCode(),
        'Cmd-Shift-Enter': () => sideIdeSubmitCode()
      }
    });
    cm.setSize('100%', '100%');
    cm.on('change', () => sideIdeScheduleDraftSave());
    sideIdeState.editor = cm;
    sideIdeState.fallbackTextarea = null;

    if (sideIdeState.themeObserver) {
      sideIdeState.themeObserver.disconnect();
    }
    sideIdeState.themeObserver = new MutationObserver(() => {
      if (sideIdeState.editor) {
        sideIdeState.editor.setOption('theme', sideIdeIsDark() ? 'dracula' : 'default');
        sideIdeState.editor.refresh();
      }
    });
    sideIdeState.themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
  } else {
    // 离线降级：无 CDN CodeMirror 时自动退回原生等宽编辑器，不阻断做题
    const ta = document.createElement('textarea');
    ta.id = 'sideIdeFallbackEditor';
    ta.className = 'w-full h-full p-3 font-mono text-sm bg-white dark:bg-gray-900 text-gray-900 dark:text-gray-100 outline-none resize-none';
    ta.placeholder = '在此编写代码...（Ctrl+Enter 运行调试，Ctrl+Shift+Enter 提交评测）';
    ta.spellcheck = false;
    ta.value = initialCode;
    ta.addEventListener('input', () => sideIdeScheduleDraftSave());
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') {
        e.preventDefault();
        const start = ta.selectionStart;
        const end = ta.selectionEnd;
        ta.value = ta.value.slice(0, start) + '    ' + ta.value.slice(end);
        ta.selectionStart = ta.selectionEnd = start + 4;
        sideIdeScheduleDraftSave();
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        if (e.shiftKey) sideIdeSubmitCode();
        else sideIdeRunCode();
      }
    });
    host.appendChild(ta);
    sideIdeState.editor = null;
    sideIdeState.fallbackTextarea = ta;
  }
}

async function initProblemSideIde({ problem, samples, contestId, vcId, homeworkId, homeworkQId }) {
  const pane = document.getElementById('sideIdePane');
  if (!pane || !problem) return;

  sideIdeState.problem = problem;
  sideIdeState.samples = Array.isArray(samples) ? samples : [];
  sideIdeState.contestId = contestId || null;
  sideIdeState.vcId = vcId || null;
  sideIdeState.homeworkId = homeworkId || null;
  sideIdeState.homeworkQId = homeworkQId || null;
  sideIdeState.initialized = true;

  try {
    const savedRatio = localStorage.getItem(SIDE_IDE_RATIO_KEY);
    if (savedRatio) sideIdeState.leftRatio = sideIdeClampRatio(savedRatio);
  } catch {}

  const loggedIn = !!getToken();
  const isFileIo = problem.problem_type === 'file_io';
  const sampleButtonsHtml = sideIdeState.samples.length > 0
    ? sideIdeState.samples.map((_, idx) => `
        <button type="button" data-side-sample-btn="${idx}" onclick="sideIdeSelectSample(${idx})"
          class="px-2 py-0.5 text-xs rounded-md bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-300 hover:bg-indigo-50 dark:hover:bg-indigo-900/30 transition">
          样例 #${idx + 1}
        </button>
      `).join('')
    : '<span class="text-[11px] text-gray-400">本题无预设样例</span>';

  pane.innerHTML = `
    <div class="bg-white dark:bg-gray-800 rounded-2xl shadow-sm dark:shadow-gray-900/30 border border-gray-200 dark:border-gray-700 flex flex-col h-full overflow-hidden">
      <!-- 顶部工具栏 -->
      <div class="px-3.5 py-2.5 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between gap-2 flex-wrap bg-gray-50/70 dark:bg-gray-900/40">
        <div class="flex items-center gap-2 flex-wrap">
          <span class="text-xs font-bold text-indigo-600 dark:text-indigo-400">💻 侧边 IDE</span>
          <select id="sideIdeLang" aria-label="选择编程语言" onchange="sideIdeChangeLang()"
            class="px-2.5 py-1 border border-gray-300 dark:border-gray-600 rounded-lg text-xs bg-white dark:bg-gray-800 text-gray-800 dark:text-gray-100 focus:ring-2 focus:ring-indigo-500 outline-none">
            <option value="cpp">C++</option>
          </select>
          <span id="sideIdeSaveStatus" class="text-[11px] text-gray-400 dark:text-gray-500 opacity-0 transition">草稿已自动保存</span>
        </div>
        <div class="flex items-center gap-1.5 flex-wrap">
          <button type="button" onclick="sideIdeInsertTemplate()" class="px-2.5 py-1 text-xs rounded-lg bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600 transition" title="插入当前语言基础模板">模板</button>
          <button type="button" onclick="sideIdeClearCode()" class="px-2.5 py-1 text-xs rounded-lg bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600 transition" title="清空当前代码">清空</button>
          <button type="button" onclick="toggleProblemSideIde(false)" class="px-2 py-1 text-xs rounded-lg text-gray-500 dark:text-gray-400 hover:bg-gray-200 dark:hover:bg-gray-700 transition" title="收起侧边 IDE">✕</button>
        </div>
      </div>

      ${!loggedIn ? `
      <div class="px-3.5 py-2 bg-amber-50 dark:bg-amber-900/20 border-b border-amber-200 dark:border-amber-800 text-xs text-amber-800 dark:text-amber-200 flex items-center justify-between gap-2">
        <span>当前未登录，编写的代码会本地暂存；登录后即可运行调试与直接提交。</span>
        <a href="/pages/login.html" class="px-2.5 py-1 rounded-lg bg-amber-600 text-white font-semibold hover:bg-amber-700 flex-shrink-0">去登录</a>
      </div>
      ` : ''}

      ${isFileIo ? `
      <div class="px-3.5 py-1.5 bg-blue-50 dark:bg-blue-900/20 border-b border-blue-200 dark:border-blue-800 text-[11px] text-blue-700 dark:text-blue-300">
        📂 本题为文件 IO 题：在线「运行调试」使用标准输入输出，正式「提交评测」按题面要求读写文件。
      </div>
      ` : ''}

      <!-- 多源文件标签栏 -->
      <div id="sideIdeFileTabs" role="tablist" aria-label="源文件列表"
        class="px-3 pt-2 border-b border-gray-200 dark:border-gray-700 flex items-center gap-1 flex-wrap bg-gray-50/40 dark:bg-gray-900/20">
      </div>

      <!-- 代码编辑区 -->
      <div id="sideIdeEditorHost" class="flex-1 min-h-[240px] relative overflow-hidden bg-white dark:bg-[#282a36]"></div>

      <!-- 底部操作栏与自测/评测抽屉 -->
      <div class="border-t border-gray-200 dark:border-gray-700 bg-white dark:bg-gray-800 flex flex-col">
        <div class="px-3 py-2 border-b border-gray-100 dark:border-gray-700 flex items-center justify-between gap-2 flex-wrap">
          <div class="flex items-center gap-1" role="tablist" aria-label="IDE 面板">
            <button id="sideIdeTab-input" type="button" role="tab" aria-selected="true" onclick="sideIdeSwitchDrawerTab('input')"
              class="px-3 py-1.5 text-xs font-semibold rounded-lg bg-indigo-600 text-white transition">自测输入</button>
            <button id="sideIdeTab-output" type="button" role="tab" aria-selected="false" onclick="sideIdeSwitchDrawerTab('output')"
              class="px-3 py-1.5 text-xs font-medium rounded-lg text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 transition">运行输出</button>
            <button id="sideIdeTab-submit" type="button" role="tab" aria-selected="false" onclick="sideIdeSwitchDrawerTab('submit')"
              class="px-3 py-1.5 text-xs font-medium rounded-lg text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 transition">提交结果</button>
            <button id="sideIdeDrawerToggleBtn" type="button" aria-expanded="true" onclick="sideIdeToggleDrawerCollapse()"
              class="ml-1 px-2 py-1 text-[11px] text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200">▼ 收起</button>
          </div>
          <div class="flex items-center gap-1.5 flex-wrap">
            ${sideIdeState.samples.length > 0 ? `
            <button id="sideIdeRunAllBtn" type="button" onclick="sideIdeRunAllSamples()"
              class="px-2.5 py-1.5 text-xs font-medium rounded-lg bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-700 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 transition" title="依次测试本题所有样例">
              ⚡ 测全部样例
            </button>
            ` : ''}
            <button id="sideIdeRunBtn" type="button" onclick="sideIdeRunCode()"
              class="px-3 py-1.5 text-xs font-semibold rounded-lg bg-green-600 text-white hover:bg-green-700 transition flex items-center gap-1.5" title="快捷键 Ctrl+Enter">
              <span>▶ 运行调试</span>
            </button>
            <button id="sideIdeSubmitBtn" type="button" onclick="sideIdeSubmitCode()"
              class="px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 transition" title="快捷键 Ctrl+Shift+Enter">
              提交评测
            </button>
          </div>
        </div>

        <div id="sideIdeDrawerBody" class="p-3 h-52 overflow-y-auto">
          <!-- Tab 1: 自测输入 -->
          <div id="sideIdePanel-input" class="h-full">
            <div class="h-full flex flex-col gap-2">
              <div class="flex items-center justify-between gap-2 flex-wrap">
                <div class="flex items-center gap-1.5 flex-wrap">
                  ${sampleButtonsHtml}
                  <button type="button" onclick="sideIdeClearStdin()" class="px-2 py-0.5 text-xs rounded-md text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700 transition">清空</button>
                </div>
                <span id="sideIdeSampleMatchBadge" class="text-[11px] px-2 py-0.5 rounded-full bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400">自定义输入</span>
              </div>
              <textarea id="sideIdeStdin" oninput="sideIdeOnStdinInput()" aria-label="标准输入"
                class="flex-1 w-full p-2.5 border border-gray-300 dark:border-gray-600 rounded-xl font-mono text-xs bg-white dark:bg-gray-900 text-gray-900 dark:text-gray-100 focus:ring-2 focus:ring-indigo-500 outline-none resize-none"
                placeholder="在此输入测试数据，或点击上方「样例 #1」一键填入..."></textarea>
            </div>
          </div>

          <!-- Tab 2: 运行输出 -->
          <div id="sideIdePanel-output" class="hidden space-y-2">
            <div id="sideIdeRunMeta" class="flex items-center gap-3 text-[11px] text-gray-500 dark:text-gray-400 flex-wrap"></div>
            <div id="sideIdeOutputArea" role="log" aria-live="polite">
              <div class="text-xs text-gray-400 font-mono p-3 bg-gray-50 dark:bg-gray-900/50 rounded-xl">点击「▶ 运行调试」或按 Ctrl+Enter 执行代码...</div>
            </div>
          </div>

          <!-- Tab 3: 提交结果 -->
          <div id="sideIdePanel-submit" class="hidden">
            <div id="sideIdeSubmitArea" aria-live="polite">
              <div class="text-xs text-gray-400 p-3 bg-gray-50 dark:bg-gray-900/50 rounded-xl">点击「提交评测」或按 Ctrl+Shift+Enter 直接提交本题并在此查看实时判题结果。</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  `;

  // 加载可用语言并应用题目允许语言过滤
  let langs;
  try {
    langs = await apiCall('GET', '/ide/languages');
  } catch {
    langs = [{ name: 'cpp', display_name: 'C++', extension: '.cpp' }];
  }
  if (!Array.isArray(langs) || langs.length === 0) {
    langs = [{ name: 'cpp', display_name: 'C++', extension: '.cpp' }];
  }
  const allowed = sideIdeParseAllowedLanguages(problem.allowed_languages);
  if (allowed.length > 0) {
    const allowedSet = new Set(allowed);
    const filtered = langs.filter(l => allowedSet.has(l.name));
    if (filtered.length > 0) langs = filtered;
  }
  sideIdeState.languages = langs;

  const langSel = document.getElementById('sideIdeLang');
  if (langSel) {
    langSel.innerHTML = langs.map(l => `<option value="${escapeHtml(l.name)}">${escapeHtml(l.display_name || l.name)}</option>`).join('');
  }

  let initialLang = langs[0].name;
  let savedLang = null;
  try { savedLang = localStorage.getItem(`${SIDE_IDE_LANG_PREFIX}${problem.id}`); } catch {}
  const user = typeof getUser === 'function' ? getUser() : null;
  if (savedLang && langs.some(l => l.name === savedLang)) {
    initialLang = savedLang;
  } else if (user && user.preferred_language && langs.some(l => l.name === user.preferred_language)) {
    initialLang = user.preferred_language;
  } else if (langs.some(l => l.name === 'cpp')) {
    initialLang = 'cpp';
  }

  sideIdeState.currentLang = initialLang;
  if (langSel) langSel.value = initialLang;

  const draft = sideIdeLoadDraftForLang(initialLang);
  sideIdeState.fileTabs = draft.files;
  sideIdeState.activeTabIndex = draft.activeIndex;
  sideIdeRenderFileTabs();
  sideIdeMountEditor();

  // 若题目有样例，默认预填第一组样例方便直接点运行
  if (sideIdeState.samples.length > 0) {
    sideIdeSelectSample(0);
  } else {
    sideIdeUpdateSampleBadge();
  }

  sideIdeInitResizer();

  // 根据 URL ?ide=1 或用户上次偏好恢复侧边 IDE 展开态
  const urlParams = new URLSearchParams(window.location.search);
  const urlIde = urlParams.get('ide');
  let pref = null;
  try { pref = localStorage.getItem(SIDE_IDE_PREF_KEY); } catch {}
  const shouldOpen = urlIde === '1' || (urlIde !== '0' && pref === 'open');
  toggleProblemSideIde(shouldOpen);
}
