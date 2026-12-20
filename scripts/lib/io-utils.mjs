import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile), RETRY_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const ensuredPrivateDirs = new Set(), decisionWaiters = new Map(), TIMESTAMPED_SYM = Symbol.for('antigravity.feishuRemote.timestampedConsole');
const pad2 = (n) => String(n).padStart(2, '0');
let uniqSeq = 0;
const nextTag = () => `${process.pid}-${++uniqSeq}-${Date.now().toString(36)}`;

export function sleepSync(ms) { try { Atomics.wait(RETRY_SLEEP_BUF, 0, 0, ms); } catch { const end = Date.now() + ms; while (Date.now() < end) {} } }

function ensureDir0700(dir, dirMode = 0o700) {
  const key = `${dir}:${dirMode}`; if (ensuredPrivateDirs.has(key)) return;
  fs.mkdirSync(dir, { recursive: true, mode: dirMode }); try { fs.chmodSync(dir, dirMode); } catch {}
  if (ensuredPrivateDirs.size > 256) ensuredPrivateDirs.clear();
  ensuredPrivateDirs.add(key);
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
  let fd = null;
  try { fd = fs.openSync(lockPath, 'wx', 0o600); fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n${token}\n`, 'utf8'); fs.closeSync(fd); return 'acquired'; }
  catch (err) {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
    if (err?.code === 'ENOENT') { ensuredPrivateDirs.clear(); ensureDir0700(path.dirname(lockPath), 0o700); return 'retry'; }
    if (err?.code !== 'EEXIST') throw err;
    try { if (Date.now() - fs.statSync(lockPath).mtimeMs > staleLimit) { const sp = `${lockPath}.stale.${nextTag()}`; try { fs.renameSync(lockPath, sp); try { fs.unlinkSync(sp); } catch {} } catch {} return 'retry'; } } catch { return 'retry'; }
    return 'busy';
  }
}
const releaseLockFile = (lockPath, token) => { try { if (fs.readFileSync(lockPath, 'utf8').includes(token)) fs.unlinkSync(lockPath); } catch {} };

export function withFileLock(lockPath, fn, { timeoutMs = 2000, staleMs = 5000 } = {}) {
  ensureDir0700(path.dirname(lockPath), 0o700);
  const deadline = Date.now() + Math.max(50, Number(timeoutMs) || 2000), stale = Math.max(500, Number(staleMs) || 5000), token = nextTag();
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
  ensureDir0700(path.dirname(lockPath), 0o700);
  const deadline = Date.now() + Math.max(50, Number(timeoutMs) || 5000), stale = Math.max(500, Number(staleMs) || 15000), step = Math.max(10, Math.min(200, Number(pollMs) || 25)), token = nextTag();
  while (true) { const st = tryAcquireLockOnce(lockPath, token, stale); if (st === 'acquired') break; if (st === 'retry') continue; if (Date.now() >= deadline) throw new Error(`Timed out acquiring file lock: ${lockPath}`); await new Promise((r) => setTimeout(r, step)); }
  try { return await fn(); } finally { releaseLockFile(lockPath, token); }
}

export const writePrivateJsonAtomic = (fp, data) => writePrivateFileAtomic(fp, `${JSON.stringify(data, null, 2)}\n`);
export const readJsonSafe = (fp, fallback = null) => { try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return fallback; } };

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
export const truncateSafe = (str, maxLen, suffix = '…') => { const s = String(str ?? ''); return !maxLen || s.length <= maxLen ? s : `${safeSliceUtf16(s, 0, Math.max(1, maxLen - suffix.length))}${suffix}`; };

const getSockPath = (fp) => (process.platform === 'win32' || fp.length > 92 ? '' : `${fp}.sock`);
function notifyDecisionWaiters(filePath) {
  const res = path.resolve(filePath), set = decisionWaiters.get(res);
  if (set?.size) { for (const fn of [...set]) try { fn(); } catch {} return; }
  const sp = getSockPath(res);
  if (sp) try { const s = net.connect(sp, () => s.end()); s.on('error', () => {}); s.unref?.(); } catch {}
}

export function writeExclusiveJson(filePath, data, { dirMode = 0o700, mode = 0o600 } = {}) {
  ensureDir0700(path.dirname(filePath), dirMode);
  const content = `${JSON.stringify(data, null, 2)}\n`, tmp = `${filePath}.tmp.${nextTag()}`;
  let written = false;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode }); try { fs.chmodSync(tmp, mode); } catch {}
    try { fs.linkSync(tmp, filePath); written = true; }
    catch (err) {
      if (err?.code === 'EEXIST') return { written: false };
      if (!['EXDEV', 'EPERM', 'ENOTSUP'].includes(err?.code)) throw err;
      try { fs.writeFileSync(filePath, content, { encoding: 'utf8', mode, flag: 'wx' }); written = true; }
      catch (e2) { if (e2?.code === 'EEXIST') return { written: false }; throw e2; }
    }
  } finally { try { fs.unlinkSync(tmp); } catch {} }
  if (written) notifyDecisionWaiters(filePath);
  return { written };
}

export function pollForDecision(dir, targetName, readFn, onTimeout, { timeoutMs = 120_000, pollMs = 300 } = {}) {
  return new Promise((resolve) => {
    const imm = readFn(); if (imm) return resolve(imm);
    const interval = Math.max(25, Math.min(1000, Number(pollMs) || 300)), deadline = Date.now() + Math.max(50, Number(timeoutMs) || 120_000);
    const targetPath = path.resolve(dir, targetName), sockPath = getSockPath(targetPath);
    let settled = false, watcher = null, timer = null, sock = null;
    const onSig = () => { if (!settled) { const r = readFn(); if (r) finish(r); } };
    const finish = (val) => {
      if (settled) return; settled = true; if (timer) clearTimeout(timer);
      const set = decisionWaiters.get(targetPath); if (set) { set.delete(onSig); if (!set.size) decisionWaiters.delete(targetPath); }
      try { watcher?.close(); } catch {} try { sock?.close(); } catch {} if (sockPath) try { fs.unlinkSync(sockPath); } catch {}
      resolve(val);
    };
    if (!decisionWaiters.has(targetPath)) decisionWaiters.set(targetPath, new Set());
    decisionWaiters.get(targetPath).add(onSig);
    const check = () => { if (settled) return; const r = readFn(); if (r) return finish(r); const rem = deadline - Date.now(); if (rem <= 0) return finish(onTimeout()); timer = setTimeout(check, Math.min(interval, rem)); };
    try {
      ensureDir0700(dir, 0o700);
      if (sockPath) { try { fs.unlinkSync(sockPath); } catch {} sock = net.createServer((c) => { c.destroy(); onSig(); }); sock.on('error', () => { sock = null; }); sock.listen(sockPath, () => { try { fs.chmodSync(sockPath, 0o600); } catch {} sock?.unref?.(); }); }
      watcher = fs.watch(dir, { persistent: false }, (_e, fn) => { if (!fn || String(fn) === targetName) onSig(); }); watcher.on('error', () => {});
    } catch {}
    timer = setTimeout(check, Math.min(interval, Math.max(1, deadline - Date.now())));
  });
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
