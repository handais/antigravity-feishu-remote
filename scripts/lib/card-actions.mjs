import { listAgyModels } from './agy-runner.mjs';
import { loadConfigReadonly, loadStateReadonly, resolveRiskyApprovalEnabled, updateConfig, updateState } from './config.mjs';
import { buildAgySkillsCard, buildCard, buildControlPanelCard, buildDesktopSessionsCard, buildDirsCard, buildEffortCard, buildGitStatusCard, buildNewSessionCard, buildNotifyCard, buildQueueListCard, buildRunningTasksCard, buildScopesCard, buildTasksCard, buildUsageCard, getActivePendingCommand, patchCard, recordPanelActionUsage, refreshDisabledPluginsInBackground, resolvePanelActionKey, stampCardThreadRoot } from './feishu-api.mjs';
import { defaultUsageTracker } from './agy-usage.mjs';
import { listDesktopSessions } from './desktop-sessions.mjs';
import { queryAppScopes } from './feishu-docs.mjs';
import { buildOAuthAuthorizeUrl, getUserAuthStatus, listFeishuTasks } from './feishu-tasks.mjs';
import { buildHandoffCard, copyToSystemClipboardAsync, readMobileSession, writeHandoffSnapshot } from './mobile-handoff.mjs';
import { runPreflightCheckAsync, scheduleDaemonSelfRestart, writePendingRestartNotice } from './self-ops.mjs';
import { buildCurrentOpsCard, buildModelsCard, buildSessionsCard, collectGitInfoAsync, enforceTempFullExpiry, formatHelpMarkdown, formatUptime, getOrCreateChatState, makeSessionKey, resetChatToNewSession, resolveChatStateSnapshot, sendCardToTarget, toastCardResponse } from './bridge-helpers.mjs';
import { setBounded } from './io-utils.mjs';
import { handleDesktopAction } from './actions/desktop.mjs';
import { handleArtifactAction } from './actions/artifacts.mjs';
import { handleOpsAction } from './actions/ops.mjs';
import { handleTaskAndQueueAction } from './actions/tasks.mjs';
import { handleWorkspaceAndSessionAction } from './actions/workspace.mjs';
import { handleCommandBoardAction } from './actions/command-boards.mjs';
import { buildGoalBoardCard, buildPlanBoardCard, buildScheduleBoardCard, buildSwarmBoardCard, collectRunningTasksSnapshot, inspectCommandBoardTelemetry } from './command-boards.mjs';

const ACTION_HANDLERS = [handleDesktopAction, handleArtifactAction, handleOpsAction, handleTaskAndQueueAction, handleCommandBoardAction, handleWorkspaceAndSessionAction];
const withTimeout = (p, ms) => { let t = null; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`Timed out after ${ms}ms`)), ms); })]).finally(() => { if (t !== null) clearTimeout(t); }); };
const cacheNonThreadCard = (map, id, chatId) => { if (map && id) setBounded(map, id, { sessionKey: '', threadRootId: '', chatId }, 1500); };

export async function runWithinCallbackBudget({ client, openMessageId = '', inplace = false, threadRootId = '', sendToTarget, pendingToast = '⏳ 正在处理...', workFn, budgetMs = 1800 }) {
  let timedOut = false, timer = null;
  const workP = Promise.resolve().then(workFn), budgetSym = Symbol('budget'), eff = budgetMs <= 0 ? 0 : Math.max(50, Number(budgetMs) || 1800);
  const outcome = await Promise.race([workP.then((res) => ({ kind: 'result', res })), new Promise((r) => { timer = setTimeout(() => { timedOut = true; r({ kind: budgetSym }); }, eff); timer.unref?.(); })]);
  if (timer !== null) clearTimeout(timer);
  if (outcome.kind !== budgetSym) return outcome.res;
  void workP.then(async (res) => {
    if (!timedOut || res?.__alreadySent) return;
    if (res?.card?.data) {
      const stamped = threadRootId ? stampCardThreadRoot(res.card.data, threadRootId) : res.card.data;
      if (inplace && openMessageId) { try { await patchCard(client, { messageId: openMessageId, card: stamped }); return; } catch {} }
      await sendToTarget(stamped);
    } else if (res?.toast?.content || res?.toast?.text) {
      const t = res?.toast?.type || 'info', [title, template] = t === 'error' ? ['❌ 操作处理失败', 'red'] : t === 'warning' ? ['⚠️ 操作提示', 'orange'] : ['✅ 操作完成', 'green'];
      await sendToTarget(buildCard({ title, template, markdown: String(res.toast.content || res.toast.text) }));
    }
  }).catch(async (err) => { console.error('[feishu-remote] Deferred card action failed:', err?.message || err); try { await sendToTarget(buildCard({ title: '❌ 操作处理失败', template: 'red', markdown: String(err?.message || err) })); } catch {} });
  return toastCardResponse('info', pendingToast);
}

