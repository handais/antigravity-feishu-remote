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
} from './helpers.mjs';

const env = createTestEnv('feishu-acp-engine-');
const activeRunners = [];

const { loadConfig, loadState, saveConfig, saveState } = await import('../scripts/lib/config.mjs');
const { listAgyModels } = await import('../scripts/lib/agy-runner.mjs');
const { buildAcpPromptBlocks } = await import('../scripts/lib/agy-acp-client.mjs');
const { isAsyncWorkflowPrompt } = await import('../scripts/lib/agy-session-pool.mjs');
const { createTaskRunner } = await import('../scripts/lib/task-runner.mjs');
const { handleSlashCommand } = await import('../scripts/lib/slash-commands.mjs');
const { handleCardAction } = await import('../scripts/lib/card-actions.mjs');
const { discoverLocalSkills, setDisabledPluginsForSkills } = await import('../scripts/lib/feishu-cards.mjs');

function createFakeAcpBin(rootDir, logPath) {
  const script = `
import fs from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logPath)};
const log = (obj) => fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...obj }) + '\\n');

if (args[0] !== 'acp') {
  // Stream-json path (for async /swarm or fallback tests)
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    log({ kind: 'stream_json_turn', content: msg?.message?.content || '' });
    console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-stream-async' }));
    console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-stream-async', status: 'SUCCESS', response: 'stream-json async ok', duration_seconds: 0.1 } }));
  });
} else {
  const sessions = new Map();
  let seq = 0;
  let permSeq = 0;
  const pendingPerm = new Map();

  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.id !== undefined && !msg.method && pendingPerm.has(msg.id)) {
      const fn = pendingPerm.get(msg.id);
      pendingPerm.delete(msg.id);
      fn(msg);
      return;
    }
    const { id, method, params = {} } = msg;
    log({ method, params });

    if (method === 'initialize') {
      send({ jsonrpc: '2.0', id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'FakeACP', version: '1.6.0' } } });
      return;
    }
    if (method === 'session/new' || method === 'session/resume' || method === 'session/load') {
      if (method === 'session/resume' && params.sessionId === 'stale-deleted-conv') {
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'session "stale-deleted-conv" not found' } });
        return;
      }
      if (method === 'session/resume' && params.sessionId === 'needs-load-conv') {
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Failed to read session needs-load-conv; retry, or load it with session/load' } });
        return;
      }
      if ((method === 'session/resume' || method === 'session/load') && params.sessionId === 'unreadable-deleted-conv') {
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Failed to read session unreadable-deleted-conv; retry, or load it with session/load' } });
        return;
      }
      const sid = params.sessionId || ('acp-sess-' + (++seq));
      sessions.set(sid, { mode: 'default', model: 'gemini-4-neon', effort: 'high' });
      send({
        jsonrpc: '2.0',
        id,
        result: {
          sessionId: sid,
          modes: { currentModeId: 'default', availableModes: [{ id: 'default' }, { id: 'auto' }, { id: 'plan' }] },
          configOptions: [
            { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }, { value: 'gemini-4-carbon' }, { value: 'gemini-helium' }] },
            { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
            { id: 'mode', category: 'mode', currentValue: 'default', options: [{ value: 'default' }, { value: 'accept-edits' }, { value: 'auto' }, { value: 'plan' }] },
          ],
        },
      });
      return;
    }
    if (method === 'session/set_config_option') {
      const s = sessions.get(params.sessionId);
      if (s) {
        if (params.configId === 'mode') s.mode = params.value;
        if (params.configId === 'model') s.model = params.value;
        if (params.configId === 'thought_level') s.effort = params.value;
      }
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'session/list') {
      send({ jsonrpc: '2.0', id, result: { sessions: [{ sessionId: 'prewarm-probe-conv', cwd: params.cwd }] } });
      return;
    }
    if (method === 'session/close') {
      sessions.delete(params.sessionId);
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'session/prompt') {
      const sid = params.sessionId;
      const text = String(params.prompt?.[0]?.text || '');
      const s = sessions.get(sid) || { mode: 'auto', model: 'gemini-4-neon', effort: 'high' };

      if (text.startsWith('/compact')) {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 18000, size: 1048576, _meta: { antigravity: { turnUsage: { inputTokens: 2000, outputTokens: 120, cachedReadTokens: 16000, totalTokens: 2120 } } } } } });
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 2000, outputTokens: 120, cachedReadTokens: 16000, totalTokens: 2120 } } });
        return;
      }

      if (text.includes('USE_SCHEDULE')) {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-sched', name: 'schedule', args: { DurationSeconds: 60 }, status: 'in_progress' } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-sched', name: 'schedule', status: 'completed' } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'timer scheduled via acp' } } } });
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 1500, outputTokens: 20, totalTokens: 1520 } } });
        return;
      }

      if (text.includes('NEED_PERM')) {
        const permRpcId = 'perm-' + (++permSeq);
        pendingPerm.set(permRpcId, (reply) => {
          const chosen = reply?.result?.outcome?.optionId || 'reject';
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'run_command', args: { CommandLine: 'echo hello' }, status: 'in_progress' } } });
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', name: 'run_command', status: chosen === 'allow' ? 'completed' : 'denied' } } });
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'perm_outcome=' + chosen } } } });
          send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 3000, outputTokens: 40, totalTokens: 3040 } } });
        });
        send({
          jsonrpc: '2.0',
          id: permRpcId,
          method: 'session/request_permission',
          params: {
            sessionId: sid,
            toolCall: { toolCallId: 'tc-1', name: 'run_command', args: { CommandLine: 'echo hello' }, title: 'echo hello' },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }],
          },
        });
        return;
      }

      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'acp_ok[' + s.mode + '|' + s.model + '|' + s.effort + ']: ' + text } } } });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { inputTokens: 1200, outputTokens: 25, cachedReadTokens: 8000, totalTokens: 1225 } } });
      return;
    }
  });
}
`;
  return createFakeAgyBin(rootDir, script, 'fake-acp-agy');
}

