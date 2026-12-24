import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { summarizeToolParameters } from '../scripts/lib/agy-runner.mjs';
import { buildModelsCard, buildSessionsCard } from '../scripts/lib/bridge-helpers.mjs';
import {
  buildGoalBoardCard,
  buildPlanBoardCard,
  buildScheduleBoardCard,
  buildSwarmBoardCard,
  collectRunningTasksSnapshot,
  inspectCommandBoardTelemetry,
} from '../scripts/lib/command-boards.mjs';
import {
  buildAgySkillsCard,
  buildControlPanelCard,
  buildDesktopSessionsCard,
  buildDirsCard,
  buildEffortCard,
  buildGitStatusCard,
  buildNewSessionCard,
  buildNotifyCard,
  buildOpsCard,
  buildPanelHelpCard,
  buildPluginUpdateCard,
  buildQueueListCard,
  buildQueuedCard,
  buildRunningTasksCard,
  buildScopesCard,
  buildSystemSettingsCard,
  buildTimeoutCard,
  buildUsageCard,
} from '../scripts/lib/feishu-cards.mjs';
import {
  buildTurnFooter,
  formatStreamStepSeparator,
  formatToolStatusMarkdown,
  formatTurnHeartbeatText,
} from '../scripts/lib/task-runner.mjs';
import { handleSlashCommand } from '../scripts/lib/slash-commands.mjs';

const REAL_AGY_MODELS_SAMPLE = [
  'gemini-4-neon-high\tGemini Neon (High)',
  'gemini-4-neon-xhigh\tGemini Neon (XHigh)',
  'gemini-4-neon-medium\tGemini Neon (Medium)',
  'gemini-4-neon-low\tGemini Neon (Low)',
  'gemini-4-carbon-medium\tGemini Carbon (Medium)',
  'gemini-4-carbon-high\tGemini Carbon (High)',
  'gemini-4-carbon-low\tGemini Carbon (Low)',
  'gemini-helium-high\tGemini Helium (High)',
  'gemini-helium-xhigh\tGemini Helium (XHigh)',
  'gemini-helium-medium\tGemini Helium (Medium)',
  'gemini-helium-low\tGemini Helium (Low)',
  'gemini-4-hydrogen-high\tGemini Hydrogen (High)',
  'gemini-4-hydrogen-xhigh\tGemini Hydrogen (XHigh)',
  'gemini-4-hydrogen-medium\tGemini Hydrogen (Medium)',
  'gemini-4-hydrogen-low\tGemini Hydrogen (Low)',
  'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
  'gemini-pro-orchestrator\tOrchestrator (Carbon)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
  'claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)',
  'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
  'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
];

function collectCardTextAndRows(card) {
  const texts = [];
  const rows = [];
  const title = card?.header?.title?.content;
  if (title) texts.push(String(title));
  const walk = (els) => {
    if (!Array.isArray(els)) return;
    for (const el of els) {
      if (!el || typeof el !== 'object') continue;
      if (el.tag === 'markdown' && typeof el.content === 'string') texts.push(el.content);
      if (el.tag === 'div' && typeof el.text?.content === 'string') texts.push(el.text.content);
      if (el.tag === 'note' && Array.isArray(el.elements)) {
        for (const n of el.elements) if (typeof n?.content === 'string') texts.push(n.content);
      }
      if (el.tag === 'column_set' && Array.isArray(el.columns)) {
        const rowBtns = [];
        for (const col of el.columns) {
          for (const ce of col?.elements || []) {
            if (ce?.tag === 'button') {
              const lbl = String(ce?.text?.content || '');
              rowBtns.push(lbl);
              texts.push(lbl);
            }
          }
        }
        if (rowBtns.length) rows.push(rowBtns);
      }
      if (Array.isArray(el.elements)) walk(el.elements);
    }
  };
  walk(card?.body?.elements);
  return { texts, rows };
}

