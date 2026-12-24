import * as Lark from '@larksuiteoapi/node-sdk';
import { loadConfig, loadConfigReadonly, loadStateReadonly, stripProcessProxyEnv, updateConfig, updateState } from './lib/config.mjs';
import { buildCard, consumePendingCommand, createFeishuClient, createStderrLogger, resolveLarkDomain } from './lib/feishu-api.mjs';
import { extractFeishuDocLinks, readFeishuDoc } from './lib/feishu-docs.mjs';
import { buildMultimodalPrompt, downloadMessageAttachments, extractInboundMessage, fetchQuotedMessageContext, formatAttachmentFailureHint, maintainRuntimeStorage } from './lib/media.mjs';
import { computePluginCodeHash, consumePendingRestartNotice, createBackupSnapshot } from './lib/self-ops.mjs';
import { installTimestampedConsole, maskIdentifier } from './lib/io-utils.mjs';
import { enforceTempFullExpiry, formatHelpMarkdown, getOrCreateChatState, makeSessionKey, parseSessionKey, replySimpleCard, sendCardToTarget, stripMentions, toastCardResponse } from './lib/bridge-helpers.mjs';
import { createTaskRunner } from './lib/task-runner.mjs';
import { createUsageTracker } from './lib/agy-usage.mjs';
import { listAgyModels } from './lib/agy-runner.mjs';
import { refreshDisabledPluginsInBackground } from './lib/feishu-cards.mjs';
import { handleSlashCommand } from './lib/slash-commands.mjs';
import { handleBotMenuEvent, handleCardAction } from './lib/card-actions.mjs';

installTimestampedConsole();
const startedAt = Date.now(), bootCodeHash = computePluginCodeHash(), initialConfig = loadConfig();
stripProcessProxyEnv(initialConfig.feishu.proxy);
if (!initialConfig.feishu.appId || !initialConfig.feishu.appSecret) { console.error('[feishu-remote] Missing appId or appSecret. Run `cli.mjs setup` first.'); process.exit(1); }

const client = createFeishuClient(initialConfig, { quiet: false });
const wsClient = new Lark.WSClient({ appId: initialConfig.feishu.appId, appSecret: initialConfig.feishu.appSecret, domain: resolveLarkDomain(initialConfig.feishu.domain), logger: createStderrLogger('lark-ws'), loggerLevel: Lark.LoggerLevel.warn });
const seenMessageIds = new Set(), activeRuns = new Map(), chatQueues = new Map(), lastTaskByChat = new Map(), cardThreadMap = new Map(), chatModeCache = new Map();
let cachedBotOpenId = '', botInfoFetchedAt = 0, autoBindInProgress = false, shuttingDown = false;

const setBounded = (col, key, val, limit) => { if (col.size >= limit) col.delete(col.keys().next().value); col instanceof Set ? col.add(key) : col.set(key, val); };
async function getBotOpenId() {
  if (cachedBotOpenId || Date.now() - botInfoFetchedAt < 60_000) return cachedBotOpenId;
  botInfoFetchedAt = Date.now();
  try { const id = String((await client.request({ method: 'GET', url: '/open-apis/bot/v3/info' }))?.bot?.open_id || '').trim(); if (id) cachedBotOpenId = id; } catch {}
  return cachedBotOpenId;
}
const recordCardThread = (cardMsgId, meta) => { if (cardMsgId && meta?.threadRootId) setBounded(cardThreadMap, cardMsgId, { sessionKey: meta.sessionKey || makeSessionKey(meta.chatId, meta.threadRootId), threadRootId: meta.threadRootId, chatId: meta.chatId || '' }, 1500); };

async function resolveTopicContext(message, chatId, chatType) {
  if (chatType === 'p2p' || !chatId) return { isTopicThread: false, threadRootId: '', sessionKey: chatId };
  let mode = message.thread_id ? 'topic' : chatModeCache.get(chatId);
  if (!mode && chatId.startsWith('oc_')) {
    try { const res = await client.im.v1.chat.get({ path: { chat_id: chatId } }); if (typeof res?.code === 'number' && res.code !== 0) throw 0; mode = res?.data?.chat_mode || 'group'; setBounded(chatModeCache, chatId, mode, 500); } catch { mode = 'group'; }
  }
  if (mode === 'topic') { const rootId = message.root_id || message.message_id; return { isTopicThread: Boolean(rootId), threadRootId: rootId, sessionKey: makeSessionKey(chatId, rootId) }; }
  return { isTopicThread: false, threadRootId: '', sessionKey: chatId };
}

