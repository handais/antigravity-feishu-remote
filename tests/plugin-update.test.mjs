import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createTestEnv, seedDefaultTestConfig } from './helpers.mjs';
import { buildPluginUpdateCard } from '../scripts/lib/feishu-api.mjs';
import { listBackupSnapshots } from '../scripts/lib/self-ops.mjs';
import {
  checkPluginUpdateAsync,
  compareSemver,
  getLocalPluginVersionLabel,
  parseGithubRepoSlug,
  performSafePluginUpdateAsync,
} from '../scripts/lib/plugin-update.mjs';

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeMinimalPluginFiles(dir, { version = '1.1.0', daemonJs = 'export const ok = true;\n' } = {}) {
  fs.mkdirSync(path.join(dir, 'scripts', 'lib'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify({
      name: 'feishu-remote',
      version,
      repository: 'https://github.com/handais/antigravity-feishu-remote',
    }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({
      name: 'antigravity-feishu-remote',
      version,
      type: 'module',
    }, null, 2),
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'scripts', 'bridge-daemon.mjs'), daemonJs, 'utf8');
}

function setupTempGitPlugin(workDir) {
  const bareDir = path.join(workDir, 'origin.git');
  const seedDir = path.join(workDir, 'seed');
  const cloneDir = path.join(workDir, 'plugin-clone');

  fs.mkdirSync(bareDir, { recursive: true });
  runGit(bareDir, ['init', '--bare']);

  fs.mkdirSync(seedDir, { recursive: true });
  runGit(seedDir, ['init', '-b', 'main']);
  writeMinimalPluginFiles(seedDir, { version: '1.1.0' });
  runGit(seedDir, ['add', '.']);
  runGit(seedDir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'chore: initial plugin']);
  runGit(seedDir, ['remote', 'add', 'origin', bareDir]);
  runGit(seedDir, ['push', '-u', 'origin', 'main']);
  try {
    runGit(bareDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  } catch {
    // Ignore if already pointing to main
  }

  runGit(workDir, ['clone', bareDir, cloneDir]);
  return { bareDir, seedDir, cloneDir };
}

function pushUpstreamCommit(seedDir, { version = '1.1.0', daemonJs = null, message = 'fix: upstream fix' } = {}) {
  writeMinimalPluginFiles(seedDir, {
    version,
    daemonJs: daemonJs ?? `export const ok = true;\nexport const rev = ${JSON.stringify(message)};\n`,
  });
  runGit(seedDir, ['add', '.']);
  runGit(seedDir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', message]);
  runGit(seedDir, ['push', 'origin', 'main']);
  return runGit(seedDir, ['rev-parse', '--short', 'HEAD']);
}

describe('plugin-update module', () => {
  let env;
  let config;

  beforeEach(() => {
    env = createTestEnv('feishu-remote-update-');
    config = seedDefaultTestConfig(env.workDir);
  });

  afterEach(() => {
    env.cleanup();
  });

  it('compares semver strings and parses GitHub repository slugs', () => {
    assert.equal(compareSemver('1.1.0', 'v1.1.0'), 0);
    assert.equal(compareSemver('v1.2.0', '1.1.9'), 1);
    assert.equal(compareSemver('1.1.0', '1.10.0'), -1);
    assert.equal(parseGithubRepoSlug('https://github.com/handais/antigravity-feishu-remote.git'), 'handais/antigravity-feishu-remote');
    assert.equal(parseGithubRepoSlug('https://github.com/handais/antigravity-feishu-remote#readme'), 'handais/antigravity-feishu-remote');
    assert.equal(parseGithubRepoSlug('git@github.com:handais/antigravity-feishu-remote.git'), 'handais/antigravity-feishu-remote');
    assert.equal(parseGithubRepoSlug('https://example.com/other/repo'), '');
  });

  it('detects up-to-date git install, remote ahead commits, release updates, dirty tree, and archive installs', async () => {
    const { seedDir, cloneDir } = setupTempGitPlugin(env.workDir);
    const noRelease = async () => ({ release: null, error: '' });

    // 1. Up-to-date
    const label = getLocalPluginVersionLabel(cloneDir);
    assert.match(label, /^v1\.1\.0 \([0-9a-f]+\)$/);
    const cleanCheck = await checkPluginUpdateAsync({ pluginRoot: cloneDir, config, fetchRelease: noRelease });
    assert.equal(cleanCheck.installType, 'git');
    assert.equal(cleanCheck.hasUpdate, false);
    assert.equal(cleanCheck.behindCount, 0);
    assert.equal(cleanCheck.canAutoUpdate, false);

    // 2. Upstream pushes a new commit + mocked newer GitHub release
    const remoteCommit = pushUpstreamCommit(seedDir, { version: '1.2.0', message: 'feat: add remote feature' });
    const newerRelease = async () => ({
      release: {
        tagName: 'v1.2.0',
        version: '1.2.0',
        name: 'Release v1.2.0',
        htmlUrl: 'https://github.com/handais/antigravity-feishu-remote/releases/tag/v1.2.0',
        publishedAt: '2026-12-02T00:00:00Z',
        bodySummary: '- Added safe auto-update flow',
      },
      error: '',
    });
    const aheadCheck = await checkPluginUpdateAsync({ pluginRoot: cloneDir, config, fetchRelease: newerRelease });
    assert.equal(aheadCheck.hasUpdate, true);
    assert.equal(aheadCheck.hasNewCommits, true);
    assert.equal(aheadCheck.hasNewRelease, true);
    assert.equal(aheadCheck.behindCount, 1);
    assert.equal(aheadCheck.remoteCommit, remoteCommit);
    assert.equal(aheadCheck.remoteVersion, '1.2.0');
    assert.equal(aheadCheck.canAutoUpdate, true);
    assert.equal(aheadCheck.incomingCommits.length, 1);
    assert.equal(aheadCheck.incomingCommits[0].subject, 'feat: add remote feature');

    // 3. Dirty local file blocks auto-update safely
    fs.writeFileSync(path.join(cloneDir, 'local-note.txt'), 'uncommitted\n', 'utf8');
    const dirtyCheck = await checkPluginUpdateAsync({ pluginRoot: cloneDir, config, fetchRelease: newerRelease });
    assert.equal(dirtyCheck.hasUpdate, true);
    assert.equal(dirtyCheck.isDirty, true);
    assert.equal(dirtyCheck.canAutoUpdate, false);
    assert.ok(dirtyCheck.dirtyFiles.includes('local-note.txt'));
    assert.match(dirtyCheck.autoUpdateBlockedReason, /未提交/);

    // 4. Non-git archive installation detects version & blocks auto-update gracefully
    const archiveDir = path.join(env.workDir, 'archive-plugin');
    fs.mkdirSync(archiveDir, { recursive: true });
    writeMinimalPluginFiles(archiveDir, { version: '1.1.0' });
    const archiveCheck = await checkPluginUpdateAsync({ pluginRoot: archiveDir, config, fetchRelease: newerRelease });
    assert.equal(archiveCheck.installType, 'archive');
    assert.equal(archiveCheck.hasUpdate, true);
    assert.equal(archiveCheck.hasNewRelease, true);
    assert.equal(archiveCheck.canAutoUpdate, false);
    assert.match(archiveCheck.autoUpdateBlockedReason, /非|不是 Git/);
  });

  it('performs safe fast-forward upgrade with backup snapshot and rolls back broken remote syntax commits', async () => {
    const { seedDir, cloneDir } = setupTempGitPlugin(env.workDir);
    const noRelease = async () => ({ release: null, error: '' });

    // 1. Clean fast-forward upgrade
    const beforeHead = runGit(cloneDir, ['rev-parse', '--short', 'HEAD']);
    const expectedNewHead = pushUpstreamCommit(seedDir, { version: '1.1.1', message: 'fix: clean update' });

    const okRes = await performSafePluginUpdateAsync({
      pluginRoot: cloneDir,
      config,
      fetchRelease: noRelease,
      skipNpmInstall: true,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.updated, true);
    assert.equal(okRes.previousVersion, '1.1.0');
    assert.equal(okRes.previousCommit, beforeHead);
    assert.equal(okRes.newVersion, '1.1.1');
    assert.equal(okRes.newCommit, expectedNewHead);
    assert.ok(okRes.snapshot?.id, 'Expected backup snapshot before update');
    assert.equal(listBackupSnapshots().some((s) => s.id === okRes.snapshot.id), true);

    // 2. Broken remote commit fails preflight and automatically rolls back git HEAD
    const brokenAfterHead = runGit(cloneDir, ['rev-parse', 'HEAD']);
    pushUpstreamCommit(seedDir, {
      version: '1.1.2',
      daemonJs: 'export const broken = (((;\n',
      message: 'chore: broken syntax commit',
    });

    const failRes = await performSafePluginUpdateAsync({
      pluginRoot: cloneDir,
      config,
      fetchRelease: noRelease,
      skipNpmInstall: true,
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.updated, false);
    assert.equal(failRes.rolledBack, true);
    assert.match(failRes.error, /预检未通过/);
    assert.equal(runGit(cloneDir, ['rev-parse', 'HEAD']), brokenAfterHead);
  });

  it('renders buildPluginUpdateCard with <= 5 columns across up-to-date, updatable, and blocked states', () => {
    const assertMaxColumns = (card) => {
      for (const el of card?.body?.elements || []) {
        if (el.tag === 'column_set') {
          assert.ok(el.columns.length <= 5, `column_set exceeded 5 columns: ${el.columns.length}`);
        }
      }
    };

    const upToDateCard = buildPluginUpdateCard({
      updateInfo: {
        installType: 'git',
        branch: 'main',
        upstreamRef: 'origin/main',
        localVersion: '1.1.0',
        localCommit: '926cd10',
        aheadCount: 0,
        behindCount: 0,
        hasUpdate: false,
        canAutoUpdate: false,
        incomingCommits: [],
      },
    });
    assertMaxColumns(upToDateCard);
    assert.equal(upToDateCard.header.title.content, '✅ 插件已是最新版本');
    assert.equal(JSON.stringify(upToDateCard).includes('"cmd":"update_exec"'), false);

    const updatableCard = buildPluginUpdateCard({
      updateInfo: {
        installType: 'git',
        branch: 'main',
        upstreamRef: 'origin/main',
        localVersion: '1.1.0',
        localCommit: '926cd10',
        remoteVersion: '1.2.0',
        remoteCommit: 'abc1234',
        aheadCount: 0,
        behindCount: 2,
        hasUpdate: true,
        hasNewCommits: true,
        hasNewRelease: true,
        canAutoUpdate: true,
        incomingCommits: [{ hash: 'abc1234', subject: 'feat: self update', date: '2026-12-02' }],
        latestRelease: { tagName: 'v1.2.0', publishedAt: '2026-12-02T00:00:00Z', bodySummary: 'Notes' },
      },
    });
    assertMaxColumns(updatableCard);
    assert.equal(updatableCard.header.title.content, '⬆️ 发现插件更新');
    assert.ok(JSON.stringify(updatableCard).includes('"cmd":"update_exec"'));

    const blockedCard = buildPluginUpdateCard({
      updateInfo: {
        installType: 'git',
        branch: 'main',
        upstreamRef: 'origin/main',
        localVersion: '1.1.0',
        localCommit: '926cd10',
        aheadCount: 0,
        behindCount: 1,
        isDirty: true,
        dirtyFiles: ['README.md'],
        hasUpdate: true,
        canAutoUpdate: false,
        autoUpdateBlockedReason: '检测到未提交的本地改动',
        incomingCommits: [],
      },
    });
    assertMaxColumns(blockedCard);
    assert.equal(JSON.stringify(blockedCard).includes('"cmd":"update_exec"'), false);
    assert.ok(JSON.stringify(blockedCard).includes('git pull --ff-only'));
  });
});
