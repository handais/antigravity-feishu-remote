import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createMockFeishuClient, createTestEnv, seedDefaultTestConfig, seedFakeGeminiStores } from './helpers.mjs';

const env = createTestEnv('feishu-bench-');
seedDefaultTestConfig(env.workDir);

const {
  detectAgyBin,
  detectLocalProxy,
  getLogPaths,
  getPluginRoot,
  loadConfig,
  loadConfigReadonly,
  loadState,
  loadStateReadonly,
  updateState,
} = await import('../scripts/lib/config.mjs');
const { runPreflightCheck } = await import('../scripts/lib/self-ops.mjs');
const {
  extractLatestAssistantReply,
  getDesktopSessionMeta,
  listDesktopSessions,
} = await import('../scripts/lib/desktop-sessions.mjs');
const { readTranscriptCommandTelemetry } = await import('../scripts/lib/command-boards.mjs');
const { readDaemonLogs } = await import('../scripts/lib/daemon-ctl.mjs');
const { searchDirsFuzzy } = await import('../scripts/lib/feishu-cards.mjs');
const { filterSensitiveGitDiff } = await import('../scripts/lib/security.mjs');
const { createApprovalRequest, tryWriteApprovalDecisionExclusive, waitForApprovalDecision } = await import('../scripts/lib/command-guard.mjs');
const { createStreamingCardSession } = await import('../scripts/lib/cardkit-stream.mjs');

const pluginRoot = getPluginRoot();

function measureSync(name, iters, fn) {
  fn(); // warmup
  const t0 = performance.now();
  for (let i = 0; i < iters; i += 1) fn();
  const totalMs = performance.now() - t0;
  return { name, iters, totalMs: +totalMs.toFixed(2), avgMs: +(totalMs / iters).toFixed(4) };
}

async function measureAsync(name, iters, fn) {
  const t0 = performance.now();
  for (let i = 0; i < iters; i += 1) await fn(i);
  const totalMs = performance.now() - t0;
  return { name, iters, totalMs: +totalMs.toFixed(2), avgMs: +(totalMs / iters).toFixed(4) };
}

