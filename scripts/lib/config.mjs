import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readJsonSafe, withFileLock, writePrivateJsonAtomic } from './io-utils.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const VALID_NOTIFY_MODES = ['on', 'away', 'off'];
const PROXY_ENV_KEYS = ['http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'];

export const DEFAULT_CONFIG = {
  feishu: { appId: '', appSecret: '', domain: 'feishu', proxy: '' },
  security: { allowedOpenIds: [], autoBindFirstUser: false, groupPolicy: 'mention', riskyCommandApproval: 'on', approvalTimeoutSeconds: 120, allowExternalMcpTargets: false },
  agy: { bin: '', defaultCwd: os.homedir(), defaultMode: 'auto', defaultModel: '', defaultEffort: '', favoriteDirs: [], proxy: '', timeoutSeconds: 3600, maxConcurrentRuns: 4, warmSessionPool: true, engine: 'acp' },
  notifications: { defaultReceiveId: '', defaultReceiveIdType: 'open_id', defaultTopicChatId: '', stopHookEnabled: true, stopNotifyMode: 'on', awayIdleSeconds: 120 },
};

const jsonStatCache = new Map();
let agyBinCache = { pathEnv: null, bin: '', ts: 0 }, proxyCache = { key: null, ts: 0, value: '' };

export const getPluginRoot = () => path.resolve(__dirname, '..', '..');
export const getConfigDir = () => (process.env.FEISHU_REMOTE_CONFIG_DIR ? path.resolve(process.env.FEISHU_REMOTE_CONFIG_DIR) : path.join(os.homedir(), '.config', 'antigravity-feishu'));
export const getConfigPath = () => path.join(getConfigDir(), 'config.json');
export const getStatePath = () => path.join(getConfigDir(), 'state.json');
export const getUserAuthPath = () => path.join(getConfigDir(), 'user-auth.json');
export const getApprovalsDir = () => path.join(getConfigDir(), 'approvals');
export const getHandoffsDir = () => path.join(getConfigDir(), 'handoffs');
export const getLogPaths = () => { const d = getConfigDir(); return { outLog: path.join(d, 'daemon.log'), errLog: path.join(d, 'daemon.err.log'), pidFile: path.join(d, 'daemon.pid') }; };

export const resolveRiskyApprovalEnabled = (cfg) => String(cfg?.security?.riskyCommandApproval || 'on').trim().toLowerCase() !== 'off';
export const resolveStopNotifyMode = (cfg) => { const n = cfg?.notifications || {}; if (n.stopHookEnabled === false) return 'off'; const m = String(n.stopNotifyMode || '').trim().toLowerCase(); return VALID_NOTIFY_MODES.includes(m) ? m : 'on'; };

const normUserAuth = (p, defAt = 0) => ({ accessToken: String(p?.accessToken || '').trim(), refreshToken: String(p?.refreshToken || '').trim(), expiresAt: Number(p?.expiresAt || 0), refreshExpiresAt: Number(p?.refreshExpiresAt || 0), scope: String(p?.scope || '').trim(), tokenType: String(p?.tokenType || 'Bearer').trim() || 'Bearer', domain: String(p?.domain || 'feishu').trim().toLowerCase() === 'lark' ? 'lark' : 'feishu', updatedAt: Number(p?.updatedAt || defAt) });
export const loadUserAuth = () => { const p = readJsonSafe(getUserAuthPath(), null); return p && typeof p === 'object' ? normUserAuth(p, 0) : null; };
export const saveUserAuth = (auth) => { const n = normUserAuth(auth, Date.now()); writePrivateJsonAtomic(getUserAuthPath(), n); return n; };
export const clearUserAuth = () => { try { fs.rmSync(getUserAuthPath(), { force: true }); return true; } catch { return false; } };

