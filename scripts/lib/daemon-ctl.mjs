import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { ensureConfigDir, getConfigDir, getLogPaths, getPluginRoot, loadConfig } from './config.mjs';
import { readFileTail, sleepSync } from './io-utils.mjs';

export const LAUNCHD_LABEL = 'com.antigravity.feishu-remote';
export const SYSTEMD_SERVICE_NAME = 'antigravity-feishu-remote.service';
export const getLaunchdPlistPath = () => path.join(os.homedir(), 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
export const getSystemdUnitPath = () => path.join(os.homedir(), '.config', 'systemd', 'user', SYSTEMD_SERVICE_NAME);

export function resolveStableNodeBin(execPath = process.execPath, platform = process.platform) {
  const raw = String(execPath || process.execPath).trim(), m = raw.match(/^(.*)\/Cellar\/node\/[^/]+\/bin\/node$/i);
  if (platform === 'darwin' && m) {
    const c = `${m[1]}/bin/node`;
    try { if (fs.existsSync(c)) return c; } catch {}
  }
  return raw;
}

export function resolveDarwinLauncherApp(homeDir = os.homedir(), platform = process.platform) {
  if (platform !== 'darwin') return null;
  const c = path.join(homeDir, 'Applications', 'FeishuRemoteLauncher.app', 'Contents', 'MacOS', 'FeishuRemoteLauncher');
  try { if (fs.existsSync(c)) return c; } catch {}
  return null;
}

const escXml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const escUnit = (v) => `"${String(v || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
const getGuiDomain = () => `gui/${typeof process.getuid === 'function' ? process.getuid() : ''}`;
const buildPathEnv = () => {
  const extra = process.platform === 'win32' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  return [...new Set([path.dirname(process.execPath), path.join(os.homedir(), '.local', 'bin'), ...extra, ...(process.env.PATH || '').split(path.delimiter)].filter(Boolean))].join(process.platform === 'win32' ? path.delimiter : ':');
};
const hasSystemdUser = () => {
  if (process.platform !== 'linux') return false;
  try { execFileSync('systemctl', ['--user', '--version'], { stdio: 'ignore' }); return true; } catch { return false; }
};

function buildLaunchdPlist({ nodeBin, daemonScript, outLog, errLog, pathEnv, launcherBin = null }) {
  const envEntries = { HOME: os.homedir(), PATH: pathEnv, ...(process.env.FEISHU_REMOTE_CONFIG_DIR ? { FEISHU_REMOTE_CONFIG_DIR: getConfigDir() } : {}) };
  const envXml = Object.entries(envEntries).map(([k, v]) => `      <key>${escXml(k)}</key>\n      <string>${escXml(v)}</string>`).join('\n');
  const argsXml = (launcherBin ? [launcherBin, nodeBin, daemonScript] : [nodeBin, daemonScript]).map((a) => `    <string>${escXml(a)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key>\n  <string>${escXml(LAUNCHD_LABEL)}</string>\n  <key>ProgramArguments</key>\n  <array>\n${argsXml}\n  </array>\n  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n  <key>StandardOutPath</key>\n  <string>${escXml(outLog)}</string>\n  <key>StandardErrorPath</key>\n  <string>${escXml(errLog)}</string>\n  <key>EnvironmentVariables</key>\n  <dict>\n${envXml}\n  </dict>\n</dict>\n</plist>\n`;
}

export function startDaemon() {
  if (process.env.FEISHU_REMOTE_BRIDGE_CHILD === '1') {
    const existing = getDaemonStatus();
    if (existing.running && existing.pid) throw new Error('Refused to start/restart the Feishu bridge daemon from inside a bridge-spawned child session while it is already running.');
  }
  const config = loadConfig();
  if (!config.feishu.appId || !config.feishu.appSecret) throw new Error('Feishu appId and appSecret are not configured. Run `setup` first.');
  ensureConfigDir();
  const { outLog, errLog, pidFile } = getLogPaths();
  if (process.platform !== 'win32') for (const p of [outLog, errLog]) try { fs.closeSync(fs.openSync(p, 'a', 0o600)); fs.chmodSync(p, 0o600); } catch {}
  const daemonScript = path.join(getPluginRoot(), 'scripts', 'bridge-daemon.mjs'), nodeBin = resolveStableNodeBin(process.execPath, process.platform), pathEnv = buildPathEnv();

  if (process.platform === 'darwin') {
    const plistPath = getLaunchdPlistPath(), domain = getGuiDomain();
    fs.mkdirSync(path.dirname(plistPath), { recursive: true });
    fs.writeFileSync(plistPath, buildLaunchdPlist({ nodeBin, daemonScript, outLog, errLog, pathEnv, launcherBin: resolveDarwinLauncherApp() }), 'utf8');
    try { execFileSync('launchctl', ['bootout', domain, plistPath], { stdio: 'ignore' }); } catch {}
    let lastErr = null;
    for (let i = 0; i < 3; i += 1) {
      try { execFileSync('launchctl', ['bootstrap', domain, plistPath], { stdio: 'pipe' }); lastErr = null; break; }
      catch (err) { lastErr = err; if (i < 2) sleepSync(250 * (i + 1)); }
    }
    if (lastErr) throw lastErr;
    return { manager: 'launchd', plistPath, outLog, errLog };
  }
  if (hasSystemdUser()) {
    const unitPath = getSystemdUnitPath(), envLines = [`Environment=${escUnit(`PATH=${pathEnv}`)}`, ...(process.env.FEISHU_REMOTE_CONFIG_DIR ? [`Environment=${escUnit(`FEISHU_REMOTE_CONFIG_DIR=${getConfigDir()}`)}`] : [])];
    fs.mkdirSync(path.dirname(unitPath), { recursive: true });
    fs.writeFileSync(unitPath, `[Unit]\nDescription=Antigravity Feishu Remote Control Bridge\nAfter=network-online.target\n\n[Service]\nType=simple\nExecStart=${escUnit(nodeBin)} ${escUnit(daemonScript)}\nRestart=always\nRestartSec=3\nStandardOutput=append:${outLog}\nStandardError=append:${errLog}\n${envLines.join('\n')}\n\n[Install]\nWantedBy=default.target\n`, 'utf8');
    execFileSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe' });
    execFileSync('systemctl', ['--user', 'enable', '--now', SYSTEMD_SERVICE_NAME], { stdio: 'pipe' });
    return { manager: 'systemd', unitPath, outLog, errLog };
  }
  const existing = getDaemonStatus();
  if (existing.running && existing.pid) return { manager: 'pid', pid: existing.pid, outLog, errLog };
  const outFd = fs.openSync(outLog, 'a', 0o600), errFd = fs.openSync(errLog, 'a', 0o600);
  const child = spawn(process.execPath, [daemonScript], { detached: true, windowsHide: true, stdio: ['ignore', outFd, errFd], env: { ...process.env, PATH: pathEnv } });
  child.unref();
  try { fs.closeSync(outFd); fs.closeSync(errFd); } catch {}
  fs.writeFileSync(pidFile, `${child.pid}\n`, { encoding: 'utf8', mode: 0o600 });
  return { manager: 'pid', pid: child.pid, outLog, errLog };
}

export function stopDaemon() {
  const { pidFile } = getLogPaths();
  if (process.platform === 'darwin') { try { execFileSync('launchctl', ['bootout', getGuiDomain(), getLaunchdPlistPath()], { stdio: 'pipe' }); } catch {} return { manager: 'launchd', stopped: true }; }
  if (hasSystemdUser()) { try { execFileSync('systemctl', ['--user', 'disable', '--now', SYSTEMD_SERVICE_NAME], { stdio: 'pipe' }); } catch {} return { manager: 'systemd', stopped: true }; }
  if (fs.existsSync(pidFile)) {
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) {
      try { process.kill(pid, 'SIGTERM'); } catch {}
      const dl = Date.now() + 2000;
      let alive = true;
      while (Date.now() < dl) { try { process.kill(pid, 0); sleepSync(100); } catch { alive = false; break; } }
      if (alive) try { process.kill(pid, 'SIGKILL'); } catch {}
    }
    fs.rmSync(pidFile, { force: true });
  }
  return { manager: 'pid', stopped: true };
}

export const restartDaemon = () => { stopDaemon(); return startDaemon(); };

export function getDaemonStatus() {
  const { outLog, errLog, pidFile } = getLogPaths();
  if (process.platform === 'darwin') {
    const plistPath = getLaunchdPlistPath(), installed = fs.existsSync(plistPath);
    try {
      const out = execFileSync('launchctl', ['print', `${getGuiDomain()}/${LAUNCHD_LABEL}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      const state = out.match(/state\s*=\s*(\S+)/)?.[1] || 'unknown', pm = out.match(/\bpid\s*=\s*(\d+)/)?.[1], pid = pm ? Number(pm) : null;
      return { manager: 'launchd', installed, running: state === 'running' || (pid !== null && pid > 0), state, pid, plistPath, outLog, errLog };
    } catch { return { manager: 'launchd', installed, running: false, state: 'not running', pid: null, plistPath, outLog, errLog }; }
  }
  if (hasSystemdUser()) {
    const unitPath = getSystemdUnitPath(), installed = fs.existsSync(unitPath);
    try {
      const state = execFileSync('systemctl', ['--user', 'is-active', SYSTEMD_SERVICE_NAME], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      const pid = Number(execFileSync('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', SYSTEMD_SERVICE_NAME], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
      return { manager: 'systemd', installed, running: state === 'active', state, pid: pid > 0 ? pid : null, unitPath, outLog, errLog };
    } catch { return { manager: 'systemd', installed, running: false, state: 'inactive', pid: null, unitPath, outLog, errLog }; }
  }
  let pid = null, running = false;
  if (fs.existsSync(pidFile)) {
    const parsed = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (Number.isInteger(parsed) && parsed > 0) { try { process.kill(parsed, 0); pid = parsed; running = true; } catch {} }
  }
  return { manager: 'pid', installed: running, running, state: running ? 'running' : 'not running', pid, outLog, errLog };
}

const LOG_TAIL_SCRATCH = Buffer.allocUnsafe(8192);

function sliceLastLines(text, limit) {
  let idx = text.length, found = 0;
  while (idx > 0 && found < limit) {
    const nl = text.lastIndexOf('\n', idx - 1);
    if (nl < 0) return text.trim();
    found += 1;
    idx = nl;
  }
  return text.slice(idx + 1).trim();
}

function readLastLinesAdaptive(filePath, limit) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const { size } = fs.fstatSync(fd);
    if (size <= 0) return '';
    const chunk = Math.min(size, Math.max(4096, Math.min(LOG_TAIL_SCRATCH.length, limit * 128)));
    const n = fs.readSync(fd, LOG_TAIL_SCRATCH, 0, chunk, size - chunk);
    if (n <= 0) return '';
    let idx = n, found = 0;
    if (idx > 0 && LOG_TAIL_SCRATCH[idx - 1] === 0x0a) idx -= 1;
    while (idx > 0 && found < limit) {
      const nl = LOG_TAIL_SCRATCH.lastIndexOf(0x0a, idx - 1);
      if (nl < 0) break;
      found += 1;
      idx = nl;
    }
    if (found >= limit) return LOG_TAIL_SCRATCH.toString('utf8', idx + 1, n).trim();
    if (chunk === size) return LOG_TAIL_SCRATCH.toString('utf8', 0, n).trim();
  } catch { return ''; } finally { if (fd !== null) try { fs.closeSync(fd); } catch {} }
  try { return sliceLastLines(readFileTail(filePath, Math.max(16384, limit * 512)).text, limit); } catch { return ''; }
}

export function readDaemonLogs(lines = 50) {
  const { outLog, errLog } = getLogPaths(), limit = Math.max(1, Number(lines) || 50);
  return { outLog, errLog, out: readLastLinesAdaptive(outLog, limit), err: readLastLinesAdaptive(errLog, limit) };
}
