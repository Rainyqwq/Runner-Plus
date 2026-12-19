/* 创高/浙大体艺协议层 · 浏览器精简版（零依赖，WebCrypto）
 * 与 Node 版 lib/protocol.js 公式一致，仅把 node:crypto 换成 SubtleCrypto。
 * 静态页不向校方服务器发请求；本模块用于本地验算签名头，证明公式等价。 */
const ENC = new TextEncoder();
const M64 = (1n << 64n) - 1n;
const FIXED_KEY = hexBytes('ad8dad2869c5e017303e5f48858db3129bf4d07a47d85beaaaa9d26f436d232a');
const ZERO_IV = new Uint8Array(16);
const INSERT_POS = [12, 28, 36, 38, 58];
const INSERT_CHARS = '199st';
export const APP_KEY_TYYS = 'azk3t4jrcfm5772t';
export const UA = 'zdapp/2.9.5(Linux;Android 9;samsung/TP1A.220624.014)';

function hexBytes(h) { const o = new Uint8Array(h.length / 2); for (let i = 0; i < o.length; i++) o[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16); return o; }
function toHex(b) { return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join(''); }
function b64(s) { return Uint8Array.from(atob(s), c => c.charCodeAt(0)); }
function b64enc(b) { return btoa(String.fromCharCode(...new Uint8Array(b))); }
const key = async (raw, alg = 'AES-CBC') => crypto.subtle.importKey('raw', raw, alg, false, ['encrypt', 'decrypt']);

/** WebCrypto 的 AES-CBC 强制 PKCS#7；用 iv=0 加密单块取前 16 字节 = AES-ECB 单块 */
async function ecbBlock(block, k) {
  const padded = new Uint8Array(32); padded.set(block);
  const out = await crypto.subtle.encrypt({ name: 'AES-CBC', iv: ZERO_IV }, k, padded);
  return new Uint8Array(out).slice(0, 16);
}
async function ecbEncrypt(plain, k) {
  const pad = 16 - (plain.length % 16);
  const padded = new Uint8Array(plain.length + pad);
  padded.set(plain); padded.fill(pad, plain.length);
  const out = new Uint8Array(padded.length);
  for (let i = 0; i < padded.length; i += 16) out.set(await ecbBlock(padded.slice(i, i + 16), k), i);
  return out;
}
async function ecbB64(plain, secret) {
  return b64enc(await ecbEncrypt(ENC.encode(plain), await key(ENC.encode(String(secret).slice(0, 16)))));
}

/** 精简 MD5（v1 头 / imei 派生用），标准 RFC 1321 */
export function md5(str) {
  const b = ENC.encode(str), n = ((b.length + 8) >> 6) + 1;
  const w = new Uint32Array(n * 16);
  for (let i = 0; i < b.length; i++) w[i >> 2] |= b[i] << (8 * (i & 3));
  w[b.length >> 2] |= 0x80 << (8 * (b.length & 3));
  const bits = BigInt(b.length) * 8n;
  w[n * 16 - 2] = Number(bits & 0xffffffffn); w[n * 16 - 1] = Number(bits >> 32n);
  const S = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,
             4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
  const K = new Uint32Array(64);
  for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
  let a=0x67452301|0, bb=0xefcdab89|0, c=0x98badcfe|0, d=0x10325476|0;
  for (let o = 0; o < n * 16; o += 16) {
    let A=a,B=bb,C=c,D=d;
    for (let j = 0; j < 64; j++) {
      let f, g;
      if (j < 16) { f = (B & C) | (~B & D); g = j; }
      else if (j < 32) { f = (D & B) | (~D & C); g = (5*j+1) % 16; }
      else if (j < 48) { f = B ^ C ^ D; g = (3*j+5) % 16; }
      else { f = C ^ (B | ~D); g = (7*j) % 16; }
      const t = (A + f + K[j] + w[o+g]) | 0;
      const rot = (t << S[j]) | (t >>> (32 - S[j]));
      A = D; D = C; C = B; B = (B + rot) | 0;
    }
    a=(a+A)|0; bb=(bb+B)|0; c=(c+C)|0; d=(d+D)|0;
  }
  return toHex(new Uint8Array(new Uint32Array([a,bb,c,d]).buffer));
}

