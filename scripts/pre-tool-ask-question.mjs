import fs from 'node:fs';
import path from 'node:path';

if (process.env.FEISHU_REMOTE_BRIDGE_CHILD !== '1') {
  process.exit(0);
}

const [
  { loadConfig, loadState, resolveOwnerOpenId, stripProcessProxyEnv },
  { readStdinWithStatus },
  { buildAskQuestionCard, createAskRequest, formatAskHookReason, normalizeAskQuestions, updateAskRequestMeta, waitForAskDecision },
] = await Promise.all([
  import('./lib/config.mjs'),
  import('./lib/io-utils.mjs'),
  import('./lib/ask-question-bridge.mjs'),
]);

const writeDecision = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

async function run() {
  const { data: rawStdin, timedOut } = await readStdinWithStatus(2000);
  if (timedOut) {
    writeDecision({ decision: 'deny', reason: 'Feishu interactive question hook timed out reading stdin. Briefly list options in plain text.' });
    return;
  }
  let payload = {};
  if (rawStdin.trim()) {
    try { payload = JSON.parse(rawStdin); }
    catch { payload = {}; }
  }

  const questions = normalizeAskQuestions(payload?.toolCall?.args?.questions);
  if (questions.length === 0) return;

  const config = loadConfig();
  const cwd = String(payload?.cwd || process.cwd());
  const state = loadState();
  const openId = resolveOwnerOpenId(config, process.env.FEISHU_REMOTE_OPEN_ID || '');
  const chatId = process.env.FEISHU_REMOTE_CHAT_ID || (openId ? state.lastP2pChatByOpenId?.[openId] : '') || '';
  const sessionKey = process.env.FEISHU_REMOTE_SESSION_KEY || chatId || openId;
  const threadRootId = process.env.FEISHU_REMOTE_THREAD_ROOT_ID || '';
  const configuredTimeoutSec = 240;
  const envTimeoutMs = Number(process.env.FEISHU_REMOTE_TEST_ASK_TIMEOUT_MS || 0);
  const timeoutMs = Number.isFinite(envTimeoutMs) && envTimeoutMs > 0 ? envTimeoutMs : configuredTimeoutSec * 1000;

  const request = createAskRequest({
    questions, cwd, chatId, openId, sessionKey, threadRootId, timeoutSeconds: configuredTimeoutSec,
  });

  const captureFile = process.env.FEISHU_REMOTE_TEST_CAPTURE_CARD_FILE;
  const skipSend = process.env.FEISHU_REMOTE_TEST_ASK_SKIP_SEND === '1' || Boolean(captureFile);
  let feishuCtx = null;

  if (captureFile) {
    fs.mkdirSync(path.dirname(captureFile), { recursive: true });
    fs.writeFileSync(captureFile, `${JSON.stringify({ request, card: buildAskQuestionCard({ request, status: 'pending' }) }, null, 2)}\n`, 'utf8');
  }

  if (!skipSend) {
    if (!config.feishu?.appId || !config.feishu?.appSecret || (!chatId && !openId)) {
      writeDecision({
        decision: 'deny',
        reason: 'Failed to send Feishu interactive question card (missing Feishu target or credentials). Briefly list the options in plain text and wait for the user reply.',
      });
      return;
    }
    try {
      const [feishuApi, { sendCardToTarget }] = await Promise.all([
        import('./lib/feishu-api.mjs'),
        import('./lib/bridge-helpers.mjs'),
      ]);
      stripProcessProxyEnv(config.feishu.proxy);
      const client = feishuApi.createFeishuClient(config, { quiet: true });
      const sentMsgId = await sendCardToTarget(client, {
        chatId, openId, card: buildAskQuestionCard({ request, status: 'pending' }),
        replyToMessageId: threadRootId, replyInThread: Boolean(threadRootId),
      });
      if (sentMsgId) updateAskRequestMeta(request.id, { messageId: sentMsgId });
      feishuCtx = { client, patchCard: feishuApi.patchCard, messageId: sentMsgId || '' };
    } catch (err) {
      writeDecision({
        decision: 'deny',
        reason: `Failed to send Feishu interactive question card (${err?.message || err}). Briefly list the options in plain text and wait for the user reply.`,
      });
      return;
    }
  }

  const outcome = await waitForAskDecision(request.id, { timeoutMs, pollMs: envTimeoutMs > 0 ? 40 : 300 });
  if (outcome.timedOut && feishuCtx?.messageId) {
    try { await feishuCtx.patchCard(feishuCtx.client, { messageId: feishuCtx.messageId, card: buildAskQuestionCard({ request, status: 'expired' }) }); } catch {}
  }
  writeDecision({ decision: 'deny', reason: formatAskHookReason(request, outcome) });
}

try {
  await run();
} catch (err) {
  writeDecision({
    decision: 'deny',
    reason: `Feishu interactive question hook error (${err?.message || err}). Briefly list the options in plain text and wait for the user reply.`,
  });
} finally {
  process.exit(0);
}