async function stopWsForRestart() {
  const hasKids = () => (runner.listPersistentSessions?.().length || 0) > 0 || Boolean(runner.acpClient?.isRunning?.()), had = activeRuns.size > 0 || hasKids();
  for (const r of activeRuns.values()) try { r.controller.abort(); } catch {}
  try { runner.sessionPool?.disposeAll?.({ immediate: true }); } catch {} try { runner.acpClient?.disposeAll?.({ immediate: true }); } catch {}
  chatQueues.clear(); try { wsClient.close({ force: true }); } catch {}
  if (had) { const dl = Date.now() + 1700; while (Date.now() < dl && hasKids()) await new Promise((r) => setTimeout(r, 100)); }
}

const usageTracker = createUsageTracker(), runner = createTaskRunner({ client, activeRuns, chatQueues, lastTaskByChat, recordCardThread, usageTracker });
const ctx = { client, startedAt, bootCodeHash, activeRuns, chatQueues, lastTaskByChat, cardThreadMap, chatModeCache, recordCardThread, runner, usageTracker, stopWsForRestart };

async function handleIncomingMessage(rawEvent) {
  const payload = rawEvent?.message ? rawEvent : rawEvent?.event || rawEvent, sender = payload?.sender, message = payload?.message;
  if (!sender || !message || sender.sender_type !== 'user') return;
  const messageId = message.message_id || '';
  if (messageId && (seenMessageIds.has(messageId) || (setBounded(seenMessageIds, messageId, null, 2000), false))) return;
  if (Number(message.create_time || 0) > 0 && Date.now() - Number(message.create_time) > 300_000) return;

  const config = loadConfig(), openId = sender.sender_id?.open_id || '', chatId = message.chat_id || '', chatType = message.chat_type || 'p2p';
  if (!openId || !chatId || !messageId) return;

  if (chatType === 'group') {
    const policy = config.security.groupPolicy || 'mention';
    if (policy === 'off') return;
    if (policy === 'mention') {
      const mentions = Array.isArray(message.mentions) ? message.mentions : []; if (!mentions.length) return;
      const botId = await getBotOpenId();
      if (!botId) { console.warn('[feishu-remote] Skipping group mention check: unable to resolve bot open_id (fail-closed)'); return; }
      if (!mentions.some((m) => (m?.id?.open_id || m?.open_id || '') === botId)) return;
    }
  }

  const { supported, text: rawText, msgType, attachments } = extractInboundMessage(message), text = stripMentions(rawText, message.mentions);
  let allowed = config.security.allowedOpenIds || [], justBound = false;
  if (!allowed.length && config.security.autoBindFirstUser && chatType === 'p2p') {
    if (autoBindInProgress) return;
    autoBindInProgress = true; let boundNow = false;
    try {
      const upd = updateConfig((l) => { if (!(l.security?.allowedOpenIds || []).length && l.security?.autoBindFirstUser) { l.security.allowedOpenIds = [openId]; l.security.autoBindFirstUser = false; if (!l.notifications.defaultReceiveId) { l.notifications.defaultReceiveId = openId; l.notifications.defaultReceiveIdType = 'open_id'; } boundNow = true; } });
      allowed = upd.security?.allowedOpenIds || []; config.security = upd.security; config.notifications = upd.notifications;
    } finally { autoBindInProgress = false; }
    if (!boundNow) return void replySimpleCard(client, messageId, { title: '🔒 未授权访问', template: 'grey', markdown: `当前机器人已由其他用户绑定或已关闭自动绑定。\n你的 \`open_id\` 为：\`${openId}\`` });
    justBound = true; console.error(`[feishu-remote] Auto-bound first p2p user open_id=${maskIdentifier(openId)}`);
    await replySimpleCard(client, messageId, { title: '🎉 绑定成功，已授权为主人账号', template: 'green', markdown: `已将你的飞书 \`open_id\`（\`${openId}\`）设为唯一授权白名单。\n\n${formatHelpMarkdown()}`, buttonRows: [[{ label: '⚙️ 打开控制面板', type: 'primary', value: { cmd: 'panel' } }]] });
    if (!attachments.length && (!supported || !text || new Set(['你好', 'hi', 'hello', 'hey', '/bind', '/start', '开始']).has(text.toLowerCase()))) { updateState((s) => { if (s.lastP2pChatByOpenId[openId] !== chatId) s.lastP2pChatByOpenId[openId] = chatId; }); return; }
  } else if (!openId || !allowed.length || !allowed.includes(openId)) {
    if (chatType === 'p2p') await replySimpleCard(client, messageId, { title: '🔒 未授权访问', template: 'grey', markdown: !allowed.length ? `当前机器人未配置允许白名单且已关闭自动绑定（Fail-Closed）。\n请在主机运行以下命令添加你的 \`open_id\`：\n\`cli.mjs setup --allow-open-id ${openId || '<OPEN_ID>'}\`` : `当前机器人仅限白名单用户使用。\n你的 \`open_id\` 为：\`${openId}\`\n\n如需授权，请在主机运行：\n\`cli.mjs setup --allow-open-id ${openId}\`` });
    return;
  }

  let st = loadStateReadonly();
  if (chatType === 'p2p') { if (chatModeCache.get(chatId) !== 'p2p') setBounded(chatModeCache, chatId, 'p2p', 500); if (st.lastP2pChatByOpenId?.[openId] !== chatId) st = updateState((s) => { s.lastP2pChatByOpenId[openId] = chatId; }); }
  const { isTopicThread, threadRootId, sessionKey } = await resolveTopicContext(message, chatId, chatType);
  if (isTopicThread && chatId && st.lastTopicChatId !== chatId) st = updateState((s) => { s.lastTopicChatId = chatId; });
  const runKey = sessionKey || chatId || openId, replyTargetId = isTopicThread ? (threadRootId || messageId) : messageId;
  const replyTracked = async (opts) => { const id = await replySimpleCard(client, replyTargetId, { ...opts, replyInThread: isTopicThread }); if (isTopicThread && id) recordCardThread(id, { sessionKey: runKey, threadRootId, chatId }); };

  if (!supported) { if (!justBound) await replyTracked({ title: 'ℹ️ 暂不支持该消息类型', template: 'grey', markdown: `当前支持文本、富文本、任务(todo)、图片/截图、文件和语音消息，暂不支持 \`${msgType || 'unknown'}\` 类型。` }); return; }
  if (!text && !attachments.length) return;
  if (text.startsWith('/') && !attachments.length && await handleSlashCommand(ctx, { text, chatId, openId, messageId, sessionKey: runKey, threadRootId, replyInThread: isTopicThread, config })) return;

  let quoted = null, quoteFail = false;
  const chatRow = st.chats?.[runKey];
  if (message.parent_id && !(isTopicThread && message.parent_id === threadRootId && (chatRow?.conversationId || chatRow?.pendingHandoff || chatRow?.originDesktopSession))) {
    try { quoted = await fetchQuotedMessageContext(client, { parentId: message.parent_id, chatKey: chatId || openId }); } catch { quoted = null; }
    if (quoted?.fetchError) { quoteFail = true; quoted = null; }
  }
  const docLinks = extractFeishuDocLinks([text, quoted?.text].filter(Boolean).join('\n')).slice(0, 2);
  const [docs, { downloaded, failed }] = await Promise.all([
    Promise.all(docLinks.map((l) => readFeishuDoc(client, l.url, { maxChars: 16000, domain: config.feishu.domain }).catch((e) => ({ url: l.url, error: e?.message || String(e) })))),
    attachments.length ? downloadMessageAttachments(client, { messageId, chatKey: chatId || openId, attachments }) : Promise.resolve({ downloaded: [], failed: [] }),
  ]);
  if (attachments.length && !downloaded.length && !text && !quoted && !docs.length) return replyTracked({ title: '❌ 附件下载失败', template: 'red', markdown: `未能下载你发送的附件：\`${failed[0]?.error || '未知错误'}\`\n\n${formatAttachmentFailureHint(failed)}` });

  let pendingResult = { applied: false, prefix: '' };
  if (chatRow?.pendingCommand) updateState((ps) => { pendingResult = consumePendingCommand(getOrCreateChatState(ps, runKey, config), text, { hasAttachments: Boolean(attachments.length || downloaded.length) }); });
  const prefix = pendingResult.applied ? pendingResult.prefix : '';
  const hasCtx = Boolean(downloaded.length || failed.length || quoted?.text || quoted?.downloaded?.length || docs.length);
  const basePrompt = hasCtx ? buildMultimodalPrompt({ text, downloaded, failed, quoted, docs }) : text;
  const allFiles = [...downloaded, ...(quoted?.downloaded || [])], kindLabels = [...new Set(allFiles.map((d) => ({ image: '图片', audio: '语音', media: '视频' }[d.kind] || '文件')))];
  const okDocs = docs.filter((d) => !d.error).length;
  const note = [prefix && `🧩 已自动附加前缀 \`${prefix}\``, quoted && (quoted.text || quoted.downloaded?.length) ? '↩️ 已带入引用消息' : (quoteFail ? '⚠️ 引用消息读取失败（可能缺少 `im:message:readonly` 权限）' : ''), docs.length ? (okDocs ? `📄 已读取 ${okDocs} 篇云文档` : '⚠️ 云文档读取受限') : '', downloaded.length ? `📎 已接收 ${downloaded.length} 个附件（${kindLabels.join('、')}）` : (failed.length ? '⚠️ 附件下载失败' : '')].filter(Boolean).join(' · ');
  const tag = kindLabels.length ? `[${kindLabels.join('/')}]` : docs.length ? '[云文档]' : quoted ? '[引用]' : '';
  const preview = text ? (tag ? `${tag} ${text}` : text) : allFiles[0]?.fileName ? `${tag} ${allFiles[0].fileName}` : docs[0]?.title ? `[云文档] ${docs[0].title}` : '多模态上下文分析';
  await runner.enqueueOrExecutePrompt({ text: prefix ? (basePrompt ? `${prefix} ${basePrompt}` : prefix) : basePrompt, displayPreview: prefix ? `${prefix} ${preview}` : preview, attachmentNote: note, mediaFiles: allFiles, chatId, openId, messageId, sessionKey: runKey, threadRootId, replyInThread: isTopicThread, config });
}

