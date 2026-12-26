// utils/contestTemplates.js —— 多赛制模板（第 2 期第 10 项）
//
// 赛制细分字段（scoring_mode/penalty_minutes/release_mode/release_interval_minutes）已在第 1 期落地，
// 这里把它们封装成「开箱即用」的模板，前端与 API 都能一键套用，避免管理员逐项配置出错。
'use strict';

const TEMPLATES = [
  {
    id: 'icpc',
    name: 'ICPC / ACM',
    description: '解题数优先，每次错误提交罚时 20 分钟，开场全部放题。',
    scoring_mode: 'acm',
    penalty_minutes: 20,
    release_mode: 'all',
    release_interval_minutes: 0
  },
  {
    id: 'cf',
    name: 'Codeforces 风格',
    description: '解题数优先，罚时较轻（每次错误提交 10 分钟），开场全部放题。',
    scoring_mode: 'acm',
    penalty_minutes: 10,
    release_mode: 'all',
    release_interval_minutes: 0
  },
  {
    id: 'oi',
    name: 'OI 总分制',
    description: '按题目得分累计总分（支持部分分），同分按用时升序，开场全部放题。',
    scoring_mode: 'oi',
    penalty_minutes: 0,
    release_mode: 'all',
    release_interval_minutes: 0
  },
  {
    id: 'ioi',
    name: 'IOI 总分制 + 渐进放题',
    description: '总分制，第 i 题在开场 i×30 分钟后解锁，适合长时段分阶段比赛。',
    scoring_mode: 'oi',
    penalty_minutes: 0,
    release_mode: 'schedule',
    release_interval_minutes: 30
  },
  {
    id: 'weekly',
    name: '周赛（渐进放题 + ACM）',
    description: 'ACM 罚时 20 分钟，第 i 题在开场 i×20 分钟后解锁。',
    scoring_mode: 'acm',
    penalty_minutes: 20,
    release_mode: 'schedule',
    release_interval_minutes: 20
  }
];

const byId = new Map(TEMPLATES.map(t => [t.id, t]));

function listTemplates() {
  return TEMPLATES.map(t => ({ ...t }));
}

function getTemplate(id) {
  const t = byId.get(String(id || ''));
  return t ? { ...t } : null;
}

// 把模板的赛制字段合并进请求体（显式传入的字段优先，模板只补空缺）
function mergeTemplateIntoBody(templateId, body) {
  const tpl = getTemplate(templateId);
  if (!tpl) return { error: '未知的赛制模板。' };
  const out = { ...body };
  for (const key of ['scoring_mode', 'penalty_minutes', 'release_mode', 'release_interval_minutes']) {
    if (out[key] === undefined || out[key] === null || out[key] === '') out[key] = tpl[key];
  }
  return { template: tpl, body: out };
}

module.exports = { listTemplates, getTemplate, mergeTemplateIntoBody };
