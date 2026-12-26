import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureDir0700, parseSessionKey, readJsonSafe, setBounded, withFileLock, writePrivateJsonAtomic } from './io-utils.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const VALID_NOTIFY_MODES = ['on', 'away', 'off'];
export const READONLY_STATE_SYM = Symbol.for('antigravity.feishuRemote.readonlyState');
export const READONLY_CFG_SYM = Symbol.for('antigravity.feishuRemote.readonlyConfig');
const PROXY_ENV_KEYS = ['http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'];

export const DEFAULT_CONFIG = {
  feishu: { appId: '', appSecret: '', domain: 'feishu', proxy: '' },
  security: { allowedOpenIds: [], autoBindFirstUser: false, groupPolicy: 'mention', riskyCommandApproval: 'on', approvalTimeoutSeconds: 120, allowExternalMcpTargets: false },
  agy: { bin: '', defaultCwd: os.homedir(), defaultMode: 'auto', defaultModel: '', defaultEffort: '', favoriteDirs: [], proxy: '', timeoutSeconds: 3600, maxConcurrentRuns: 4, warmSessionPool: true, engine: 'acp' },
  notifications: { defaultReceiveId: '', defaultReceiveIdType: 'open_id', defaultTopicChatId: '', stopHookEnabled: true, stopNotifyMode: 'on', awayIdleSeconds: 120 },
};

const jsonStatCache = new Map();
let agyBinCache = { pathEnv: null, bin: '', ts: 0 }, proxyCache = { key: null, ts: 0, value: '' };
let pathCache = { envDir: null, home: '', dir: '', config: '', state: '', userAuth: '', approvals: '', handoffs: '', outLog: '', errLog: '', pidFile: '', configLock: '', stateLock: '' };

function getPaths() {
  const envDir = process.env.FEISHU_REMOTE_CONFIG_DIR || '';
  const home = envDir ? '' : os.homedir();
  if (pathCache.envDir === envDir && pathCache.home === home) return pathCache;
  const dir = envDir ? path.resolve(envDir) : path.join(home, '.config', 'antigravity-feishu');
  return (pathCache = {
    envDir, home, dir,
    config: path.join(dir, 'config.json'), state: path.join(dir, 'state.json'), userAuth: path.join(dir, 'user-auth.json'),
    approvals: path.join(dir, 'approvals'), handoffs: path.join(dir, 'handoffs'),
    outLog: path.join(dir, 'daemon.log'), errLog: path.join(dir, 'daemon.err.log'), pidFile: path.join(dir, 'daemon.pid'),
    configLock: path.join(dir, '.config.lock'), stateLock: path.join(dir, '.state.lock'),
  });
}

export const getPluginRoot = () => path.resolve(__dirname, '..', '..');
export const getConfigDir = () => getPaths().dir;
export const getConfigPath = () => getPaths().config;
export const getStatePath = () => getPaths().state;
export const getUserAuthPath = () => getPaths().userAuth;
export const getApprovalsDir = () => getPaths().approvals;
export const getHandoffsDir = () => getPaths().handoffs;
export const getLogPaths = () => { const p = getPaths(); return { outLog: p.outLog, errLog: p.errLog, pidFile: p.pidFile }; };

export const resolveRiskyApprovalEnabled = (cfg) => String(cfg?.security?.riskyCommandApproval || 'on').trim().toLowerCase() !== 'off';
export const resolveStopNotifyMode = (cfg) => { const n = cfg?.notifications || {}; if (n.stopHookEnabled === false) return 'off'; const m = String(n.stopNotifyMode || '').trim().toLowerCase(); return VALID_NOTIFY_MODES.includes(m) ? m : 'on'; };

const normUserAuth = (p, defAt = 0) => ({ accessToken: String(p?.accessToken || '').trim(), refreshToken: String(p?.refreshToken || '').trim(), expiresAt: Number(p?.expiresAt || 0), refreshExpiresAt: Number(p?.refreshExpiresAt || 0), scope: String(p?.scope || '').trim(), tokenType: String(p?.tokenType || 'Bearer').trim() || 'Bearer', domain: String(p?.domain || 'feishu').trim().toLowerCase() === 'lark' ? 'lark' : 'feishu', updatedAt: Number(p?.updatedAt || defAt) });
export const loadUserAuth = () => { const p = readJsonSafe(getUserAuthPath(), null); return p && typeof p === 'object' ? normUserAuth(p, 0) : null; };
export const saveUserAuth = (auth) => { const n = normUserAuth(auth, Date.now()); writePrivateJsonAtomic(getUserAuthPath(), n); return n; };
export const clearUserAuth = () => { try { fs.rmSync(getUserAuthPath(), { force: true }); return true; } catch { return false; } };

