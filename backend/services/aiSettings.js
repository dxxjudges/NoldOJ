// services/aiSettings.js —— 按题目 / 比赛 / 试卷统一管理每项 AI 功能的独立开关与模型参数覆盖
'use strict';

const db = require('../database/db');
const config = require('../config/config');
const net = require('net');

const ENTITY_FEATURES = {
  problem: ['hint', 'testdata', 'security'],
  contest: ['hint', 'security', 'summary'],
  exam: ['security', 'grading', 'summary']
};

const FEATURE_META = {
  hint: {
    key: 'hint',
    label: 'AI 思路提示',
    description: '学生多次提交未通过后获取下一步思路提示（比赛进行中默认禁用，可在比赛设置中显式开启）。',
    globalKey: 'hint',
    supportsContextTokens: false
  },
  testdata: {
    key: 'testdata',
    label: 'AI 测试数据生成',
    description: '允许有权限的教师/管理员一键调用 AI 生成样例与边界测试点。',
    globalKey: 'testdata',
    supportsContextTokens: false
  },
  security: {
    key: 'security',
    label: 'AI 代码安全审查',
    description: '提交代码时调用 AI 检测恶意行为与提示词注入（可按题/比赛/试卷单独启停或切换模型）。',
    globalKey: 'security',
    supportsContextTokens: false
  },
  grading: {
    key: 'grading',
    label: 'AI 主观题批改',
    description: '允许批改人员调用 AI 对试卷主观题进行评分与评语生成。',
    globalKey: 'hint', // 与现有 exams/grading.js 保持一致：优先 hint，回退 security
    fallbackGlobalKey: 'security',
    supportsContextTokens: false
  },
  summary: {
    key: 'summary',
    label: 'AI 赛后/考后总结',
    description: '仅在比赛或试卷完全结束后可用，带工具调用与上下文压缩生成总结报告。',
    globalKey: 'summary',
    supportsContextTokens: true
  },
  generate: {
    key: 'generate',
    label: 'AI 出题',
    description: '教师按主题生成题目草稿（题面、输入输出格式、样例与标签），可直接落库为待完善题目。',
    globalKey: 'generate',
    supportsContextTokens: false
  }
};

function isValidEntityType(entityType) {
  return Object.prototype.hasOwnProperty.call(ENTITY_FEATURES, entityType);
}

function getAllowedFeatures(entityType) {
  return ENTITY_FEATURES[entityType] || [];
}

function getGlobalFeatureConfig(featureKey) {
  const meta = FEATURE_META[featureKey];
  if (!meta) return { enabled: false, url: '', model: '', key: '', maxContextTokens: 12000 };
  const ai = config.ai || {};
  let base = ai[meta.globalKey];
  if (meta.fallbackGlobalKey && (!base || !base.enabled)) {
    const fb = ai[meta.fallbackGlobalKey];
    if (fb && fb.enabled) base = fb;
  }
  base = base || ai.security || {};
  return {
    enabled: Boolean(base.enabled),
    url: String(base.url || '').trim(),
    model: String(base.model || '').trim(),
    key: String(base.key || '').trim(),
    maxContextTokens: Number(base.maxContextTokens) >= 1024 ? Number(base.maxContextTokens) : 12000
  };
}

function getOverrideRow(entityType, entityId, featureKey) {
  if (!isValidEntityType(entityType) || !Number.isInteger(Number(entityId)) || Number(entityId) <= 0) {
    return null;
  }
  return db.prepare(
    'SELECT * FROM ai_feature_settings WHERE entity_type = ? AND entity_id = ? AND feature_key = ?'
  ).get(entityType, Number(entityId), featureKey) || null;
}

function entityExists(entityType, entityId) {
  const id = Number(entityId);
  if (!Number.isInteger(id) || id <= 0) return false;
  if (entityType === 'problem') return Boolean(db.prepare('SELECT id FROM problems WHERE id = ?').get(id));
  if (entityType === 'contest') return Boolean(db.prepare('SELECT id FROM contests WHERE id = ?').get(id));
  if (entityType === 'exam') return Boolean(db.prepare('SELECT id FROM exams WHERE id = ?').get(id));
  return false;
}

