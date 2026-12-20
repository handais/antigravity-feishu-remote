import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import readline from 'node:readline';

const tempConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-remote-test-'));
process.env.FEISHU_REMOTE_CONFIG_DIR = tempConfigDir;

const { DEFAULT_CONFIG, getApprovalsDir, getConfigPath, getPluginRoot, loadConfig, maskSecret, saveConfig, saveState, stripProcessProxyEnv } = await import('./lib/config.mjs');
const { buildCard, buildControlPanelCard, buildDirsCard, sanitizeForFeishuMarkdown, splitMarkdownChunks } = await import('./lib/feishu-api.mjs');
const { createBackupSnapshot, listBackupSnapshots, runPreflightCheck } = await import('./lib/self-ops.mjs');
const { buildApprovalCard, classifyCommandRisk, cleanupStaleApprovals, createApprovalRequest, readApprovalDecision, waitForApprovalDecision, writeApprovalDecision } = await import('./lib/command-guard.mjs');
const { handleCardAction } = await import('./lib/card-actions.mjs');

const pluginRoot = getPluginRoot();

const runSubprocess = (scriptRel, { env = {}, stdinData = '' } = {}) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [path.join(pluginRoot, scriptRel)], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  child.on('error', reject);
  child.on('close', (code) => resolve({ code, stdout, stderr }));
  if (stdinData) child.stdin.write(stdinData);
  child.stdin.end();
});

async function testMcpStdio(extraEnv = {}) {
  const child = spawn(process.execPath, [path.join(pluginRoot, 'scripts', 'mcp-server.mjs')], { env: { ...process.env, FEISHU_REMOTE_CONFIG_DIR: tempConfigDir, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity }), pending = new Map();
  rl.on('line', (line) => {
    const t = line.trim(); if (!t) return;
    const msg = JSON.parse(t);
    if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id).resolve(msg); pending.delete(msg.id); }
  });
  const rpc = (id, method, params = {}) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`MCP timeout waiting for ${method}`)), 5000);
    pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); } });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    assert.equal((await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke-test', version: '1.0.0' } })).result.serverInfo.name, 'tools');
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const toolNames = (await rpc(2, 'tools/list')).result.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      'feishu_bridge_status', 'feishu_complete_task', 'feishu_create_task', 'feishu_list_mobile_sessions',
      'feishu_list_tasks', 'feishu_manage_bridge', 'feishu_read_doc', 'feishu_read_mobile_session',
      'feishu_send_card', 'feishu_send_file', 'feishu_send_message', 'feishu_write_doc',
    ]);
    const statusText = (await rpc(3, 'tools/call', { name: 'feishu_bridge_status', arguments: {} })).result.content[0].text;
    assert.equal(JSON.parse(statusText).configured, true);
    assert.ok(!statusText.includes('super_secret_token_987654'));
    assert.equal(JSON.parse(statusText).feishu.appSecret, 'sup***654');
    const mobileList = JSON.parse((await rpc(4, 'tools/call', { name: 'feishu_list_mobile_sessions', arguments: { origin_desktop_id: 'desk-1' } })).result.content[0].text);
    assert.equal(mobileList.ok, true); assert.equal(mobileList.sessions[0].conversationId, 'cli-1');
    const mobileRead = JSON.parse((await rpc(5, 'tools/call', { name: 'feishu_read_mobile_session', arguments: { origin_desktop_id: 'desk-1' } })).result.content[0].text);
    assert.equal(mobileRead.ok, true); assert.ok(mobileRead.cliResumeCommand.includes('--conversation cli-1'));
  } finally {
    rl.close(); child.kill('SIGTERM');
    await new Promise((r) => child.once('close', r));
  }
  assert.equal(stderr.includes('Fatal error'), false);
}