const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
function clonePlainJson(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) { const len = v.length, out = new Array(len); for (let i = 0; i < len; i += 1) out[i] = clonePlainJson(v[i]); return out; }
  const out = {};
  for (const k in v) if (Object.hasOwn(v, k)) out[k] = clonePlainJson(v[k]);
  return out;
}
function mergeConfig(base, override) {
  const ov = isObj(override) ? override : {}, sec = { ...base.security, ...(isObj(ov.security) ? ov.security : {}) }, agy = { ...base.agy, ...(isObj(ov.agy) ? ov.agy : {}) };
  sec.allowedOpenIds = Array.isArray(sec.allowedOpenIds) ? [...sec.allowedOpenIds] : [];
  agy.favoriteDirs = Array.isArray(agy.favoriteDirs) ? [...agy.favoriteDirs] : [];
  return { feishu: { ...base.feishu, ...(isObj(ov.feishu) ? ov.feishu : {}) }, security: sec, agy, notifications: { ...base.notifications, ...(isObj(ov.notifications) ? ov.notifications : {}) } };
}
const normalizeState = (s) => ({ chats: isObj(s?.chats) ? s.chats : {}, lastP2pChatByOpenId: isObj(s?.lastP2pChatByOpenId) ? s.lastP2pChatByOpenId : {}, lastTopicChatId: String(s?.lastTopicChatId || '').trim(), panelActionUsage: isObj(s?.panelActionUsage) ? s.panelActionUsage : {} });
const normalizeConfig = (p) => mergeConfig(DEFAULT_CONFIG, p);
const tagReadonly = (obj, sym) => { if (sym && obj && typeof obj === 'object') Object.defineProperty(obj, sym, { value: true, enumerable: false, configurable: true }); return obj; };
const cloneConfigFast = (c) => tagReadonly({
  feishu: { ...c.feishu },
  security: { ...c.security, allowedOpenIds: [...c.security.allowedOpenIds] },
  agy: { ...c.agy, favoriteDirs: [...c.agy.favoriteDirs] },
  notifications: { ...c.notifications },
}, READONLY_CFG_SYM);
function deepFreeze(obj) {
  if (!obj || typeof obj !== 'object' || Object.isFrozen(obj)) return obj;
  Object.freeze(obj);
  if (Array.isArray(obj)) { for (let i = 0; i < obj.length; i += 1) deepFreeze(obj[i]); }
  else { for (const k in obj) if (Object.hasOwn(obj, k)) deepFreeze(obj[k]); }
  return obj;
}

function loadCachedJson(filePath, normalizeFn, { strict = false, bypassCache = false, clone = true, readonlySym = null, freezeReadonly = false, fastCloneFn = null } = {}) {
  let st;
  try { st = fs.statSync(filePath, { throwIfNoEntry: false }); }
  catch (err) { if (strict) throw err; return normalizeFn(null); }
  if (!st) { jsonStatCache.delete(filePath); return normalizeFn(null); }
  const cached = !bypassCache ? jsonStatCache.get(filePath) : null;
  if (cached && cached.ino === st.ino && cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs && cached.size === st.size) {
    return clone ? clonePlainJson(cached.data) : (fastCloneFn ? fastCloneFn(cached.data) : cached.data);
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') { if (strict) throw new Error(`Invalid JSON root object in ${filePath}`); return normalizeFn(null); }
    const norm = tagReadonly(normalizeFn(parsed), readonlySym);
    if (freezeReadonly) deepFreeze(norm);
    setBounded(jsonStatCache, filePath, { ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, data: norm }, 32);
    return clone ? clonePlainJson(norm) : (fastCloneFn ? fastCloneFn(norm) : norm);
  } catch (err) { if (strict) throw err; return normalizeFn(null); }
}