const dispatcher = new Lark.EventDispatcher({ logger: createStderrLogger('lark-event'), loggerLevel: Lark.LoggerLevel.warn }).register({
  'im.message.receive_v1': async (d) => { void handleIncomingMessage(d).catch((e) => console.error('[feishu-remote] Unhandled message worker error:', e)); },
  'card.action.trigger': async (d) => {
    const t0 = Date.now();
    try { const res = await handleCardAction(ctx, d); if (Date.now() - t0 >= 1000) { let rv = (d?.action || d?.event?.action)?.value; if (typeof rv === 'string') try { rv = JSON.parse(rv); } catch { rv = {}; } console.error(`[feishu-remote] Slow card action cmd=${String(rv?.cmd || 'unknown')} took ${Date.now() - t0}ms`); } return res; }
    catch (e) { console.error('[feishu-remote] Unhandled card action error:', e); return toastCardResponse('error', '操作处理失败'); }
  },
  'application.bot.menu_v6': async (d) => { void handleBotMenuEvent(ctx, d).catch((e) => console.error('[feishu-remote] Unhandled bot menu error:', e)); },
  'im.message.reaction.created_v1': async () => {}, 'im.message.reaction.deleted_v1': async () => {},
});

const shutdown = async (sig) => { if (shuttingDown) return; shuttingDown = true; console.error(`[feishu-remote] Received ${sig}, shutting down...`); try { await stopWsForRestart(); } catch {} process.exit(0); };
process.on('SIGINT', () => void shutdown('SIGINT')); process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('unhandledRejection', (r) => console.error('[feishu-remote] Unhandled promise rejection:', r));

