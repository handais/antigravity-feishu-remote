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
  security: {
    allowedOpenIds: [],
    autoBindFirstUser: false,
    groupPolicy: 'mention',
    riskyCommandApproval: 'on',
    approvalTimeoutSeconds: 120,
    allowExternalMcpTargets: false,
  },
  agy: {
    bin: '',
    defaultCwd: os.homedir(),
    defaultMode: 'auto',
    defaultModel: '',
    defaultEffort: '',
    favoriteDirs: [],
    proxy: '',
    timeoutSeconds: 3600,
    maxConcurrentRuns: 4,
    warmSessionPool: true,
  },
  notifications: {
    defaultReceiveId: '',
    defaultReceiveIdType: 'open_id',
    defaultTopicChatId: '',
    stopHookEnabled: true,
    stopNotifyMode: 'on',
    awayIdleSeconds: 120,
  },
};

const jsonStatCache = new Map();
let agyBinCache = { pathEnv: null, bin: '' };
let proxyCache = { key: null, ts: 0, value: '' };

export const getPluginRoot = () => path.resolve(__dirname, '..', '..');
export const getConfigDir = () =>
  process.env.FEISHU_REMOTE_CONFIG_DIR ? path.resolve(process.env.FEISHU_REMOTE_CONFIG_DIR) : path.join(os.homedir(), '.config', 'antigravity-feishu');
export const getConfigPath = () => path.join(getConfigDir(), 'config.json');
export const getStatePath = () => path.join(getConfigDir(), 'state.json');
export const getUserAuthPath = () => path.join(getConfigDir(), 'user-auth.json');
export const getApprovalsDir = () => path.join(getConfigDir(), 'approvals');
export const getHandoffsDir = () => path.join(getConfigDir(), 'handoffs');
export function getLogPaths() {
  const dir = getConfigDir();
  return { outLog: path.join(dir, 'daemon.log'), errLog: path.join(dir, 'daemon.err.log'), pidFile: path.join(dir, 'daemon.pid') };
}

export const resolveRiskyApprovalEnabled = (config) =>
  String(config?.security?.riskyCommandApproval || 'on').trim().toLowerCase() !== 'off';

export function resolveStopNotifyMode(config) {
  const n = config?.notifications || {};
  if (n.stopHookEnabled === false) return 'off';
  const mode = String(n.stopNotifyMode || '').trim().toLowerCase();
  return VALID_NOTIFY_MODES.includes(mode) ? mode : 'on';
}

function normalizeUserAuth(parsed, defaultUpdatedAt = 0) {
  return {
    accessToken: String(parsed?.accessToken || '').trim(),
    refreshToken: String(parsed?.refreshToken || '').trim(),
    expiresAt: Number(parsed?.expiresAt || 0),
    refreshExpiresAt: Number(parsed?.refreshExpiresAt || 0),
    scope: String(parsed?.scope || '').trim(),
    tokenType: String(parsed?.tokenType || 'Bearer').trim() || 'Bearer',
    domain: String(parsed?.domain || 'feishu').trim().toLowerCase() === 'lark' ? 'lark' : 'feishu',
    updatedAt: Number(parsed?.updatedAt || defaultUpdatedAt),
  };
}

export function loadUserAuth() {
  const parsed = readJsonSafe(getUserAuthPath(), null);
  return parsed && typeof parsed === 'object' ? normalizeUserAuth(parsed, 0) : null;
}

export function saveUserAuth(auth) {
  const normalized = normalizeUserAuth(auth, Date.now());
  writePrivateJsonAtomic(getUserAuthPath(), normalized);
  return normalized;
}

export function clearUserAuth() {
  try {
    fs.rmSync(getUserAuthPath(), { force: true });
    return true;
  } catch {
    return false;
  }
}

function mergeConfig(base, override) {
  const out = structuredClone(base);
  if (!override || typeof override !== 'object') return out;
  for (const section of ['feishu', 'security', 'agy', 'notifications']) {
    if (override[section] && typeof override[section] === 'object') {
      out[section] = { ...out[section], ...override[section] };
    }
  }
  if (!Array.isArray(out.security.allowedOpenIds)) out.security.allowedOpenIds = [];
  if (!Array.isArray(out.agy.favoriteDirs)) out.agy.favoriteDirs = [];
  return out;
}

