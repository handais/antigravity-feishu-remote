import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile), RETRY_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const ensuredPrivateDirs = new Set(), decisionWaiters = new Map(), dirWatchers = new Map(), pendingSockPaths = new Set(), TIMESTAMPED_SYM = Symbol.for('antigravity.feishuRemote.timestampedConsole');
let sockExitHookInstalled = false;
const flushPendingSockPaths = () => { for (const sp of pendingSockPaths) { pendingSockPaths.delete(sp); try { fs.unlinkSync(sp); } catch {} } };
const ensureSockExitHook = () => { if (!sockExitHookInstalled) { sockExitHookInstalled = true; process.once('exit', flushPendingSockPaths); } };
const pad2 = (n) => String(n).padStart(2, '0');
let uniqSeq = 0;
const nextTag = () => `${process.pid}-${++uniqSeq}-${Date.now().toString(36)}`;

export function sleepSync(ms) { try { Atomics.wait(RETRY_SLEEP_BUF, 0, 0, ms); } catch { const end = Date.now() + ms; while (Date.now() < end) {} } }

export function setBounded(col, key, val, limit = 512, { lru = false, onEvict = null } = {}) {
  if (col instanceof Set) {
    if (lru && col.has(key)) col.delete(key);
    else if (!col.has(key) && col.size >= limit) {
      const oldest = col.keys().next().value;
      if (oldest !== undefined) { col.delete(oldest); onEvict?.(oldest); }
    }
    col.add(key);
    return;
  }
  if (lru && col.has(key)) col.delete(key);
  else if (!col.has(key) && col.size >= limit) {
    const oldest = col.keys().next().value;
    if (oldest !== undefined) { const prev = col.get(oldest); col.delete(oldest); onEvict?.(prev, oldest); }
  }
  col.set(key, val);
}

export function ensureDir0700(dir, dirMode = 0o700) {
  const key = `${dir}:${dirMode}`;
  if (ensuredPrivateDirs.has(key)) return dir;
  fs.mkdirSync(dir, { recursive: true, mode: dirMode });
  try { fs.chmodSync(dir, dirMode); } catch {}
  if (ensuredPrivateDirs.size > 256) ensuredPrivateDirs.clear();
  ensuredPrivateDirs.add(key);
  return dir;
}

export function writePrivateFileAtomic(filePath, content, { mode = 0o600, dirMode = 0o700 } = {}) {
  const dir = path.dirname(filePath), tmp = `${filePath}.tmp.${nextTag()}`;
  ensureDir0700(dir, dirMode);
  let renamed = false;
  try {
    try { fs.writeFileSync(tmp, content, { encoding: 'utf8', mode }); }
    catch (err) { if (err?.code !== 'ENOENT') throw err; ensuredPrivateDirs.delete(`${dir}:${dirMode}`); ensureDir0700(dir, dirMode); fs.writeFileSync(tmp, content, { encoding: 'utf8', mode }); }
    try { fs.chmodSync(tmp, mode); } catch {}
    for (let a = 1; a <= 5; a += 1) {
      try { fs.renameSync(tmp, filePath); renamed = true; return; }
      catch (err) { if ((err?.code !== 'EPERM' && err?.code !== 'EBUSY') || a === 5) throw err; sleepSync(20 * a); }
    }
  } finally { if (!renamed) try { fs.unlinkSync(tmp); } catch {} }
}

