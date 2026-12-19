/* NeverRun SPA —— 按 NeverRun-fe 源码契约实现的零依赖前端 */
import { GEOMETRY, GEOMETRY_RANGE, resolveGeometry, buildPath, lapKmOf } from './path.js';
const $ = s => document.querySelector(s);
const view = $('#view');
let pageHost = null;                     // 桌面合并页：把现有页面渲染到指定栏
const host = () => pageHost || view;
let routeSeq = 0;                        // 导航代次：过期的异步渲染一律丢弃
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

/* ── localStorage store（键名与前端 stores/user.ts 一致） ── */
const ls = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 隐私模式退化为内存态 */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
};
const store = {
  get username() { return ls.get('neverrun-username', ''); }, set username(v) { ls.set('neverrun-username', v); },
  get token() { return ls.get('neverrun-token', ''); }, set token(v) { ls.set('neverrun-token', v); },
  get password() { return ls.get('neverrun-password', ''); }, set password(v) { ls.set('neverrun-password', v); },
  get firstTime() { return ls.get('neverrun-first-time', true); }, set firstTime(v) { ls.set('neverrun-first-time', v); },
  get sportIds() { return ls.get('neverrun-sport-ids', []); }, set sportIds(v) { ls.set('neverrun-sport-ids', v); },
  get path() { return ls.get('neverrun-path', null); }, set path(v) { ls.set('neverrun-path', v); },
  clear() { for (const k of ['neverrun-username','neverrun-token','neverrun-password','neverrun-first-time','neverrun-sport-ids','neverrun-path']) ls.del(k); },
};

/* ── utils/codec.ts：PBKDF2 → AES-256-CBC，IV 前缀，base64 ── */
const PASSPHRASE = 'neverrun__', SALT = new Uint8Array([110,101,118,101,114,114,117,110]);
async function deriveKey() {
  const km = await crypto.subtle.importKey('raw', new TextEncoder().encode(PASSPHRASE), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name:'PBKDF2', salt:SALT, iterations:100000, hash:'SHA-256' },
    km, { name:'AES-CBC', length:256 }, false, ['encrypt','decrypt']);
}
async function encode(plain) {
  const key = await deriveKey(), iv = crypto.getRandomValues(new Uint8Array(16));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name:'AES-CBC', iv }, key, new TextEncoder().encode(plain)));
  const all = new Uint8Array(iv.length + ct.length); all.set(iv); all.set(ct, iv.length);
  return btoa(String.fromCharCode(...all));
}
async function decode(encoded) {
  const key = await deriveKey(), all = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
  const pt = await crypto.subtle.decrypt({ name:'AES-CBC', iv:all.slice(0,16) }, key, all.slice(16));
  return new TextDecoder().decode(pt);
}

/* ── transport：单一真实链路 ─────────────────────────────────────────
 * client.js 负责签名、8 步流水线与墙钟状态机，请求经 Worker 网关转发到 tyys。
 * 没有本地预演分支、没有双后端切换，网关地址只作为部署配置项。 */
import { call as clientCall, getGateway, setGateway, LOGIN_URL } from './client.js';
const call = (path, body, method = 'POST') => clientCall(path, body || {}, method);
const api = (path, body) => call(path, body, 'POST');
const get = path => call(path, null, 'GET');

/* ── 小组件 ── */
const $$ = s => [...document.querySelectorAll(s)];
const alert = (kind, text) => `<div class="alert ${kind}">${esc(text)}</div>`;
const card = (inner, cls = '') => `<div class="card ${cls}">${inner}</div>`;
const tabs = (items, active) => `<div class="tabs">${items.map(([k,t]) =>
  `<button data-tab="${k}" class="${k===active?'on':''}">${t}</button>`).join('')}</div>`;
const syncMode = () => {
  const el = $('#barMode'); if (!el) return;
  const on = !!getGateway();
  el.innerHTML = `<span class="chip ${on ? 'ok' : 'warn'}" id="modeChip">${on ? '实时' : '网关未配置'}</span>`;
};

let snackTimer = null;
function toast(msg) {
  const el = $('#snackbar'); if (!el) return;
  el.textContent = msg; el.classList.add('show');
  clearTimeout(snackTimer); snackTimer = setTimeout(() => el.classList.remove('show'), 2600);
}
/** Material ripple：在可点击元素上按指针位置扩散 */
function bindRipple() {
  document.addEventListener('pointerdown', e => {
    const el = e.target.closest('.btn,.nav-item,.list-item,.tabs button,.icon-btn,.seg-tabs button,.top-tabs button');
    if (!el) return;
    const r = el.getBoundingClientRect();
    const d = Math.hypot(r.width, r.height) * 2;  // 对角线：从任意点击点 scale(1) 即可覆盖宿主
    const s = document.createElement('span');
    s.className = 'ripple'; s.style.width = s.style.height = d + 'px';
    s.style.left = (e.clientX - r.left - d / 2) + 'px';
    s.style.top = (e.clientY - r.top - d / 2) + 'px';
    el.appendChild(s); s.addEventListener('animationend', () => s.remove());
  });
}

/* ── 登录状态 / 网页 HTML 登录自动化 ── */
let loginUrl = LOGIN_URL;
let casState = { needKaptcha: false, kaptchaUrl: null, challengeId: '' };
let htmlPending = false, accountMode = null, accountMsg = '', clipTimer = null, clipBusy = false;
const capSrc = () => casState.kaptchaUrl
  ? casState.kaptchaUrl + (casState.kaptchaUrl.includes('?') ? '&' : '?') + 't=' + Date.now() : '';
const loggedIn = () => !store.firstTime && !!store.token;
/** 回到 Run；hash 没变时 hashchange 不会触发，必须主动重绘 */
const gotoRun = () => { if (!location.hash || location.hash === '#/') void navigate(); else location.hash = '#/'; };

