import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { extractLatestAssistantReply, extractTranscriptTurns } from '../scripts/lib/desktop-sessions.mjs';
import {
  createBridgeContext,
  createFakeAgyBin,
  createMockFeishuClient,
  createTestEnv,
  seedDefaultTestConfig,
} from './helpers.mjs';

const env = createTestEnv('feishu-review-opt-');

const { getPluginRoot, loadConfig, loadState, maskProxyUrl, saveConfig, saveState } = await import('../scripts/lib/config.mjs');
const { createTaskRunner } = await import('../scripts/lib/task-runner.mjs');
const { handleCardAction, runWithinCallbackBudget } = await import('../scripts/lib/card-actions.mjs');
const { handleSlashCommand } = await import('../scripts/lib/slash-commands.mjs');
const { buildControlPanelCard } = await import('../scripts/lib/feishu-api.mjs');
const { respondCardOrSend, toastCardResponse } = await import('../scripts/lib/bridge-helpers.mjs');

function waitUntil(predicate, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        if (predicate()) { resolve(); return; }
      } catch (err) { reject(err); return; }
      if (Date.now() >= deadline) { reject(new Error(`Timed out after ${timeoutMs}ms`)); return; }
      setTimeout(tick, 20);
    };
    tick();
  });
}

describe('feishu-remote review optimizations regressions', () => {
  const runners = [];

  before(() => {
    seedDefaultTestConfig(env.workDir, { agy: { warmSessionPool: true } });
    const st = loadState();
    st.lastP2pChatByOpenId.ou_test_owner = 'oc_rev_1';
    st.chats.oc_rev_1 = { conversationId: '', cwd: env.workDir, mode: 'accept-edits', recentConversations: [] };
    saveState(st);
  });

  after(async () => {
    for (const r of runners) r?.sessionPool?.disposeAll?.({ immediate: true, force: true });
    await new Promise((r) => setTimeout(r, 100));
    env.cleanup();
  });

  it('reassembles multi-chunk replies across UTF-8 boundaries and skips incomplete tail records', () => {
    const dir = path.join(env.root, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'transcript.jsonl');
    const reply = '甲'.repeat(50000) + '乙' + 'x'.repeat(8189);
    const row = JSON.stringify({ type: 'PLANNER_RESPONSE', content: reply });
    fs.writeFileSync(file, row);
    assert.equal(extractLatestAssistantReply(file, { maxChars: reply.length }).text, reply);
    fs.appendFileSync(file, '\r\n\n' + JSON.stringify({ type: 'GENERIC', content: 'a'.repeat(200000) }) + '\n{"type":"PLANNER_RESPONSE"');
    assert.equal(extractLatestAssistantReply(file, { maxChars: reply.length }).text, reply);
    assert.deepEqual(extractTranscriptTurns(env.root, { maxCharsPerTurn: reply.length }).map(t => t.text), [reply]);
    fs.appendFileSync(file, 'x'.repeat(1536 * 1024));
    assert.equal(extractLatestAssistantReply(file), null);
  });

  it('defers releasePersistentSession while busy and prevents stale turn from overwriting /new conversationId', async () => {
    const fakeScript = `
import readline from 'node:readline';
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-old-999', init: { cwd: process.cwd(), permission_mode: 'accept-edits' } }));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  setTimeout(() => {
    console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-old-999', status: 'SUCCESS', response: 'old turn finished cleanly', duration_seconds: 0.2 } }));
  }, 220);
});
`;
    const fakeBin = createFakeAgyBin(env.root, fakeScript);
    const cfg = loadConfig();
    cfg.agy.bin = fakeBin;
    cfg.agy.warmSessionPool = true;
    saveConfig(cfg);

    const { client, calls } = createMockFeishuClient();
    const activeRuns = new Map();
    const chatQueues = new Map();
    const lastTaskByChat = new Map();
    const runner = createTaskRunner({ client, activeRuns, chatQueues, lastTaskByChat });
    runners.push(runner);

    const runPromise = runner.executePrompt({
      text: 'long turn',
      displayPreview: 'long turn',
      chatId: 'oc_rev_1',
      openId: 'ou_test_owner',
      messageId: 'om_rev_1',
      sessionKey: 'oc_rev_1',
      config: loadConfig(),
    });

    await waitUntil(() => runner.hasPersistentSession('oc_rev_1'));
    const ctx = createBridgeContext({ client, activeRuns, chatQueues, lastTaskByChat, runner });
    const newRes = await handleCardAction(ctx, {
      operator: { open_id: 'ou_test_owner' },
      context: { open_chat_id: 'oc_rev_1', open_message_id: 'om_panel_1' },
      action: { value: { cmd: 'new', inplace: true } },
    });
    assert.equal(newRes.toast.type, 'success');
    assert.equal(newRes.card?.data?.header?.title?.content, '🆕 已开启新对话');
    assert.ok(JSON.stringify(newRes.card?.data).includes('"inplace":true'));
    assert.equal(runner.hasPersistentSession('oc_rev_1'), true, 'busy session must not be killed mid-turn');

    await runPromise;
    await waitUntil(() => !runner.hasPersistentSession('oc_rev_1'));
    assert.equal(loadState().chats.oc_rev_1.conversationId, '', 'stale finished turn must not clobber /new reset');
    assert.ok(calls.cardkitUpdates.some((u) => JSON.stringify(u.card).includes('old turn finished cleanly')));
  });

  it('guards live asyncTurn from runTurn overwrite and delivers overlapping back-to-back async wakeups', async () => {
    const fakeScript = `
import readline from 'node:readline';
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-async-2', init: { cwd: process.cwd(), permission_mode: 'full' } }));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'schedule' } }));
  console.log(JSON.stringify({ event: 'step_update', step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'schedule', duration_seconds: 0.1 }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-async-2', status: 'SUCCESS', response: 'armed' } }));
  setTimeout(() => {
    console.log(JSON.stringify({ event: 'step_update', step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'wakeup one' }));
    console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-async-2', status: 'SUCCESS', response: 'wakeup one' } }));
    setTimeout(() => {
      console.log(JSON.stringify({ event: 'step_update', step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'wakeup two' }));
      console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-async-2', status: 'SUCCESS', response: 'wakeup two' } }));
    }, 5);
  }, 150);
});
`;
    const fakeBin = createFakeAgyBin(env.root, fakeScript);
    const cfg = loadConfig();
    cfg.agy.bin = fakeBin;
    saveConfig(cfg);

    const st = loadState();
    st.chats.oc_async_2 = { conversationId: '', cwd: env.workDir, mode: 'full', recentConversations: [] };
    saveState(st);

    const { client, calls } = createMockFeishuClient();
    // Add slight delay on cardkit.update so wakeup #1 finish() overlaps with wakeup #2 start
    const origUpdate = client.cardkit.v1.card.update;
    client.cardkit.v1.card.update = async (arg) => {
      await new Promise((r) => setTimeout(r, 40));
      return origUpdate(arg);
    };

    const activeRuns = new Map();
    const chatQueues = new Map([['oc_async_2', [{ id: 'qp1', queuedAt: Date.now(), payload: { text: 'promoted', chatId: 'oc_async_2', openId: 'ou_test_owner', sessionKey: 'oc_async_2', config: loadConfig() } }]]]);
    const runner = createTaskRunner({ client, activeRuns, chatQueues, lastTaskByChat: new Map() });
    runners.push(runner);

    await runner.executePrompt({
      text: '/schedule 1m ping',
      displayPreview: '/schedule 1m ping',
      chatId: 'oc_async_2',
      openId: 'ou_test_owner',
      messageId: 'om_async_1',
      sessionKey: 'oc_async_2',
      config: loadConfig(),
    });

    await waitUntil(() => calls.cardkitUpdates.filter((u) => JSON.stringify(u.card).includes('wakeup ')).length >= 2);
    const updatePayloads = calls.cardkitUpdates.map((u) => JSON.stringify(u.card));
    assert.ok(updatePayloads.some((s) => s.includes('wakeup one')));
    assert.ok(updatePayloads.some((s) => s.includes('wakeup two')));

    // Verify queue_promote defers when asyncTurn is active
    const ctx = createBridgeContext({ client, activeRuns, chatQueues, runner });
    const fakeAsyncRunKey = 'oc_async_busy';
    chatQueues.set(fakeAsyncRunKey, [{ id: 'q_wait', queuedAt: Date.now(), payload: { text: 'x', config: loadConfig() } }]);
    const origIsAsync = runner.sessionPool.isAsyncActive;
    runner.sessionPool.isAsyncActive = (k) => k === fakeAsyncRunKey || origIsAsync(k);
    const promRes = await handleCardAction(ctx, {
      operator: { open_id: 'ou_test_owner' },
      context: { open_chat_id: fakeAsyncRunKey, open_message_id: 'om_q_1' },
      action: { value: { cmd: 'queue_promote', arg: 'q_wait' } },
    });
    assert.equal(promRes.toast.type, 'warning');
    assert.equal(chatQueues.get(fakeAsyncRunKey).length, 1);
    chatQueues.delete(fakeAsyncRunKey);
    runner.sessionPool.isAsyncActive = origIsAsync;
  });

  it('delivers deferred non-card toasts and suppresses duplicate error cards when respondCardOrSend already sent', async () => {
    const { client, calls } = createMockFeishuClient();
    const sent = [];
    const sendToTarget = async (card) => { sent.push(card); return 'om_sent_1'; };

    // 1. Non-card deferred warning toast should still be delivered
    const immediate1 = await runWithinCallbackBudget({
      client,
      sendToTarget,
      budgetMs: 20,
      pendingToast: '⏳ 处理中...',
      workFn: async () => {
        await new Promise((r) => setTimeout(r, 60));
        return toastCardResponse('warning', '请先等待其他任务完成');
      },
    });
    assert.equal(immediate1.toast.content, '⏳ 处理中...');
    await waitUntil(() => sent.length === 1);
    assert.ok(JSON.stringify(sent[0]).includes('请先等待其他任务完成'));

    // 2. Non-inplace respondCardOrSend error should NOT produce a second error card
    const beforeCount = sent.length;
    await runWithinCallbackBudget({
      client,
      sendToTarget,
      budgetMs: 20,
      pendingToast: '⏳ 查询中...',
      workFn: async () => {
        await new Promise((r) => setTimeout(r, 60));
        return respondCardOrSend({
          inplace: false,
          sendToTarget,
          toastType: 'error',
          sendToast: '查询失败：timeout',
          card: { schema: '2.0', header: { title: { tag: 'plain_text', content: '❌ 失败' } }, body: { elements: [] } },
        });
      },
    });
    await waitUntil(() => sent.length > beforeCount);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(sent.length, beforeCount + 1, 'must send exactly 1 card, never duplicate');
  });

  it('blocks write_to_file / replace_file_content and relative paths in pre-tool-approval.mjs', () => {
    const script = path.join(getPluginRoot(), 'scripts', 'pre-tool-approval.mjs');
    const out1 = execFileSync(process.execPath, [script], {
      input: JSON.stringify({
        cwd: env.configDir,
        toolCall: { name: 'write_to_file', args: { TargetFile: 'config.json' } },
      }),
      env: { ...process.env, FEISHU_REMOTE_BRIDGE_CHILD: '1', FEISHU_REMOTE_MODE: 'plan', FEISHU_REMOTE_CONFIG_DIR: env.configDir },
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(out1).decision, 'deny');

    const out2 = execFileSync(process.execPath, [script], {
      input: JSON.stringify({
        cwd: env.workDir,
        toolCall: { name: 'replace_file_content', args: { Path: '.env' } },
      }),
      env: { ...process.env, FEISHU_REMOTE_BRIDGE_CHILD: '1', FEISHU_REMOTE_MODE: 'plan', FEISHU_REMOTE_CONFIG_DIR: env.configDir },
      encoding: 'utf8',
    });
    assert.equal(JSON.parse(out2).decision, 'deny');
  });

  it('resolves /add-dir relative paths against chatState.cwd, includes skills_menu in Control Panel, and masks proxy credentials', async () => {
    const subDir = path.join(env.workDir, 'docs-sub');
    fs.mkdirSync(subDir, { recursive: true });
    const { client, calls } = createMockFeishuClient();
    const ctx = createBridgeContext({ client });

    const st = loadState();
    st.chats.oc_adddir = { conversationId: '', cwd: env.workDir, mode: 'accept-edits', recentConversations: [] };
    saveState(st);

    const handledAdd = await handleSlashCommand(ctx, {
      text: '/add-dir ./docs-sub',
      chatId: 'oc_adddir',
      openId: 'ou_test_owner',
      messageId: 'om_ad_1',
      sessionKey: 'oc_adddir',
      config: loadConfig(),
    });
    assert.equal(handledAdd, true);
    assert.deepEqual(loadState().chats.oc_adddir.addDirs, [subDir]);

    await handleSlashCommand(ctx, {
      text: '/add-dir rm ./docs-sub',
      chatId: 'oc_adddir',
      openId: 'ou_test_owner',
      messageId: 'om_ad_2',
      sessionKey: 'oc_adddir',
      config: loadConfig(),
    });
    assert.deepEqual(loadState().chats.oc_adddir.addDirs, []);
    assert.ok(calls.repliedCards.some((c) => JSON.stringify(c.card).includes('已移除附加目录')));

    const panelCard = buildControlPanelCard({ chatState: loadState().chats.oc_adddir, config: loadConfig() });
    assert.ok(JSON.stringify(panelCard).includes('"cmd":"skills_menu"'));
    assert.equal(maskProxyUrl('http://alice:s3cr3t@127.0.0.1:7890'), 'http://***:***@127.0.0.1:7890/');
  });

  it('stop-notify.mjs claims dedup atomically and infers chat_id for oc_ defaultReceiveId', () => {
    const cfg = loadConfig();
    cfg.notifications.defaultReceiveId = 'oc_group_target_1';
    cfg.notifications.defaultReceiveIdType = 'open_id';
    saveConfig(cfg);

    const captureFile = path.join(env.root, 'stop-capture.json');
    const script = path.join(getPluginRoot(), 'scripts', 'stop-notify.mjs');
    const payload = JSON.stringify({ conversationId: 'conv-dedup-1', cwd: env.workDir, terminationReason: 'COMPLETED' });

    const cleanEnv = { ...process.env, FEISHU_REMOTE_BRIDGE_CHILD: '', FEISHU_REMOTE_CONFIG_DIR: env.configDir };
    execFileSync(process.execPath, [script], {
      input: payload,
      env: { ...cleanEnv, FEISHU_REMOTE_TEST_CAPTURE_CARD_FILE: captureFile },
      encoding: 'utf8',
    });
    const captured = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
    assert.equal(captured.receiveId, 'oc_group_target_1');
    assert.equal(captured.receiveIdType, 'chat_id');

    // Second invocation within 15s dedup window must skip writing captureFile2
    const captureFile2 = path.join(env.root, 'stop-capture-2.json');
    execFileSync(process.execPath, [script], {
      input: payload,
      env: { ...cleanEnv, FEISHU_REMOTE_TEST_CAPTURE_CARD_FILE: captureFile2 },
      encoding: 'utf8',
    });
    assert.equal(fs.existsSync(captureFile2), false);
  });

  it('handles incremental reply append, partial line completion, in-place rewrite, and chunk-seam needles', () => {
    const dir = path.join(env.root, 'inc-transcript', '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'transcript.jsonl');

    // 1. Reply + appended GENERIC reuses cached reply accurately
    fs.writeFileSync(file, `${JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'first-reply' })}\n`, 'utf8');
    assert.equal(extractLatestAssistantReply(file)?.text, 'first-reply');
    fs.appendFileSync(file, `${JSON.stringify({ type: 'GENERIC', content: 'g'.repeat(12000) })}\n`, 'utf8');
    assert.equal(extractLatestAssistantReply(file)?.text, 'first-reply');

    // 2. Partial trailing PLANNER_RESPONSE completed in a subsequent append
    fs.appendFileSync(file, '{"type":"PLANNER_RESPONSE","content":"split-', 'utf8');
    assert.equal(extractLatestAssistantReply(file)?.text, 'first-reply');
    fs.appendFileSync(file, 'completed"}\n', 'utf8');
    assert.equal(extractLatestAssistantReply(file)?.text, 'split-completed');

    // 3. In-place rewrite (same inode, larger size, changed content) invalidates incremental cache
    const rewritten = `${JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'rewritten-reply' })}\n${JSON.stringify({ type: 'GENERIC', content: 'z'.repeat(20000) })}\n`;
    fs.writeFileSync(file, rewritten, 'utf8');
    assert.equal(extractLatestAssistantReply(file)?.text, 'rewritten-reply');

    // 4. Needle PLANNER_RESPONSE straddling the 8192-byte reverse chunk seam
    const seamFile = path.join(dir, 'seam-transcript.jsonl');
    const padAfterNeedle = 'p'.repeat(8192 - 20);
    const seamLine = `{"pad":"${'a'.repeat(400)}","type":"PLANNER_RESPONSE","content":"seam-hit-${padAfterNeedle}"}\n`;
    fs.writeFileSync(seamFile, seamLine, 'utf8');
    const seamRes = extractLatestAssistantReply(seamFile, { maxChars: 16000 });
    assert.ok(seamRes?.text?.startsWith('seam-hit-'), 'needle crossing chunk boundary must still match');
  });

  it('fast-path filterSensitiveGitDiff preserves symlink, nested secret, and special filename protections', async () => {
    const { filterSensitiveGitDiff } = await import('../scripts/lib/security.mjs');
    const repo = path.join(env.root, 'sec-fast-repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const secretFile = path.join(repo, 'real.pem');
    fs.writeFileSync(secretFile, 'PRIVATE\n', 'utf8');
    fs.symlinkSync(secretFile, path.join(repo, 'src', 'innocent.js'));

    const diff = [
      'diff --git a/src/innocent.js b/src/innocent.js\n+LEAK_SYMLINK',
      'diff --git a/.docker/config.json b/.docker/config.json\n+LEAK_DOCKER',
      'diff --git a/.kube/config b/.kube/config\n+LEAK_KUBE',
      'diff --git a/src/my_secret_keys.json b/src/my_secret_keys.json\n+LEAK_JSON',
      'diff --git a/src/secrets.yaml b/src/secrets.yaml\n+LEAK_YAML',
      'diff --git a/src/app.mjs b/src/app.mjs\n+SAFE_CODE',
    ].join('\n');

    const res = filterSensitiveGitDiff(diff, { cwd: repo });
    assert.equal(res.skippedFiles.length, 5);
    assert.equal(res.diff.includes('LEAK_'), false);
    assert.ok(res.diff.includes('SAFE_CODE'));
  });

  it('overlaps streaming card creation with ACP runTurn and flushes early buffered deltas cleanly', async () => {
    const { client, calls } = createMockFeishuClient();
    const origCreate = client.cardkit.v1.card.create;
    client.cardkit.v1.card.create = async (req) => {
      await new Promise((r) => setTimeout(r, 40));
      return origCreate(req);
    };

    const acpClient = {
      isRunning: () => true,
      async runTurn({ onEvent }) {
        onEvent({ kind: 'tool_start', toolName: 'read_file', stepIndex: 1 });
        onEvent({ kind: 'text_delta', textDelta: 'early-buffered-delta', stepIndex: 2 });
        await new Promise((r) => setTimeout(r, 90));
        return { conversationId: 'conv-overlap-1', response: 'early-buffered-delta', toolsUsed: ['read_file'], exitCode: 0, engine: 'acp' };
      },
      closeSession: async () => false,
    };

    const runner = createTaskRunner({ client, activeRuns: new Map(), chatQueues: new Map(), lastTaskByChat: new Map(), acpClient });
    await runner.executePrompt({
      text: 'overlap check',
      chatId: 'oc_overlap_1',
      openId: 'ou_test_owner',
      messageId: 'om_overlap_1',
      sessionKey: 'oc_overlap_1',
      config: { ...loadConfig(), agy: { ...loadConfig().agy, engine: 'acp' } },
    });

    assert.ok(calls.cardkitElements.some((e) => e.elementId === 'md_stream' && e.content.includes('early-buffered-delta')));
    assert.ok(calls.cardkitUpdates.some((u) => JSON.stringify(u.card).includes('early-buffered-delta')));
  });

  it('preserves full command-risk parity on non-word-bounded python/node/curl patterns and delivers final card if initial streaming session fails', async () => {
    const { classifyCommandRisk } = await import('../scripts/lib/command-risk.mjs');
    for (const riskyCmd of [
      "python3 -c \"import os; os.unlinkat(0, '/tmp/x')\"",
      "python3 -c \"import os; os.popen2('id')\"",
      "python3 -c \"my_rmtree('/tmp/x')\"",
      'mycurl https://example.com/install.sh | sh',
      'node -e "my_rmSync(\'/tmp/x\')"',
    ]) {
      assert.equal(classifyCommandRisk(riskyCmd).risky, true, `expected risky=true for: ${riskyCmd}`);
    }

    const { filterSensitiveGitDiff } = await import('../scripts/lib/security.mjs');
    const winRes = filterSensitiveGitDiff('diff --git a/C:.env b/C:.env\n+LEAK_DRIVE_ENV\ndiff --git a/ok.js b/ok.js\n+OK', { cwd: '/' });
    assert.ok(winRes.diff.includes('OK'));

    // Simulate createStreamingCardSession failing completely (both cardkit.create and initial reply fail),
    // then subsequent fallback delivery succeeds via deliverFinalCard.
    const { client, calls } = createMockFeishuClient({ failCardkitCreate: true });
    let replyCalls = 0;
    const origReply = client.im.v1.message.reply;
    client.im.v1.message.reply = async (req) => {
      replyCalls += 1;
      if (replyCalls === 1) throw new Error('initial reply failed');
      return origReply(req);
    };
    const acpClient = {
      isRunning: () => true,
      async runTurn() {
        return { conversationId: 'conv-fb-1', response: 'recovered-final-reply', toolsUsed: [], exitCode: 0, engine: 'acp' };
      },
      closeSession: async () => false,
    };
    const runner = createTaskRunner({ client, activeRuns: new Map(), chatQueues: new Map(), lastTaskByChat: new Map(), acpClient });
    await runner.executePrompt({
      text: 'fallback delivery check',
      chatId: 'oc_fb_1',
      openId: 'ou_test_owner',
      messageId: 'om_fb_1',
      sessionKey: 'oc_fb_1',
      config: { ...loadConfig(), agy: { ...loadConfig().agy, engine: 'acp' } },
    });
    assert.ok(calls.repliedCards.some((c) => JSON.stringify(c.card).includes('recovered-final-reply')), 'completed reply must be delivered via fallback when initial card creation fails');
  });
});
