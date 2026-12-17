import * as Lark from '@larksuiteoapi/node-sdk';
import { loadConfig, loadState, stripProcessProxyEnv, updateConfig, updateState } from './lib/config.mjs';
import { buildCard, consumePendingCommand, createFeishuClient, createStderrLogger, resolveLarkDomain } from './lib/feishu-api.mjs';
import { extractFeishuDocLinks, readFeishuDoc } from './lib/feishu-docs.mjs';
import { buildMultimodalPrompt, downloadMessageAttachments, extractInboundMessage, fetchQuotedMessageContext, maintainRuntimeStorage } from './lib/media.mjs';
import { computePluginCodeHash, consumePendingRestartNotice, createBackupSnapshot } from './lib/self-ops.mjs';
import { installTimestampedConsole, maskIdentifier } from './lib/io-utils.mjs';
import { enforceTempFullExpiry, formatHelpMarkdown, getOrCreateChatState, makeSessionKey, parseSessionKey, replySimpleCard, sendCardToTarget, stripMentions, toastCardResponse } from './lib/bridge-helpers.mjs';
import { createTaskRunner } from './lib/task-runner.mjs';
import { createUsageTracker } from './lib/agy-usage.mjs';
import { handleSlashCommand } from './lib/slash-commands.mjs';
import { handleBotMenuEvent, handleCardAction } from './lib/card-actions.mjs';

installTimestampedConsole();
const startedAt = Date.now(), bootCodeHash = computePluginCodeHash(), initialConfig = loadConfig();
stripProcessProxyEnv(initialConfig.feishu.proxy);
if (!initialConfig.feishu.appId || !initialConfig.feishu.appSecret) {
  console.error('[feishu-remote] Missing appId or appSecret. Run `cli.mjs setup` first.');
  process.exit(1);
}

const client = createFeishuClient(initialConfig, { quiet: false });
const wsClient = new Lark.WSClient({
  appId: initialConfig.feishu.appId, appSecret: initialConfig.feishu.appSecret,
  domain: resolveLarkDomain(initialConfig.feishu.domain), logger: createStderrLogger('lark-ws'), loggerLevel: Lark.LoggerLevel.warn,
});

const seenMessageIds = new Set(), activeRuns = new Map(), chatQueues = new Map(), lastTaskByChat = new Map(), cardThreadMap = new Map(), chatModeCache = new Map();
let cachedBotOpenId = '', botInfoFetchedAt = 0, autoBindInProgress = false;

const setBounded = (col, key, val, limit) => {
  if (col.size >= limit) { const oldest = col.keys().next().value; if (oldest !== undefined) col.delete(oldest); }
  if (col instanceof Set) col.add(key); else col.set(key, val);
};

async function getBotOpenId() {
  if (cachedBotOpenId) return cachedBotOpenId;
  if (Date.now() - botInfoFetchedAt < 60_000) return '';
  botInfoFetchedAt = Date.now();
  try {
    const res = await client.request({ method: 'GET', url: '/open-apis/bot/v3/info' });
    const id = String(res?.bot?.open_id || res?.data?.bot?.open_id || '').trim();
    if (id) cachedBotOpenId = id;
  } catch {}
  return cachedBotOpenId;
}

function recordCardThread(cardMessageId, meta) {
  if (cardMessageId && meta?.threadRootId) setBounded(cardThreadMap, cardMessageId, { sessionKey: meta.sessionKey || makeSessionKey(meta.chatId, meta.threadRootId), threadRootId: meta.threadRootId, chatId: meta.chatId || '' }, 1500);
}

