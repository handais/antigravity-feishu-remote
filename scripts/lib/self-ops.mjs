import crypto from 'node:crypto';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { ensureConfigDir, getConfigDir, getPluginRoot } from './config.mjs';
import { withFileLock, writePrivateJsonAtomic } from './io-utils.mjs';
import { getDaemonStatus } from './daemon-ctl.mjs';

const execFileAsync = promisify(execFile), MAX_SNAPSHOTS = 5;
const EXTRA_TRACKED = ['plugin.json', 'mcp_config.json', 'hooks.json', 'package.json', 'README.md', 'rules/AGENTS.md', 'skills/feishu-remote/SKILL.md'];
const hashCache = new Map(), preflightCache = new Map();
export const getBackupsDir = () => path.join(getConfigDir(), 'backups');
export const getPendingRestartPath = () => path.join(getConfigDir(), 'pending-restart.json');

function collectFilesRecursive(baseDir, relPrefix = '') {
  let entries;
  try { entries = fs.readdirSync(baseDir, { withFileTypes: true }); } catch { return []; }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const files = [];
  for (const e of entries) {
    if (e.name === '.DS_Store' || e.name === 'node_modules' || e.name.startsWith('.tmp')) continue;
    const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
    if (e.isDirectory()) files.push(...collectFilesRecursive(path.join(baseDir, e.name), rel));
    else if (e.isFile()) files.push(rel);
  }
  return files;
}

const collectScriptFiles = (root = getPluginRoot()) => collectFilesRecursive(path.join(root, 'scripts'), 'scripts');
function collectTrackedPluginFiles(root = getPluginRoot(), knownScriptFiles = null) {
  const files = knownScriptFiles ? [...knownScriptFiles] : collectScriptFiles(root);
  for (const ex of EXTRA_TRACKED) {
    try { const st = fs.statSync(path.join(root, ex), { throwIfNoEntry: false }); if (st && st.isFile()) files.push(ex); } catch {}
  }
  return [...new Set(files)].sort();
}

export function computePluginCodeHash(pluginRoot = getPluginRoot(), knownFiles = null) {
  const files = knownFiles || collectTrackedPluginFiles(pluginRoot);
  let sig = '';
  for (let i = 0; i < files.length; i += 1) {
    const r = files[i], st = fs.statSync(path.join(pluginRoot, r), { bigint: true });
    sig += `${i ? '|' : ''}${r}:${st.ino}:${st.mtimeNs}:${st.size}`;
  }
  const prev = hashCache.get(pluginRoot);
  if (prev && prev.sig === sig) return prev.hash;
  const h = crypto.createHash('sha256');
  for (const r of files) { h.update(r); h.update('\0'); h.update(fs.readFileSync(path.join(pluginRoot, r))); h.update('\0'); }
  const hash = h.digest('hex');
  if (hashCache.size > 16) hashCache.clear();
  hashCache.set(pluginRoot, { sig, hash });
  return hash;
}

