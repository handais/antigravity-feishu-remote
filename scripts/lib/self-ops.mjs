import crypto from 'node:crypto';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { ensureConfigDir, getConfigDir, getPluginRoot } from './config.mjs';
import { withFileLock, writePrivateJsonAtomic } from './io-utils.mjs';
import { getDaemonStatus } from './daemon-ctl.mjs';

const execFileAsync = promisify(execFile);
const MAX_SNAPSHOTS = 5;

export function getBackupsDir() {
  return path.join(getConfigDir(), 'backups');
}

export function getPendingRestartPath() {
  return path.join(getConfigDir(), 'pending-restart.json');
}

function collectFilesRecursive(baseDir, relPrefix = '') {
  if (!fs.existsSync(baseDir)) return [];
  const files = [];
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === '.DS_Store' || entry.name === 'node_modules' || entry.name.startsWith('.tmp')) continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const abs = path.join(baseDir, entry.name);
    if (entry.isDirectory()) files.push(...collectFilesRecursive(abs, rel));
    else if (entry.isFile()) files.push(rel);
  }
  return files;
}

function collectTrackedPluginFiles(pluginRoot = getPluginRoot()) {
  const files = collectFilesRecursive(path.join(pluginRoot, 'scripts'), 'scripts');
  for (const extra of ['plugin.json', 'mcp_config.json', 'hooks.json', 'package.json', 'README.md', 'rules/AGENTS.md', 'skills/feishu-remote/SKILL.md']) {
    try { if (fs.statSync(path.join(pluginRoot, extra)).isFile()) files.push(extra); } catch {}
  }
  return [...new Set(files)].sort();
}

function collectScriptMjsFiles(pluginRoot = getPluginRoot()) {
  return collectFilesRecursive(path.join(pluginRoot, 'scripts'), 'scripts').filter((rel) => rel.endsWith('.mjs'));
}

export function computePluginCodeHash(pluginRoot = getPluginRoot()) {
  const hash = crypto.createHash('sha256');
  for (const rel of collectTrackedPluginFiles(pluginRoot)) {
    hash.update(rel);
    hash.update('\0');
    hash.update(fs.readFileSync(path.join(pluginRoot, rel)));
    hash.update('\0');
  }
  return hash.digest('hex');
}

// Single-subprocess ESM syntax (via vm.SourceTextModule) + import/dependency verifier (~40x faster than N node --check spawns).
const UNIFIED_PREFLIGHT_CODE = `
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
const root = process.env.FEISHU_PREFLIGHT_ROOT;
const scriptsDir = path.join(root, 'scripts');
const libDir = path.join(scriptsDir, 'lib');
const errors = [];
function walkMjs(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkMjs(abs));
    else if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(abs);
  }
  return out.sort();
}
const allScripts = walkMjs(scriptsDir);
for (const fileAbs of allScripts) {
  const rel = path.relative(root, fileAbs).split(path.sep).join('/');
  try {
    const src = fs.readFileSync(fileAbs, 'utf8');
    new vm.SourceTextModule(src, { identifier: pathToFileURL(fileAbs).href });
  } catch (err) {
    errors.push({ file: rel, stage: 'syntax', error: String(err?.stack || err?.message || err).trim().slice(0, 500) });
  }
}
if (errors.length === 0) {
  const libExports = new Map();
  for (const libFile of walkMjs(libDir)) {
    const rel = path.relative(root, libFile).split(path.sep).join('/');
    try {
      const mod = await import(pathToFileURL(libFile).href);
      libExports.set(path.resolve(libFile), new Set(Object.keys(mod)));
    } catch (err) {
      errors.push({ file: rel, stage: 'imports', error: err?.stack || err?.message || String(err) });
    }
  }
  for (const scriptFile of allScripts) {
    const rel = path.relative(root, scriptFile).split(path.sep).join('/');
    const src = fs.readFileSync(scriptFile, 'utf8');
    const existRe = /(?:^|\\n)\\s*import\\s+(?:[^;]*?\\s+from\\s+)?['"](\\.[^'"]+)['"]/g;
    let m;
    while ((m = existRe.exec(src)) !== null) {
      if (!fs.existsSync(path.resolve(path.dirname(scriptFile), m[1]))) {
        errors.push({ file: rel, stage: 'imports', error: \`Missing relative import target: \${m[1]}\` });
      }
    }
    const namedRe = /(?:^|\\n)\\s*import\\s*\\{([^}]*)\\}\\s*from\\s*['"](\\.[^'"]+)['"]/g;
    while ((m = namedRe.exec(src)) !== null) {
      const exported = libExports.get(path.resolve(path.dirname(scriptFile), m[2]));
      if (!exported) continue;
      for (const part of m[1].split(',')) {
        const importedName = part.trim().split(/\\s+as\\s+/)[0].trim();
        if (importedName && !exported.has(importedName)) {
          errors.push({ file: rel, stage: 'imports', error: \`Export '\${importedName}' not found in \${m[2]}\` });
        }
      }
    }
    const dynRe = /\\bimport\\(\\s*['"](\\.[^'"]+)['"]\\s*\\)/g;
    while ((m = dynRe.exec(src)) !== null) {
      if (!fs.existsSync(path.resolve(path.dirname(scriptFile), m[1]))) {
        errors.push({ file: rel, stage: 'imports', error: \`Missing dynamic import target: \${m[1]}\` });
      }
    }
  }
  const pkgPath = path.join(root, 'package.json');
  let declaredDeps = {};
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      declaredDeps = pkg?.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {};
    } catch (err) {
      errors.push({ file: 'package.json', stage: 'imports', error: \`Invalid package.json: \${err?.message || err}\` });
    }
  }
  for (const [pkgName, entry] of [['@larksuiteoapi/node-sdk', '@larksuiteoapi/node-sdk'], ['@modelcontextprotocol/sdk', '@modelcontextprotocol/sdk/server/index.js']]) {
    if (!Object.prototype.hasOwnProperty.call(declaredDeps, pkgName)) continue;
    try { await import(entry); }
    catch (err) { errors.push({ file: 'package.json', stage: 'imports', error: \`Dependency check failed (\${entry}): \${err?.message || err}\` }); }
  }
}
if (errors.length > 0) {
  process.stdout.write(JSON.stringify({ errors }));
  process.exit(1);
}
`;

