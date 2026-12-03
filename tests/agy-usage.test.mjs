import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  createBridgeContext,
  createFakeAgyBin,
  createMockFeishuClient,
  createTestEnv,
  seedDefaultTestConfig,
} from './helpers.mjs';

const env = createTestEnv('feishu-agy-usage-');

const { loadConfig, saveState } = await import('../scripts/lib/config.mjs');
const {
  createUsageTracker,
  formatCompactUsageInline,
  formatLowQuotaFooterWarning,
  formatQuotaBar,
  formatResetCountdown,
  parseAgyUsageOutput,
  resolveUsageGroupForModel,
} = await import('../scripts/lib/agy-usage.mjs');
const { buildUsageCard } = await import('../scripts/lib/feishu-api.mjs');
const { handleSlashCommand } = await import('../scripts/lib/slash-commands.mjs');
const { handleBotMenuEvent, handleCardAction } = await import('../scripts/lib/card-actions.mjs');
const { createTaskRunner } = await import('../scripts/lib/task-runner.mjs');

const SAMPLE_USAGE_JSON = {
  conversation_id: '',
  status: 'SUCCESS',
  response:
    'Gemini Models\tWeekly Limit Remaining\t99%\t2026-12-10T12:29:29Z\n' +
    'Gemini Models\tFive Hour Limit Remaining\t98%\t2026-12-03T17:29:29Z\n' +
    'Claude and GPT models\tWeekly Limit Remaining\t100%\t2026-12-08T08:59:20Z\n' +
    'Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z\n',
  command: {
    name: 'usage',
    data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen, Orchestrator (Neon)',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.9882729649543762,
              reset_time: '2026-12-10T12:29:29Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.979973316192627,
              reset_time: '2026-12-03T17:29:29Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          description: 'Models within this group: Claude Opus 5.5, Claude Sonnet 5.5',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 1,
              reset_time: '2026-12-08T08:59:20Z',
            },
            {
              id: '3p-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
              reset_time: '1970-01-01T00:00:00Z',
            },
          ],
        },
      ],
    },
  },
};

function makeSnapshot({
  now = Date.UTC(2026, 11, 3, 12, 0, 0),
  fetchedAt = now,
  gemini5h = 0.98,
  geminiWeekly = 0.99,
  gemini5hReset = '2026-12-03T16:30:00Z',
  geminiWeeklyReset = '2026-12-10T12:00:00Z',
  third5h = 1,
  thirdWeekly = 1,
  third5hReset = '',
  thirdWeeklyReset = '2026-12-08T09:00:00Z',
} = {}) {
  return parseAgyUsageOutput(
    JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              description: 'Gemini 4 Neon, Gemini 4 Carbon, Orchestrator (Neon)',
              buckets: [
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: geminiWeekly, reset_time: geminiWeeklyReset },
                { id: 'gemini-5h', window: '5h', remaining_fraction: gemini5h, reset_time: gemini5hReset },
              ],
            },
            {
              name: 'Claude and GPT models',
              description: 'Claude Opus 5.5, Claude Sonnet 5.5',
              buckets: [
                { id: '3p-weekly', window: 'weekly', remaining_fraction: thirdWeekly, reset_time: thirdWeeklyReset },
                { id: '3p-5h', window: '5h', remaining_fraction: third5h, reset_time: third5hReset || '1970-01-01T00:00:00Z' },
              ],
            },
          ],
        },
      },
    }),
    { now: fetchedAt },
  );
}

