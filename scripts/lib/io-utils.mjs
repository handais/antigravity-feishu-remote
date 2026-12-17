import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const RETRY_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const ensuredPrivateDirs = new Set();
const TIMESTAMPED_CONSOLE_SYM = Symbol.for('antigravity.feishuRemote.timestampedConsole');
const pad2 = (n) => String(n).padStart(2, '0');

export function sleepSync(ms) {
  try {
    Atomics.wait(RETRY_SLEEP_BUF, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* fallback busy-wait */ }
  }
}

function ensureDir0700(dir, dirMode = 0o700) {
  const key = `${dir}:${dirMode}`;
  if (ensuredPrivateDirs.has(key)) return;
  fs.mkdirSync(dir, { recursive: true, mode: dirMode });
  try { fs.chmodSync(dir, dirMode); } catch { /* unsupported FS */ }
  if (ensuredPrivateDirs.size > 256) ensuredPrivateDirs.clear();
  ensuredPrivateDirs.add(key);
}

export function writePrivateFileAtomic(filePath, content, { mode = 0o600, dirMode = 0o700 } = {}) {
  const dir = path.dirname(filePath);
  ensureDir0700(dir, dirMode);
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  let renamed = false;
  try {
    try {
      fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    } catch (err) {
      if (err?.code === 'ENOENT') {
        ensuredPrivateDirs.delete(`${dir}:${dirMode}`);
        ensureDir0700(dir, dirMode);
        fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
      } else {
        throw err;
      }
    }
    try { fs.chmodSync(tmpPath, mode); } catch { /* unsupported FS */ }
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        renamed = true;
        return;
      } catch (err) {
        if ((err?.code !== 'EPERM' && err?.code !== 'EBUSY') || attempt === 5) throw err;
        sleepSync(20 * attempt);
      }
    }
  } finally {
    if (!renamed) {
      try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    }
  }
}