const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
function mergeConfig(base, override) {
  const ov = isObj(override) ? override : {}, sec = { ...base.security, ...(isObj(ov.security) ? ov.security : {}) }, agy = { ...base.agy, ...(isObj(ov.agy) ? ov.agy : {}) };
  sec.allowedOpenIds = Array.isArray(sec.allowedOpenIds) ? [...sec.allowedOpenIds] : [];
  agy.favoriteDirs = Array.isArray(agy.favoriteDirs) ? [...agy.favoriteDirs] : [];
  return { feishu: { ...base.feishu, ...(isObj(ov.feishu) ? ov.feishu : {}) }, security: sec, agy, notifications: { ...base.notifications, ...(isObj(ov.notifications) ? ov.notifications : {}) } };
}
const normalizeState = (s) => ({ chats: isObj(s?.chats) ? s.chats : {}, lastP2pChatByOpenId: isObj(s?.lastP2pChatByOpenId) ? s.lastP2pChatByOpenId : {}, lastTopicChatId: String(s?.lastTopicChatId || '').trim(), panelActionUsage: isObj(s?.panelActionUsage) ? s.panelActionUsage : {} });

function loadCachedJson(filePath, normalizeFn, { strict = false, bypassCache = false, clone = true } = {}) {
  let st;
  try { st = fs.statSync(filePath, { bigint: true }); }
  catch (err) { if (err?.code === 'ENOENT') { jsonStatCache.delete(filePath); return normalizeFn(null); } if (strict) throw err; return normalizeFn(null); }
  const stamp = `${st.ino}:${st.mtimeNs}:${st.size}`, cached = !bypassCache ? jsonStatCache.get(filePath) : null;
  if (cached && cached.stamp === stamp) return clone ? structuredClone(cached.data) : cached.data;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') { if (strict) throw new Error(`Invalid JSON root object in ${filePath}`); return normalizeFn(null); }
    const norm = normalizeFn(parsed);
    if (jsonStatCache.size >= 32) jsonStatCache.delete(jsonStatCache.keys().next().value);
    jsonStatCache.set(filePath, { stamp, data: norm });
    return clone ? structuredClone(norm) : norm;
  } catch (err) { if (strict) throw err; return normalizeFn(null); }
}

function saveCachedJson(filePath, data) {
  writePrivateJsonAtomic(filePath, data);
  try { const st = fs.statSync(filePath, { bigint: true }); jsonStatCache.set(filePath, { stamp: `${st.ino}:${st.mtimeNs}:${st.size}`, data: structuredClone(data) }); } catch { jsonStatCache.delete(filePath); }
  return data;
}

export function ensureConfigDir() { const d = getConfigDir(); fs.mkdirSync(d, { recursive: true, mode: 0o700 }); try { fs.chmodSync(d, 0o700); } catch {} return d; }
export const loadConfig = () => loadCachedJson(getConfigPath(), (p) => mergeConfig(DEFAULT_CONFIG, p));
export const loadConfigReadonly = () => loadCachedJson(getConfigPath(), (p) => mergeConfig(DEFAULT_CONFIG, p), { clone: false });
export const saveConfig = (cfg) => saveCachedJson(getConfigPath(), mergeConfig(DEFAULT_CONFIG, cfg));
export const loadState = () => loadCachedJson(getStatePath(), normalizeState);
export const loadStateReadonly = () => loadCachedJson(getStatePath(), normalizeState, { clone: false });
export const saveState = (state) => saveCachedJson(getStatePath(), normalizeState(state));

const BYPASS_LOCK_CACHE = process.platform === 'win32';
const withLockedUpdate = (lockName, loadFn, saveFn, mutator) => withFileLock(path.join(getConfigDir(), lockName), () => { const latest = loadFn(); return typeof mutator === 'function' && mutator(latest) === false ? latest : saveFn(latest); });
export const updateConfig = (mutator) => withLockedUpdate('.config.lock', () => loadCachedJson(getConfigPath(), (p) => mergeConfig(DEFAULT_CONFIG, p), { strict: true, bypassCache: BYPASS_LOCK_CACHE }), saveConfig, mutator);
export const updateState = (mutator) => withLockedUpdate('.state.lock', () => loadCachedJson(getStatePath(), normalizeState, { strict: true, bypassCache: BYPASS_LOCK_CACHE }), saveState, mutator);

export function resolveOwnerOpenId(config, explicitOpenId = '') {
  const exp = String(explicitOpenId || '').trim(); if (exp) return exp;
  const defId = String(config?.notifications?.defaultReceiveId || '').trim(), defType = String(config?.notifications?.defaultReceiveIdType || '').trim().toLowerCase();
  if (defId && (defId.startsWith('ou_') || (defType === 'open_id' && !defId.startsWith('oc_')))) return defId;
  const allowed = Array.isArray(config?.security?.allowedOpenIds) ? config.security.allowedOpenIds : [];
  return String(allowed.find((id) => String(id || '').trim().startsWith('ou_')) || allowed[0] || '').trim();
}