// 解析某次 AI 调用的最终生效配置（优先级：全局 < 题目 < 当前上下文比赛/试卷）
function resolveAiFeatureConfig(featureKey, ctx = {}) {
  const base = getGlobalFeatureConfig(featureKey);
  const resolved = { ...base };
  let explicitEnabled = null; // null = 未显式覆盖；true/false = 实体显式设置
  const sources = ['global'];

  const applyRow = (row, tag) => {
    if (!row) return;
    sources.push(tag);
    if (row.enabled === 0) {
      resolved.enabled = false;
      explicitEnabled = false;
    } else if (row.enabled === 1) {
      // 显式开启时仍需要存在可用的 url 与 model；若全局没开但管理员为本实体单独配好了 url/model，也允许生效
      resolved.enabled = true;
      explicitEnabled = true;
    }
    if (row.url && String(row.url).trim()) resolved.url = String(row.url).trim();
    if (row.model && String(row.model).trim()) resolved.model = String(row.model).trim();
    if (row.api_key && String(row.api_key).trim()) resolved.key = String(row.api_key).trim();
    if (row.max_context_tokens !== null && row.max_context_tokens !== undefined && Number(row.max_context_tokens) >= 1024) {
      resolved.maxContextTokens = Number(row.max_context_tokens);
    }
  };

  if (ctx.problemId) {
    applyRow(getOverrideRow('problem', ctx.problemId, featureKey), `problem:${ctx.problemId}`);
  }
  if (ctx.contestId) {
    applyRow(getOverrideRow('contest', ctx.contestId, featureKey), `contest:${ctx.contestId}`);
  }
  if (ctx.examId) {
    applyRow(getOverrideRow('exam', ctx.examId, featureKey), `exam:${ctx.examId}`);
  }

  // 兼容旧字段 exams.allow_ai_grading：仅当试卷未在 ai_feature_settings 中显式覆盖 grading.enabled 时兜底
  if (featureKey === 'grading' && ctx.examId && explicitEnabled === null) {
    const exam = db.prepare('SELECT allow_ai_grading FROM exams WHERE id = ?').get(Number(ctx.examId));
    if (exam && !exam.allow_ai_grading) {
      resolved.enabled = false;
      explicitEnabled = false;
    }
  }

  return {
    ...resolved,
    explicitEnabled,
    explicitDisabled: explicitEnabled === false,
    sources
  };
}

function getEntityAiSettingsView(entityType, entityId) {
  const id = Number(entityId);
  const features = getAllowedFeatures(entityType).map(featureKey => {
    const meta = FEATURE_META[featureKey];
    const globalCfg = getGlobalFeatureConfig(featureKey);
    const row = getOverrideRow(entityType, id, featureKey);

    let overrideEnabled = row && row.enabled !== null && row.enabled !== undefined ? row.enabled === 1 : null;
    // 试卷旧字段兼容展示
    if (entityType === 'exam' && featureKey === 'grading' && overrideEnabled === null) {
      const exam = db.prepare('SELECT allow_ai_grading FROM exams WHERE id = ?').get(id);
      if (exam && !exam.allow_ai_grading) overrideEnabled = false;
    }

    const effCtx = entityType === 'problem' ? { problemId: id }
      : entityType === 'contest' ? { contestId: id }
        : { examId: id };
    const effective = resolveAiFeatureConfig(featureKey, effCtx);

    return {
      feature_key: featureKey,
      label: meta.label,
      description: meta.description,
      supports_context_tokens: Boolean(meta.supportsContextTokens),
      global: {
        enabled: globalCfg.enabled,
        url: globalCfg.url,
        model: globalCfg.model,
        has_api_key: Boolean(globalCfg.key),
        max_context_tokens: meta.supportsContextTokens ? globalCfg.maxContextTokens : null
      },
      override: {
        enabled: overrideEnabled,
        url: row ? (row.url || '') : '',
        model: row ? (row.model || '') : '',
        has_api_key: Boolean(row && row.api_key),
        max_context_tokens: row && row.max_context_tokens ? Number(row.max_context_tokens) : null
      },
      effective: {
        enabled: effective.enabled,
        url: effective.url,
        model: effective.model,
        has_api_key: Boolean(effective.key),
        max_context_tokens: meta.supportsContextTokens ? effective.maxContextTokens : null
      }
    };
  });

  return { entity_type: entityType, entity_id: id, features };
}

// D-L4: 自定义 AI 端点的 SSRF 防护。
// 保留 localhost 与内网地址（默认端点即 http://localhost:11434/api/chat 的本地 Ollama），
// 但云元数据与链路本地/未指定地址一律拒绝，防止服务端被诱导访问 169.254.169.254 等敏感目标。
function isBlockedAiEndpointHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'metadata.google.internal' || h.endsWith('.internal')) return true;
  const ipVer = net.isIP(h);
  if (ipVer === 4) {
    const [a, b] = h.split('.').map(Number);
    if (a === 0) return true;                 // 0.0.0.0/8 未指定地址
    if (a === 169 && b === 254) return true;  // 链路本地，含云元数据 169.254.169.254
    return false;
  }
  if (ipVer === 6) {
    if (h === '::' || h.startsWith('fe80:')) return true;
    if (h.startsWith('::ffff:')) {
      // URL 规范化后 IPv4-mapped 地址会写成十六进制形式（如 ::ffff:a9fe:a9fe），需先还原为 IPv4
      const rest = h.slice(7);
      if (net.isIP(rest) === 4) return isBlockedAiEndpointHost(rest);
      const mapped = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(rest);
      if (mapped) {
        const hi = parseInt(mapped[1], 16);
        const lo = parseInt(mapped[2], 16);
        return isBlockedAiEndpointHost([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'));
      }
    }
    return false;
  }
  return false;
}

function validateOptionalUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    const err = new Error('自定义 AI 端点 URL 格式无效。');
    err.status = 400;
    throw err;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const err = new Error('自定义 AI 端点 URL 仅支持 http:// 或 https:// 协议。');
    err.status = 400;
    throw err;
  }
  if (parsed.username || parsed.password) {
    const err = new Error('自定义 AI 端点 URL 不允许包含内嵌凭据。');
    err.status = 400;
    throw err;
  }
  if (isBlockedAiEndpointHost(parsed.hostname)) {
    const err = new Error('自定义 AI 端点禁止指向云元数据或链路本地地址。');
    err.status = 400;
    throw err;
  }
  return s;
}