function tryAcquireLockOnce(lockPath, token, staleLimit) {
  try { fs.writeFileSync(lockPath, `${process.pid}\n${Date.now()}\n${token}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' }); return 'acquired'; }
  catch (err) {
    if (err?.code === 'ENOENT') { ensuredPrivateDirs.clear(); ensureDir0700(path.dirname(lockPath), 0o700); return 'retry'; }
    if (err?.code !== 'EEXIST') throw err;
    try { const st = fs.statSync(lockPath, { throwIfNoEntry: false }); if (!st || Date.now() - st.mtimeMs > staleLimit) { if (st) { const sp = `${lockPath}.stale.${nextTag()}`; try { fs.renameSync(lockPath, sp); try { fs.unlinkSync(sp); } catch {} } catch {} } return 'retry'; } } catch { return 'retry'; }
    return 'busy';
  }
}
const releaseLockFile = (lockPath, token) => { try { if (fs.readFileSync(lockPath, 'utf8').includes(token)) fs.unlinkSync(lockPath); } catch {} };
const initLockAttempt = (lockPath, timeoutMs, staleMs, defT, defS) => {
  ensureDir0700(path.dirname(lockPath), 0o700);
  return { deadline: Date.now() + Math.max(50, Number(timeoutMs) || defT), stale: Math.max(500, Number(staleMs) || defS), token: nextTag() };
};

export function withFileLock(lockPath, fn, { timeoutMs = 2000, staleMs = 5000 } = {}) {
  const { deadline, stale, token } = initLockAttempt(lockPath, timeoutMs, staleMs, 2000, 5000);
  while (true) { const st = tryAcquireLockOnce(lockPath, token, stale); if (st === 'acquired') break; if (st === 'retry') continue; if (Date.now() >= deadline) throw new Error(`Timed out acquiring file lock: ${lockPath}`); sleepSync(15); }
  let released = false;
  const release = () => { if (!released) { released = true; releaseLockFile(lockPath, token); } };
  try {
    const res = fn();
    if (res && typeof res.then === 'function') return typeof res.finally === 'function' ? res.finally(release) : Promise.resolve(res).finally(release);
    release(); return res;
  } catch (err) { release(); throw err; }
}

export async function withFileLockAsync(lockPath, fn, { timeoutMs = 5000, staleMs = 15000, pollMs = 25 } = {}) {
  const { deadline, stale, token } = initLockAttempt(lockPath, timeoutMs, staleMs, 5000, 15000);
  const step = Math.max(10, Math.min(200, Number(pollMs) || 25));
  while (true) { const st = tryAcquireLockOnce(lockPath, token, stale); if (st === 'acquired') break; if (st === 'retry') continue; if (Date.now() >= deadline) throw new Error(`Timed out acquiring file lock: ${lockPath}`); await new Promise((r) => setTimeout(r, step)); }
  try { return await fn(); } finally { releaseLockFile(lockPath, token); }
}

export const writePrivateJsonAtomic = (fp, data) => writePrivateFileAtomic(fp, `${JSON.stringify(data, null, 2)}\n`);
export const readJsonSafe = (fp, fallback = null) => { try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return fallback; } };

export function readFileSliceSync(fd, offset, len) {
  if (len <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(len);
  let tot = 0;
  while (tot < len) {
    const n = fs.readSync(fd, buf, tot, len - tot, offset + tot);
    if (n <= 0) break;
    tot += n;
  }
  return tot === len ? buf : buf.subarray(0, tot);
}

export function readFileTail(filePath, maxTailBytes = 1024 * 1024) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const { size } = fs.fstatSync(fd); if (size <= 0) return { text: '', truncated: false, size: 0 };
    const cap = Math.max(1, Number(maxTailBytes) || 1024 * 1024), truncated = size > cap, len = truncated ? cap : size, buf = Buffer.allocUnsafe(len);
    let text = buf.subarray(0, fs.readSync(fd, buf, 0, len, size - len)).toString('utf8');
    if (truncated) { const nl = text.indexOf('\n'); text = nl >= 0 ? text.slice(nl + 1) : ''; }
    return { text, truncated, size };
  } finally { try { fs.closeSync(fd); } catch {} }
}

export function safeSliceUtf16(str, start = 0, end = undefined) {
  const s = String(str ?? '');
  let a = Math.max(0, Math.min(s.length, start)), b = end === undefined ? s.length : Math.max(a, Math.min(s.length, end));
  if (a > 0 && a < s.length && s.charCodeAt(a) >= 0xdc00 && s.charCodeAt(a) <= 0xdfff) a += 1;
  if (b > a && b < s.length && s.charCodeAt(b - 1) >= 0xd800 && s.charCodeAt(b - 1) <= 0xdbff) b -= 1;
  return s.slice(a, b);
}

export function truncateSafe(str, maxLen, suffix = '…') {
  const s = String(str ?? '');
  if (maxLen === 0) return '';
  if (maxLen === undefined || maxLen === null || !Number.isFinite(Number(maxLen)) || maxLen < 0 || s.length <= maxLen) return s;
  const suf = String(suffix ?? '');
  if (suf.length >= maxLen) return safeSliceUtf16(suf, 0, maxLen);
  return `${safeSliceUtf16(s, 0, maxLen - suf.length)}${suf}`;
}

export const getSockPath = (fp) => (process.platform === 'win32' || Buffer.byteLength(String(fp || ''), 'utf8') > 92 ? '' : `${fp}.sock`);

function notifyDecisionWaiters(filePath, data = null) {
  const res = path.isAbsolute(filePath) && filePath.indexOf('..') < 0 ? filePath : path.resolve(filePath);
  const set = decisionWaiters.get(res);
  if (set?.size) { for (const fn of [...set]) try { fn(data); } catch {} return; }
  const sp = getSockPath(res);
  if (sp) try { const s = net.connect(sp, () => s.end()); s.on('error', () => {}); s.unref?.(); } catch {}
}

function attachSharedDirWatcher(dir, targetName, onSig) {
  const absDir = path.resolve(dir);
  let entry = dirWatchers.get(absDir);
  if (!entry) {
    if (dirWatchers.size >= 8) {
      for (const [k, v] of dirWatchers.entries()) {
        if (v.refCount <= 0) { dirWatchers.delete(k); try { v.watcher.close(); } catch {} break; }
      }
    }
    const waiters = new Map();
    const watcher = fs.watch(absDir, { persistent: false }, (_e, fn) => {
      if (!fn) {
        for (const fns of waiters.values()) for (const cb of [...fns]) try { cb(); } catch {}
        return;
      }
      const fns = waiters.get(String(fn));
      if (fns) for (const cb of [...fns]) try { cb(); } catch {}
    });
    watcher.on('error', () => {
      if (dirWatchers.get(absDir) === entry) dirWatchers.delete(absDir);
      try { watcher.close(); } catch {}
    });
    watcher.unref?.();
    entry = { watcher, waiters, refCount: 0 };
    dirWatchers.set(absDir, entry);
  }
  let set = entry.waiters.get(targetName);
  if (!set) { set = new Set(); entry.waiters.set(targetName, set); }
  set.add(onSig);
  entry.refCount += 1;
  return () => {
    const s = entry.waiters.get(targetName);
    if (s && s.delete(onSig)) {
      entry.refCount -= 1;
      if (!s.size) entry.waiters.delete(targetName);
    }
  };
}

const WX_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;

function writeWxDirect(filePath, content, mode) {
  const fd = fs.openSync(filePath, WX_FLAGS, mode);
  try { fs.writeSync(fd, content, null, 'utf8'); }
  catch (err) { try { fs.closeSync(fd); } catch {} try { fs.unlinkSync(filePath); } catch {} throw err; }
  fs.closeSync(fd);
}

export function writeExclusiveJson(filePath, data, { dirMode = 0o700, mode = 0o600, dirKnown = false } = {}) {
  const dir = dirKnown ? '' : path.dirname(filePath);
  if (!dirKnown) ensureDir0700(dir, dirMode);
  const content = `${JSON.stringify(data)}\n`;
  let written = false;
  try {
    writeWxDirect(filePath, content, mode);
    written = true;
  } catch (err) {
    if (err?.code === 'EEXIST') return { written: false };
    if (err?.code === 'ENOENT') {
      const d = dir || path.dirname(filePath);
      ensuredPrivateDirs.delete(`${d}:${dirMode}`);
      ensureDir0700(d, dirMode);
      try { writeWxDirect(filePath, content, mode); written = true; }
      catch (e2) { if (e2?.code === 'EEXIST') return { written: false }; throw e2; }
    } else throw err;
  }
  if (written) {
    if (mode !== 0o600 || process.platform === 'win32') try { fs.chmodSync(filePath, mode); } catch {}
    notifyDecisionWaiters(filePath, data);
  }
  return { written };
}

export function pollForDecision(dir, targetName, readFn, onTimeout, { timeoutMs = 120_000, pollMs = 300 } = {}) {
  return new Promise((resolve) => {
    const imm = readFn(); if (imm) return resolve(imm);
    const interval = Math.max(25, Math.min(1000, Number(pollMs) || 300)), deadline = Date.now() + Math.max(50, Number(timeoutMs) || 120_000);
    const targetPath = path.resolve(dir, targetName), sockPath = getSockPath(targetPath);
    let settled = false, detachWatcher = null, timer = null, sock = null, sockBound = false;
    const onSig = (inMem = null) => { if (!settled) { const r = readFn(inMem); if (r) finish(r); } };
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      const set = decisionWaiters.get(targetPath);
      if (set) { set.delete(onSig); if (!set.size) decisionWaiters.delete(targetPath); }
      try { detachWatcher?.(); } catch {}
      resolve(val);
      const s = sock;
      sock = null;
      if (s || (sockPath && sockBound)) {
        if (sockPath && sockBound) { ensureSockExitHook(); pendingSockPaths.add(sockPath); }
        const cleanup = setImmediate(() => {
          try { s?.close(); } catch {}
          if (sockPath && (sockBound || pendingSockPaths.has(sockPath))) {
            pendingSockPaths.delete(sockPath);
            try { fs.unlinkSync(sockPath); } catch {}
          }
        });
        cleanup.unref?.();
      }
    };
    if (!decisionWaiters.has(targetPath)) decisionWaiters.set(targetPath, new Set());
    decisionWaiters.get(targetPath).add(onSig);
    const check = () => { if (settled) return; const r = readFn(); if (r) return finish(r); const rem = deadline - Date.now(); if (rem <= 0) return finish(onTimeout()); timer = setTimeout(check, Math.min(interval, rem)); };
    try {
      ensureDir0700(dir, 0o700);
      if (sockPath) {
        try { fs.unlinkSync(sockPath); } catch {}
        const srv = net.createServer((c) => { c.destroy(); onSig(); });
        sock = srv;
        srv.unref?.();
        srv.on('error', () => { if (sock === srv) sock = null; });
        srv.listen(sockPath, () => {
          sockBound = true;
          if (settled) {
            pendingSockPaths.delete(sockPath);
            try { srv.close(); } catch {}
            try { fs.unlinkSync(sockPath); } catch {}
            return;
          }
          try { fs.chmodSync(sockPath, 0o600); } catch {}
          srv.unref?.();
        });
      }
      detachWatcher = attachSharedDirWatcher(dir, targetName, onSig);
    } catch {}
    timer = setTimeout(check, Math.min(interval, Math.max(1, deadline - Date.now())));
  });
}

export function createFileDecisionStore({
  prefix, idRe, label, getDir, ensureDir, includeLockPath = false, lockMeta = false, swallowInvalidId = false,
  isValidDecision, makeDecision, formatDecision, makeExpiredOpts, makeExpiredOutcome, defaultTimeoutMs = 120_000,
}) {
  const assertValidId = (id) => {
    const clean = String(id || '').trim();
    if (!idRe.test(clean)) throw new Error(`Invalid ${label} id: ${id}`);
    return clean;
  };
  const newId = () => `${prefix}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const resPathFor = (cleanId) => path.join(getDir(), `${cleanId}.res.json`);
  const getPaths = (id) => {
    const cleanId = assertValidId(id), dir = getDir();
    return { reqPath: path.join(dir, `${cleanId}.req.json`), resPath: path.join(dir, `${cleanId}.res.json`), ...(includeLockPath ? { lockPath: path.join(dir, `${cleanId}.lock`) } : {}) };
  };
  const writeRequest = (req) => { ensureDir?.(); writePrivateJsonAtomic(getPaths(req.id).reqPath, req); return req; };
  const readRequest = (id) => {
    const read = () => { const p = readJsonSafe(getPaths(id).reqPath, null); return p && typeof p === 'object' ? p : null; };
    if (!swallowInvalidId) return read();
    try { return read(); } catch { return null; }
  };
  const updateRequestMeta = (id, patch = {}) => {
    if (lockMeta) {
      const { reqPath, lockPath } = getPaths(id);
      return withFileLock(lockPath, () => {
        const ex = readJsonSafe(reqPath, null);
        if (!ex || typeof ex !== 'object') return null;
        const upd = { ...ex, ...patch };
        writePrivateJsonAtomic(reqPath, upd);
        return upd;
      });
    }
    const existing = readRequest(id);
    if (!existing) return null;
    const updated = { ...existing, ...patch };
    writePrivateJsonAtomic(getPaths(id).reqPath, updated);
    return updated;
  };
  const readDecision = (id) => {
    const read = () => { const p = readJsonSafe(resPathFor(assertValidId(id)), null); return p && isValidDecision(p) ? p : null; };
    if (!swallowInvalidId) return read();
    try { return read(); } catch { return null; }
  };
  const writeDecision = (id, opts) => {
    const cleanId = assertValidId(id);
    const rec = makeDecision(cleanId, opts);
    writePrivateJsonAtomic(resPathFor(cleanId), rec);
    return rec;
  };
  const tryWriteDecisionExclusive = (id, opts) => {
    const cleanId = assertValidId(id);
    const rec = makeDecision(cleanId, opts);
    const dir = getDir();
    ensureDir0700(dir, 0o700);
    const res = writeExclusiveJson(path.join(dir, `${cleanId}.res.json`), rec, { dirKnown: true });
    return res?.written ? { written: true, record: rec, existing: null } : { written: false, record: null, existing: readDecision(cleanId) };
  };
  const waitForDecision = (id, { timeoutMs = defaultTimeoutMs, pollMs = 300 } = {}) => {
    const cleanId = assertValidId(id), dir = getDir(), targetName = `${cleanId}.res.json`, resPath = path.join(dir, targetName);
    const readDirect = (inMem = null) => {
      const p = inMem ?? readJsonSafe(resPath, null);
      return p && isValidDecision(p) ? formatDecision(p) : null;
    };
    return pollForDecision(
      dir, targetName, readDirect,
      () => { const c = tryWriteDecisionExclusive(cleanId, makeExpiredOpts()); return !c.written && c.existing ? formatDecision(c.existing) : makeExpiredOutcome(); },
      { timeoutMs: Math.max(50, Number(timeoutMs) || defaultTimeoutMs), pollMs: Math.max(30, Math.min(1000, Number(pollMs) || 300)) },
    );
  };
  return { assertValidId, newId, getPaths, writeRequest, readRequest, updateRequestMeta, readDecision, writeDecision, tryWriteDecisionExclusive, waitForDecision };
}

export async function fetchJsonWithOptionalProxy(url, { method = 'GET', headers = {}, body = undefined, proxy = '', timeoutMs = 15_000 } = {}) {
  const cleanProxy = String(proxy || '').trim();
  if (cleanProxy) {
    try {
      const args = ['-sS', '-L', '--max-time', String(Math.max(2, Math.ceil(timeoutMs / 1000))), '-X', method, '-w', '\n%{http_code}', ...Object.entries(headers || {}).flatMap(([k, v]) => ['-H', `${k}: ${v}`]), ...(body !== undefined ? ['--data-raw', String(body)] : []), url];
      const { stdout } = await execFileAsync('curl', args, { encoding: 'utf8', timeout: timeoutMs + 2000, windowsHide: true, env: { ...process.env, http_proxy: cleanProxy, https_proxy: cleanProxy, HTTP_PROXY: cleanProxy, HTTPS_PROXY: cleanProxy, all_proxy: cleanProxy, ALL_PROXY: cleanProxy } });
      const raw = String(stdout || ''), nl = raw.lastIndexOf('\n'), status = nl >= 0 ? Number(raw.slice(nl + 1).trim()) : 0;
      let data = {}; try { data = JSON.parse(nl >= 0 ? raw.slice(0, nl) : raw); } catch {}
      return { ok: status >= 200 && status < 300, status, data };
    } catch (err) { if (err?.code !== 'ENOENT') throw err; }
  }
  const resp = await fetch(url, { method, signal: AbortSignal.timeout(timeoutMs), headers, ...(body !== undefined ? { body } : {}) });
  return { ok: resp.ok, status: resp.status, data: await resp.json().catch(() => ({})) };
}

export function readStdinWithStatus(timeoutMs = 2000) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve({ data: '', timedOut: false });
    let data = '', settled = false;
    const finish = (timedOut) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ data, timedOut }); } };
    const timer = setTimeout(() => finish(true), timeoutMs); timer.unref();
    process.stdin.setEncoding('utf8'); process.stdin.on('data', (c) => { data += c; }); process.stdin.on('end', () => finish(false)); process.stdin.on('error', () => finish(false)); process.stdin.resume();
  });
}
export const readStdinWithTimeout = async (timeoutMs = 2000) => (await readStdinWithStatus(timeoutMs)).data;
export const expandHomePath = (inputPath, baseCwd = '') => { const t = String(inputPath || '').trim(); return !t ? (baseCwd || os.homedir()) : t === '~' ? os.homedir() : (t.startsWith('~/') || t.startsWith('~\\')) ? path.join(os.homedir(), t.slice(2)) : path.resolve(baseCwd || os.homedir(), t); };
export const sanitizeInlineCode = (text, maxLen = 0) => { const c = String(text ?? '').replace(/\0/g, '').replace(/[`\r\n]+/g, ' ').replace(/\s+/g, ' ').trim(); return maxLen > 0 && c.length > maxLen ? safeSliceUtf16(c, 0, maxLen) : c; };
export const maskIdentifier = (id) => { const r = String(id || '').trim(); return !r ? '' : r.length <= 8 ? '***' : `${r.slice(0, 6)}***${r.slice(-4)}`; };

const SAFE_CONV_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
export const isSafeCliConversationId = (id) => { const c = String(id || '').trim(); return Boolean(c && !c.includes('..') && SAFE_CONV_RE.test(c)); };

/**
 * Bijection precondition (F-CE18): `parseSessionKey(makeSessionKey(chatId, threadRootId))`
 * round-trips identically iff `chatId` and `threadRootId` are trimmed, `'#'` does not appear
 * in `chatId`, and `chatId` is non-empty whenever `threadRootId` is non-empty.
 */
export const makeSessionKey = (chatId, threadRootId = '') => { const c = String(chatId || '').trim(), t = String(threadRootId || '').trim(); return c && t ? `${c}#${t}` : c; };
export const parseSessionKey = (key) => { const r = String(key || '').trim(), i = r.indexOf('#'); return i < 0 ? { chatId: r, threadRootId: '' } : { chatId: r.slice(0, i), threadRootId: r.slice(i + 1) }; };

export const isValidTimeoutValue = (v) => v !== undefined && v !== null && typeof v !== 'boolean' && !(typeof v === 'string' && !v.trim()) && Number.isFinite(Number(v)) && Number(v) >= 0;
export const resolveEffectiveTimeoutSeconds = (chatState, config) => {
  for (const v of [chatState?.timeoutSeconds, config?.agy?.timeoutSeconds]) {
    if (isValidTimeoutValue(v)) return Math.floor(Number(v));
  }
  return 3600;
};
export const formatTimeoutLabel = (sec) => { const n = Number(sec); return !n || n <= 0 ? '不限时' : Math.floor(n) >= 60 ? `${Math.round(Math.floor(n) / 60)} 分钟（${Math.floor(n)}s）` : `${Math.floor(n)} 秒`; };
export const formatCompactDuration = (seconds) => { const sec = Math.max(0, Math.floor(Number(seconds) || 0)), m = Math.floor(sec / 60); return sec < 60 ? `${sec}s` : m < 60 ? (sec % 60 ? `${m}m ${sec % 60}s` : `${m}m`) : `${Math.floor(m / 60)}h ${m % 60}m`; };
export const formatRelativeTime = (ms, { compact = false } = {}) => {
  if (!ms) return '未知时间';
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000)), m = Math.floor(s / 60), h = Math.floor(m / 60), sp = compact ? '' : ' ';
  return s < 60 ? `${s}${sp}秒前` : m < 60 ? `${m}${sp}分钟前` : h < 24 ? `${h}${sp}小时前` : `${Math.floor(h / 24)}${sp}天前`;
};

export function formatLocalTimestamp(input = new Date()) {
  const d = input instanceof Date ? input : new Date(input), s = Number.isNaN(d.getTime()) ? new Date() : d, off = -s.getTimezoneOffset(), a = Math.abs(off);
  return `${s.getFullYear()}-${pad2(s.getMonth() + 1)}-${pad2(s.getDate())} ${pad2(s.getHours())}:${pad2(s.getMinutes())}:${pad2(s.getSeconds())}.${String(s.getMilliseconds()).padStart(3, '0')}${off >= 0 ? '+' : '-'}${pad2(Math.floor(a / 60))}:${pad2(a % 60)}`;
}
export function installTimestampedConsole(target = console, { now = () => new Date() } = {}) {
  if (!target || target[TIMESTAMPED_SYM]) return target;
  for (const m of ['log', 'info', 'warn', 'error']) {
    const orig = target[m]; if (typeof orig !== 'function') continue;
    target[m] = (...args) => { const p = `[${formatLocalTimestamp(now())}]`; return !args.length ? orig.call(target, p) : typeof args[0] === 'string' ? orig.call(target, `${p} ${args[0]}`, ...args.slice(1)) : orig.call(target, p, ...args); };
  }
  Object.defineProperty(target, TIMESTAMPED_SYM, { value: true, enumerable: false, configurable: true });
  return target;
}
