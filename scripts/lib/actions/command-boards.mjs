import { VALID_MODES } from '../agy-runner.mjs';
import { updateState } from '../config.mjs';
import { getActivePendingCommand, isValidCommandPrefix } from '../feishu-api.mjs';
import { formatTimeoutLabel, getOrCreateChatState, parseTimeoutArg, resetChatToNewSession, respondCardOrSend, toastCardResponse } from '../bridge-helpers.mjs';
import { BOARD_QUICK_PROMPTS, buildGoalBoardCard, buildPlanBoardCard, buildScheduleBoardCard, buildSwarmBoardCard, inspectCommandBoardTelemetry, SCHEDULE_PRESET_TEMPLATES } from '../command-boards.mjs';

const BOARD_META = {
  goal: { label: '已刷新 /goal 看板', build: buildGoalBoardCard },
  swarm: { label: '已刷新 Swarm 协同看板', build: buildSwarmBoardCard },
  schedule: { label: '已刷新定时任务看板', build: buildScheduleBoardCard },
  plan: { label: '已刷新规划与审批看板', build: buildPlanBoardCard },
};

export async function handleCommandBoardAction(actionCtx) {
  const { runner, config, chatState, openId, targetChatId, threadRootId, runKey, value, cmd, arg, inplace, isRunning, sendToTarget } = actionCtx;
  const keepAliveActive = Boolean(runner?.hasPersistentSession?.(runKey));
  const mutateChat = (fn) => updateState((l) => { const t = getOrCreateChatState(l, runKey, config); fn(t); Object.assign(chatState, t); });
  const enqueuePrompt = (text, displayPreview, errTag) => {
    void runner.enqueueOrExecutePrompt({ text, displayPreview, chatId: targetChatId, openId, messageId: '', sessionKey: runKey, threadRootId, replyInThread: Boolean(threadRootId), config }).catch((e) => console.error(`[feishu-remote] ${errTag}:`, e));
  };
  const respondBoard = (board, toastType, toastText, ka = keepAliveActive) => {
    const m = BOARD_META[board];
    if (!m) return toastCardResponse('error', '未知命令看板类型');
    const card = m.build({ chatState, config, isRunning, threadRootId, keepAliveActive: ka, telemetry: inspectCommandBoardTelemetry(chatState?.conversationId) });
    return respondCardOrSend({ inplace, sendToTarget, card, toastType, inplaceToast: toastText || m.label, errLabel: `send ${board} board` });
  };

  if (cmd === 'stop_keepalive') {
    const rel = Boolean(runner?.releasePersistentSession?.(runKey));
    mutateChat((c) => { c.persistentSession = false; });
    const txt = rel ? '🔌 已释放后台保活进程' : '当前无后台保活进程', board = String(value?.board || '').trim().toLowerCase();
    return board ? respondBoard(board, 'info', txt, false) : toastCardResponse('info', txt);
  }
  if (cmd === 'cmd_board') {
    const b = String(value?.board || arg || 'goal').trim().toLowerCase();
    return respondBoard(b, 'info', BOARD_META[b]?.label || '已刷新看板');
  }
  if (cmd === 'board_arm_cmd' || cmd === 'schedule_arm_template') {
    const isSched = cmd === 'schedule_arm_template', tpl = isSched ? SCHEDULE_PRESET_TEMPLATES[String(value?.preset || '').trim()] : null;
    if (isSched && !tpl) return toastCardResponse('error', '未知定时模板');
    const prefix = isSched ? '/schedule' : String(arg || '').trim(), board = isSched ? 'schedule' : String(value?.board || 'goal').trim().toLowerCase();
    if (!isSched && !isValidCommandPrefix(prefix)) return toastCardResponse('error', '不支持的命令前缀');
    const cur = getActivePendingCommand(chatState), same = cur && cur.prefix === prefix && (isSched ? cur.template === tpl.template : !cur.template);
    mutateChat((c) => { c.pendingCommand = same ? null : { prefix, ...(isSched ? { template: tpl.template } : {}), kind: 'builtin', armedAt: Date.now() }; });
    return respondBoard(board, same ? 'info' : 'success', same ? (isSched ? `已取消定时模板：${tpl.label}` : `已取消预选：${prefix}`) : (isSched ? `✅ 已预填「${tpl.template}」，直接发送提醒/任务内容即可` : `✅ 已预选 ${prefix}，直接发送内容即可`));
  }
  if (cmd === 'goal_prepare') {
    const setU = Boolean(value?.setUnlimited), setF = Boolean(value?.setFull);
    if (setF) runner?.releasePersistentSession?.(runKey);
    mutateChat((c) => { if (setU) c.timeoutSeconds = 0; if (setF) { c.mode = 'full'; c.fullExpiresAt = 0; c.persistentSession = false; } if (value?.arm !== false) c.pendingCommand = { prefix: '/goal', kind: 'builtin', armedAt: Date.now() }; });
    return respondBoard('goal', 'success', setF ? '✅ 已切不限时 + 全权并预选 /goal，请直接发送目标' : '✅ 已切不限时并预选 /goal，请直接发送目标');
  }
  if (cmd === 'board_set_timeout') {
    const sec = parseTimeoutArg(arg); if (sec === null) return toastCardResponse('error', '无效超时参数');
    mutateChat((c) => { c.timeoutSeconds = sec; });
    return respondBoard(String(value?.board || 'goal').trim().toLowerCase(), 'success', `⏱️ 本会话单轮超时已设为：${formatTimeoutLabel(sec)}`);
  }
  if (cmd === 'board_set_mode') {
    const nextMode = String(arg || '').trim().toLowerCase(); if (!VALID_MODES.includes(nextMode)) return toastCardResponse('error', '不支持的权限模式');
    runner?.releasePersistentSession?.(runKey);
    mutateChat((c) => { c.mode = nextMode; c.fullExpiresAt = 0; c.persistentSession = false; });
    return respondBoard(String(value?.board || 'plan').trim().toLowerCase(), 'success', `🛡️ 已切换权限模式：${nextMode}`);
  }
  if (cmd === 'board_quick_prompt') {
    const prompt = BOARD_QUICK_PROMPTS[String(value?.preset || '').trim()]; if (!prompt) return toastCardResponse('error', '不支持的快捷指令');
    const busy = Boolean(runKey && isRunning);
    if (busy && runner.getQueueForChat(runKey).length >= 5) return toastCardResponse('warning', '任务队列已满（最多 5 条），请先清理队列');
    enqueuePrompt(prompt, prompt.slice(0, 48), 'board_quick_prompt error');
    return toastCardResponse('success', busy ? '📥 已加入执行队列' : '🚀 已向当前会话发送指令');
  }
  if (cmd === 'plan_decision') {
    const dec = String(value?.decision || '').trim().toLowerCase();
    if (dec === 'approve') {
      const busy = Boolean(runKey && isRunning);
      if (busy && runner.getQueueForChat(runKey).length >= 5) return toastCardResponse('warning', '任务队列已满（最多 5 条），请先清理队列');
      let switched = chatState.mode === 'plan';
      const resumeMode = config?.agy?.defaultMode && config.agy.defaultMode !== 'plan' ? config.agy.defaultMode : 'auto';
      mutateChat((c) => { if (c.mode === 'plan') { c.mode = resumeMode; c.fullExpiresAt = 0; switched = true; } c.pendingCommand = null; });
      enqueuePrompt(BOARD_QUICK_PROMPTS.plan_approve, '✅ 按计划执行', 'plan_decision approve error');
      return toastCardResponse('success', switched ? `✅ 已切回 ${resumeMode} 并开始按计划执行` : busy ? '📥 已加入队列，将按计划执行' : '🚀 已下发：按计划开始执行');
    }
    if (dec === 'revise') {
      mutateChat((c) => { c.pendingCommand = { prefix: '/plan', template: '按以下意见调整方案：', kind: 'builtin', armedAt: Date.now() }; });
      return respondBoard('plan', 'info', '✏️ 请直接发送你的修改意见，将自动带回方案重规划');
    }
    if (dec === 'discard') {
      runner?.releasePersistentSession?.(runKey); mutateChat(resetChatToNewSession);
      return respondBoard('plan', 'info', '🆕 已放弃当前方案并重置为新对话');
    }
    return toastCardResponse('error', '未知计划审批操作');
  }
  return null;
}