const UNIFIED_PREFLIGHT_CODE = `import fs from 'node:fs'; import { createRequire, isBuiltin } from 'node:module'; import path from 'node:path'; import vm from 'node:vm'; import { fileURLToPath, pathToFileURL } from 'node:url';
const root = process.env.FEISHU_PREFLIGHT_ROOT, errors = [];
const walk = (d) => !fs.existsSync(d) ? [] : fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => { const a = path.join(d, e.name); return e.isDirectory() ? walk(a) : (e.isFile() && e.name.endsWith('.mjs') ? [a] : []); }).sort();
const mods = new Map(), extNames = new Map(), namedRe = /(?:^|\\n)\\s*import\\s+(?:[A-Za-z_$][\\w$]*\\s*,\\s*)?\\{([^}]*)\\}\\s*from\\s*['"]([^'"]+)['"]/g, dynRe = /\\bimport\\(\\s*['"](\\.[^'"]+)['"]\\s*\\)/g;
for (const abs of walk(path.join(root, 'scripts'))) {
  const rel = path.relative(root, abs).split(path.sep).join('/'), src = fs.readFileSync(abs, 'utf8');
  try { mods.set(path.resolve(abs), { rel, mod: new vm.SourceTextModule(src, { identifier: pathToFileURL(abs).href }) }); } catch (err) { errors.push({ file: rel, stage: 'syntax', error: String(err?.stack || err?.message || err).trim().slice(0, 500) }); }
  for (const m of src.matchAll(namedRe)) if (!m[2].startsWith('.')) { const s = extNames.get(m[2]) || new Set(['default']); for (const p of m[1].split(',')) { const n = p.trim().split(/\\s+as\\s+/)[0].trim(); if (n) s.add(n); } extNames.set(m[2], s); }
  for (const m of src.matchAll(dynRe)) if (!fs.existsSync(path.resolve(path.dirname(abs), m[1]))) errors.push({ file: rel, stage: 'imports', error: 'Missing dynamic import target: ' + m[1] });
}
if (!errors.length) {
  const req = createRequire(path.join(root, 'package.json')), stubs = new Map();
  const stub = (sp) => stubs.get(sp) || (stubs.set(sp, new vm.SyntheticModule([...(extNames.get(sp) || new Set(['default']))], () => {}, { identifier: 'stub:' + sp })), stubs.get(sp));
  const linker = (sp, ref) => { if (sp.startsWith('.')) { const hit = mods.get(path.resolve(path.dirname(fileURLToPath(ref.identifier)), sp)); if (hit) return hit.mod; throw new Error('Missing relative import target: ' + sp); } if (!isBuiltin(sp)) req.resolve(sp); return stub(sp); };
  for (const { rel, mod } of mods.values()) try { if (mod.status === 'unlinked') await mod.link(linker); } catch (err) { errors.push({ file: rel, stage: 'imports', error: String(err?.message || err).trim().slice(0, 500) }); }
  const pkg = path.join(root, 'package.json');
  if (fs.existsSync(pkg)) {
    let deps = {}; try { deps = JSON.parse(fs.readFileSync(pkg, 'utf8'))?.dependencies || {}; } catch (err) { errors.push({ file: 'package.json', stage: 'imports', error: 'Invalid package.json: ' + (err?.message || err) }); }
    for (const [p, e] of [['@larksuiteoapi/node-sdk', '@larksuiteoapi/node-sdk'], ['@modelcontextprotocol/sdk', '@modelcontextprotocol/sdk/server/index.js']]) if (Object.hasOwn(deps, p)) try { req.resolve(e); } catch (err) { errors.push({ file: 'package.json', stage: 'imports', error: 'Dependency check failed (' + e + '): ' + (err?.message || err) }); }
  }
}
if (errors.length) { process.stdout.write(JSON.stringify({ errors })); process.exit(1); }`;

const PREFLIGHT_ARGS = ['--experimental-vm-modules', '--disable-warning=ExperimentalWarning', '--input-type=module', '-e', UNIFIED_PREFLIGHT_CODE];

function formatPreflightErrors(err) {
  const stdout = String(err?.stdout || '').trim(), stderr = String(err?.stderr || '').trim();
  if (stdout) { try { const p = JSON.parse(stdout); if (p?.errors?.length) return p.errors.map((i) => ({ file: String(i?.file || 'scripts'), stage: String(i?.stage || 'imports'), error: String(i?.error || 'Preflight error').trim().slice(0, 500) })); } catch {} }
  return [{ file: 'scripts/lib', stage: 'imports', error: (stderr || stdout || err?.message || 'Preflight failed').trim().slice(0, 500) }];
}

function getPreflightKey(pluginRoot, hash) {
  let nm = ''; try { const st = fs.statSync(path.join(pluginRoot, 'node_modules'), { bigint: true, throwIfNoEntry: false }); if (st) nm = `${st.ino}:${st.mtimeNs}`; } catch {}
  return `${pluginRoot}|${hash}|${nm}`;
}

function preparePreflightInputs(pluginRoot) {
  const scriptFiles = collectScriptFiles(pluginRoot);
  const mjs = scriptFiles.filter((r) => r.endsWith('.mjs'));
  const tracked = collectTrackedPluginFiles(pluginRoot, scriptFiles);
  const hash = computePluginCodeHash(pluginRoot, tracked);
  return { mjs, hash, key: getPreflightKey(pluginRoot, hash) };
}

function finalizePreflight(cKey, mjsFiles, errors, startedAt, hash) {
  const res = { ok: !errors.length, checkedFiles: mjsFiles, errors, durationMs: Date.now() - startedAt, hash };
  if (res.ok) { if (preflightCache.size > 16) preflightCache.clear(); preflightCache.set(cKey, res); }
  return res;
}

export function runPreflightCheck(pluginRoot = getPluginRoot()) {
  const t0 = Date.now(), { mjs, hash, key } = preparePreflightInputs(pluginRoot);
  const hit = preflightCache.get(key); if (hit) return { ...hit, checkedFiles: mjs, durationMs: Date.now() - t0 };
  const errors = [];
  try { execFileSync(process.execPath, PREFLIGHT_ARGS, { cwd: pluginRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000, windowsHide: true, env: { ...process.env, FEISHU_PREFLIGHT_ROOT: pluginRoot } }); }
  catch (err) { errors.push(...formatPreflightErrors(err)); }
  return finalizePreflight(key, mjs, errors, t0, hash);
}

