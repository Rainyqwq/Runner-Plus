/* NeverRun 真实链路客户端：GitHub Pages 静态页 → 边缘网关 → tyys。
 * 签名复用 protocol.js (WebCrypto)、轨迹复用 path.js；本文件只做编排，不重复实现协议。
 * 任务状态存 localStorage，墙钟到点即使关过页也会恢复执行。 */
import { resolveGeometry, buildPath, lapKmOf, haversine } from './path.js';
import { buildHeaders, parseJwtToken, imeiFromSession, encryptJsonsports } from './protocol.js';

const TYYS = 'http://www.tyys.zju.edu.cn/cgapp-server/';
export const LOGIN_URL = 'https://zjuam.zju.edu.cn/cas/login?service=' + TYYS + 'cas/appLogin';
const MARGIN_S = 2;
/* 只保留提交流水线真正用到的端点（APK 实证表的子集，不搬 141 条全表） */
const E = {
  uInfo: 'api/l/v6/u/info', getRoute: 'api/getRoute', termlist: 'api/l/v6/termlist',
  sportsId: 'api/l/v7/sportsId', inSportTime: 'api/l/v6.1/sporttype/inSportTime',
  invalidconf: 'api/l/v6.1/sports/invalidconf', prejudgment: 'api/l/v6.1/prejudgment',
  savesports: 'api/l/v7/savesports', sportDetailV7: 'api/l/v7/sport/detail',
  sportlistV7: 'api/l/v7/sportlist', termSportTotal: 'api/l/v6/termSportTotal',
};
export const STEPS = [['auth', 'Authenticating'], ['route', 'Fetching route info'], ['term', 'Getting term'],
  ['generate', 'Generating trajectory'], ['compute', 'Computing metrics'], ['prejudgment', 'Prejudgment [1/3]'],
  ['savesports', 'Submitting [2/3]'], ['sensor', 'Uploading sensor [3/3]']];

const GATE_KEY = 'neverrun-gateway', TASK_KEY = 'nr-live-task', GEO_KEY = 'nr-live-geometry', REC_KEY = 'nr-live-records';
const read = (k, d) => { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } };
const write = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 隐私模式退化为内存态 */ } };
export const getGateway = () => read(GATE_KEY, '');
export const setGateway = v => { const s = String(v || '').trim().replace(/\/+$/, ''); s ? write(GATE_KEY, s) : localStorage.removeItem(GATE_KEY); return s; };
const gate = () => { const g = getGateway().replace(/\/+$/, ''); if (!g) throw new Error('未配置网关：在 My Account 填入 Worker 地址'); return g + '/'; };
const uuid = () => crypto.randomUUID ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); });

/* ── 会话与已签名请求 ─────────────────────────────────────────────── */
const sessionOf = (token, username) => {
  const p = parseJwtToken(String(token || ''));
  if (!p.secret) throw new Error('token 需为完整 5 段 jwtToken（含 SECRET）');
  return { xh: String(username || ''), xm: '', cgAuthorization: p.cgAuthorization,
    secret: p.secret, imei: imeiFromSession(String(username || ''), String(token || '')) };
};
/** 发出的 query 按键排序，签名 canonical 也按键排序 —— 两种服务端假设都成立 */
const sortPairs = ps => [...ps].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
async function signedFetch(session, key, { query = {}, formPairs = null, method } = {}) {
  const path = E[key]; if (!path) throw new Error(`未配置端点: ${key}`);
  const q = new URLSearchParams(sortPairs(Object.entries(query))).toString();
  const signPath = '/' + path + (q ? '?' + q : '');
  const verb = method || (formPairs ? 'POST' : 'GET');
  const pairs = formPairs ? sortPairs(formPairs) : null;
  const ms = Date.now();
  const headers = await buildHeaders({ secret: session.secret, token: session.cgAuthorization,
    path: signPath, ms, imei: session.imei, formPairs: pairs });
  const gw = gate() + 'api/proxy?path=' + encodeURIComponent(path) + (q ? '&q=' + encodeURIComponent(q) : '');
  const r = await fetch(gw, { method: verb, headers,
    ...(pairs ? { body: pairs.map(([k, v]) => encodeURIComponent(k) + '=' + v).join('&') } : {}),
    signal: AbortSignal.timeout(30000) });
  const text = await r.text();
  let j; try { j = JSON.parse(text); } catch { throw new Error(`非 JSON 响应 (${r.status}): ${text.slice(0, 120)}`); }
  if (j.error && !j.code) throw new Error(j.error);
  return j;
}
const msgOf = c => ({ 2001: '登录过期，请重新登录', 2002: '非法的请求参数', 400: '参数错误',
  401: '签名验证失败', 405: '请求方式不支持' })[c] || `业务码 ${c}`;
