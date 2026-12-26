// services/sensitive.js —— 敏感词过滤（第 19 项）：发文章 / 评论 / 讨论 / 回复时命中即拒绝
//
// 词库来源（按优先级）：
//   1. backend/config/sensitive.txt：每行一个词，# 开头的行与空行忽略（可选，不存在则用内置词库）
//   2. 内置最小词库（保证开箱即用）
// 匹配口径：统一小写并剔除空白与常见分隔符号后做子串包含判断，
// 可挡「法 轮 功」「赌-博」这类简单拆字；不做拼音/同音字识别。
const fs = require('fs');
const path = require('path');

const WORD_FILE = path.join(__dirname, '..', 'config', 'sensitive.txt');

// 内置最小词库：仅作默认兜底，实际运营建议用 config/sensitive.txt 覆盖
const DEFAULT_WORDS = [
  '法轮功', '六四事件', '代开发票', '办证刷单', '网络博彩', '赌博网站',
  '色情直播', '裸聊', '枪支弹药', '毒品交易', '冰毒'
];

function loadWords() {
  try {
    if (fs.existsSync(WORD_FILE)) {
      const words = fs.readFileSync(WORD_FILE, 'utf8')
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line && !line.startsWith('#'));
      if (words.length > 0) return words;
    }
  } catch {
    // 读取失败按内置词库处理，不影响主流程
  }
  return DEFAULT_WORDS;
}

const WORDS = loadWords();

// 归一化：小写 + 去空白与常见分隔符，避免简单穿插符号绕过
function normalize(text) {
  return String(text ?? '').toLowerCase().replace(/[\s·.,\-_*|/\\~`'"!@#$%^&()+=[\]{}<>?：；，。！？、（）【】《》]/g, '');
}

// 返回命中的敏感词（归一化后的词），未命中返回空字符串
function findSensitive(text) {
  const normalized = normalize(text);
  if (!normalized) return '';
  for (const word of WORDS) {
    const w = normalize(word);
    if (w && normalized.includes(w)) return word;
  }
  return '';
}

// 校验并返回统一的错误响应体（未命中返回 null）
function checkContent(text) {
  const hit = findSensitive(text);
  if (!hit) return null;
  // 不回显具体命中的词，避免暴露词库内容
  return { code: 1, reason: 'ERR_SENSITIVE_CONTENT', message: '内容包含敏感词，请修改后重试。' };
}

module.exports = { findSensitive, checkContent };
