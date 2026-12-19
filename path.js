/* 前端同款几何引擎（与 lib/track.js / lib/geometry.js 公式一致，纯 JS 零依赖）。
   拖动条实时调用本模块本地重绘，避免每帧网络往返；「与后端校验」按钮再对齐一次。 */
import { wanderSeries, gpsScatter } from './wander.js';
export const GEOMETRY = {
  straight: 172.0, bendR: 36.0, bearing: 10.2,
  centerLo: 120.083258, centerLa: 30.305258,
  laneHalfW: 0.60, laneBase: 0.22,
  laps: 8, laneWander: 0.34, gpsNoise: 0.85,
};
export const GEOMETRY_RANGE = {
  laneWander: [0, 1.2, 0.02], gpsNoise: [0, 2.0, 0.02],
};
export function resolveGeometry(o = {}) {
  const g = { ...GEOMETRY };
  const num = k => Number(o[k]);
  if (Number.isFinite(num('laps'))) g.laps = Math.max(0.05, Math.min(20, num('laps')));
  if (Number.isFinite(num('laneWander'))) g.laneWander = Math.min(1.2, Math.max(0, num('laneWander')));
  if (Number.isFinite(num('gpsNoise'))) g.gpsNoise = Math.min(2.0, Math.max(0, num('gpsNoise')));
  g.laps = Math.max(0.05, Math.round(g.laps * 1000) / 1000);
  return g;
}
export function rng(seed = 20260512) {
  let s = seed >>> 0;
  return () => { s = (Math.imul(1664525, s) + 1013904223) >>> 0; return s / 4294967296; };
}
const M_LON = 111320, M_LAT = 110574;
const R = 6371000;
export function haversine(lo1, la1, lo2, la2) {
  const p1 = la1 * Math.PI / 180, p2 = la2 * Math.PI / 180;
  const dp = (la2 - la1) * Math.PI / 180, dl = (lo2 - lo1) * Math.PI / 180;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
export const DECAY = 8; // 每圈配速衰减（s/km），与后端 config.decay 一致
/** 与后端 lib/geometry.js 同式 */
export const lapMeters = g => g.straight + 2 * Math.PI * (g.bendR + g.laneBase);
export const lapKmOf = g => lapMeters(g) / 1000;
/** 按弧长比例截断一圈（直道/半圆点密度不同，不能按点数比例截） */
function partialCount(loop, frac) {
  if (frac >= 1) return loop.length;
  const c = new Float64Array(loop.length);
  for (let i = 1; i < loop.length; i++)
    c[i] = c[i - 1] + Math.hypot(loop[i][0] - loop[i - 1][0], loop[i][1] - loop[i - 1][1]);
  const tgt = frac * c[c.length - 1];
  let i = 1; while (i < c.length && c[i] < tgt) i++;
  return Math.max(2, Math.min(loop.length, i + 1));
}
const fmtPace = s => { s = Math.round(s); return `${String(Math.floor(s / 60)).padStart(2, '0')}'${String(s % 60).padStart(2, '0')}''`; };
const fmtHms = s => { s = Math.round(s); return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };

/** 一圈标准跑道（局部米制坐标）：右直道 → 上半圆 → 左直道 → 下半圆 */
function uvLoop(g, m = 600) {
  const seg = Math.max(8, Math.round(m / 4)), A = g.straight / 4, r = g.bendR, pts = [];
  for (let k = 0; k <= seg; k++) pts.push([r, -A + 2 * A * k / seg]);
  for (let k = 0; k <= seg; k++) { const t = Math.PI * k / seg; pts.push([r * Math.cos(t), A + r * Math.sin(t)]); }
  for (let k = 0; k <= seg; k++) pts.push([-r, A - 2 * A * k / seg]);
  for (let k = 0; k <= seg; k++) { const t = Math.PI + Math.PI * k / seg; pts.push([r * Math.cos(t), -A + r * Math.sin(t)]); }
  return pts;
}
/** 沿闭合凸跑道的外法线外扩 d 米 */
function outward(loop, d) {
  const N = loop.length;
  return loop.map(([u, v], i) => {
    const a = loop[i === 0 ? N - 1 : i - 1], b = loop[i === N - 1 ? 0 : i + 1];
    let tx = b[0] - a[0], ty = b[1] - a[1];
    const L = Math.hypot(tx, ty) || 1; tx /= L; ty /= L;
    let nx = ty, ny = -tx;
    if (u * nx + v * ny < 0) { nx = -nx; ny = -ny; }
    return [u + nx * d, v + ny * d];
  });
}
/** 米制 (u,v) → 绕质心旋转方位角后投影到经纬度 */
export function toLonLat(u, v, g) {
  const a = g.bearing * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  const du = u * c - v * s, dv = u * s + v * c;
  return [g.centerLo + du / (M_LON * Math.cos(g.centerLa * Math.PI / 180)),
          g.centerLa + dv / M_LAT];
}

/** 按后端 simulate() 同款逐秒速度曲线，把一圈的弧长点重采样成「时间均匀」的 GPS 点。
 *  GPS 是定时间隔打点、速度在变 → 点间距必然不均；旧版等弧长取样看着太规整。 */
function speedResample(metric, want, paceK, lapFracKm, R, g) {
  const nSec = Math.max(2, Math.round(lapFracKm * paceK));
  const base = 1000 / paceK, ph = R() * 2 * Math.PI, cum = [0];
  for (let i = 0; i < nSec; i++) {
    const v = base * (1 + 0.05 * Math.sin(2 * Math.PI * i / 240 + ph) + (R() * 0.1 - 0.05));
    cum.push(cum[cum.length - 1] + Math.max(v, 1));
  }
  const totalM = cum[cum.length - 1], out = [];
  for (let j = 0; j < want; j++) {
    const t = j / Math.max(1, want - 1) * nSec;
    const ti = Math.min(Math.floor(t), nSec - 1);
    const f = cum[ti] / totalM * (metric.length - 1);
    const a = Math.min(metric.length - 2, Math.floor(f)), k = f - a;
    const u = metric[a][0] + (metric[a + 1][0] - metric[a][0]) * k;
    const v = metric[a][1] + (metric[a + 1][1] - metric[a][1]) * k;
    out.push(toLonLat(u, v, g));
  }
  return out;
}

/** 生成可绘制的轨迹：每圈一条折线（经纬度），并给出与后端载荷严格一致的指标。
 *  指标全部本地即时计算，公式复刻后端 simulate()：
 *    totalS = Σ round(lapKm·(pace0 + DECAY·k))，载荷点数 V = round(totalS/2)。
 *  因此拖动时无需任何网络请求即可实时显示精确值。 */
export function buildPath(g, { paceMinPerKm = 8.0, durationS = null, goalKm = null } = {}) {
  const RNG = rng(), loop = uvLoop(g), N = loop.length;
  const rings = [], lanes = [], nLaps = Math.ceil(g.laps);
  const base = outward(loop, g.laneBase), normals = outward(loop, g.laneBase + 0.01);
  const nx = new Float64Array(N), ny = new Float64Array(N);
  const tx = new Float64Array(N), ty = new Float64Array(N);
  for (let i = 0; i < N; i++) {
    nx[i] = (normals[i][0] - base[i][0]) / 0.01;
    ny[i] = (normals[i][1] - base[i][1]) / 0.01;
    const a = loop[i === 0 ? N - 1 : i - 1], b = loop[i === N - 1 ? 0 : i + 1];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    tx[i] = (b[0] - a[0]) / L; ty[i] = (b[1] - a[1]) / L;
  }
  const lapKm = lapKmOf(g);
  const targetKm = g.laps * lapKm;
  const perLapKm = targetKm / g.laps;
  const pace0 = paceMinPerKm * 60;
  // 与 coordinate 载荷点数一致：V = round(totalS/2)，按圈分配显示点
  let previewS = 0;
  for (let k = 0; k < nLaps; k++)
    previewS += Math.round(perLapKm * Math.min(1, g.laps - k) * (pace0 + DECAY * k));
  if (durationS > 0) previewS = Math.max(2, Math.round(durationS));
  const perRing = Math.max(24, Math.round(previewS / 2 / nLaps));
  const P0 = { ...g }; // 固定 pace 基准，避免重复计算时抖动
  for (let l = 0; l < nLaps; l++) {
    const frac = Math.min(1, g.laps - l);
    const count = partialCount(loop, frac);
    // 人的真实跑线（夹在半幅带内）
    const ls = wanderSeries(count, { laneWander: g.laneWander, gpsNoise: g.gpsNoise,
      laneBase: g.laneBase, laneHalfW: g.laneHalfW, rng: RNG });
    lanes.push(ls.reduce((a, b) => a + b, 0) / ls.length);
    // GPS 观测误差（各向同性，含切向，不夹在跑线带里）
    const scatter = gpsScatter(count, { gpsNoise: g.gpsNoise, rng: RNG });
    const metric = [];
    for (let i = 0; i < count; i++) {
      const [dn, dt] = scatter[i], d = ls[i] + dn;
      metric.push([loop[i][0] + nx[i] * d + tx[i] * dt,
                   loop[i][1] + ny[i] * d + ty[i] * dt]);
    }
    rings.push(speedResample(metric, perRing, pace0 + DECAY * l, perLapKm * frac, RNG, P0));
  }
  // 后端做了「目标里程」校准，前端按同一个目标值显示，保证预览与提交逐值一致
  const odometer = goalKm > 0 ? Number(goalKm.toFixed(2)) : Number(targetKm.toFixed(2));
  let totalS = 0;
  for (let k = 0; k < nLaps; k++) {
    const frac = Math.min(1, g.laps - k);
    totalS += Math.round(perLapKm * frac * (pace0 + DECAY * k));
  }
  // 用户按「距离 + 总时长」设定时，后端 simulate 会把速度曲线重采样到该秒数
  if (durationS > 0) totalS = Math.max(2, Math.round(durationS));
  const points = Math.max(2, Math.round(totalS / 2)); // 后端 coordinate 采样点数 V
  const fmtXY = ([lo, la]) => `${la.toFixed(6)}|${lo.toFixed(6)}`;
  const first = rings[0][0], lastRing = rings[rings.length - 1];
  return {
    rings, lanes, loopMetric: loop, lapMeters: Math.round(odometer * 1000 / g.laps), odometer, totalS,
    activeTime: fmtHms(totalS), avgSpeed: (odometer * 1000 / totalS * 3.6).toFixed(1),
    avgPace: fmtPace(totalS / odometer), points,
    beganPoint: fmtXY(first), endPoint: fmtXY(lastRing[lastRing.length - 1]),
    center: [g.centerLo, g.centerLa],
  };
}
