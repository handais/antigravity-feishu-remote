import { listAgyModels } from './agy-runner.mjs';
import { loadConfig, loadState, resolveRiskyApprovalEnabled, updateConfig, updateState } from './config.mjs';
import {
  buildAgySkillsCard, buildCard, buildControlPanelCard, buildDesktopSessionsCard, buildDirsCard,
  buildEffortCard, buildGitStatusCard, buildNewSessionCard, buildNotifyCard, buildQueueListCard,
  buildRunningTasksCard, buildScopesCard, buildTasksCard, buildUsageCard,
  getActivePendingCommand, patchCard, recordPanelActionUsage, resolvePanelActionKey, stampCardThreadRoot,
} from './feishu-api.mjs';
import { defaultUsageTracker } from './agy-usage.mjs';
import { listDesktopSessions } from './desktop-sessions.mjs';
import { queryAppScopes } from './feishu-docs.mjs';
import { buildOAuthAuthorizeUrl, getUserAuthStatus, listFeishuTasks } from './feishu-tasks.mjs';
import { buildHandoffCard, copyToSystemClipboardAsync, readMobileSession, writeHandoffSnapshot } from './mobile-handoff.mjs';
import { runPreflightCheckAsync, scheduleDaemonSelfRestart, writePendingRestartNotice } from './self-ops.mjs';
import {
  buildCurrentOpsCard, buildModelsCard, buildSessionsCard, collectGitInfoAsync,
  enforceTempFullExpiry, formatHelpMarkdown, formatUptime, getOrCreateChatState,
  makeSessionKey, resetChatToNewSession, sendCardToTarget, toastCardResponse,
} from './bridge-helpers.mjs';
import { handleDesktopAction } from './actions/desktop.mjs';
import { handleArtifactAction } from './actions/artifacts.mjs';
import { handleOpsAction } from './actions/ops.mjs';
import { handleTaskAndQueueAction } from './actions/tasks.mjs';
import { handleWorkspaceAndSessionAction } from './actions/workspace.mjs';
import { handleCommandBoardAction } from './actions/command-boards.mjs';
import {
  buildGoalBoardCard, buildPlanBoardCard, buildScheduleBoardCard, buildSwarmBoardCard,
  collectRunningTasksSnapshot, inspectCommandBoardTelemetry,
} from './command-boards.mjs';

const ACTION_HANDLERS = [handleDesktopAction, handleArtifactAction, handleOpsAction, handleTaskAndQueueAction, handleCommandBoardAction, handleWorkspaceAndSessionAction];