const isExecFile = (p) => { try { if (!fs.statSync(p).isFile()) return false; if (process.platform !== 'win32') fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } };

export function detectAgyBin() {
  const pathEnv = process.env.PATH || '', now = Date.now();
  if (agyBinCache.pathEnv === pathEnv && ((agyBinCache.bin && isExecFile(agyBinCache.bin)) || (!agyBinCache.bin && now - agyBinCache.ts < 30_000))) return agyBinCache.bin;
  const isWin = process.platform === 'win32', exts = isWin ? ['.exe', '.cmd', '.bat'] : [''];
  let found = '';
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) { for (const ext of exts) { const c = path.join(dir, `agy${ext}`); if (isExecFile(c)) { found = c; break; } } if (found) break; }
  if (!found) {
    const home = os.homedir();
    const cands = isWin ? [path.join(home, '.local', 'bin', 'agy.exe'), path.join(home, '.gemini', 'bin', 'agy.exe'), process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'antigravity', 'agy.exe'), process.env.APPDATA && path.join(process.env.APPDATA, 'npm', 'agy.cmd')].filter(Boolean) : [path.join(home, '.local', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy', '/usr/bin/agy'];
    found = cands.find(isExecFile) || '';
  }
  return (agyBinCache = { pathEnv, bin: found, ts: now }).bin;
}

function normWinProxy(raw) {
  let s = String(raw || '').trim(); if (!s) return '';
  if (s.includes('=')) { const es = s.split(';').map((x) => x.trim()).filter(Boolean), ch = es.find((e) => /^https=/i.test(e)) || es.find((e) => /^http=/i.test(e)) || es[0] || ''; s = ch.includes('=') ? ch.slice(ch.indexOf('=') + 1).trim() : ch; }
  return s ? (/^https?:\/\//i.test(s) ? s : `http://${s}`) : '';
}

export function detectLocalProxy() {
  const envProxy = process.env.https_proxy || process.env.HTTPS_PROXY || process.env.http_proxy || process.env.HTTP_PROXY || '';
  if (envProxy) return envProxy.trim();
  const key = `${process.platform}:${envProxy}`;
  if (proxyCache.key === key && Date.now() - proxyCache.ts < 60_000) return proxyCache.value;
  let value = '';
  try {
    if (process.platform === 'darwin') {
      const out = execFileSync('scutil', ['--proxy'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      for (const p of ['HTTPS', 'HTTP']) { const h = out.match(new RegExp(`${p}Proxy\\s*:\\s*(\\S+)`))?.[1], pt = out.match(new RegExp(`${p}Port\\s*:\\s*(\\d+)`))?.[1]; if (new RegExp(`${p}Enable\\s*:\\s*1`).test(out) && h && pt) { value = `http://${h}:${pt}`; break; } }
    } else if (process.platform === 'win32') {
      const out = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      const srv = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)?.[1];
      if (/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out) && srv) value = normWinProxy(srv);
    }
  } catch {}
  return (proxyCache = { key, ts: Date.now(), value }).value;
}

export const maskSecret = (s) => { if (!s) return ''; const t = String(s); return t.length <= 6 ? '*'.repeat(t.length) : `${t.slice(0, 3)}***${t.slice(-3)}`; };
export function maskProxyUrl(rawUrl) {
  const s = String(rawUrl || '').trim(); if (!s) return '';
  try { const u = new URL(s); if (u.username || u.password) { u.username = u.username ? '***' : ''; u.password = u.password ? '***' : ''; } return u.toString(); }
  catch { return s.replace(/\/\/[^/@\s]+@/g, '//***:***@'); }
}
export function stripProcessProxyEnv(feishuProxy = '') {
  const captured = {};
  for (const k of PROXY_ENV_KEYS) { if (process.env[k]) captured[k] = process.env[k]; delete process.env[k]; }
  if (feishuProxy) for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY']) process.env[k] = feishuProxy;
  return captured;
}
