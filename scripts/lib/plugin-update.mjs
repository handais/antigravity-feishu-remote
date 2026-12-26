import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { getPluginRoot, loadConfigReadonly } from './config.mjs';
import { fetchJsonWithOptionalProxy, readJsonSafe } from './io-utils.mjs';
import { computePluginCodeHash, createBackupSnapshot, invalidatePreflightCache, restoreBackupSnapshotAsync, runPreflightCheckAsync } from './self-ops.mjs';

const execFileAsync = promisify(execFile);
export const DEFAULT_REPO_SLUG = 'handais/antigravity-feishu-remote';

export function parseGithubRepoSlug(rawUrl) {
  const s = String(rawUrl || '').trim();
  return s.match(/^git@github\.com:([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i)?.[1] || s.match(/^https?:\/\/(?:[^@\s]+@)?github\.com\/([^/\s#?]+\/[^/\s#?]+?)(?:\.git)?(?:[/?#].*)?$/i)?.[1] || '';
}

/**
 * Formal precondition (F-CE18): Strict weak ordering (reflexive, antisymmetric, transitive)
 * holds over valid semver strings matching `/^\s*v?\d+(?:\.\d+)*(?:[+-].*)?\s*$/i` with
 * non-negative safe integers <= Number.MAX_SAFE_INTEGER. Mixed valid/invalid inputs return 0
 * as a fail-safe no-update fallback.
 */
export function compareSemver(a, b) {
  const parse = (raw) => { const c = String(raw || '').trim().replace(/^v/i, '').split(/[+-]/)[0]; if (!c || !/^\d+(?:\.\d+)*$/.test(c)) return null; const p = c.split('.').map((n) => Number.parseInt(n, 10) || 0); return [p[0] || 0, p[1] || 0, p[2] || 0]; };
  const pa = parse(a), pb = parse(b); if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  return 0;
}

export function readLocalPluginMeta(pluginRoot = getPluginRoot()) {
  const pj = readJsonSafe(path.join(pluginRoot, 'plugin.json')) || {}, pkg = readJsonSafe(path.join(pluginRoot, 'package.json')) || {};
  const version = String(pj.version || pkg.version || '0.0.0').trim().replace(/^v/i, '');
  const repoRaw = (typeof pj.repository === 'string' ? pj.repository : pj.repository?.url) || (typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url) || pj.homepage || pkg.homepage || '';
  const repoSlug = parseGithubRepoSlug(repoRaw) || DEFAULT_REPO_SLUG;
  return { version, repoSlug, repoUrl: `https://github.com/${repoSlug}` };
}

function readGitShortHeadFast(root) {
  try { const h = fs.readFileSync(path.join(root, '.git', 'HEAD'), 'utf8').trim(), sha = h.startsWith('ref: ') ? fs.readFileSync(path.join(root, '.git', ...h.slice(5).trim().split('/')), 'utf8').trim() : h; if (/^[0-9a-f]{7,40}$/i.test(sha)) return sha.slice(0, 7); } catch {}
  try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500, windowsHide: true }).trim(); } catch { return ''; }
}
export const getLocalPluginVersionLabel = (root = getPluginRoot()) => { const { version } = readLocalPluginMeta(root), s = readGitShortHeadFast(root); return s ? `v${version} (${s})` : `v${version}`; };
export const buildNetworkEnv = (proxy = '') => { const p = String(proxy || '').trim(), env = { ...process.env, GIT_TERMINAL_PROMPT: '0' }; if (p) Object.assign(env, { http_proxy: p, https_proxy: p, HTTP_PROXY: p, HTTPS_PROXY: p, all_proxy: p, ALL_PROXY: p }); return env; };
const execGit = async (cwd, args, { timeoutMs = 15000, proxy = '' } = {}) => String((await execFileAsync('git', args, { cwd, encoding: 'utf8', timeout: timeoutMs, windowsHide: true, env: buildNetworkEnv(proxy) }))?.stdout || '').trim();

export async function fetchLatestGithubRelease({ repoSlug = DEFAULT_REPO_SLUG, proxy = '', timeoutMs = 8000 } = {}) {
  try {
    const resp = await fetchJsonWithOptionalProxy(`https://api.github.com/repos/${String(repoSlug || DEFAULT_REPO_SLUG).trim()}/releases/latest`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'antigravity-feishu-remote' }, proxy, timeoutMs });
    if (resp.status === 404) return { release: null, error: '' };
    if (!resp.ok) return { release: null, error: `GitHub API HTTP ${resp.status || 'unknown'}` };
    const p = resp.data; if (!p?.tag_name) return { release: null, error: '' };
    const tagName = String(p.tag_name).trim(), body = String(p.body || '').replace(/\r\n/g, '\n').trim();
    return { release: { tagName, version: tagName.replace(/^v/i, ''), name: String(p.name || tagName).trim(), htmlUrl: String(p.html_url || '').trim(), publishedAt: String(p.published_at || '').trim(), bodySummary: body.length <= 400 ? body : `${body.slice(0, 399).trimEnd()}…` }, error: '' };
  } catch (err) { return { release: null, error: String(err?.message || err).slice(0, 200) }; }
}