/** splitmix64 finalizer，与 native cgapiEnrypt 一致 */
export function splitmix64(ms) {
  let o = BigInt(ms) & M64;
  o = ((o ^ (o >> 30n)) * 0xbf58476d1ce4e5b9n) & M64;
  o = ((o ^ (o >> 27n)) * 0x94d049bb133111ebn) & M64;
  return (o ^ (o >> 31n)) & M64;
}
export function insert199st(hex) {
  const a = [...hex]; INSERT_POS.forEach((p, i) => a.splice(p, 0, INSERT_CHARS[i])); return a.join('');
}
export function canonicalPath(pathAndQuery) {
  const [base, q = ''] = String(pathAndQuery).split('?', 2);
  const pairs = [...new URLSearchParams(q)].sort((x, y) => x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0);
  return base + pairs.map(([k, v]) => k + v).join('');
}
/** 表单 POST 的 canonical：path + 排序后的 key + 表单解码值（'+' 视为空格） */
export function canonicalPost(path, formPairs) {
  const base = String(path).split('?', 1)[0];
  const dec = v => { try { return decodeURIComponent(String(v)).replace(/\+/g, ' '); } catch { return String(v); } };
  return base + [...formPairs].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
    .map(([k, v]) => k + dec(v)).join('');
}
export const encryptJsonsports = async (json, secret) => encodeURIComponent(await ecbB64(json, secret));
/** jwtToken = <JWT>.<sig>.<SECRET>.<exp> */
export function parseJwtToken(tok) {
  const p = String(tok).split('.');
  if (p.length >= 4 && /^\d{13}$/.test(p[p.length - 1]))
    return { cgAuthorization: p.slice(0, -2).join('.'), secret: p[p.length - 2], exp: p[p.length - 1] };
  return { cgAuthorization: String(tok), secret: '', exp: '' };
}
export function imeiFromSession(studentId, token) {
  const d = md5(`00000000-0000-0000-0000-000000000000|${studentId}|${token}`);
  return `${d.slice(0,8)}-${d.slice(8,12)}-${d.slice(12,16)}-${d.slice(16,20)}-${d.slice(20,32)}`;
}

/** SECRET 信封 → 32 位 hex seed。
 *  SubtleCrypto 的 AES-CBC 解密会强制去 padding；追加一个构造块让末块恰为合法
 *  0x10 padding，剥离后即得到无 padding 的原始 32 字节。 */
export async function decodeSecret(secretB64) {
  const raw = b64(secretB64);
  if (raw.length < 52) throw new Error('SECRET 信封长度不足（需 52 字节）');
  const declared = new DataView(raw.buffer, raw.byteOffset, 4).getUint32(0, false);
  if (declared !== raw.length) throw new Error(`SECRET 长度字段不匹配: ${declared} != ${raw.length}`);
  const ct = raw.slice(20, 52), last = ct.slice(16, 32);
  const target = new Uint8Array(16);
  for (let i = 0; i < 16; i++) target[i] = last[i] ^ 0x10;
  const extra = await ecbBlock(target, await key(FIXED_KEY));
  const all = new Uint8Array(48); all.set(ct); all.set(extra, 32);
  const k = await key(FIXED_KEY);
  const out = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: raw.slice(4, 20) }, k, all));
  const seed = new TextDecoder().decode(out.slice(0, 32));
  if (!/^[0-9a-f]{32}$/i.test(seed)) throw new Error('SECRET 解出的 seed 不是 32 位 hex');
  return seed;
}
async function sha256(data) { return toHex(await crypto.subtle.digest('SHA-256', data)); }
export async function rawSign(secret, canonical, ms) {
  const seed = await decodeSecret(secret), be = new Uint8Array(8);
  let v = BigInt(ms) & M64; for (let i = 7; i >= 0; i--) { be[i] = Number(v & 0xffn); v >>= 8n; }
  const rev = [...seed].reverse().join('');
  const parts = [ENC.encode(seed), ENC.encode(canonical), be, ENC.encode(rev)];
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { all.set(p, o); o += p.length; }
  return insert199st(await sha256(all));
}
export async function buildClient(secret, ms) {
  return ecbB64(JSON.stringify({ heap: '0', root: '0', t: String(ms) }), secret);
}
/** 完整 7 个自定义头（+ 标准头）；静态页只用于本地验算，不外发 */
export async function buildHeaders({ secret, token, path, ms, imei, formPairs = null }) {
  const canonical = formPairs ? canonicalPost(path, formPairs) : canonicalPath(path);
  const [sign, client] = await Promise.all([rawSign(secret, canonical, ms), buildClient(secret, ms)]);
  return { 'app-key': APP_KEY_TYYS, cgAuthorization: token, v1: md5(String(ms)),
    timestamp: splitmix64(ms).toString(), sign, client, imei,
    'User-Agent': UA, Accept: '*/*', 'Accept-Language': 'en-US;q=1, zh-Hant-US;q=0.9',
    ...(formPairs ? { 'Content-Type': 'application/x-www-form-urlencoded' }
      : { 'Content-Type': 'application/json;charset=UTF-8' }) };
}