function formatPreflightErrors(err) {
  const stdout = String(err?.stdout || '').trim();
  const stderr = String(err?.stderr || '').trim();
  if (stdout) {
    try {
      const parsed = JSON.parse(stdout);
      if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
        return parsed.errors.map((item) => ({
          file: String(item?.file || 'scripts'),
          stage: String(item?.stage || 'imports'),
          error: String(item?.error || 'Preflight error').trim().slice(0, 500),
        }));
      }
    } catch {}
  }
  return [{ file: 'scripts/lib', stage: 'imports', error: (stderr || stdout || err?.message || 'Preflight failed').trim().slice(0, 500) }];
}

const PREFLIGHT_NODE_ARGS = ['--experimental-vm-modules', '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', UNIFIED_PREFLIGHT_CODE];

export function runPreflightCheck(pluginRoot = getPluginRoot()) {
  const startedAt = Date.now();
  const mjsFiles = collectScriptMjsFiles(pluginRoot);
  const errors = [];
  try {
    execFileSync(process.execPath, PREFLIGHT_NODE_ARGS, {
      cwd: pluginRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000, windowsHide: true,
      env: { ...process.env, FEISHU_PREFLIGHT_ROOT: pluginRoot },
    });
  } catch (err) {
    errors.push(...formatPreflightErrors(err));
  }
  return { ok: errors.length === 0, checkedFiles: mjsFiles, errors, durationMs: Date.now() - startedAt, hash: computePluginCodeHash(pluginRoot) };
}

export async function runPreflightCheckAsync(pluginRoot = getPluginRoot()) {
  const startedAt = Date.now();
  const mjsFiles = collectScriptMjsFiles(pluginRoot);
  const errors = [];
  try {
    await execFileAsync(process.execPath, PREFLIGHT_NODE_ARGS, {
      cwd: pluginRoot, encoding: 'utf8', timeout: 15000, windowsHide: true,
      env: { ...process.env, FEISHU_PREFLIGHT_ROOT: pluginRoot },
    });
  } catch (err) {
    errors.push(...formatPreflightErrors(err));
  }
  return { ok: errors.length === 0, checkedFiles: mjsFiles, errors, durationMs: Date.now() - startedAt, hash: computePluginCodeHash(pluginRoot) };
}

