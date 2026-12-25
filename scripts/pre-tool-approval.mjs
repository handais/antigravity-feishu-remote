if (process.env.FEISHU_REMOTE_BRIDGE_CHILD !== '1') process.exit(0);

const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'create_file', 'apply_patch']);
const writeDecision = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

function readStdinWithStatus(timeoutMs = 2000) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve({ data: '', timedOut: false });
    let data = '', settled = false;
    const finish = (timedOut) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ data, timedOut }); } };
    const timer = setTimeout(() => finish(true), timeoutMs); timer.unref();
    process.stdin.setEncoding('utf8'); process.stdin.on('data', (c) => { data += c; }); process.stdin.on('end', () => finish(false)); process.stdin.on('error', () => finish(false)); process.stdin.resume();
  });
}

function findLatestChatByConvId(chats, convId) {
  let best = null, bestAt = -1;
  for (const [k, c] of Object.entries(chats || {})) {
    if (!c || c.conversationId !== convId) continue;
    const at = Number(c.lastActiveAt || 0);
    if (!best || at > bestAt) { best = [k, c]; bestAt = at; }
  }
  return best;
}

function splitSessionKey(key) {
  const s = String(key || '').trim(), idx = s.indexOf('#');
  return idx >= 0 ? { chatId: s.slice(0, idx), threadRootId: s.slice(idx + 1) } : { chatId: s, threadRootId: '' };
}