setInterval(() => {
  try {
    const now = Date.now(), peek = loadStateReadonly();
    if (!Object.entries(peek.chats || {}).some(([k, c]) => !activeRuns.has(k) && c?.mode === 'full' && Number(c?.fullExpiresAt || 0) > 0 && now >= Number(c.fullExpiresAt))) return;
    const cfg = loadConfigReadonly(), notes = [];
    updateState((s) => { let mod = false; for (const [k, c] of Object.entries(s.chats || {})) if (!activeRuns.has(k) && enforceTempFullExpiry(s, c).expired) { c.persistentSession = false; mod = true; notes.push({ key: k, revertedTo: c.mode, p2p: s.lastP2pChatByOpenId || {} }); } if (!mod) return false; });
    for (const it of notes) {
      runner.releasePersistentSession?.(it.key);
      const { chatId: pc, threadRootId } = parseSessionKey(it.key), tc = pc.startsWith('oc_') ? pc : (it.p2p[pc] || ''), fb = cfg.notifications.defaultReceiveId || cfg.security.allowedOpenIds?.[0] || '';
      void sendCardToTarget(client, { chatId: tc || (/^oc_/i.test(fb) ? fb : ''), openId: pc.startsWith('ou_') ? pc : (/^oc_/i.test(fb) ? '' : fb), replyToMessageId: threadRootId, replyInThread: Boolean(threadRootId), card: buildCard({ title: '🛡️ 临时全权限已到期', template: 'grey', markdown: `临时全权限已到期，系统已自动切回 \`${it.revertedTo}\` 安全模式。`, buttonRows: [[{ label: '⚙️ 打开控制面板', value: { cmd: 'panel' } }]] }) }).then((id) => { if (threadRootId && id) recordCardThread(id, { sessionKey: it.key, threadRootId, chatId: tc }); }).catch(() => {});
    }
  } catch (e) { console.error('[feishu-remote] Temp-full watcher error:', e?.message || e); }
}, 30_000).unref();
setInterval(() => { try { maintainRuntimeStorage({ maxLogBytes: 2 * 1024 * 1024, keepLogBytes: 256 * 1024 }); } catch {} }, 86_400_000).unref();
setInterval(() => { try { refreshDisabledPluginsInBackground(loadConfigReadonly()); } catch {} }, 5 * 60_000).unref();