const checksOf = data => {
  const raw = Array.isArray(data) ? data : Array.isArray(data?.data) ? data.data
    : Array.isArray(data?.checks) ? data.checks : Array.isArray(data?.datas) ? data.datas : [];
  const FAIL = new Set(['fail', 'failed', 'false', '0', 'no', 'invalid', '不通过', '未通过']);
  return raw.map(c => {
    if (!c || typeof c !== 'object') return { status: 'pass', content: String(c) };
    const s = String(c.isvalid ?? c.isValid ?? c.status ?? c.result ?? 'pass').toLowerCase();
    return { status: FAIL.has(s) ? 'fail' : 'pass', content: String(c.content ?? c.tip ?? JSON.stringify(c)) };
  });
};

/* ── 载荷：由 buildPath 的米制环构造真实 coordinate + jsonsports ──── */
const f6 = n => Number(n).toFixed(6);
const fmtLocal = ms => { // 服务端按北京时间解析裸时间串，绝不能传 UTC
  const d = new Date(ms + 8 * 3600000);
  return d.toISOString().slice(0, 19).replace('T', ' ');
};
const fmtHms = s => { s = Math.round(s); return `00:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const fmtPace = s => { s = Math.round(s); return `${String(Math.floor(s / 60)).padStart(2, '0')}'${String(s % 60).padStart(2, '0')}''`; };
function buildPayload(session, t, g, includeCoordinate) {
  const lapKm = lapKmOf(g), km = Number(t.distanceKm), totalS = Math.round(Number(t.totalMin) * 60);
  const p = buildPath(resolveGeometry({ ...g, laps: Math.max(0.05, km / lapKm) }),
    { paceMinPerKm: totalS / 60 / km, durationS: totalS, goalKm: km });
  // rings 已按逐秒速度曲线采样并投影为经纬度（总点数 ≈ totalS/2），按序累计；
  // 再重采样会让相邻点跨圈跳跃，coordinate.da 与真实里程不符。
  const flat = p.rings.flat(), n = Math.max(2, flat.length);
  const coordinate = []; let prev = null, da = 0;
  for (let i = 0; i < n; i++) {
    const [lo, la] = flat[i];   // speedResample 已投影为经纬度
    const d = prev ? haversine(prev[0], prev[1], lo, la) : 0; da += d;
    coordinate.push(i === 0
      ? { a: f6(la), v: '1', o: f6(lo), t: String(t.createdAt), s: '0.000000', ac: '30.000000', d: '0.000000', da: '0.000000', st: '0', sta: '0' }
      : { a: f6(la), v: '1', o: f6(lo), t: String(t.createdAt + Math.round(i / (n - 1) * totalS * 1000)),
          s: f6(p.avgSpeed * 0.98), ac: '5.000000', d: f6(d), da: f6(da), st: '0', sta: '0' });
    prev = [lo, la];
  }
  const odo = Number((da / 1000).toFixed(2));
  return { p, coordinate, payload: {
    xh: session.xh, sportId: t.sportId, currentDate: fmtLocal(t.createdAt),
    calorie: (odo * 66).toFixed(1), odometer: odo.toFixed(2),
    avgSpeed: (odo * 1000 / totalS * 3.6).toFixed(1),
    activeTime: fmtHms(totalS), beganPoint: p.beganPoint, endPoint: p.endPoint,
    isValid: '(null)', planRouteName: '紫金港田径场', modementMode: '2', routePolylineBh: '',
    endTime: fmtLocal(t.createdAt + totalS * 1000), beginTime: fmtLocal(t.createdAt), routeId: 18,
    phoneVersion: `iPhone iPad16,3,${session.imei}|6.0.3`, indoor: 0, alreadyPassPoint: '',
    name: session.xm || session.xh, stepCount: '0', isValidReason: '(null)', pace: [],
    avgPace: fmtPace(totalS / odo), lastOdometerTime: '00:00:03', minuteSpeed: [], maxSpeedPerHour: '0.00',
    minSpeedPerHour: '0.00', stepMinute: '0.00', alreadyPassPointResult: '', needPassPointCount: '0',
    randomPointStr: [], virtualGps: String(coordinate.length),
    ...(includeCoordinate ? { coordinate } : {}),
  } };
}

/* ── 8 步真实流水线：逐帧写入任务，前端每秒轮询即可看到进度 ───────── */
function push(t, ev) { t.events = [...(t.events || []), ev]; write(TASK_KEY, t); }
const save = t => write(TASK_KEY, t);
async function pipeline(t) {
  const session = sessionOf(read('neverrun-token', ''), read('neverrun-username', ''));
  const g = resolveGeometry(read(GEO_KEY, {}));
  const ev = (type, step, message = '') => push(t, { type, step, message });
  try {
    // 0 auth：真机流程专门取 u/info?xh= 拿 xm 填 name
    ev('wait', 'auth');
    let r = await signedFetch(session, 'uInfo', { query: { xh: session.xh } });
    if (r.code && r.code !== 200) throw new Error(msgOf(r.code));
    session.xm = r.data?.xm || '';
    ev('success', 'auth', `Authenticated as ${session.xh}${session.xm ? ' (' + session.xm + ')' : ''}`);
    // 1 route
    ev('wait', 'route');
    r = await signedFetch(session, 'getRoute');
    ev('success', 'route', `Location ${r.data?.name || '紫金港田径场'} ID=${r.data?.id ?? 18}`);
    // 2 term
    ev('wait', 'term');
    r = await signedFetch(session, 'termlist');
    ev('success', 'term', `Term ${r.data?.currentTerm || '本学期'}`);
    // 3 generate
    ev('wait', 'generate');
    const { p, coordinate, payload } = buildPayload(session, t, g, false);
    const full = { ...payload, coordinate };
    ev('success', 'generate', `Trajectory generated ${coordinate.length} GPS points`);
    // 4 compute
    ev('wait', 'compute');
    ev('success', 'compute', `Distance: ${payload.odometer} km · Avg speed: ${payload.avgSpeed} km/h · Begin(北京时间): ${fmtLocal(t.createdAt)}`);
    // 5 prejudgment
    ev('wait', 'prejudgment');
    const simple = JSON.stringify(payload);
    const enc = await encryptJsonsports(simple, session.secret);
    r = await signedFetch(session, 'prejudgment', { method: 'POST', formPairs: [['jsonsports', enc]] });
    if (r.code !== 200) throw new Error(`${msgOf(r.code)} (prejudgment)`);
    const checks = checksOf(r.data), failed = checks.filter(c => c.status === 'fail').map(c => c.content);
    ev('success', 'prejudgment', checks.length ? JSON.stringify(checks) : 'Prejudgment passed');
    if (failed.length) throw new Error(`预判未通过: ${failed.join('; ')}`);
    // 6 savesports：墙钟下限已在 statusOf 保证，这里直接提交
    ev('wait', 'savesports');
    const fullEnc = await encryptJsonsports(JSON.stringify(full), session.secret);
    r = await signedFetch(session, 'savesports', { method: 'POST', formPairs: [['jsonsports', fullEnc]] });
    if (r.code !== 200) throw new Error(`${msgOf(r.code)} (savesports)`);
    let review = null;
    try { review = await signedFetch(session, 'sportDetailV7', { query: { sportId: t.sportId } }); } catch { /* 回读失败不覆盖提交成功 */ }
    ev('success', 'savesports', `Submit result: ${JSON.stringify(r)}\ncheckStatus=${review?.data?.checkStatus ?? '?'}`);
    // 7 sensor：真机抓包验证的流程止于 savesports，显式跳过
    ev('success', 'sensor', 'Sensor upload skipped（真机流程止于 savesports）');
    t.status = 'done'; t.finishedAt = Date.now();
    t.result = { code: r.code, distance: Number(payload.odometer), duration: payload.activeTime,
      avgSpeed: Number(payload.avgSpeed), avgPace: payload.avgPace, points: coordinate.length,
      checkStatus: review?.data?.checkStatus ?? null, isValid: review?.data?.isValid ?? null,
      isValidReason: review?.data?.isValidReason ?? null, tip: r.message || '', review };
  } catch (e) {
    ev('error', 'savesports', e.message || String(e));
    t.status = 'failed'; t.error = e.message || String(e);
  }
  ev('done', 'done'); save(t); appendRecord(t);
}

/* ── 任务状态机 ───────────────────────────────────────────────────── */
function appendRecord(t) {
  const list = read(REC_KEY, []);
  if (!Array.isArray(list) || list.some(r => r.id === t.id)) return;
  const r = t.result || {};
  list.unshift({ id: t.id, sportId: t.sportId, mode: 'server',
    date: new Date(t.finishedAt || Date.now()).toLocaleString('zh-CN', { hour12: false }),
    createdAt: t.createdAt, finishedAt: t.finishedAt,
    distanceKm: Number(r.distance ?? t.distanceKm), duration: r.duration || '',
    avgSpeed: r.avgSpeed || '', avgPace: r.avgPace || '', points: r.points ?? 0,
    totalMin: t.totalMin, status: t.status, isValid: r.isValid ?? null,
    reason: r.isValidReason ?? null, events: t.events?.length || 0, result: r });
  write(REC_KEY, list.slice(0, 200));
}
function statusOf(t) {
  if (!t) return { status: 'none' };
  const now = Date.now();
  if (t.status === 'scheduled' && now >= t.submitAt) {
    t.status = 'running'; save(t);
    void pipeline(t);   // 后台执行，逐帧写盘；不阻塞每秒轮询
  }
  const elapsedS = Math.max(0, (now - t.createdAt) / 1000);
  return { ...t, remainS: Math.max(0, (t.submitAt - now) / 1000), elapsedS,
    progress: Math.min(100, elapsedS / Math.max(1, t.requiredS) * 100) };
}
function register(x) {
  const prev = read(TASK_KEY, null);
  if (prev && ['scheduled', 'running'].includes(prev.status)) throw new Error('已有进行中的任务');
  const totalMin = Number(x.total_min) > 0 ? Number(x.total_min) : 27;
  const t = { id: uuid(), status: 'scheduled', sportId: '',
    distanceKm: Number(x.distance_km) > 0 ? Number(x.distance_km) : 3.1,
    totalMin, requiredS: Math.round(totalMin * 60) + MARGIN_S,
    createdAt: Date.now(), submitAt: Date.now() + Math.round(totalMin * 60) * 1000 + MARGIN_S * 1000,
    events: [], result: null, error: '' };
  write(TASK_KEY, t);
  // 领号：真实 GET sportsId；以服务端领号时刻重设墙钟基准
  void (async () => {
    try {
      const s = sessionOf(read('neverrun-token', ''), read('neverrun-username', ''));
      const r = await signedFetch(s, 'sportsId');
      const sid = typeof r.data === 'string' ? r.data.trim() : String(r.data?.sportsId ?? '').trim();
      if (!sid) throw new Error('sportsId 返回为空（会话可能已过期）');
      const cur = read(TASK_KEY, null);
      if (cur && cur.id === t.id && cur.status === 'scheduled') {
        cur.sportId = sid; cur.createdAt = Date.now();
        cur.submitAt = cur.createdAt + Math.round(totalMin * 60) * 1000 + MARGIN_S * 1000;
        cur.requiredS = Math.round(totalMin * 60) + MARGIN_S;
        save(cur);
      }
    } catch (e) {
      const cur = read(TASK_KEY, null);
      if (cur && cur.id === t.id && cur.status === 'scheduled') {
        cur.status = 'failed'; cur.error = '领号失败：' + (e.message || e); save(cur);
      }
    }
  })();
  return statusOf(t);
}
function cancel(id) {
  const t = read(TASK_KEY, null);
  if (!t || (id && t.id !== id)) return { status: 'none' };
  if (['scheduled', 'running'].includes(t.status)) { t.status = 'cancelled'; save(t); }
  return statusOf(t);
}
async function records() {
  const token = read('neverrun-token', ''), username = read('neverrun-username', '');
  let total = 0, list = [], source = 'server';
  try {
    const s = sessionOf(token, username);
    const [r, c] = await Promise.all([
      signedFetch(s, 'sportlistV7', { query: { xh: s.xh, type: 1 } }),
      signedFetch(s, 'termSportTotal', { query: { xh: s.xh } }).catch(() => null)]);
    total = Number(c?.data?.total ?? c?.data ?? 0) || (Array.isArray(r.data) ? r.data.length : 0);
    list = (Array.isArray(r.data) ? r.data : []).map(x => ({
      id: x.sportId || x.id || uuid(), sportId: x.sportId || x.id || '', mode: 'server',
      date: x.beginTime || x.currentDate || '', distanceKm: Number(x.odometer ?? x.distance ?? 0),
      duration: x.activeTime || '', avgSpeed: x.avgSpeed || '', avgPace: x.avgPace || '',
      points: Number(x.virtualGps ?? 0), status: 'done', isValid: x.isValid ?? null,
      reason: x.isValidReason ?? null, events: 0, result: x }));
  } catch {
    source = 'local'; const l = read(REC_KEY, []);
    list = Array.isArray(l) ? l : []; total = list.length;
  }
  return { total, list, source };
}

/* ── 本地 API 分发：形状与 Node 后端一致，前端无需两套逻辑 ─────────── */
export async function call(path, body = {}, method = 'POST') {
  const [raw, qs = ''] = String(path).split('?', 2);
  const x = { ...(body && typeof body === 'object' ? body : {}), ...Object.fromEntries(new URLSearchParams(qs)) };
  switch (raw.replace(/^\/?api\//, '')) {
    case 'health': return { status: 'healthy', mode: 'live', loginUrl: LOGIN_URL,
      wallClock: { marginS: MARGIN_S, tickMs: 1000 }, gateway: !!getGateway() };
    case 'casChallenge': return { needKaptcha: false, challengeId: '' };
    case 'getToken': {
      const r = await fetch(gate() + 'api/getToken', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(x), signal: AbortSignal.timeout(30000) });
      const j = await r.json(); if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
      return j;
    }
    case 'verifyToken': {
      const s = sessionOf(x.token, x.username);
      try { const r = await signedFetch(s, 'uInfo', { query: { xh: s.xh } });
        return { xh: r.data?.xh || s.xh, xm: r.data?.xm || '', xymc: r.data?.xymc || '', token: x.token }; }
      catch { return { xh: s.xh, xm: '', xymc: '', token: x.token }; } // 网关未配时仍可进 UI
    }
    case 'trackConfig': {
      if (method === 'GET') return { values: resolveGeometry(read(GEO_KEY, {})), defaults: resolveGeometry(), range: {} };
      write(GEO_KEY, x); return { values: resolveGeometry(read(GEO_KEY, {})), defaults: resolveGeometry(), range: {} };
    }
    case 'records': return records();
    case 'run': return register(x);
    case 'run/status': {
      const t = read(TASK_KEY, null);
      if (x.sid !== undefined && !x.sid) return { status: 'none' };
      if (x.id && t && t.id !== x.id) return { status: 'none' };
      return statusOf(t);
    }
    case 'run/cancel': return cancel(x.id);
    default: throw new Error(`API 未命中: ${method} /api/${path}`);
  }
}
