import fs from 'node:fs';
import path from 'node:path';
import {
  isSafeCliConversationId,
  isValidModelName,
  listAgyModels,
  VALID_EFFORTS,
  VALID_MODES,
} from '../agy-runner.mjs';
import { updateConfig, updateState } from '../config.mjs';
import {
  buildAgySkillsCard,
  buildCard,
  buildDirsCard,
  buildEffortCard,
  buildNewSessionCard,
  buildPanelHelpCard,
  canonicalizeDirPath,
  getActivePendingCommand,
  isValidCommandPrefix,
  patchCard,
  stampCardThreadRoot,
} from '../feishu-api.mjs';
import {
  buildModelsCard,
  buildSessionsCard,
  collectFeishuSessions,
  expandHomePath,
  formatHelpMarkdown,
  getOrCreateChatState,
  normalizeTempMinutes,
  parseSessionKey,
  resetChatToNewSession,
  respondCardOrSend,
  toastCardResponse,
  togglePinFavoriteDir,
} from '../bridge-helpers.mjs';

export async function handleWorkspaceAndSessionAction(actionCtx) {
  const { client, activeRuns, runner, config, state, chatState, openId, targetChatId, openMessageId, threadRootId, runKey, value, cmd, arg, inplace, sendToTarget, renderPanel } = actionCtx;
  const mutateChat = (fn) => updateState((latest) => {
    const targetChat = getOrCreateChatState(latest, runKey, config);
    fn(targetChat, latest);
    Object.assign(chatState, targetChat);
  });

  if (cmd === 'panel' || cmd === 'status') {
    return respondCardOrSend({ inplace, sendToTarget, card: renderPanel(), inplaceToast: '已刷新控制面板', sendToast: '已打开控制面板', errLabel: 'send panel card' });
  }
  if (cmd === 'help') {
    return respondCardOrSend({ inplace, sendToTarget, card: buildPanelHelpCard(), inplaceToast: '控制面板功能说明', sendToast: '已打开面板功能说明', errLabel: 'send help card' });
  }
  if (cmd === 'help_commands') {
    return respondCardOrSend({
      inplace, sendToTarget, inplaceToast: '全部斜杠指令', sendToast: '已打开斜杠指令说明', errLabel: 'send commands help card',
      card: buildCard({
        title: '📖 全部斜杠指令', template: 'blue', markdown: formatHelpMarkdown(),
        buttonRows: [[{ label: '📘 面板按钮说明', type: 'primary', value: { cmd: 'help', inplace: true } }, { label: '🧩 命令', value: { cmd: 'skills_menu', inplace: true } }, { label: '⬅️ 返回面板', value: { cmd: 'panel', inplace: true } }]],
        footer: '所有指令均可在私聊或话题群直接发送',
      }),
    });
  }
  if (cmd === 'skills_menu') {
    const activePending = getActivePendingCommand(chatState);
    if (!activePending && chatState.pendingCommand) mutateChat((c) => { c.pendingCommand = null; });
    const skillPage = Math.max(0, Math.floor(Number(value?.skillPage || 0)));
    return respondCardOrSend({
      inplace, sendToTarget, inplaceToast: 'agy 命令与本机技能', sendToast: '已打开命令与技能菜单', errLabel: 'send skills card',
      card: buildAgySkillsCard({ pendingCommand: activePending, skillPage }),
    });
  }

  if (cmd === 'arm_cmd') {
    const prefix = String(arg || '').trim();
    if (!isValidCommandPrefix(prefix)) {
      return toastCardResponse('error', '不支持的命令前缀');
    }
    const skillPage = Math.max(0, Math.floor(Number(value?.skillPage || 0)));
    const current = getActivePendingCommand(chatState);
    if (current && current.prefix === prefix) {
      updateState((latest) => {
        getOrCreateChatState(latest, runKey, config).pendingCommand = null;
      });
      chatState.pendingCommand = null;
      const card = buildAgySkillsCard({ pendingCommand: null, skillPage });
      return toastCardResponse('info', `已取消预选：${prefix}`, inplace ? card : null);
    }
    const nextPending = {
      prefix,
      kind: value?.kind === 'skill' ? 'skill' : 'builtin',
      armedAt: Date.now(),
    };
    updateState((latest) => {
      getOrCreateChatState(latest, runKey, config).pendingCommand = nextPending;
    });
    chatState.pendingCommand = nextPending;
    const card = buildAgySkillsCard({ pendingCommand: nextPending, skillPage });
    return toastCardResponse('success', `✅ 已预选 ${prefix}，直接发送任务内容即可`, inplace ? card : null);
  }

  if (cmd === 'clear_pending_cmd') {
    const prev = getActivePendingCommand(chatState);
    updateState((latest) => {
      getOrCreateChatState(latest, runKey, config).pendingCommand = null;
    });
    chatState.pendingCommand = null;
    if (value?.fromSkills) {
      const skillPage = Math.max(0, Math.floor(Number(value?.skillPage || 0)));
      const card = buildAgySkillsCard({ pendingCommand: null, skillPage });
      return toastCardResponse(
        'info',
        prev ? `已取消预选：${prev.prefix}` : '当前无预选命令',
        inplace ? card : null,
      );
    }
    return toastCardResponse(
      'info',
      prev ? `已取消预选：${prev.prefix}` : '当前无预选命令',
      inplace ? renderPanel() : null,
    );
  }

  if (cmd === 'run_agy_cmd') {
    const allowedCommands = new Set(['/compact']);
    const promptText = arg.trim();
    if (!allowedCommands.has(promptText)) {
      return toastCardResponse('error', '不支持一键执行的命令');
    }
    const wasRunning = Boolean(runKey && activeRuns.has(runKey));
    if (wasRunning && runner.getQueueForChat(runKey).length >= 5) {
      return toastCardResponse('warning', '任务队列已满（最多 5 条），请先清理队列');
    }
    void runner.enqueueOrExecutePrompt({
      text: promptText,
      displayPreview: promptText,
      chatId: targetChatId,
      openId,
      messageId: '',
      sessionKey: runKey,
      threadRootId,
      replyInThread: Boolean(threadRootId),
      config,
    }).catch((err) => {
      console.error('[feishu-remote] run_agy_cmd error:', err);
    });
    return toastCardResponse('success', wasRunning ? `📥 已加入队列：${promptText}` : `🚀 已触发：${promptText}`);
  }

  if (cmd === 'new') {
    runner?.releasePersistentSession?.(runKey);
    updateState((latest) => {
      const targetChat = getOrCreateChatState(latest, runKey, config);
      targetChat.conversationId = '';
      targetChat.persistentSession = false;
      targetChat.pendingHandoff = null;
      targetChat.pendingCommand = null;
      targetChat.originDesktopSession = null;
      targetChat.lastTurnArtifacts = null;
      targetChat.topicClosed = false;
      Object.assign(chatState, targetChat);
    });
    if (inplace) {
      return toastCardResponse('success', '✅ 已开启新对话', renderPanel());
    }
    void sendToTarget(buildNewSessionCard({ chatState, config, threadRootId })).catch((err) => {
      console.error('[feishu-remote] send new session card error:', err?.message || err);
    });
    return toastCardResponse('success', '✅ 已开启新对话');
  }

  if (cmd === 'mode') {
    if (!VALID_MODES.includes(arg)) {
      return toastCardResponse('error', `无效模式：${arg}`);
    }
    runner?.releasePersistentSession?.(runKey);
    updateState((latest) => {
      const targetChat = getOrCreateChatState(latest, runKey, config);
      targetChat.mode = arg;
      targetChat.fullExpiresAt = 0;
      targetChat.persistentSession = false;
      Object.assign(chatState, targetChat);
    });
    return toastCardResponse('success', `已切换为 ${arg} 模式`, inplace ? renderPanel() : null);
  }

  if (cmd === 'mode_temp_full') {
    const minutes = normalizeTempMinutes(arg, 30);
    runner?.releasePersistentSession?.(runKey);
    updateState((latest) => {
      const targetChat = getOrCreateChatState(latest, runKey, config);
      targetChat.fullRevertMode =
        targetChat.mode && targetChat.mode !== 'full'
          ? targetChat.mode
          : targetChat.fullRevertMode && targetChat.fullRevertMode !== 'full'
            ? targetChat.fullRevertMode
            : 'auto';
      targetChat.mode = 'full';
      targetChat.fullExpiresAt = Date.now() + minutes * 60_000;
      targetChat.persistentSession = false;
      Object.assign(chatState, targetChat);
    });
    return toastCardResponse(
      'warning',
      `⚡ 已开启 ${minutes}m 临时全权（到期自动切回 ${chatState.fullRevertMode}）`,
      inplace ? renderPanel() : null,
    );
  }

  if (cmd === 'effort_menu') {
    return respondCardOrSend({ inplace, sendToTarget, card: buildEffortCard(chatState.effort || config.agy.defaultEffort || ''), inplaceToast: '推理强度设置', sendToast: '已打开推理强度设置', errLabel: 'send effort card' });
  }

  if (cmd === 'effort') {
    const normalized = arg.trim().toLowerCase();
    if (normalized && normalized !== 'default' && !VALID_EFFORTS.includes(normalized)) return toastCardResponse('error', `无效推理强度：${arg}`);
    mutateChat((c) => { c.effort = normalized === 'default' || !normalized ? '' : normalized; });
    return toastCardResponse('success', `已切换推理强度为 ${chatState.effort || 'default'}`, inplace ? renderPanel() : null);
  }

  if (cmd === 'cd' || cmd === 'dir_nav') {
    const targetDir = expandHomePath(arg, chatState.cwd);
    try {
      if (!fs.statSync(targetDir).isDirectory()) return toastCardResponse('error', '目标路径不是文件夹');
      mutateChat((c, latest) => {
        c.cwd = targetDir;
        if (threadRootId && targetChatId) getOrCreateChatState(latest, targetChatId, config).cwd = targetDir;
      });
      const base = path.basename(targetDir) || targetDir;
      if (cmd === 'dir_nav') return toastCardResponse('success', `已进入 ${base}`, buildDirsCard({ chatState, config }));
      return toastCardResponse('success', `已切换目录到 ${base}`, inplace ? renderPanel() : null);
    } catch (err) {
      return toastCardResponse('error', `${cmd === 'dir_nav' ? '进入目录' : '切换目录'}失败：${err.message}`);
    }
  }

  if (cmd === 'pin' || cmd === 'pin_in_dirs') {
    const { removed } = togglePinFavoriteDir(updateConfig, config, chatState.cwd, canonicalizeDirPath);
    const label = removed ? '已取消收藏当前目录' : '已收藏到快捷目录';
    if (cmd === 'pin_in_dirs') return toastCardResponse('success', label, buildDirsCard({ chatState, config, page: Number(value?.page || 0) }));
    return toastCardResponse('success', label, inplace ? renderPanel() : null);
  }

  if (cmd === 'dirs') {
    if (value?.showHidden !== undefined) mutateChat((c) => { c.showHiddenDirs = Boolean(value.showHidden); });
    const toastMsg = value?.showHidden !== undefined
      ? (chatState.showHiddenDirs ? '👁️ 已开启显示隐藏目录' : '🙈 已隐藏点开头目录')
      : value?.page !== undefined ? '已切换目录页' : '目录浏览';
    return respondCardOrSend({ inplace, sendToTarget, card: buildDirsCard({ chatState, config, page: Number(value?.page || 0) }), inplaceToast: toastMsg, sendToast: '已打开目录浏览', errLabel: 'send dirs card' });
  }

  if (cmd === 'stop') {
    const running = runKey ? activeRuns.get(runKey) : null;
    if (!running) return toastCardResponse('info', '当前没有运行中的任务', inplace ? renderPanel() : null);
    running.controller.abort();
    return toastCardResponse('warning', '🛑 已发送中止信号', inplace ? renderPanel() : null);
  }

  if (cmd === 'use') {
    if (!arg) return toastCardResponse('error', '缺少会话 ID');
    const scope = String(value?.scope || chatState.lastSessionsScope || 'all').trim().toLowerCase() === 'current' ? 'current' : 'all';
    const allSessions = collectFeishuSessions(state, runKey, { scope: 'all', limit: 50 });
    const matched = allSessions.find((s) => s.id === arg || s.id.startsWith(arg)) || null;
    const resolvedId = matched?.id || arg;
    if (!isSafeCliConversationId(resolvedId)) return toastCardResponse('error', '无效会话 ID 格式');
    runner?.releasePersistentSession?.(runKey);
    let cwdSynced = '';
    if (matched && matched.sourceKind !== 'current' && matched.cwd) {
      try { if (fs.statSync(matched.cwd).isDirectory()) cwdSynced = matched.cwd; } catch {}
    }
    const nextStateSnapshot = updateState((latest) => {
      const targetChat = getOrCreateChatState(latest, runKey, config);
      resetChatToNewSession(targetChat);
      targetChat.conversationId = resolvedId;
      if (cwdSynced) targetChat.cwd = cwdSynced;
      Object.assign(chatState, targetChat);
    });
    return toastCardResponse('success', `已切换到会话 ${resolvedId.slice(0, 8)}`, inplace ? buildSessionsCard(chatState, { state: nextStateSnapshot, sessionKey: runKey, scope }) : null);
  }

  if (cmd === 'model') {
    const cleanModel = arg.trim();
    if (cleanModel && cleanModel !== 'default' && !isValidModelName(cleanModel)) return toastCardResponse('error', '无效模型名称格式');
    mutateChat((c) => { c.model = cleanModel === 'default' || !cleanModel ? '' : cleanModel; });
    return toastCardResponse('success', `已切换模型为 ${chatState.model || 'default'}`, inplace ? renderPanel() : null);
  }

  if (cmd === 'sessions') {
    const scope = String(value?.scope || 'all').trim().toLowerCase() === 'current' ? 'current' : 'all';
    const nextStateSnapshot = updateState((latest) => {
      const targetChat = getOrCreateChatState(latest, runKey, config);
      targetChat.lastSessionsScope = scope;
      Object.assign(chatState, targetChat);
    });
    const isTopic = Boolean(parseSessionKey(runKey).threadRootId);
    const scopeLabel = scope === 'current' ? (isTopic ? '本话题会话' : '本窗口会话') : '全部飞书会话';
    return respondCardOrSend({
      inplace, sendToTarget, inplaceToast: scopeLabel, sendToast: `已打开${scopeLabel}`, errLabel: 'send sessions card',
      card: buildSessionsCard(chatState, { state: nextStateSnapshot, sessionKey: runKey, scope }),
    });
  }

  if (cmd === 'models') {
    void listAgyModels(config)
      .then(async (models) => {
        const rawCard = buildModelsCard(models, chatState.model);
        const card = threadRootId ? stampCardThreadRoot(rawCard, threadRootId) : rawCard;
        if (inplace && openMessageId) {
          try { await patchCard(client, { messageId: openMessageId, card }); return; } catch {}
        }
        await sendToTarget(card);
      })
      .catch((err) => sendToTarget(buildCard({ title: '❌ 查询模型失败', template: 'red', markdown: String(err.message || err) })))
      .catch((err) => console.error('[feishu-remote] send models card error:', err.message));
    return toastCardResponse('info', '正在获取模型列表...');
  }

  return null;
}