describe('ACP high-performance hybrid engine & official alignments', () => {
  before(() => {
    seedDefaultTestConfig(env.workDir, { agy: { engine: 'acp', warmSessionPool: true } });
  });

  after(async () => {
    for (const r of activeRunners) {
      try { r.acpClient?.disposeAll?.({ immediate: true }); } catch {}
      try { r.sessionPool?.disposeAll?.({ immediate: true }); } catch {}
    }
    setDisabledPluginsForSkills([]);
    if (process.platform === 'win32') await new Promise((resolve) => setTimeout(resolve, 200));
    env.cleanup();
  });

  it('reuses 1 ACP process across chats, hot-switches mode/model/effort with 0 restart, seeds models cache, and runs /compact in-place', async () => {
    const logPath = path.join(env.root, 'acp-rpc.log');
    const acpBin = createFakeAcpBin(env.root, logPath);
    const cfg = loadConfig();
    cfg.agy.bin = acpBin;
    cfg.agy.engine = 'acp';
    saveConfig(cfg);
    saveState({
      chats: {
        oc_acp_1: { conversationId: '', cwd: env.workDir, mode: 'auto', model: 'gemini-4-neon', effort: 'low', recentConversations: [] },
        oc_acp_2: { conversationId: '', cwd: env.workDir, mode: 'plan', model: 'gemini-4-carbon', effort: 'xhigh', recentConversations: [] },
      },
      lastP2pChatByOpenId: { ou_test_owner: 'oc_acp_1' },
    });

    const { client, calls } = createMockFeishuClient();
    const runner = createTaskRunner({ client, activeRuns: new Map(), chatQueues: new Map(), lastTaskByChat: new Map() });
    activeRunners.push(runner);

    // Chat 1 turn 1
    await runner.executePrompt({
      text: 'hello chat1', displayPreview: 'hello chat1',
      chatId: 'oc_acp_1', openId: 'ou_test_owner', messageId: 'om_a1', sessionKey: 'oc_acp_1', config: loadConfig(),
    });
    const card1Json = JSON.stringify(calls.cardkitUpdates.at(-1)?.card || {});
    assert.ok(card1Json.includes('acp_ok[auto|gemini-4-neon|low]: hello chat1'));
    assert.ok(card1Json.includes("<text_tag color='blue'>⚡ ACP</text_tag>"));
    assert.ok(card1Json.includes('Neon'));

    // Models cache is already seeded in <1ms without spawning `agy models`!
    const t0 = performance.now();
    const models = await listAgyModels(loadConfig());
    const ms = performance.now() - t0;
    assert.deepEqual(models, ['gemini-4-neon', 'gemini-4-carbon', 'gemini-helium']);
    assert.ok(ms < 50, `Expected instant cached models, got ${ms}ms`);

    // Chat 2 (different mode/model/effort) reuses the EXACT SAME ACP PID!
    await runner.executePrompt({
      text: 'hello chat2', displayPreview: 'hello chat2',
      chatId: 'oc_acp_2', openId: 'ou_test_owner', messageId: 'om_a2', sessionKey: 'oc_acp_2', config: loadConfig(),
    });
    const card2Json = JSON.stringify(calls.cardkitUpdates.at(-1)?.card || {});
    assert.ok(card2Json.includes('acp_ok[plan|gemini-4-carbon|xhigh]: hello chat2'));

    // /compact on Chat 2 (currently in plan mode) switches to auto, compacts in-place, restores plan mode!
    const chat2Before = loadState().chats.oc_acp_2.conversationId;
    await runner.executePrompt({
      text: '/compact 保留核心结论', displayPreview: '/compact 保留核心结论',
      chatId: 'oc_acp_2', openId: 'ou_test_owner', messageId: 'om_a3', sessionKey: 'oc_acp_2', config: loadConfig(),
    });
    const cmpCardJson = JSON.stringify(calls.cardkitUpdates.at(-1)?.card || {});
    assert.ok(cmpCardJson.includes('🗜️ 上下文已压缩（官方 Checkpoint）'));
    assert.ok(cmpCardJson.includes('保留核心结论'));
    assert.equal(loadState().chats.oc_acp_2.conversationId, chat2Before);
    assert.equal(loadState().chats.oc_acp_2.mode, 'plan');

    // Verify all RPCs shared ONE single ACP PID (zero restarts!)
    const rpcLines = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const initEntries = rpcLines.filter((e) => e.method === 'initialize');
    const uniquePids = new Set(rpcLines.map((e) => e.pid));
    assert.equal(initEntries.length, 1, 'Should initialize ACP exactly once');
    assert.equal(uniquePids.size, 1, 'Both chats + /compact must share 1 ACP process PID');
  });

  it('handles native ACP session/request_permission via instant in-memory Feishu button & 0ms full-mode auto-allow', async () => {
    const logPath = path.join(env.root, 'acp-perm.log');
    const acpBin = createFakeAcpBin(env.root, logPath);
    const cfg = loadConfig();
    cfg.agy.bin = acpBin;
    cfg.agy.engine = 'acp';
    saveConfig(cfg);
    saveState({
      chats: {
        oc_perm_default: { conversationId: '', cwd: env.workDir, mode: 'default', recentConversations: [] },
        oc_perm_full: { conversationId: '', cwd: env.workDir, mode: 'full', recentConversations: [] },
      },
      lastP2pChatByOpenId: { ou_test_owner: 'oc_perm_default' },
    });

    const { client, calls } = createMockFeishuClient();
    const runner = createTaskRunner({ client, activeRuns: new Map(), chatQueues: new Map(), lastTaskByChat: new Map() });
    activeRunners.push(runner);

    // 1. default mode -> sends interactive Feishu permission card -> clicking acp_perm_decide resolves in memory!
    const turnPromise = runner.executePrompt({
      text: 'NEED_PERM test', displayPreview: 'NEED_PERM test',
      chatId: 'oc_perm_default', openId: 'ou_test_owner', messageId: 'om_p1', sessionKey: 'oc_perm_default', config: loadConfig(),
    });

    // Wait for permission card to be sent
    const deadline = Date.now() + 5000;
    let permId = '';
    while (Date.now() < deadline && !permId) {
      const permCard = calls.repliedCards.find((c) => JSON.stringify(c.card).includes('acp_perm_decide'));
      if (permCard) {
        const m = JSON.stringify(permCard.card).match(/"cmd":"acp_perm_decide","arg":"([^"]+)"/);
        if (m) permId = m[1];
      }
      if (!permId) await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok(permId, 'Expected native ACP permission card with acp_perm_decide button');

    const bridgeCtx = createBridgeContext({ client, runner });
    const clickRes = await handleCardAction(bridgeCtx, {
      operator: { open_id: 'ou_test_owner' },
      context: { open_chat_id: 'oc_perm_default' },
      action: { value: { cmd: 'acp_perm_decide', arg: permId, decision: 'allow' } },
    });
    assert.equal(clickRes.toast.type, 'success');

    await turnPromise;
    const finalJson = JSON.stringify(calls.cardkitUpdates.at(-1)?.card || {});
    assert.ok(finalJson.includes('perm_outcome=allow'));

    // 2. full mode -> auto-allows in 0ms without sending any permission card
    const permCardsBeforeFull = calls.repliedCards.filter((c) => JSON.stringify(c.card).includes('acp_perm_decide')).length;
    await runner.executePrompt({
      text: 'NEED_PERM in full', displayPreview: 'NEED_PERM in full',
      chatId: 'oc_perm_full', openId: 'ou_test_owner', messageId: 'om_p2', sessionKey: 'oc_perm_full', config: loadConfig(),
    });
    const permCardsAfterFull = calls.repliedCards.filter((c) => JSON.stringify(c.card).includes('acp_perm_decide')).length;
    assert.equal(permCardsAfterFull, permCardsBeforeFull, 'full mode must auto-allow without extra permission card');
    const fullJson = JSON.stringify(calls.cardkitUpdates.at(-1)?.card || {});
    assert.ok(fullJson.includes('perm_outcome=allow'));
  });

  it('routes /swarm async workflows to stream-json sessionPool and falls back automatically when binary lacks ACP', async () => {
    const logPath = path.join(env.root, 'acp-route.log');
    const acpBin = createFakeAcpBin(env.root, logPath);
    const cfg = loadConfig();
    cfg.agy.bin = acpBin;
    cfg.agy.engine = 'acp';
    saveConfig(cfg);
    saveState({
      chats: {
        oc_swarm: { conversationId: '', cwd: env.workDir, mode: 'auto', recentConversations: [] },
        oc_fallback: { conversationId: '', cwd: env.workDir, mode: 'auto', recentConversations: [] },
      },
      lastP2pChatByOpenId: { ou_test_owner: 'oc_swarm' },
    });

    const { client, calls } = createMockFeishuClient();
    const runner = createTaskRunner({ client, activeRuns: new Map(), chatQueues: new Map(), lastTaskByChat: new Map() });
    activeRunners.push(runner);

    // 1. /swarm automatically routes to stream-json sessionPool
    await runner.executePrompt({
      text: '/swarm test parallel', displayPreview: '/swarm test parallel',
      chatId: 'oc_swarm', openId: 'ou_test_owner', messageId: 'om_sw1', sessionKey: 'oc_swarm', config: loadConfig(),
    });
    const swarmJson = JSON.stringify(calls.cardkitUpdates.at(-1)?.card || {});
    assert.ok(swarmJson.includes('stream-json async ok'));
    assert.equal(runner.hasPersistentSession('oc_swarm'), true);

    // 2. Legacy non-ACP binary -> instant fallback to stream-json on the exact same turn
    const legacyBin = createFakeAgyBin(env.root, `
import fs from 'node:fs';
if (process.argv[2] === 'acp') {
  console.error('unknown command "acp"');
  process.exit(2);
}
fs.readFileSync(0, 'utf8');
console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-legacy-ok' }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'conv-legacy-ok', status: 'SUCCESS', response: 'legacy fallback ok', duration_seconds: 0.1 } }));
`, 'fake-legacy-agy');
    const legacyCfg = { ...loadConfig(), agy: { ...loadConfig().agy, bin: legacyBin, engine: 'acp', warmSessionPool: false } };
    await runner.executePrompt({
      text: 'hello legacy', displayPreview: 'hello legacy',
      chatId: 'oc_fallback', openId: 'ou_test_owner', messageId: 'om_leg1', sessionKey: 'oc_fallback', config: legacyCfg,
    });
    const legJson = JSON.stringify(calls.cardkitUpdates.at(-1)?.card || {});
    assert.ok(legJson.includes('legacy fallback ok'));
  });

  it('filters disabled plugins in discoverLocalSkills and runs official agy conversations clean in /ops', async () => {
    const fakeHome = path.join(env.root, 'fake-home');
    const enabledSkillDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'good-plug', 'skills', 'good-skill');
    const disabledSkillDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'off-plug', 'skills', 'off-skill');
    fs.mkdirSync(enabledSkillDir, { recursive: true });
    fs.mkdirSync(disabledSkillDir, { recursive: true });
    fs.writeFileSync(path.join(enabledSkillDir, 'SKILL.md'), '---\nname: good-skill\ndescription: enabled\n---\n', 'utf8');
    fs.writeFileSync(path.join(disabledSkillDir, 'SKILL.md'), '---\nname: off-skill\ndescription: disabled\n---\n', 'utf8');

    setDisabledPluginsForSkills(['off-plug']);
    const skills = discoverLocalSkills({ homeDir: fakeHome });
    assert.ok(skills.some((s) => s.name === 'good-skill'));
    assert.equal(skills.some((s) => s.name === 'off-skill'), false, 'Disabled plugin skill must be filtered out');

    const { client } = createMockFeishuClient();
    const execCalls = [];
    const ctx = createBridgeContext({
      client,
      execAgyCommand: async (_cfg, args) => {
        execCalls.push(args);
        return {
          code: 0,
          stdout: args.includes('--dry-run')
            ? 'Matched 3 conversation(s) to delete (12.0 MB on disk):\n  conv-old-1  4.0 MB  Old\n'
            : 'Deleted 3 conversation(s), reclaimed 12.0 MB.\n',
          stderr: '',
        };
      },
    });
    const previewRes = await handleCardAction(ctx, {
      operator: { open_id: 'ou_test_owner' },
      context: { open_chat_id: 'oc_ops_clean' },
      action: { value: { cmd: 'conversations_clean_preview', inplace: true } },
    });
    assert.deepEqual(execCalls[0], ['conversations', 'clean', '--older-than', '30d', '--keep-recent', '20', '--dry-run']);
    assert.ok(JSON.stringify(previewRes).includes('conversations_clean_exec'));

    const execRes = await handleCardAction(ctx, {
      operator: { open_id: 'ou_test_owner' },
      context: { open_chat_id: 'oc_ops_clean' },
      action: { value: { cmd: 'conversations_clean_exec', inplace: true } },
    });
    assert.deepEqual(execCalls[1], ['conversations', 'clean', '--older-than', '30d', '--keep-recent', '20', '--yes']);
    assert.ok(JSON.stringify(execRes).includes('历史旧会话清理完成'));
  });

  it('inlines image/audio attachments natively into ACP session/prompt blocks and supports prewarm()', async () => {
    const imgPath = path.join(env.root, 'sample.png');
    const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');
    fs.writeFileSync(imgPath, pngBytes);

    const blocks = buildAcpPromptBlocks('看下这张图', [{ kind: 'image', localPath: imgPath }]);
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].type, 'text');
    assert.ok(blocks[0].text.includes('原生多模态'));
    assert.equal(blocks[1].type, 'image');
    assert.equal(blocks[1].mimeType, 'image/png');
    assert.equal(blocks[1].data, pngBytes.toString('base64'));

    const logPath = path.join(env.root, 'acp-media.log');
    const acpBin = createFakeAcpBin(env.root, logPath);
    const cfg = loadConfig();
    cfg.agy.bin = acpBin;
    cfg.agy.engine = 'acp';
    saveConfig(cfg);
    saveState({
      chats: { oc_media: { conversationId: '', cwd: env.workDir, mode: 'auto', recentConversations: [] } },
      lastP2pChatByOpenId: { ou_test_owner: 'oc_media' },
    });

    const { client } = createMockFeishuClient();
    const runner = createTaskRunner({ client, activeRuns: new Map(), chatQueues: new Map(), lastTaskByChat: new Map() });
    activeRunners.push(runner);

    assert.equal(await runner.acpClient.prewarm(loadConfig()), true);
    assert.equal(runner.acpClient.isRunning(), true);

    await runner.executePrompt({
      text: '分析截图', displayPreview: '[图片] 分析截图',
      mediaFiles: [{ kind: 'image', localPath: imgPath }],
      chatId: 'oc_media', openId: 'ou_test_owner', messageId: 'om_m1', sessionKey: 'oc_media', config: loadConfig(),
    });
    const rpcLines = fs.readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(rpcLines.some((e) => e.method === 'session/list'), 'prewarm must warm LS via session/list');
    const promptRpc = rpcLines.find((e) => e.method === 'session/prompt');
    assert.equal(promptRpc?.params?.prompt?.length, 2);
    assert.equal(promptRpc?.params?.prompt?.[1]?.type, 'image');
    assert.equal(promptRpc?.params?.prompt?.[1]?.mimeType, 'image/png');
  });

  it('auto-recovers stale ACP session/resume, patches expired permission cards on abort, hands off mid-turn async tools, seeds models on prewarm, and supports /engine & /status', async () => {
    // 1. Natural-language async detection & 3.5 MiB inline media cap
    assert.equal(isAsyncWorkflowPrompt('5分钟后提醒我喝水'), true);
    assert.equal(isAsyncWorkflowPrompt('每天早上9点定时巡检日志'), true);
    assert.equal(isAsyncWorkflowPrompt('remind me in 10 minutes to check deploy'), true);
    assert.equal(isAsyncWorkflowPrompt('帮我修一下这个 bug'), false);

    const bigImgPath = path.join(env.root, 'huge.png');
    fs.writeFileSync(bigImgPath, Buffer.alloc(4 * 1024 * 1024));
    const bigBlocks = buildAcpPromptBlocks('看大图', [{ kind: 'image', localPath: bigImgPath }]);
    assert.equal(bigBlocks.length, 1, 'Images > 3.5 MiB must fall back to file path instead of bloating JSON-RPC');

    const logPath = path.join(env.root, 'acp-hardening.log');
    const acpBin = createFakeAcpBin(env.root, logPath);
    const cfg = loadConfig();
    cfg.agy.bin = acpBin;
    cfg.agy.engine = 'acp';
    saveConfig(cfg);
    saveState({
      chats: {
        oc_stale_acp: { conversationId: 'stale-deleted-conv', cwd: env.workDir, mode: 'auto', model: 'gemini-helium-low', recentConversations: [] },
        oc_async_handoff: { conversationId: '', cwd: env.workDir, mode: 'auto', recentConversations: [] },
        oc_perm_abort: { conversationId: '', cwd: env.workDir, mode: 'default', recentConversations: [] },
      },
      lastP2pChatByOpenId: { ou_test_owner: 'oc_stale_acp' },
    });

    const { client, calls } = createMockFeishuClient();
    const activeRuns = new Map();
    const runner = createTaskRunner({ client, activeRuns, chatQueues: new Map(), lastTaskByChat: new Map() });
    activeRunners.push(runner);

    // 2. prewarm() resumes & closes 1 probe session to seed models cache BEFORE Turn 1
    assert.equal(await runner.acpClient.prewarm(loadConfig()), true);
    const warmedModels = await listAgyModels(loadConfig());
    assert.ok(warmedModels.includes('gemini-helium'));
    assert.equal(runner.acpClient.getStats().loadedSessions, 0, 'prewarm probe session must be closed immediately');

    // 3. Stale deleted conversationId -> ACP session/resume fails with not found -> auto-resets & succeeds on fresh session + helium implied effort!
    await runner.executePrompt({
      text: 'recover stale', displayPreview: 'recover stale',
      chatId: 'oc_stale_acp', openId: 'ou_test_owner', messageId: 'om_st1', sessionKey: 'oc_stale_acp', config: loadConfig(),
    });
    const staleCardJson = JSON.stringify(calls.cardkitUpdates.at(-1)?.card || {});
    assert.ok(staleCardJson.includes('acp_ok[auto|gemini-helium|low]: recover stale'), `Expected auto-recovered Helium-low reply, got: ${staleCardJson}`);
    assert.ok(staleCardJson.includes('已自动重置失效会话'));
    assert.notEqual(loadState().chats.oc_stale_acp.conversationId, 'stale-deleted-conv');

    // 3a-1. ACP session/resume returns "Failed to read session ...; retry, or load it with session/load" -> transparent session/load fallback preserves session!
    saveState({
      ...loadState(),
      chats: {
        ...loadState().chats,
        oc_load_fallback: { conversationId: 'needs-load-conv', cwd: env.workDir, mode: 'auto', recentConversations: [] },
        oc_unreadable_reset: { conversationId: 'unreadable-deleted-conv', cwd: env.workDir, mode: 'auto', recentConversations: [] },
      },
    });
    await runner.executePrompt({
      text: 'via session load', displayPreview: 'via session load',
      chatId: 'oc_load_fallback', openId: 'ou_test_owner', messageId: 'om_lf1', sessionKey: 'oc_load_fallback', config: loadConfig(),
    });
    const loadCardJson = JSON.stringify(calls.cardkitUpdates.at(-1)?.card || {});
    assert.ok(loadCardJson.includes('via session load'), `Expected session/load fallback success, got: ${loadCardJson}`);
    assert.equal(loadState().chats.oc_load_fallback.conversationId, 'needs-load-conv');
    assert.equal(loadCardJson.includes('已自动重置失效会话'), false);

    // 3a-2. Both session/resume and session/load fail with "Failed to read session" -> auto-resets stale session seamlessly!
    await runner.executePrompt({
      text: 'auto reset unreadable', displayPreview: 'auto reset unreadable',
      chatId: 'oc_unreadable_reset', openId: 'ou_test_owner', messageId: 'om_ur1', sessionKey: 'oc_unreadable_reset', config: loadConfig(),
    });
    const unreadableCardJson = JSON.stringify(calls.cardkitUpdates.at(-1)?.card || {});
    assert.ok(unreadableCardJson.includes('auto reset unreadable'), `Expected fresh ACP session recovery, got: ${unreadableCardJson}`);
    assert.ok(unreadableCardJson.includes('已自动重置失效会话'));
    assert.notEqual(loadState().chats.oc_unreadable_reset.conversationId, 'unreadable-deleted-conv');

    // 3b. Resetting model & effort back to default on an already-loaded ACP session restores defaultModel/defaultEffort
    const stReset = loadState();
    stReset.chats.oc_stale_acp.model = '';
    stReset.chats.oc_stale_acp.effort = '';
    saveState(stReset);
    await runner.executePrompt({
      text: 'back to default', displayPreview: 'back to default',
      chatId: 'oc_stale_acp', openId: 'ou_test_owner', messageId: 'om_st2', sessionKey: 'oc_stale_acp', config: loadConfig(),
    });
    const resetCardJson = JSON.stringify(calls.cardkitUpdates.at(-1)?.card || {});
    assert.ok(resetCardJson.includes('acp_ok[auto|gemini-4-neon|high]: back to default'), `Expected restored default model/effort, got: ${resetCardJson}`);

    // 4. Mid-turn async tool (schedule) inside ACP -> automatically hands off keepalive to sessionPool
    await runner.executePrompt({
      text: 'USE_SCHEDULE now', displayPreview: 'USE_SCHEDULE now',
      chatId: 'oc_async_handoff', openId: 'ou_test_owner', messageId: 'om_ah1', sessionKey: 'oc_async_handoff', config: loadConfig(),
    });
    assert.equal(runner.hasPersistentSession('oc_async_handoff'), true, 'ACP turn invoking schedule must hand off keepalive to sessionPool');
    const handoffCardJson = JSON.stringify(calls.cardkitUpdates.at(-1)?.card || {});
    assert.ok(handoffCardJson.includes("<text_tag color='green'>🟢 保活(定时)</text_tag>"));

    // 4b. Stale persistentSession with no live pool/subagent/schedule auto-clears and returns straight to ACP
    saveState({
      ...loadState(),
      chats: {
        ...loadState().chats,
        oc_stale_keepalive: { conversationId: '', cwd: env.workDir, mode: 'full', model: 'gemini-4-neon', persistentSession: true, recentConversations: [] },
      },
    });
    await runner.executePrompt({
      text: 'normal follow-up', displayPreview: 'normal follow-up',
      chatId: 'oc_stale_keepalive', openId: 'ou_test_owner', messageId: 'om_sk1', sessionKey: 'oc_stale_keepalive', config: loadConfig(),
    });
    assert.equal(loadState().chats.oc_stale_keepalive.persistentSession, false, 'Stale persistentSession must auto-clear when no async activity exists');
    const recoveredAcpJson = JSON.stringify(calls.cardkitUpdates.at(-1)?.card || {});
    assert.ok(recoveredAcpJson.includes("<text_tag color='blue'>⚡ ACP</text_tag>"), `Expected auto-return to ACP, got: ${recoveredAcpJson}`);
    assert.equal(recoveredAcpJson.includes('保活'), false);

    // 5. Aborting a turn while ACP permission card is pending patches the card to expired state
    const permTurn = runner.executePrompt({
      text: 'NEED_PERM abort test', displayPreview: 'NEED_PERM abort test',
      chatId: 'oc_perm_abort', openId: 'ou_test_owner', messageId: 'om_pa1', sessionKey: 'oc_perm_abort', config: loadConfig(),
    });
    const waitDeadline = Date.now() + 5000;
    while (Date.now() < waitDeadline && !calls.repliedCards.some((c) => JSON.stringify(c.card).includes('acp_perm_decide'))) {
      await new Promise((r) => setTimeout(r, 30));
    }
    activeRuns.get('oc_perm_abort')?.controller?.abort();
    await permTurn;
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(calls.patchedCards.some((p) => JSON.stringify(p.card).includes('工具授权请求已超时')), 'Aborted/expired ACP permission card must be patched to expired state');

    // 6. /status shows ACP engine telemetry & /engine toggles cleanly
    const slashCtx = createBridgeContext({ client, runner, activeRuns });
    const handledStatus = await handleSlashCommand(slashCtx, {
      text: '/status', chatId: 'oc_stale_acp', openId: 'ou_test_owner', messageId: 'om_st_cmd', sessionKey: 'oc_stale_acp', config: loadConfig(),
    });
    assert.equal(handledStatus, true);
    const statusJson = JSON.stringify(calls.repliedCards.at(-1)?.card || {});
    assert.ok(statusJson.includes('执行引擎'));
    assert.ok(statusJson.includes('ACP'));

    await handleSlashCommand(slashCtx, {
      text: '/engine stream-json', chatId: 'oc_stale_acp', openId: 'ou_test_owner', messageId: 'om_eng1', sessionKey: 'oc_stale_acp', config: loadConfig(),
    });
    assert.equal(loadConfig().agy.engine, 'stream-json');
    await handleSlashCommand(slashCtx, {
      text: '/engine acp', chatId: 'oc_stale_acp', openId: 'ou_test_owner', messageId: 'om_eng2', sessionKey: 'oc_stale_acp', config: loadConfig(),
    });
    assert.equal(loadConfig().agy.engine, 'acp');
  });
});