export async function handleCardAction(ctx, rawEvent) {
  const startedCallback = Date.now(), { client, startedAt, bootCodeHash, activeRuns, chatQueues, lastTaskByChat, cardThreadMap, recordCardThread = () => {}, runner, stopWsForRestart } = ctx;
  const payload = rawEvent?.action ? rawEvent : rawEvent?.event || rawEvent, openId = payload?.operator?.open_id || '', chatId = payload?.context?.open_chat_id || payload?.open_chat_id || '', openMessageId = payload?.context?.open_message_id || payload?.open_message_id || '';
  let value = payload?.action?.value ?? {}; if (typeof value === 'string') { try { value = JSON.parse(value); } catch { value = {}; } }
  const config = loadConfigReadonly(), allowed = config.security.allowedOpenIds || [];
  if (!openId || !allowed.length || !allowed.includes(openId)) return toastCardResponse('error', '未授权账号，无法操作');

  const state = loadStateReadonly(), isKnownP2p = Boolean(chatId && (ctx.chatModeCache?.get(chatId) === 'p2p' || Object.values(state.lastP2pChatByOpenId || {}).includes(chatId)));
  const hasCached = Boolean(openMessageId && cardThreadMap?.has(openMessageId)), embeddedRoot = String(value?.threadRootId || '').trim();
  let threadMeta = hasCached ? cardThreadMap.get(openMessageId) : null;
  if (!threadMeta && embeddedRoot && chatId) { threadMeta = { sessionKey: makeSessionKey(chatId, embeddedRoot), threadRootId: embeddedRoot, chatId }; recordCardThread(openMessageId, threadMeta); }
  else if (!hasCached && !isKnownP2p && openMessageId && chatId?.startsWith('oc_')) {
    try {
      const item = (await withTimeout(client.im.v1.message.get({ path: { message_id: openMessageId } }), 1000))?.data?.items?.[0];
      if (item?.thread_id || item?.root_id) { const r = item.root_id || item.message_id; threadMeta = { sessionKey: makeSessionKey(chatId, r), threadRootId: r, chatId }; recordCardThread(openMessageId, threadMeta); }
      else cacheNonThreadCard(cardThreadMap, openMessageId, chatId);
    } catch {}
  }

  const threadRootId = threadMeta?.threadRootId || embeddedRoot, targetChatId = threadMeta?.chatId || chatId || state.lastP2pChatByOpenId[openId] || '';
  const runKey = (threadMeta?.threadRootId ? threadMeta.sessionKey : '') || makeSessionKey(targetChatId, threadRootId) || targetChatId || openId;
  let chatState = resolveChatStateSnapshot(state, runKey, config);
  if (enforceTempFullExpiry(state, chatState).expired) { runner?.releasePersistentSession?.(runKey); updateState((l) => { const t = getOrCreateChatState(l, runKey, config); enforceTempFullExpiry(l, t); t.persistentSession = false; chatState = { ...t }; }); }
  const cmd = String(value?.cmd || '').toLowerCase(), arg = value?.arg !== undefined ? String(value.arg) : '', inplace = Boolean(value?.inplace);
  if (cmd === 'skills_menu') try { refreshDisabledPluginsInBackground(config); } catch {}
  const isRunning = Boolean(runKey && activeRuns.has(runKey)), anyBusy = () => activeRuns.size > 0 || runner.totalQueuedCount() > 0;
  const sendToTarget = async (card) => { const id = await sendCardToTarget(client, { chatId: targetChatId, openId, card, replyToMessageId: threadRootId, replyInThread: Boolean(threadRootId) }); if (threadRootId && id) recordCardThread(id, { sessionKey: runKey, threadRootId, chatId: targetChatId }); return id; };
  const actionCtx = {
    ctx, client, startedAt, bootCodeHash, activeRuns, chatQueues, lastTaskByChat, runner, stopWsForRestart, recordCardThread,
    config, state, chatState, openId, chatId, targetChatId, openMessageId, threadRootId, runKey, value, cmd, arg, inplace, isRunning, anyBusy, sendToTarget,
    renderPanel: () => buildControlPanelCard({ chatState: actionCtx.chatState, config: actionCtx.config, isRunning: Boolean(runKey && activeRuns.has(runKey)), uptimeText: formatUptime(Date.now() - startedAt), queueLength: runner.getQueueForChat(runKey).length, threadRootId, activeParallelCount: activeRuns.size, parkedSessionCount: runner?.listPersistentSessions?.().length || 0, maxConcurrentRuns: actionCtx.config.agy.maxConcurrentRuns || 4, panelActionUsage: state.panelActionUsage, quotaWarning: ctx.usageTracker?.getLowQuotaFooterWarning?.({ model: actionCtx.chatState.model || actionCtx.config?.agy?.defaultModel || '' }) || '' }),
    runWithinBudget: (pendingToast, workFn, budgetMs = 1800) => runWithinCallbackBudget({ client, openMessageId, inplace, threadRootId, sendToTarget, pendingToast, workFn, budgetMs: budgetMs <= 0 ? 0 : Math.min(Number(budgetMs) || 1800, Math.max(150, 1500 - (Date.now() - startedCallback))) }),
  };

  for (const handler of ACTION_HANDLERS) {
    const res = await handler(actionCtx);
    if (res !== null && res !== undefined) {
      if (res?.toast?.type !== 'error' && resolvePanelActionKey(cmd, arg)) updateState((l) => recordPanelActionUsage(l, cmd, arg));
      return threadRootId && res?.card?.data ? { ...res, card: { ...res.card, data: stampCardThreadRoot(res.card.data, threadRootId) } } : res;
    }
  }
  return toastCardResponse('info', '已收到操作');
}