/** 从 appLogin 页面源码 / jwtToken 中解出凭据并验证；成功即写回登录态 */
async function verifySource(text) {
  const src = String(text || '').trim();
  if (!src) throw new Error('内容为空');
  let username, token;
  const m = src.match(/window\.app\.getUserName\('(\d+)',\s*'([^']+)'\)/);
  if (m) { username = m[1]; token = m[2]; }
  else {
    const j = src.match(/["']jwtToken["']\s*:\s*["']([^"']+)["']/);
    token = j ? j[1] : src;
    const u = src.match(/["']username["']\s*:\s*["']([^"']+)["']/);
    username = u ? u[1] : '';
  }
  const v = await api('verifyToken', { username, token });
  store.username = v.xh; store.token = v.token; store.firstTime = false;
  return v;
}

/** 剪贴板自动回填：网页 HTML 登录点按钮跳转后，回到本页自动完成验证 */
async function autoClipboard() {
  if (!htmlPending || clipBusy) return false;
  clipBusy = true;
  try {
    const text = await navigator.clipboard.readText();
    if (!text || !/getUserName\(|jwtToken|^eyJ/.test(text.trim())) return false;
    const el = $('#src'); if (el) el.value = text;
    await verifySource(text);
    htmlPending = false;
    sessionStorage.removeItem('nr-html-pending');
    accountMsg = ''; accountMode = null;
    gotoRun(); toast('已从剪贴板自动登录');
    return true;
  } catch (e) {
    if (e?.message && !/内容为空/.test(e.message)) toast(e.message);
    return 'error';
  } finally { clipBusy = false; }
}

/** 跳转后守护一段时间：回到本页时自动试读剪贴板，成功即停止；不打扰、不常驻 */
function startClipWatch() {
  if (clipTimer) return;
  let n = 0;
  clipTimer = setInterval(async () => {
    if (!htmlPending || ++n > 20) { clearInterval(clipTimer); clipTimer = null; return; }
    if (await autoClipboard() === true) { clearInterval(clipTimer); clipTimer = null; }
  }, 1500);
}

function openLoginPage(sameTab = false) {
  htmlPending = true;
  sessionStorage.setItem('nr-html-pending', '1');
  if (sameTab) location.assign(loginUrl);
  else window.open(loginUrl, '_blank', 'noopener');
  if (!sameTab) { toast('已打开登录页'); startClipWatch(); }
}

/** 未登录：两种登录选项 */
function loginPanel() {
  if (accountMode === 'password') {
    const cap = casState.needKaptcha ? `
      <label class="field">验证码</label>
      <div class="row tight" style="align-items:center;margin:0 0 8px">
        <img id="capImg" src="${esc(capSrc())}" alt="验证码"
             style="height:44px;border-radius:10px;border:1px solid var(--outline)">
        <button class="btn tonal sm" id="capRefresh">换一张</button></div>
      <input id="cap" placeholder="图中字符" autocomplete="off">` : '';
    return card(`
      <h3>账号密码</h3>
      <label class="field">学号</label>
      <input id="u" placeholder="学号" value="${esc(store.username)}">
      <label class="field">浙大通行证密码</label>
      <input id="p" type="password" placeholder="密码">
      ${cap}
      <div style="height:18px"></div>
      <button class="btn" id="go">登录</button>
      <button class="btn text sm" id="backOpt" style="margin-top:6px">返回</button>`);
  }
  if (accountMode === 'html') {
    return card(`
      <h3>网页 HTML 登录</h3>
      <div class="sub">跳转登录网址，登录后复制页面源码，返回自动完成验证。</div>
      <button class="btn" id="htmlOpen">打开登录页</button>
      <button class="btn text sm" id="htmlSame" style="margin-top:4px">在本页跳转</button>
      <div class="divider"></div>
      <label class="field">appLogin 源码 / jwtToken</label>
      <textarea id="src" rows="3" placeholder="window.app.getUserName('学号','<jwtToken>')"></textarea>
      <div class="row tight" style="margin-top:12px">
        <button class="btn tonal sm" id="htmlPaste">读取剪贴板</button>
        <button class="btn sm" id="htmlVerify">验证</button></div>
      <button class="btn text sm" id="backOpt" style="margin-top:10px">返回</button>`);
  }
  return card(`
    <h3>选择登录方式</h3>
    <button class="list-item" data-login="password">
      <span class="lead"><svg viewBox="0 0 24 24"><path d="M12 17a2 2 0 1 0 0-4 2 2 0 0 0 0 4Zm6-9h-1V6A5 5 0 0 0 7 6v2H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10a2 2 0 0 0-2-2ZM9 6a3 3 0 0 1 6 0v2H9V6Z"/></svg></span>
      <span class="txt"><b>账号密码</b><small>浙大通行证登录</small></span>
      <span class="trail">›</span></button>
    <button class="list-item" data-login="html">
      <span class="lead"><svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8l-6-6Zm-1 7V3.5L18.5 9H13Zm-4.5 8.5-2.8-2.8 1.1-1.1 1.7 1.7 4.2-4.2 1.1 1.1-5.3 5.3Z"/></svg></span>
      <span class="txt"><b>网页 HTML 登录</b><small>自动打开登录网址并回填</small></span>
      <span class="trail">›</span></button>`);
}

function accountPage() {
  if (!loggedIn()) {
    host().innerHTML = `<div class="section-title">登录</div>
      ${accountMsg ? alert('err', accountMsg) : ''}
      ${loginPanel()}
    ${backendCard()}`;
    $$('[data-login]').forEach(b => b.onclick = () => {
      accountMode = b.dataset.login; accountMsg = ''; accountPage();
    });
    if ($('#backOpt')) $('#backOpt').onclick = () => { accountMode = null; accountMsg = ''; accountPage(); };
    if ($('#capRefresh')) $('#capRefresh').onclick = () => { const i = $('#capImg'); if (i) i.src = capSrc(); };
    if ($('#go')) $('#go').onclick = passwordLogin;
    if ($('#htmlOpen')) $('#htmlOpen').onclick = () => openLoginPage(false);
    if ($('#htmlSame')) $('#htmlSame').onclick = () => openLoginPage(true);
    if ($('#htmlPaste')) $('#htmlPaste').onclick = async () => {
      const r = await autoClipboard();
      if (r === false) toast('未识别到登录内容');
    };
    if ($('#htmlVerify')) $('#htmlVerify').onclick = async () => {
      const b = $('#htmlVerify');
      if (b) { b.disabled = true; b.innerHTML = '<span class="btn-spin"></span>验证中…'; }
      try { await verifySource($('#src').value); accountMode = null; gotoRun(); toast('已登录'); }
      catch (e) { accountMsg = e.message; accountPage(); }
    };
    bindBackend();
    animateLocal();          // 登录页局部重绘（选方式/返回/错误提示）也走 stagger
    return;
  }
  const tok = String(store.token);
  host().innerHTML = `<div class="section-title">我的账号</div>
    ${accountMsg ? alert('ok', accountMsg) : ''}
    ${card(`
      <div class="kv"><span>学号</span><span>${esc(store.username)}</span></div>
      <div class="kv"><span>状态</span><span><span class="chip ok">已登录</span></span></div>
      <div class="kv"><span>Token</span><span class="mono">${esc(tok.slice(0, 28))}…</span></div>`)}
    ${card(`
      <button class="list-item" id="refetch" ${store.password ? '' : 'disabled'}>
        <span class="lead"><svg viewBox="0 0 24 24"><path d="M17.65 6.35A8 8 0 1 0 19.7 14h-2.1a6 6 0 1 1-1.5-4.1L13 13h7V6l-2.35 2.35Z"/></svg></span>
        <span class="txt"><b>刷新会话</b><small>${store.password ? '用已保存的密码重新换取 token' : '未保存密码'}</small></span></button>
      <button class="list-item" id="logout">
        <span class="lead"><svg viewBox="0 0 24 24"><path d="M10 17l1.4-1.4-2.6-2.6H17v-2H8.8l2.6-2.6L10 7l-5 5 5 5Zm9-14H5a2 2 0 0 0-2 2v4h2V5h14v14H5v-4H3v4a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2Z"/></svg></span>
        <span class="txt"><b>退出登录</b><small>清除本机的登录凭据</small></span></button>
      <button class="list-item" id="pathEntry">
        <span class="lead"><svg viewBox="0 0 24 24"><path d="M19 15.18V7c0-2.21-1.79-4-4-4s-4 1.79-4 4v10c0 1.1-.9 2-2 2s-2-.9-2-2V8.82C8.31 8.4 9 7.3 9 6c0-1.66-1.34-3-3-3S3 4.34 3 6c0 1.3.69 2.4 1.7 2.82V17c0 2.21 1.79 4 4 4s4-1.79 4-4V7c0-1.1.9-2 2-2s2 .9 2 2v8.18c-1 .41-1.7 1.4-1.7 2.57 0 1.52 1.23 2.75 2.75 2.75s2.75-1.23 2.75-2.75c0-1.17-.7-2.16-1.7-2.57Z"/></svg></span>
        <span class="txt"><b>跑步路径</b><small>轨迹参数与实时预览</small></span>
        <span class="trail">›</span></button>
      <button class="list-item" id="recEntry">
        <span class="lead"><svg viewBox="0 0 24 24"><path d="M13 3a9 9 0 1 0 8.5 12h-2.1A7 7 0 1 1 13 5v3l5-4-5-4v3ZM12 8v5l4 2-.8 1.4L10 14V8h2Z"/></svg></span>
        <span class="txt"><b>运动记录</b><small>总次数与每次详情</small></span>
        <span class="trail">›</span></button>`, 'flat')}
    ${backendCard()}`;
  $('#refetch').onclick = async () => {
    try {
      const plain = await decode(store.password);
      const t = await api('getToken', { username: store.username, password: await encode(plain) });
      const v = await api('verifyToken', { username: t.username, token: t.token });
      store.username = v.xh; store.token = v.token; accountMsg = '会话已刷新'; accountPage();
    } catch (e) { accountMsg = e.message; accountPage(); }
  };
  $('#logout').onclick = () => {
    store.clear(); accountMode = null; accountMsg = '';
    oneTask = null; oneShell = ''; stopOnePoll();
    toast('已退出登录'); accountPage();
  };
  $('#pathEntry').onclick = () => { location.hash = '#/path'; };
  if ($('#recEntry')) $('#recEntry').onclick = () => { location.hash = '#/records'; };
  bindBackend();
  animateLocal();            // 退出登录 / 刷新会话后的重绘同样入场
}


/** 部署配置：边缘网关地址（登录态/未登录态共用） */
const backendCard = () => card(`
      <button class="list-item" id="backendToggle">
        <span class="lead"><svg viewBox="0 0 24 24"><path d="M4 4h16a2 2 0 0 1 2 2v4h-2V6H4v4H2V6a2 2 0 0 1 2-2Zm0 12h16v-4h2v4a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-4h2v4Zm5-9h6v2h2V7a2 2 0 0 0-2-2H9a2 2 0 0 0-2 2v2h2V7Zm0 10h6v-2h2v2a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-2h2v2Z"/></svg></span>
        <span class="txt"><b>网关地址</b><small>${getGateway() ? esc(getGateway()) : '未配置 · 填入 Worker 地址'}</small></span>
        <span class="trail">›</span></button>
      <div id="backendForm" style="display:none">
        <label class="field">Worker 地址</label>
        <input id="backendUrl" placeholder="https://your-worker.workers.dev" value="${esc(getGateway())}">
        <div class="row tight" style="margin-top:10px">
          <button class="btn sm" id="backendSave">保存</button>
          <button class="btn tonal sm" id="backendClear">清除</button></div></div>`, 'flat');

function bindBackend() {
  if (!$('#backendToggle')) return;
  $('#backendToggle').onclick = () => {
    const f = $('#backendForm'); f.style.display = f.style.display === 'none' ? 'block' : 'none';
  };
  $('#backendSave').onclick = async () => {
    const v = String($('#backendUrl').value || '').trim();
    if (v && !/^https?:\/\//i.test(v)) { toast('请填写 http(s):// 开头的地址'); return; }
    setGateway(v);
    toast(v ? '网关已保存' : '网关已清除');
    syncMode(); accountPage();
    try { const h = await get('health'); if (h?.loginUrl) loginUrl = h.loginUrl; } catch { /* 用默认登录网址 */ }
  };
  $('#backendClear').onclick = () => {
    setGateway(''); oneTask = null; oneShell = ''; stopOnePoll();
    toast('网关已清除'); syncMode(); accountPage();
  };
}

async function passwordLogin() {
  const btn = $('#go');
  if (btn) { btn.disabled = true; btn.innerHTML = '<span class="btn-spin"></span>登录中…'; }
  const keep = { u: $('#u')?.value || '', p: $('#p')?.value || '', cap: $('#cap')?.value || '' };
  try {
    if (!keep.u.trim() || !keep.p) throw new Error('请输入学号和密码');
    const encPwd = await encode(keep.p);
    const t = await api('getToken', { username: keep.u.trim(), password: encPwd,
      authcode: keep.cap, challenge_id: casState.challengeId || '' });
    const v = await api('verifyToken', { username: t.username, token: t.token });
    store.username = v.xh; store.token = v.token; store.password = encPwd; store.firstTime = false;
    accountMode = null; accountMsg = '';
    gotoRun(); toast('已登录');
  } catch (e) {
    if (e.code === 'NEED_KAPTCHA') {
      casState.needKaptcha = true;
      const cid = e.data?.challenge_id || casState.challengeId;
      if (cid) casState = { ...casState, challengeId: cid, kaptchaUrl: `./api/casKaptcha?id=${encodeURIComponent(cid)}` };
    }
    accountMsg = e.message; accountPage();
    // 重绘后回填已输入内容
    if ($('#u')) $('#u').value = keep.u;
    if ($('#p')) $('#p').value = keep.p;
    if ($('#cap') && keep.cap) $('#cap').value = keep.cap;
  }
}

/* ── Run 页：一键 Run（自动取号 + 挂起等待 + 到点跑完 8 步） ── */
let oneTask = null, onePoll = null, oneShell = '', oneError = '';

const STATUS = { scheduled:'挂起等待中', running:'提交中', done:'已完成', failed:'失败', cancelled:'已取消' };
function stopOnePoll() { if (onePoll) { clearInterval(onePoll); onePoll = null; } }

const pathEntryCard = () => card(`
  <button class="list-item" id="pathEntryRun">
    <span class="lead"><svg viewBox="0 0 24 24"><path d="M19 15.18V7c0-2.21-1.79-4-4-4s-4 1.79-4 4v10c0 1.1-.9 2-2 2s-2-.9-2-2V8.82C8.31 8.4 9 7.3 9 6c0-1.66-1.34-3-3-3S3 4.34 3 6c0 1.3.69 2.4 1.7 2.82V17c0 2.21 1.79 4 4 4s4-1.79 4-4V7c0-1.1.9-2 2-2s2 .9 2 2v8.18c-1 .41-1.7 1.4-1.7 2.57 0 1.52 1.23 2.75 2.75 2.75s2.75-1.23 2.75-2.75c0-1.17-.7-2.16-1.7-2.57Z"/></svg></span>
    <span class="txt"><b>跑步路径</b><small>轨迹参数与实时预览</small></span>
    <span class="trail">›</span></button>
  <button class="list-item" id="recEntryRun">
    <span class="lead"><svg viewBox="0 0 24 24"><path d="M13 3a9 9 0 1 0 8.5 12h-2.1A7 7 0 1 1 13 5v3l5-4-5-4v3ZM12 8v5l4 2-.8 1.4L10 14V8h2Z"/></svg></span>
    <span class="txt"><b>运动记录</b><small>总次数与每次详情</small></span>
    <span class="trail">›</span></button>`, 'flat');

async function runPage() {
  if (!loggedIn()) {
    host().innerHTML = `<div class="section-title">Run</div>` + card(`
      <h3>尚未登录</h3>
      <div class="sub">在 My Account 选择一种登录方式。</div>
      <button class="btn" id="toAccount">前往登录</button>`);
    $('#toAccount').onclick = () => { location.hash = '#/account'; };
    return;
  }
  host().innerHTML = `<div class="section-title">Run</div><div id="runbox"></div>`;
  oneShell = '';  // 切回本页时 DOM 已重建，必须强制重绘状态卡
  paintRun();
  await refreshRun();
}

/** 每秒向服务端取一次状态：倒计时由服务端时间现算 */
async function refreshRun() {
  if (document.hidden) return;        // 后台标签页不轮询，回到前台立即补一次
  const seq = routeSeq;
  try {
    const s = await get('run/status' + (oneTask?.id ? '?id=' + encodeURIComponent(oneTask.id) : ''));
    if (seq !== routeSeq) return;   // 已切页，别用旧响应覆盖新页面状态
    oneTask = s.status === 'none' ? null : s;
  } catch { /* 保留上次状态 */ }
  paintRun(); syncOnePoll();
}

function syncOnePoll() {
  const active = oneTask && ['scheduled', 'running'].includes(oneTask.status);
  if (active && $('#runbox') && !onePoll) onePoll = setInterval(() => void refreshRun(), 1000);
  if (!active || !$('#runbox')) stopOnePoll();
}

/** 只在状态形态变化时重建 DOM；倒计时/进度原地改数字 */
function paintRun() {
  const box = $('#runbox'); if (!box) return;
  const s = oneTask, shell = s ? `${s.id}:${s.status}` : 'none';
  if (shell === oneShell) { if (s) updateRunBox(); else showRunError(); return; }
  oneShell = shell;
  if (!s) {
    box.innerHTML = card(`
      <div class="kv"><span>里程</span><span>${esc(Number(store.path?.distanceKm || 3.1).toFixed(2))} km</span></div>
      <div class="kv"><span>总用时</span><span>${esc(fmtClock(plannedTotalS()))}</span></div>
      <div class="divider"></div>
      <button class="btn" id="oneStart"><span class="ico"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg></span><span class="lbl">Run</span></button>
      <p class="muted" id="oneErr"></p>`) + pathEntryCard();
    $('#oneStart').onclick = startOne;
    $('#pathEntryRun').onclick = () => { location.hash = '#/path'; };
  if ($('#recEntryRun')) $('#recEntryRun').onclick = () => { location.hash = '#/records'; };
    animateLocal(box);
    showRunError();
    return;
  }
  const active = ['scheduled', 'running'].includes(s.status);
  box.innerHTML = card(`
    <div class="auto-head"><span class="chip" id="oneTag">${STATUS[s.status] || s.status}</span></div>
    <div class="kv auto-sid"><span>sportId</span><span class="mono">${esc(s.sportId || '')}</span></div>
    <div class="auto-clock"><span id="oneClockLabel">剩余</span><b class="hero" id="oneClock">—</b></div>
    <div class="progress"><i id="oneBar" style="width:0%"></i></div>
    <div class="wait-foot"><span id="oneElapsed"></span><span id="oneFootRight"></span></div>
    <div id="oneErrSlot"></div><div id="oneResultSlot"></div><p class="muted" id="oneEvents"></p>
    <div class="row tight" style="margin-top:14px" id="oneActions"></div>`) + pathEntryCard();
  const slot = $('#oneActions');
  slot.innerHTML = active
    ? `<button class="btn tonal sm" id="oneCancel">取消</button>`
    : `<button class="btn tonal sm" id="oneReset">新建</button>`;
  if ($('#oneCancel')) $('#oneCancel').onclick = cancelOne;
  if ($('#oneReset')) $('#oneReset').onclick = () => { oneTask = null; oneError = ''; paintRun(); };
  const pb = $('#oneBar');
  if (pb) { pb.classList.add('enter-bar');
    pb.addEventListener('animationend', () => pb.classList.remove('enter-bar'), { once: true }); }
  $('#pathEntryRun').onclick = () => { location.hash = '#/path'; };
  if ($('#recEntryRun')) $('#recEntryRun').onclick = () => { location.hash = '#/records'; };
  animateLocal(box);
  updateRunBox();
}

function updateRunBox() {
  const s = oneTask; if (!s || !$('#runbox')) return;
  const active = ['scheduled', 'running'].includes(s.status), tag = $('#oneTag');
  if (tag) {
    const changed = tag.dataset.st !== s.status;
    tag.textContent = STATUS[s.status] || s.status;
    tag.className = 'chip' + (s.status === 'done' ? ' ok' : s.status === 'failed' ? ' err' : s.status === 'scheduled' ? ' warn' : '');
    if (changed) { tag.dataset.st = s.status; tag.classList.remove('pop');
      void tag.offsetWidth; tag.classList.add('pop'); }
  }
  if ($('#oneClockLabel')) $('#oneClockLabel').textContent = s.status === 'running' ? '执行中' : '剩余';
  if ($('#oneClock')) $('#oneClock').textContent = active ? fmtClock(s.remainS) : (s.status === 'done' ? '✓' : '—');
  if ($('#oneBar')) $('#oneBar').style.width = Math.min(100, s.progress || 0) + '%';
  if ($('#oneElapsed')) $('#oneElapsed').textContent = `${fmtClock(s.elapsedS)} / ${fmtClock(s.requiredS)}`;
  if ($('#oneFootRight')) $('#oneFootRight').textContent = new Date(s.submitAt).toLocaleTimeString();
  const put = (sel, html) => {
    const el = $(sel);
    if (el && el.dataset.v !== html) { el.innerHTML = html; el.dataset.v = html; }
  };
  put('#oneErrSlot', s.error ? alert('err', s.error) : (oneError ? alert('err', oneError) : ''));
  put('#oneResultSlot', s.result ? `<pre class="auto-result">${esc(JSON.stringify(s.result, null, 2))}</pre>` : '');
  if ($('#oneEvents')) $('#oneEvents').textContent = s.events?.length
    ? `${s.events.length} 帧 · ${s.events.at(-1).step || s.events.at(-1).type}` : '';
}
function showRunError() {
  const el = $('#oneErr'); if (el) { el.textContent = oneError || ''; el.style.color = 'var(--error)'; }
}

/** 总用时（秒）：配速由里程/总用时反解 */
function plannedTotalS() {
  const m = Number(store.path?.totalMin);
  return Number.isFinite(m) && m > 0 ? Math.round(m * 60) : Math.round(Number(store.path?.distanceKm || 3.1) * 8 * 60);
}

async function startOne() {
  const btn = $('#oneStart'); if (btn) { btn.disabled = true; $('#oneStart .lbl').textContent = '启动中…'; }
  oneError = '';
  try {
    oneTask = await api('run', { username: store.username, token: store.token,
      distance_km: Number(store.path?.distanceKm || 3.1), total_min: plannedTotalS() / 60 });
    paintRun(); syncOnePoll();
  } catch (e) {
    oneError = /API 未命中|not found|404/i.test(e.message) ? `API 未命中：${e.message}` : e.message;
    showRunError();
    if (btn) { btn.disabled = false; $('#oneStart .lbl').textContent = 'Run'; }
  }
}
async function cancelOne() {
  try {
    const r = await api('run/cancel', { id: oneTask?.id });
    oneTask = r?.status === 'none' ? null : r;   // 与 refreshRun 同口径，避免显示 "none" 状态卡
    paintRun(); stopOnePoll();
  }
  catch (e) { oneError = e.message; updateRunBox(); }
}

/* ── 跑步路径设置：紧凑分组 + 拖动条/数字框实时联动 + 平滑动画 ── */
// 场地几何（直道/半径/方位角/质心/半幅带）由真实地形实测锁定，不再是控件
const P_META = {
  laneWander: ['跑线摆动', 'm'], gpsNoise: ['GPS 噪声', 'm'],
};
const P_TABS = [
  ['track', '轨迹', ['laneWander', 'gpsNoise']],
  ['run', '运动', []],
];
const METRIC_KEYS = ['里程', '时长', '均速', '配速', '单圈', '载荷点'];
let P = null, cv = null, ctx = null, pZoom = 1, pPan = [0, 0], pDrag = null, pBox = null;
let pTab = 'track', dispG = null, targetG = null, tweenId = null, tweenGen = 0, drawCache = null;
const REDUCED = window.matchMedia('(prefers-reduced-motion: reduce)');

function pathDefaults() { return { ...GEOMETRY, distanceKm: 3.21, totalMin: 27 }; }

/** 圈数 ↔ 目标里程双向联动：后端提交按 distanceKm/lapKm 换算圈数，两者必须一致 */
function syncFromLaps() {
  const g = resolveGeometry(P);
  P.distanceKm = Number((g.laps * lapKmOf(g)).toFixed(2));
  const el = $('#distanceKm'); if (el) el.value = P.distanceKm;
}
function syncFromDistance() {
  const g = resolveGeometry(P);
  // 浮点圈数：3.1km / 0.4007km ≈ 7.74 圈，最后一圈跑到半途
  P.laps = Math.max(0.05, Math.min(20, Math.round(P.distanceKm / lapKmOf(g) * 1000) / 1000));
  const c = document.querySelector('.ctl[data-key="laps"]');
  if (c) { c.querySelector('.rng').value = P.laps; c.querySelector('.num').value = P.laps; }
}
/** 设定运动时长即墙钟等待时长（领号 → 提交必须真的经过这么久） */
function wallWaitS() { return Number(P.totalMin || 0) * 60; }
/** 配速（min/km）由目标里程与总用时反解，不再作为独立控件 */
function paceOf(p) { return Number(p.totalMin || 0) > 0 ? Number(p.totalMin) / Number(p.distanceKm || 3.1) : 8; }
function fmtClock(s) {
  const t = Math.max(0, Math.ceil(s));
  return `${String(Math.floor(t / 3600)).padStart(2, '0')}:${String(Math.floor(t % 3600 / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

/** 停止画布 rAF 补间并释放画布引用；切页前必调，避免动画穿过已销毁的 DOM */
function stopTween() {
  tweenGen++;
  if (tweenId) cancelAnimationFrame(tweenId);
  tweenId = null; dispG = null; targetG = null; drawCache = null; cv = null; ctx = null;
}
function pathPage(msg = '') {
  if (store.firstTime) return firstTime();
  P = store.path ? { ...pathDefaults(), ...store.path } : pathDefaults();
  syncFromLaps();
  stopTween();
  host().innerHTML = `<div class="path-back"><button class="icon-btn" id="back" aria-label="返回">
      <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M20 11H7.8l5.6-5.6L12 4l-8 8 8 8 1.4-1.4L7.8 13H20v-2Z"/></svg>
    </button><span>路径设置</span></div>
    ${msg ? alert('ok', msg) : ''}
    <div class="path-layout">
      <div class="card path-canvas-card">
        <div class="path-head"><h3>轨迹</h3>
          <div class="seg-btns">
            <button class="icon-btn sm" id="zoomOut" aria-label="缩小">－</button>
            <button class="icon-btn sm" id="zoomIn" aria-label="放大">＋</button>
            <button class="icon-btn sm" id="resetView" aria-label="重置视图">⌖</button></div></div>
        <div class="canvas-box"><canvas id="cv"></canvas></div>
        <div class="metric-row" id="pm">${METRIC_KEYS.map(k =>
          `<div class="stat"><b>–</b><span>${k}</span></div>`).join('')}</div>
      </div>

      <div class="card path-panel">
        <div class="seg-tabs" id="ptabs">${P_TABS.map(([k, t]) =>
          `<button data-ptab="${k}" class="${k === pTab ? 'on' : ''}">${t}</button>`).join('')}</div>
        <div class="panel-body" id="pbody"></div>
      </div>`;
  $('#back').onclick = () => { location.hash = '#/'; };
  renderPanel();
  cv = $('#cv'); ctx = cv.getContext('2d');
  resizeCanvas(); scheduleDraw(true);
  $('#zoomIn').onclick = () => { pZoom = Math.min(6, pZoom * 1.25); redraw(dispG); };
  $('#zoomOut').onclick = () => { pZoom = Math.max(0.4, pZoom / 1.25); redraw(dispG); };
  $('#resetView').onclick = () => { pZoom = 1; pPan = [0, 0]; redraw(dispG); };
  bindCanvas();
}

/** 分组面板：一次只显示一组控件，避免同屏控件散乱 */
function renderPanel() {
  const [, , keys] = P_TABS.find(t => t[0] === pTab);
  const body = $('#pbody');
  body.innerHTML = keys.length
    ? `<div class="ctl-grid">${keys.map(ctlHtml).join('')}</div>`
    : `<div class="ctl-grid">
        <div class="field"><label>里程 <span class="unit">km</span></label>
          <input id="distanceKm" type="number" step="0.1" min="0.5" max="20" value="${P.distanceKm}"></div>
        <div class="field"><label>总用时 <span class="unit">min</span></label>
          <input id="totalMin" type="number" step="0.5" min="2" max="45" value="${P.totalMin}"></div>
      </div>`;
  $$('#ptabs button').forEach(btn => btn.onclick = () => {
    if (pTab === btn.dataset.ptab) return;
    pTab = btn.dataset.ptab;
    $$('#ptabs button').forEach(b => b.classList.toggle('on', b.dataset.ptab === pTab));
    renderPanel(); bindPanel();
  });
  bindPanel();
}

function ctlHtml(k) {
  const [label, unit] = P_META[k], [lo, hi, step] = GEOMETRY_RANGE[k];
  const digits = step < 0.001 ? 6 : step < 0.1 ? 2 : step < 1 ? 1 : 0;
  const pct = ((P[k] - lo) / (hi - lo) * 100).toFixed(1);
  return `<div class="ctl" data-key="${k}">
    <div class="ctl-head"><label>${label} <span class="unit">${unit}</span></label>
      <input class="num" type="number" min="${lo}" max="${hi}" step="${step}" value="${Number(P[k]).toFixed(digits)}"></div>
    <input class="rng" type="range" min="${lo}" max="${hi}" step="${step}" value="${P[k]}" style="--fill:${pct}%">
    <div class="ctl-hint"><span>${lo}</span><span>${hi} ${unit}</span></div></div>`;
}

/** 参数变更即生效：本地写入 store，并让引擎同步几何（取代「应用」按钮） */
let persistTimer = null;
function queuePersist() {
  clearTimeout(persistTimer);
  persistTimer = setTimeout(async () => {
    const g = resolveGeometry(P);
    store.path = { ...g, distanceKm: P.distanceKm, totalMin: P.totalMin,
      durationS: P.totalMin * 60, wallWaitS: P.totalMin * 60 };
    try { await api('trackConfig', g); } catch { /* 后端不可达时本地值已生效 */ }
  }, 160);
}

function bindPanel() {
  $$('.ctl').forEach(c => {
    const k = c.dataset.key, rngEl = c.querySelector('.rng'), num = c.querySelector('.num');
    const [lo, hi] = GEOMETRY_RANGE[k];
    const paint = () => rngEl.style.setProperty('--fill', ((P[k] - lo) / (hi - lo) * 100).toFixed(1) + '%');
    rngEl.oninput = () => {
      P[k] = Number(rngEl.value); num.value = rngEl.value;
      paint(); syncFromLaps(); scheduleDraw(); queuePersist();
    };
    num.oninput = () => {
      const v = Number(num.value); if (!Number.isFinite(v)) return;
      P[k] = Math.min(hi, Math.max(lo, v)); rngEl.value = P[k];
      paint(); syncFromLaps(); scheduleDraw(); queuePersist();
    };
    num.onblur = () => { num.value = P[k]; };
  });
  if ($('#distanceKm')) $('#distanceKm').oninput = e => {
    const v = Number(e.target.value);
    if (Number.isFinite(v) && v > 0) { P.distanceKm = v; syncFromDistance(); scheduleDraw(); queuePersist(); }
  };
  if ($('#totalMin')) $('#totalMin').oninput = e => {
    const v = Number(e.target.value);
    if (Number.isFinite(v) && v >= 2) { P.totalMin = Math.min(45, v); scheduleDraw(); queuePersist(); }
  };
}

/** 几何补间：按真实时间差做指数逼近，与屏幕刷新率无关；减少动态效果时直接到位。
 *  运行中的补间会自动追最新 targetG，不重启动画。 */
function scheduleDraw(immediate = false) {
  targetG = resolveGeometry(P);
  if (tweenId) return;
  if (!dispG || immediate || REDUCED.matches) { dispG = { ...targetG }; redraw(dispG); return; }
  const gen = tweenGen;
  let last = performance.now();
  const step = now => {
    if (gen !== tweenGen) { tweenId = null; return; }
    const dt = Math.min(64, now - last); last = now;
    const k = 1 - Math.exp(-dt / 70);
    let moving = false;
    for (const key of Object.keys(targetG)) {
      const d = targetG[key] - dispG[key];
      if (Math.abs(d) > 1e-7) { dispG[key] += d * k; moving = true; }
      else dispG[key] = targetG[key];
    }
    redraw(dispG);
    tweenId = moving ? requestAnimationFrame(step) : null;
  };
  tweenId = requestAnimationFrame(step);
}

function resizeCanvas() {
  if (!cv) return;
  const box = cv.parentElement, w = box.clientWidth;
  const h = Math.max(260, Math.min(520, Math.round(w * (w < 640 ? 0.90 : 0.70))));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  cv.style.width = w + 'px'; cv.style.height = h + 'px';
  cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  cv._w = w; cv._h = h;
}

/** 经纬度 → 米制（相对质心），供 Canvas 等比例绘制 */
function toMetric(rings, g) {
  const cL = Math.cos(g.centerLa * Math.PI / 180);
  return rings.map(r => r.map(([lo, la]) => [(lo - g.centerLo) * 111320 * cL, (la - g.centerLa) * 110574]));
}

/** 只改变化的数值，不重建 DOM、不触发逐帧弹跳 */
let metricNodes = null;
function updateMetrics(vals) {
  const pm = $('#pm'); if (!pm) return;
  if (!metricNodes || metricNodes.length !== pm.children.length || metricNodes[0]?.parentElement !== pm)
    metricNodes = [...pm.children].map(el => el.querySelector('b'));
  metricNodes.forEach((b, i) => { if (b && b.textContent !== vals[i]) b.textContent = vals[i]; });
}


/** 简洁终端投影示意：纯 Canvas 画出可辨识的田径场（塑胶跑道带 + 分道线 +
 *  内场草坪 + 球场线），不加载任何图片或地图瓦片。
 *  场地与轨迹共用同一米制旋转（与 path.js 的 toLonLat 一致），
 *  因此用户看到的形状就是路径在 App 终端里呈现的样子，也能直接核对方位角。 */
/** 场地几何只依赖锁定的常量（bearing/straight/bendR），与滑块无关 → 模块级只算一次。
 *  尺寸对照真实地形实测（紫金港东/西田径场高德地图区，0.332 m/px）：
 *   绿足球场 68×121m、跑道内沿 r36m、跑道带 ~11m（外沿 94×180m）、
 *   外围浅棕场地 95×168m、深红围栏 102×178m；全部与轨迹共用同一 bearing 旋转。 */
const FIELD = (() => {
  const g = resolveGeometry();
  const trackOuter = stadium(g, 11.0), trackInner = stadium(g, 0);
  const lanes = [1.22, 2.44, 3.66, 4.88, 6.10, 7.32, 8.54, 9.76].map(d => stadium(g, d));
  const ground = rotRect(47.5, 84, g);
  const fence = rotRect(51, 89, g);
  const pitchRect = rotRect(34, 60.4, g);
  const mid = [rotPoint(-34, 0, g), rotPoint(34, 0, g)];
  const penalty = v => rotRect(20.16, 8.25, g, v);
  const pitch = { mid, circleR: 9.15, boxes: [penalty(60.4 - 8.25), penalty(-60.4 + 8.25)] };
  return { trackOuter, trackInner, lanes, ground, fence, pitchRect, pitch };
})();

let paletteCache = null;
function palette() {
  if (!paletteCache) {
    const cs = getComputedStyle(document.documentElement), v = k => cs.getPropertyValue(k).trim();
    paletteCache = {
      bg: v('--surface-container') || '#f3edf7',
      surface: v('--surface') || '#fffbfe',
      secondary: v('--secondary-container') || '#e8def8',
      track: v('--track-surface') || '#ead7d0',
      ground: v('--ground') || '#e6d3ca',
      fence: v('--fence') || '#b15c52',
      field: v('--field') || '#dbe9d5',
      fieldLine: v('--field-line') || 'rgba(255,255,255,.72)',
      laneLine: v('--lane-line') || 'rgba(255,255,255,.55)',
      onSecondary: v('--on-secondary-container') || '#1d192b',
      outline: v('--outline-variant') || '#e7e0ec',
      primary: v('--primary') || '#6750a4',
      success: v('--success') || '#2e6b43',
      muted: v('--on-surface-variant') || '#49454f',
    };
  }
  return paletteCache;
}
/** 旋转矩形（局部 u 横向 / v 纵向，单位米），与 stadium 同一 bearing 约定 */
function rotRect(halfW, halfL, g, vc = 0) {
  const a = g.bearing * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  const p = (u, v) => [u * c - v * s, u * s + v * c];
  return [p(-halfW, vc - halfL), p(halfW, vc - halfL), p(halfW, vc + halfL), p(-halfW, vc + halfL)];
}
function rotPoint(u, v, g) {
  const a = g.bearing * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
  return [u * c - v * s, u * s + v * c];
}

/** 标准 400m 跑道的米制轮廓（旋转 bearing 后与轨迹同空间）；d 为外扩量 */
function stadium(g, d = 0) {
  const A = g.straight / 4, r = Math.max(1, g.bendR + d), seg = 40;
  const a = g.bearing * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), pts = [];
  for (let k = 0; k <= seg; k++) pts.push([r, -A + 2 * A * k / seg]);
  for (let k = 0; k <= seg; k++) { const t = Math.PI * k / seg; pts.push([r * Math.cos(t), A + r * Math.sin(t)]); }
  for (let k = 0; k <= seg; k++) pts.push([-r, A - 2 * A * k / seg]);
  for (let k = 0; k <= seg; k++) { const t = Math.PI + Math.PI * k / seg; pts.push([r * Math.cos(t), -A + r * Math.sin(t)]); }
  return pts.map(([u, v]) => [u * c - v * s, u * s + v * c]);
}

function redraw(g0) {
  if (!ctx || !cv || !g0) return;
  const g = resolveGeometry(g0);
  // laneWander / gpsNoise 是补间中间量，量化到控件步长（0.02）：
  // 60 帧补间里只重建几次几何，其余帧复用缓存绘制，形状观感不变、开销大幅下降。
  const q = v => Math.round(v * 50) / 50;
  const ql = v => Math.round(v * 100) / 100;   // 圈数量化到 0.01 圈（≈4m），里程联动时同样复用
  const key = [q(g.laneWander), q(g.gpsNoise), ql(g.laps), P.totalMin, P.distanceKm,
    g.laneBase, g.laneHalfW, g.centerLo, g.centerLa, g.bearing, g.straight, g.bendR].join('|');
  if (!drawCache || drawCache.key !== key) {
    const built = buildPath(g, { paceMinPerKm: paceOf(P), durationS: P.totalMin * 60, goalKm: P.distanceKm });
    const rings = toMetric(built.rings, g);
    const flat = rings.flat();
    let box;
    // 显示框把围栏纳入，保证场地全貌不出画布
    const shown = flat.concat(FIELD.trackOuter, FIELD.fence);
    const bx = shown.map(p => p[0]), by = shown.map(p => p[1]);
    box = [Math.min(...bx), Math.min(...by), Math.max(...bx), Math.max(...by)];
    drawCache = { key, built, rings, box, laps: g.laps };
  }
  const { built, rings, box } = drawCache;
  pBox = box;
  const W = cv._w, H = cv._h;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = palette().bg;
  ctx.fillRect(0, 0, W, H);

  const bw = pBox[2] - pBox[0], bh = pBox[3] - pBox[1];
  const sc = Math.min(W / (bw + 40), H / (bh + 40)) * pZoom;
  const cx = (pBox[0] + pBox[2]) / 2, cy = (pBox[1] + pBox[3]) / 2;
  const X = x => W / 2 + (x - cx) * sc + pPan[0];
  const Y = y => H / 2 - (y - cy) * sc + pPan[1];

  // 真实地形抽象：矩形场地 → 跑道带/分道线 → 绿足球场/球场线 → 轨迹 → 围栏
  const C = palette();
  const trace = (pts, close = true) => {
    ctx.beginPath();
    pts.forEach(([x, y], i) => i ? ctx.lineTo(X(x), Y(y)) : ctx.moveTo(X(x), Y(y)));
    if (close) ctx.closePath();
  };
  const k = Math.min(1.6, pZoom);
  trace(FIELD.ground); ctx.fillStyle = C.ground; ctx.fill();
  trace(FIELD.trackOuter); ctx.fillStyle = C.track; ctx.fill();
  trace(FIELD.trackInner); ctx.fillStyle = C.ground; ctx.fill();  // 端区与场地同色
  ctx.strokeStyle = C.laneLine; ctx.lineWidth = Math.max(0.6, 0.9 * k);
  for (const lane of FIELD.lanes) { trace(lane); ctx.stroke(); }
  trace(FIELD.pitchRect); ctx.fillStyle = C.field; ctx.fill();
  ctx.strokeStyle = C.outline; ctx.lineWidth = 1;
  trace(FIELD.trackOuter); ctx.stroke();
  trace(FIELD.trackInner); ctx.stroke();
  // 足球场：横向中线 + 中圈 + 两端禁区（矩形 + 弧）
  const marks = FIELD.pitch;
  ctx.strokeStyle = C.fieldLine; ctx.lineWidth = Math.max(0.7, 1.0 * k);
  ctx.beginPath(); ctx.moveTo(X(marks.mid[0][0]), Y(marks.mid[0][1]));
  ctx.lineTo(X(marks.mid[1][0]), Y(marks.mid[1][1])); ctx.stroke();
  ctx.beginPath(); ctx.arc(X(0), Y(0), marks.circleR * sc, 0, 2 * Math.PI); ctx.stroke();
  for (const b of marks.boxes) { trace(b); ctx.stroke(); }

  // 轨迹：primary 由淡到浓，最后一圈实线高亮
  rings.forEach((r, i) => {
    trace(r, false);
    const isLast = i === rings.length - 1;
    ctx.strokeStyle = C.primary;
    ctx.globalAlpha = isLast ? 1 : 0.16 + 0.34 * (i + 1) / rings.length;
    ctx.lineWidth = (isLast ? 2.6 : 1.3) * k;
    ctx.stroke();
  });
  ctx.globalAlpha = 1;
  const last = rings[rings.length - 1];
  for (const [pt, color] of [[rings[0][0], C.success], [last[last.length - 1], C.primary]]) {
    ctx.beginPath(); ctx.arc(X(pt[0]), Y(pt[1]), 5, 0, 2 * Math.PI);
    ctx.fillStyle = color; ctx.fill();
    ctx.strokeStyle = C.surface; ctx.lineWidth = 2; ctx.stroke();
  }
  // 最外圈深红细围栏（真实地形标志）
  ctx.strokeStyle = C.fence; ctx.lineWidth = Math.max(1.4, 2.0 * k);
  trace(FIELD.fence); ctx.stroke();
  ctx.font = '11px sans-serif';
  // 窄画布缩短标注并贴顶，避免与倾斜围栏左上角相交
  const label = W < 380 ? `400 m · ${(drawCache.laps ?? g.laps).toFixed(2)} 圈`
    : `400 m 田径场 · ${(drawCache.laps ?? g.laps).toFixed(2)} 圈 · ${g.bearing}°`;
  const tw = ctx.measureText(label).width + 20;
  if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(10, 2, tw, 22, 11); }
  else { ctx.beginPath(); ctx.rect(10, 2, tw, 22); }
  ctx.fillStyle = C.secondary; ctx.fill();
  ctx.fillStyle = C.onSecondary; ctx.fillText(label, 20, 17);

  // 指北：屏幕向上即正北，场地长轴相对它偏转 bearing，便于核对方向
  const nx = W - 24;
  ctx.strokeStyle = C.muted; ctx.fillStyle = C.muted; ctx.lineWidth = 1.2;
  ctx.beginPath(); ctx.moveTo(nx, 44); ctx.lineTo(nx, 20); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(nx - 3.5, 27); ctx.lineTo(nx, 20); ctx.lineTo(nx + 3.5, 27); ctx.stroke();
  ctx.font = '10px sans-serif'; ctx.textAlign = 'center';
  ctx.fillText('N', nx, 58); ctx.textAlign = 'start';

  // 细节：轻量 tonal 放大窗，沿用主色，不压深色蒙版
  if (W >= 380 && H >= 320) {
    const iw = 140, ih = 96, ix = W - iw - 12, iy = H - ih - 12;
    if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(ix, iy, iw, ih, 12); }
    else { ctx.beginPath(); ctx.rect(ix, iy, iw, ih); }
    ctx.fillStyle = C.bg; ctx.fill();
    ctx.strokeStyle = C.outline; ctx.lineWidth = 1; ctx.stroke();
    ctx.fillStyle = C.muted; ctx.font = '10px sans-serif'; ctx.fillText('细节', ix + 10, iy + 16);
    const seg = last, s0 = Math.floor(seg.length * 0.06);
    const pts = seg.slice(s0, Math.min(seg.length, s0 + 14));
    if (pts.length > 1) {
      const x0 = Math.min(...pts.map(p => p[0])), x1 = Math.max(...pts.map(p => p[0]));
      const y0 = Math.min(...pts.map(p => p[1])), y1 = Math.max(...pts.map(p => p[1]));
      const sc2 = Math.min((iw - 20) / (x1 - x0 || 1), (ih - 40) / (y1 - y0 || 1));
      const ox = ix + iw / 2 - (x0 + x1) / 2 * sc2, oy = iy + ih / 2 + (y0 + y1) / 2 * sc2;
      ctx.beginPath();
      pts.forEach(([x, y], i) => i ? ctx.lineTo(ox + x * sc2, oy - y * sc2)
        : ctx.moveTo(ox + x * sc2, oy - y * sc2));
      ctx.strokeStyle = C.primary; ctx.lineWidth = 1.6; ctx.stroke();
      ctx.fillStyle = C.primary;
      pts.forEach(([x, y]) => {
        ctx.beginPath(); ctx.arc(ox + x * sc2, oy - y * sc2, 1.8, 0, 2 * Math.PI); ctx.fill();
      });
    }
    ctx.fillStyle = C.muted; ctx.font = '9px sans-serif';
    ctx.fillText(`${pts.length} 点`, ix + 10, iy + ih - 8);
  }

  updateMetrics([built.odometer + ' km', built.activeTime, built.avgSpeed + ' km/h',
    built.avgPace + '/km', built.lapMeters + ' m', String(built.points)]);
  P.wallWaitS = built.totalS;
}

function bindCanvas() {
  const pointers = new Map();
  let pinchDist = 0;
  cv.onpointerdown = e => {
    cv.setPointerCapture(e.pointerId); pointers.set(e.pointerId, [e.clientX, e.clientY]);
    if (pointers.size === 1) pDrag = [e.clientX, e.clientY];
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()]; pinchDist = Math.hypot(a[0] - b[0], a[1] - b[1]);
    }
  };
  cv.onpointermove = e => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, [e.clientX, e.clientY]);
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (pinchDist) { pZoom = Math.max(0.4, Math.min(6, pZoom * d / pinchDist)); redraw(dispG); }
      pinchDist = d; return;
    }
    if (pDrag) {
      pPan[0] += e.clientX - pDrag[0]; pPan[1] += e.clientY - pDrag[1];
      pDrag = [e.clientX, e.clientY]; redraw(dispG);
    }
  };
  const up = e => { pointers.delete(e.pointerId); if (pointers.size < 2) pinchDist = 0; if (!pointers.size) pDrag = null; };
  cv.onpointerup = up; cv.onpointercancel = up;
  cv.onwheel = e => { e.preventDefault(); pZoom = Math.max(0.4, Math.min(6, pZoom * (e.deltaY < 0 ? 1.12 : 0.89))); redraw(dispG); };
}


/* ── 桌面合并工作台：Run 与 My Account 同屏，右栏再挂记录摘要 ────────── */
const isDesktop = () => matchMedia('(min-width:900px)').matches;

async function dashboardPage(seq) {
  if (seq !== routeSeq) return;
  view.innerHTML = `<div class="dash">
    <div class="dash-main" id="dashMain"></div>
    <aside class="dash-side" id="dashSide"></aside></div>`;
  try {
    pageHost = $('#dashMain'); await runPage();
    if (seq !== routeSeq) return;
    pageHost = $('#dashSide'); accountPage();
    pageHost = null;
    if (seq !== routeSeq) return;
    await sideRecords(seq);
  } finally { pageHost = null; }
}

/** 概览记录摘要：总次数 + 最近 3 条，点「查看全部」进记录页（桌面挂左栏平衡高度） */
async function sideRecords(seq) {
  if (seq !== routeSeq) return;
  const el = $('#dashMain') || $('#dashSide'); if (!el) return;
  let r;
  try { r = await api('records', { username: store.username, token: store.token }); }
  catch (e) { r = { total: 0, list: [], source: 'local', error: e.message }; }
  if (seq !== routeSeq) return;
  const rows = (r.list || []).slice(0, 3).map(x => `
    <button class="list-item rec-row" data-rec="all">
      <span class="lead"><svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm1 5h-2v6l5 3 1-1.7-4-2.3V7Z"/></svg></span>
      <span class="txt"><b>${esc(x.distanceKm ?? '—')} km · ${esc(x.duration || x.avgPace || '—')}</b>
        <small>${esc(x.date || '')}</small></span></button>`).join('');
  el.insertAdjacentHTML('beforeend', card(`
    <div class="rec-summary"><span>运动记录</span><b>${r.total || 0}</b><small>次</small></div>
    <div class="divider"></div>${rows || `<div class="muted">${esc(r.error || '暂无记录')}</div>`}
    <button class="btn tonal sm" id="sideRecAll">查看全部</button>`, 'flat'));
  animateAdded(el.lastElementChild);   // 异步后插，playEnter 可能已跑完
  $('#sideRecAll').onclick = () => { location.hash = '#/records'; };
  $$('[data-rec="all"]').forEach(b => b.onclick = () => { location.hash = '#/records'; });
}

/* ── 记录页：总次数 + 每一次的详细信息 ────────────────────────────── */
let recSel = 0;
function recDetailHtml(x) {
  if (!x) return card('<div class="muted">选择左侧一条记录查看详情</div>');
  const kv = (k, v) => `<div class="kv"><span>${k}</span><span>${esc(v ?? '—')}</span></div>`;
  const st = x.status === 'done' || x.isValid === 1 ? 'ok'
    : (x.status === 'failed' || x.isValid === 0) ? 'err' : 'warn';
  const stText = x.status === 'done' ? '已完成'
    : (x.status || '—');
  return card(`
    <div class="auto-head"><span class="chip ${st}">${esc(stText)}</span>
      <span class="muted">${esc(x.date || '')}</span></div>
    <div class="divider"></div>
    ${kv('sportId', x.sportId)}
    ${kv('里程', (x.distanceKm ?? '—') + ' km')}
    ${kv('时长', x.duration)}
    ${kv('均速', (x.avgSpeed ?? '—') + (x.avgSpeed ? ' km/h' : ''))}
    ${kv('配速', x.avgPace)}
    ${kv('载荷点', x.points)}
    ${kv('事件帧', x.events)}
    ${kv('有效性', x.isValid === null || x.isValid === undefined ? '待审核' : (x.isValid ? '有效' : '无效'))}
    ${kv('原因码', x.reason)}
    ${kv('来源', x.mode === 'server' ? '服务端' : '本地缓存')}
    ${(x.result || x.raw) ? `<div class="divider"></div><pre class="auto-result">${esc(JSON.stringify(x.result || x.raw, null, 2))}</pre>` : ''}`);
}
const recStatus = x => x.status === 'done' ? '已完成'
  : x.status === 'failed' ? '失败' : x.status === 'cancelled' ? '已取消' : (x.status || '—');
let recData = null, recSig = '';
function paintRecords(r) {
  const list = r?.list || [];
  if (recSel >= list.length) recSel = 0;
  const total = $('#recTotal'), box = $('#recList'), det = $('#recDetail');
  if (!box) return;
  recData = r;
  if (total) total.innerHTML = `<b>${r?.total ?? 0}</b><small>次</small>`;
  const src = $('#recSource'); if (src) src.textContent = r?.source === 'local' ? '本地缓存' : '服务端记录';
  // 列表签名不变时绝不重建 DOM：ripple 动画不会被打断，也省掉 O(n) 重排
  const sig = `${r?.source}|${list.length}|${list.map(x => x.id).join(',')}`;
  if (sig !== recSig) {
    recSig = sig;
    box.innerHTML = list.length ? card(list.map((x, i) => `
      <button class="list-item rec-row" data-rec="${i}">
        <span class="lead"><svg viewBox="0 0 24 24"><path d="M19 15.18V7c0-2.21-1.79-4-4-4s-4 1.79-4 4v10c0 1.1-.9 2-2 2s-2-.9-2-2V8.82C8.31 8.4 9 7.3 9 6c0-1.66-1.34-3-3-3S3 4.34 3 6c0 1.3.69 2.4 1.7 2.82V17c0 2.21 1.79 4 4 4s4-1.79 4-4V7c0-1.1.9-2 2-2s2 .9 2 2v8.18c-1 .41-1.7 1.4-1.7 2.57 0 1.52 1.23 2.75 2.75 2.75s2.75-1.23 2.75-2.75c0-1.17-.7-2.16-1.7-2.57Z"/></svg></span>
        <span class="txt"><b>${esc(x.distanceKm ?? '—')} km · ${esc(x.duration || x.avgPace || '—')}</b>
          <small>${esc(x.date || '')} · ${esc(recStatus(x))}</small></span>
        <span class="trail">›</span></button>`).join(''))
      : card('<div class="muted">暂无记录。完成一次 Run 后会自动出现在这里。</div>');
  }
  $$('[data-rec]').forEach(b => b.classList.toggle('on', Number(b.dataset.rec) === recSel));
  if (det) det.innerHTML = recDetailHtml(list[recSel]);
}
function selectRecord(i) {
  recSel = i;
  $$('[data-rec]').forEach(b => b.classList.toggle('on', Number(b.dataset.rec) === i));
  const det = $('#recDetail');
  if (det) det.innerHTML = recDetailHtml(recData?.list?.[i]);
}
async function recordsPage(seq) {
  host().innerHTML = `<div class="rec-head">
      <button class="icon-btn" id="recBack" aria-label="返回">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M20 11H7.8l5.6-5.6L12 4l-8 8 8 8 1.4-1.4L7.8 13H20v-2Z"/></svg></button>
      <div><div class="section-title" style="margin:0">运动记录</div><span class="muted" id="recSource"></span></div>
      <div class="rec-total" id="recTotal"></div></div>
    <div class="rec-layout"><div id="recList"></div><div id="recDetail"></div></div>`;
  $('#recBack').onclick = () => { location.hash = '#/'; };
  recSig = '';
  $('#recList').onclick = e => {
    const b = e.target.closest('[data-rec]');
    if (b) selectRecord(Number(b.dataset.rec));
  };
  try { const r = await api('records', { username: store.username, token: store.token });
    if (seq === routeSeq) paintRecords(r); }
  catch (e) { if (seq !== routeSeq) return;
    const l = $('#recList'); if (l) l.innerHTML = alert('err', e.message);
    const d = $('#recDetail'); if (d) d.innerHTML = ''; }
}

/* ── 路由 / 导航 ── */
function setNav(h) {
  const cur = h === '/account' ? 'account' : 'run';  // Path / Records 归在 Run 下
  $$('[data-nav]').forEach(b => b.classList.toggle('on', b.dataset.nav === cur));
  moveGlider(cur);
  const top = h === '/records' ? 'records' : 'overview';
  $$('[data-top]').forEach(b => b.classList.toggle('on', b.dataset.top === top));
}
async function route(seq) {
  syncMode();
  const h = location.hash.replace(/^#/, '') || '/';
  setNav(h);
  if (h !== '/path') stopTween();
  if (h === '/records') return recordsPage(seq);
  if (h === '/path') return loggedIn() ? pathPage() : runPage();
  if (isDesktop() && (h === '/' || h === '/account' || h === '/first-time')) return dashboardPage(seq);
  if (h === '/account' || h === '/first-time') return accountPage();
  return runPage();
}
/** 统一导航：等异步页面落地后再播入场动画，避免旧内容与新内容叠在一起 */
const prepView = () => view.classList.add('nav-prep');
const releaseView = () => view.classList.remove('nav-prep');
async function navigate() {
  const seq = ++routeSeq;
  prepView();                    // 在任何 DOM 写入/await 之前隐藏容器
  try {
    await route(seq);
  } catch (e) {
    if (seq === routeSeq) { releaseView(); toast('加载失败'); }
    return;
  }
  if (seq !== routeSeq) return;  // 过期导航：预备态留给最新一次导航解除
  // releaseView 与 animateView 必须在同一同步块：浏览器不会绘制「无动画初始态」的中间帧
  releaseView();
  if (!$('#runbox')) stopOnePoll();
  animateView();
}
/* ── Material motion 编排 ──────────────────────────────────────────────
 * 内容块每次路由都是新建 DOM，直接加 .enter 即可；不 remove/reflow，
 * 因此不存在"重播导致的闪烁"，动画结束清类释放合成层。 */
/** 入场编排：作用于 root 内的内容块；同步加类，浏览器不会绘制「无初始态」的中间帧 */
const ENTER_SEL = '.card,.section-title,.path-back,.rec-head,.alert';
function animateLocal(root = host()) {
  if (!root) return;
  const els = root.querySelectorAll(ENTER_SEL);
  els.forEach((el, i) => {
    el.style.setProperty('--i', Math.min(i, 6));
    el.classList.add('enter');
    el.addEventListener('animationend', () => el.classList.remove('enter'), { once: true });
  });
  return els;
}
/** 单个后插块（异步请求返回后才写入 DOM）补入场初始态 */
function animateAdded(el, i = 6) {
  if (!el) return;
  el.style.setProperty('--i', i);
  el.classList.add('enter');
  el.addEventListener('animationend', () => el.classList.remove('enter'), { once: true });
}
function playEnter() { animateLocal(view); }
/** 底导 active indicator：在两栏中心之间滑动 */
function moveGlider(cur) {
  const g = $('#navbar .nav-glider'), n = $('#navbar');
  if (!g || !n) return;
  const W = n.clientWidth, idx = cur === 'account' ? 1 : 0;
  g.style.transform = `translateX(${(idx + 0.5) * W / 2 - 32}px)`;
}

function animateView() {
  // 上一次淡入还在跑时不重启：新内容沿用剩余进度顺滑显出，避免快速切页反复从头淡入
  playEnter();   // 内容块 stagger：即便整页淡入不重播，新块仍依次入场
  const running = view.getAnimations().some(a => a.animationName === 'fade' && a.playState === 'running');
  if (running) return;
  view.classList.remove('view-in'); view.classList.add('view-in');
  view.addEventListener('animationend', () => view.classList.remove('view-in'), { once: true });
}
window.addEventListener('hashchange', () => { void navigate(); });
let wasDesktop = isDesktop();
window.addEventListener('resize', () => {
  if (location.hash === '#/path' && cv) { resizeCanvas(); redraw(dispG); }
  moveGlider(location.hash === '#/account' ? 'account' : 'run');
  const d = isDesktop();
  if (d !== wasDesktop) { wasDesktop = d; void navigate(); }
});
$$('[data-top]').forEach(b => b.onclick = () => {
  const to = b.dataset.top === 'records' ? '#/records' : '#/';
  if (location.hash !== to) location.hash = to;
});
$$('[data-nav]').forEach(b => b.onclick = () => {
  const to = b.dataset.nav === 'account' ? '#/account' : '#/';
  if (location.hash !== to) location.hash = to;
});
$('#theme').onclick = () => {
  const dark = document.documentElement.classList.toggle('dark');
  paletteCache = null;                     // 主题变了，tonal 配色缓存失效
  ls.set('neverrun-theme', dark ? 'dark' : 'light');
  if (location.hash === '#/path') redraw(dispG);
};
if (ls.get('neverrun-theme', 'light') === 'dark') document.documentElement.classList.add('dark');

/* ── 启动 ── */
bindRipple();
try {
  const h = await get('health');
  if (h?.loginUrl) loginUrl = h.loginUrl;
  casState = await api('casChallenge', {});
} catch { /* 后端不可达时用兜底登录网址 */ }
// 「在本页跳转」回来后恢复自动化状态
if (sessionStorage.getItem('nr-html-pending') === '1') htmlPending = true;
window.addEventListener('focus', () => { void autoClipboard(); });
window.addEventListener('pageshow', () => { void autoClipboard(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if ($('#runbox')) void refreshRun();
  void autoClipboard();
});
if (htmlPending) { void autoClipboard(); startClipWatch(); }
void navigate();