export async function runPreflightCheckAsync(pluginRoot = getPluginRoot()) {
  const t0 = Date.now(), { mjs, hash, key } = preparePreflightInputs(pluginRoot);
  const hit = preflightCache.get(key); if (hit) return { ...hit, checkedFiles: mjs, durationMs: Date.now() - t0 };
  const errors = [];
  try { await execFileAsync(process.execPath, PREFLIGHT_ARGS, { cwd: pluginRoot, encoding: 'utf8', timeout: 15000, windowsHide: true, env: { ...process.env, FEISHU_PREFLIGHT_ROOT: pluginRoot } }); }
  catch (err) { errors.push(...formatPreflightErrors(err)); }
  return finalizePreflight(key, mjs, errors, t0, hash);
}

export function listBackupSnapshots() {
  const dir = getBackupsDir(), idx = path.join(dir, 'index.json');
  if (!fs.existsSync(idx)) return [];
  try { const p = JSON.parse(fs.readFileSync(idx, 'utf8')); return Array.isArray(p) ? p.filter((e) => { try { return Boolean(e?.id && fs.statSync(path.join(dir, String(e.id))).isDirectory()); } catch { return false; } }) : []; } catch { return []; }
}

export function createBackupSnapshot({ reason = 'auto', force = false, pluginRoot = getPluginRoot(), knownHash = '', preserveId = '' } = {}) {
  ensureConfigDir();
  const dir = getBackupsDir(); fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return withFileLock(path.join(getConfigDir(), '.backups.lock'), () => {
    const hash = knownHash || computePluginCodeHash(pluginRoot), existing = listBackupSnapshots();
    if (!force && existing[0]?.hash === hash) return { created: false, skipped: true, snapshot: existing[0] };
    const now = new Date(), baseId = `snap-${now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${hash.slice(0, 8)}`, ids = new Set(existing.map((s) => s.id));
    let id = baseId, seq = 2; while (ids.has(id) || fs.existsSync(path.join(dir, id))) id = `${baseId}-${seq++}`;
    const files = collectTrackedPluginFiles(pluginRoot), snapDir = path.join(dir, id);
    fs.mkdirSync(snapDir, { recursive: true, mode: 0o700 });
    for (const rel of files) { const src = path.join(pluginRoot, rel), dest = path.join(snapDir, rel); fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 }); fs.copyFileSync(src, dest); try { fs.chmodSync(dest, fs.statSync(src).mode & 0o777); } catch {} }
    const snapshot = { id, createdAt: now.toISOString(), hash, shortHash: hash.slice(0, 8), reason: String(reason || 'auto'), filesCount: files.length };
    const next = [snapshot, ...existing];
    let kept = next.slice(0, MAX_SNAPSHOTS), pruned = next.slice(MAX_SNAPSHOTS);
    if (preserveId && !kept.some((s) => s.id === preserveId)) { const pr = pruned.find((s) => s.id === preserveId); if (pr) { kept = [...kept.slice(0, MAX_SNAPSHOTS - 1), pr]; pruned = next.filter((s) => !kept.includes(s)); } }
    for (const old of pruned) if (old?.id && old.id !== preserveId) try { fs.rmSync(path.join(dir, old.id), { recursive: true, force: true }); } catch {}
    writePrivateJsonAtomic(path.join(dir, 'index.json'), kept);
    return { created: true, skipped: false, snapshot };
  });
}

export function findRollbackTarget(requestedId = '', pluginRoot = getPluginRoot()) {
  const snaps = listBackupSnapshots(), q = String(requestedId || '').trim();
  return q ? (snaps.find((s) => s.id === q || s.shortHash === q || s.id.includes(q)) || null) : (snaps.find((s) => s.hash !== computePluginCodeHash(pluginRoot)) || null);
}

const isExecWrapper = (rel) => /\.(?:cmd|sh)$/i.test(rel);
function readFilesMap(baseDir, rels) {
  const out = new Map();
  for (const rel of rels) try { const abs = path.join(baseDir, rel), st = fs.statSync(abs); if (st.isFile()) out.set(rel, { buf: fs.readFileSync(abs), mode: st.mode & 0o777 }); } catch {}
  return out;
}
function pruneEmptyDirs(dir, removeSelf = false) {
  try { if (!fs.existsSync(dir)) return; for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) pruneEmptyDirs(path.join(dir, e.name), true); if (removeSelf && !fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch {}
}

function applyRestoreBackupFiles(pluginRoot, buffered) {
  for (const [rel, item] of buffered.entries()) {
    const dest = path.join(pluginRoot, rel); fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, item.buf);
    const targetMode = item.mode || (isExecWrapper(rel) ? 0o755 : 0);
    if (process.platform !== 'win32' && (targetMode & 0o111 || isExecWrapper(rel))) try { fs.chmodSync(dest, targetMode | (isExecWrapper(rel) ? 0o755 : 0)); } catch {}
  }
  for (const ex of collectScriptFiles(pluginRoot)) if ((ex.endsWith('.mjs') || isExecWrapper(ex)) && !buffered.has(ex)) try { fs.rmSync(path.join(pluginRoot, ex), { force: true }); } catch {}
  pruneEmptyDirs(path.join(pluginRoot, 'scripts'), false);
}