async function resolveUpstreamRef(root, branch) {
  try { const t = await execGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']); if (t) return t; } catch {}
  for (const ref of [...(branch && branch !== 'HEAD' ? [`origin/${branch}`] : []), ...(branch !== 'main' ? ['origin/main'] : [])]) try { await execGit(root, ['rev-parse', '--verify', ref]); return ref; } catch {}
  return '';
}

const hashDependencyManifests = (root) => { const h = crypto.createHash('sha256'); for (const f of ['package.json', 'package-lock.json']) { const abs = path.join(root, f); h.update(`${f}\0`); if (fs.existsSync(abs)) h.update(fs.readFileSync(abs)); h.update('\0'); } return h.digest('hex'); };
const resolveProxyFromConfig = (config) => { try { return String((config || loadConfigReadonly())?.agy?.proxy || '').trim(); } catch { return ''; } };
const canonicalPath = (p) => { const rp = (fs.realpathSync.native || fs.realpathSync)(p); return process.platform === 'win32' ? rp.toLowerCase() : rp; };

export async function checkPluginUpdateAsync({ pluginRoot = getPluginRoot(), config = null, fetchRelease = null, skipFetch = false } = {}) {
  const root = path.resolve(pluginRoot), meta = readLocalPluginMeta(root), proxy = resolveProxyFromConfig(config);
  const releaseP = (typeof fetchRelease === 'function' ? fetchRelease : fetchLatestGithubRelease)({ repoSlug: meta.repoSlug, proxy }).catch((e) => ({ release: null, error: String(e?.message || e).slice(0, 200) }));
  let installType = 'archive'; try { const top = await execGit(root, ['rev-parse', '--show-toplevel']); if (top && canonicalPath(top) === canonicalPath(root)) installType = 'git'; } catch {}
  let branch = '', localCommit = '', remoteCommit = '', remoteVersion = '', upstreamRef = '', aheadCount = 0, behindCount = 0, isDirty = false, dirtyFiles = [], incomingCommits = [], gitFetchError = '';
  if (installType === 'git') {
    const [br, lc, stOut] = await Promise.all([execGit(root, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => ''), execGit(root, ['rev-parse', '--short', 'HEAD']).catch(() => ''), execFileAsync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8', timeout: 15000, windowsHide: true, env: buildNetworkEnv(proxy) }).then((r) => r.stdout || '').catch(() => '')]);
    branch = br; localCommit = lc;
    if (stOut.trim()) { const lines = stOut.split(/\r?\n/).filter((l) => l.trim()); isDirty = lines.length > 0; dirtyFiles = lines.slice(0, 8).map((l) => l.replace(/^[ MARCUD?!]{1,2}\s+/, '').trim()).filter(Boolean); }
    if (!skipFetch) try { await execGit(root, ['fetch', '--tags', 'origin'], { timeoutMs: 15000, proxy }); } catch (e) { gitFetchError = String(e?.stderr || e?.message || e).trim().slice(0, 220); }
    upstreamRef = await resolveUpstreamRef(root, branch);
    if (upstreamRef) {
      const [rc, counts, rpj] = await Promise.all([execGit(root, ['rev-parse', '--short', upstreamRef]).catch(() => ''), execGit(root, ['rev-list', '--left-right', '--count', `HEAD...${upstreamRef}`]).catch(() => ''), execGit(root, ['show', `${upstreamRef}:plugin.json`]).catch(() => '')]);
      remoteCommit = rc; const [aR, bR] = counts.split(/\s+/); aheadCount = Math.max(0, Number.parseInt(aR || '0', 10) || 0); behindCount = Math.max(0, Number.parseInt(bR || '0', 10) || 0);
      try { const p = JSON.parse(rpj); if (p?.version) remoteVersion = String(p.version).trim().replace(/^v/i, ''); } catch {}
      if (behindCount > 0) try { incomingCommits = (await execGit(root, ['log', `HEAD..${upstreamRef}`, '--pretty=format:%h%x1f%s%x1f%cs', '-n', '8'])).split(/\r?\n/).filter(Boolean).map((l) => { const [h = '', s = '', d = ''] = l.split('\x1f'); return { hash: h.trim(), subject: s.trim(), date: d.trim() }; }).filter((i) => i.hash && i.subject); } catch {}
    }
  }
  const relRes = await releaseP, latestRelease = relRes?.release || null, releaseError = String(relRes?.error || '').trim();
  const hasNewCommits = installType === 'git' && behindCount > 0, hasNewRelease = Boolean(latestRelease?.version && compareSemver(latestRelease.version, meta.version) > 0), hasUpdate = hasNewCommits || hasNewRelease;
  const blocked = !hasUpdate ? '' : installType !== 'git' ? '当前不是 Git 克隆安装（可能是 zip 压缩包解压安装），请下载最新 Release 覆盖或改用 git clone。' : gitFetchError ? `拉取远端更新信息失败（${gitFetchError}），请检查网络或代理后重试。` : !branch || branch === 'HEAD' ? '当前处于游离 HEAD 状态，请先切回 main 分支后再升级。' : !upstreamRef ? '未找到远端跟踪分支（origin/main），请先检查 git remote 配置。' : isDirty ? `检测到未提交的本地改动（${dirtyFiles.slice(0, 3).join(', ') || 'working tree dirty'}），为避免覆盖改动已禁用一键升级。` : aheadCount > 0 ? `当前分支有 ${aheadCount} 个本地未推送提交，无法 fast-forward，请手动 merge/rebase。` : !hasNewCommits && hasNewRelease ? `检测到新 Release ${latestRelease.tagName}，但当前分支 ${branch} 暂无可拉取的新提交。` : '';
  return { checkedAt: Date.now(), installType, repoSlug: meta.repoSlug, repoUrl: meta.repoUrl, localVersion: meta.version, localCommit, remoteVersion, remoteCommit, branch, upstreamRef, aheadCount, behindCount, isDirty, dirtyFiles, incomingCommits, latestRelease, gitFetchError, releaseError, hasNewCommits, hasNewRelease, hasUpdate, canAutoUpdate: Boolean(hasUpdate && !blocked && hasNewCommits), autoUpdateBlockedReason: blocked };
}

export async function performSafePluginUpdateAsync({ pluginRoot = getPluginRoot(), config = null, fetchRelease = null, skipFetch = false, skipNpmInstall = false } = {}) {
  const root = path.resolve(pluginRoot), proxy = resolveProxyFromConfig(config), check = await checkPluginUpdateAsync({ pluginRoot: root, config, fetchRelease, skipFetch });
  if (!check.hasUpdate) return { ok: true, updated: false, alreadyUpToDate: true, previousVersion: check.localVersion, previousCommit: check.localCommit, newVersion: check.localVersion, newCommit: check.localCommit, check };
  if (!check.canAutoUpdate) return { ok: false, updated: false, alreadyUpToDate: false, error: check.autoUpdateBlockedReason || '当前环境不支持自动升级', check };
  const beforeCommit = await execGit(root, ['rev-parse', 'HEAD']), beforeHash = computePluginCodeHash(root), depsHashBefore = hashDependencyManifests(root), snapRes = createBackupSnapshot({ reason: 'pre-update', force: true, pluginRoot: root });
  const runNpm = () => execFileAsync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: root, encoding: 'utf8', timeout: 120000, windowsHide: true, ...(process.platform === 'win32' ? { shell: true } : {}), env: buildNetworkEnv(proxy) });
  const rollback = async (reinstall = false) => { try { await execGit(root, ['reset', '--hard', beforeCommit]); } catch { await restoreBackupSnapshotAsync(snapRes.snapshot.id, root); } if (reinstall && !skipNpmInstall) try { await runNpm(); } catch {} };
  try { await execGit(root, ['merge', '--ff-only', check.upstreamRef], { timeoutMs: 15000, proxy }); } catch (e) { await rollback(false); return { ok: false, updated: false, rolledBack: true, snapshot: snapRes.snapshot, error: `fast-forward 合并失败（已回滚）：${String(e?.stderr || e?.message || e).trim().slice(0, 220)}`, check }; }
  let depsInstalled = false;
  if (hashDependencyManifests(root) !== depsHashBefore && !skipNpmInstall) { try { await runNpm(); depsInstalled = true; } catch (e) { await rollback(false); return { ok: false, updated: false, rolledBack: true, snapshot: snapRes.snapshot, error: `依赖安装失败，已自动回滚到升级前版本：${String(e?.stderr || e?.message || e).trim().slice(0, 220)}`, check }; } }
  invalidatePreflightCache(root);
  const preflight = await runPreflightCheckAsync(root);
  if (!preflight.ok) { await rollback(depsInstalled); return { ok: false, updated: false, rolledBack: true, snapshot: snapRes.snapshot, preflight, error: '升级后预检未通过，已自动回滚到升级前版本', check }; }
  const afterMeta = readLocalPluginMeta(root), newCommit = await execGit(root, ['rev-parse', '--short', 'HEAD']).catch(() => check.remoteCommit);
  return { ok: true, updated: true, alreadyUpToDate: false, previousVersion: check.localVersion, previousCommit: check.localCommit, previousCodeHash: beforeHash, newVersion: afterMeta.version, newCommit, newCodeHash: preflight.hash || computePluginCodeHash(root), depsInstalled, snapshot: snapRes.snapshot, preflight, check };
}