export function withFileLock(lockPath, fn, { timeoutMs = 2000, staleMs = 5000 } = {}) {
  ensureDir0700(path.dirname(lockPath), 0o700);
  const deadline = Date.now() + Math.max(50, Number(timeoutMs) || 2000);
  const staleLimit = Math.max(500, Number(staleMs) || 5000);
  const token = crypto.randomBytes(8).toString('hex');
  let acquired = false;
  let fd = null;

  while (true) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n${token}\n`, 'utf8');
      fs.closeSync(fd);
      fd = null;
      acquired = true;
      break;
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
        fd = null;
      }
      if (err?.code === 'ENOENT') {
        ensuredPrivateDirs.clear();
        ensureDir0700(path.dirname(lockPath), 0o700);
        continue;
      }
      if (err?.code !== 'EEXIST') throw err;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleLimit) {
          const stalePath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
          try {
            fs.renameSync(lockPath, stalePath);
            try { fs.rmSync(stalePath, { force: true }); } catch { /* ignore */ }
          } catch { /* another contender reclaimed it */ }
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`Timed out acquiring file lock: ${lockPath}`);
      sleepSync(15);
    }
  }

  const release = () => {
    if (!acquired) return;
    acquired = false;
    try {
      const current = fs.readFileSync(lockPath, 'utf8');
      if (current.includes(token)) fs.rmSync(lockPath, { force: true });
    } catch { /* ignore */ }
  };

  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      return typeof result.finally === 'function' ? result.finally(release) : Promise.resolve(result).finally(release);
    }
    release();
    return result;
  } catch (err) {
    release();
    throw err;
  }
}

export async function withFileLockAsync(lockPath, fn, { timeoutMs = 5000, staleMs = 15000, pollMs = 25 } = {}) {
  ensureDir0700(path.dirname(lockPath), 0o700);
  const deadline = Date.now() + Math.max(50, Number(timeoutMs) || 5000);
  const staleLimit = Math.max(500, Number(staleMs) || 15000);
  const stepMs = Math.max(10, Math.min(200, Number(pollMs) || 25));
  const token = crypto.randomBytes(8).toString('hex');
  let acquired = false;
  let fd = null;

  while (true) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, `${process.pid}\n${Date.now()}\n${token}\n`, 'utf8');
      fs.closeSync(fd);
      fd = null;
      acquired = true;
      break;
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
        fd = null;
      }
      if (err?.code === 'ENOENT') {
        ensuredPrivateDirs.clear();
        ensureDir0700(path.dirname(lockPath), 0o700);
        continue;
      }
      if (err?.code !== 'EEXIST') throw err;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleLimit) {
          const stalePath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
          try {
            fs.renameSync(lockPath, stalePath);
            try { fs.rmSync(stalePath, { force: true }); } catch { /* ignore */ }
          } catch { /* another contender reclaimed it */ }
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) throw new Error(`Timed out acquiring file lock: ${lockPath}`);
      await new Promise((r) => setTimeout(r, stepMs));
    }
  }

  try {
    return await fn();
  } finally {
    if (acquired) {
      acquired = false;
      try {
        const current = fs.readFileSync(lockPath, 'utf8');
        if (current.includes(token)) fs.rmSync(lockPath, { force: true });
      } catch { /* ignore */ }
    }
  }
}

export function writePrivateJsonAtomic(filePath, data) {
  writePrivateFileAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function readFileTail(filePath, maxTailBytes = 1024 * 1024) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (stat.size <= 0) return { text: '', truncated: false, size: 0 };
    const cap = Math.max(1, Number(maxTailBytes) || 1024 * 1024);
    const truncated = stat.size > cap;
    const len = truncated ? cap : stat.size;
    const start = stat.size - len;
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = fs.readSync(fd, buf, 0, len, start);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (truncated) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    return { text, truncated, size: stat.size };
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

export function safeSliceUtf16(str, start = 0, end = undefined) {
  const s = String(str ?? '');
  let a = Math.max(0, Math.min(s.length, start));
  let b = end === undefined ? s.length : Math.max(a, Math.min(s.length, end));
  if (a > 0 && a < s.length) {
    const c = s.charCodeAt(a);
    if (c >= 0xdc00 && c <= 0xdfff) a += 1;
  }
  if (b > a && b < s.length) {
    const c = s.charCodeAt(b - 1);
    if (c >= 0xd800 && c <= 0xdbff) b -= 1;
  }
  return s.slice(a, b);
}

export function truncateSafe(str, maxLen, suffix = '…') {
  const s = String(str ?? '');
  if (!maxLen || s.length <= maxLen) return s;
  const take = Math.max(1, maxLen - suffix.length);
  return `${safeSliceUtf16(s, 0, take)}${suffix}`;
}

export function writeExclusiveJson(filePath, data, { dirMode = 0o700, mode = 0o600 } = {}) {
  const dir = path.dirname(filePath);
  ensureDir0700(dir, dirMode);
  const content = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode });
    try { fs.chmodSync(tmpPath, mode); } catch { /* ignore */ }
    try {
      fs.linkSync(tmpPath, filePath);
      return { written: true };
    } catch (err) {
      if (err?.code === 'EEXIST') return { written: false };
      if (err?.code !== 'EXDEV' && err?.code !== 'EPERM' && err?.code !== 'ENOTSUP') throw err;
      try {
        fs.writeFileSync(filePath, content, { encoding: 'utf8', mode, flag: 'wx' });
        return { written: true };
      } catch (wxErr) {
        if (wxErr?.code === 'EEXIST') return { written: false };
        throw wxErr;
      }
    }
  } finally {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
  }
}

export function pollForDecision(dir, targetName, readFn, onTimeout, { timeoutMs = 120_000, pollMs = 300 } = {}) {
  return new Promise((resolve) => {
    const immediate = readFn();
    if (immediate) return resolve(immediate);
    const totalMs = Math.max(50, Number(timeoutMs) || 120_000);
    const interval = Math.max(25, Math.min(1000, Number(pollMs) || 300));
    const deadline = Date.now() + totalMs;
    let settled = false;
    let watcher = null;
    let timer = null;

    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { watcher?.close(); } catch { /* ignore */ }
      resolve(val);
    };

    const check = () => {
      if (settled) return;
      const res = readFn();
      if (res) return finish(res);
      const remaining = deadline - Date.now();
      if (remaining <= 0) return finish(onTimeout());
      timer = setTimeout(check, Math.min(interval, remaining));
    };

    try {
      ensureDir0700(dir, 0o700);
      watcher = fs.watch(dir, { persistent: false }, (_evt, fname) => {
        if (!fname || String(fname) === targetName) {
          const res = readFn();
          if (res) finish(res);
        }
      });
      watcher.on('error', () => {});
    } catch { /* fallback to timer only */ }

    timer = setTimeout(check, Math.min(interval, Math.max(1, deadline - Date.now())));
  });
}

export function readStdinWithStatus(timeoutMs = 2000) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve({ data: '', timedOut: false });
    let data = '';
    let settled = false;
    const finish = (timedOut) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ data, timedOut });
    };
    const timer = setTimeout(() => finish(true), timeoutMs);
    timer.unref();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => finish(false));
    process.stdin.on('error', () => finish(false));
    process.stdin.resume();
  });
}

export async function readStdinWithTimeout(timeoutMs = 2000) {
  return (await readStdinWithStatus(timeoutMs)).data;
}

export function expandHomePath(inputPath, baseCwd = '') {
  const trimmed = String(inputPath || '').trim();
  if (!trimmed) return baseCwd || os.homedir();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(baseCwd || os.homedir(), trimmed);
}

export function sanitizeInlineCode(text, maxLen = 0) {
  let clean = String(text ?? '').replace(/\0/g, '').replace(/[`\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return maxLen > 0 && clean.length > maxLen ? safeSliceUtf16(clean, 0, maxLen) : clean;
}

