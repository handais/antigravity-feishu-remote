if (process.env.FEISHU_REMOTE_BRIDGE_CHILD !== '1') process.exit(0);

const [{ default: fs }, { default: path }, { readStdinWithStatus }, { buildAskQuestionCard, createAskRequest, formatAskHookReason, normalizeAskQuestions, updateAskRequestMeta, waitForAskDecision }] = await Promise.all([
  import('node:fs'),
  import('node:path'),
  import('./lib/io-utils.mjs'),
  import('./lib/ask-question-bridge.mjs'),
]);

const writeDecision = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

function findLatestChatByConvId(chats, convId) {
  let best = null, bestAt = -1;
  for (const [k, c] of Object.entries(chats || {})) {
    if (!c || c.conversationId !== convId) continue;
    const at = Number(c.lastActiveAt || 0);
    if (!best || at > bestAt) { best = [k, c]; bestAt = at; }
  }
  return best;
}

async function run() {
  const { data: rawStdin, timedOut } = await readStdinWithStatus(2000);
  if (timedOut) { writeDecision({ decision: 'deny', reason: 'Feishu interactive question hook timed out reading stdin. Briefly list options in plain text.' }); return; }
  let payload = {};
  if (rawStdin.trim()) { try { payload = JSON.parse(rawStdin); } catch {} }

  const questions = normalizeAskQuestions(payload?.toolCall?.args?.questions);
  if (!questions.length) return;

  const { loadConfigReadonly, loadStateReadonly, resolveOwnerOpenId, stripProcessProxyEnv } = await import('./lib/config.mjs');
  const config = loadConfigReadonly(), state = loadStateReadonly(), cwd = String(payload?.cwd || process.cwd());
  const openId = resolveOwnerOpenId(config, process.env.FEISHU_REMOTE_OPEN_ID || '');
  let chatId = process.env.FEISHU_REMOTE_CHAT_ID || '', sessionKey = process.env.FEISHU_REMOTE_SESSION_KEY || '', threadRootId = process.env.FEISHU_REMOTE_THREAD_ROOT_ID || '';
  if (!chatId) {
    const convId = String(payload?.conversation_id || payload?.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
    const matched = convId ? findLatestChatByConvId(state.chats, convId) : null;
    if (matched) {
      sessionKey = matched[0];
      const idx = sessionKey.indexOf('#');
      chatId = idx >= 0 ? sessionKey.slice(0, idx) : sessionKey;
      threadRootId = idx >= 0 ? sessionKey.slice(idx + 1) : '';
    }
    if (!chatId) chatId = (openId ? state.lastP2pChatByOpenId?.[openId] : '') || '';
  }
  sessionKey = sessionKey || chatId || openId;
  const configuredSec = 240, envMs = Number(process.env.FEISHU_REMOTE_TEST_ASK_TIMEOUT_MS || 0);
  const timeoutMs = Number.isFinite(envMs) && envMs > 0 ? envMs : configuredSec * 1000;

  const request = createAskRequest({ questions, cwd, chatId, openId, sessionKey, threadRootId, timeoutSeconds: configuredSec });
  const captureFile = process.env.FEISHU_REMOTE_TEST_CAPTURE_CARD_FILE;
  const skipSend = process.env.FEISHU_REMOTE_TEST_ASK_SKIP_SEND === '1' || Boolean(captureFile);
  let feishuCtx = null;

  if (captureFile) {
    fs.mkdirSync(path.dirname(captureFile), { recursive: true });
    fs.writeFileSync(captureFile, `${JSON.stringify({ request, card: buildAskQuestionCard({ request, status: 'pending' }) }, null, 2)}\n`, 'utf8');
  }
  if (!skipSend) {
    if (!config.feishu?.appId || !config.feishu?.appSecret || (!chatId && !openId)) {
      writeDecision({ decision: 'deny', reason: 'Failed to send Feishu interactive question card (missing Feishu target or credentials). Briefly list the options in plain text and wait for the user reply.' });
      return;
    }
    try {
      const [feishuApi, { sendCardToTarget }] = await Promise.all([import('./lib/feishu-api.mjs'), import('./lib/bridge-helpers.mjs')]);
      stripProcessProxyEnv(config.feishu.proxy);
      const client = feishuApi.createFeishuClient(config, { quiet: true });
      const sentMsgId = await sendCardToTarget(client, { chatId, openId, card: buildAskQuestionCard({ request, status: 'pending' }), replyToMessageId: threadRootId, replyInThread: Boolean(threadRootId) });
      if (sentMsgId) updateAskRequestMeta(request.id, { messageId: sentMsgId });
      feishuCtx = { client, patchCard: feishuApi.patchCard, messageId: sentMsgId || '' };
    } catch (err) {
      writeDecision({ decision: 'deny', reason: `Failed to send Feishu interactive question card (${err?.message || err}). Briefly list the options in plain text and wait for the user reply.` });
      return;
    }
  }

  const outcome = await waitForAskDecision(request.id, { timeoutMs, pollMs: envMs > 0 ? 40 : 300 });
  if (outcome.timedOut && feishuCtx?.messageId) {
    try { await feishuCtx.patchCard(feishuCtx.client, { messageId: feishuCtx.messageId, card: buildAskQuestionCard({ request, status: 'expired' }) }); } catch {}
  }
  writeDecision({ decision: 'deny', reason: formatAskHookReason(request, outcome) });
}

try { await run(); }
catch (err) { writeDecision({ decision: 'deny', reason: `Feishu interactive question hook error (${err?.message || err}). Briefly list the options in plain text and wait for the user reply.` }); }
finally { process.exit(0); }
