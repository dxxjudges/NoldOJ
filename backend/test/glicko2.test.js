// test/glicko2.test.js —— Glicko-2 内核纯函数单测（不触库）
'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const glicko2 = require('../utils/glicko2');

const DEFAULT = { rating: 1500, deviation: 350, volatility: 0.06 };

describe('Glicko-2 内核', () => {
  it('默认新用户战胜同水平对手：评分上升、偏差下降', () => {
    const after = glicko2.update(DEFAULT, { rating: 1500, deviation: 80 }, 1);
    assert.ok(after.rating > 1500, `胜局后评分应上升，实际 ${after.rating}`);
    assert.ok(after.deviation < 350, `胜局后 RD 应收窄，实际 ${after.deviation}`);
    assert.ok(after.volatility > 0);
  });

  it('负局使评分下降', () => {
    const after = glicko2.update(DEFAULT, { rating: 1500, deviation: 80 }, 0);
    assert.ok(after.rating < 1500, `负局后评分应下降，实际 ${after.rating}`);
  });

  it('战胜更强对手比战胜更弱对手收益更大', () => {
    const weak = glicko2.update(DEFAULT, { rating: 1200, deviation: 80 }, 1);
    const strong = glicko2.update(DEFAULT, { rating: 1800, deviation: 80 }, 1);
    assert.ok(strong.rating > weak.rating, `强对手收益应更大：${strong.rating} vs ${weak.rating}`);
  });

  it('RD 低（置信度高）时单场变动更小', () => {
    const lowRD = glicko2.update({ rating: 1500, deviation: 60, volatility: 0.06 }, { rating: 1500, deviation: 80 }, 1);
    const highRD = glicko2.update({ rating: 1500, deviation: 350, volatility: 0.06 }, { rating: 1500, deviation: 80 }, 1);
    assert.ok(lowRD.rating < highRD.rating, `低 RD 变动应更小：${lowRD.rating} vs ${highRD.rating}`);
    assert.ok(Math.abs(lowRD.rating - 1500) < 60, '低 RD 单场不应出现大幅跳变');
  });

  it('平局评分基本不变（仍伴随 RD 收窄）', () => {
    const after = glicko2.update(DEFAULT, { rating: 1500, deviation: 80 }, 0.5);
    assert.ok(Math.abs(after.rating - 1500) < 1e-6);
    assert.ok(after.deviation < 350);
  });

  it('数值稳健：极端评分差不产生 NaN/Infinity', () => {
    const after = glicko2.update({ rating: 1000, deviation: 350, volatility: 0.06 }, { rating: 3000, deviation: 80 }, 1);
    assert.ok(Number.isFinite(after.rating));
    assert.ok(Number.isFinite(after.deviation));
    assert.ok(Number.isFinite(after.volatility));
  });
});
