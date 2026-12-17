import fs from 'node:fs';
import path from 'node:path';

if (process.env.FEISHU_REMOTE_BRIDGE_CHILD !== '1') {
  process.exit(0);
}

const [
  { loadConfig, loadState, resolveOwnerOpenId, resolveRiskyApprovalEnabled, stripProcessProxyEnv },
  { readStdinWithStatus },
  { buildApprovalCard, classifyCommandRisk, classifyWritePathRisk, createApprovalRequest, updateApprovalRequestMeta, waitForApprovalDecision },
] = await Promise.all([
  import('./lib/config.mjs'),
  import('./lib/io-utils.mjs'),
  import('./lib/command-guard.mjs'),
]);

const writeDecision = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

async function run() {
  const { data: rawStdin, timedOut } = await readStdinWithStatus(2000);
  if (timedOut) {
    writeDecision({ decision: 'deny', reason: 'Approval hook timed out reading stdin payload (fail-closed).' });
    return;
  }
  let payload = {};
  if (rawStdin.trim()) {
    try { payload = JSON.parse(rawStdin); }
    catch {
      writeDecision({ decision: 'deny', reason: 'Approval hook received invalid JSON payload (fail-closed).' });
      return;
    }
  }

  const WRITE_TOOL_NAMES = new Set(['write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'create_file', 'apply_patch']);
  const rawCommandLine = String(payload?.toolCall?.args?.CommandLine ?? payload?.toolCall?.args?.command ?? '').trim();
  const toolName = String(payload?.toolCall?.name || payload?.toolName || '').trim().toLowerCase();
  const targetWritePath = String(
    payload?.toolCall?.args?.Path ?? payload?.toolCall?.args?.TargetFile ?? payload?.toolCall?.args?.file_path ??
    payload?.toolCall?.args?.path ?? payload?.toolCall?.args?.target_file ?? payload?.toolCall?.args?.FilePath ?? ''
  ).trim();
  const isWriteTool = !rawCommandLine && Boolean(targetWritePath) && (WRITE_TOOL_NAMES.has(toolName) || !toolName);
  const commandLine = rawCommandLine || (isWriteTool ? `[${toolName || 'write_file'}] ${targetWritePath}` : '');
  if (!commandLine) return;

  const cwd = String(payload?.cwd || process.cwd());
  const risk = rawCommandLine ? classifyCommandRisk(rawCommandLine) : classifyWritePathRisk(targetWritePath, { baseCwd: cwd });
  if (!risk.risky) return;

  if (String(process.env.FEISHU_REMOTE_MODE || '').trim().toLowerCase() === 'plan') {
    writeDecision({ decision: 'deny', reason: 'Risky operation blocked in read-only plan mode (fail-closed).' });
    return;
  }

  const config = loadConfig();
  if (!resolveRiskyApprovalEnabled(config)) return;

  const state = loadState();
  const openId = resolveOwnerOpenId(config, process.env.FEISHU_REMOTE_OPEN_ID || '');
  const chatId = process.env.FEISHU_REMOTE_CHAT_ID || (openId ? state.lastP2pChatByOpenId?.[openId] : '') || '';
  const sessionKey = process.env.FEISHU_REMOTE_SESSION_KEY || chatId || openId;
  const threadRootId = process.env.FEISHU_REMOTE_THREAD_ROOT_ID || '';
  const configuredTimeoutSec = Math.max(15, Math.min(160, Number(config.security?.approvalTimeoutSeconds || 120)));
  const envTimeoutMs = Number(process.env.FEISHU_REMOTE_TEST_APPROVAL_TIMEOUT_MS || 0);
  const timeoutMs = Number.isFinite(envTimeoutMs) && envTimeoutMs > 0 ? envTimeoutMs : configuredTimeoutSec * 1000;

  const request = createApprovalRequest({
    commandLine, cwd, risk, chatId, openId, sessionKey, threadRootId, timeoutSeconds: configuredTimeoutSec,
  });

  const captureFile = process.env.FEISHU_REMOTE_TEST_CAPTURE_CARD_FILE;
  const skipSend = process.env.FEISHU_REMOTE_TEST_APPROVAL_SKIP_SEND === '1' || Boolean(captureFile);
  let feishuCtx = null;

  if (captureFile) {
    fs.mkdirSync(path.dirname(captureFile), { recursive: true });
    fs.writeFileSync(captureFile, `${JSON.stringify({ request, card: buildApprovalCard({ request, status: 'pending' }) }, null, 2)}\n`, 'utf8');
  }

  if (!skipSend) {
    if (!config.feishu?.appId || !config.feishu?.appSecret || (!chatId && !openId)) {
      writeDecision({ decision: 'deny', reason: 'Failed to send Feishu approval request (missing Feishu target or credentials, fail-closed).' });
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
        chatId, openId, card: buildApprovalCard({ request, status: 'pending' }),
        replyToMessageId: threadRootId, replyInThread: Boolean(threadRootId),
      });
      if (sentMsgId) updateApprovalRequestMeta(request.id, { messageId: sentMsgId });
      feishuCtx = { client, patchCard: feishuApi.patchCard, messageId: sentMsgId || '' };
    } catch (err) {
      writeDecision({ decision: 'deny', reason: `Failed to send Feishu approval request (fail-closed): ${err?.message || err}` });
      return;
    }
  }

  const outcome = await waitForApprovalDecision(request.id, { timeoutMs, pollMs: envTimeoutMs > 0 ? 40 : 300 });
  if (outcome.decision === 'allow') {
    writeDecision({ decision: 'allow' });
    return;
  }
  if (outcome.timedOut && feishuCtx?.messageId) {
    try { await feishuCtx.patchCard(feishuCtx.client, { messageId: feishuCtx.messageId, card: buildApprovalCard({ request, status: 'expired' }) }); } catch {}
  }
  writeDecision({
    decision: 'deny',
    reason: outcome.timedOut ? `Feishu approval timed out after ${configuredTimeoutSec}s (fail-closed).` : 'Denied by user via Feishu card.',
  });
}

try {
  await run();
} catch (err) {
  writeDecision({ decision: 'deny', reason: `Feishu approval hook error (fail-closed): ${err?.message || err}` });
} finally {
  process.exit(0);
}
