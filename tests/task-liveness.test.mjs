import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  createBridgeContext,
  createFakeAgyBin,
  createMockFeishuClient,
  createTestEnv,
  seedDefaultTestConfig,
  seedFakeGeminiStores,
} from './helpers.mjs';

const env = createTestEnv('feishu-task-liveness-');
const activeRunners = [];

const { loadConfig, loadState, saveConfig, saveState } = await import('../scripts/lib/config.mjs');
const {
  collectRunningTasksSnapshot,
  formatCompactDuration,
  getActivePendingSchedule,
  readTranscriptCommandTelemetry,
} = await import('../scripts/lib/command-boards.mjs');
const { isSlashCommandPrintPrompt, parseAgyStreamLine } = await import('../scripts/lib/agy-runner.mjs');
const { createAgySessionPool, isAsyncWorkflowPrompt } = await import('../scripts/lib/agy-session-pool.mjs');
const {
  buildTurnFooter,
  createTaskRunner,
  createTurnUsageAccumulator,
  formatCompactTurnUsage,
  formatLargeContextWarning,
  formatShortModelName,
  formatTokenCount,
  formatToolStatusMarkdown,
  formatTurnDuration,
  formatTurnHeartbeatText,
  formatUsageSummary,
  isDaemonToolParams,
  recordStepUsage,
  resolveContextTokenCount,
} = await import('../scripts/lib/task-runner.mjs');
const { renderFooterMarkdown } = await import('../scripts/lib/card-primitives.mjs');
const { buildRunningTasksCard } = await import('../scripts/lib/feishu-api.mjs');
const { handleSlashCommand } = await import('../scripts/lib/slash-commands.mjs');
const { handleBotMenuEvent, handleCardAction } = await import('../scripts/lib/card-actions.mjs');

