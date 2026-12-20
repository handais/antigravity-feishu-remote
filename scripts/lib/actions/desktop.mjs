import fs from 'node:fs';
import { updateState } from '../config.mjs';
import { buildCard, buildDesktopSessionPreviewCard, buildDesktopSessionsCard, deliverFinalCard, patchCard, sanitizeForFeishuMarkdown, sendCard, stampCardThreadRoot } from '../feishu-api.mjs';
import { buildDesktopHandoffContext, extractLatestAskQuestion, getDesktopSessionDetail, listDesktopSessions } from '../desktop-sessions.mjs';
import { buildHandoffCard, copyToSystemClipboardAsync, readMobileSession, writeHandoffSnapshot } from '../mobile-handoff.mjs';
import { expandHomePath, getOrCreateChatState, makeSessionKey, recordRecentConversation, resolveDefaultTopicChatId, respondCardOrSend, toastCardResponse } from '../bridge-helpers.mjs';

const SUMMARIZE_PROMPT = '请结合接管到的历史上下文与当前工作目录现状（如文件与最近改动），用要点简要汇报当前进展、已完成事项与下一步建议。';

export function applyDesktopTakeover({ chatState, convId, fallbackCwd = '', fallbackSummary = '', detail = undefined }) {
  const d = detail !== undefined ? detail : getDesktopSessionDetail(convId), resolvedId = d?.id || convId, rawCwd = d?.workspace || fallbackCwd;
  if (rawCwd) try { const r = expandHomePath(rawCwd, chatState.cwd); if (fs.statSync(r).isDirectory()) chatState.cwd = r; } catch {}
  const mode = d?.takeoverMode === 'handoff' ? 'handoff' : 'native', title = d?.title || fallbackSummary || '(电脑端接管对话)';
  Object.assign(chatState, { topicClosed: false, persistentSession: false, pendingCommand: null, lastTurnArtifacts: null, sessionGeneration: (Number(chatState.sessionGeneration) || 0) + 1 });
  if (mode === 'handoff' && d) {
    chatState.conversationId = '';
    chatState.originDesktopSession = { id: d.id, title, source: d.source, workspace: chatState.cwd, takenOverAt: Date.now(), desktopLastModifiedMs: d.lastModifiedMs || 0, desktopStepCount: d.stepCount || 0 };
    chatState.pendingHandoff = { id: d.id, title, source: d.source, cwd: chatState.cwd, contextBlock: buildDesktopHandoffContext(d), createdAt: Date.now() };
  } else { chatState.conversationId = resolvedId; chatState.pendingHandoff = null; chatState.originDesktopSession = null; recordRecentConversation(chatState, resolvedId, title, { cwd: chatState.cwd }); }
  return { mode, detail: d, resolvedId, title };
}