async function resolveTopicContext(message, chatId, chatType) {
  if (chatType === 'p2p' || !chatId) return { isTopicThread: false, threadRootId: '', sessionKey: chatId };
  let chatMode = message.thread_id ? 'topic' : chatModeCache.get(chatId);
  if (!chatMode && chatId.startsWith('oc_')) {
    try {
      const res = await client.im.v1.chat.get({ path: { chat_id: chatId } });
      if (res && typeof res.code === 'number' && res.code !== 0) throw new Error(`chat.get code=${res.code}`);
      chatMode = res?.data?.chat_mode || 'group';
      setBounded(chatModeCache, chatId, chatMode, 500);
    } catch {
      chatMode = 'group';
    }
  }
  if (chatMode === 'topic') {
    const threadRootId = message.root_id || message.message_id;
    return { isTopicThread: Boolean(threadRootId), threadRootId, sessionKey: makeSessionKey(chatId, threadRootId) };
  }
  return { isTopicThread: false, threadRootId: '', sessionKey: chatId };
}

function markMessageSeen(messageId) {
  if (!messageId) return false;
  if (seenMessageIds.has(messageId)) return true;
  setBounded(seenMessageIds, messageId, null, 2000);
  return false;
}

async function stopWsForRestart() {
  const hadActive = activeRuns.size > 0 || (runner.listPersistentSessions?.().length || 0) > 0;
  for (const running of activeRuns.values()) try { running.controller.abort(); } catch {}
  try { runner.sessionPool?.disposeAll?.({ immediate: true }); } catch {}
  chatQueues.clear();
  try { wsClient.close({ force: true }); } catch {}
  if (hadActive) {
    const deadline = Date.now() + 1700;
    while (Date.now() < deadline && (runner.listPersistentSessions?.().length || 0) > 0) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

const usageTracker = createUsageTracker();
const runner = createTaskRunner({ client, activeRuns, chatQueues, lastTaskByChat, recordCardThread, usageTracker });
const ctx = { client, startedAt, bootCodeHash, activeRuns, chatQueues, lastTaskByChat, cardThreadMap, chatModeCache, recordCardThread, runner, usageTracker, stopWsForRestart };

async function handleIncomingMessage(rawEvent) {
  const payload = rawEvent?.message ? rawEvent : rawEvent?.event || rawEvent;
  const sender = payload?.sender, message = payload?.message;
  if (!sender || !message || sender.sender_type !== 'user' || markMessageSeen(message.message_id)) return;
  const createMs = Number(message.create_time || 0);
  if (createMs > 0 && Date.now() - createMs > 5 * 60 * 1000) return;

  const config = loadConfig(), openId = sender.sender_id?.open_id || '', chatId = message.chat_id || '', chatType = message.chat_type || 'p2p', messageId = message.message_id || '';
  if (!openId || !chatId || !messageId) return;

  if (chatType === 'group') {
    const policy = config.security.groupPolicy || 'mention';
    if (policy === 'off') return;
    if (policy === 'mention') {
      const mentions = Array.isArray(message.mentions) ? message.mentions : [];
      if (mentions.length === 0) return;
      const botId = await getBotOpenId();
      if (!botId) { console.warn('[feishu-remote] Skipping group mention check: unable to resolve bot open_id (fail-closed)'); return; }
      if (!mentions.some((m) => (m?.id?.open_id || m?.open_id || '') === botId)) return;
    }
  }

  const { supported, text: rawText, msgType, attachments } = extractInboundMessage(message);
  const text = stripMentions(rawText, message.mentions);
  let allowed = config.security.allowedOpenIds || [], justBound = false;

  if (allowed.length === 0 && config.security.autoBindFirstUser && chatType === 'p2p') {
    if (autoBindInProgress) return;
    autoBindInProgress = true;
    let boundNow = false;
    try {
      const updatedCfg = updateConfig((latest) => {
        if ((latest.security?.allowedOpenIds || []).length === 0 && latest.security?.autoBindFirstUser) {
          latest.security.allowedOpenIds = [openId]; latest.security.autoBindFirstUser = false;
          if (!latest.notifications.defaultReceiveId) { latest.notifications.defaultReceiveId = openId; latest.notifications.defaultReceiveIdType = 'open_id'; }
          boundNow = true;
        }
      });
      allowed = updatedCfg.security?.allowedOpenIds || []; config.security = updatedCfg.security; config.notifications = updatedCfg.notifications;
    } finally { autoBindInProgress = false; }
    if (!boundNow) {
      await replySimpleCard(client, messageId, { title: '🔒 未授权访问', template: 'grey', markdown: `当前机器人已由其他用户绑定或已关闭自动绑定。\n你的 \`open_id\` 为：\`${openId}\`` });
      return;
    }
    justBound = true;
    console.error(`[feishu-remote] Auto-bound first p2p user open_id=${maskIdentifier(openId)}`);
    await replySimpleCard(client, messageId, { title: '🎉 绑定成功，已授权为主人账号', template: 'green', markdown: `已将你的飞书 \`open_id\`（\`${openId}\`）设为唯一授权白名单。\n\n${formatHelpMarkdown()}`, buttonRows: [[{ label: '⚙️ 打开控制面板', type: 'primary', value: { cmd: 'panel' } }]] });
    if (attachments.length === 0 && (!supported || !text || new Set(['你好', 'hi', 'hello', 'hey', '/bind', '/start', '开始']).has(text.toLowerCase()))) {
      updateState((s) => { if (s.lastP2pChatByOpenId[openId] !== chatId) s.lastP2pChatByOpenId[openId] = chatId; });
      return;
    }
  } else if (!openId || allowed.length === 0 || !allowed.includes(openId)) {
    if (chatType === 'p2p') {
      await replySimpleCard(client, messageId, {
        title: '🔒 未授权访问', template: 'grey',
        markdown: allowed.length === 0 ? `当前机器人未配置允许白名单且已关闭自动绑定（Fail-Closed）。\n请在主机运行以下命令添加你的 \`open_id\`：\n\`cli.mjs setup --allow-open-id ${openId || '<OPEN_ID>'}\`` : `当前机器人仅限白名单用户使用。\n你的 \`open_id\` 为：\`${openId}\`\n\n如需授权，请在主机运行：\n\`cli.mjs setup --allow-open-id ${openId}\``,
      });
    }
    return;
  }

  if (chatType === 'p2p') {
    if (chatModeCache.get(chatId) !== 'p2p') setBounded(chatModeCache, chatId, 'p2p', 500);
    if (loadState().lastP2pChatByOpenId?.[openId] !== chatId) updateState((s) => { s.lastP2pChatByOpenId[openId] = chatId; });
  }
  const { isTopicThread, threadRootId, sessionKey } = await resolveTopicContext(message, chatId, chatType);
  if (isTopicThread && chatId && loadState().lastTopicChatId !== chatId) updateState((s) => { s.lastTopicChatId = chatId; });
  const runKey = sessionKey || chatId || openId, replyTargetId = isTopicThread ? (threadRootId || messageId) : messageId;

  if (!supported) {
    if (!justBound) {
      const sentErrId = await replySimpleCard(client, replyTargetId, { title: 'ℹ️ 暂不支持该消息类型', template: 'grey', markdown: `当前支持文本、富文本、任务(todo)、图片/截图、文件和语音消息，暂不支持 \`${msgType || 'unknown'}\` 类型。`, replyInThread: isTopicThread });
      if (isTopicThread && sentErrId) recordCardThread(sentErrId, { sessionKey: runKey, threadRootId, chatId });
    }
    return;
  }
  if (!text && attachments.length === 0) return;
  if (text.startsWith('/') && attachments.length === 0 && await handleSlashCommand(ctx, { text, chatId, openId, messageId, sessionKey: runKey, threadRootId, replyInThread: isTopicThread, config })) return;

  let quoted = null;
  let quoteFetchFailed = false;
  if (message.parent_id) {
    const chatRow = loadState().chats?.[runKey];
    if (!(isTopicThread && message.parent_id === threadRootId && (chatRow?.conversationId || chatRow?.pendingHandoff || chatRow?.originDesktopSession))) {
      try { quoted = await fetchQuotedMessageContext(client, { parentId: message.parent_id, chatKey: chatId || openId }); } catch { quoted = null; }
      if (quoted?.fetchError) { quoteFetchFailed = true; quoted = null; }
    }
  }

  const docLinks = extractFeishuDocLinks([text, quoted?.text].filter(Boolean).join('\n')).slice(0, 2);
  const [docs, dlResult] = await Promise.all([
    Promise.all(docLinks.map((link) => readFeishuDoc(client, link.url, { maxChars: 16000, domain: config.feishu.domain }).catch((err) => ({ url: link.url, error: err?.message || String(err) })))),
    attachments.length > 0 ? downloadMessageAttachments(client, { messageId, chatKey: chatId || openId, attachments }) : Promise.resolve({ downloaded: [], failed: [] }),
  ]);
  const { downloaded, failed } = dlResult;
  if (attachments.length > 0 && downloaded.length === 0 && !text && !quoted && docs.length === 0) {
    const sentDlErrId = await replySimpleCard(client, replyTargetId, { title: '❌ 附件下载失败', template: 'red', markdown: `未能下载你发送的附件：\`${failed[0]?.error || '未知错误'}\`\n\n如提示无权限，请在飞书开放平台「权限管理」开通 **\`im:resource\`**（获取与上传图片或文件资源）并发布新版本。`, replyInThread: isTopicThread });
    if (isTopicThread && sentDlErrId) recordCardThread(sentDlErrId, { sessionKey: runKey, threadRootId, chatId });
    return;
  }

  let pendingResult = { applied: false, prefix: '' };
  if (loadState().chats?.[runKey]?.pendingCommand) {
    updateState((ps) => { pendingResult = consumePendingCommand(getOrCreateChatState(ps, runKey, config), text, { hasAttachments: attachments.length > 0 || downloaded.length > 0 }); });
  }
  const appliedPrefix = pendingResult.applied ? pendingResult.prefix : '';
  const hasContext = Boolean(downloaded.length > 0 || failed.length > 0 || (quoted && (quoted.text || quoted.downloaded?.length > 0)) || docs.length > 0);
  const basePrompt = hasContext ? buildMultimodalPrompt({ text, downloaded, failed, quoted, docs }) : text;
  const finalPrompt = appliedPrefix ? (basePrompt ? `${appliedPrefix} ${basePrompt}` : appliedPrefix) : basePrompt;

  const allFiles = [...downloaded, ...(quoted?.downloaded || [])];
  const kindLabels = [...new Set(allFiles.map((d) => ({ image: '图片', audio: '语音', media: '视频' }[d.kind] || '文件')))];
  const okDocs = docs.filter((d) => !d.error).length;
  const noteParts = [
    appliedPrefix ? `🧩 已自动附加前缀 \`${appliedPrefix}\`` : '',
    quoted && (quoted.text || quoted.downloaded?.length > 0) ? '↩️ 已带入引用消息' : (quoteFetchFailed ? '⚠️ 引用消息读取失败（可能缺少 `im:message:readonly` 权限）' : ''),
    docs.length > 0 ? (okDocs > 0 ? `📄 已读取 ${okDocs} 篇云文档` : '⚠️ 云文档读取受限') : '',
    downloaded.length > 0 ? `📎 已接收 ${downloaded.length} 个附件（${kindLabels.join('、')}）` : (failed.length > 0 ? '⚠️ 附件下载失败' : ''),
  ].filter(Boolean);
  const tag = kindLabels.length > 0 ? `[${kindLabels.join('/')}]` : docs.length > 0 ? '[云文档]' : quoted ? '[引用]' : '';
  const rawPreview = text ? (tag ? `${tag} ${text}` : text) : allFiles[0]?.fileName ? `${tag} ${allFiles[0].fileName}` : docs[0]?.title ? `[云文档] ${docs[0].title}` : '多模态上下文分析';
  await runner.enqueueOrExecutePrompt({ text: finalPrompt, displayPreview: appliedPrefix ? `${appliedPrefix} ${rawPreview}` : rawPreview, attachmentNote: noteParts.join(' · '), chatId, openId, messageId, sessionKey: runKey, threadRootId, replyInThread: isTopicThread, config });
}

const dispatcher = new Lark.EventDispatcher({ logger: createStderrLogger('lark-event'), loggerLevel: Lark.LoggerLevel.warn }).register({
  'im.message.receive_v1': async (data) => { void handleIncomingMessage(data).catch((e) => console.error('[feishu-remote] Unhandled message worker error:', e)); },
  'card.action.trigger': async (data) => {
    const started = Date.now();
    try {
      const result = await handleCardAction(ctx, data), elapsed = Date.now() - started;
      if (elapsed >= 1000) {
        let rawVal = (data?.action || data?.event?.action)?.value;
        if (typeof rawVal === 'string') { try { rawVal = JSON.parse(rawVal); } catch { rawVal = {}; } }
        console.error(`[feishu-remote] Slow card action cmd=${String(rawVal?.cmd || 'unknown')} took ${elapsed}ms`);
      }
      return result;
    } catch (err) { console.error('[feishu-remote] Unhandled card action error:', err); return toastCardResponse('error', '操作处理失败'); }
  },
  'application.bot.menu_v6': async (data) => { void handleBotMenuEvent(ctx, data).catch((e) => console.error('[feishu-remote] Unhandled bot menu error:', e)); },
  'im.message.reaction.created_v1': async () => {},
  'im.message.reaction.deleted_v1': async () => {},
});

let shuttingDown = false;
const shutdown = async (sig) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.error(`[feishu-remote] Received ${sig}, shutting down...`);
  try { await stopWsForRestart(); } catch {}
  process.exit(0);
};
process.on('SIGINT', () => { void shutdown('SIGINT'); });
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('unhandledRejection', (reason) => console.error('[feishu-remote] Unhandled promise rejection:', reason));

setInterval(() => {
  try {
    const now = Date.now(), peek = loadState();
    if (!Object.entries(peek.chats || {}).some(([k, c]) => !activeRuns.has(k) && c?.mode === 'full' && Number(c?.fullExpiresAt || 0) > 0 && now >= Number(c.fullExpiresAt))) return;
    const cfg = loadConfig(), notifications = [];
    updateState((s) => {
      let mutated = false;
      for (const [k, c] of Object.entries(s.chats || {})) {
        if (activeRuns.has(k) || !enforceTempFullExpiry(s, c).expired) continue;
        c.persistentSession = false; mutated = true;
        notifications.push({ key: k, revertedTo: c.mode, lastP2pChatByOpenId: s.lastP2pChatByOpenId || {} });
      }
      if (!mutated) return false;
    });
    for (const item of notifications) {
      runner.releasePersistentSession?.(item.key);
      const { chatId: parsedChatId, threadRootId } = parseSessionKey(item.key);
      const targetChatId = parsedChatId.startsWith('oc_') ? parsedChatId : (item.lastP2pChatByOpenId?.[parsedChatId] || '');
      const fallbackReceiveId = cfg.notifications.defaultReceiveId || cfg.security.allowedOpenIds?.[0] || '';
      const targetOpenId = parsedChatId.startsWith('ou_') ? parsedChatId : (/^oc_/i.test(fallbackReceiveId) ? '' : fallbackReceiveId);
      const effectiveChatId = targetChatId || (/^oc_/i.test(fallbackReceiveId) ? fallbackReceiveId : '');
      void sendCardToTarget(client, { chatId: effectiveChatId, openId: targetOpenId, replyToMessageId: threadRootId, replyInThread: Boolean(threadRootId), card: buildCard({ title: '🛡️ 临时全权限已到期', template: 'grey', markdown: `临时全权限已到期，系统已自动切回 \`${item.revertedTo}\` 安全模式。`, buttonRows: [[{ label: '⚙️ 打开控制面板', value: { cmd: 'panel' } }]] }) })
        .then((sentId) => { if (threadRootId && sentId) recordCardThread(sentId, { sessionKey: item.key, threadRootId, chatId: targetChatId }); }).catch(() => {});
    }
  } catch (err) { console.error('[feishu-remote] Temp-full watcher error:', err?.message || err); }
}, 30_000).unref();

setInterval(() => { try { maintainRuntimeStorage(); } catch {} }, 86_400_000).unref();
console.error(`[feishu-remote] Starting Feishu WebSocket bridge (domain=${initialConfig.feishu.domain}, hash=${bootCodeHash.slice(0, 8)})...`);
wsClient.start({ eventDispatcher: dispatcher }).catch((err) => { console.error('[feishu-remote] WSClient fatal error:', err); process.exit(1); });

setImmediate(() => {
  try { const m = maintainRuntimeStorage(); if (m.outLog.pruned || m.errLog.pruned) console.error(`[feishu-remote] Pruned oversized daemon logs (out: ${m.outLog.pruned}, err: ${m.errLog.pruned})`); } catch (e) { console.error('[feishu-remote] Startup storage maintenance error:', e?.message || e); }
  try { const snap = createBackupSnapshot({ reason: 'startup', knownHash: bootCodeHash }); if (snap.created) console.error(`[feishu-remote] Saved startup snapshot ${snap.snapshot.id}`); } catch (e) { console.error('[feishu-remote] Startup snapshot error:', e?.message || e); }
});
setTimeout(() => { try { void usageTracker.refreshInBackground(loadConfig()); } catch {} }, 4000).unref();
setTimeout(() => {
  const notice = consumePendingRestartNotice();
  if (!notice?.requestedAt || Date.now() - Number(notice.requestedAt) >= 300_000) return;
  const isRollback = notice.action === 'rollback', isUpdate = notice.action === 'update', threadRootId = String(notice.threadRootId || '').trim();
  let sentInThread = Boolean(threadRootId) && notice.replyInThread !== false;
  const versionLine = isUpdate && notice.newVersion ? `- **版本变更**：\`v${notice.previousVersion || '?'} (${notice.previousCommit || '-'}) → v${notice.newVersion} (${notice.newCommit || '-'})\`` : '';
  const card = buildCard({
    title: isRollback ? '✅ 已回滚并重启上线' : isUpdate ? '✅ 插件已升级并重启上线' : '✅ 飞书桥接已安全重启上线', template: 'green',
    markdown: [versionLine, `- **当前运行版本**：\`${bootCodeHash.slice(0, 8)}\``, notice.previousHash ? `- **切换前版本**：\`${String(notice.previousHash).slice(0, 8)}\`` : '', (isRollback || isUpdate) && notice.snapshotId ? `- **${isUpdate ? '升级前备份快照' : '恢复快照'}**：\`${notice.snapshotId}\`` : '', `- **进程 PID**：\`${process.pid}\``].filter(Boolean).join('\n'),
    buttonRows: [[{ label: '⚙️ 打开控制面板', type: 'primary', value: { cmd: 'panel' } }, { label: '⏪ 快照回滚', value: { cmd: 'ops' } }]],
  });
  const sendP = sentInThread
    ? sendCardToTarget(client, { chatId: notice.chatId || '', openId: notice.openId || '', replyToMessageId: threadRootId, replyInThread: true, card }).catch((err) => { console.error('[feishu-remote] Post-restart thread reply failed, falling back to chat:', err?.message || err); sentInThread = false; return sendCardToTarget(client, { chatId: notice.chatId || '', openId: notice.openId || '', card }); })
    : sendCardToTarget(client, { chatId: notice.chatId || '', openId: notice.openId || '', card });
  void sendP.then((sentId) => { if (sentInThread && threadRootId && sentId) recordCardThread(sentId, { sessionKey: notice.sessionKey || makeSessionKey(notice.chatId || '', threadRootId), threadRootId, chatId: notice.chatId || '' }); }).catch((e) => console.error('[feishu-remote] Failed to send post-restart confirmation card:', e?.message || e));
}, 1500);
