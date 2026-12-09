import { VALID_MODES } from '../agy-runner.mjs';
import { updateState } from '../config.mjs';
import { getActivePendingCommand, isValidCommandPrefix } from '../feishu-api.mjs';
import {
  formatTimeoutLabel,
  getOrCreateChatState,
  parseTimeoutArg,
  resetChatToNewSession,
  respondCardOrSend,
  toastCardResponse,
} from '../bridge-helpers.mjs';
import {
  BOARD_QUICK_PROMPTS,
  buildGoalBoardCard,
  buildPlanBoardCard,
  buildScheduleBoardCard,
  buildSwarmBoardCard,
  inspectCommandBoardTelemetry,
  SCHEDULE_PRESET_TEMPLATES,
} from '../command-boards.mjs';

const BOARD_REFRESH_LABELS = {
  goal: '已刷新 /goal 看板',
  swarm: '已刷新 Swarm 协同看板',
  schedule: '已刷新定时任务看板',
  plan: '已刷新规划与审批看板',
};

function renderBoardCard(board, { chatState, config, isRunning, threadRootId, keepAliveActive = false }) {
  const telemetry = inspectCommandBoardTelemetry(chatState?.conversationId);
  if (board === 'goal') return buildGoalBoardCard({ chatState, config, isRunning, telemetry });
  if (board === 'swarm') return buildSwarmBoardCard({ chatState, config, isRunning, threadRootId, keepAliveActive, telemetry });
  if (board === 'schedule') return buildScheduleBoardCard({ chatState, config, isRunning, telemetry });
  if (board === 'plan') return buildPlanBoardCard({ chatState, config, isRunning, telemetry });
  return null;
}

function respondWithBoard(board, { chatState, config, isRunning, threadRootId, keepAliveActive = false, inplace, sendToTarget, toastType = 'info', toastText = '' }) {
  const card = renderBoardCard(board, { chatState, config, isRunning, threadRootId, keepAliveActive });
  if (!card) return toastCardResponse('error', '未知命令看板类型');
  return respondCardOrSend({ inplace, sendToTarget, card, toastType, inplaceToast: toastText, errLabel: `send ${board} board` });
}