function normalizeState(state) {
  const s = state && typeof state === 'object' ? state : {};
  return {
    chats: s.chats && typeof s.chats === 'object' && !Array.isArray(s.chats) ? s.chats : {},
    lastP2pChatByOpenId: s.lastP2pChatByOpenId && typeof s.lastP2pChatByOpenId === 'object' && !Array.isArray(s.lastP2pChatByOpenId) ? s.lastP2pChatByOpenId : {},
    lastTopicChatId: String(s.lastTopicChatId || '').trim(),
    panelActionUsage: s.panelActionUsage && typeof s.panelActionUsage === 'object' && !Array.isArray(s.panelActionUsage) ? s.panelActionUsage : {},
  };
}

function loadCachedJson(filePath, normalizeFn, { strict = false, bypassCache = false } = {}) {
  let stat;
  try {
    stat = fs.statSync(filePath, { bigint: true });
  } catch (err) {
    if (err?.code === 'ENOENT') {
      jsonStatCache.delete(filePath);
      return normalizeFn(null);
    }
    if (strict) throw err;
    return normalizeFn(null);
  }
  const stamp = `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
  const cached = !bypassCache ? jsonStatCache.get(filePath) : null;
  if (cached && cached.stamp === stamp) return structuredClone(cached.data);
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') {
      if (strict) throw new Error(`Invalid JSON root object in ${filePath}`);
      return normalizeFn(null);
    }
    const normalized = normalizeFn(parsed);
    if (jsonStatCache.size >= 32) jsonStatCache.delete(jsonStatCache.keys().next().value);
    jsonStatCache.set(filePath, { stamp, data: normalized });
    return structuredClone(normalized);
  } catch (err) {
    if (strict) throw err;
    return normalizeFn(null);
  }
}

export function ensureConfigDir() {
  const dir = getConfigDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* ignore */ }
  return dir;
}

export const loadConfig = () => loadCachedJson(getConfigPath(), (p) => mergeConfig(DEFAULT_CONFIG, p));

export function saveConfig(cfg) {
  const merged = mergeConfig(DEFAULT_CONFIG, cfg);
  const cfgPath = getConfigPath();
  writePrivateJsonAtomic(cfgPath, merged);
  try {
    const st = fs.statSync(cfgPath, { bigint: true });
    jsonStatCache.set(cfgPath, { stamp: `${st.ino}:${st.mtimeNs}:${st.size}`, data: structuredClone(merged) });
  } catch { jsonStatCache.delete(cfgPath); }
  return merged;
}

export const loadState = () => loadCachedJson(getStatePath(), normalizeState);

export function saveState(state) {
  const normalized = normalizeState(state);
  const statePath = getStatePath();
  writePrivateJsonAtomic(statePath, normalized);
  try {
    const st = fs.statSync(statePath, { bigint: true });
    jsonStatCache.set(statePath, { stamp: `${st.ino}:${st.mtimeNs}:${st.size}`, data: structuredClone(normalized) });
  } catch { jsonStatCache.delete(statePath); }
  return normalized;
}

function withLockedUpdate(lockName, loadFn, saveFn, mutator) {
  return withFileLock(path.join(getConfigDir(), lockName), () => {
    const latest = loadFn();
    if (typeof mutator === 'function' && mutator(latest) === false) return latest;
    return saveFn(latest);
  });
}

export const updateConfig = (mutator) =>
  withLockedUpdate('.config.lock', () => loadCachedJson(getConfigPath(), (p) => mergeConfig(DEFAULT_CONFIG, p), { strict: true, bypassCache: true }), saveConfig, mutator);

export const updateState = (mutator) =>
  withLockedUpdate('.state.lock', () => loadCachedJson(getStatePath(), normalizeState, { strict: true, bypassCache: true }), saveState, mutator);

export function resolveOwnerOpenId(config, explicitOpenId = '') {
  const explicit = String(explicitOpenId || '').trim();
  if (explicit) return explicit;
  const defId = String(config?.notifications?.defaultReceiveId || '').trim();
  const defType = String(config?.notifications?.defaultReceiveIdType || '').trim().toLowerCase();
  if (defId && (defId.startsWith('ou_') || (defType === 'open_id' && !defId.startsWith('oc_')))) return defId;
  const allowed = Array.isArray(config?.security?.allowedOpenIds) ? config.security.allowedOpenIds : [];
  const ouMatch = allowed.find((id) => String(id || '').trim().startsWith('ou_'));
  return String(ouMatch || allowed[0] || '').trim();
}

export function detectAgyBin() {
  const pathEnv = process.env.PATH || '';
  if (agyBinCache.pathEnv === pathEnv && agyBinCache.bin && fs.existsSync(agyBinCache.bin)) {
    return agyBinCache.bin;
  }
  const isWin = process.platform === 'win32';
  let found = '';
  try {
    const out = execFileSync(isWin ? 'where' : 'which', ['agy'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    if (out) {
      const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      found = (isWin ? lines.find((l) => /\.(exe|cmd|bat)$/i.test(l) && fs.existsSync(l)) : null) ||
        lines.find((l) => fs.existsSync(l)) || '';
    }
  } catch { /* fallback below */ }
  if (!found) {
    const home = os.homedir();
    const candidates = isWin
      ? [
          path.join(home, '.local', 'bin', 'agy.exe'),
          path.join(home, '.gemini', 'bin', 'agy.exe'),
          process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'antigravity', 'agy.exe') : '',
          process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'agy.cmd') : '',
        ].filter(Boolean)
      : [path.join(home, '.local', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy', '/usr/bin/agy'];
    found = candidates.find((c) => fs.existsSync(c)) || '';
  }
  agyBinCache = { pathEnv, bin: found };
  return found;
}

function normalizeWindowsProxyValue(rawServer) {
  const raw = String(rawServer || '').trim();
  if (!raw) return '';
  let picked = raw;
  if (raw.includes('=')) {
    const entries = raw.split(';').map((s) => s.trim()).filter(Boolean);
    const chosen = entries.find((e) => /^https=/i.test(e)) || entries.find((e) => /^http=/i.test(e)) || entries[0] || '';
    picked = chosen.includes('=') ? chosen.slice(chosen.indexOf('=') + 1).trim() : chosen;
  }
  return picked ? (/^https?:\/\//i.test(picked) ? picked : `http://${picked}`) : '';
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
      for (const prefix of ['HTTPS', 'HTTP']) {
        const enabled = new RegExp(`${prefix}Enable\\s*:\\s*1`).test(out);
        const host = out.match(new RegExp(`${prefix}Proxy\\s*:\\s*(\\S+)`))?.[1];
        const port = out.match(new RegExp(`${prefix}Port\\s*:\\s*(\\d+)`))?.[1];
        if (enabled && host && port) { value = `http://${host}:${port}`; break; }
      }
    } else if (process.platform === 'win32') {
      const out = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
      const srv = out.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i)?.[1];
      if (/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out) && srv) value = normalizeWindowsProxyValue(srv);
    }
  } catch { /* ignore */ }
  proxyCache = { key, ts: Date.now(), value };
  return value;
}

export function maskSecret(secret) {
  if (!secret) return '';
  const str = String(secret);
  return str.length <= 6 ? '*'.repeat(str.length) : `${str.slice(0, 3)}***${str.slice(-3)}`;
}

export function maskProxyUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.username || u.password) {
      u.username = u.username ? '***' : '';
      u.password = u.password ? '***' : '';
    }
    return u.toString();
  } catch {
    return s.replace(/\/\/[^/@\s]+@/g, '//***:***@');
  }
}

export function stripProcessProxyEnv(feishuProxy = '') {
  const captured = {};
  for (const key of PROXY_ENV_KEYS) {
    if (process.env[key]) captured[key] = process.env[key];
    delete process.env[key];
  }
  if (feishuProxy) {
    for (const k of ['http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY']) process.env[k] = feishuProxy;
  }
  return captured;
}