try {
  // 1. Config persistence, 0600 permissions, secret masking & proxy stripping
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.feishu.appId = 'cli_smoke_test_id'; cfg.feishu.appSecret = 'super_secret_token_987654';
  cfg.security.allowedOpenIds = ['ou_test_owner']; cfg.security.autoBindFirstUser = false; cfg.security.riskyCommandApproval = 'on';
  saveConfig(cfg);
  const loaded = loadConfig();
  assert.equal(loaded.feishu.appId, 'cli_smoke_test_id');
  assert.equal(maskSecret(loaded.feishu.appSecret), 'sup***654');
  if (process.platform !== 'win32') assert.equal(fs.statSync(getConfigPath()).mode & 0o777, 0o600);
  process.env.HTTP_PROXY = 'http://127.0.0.1:7897';
  stripProcessProxyEnv('');
  assert.equal(process.env.HTTP_PROXY, undefined);

  // 2. Preflight & backup snapshots across all plugin scripts
  const preflight = runPreflightCheck();
  assert.equal(preflight.ok, true);
  assert.ok(preflight.checkedFiles.length >= 22);
  for (const rel of [
    'scripts/bridge-daemon.mjs', 'scripts/cli.mjs', 'scripts/mcp-server.mjs', 'scripts/stop-notify.mjs',
    'scripts/pre-tool-approval.mjs', 'scripts/pre-tool-ask-question.mjs',
    'scripts/lib/config.mjs', 'scripts/lib/feishu-api.mjs', 'scripts/lib/feishu-cards.mjs', 'scripts/lib/feishu-docs.mjs',
    'scripts/lib/feishu-tasks.mjs', 'scripts/lib/agy-runner.mjs', 'scripts/lib/agy-acp-client.mjs', 'scripts/lib/agy-session-pool.mjs',
    'scripts/lib/cardkit-stream.mjs', 'scripts/lib/desktop-sessions.mjs', 'scripts/lib/mobile-handoff.mjs',
    'scripts/lib/command-guard.mjs', 'scripts/lib/command-boards.mjs', 'scripts/lib/self-ops.mjs',
    'scripts/lib/slash-commands.mjs', 'scripts/lib/card-actions.mjs', 'scripts/lib/task-runner.mjs',
  ]) assert.ok(preflight.checkedFiles.includes(rel), `preflight missing ${rel}`);
  const snap = createBackupSnapshot({ reason: 'smoke', force: true });
  assert.equal(snap.created, true);
  assert.ok(listBackupSnapshots().length >= 1);

  // 3. Card & chunking sanity
  assert.equal(buildCard({ title: 'T', markdown: sanitizeForFeishuMarkdown('a<script>b</script>') }).schema, '2.0');
  assert.equal(buildControlPanelCard({ chatState: { cwd: pluginRoot, mode: 'auto' }, config: loaded }).schema, '2.0');
  assert.equal(buildDirsCard({ chatState: { cwd: pluginRoot }, config: loaded }).schema, '2.0');
  assert.ok(splitMarkdownChunks('line\n'.repeat(2000), 1000).length >= 2);

  // 4. Risky command guard + approval card action + PreToolUse subprocess E2E
  assert.equal(classifyCommandRisk('git status').risky, false);
  assert.equal(classifyCommandRisk('rm -rf ./dist').risky, true);
  const req = createApprovalRequest({ commandLine: 'rm -rf ./build', cwd: pluginRoot, chatId: 'oc_smoke', openId: 'ou_test_owner', timeoutSeconds: 60 });
  assert.equal(buildApprovalCard({ request: req, status: 'pending' }).schema, '2.0');
  const actRes = await handleCardAction(
    { client: {}, startedAt: Date.now(), bootCodeHash: 'abcd1234', activeRuns: new Map(), chatQueues: new Map(), lastTaskByChat: new Map(), cardThreadMap: new Map(), runner: { getQueueForChat: () => [], totalQueuedCount: () => 0 }, stopWsForRestart: () => {} },
    { operator: { open_id: 'ou_test_owner' }, context: { open_chat_id: 'oc_smoke' }, action: { value: { cmd: 'approval_decide', arg: req.id, decision: 'allow' } } },
  );
  assert.equal(actRes.toast.type, 'success');
  assert.equal(readApprovalDecision(req.id)?.decision, 'allow');
  assert.equal((await waitForApprovalDecision(req.id, { timeoutMs: 200, pollMs: 20 })).decision, 'allow');

  const preNonBridge = await runSubprocess('scripts/pre-tool-approval.mjs', { env: { FEISHU_REMOTE_CONFIG_DIR: tempConfigDir, FEISHU_REMOTE_BRIDGE_CHILD: '0' }, stdinData: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf /tmp/x' } } }) });
  assert.equal(preNonBridge.code, 0); assert.equal(preNonBridge.stdout.trim(), '');
  const preSafe = await runSubprocess('scripts/pre-tool-approval.mjs', { env: { FEISHU_REMOTE_CONFIG_DIR: tempConfigDir, FEISHU_REMOTE_BRIDGE_CHILD: '1' }, stdinData: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'git status' } } }) });
  assert.equal(preSafe.code, 0); assert.equal(preSafe.stdout.trim(), '');
  const preTimeout = await runSubprocess('scripts/pre-tool-approval.mjs', { env: { FEISHU_REMOTE_CONFIG_DIR: tempConfigDir, FEISHU_REMOTE_BRIDGE_CHILD: '1', FEISHU_REMOTE_TEST_APPROVAL_SKIP_SEND: '1', FEISHU_REMOTE_TEST_APPROVAL_TIMEOUT_MS: '150' }, stdinData: JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf ./tmp_test' } } }) });
  assert.equal(JSON.parse(preTimeout.stdout).decision, 'deny');

  const existingReqs = new Set(fs.readdirSync(getApprovalsDir()).filter((n) => n.endsWith('.req.json')));
  const asyncChild = spawn(process.execPath, [path.join(pluginRoot, 'scripts', 'pre-tool-approval.mjs')], {
    env: { ...process.env, FEISHU_REMOTE_CONFIG_DIR: tempConfigDir, FEISHU_REMOTE_BRIDGE_CHILD: '1', FEISHU_REMOTE_TEST_APPROVAL_SKIP_SEND: '1', FEISHU_REMOTE_TEST_APPROVAL_TIMEOUT_MS: '3000' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let asyncStdout = '';
  asyncChild.stdout.on('data', (d) => { asyncStdout += d.toString('utf8'); });
  asyncChild.stdin.end(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'git push --force origin main' } }, cwd: pluginRoot }));
  const deadline = Date.now() + 2500;
  let approved = false;
  while (Date.now() < deadline) {
    const newReq = fs.readdirSync(getApprovalsDir()).find((n) => n.endsWith('.req.json') && !existingReqs.has(n));
    if (newReq) { writeApprovalDecision(newReq.replace(/\.req\.json$/, ''), { decision: 'allow', decidedBy: 'ou_test_owner' }); approved = true; break; }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(approved, true);
  await new Promise((r) => asyncChild.once('close', r));
  assert.equal(JSON.parse(asyncStdout).decision, 'allow');
  assert.equal(cleanupStaleApprovals(3600_000), 0);

  // 5. MCP stdio JSON-RPC E2E (all 12 tools + secret masking + mobile sessions)
  const fakeGeminiDir = path.join(tempConfigDir, 'fake-gemini');
  const cliLogDir = path.join(fakeGeminiDir, 'antigravity-cli', 'brain', 'cli-1', '.system_generated', 'logs');
  fs.mkdirSync(cliLogDir, { recursive: true });
  fs.writeFileSync(path.join(cliLogDir, 'transcript.jsonl'), `${JSON.stringify({ type: 'USER_INPUT', content: '同步进度' })}\n${JSON.stringify({ type: 'PLANNER_RESPONSE', content: '已完成手机端改造并补充单测。' })}\n`);
  saveState({ chats: { oc_smoke: { conversationId: 'cli-1', cwd: pluginRoot, mode: 'auto', originDesktopSession: { id: 'desk-1', title: 'Desktop' }, recentConversations: [{ id: 'cli-1', summary: '同步进度', cwd: pluginRoot, originDesktopId: 'desk-1', updatedAt: new Date().toISOString() }], lastActiveAt: Date.now() } }, lastP2pChatByOpenId: { ou_test_owner: 'oc_smoke' }, lastTopicChatId: '', panelActionUsage: {} });
  await testMcpStdio({ FEISHU_REMOTE_GEMINI_DIR: fakeGeminiDir });

  // 6. Manifest, MCP config & hooks.json integrity
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8'));
  for (const field of ['name', 'displayName', 'description', 'version', 'homepage', 'repository', 'logo']) assert.ok(typeof manifest[field] === 'string' && manifest[field].trim().length > 0);
  assert.ok(fs.existsSync(path.join(pluginRoot, manifest.logo)));
  assert.ok(JSON.parse(fs.readFileSync(path.join(pluginRoot, 'mcp_config.json'), 'utf8')).mcpServers?.tools);
  const hooksCfg = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'hooks.json'), 'utf8'));
  assert.ok(Array.isArray(hooksCfg['feishu-stop-notify']?.Stop) && Array.isArray(hooksCfg['feishu-risky-command-guard']?.PreToolUse));

  // 7. cli.mjs pack exclusion check
  if (process.platform !== 'win32') {
    const folder = path.basename(pluginRoot), zipPath = path.join(tempConfigDir, 'feishu-remote-test.zip');
    execFileSync(process.execPath, [path.join(pluginRoot, 'scripts', 'cli.mjs'), 'pack', '--out', zipPath], { env: { ...process.env, FEISHU_REMOTE_CONFIG_DIR: tempConfigDir } });
    const zipList = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' });
    for (const reqPath of ['plugin.json', 'mcp_config.json', 'hooks.json', 'README_EN.md', 'LICENSE', 'skills/feishu-remote/SKILL.md', 'scripts/bridge-daemon.mjs']) assert.ok(zipList.includes(`${folder}/${reqPath}`));
    assert.ok(!zipList.includes('node_modules') && !zipList.includes('.github/') && !zipList.includes('super_secret_token_987654'));
  }

  console.log('ALL SMOKE TESTS PASSED');
} finally {
  fs.rmSync(tempConfigDir, { recursive: true, force: true });
}
