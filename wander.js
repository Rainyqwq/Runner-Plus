/** 真实跑步轨迹的横向状态模型：零依赖、确定性（同 seed 可复现）。
 *
 *  旧版每圈是「完美几何环 + 0.06m 正弦」，看着像圆规画的，不符合跑步常理。
 *  真机 GPS 轨迹的四个特征，这里逐条建模：
 *   1. 人不会踩着同一条线跑 → 一阶自回归（OU）缓慢换道，圈内持续摆动
 *   2. 多路径 / 卫星几何变化 → 沿弧长叠加 3 个不同周期的低频漂移
 *   3. 定位芯片高频抖动 → 白噪声
 *   4. 偶发丢星 / 重捕获 → 小概率瞬时跳点，随后指数回归
 *  每圈从同一个 rng 连续取相位，所以各圈形状不同、不再重合。
 *
 *  偏移始终夹在 [0, laneHalfW]（只有最外圈半幅能跑），不向内切道。
 *  前端 static/wander.js 是同款实现，两处公式必须逐字一致。 */
export function wanderSeries(n, { laneWander, gpsNoise, laneBase, laneHalfW, rng }) {
  const clamp = x => Math.max(0, Math.min(laneHalfW, x));
  const ph1 = rng() * 2 * Math.PI, ph2 = rng() * 2 * Math.PI, ph3 = rng() * 2 * Math.PI;
  let w = 0, jump = 0;
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const s = i / Math.max(1, n - 1);           // 归一化弧长
    // 1) OU 换道：相关 0.94，稳态幅度 ≈ laneWander
    w = 0.94 * w + 0.34 * laneWander * (rng() * 2 - 1);
    // 2) 低频漂移（周期为整圈的 3 / 7 / 13 倍）
    const drift = gpsNoise * (0.55 * Math.sin(2 * Math.PI * 3 * s + ph1)
      + 0.30 * Math.sin(2 * Math.PI * 7 * s + ph2)
      + 0.15 * Math.sin(2 * Math.PI * 13 * s + ph3));
    // 3) 高频抖动
    const hf = gpsNoise * 0.35 * (rng() * 2 - 1);
    // 4) 偶发跳点（约每 170 点一次），之后按 0.55 衰减回归
    if (rng() < 0.006) jump = gpsNoise * (1.2 + rng() * 1.8) * (rng() < 0.5 ? -1 : 1);
    jump *= 0.55;
    out[i] = clamp(laneBase + w + drift + hf + jump);
  }
  return out;
}

/** GPS 观测噪声（各向同性）：返回 [法向偏移, 切向偏移] 米。
 *
 *  与 wanderSeries 的区别很重要：wanderSeries 是**人真实跑的线**，必须待在半幅带内；
 *  这里是**定位误差**，GPS 点本来就会落在真实位置周围（开阔操场约 1~3m），
 *  各向同性、不夹在跑道带里。切向分量让轨迹不再是一条圆规画出来的完美跑道线。
 *  低频多路径 + 高频白噪 + 偶发丢星跳点，与 wanderSeries 同一套物理假设。 */
export function gpsScatter(n, { gpsNoise, rng }) {
  const pa = rng() * 2 * Math.PI, pb = rng() * 2 * Math.PI;
  const qa = rng() * 2 * Math.PI, qb = rng() * 2 * Math.PI;
  let jn = 0, jt = 0;
  const out = new Array(n);
  for (let i = 0; i < n; i++) {
    const s = i / Math.max(1, n - 1);
    const ln = gpsNoise * (0.62 * Math.sin(2 * Math.PI * 5 * s + pa)
      + 0.38 * Math.sin(2 * Math.PI * 11 * s + pb));
    const lt = gpsNoise * (0.62 * Math.sin(2 * Math.PI * 4 * s + qa)
      + 0.38 * Math.sin(2 * Math.PI * 9 * s + qb));
    const hn = gpsNoise * 0.48 * (rng() * 2 - 1);
    const ht = gpsNoise * 0.48 * (rng() * 2 - 1);
    if (rng() < 0.007) jn = gpsNoise * (1.2 + rng() * 1.6) * (rng() < 0.5 ? -1 : 1);
    if (rng() < 0.007) jt = gpsNoise * (1.2 + rng() * 1.6) * (rng() < 0.5 ? -1 : 1);
    jn *= 0.50; jt *= 0.50;
    out[i] = [ln + hn + jn, lt + ht + jt];
  }
  return out;
}
