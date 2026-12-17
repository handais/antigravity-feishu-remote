import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { getPluginRoot, loadConfig } from './config.mjs';
import { readJsonSafe } from './io-utils.mjs';
import { computePluginCodeHash, createBackupSnapshot, restoreBackupSnapshotAsync, runPreflightCheckAsync } from './self-ops.mjs';

const execFileAsync = promisify(execFile);
export const DEFAULT_REPO_SLUG = 'handais/antigravity-feishu-remote';

export function parseGithubRepoSlug(rawUrl) {
  const s = String(rawUrl || '').trim();
  return s.match(/^git@github\.com:([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i)?.[1]
    || s.match(/^https?:\/\/(?:[^@\s]+@)?github\.com\/([^/\s#?]+\/[^/\s#?]+?)(?:\.git)?(?:[/?#].*)?$/i)?.[1] || '';
}

export function compareSemver(a, b) {
  const parse = (raw) => {
    const cleaned = String(raw || '').trim().replace(/^v/i, '').split(/[+-]/)[0];
    if (!cleaned || !/^\d+(?:\.\d+)*$/.test(cleaned)) return null;
    const p = cleaned.split('.').map((n) => Number.parseInt(n, 10) || 0);
    return [p[0] || 0, p[1] || 0, p[2] || 0];
  };
  const pa = parse(a), pb = parse(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  return 0;
}

export function readLocalPluginMeta(pluginRoot = getPluginRoot()) {
  const pluginJson = readJsonSafe(path.join(pluginRoot, 'plugin.json')) || {}, pkgJson = readJsonSafe(path.join(pluginRoot, 'package.json')) || {};
  const version = String(pluginJson.version || pkgJson.version || '0.0.0').trim().replace(/^v/i, '');
  const repoRaw = (typeof pluginJson.repository === 'string' ? pluginJson.repository : pluginJson.repository?.url)
    || (typeof pkgJson.repository === 'string' ? pkgJson.repository : pkgJson.repository?.url) || pluginJson.homepage || pkgJson.homepage || '';
  const repoSlug = parseGithubRepoSlug(repoRaw) || DEFAULT_REPO_SLUG;
  return { version, repoSlug, repoUrl: `https://github.com/${repoSlug}` };
}

function readGitShortHeadFast(pluginRoot) {
  try {
    const head = fs.readFileSync(path.join(pluginRoot, '.git', 'HEAD'), 'utf8').trim();
    const sha = head.startsWith('ref: ') ? fs.readFileSync(path.join(pluginRoot, '.git', ...head.slice(5).trim().split('/')), 'utf8').trim() : head;
    if (/^[0-9a-f]{7,40}$/i.test(sha)) return sha.slice(0, 7);
  } catch {}
  try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: pluginRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500, windowsHide: true }).trim(); } catch { return ''; }
}

export function getLocalPluginVersionLabel(pluginRoot = getPluginRoot()) {
  const { version } = readLocalPluginMeta(pluginRoot), shortCommit = readGitShortHeadFast(pluginRoot);
  return shortCommit ? `v${version} (${shortCommit})` : `v${version}`;
}

export function buildNetworkEnv(proxy = '') {
  const p = String(proxy || '').trim(), env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (p) Object.assign(env, { http_proxy: p, https_proxy: p, HTTP_PROXY: p, HTTPS_PROXY: p, all_proxy: p, ALL_PROXY: p });
  return env;
}

const execGit = async (pluginRoot, args, { timeoutMs = 15000, proxy = '' } = {}) =>
  String((await execFileAsync('git', args, { cwd: pluginRoot, encoding: 'utf8', timeout: timeoutMs, windowsHide: true, env: buildNetworkEnv(proxy) }))?.stdout || '').trim();

function parseGithubReleasePayload(rawJson) {
  const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  if (!parsed?.tag_name) return null;
  const tagName = String(parsed.tag_name).trim(), body = String(parsed.body || '').replace(/\r\n/g, '\n').trim();
  return { tagName, version: tagName.replace(/^v/i, ''), name: String(parsed.name || tagName).trim(), htmlUrl: String(parsed.html_url || '').trim(), publishedAt: String(parsed.published_at || '').trim(), bodySummary: body.length <= 400 ? body : `${body.slice(0, 399).trimEnd()}…` };
}

export async function fetchLatestGithubRelease({ repoSlug = DEFAULT_REPO_SLUG, proxy = '', timeoutMs = 8000 } = {}) {
  const apiUrl = `https://api.github.com/repos/${String(repoSlug || DEFAULT_REPO_SLUG).trim()}/releases/latest`, cleanProxy = String(proxy || '').trim();
  if (cleanProxy) {
    try {
      const { stdout } = await execFileAsync('curl', ['-sS', '-L', '--max-time', String(Math.max(2, Math.ceil(timeoutMs / 1000))), '-w', '\n%{http_code}', '-H', 'Accept: application/vnd.github+json', '-H', 'User-Agent: antigravity-feishu-remote', apiUrl], { encoding: 'utf8', timeout: timeoutMs + 2000, windowsHide: true, env: buildNetworkEnv(cleanProxy) });
      const raw = String(stdout || ''), nl = raw.lastIndexOf('\n'), status = nl >= 0 ? Number(raw.slice(nl + 1).trim()) : 0;
      if (status === 404) return { release: null, error: '' };
      if (status < 200 || status >= 300) return { release: null, error: `GitHub API HTTP ${status || 'unknown'}` };
      return { release: parseGithubReleasePayload(nl >= 0 ? raw.slice(0, nl) : raw), error: '' };
    } catch (err) { if (err?.code !== 'ENOENT') return { release: null, error: String(err?.message || err).slice(0, 200) }; }
  }
  try {
    const resp = await fetch(apiUrl, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'antigravity-feishu-remote' }, signal: AbortSignal.timeout(timeoutMs) });
    if (resp.status === 404) return { release: null, error: '' };
    if (!resp.ok) return { release: null, error: `GitHub API HTTP ${resp.status}` };
    return { release: parseGithubReleasePayload(await resp.json()), error: '' };
  } catch (err) { return { release: null, error: String(err?.message || err).slice(0, 200) }; }
}

async function resolveUpstreamRef(pluginRoot, branch) {
  try { const t = await execGit(pluginRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']); if (t) return t; } catch {}
  for (const ref of [...(branch && branch !== 'HEAD' ? [`origin/${branch}`] : []), ...(branch !== 'main' ? ['origin/main'] : [])]) {
    try { await execGit(pluginRoot, ['rev-parse', '--verify', ref]); return ref; } catch {}
  }
  return '';
}

function hashDependencyManifests(pluginRoot) {
  const h = crypto.createHash('sha256');
  for (const f of ['package.json', 'package-lock.json']) {
    const abs = path.join(pluginRoot, f); h.update(f); h.update('\0');
    if (fs.existsSync(abs)) h.update(fs.readFileSync(abs));
    h.update('\0');
  }
  return h.digest('hex');
}

const resolveProxyFromConfig = (config) => {
  try { return String((config || loadConfig())?.agy?.proxy || '').trim(); } catch { return ''; }
};

const canonicalPath = (p) => {
  const rp = (fs.realpathSync.native || fs.realpathSync)(p);
  return process.platform === 'win32' ? rp.toLowerCase() : rp;
};

export async function checkPluginUpdateAsync({ pluginRoot = getPluginRoot(), config = null, fetchRelease = null, skipFetch = false } = {}) {
  const resolvedRoot = path.resolve(pluginRoot), meta = readLocalPluginMeta(resolvedRoot), proxy = resolveProxyFromConfig(config);
  const releaseP = (typeof fetchRelease === 'function' ? fetchRelease : fetchLatestGithubRelease)({ repoSlug: meta.repoSlug, proxy }).catch((e) => ({ release: null, error: String(e?.message || e).slice(0, 200) }));
  let installType = 'archive';
  try { const top = await execGit(resolvedRoot, ['rev-parse', '--show-toplevel']); if (top && canonicalPath(top) === canonicalPath(resolvedRoot)) installType = 'git'; } catch {}

  let branch = '', localCommit = '', remoteCommit = '', remoteVersion = '', upstreamRef = '', aheadCount = 0, behindCount = 0, isDirty = false, dirtyFiles = [], incomingCommits = [], gitFetchError = '';
  if (installType === 'git') {
    const [br, lc, statusOut] = await Promise.all([
      execGit(resolvedRoot, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ''),
      execGit(resolvedRoot, ['rev-parse', '--short', 'HEAD']).catch(() => ''),
      execFileAsync('git', ['status', '--porcelain'], { cwd: resolvedRoot, encoding: 'utf8', timeout: 15000, windowsHide: true, env: buildNetworkEnv(proxy) }).then((r) => r.stdout || '').catch(() => ''),
    ]);
    branch = br; localCommit = lc;
    if (statusOut.trim()) {
      const lines = statusOut.split(/\r?\n/).filter((l) => l.trim());
      isDirty = lines.length > 0; dirtyFiles = lines.slice(0, 8).map((l) => l.replace(/^[ MARCUD?!]{1,2}\s+/, '').trim()).filter(Boolean);
    }
    if (!skipFetch) { try { await execGit(resolvedRoot, ['fetch', '--tags', 'origin'], { timeoutMs: 15000, proxy }); } catch (e) { gitFetchError = String(e?.stderr || e?.message || e).trim().slice(0, 220); } }
    upstreamRef = await resolveUpstreamRef(resolvedRoot, branch);
    if (upstreamRef) {
      const [rc, counts, remotePluginRaw] = await Promise.all([
        execGit(resolvedRoot, ['rev-parse', '--short', upstreamRef]).catch(() => ''),
        execGit(resolvedRoot, ['rev-list', '--left-right', '--count', `HEAD...${upstreamRef}`]).catch(() => ''),
        execGit(resolvedRoot, ['show', `${upstreamRef}:plugin.json`]).catch(() => ''),
      ]);
      remoteCommit = rc;
      const [aRaw, bRaw] = counts.split(/\s+/);
      aheadCount = Math.max(0, Number.parseInt(aRaw || '0', 10) || 0); behindCount = Math.max(0, Number.parseInt(bRaw || '0', 10) || 0);
      try { const p = JSON.parse(remotePluginRaw); if (p?.version) remoteVersion = String(p.version).trim().replace(/^v/i, ''); } catch {}
      if (behindCount > 0) {
        try {
          incomingCommits = (await execGit(resolvedRoot, ['log', `HEAD..${upstreamRef}`, '--pretty=format:%h%x1f%s%x1f%cs', '-n', '8']))
            .split(/\r?\n/).filter(Boolean).map((l) => { const [h = '', s = '', d = ''] = l.split('\x1f'); return { hash: h.trim(), subject: s.trim(), date: d.trim() }; }).filter((i) => i.hash && i.subject);
        } catch {}
      }
    }
  }

  const releaseRes = await releaseP, latestRelease = releaseRes?.release || null, releaseError = String(releaseRes?.error || '').trim();
  const hasNewCommits = installType === 'git' && behindCount > 0, hasNewRelease = Boolean(latestRelease?.version && compareSemver(latestRelease.version, meta.version) > 0), hasUpdate = hasNewCommits || hasNewRelease;
  let canAutoUpdate = false, autoUpdateBlockedReason = '';
  if (hasUpdate) {
    if (installType !== 'git') autoUpdateBlockedReason = '当前不是 Git 克隆安装（可能是 zip 压缩包解压安装），请下载最新 Release 覆盖或改用 git clone。';
    else if (gitFetchError) autoUpdateBlockedReason = `拉取远端更新信息失败（${gitFetchError}），请检查网络或代理后重试。`;
    else if (!branch || branch === 'HEAD') autoUpdateBlockedReason = '当前处于游离 HEAD 状态，请先切回 main 分支后再升级。';
    else if (!upstreamRef) autoUpdateBlockedReason = '未找到远端跟踪分支（origin/main），请先检查 git remote 配置。';
    else if (isDirty) autoUpdateBlockedReason = `检测到未提交的本地改动（${dirtyFiles.slice(0, 3).join(', ') || 'working tree dirty'}），为避免覆盖改动已禁用一键升级。`;
    else if (aheadCount > 0) autoUpdateBlockedReason = `当前分支有 ${aheadCount} 个本地未推送提交，无法 fast-forward，请手动 merge/rebase。`;
    else if (!hasNewCommits && hasNewRelease) autoUpdateBlockedReason = `检测到新 Release ${latestRelease.tagName}，但当前分支 ${branch} 暂无可拉取的新提交。`;
    else if (hasNewCommits) canAutoUpdate = true;
  }
  return { checkedAt: Date.now(), installType, repoSlug: meta.repoSlug, repoUrl: meta.repoUrl, localVersion: meta.version, localCommit, remoteVersion, remoteCommit, branch, upstreamRef, aheadCount, behindCount, isDirty, dirtyFiles, incomingCommits, latestRelease, gitFetchError, releaseError, hasNewCommits, hasNewRelease, hasUpdate, canAutoUpdate, autoUpdateBlockedReason };
}

export async function performSafePluginUpdateAsync({ pluginRoot = getPluginRoot(), config = null, fetchRelease = null, skipFetch = false, skipNpmInstall = false } = {}) {
  const resolvedRoot = path.resolve(pluginRoot), proxy = resolveProxyFromConfig(config);
  const check = await checkPluginUpdateAsync({ pluginRoot: resolvedRoot, config, fetchRelease, skipFetch });
  if (!check.hasUpdate) return { ok: true, updated: false, alreadyUpToDate: true, previousVersion: check.localVersion, previousCommit: check.localCommit, newVersion: check.localVersion, newCommit: check.localCommit, check };
  if (!check.canAutoUpdate) return { ok: false, updated: false, alreadyUpToDate: false, error: check.autoUpdateBlockedReason || '当前环境不支持自动升级', check };

  const beforeFullCommit = await execGit(resolvedRoot, ['rev-parse', 'HEAD']), beforeCodeHash = computePluginCodeHash(resolvedRoot), depsHashBefore = hashDependencyManifests(resolvedRoot);
  const snapRes = createBackupSnapshot({ reason: 'pre-update', force: true, pluginRoot: resolvedRoot });
  const runNpmInstall = () => execFileAsync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: resolvedRoot, encoding: 'utf8', timeout: 120000, windowsHide: true, ...(process.platform === 'win32' ? { shell: true } : {}), env: buildNetworkEnv(proxy) });
  const rollbackToBefore = async (reinstallDeps = false) => {
    try { await execGit(resolvedRoot, ['reset', '--hard', beforeFullCommit]); } catch { await restoreBackupSnapshotAsync(snapRes.snapshot.id, resolvedRoot); }
    if (reinstallDeps && !skipNpmInstall) { try { await runNpmInstall(); } catch {} }
  };

  try { await execGit(resolvedRoot, ['merge', '--ff-only', check.upstreamRef], { timeoutMs: 15000, proxy }); }
  catch (err) { await rollbackToBefore(false); return { ok: false, updated: false, rolledBack: true, snapshot: snapRes.snapshot, error: `fast-forward 合并失败（已回滚）：${String(err?.stderr || err?.message || err).trim().slice(0, 220)}`, check }; }

  let depsInstalled = false;
  if (hashDependencyManifests(resolvedRoot) !== depsHashBefore && !skipNpmInstall) {
    try { await runNpmInstall(); depsInstalled = true; }
    catch (err) { await rollbackToBefore(false); return { ok: false, updated: false, rolledBack: true, snapshot: snapRes.snapshot, error: `依赖安装失败，已自动回滚到升级前版本：${String(err?.stderr || err?.message || err).trim().slice(0, 220)}`, check }; }
  }
  const preflight = await runPreflightCheckAsync(resolvedRoot);
  if (!preflight.ok) { await rollbackToBefore(depsInstalled); return { ok: false, updated: false, rolledBack: true, snapshot: snapRes.snapshot, preflight, error: '升级后预检未通过，已自动回滚到升级前版本', check }; }

  const afterMeta = readLocalPluginMeta(resolvedRoot), newCommit = await execGit(resolvedRoot, ['rev-parse', '--short', 'HEAD']).catch(() => check.remoteCommit);
  return { ok: true, updated: true, alreadyUpToDate: false, previousVersion: check.localVersion, previousCommit: check.localCommit, previousCodeHash: beforeCodeHash, newVersion: afterMeta.version, newCommit, newCodeHash: preflight.hash || computePluginCodeHash(resolvedRoot), depsInstalled, snapshot: snapRes.snapshot, preflight, check };
}