export function pushDesktopLastReply({ client, targetChatId, openId, threadRootId, runKey, recordCardThread }, detail, fallbackTitle = '') {
  const replyText = String(detail?.lastAssistantReply || '').trim(); if (!replyText) return false;
  const rawTitle = String(detail?.title || fallbackTitle || '(无标题对话)').replace(/[`\r\n]+/g, ' ').trim();
  const quote = [`> 💻 来自「${detail?.sourceLabel || '电脑端'}」· **${sanitizeForFeishuMarkdown(rawTitle)}**（\`${String(detail?.id || '').slice(0, 8) || '-'}\`）`, detail?.lastAssistantReplyTruncated && `> ⚠️ 原回复共 ${detail.lastAssistantReplyTotalChars} 字，当前展示前 ${replyText.length} 字`].filter(Boolean);
  void deliverFinalCard(client, { chatId: targetChatId, receiveId: openId, receiveIdType: 'open_id', replyTargetMessageId: threadRootId, replyInThread: Boolean(threadRootId), title: '💬 电脑端最新模型回复', template: 'wathet', markdown: `${quote.join('\n')}\n\n${replyText}`, footer: detail?.lastAssistantReplyTotalChars ? `来自电脑端最后一条模型回复 · 共 ${detail.lastAssistantReplyTotalChars} 字` : '来自电脑端最后一条模型回复', buttonRows: [[{ label: '⚙️ 控制面板', value: { cmd: 'panel' } }, { label: '💻 电脑对话', value: { cmd: 'desktop_list', filter: 'all' } }]] })
    .then((ids) => { if (threadRootId && Array.isArray(ids)) for (const id of ids) if (id) recordCardThread(id, { sessionKey: runKey, threadRootId, chatId: targetChatId }); })
    .catch((e) => console.error('[feishu-remote] pushDesktopLastReply error:', e?.message || e));
  return true;
}

export async function handleDesktopAction(actionCtx) {
  const { client, activeRuns, runner, recordCardThread, config, state, chatState, openId, targetChatId, threadRootId, runKey, value, cmd, arg, inplace, sendToTarget } = actionCtx;
  const replyOpts = { client, targetChatId, openId, threadRootId, runKey, recordCardThread }, wrapSlow = (toast, fn) => (typeof actionCtx.runWithinBudget === 'function' ? actionCtx.runWithinBudget(toast, fn) : fn());

  if (cmd === 'desktop_list') { const filter = String(value?.filter || 'all'), query = String(value?.query || ''), items = listDesktopSessions({ query, filter, limit: 10 }); return respondCardOrSend({ inplace, sendToTarget, inplaceToast: `已扫描到 ${items.length} 条电脑端对话`, sendToast: '已发送电脑端对话列表', errLabel: 'send desktop list card', card: buildDesktopSessionsCard({ items, query, filter, currentConvId: chatState.conversationId, pendingHandoffId: chatState.pendingHandoff?.id || '' }) }); }
  if (cmd === 'desktop_preview' || cmd === 'desktop_last_reply') {
    const detail = getDesktopSessionDetail(arg); if (!detail) return toastCardResponse('error', '未找到对应的电脑端对话记录');
    if (cmd === 'desktop_last_reply') { const ok = pushDesktopLastReply(replyOpts, detail, detail.title); return toastCardResponse(ok ? 'success' : 'info', ok ? '💬 正在推送电脑端最新模型回复...' : '该对话暂无可展示的模型文本回复'); }
    return respondCardOrSend({ inplace, sendToTarget, inplaceToast: '已加载对话详情预览', sendToast: '已打开对话详情预览', errLabel: 'send desktop preview card', card: buildDesktopSessionPreviewCard(detail, { filter: String(value?.filter || 'all'), query: String(value?.query || '') }) });
  }
  if (cmd === 'takeover' || cmd === 'desktop_takeover') {
    const convId = arg.trim(); if (!convId) return toastCardResponse('error', '缺少要接管的会话 ID');
    const isDirect = cmd === 'takeover', summarize = !isDirect && Boolean(value?.summarize), detail = getDesktopSessionDetail(convId), wasRunning = Boolean(runKey && activeRuns.has(runKey));
    const queueFull = summarize && wasRunning && runner.getQueueForChat(runKey).length >= 5; runner?.releasePersistentSession?.(runKey);
    let info; updateState((l) => { const t = getOrCreateChatState(l, runKey, config); info = applyDesktopTakeover({ chatState: t, convId, fallbackCwd: String(value?.cwd || '').trim(), fallbackSummary: String(value?.summary || '').trim(), detail }); Object.assign(chatState, t); });
    const { mode, resolvedId, title } = info; if (queueFull) return toastCardResponse('warning', '已接管会话，但当前队列已满（最多 5 条），请稍后手动发消息总结');
    const pushed = !summarize ? pushDesktopLastReply(replyOpts, detail, title) : false;
    if (summarize) void runner.enqueueOrExecutePrompt({ text: SUMMARIZE_PROMPT, displayPreview: `👀 总结电脑端进展：${title.slice(0, 24)}`, chatId: targetChatId, openId, messageId: '', sessionKey: runKey, threadRootId, replyInThread: Boolean(threadRootId), config }).catch((e) => console.error('[feishu-remote] desktop_takeover summarize error:', e));
    const btns = [{ label: isDirect ? '⚙️ 打开控制面板' : '⚙️ 控制面板', type: 'primary', value: { cmd: 'panel', inplace: true } }, { label: '💻 电脑对话', value: { cmd: 'desktop_list', filter: 'all', inplace: true } }, ...(pushed ? [{ label: '📄 重发最新回复', value: { cmd: 'desktop_last_reply', arg: resolvedId } }] : [])];
    const md = [
      mode === 'handoff' ? (isDirect ? '- **接管方式**：🔄 **只读摘要接管**（桌面端独立会话，下条消息自动注入上下文并在 CLI 延续）' : '- **接管方式**：🔄 **只读摘要接管**（桌面端独立存储，自动注入最近对话上下文）') : (isDirect ? '- **接管方式**：✅ **原生直连**（已直接绑定底层 CLI 会话轨迹）' : '- **接管方式**：✅ **原生直连**（已直接绑定 CLI 完整会话）'),
      !isDirect && `- **对话标题**：${title}`, isDirect ? `- **原会话 ID**：\`${resolvedId.slice(0, 8)}\`（\`${resolvedId}\`）` : `- **原会话 ID**：\`${resolvedId.slice(0, 8)}\``, `- **${isDirect ? '工作目录' : '当前目录'}**：\`${chatState.cwd}\``, isDirect && title && `- **原任务摘要**：${title}`,
      !summarize && (pushed ? `- **模型最新回复**：✅ 已自动推送至下方卡片（共 ${detail.lastAssistantReplyTotalChars} 字）` : '- **模型最新回复**：_（暂未读取到该会话的模型文本回复）_'),
      summarize && `- **自动动作**：${wasRunning ? '已加入任务队列，稍候自动总结接管进展。' : '正在生成当前进度总结，请留意下方流式卡片。'}`, mode === 'handoff' && '- **回电脑继续**：后续点「💻 交回电脑」或回桌面端让 AI 同步手机进展即可', isDirect && '', isDirect && '现在可以直接在飞书发消息，继续推进该任务。',
    ].filter((x) => x !== false && x !== null && x !== undefined);
    return toastCardResponse('success', isDirect ? (mode === 'handoff' ? '✅ 已挂载桌面端上下文，直接发消息即可延续' : '✅ 已直连电脑端对话，直接发消息即可继续') : (summarize ? '👀 已接管并启动进度总结' : '✅ 已接管对话并切好目录'), buildCard({ title: isDirect ? '📱 已接管电脑端对话' : (summarize ? '👀 已接管并启动进展总结' : '✅ 已接管电脑端对话'), template: 'green', markdown: md.join('\n'), buttonRows: [btns] }));
  }
  if (cmd === 'takeover_new_topic') {
    const convId = arg.trim(); if (!convId) return toastCardResponse('error', '缺少要接管的会话 ID');
    const topicChatId = resolveDefaultTopicChatId(state, config, targetChatId, Boolean(threadRootId));
    if (!topicChatId) return toastCardResponse('warning', '尚未绑定话题群：请先把机器人拉进飞书话题群并发送一条消息，或在话题群发送 /topic set');
    return wrapSlow('🧵 正在话题群创建接管楼...', async () => {
      const detail = getDesktopSessionDetail(convId), resolvedId = detail?.id || convId, rawCwd = String(value?.cwd || '').trim(), summary = String(value?.summary || '').trim(), title = detail?.title || summary || '(电脑端接管对话)', plainTitle = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 60) || '(电脑端接管对话)';
      let displayCwd = chatState.cwd; if (detail?.workspace || rawCwd) try { const d = expandHomePath(detail?.workspace || rawCwd, chatState.cwd); if (fs.statSync(d).isDirectory()) displayCwd = d; } catch {}
      const rootCard = buildCard({ title: plainTitle, summary: plainTitle, template: 'green', markdown: [detail?.takeoverMode === 'native' ? '- **接管方式**：✅ **原生直连（独立话题楼）**' : '- **接管方式**：🔄 **只读摘要接管（独立话题楼）**', `- **原会话 ID**：\`${resolvedId.slice(0, 8)}\`（\`${resolvedId}\`）`, `- **工作目录**：\`${displayCwd}\``, '- **自动回流**：后续若继续在电脑端处理此会话，完成通知会自动回到本话题楼，避免重复建楼。', '', '请在本话题楼内直接回复，即可推进此任务。'].join('\n'), buttonRows: [[{ label: '⚙️ 控制面板', type: 'primary', value: { cmd: 'panel' } }, { label: '💻 交回电脑', value: { cmd: 'handoff' } }, { label: '🔓 结束追踪', value: { cmd: 'unlink_topic' } }]] });
      let rootMsgId = ''; try { rootMsgId = await sendCard(client, { receiveId: topicChatId, receiveIdType: 'chat_id', card: rootCard }); } catch (e) { return toastCardResponse('error', `在话题群新开话题失败：${e?.message || e}`); }
      if (!rootMsgId) return toastCardResponse('error', '在话题群新开话题失败：未返回消息 ID');
      void patchCard(client, { messageId: rootMsgId, card: stampCardThreadRoot(rootCard, rootMsgId) }).catch(() => {});
      const newKey = makeSessionKey(topicChatId, rootMsgId); let newChat = {}, mode = 'native';
      updateState((l) => { const t = getOrCreateChatState(l, newKey, config); mode = applyDesktopTakeover({ chatState: t, convId, fallbackCwd: rawCwd, fallbackSummary: summary, detail }).mode; l.lastTopicChatId = topicChatId; newChat = { ...t }; });
      recordCardThread(rootMsgId, { sessionKey: newKey, threadRootId: rootMsgId, chatId: topicChatId });
      let pushed = false;
      if (value?.summarize) void runner.enqueueOrExecutePrompt({ text: SUMMARIZE_PROMPT, displayPreview: `👀 总结电脑端进展：${title.slice(0, 24)}`, chatId: topicChatId, openId, messageId: '', sessionKey: newKey, threadRootId: rootMsgId, replyInThread: true, config }).catch((e) => console.error('[feishu-remote] takeover_new_topic summarize error:', e));
      else pushed = pushDesktopLastReply({ client, targetChatId: topicChatId, openId, threadRootId: rootMsgId, runKey: newKey, recordCardThread }, detail, title);
      return toastCardResponse('success', '🧵 已在话题群新开话题承接，请前往话题群续聊', buildCard({ title: '🧵 已在话题群新开独立话题承接', template: 'green', markdown: [`- **话题标题**：${sanitizeForFeishuMarkdown(plainTitle)}`, `- **接管模式**：${mode === 'handoff' ? '🔄 只读摘要接管' : '✅ 原生直连'}`, `- **新楼工作目录**：\`${newChat.cwd}\``, pushed && '- **模型最新回复**：✅ 已一并推送到新话题楼内', '- **当前窗口**：未受影响，保持原有上下文不变。', '', '请前往话题群的新话题楼内继续对话。'].filter((x) => x !== false).join('\n'), buttonRows: [[{ label: '⚙️ 控制面板', value: { cmd: 'panel', inplace: true } }]] }));
    });
  }
  if (cmd === 'unlink_topic') { updateState((l) => { const t = getOrCreateChatState(l, runKey, config); Object.assign(t, { topicClosed: true, originDesktopSession: null, pendingHandoff: null }); Object.assign(chatState, t); }); return toastCardResponse('success', '🔓 已解除本话题与电脑端的自动回流追踪', buildCard({ title: '🔓 已结束本话题与电脑端的自动回流追踪', template: 'grey', markdown: '后续电脑端若再运行原对话，完成通知将回到私聊总收件箱，不再推送到此话题楼。', buttonRows: [[{ label: '⚙️ 控制面板', value: { cmd: 'panel', inplace: true } }]] })); }
  if (cmd === 'desktop_sync_latest') {
    const convId = arg.trim() || chatState.originDesktopSession?.id || ''; if (!convId) return toastCardResponse('error', '当前会话未绑定原电脑端会话');
    const detail = getDesktopSessionDetail(convId); if (!detail) return toastCardResponse('error', '未找到原电脑端对话记录');
    const contextBlock = buildDesktopHandoffContext(detail);
    updateState((l) => { const t = getOrCreateChatState(l, runKey, config); t.topicClosed = false; t.originDesktopSession = { ...(t.originDesktopSession || {}), id: detail.id, title: detail.title || t.originDesktopSession?.title || '', source: detail.source || t.originDesktopSession?.source || 'desktop', workspace: t.cwd, takenOverAt: t.originDesktopSession?.takenOverAt || Date.now(), desktopLastModifiedMs: detail.lastModifiedMs || 0, desktopStepCount: detail.stepCount || 0 }; t.pendingHandoff = { id: detail.id, title: detail.title, source: detail.source, cwd: t.cwd, contextBlock, createdAt: Date.now() }; Object.assign(chatState, t); });
    const pushed = pushDesktopLastReply(replyOpts, detail, detail.title);
    return toastCardResponse('success', '🔄 已同步电脑端最新进展', buildCard({ title: '🔄 已增量同步电脑端最新进展', template: 'green', markdown: [`- **原桌面端对话**：${sanitizeForFeishuMarkdown(detail.title || '(无标题)')}（\`${detail.id.slice(0, 8)}\`）`, `- **最新步数**：\`${detail.stepCount || 0}\` 步`, pushed ? `- **最新回复**：✅ 已推送至下方卡片（共 ${detail.lastAssistantReplyTotalChars} 字）` : '- **最新回复**：_（暂未读取到新回复）_', '', '已将电脑端最新上下文挂载为待注入块，你下一条飞书消息会自动带上它。'].join('\n'), buttonRows: [[{ label: '⚙️ 控制面板', type: 'primary', value: { cmd: 'panel', inplace: true } }, { label: '💻 交回电脑', value: { cmd: 'handoff', inplace: true } }]] }));
  }
  if (cmd === 'handoff' || cmd === 'handoff_copy') {
    return wrapSlow('💻 正在生成交接卡片...', async () => {
      const s = readMobileSession({ conversationId: arg.trim() || chatState.conversationId || '', cwd: chatState.cwd, originDesktopId: chatState.originDesktopSession?.id || '' }); if (!s.found) return toastCardResponse('info', s.error || '当前暂无可交回电脑的手机端会话');
      const target = String(value?.target || 'cli').toLowerCase() === 'desktop' ? 'desktop' : 'cli', clip = await copyToSystemClipboardAsync(target === 'desktop' ? s.desktopHandoffPrompt : s.cliResumeCommand), snap = writeHandoffSnapshot(s);
      return respondCardOrSend({ inplace, sendToTarget, toastType: clip.ok ? 'success' : 'info', inplaceToast: clip.ok ? (target === 'desktop' ? '📋 已复制桌面交接提示词' : '📋 已复制终端恢复命令') : '💻 已生成交接信息（剪贴板未写入，请直接复制卡片命令）', errLabel: 'send handoff card', card: buildHandoffCard({ session: s, clipboardResult: clip, copiedTarget: target, snapshotPath: snap.latestPath }) });
    });
  }
  if (cmd === 'desktop_ask_answer') {
    const convId = arg.trim(), qi = Number(value?.q ?? 0), oi = Number(value?.o); if (!convId || !Number.isInteger(qi) || qi < 0 || !Number.isInteger(oi) || oi < 0) return toastCardResponse('error', '无效的桌面选项参数');
    const detail = getDesktopSessionDetail(convId); if (!detail) return toastCardResponse('error', '未找到对应的电脑端对话记录');
    const q = extractLatestAskQuestion(detail.transcriptFile || detail.brainDir)?.[qi], opt = q?.options?.[oi]; if (!q || !opt) return toastCardResponse('warning', '该电脑端问题选项已过期或不可用，请接管后直接文字回复');
    const busy = Boolean(runKey && activeRuns.has(runKey)); if (busy && runner.getQueueForChat(runKey).length >= 5) return toastCardResponse('warning', '当前任务队列已满（最多 5 条），请稍后再试');
    runner?.releasePersistentSession?.(runKey);
    let info; updateState((l) => { const t = getOrCreateChatState(l, runKey, config); info = applyDesktopTakeover({ chatState: t, convId, fallbackCwd: String(value?.cwd || '').trim(), fallbackSummary: detail.title, detail }); Object.assign(chatState, t); });
    void runner.enqueueOrExecutePrompt({ text: `针对电脑端待确认问题「${q.question}」，我选择第 ${oi + 1} 项：${opt}。请按此选择继续执行。`, displayPreview: `☑️ 选${oi + 1}继续：${opt.slice(0, 20)}`, chatId: targetChatId, openId, messageId: '', sessionKey: runKey, threadRootId, replyInThread: Boolean(threadRootId), config }).catch((e) => console.error('[feishu-remote] desktop_ask_answer prompt error:', e));
    return toastCardResponse('success', `✅ 已选择第 ${oi + 1} 项并接管继续`, buildCard({ title: '✅ 已选定选项并接管继续', template: 'green', markdown: [`- **待确认问题**：${sanitizeForFeishuMarkdown(q.question)}`, `- **你的选择**：\`第 ${oi + 1} 项 · ${sanitizeForFeishuMarkdown(opt)}\``, `- **接管模式**：${info?.mode === 'handoff' ? '🔄 摘要接管' : '✅ 原生直连'}（目录 \`${chatState.cwd}\`）`, '', busy ? '已加入当前队列，稍候自动继续执行。' : '已触发继续执行，请留意下方流式卡片。'].join('\n'), buttonRows: [[{ label: '⚙️ 控制面板', type: 'primary', value: { cmd: 'panel', inplace: true } }, { label: '💻 电脑对话', value: { cmd: 'desktop_list', filter: 'all', inplace: true } }]] }));
  }
  return null;
}
