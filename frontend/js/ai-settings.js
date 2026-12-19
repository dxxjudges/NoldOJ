// frontend/js/ai-settings.js —— 题目 / 比赛 / 试卷共用的每项 AI 功能独立设置面板
/* global apiCall, escapeHtml, showToast */
'use strict';

(function (global) {
  function buildFeatureCard(f) {
    const k = escapeHtml(f.feature_key);
    const ov = f.override || {};
    const gl = f.global || {};
    const ef = f.effective || {};
    const modeVal = ov.enabled === true ? '1' : (ov.enabled === false ? '0' : '');
    const effBadge = ef.enabled
      ? '<span class="px-2 py-0.5 text-xs rounded-full bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300">当前生效：启用</span>'
      : '<span class="px-2 py-0.5 text-xs rounded-full bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400">当前生效：禁用</span>';
    const keyHint = ov.has_api_key
      ? '已配置独立 Key（留空保持不变）'
      : (gl.has_api_key ? '留空则继承全局 Key' : '留空则无鉴权');

    const ctxHtml = f.supports_context_tokens ? `
      <div>
        <label class="block text-xs text-gray-500 dark:text-gray-400 mb-1">上下文预算（tokens，可选）</label>
        <input type="number" min="1024" max="200000" data-ai-field="max_context_tokens" data-ai-key="${k}"
          value="${ov.max_context_tokens != null ? escapeHtml(String(ov.max_context_tokens)) : ''}"
          placeholder="跟随全局：${escapeHtml(String(gl.max_context_tokens || 12000))}"
          class="w-full px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-900 text-gray-900 dark:text-white outline-none focus:ring-2 focus:ring-indigo-500">
      </div>` : '';

    return `
      <div class="rounded-xl border border-gray-200 dark:border-gray-700 p-4 space-y-3 bg-gray-50/50 dark:bg-gray-900/30" data-ai-card="${k}">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div class="flex items-center gap-2">
              <span class="text-sm font-semibold text-gray-900 dark:text-white">${escapeHtml(f.label)}</span>
              ${effBadge}
            </div>
            <p class="text-xs text-gray-500 dark:text-gray-400 mt-0.5">${escapeHtml(f.description)}</p>
          </div>
          <select data-ai-field="enabled" data-ai-key="${k}" aria-label="${escapeHtml(f.label)} 开关"
            class="px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-900 text-gray-900 dark:text-white outline-none focus:ring-2 focus:ring-indigo-500">
            <option value="" ${modeVal === '' ? 'selected' : ''}>跟随全局默认（${gl.enabled ? '开' : '关'}）</option>
            <option value="1" ${modeVal === '1' ? 'selected' : ''}>单独启用</option>
            <option value="0" ${modeVal === '0' ? 'selected' : ''}>单独禁用</option>
          </select>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
          <div>
            <label class="block text-xs text-gray-500 dark:text-gray-400 mb-1">自定义端点 URL（可选）</label>
            <input type="url" data-ai-field="url" data-ai-key="${k}"
              value="${escapeHtml(ov.url || '')}"
              placeholder="跟随全局：${escapeHtml(gl.url || '未配置')}"
              class="w-full px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-900 text-gray-900 dark:text-white outline-none focus:ring-2 focus:ring-indigo-500">
          </div>
          <div>
            <label class="block text-xs text-gray-500 dark:text-gray-400 mb-1">自定义模型名称（可选）</label>
            <input type="text" data-ai-field="model" data-ai-key="${k}"
              value="${escapeHtml(ov.model || '')}"
              placeholder="跟随全局：${escapeHtml(gl.model || '未配置')}"
              class="w-full px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-900 text-gray-900 dark:text-white outline-none focus:ring-2 focus:ring-indigo-500">
          </div>
          <div>
            <label class="block text-xs text-gray-500 dark:text-gray-400 mb-1">自定义 API Key（可选）</label>
            <input type="password" autocomplete="new-password" data-ai-field="api_key" data-ai-key="${k}"
              value=""
              placeholder="${escapeHtml(keyHint)}"
              class="w-full px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 rounded-lg bg-white dark:bg-gray-900 text-gray-900 dark:text-white outline-none focus:ring-2 focus:ring-indigo-500">
            ${ov.has_api_key ? `<label class="inline-flex items-center gap-1.5 mt-1 text-xs text-gray-500 dark:text-gray-400 cursor-pointer">
              <input type="checkbox" data-ai-field="clear_api_key" data-ai-key="${k}" class="w-3.5 h-3.5 text-red-600 rounded">
              <span>清除独立 Key（恢复继承全局）</span>
            </label>` : ''}
          </div>
          ${ctxHtml}
        </div>
        <div class="text-xs text-gray-400 dark:text-gray-500">
          生效端点：${escapeHtml(ef.url || '未配置')} · 生效模型：${escapeHtml(ef.model || '未配置')}
        </div>
      </div>`;
  }

  async function initAiSettingsPanel(mountId, entityType, entityId) {
    const mount = document.getElementById(mountId);
    if (!mount) return;
    if (!entityId) {
      mount.classList.remove('hidden');
      mount.innerHTML = `
        <div class="bg-white dark:bg-gray-800 rounded-2xl shadow-sm dark:shadow-gray-900/30 border border-gray-100 dark:border-gray-700 p-5">
          <h2 class="text-base font-bold text-gray-900 dark:text-white">🤖 AI 功能独立设置</h2>
          <p class="text-xs text-gray-500 dark:text-gray-400 mt-1">保存创建后，可在此针对每一项 AI 功能单独设置开关、端点 URL、模型与 API Key。</p>
        </div>`;
      return;
    }

    mount.classList.remove('hidden');
    mount.innerHTML = `
      <div class="bg-white dark:bg-gray-800 rounded-2xl shadow-sm dark:shadow-gray-900/30 border border-gray-100 dark:border-gray-700 p-6">
        <div class="text-sm text-gray-400">正在加载 AI 功能独立设置...</div>
      </div>`;

    try {
      const data = await apiCall('GET', `/ai-settings/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}`);
      renderLoadedPanel(mount, entityType, entityId, data);
    } catch (err) {
      if (err && err.status === 403) {
        mount.classList.add('hidden');
        return;
      }
      mount.innerHTML = `
        <div class="bg-white dark:bg-gray-800 rounded-2xl shadow-sm dark:shadow-gray-900/30 border border-gray-100 dark:border-gray-700 p-6">
          <h2 class="text-base font-bold text-gray-900 dark:text-white mb-1">🤖 AI 功能独立设置</h2>
          <p class="text-xs text-red-500">${escapeHtml((err && err.message) || '加载失败')}</p>
        </div>`;
    }
  }

  function renderLoadedPanel(mount, entityType, entityId, data) {
    const features = Array.isArray(data && data.features) ? data.features : [];
    const safeMountId = escapeHtml(mount.id);
    mount.innerHTML = `
      <div class="bg-white dark:bg-gray-800 rounded-2xl shadow-sm dark:shadow-gray-900/30 border border-gray-100 dark:border-gray-700 p-6 space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 class="text-base font-bold text-gray-900 dark:text-white">🤖 AI 功能独立设置</h2>
            <p class="text-xs text-gray-500 dark:text-gray-400 mt-0.5">每项 AI 功能均可单独启停，或覆盖端点 URL / 模型 / API Key（留空即跟随全局配置）。</p>
          </div>
          <button type="button" id="${safeMountId}_saveBtn" class="px-4 py-2 bg-purple-600 text-white text-sm font-semibold rounded-xl hover:bg-purple-700 transition">
            保存 AI 设置
          </button>
        </div>
        <div class="space-y-3">
          ${features.map(buildFeatureCard).join('')}
        </div>
      </div>`;

    const btn = document.getElementById(`${mount.id}_saveBtn`);
    if (btn) {
      btn.addEventListener('click', () => saveAiSettingsPanel(mount, entityType, entityId, features, btn));
    }
  }

  async function saveAiSettingsPanel(mount, entityType, entityId, features, btn) {
    const settings = {};
    for (const f of features) {
      const k = f.feature_key;
      const getEl = (field) => mount.querySelector(`[data-ai-key="${k}"][data-ai-field="${field}"]`);
      const enabledRaw = getEl('enabled') ? getEl('enabled').value : '';
      const urlRaw = getEl('url') ? getEl('url').value.trim() : '';
      const modelRaw = getEl('model') ? getEl('model').value.trim() : '';
      const apiKeyRaw = getEl('api_key') ? getEl('api_key').value.trim() : '';
      const clearKey = getEl('clear_api_key') ? getEl('clear_api_key').checked : false;
      const entry = {
        enabled: enabledRaw === '' ? null : enabledRaw === '1',
        url: urlRaw,
        model: modelRaw
      };
      if (clearKey) entry.clear_api_key = true;
      else if (apiKeyRaw) entry.api_key = apiKeyRaw;
      if (f.supports_context_tokens) {
        const ctxRaw = getEl('max_context_tokens') ? getEl('max_context_tokens').value.trim() : '';
        entry.max_context_tokens = ctxRaw === '' ? null : parseInt(ctxRaw, 10);
      }
      settings[k] = entry;
    }

    const oldText = btn.textContent;
    btn.disabled = true;
    btn.textContent = '保存中...';
    try {
      const updated = await apiCall('PUT', `/ai-settings/${encodeURIComponent(entityType)}/${encodeURIComponent(entityId)}`, { settings });
      renderLoadedPanel(mount, entityType, entityId, updated);
      if (typeof showToast === 'function') showToast('AI 独立设置已保存', 'success');
    } catch (err) {
      if (typeof showToast === 'function') showToast((err && err.message) || '保存失败', 'error');
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }

  global.initAiSettingsPanel = initAiSettingsPanel;
})(window);
