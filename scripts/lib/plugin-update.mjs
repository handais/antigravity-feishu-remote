import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { getPluginRoot, loadConfig } from './config.mjs';
import {
  computePluginCodeHash,
  createBackupSnapshot,
  restoreBackupSnapshotAsync,
  runPreflightCheckAsync,
} from './self-ops.mjs';

const execFileAsync = promisify(execFile);

export const DEFAULT_REPO_SLUG = 'handais/antigravity-feishu-remote';

/**
 * Extract `owner/repo` from a GitHub HTTPS or SSH URL.
 */
export function parseGithubRepoSlug(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  const sshMatch = s.match(/^git@github\.com:([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i);
  if (sshMatch) return sshMatch[1];
  const httpsMatch = s.match(/^https?:\/\/(?:[^@\s]+@)?github\.com\/([^/\s#?]+\/[^/\s#?]+?)(?:\.git)?(?:[/?#].*)?$/i);
  if (httpsMatch) return httpsMatch[1];
  return '';
}

/**
 * Compare two semver-like strings (`v1.2.3` vs `1.2.4`). Returns -1, 0, or 1.
 */
export function compareSemver(a, b) {
  const parse = (raw) => {
    const cleaned = String(raw || '').trim().replace(/^v/i, '').split(/[+-]/)[0];
    if (!cleaned || !/^\d+(?:\.\d+)*$/.test(cleaned)) return null;
    const parts = cleaned.split('.').map((n) => Number.parseInt(n, 10) || 0);
    return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Read local plugin metadata from plugin.json and package.json.
 */
export function readLocalPluginMeta(pluginRoot = getPluginRoot()) {
  const pluginJson = readJsonSafe(path.join(pluginRoot, 'plugin.json')) || {};
  const pkgJson = readJsonSafe(path.join(pluginRoot, 'package.json')) || {};
  const version = String(pluginJson.version || pkgJson.version || '0.0.0').trim().replace(/^v/i, '');
  const repoRaw =
    (typeof pluginJson.repository === 'string' ? pluginJson.repository : pluginJson.repository?.url) ||
    (typeof pkgJson.repository === 'string' ? pkgJson.repository : pkgJson.repository?.url) ||
    pluginJson.homepage ||
    pkgJson.homepage ||
    '';
  const repoSlug = parseGithubRepoSlug(repoRaw) || DEFAULT_REPO_SLUG;
  return {
    version,
    repoSlug,
    repoUrl: `https://github.com/${repoSlug}`,
  };
}

function readGitShortHeadFast(pluginRoot) {
  try {
    const headPath = path.join(pluginRoot, '.git', 'HEAD');
    if (fs.existsSync(headPath)) {
      const head = fs.readFileSync(headPath, 'utf8').trim();
      if (head.startsWith('ref: ')) {
        const refRel = head.slice(5).trim();
        const refPath = path.join(pluginRoot, '.git', ...refRel.split('/'));
        if (fs.existsSync(refPath)) {
          const sha = fs.readFileSync(refPath, 'utf8').trim();
          if (/^[0-9a-f]{7,40}$/i.test(sha)) return sha.slice(0, 7);
        }
      } else if (/^[0-9a-f]{7,40}$/i.test(head)) {
        return head.slice(0, 7);
      }
    }
  } catch {
    // Fallback to git command below
  }
  try {
    const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: pluginRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 1500,
      windowsHide: true,
    }).trim();
    return out || '';
  } catch {
    return '';
  }
}

/**
 * Return formatted local plugin version label such as `v1.1.0 (926cd10)`.
 */
export function getLocalPluginVersionLabel(pluginRoot = getPluginRoot()) {
  const { version } = readLocalPluginMeta(pluginRoot);
  const shortCommit = readGitShortHeadFast(pluginRoot);
  return shortCommit ? `v${version} (${shortCommit})` : `v${version}`;
}

/**
 * Build child-process environment with non-interactive Git and optional proxy vars.
 */
export function buildNetworkEnv(proxy = '') {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
  };
  const p = String(proxy || '').trim();
  if (p) {
    env.http_proxy = p;
    env.https_proxy = p;
    env.HTTP_PROXY = p;
    env.HTTPS_PROXY = p;
    env.all_proxy = p;
    env.ALL_PROXY = p;
  }
  return env;
}

async function execGit(pluginRoot, args, { timeoutMs = 15000, proxy = '' } = {}) {
  const { stdout } = await execFileAsync('git', args, {
    cwd: pluginRoot,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    env: buildNetworkEnv(proxy),
  });
  return String(stdout || '').trim();
}

function summarizeReleaseBody(rawBody, maxChars = 400) {
  const text = String(rawBody || '').replace(/\r\n/g, '\n').trim();
  if (!text) return '';
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 1).trimEnd()}…`;
}

function parseGithubReleasePayload(rawJson) {
  const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
  if (!parsed || typeof parsed !== 'object' || !parsed.tag_name) return null;
  const tagName = String(parsed.tag_name).trim();
  return {
    tagName,
    version: tagName.replace(/^v/i, ''),
    name: String(parsed.name || tagName).trim(),
    htmlUrl: String(parsed.html_url || '').trim(),
    publishedAt: String(parsed.published_at || '').trim(),
    bodySummary: summarizeReleaseBody(parsed.body || ''),
  };
}

/**
 * Fetch the latest published GitHub Release metadata for the repository.
 */
export async function fetchLatestGithubRelease({
  repoSlug = DEFAULT_REPO_SLUG,
  proxy = '',
  timeoutMs = 8000,
} = {}) {
  const slug = String(repoSlug || DEFAULT_REPO_SLUG).trim();
  const apiUrl = `https://api.github.com/repos/${slug}/releases/latest`;
  const cleanProxy = String(proxy || '').trim();

  if (cleanProxy) {
    try {
      const maxSec = Math.max(2, Math.ceil(timeoutMs / 1000));
      const { stdout } = await execFileAsync(
        'curl',
        [
          '-sS',
          '-L',
          '--max-time',
          String(maxSec),
          '-w',
          '\n%{http_code}',
          '-H',
          'Accept: application/vnd.github+json',
          '-H',
          'User-Agent: antigravity-feishu-remote',
          apiUrl,
        ],
        {
          encoding: 'utf8',
          timeout: timeoutMs + 2000,
          windowsHide: true,
          env: buildNetworkEnv(cleanProxy),
        },
      );
      const raw = String(stdout || '');
      const lastNewline = raw.lastIndexOf('\n');
      const statusCode = lastNewline >= 0 ? Number(raw.slice(lastNewline + 1).trim()) : 0;
      const body = lastNewline >= 0 ? raw.slice(0, lastNewline) : raw;
      if (statusCode === 404) {
        return { release: null, error: '' };
      }
      if (statusCode < 200 || statusCode >= 300) {
        return { release: null, error: `GitHub API HTTP ${statusCode || 'unknown'}` };
      }
      return { release: parseGithubReleasePayload(body), error: '' };
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        return { release: null, error: String(err?.message || err).slice(0, 200) };
      }
      // Fall through to fetch if curl binary is absent
    }
  }

  try {
    const resp = await fetch(apiUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'antigravity-feishu-remote',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (resp.status === 404) {
      return { release: null, error: '' };
    }
    if (!resp.ok) {
      return { release: null, error: `GitHub API HTTP ${resp.status}` };
    }
    const payload = await resp.json();
    return { release: parseGithubReleasePayload(payload), error: '' };
  } catch (err) {
    return { release: null, error: String(err?.message || err).slice(0, 200) };
  }
}

async function resolveUpstreamRef(pluginRoot, branch) {
  try {
    const tracking = await execGit(pluginRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    if (tracking) return tracking;
  } catch {
    // Fallback to origin/<branch> or origin/main
  }
  const candidates = [];
  if (branch && branch !== 'HEAD') {
    candidates.push(`origin/${branch}`);
  }
  if (!candidates.includes('origin/main')) {
    candidates.push('origin/main');
  }
  for (const ref of candidates) {
    try {
      await execGit(pluginRoot, ['rev-parse', '--verify', ref]);
      return ref;
    } catch {
      // Try next candidate
    }
  }
  return '';
}

function hashDependencyManifests(pluginRoot) {
  const hash = crypto.createHash('sha256');
  for (const file of ['package.json', 'package-lock.json']) {
    const abs = path.join(pluginRoot, file);
    hash.update(file);
    hash.update('\0');
    if (fs.existsSync(abs)) {
      hash.update(fs.readFileSync(abs));
    }
    hash.update('\0');
  }
  return hash.digest('hex');
}

function resolveProxyFromConfig(config) {
  const resolvedConfig = config || (() => {
    try {
      return loadConfig();
    } catch {
      return null;
    }
  })();
  return String(resolvedConfig?.agy?.proxy || '').trim();
}

/**
 * Inspect local git/version state, fetch `origin`, and check GitHub Release for plugin updates.
 */
export async function checkPluginUpdateAsync({
  pluginRoot = getPluginRoot(),
  config = null,
  fetchRelease = null,
  skipFetch = false,
} = {}) {
  const resolvedRoot = path.resolve(pluginRoot);
  const meta = readLocalPluginMeta(resolvedRoot);
  const proxy = resolveProxyFromConfig(config);

  let installType = 'archive';
  try {
    const top = await execGit(resolvedRoot, ['rev-parse', '--show-toplevel']);
    if (top && fs.realpathSync(top) === fs.realpathSync(resolvedRoot)) {
      installType = 'git';
    }
  } catch {
    installType = 'archive';
  }

  let branch = '';
  let localCommit = '';
  let remoteCommit = '';
  let remoteVersion = '';
  let upstreamRef = '';
  let aheadCount = 0;
  let behindCount = 0;
  let isDirty = false;
  let dirtyFiles = [];
  let incomingCommits = [];
  let gitFetchError = '';

  if (installType === 'git') {
    try {
      branch = await execGit(resolvedRoot, ['rev-parse', '--abbrev-ref', 'HEAD']);
    } catch {
      branch = '';
    }
    try {
      localCommit = await execGit(resolvedRoot, ['rev-parse', '--short', 'HEAD']);
    } catch {
      localCommit = '';
    }
    try {
      const { stdout: rawStatusOut } = await execFileAsync('git', ['status', '--porcelain'], {
        cwd: resolvedRoot,
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
        env: buildNetworkEnv(proxy),
      });
      if (rawStatusOut && rawStatusOut.trim()) {
        const lines = rawStatusOut.split(/\r?\n/).filter((line) => line.trim().length > 0);
        isDirty = lines.length > 0;
        dirtyFiles = lines
          .slice(0, 8)
          .map((line) => line.replace(/^[ MARCUD?!]{1,2}\s+/, '').trim())
          .filter(Boolean);
      }
    } catch {
      // Ignore git status failures
    }

    if (!skipFetch) {
      try {
        await execGit(resolvedRoot, ['fetch', '--tags', 'origin'], { timeoutMs: 15000, proxy });
      } catch (err) {
        gitFetchError = String(err?.stderr || err?.message || err).trim().slice(0, 220);
      }
    }

    upstreamRef = await resolveUpstreamRef(resolvedRoot, branch);
    if (upstreamRef) {
      try {
        remoteCommit = await execGit(resolvedRoot, ['rev-parse', '--short', upstreamRef]);
      } catch {
        remoteCommit = '';
      }
      try {
        const counts = await execGit(resolvedRoot, ['rev-list', '--left-right', '--count', `HEAD...${upstreamRef}`]);
        const [aheadRaw, behindRaw] = counts.split(/\s+/);
        aheadCount = Math.max(0, Number.parseInt(aheadRaw || '0', 10) || 0);
        behindCount = Math.max(0, Number.parseInt(behindRaw || '0', 10) || 0);
      } catch {
        aheadCount = 0;
        behindCount = 0;
      }
      try {
        const remotePluginRaw = await execGit(resolvedRoot, ['show', `${upstreamRef}:plugin.json`]);
        const remotePlugin = JSON.parse(remotePluginRaw);
        if (remotePlugin?.version) {
          remoteVersion = String(remotePlugin.version).trim().replace(/^v/i, '');
        }
      } catch {
        remoteVersion = '';
      }
      if (behindCount > 0) {
        try {
          const logOut = await execGit(resolvedRoot, [
            'log',
            `HEAD..${upstreamRef}`,
            '--pretty=format:%h%x1f%s%x1f%cs',
            '-n',
            '8',
          ]);
          incomingCommits = logOut
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => {
              const [hash = '', subject = '', date = ''] = line.split('\x1f');
              return { hash: hash.trim(), subject: subject.trim(), date: date.trim() };
            })
            .filter((item) => item.hash && item.subject);
        } catch {
          incomingCommits = [];
        }
      }
    }
  }

  const releaseFn = typeof fetchRelease === 'function' ? fetchRelease : fetchLatestGithubRelease;
  let latestRelease = null;
  let releaseError = '';
  try {
    const releaseRes = await releaseFn({ repoSlug: meta.repoSlug, proxy });
    latestRelease = releaseRes?.release || null;
    releaseError = String(releaseRes?.error || '').trim();
  } catch (err) {
    releaseError = String(err?.message || err).slice(0, 200);
  }

  const hasNewCommits = installType === 'git' && behindCount > 0;
  const hasNewRelease = Boolean(latestRelease?.version && compareSemver(latestRelease.version, meta.version) > 0);
  const hasUpdate = hasNewCommits || hasNewRelease;

  let canAutoUpdate = false;
  let autoUpdateBlockedReason = '';

  if (hasUpdate) {
    if (installType !== 'git') {
      autoUpdateBlockedReason = '当前不是 Git 克隆安装（可能是 zip 压缩包解压安装），请下载最新 Release 覆盖或改用 git clone。';
    } else if (gitFetchError) {
      autoUpdateBlockedReason = `拉取远端更新信息失败（${gitFetchError}），请检查网络或代理后重试。`;
    } else if (branch === 'HEAD' || !branch) {
      autoUpdateBlockedReason = '当前处于游离 HEAD 状态，请先切回 main 分支后再升级。';
    } else if (!upstreamRef) {
      autoUpdateBlockedReason = '未找到远端跟踪分支（origin/main），请先检查 git remote 配置。';
    } else if (isDirty) {
      const sample = dirtyFiles.slice(0, 3).join(', ');
      autoUpdateBlockedReason = `检测到未提交的本地改动（${sample || 'working tree dirty'}），为避免覆盖改动已禁用一键升级。`;
    } else if (aheadCount > 0) {
      autoUpdateBlockedReason = `当前分支有 ${aheadCount} 个本地未推送提交，无法 fast-forward，请手动 merge/rebase。`;
    } else if (!hasNewCommits && hasNewRelease) {
      autoUpdateBlockedReason = `检测到新 Release ${latestRelease.tagName}，但当前分支 ${branch} 暂无可拉取的新提交。`;
    } else if (hasNewCommits) {
      canAutoUpdate = true;
    }
  }

  return {
    checkedAt: Date.now(),
    installType,
    repoSlug: meta.repoSlug,
    repoUrl: meta.repoUrl,
    localVersion: meta.version,
    localCommit,
    remoteVersion,
    remoteCommit,
    branch,
    upstreamRef,
    aheadCount,
    behindCount,
    isDirty,
    dirtyFiles,
    incomingCommits,
    latestRelease,
    gitFetchError,
    releaseError,
    hasNewCommits,
    hasNewRelease,
    hasUpdate,
    canAutoUpdate,
    autoUpdateBlockedReason,
  };
}

/**
 * Safely fast-forward upgrade the plugin repository after snapshotting and preflight validation.
 * Automatically rolls back on npm install failure or preflight error.
 */
export async function performSafePluginUpdateAsync({
  pluginRoot = getPluginRoot(),
  config = null,
  fetchRelease = null,
  skipFetch = false,
  skipNpmInstall = false,
} = {}) {
  const resolvedRoot = path.resolve(pluginRoot);
  const proxy = resolveProxyFromConfig(config);
  const check = await checkPluginUpdateAsync({
    pluginRoot: resolvedRoot,
    config,
    fetchRelease,
    skipFetch,
  });

  if (!check.hasUpdate) {
    return {
      ok: true,
      updated: false,
      alreadyUpToDate: true,
      previousVersion: check.localVersion,
      previousCommit: check.localCommit,
      newVersion: check.localVersion,
      newCommit: check.localCommit,
      check,
    };
  }

  if (!check.canAutoUpdate) {
    return {
      ok: false,
      updated: false,
      alreadyUpToDate: false,
      error: check.autoUpdateBlockedReason || '当前环境不支持自动升级',
      check,
    };
  }

  const beforeFullCommit = await execGit(resolvedRoot, ['rev-parse', 'HEAD']);
  const beforeCodeHash = computePluginCodeHash(resolvedRoot);
  const depsHashBefore = hashDependencyManifests(resolvedRoot);
  const snapRes = createBackupSnapshot({ reason: 'pre-update', force: true, pluginRoot: resolvedRoot });

  const rollbackToBefore = async () => {
    try {
      await execGit(resolvedRoot, ['reset', '--hard', beforeFullCommit]);
    } catch {
      await restoreBackupSnapshotAsync(snapRes.snapshot.id, resolvedRoot);
    }
  };

  try {
    await execGit(resolvedRoot, ['merge', '--ff-only', check.upstreamRef], { timeoutMs: 15000, proxy });
  } catch (err) {
    await rollbackToBefore();
    return {
      ok: false,
      updated: false,
      rolledBack: true,
      snapshot: snapRes.snapshot,
      error: `fast-forward 合并失败（已回滚）：${String(err?.stderr || err?.message || err).trim().slice(0, 220)}`,
      check,
    };
  }

  let depsInstalled = false;
  const depsHashAfter = hashDependencyManifests(resolvedRoot);
  if (depsHashAfter !== depsHashBefore && !skipNpmInstall) {
    const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    try {
      await execFileAsync(npmBin, ['install', '--omit=dev', '--no-audit', '--no-fund'], {
        cwd: resolvedRoot,
        encoding: 'utf8',
        timeout: 120000,
        windowsHide: true,
        env: buildNetworkEnv(proxy),
      });
      depsInstalled = true;
    } catch (err) {
      await rollbackToBefore();
      return {
        ok: false,
        updated: false,
        rolledBack: true,
        snapshot: snapRes.snapshot,
        error: `依赖安装失败，已自动回滚到升级前版本：${String(err?.stderr || err?.message || err).trim().slice(0, 220)}`,
        check,
      };
    }
  }

  const preflight = await runPreflightCheckAsync(resolvedRoot);
  if (!preflight.ok) {
    await rollbackToBefore();
    return {
      ok: false,
      updated: false,
      rolledBack: true,
      snapshot: snapRes.snapshot,
      preflight,
      error: '升级后预检未通过，已自动回滚到升级前版本',
      check,
    };
  }

  const afterMeta = readLocalPluginMeta(resolvedRoot);
  const newCommit = await execGit(resolvedRoot, ['rev-parse', '--short', 'HEAD']).catch(() => check.remoteCommit);
  const newCodeHash = preflight.hash || computePluginCodeHash(resolvedRoot);

  return {
    ok: true,
    updated: true,
    alreadyUpToDate: false,
    previousVersion: check.localVersion,
    previousCommit: check.localCommit,
    previousCodeHash: beforeCodeHash,
    newVersion: afterMeta.version,
    newCommit,
    newCodeHash,
    depsInstalled,
    snapshot: snapRes.snapshot,
    preflight,
    check,
  };
}