export async function handleCommandBoardAction(actionCtx) {
  const { runner, config, chatState, openId, targetChatId, threadRootId, runKey, value, cmd, arg, inplace, isRunning, sendToTarget } = actionCtx;
  const keepAliveActive = Boolean(runner?.hasPersistentSession?.(runKey));
  const mutateChat = (fn) => updateState((latest) => {
    const targetChat = getOrCreateChatState(latest, runKey, config);
    fn(targetChat);
    Object.assign(chatState, targetChat);
  });
  const enqueuePrompt = (text, displayPreview, errTag) => {
    void runner.enqueueOrExecutePrompt({
      text,
      displayPreview,
      chatId: targetChatId,
      openId,
      messageId: '',
      sessionKey: runKey,
      threadRootId,
      replyInThread: Boolean(threadRootId),
      config,
    }).catch((err) => console.error(`[feishu-remote] ${errTag}:`, err));
  };

  if (cmd === 'stop_keepalive') {
    const released = Boolean(runner?.releasePersistentSession?.(runKey));
    mutateChat((c) => { c.persistentSession = false; });
    const toastText = released ? '🔌 已释放后台保活进程' : '当前无后台保活进程';
    const board = String(value?.board || '').trim().toLowerCase();
    return board
      ? respondWithBoard(board, { chatState, config, isRunning, threadRootId, keepAliveActive: false, inplace, sendToTarget, toastType: 'info', toastText })
      : toastCardResponse('info', toastText);
  }

  if (cmd === 'cmd_board') {
    const board = String(value?.board || arg || 'goal').trim().toLowerCase();
    return respondWithBoard(board, {
      chatState, config, isRunning, threadRootId, keepAliveActive, inplace, sendToTarget,
      toastType: 'info', toastText: BOARD_REFRESH_LABELS[board] || '已刷新看板',
    });
  }

  if (cmd === 'board_arm_cmd' || cmd === 'schedule_arm_template') {
    const isSchedule = cmd === 'schedule_arm_template';
    const tpl = isSchedule ? SCHEDULE_PRESET_TEMPLATES[String(value?.preset || '').trim()] : null;
    if (isSchedule && !tpl) return toastCardResponse('error', '未知定时模板');
    const prefix = isSchedule ? '/schedule' : String(arg || '').trim();
    const board = isSchedule ? 'schedule' : String(value?.board || 'goal').trim().toLowerCase();
    if (!isSchedule && !isValidCommandPrefix(prefix)) return toastCardResponse('error', '不支持的命令前缀');

    const current = getActivePendingCommand(chatState);
    const sameActive = current && current.prefix === prefix && (isSchedule ? current.template === tpl.template : !current.template);
    const nextPending = sameActive
      ? null
      : { prefix, ...(isSchedule ? { template: tpl.template } : {}), kind: 'builtin', armedAt: Date.now() };
    mutateChat((c) => { c.pendingCommand = nextPending; });

    const toastType = sameActive ? 'info' : 'success';
    const toastText = sameActive
      ? (isSchedule ? `已取消定时模板：${tpl.label}` : `已取消预选：${prefix}`)
      : (isSchedule ? `✅ 已预填「${tpl.template}」，直接发送提醒/任务内容即可` : `✅ 已预选 ${prefix}，直接发送内容即可`);
    return respondWithBoard(board, { chatState, config, isRunning, threadRootId, inplace, sendToTarget, toastType, toastText });
  }

  if (cmd === 'goal_prepare') {
    const setUnlimited = Boolean(value?.setUnlimited);
    const setFull = Boolean(value?.setFull);
    if (setFull) runner?.releasePersistentSession?.(runKey);
    mutateChat((c) => {
      if (setUnlimited) c.timeoutSeconds = 0;
      if (setFull) { c.mode = 'full'; c.fullExpiresAt = 0; c.persistentSession = false; }
      if (value?.arm !== false) c.pendingCommand = { prefix: '/goal', kind: 'builtin', armedAt: Date.now() };
    });
    return respondWithBoard('goal', {
      chatState, config, isRunning, threadRootId, inplace, sendToTarget, toastType: 'success',
      toastText: setFull ? '✅ 已切不限时 + 全权并预选 /goal，请直接发送目标' : '✅ 已切不限时并预选 /goal，请直接发送目标',
    });
  }

  if (cmd === 'board_set_timeout') {
    const board = String(value?.board || 'goal').trim().toLowerCase();
    const seconds = parseTimeoutArg(arg);
    if (seconds === null) return toastCardResponse('error', '无效超时参数');
    mutateChat((c) => { c.timeoutSeconds = seconds; });
    return respondWithBoard(board, {
      chatState, config, isRunning, threadRootId, inplace, sendToTarget, toastType: 'success',
      toastText: `⏱️ 本会话单轮超时已设为：${formatTimeoutLabel(seconds)}`,
    });
  }

  if (cmd === 'board_set_mode') {
    const board = String(value?.board || 'plan').trim().toLowerCase();
    const nextMode = String(arg || '').trim().toLowerCase();
    if (!VALID_MODES.includes(nextMode)) return toastCardResponse('error', '不支持的权限模式');
    runner?.releasePersistentSession?.(runKey);
    mutateChat((c) => { c.mode = nextMode; c.fullExpiresAt = 0; c.persistentSession = false; });
    return respondWithBoard(board, {
      chatState, config, isRunning, threadRootId, inplace, sendToTarget, toastType: 'success',
      toastText: `🛡️ 已切换权限模式：${nextMode}`,
    });
  }

  if (cmd === 'board_quick_prompt') {
    const promptText = BOARD_QUICK_PROMPTS[String(value?.preset || '').trim()];
    if (!promptText) return toastCardResponse('error', '不支持的快捷指令');
    const wasRunning = Boolean(runKey && isRunning);
    if (wasRunning && runner.getQueueForChat(runKey).length >= 5) return toastCardResponse('warning', '任务队列已满（最多 5 条），请先清理队列');
    enqueuePrompt(promptText, promptText.slice(0, 48), 'board_quick_prompt error');
    return toastCardResponse('success', wasRunning ? '📥 已加入执行队列' : '🚀 已向当前会话发送指令');
  }

  if (cmd === 'plan_decision') {
    const decision = String(value?.decision || '').trim().toLowerCase();
    if (decision === 'approve') {
      const wasRunning = Boolean(runKey && isRunning);
      if (wasRunning && runner.getQueueForChat(runKey).length >= 5) return toastCardResponse('warning', '任务队列已满（最多 5 条），请先清理队列');
      let modeSwitched = chatState.mode === 'plan';
      const resumeMode = config?.agy?.defaultMode && config.agy.defaultMode !== 'plan' ? config.agy.defaultMode : 'auto';
      mutateChat((c) => {
        if (c.mode === 'plan') { c.mode = resumeMode; c.fullExpiresAt = 0; modeSwitched = true; }
        c.pendingCommand = null;
      });
      enqueuePrompt(BOARD_QUICK_PROMPTS.plan_approve, '✅ 按计划执行', 'plan_decision approve error');
      return toastCardResponse('success', modeSwitched ? `✅ 已切回 ${resumeMode} 并开始按计划执行` : wasRunning ? '📥 已加入队列，将按计划执行' : '🚀 已下发：按计划开始执行');
    }
    if (decision === 'revise') {
      mutateChat((c) => { c.pendingCommand = { prefix: '/plan', template: '按以下意见调整方案：', kind: 'builtin', armedAt: Date.now() }; });
      return respondWithBoard('plan', {
        chatState, config, isRunning, threadRootId, inplace, sendToTarget,
        toastType: 'info', toastText: '✏️ 请直接发送你的修改意见，将自动带回方案重规划',
      });
    }
    if (decision === 'discard') {
      runner?.releasePersistentSession?.(runKey);
      mutateChat(resetChatToNewSession);
      return respondWithBoard('plan', {
        chatState, config, isRunning, threadRootId, inplace, sendToTarget,
        toastType: 'info', toastText: '🆕 已放弃当前方案并重置为新对话',
      });
    }
    return toastCardResponse('error', '未知计划审批操作');
  }

  return null;
}