function withTimeout(promise, ms) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms`)), ms); });
  return Promise.race([promise, timeoutPromise]).finally(() => { if (timer !== null) { clearTimeout(timer); timer = null; } });
}

function cacheNonThreadCard(cardThreadMap, openMessageId, chatId) {
  if (!cardThreadMap || !openMessageId) return;
  if (cardThreadMap.size >= 1500) { const oldest = cardThreadMap.keys().next().value; if (oldest !== undefined) cardThreadMap.delete(oldest); }
  cardThreadMap.set(openMessageId, { sessionKey: '', threadRootId: '', chatId });
}

export async function runWithinCallbackBudget({ client, openMessageId = '', inplace = false, threadRootId = '', sendToTarget, pendingToast = '⏳ 正在处理...', workFn, budgetMs = 1800 }) {
  let timedOut = false, timer = null;
  const workPromise = Promise.resolve().then(() => workFn()), budgetSymbol = Symbol('budget');
  const effectiveBudget = budgetMs <= 0 ? 0 : Math.max(50, Number(budgetMs) || 1800);
  const outcome = await Promise.race([
    workPromise.then((res) => ({ kind: 'result', res })),
    new Promise((resolve) => {
      timer = setTimeout(() => { timedOut = true; resolve({ kind: budgetSymbol }); }, effectiveBudget);
      timer.unref?.();
    }),
  ]);
  if (timer !== null) { clearTimeout(timer); timer = null; }
  if (outcome.kind !== budgetSymbol) return outcome.res;

  void workPromise.then(async (res) => {
    if (!timedOut || res?.__alreadySent) return;
    if (res?.card?.data) {
      const stamped = threadRootId ? stampCardThreadRoot(res.card.data, threadRootId) : res.card.data;
      if (inplace && openMessageId) { try { await patchCard(client, { messageId: openMessageId, card: stamped }); return; } catch {} }
      await sendToTarget(stamped);
    } else if (res?.toast?.content || res?.toast?.text) {
      const tType = res?.toast?.type || 'info';
      const title = tType === 'error' ? '❌ 操作处理失败' : tType === 'warning' ? '⚠️ 操作提示' : '✅ 操作完成';
      const template = tType === 'error' ? 'red' : tType === 'warning' ? 'orange' : 'green';
      await sendToTarget(buildCard({ title, template, markdown: String(res.toast.content || res.toast.text) }));
    }
  }).catch(async (err) => {
    console.error('[feishu-remote] Deferred card action failed:', err?.message || err);
    try { await sendToTarget(buildCard({ title: '❌ 操作处理失败', template: 'red', markdown: String(err?.message || err) })); } catch {}
  });
  return toastCardResponse('info', pendingToast);
}

export async function handleCardAction(ctx, rawEvent) {
  const callbackStartedAt = Date.now();
  const { client, startedAt, bootCodeHash, activeRuns, chatQueues, lastTaskByChat, cardThreadMap, recordCardThread = () => {}, runner, stopWsForRestart } = ctx;
  const payload = rawEvent?.action ? rawEvent : rawEvent?.event || rawEvent;
  const openId = payload?.operator?.open_id || '', chatId = payload?.context?.open_chat_id || payload?.open_chat_id || '', openMessageId = payload?.context?.open_message_id || payload?.open_message_id || '';
  let value = payload?.action?.value ?? {};
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { value = {}; } }

  const config = loadConfig(), allowed = config.security.allowedOpenIds || [];
  if (!openId || allowed.length === 0 || !allowed.includes(openId)) return toastCardResponse('error', '未授权账号，无法操作');

  const state = loadState();
  const isKnownP2pChat = Boolean(chatId && (ctx.chatModeCache?.get(chatId) === 'p2p' || Object.values(state.lastP2pChatByOpenId || {}).includes(chatId)));
  const hasCached = Boolean(openMessageId && cardThreadMap?.has(openMessageId));
  let threadMeta = hasCached ? cardThreadMap.get(openMessageId) : null;
  const embeddedRoot = String(value?.threadRootId || '').trim();
  if (!threadMeta && embeddedRoot && chatId) {
    threadMeta = { sessionKey: makeSessionKey(chatId, embeddedRoot), threadRootId: embeddedRoot, chatId };
    recordCardThread(openMessageId, threadMeta);
  } else if (!hasCached && !isKnownP2pChat && openMessageId && chatId?.startsWith('oc_')) {
    try {
      const msgItem = (await withTimeout(client.im.v1.message.get({ path: { message_id: openMessageId } }), 1000))?.data?.items?.[0];
      if (msgItem?.thread_id || msgItem?.root_id) {
        const resolvedRootId = msgItem.root_id || msgItem.message_id;
        threadMeta = { sessionKey: makeSessionKey(chatId, resolvedRootId), threadRootId: resolvedRootId, chatId };
        recordCardThread(openMessageId, threadMeta);
      } else cacheNonThreadCard(cardThreadMap, openMessageId, chatId);
    } catch {}
  }

  const threadRootId = threadMeta?.threadRootId || embeddedRoot, targetChatId = threadMeta?.chatId || chatId || state.lastP2pChatByOpenId[openId] || '';
  const runKey = (threadMeta?.threadRootId ? threadMeta.sessionKey : '') || makeSessionKey(targetChatId, threadRootId) || targetChatId || openId;
  let chatState = getOrCreateChatState(state, runKey, config);
  if (enforceTempFullExpiry(state, chatState).expired) {
    runner?.releasePersistentSession?.(runKey);
    updateState((latest) => { const t = getOrCreateChatState(latest, runKey, config); enforceTempFullExpiry(latest, t); t.persistentSession = false; chatState = { ...t }; });
  }

  const cmd = String(value?.cmd || '').toLowerCase(), arg = value?.arg !== undefined ? String(value.arg) : '', inplace = Boolean(value?.inplace);
  const isRunning = Boolean(runKey && activeRuns.has(runKey)), anyBusy = () => activeRuns.size > 0 || runner.totalQueuedCount() > 0;
  const sendToTarget = async (card) => {
    const sentId = await sendCardToTarget(client, { chatId: targetChatId, openId, card, replyToMessageId: threadRootId, replyInThread: Boolean(threadRootId) });
    if (threadRootId && sentId) recordCardThread(sentId, { sessionKey: runKey, threadRootId, chatId: targetChatId });
    return sentId;
  };
  const renderPanel = () => buildControlPanelCard({
    chatState, config, isRunning: Boolean(runKey && activeRuns.has(runKey)), uptimeText: formatUptime(Date.now() - startedAt),
    queueLength: runner.getQueueForChat(runKey).length, threadRootId, activeParallelCount: activeRuns.size,
    parkedSessionCount: runner?.listPersistentSessions?.().length || 0, maxConcurrentRuns: config.agy.maxConcurrentRuns || 4,
    panelActionUsage: state.panelActionUsage, quotaWarning: ctx.usageTracker?.getLowQuotaFooterWarning?.({ model: chatState.model || config?.agy?.defaultModel || '' }) || '',
  });
  const actionCtx = {
    ctx, client, startedAt, bootCodeHash, activeRuns, chatQueues, lastTaskByChat, runner, stopWsForRestart, recordCardThread,
    config, state, chatState, openId, chatId, targetChatId, openMessageId, threadRootId, runKey, value, cmd, arg, inplace, isRunning, anyBusy, sendToTarget,
    runWithinBudget: (pendingToast, workFn, budgetMs = 1800) => {
      const elapsed = Date.now() - callbackStartedAt;
      const cap = Math.max(150, 1500 - elapsed);
      const effectiveBudget = budgetMs <= 0 ? 0 : Math.min(Number(budgetMs) || 1800, cap);
      return runWithinCallbackBudget({ client, openMessageId, inplace, threadRootId, sendToTarget, pendingToast, workFn, budgetMs: effectiveBudget });
    },
    renderPanel,
  };

  for (const handler of ACTION_HANDLERS) {
    const res = await handler(actionCtx);
    if (res !== null && res !== undefined) {
      if (res?.toast?.type !== 'error' && resolvePanelActionKey(cmd, arg)) {
        updateState((latest) => { const prev = JSON.stringify(latest.panelActionUsage || {}); recordPanelActionUsage(latest, cmd, arg); if (JSON.stringify(latest.panelActionUsage || {}) === prev) return false; });
      }
      return threadRootId && res?.card?.data ? { ...res, card: { ...res.card, data: stampCardThreadRoot(res.card.data, threadRootId) } } : res;
    }
  }
  return toastCardResponse('info', '已收到操作');
}

export async function handleBotMenuEvent(ctx, rawEvent) {
  const { client, startedAt, bootCodeHash, activeRuns, runner, stopWsForRestart } = ctx;
  const payload = rawEvent?.operator ? rawEvent : rawEvent?.event || rawEvent;
  const openId = payload?.operator?.operator_id?.open_id || '', eventKey = String(payload?.event_key || '').trim();
  const config = loadConfig(), allowed = config.security.allowedOpenIds || [];
  if (!openId || !eventKey || allowed.length === 0 || !allowed.includes(openId)) return;

  let state = loadState();
  const chatId = state.lastP2pChatByOpenId[openId] || '', stateKey = chatId || openId;
  let chatState = getOrCreateChatState(state, stateKey, config);
  if (enforceTempFullExpiry(state, chatState).expired) {
    runner?.releasePersistentSession?.(stateKey);
    state = updateState((latest) => { const t = getOrCreateChatState(latest, stateKey, config); enforceTempFullExpiry(latest, t); t.persistentSession = false; chatState = t; });
  }
  const isRunning = Boolean(stateKey && activeRuns.has(stateKey)), anyBusy = () => activeRuns.size > 0 || runner.totalQueuedCount() > 0;
  const key = eventKey.toLowerCase().replace(/^\/+/, '').replace(/^menu_/, ''), sendToTarget = (card) => sendCardToTarget(client, { chatId, openId, card });
  const sendPanel = () => sendToTarget(buildControlPanelCard({
    chatState, config, isRunning, uptimeText: formatUptime(Date.now() - startedAt),
    queueLength: runner.getQueueForChat(stateKey).length, parkedSessionCount: runner?.listPersistentSessions?.().length || 0,
    panelActionUsage: state.panelActionUsage, quotaWarning: ctx.usageTracker?.getLowQuotaFooterWarning?.({ model: chatState.model || config?.agy?.defaultModel || '' }) || '',
  }));

  const modeMap = { mode_full: 'full', mode_edits: 'accept-edits', mode_auto: 'auto', mode_plan: 'plan' };
  if (modeMap[key]) {
    runner?.releasePersistentSession?.(stateKey);
    state = updateState((latest) => { const t = getOrCreateChatState(latest, stateKey, config); t.mode = modeMap[key]; t.fullExpiresAt = 0; t.persistentSession = false; chatState = t; });
    return sendPanel();
  }

  const telemetry = () => inspectCommandBoardTelemetry(chatState.conversationId);
  const opsCard = () => sendToTarget(buildCurrentOpsCard({ bootCodeHash, isRunning: anyBusy() }));
  const tasksFn = async () => {
    const authUrl = config?.feishu?.appId ? buildOAuthAuthorizeUrl({ appId: config.feishu.appId, domain: config.feishu.domain }) : '';
    try { const r = await listFeishuTasks(config, { filter: 'open', pageSize: 20 }); await sendToTarget(buildTasksCard({ items: r.items, filter: r.filter, authStatus: getUserAuthStatus(), authUrl })); }
    catch (err) { await sendToTarget(buildTasksCard({ items: [], filter: 'open', authStatus: getUserAuthStatus(), error: err?.message || String(err), authUrl })); }
  };
  const handoffFn = async () => {
    const session = readMobileSession({ conversationId: chatState.conversationId || '', cwd: chatState.cwd, originDesktopId: chatState.originDesktopSession?.id || '' });
    if (!session.found) return sendToTarget(buildCard({ title: 'ℹ️ 暂无可交回电脑的手机端会话', template: 'grey', markdown: session.error || '请先在飞书端进行至少一轮对话后再使用交回电脑。', buttonRows: [[{ label: '⚙️ 控制面板', value: { cmd: 'panel' } }]] }));
    const clipboardResult = await copyToSystemClipboardAsync(session.cliResumeCommand);
    const snap = writeHandoffSnapshot({ conversationId: session.conversationId, cwd: session.cwd, cliResumeCommand: session.cliResumeCommand, desktopHandoffPrompt: session.desktopHandoffPrompt, modifiedFiles: session.modifiedFiles, originDesktopSession: session.originDesktopSession });
    return sendToTarget(buildHandoffCard({ session, clipboardResult, copiedTarget: 'cli', snapshotPath: snap.latestPath }));
  };
  const reloadFn = async () => {
    if (anyBusy()) return sendToTarget(buildCard({ title: '⏳ 当前有任务运行或排队中', template: 'orange', markdown: '请等待当前任务及队列执行完成，或先点击下方按钮中止后再重启。', buttonRows: [[{ label: '🛑 立即中止', type: 'danger', value: { cmd: 'stop' } }, { label: '📋 查看队列', value: { cmd: 'queue_list' } }, { label: '🛡️ 运维与回滚', value: { cmd: 'ops' } }]] }));
    const check = await runPreflightCheckAsync();
    if (!check.ok) return sendToTarget(buildCurrentOpsCard({ bootCodeHash, checkResult: check, isRunning: anyBusy() }));
    writePendingRestartNotice({ chatId, openId, sessionKey: stateKey, action: 'restart', snapshotId: '', previousHash: bootCodeHash, requestedAt: Date.now() });
    await sendToTarget(buildCard({ title: '♻️ 预检通过，正在安全重启...', template: 'wathet', markdown: `- **预检结果**：✅ 通过（检查 ${check.checkedFiles.length} 个脚本，耗时 ${check.durationMs}ms）\n- **目标代码版本**：\`${check.hash.slice(0, 8)}\`\n\n预计 1~3 秒后自动上线，上线后会推送确认卡片。`, footer: '如长时间未收到上线通知，请在本机终端查看 cli.mjs logs' }));
    scheduleDaemonSelfRestart({ delayMs: 700, onBeforeExit: stopWsForRestart });
  };
  const menuHandlers = {
    panel: sendPanel, status: sendPanel, control: sendPanel, control_panel: sendPanel,
    ops: opsCard, backups: opsCard, rollback: opsCard,
    ps: () => sendToTarget(buildRunningTasksCard({ items: collectRunningTasksSnapshot({ activeRuns, sessionPool: runner?.sessionPool, state }), currentRunKey: stateKey, maxConcurrent: config?.agy?.maxConcurrentRuns || 4, totalQueued: runner.totalQueuedCount() })),
    running: () => menuHandlers.ps(),
    usage: async () => { const r = await (ctx.usageTracker || defaultUsageTracker).getUsage(config); await sendToTarget(buildUsageCard({ snapshot: r.snapshot, currentModel: chatState.model || config?.agy?.defaultModel || '', fromCache: r.fromCache, stale: r.stale, error: r.error })); },
    quota: () => menuHandlers.usage(), reload: reloadFn, restart: reloadFn, safe_restart: reloadFn,
    git: async () => sendToTarget(buildGitStatusCard({ cwd: chatState.cwd, gitInfo: await collectGitInfoAsync(chatState.cwd) })),
    scopes: async () => { try { await sendToTarget(buildScopesCard(await queryAppScopes(client))); } catch (err) { await sendToTarget(buildCard({ title: '❌ 查询权限状态失败', template: 'red', markdown: String(err?.message || err) })); } },
    perms: () => menuHandlers.scopes(),
    queue: () => sendToTarget(buildQueueListCard({ running: stateKey ? activeRuns.get(stateKey) || null : null, queue: runner.getQueueForChat(stateKey) })),
    effort: () => sendToTarget(buildEffortCard(chatState.effort || config.agy.defaultEffort || '')),
    notify: () => sendToTarget(buildNotifyCard({ config })),
    handoff: handoffFn, back: handoffFn, return: handoffFn,
    guard: async () => { const next = !resolveRiskyApprovalEnabled(config); updateConfig((c) => { c.security.riskyCommandApproval = next ? 'on' : 'off'; }); config.security.riskyCommandApproval = next ? 'on' : 'off'; await sendPanel(); },
    approval: () => menuHandlers.guard(), tasks: tasksFn, todo: tasksFn, feishu_tasks: tasksFn,
    dirs: () => sendToTarget(buildDirsCard({ chatState, config })), cd: () => menuHandlers.dirs(),
    new: () => { runner?.releasePersistentSession?.(stateKey); state = updateState((latest) => { const t = getOrCreateChatState(latest, stateKey, config); resetChatToNewSession(t); chatState = t; }); return sendToTarget(buildNewSessionCard({ chatState, config })); },
    stop: () => { const running = stateKey ? activeRuns.get(stateKey) : null; running?.controller.abort(); return sendToTarget(buildCard({ title: running ? '🛑 正在中止任务' : 'ℹ️ 当前无运行中任务', template: running ? 'orange' : 'grey', markdown: running ? '已发送终止信号给正在运行的 `agy` 进程。' : '这个对话目前是空闲状态。', buttonRows: [[{ label: '⚙️ 控制面板', value: { cmd: 'panel' } }]] })); },
    cancel: () => menuHandlers.stop(),
    sessions: () => { state = updateState((latest) => { const t = getOrCreateChatState(latest, stateKey, config); t.lastSessionsScope = 'all'; chatState = t; }); return sendToTarget(buildSessionsCard(chatState, { state, sessionKey: stateKey, scope: 'all' })); },
    desktop: () => sendToTarget(buildDesktopSessionsCard({ items: listDesktopSessions({ filter: 'all', limit: 10 }), filter: 'all', currentConvId: chatState.conversationId, pendingHandoffId: chatState.pendingHandoff?.id || '' })),
    pc: () => menuHandlers.desktop(),
    models: async () => { try { await sendToTarget(buildModelsCard(await listAgyModels(config), chatState.model)); } catch (err) { await sendToTarget(buildCard({ title: '❌ 查询模型失败', template: 'red', markdown: String(err.message || err) })); } },
    mode_temp_full: () => {
      runner?.releasePersistentSession?.(stateKey);
      state = updateState((latest) => { const t = getOrCreateChatState(latest, stateKey, config); t.fullRevertMode = t.mode && t.mode !== 'full' ? t.mode : (t.fullRevertMode && t.fullRevertMode !== 'full' ? t.fullRevertMode : 'auto'); t.mode = 'full'; t.fullExpiresAt = Date.now() + 30 * 60_000; t.persistentSession = false; chatState = t; });
      return sendPanel();
    },
    commands: () => sendToTarget(buildAgySkillsCard({ pendingCommand: getActivePendingCommand(chatState) })),
    skills: () => menuHandlers.commands(), agy: () => menuHandlers.commands(), slash: () => menuHandlers.commands(),
    goal: () => sendToTarget(buildGoalBoardCard({ chatState, config, isRunning, telemetry: telemetry() })),
    swarm: () => sendToTarget(buildSwarmBoardCard({ chatState, config, isRunning, keepAliveActive: Boolean(runner?.hasPersistentSession?.(stateKey)), telemetry: telemetry() })),
    teamwork: () => menuHandlers.swarm(),
    schedule: () => sendToTarget(buildScheduleBoardCard({ chatState, config, isRunning, telemetry: telemetry() })),
    plan: () => sendToTarget(buildPlanBoardCard({ chatState, config, isRunning, telemetry: telemetry() })),
    grill_me: () => menuHandlers.plan(), 'grill-me': () => menuHandlers.plan(),
    help: () => sendToTarget(buildCard({ title: '🤖 Antigravity 飞书遥控指令', template: 'blue', markdown: formatHelpMarkdown(), buttonRows: [[{ label: '⚙️ 打开控制面板', type: 'primary', value: { cmd: 'panel' } }, { label: '🧩 命令', value: { cmd: 'skills_menu' } }]] })),
  };
  if (menuHandlers[key]) return menuHandlers[key]();
  console.warn(`[feishu-remote] Unrecognized bot menu event_key=${eventKey}, falling back to control panel`);
  return sendPanel();
}