function prepareRestore(requestedId, pluginRoot) {
  const target = findRollbackTarget(requestedId, pluginRoot);
  if (!target) return { ok: false, result: { ok: false, error: '没有可回滚的历史快照', snapshot: null, check: null } };
  const snapDir = path.join(getBackupsDir(), target.id), buffered = readFilesMap(snapDir, collectFilesRecursive(snapDir));
  if (!buffered.has('scripts/bridge-daemon.mjs')) return { ok: false, result: { ok: false, error: `快照 ${target.id} 缺少核心文件 scripts/bridge-daemon.mjs`, snapshot: target, check: null } };
  return { ok: true, target, buffered, previousFiles: readFilesMap(pluginRoot, collectTrackedPluginFiles(pluginRoot)), currentHash: computePluginCodeHash(pluginRoot) };
}

function finalizeRestore(pluginRoot, target, buffered, previousFiles, check) {
  const restoredPreviousOnFailure = Boolean(!check.ok && previousFiles.size > 0);
  if (restoredPreviousOnFailure) applyRestoreBackupFiles(pluginRoot, previousFiles);
  return { ok: check.ok, snapshot: target, restoredFilesCount: buffered.size, restoredPreviousOnFailure, error: check.ok ? '' : '回滚目标快照未通过预检，已自动恢复到回滚前磁盘状态', check };
}

export function restoreBackupSnapshot(requestedId = '', pluginRoot = getPluginRoot()) {
  const p = prepareRestore(requestedId, pluginRoot); if (!p.ok) return p.result;
  if (p.currentHash !== p.target.hash && runPreflightCheck(pluginRoot).ok) createBackupSnapshot({ reason: 'pre-rollback', force: false, pluginRoot, knownHash: p.currentHash, preserveId: p.target.id });
  applyRestoreBackupFiles(pluginRoot, p.buffered);
  return finalizeRestore(pluginRoot, p.target, p.buffered, p.previousFiles, runPreflightCheck(pluginRoot));
}

export async function restoreBackupSnapshotAsync(requestedId = '', pluginRoot = getPluginRoot()) {
  const p = prepareRestore(requestedId, pluginRoot); if (!p.ok) return p.result;
  if (p.currentHash !== p.target.hash && (await runPreflightCheckAsync(pluginRoot)).ok) createBackupSnapshot({ reason: 'pre-rollback', force: false, pluginRoot, knownHash: p.currentHash, preserveId: p.target.id });
  applyRestoreBackupFiles(pluginRoot, p.buffered);
  return finalizeRestore(pluginRoot, p.target, p.buffered, p.previousFiles, await runPreflightCheckAsync(pluginRoot));
}

export const writePendingRestartNotice = (notice) => { ensureConfigDir(); writePrivateJsonAtomic(getPendingRestartPath(), { ...notice, writtenAt: Date.now() }); };
export function consumePendingRestartNotice() {
  const p = getPendingRestartPath(); if (!fs.existsSync(p)) return null;
  let parsed = null; try { parsed = JSON.parse(fs.readFileSync(p, 'utf8')); } catch {}
  try { fs.rmSync(p, { force: true }); } catch {}
  return parsed && typeof parsed === 'object' ? parsed : null;
}

export function scheduleDaemonSelfRestart({ delayMs = 700, onBeforeExit } = {}) {
  return setTimeout(async () => {
    try { await onBeforeExit?.(); } catch (err) { console.error('[feishu-remote] onBeforeExit error:', err?.message || err); }
    let status = { manager: 'unknown', running: false, pid: null }; try { status = getDaemonStatus(); } catch {}
    if ((status.manager === 'launchd' || status.manager === 'systemd') && status.running && status.pid === process.pid) { console.error(`[feishu-remote] Exiting cleanly so ${status.manager} respawns daemon...`); process.exit(0); }
    console.error('[feishu-remote] Spawning detached cli.mjs restart before exiting...');
    spawn(process.execPath, [path.join(getPluginRoot(), 'scripts', 'cli.mjs'), 'restart'], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
    process.exit(0);
  }, delayMs);
}