function waitUntil(predicate, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        if (predicate()) {
          resolve();
          return;
        }
      } catch (err) {
        reject(err);
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for condition`));
        return;
      }
      setTimeout(tick, 20);
    };
    tick();
  });
}

describe('task liveness heartbeat, consecutive schedule status & /ps monitor', () => {
  before(() => {
    seedDefaultTestConfig(env.workDir);
    saveState({
      chats: {
        oc_live: {
          conversationId: 'conv-live-sched',
          cwd: env.workDir,
          mode: 'accept-edits',
          recentConversations: [],
        },
      },
      lastP2pChatByOpenId: { ou_test_owner: 'oc_live' },
    });
  });

  after(() => {
    for (const r of activeRunners) {
      try {
        r.sessionPool?.disposeAll?.({ immediate: true });
      } catch {
        // Ignore cleanup errors
      }
    }
    env.cleanup();
  });

  it('formatTurnHeartbeatText formats silence thresholds, active tools, and long stalls', () => {
    const now = 1_000_000;
    assert.equal(
      formatTurnHeartbeatText({ startedAt: now - 10_000, lastEventAt: now - 5_000, now, minSilenceMs: 15_000 }),
      '',
    );
    assert.equal(
      formatTurnHeartbeatText({ startedAt: now - 65_000, lastEventAt: now - 25_000, now, minSilenceMs: 15_000 }),
      '⏱️ 已运行 1m 5s · 🧠 模型思考中（距上次活动 25s）',
    );
    assert.equal(
      formatTurnHeartbeatText({
        startedAt: now - 45_000,
        lastEventAt: now - 18_000,
        toolEntries: [{ toolName: 'run_command', done: false, startedAt: now - 18_000 }],
        now,
        minSilenceMs: 15_000,
      }),
      '⏱️ 已运行 45s · 🔧 `run_command` 执行中（18s）',
    );
    assert.equal(
      formatTurnHeartbeatText({ startedAt: now - 240_000, lastEventAt: now - 190_000, now, minSilenceMs: 15_000 }),
      '⏱️ 已运行 4m · ⚠️ 已静默 3m 10s（长推理或等待响应中）',
    );
    assert.equal(formatCompactDuration(3665), '1h 1m');

    // Daemon tools must render as ⚙️ (后台常驻) and must NOT be reported as blocking activeTool
    assert.equal(isDaemonToolParams({ IsDaemon: true }), true);
    assert.equal(isDaemonToolParams({ IsDaemon: 'true' }), true);
    assert.equal(isDaemonToolParams({ IsDaemon: false }), false);
    const statusMd = formatToolStatusMarkdown({
      cwd: '/tmp/work',
      mode: 'full',
      toolEntries: [{ toolName: 'run_command', summary: 'caffeinate -di -t 3600', done: false, daemon: true }],
    });
    assert.ok(statusMd.includes('⚙️ `run_command` `caffeinate -di -t 3600` (后台常驻)'));
    assert.equal(
      formatTurnHeartbeatText({
        startedAt: now - 45_000,
        lastEventAt: now - 20_000,
        toolEntries: [{ toolName: 'run_command', done: false, daemon: true, startedAt: now - 20_000 }],
        now,
        minSilenceMs: 15_000,
      }),
      '⏱️ 已运行 45s · 🧠 模型思考中（距上次活动 20s）',
    );

    // When disk transcript is newer than lastEventAt, surface real disk progress
    const fallbackHb = formatTurnHeartbeatText({
      startedAt: now - 480_000,
      lastEventAt: now - 378_000,
      toolEntries: [{ toolName: 'run_command', done: false, daemon: true, startedAt: now - 378_000 }],
      transcriptTelemetry: {
        lastEntryAtMs: now - 8_000,
        lastStepIndex: 839,
        lastToolName: 'capture.sh',
        steps: [
          { title: 'Run Doubao', status: 'done' },
          { title: 'Run QwenWork', status: 'in_progress' },
          { title: 'Scenario C', status: 'pending' },
          { title: 'Pricing', status: 'pending' },
        ],
      },
      now,
      minSilenceMs: 15_000,
    });
    assert.ok(fallbackHb.includes('🟢 后台推进中（8s 前 · 第 839 步 · 最近工具 `capture.sh`）'));
    assert.ok(fallbackHb.includes('📋 进度 1/4 · Run QwenWork'));
  });

  it('recognizes IsDaemon tool_start and reads real transcript progress when stream-json pauses behind a daemon step', async () => {
    const convId = 'conv-daemon-fallback';
    const transcriptDir = path.join(env.geminiDir, 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(transcriptDir, { recursive: true });
    const transcriptFile = path.join(transcriptDir, 'transcript.jsonl');
    fs.writeFileSync(transcriptFile, '', 'utf8');

    const fakeScript = `
import fs from 'node:fs';
const transcriptFile = ${JSON.stringify(transcriptFile)};
fs.readFileSync(0, 'utf8');
console.log(JSON.stringify({ event: 'init', conversation_id: ${JSON.stringify(convId)} }));
console.log(JSON.stringify({
  event: 'step_update',
  step_update: {
    step_index: 10,
    step_type: 'tool',
    state: 'ACTIVE',
    tool_name: 'run_command',
    tool_info: { parameters: { CommandLine: 'caffeinate -di -t 3600', IsDaemon: 'true' } },
  },
}));
setTimeout(() => {
  fs.appendFileSync(transcriptFile, JSON.stringify({
    step_index: 42,
    created_at: new Date(Date.now() + 3000).toISOString(),
    tool_calls: [
      { name: 'update_steps', args: { steps: [{ title: 'Step 1', status: 'done' }, { title: 'Capture Qwen', status: 'in_progress' }] } },
      { name: 'capture_screen', args: { Path: '/tmp/out.png' } },
    ],
  }) + '\\n');
}, 120);
setTimeout(() => {
  console.log(JSON.stringify({
    event: 'result',
    result: { conversation_id: ${JSON.stringify(convId)}, status: 'SUCCESS', response: '全部完成' },
  }));
}, 900);
`;
    const fakeBin = createFakeAgyBin(env.root, fakeScript);
    const cfg = loadConfig();
    cfg.agy.bin = fakeBin;
    saveConfig(cfg);
    saveState({
      chats: {
        oc_daemon_fb: {
          conversationId: '',
          cwd: env.workDir,
          mode: 'full',
          recentConversations: [],
        },
      },
      lastP2pChatByOpenId: { ou_test_owner: 'oc_daemon_fb' },
    });

    const { client, calls } = createMockFeishuClient();
    const activeRuns = new Map();
    const chatQueues = new Map();
    const lastTaskByChat = new Map();
    const runner = createTaskRunner({
      client,
      activeRuns,
      chatQueues,
      lastTaskByChat,
      heartbeatIntervalMs: 40,
    });
    activeRunners.push(runner);

    await runner.executePrompt({
      text: 'daemon fallback test',
      displayPreview: 'daemon fallback test',
      chatId: 'oc_daemon_fb',
      openId: 'ou_test_owner',
      messageId: 'om_dfb_1',
      sessionKey: 'oc_daemon_fb',
      config: loadConfig(),
    });

    const statusUpdates = calls.cardkitElements
      .filter((el) => el.elementId === 'md_status')
      .map((el) => String(el.content || ''));
    const streamUpdates = calls.cardkitElements
      .filter((el) => el.elementId === 'md_stream')
      .map((el) => String(el.content || ''));
    assert.ok(statusUpdates.some((s) => s.includes('(后台常驻)')), 'Expected daemon tool to render (后台常驻)');
    assert.ok(
      statusUpdates.some(
        (s) =>
          s.includes('后台推进中') &&
          s.includes('第 42 步') &&
          s.includes('执行步骤（本地实时同步）') &&
          s.includes('capture_screen') &&
          s.includes('1/2 · Capture Qwen'),
      ),
      `Expected heartbeat fallback to surface transcript step 42 & live tools, got: ${JSON.stringify(statusUpdates)}`,
    );
    assert.ok(
      streamUpdates.some((s) => s.includes('后台持续推进中，已同步最新本地执行步骤')),
      `Expected md_stream placeholder to update on transcript fallback, got: ${JSON.stringify(streamUpdates)}`,
    );
    assert.equal(statusUpdates.some((s) => s.includes('run_command` 执行中')), false);
  });

  it('emits live heartbeat updates during slow model pauses and cleans up timers on finish', async () => {
    const fakeScript = `
import fs from 'node:fs';
const rawIn = fs.readFileSync(0, 'utf8');
void rawIn;
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-hb-1' }));
setTimeout(() => {
  console.log(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conv-hb-1',
      status: 'SUCCESS',
      response: '慢推理完成',
      usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
    },
  }));
}, 240);
`;
    const fakeBin = createFakeAgyBin(env.root, fakeScript);
    const cfg = loadConfig();
    cfg.agy.bin = fakeBin;
    saveConfig(cfg);

    const { client, calls } = createMockFeishuClient();
    const activeRuns = new Map();
    const chatQueues = new Map();
    const lastTaskByChat = new Map();
    const runner = createTaskRunner({
      client,
      activeRuns,
      chatQueues,
      lastTaskByChat,
      heartbeatIntervalMs: 45,
    });
    activeRunners.push(runner);

    await runner.executePrompt({
      text: 'slow reasoning test',
      displayPreview: 'slow reasoning test',
      chatId: 'oc_live',
      openId: 'ou_test_owner',
      messageId: 'om_hb_1',
      sessionKey: 'oc_live',
      config: loadConfig(),
    });

    assert.ok(
      calls.cardkitElements.some(
        (el) => el.elementId === 'md_status' && String(el.content || '').includes('模型思考中'),
      ),
      'Expected md_status heartbeat update during silent model reasoning pause',
    );
    assert.equal(activeRuns.size, 0);
  });

  it('keeps consecutive schedule wakeups in waiting state and defers DONE until final turn completes', async () => {
    const convId = 'conv-sched-loop';
    const transcriptDir = path.join(env.geminiDir, 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(transcriptDir, { recursive: true });
    const transcriptFile = path.join(transcriptDir, 'transcript.jsonl');
    fs.writeFileSync(transcriptFile, '', 'utf8');

    const fakeScript = `
import fs from 'node:fs';
import readline from 'node:readline';
const transcriptFile = ${JSON.stringify(transcriptFile)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', () => {
  console.log(JSON.stringify({ event: 'init', conversation_id: ${JSON.stringify(convId)} }));
  fs.appendFileSync(transcriptFile, JSON.stringify({
    step_index: 1,
    created_at: new Date().toISOString(),
    tool_calls: [{ name: 'schedule', args: { DurationSeconds: 30, Prompt: 'step 1 wait' } }],
  }) + '\\n');
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: { step_index: 1, step_type: 'tool', state: 'ACTIVE', tool_name: 'schedule', tool_info: { parameters: { DurationSeconds: 30 } } },
  }));
  console.log(JSON.stringify({
    event: 'step_update',
    step_update: { step_index: 1, step_type: 'tool', state: 'DONE', tool_name: 'schedule', duration_seconds: 0.1 },
  }));
  console.log(JSON.stringify({
    event: 'result',
    result: { conversation_id: ${JSON.stringify(convId)}, status: 'SUCCESS', response: '已设置第一个定时器。' },
  }));

  // Wakeup 1: schedules ANOTHER timer -> must stay in waiting state and NOT mark DONE
  setTimeout(() => {
    fs.appendFileSync(transcriptFile, JSON.stringify({
      step_index: 2,
      created_at: new Date().toISOString(),
      tool_calls: [{ name: 'schedule', args: { DurationSeconds: 25, Prompt: 'step 2 wait' } }],
    }) + '\\n');
    console.log(JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 2, step_type: 'tool', state: 'ACTIVE', tool_name: 'schedule', tool_info: { parameters: { DurationSeconds: 25 } } },
    }));
    console.log(JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 2, step_type: 'tool', state: 'DONE', tool_name: 'schedule', duration_seconds: 0.1 },
    }));
    console.log(JSON.stringify({
      event: 'result',
      result: { conversation_id: ${JSON.stringify(convId)}, status: 'SUCCESS', response: '正在继续等待下一轮定时器...' },
    }));
  }, 80);

  // Wakeup 2: final completion without new schedule -> flips Typing -> DONE
  setTimeout(() => {
    fs.writeFileSync(transcriptFile, JSON.stringify({
      step_index: 3,
      created_at: new Date(Date.now() - 120_000).toISOString(),
      tool_calls: [{ name: 'schedule', args: { DurationSeconds: 25, Prompt: 'step 2 wait' } }],
    }) + '\\n');
    console.log(JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 3, step_type: 'tool', state: 'ACTIVE', tool_name: 'read_file', tool_info: { parameters: { Path: '/tmp/ok' } } },
    }));
    console.log(JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 3, step_type: 'tool', state: 'DONE', tool_name: 'read_file', duration_seconds: 0.1 },
    }));
    console.log(JSON.stringify({
      event: 'result',
      result: { conversation_id: ${JSON.stringify(convId)}, status: 'SUCCESS', response: '所有轮次全部完成！' },
    }));
  }, 240);
});
rl.on('close', () => process.exit(0));
`;
    const fakeBin = createFakeAgyBin(env.root, fakeScript);
    const cfg = loadConfig();
    cfg.agy.bin = fakeBin;
    saveConfig(cfg);
    saveState({
      chats: {
        oc_sched_loop: {
          conversationId: '',
          cwd: env.workDir,
          mode: 'accept-edits',
          recentConversations: [],
        },
      },
      lastP2pChatByOpenId: { ou_test_owner: 'oc_sched_loop' },
    });

    const { client, calls } = createMockFeishuClient();
    const activeRuns = new Map();
    const chatQueues = new Map();
    const lastTaskByChat = new Map();
    const runner = createTaskRunner({ client, activeRuns, chatQueues, lastTaskByChat });
    activeRunners.push(runner);

    await runner.enqueueOrExecutePrompt({
      text: '/schedule 每25秒检查一次',
      displayPreview: '/schedule 每25秒检查一次',
      chatId: 'oc_sched_loop',
      openId: 'ou_test_owner',
      messageId: 'om_sched_1',
      sessionKey: 'oc_sched_loop',
      config: loadConfig(),
    });

    // Wait for wakeup 1 (2nd cardkit update)
    await waitUntil(() => calls.cardkitUpdates.length >= 2);
    const wakeup1Card = calls.cardkitUpdates[1].card;
    assert.ok(
      wakeup1Card.header.title.content.includes('定时等待中'),
      `Expected waiting title on wakeup 1, got: ${wakeup1Card.header.title.content}`,
    );
    assert.equal(wakeup1Card.header.template, 'wathet');
    assert.equal(
      calls.reactionsAdded.some((r) => r.messageId === 'om_sched_1' && r.emoji === 'DONE'),
      false,
      'Must NOT stamp DONE while another schedule timer is armed',
    );

    // Wait for final wakeup 2 (3rd cardkit update + DONE reaction)
    await waitUntil(() => (
      calls.cardkitUpdates.length >= 3 &&
      calls.reactionsAdded.some((r) => r.messageId === 'om_sched_1' && r.emoji === 'DONE')
    ));
    const wakeup2Card = calls.cardkitUpdates[2].card;
    assert.equal(wakeup2Card.header.template, 'green');
    assert.ok(JSON.stringify(wakeup2Card).includes('所有轮次全部完成'));

    runner.sessionPool.disposeAll({ immediate: true });
  });

  it('collectRunningTasksSnapshot, buildRunningTasksCard, /ps, /status, card actions, and bot menu monitor & control tasks', async () => {
    const now = Date.UTC(2026, 11, 4, 9, 20, 0);
    const convActive = 'conv-ps-active';
    const convParked = 'conv-ps-parked';
    seedFakeGeminiStores(env.geminiDir, {
      transcripts: {
        [convActive]: {
          source: 'cli',
          compact: [
            {
              step_index: 1,
              type: 'PLANNER_RESPONSE',
              created_at: new Date(now - 200_000).toISOString(),
              tool_calls: [
                {
                  name: 'update_steps',
                  args: {
                    steps: [
                      { title: 'Step 1 done', status: 'done' },
                      { title: 'Run QwenWork Scenario B', status: 'in_progress' },
                    ],
                  },
                },
                { name: 'read_file', args: { Path: '/tmp/a.png' } },
              ],
            },
          ],
          full: [],
        },
        [convParked]: {
          source: 'cli',
          compact: [
            {
              step_index: 2,
              type: 'PLANNER_RESPONSE',
              created_at: new Date(now - 5_000).toISOString(),
              tool_calls: [
                { name: 'schedule', args: { DurationSeconds: 20, Prompt: 'Wait Scenario B' } },
              ],
            },
          ],
          full: [],
        },
      },
    });

    const schedInfo = getActivePendingSchedule(convParked, { now });
    assert.equal(schedInfo?.kind, 'timer');
    assert.equal(schedInfo?.remainingSeconds, 15);

    let abortedCount = 0;
    let releasedKeys = [];
    const activeRuns = new Map([
      [
        'oc_stuck',
        {
          controller: { abort: () => { abortedCount += 1; } },
          promptPreview: 'Long GUI benchmark',
          startedAt: now - 300_000,
          lastEventAt: now - 195_000,
          lastActivityLabel: '🔧 capture.sh',
          cwd: '/tmp/proj-stuck',
          conversationId: convActive,
        },
      ],
    ]);
    const fakeSessionPool = {
      listSessions: () => [
        {
          runKey: 'oc_parked',
          pid: 43210,
          conversationId: convParked,
          cwd: '/tmp/proj-parked',
          mode: 'full',
          busy: false,
          asyncActive: false,
          startedAt: now - 400_000,
          lastActiveAt: now - 5_000,
        },
      ],
      has: (k) => k === 'oc_parked',
      release: (k) => {
        releasedKeys.push(k);
        return k === 'oc_parked';
      },
    };

    const items = collectRunningTasksSnapshot({
      activeRuns,
      sessionPool: fakeSessionPool,
      state: { chats: {} },
      now,
    });
    assert.equal(items.length, 2);
    assert.equal(items[0].runKey, 'oc_stuck');
    assert.equal(items[0].suspectedStuck, true);
    assert.ok(items[0].statusLabel.includes('已静默 3m 15s'));
    assert.ok(items[0].stepSummary.includes('1/2'));
    assert.equal(items[1].runKey, 'oc_parked');
    assert.ok(items[1].statusLabel.includes('等待定时器（约 15s 后继续）'));

    const card = buildRunningTasksCard({ items, currentRunKey: 'oc_stuck', maxConcurrent: 4, totalQueued: 1 });
    assert.equal(card.header.template, 'orange');
    for (const el of card.body.elements || []) {
      if (el.tag === 'column_set') {
        assert.ok(el.columns.length <= 5, `column_set exceeded 5 columns: ${el.columns.length}`);
      }
    }
    const cardJson = JSON.stringify(card);
    assert.ok(cardJson.includes('🛑 中止 #1'));
    assert.ok(cardJson.includes('🔌 释放 #2'));
    assert.ok(cardJson.includes('Run QwenWork Scenario B'));

    // Slash command /ps & /status integration
    const { client, calls } = createMockFeishuClient();
    const runnerMock = {
      sessionPool: fakeSessionPool,
      hasPersistentSession: (k) => fakeSessionPool.has(k),
      listPersistentSessions: () => fakeSessionPool.listSessions(),
      releasePersistentSession: (k) => fakeSessionPool.release(k),
      getQueueForChat: () => [],
      totalQueuedCount: () => 0,
      enqueueOrExecutePrompt: async () => {},
      executePrompt: async () => {},
    };
    const ctx = createBridgeContext({ client, runner: runnerMock, activeRuns });

    const psHandled = await handleSlashCommand(ctx, {
      text: '/ps',
      chatId: 'oc_stuck',
      openId: 'ou_test_owner',
      messageId: 'om_ps_1',
      sessionKey: 'oc_stuck',
      config: loadConfig(),
    });
    assert.equal(psHandled, true);
    assert.ok(calls.repliedCards[0].card.header.title.content.includes('运行中与后台任务（2）'));

    await handleSlashCommand(ctx, {
      text: '/status',
      chatId: 'oc_stuck',
      openId: 'ou_test_owner',
      messageId: 'om_st_1',
      sessionKey: 'oc_stuck',
      config: loadConfig(),
    });
    const statusJson = JSON.stringify(calls.repliedCards[1].card);
    assert.ok(statusJson.includes('后台保活会话'));
    assert.ok(statusJson.includes('"cmd":"running_list"'));

    // Card actions: stop_run & release_run
    const stopRes = await handleCardAction(ctx, {
      operator: { open_id: 'ou_test_owner' },
      context: { open_chat_id: 'oc_stuck', open_message_id: 'om_card_ps' },
      action: { value: { cmd: 'stop_run', arg: 'oc_stuck', inplace: true } },
    });
    assert.equal(abortedCount, 1);
    assert.equal(stopRes.toast.type, 'success');

    const releaseRes = await handleCardAction(ctx, {
      operator: { open_id: 'ou_test_owner' },
      context: { open_chat_id: 'oc_stuck', open_message_id: 'om_card_ps' },
      action: { value: { cmd: 'release_run', arg: 'oc_parked', inplace: true } },
    });
    assert.deepEqual(releasedKeys, ['oc_parked']);
    assert.equal(releaseRes.toast.type, 'success');

    // Bot menu menu_ps
    await handleBotMenuEvent(ctx, {
      operator: { operator_id: { open_id: 'ou_test_owner' } },
      event_key: 'menu_ps',
    });
    assert.equal(calls.sentCards.length, 1);
    assert.ok(calls.sentCards[0].card.header.title.content.includes('运行中与后台任务'));
  });

  it('extends async watchdog when local transcript is active and still times out truly stale async turns', async () => {
    const convAlive = 'conv-wd-alive';
    const transcriptDir = path.join(env.geminiDir, 'antigravity-cli', 'brain', convAlive, '.system_generated', 'logs');
    fs.mkdirSync(transcriptDir, { recursive: true });
    const transcriptFile = path.join(transcriptDir, 'transcript.jsonl');
    fs.writeFileSync(transcriptFile, '{"step_index":1}\n', 'utf8');

    const aliveScript = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', () => {
  console.log(JSON.stringify({ event: 'init', conversation_id: ${JSON.stringify(convAlive)} }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: ${JSON.stringify(convAlive)}, status: 'SUCCESS', response: 't1' } }));
  setTimeout(() => {
    console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 2, step_type: 'tool', state: 'ACTIVE', tool_name: 'schedule' } }));
  }, 30);
  setTimeout(() => {
    console.log(JSON.stringify({ event: 'result', result: { conversation_id: ${JSON.stringify(convAlive)}, status: 'SUCCESS', response: 'extended ok' } }));
  }, 260);
});
rl.on('close', () => process.exit(0));
`;
    const aliveBin = createFakeAgyBin(env.root, aliveScript);
    const aliveCfg = { ...loadConfig(), agy: { ...loadConfig().agy, bin: aliveBin } };
    const eventsAlive = [];
    const poolAlive = createAgySessionPool({
      asyncTurnWatchdogMs: 110,
      transcriptGraceMs: 60_000,
      onAsyncEvent: (ev) => eventsAlive.push(ev),
    });
    try {
      await poolAlive.runTurn({
        runKey: 'oc_wd_alive',
        prompt: 'start',
        cwd: env.workDir,
        mode: 'accept-edits',
        config: aliveCfg,
      });
      await waitUntil(() => eventsAlive.some((e) => e.type === 'result'));
      const resEvt = eventsAlive.find((e) => e.type === 'result');
      assert.equal(resEvt.result.status, 'SUCCESS');
      assert.equal(resEvt.result.response, 'extended ok');
    } finally {
      poolAlive.disposeAll({ immediate: true });
    }

    // Stale hung async turn (transcript inactive) must still time out
    const staleScript = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', () => {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-wd-stale' }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-wd-stale', status: 'SUCCESS', response: 't1' } }));
  setTimeout(() => {
    console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 2, step_type: 'tool', state: 'ACTIVE', tool_name: 'schedule' } }));
  }, 20);
});
rl.on('close', () => process.exit(0));
`;
    const staleBin = createFakeAgyBin(env.root, staleScript);
    const staleCfg = { ...loadConfig(), agy: { ...loadConfig().agy, bin: staleBin } };
    const eventsStale = [];
    const poolStale = createAgySessionPool({
      asyncTurnWatchdogMs: 80,
      isTranscriptRecentlyActive: () => false,
      onAsyncEvent: (ev) => eventsStale.push(ev),
    });
    try {
      await poolStale.runTurn({
        runKey: 'oc_wd_stale',
        prompt: 'start',
        cwd: env.workDir,
        mode: 'accept-edits',
        config: staleCfg,
      });
      await waitUntil(() => eventsStale.some((e) => e.type === 'result'));
      const resEvt = eventsStale.find((e) => e.type === 'result');
      assert.equal(resEvt.result.status, 'ERROR');
      assert.match(resEvt.result.finishedReason, /timed out/i);
    } finally {
      poolStale.disposeAll({ immediate: true });
    }
  });

  it('formats large-context warning and attaches 1-tap /compact button above 200k tokens', async () => {
    assert.equal(formatLargeContextWarning({ input_tokens: 15000, cache_read_tokens: 100000 }), '');
    assert.equal(
      formatLargeContextWarning({ input_tokens: 3000, cache_read_tokens: 375000 }),
      '📦 上下文 378.0k',
    );
    assert.equal(
      formatLargeContextWarning({ input_tokens: 3000, cache_read_tokens: 520000 }),
      '⚠️ 上下文 523.0k',
    );

    const fakeScript = `
import fs from 'node:fs';
fs.readFileSync(0, 'utf8');
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-ctx-big' }));
console.log(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: 'conv-ctx-big',
    status: 'SUCCESS',
    response: 'Done big ctx',
    usage: { input_tokens: 2500, cache_read_tokens: 250000, output_tokens: 100, total_tokens: 252600 },
  },
}));
`;
    const fakeBin = createFakeAgyBin(env.root, fakeScript);
    const cfg = loadConfig();
    cfg.agy.bin = fakeBin;
    saveConfig(cfg);

    const { client, calls } = createMockFeishuClient();
    const activeRuns = new Map();
    const chatQueues = new Map();
    const lastTaskByChat = new Map();
    const runner = createTaskRunner({ client, activeRuns, chatQueues, lastTaskByChat });
    activeRunners.push(runner);

    await runner.executePrompt({
      text: 'big ctx test',
      displayPreview: 'big ctx test',
      chatId: 'oc_live',
      openId: 'ou_test_owner',
      messageId: 'om_ctx_1',
      sessionKey: 'oc_live',
      config: loadConfig(),
    });

    const cardJson = JSON.stringify(calls.cardkitUpdates.at(-1)?.card || {});
    assert.ok(cardJson.includes("<text_tag color='orange'>📦 上下文 252.6k</text_tag>"));
    assert.ok(cardJson.includes('🗜️ 压缩上下文'));
    assert.ok(cardJson.includes('"cmd":"run_agy_cmd"'));
    assert.ok(cardJson.includes('"arg":"/compact"'));
  });

  it('parses structured tool_info.error objects, exposes step usage, avoids cumulative false /compact warnings, and refines transcript & /ps liveness', async () => {
    const toolErrEvt = parseAgyStreamLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 5,
        step_type: 'tool',
        state: 'ERROR',
        tool_name: 'run_command',
        tool_info: {
          name: 'run_command',
          parameters: { CommandLine: 'ls -la .' },
          error: { type: 'TOOL_ERROR', message: 'permission check failed for unsandboxed command' },
        },
      },
    }));
    assert.equal(toolErrEvt.kind, 'tool_error');
    assert.equal(toolErrEvt.error, 'permission check failed for unsandboxed command');

    const deltaEvt = parseAgyStreamLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 6,
        step_type: 'agent_response',
        state: 'DONE',
        text_delta: 'done',
        usage: { input_tokens: 15000, cache_read_tokens: 5000, output_tokens: 200 },
      },
    }));
    assert.equal(deltaEvt.kind, 'text_delta');
    assert.deepEqual(deltaEvt.usage, { input_tokens: 15000, cache_read_tokens: 5000, output_tokens: 200 });

    const stepEvt = parseAgyStreamLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 7,
        step_type: 'agent_response',
        state: 'DONE',
        usage: { input_tokens: 12000, cache_read_tokens: 8000 },
      },
    }));
    assert.equal(stepEvt.kind, 'step_update');
    assert.deepEqual(stepEvt.usage, { input_tokens: 12000, cache_read_tokens: 8000 });

    // Cumulative multi-step result.usage (300k) must NOT trigger /compact when single-step lastStepUsage is only 20k
    const smallStepCtx = resolveContextTokenCount({
      lastStepUsage: { input_tokens: 15000, cache_read_tokens: 5000 },
      transcriptContextTokens: 0,
      resultUsage: { input_tokens: 290000, cache_read_tokens: 10000, total_tokens: 300000 },
    });
    assert.equal(smallStepCtx, 20000);
    assert.equal(formatLargeContextWarning(smallStepCtx), '');

    // When stdout step usage is missing (e.g. IsDaemon stall), fall back to transcript lastContextTokens
    const fallbackCtx = resolveContextTokenCount({
      lastStepUsage: null,
      transcriptContextTokens: 475000,
      resultUsage: { input_tokens: 5000, total_tokens: 5200 },
    });
    assert.equal(fallbackCtx, 475000);
    assert.equal(formatLargeContextWarning(fallbackCtx), '📦 上下文 475.0k');

    // readTranscriptCommandTelemetry: parent/basename, call_mcp_tool ToolName, lastContextTokens
    const convId = 'conv-liveness-refined';
    const transcriptDir = path.join(env.geminiDir, 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(transcriptDir, { recursive: true });
    const now = Date.now();
    fs.writeFileSync(
      path.join(transcriptDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 10,
          type: 'PLANNER_RESPONSE',
          created_at: new Date(now - 20_000).toISOString(),
          input_tokens: 4000,
          cache_read_tokens: 470000,
          tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'mac-control_peekaboo', ToolName: 'click' } }],
        }),
        JSON.stringify({
          step_index: 11,
          type: 'PLANNER_RESPONSE',
          created_at: new Date(now - 5_000).toISOString(),
          tool_calls: [{ name: 'read_file', args: { Path: '/tmp/workspace/demo_assets/slide1.png' } }],
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const telMcpOnly = path.join(env.geminiDir, 'antigravity-cli', 'brain', 'conv-mcp-only', '.system_generated', 'logs');
    fs.mkdirSync(telMcpOnly, { recursive: true });
    fs.writeFileSync(
      path.join(telMcpOnly, 'transcript.jsonl'),
      JSON.stringify({
        step_index: 3,
        created_at: new Date(now - 2_000).toISOString(),
        tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'mac-control_peekaboo', ToolName: 'click' } }],
      }) + '\n',
      'utf8',
    );
    const mcpTel = readTranscriptCommandTelemetry('conv-mcp-only', { now });
    assert.equal(mcpTel.lastToolName, 'call_mcp_tool');
    assert.equal(mcpTel.lastToolSummary, 'mac-control_peekaboo:click');

    const tel = readTranscriptCommandTelemetry(convId, { now });
    assert.equal(tel.lastContextTokens, 474000);
    assert.equal(tel.lastToolName, 'read_file');
    assert.equal(tel.lastToolSummary, 'demo_assets/slide1.png');
    assert.ok(Array.isArray(tel.recentTools) && tel.recentTools.length >= 2);
    assert.equal(tel.recentTools[0].toolName, 'call_mcp_tool');
    assert.equal(tel.recentTools[0].done, true);
    assert.equal(tel.recentTools[0].failed, false);
    assert.equal(tel.recentTools[1].toolName, 'read_file');

    const syncedStatusMd = formatToolStatusMarkdown({
      cwd: env.workDir,
      mode: 'full',
      toolEntries: [{ toolName: 'run_command', summary: 'caffeinate -di -t 3600', done: false, daemon: true }],
      transcriptTools: tel.recentTools,
    });
    assert.ok(syncedStatusMd.includes('**执行步骤（本地实时同步）：**'));
    assert.ok(syncedStatusMd.includes('⚙️ `run_command` `caffeinate -di -t 3600` (后台常驻)'));
    assert.ok(syncedStatusMd.includes('🔧 `read_file` `demo_assets/slide1.png`...'));

    // Also verify FAILED / RUNNING / daemon classification in recentTools
    const convStates = 'conv-tool-states';
    const statesDir = path.join(env.geminiDir, 'antigravity-cli', 'brain', convStates, '.system_generated', 'logs');
    fs.mkdirSync(statesDir, { recursive: true });
    fs.writeFileSync(
      path.join(statesDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: new Date(now - 10_000).toISOString(),
          tool_calls: [
            { name: 'run_command', args: { CommandLine: 'caffeinate -di', IsDaemon: true } },
            { name: 'run_command', args: { CommandLine: 'false' } },
          ],
        }),
        JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'RUNNING', created_at: new Date(now - 9_000).toISOString() }),
        JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'ERROR', created_at: new Date(now - 8_000).toISOString() }),
      ].join('\n') + '\n',
      'utf8',
    );
    const statesTel = readTranscriptCommandTelemetry(convStates, { now });
    assert.equal(statesTel.recentTools.length, 2);
    assert.deepEqual(
      { daemon: statesTel.recentTools[0].daemon, done: statesTel.recentTools[0].done },
      { daemon: true, done: false },
    );
    assert.deepEqual(
      { done: statesTel.recentTools[1].done, failed: statesTel.recentTools[1].failed },
      { done: true, failed: true },
    );

    // Heartbeat includes compact lastToolSummary and 📦 上下文 above 200k
    const hb = formatTurnHeartbeatText({
      startedAt: now - 120_000,
      lastEventAt: now - 40_000,
      transcriptTelemetry: tel,
      now,
      minSilenceMs: 15_000,
    });
    assert.ok(hb.includes('最近工具 `read_file`（demo_assets/slide1.png）'));
    assert.ok(hb.includes('📦 上下文 474.0k'));

    // collectRunningTasksSnapshot prefers fresher transcript tool over stale run.lastActivityLabel & handles aborting
    const activeRuns = new Map([
      ['oc_daemon_fresher', {
        controller: new AbortController(),
        promptPreview: 'daemon run',
        startedAt: now - 120_000,
        lastEventAt: now - 60_000,
        lastActivityLabel: '⚙️ run_command(后台)',
        cwd: env.workDir,
        conversationId: convId,
      }],
      ['oc_aborting', {
        controller: { abort() {}, signal: { aborted: true } },
        promptPreview: 'stopping task',
        startedAt: now - 50_000,
        lastEventAt: now - 5_000,
        lastActivityLabel: '🔧 run_command',
        cwd: env.workDir,
        conversationId: '',
      }],
    ]);
    const snapshot = collectRunningTasksSnapshot({ activeRuns, sessionPool: null, state: { chats: {} }, now });
    const daemonItem = snapshot.find((x) => x.runKey === 'oc_daemon_fresher');
    const abortItem = snapshot.find((x) => x.runKey === 'oc_aborting');
    assert.ok(daemonItem.activityHint.includes('read_file'));
    assert.ok(!daemonItem.activityHint.includes('后台'));
    assert.equal(daemonItem.contextTokens, 474000);
    assert.equal(abortItem.isAborting, true);
    assert.equal(abortItem.statusLabel, '🛑 正在中止...');

    const card = buildRunningTasksCard({ items: snapshot, currentRunKey: 'oc_daemon_fresher', maxConcurrent: 4, totalQueued: 0 });
    const psCardJson = JSON.stringify(card);
    assert.ok(psCardJson.includes('📦 `474k`（建议结束后 `/compact`）'));
    assert.ok(psCardJson.includes('🛑 中止 #1'));
    assert.ok(!psCardJson.includes('🛑 中止 #2'));
  });

  it('runs official agy /compact checkpoint in-place, guards plan mode, and preserves conversationId', async () => {
    assert.equal(isSlashCommandPrintPrompt('/compact'), true);
    assert.equal(isSlashCommandPrintPrompt('/compact 保留待办'), true);
    assert.equal(isSlashCommandPrintPrompt('[agy] /compact'), true);
    assert.equal(isSlashCommandPrintPrompt('hello'), false);
    assert.equal(isSlashCommandPrintPrompt(`/compact ${'x'.repeat(4005)}`), false);

    const convId = 'conv-to-compact';
    const transcriptDir = path.join(env.geminiDir, 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(transcriptDir, { recursive: true });
    fs.writeFileSync(
      path.join(transcriptDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 1,
          type: 'USER_INPUT',
          created_at: '2026-12-06T04:40:00+08:00',
          content: '<USER_REQUEST>\n检查文章数据对比图\n</USER_REQUEST>',
        }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-06T04:41:00+08:00',
          input_tokens: 4500,
          cache_read_tokens: 435500,
          content: '已将第 1 节口径和 2 张对比图全部修正通过 lint_draft 检查。',
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const argvLog = path.join(env.root, 'compact-argv.log');
    const fakeScript = `
import fs from 'node:fs';
const args = process.argv.slice(2);
const pIdx = args.indexOf('-p');
const isPrint = pIdx >= 0;
let stdinText = '';
if (!isPrint) stdinText = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify({ args, stdinText }) + '\\n');
if (isPrint && String(args[pIdx + 1] || '').startsWith('/compact')) {
  console.log(JSON.stringify({ event: 'init', conversation_id: ${JSON.stringify(convId)}, init: { expanded_commands: [{ name: 'compact', type: 'system' }] } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 3, step_type: 'checkpoint', state: 'DONE' } }));
  console.log(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: ${JSON.stringify(convId)},
      status: 'SUCCESS',
      response: '',
      duration_seconds: 2.1,
      usage: { input_tokens: 440000, output_tokens: 320, total_tokens: 440320 },
    },
  }));
} else {
  console.log(JSON.stringify({ event: 'init', conversation_id: ${JSON.stringify(convId)} }));
  console.log(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: ${JSON.stringify(convId)},
      status: 'SUCCESS',
      response: '已在原会话 Checkpoint 后继续处理',
      duration_seconds: 1.0,
      usage: { input_tokens: 18500, output_tokens: 40, total_tokens: 18540 },
    },
  }));
}
`;
    const fakeBin = createFakeAgyBin(env.root, fakeScript);
    const cfg = loadConfig();
    cfg.agy.bin = fakeBin;
    cfg.agy.warmSessionPool = false;
    saveConfig(cfg);
    saveState({
      chats: {
        oc_compact_empty: {
          conversationId: '',
          cwd: env.workDir,
          mode: 'accept-edits',
          recentConversations: [],
        },
        oc_compact_active: {
          conversationId: convId,
          cwd: env.workDir,
          mode: 'plan',
          persistentSession: false,
          recentConversations: [{ id: convId, summary: '文章数据对比图检查', cwd: env.workDir, updatedAt: Date.now() }],
        },
      },
      lastP2pChatByOpenId: { ou_test_owner: 'oc_compact_active' },
    });

    const { client, calls } = createMockFeishuClient();
    const activeRuns = new Map();
    const chatQueues = new Map();
    const lastTaskByChat = new Map();
    const runner = createTaskRunner({ client, activeRuns, chatQueues, lastTaskByChat });
    activeRunners.push(runner);

    // 1. Empty conversation -> no agy spawn, clean info card
    await runner.executePrompt({
      text: '/compact',
      displayPreview: '/compact',
      chatId: 'oc_compact_empty',
      openId: 'ou_test_owner',
      messageId: 'om_cmp_empty',
      sessionKey: 'oc_compact_empty',
      config: loadConfig(),
    });
    assert.equal(fs.existsSync(argvLog), false, 'Empty conversation must not spawn agy');
    const emptyJson = JSON.stringify(calls.repliedCards.at(-1)?.card || {});
    assert.ok(emptyJson.includes('当前暂无可压缩的会话'));

    // 2. Active conversation (in plan mode) -> spawns official `agy -p "/compact ..."` in `auto` mode and compacts in-place
    await runner.executePrompt({
      text: '[agy] /compact 保留文章路径',
      displayPreview: '/compact 保留文章路径',
      chatId: 'oc_compact_active',
      openId: 'ou_test_owner',
      messageId: 'om_cmp_run',
      sessionKey: 'oc_compact_active',
      config: loadConfig(),
    });
    assert.equal(fs.existsSync(argvLog), true, 'Official /compact must invoke agy');
    const invocations = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(invocations.length, 1);
    const compactArgs = invocations[0].args;
    assert.equal(compactArgs[compactArgs.indexOf('-p') + 1], '/compact 保留文章路径');
    assert.equal(compactArgs[compactArgs.indexOf('--conversation') + 1], convId);
    assert.equal(compactArgs[compactArgs.indexOf('--mode') + 1], 'auto', 'Must override plan mode so agy expands /compact instead of /plan');
    assert.equal(invocations[0].stdinText, '', 'Official /compact must use -p print mode instead of stdin');

    const compactCard = calls.cardkitUpdates.at(-1)?.card || {};
    const compactJson = JSON.stringify(compactCard);
    assert.equal(compactCard.header?.template, 'green');
    assert.ok(compactJson.includes('🗜️ 上下文已压缩（官方 Checkpoint）'));
    assert.ok(compactJson.includes('440.0k'));
    assert.ok(compactJson.includes('保留文章路径'));
    assert.equal(compactJson.includes('建议 /compact'), false, 'Should suppress stale pre-compact warning on compact completion card');

    const compactedState = loadState().chats.oc_compact_active;
    assert.equal(compactedState.conversationId, convId, 'Official /compact must preserve the same conversationId in-place');
    assert.equal(compactedState.mode, 'plan', 'Must not mutate stored chat mode');
    assert.equal(compactedState.pendingHandoff, null);
    assert.equal(compactedState.recentConversations.find((c) => c.id === convId)?.summary, '文章数据对比图检查');

    // 3. Next user message continues directly in the SAME conversationId
    await runner.executePrompt({
      text: '继续微调标题',
      displayPreview: '继续微调标题',
      chatId: 'oc_compact_active',
      openId: 'ou_test_owner',
      messageId: 'om_cmp_next',
      sessionKey: 'oc_compact_active',
      config: loadConfig(),
    });
    const allInvocations = fs.readFileSync(argvLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(allInvocations.length, 2);
    assert.equal(allInvocations[1].args[allInvocations[1].args.indexOf('--conversation') + 1], convId);
    assert.equal(allInvocations[1].args[allInvocations[1].args.indexOf('--mode') + 1], 'plan');
    assert.ok(allInvocations[1].stdinText.includes('继续微调标题'));
    assert.equal(allInvocations[1].stdinText.includes('上下文压缩接力摘要'), false);
  });

  it('reuses warm sessionPool process for ordinary chats when warmSessionPool is enabled', async () => {
    const pidLog = path.join(env.root, 'warm-pids.log');
    const warmScript = `
import fs from 'node:fs';
import readline from 'node:readline';
const args = process.argv.slice(2);
const pIdx = args.indexOf('-p');
if (pIdx >= 0) {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-warm-pool', init: { expanded_commands: [{ name: 'compact', type: 'system' }] } }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 5, step_type: 'checkpoint', state: 'DONE' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-warm-pool', status: 'SUCCESS', response: '', duration_seconds: 0.3 } }));
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  const text = String(msg?.message?.content || '');
  fs.appendFileSync(${JSON.stringify(pidLog)}, String(process.pid) + '\\n');
  console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-warm-pool' }));
  console.log(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conv-warm-pool',
      status: 'SUCCESS',
      response: 'warm reply: ' + text,
      duration_seconds: 0.2,
      usage: { input_tokens: 16000, output_tokens: 20, total_tokens: 16020 },
    },
  }));
});
`;
    const warmBin = createFakeAgyBin(env.root, warmScript);
    const baseCfg = loadConfig();
    const warmCfg = { ...baseCfg, agy: { ...baseCfg.agy, bin: warmBin, warmSessionPool: true } };
    saveState({
      chats: {
        oc_warm_1: {
          conversationId: '',
          cwd: env.workDir,
          mode: 'auto',
          persistentSession: false,
          recentConversations: [],
        },
      },
      lastP2pChatByOpenId: { ou_test_owner: 'oc_warm_1' },
    });

    const { client, calls } = createMockFeishuClient();
    const runner = createTaskRunner({
      client,
      activeRuns: new Map(),
      chatQueues: new Map(),
      lastTaskByChat: new Map(),
    });
    activeRunners.push(runner);

    await runner.executePrompt({
      text: '你好',
      displayPreview: '你好',
      chatId: 'oc_warm_1',
      openId: 'ou_test_owner',
      messageId: 'om_warm_1',
      sessionKey: 'oc_warm_1',
      config: warmCfg,
    });
    await runner.executePrompt({
      text: '继续',
      displayPreview: '继续',
      chatId: 'oc_warm_1',
      openId: 'ou_test_owner',
      messageId: 'om_warm_2',
      sessionKey: 'oc_warm_1',
      config: warmCfg,
    });

    const pids = fs.readFileSync(pidLog, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    assert.equal(pids.length, 2);
    assert.equal(pids[0], pids[1], 'Ordinary chat turns must reuse the same warm pool PID');
    assert.equal(runner.hasPersistentSession('oc_warm_1'), true);

    const turn2CardJson = JSON.stringify(calls.cardkitUpdates.at(-1)?.card || {});
    assert.ok(turn2CardJson.includes("<text_tag color='wathet'>⚡ 热池</text_tag>"));
    assert.equal(turn2CardJson.includes('🔌 释放保活'), false);

    // /compact releases the warm process cleanly
    await runner.executePrompt({
      text: '/compact',
      displayPreview: '/compact',
      chatId: 'oc_warm_1',
      openId: 'ou_test_owner',
      messageId: 'om_warm_compact',
      sessionKey: 'oc_warm_1',
      config: warmCfg,
    });
    assert.equal(runner.hasPersistentSession('oc_warm_1'), false);
  });

  it('tracks per-turn Token consumption separately from cumulative conversation result.usage and formats M units', async () => {
    assert.equal(formatTokenCount(14_501_500), '14.5M');

    const acc = createTurnUsageAccumulator();
    recordStepUsage(acc, { input_tokens: 2000, output_tokens: 400, total_tokens: 2400 }, 10);
    recordStepUsage(acc, { input_tokens: 2000, output_tokens: 400, total_tokens: 2400 }, 10);
    recordStepUsage(acc, { input_tokens: 2500, output_tokens: 800, total_tokens: 3300 }, 12);
    assert.equal(acc.steps, 2);
    assert.equal(formatUsageSummary(acc), 'Token 5.7k (4.5k→1.2k)');

    const fakeScript = `
import fs from 'node:fs';
fs.readFileSync(0, 'utf8');
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-turn-usage' }));
console.log(JSON.stringify({
  event: 'step_update',
  step_update: {
    step_index: 1817,
    step_type: 'agent_response',
    state: 'DONE',
    text_delta: '已修改完成',
    usage: { input_tokens: 4500, cache_read_tokens: 420000, output_tokens: 1200, total_tokens: 5700 },
  },
}));
console.log(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: 'conv-turn-usage',
    status: 'SUCCESS',
    response: '已修改完成',
    usage: { input_tokens: 14137200, cache_read_tokens: 150814100, output_tokens: 364200, total_tokens: 14501500 },
  },
}));
`;
    const fakeBin = createFakeAgyBin(env.root, fakeScript);
    const cfg = loadConfig();
    cfg.agy.bin = fakeBin;
    saveConfig(cfg);
    saveState({
      chats: {
        oc_turn_usage: {
          conversationId: 'conv-turn-usage',
          cwd: env.workDir,
          mode: 'full',
          recentConversations: [],
        },
      },
      lastP2pChatByOpenId: { ou_test_owner: 'oc_turn_usage' },
    });

    const { client, calls } = createMockFeishuClient();
    const runner = createTaskRunner({
      client,
      activeRuns: new Map(),
      chatQueues: new Map(),
      lastTaskByChat: new Map(),
    });
    activeRunners.push(runner);

    await runner.executePrompt({
      text: '修改一下',
      displayPreview: '修改一下',
      chatId: 'oc_turn_usage',
      openId: 'ou_test_owner',
      messageId: 'om_turn_usage_1',
      sessionKey: 'oc_turn_usage',
      config: loadConfig(),
    });

    const doneJson = JSON.stringify(calls.cardkitUpdates.at(-1)?.card || {});
    assert.ok(doneJson.includes("<text_tag color='orange'>📦 上下文 424.5k</text_tag>"), `Expected per-step context pill, got: ${doneJson}`);
    assert.ok(doneJson.includes('出1.2k (缓存99%)'), `Expected compact cache-aware usage meta, got: ${doneJson}`);
    assert.equal(doneJson.includes('14501.5k'), false);
    assert.equal(doneJson.includes('14.5M'), false);
  });

  it('renders Style 1 native text_tag pill footers, short model names, >60s durations, cache %, and HTML-safe escaping', () => {
    assert.equal(formatShortModelName('gemini-4-neon-high'), 'Neon-High');
    assert.equal(formatShortModelName('gemini-4-carbon'), 'Carbon');
    assert.equal(formatShortModelName('gemini-helium'), 'Helium');
    assert.equal(formatShortModelName('gemini-pro-orchestrator-neon'), 'Orch-Neon');
    assert.equal(formatShortModelName('gemini-pro-orchestrator'), 'Orchestrator');
    assert.equal(formatShortModelName('claude-opus-5-5-high'), 'Opus-5.5-High');
    assert.equal(formatShortModelName('gpt-5.2'), 'GPT-5.2');
    assert.equal(formatShortModelName('default'), '');

    assert.equal(formatTurnDuration(30_200), '30.2s');
    assert.equal(formatTurnDuration(125_000), '2m 5s');

    // Large context pill deduplicates input and highlights output + cache hit %
    assert.equal(
      formatCompactTurnUsage({ input_tokens: 415_700, output_tokens: 1_200, cache_read_tokens: 411_000, total_tokens: 416_900 }, { contextTokens: 415_500, hasContextPill: true }),
      '出1.2k (缓存99%)',
    );
    // Normal context retains compact input->output
    assert.equal(
      formatCompactTurnUsage({ input_tokens: 4_500, output_tokens: 1_200, cache_read_tokens: 0 }, { contextTokens: 4_500, hasContextPill: false }),
      '4.5k→1.2k',
    );

    const richFooter = buildTurnFooter({
      elapsedMs: 30_200,
      toolsCount: 3,
      usage: { input_tokens: 415_700, output_tokens: 1_200, cache_read_tokens: 411_000, total_tokens: 416_900 },
      contextTokens: 520_000,
      engine: 'acp',
      model: 'gemini-4-neon-high',
      effort: 'high',
      modeText: 'full(余18m)',
      cwd: '/tmp/feishu-remote',
      conversationId: 'conv1234abcd',
    });
    const rendered = renderFooterMarkdown(richFooter);
    assert.ok(rendered.includes("<text_tag color='blue'>⚡ ACP</text_tag>"));
    assert.ok(rendered.includes("<text_tag color='red'>⚠️ 上下文 520.0k</text_tag>"));
    assert.ok(rendered.includes("<text_tag color='neutral'>⏱️ 30.2s</text_tag>"));
    assert.ok(rendered.includes("<text_tag color='neutral'>🔧 3次</text_tag>"));
    assert.ok(rendered.includes("<font color='grey'>Neon-High · full(余18m) · 出1.2k (缓存99%) · feishu-remote · conv1234</font>"));

    // Unknown tag colors fall back to neutral and raw angle brackets are escaped
    const escaped = renderFooterMarkdown({ tags: [{ color: 'evil', text: '<script>' }], meta: 'a < b > c' });
    assert.equal(escaped, "<text_tag color='neutral'>&lt;script&gt;</text_tag>\n<font color='grey'>a &lt; b &gt; c</font>");
  });

  it('surfaces explicit timeout card instead of SIGTERM stderr error: interrupted, and defers timeout while schedule is active', async () => {
    assert.equal(isAsyncWorkflowPrompt('没事，你帮我盯一下吧，晚上 如果跑 failed 了，帮我 debug 一下是什么问题？'), true);

    const fakeScript = `
import readline from 'node:readline';
process.on('SIGTERM', () => {
  process.stderr.write('error: interrupted\\n');
  process.exit(1);
});
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  const text = String(msg?.message?.content || '');
  console.log(JSON.stringify({ event: 'init', conversation_id: text.includes('sched') ? 'conv-sched-defer' : 'conv-timeout-msg' }));
  if (text.includes('sched')) {
    console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'tool', state: 'ACTIVE', tool_name: 'schedule', tool_info: { name: 'schedule', parameters: { CronExpression: '15 * * * *' } } } }));
    setTimeout(() => {
      console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-sched-defer', status: 'SUCCESS', response: 'overnight watch completed', duration_seconds: 1.4 } }));
    }, 1400);
  }
  // otherwise hang until SIGTERM timeout
});
`;
    const fakeBin = createFakeAgyBin(env.root, fakeScript);
    const baseCfg = loadConfig();
    const shortCfg = { ...baseCfg, agy: { ...baseCfg.agy, bin: fakeBin, engine: 'stream-json', warmSessionPool: true, timeoutSeconds: 1 } };
    saveState({
      chats: {
        oc_timeout_ui: { conversationId: '', cwd: env.workDir, mode: 'full', recentConversations: [] },
        oc_sched_defer: { conversationId: '', cwd: env.workDir, mode: 'full', recentConversations: [] },
      },
      lastP2pChatByOpenId: { ou_test_owner: 'oc_timeout_ui' },
    });

    const { client, calls } = createMockFeishuClient();
    const runner = createTaskRunner({
      client,
      activeRuns: new Map(),
      chatQueues: new Map(),
      lastTaskByChat: new Map(),
    });
    activeRunners.push(runner);

    // 1. Plain hung turn times out -> orange ⏱️ 执行超时 card + ♾️ 本会话不限时 button (NOT masked by error: interrupted)
    await runner.executePrompt({
      text: 'hang forever',
      displayPreview: 'hang forever',
      chatId: 'oc_timeout_ui',
      openId: 'ou_test_owner',
      messageId: 'om_to_1',
      sessionKey: 'oc_timeout_ui',
      config: shortCfg,
    });
    const toCard = calls.cardkitUpdates.at(-1)?.card || {};
    const toJson = JSON.stringify(toCard);
    assert.equal(toCard.header?.template, 'orange');
    assert.ok(toCard.header?.title?.content?.includes('执行超时'));
    assert.ok(toJson.includes('Turn timed out after 1s'));
    assert.equal(toJson.includes('error: interrupted'), false, 'Timeout card must not be masked by SIGTERM stderr error: interrupted');
    assert.ok(toJson.includes('♾️ 本会话不限时'));
    assert.ok(toJson.includes('"cmd":"timeout_set"'));

    // 2. Turn that invokes schedule defers timeout past 250ms and succeeds at 450ms
    await runner.executePrompt({
      text: 'run sched watch',
      displayPreview: 'run sched watch',
      chatId: 'oc_sched_defer',
      openId: 'ou_test_owner',
      messageId: 'om_to_2',
      sessionKey: 'oc_sched_defer',
      config: shortCfg,
    });
    const schedCard = calls.cardkitUpdates.at(-1)?.card || {};
    const schedJson = JSON.stringify(schedCard);
    assert.ok(schedJson.includes('overnight watch completed'), `Expected deferred schedule turn to complete, got: ${schedJson}`);
    assert.equal(schedCard.header?.title?.content?.includes('执行超时'), false);
  });

  it('inserts timestamped dividers across multi-step schedule wakeups, routes natural-language watch prompts to async pool, and hints parallel topics when queued behind schedule', async () => {
    const { formatStreamStepSeparator } = await import('../scripts/lib/task-runner.mjs');
    const { buildQueuedCard } = await import('../scripts/lib/feishu-cards.mjs');

    // Trailing single newline must still receive clean paragraph break
    const shortSep = formatStreamStepSeparator({ prevText: '任务 #101 已提交。\n', gapMs: 5_000, now: new Date(2026, 11, 24, 18, 22).getTime() });
    assert.equal(shortSep.insertedTimeDivider, false);
    assert.equal(shortSep.text, '任务 #101 已提交。\n\n');

    // Long gap (>=30s, e.g. schedule wakeup) inserts clean horizontal rule + HH:MM timestamp header
    const longSep = formatStreamStepSeparator({ prevText: '任务 #101 已提交。\n', gapMs: 360_000, now: new Date(2026, 11, 24, 18, 22).getTime() });
    assert.equal(longSep.insertedTimeDivider, true);
    assert.equal(longSep.text, '任务 #101 已提交。\n\n---\n🕒 **18:22 进展更新**\n\n');

    // Natural-language build/log watch prompts route to async sessionPool so same-topic stays non-blocking
    assert.equal(isAsyncWorkflowPrompt('5分钟后复查一下 log 和构建状态'), true);
    assert.equal(isAsyncWorkflowPrompt('帮我盯着这个构建跑完'), true);
    assert.equal(isAsyncWorkflowPrompt('定时复查回归测试进度'), true);
    assert.equal(isAsyncWorkflowPrompt('帮我修一下这个 bug'), false);

    // Queued card behind a schedule turn explains how to run in parallel via a new topic
    const qCard = buildQueuedCard({ position: 1, queueId: 'q-1', promptPreview: '顺便查一下另一个日志', runningPreview: 'CI 构建定时巡检', isScheduleWait: true });
    const qMd = qCard.body.elements[0].content;
    assert.ok(qMd.includes('另开一个新话题楼'), `Expected parallel new-topic hint, got: ${qMd}`);

    // summarizeToolParameters must format call_mcp_tool cleanly and never emit [object Object]
    const { summarizeToolParameters } = await import('../scripts/lib/agy-runner.mjs');
    const mcpSum = summarizeToolParameters('call_mcp_tool', { Arguments: { app: 'VNC Viewer', text: 'ls' }, ServerName: 'mac-control_peekaboo', ToolName: 'paste' });
    assert.equal(mcpSum, 'mac-control_peekaboo:paste (VNC Viewer)');
    assert.equal(mcpSum.includes('[object Object]'), false);
    const objSum = summarizeToolParameters('custom_tool', { Arguments: { nested: true } });
    assert.equal(objSum.includes('[object Object]'), false);

    // Active schedule tool renders friendly timer-waiting heartbeat instead of raw "(702s)"
    const schedHb = formatTurnHeartbeatText({
      startedAt: 1_000_000,
      lastEventAt: 1_000_000 + 123_000,
      now: 1_000_000 + 825_000,
      toolEntries: [{ toolName: 'schedule', summary: 'Check nightly build job', done: false, startedAt: 1_000_000 + 123_000 }],
    });
    assert.ok(schedHb.includes('⏰ 等待定时唤醒（已等 11m 42s）'), `Expected friendly schedule wait heartbeat, got: ${schedHb}`);
  });
});