// 1. Setup 4MB transcript fixture
const convId = 'bench-conv-4mb';
const logsDir = path.join(env.geminiDir, 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
fs.mkdirSync(logsDir, { recursive: true });
const transcriptPath = path.join(logsDir, 'transcript.jsonl');
const fillerLine = JSON.stringify({
  step_index: 1,
  type: 'GENERIC',
  created_at: '2026-12-08T00:00:00.000Z',
  content: 'A'.repeat(900),
  tool_calls: [{ name: 'read_file', args: { Path: '/tmp/foo.mjs' } }],
}) + '\n';
const fd = fs.openSync(transcriptPath, 'w');
const targetRows = Math.floor((4 * 1024 * 1024) / fillerLine.length);
for (let i = 0; i < targetRows; i += 1) {
  fs.writeSync(fd, fillerLine);
}
fs.writeSync(
  fd,
  JSON.stringify({
    step_index: targetRows + 1,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    created_at: '2026-12-08T01:00:00.000Z',
    content: 'Final benchmark answer',
    tool_calls: [{ name: 'update_steps', args: { steps: [{ title: 'Done', status: 'done' }] } }],
  }) + '\n',
);
fs.closeSync(fd);

// 2. Setup 2,000-row SQLite DB + 300 CLI .db files
const cliRows = Array.from({ length: 1000 }, (_, i) => ({
  id: `cli-sess-${String(i).padStart(4, '0')}`,
  title: `CLI Session ${i}`,
  preview: `Preview text ${i}`,
  stepCount: i % 50,
  modified: new Date(Date.now() - i * 1000).toISOString(),
  workspaces: JSON.stringify([`file://${env.workDir}`]),
}));
const desktopRows = Array.from({ length: 1000 }, (_, i) => ({
  id: `desk-sess-${String(i).padStart(4, '0')}`,
  title: `Desktop Session ${i}`,
  preview: `Preview text ${i}`,
  stepCount: i % 50,
  modified: new Date(Date.now() - i * 1000).toISOString(),
  workspaces: JSON.stringify([`file://${env.workDir}`]),
}));
seedFakeGeminiStores(env.geminiDir, { cliRows: cliRows.slice(0, 300), desktopRows });

// 3. Setup 5MB daemon log
const { outLog, errLog } = getLogPaths();
fs.mkdirSync(path.dirname(outLog), { recursive: true });
const logChunk = '[2026-12-08 01:00:00.000+08:00] [feishu-remote] sample log line for tail benchmark\n'.repeat(200);
const logFd = fs.openSync(outLog, 'w');
for (let i = 0; i < 300; i += 1) fs.writeSync(logFd, logChunk);
fs.closeSync(logFd);
fs.writeFileSync(errLog, 'err line 1\n', 'utf8');

// 4. Setup 100-file git diff & searchDirsFuzzy tree
const fakeDiff100 = Array.from({ length: 100 }, (_, i) =>
  `diff --git a/src/mod${i}.mjs b/src/mod${i}.mjs\n--- a/src/mod${i}.mjs\n+++ b/src/mod${i}.mjs\n@@ -1 +1 @@\n-old\n+new`,
).join('\n');

const searchBase = path.join(env.root, 'fakehome', 'Projects');
for (let i = 0; i < 60; i += 1) {
  fs.mkdirSync(path.join(searchBase, `proj-${i}`, `sub-${i % 5}`), { recursive: true });
}

const results = [];

// Bench 1: preflight
results.push(await measureAsync('preflight_syntax_and_imports', 1, () => runPreflightCheck(pluginRoot)));

// Bench 2-4: subprocess startup
results.push(measureSync('hook_passthrough_approval', 3, () => {
  execFileSync(process.execPath, [path.join(pluginRoot, 'scripts/pre-tool-approval.mjs')], {
    input: '{}',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}));
results.push(measureSync('hook_passthrough_stop', 3, () => {
  execFileSync(process.execPath, [path.join(pluginRoot, 'scripts/stop-notify.mjs')], {
    input: '{}',
    env: { ...process.env, FEISHU_REMOTE_BRIDGE_CHILD: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}));
results.push(measureSync('cli_help_cold', 3, () => {
  execFileSync(process.execPath, [path.join(pluginRoot, 'scripts/cli.mjs'), 'help'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}));

// Bench 5-6: 4MB transcript
const brainDir = path.join(env.geminiDir, 'antigravity-cli', 'brain', convId);
results.push(measureSync('transcript_latest_reply_4mb', 20, () => extractLatestAssistantReply(brainDir)));
results.push(measureSync('transcript_telemetry_4mb_warm', 50, () => readTranscriptCommandTelemetry(convId)));

// A large tool result follows the last reply. Append a row to invalidate the reply cache.
const toolLog = path.join(env.root, 'tool-output.jsonl');
fs.writeFileSync(toolLog, [
  JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Last reply' }),
  JSON.stringify({ type: 'GENERIC', content: 'x'.repeat(1024 * 1024) }),
  '',
].join('\n'));
results.push(measureSync('latest_reply_after_1mib_tool_output', 100, () => {
  fs.appendFileSync(toolLog, '{"type":"GENERIC"}\n');
  assert.equal(extractLatestAssistantReply(toolLog)?.text, 'Last reply');
}));

// Bench 7: SQLite 1.3k rows + 300 .db files
results.push(measureSync('sqlite_session_meta_2k', 50, () => {
  getDesktopSessionMeta('desk-sess-0500');
  listDesktopSessions({ limit: 10 });
}));

// Bench 8: state no-op updates & config/state loads
results.push(measureSync('state_noop_updates', 200, () => {
  loadConfig();
  loadState();
  updateState(() => false);
}));

// Bench 9: daemon log tail 5MB
results.push(measureSync('daemon_log_tail_5mb', 20, () => readDaemonLogs(50)));

// Bench 10: searchDirsFuzzy
const cfg = loadConfig();
cfg.agy.favoriteDirs = [searchBase];
results.push(measureSync('search_dirs_fuzzy_warm', 50, () => searchDirsFuzzy('proj-4', { config: cfg, currentCwd: searchBase })));

// Bench 11: detectAgyBin & detectLocalProxy
const savedProxy = [process.env.http_proxy, process.env.https_proxy, process.env.HTTP_PROXY, process.env.HTTPS_PROXY];
delete process.env.http_proxy;
delete process.env.https_proxy;
delete process.env.HTTP_PROXY;
delete process.env.HTTPS_PROXY;
results.push(measureSync('detect_bin_and_proxy', 10, () => {
  detectAgyBin();
  detectLocalProxy();
}));
if (savedProxy[0]) process.env.http_proxy = savedProxy[0];
if (savedProxy[1]) process.env.https_proxy = savedProxy[1];
if (savedProxy[2]) process.env.HTTP_PROXY = savedProxy[2];
if (savedProxy[3]) process.env.HTTPS_PROXY = savedProxy[3];

// Bench 12: 200 streaming ticks growing to 100KB
const { client } = createMockFeishuClient();
const ckSess = await createStreamingCardSession(client, {
  messageId: 'om_b1',
  chatId: 'oc_b1',
  openId: 'ou_test_owner',
  minWriteIntervalMs: 0,
});
let streamAcc = '';
const chunk500 = '中文测试stream数据abc123 '.repeat(25);
results.push(measureSync('clamp_stream_100kb', 200, () => {
  streamAcc += chunk500;
  ckSess.updateStream(streamAcc);
}));
await ckSess.finish({ title: 'done', markdown: 'ok' });

// Bench 13: filterSensitiveGitDiff 100 files
results.push(measureSync('filter_sensitive_diff_100', 100, () => filterSensitiveGitDiff(fakeDiff100)));

// Bench 14: IPC decision wakeup latency (after file write)
{
  let totalLag = 0;
  for (let i = 0; i < 3; i += 1) {
    const req = createApprovalRequest({ commandLine: 'echo ok', cwd: env.workDir, timeoutSeconds: 30 });
    let writtenAt = 0;
    const timer = setTimeout(() => {
      writtenAt = performance.now();
      tryWriteApprovalDecisionExclusive(req.id, { decision: 'allow', decidedBy: 'ou_test_owner' });
    }, 30);
    await waitForApprovalDecision(req.id, { timeoutMs: 2000, pollMs: 300 });
    totalLag += performance.now() - writtenAt;
    clearTimeout(timer);
  }
  results.push({ name: 'ipc_decision_wakeup', iters: 3, totalMs: +totalLag.toFixed(2), avgMs: +(totalLag / 3).toFixed(4) });
}

// Bench 15: preflight warm cache hit (2nd call with identical script mtimes)
results.push(measureSync('preflight_warm_cached', 20, () => runPreflightCheck(pluginRoot)));

// Bench 16-17: real-world hook shell wrapper fast-path (non-bridge child / bridge child)
if (process.platform !== 'win32') {
  results.push(measureSync('hook_wrapper_bridge_noop', 10, () => {
    execFileSync('/bin/sh', [path.join(pluginRoot, 'scripts/run-bridge-hook.cmd'), 'pre-tool-approval.mjs'], {
      env: { ...process.env, FEISHU_REMOTE_BRIDGE_CHILD: '0' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }));
  results.push(measureSync('hook_wrapper_stop_noop', 10, () => {
    execFileSync('/bin/sh', [path.join(pluginRoot, 'scripts/run-stop-hook.cmd'), 'stop-notify.mjs'], {
      env: { ...process.env, FEISHU_REMOTE_BRIDGE_CHILD: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  }));
}

// Bench 18: detectAgyBin pure-JS PATH scan (warm/cold)
results.push(measureSync('detect_agy_bin_scan', 100, () => detectAgyBin()));

// Bench 19: readonly config & state hot reads
results.push(measureSync('config_state_readonly_loads', 200, () => {
  loadConfigReadonly();
  loadStateReadonly();
}));

env.cleanup();
console.log(JSON.stringify(results, null, 2));