export function listBackupSnapshots() {
  const backupsDir = getBackupsDir();
  const indexPath = path.join(backupsDir, 'index.json');
  if (!fs.existsSync(indexPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry) => {
      if (!entry || typeof entry !== 'object' || !entry.id) return false;
      try { return fs.statSync(path.join(backupsDir, String(entry.id))).isDirectory(); } catch { return false; }
    });
  } catch { return []; }
}

export function createBackupSnapshot({ reason = 'auto', force = false, pluginRoot = getPluginRoot(), knownHash = '', preserveId = '' } = {}) {
  ensureConfigDir();
  const backupsDir = getBackupsDir();
  fs.mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  return withFileLock(path.join(getConfigDir(), '.backups.lock'), () => {
    const hash = knownHash || computePluginCodeHash(pluginRoot);
    const existing = listBackupSnapshots();
    if (!force && existing[0]?.hash === hash) return { created: false, skipped: true, snapshot: existing[0] };

    const now = new Date();
    const baseId = `snap-${now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${hash.slice(0, 8)}`;
    let id = baseId;
    let seq = 2;
    const existingIds = new Set(existing.map((s) => s.id));
    while (existingIds.has(id) || fs.existsSync(path.join(backupsDir, id))) id = `${baseId}-${seq++}`;

    const files = collectTrackedPluginFiles(pluginRoot);
    const snapDir = path.join(backupsDir, id);
    fs.mkdirSync(snapDir, { recursive: true, mode: 0o700 });
    for (const rel of files) {
      const dest = path.join(snapDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      fs.copyFileSync(path.join(pluginRoot, rel), dest);
    }

    const snapshot = { id, createdAt: now.toISOString(), hash, shortHash: hash.slice(0, 8), reason: String(reason || 'auto'), filesCount: files.length };
    const nextList = [snapshot, ...existing];
    let kept = nextList.slice(0, MAX_SNAPSHOTS);
    let pruned = nextList.slice(MAX_SNAPSHOTS);
    if (preserveId && !kept.some((s) => s.id === preserveId)) {
      const preserved = pruned.find((s) => s.id === preserveId);
      if (preserved) {
        kept = [...kept.slice(0, MAX_SNAPSHOTS - 1), preserved];
        pruned = nextList.filter((s) => !kept.includes(s));
      }
    }
    for (const old of pruned) {
      if (old?.id && old.id !== preserveId) {
        try { fs.rmSync(path.join(backupsDir, old.id), { recursive: true, force: true }); } catch {}
      }
    }
    writePrivateJsonAtomic(path.join(backupsDir, 'index.json'), kept);
    return { created: true, skipped: false, snapshot };
  });
}

export function findRollbackTarget(requestedId = '', pluginRoot = getPluginRoot()) {
  const snapshots = listBackupSnapshots();
  const query = String(requestedId || '').trim();
  if (query) return snapshots.find((s) => s.id === query || s.shortHash === query || s.id.includes(query)) || null;
  const currentHash = computePluginCodeHash(pluginRoot);
  return snapshots.find((s) => s.hash !== currentHash) || null;
}

function prepareRestoreBackup(requestedId = '', pluginRoot = getPluginRoot()) {
  const target = findRollbackTarget(requestedId, pluginRoot);
  if (!target) return { ok: false, result: { ok: false, error: '没有可回滚的历史快照', snapshot: null, check: null } };
  const snapDir = path.join(getBackupsDir(), target.id);
  const buffered = new Map();
  for (const rel of collectFilesRecursive(snapDir)) buffered.set(rel, fs.readFileSync(path.join(snapDir, rel)));
  if (!buffered.has('scripts/bridge-daemon.mjs')) {
    return { ok: false, result: { ok: false, error: `快照 ${target.id} 缺少核心文件 scripts/bridge-daemon.mjs`, snapshot: target, check: null } };
  }
  return { ok: true, target, buffered };
}

function pruneEmptyDirs(dir, { removeSelf = false } = {}) {
  try {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) pruneEmptyDirs(path.join(dir, entry.name), { removeSelf: true });
    }
    if (removeSelf && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  } catch {}
}

function captureTrackedFilesMap(pluginRoot) {
  const captured = new Map();
  for (const rel of collectTrackedPluginFiles(pluginRoot)) {
    const abs = path.join(pluginRoot, rel);
    try { if (fs.statSync(abs).isFile()) captured.set(rel, fs.readFileSync(abs)); } catch {}
  }
  return captured;
}