export function maskIdentifier(id) {
  const raw = String(id || '').trim();
  if (!raw) return '';
  return raw.length <= 8 ? '***' : `${raw.slice(0, 6)}***${raw.slice(-4)}`;
}

export function formatLocalTimestamp(input = new Date()) {
  const d = input instanceof Date ? input : new Date(input);
  const safe = Number.isNaN(d.getTime()) ? new Date() : d;
  const off = -safe.getTimezoneOffset();
  const abs = Math.abs(off);
  return `${safe.getFullYear()}-${pad2(safe.getMonth() + 1)}-${pad2(safe.getDate())} ` +
    `${pad2(safe.getHours())}:${pad2(safe.getMinutes())}:${pad2(safe.getSeconds())}.${String(safe.getMilliseconds()).padStart(3, '0')}` +
    `${off >= 0 ? '+' : '-'}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

export function installTimestampedConsole(targetConsole = console, { now = () => new Date() } = {}) {
  if (!targetConsole || targetConsole[TIMESTAMPED_CONSOLE_SYM]) return targetConsole;
  for (const method of ['log', 'info', 'warn', 'error']) {
    const orig = targetConsole[method];
    if (typeof orig !== 'function') continue;
    targetConsole[method] = (...args) => {
      const prefix = `[${formatLocalTimestamp(now())}]`;
      if (args.length === 0) return orig.call(targetConsole, prefix);
      return typeof args[0] === 'string'
        ? orig.call(targetConsole, `${prefix} ${args[0]}`, ...args.slice(1))
        : orig.call(targetConsole, prefix, ...args);
    };
  }
  Object.defineProperty(targetConsole, TIMESTAMPED_CONSOLE_SYM, { value: true, enumerable: false, configurable: true });
  return targetConsole;
}
