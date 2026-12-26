// utils/glicko2.js —— Glicko-2 评分内核（纯函数，零外部依赖）
//
// 参考 Mark E. Glickman "Example of the Glicko-2 system"（2012）。
// 工作刻度：内部 σ/μ 使用 Glicko-2 归一化刻度（1500 分对应 μ=0，173.7178 分对应 1 单位 RD）。
// 事件驱动：每次「对局」= 一次结果（胜 1 / 平 0.5 / 负 0），对局前按 Glicko-2 规则对 RD 做
// 一次通胀（φ ← √(φ²+σ²)），从而在长期无对局时保持不确定性增长，符合 Glicko 的 RD 语义。
'use strict';

const SCALE = 173.7178;          // 分制缩放：1 个内部单位 = 173.7178 分
const DEFAULT_TAU = 0.5;         // 系统常数：约束波动率变化幅度（越小越平滑）
const EPSILON = 1e-6;            // 波动率迭代收敛阈值
const MIN_VOLATILITY = 0.01;     // 波动率下限，避免数值退化为 0
const EPS = 1e-9;                // 期望得分裁剪，避免 E→0/1 时精度爆炸

function g(phi) {
  return 1 / Math.sqrt(1 + (3 * phi * phi) / (Math.PI * Math.PI));
}

function expectedScore(mu, muJ, phiJ) {
  return 1 / (1 + Math.exp(-g(phiJ) * (mu - muJ)));
}

// 波动率更新：Illinois 变体求根（Glickman 2012 §3）
function updateVolatility(phi, v, delta, sigma, tau) {
  const a = Math.log(sigma * sigma);
  const phi2 = phi * phi;
  const d2 = delta * delta;

  const f = (x) => {
    const ex = Math.exp(x);
    const den = 2 * Math.pow(phi2 + v + ex, 2);
    const num = ex * (d2 - phi2 - v - ex);
    return num / den - (x - a) / (tau * tau);
  };

  let A = a;
  let B;
  if (d2 > phi2 + v) {
    B = Math.log(d2 - phi2 - v);
  } else {
    let k = 1;
    while (f(a - k * tau) < 0) k += 1;
    B = a - k * tau;
  }

  let fA = f(A);
  let fB = f(B);
  while (Math.abs(B - A) > EPSILON) {
    const C = A + ((A - B) * fA) / (fB - fA);
    const fC = f(C);
    if (fC * fB <= 0) {
      A = B;
      fA = fB;
    } else {
      fA = fA / 2;
    }
    B = C;
    fB = fC;
  }
  return Math.exp(A / 2);
}

/**
 * 计算一次对局后的新评分。
 * @param {{rating:number, deviation:number, volatility:number}} player 玩家当前状态
 * @param {{rating:number, deviation:number}} opponent 对手（题目）状态
 * @param {number} score 结果：1=胜 / 0.5=平 / 0=负
 * @returns {{rating:number, deviation:number, volatility:number}}
 */
function update(player, opponent, score) {
  const rating = Number(player && player.rating);
  const deviation = Number(player && player.deviation);
  const volatility = Math.max(MIN_VOLATILITY, Number(player && player.volatility) || 0.06);

  const mu = (rating - 1500) / SCALE;
  let phi = deviation / SCALE;
  const sigma = volatility;

  const muJ = (Number(opponent.rating) - 1500) / SCALE;
  const phiJ = Number(opponent.deviation) / SCALE;

  // 对局前 RD 通胀
  phi = Math.sqrt(phi * phi + sigma * sigma);

  const gJ = g(phiJ);
  const eJ = Math.min(1 - EPS, Math.max(EPS, expectedScore(mu, muJ, phiJ)));
  const v = 1 / (gJ * gJ * eJ * (1 - eJ));
  const s = Number(score);
  const delta = v * gJ * (s - eJ);

  const newSigma = updateVolatility(phi, v, delta, sigma, DEFAULT_TAU);
  const phiStar = Math.sqrt(phi * phi + newSigma * newSigma);
  const newPhi = 1 / Math.sqrt(1 / (phiStar * phiStar) + 1 / v);
  const newMu = mu + newPhi * newPhi * gJ * (s - eJ);

  return {
    rating: newMu * SCALE + 1500,
    deviation: newPhi * SCALE,
    volatility: newSigma
  };
}

module.exports = {
  SCALE,
  DEFAULT_TAU,
  update,
  // 供测试直接校验中间函数
  _internal: { g, expectedScore, updateVolatility }
};