function assertCleanFeishuCard(name, card, { maxCols = 4, allowExplicitTimeoutSeconds = false } = {}) {
  const { texts, rows } = collectCardTextAndRows(card);
  assert.ok(texts.length > 0, `${name}: card should contain readable text`);
  for (const row of rows) {
    assert.ok(row.length <= maxCols, `${name}: button row has ${row.length} cols (> ${maxCols}): ${row.join(' | ')}`);
    for (const lbl of row) assert.ok(lbl.trim().length > 0, `${name}: button label must not be empty`);
  }
  const full = texts.join('\n');
  assert.doesNotMatch(full, /\[object Object\]/, `${name}: leaked [object Object]`);
  assert.doesNotMatch(full, /(?:^|[\s=:(`])undefined(?:$|[\s,.)`])/, `${name}: leaked undefined`);
  assert.doesNotMatch(full, /(?:^|[\s=:(`])NaN(?:$|[\s,.)`])/, `${name}: leaked NaN`);
  // Check raw >=60s durations (strip explicit "N 分钟（Ns）" or "超时 `120s`" approval config hints when allowed)
  const sanitized = allowExplicitTimeoutSeconds
    ? full.replace(/\d+\s*分钟（\d+s）/g, '').replace(/超时\s*`\d+s`/g, '').replace(/`\d+s`/g, (m) => (m === '`120s`' ? '' : m))
    : full;
  assert.doesNotMatch(sanitized, /\b(?:[6-9]\d|\d{3,})(?:\.\d+)?s\b/, `${name}: leaked raw >=60s duration in:\n${full}`);
}

describe('Golden replay & Feishu card rendering quality audit', () => {
  it('replays real tool payloads without [object Object], noisy control flags, or raw large seconds', () => {
    // 1. call_mcp_tool with nested object AND JSON-stringified Arguments
    const s1 = summarizeToolParameters('call_mcp_tool', {
      ServerName: 'mac-control_peekaboo',
      ToolName: 'paste',
      Arguments: { app: 'VNC Viewer', text: 'ls -la' },
    });
    assert.equal(s1, 'mac-control_peekaboo:paste (VNC Viewer)');

    const s2 = summarizeToolParameters('call_mcp_tool', {
      ServerName: 'mac-control_native',
      ToolName: 'bg_input',
      Arguments: JSON.stringify({ toolSummary: 'Send command to remote terminal', app: 'VNC Viewer', action: 'type' }),
    });
    assert.equal(s2, 'mac-control_native:bg_input (Send command to remote terminal)');

    // 2. Direct MCP tools prioritize toolSummary instead of noisy format=jpeg / action_speed=fast
    const s3 = summarizeToolParameters('mcp_mac-control_native_capture', {
      format: 'jpeg',
      ocr_only: true,
      toolSummary: 'Capture remote terminal OCR',
    });
    assert.equal(s3, 'Capture remote terminal OCR');

    const s4 = summarizeToolParameters('mcp_mac-control_native_batch', {
      action_speed: 'fast',
      steps: [{ tool: 'smart_click', args: { query: 'Run' } }],
      toolSummary: 'Click Run button',
    });
    assert.equal(s4, 'Click Run button');

    // Even without toolSummary, noisy flags like format=jpeg / action_speed=fast must not leak
    const s5 = summarizeToolParameters('mcp_mac-control_native_capture', { format: 'jpeg', observe: true });
    assert.equal(s5, 'mcp_mac-control_native_capture');

    // 3. update_steps & ask_question produce human-readable summaries
    const s6 = summarizeToolParameters('update_steps', {
      steps: [
        { title: 'Audit transcripts', status: 'done' },
        { title: 'Fix card rendering', status: 'in_progress' },
      ],
    });
    assert.equal(s6, '1/2 · Fix card rendering');

    const s7 = summarizeToolParameters('ask_question', {
      questions: [{ question: 'Should we reload the bridge now?', options: ['Yes', 'Later'] }],
    });
    assert.equal(s7, 'Should we reload the bridge now?');

    // 4. Status markdown & heartbeat format long durations cleanly (no 702s / 900.0s)
    const statusMd = formatToolStatusMarkdown({
      cwd: '/tmp/workspace',
      mode: 'full',
      heartbeatText: formatTurnHeartbeatText({
        startedAt: 1_000,
        lastEventAt: 1_000,
        now: 703_000,
        toolEntries: [{ toolName: 'schedule', summary: 'Check build progress', done: false, daemon: false, startedAt: 1_000 }],
      }),
      toolEntries: [
        { toolName: 'call_mcp_tool', summary: s1, done: true, durationSeconds: 20.0 },
        { toolName: 'schedule', summary: 'Check build progress', done: true, durationSeconds: 900.0 },
        { toolName: 'schedule', summary: 'Next check in 12m', done: false, daemon: false },
      ],
    });
    assert.match(statusMd, /⏰ 等待定时唤醒（已等 11m 42s）/);
    assert.match(statusMd, /\(15m\)/);
    assert.match(statusMd, /⏰ `schedule`.*\(定时等待中\)/);
    assert.doesNotMatch(statusMd, /\[object Object\]|\b(?:702|900)(?:\.\d+)?s\b/);

    // 5. Heartbeat transcript diskSec >= 60s uses compact duration
    const diskHb = formatTurnHeartbeatText({
      startedAt: 1_000,
      lastEventAt: 1_000,
      now: 200_000,
      transcriptTelemetry: { lastEntryAtMs: 75_000, lastStepIndex: 4, lastToolName: 'run_command', lastToolSummary: 'npm test', lastContextTokens: 0, steps: [] },
    });
    assert.match(diskHb, /2m 5s 前/);
    assert.doesNotMatch(diskHb, /\b125s\b/);
  });

  it('replays real 23-line agy models output and audits all major Feishu cards for formatting defects', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-card-audit-'));
    const prevGemini = process.env.ANTIGRAVITY_GEMINI_ROOT;
    const prevCfgDir = process.env.FEISHU_REMOTE_CONFIG_DIR;
    process.env.ANTIGRAVITY_GEMINI_ROOT = tmpRoot;
    process.env.FEISHU_REMOTE_CONFIG_DIR = path.join(tmpRoot, 'cfg');
    try {
      // Seed a realistic transcript with 720s timer & call_mcp_tool
      const convId = 'conv-audit-01';
      const logDir = path.join(tmpRoot, 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const now = Date.now();
      const createdIso = new Date(now - 10_000).toISOString();
      fs.writeFileSync(path.join(logDir, 'transcript.jsonl'), [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: createdIso,
          tool_calls: [
            {
              name: 'call_mcp_tool',
              args: {
                ServerName: JSON.stringify('mac-control_native'),
                ToolName: JSON.stringify('bg_input'),
                Arguments: JSON.stringify({ app: 'VNC Viewer', action: 'type' }),
              },
            },
            {
              name: 'schedule',
              args: { DurationSeconds: '720', Prompt: JSON.stringify('Check build status in 12m') },
            },
          ],
        }),
      ].join('\n'));

      const tel = inspectCommandBoardTelemetry(convId, { now });
      const config = { agy: { defaultCwd: tmpRoot, defaultMode: 'auto', defaultModel: '', defaultEffort: '', timeoutSeconds: 3600, maxConcurrentRuns: 4, favoriteDirs: [tmpRoot] }, security: { riskyCommandApproval: 'on', approvalTimeoutSeconds: 120 }, notifications: { stopNotifyMode: 'away', awayIdleSeconds: 120 } };
      const chatState = { cwd: tmpRoot, mode: 'auto', model: 'gemini-4-neon', effort: 'high', conversationId: convId, recentConversations: [{ id: convId, summary: 'Audit check', updatedAt: createdIso, cwd: tmpRoot }] };
      const activeRuns = new Map([['oc_test', { conversationId: convId, cwd: tmpRoot, startedAt: now - 702_000, lastEventAt: now - 145_000, promptPreview: 'Watch build pipeline' }]]);
      const sessionPool = { listSessions: () => [{ runKey: 'oc_parked', conversationId: convId, cwd: tmpRoot, pid: 12345, startedAt: now - 720_000, lastActiveAt: now - 125_000, asyncActive: false }] };
      const snapItems = collectRunningTasksSnapshot({ activeRuns, sessionPool, state: { chats: { oc_test: chatState, oc_parked: chatState } }, now });

      // Models card from real 23-line agy models output
      const modelsCard = buildModelsCard(REAL_AGY_MODELS_SAMPLE, 'gemini-4-neon', 'high');
      assertCleanFeishuCard('buildModelsCard', modelsCard, { maxCols: 2 });
      assert.doesNotMatch(JSON.stringify(modelsCard), /点上方/);
      assert.match(JSON.stringify(modelsCard), /点下方/);
      assert.match(JSON.stringify(modelsCard), /Claude Opus 5\.5/);
      assert.match(JSON.stringify(modelsCard), /Claude Sonnet 5\.5/);

      // Audit every major card builder
      const cards = [
        ['buildControlPanelCard', buildControlPanelCard({ chatState, config, isRunning: true, uptimeText: '1h 12m 5s', queueLength: 1 }), true],
        ['buildNewSessionCard', buildNewSessionCard({ chatState, config }), true],
        ['buildSystemSettingsCard', buildSystemSettingsCard({ config, chatState, isRunning: false, uptimeText: '1h 12m 5s', pluginVersion: '1.3.1' }), true],
        ['buildPanelHelpCard', buildPanelHelpCard(), false],
        ['buildAgySkillsCard', buildAgySkillsCard({ skills: [{ name: 'mac-control', description: 'Control macOS' }] }), false],
        ['buildDirsCard', buildDirsCard({ chatState, config }), false],
        ['buildOpsCard', buildOpsCard({ snapshots: [], currentHash: 'd093b565', runningHash: 'c4003b8d' }), false],
        ['buildPluginUpdateCard', buildPluginUpdateCard({ updateInfo: { localVersion: '1.3.0', installType: 'git', branch: 'main', upstreamRef: 'origin/main', behindCount: 0 } }), false],
        ['buildQueuedCard', buildQueuedCard({ position: 1, queueId: 'q1', promptPreview: 'Next task', runningPreview: 'Watch sim', isScheduleWait: true }), false],
        ['buildQueueListCard', buildQueueListCard({ running: { startedAt: now - 702_000, promptPreview: 'Watch sim' }, queue: [{ id: 'q1', payload: { text: 'Next' } }] }), false],
        ['buildScopesCard', buildScopesCard({ scopes: [{ scopeName: 'im:resource' }], granted: [{ scopeName: 'im:resource' }], pending: [] }), false],
        ['buildGitStatusCard', buildGitStatusCard({ cwd: tmpRoot, gitInfo: { isRepo: true, branch: 'main', statusLines: [], commits: ['abc1234 test'] } }), false],
        ['buildEffortCard', buildEffortCard('high'), false],
        ['buildDesktopSessionsCard', buildDesktopSessionsCard({ items: [] }), false],
        ['buildNotifyCard', buildNotifyCard({ config }), true],
        ['buildTimeoutCard', buildTimeoutCard({ chatState, config }), true],
        ['buildUsageCard', buildUsageCard({ snapshot: { fetchedAt: now, groups: [{ key: 'gemini', name: 'Gemini', buckets: [{ window: '5h', remainingFraction: 0.85, remainingPercent: 85, resetAtMs: now + 3_600_000 }] }] }, currentModel: 'gemini-4-neon', now }), false],
        ['buildRunningTasksCard', buildRunningTasksCard({ items: snapItems, currentRunKey: 'oc_test', maxConcurrent: 4, totalQueued: 0 }), false],
        ['buildGoalBoardCard', buildGoalBoardCard({ chatState, config, isRunning: false, telemetry: tel }), true],
        ['buildSwarmBoardCard', buildSwarmBoardCard({ chatState, isRunning: false, telemetry: tel }), false],
        ['buildScheduleBoardCard', buildScheduleBoardCard({ chatState, isRunning: false, telemetry: tel }), false],
        ['buildPlanBoardCard', buildPlanBoardCard({ chatState, config, isRunning: false, telemetry: tel }), false],
        ['buildSessionsCard', buildSessionsCard(chatState, { state: { chats: { oc_test: chatState } }, sessionKey: 'oc_test', scope: 'all' }), false],
      ];

      for (const [name, card, allowTimeout] of cards) {
        assertCleanFeishuCard(name, card, { maxCols: 4, allowExplicitTimeoutSeconds: allowTimeout });
      }

      // Also verify /status slash command card has compact running duration & <= 3 cols per row
      let capturedStatusCard = null;
      const fakeClient = {
        im: {
          v1: {
            message: {
              reply: async ({ data }) => {
                capturedStatusCard = JSON.parse(data.content);
                return { data: { message_id: 'om_status' } };
              },
            },
          },
        },
      };
      await handleSlashCommand(
        {
          client: fakeClient,
          startedAt: now - 3600_000,
          bootCodeHash: 'd093b565',
          activeRuns,
          runner: { getQueueForChat: () => [], totalQueuedCount: () => 0, listPersistentSessions: () => [], acpClient: { getStats: () => ({ running: true, loadedSessions: 1 }) } },
        },
        { text: '/status', chatId: 'oc_test', openId: 'ou_test', messageId: 'om_in', sessionKey: 'oc_test', config },
      );
      assert.ok(capturedStatusCard, '/status should emit a card');
      assertCleanFeishuCard('/status', capturedStatusCard, { maxCols: 3, allowExplicitTimeoutSeconds: true });
      assert.match(JSON.stringify(capturedStatusCard), /11m 42s/);

      // Verify multi-step schedule divider never glues lines together
      const sep = formatStreamStepSeparator({ prevText: '第一轮结果。\n', gapMs: 60_000, now });
      assert.equal(sep.insertedTimeDivider, true);
      assert.match(sep.text, /第一轮结果。\n\n---\n🕒 \*\*\d{2}:\d{2} 进展更新\*\*\n\n$/);

      // Verify turn footer renders clean pills with compact duration
      const footer = buildTurnFooter({ elapsedMs: 702_000, toolsCount: 3, model: 'gemini-4-neon-high', effort: 'high', modeText: 'full', cwd: tmpRoot, conversationId: convId });
      assert.ok(footer.tags.some((t) => t.text === '⏱️ 11m 42s'));
      assert.doesNotMatch(footer.meta, /\[object Object\]|undefined|NaN/);
    } finally {
      if (prevGemini === undefined) delete process.env.ANTIGRAVITY_GEMINI_ROOT;
      else process.env.ANTIGRAVITY_GEMINI_ROOT = prevGemini;
      if (prevCfgDir === undefined) delete process.env.FEISHU_REMOTE_CONFIG_DIR;
      else process.env.FEISHU_REMOTE_CONFIG_DIR = prevCfgDir;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
