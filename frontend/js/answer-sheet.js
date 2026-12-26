// 答题卡 / 题目完成情况悬浮面板（试卷 exam.html、比赛 contest.html、作业 homework.html 共用）
//
// 统一解决「哪些题做了、哪些题没做」+「剩余时间」两块信息：
//   - 题号网格按状态着色：done=已做（绿）、partial=进行中/待批改（黄）、
//     wrong=已提交未通过（红）、undone=未做（灰）；locked 题置灰不可点
//   - 右上角折叠按钮可收起为小胶囊（移动端默认收起，避免遮挡作答区）
//   - 时间一行只由 setTime 更新，页面每秒调用不会重绘题号网格
//
// 用法（页面内）：
//   AnswerSheet.render({ title, items: [{ key, label, status, hint, disabled }], summary,
//                        time: { label, text, tone }, onSelect(key) });
//   AnswerSheet.setTime('12:34', 'warn', '距结束');
//   AnswerSheet.destroy();
(function () {
  const STATUS_META = {
    done: 'bg-emerald-500 border-emerald-500 text-white hover:bg-emerald-600',
    partial: 'bg-amber-400 border-amber-400 text-white hover:bg-amber-500',
    wrong: 'bg-rose-500 border-rose-500 text-white hover:bg-rose-600',
    undone: 'bg-white dark:bg-gray-700 border-gray-200 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:border-indigo-400'
  };
  const TIME_TONE = {
    normal: 'text-indigo-600 dark:text-indigo-400',
    warn: 'text-amber-600 dark:text-amber-400',
    danger: 'text-red-600 dark:text-red-400',
    muted: 'text-gray-500 dark:text-gray-400'
  };

  let state = {
    title: '答题卡',
    items: [],
    summary: '',
    timeLabel: '剩余时间',
    timeText: '--:--',
    timeTone: 'muted',
    onSelect: null
  };
  let root = null;
  let collapsed = false;

  // 秒 → mm:ss / h:mm:ss
  function formatDuration(totalSeconds) {
    const s = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const sec = s % 60;
    const pad = n => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
  }

  function applyCollapsed() {
    const card = document.getElementById('answerSheetCard');
    const pill = document.getElementById('answerSheetPill');
    if (!card || !pill) return;
    card.classList.toggle('hidden', collapsed);
    pill.classList.toggle('hidden', !collapsed);
  }

  function ensureDom() {
    if (root && document.body.contains(root)) return;
    root = document.getElementById('answerSheetRoot');
    if (!root) {
      root = document.createElement('div');
      root.id = 'answerSheetRoot';
      root.className = 'fixed z-40 right-3 bottom-3 w-64 max-w-[calc(100vw_-_1.5rem)] flex flex-col items-stretch';
      root.innerHTML = `
        <div id="answerSheetCard" class="bg-white/95 dark:bg-gray-800/95 backdrop-blur rounded-2xl shadow-lg border border-gray-100 dark:border-gray-700 p-3" role="region" aria-label="答题卡">
          <div class="flex items-center justify-between gap-2 mb-2">
            <div class="flex items-center gap-2 min-w-0">
              <span class="text-sm font-bold text-gray-900 dark:text-white truncate">📋 <span id="answerSheetTitle">答题卡</span></span>
              <span id="answerSheetSummary" class="text-xs text-gray-500 dark:text-gray-400 whitespace-nowrap"></span>
            </div>
            <button type="button" onclick="AnswerSheet.toggle(false)" title="收起答题卡" aria-label="收起答题卡" class="flex-shrink-0 w-6 h-6 rounded-lg text-gray-400 hover:text-gray-700 dark:hover:text-gray-200 hover:bg-gray-100 dark:hover:bg-gray-700 leading-none">×</button>
          </div>
          <div class="flex items-center justify-between gap-2 px-2 py-1.5 mb-2 rounded-lg bg-gray-50 dark:bg-gray-900/40">
            <span class="text-xs text-gray-500 dark:text-gray-400">⏱️ <span id="answerSheetTimeLabel">剩余时间</span></span>
            <span id="answerSheetTime" class="text-sm font-mono font-bold text-gray-500 dark:text-gray-400">--:--</span>
          </div>
          <div id="answerSheetGrid" class="grid grid-cols-5 gap-1.5 max-h-[46vh] overflow-y-auto pr-0.5"></div>
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1 mt-2 text-[10px] text-gray-500 dark:text-gray-400">
            <span class="inline-flex items-center gap-1"><i class="w-2 h-2 rounded-full bg-emerald-500"></i>已做</span>
            <span class="inline-flex items-center gap-1"><i class="w-2 h-2 rounded-full bg-amber-400"></i>进行中</span>
            <span class="inline-flex items-center gap-1"><i class="w-2 h-2 rounded-full bg-rose-500"></i>未通过</span>
            <span class="inline-flex items-center gap-1"><i class="w-2 h-2 rounded-full bg-gray-300 dark:bg-gray-600"></i>未做</span>
          </div>
        </div>
        <button type="button" id="answerSheetPill" onclick="AnswerSheet.toggle(true)" class="hidden self-end inline-flex items-center gap-2 px-3 py-2 rounded-full bg-white dark:bg-gray-800 shadow-lg border border-gray-100 dark:border-gray-700 text-sm font-semibold text-gray-700 dark:text-gray-200">
          📋 答题卡 <span id="answerSheetPillProgress" class="text-xs text-indigo-600 dark:text-indigo-400"></span>
        </button>`;
      document.body.appendChild(root);
      document.getElementById('answerSheetGrid').addEventListener('click', (ev) => {
        const btn = ev.target.closest('button[data-key]');
        if (!btn || btn.disabled) return;
        const key = btn.getAttribute('data-key');
        const item = state.items.find(it => String(it.key) === key);
        if (!item || item.disabled) return;
        if (typeof state.onSelect === 'function') state.onSelect(item.key);
      });
    }
    // 窄屏默认收起为胶囊，避免悬浮卡遮挡作答区
    collapsed = window.innerWidth < 1280;
  }

  function renderGrid() {
    const grid = document.getElementById('answerSheetGrid');
    if (!grid) return;
    grid.innerHTML = state.items.map((it) => {
      const cls = STATUS_META[it.status] || STATUS_META.undone;
      const title = it.hint ? ` title="${escapeHtml(it.hint)}"` : '';
      const disabled = it.disabled ? ' disabled' : '';
      const dim = it.disabled ? ' opacity-50 cursor-not-allowed' : '';
      return `<button type="button" data-key="${escapeHtml(String(it.key))}"${disabled}${title} class="h-8 rounded-lg border text-xs font-semibold transition ${cls}${dim}">${escapeHtml(it.label)}</button>`;
    }).join('');
  }

  function setTime(text, tone, label) {
    if (text !== undefined) state.timeText = text || '--:--';
    if (tone !== undefined) state.timeTone = TIME_TONE[tone] ? tone : 'normal';
    if (label !== undefined) state.timeLabel = label;
    const el = document.getElementById('answerSheetTime');
    const labelEl = document.getElementById('answerSheetTimeLabel');
    if (labelEl) labelEl.textContent = state.timeLabel;
    if (!el) return;
    el.textContent = state.timeText;
    el.className = `text-sm font-mono font-bold ${TIME_TONE[state.timeTone]}`;
  }

  function render(opts) {
    if (!opts) return;
    if (opts.title !== undefined) state.title = opts.title;
    if (opts.items !== undefined) state.items = Array.isArray(opts.items) ? opts.items : [];
    if (opts.summary !== undefined) state.summary = opts.summary || '';
    if (opts.onSelect !== undefined) state.onSelect = opts.onSelect;
    if (opts.time) {
      if (opts.time.label !== undefined) state.timeLabel = opts.time.label;
      if (opts.time.text !== undefined) state.timeText = opts.time.text;
      if (opts.time.tone !== undefined) state.timeTone = TIME_TONE[opts.time.tone] ? opts.time.tone : 'normal';
    }
    ensureDom();
    applyCollapsed();
    const titleEl = document.getElementById('answerSheetTitle');
    const summaryEl = document.getElementById('answerSheetSummary');
    const pillEl = document.getElementById('answerSheetPillProgress');
    if (titleEl) titleEl.textContent = state.title;
    if (summaryEl) summaryEl.textContent = state.summary;
    if (pillEl) pillEl.textContent = state.summary;
    setTime(state.timeText, state.timeTone, state.timeLabel);
    renderGrid();
  }

  function toggle(expand) {
    collapsed = !expand;
    applyCollapsed();
  }

  function destroy() {
    const el = document.getElementById('answerSheetRoot');
    if (el) el.remove();
    root = null;
    state.items = [];
  }

  window.AnswerSheet = { render, setTime, toggle, destroy, formatDuration };
})();