console.error(`[feishu-remote] Starting Feishu WebSocket bridge (domain=${initialConfig.feishu.domain}, hash=${bootCodeHash.slice(0, 8)})...`);
wsClient.start({ eventDispatcher: dispatcher }).catch((err) => { console.error('[feishu-remote] WSClient fatal error:', err); process.exit(1); });

setImmediate(() => {
  try { const m = maintainRuntimeStorage({ maxLogBytes: 2 * 1024 * 1024, keepLogBytes: 256 * 1024 }); if (m.outLog.pruned || m.errLog.pruned) console.error(`[feishu-remote] Pruned oversized daemon logs (out: ${m.outLog.pruned}, err: ${m.errLog.pruned})`); } catch {}
  try { const snap = createBackupSnapshot({ reason: 'startup', knownHash: bootCodeHash }); if (snap.created) console.error(`[feishu-remote] Saved startup snapshot ${snap.snapshot.id}`); } catch {}
});
setTimeout(() => {
  const cfg = loadConfigReadonly();
  try { void usageTracker.refreshInBackground(cfg); } catch {} try { refreshDisabledPluginsInBackground(cfg); } catch {}
  if (String(cfg?.agy?.engine || 'acp').trim().toLowerCase() === 'acp') try { void runner.acpClient?.prewarm?.(cfg); } catch {} else try { void listAgyModels(cfg).catch(() => {}); } catch {}
}, 2500).unref();
setTimeout(() => {
  const n = consumePendingRestartNotice(); if (!n?.requestedAt || Date.now() - Number(n.requestedAt) >= 300_000) return;
  const isRb = n.action === 'rollback', isUp = n.action === 'update', tRoot = String(n.threadRootId || '').trim(); let inThread = Boolean(tRoot) && n.replyInThread !== false;
  const card = buildCard({ title: isRb ? '✅ 已回滚并重启上线' : isUp ? '✅ 插件已升级并重启上线' : '✅ 飞书桥接已安全重启上线', template: 'green', markdown: [isUp && n.newVersion && `- **版本变更**：\`v${n.previousVersion || '?'} (${n.previousCommit || '-'}) → v${n.newVersion} (${n.newCommit || '-'})\``, `- **当前运行版本**：\`${bootCodeHash.slice(0, 8)}\``, n.previousHash && `- **切换前版本**：\`${String(n.previousHash).slice(0, 8)}\``, (isRb || isUp) && n.snapshotId && `- **${isUp ? '升级前备份快照' : '恢复快照'}**：\`${n.snapshotId}\``, `- **进程 PID**：\`${process.pid}\``].filter(Boolean).join('\n'), buttonRows: [[{ label: '⚙️ 打开控制面板', type: 'primary', value: { cmd: 'panel' } }, { label: '⏪ 快照回滚', value: { cmd: 'ops' } }]] });
  const sendP = inThread ? sendCardToTarget(client, { chatId: n.chatId || '', openId: n.openId || '', replyToMessageId: tRoot, replyInThread: true, card }).catch(() => { inThread = false; return sendCardToTarget(client, { chatId: n.chatId || '', openId: n.openId || '', card }); }) : sendCardToTarget(client, { chatId: n.chatId || '', openId: n.openId || '', card });
  void sendP.then((id) => { if (inThread && tRoot && id) recordCardThread(id, { sessionKey: n.sessionKey || makeSessionKey(n.chatId || '', tRoot), threadRootId: tRoot, chatId: n.chatId || '' }); }).catch(() => {});
}, 1500);