function saveCachedJson(filePath, data, readonlySym = null, freezeReadonly = false) {
  writePrivateJsonAtomic(filePath, data);
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    if (st) {
      const stored = tagReadonly(clonePlainJson(data), readonlySym);
      if (freezeReadonly) deepFreeze(stored);
      setBounded(jsonStatCache, filePath, { ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, data: stored }, 32);
    } else jsonStatCache.delete(filePath);
  } catch { jsonStatCache.delete(filePath); }
  return data;
}

export function ensureConfigDir() { return ensureDir0700(getConfigDir(), 0o700); }
export const loadConfig = () => loadCachedJson(getConfigPath(), normalizeConfig, { readonlySym: READONLY_CFG_SYM });
export const loadConfigReadonly = () => loadCachedJson(getConfigPath(), normalizeConfig, { clone: false, readonlySym: READONLY_CFG_SYM, fastCloneFn: cloneConfigFast });
export const saveConfig = (cfg) => saveCachedJson(getConfigPath(), mergeConfig(DEFAULT_CONFIG, cfg), READONLY_CFG_SYM, false);
export const loadState = () => loadCachedJson(getStatePath(), normalizeState, { readonlySym: READONLY_STATE_SYM, freezeReadonly: true });
export const loadStateReadonly = () => loadCachedJson(getStatePath(), normalizeState, { clone: false, readonlySym: READONLY_STATE_SYM, freezeReadonly: true });
export const saveState = (state) => saveCachedJson(getStatePath(), normalizeState(state), READONLY_STATE_SYM, true);

const BYPASS_LOCK_CACHE = process.platform === 'win32';
const withLockedUpdate = (lockPath, loadFn, saveFn, mutator) => withFileLock(lockPath, () => { const latest = loadFn(); return typeof mutator === 'function' && mutator(latest) === false ? latest : saveFn(latest); });
export const updateConfig = (mutator) => { const p = getPaths(); return withLockedUpdate(p.configLock, () => loadCachedJson(p.config, normalizeConfig, { strict: true, bypassCache: BYPASS_LOCK_CACHE, readonlySym: READONLY_CFG_SYM }), saveConfig, mutator); };
export const updateState = (mutator) => { const p = getPaths(); return withLockedUpdate(p.stateLock, () => loadCachedJson(p.state, normalizeState, { strict: true, bypassCache: BYPASS_LOCK_CACHE, readonlySym: READONLY_STATE_SYM }), saveState, mutator); };

export function findBoundTopicForConversation(state, conversationId) {
  const id = String(conversationId || '').trim();
  if (!id) return null;
  let best = null, bestAt = -1;
  for (const [k, info] of Object.entries(state?.chats || {})) {
    if (!k.includes('#') || !info || info.topicClosed) continue;
    const { chatId, threadRootId } = parseSessionKey(k);
    if (!chatId || !threadRootId) continue;
    const matchType = info.conversationId === id ? 'cli' : (info.originDesktopSession?.id === id || info.pendingHandoff?.id === id) ? 'desktop' : '';
    const at = Number(info.lastActiveAt || 0);
    if (matchType && (!best || at > bestAt)) { bestAt = at; best = { sessionKey: k, chatId, threadRootId, chatState: info, matchType }; }
  }
  return best;
}

export function findLatestChatByConvId(chats, convId) {
  let best = null, bestAt = -1;
  for (const [k, c] of Object.entries(chats || {})) {
    if (!c || c.conversationId !== convId) continue;
    const at = Number(c.lastActiveAt || 0);
    if (!best || at > bestAt) { best = [k, c]; bestAt = at; }
  }
  return best;
}

export function resolveOwnerOpenId(config, explicitOpenId = '') {
  const exp = String(explicitOpenId || '').trim(); if (exp) return exp;
  const defId = String(config?.notifications?.defaultReceiveId || '').trim(), defType = String(config?.notifications?.defaultReceiveIdType || '').trim().toLowerCase();
  if (defId && (defId.startsWith('ou_') || (defType === 'open_id' && !defId.startsWith('oc_')))) return defId;
  const allowed = Array.isArray(config?.security?.allowedOpenIds) ? config.security.allowedOpenIds : [];
  return String(allowed.find((id) => String(id || '').trim().startsWith('ou_')) || allowed[0] || '').trim();
}

const isExecFile = (p) => { try { const st = fs.statSync(p, { throwIfNoEntry: false }); if (!st || !st.isFile()) return false; if (process.platform !== 'win32') fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; } };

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