function saveEntityAiSettings(entityType, entityId, settingsMap, updatedBy = null) {
  const id = Number(entityId);
  const allowed = new Set(getAllowedFeatures(entityType));
  if (!settingsMap || typeof settingsMap !== 'object' || Array.isArray(settingsMap)) {
    const err = new Error('settings 必须为对象。');
    err.status = 400;
    throw err;
  }

  for (const [featureKey, entry] of Object.entries(settingsMap)) {
    if (!allowed.has(featureKey)) {
      const err = new Error(`实体 ${entityType} 不支持配置 AI 功能：${featureKey}`);
      err.status = 400;
      throw err;
    }
    if (!entry || typeof entry !== 'object') continue;

    const existing = getOverrideRow(entityType, id, featureKey);

    let enabledVal = existing ? existing.enabled : null;
    if (entry.enabled === null || entry.enabled === 'inherit' || entry.enabled === '') {
      enabledVal = null;
    } else if (entry.enabled === true || entry.enabled === 1 || entry.enabled === '1' || entry.enabled === 'true') {
      enabledVal = 1;
    } else if (entry.enabled === false || entry.enabled === 0 || entry.enabled === '0' || entry.enabled === 'false') {
      enabledVal = 0;
    }

    const urlVal = entry.url !== undefined ? validateOptionalUrl(entry.url) : (existing ? existing.url : '');
    const modelVal = entry.model !== undefined ? String(entry.model || '').trim().slice(0, 128) : (existing ? existing.model : '');

    let apiKeyVal = existing ? (existing.api_key || '') : '';
    if (entry.clear_api_key === true) {
      apiKeyVal = '';
    } else if (entry.api_key !== undefined && String(entry.api_key).trim() !== '') {
      apiKeyVal = String(entry.api_key).trim().slice(0, 512);
    }

    let maxCtxVal = existing ? existing.max_context_tokens : null;
    if (entry.max_context_tokens !== undefined) {
      if (entry.max_context_tokens === null || entry.max_context_tokens === '') {
        maxCtxVal = null;
      } else {
        const n = parseInt(entry.max_context_tokens, 10);
        if (!Number.isFinite(n) || n < 1024 || n > 200000) {
          const err = new Error('max_context_tokens 必须介于 1024 和 200000 之间。');
          err.status = 400;
          throw err;
        }
        maxCtxVal = n;
      }
    }

    // 所有覆盖项均为默认空值时直接删行，保持表干净
    if (enabledVal === null && !urlVal && !modelVal && !apiKeyVal && maxCtxVal === null) {
      db.prepare('DELETE FROM ai_feature_settings WHERE entity_type = ? AND entity_id = ? AND feature_key = ?')
        .run(entityType, id, featureKey);
    } else {
      db.prepare(`
        INSERT INTO ai_feature_settings
          (entity_type, entity_id, feature_key, enabled, url, model, api_key, max_context_tokens, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        ON CONFLICT(entity_type, entity_id, feature_key) DO UPDATE SET
          enabled = excluded.enabled,
          url = excluded.url,
          model = excluded.model,
          api_key = excluded.api_key,
          max_context_tokens = excluded.max_context_tokens,
          updated_by = excluded.updated_by,
          updated_at = datetime('now')
      `).run(entityType, id, featureKey, enabledVal, urlVal, modelVal, apiKeyVal, maxCtxVal, updatedBy || null);
    }

    // 同步兼容旧字段 exams.allow_ai_grading
    if (entityType === 'exam' && featureKey === 'grading' && enabledVal !== null) {
      db.prepare('UPDATE exams SET allow_ai_grading = ? WHERE id = ?').run(enabledVal, id);
    } else if (entityType === 'exam' && featureKey === 'grading' && enabledVal === null) {
      db.prepare('UPDATE exams SET allow_ai_grading = 1 WHERE id = ?').run(id);
    }
  }

  return getEntityAiSettingsView(entityType, id);
}

module.exports = {
  ENTITY_FEATURES,
  FEATURE_META,
  isValidEntityType,
  getAllowedFeatures,
  entityExists,
  getGlobalFeatureConfig,
  resolveAiFeatureConfig,
  getEntityAiSettingsView,
  saveEntityAiSettings
};