describe('agy-usage quota module & integrations', () => {
  let fakeAgyPath;

  before(() => {
    const fakeScript = `
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'usage') {
  console.log(${JSON.stringify(JSON.stringify(SAMPLE_USAGE_JSON))});
  process.exit(0);
}
if (args[0] === 'models') {
  console.log('gemini-4-neon-high\\tGemini 4 Neon (High)');
  process.exit(0);
}
const rawIn = args.includes('--input-format') ? fs.readFileSync(0, 'utf8') : '';
const cid = 'conv-usage-1';
console.log(JSON.stringify({ event: 'init', conversation_id: cid }));
console.log(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: cid,
    status: 'SUCCESS',
    response: 'Done: ' + rawIn.slice(0, 20),
    usage: { input_tokens: 1200, output_tokens: 80, total_tokens: 1280 },
  },
}));
`;
    fakeAgyPath = createFakeAgyBin(env.root, fakeScript);
    seedDefaultTestConfig(env.workDir, { agy: { bin: fakeAgyPath } });
    saveState({
      chats: {
        oc_usage: {
          conversationId: 'conv-usage-1',
          cwd: env.workDir,
          mode: 'accept-edits',
          model: '',
          effort: '',
          recentConversations: [],
        },
      },
      lastP2pChatByOpenId: { ou_test_owner: 'oc_usage' },
    });
  });

  after(() => {
    env.cleanup();
  });

  it('parseAgyUsageOutput parses real JSON, spinner prefixes, epoch resets, TSV fallback, and errors', () => {
    const now = Date.UTC(2026, 11, 3, 12, 50, 0);
    const snap = parseAgyUsageOutput(JSON.stringify(SAMPLE_USAGE_JSON), { now });
    assert.equal(snap.fetchedAt, now);
    assert.equal(snap.groups.length, 2);

    const gem = snap.groups[0];
    assert.equal(gem.key, 'gemini');
    assert.equal(gem.shortName, 'Gemini');
    assert.equal(gem.buckets[0].window, '5h');
    assert.equal(gem.buckets[0].remainingPercent, 98);
    assert.equal(gem.buckets[1].window, 'weekly');
    assert.equal(gem.buckets[1].remainingPercent, 99);

    const third = snap.groups[1];
    assert.equal(third.key, '3p');
    assert.equal(third.shortName, 'Claude/GPT');
    assert.equal(third.buckets[0].window, '5h');
    assert.equal(third.buckets[0].resetAtMs, 0);
    assert.equal(third.buckets[0].resetTime, '');
    assert.ok(third.buckets[1].resetAtMs > 0);

    const withSpinner = `⠋ Fetching usage...\n⠙ Fetching usage...\n${JSON.stringify(SAMPLE_USAGE_JSON)}`;
    const parsedSpinner = parseAgyUsageOutput(withSpinner, { now });
    assert.equal(parsedSpinner.groups.length, 2);

    const tsvFallback = parseAgyUsageOutput(
      JSON.stringify({
        status: 'SUCCESS',
        response: SAMPLE_USAGE_JSON.response,
      }),
      { now },
    );
    assert.equal(tsvFallback.groups.length, 2);
    assert.equal(tsvFallback.groups[0].buckets[0].window, '5h');
    assert.equal(tsvFallback.groups[0].buckets[0].remainingPercent, 98);

    assert.throws(() => parseAgyUsageOutput('not json'), /无法解析/);
    assert.throws(() => parseAgyUsageOutput(JSON.stringify({ status: 'ERROR', error: 'boom' })), /boom/);
  });

  it('resolveUsageGroupForModel, formatQuotaBar, formatResetCountdown, and low-quota warning behave accurately', () => {
    const now = Date.UTC(2026, 11, 3, 12, 0, 0);
    const healthy = makeSnapshot({ now });

    assert.equal(resolveUsageGroupForModel(healthy, '')?.key, 'gemini');
    assert.equal(resolveUsageGroupForModel(healthy, 'default')?.key, 'gemini');
    assert.equal(resolveUsageGroupForModel(healthy, 'gemini-4-neon-high')?.key, 'gemini');
    assert.equal(resolveUsageGroupForModel(healthy, 'claude-opus-5-5-high')?.key, '3p');
    assert.equal(resolveUsageGroupForModel(healthy, 'gpt-5')?.key, '3p');

    assert.equal(formatQuotaBar(0), '░░░░░░░░░░');
    assert.equal(formatQuotaBar(1), '██████████');
    assert.equal(formatQuotaBar(0.5), '█████░░░░░');
    assert.equal(formatQuotaBar(1.5), '██████████');

    assert.equal(formatResetCountdown(0, now), '');
    assert.equal(formatResetCountdown(Date.UTC(1970, 0, 1), now), '');
    assert.equal(formatResetCountdown(now - 1000, now), '即将刷新');
    assert.equal(formatResetCountdown(now + 42 * 60_000, now), '42m 后刷新');
    assert.equal(formatResetCountdown(now + (4 * 60 + 36) * 60_000, now), '4h 36m 后刷新');
    assert.equal(formatResetCountdown(now + (6 * 24 + 23) * 3_600_000, now), '6天 23h 后刷新');

    assert.equal(formatLowQuotaFooterWarning(healthy, { now }), '');
    assert.equal(formatCompactUsageInline(healthy, { now }), '`5h 98% · 周 99%`（Gemini）');

    const low5h = makeSnapshot({ now, gemini5h: 0.18, geminiWeekly: 0.42 });
    assert.equal(formatLowQuotaFooterWarning(low5h, { now }), '⚠️ 额度 5h 18% · 周 42%');

    const crit5h = makeSnapshot({ now, gemini5h: 0.03, geminiWeekly: 0.15 });
    assert.equal(formatLowQuotaFooterWarning(crit5h, { now }), '🚨 额度 5h 3% · 周 15%');

    const lowWeekly = makeSnapshot({ now, gemini5h: 0.80, geminiWeekly: 0.19 });
    assert.equal(formatLowQuotaFooterWarning(lowWeekly, { now }), '⚠️ 额度 5h 80% · 周 19%');

    // Already reset bucket must not trigger warning
    const alreadyReset = makeSnapshot({
      now,
      gemini5h: 0.05,
      gemini5hReset: new Date(now - 5000).toISOString(),
      geminiWeekly: 0.85,
    });
    assert.equal(formatLowQuotaFooterWarning(alreadyReset, { now }), '');

    // Stale snapshot older than 30m must not trigger warning
    const staleSnap = makeSnapshot({
      now,
      fetchedAt: now - 31 * 60_000,
      gemini5h: 0.10,
      geminiWeekly: 0.10,
    });
    assert.equal(formatLowQuotaFooterWarning(staleSnap, { now }), '');

    // Model isolation: Gemini low does not warn when active model is Claude/GPT, and vice versa
    const mixed = makeSnapshot({ now, gemini5h: 0.10, third5h: 0.90, thirdWeekly: 0.12 });
    assert.equal(formatLowQuotaFooterWarning(mixed, { now, model: 'claude-opus-5-5-high' }), '⚠️ Claude/GPT额度 5h 90% · 周 12%');
    assert.equal(formatLowQuotaFooterWarning(makeSnapshot({ now, gemini5h: 0.90, third5h: 0.10 }), { now, model: 'gemini-4-neon-high' }), '');
  });

  it('createUsageTracker caches within TTL, deduplicates concurrent calls, cools down on error, and falls back to stale cache', async () => {
    let clock = 1_000_000;
    let fetchCount = 0;
    let shouldFail = false;
    const snap = makeSnapshot({ now: clock, gemini5h: 0.15, geminiWeekly: 0.65 });

    const tracker = createUsageTracker({
      ttlMs: 5 * 60_000,
      failureCooldownMs: 2 * 60_000,
      now: () => clock,
      fetcher: async () => {
        fetchCount += 1;
        await new Promise((r) => setTimeout(r, 20));
        if (shouldFail) throw new Error('EOF network');
        return makeSnapshot({ now: clock, gemini5h: 0.15, geminiWeekly: 0.65 });
      },
    });

    // Deduplicate concurrent getUsage calls
    const [r1, r2] = await Promise.all([tracker.getUsage({}), tracker.getUsage({})]);
    assert.equal(fetchCount, 1);
    assert.equal(r1.fromCache, false);
    assert.equal(r2.fromCache, false);
    assert.equal(r1.snapshot.groups[0].buckets[0].remainingPercent, 15);
    assert.equal(tracker.getLowQuotaFooterWarning({ model: '' }), '⚠️ 额度 5h 15% · 周 65%');

    // Within TTL: served from cache without fetching
    clock += 60_000;
    const r3 = await tracker.getUsage({});
    assert.equal(fetchCount, 1);
    assert.equal(r3.fromCache, true);
    assert.equal(r3.stale, false);

    // refreshInBackground skips within TTL
    await tracker.refreshInBackground({});
    assert.equal(fetchCount, 1);

    // Forced refresh fails -> returns stale snapshot + error
    shouldFail = true;
    const r4 = await tracker.getUsage({}, { forceRefresh: true });
    assert.equal(fetchCount, 2);
    assert.equal(r4.fromCache, true);
    assert.equal(r4.stale, true);
    assert.match(r4.error, /EOF network/);

    // Expire TTL, still inside failureCooldownMs -> refreshInBackground cools down and does not fetch or reject
    clock += 10 * 60_000; // Wait, failureCooldownMs is 2m, so advance 1m first
    const errTrackerNow = clock;
    void errTrackerNow;
    const errOnlyClock = { t: 2_000_000 };
    let errFetchCount = 0;
    const errTracker = createUsageTracker({
      ttlMs: 300_000,
      failureCooldownMs: 120_000,
      now: () => errOnlyClock.t,
      fetcher: async () => {
        errFetchCount += 1;
        throw new Error('transient EOF');
      },
    });
    const bgRes = await errTracker.refreshInBackground({});
    assert.equal(bgRes, null);
    assert.equal(errFetchCount, 1);
    errOnlyClock.t += 30_000;
    await errTracker.refreshInBackground({});
    assert.equal(errFetchCount, 1, 'must respect failureCooldownMs');
    errOnlyClock.t += 130_000;
    await errTracker.refreshInBackground({});
    assert.equal(errFetchCount, 2, 'must retry after failureCooldownMs expires');
    void snap;
  });

  it('buildUsageCard renders healthy, low, critical, stale, and error states with <= 5 columns', () => {
    const now = Date.UTC(2026, 11, 3, 12, 0, 0);
    const assertMaxCols = (card) => {
      for (const el of card.body.elements || []) {
        if (el.tag === 'column_set') {
          assert.ok(el.columns.length <= 5, `column_set exceeded 5 cols: ${el.columns.length}`);
        }
      }
    };

    const healthyCard = buildUsageCard({ snapshot: makeSnapshot({ now }), currentModel: 'gemini-4-neon-high', now });
    assert.equal(healthyCard.header.template, 'blue');
    assertMaxCols(healthyCard);
    assert.ok(JSON.stringify(healthyCard).includes('5 小时余量'));
    assert.ok(JSON.stringify(healthyCard).includes('每周余量'));

    const lowCard = buildUsageCard({ snapshot: makeSnapshot({ now, gemini5h: 0.18 }), now });
    assert.equal(lowCard.header.template, 'orange');
    assert.ok(JSON.stringify(lowCard).includes('⚠️'));
    assertMaxCols(lowCard);

    const critCard = buildUsageCard({ snapshot: makeSnapshot({ now, gemini5h: 0.04 }), now });
    assert.equal(critCard.header.template, 'red');
    assert.ok(JSON.stringify(critCard).includes('🚨'));
    assertMaxCols(critCard);

    const staleCard = buildUsageCard({
      snapshot: makeSnapshot({ now }),
      fromCache: true,
      stale: true,
      error: 'timeout',
      now,
    });
    assert.equal(staleCard.header.template, 'orange');
    assert.ok(JSON.stringify(staleCard).includes('实时刷新失败'));
    assertMaxCols(staleCard);

    const errCard = buildUsageCard({ snapshot: null, error: 'EOF' });
    assert.equal(errCard.header.template, 'red');
    assert.ok(JSON.stringify(errCard).includes('重试查询'));
    assertMaxCols(errCard);
  });

  it('handles /usage, /quota, /usage refresh, /status, card actions, and bot menu', async () => {
    let callsCount = 0;
    const tracker = createUsageTracker({
      fetcher: async () => {
        callsCount += 1;
        return parseAgyUsageOutput(JSON.stringify(SAMPLE_USAGE_JSON));
      },
    });

    // Cold /usage -> placeholder reply + patchCard
    const c1 = createMockFeishuClient();
    const ctx1 = { ...createBridgeContext({ client: c1.client }), usageTracker: tracker };
    const handledCold = await handleSlashCommand(ctx1, {
      text: '/usage',
      chatId: 'oc_usage',
      openId: 'ou_test_owner',
      messageId: 'om_u1',
      sessionKey: 'oc_usage',
      config: loadConfig(),
    });
    assert.equal(handledCold, true);
    assert.equal(callsCount, 1);
    assert.equal(c1.calls.repliedCards.length, 1);
    assert.equal(c1.calls.repliedCards[0].card.header.title.content, '⏳ 正在查询账户额度...');
    assert.equal(c1.calls.patchedCards.length, 1);
    assert.equal(c1.calls.patchedCards[0].card.header.title.content, '📊 Antigravity 账户额度');

    // Warm /quota -> instant reply without refetching
    const c2 = createMockFeishuClient();
    const ctx2 = { ...createBridgeContext({ client: c2.client }), usageTracker: tracker };
    await handleSlashCommand(ctx2, {
      text: '/quota',
      chatId: 'oc_usage',
      openId: 'ou_test_owner',
      messageId: 'om_u2',
      sessionKey: 'oc_usage',
      config: loadConfig(),
    });
    assert.equal(callsCount, 1);
    assert.equal(c2.calls.repliedCards.length, 1);
    assert.ok(JSON.stringify(c2.calls.repliedCards[0].card).includes('更新于'));

    // /usage refresh -> forces new fetch
    const c3 = createMockFeishuClient();
    const ctx3 = { ...createBridgeContext({ client: c3.client }), usageTracker: tracker };
    await handleSlashCommand(ctx3, {
      text: '/usage refresh',
      chatId: 'oc_usage',
      openId: 'ou_test_owner',
      messageId: 'om_u3',
      sessionKey: 'oc_usage',
      config: loadConfig(),
    });
    assert.equal(callsCount, 2);

    // /status displays cached quota inline + usage button
    const c4 = createMockFeishuClient();
    const ctx4 = { ...createBridgeContext({ client: c4.client }), usageTracker: tracker };
    await handleSlashCommand(ctx4, {
      text: '/status',
      chatId: 'oc_usage',
      openId: 'ou_test_owner',
      messageId: 'om_u4',
      sessionKey: 'oc_usage',
      config: loadConfig(),
    });
    const statusJson = JSON.stringify(c4.calls.repliedCards[0].card);
    assert.ok(statusJson.includes('账户额度'));
    assert.ok(statusJson.includes('"cmd":"usage"'));

    // Card action usage (warm inline)
    const c5 = createMockFeishuClient();
    const ctx5 = { ...createBridgeContext({ client: c5.client }), usageTracker: tracker };
    const cardRes = await handleCardAction(ctx5, {
      operator: { open_id: 'ou_test_owner' },
      context: { open_chat_id: 'oc_usage', open_message_id: 'om_card_u' },
      action: { value: { cmd: 'usage', inplace: true } },
    });
    assert.equal(cardRes.card?.data?.header?.title?.content, '📊 Antigravity 账户额度');
    assert.equal(callsCount, 2);

    // Bot menu usage event
    const c6 = createMockFeishuClient();
    const ctx6 = { ...createBridgeContext({ client: c6.client }), usageTracker: tracker };
    await handleBotMenuEvent(ctx6, {
      operator: { operator_id: { open_id: 'ou_test_owner' } },
      event_key: 'menu_usage',
    });
    assert.equal(c6.calls.sentCards.length, 1);
    assert.equal(c6.calls.sentCards[0].card.header.title.content, '📊 Antigravity 账户额度');
  });

  it('task-runner keeps healthy footers clean, surfaces low-quota footer warning & button, and refreshes in background', async () => {
    const runWithTracker = async (tracker) => {
      const { client, calls } = createMockFeishuClient({ failCardkitCreate: true });
      const activeRuns = new Map();
      const chatQueues = new Map();
      const lastTaskByChat = new Map();
      const runner = createTaskRunner({
        client,
        activeRuns,
        chatQueues,
        lastTaskByChat,
        usageTracker: tracker,
      });
      await runner.executePrompt({
        text: 'hello',
        chatId: 'oc_usage',
        openId: 'ou_test_owner',
        messageId: 'om_turn_1',
        sessionKey: 'oc_usage',
        config: loadConfig(),
      });
      const finalCard =
        calls.patchedCards.at(-1)?.card ||
        calls.repliedCards.at(-1)?.card ||
        calls.sentCards.at(-1)?.card;
      return JSON.stringify(finalCard);
    };

    // Healthy cache -> clean footer, no usage button, background refresh invoked
    let healthyBgCalls = 0;
    const healthyTracker = {
      getLowQuotaFooterWarning: () => '',
      refreshInBackground: async () => {
        healthyBgCalls += 1;
        return null;
      },
    };
    const healthyCardJson = await runWithTracker(healthyTracker);
    assert.equal(healthyCardJson.includes('额度'), false);
    assert.equal(healthyCardJson.includes('"cmd":"usage"'), false);
    assert.equal(healthyBgCalls, 1);

    // Low cache -> warning in footer + 📊 查看额度 button
    let lowBgCalls = 0;
    const lowTracker = {
      getLowQuotaFooterWarning: () => '⚠️ 额度 5h 15% · 周 40%',
      refreshInBackground: async () => {
        lowBgCalls += 1;
        return null;
      },
    };
    const lowCardJson = await runWithTracker(lowTracker);
    assert.ok(lowCardJson.includes('⚠️ 额度 5h 15% · 周 40%'));
    assert.ok(lowCardJson.includes('📊 查看额度'));
    assert.ok(lowCardJson.includes('"cmd":"usage"'));
    assert.equal(lowBgCalls, 1);
  });
});