export async function handleBotMenuEvent(ctx, rawEvent) {
  const { client, startedAt, bootCodeHash, activeRuns, runner, stopWsForRestart } = ctx, payload = rawEvent?.operator ? rawEvent : rawEvent?.event || rawEvent;
  let config = loadConfigReadonly();
  const openId = payload?.operator?.operator_id?.open_id || '', eventKey = String(payload?.event_key || '').trim(), allowed = config.security.allowedOpenIds || [];
  if (!openId || !eventKey || !allowed.length || !allowed.includes(openId)) return;

  let state = loadStateReadonly(); const chatId = state.lastP2pChatByOpenId[openId] || '', stateKey = chatId || openId;
  let chatState = resolveChatStateSnapshot(state, stateKey, config);
  if (enforceTempFullExpiry(state, chatState).expired) { runner?.releasePersistentSession?.(stateKey); state = updateState((l) => { const t = getOrCreateChatState(l, stateKey, config); enforceTempFullExpiry(l, t); t.persistentSession = false; chatState = t; }); }
  const isRunning = Boolean(stateKey && activeRuns.has(stateKey)), anyBusy = () => activeRuns.size > 0 || runner.totalQueuedCount() > 0, key = eventKey.toLowerCase().replace(/^\/+/, '').replace(/^menu_/, '');
  const send = (card) => sendCardToTarget(client, { chatId, openId, card }), mut = (fn) => { state = updateState((l) => { const t = getOrCreateChatState(l, stateKey, config); fn(t); chatState = t; }); };
  const sendPanel = () => send(buildControlPanelCard({ chatState, config, isRunning, uptimeText: formatUptime(Date.now() - startedAt), queueLength: runner.getQueueForChat(stateKey).length, parkedSessionCount: runner?.listPersistentSessions?.().length || 0, panelActionUsage: state.panelActionUsage, quotaWarning: ctx.usageTracker?.getLowQuotaFooterWarning?.({ model: chatState.model || config?.agy?.defaultModel || '' }) || '' }));
  const modeMap = { mode_full: 'full', mode_edits: 'accept-edits', mode_auto: 'auto', mode_plan: 'plan' };
  if (modeMap[key]) { runner?.releasePersistentSession?.(stateKey); mut((t) => { t.mode = modeMap[key]; t.fullExpiresAt = 0; t.persistentSession = false; }); return sendPanel(); }

  const tel = () => inspectCommandBoardTelemetry(chatState.conversationId), opsCard = () => send(buildCurrentOpsCard({ bootCodeHash, isRunning: anyBusy() }));
  const handlers = {
    panel: sendPanel, status: sendPanel, control: sendPanel, control_panel: sendPanel, ops: opsCard, backups: opsCard, rollback: opsCard,
    ps: () => send(buildRunningTasksCard({ items: collectRunningTasksSnapshot({ activeRuns, sessionPool: runner?.sessionPool, state }), currentRunKey: stateKey, maxConcurrent: config?.agy?.maxConcurrentRuns || 4, totalQueued: runner.totalQueuedCount() })),
    usage: async () => { const r = await (ctx.usageTracker || defaultUsageTracker).getUsage(config); await send(buildUsageCard({ snapshot: r.snapshot, currentModel: chatState.model || config?.agy?.defaultModel || '', fromCache: r.fromCache, stale: r.stale, error: r.error })); },
    reload: async () => {
      if (anyBusy()) return send(buildCard({ title: '⏳ 当前有任务运行或排队中', template: 'orange', markdown: '请等待当前任务及队列执行完成，或先点击下方按钮中止后再重启。', buttonRows: [[{ label: '🛑 立即中止', type: 'danger', value: { cmd: 'stop' } }, { label: '📋 查看队列', value: { cmd: 'queue_list' } }, { label: '🛡️ 运维与回滚', value: { cmd: 'ops' } }]] }));
      const check = await runPreflightCheckAsync(); if (!check.ok) return send(buildCurrentOpsCard({ bootCodeHash, checkResult: check, isRunning: anyBusy() }));
      writePendingRestartNotice({ chatId, openId, sessionKey: stateKey, action: 'restart', snapshotId: '', previousHash: bootCodeHash, requestedAt: Date.now() });
      await send(buildCard({ title: '♻️ 预检通过，正在安全重启...', template: 'wathet', markdown: `- **预检结果**：✅ 通过（检查 ${check.checkedFiles.length} 个脚本，耗时 ${check.durationMs}ms）\n- **目标代码版本**：\`${check.hash.slice(0, 8)}\`\n\n预计 1~3 秒后自动上线，上线后会推送确认卡片。`, footer: '如长时间未收到上线通知，请在本机终端查看 cli.mjs logs' }));
      scheduleDaemonSelfRestart({ delayMs: 700, onBeforeExit: stopWsForRestart });
    },
    git: async () => send(buildGitStatusCard({ cwd: chatState.cwd, gitInfo: await collectGitInfoAsync(chatState.cwd) })),
    scopes: async () => { try { await send(buildScopesCard(await queryAppScopes(client))); } catch (e) { await send(buildCard({ title: '❌ 查询权限状态失败', template: 'red', markdown: String(e?.message || e) })); } },
    queue: () => send(buildQueueListCard({ running: stateKey ? activeRuns.get(stateKey) || null : null, queue: runner.getQueueForChat(stateKey) })),
    effort: () => send(buildEffortCard(chatState.effort || config.agy.defaultEffort || '')),
    notify: () => send(buildNotifyCard({ config })),
    handoff: async () => {
      const s = readMobileSession({ conversationId: chatState.conversationId || '', cwd: chatState.cwd, originDesktopId: chatState.originDesktopSession?.id || '' });
      if (!s.found) return send(buildCard({ title: 'ℹ️ 暂无可交回电脑的手机端会话', template: 'grey', markdown: s.error || '请先在飞书端进行至少一轮对话后再使用交回电脑。', buttonRows: [[{ label: '⚙️ 控制面板', value: { cmd: 'panel' } }]] }));
      const clip = await copyToSystemClipboardAsync(s.cliResumeCommand), snap = writeHandoffSnapshot(s);
      return send(buildHandoffCard({ session: s, clipboardResult: clip, copiedTarget: 'cli', snapshotPath: snap.latestPath }));
    },
    guard: async () => { const next = !resolveRiskyApprovalEnabled(config); config = updateConfig((c) => { c.security.riskyCommandApproval = next ? 'on' : 'off'; }); await sendPanel(); },
    tasks: async () => {
      const authUrl = config?.feishu?.appId ? buildOAuthAuthorizeUrl({ appId: config.feishu.appId, domain: config.feishu.domain }) : '';
      try { const r = await listFeishuTasks(config, { filter: 'open', pageSize: 20 }); await send(buildTasksCard({ items: r.items, filter: r.filter, authStatus: getUserAuthStatus(), authUrl })); }
      catch (e) { await send(buildTasksCard({ items: [], filter: 'open', authStatus: getUserAuthStatus(), error: e?.message || String(e), authUrl })); }
    },
    dirs: () => send(buildDirsCard({ chatState, config })),
    new: () => { runner?.releasePersistentSession?.(stateKey); mut(resetChatToNewSession); return send(buildNewSessionCard({ chatState, config })); },
    stop: () => { const r = stateKey ? activeRuns.get(stateKey) : null; r?.controller.abort(); return send(buildCard({ title: r ? '🛑 正在中止任务' : 'ℹ️ 当前无运行中任务', template: r ? 'orange' : 'grey', markdown: r ? '已发送终止信号给正在运行的 `agy` 进程。' : '这个对话目前是空闲状态。', buttonRows: [[{ label: '⚙️ 控制面板', value: { cmd: 'panel' } }]] })); },
    sessions: () => { mut((t) => { t.lastSessionsScope = 'all'; }); return send(buildSessionsCard(chatState, { state, sessionKey: stateKey, scope: 'all' })); },
    desktop: () => send(buildDesktopSessionsCard({ items: listDesktopSessions({ filter: 'all', limit: 10 }), filter: 'all', currentConvId: chatState.conversationId, pendingHandoffId: chatState.pendingHandoff?.id || '' })),
    models: async () => { try { await send(buildModelsCard(await listAgyModels(config), chatState.model, chatState.effort || config.agy.defaultEffort || '')); } catch (e) { await send(buildCard({ title: '❌ 查询模型失败', template: 'red', markdown: String(e.message || e) })); } },
    mode_temp_full: () => { runner?.releasePersistentSession?.(stateKey); mut((t) => { t.fullRevertMode = t.mode && t.mode !== 'full' ? t.mode : (t.fullRevertMode && t.fullRevertMode !== 'full' ? t.fullRevertMode : 'auto'); t.mode = 'full'; t.fullExpiresAt = Date.now() + 30 * 60_000; t.persistentSession = false; }); return sendPanel(); },
    commands: () => { try { refreshDisabledPluginsInBackground(config); } catch {} return send(buildAgySkillsCard({ pendingCommand: getActivePendingCommand(chatState) })); },
    goal: () => send(buildGoalBoardCard({ chatState, config, isRunning, telemetry: tel() })),
    swarm: () => send(buildSwarmBoardCard({ chatState, config, isRunning, keepAliveActive: Boolean(runner?.hasPersistentSession?.(stateKey)), telemetry: tel() })),
    schedule: () => send(buildScheduleBoardCard({ chatState, config, isRunning, telemetry: tel() })),
    plan: () => send(buildPlanBoardCard({ chatState, config, isRunning, telemetry: tel() })),
    help: () => send(buildCard({ title: '🤖 Antigravity 飞书遥控指令', template: 'blue', markdown: formatHelpMarkdown(), buttonRows: [[{ label: '⚙️ 打开控制面板', type: 'primary', value: { cmd: 'panel' } }, { label: '🧩 命令', value: { cmd: 'skills_menu' } }]] })),
  };
  const aliases = { running: 'ps', quota: 'usage', restart: 'reload', safe_restart: 'reload', perms: 'scopes', back: 'handoff', return: 'handoff', approval: 'guard', todo: 'tasks', feishu_tasks: 'tasks', cd: 'dirs', cancel: 'stop', pc: 'desktop', skills: 'commands', agy: 'commands', slash: 'commands', teamwork: 'swarm', grill_me: 'plan', 'grill-me': 'plan' };
  const fn = handlers[aliases[key] || key];
  if (fn) return fn();
  console.warn(`[feishu-remote] Unrecognized bot menu event_key=${eventKey}, falling back to control panel`);
  return sendPanel();
}