function applyRestoreBackupFiles(pluginRoot, buffered) {
  for (const [rel, buf] of buffered.entries()) {
    const dest = path.join(pluginRoot, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
  }
  for (const existingMjs of collectScriptMjsFiles(pluginRoot)) {
    if (!buffered.has(existingMjs)) {
      try { fs.rmSync(path.join(pluginRoot, existingMjs), { force: true }); } catch {}
    }
  }
  pruneEmptyDirs(path.join(pluginRoot, 'scripts'), { removeSelf: false });
}

export function restoreBackupSnapshot(requestedId = '', pluginRoot = getPluginRoot()) {
  const prep = prepareRestoreBackup(requestedId, pluginRoot);
  if (!prep.ok) return prep.result;
  const { target, buffered } = prep;
  const previousFiles = captureTrackedFilesMap(pluginRoot);
  const currentHash = computePluginCodeHash(pluginRoot);
  if (currentHash !== target.hash && runPreflightCheck(pluginRoot).ok) {
    createBackupSnapshot({ reason: 'pre-rollback', force: false, pluginRoot, knownHash: currentHash, preserveId: target.id });
  }
  applyRestoreBackupFiles(pluginRoot, buffered);
  const check = runPreflightCheck(pluginRoot);
  let restoredPreviousOnFailure = false;
  if (!check.ok && previousFiles.size > 0) {
    applyRestoreBackupFiles(pluginRoot, previousFiles);
    restoredPreviousOnFailure = true;
  }
  return {
    ok: check.ok, snapshot: target, restoredFilesCount: buffered.size, restoredPreviousOnFailure,
    error: check.ok ? '' : '回滚目标快照未通过预检，已自动恢复到回滚前磁盘状态', check,
  };
}

export async function restoreBackupSnapshotAsync(requestedId = '', pluginRoot = getPluginRoot()) {
  const prep = prepareRestoreBackup(requestedId, pluginRoot);
  if (!prep.ok) return prep.result;
  const { target, buffered } = prep;
  const previousFiles = captureTrackedFilesMap(pluginRoot);
  const currentHash = computePluginCodeHash(pluginRoot);
  if (currentHash !== target.hash && (await runPreflightCheckAsync(pluginRoot)).ok) {
    createBackupSnapshot({ reason: 'pre-rollback', force: false, pluginRoot, knownHash: currentHash, preserveId: target.id });
  }
  applyRestoreBackupFiles(pluginRoot, buffered);
  const check = await runPreflightCheckAsync(pluginRoot);
  let restoredPreviousOnFailure = false;
  if (!check.ok && previousFiles.size > 0) {
    applyRestoreBackupFiles(pluginRoot, previousFiles);
    restoredPreviousOnFailure = true;
  }
  return {
    ok: check.ok, snapshot: target, restoredFilesCount: buffered.size, restoredPreviousOnFailure,
    error: check.ok ? '' : '回滚目标快照未通过预检，已自动恢复到回滚前磁盘状态', check,
  };
}

export function writePendingRestartNotice(notice) {
  ensureConfigDir();
  writePrivateJsonAtomic(getPendingRestartPath(), { ...notice, writtenAt: Date.now() });
}

export function consumePendingRestartNotice() {
  const noticePath = getPendingRestartPath();
  if (!fs.existsSync(noticePath)) return null;
  let parsed = null;
  try { parsed = JSON.parse(fs.readFileSync(noticePath, 'utf8')); } catch {}
  try { fs.rmSync(noticePath, { force: true }); } catch {}
  return parsed && typeof parsed === 'object' ? parsed : null;
}

export function scheduleDaemonSelfRestart({ delayMs = 700, onBeforeExit } = {}) {
  return setTimeout(async () => {
    try { await onBeforeExit?.(); } catch (err) { console.error('[feishu-remote] onBeforeExit error:', err?.message || err); }
    let status = { manager: 'unknown', running: false, pid: null };
    try { status = getDaemonStatus(); } catch {}
    if ((status.manager === 'launchd' || status.manager === 'systemd') && status.running && status.pid === process.pid) {
      console.error(`[feishu-remote] Exiting cleanly so ${status.manager} respawns daemon...`);
      process.exit(0);
    }
    console.error('[feishu-remote] Spawning detached cli.mjs restart before exiting...');
    spawn(process.execPath, [path.join(getPluginRoot(), 'scripts', 'cli.mjs'), 'restart'], {
      detached: true, windowsHide: true, stdio: 'ignore',
    }).unref();
    process.exit(0);
  }, delayMs);
}