async function run() {
  const { data: rawStdin, timedOut } = await readStdinWithStatus(2000);
  if (timedOut) { writeDecision({ decision: 'deny', reason: 'Approval hook timed out reading stdin payload (fail-closed).' }); return; }
  let payload = {};
  if (rawStdin.trim()) {
    try { payload = JSON.parse(rawStdin); }
    catch { writeDecision({ decision: 'deny', reason: 'Approval hook received invalid JSON payload (fail-closed).' }); return; }
  }

  const args = payload?.toolCall?.args || {};
  const rawCmd = String(args.CommandLine ?? args.command ?? '').trim();
  const toolName = String(payload?.toolCall?.name || payload?.toolName || '').trim().toLowerCase();
  const targetWritePath = String(args.Path ?? args.TargetFile ?? args.file_path ?? args.path ?? args.target_file ?? args.FilePath ?? '').trim();
  const cwd = String(payload?.cwd || process.cwd());

  let commandLine = '', risk = { risky: false }, guardMod = null;
  if (rawCmd) {
    const { classifyCommandRisk } = await import('./lib/command-risk.mjs');
    commandLine = rawCmd;
    risk = classifyCommandRisk(rawCmd);
  } else if (toolName === 'apply_patch' || args.patch || args.Patch) {
    const { extractApplyPatchPaths } = await import('./lib/command-risk.mjs');
    const patchPaths = extractApplyPatchPaths(args.patch ?? args.Patch ?? args.input ?? '');
    if (patchPaths.length) {
      guardMod = await import('./lib/command-guard.mjs');
      for (const p of patchPaths) {
        const r = guardMod.classifyWritePathRisk(p, { baseCwd: cwd });
        if (r.risky) { commandLine = `[apply_patch] ${p}`; risk = r; break; }
      }
    }
  } else if (targetWritePath && (WRITE_TOOLS.has(toolName) || !toolName)) {
    guardMod = await import('./lib/command-guard.mjs');
    commandLine = `[${toolName || 'write_file'}] ${targetWritePath}`;
    risk = guardMod.classifyWritePathRisk(targetWritePath, { baseCwd: cwd });
  }
  if (!commandLine || !risk.risky) return;

  const [{ loadConfigReadonly, loadStateReadonly, resolveOwnerOpenId, resolveRiskyApprovalEnabled, stripProcessProxyEnv }, guard] = await Promise.all([
    import('./lib/config.mjs'),
    guardMod ? Promise.resolve(guardMod) : import('./lib/command-guard.mjs'),
  ]);
  const { buildApprovalCard, createApprovalRequest, updateApprovalRequestMeta, waitForApprovalDecision } = guard;
  const config = loadConfigReadonly(), state = loadStateReadonly();
  const convId = String(payload?.conversation_id || payload?.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  const matched = !process.env.FEISHU_REMOTE_CHAT_ID && convId ? findLatestChatByConvId(state.chats, convId) : null;
  const effectiveMode = String(process.env.FEISHU_REMOTE_MODE || matched?.[1]?.mode || '').trim().toLowerCase();
  if (effectiveMode === 'plan') { writeDecision({ decision: 'deny', reason: 'Risky operation blocked in read-only plan mode (fail-closed).' }); return; }
  if (!resolveRiskyApprovalEnabled(config)) return;

  const openId = resolveOwnerOpenId(config, process.env.FEISHU_REMOTE_OPEN_ID || '');
  let chatId = process.env.FEISHU_REMOTE_CHAT_ID || '', sessionKey = process.env.FEISHU_REMOTE_SESSION_KEY || '', threadRootId = process.env.FEISHU_REMOTE_THREAD_ROOT_ID || '';
  if (!chatId && matched) {
    sessionKey = matched[0];
    ({ chatId, threadRootId } = splitSessionKey(sessionKey));
  }
  if (!chatId) chatId = (openId ? state.lastP2pChatByOpenId?.[openId] : '') || '';
  sessionKey = sessionKey || chatId || openId;
  const configuredSec = Math.max(15, Math.min(160, Number(config.security?.approvalTimeoutSeconds || 120)));
  const envMs = Number(process.env.FEISHU_REMOTE_TEST_APPROVAL_TIMEOUT_MS || 0);
  const timeoutMs = Number.isFinite(envMs) && envMs > 0 ? envMs : configuredSec * 1000;

  const request = createApprovalRequest({ commandLine, cwd, risk, chatId, openId, sessionKey, threadRootId, timeoutSeconds: configuredSec });
  const captureFile = process.env.FEISHU_REMOTE_TEST_CAPTURE_CARD_FILE;
  const skipSend = process.env.FEISHU_REMOTE_TEST_APPROVAL_SKIP_SEND === '1' || Boolean(captureFile);
  let feishuCtx = null;

  if (captureFile) {
    const [{ default: fs }, { default: path }] = await Promise.all([import('node:fs'), import('node:path')]);
    fs.mkdirSync(path.dirname(captureFile), { recursive: true });
    fs.writeFileSync(captureFile, `${JSON.stringify({ request, card: buildApprovalCard({ request, status: 'pending' }) }, null, 2)}\n`, 'utf8');
  }
  if (!skipSend) {
    if (!config.feishu?.appId || !config.feishu?.appSecret || (!chatId && !openId)) {
      writeDecision({ decision: 'deny', reason: 'Failed to send Feishu approval request (missing Feishu target or credentials, fail-closed).' });
      return;
    }
    try {
      const [feishuApi, { sendCardToTarget }] = await Promise.all([import('./lib/feishu-api.mjs'), import('./lib/bridge-helpers.mjs')]);
      stripProcessProxyEnv(config.feishu.proxy);
      const client = feishuApi.createFeishuClient(config, { quiet: true });
      const sentMsgId = await sendCardToTarget(client, { chatId, openId, card: buildApprovalCard({ request, status: 'pending' }), replyToMessageId: threadRootId, replyInThread: Boolean(threadRootId) });
      if (sentMsgId) updateApprovalRequestMeta(request.id, { messageId: sentMsgId });
      feishuCtx = { client, patchCard: feishuApi.patchCard, messageId: sentMsgId || '' };
    } catch (err) {
      writeDecision({ decision: 'deny', reason: `Failed to send Feishu approval request (fail-closed): ${err?.message || err}` });
      return;
    }
  }

  const outcome = await waitForApprovalDecision(request.id, { timeoutMs, pollMs: envMs > 0 ? 40 : 300 });
  if (outcome.decision === 'allow') { writeDecision({ decision: 'allow' }); return; }
  if (outcome.timedOut && feishuCtx?.messageId) {
    try { await feishuCtx.patchCard(feishuCtx.client, { messageId: feishuCtx.messageId, card: buildApprovalCard({ request, status: 'expired' }) }); } catch {}
  }
  writeDecision({ decision: 'deny', reason: outcome.timedOut ? `Feishu approval timed out after ${configuredSec}s (fail-closed).` : 'Denied by user via Feishu card.' });
}

try { await run(); }
catch (err) { writeDecision({ decision: 'deny', reason: `Feishu approval hook error (fail-closed): ${err?.message || err}` }); }
finally { process.exit(0); }
