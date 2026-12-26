import fs from 'node:fs';
import path from 'node:path';
import { isSafeCliConversationId, isValidModelName, listAgyModels, VALID_EFFORTS, VALID_MODES } from '../agy-runner.mjs';
import { updateConfig, updateState } from '../config.mjs';
import { buildAgySkillsCard, buildCard, buildDirsCard, buildEffortCard, buildNewSessionCard, buildPanelHelpCard, canonicalizeDirPath, getActivePendingCommand, isValidCommandPrefix, patchCard, stampCardThreadRoot } from '../feishu-api.mjs';
import { buildModelsCard, buildSessionsCard, collectFeishuSessions, expandHomePath, formatHelpMarkdown, getOrCreateChatState, normalizeTempMinutes, parseSessionKey, resetChatToNewSession, respondCardOrSend, toastCardResponse, togglePinFavoriteDir } from '../bridge-helpers.mjs';

export async function handleWorkspaceAndSessionAction(actionCtx) {
  const { client, activeRuns, runner, config, state, chatState, openId, targetChatId, openMessageId, threadRootId, runKey, value, cmd, arg, inplace, sendToTarget, renderPanel } = actionCtx;
  const mut = (fn) => updateState((l) => { const t = getOrCreateChatState(l, runKey, config); fn(t, l); Object.assign(chatState, t); });

  if (cmd === 'panel' || cmd === 'status') return respondCardOrSend({ inplace, sendToTarget, card: renderPanel(), inplaceToast: '已刷新控制面板', sendToast: '已打开控制面板', errLabel: 'send panel card' });
  if (cmd === 'help') return respondCardOrSend({ inplace, sendToTarget, card: buildPanelHelpCard(), inplaceToast: '控制面板功能说明', sendToast: '已打开面板功能说明', errLabel: 'send help card' });
  if (cmd === 'help_commands') return respondCardOrSend({ inplace, sendToTarget, inplaceToast: '全部斜杠指令', sendToast: '已打开斜杠指令说明', errLabel: 'send commands help card', card: buildCard({ title: '📖 全部斜杠指令', template: 'blue', markdown: formatHelpMarkdown(), buttonRows: [[{ label: '📘 面板按钮说明', type: 'primary', value: { cmd: 'help', inplace: true } }, { label: '🧩 命令', value: { cmd: 'skills_menu', inplace: true } }, { label: '⬅️ 返回面板', value: { cmd: 'panel', inplace: true } }]], footer: '所有指令均可在私聊或话题群直接发送' }) });
  if (cmd === 'skills_menu') { const ap = getActivePendingCommand(chatState); if (!ap && chatState.pendingCommand) mut((c) => { c.pendingCommand = null; }); return respondCardOrSend({ inplace, sendToTarget, inplaceToast: 'agy 命令与本机技能', sendToast: '已打开命令与技能菜单', errLabel: 'send skills card', card: buildAgySkillsCard({ pendingCommand: ap, skillPage: Math.max(0, Math.floor(Number(value?.skillPage || 0))) }) }); }
  if (cmd === 'arm_cmd') {
    const prefix = String(arg || '').trim(); if (!isValidCommandPrefix(prefix)) return toastCardResponse('error', '不支持的命令前缀');
    const skillPage = Math.max(0, Math.floor(Number(value?.skillPage || 0))), cur = getActivePendingCommand(chatState), cancel = cur && cur.prefix === prefix, next = cancel ? null : { prefix, kind: value?.kind === 'skill' ? 'skill' : 'builtin', armedAt: Date.now() };
    mut((c) => { c.pendingCommand = next; });
    return toastCardResponse(cancel ? 'info' : 'success', cancel ? `已取消预选：${prefix}` : `✅ 已预选 ${prefix}，直接发送任务内容即可`, inplace ? buildAgySkillsCard({ pendingCommand: next, skillPage }) : null);
  }
  if (cmd === 'clear_pending_cmd') {
    const prev = getActivePendingCommand(chatState); mut((c) => { c.pendingCommand = null; });
    return toastCardResponse('info', prev ? `已取消预选：${prev.prefix}` : '当前无预选命令', !inplace ? null : value?.fromSkills ? buildAgySkillsCard({ pendingCommand: null, skillPage: Math.max(0, Math.floor(Number(value?.skillPage || 0))) }) : renderPanel());
  }
  if (cmd === 'run_agy_cmd') {
    const promptText = arg.trim(); if (promptText !== '/compact') return toastCardResponse('error', '不支持一键执行的命令');
    const busy = Boolean(runKey && activeRuns.has(runKey)); if (busy && runner.getQueueForChat(runKey).length >= 5) return toastCardResponse('warning', '任务队列已满（最多 5 条），请先清理队列');
    void runner.enqueueOrExecutePrompt({ text: promptText, displayPreview: promptText, chatId: targetChatId, openId, messageId: '', sessionKey: runKey, threadRootId, replyInThread: Boolean(threadRootId), config }).catch((e) => console.error('[feishu-remote] run_agy_cmd error:', e));
    return toastCardResponse('success', busy ? `📥 已加入队列：${promptText}` : `🚀 已触发：${promptText}`);
  }
  if (cmd === 'new') { runner?.releasePersistentSession?.(runKey); mut(resetChatToNewSession); return respondCardOrSend({ inplace, sendToTarget, toastType: 'success', inplaceToast: '✅ 已开启新对话', errLabel: 'send new session card', card: buildNewSessionCard({ chatState, config, threadRootId, inplace }) }); }
  if (cmd === 'mode') { if (!VALID_MODES.includes(arg)) return toastCardResponse('error', `无效模式：${arg}`); runner?.releasePersistentSession?.(runKey); mut((c) => { c.mode = arg; c.fullExpiresAt = 0; c.persistentSession = false; }); return toastCardResponse('success', `已切换为 ${arg} 模式`, inplace ? renderPanel() : null); }
  if (cmd === 'mode_temp_full') { const mins = normalizeTempMinutes(arg, 30); runner?.releasePersistentSession?.(runKey); mut((c) => { c.fullRevertMode = c.mode && c.mode !== 'full' ? c.mode : (c.fullRevertMode && c.fullRevertMode !== 'full' ? c.fullRevertMode : 'auto'); c.mode = 'full'; c.fullExpiresAt = Date.now() + mins * 60_000; c.persistentSession = false; }); return toastCardResponse('warning', `⚡ 已开启 ${mins}m 临时全权（到期自动切回 ${chatState.fullRevertMode}）`, inplace ? renderPanel() : null); }
  if (cmd === 'effort_menu') return respondCardOrSend({ inplace, sendToTarget, card: buildEffortCard(chatState.effort || config.agy.defaultEffort || ''), inplaceToast: '推理强度设置', sendToast: '已打开推理强度设置', errLabel: 'send effort card' });
  if (cmd === 'effort') { const n = arg.trim().toLowerCase(); if (n && n !== 'default' && !VALID_EFFORTS.includes(n)) return toastCardResponse('error', `无效推理强度：${arg}`); runner?.releasePersistentSession?.(runKey); mut((c) => { c.effort = n === 'default' || !n ? '' : n; }); return toastCardResponse('success', `已切换推理强度为 ${chatState.effort || 'default'}`, inplace ? renderPanel() : null); }
  if (cmd === 'cd' || cmd === 'dir_nav') {
    const targetDir = expandHomePath(arg, chatState.cwd);
    try { if (!fs.statSync(targetDir).isDirectory()) return toastCardResponse('error', '目标路径不是文件夹'); mut((c, l) => { c.cwd = targetDir; if (threadRootId && targetChatId) getOrCreateChatState(l, targetChatId, config).cwd = targetDir; }); const base = path.basename(targetDir) || targetDir; return cmd === 'dir_nav' ? toastCardResponse('success', `已进入 ${base}`, buildDirsCard({ chatState, config })) : toastCardResponse('success', `已切换目录到 ${base}`, inplace ? renderPanel() : null); }
    catch (e) { return toastCardResponse('error', `${cmd === 'dir_nav' ? '进入目录' : '切换目录'}失败：${e.message}`); }
  }
  if (cmd === 'pin' || cmd === 'pin_in_dirs') { const pinRes = togglePinFavoriteDir(updateConfig, config, chatState.cwd, canonicalizeDirPath); actionCtx.config = pinRes.config; const lbl = pinRes.removed ? '已取消收藏当前目录' : '已收藏到快捷目录'; return cmd === 'pin_in_dirs' ? toastCardResponse('success', lbl, buildDirsCard({ chatState, config: pinRes.config, page: Number(value?.page || 0) })) : toastCardResponse('success', lbl, inplace ? renderPanel() : null); }
  if (cmd === 'dirs') { if (value?.showHidden !== undefined) mut((c) => { c.showHiddenDirs = Boolean(value.showHidden); }); const toast = value?.showHidden !== undefined ? (chatState.showHiddenDirs ? '👁️ 已开启显示隐藏目录' : '🙈 已隐藏点开头目录') : value?.page !== undefined ? '已切换目录页' : '目录浏览'; return respondCardOrSend({ inplace, sendToTarget, card: buildDirsCard({ chatState, config, page: Number(value?.page || 0) }), inplaceToast: toast, sendToast: '已打开目录浏览', errLabel: 'send dirs card' }); }
  if (cmd === 'stop') { const r = runKey ? activeRuns.get(runKey) : null; if (!r) return toastCardResponse('info', '当前没有运行中的任务', inplace ? renderPanel() : null); r.controller.abort(); return toastCardResponse('warning', '🛑 已发送中止信号', inplace ? renderPanel() : null); }
  if (cmd === 'use') {
    if (!arg) return toastCardResponse('error', '缺少会话 ID');
    const scope = String(value?.scope || chatState.lastSessionsScope || 'all').trim().toLowerCase() === 'current' ? 'current' : 'all';
    const matched = collectFeishuSessions(state, runKey, { scope: 'all', limit: 50 }).find((s) => s.id === arg || s.id.startsWith(arg)) || null, id = matched?.id || arg;
    if (!isSafeCliConversationId(id)) return toastCardResponse('error', '无效会话 ID 格式');
    runner?.releasePersistentSession?.(runKey);
    let cwdSynced = ''; if (matched && matched.sourceKind !== 'current' && matched.cwd) try { if (fs.statSync(matched.cwd).isDirectory()) cwdSynced = matched.cwd; } catch {}
    const nextSnap = mut((c) => { resetChatToNewSession(c); c.conversationId = id; if (cwdSynced) c.cwd = cwdSynced; });
    return toastCardResponse('success', `已切换到会话 ${id.slice(0, 8)}`, inplace ? buildSessionsCard(chatState, { state: nextSnap, sessionKey: runKey, scope }) : null);
  }
  if (cmd === 'model') { const m = arg.trim(); if (m && m !== 'default' && !isValidModelName(m)) return toastCardResponse('error', '无效模型名称格式'); mut((c) => { c.model = m === 'default' || !m ? '' : m; }); return toastCardResponse('success', `已切换模型为 ${chatState.model || 'default'}`, inplace ? renderPanel() : null); }
  if (cmd === 'sessions') { const scope = String(value?.scope || 'all').trim().toLowerCase() === 'current' ? 'current' : 'all', nextSnap = mut((c) => { c.lastSessionsScope = scope; }); const lbl = scope === 'current' ? (parseSessionKey(runKey).threadRootId ? '本话题会话' : '本窗口会话') : '全部飞书会话'; return respondCardOrSend({ inplace, sendToTarget, inplaceToast: lbl, sendToast: `已打开${lbl}`, errLabel: 'send sessions card', card: buildSessionsCard(chatState, { state: nextSnap, sessionKey: runKey, scope }) }); }
  if (cmd === 'models') { void listAgyModels(config).then(async (models) => { const raw = buildModelsCard(models, chatState.model, chatState.effort || config.agy.defaultEffort || ''), card = threadRootId ? stampCardThreadRoot(raw, threadRootId) : raw; if (inplace && openMessageId) { try { await patchCard(client, { messageId: openMessageId, card }); return; } catch {} } await sendToTarget(card); }).catch((e) => sendToTarget(buildCard({ title: '❌ 查询模型失败', template: 'red', markdown: String(e.message || e) }))).catch((e) => console.error('[feishu-remote] send models card error:', e.message)); return toastCardResponse('info', '正在获取模型列表...'); }
  return null;
}
