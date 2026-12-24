import fs from 'node:fs';
import path from 'node:path';
import { isSafeCliConversationId, isValidModelName, listAgyModels, VALID_EFFORTS, VALID_MODES } from './agy-runner.mjs';
import { loadState, resolveOwnerOpenId, resolveRiskyApprovalEnabled, resolveStopNotifyMode, updateConfig, updateState } from './config.mjs';
import {
  buildAgySkillsCard, buildCard, buildControlPanelCard, buildDesktopSessionsCard, buildDirSearchCard, buildDirsCard,
  buildEffortCard, buildGitStatusCard, buildNewSessionCard, buildNotifyCard, buildPluginUpdateCard, buildQueueListCard,
  buildRunningTasksCard, buildScopesCard, buildTasksCard, buildTimeoutCard, buildUsageCard, canonicalizeDirPath, chunkButtons,
  getActivePendingCommand, patchCard, refreshDisabledPluginsInBackground, replyCard as sendReplyCard, searchDirsFuzzy, sendLocalMedia, stampCardThreadRoot,
} from './feishu-api.mjs';
import { defaultUsageTracker, formatCompactUsageInline } from './agy-usage.mjs';
import { listDesktopSessions } from './desktop-sessions.mjs';
import { buildHandoffCard, copyToSystemClipboardAsync, readMobileSession, writeHandoffSnapshot } from './mobile-handoff.mjs';
import { queryAppScopes, readFeishuDoc, writeFeishuDoc } from './feishu-docs.mjs';
import { buildOAuthAuthorizeUrl, createFeishuTask, getUserAuthStatus, listFeishuTasks, setFeishuTaskCompleted } from './feishu-tasks.mjs';
import { createBackupSnapshot, findRollbackTarget, runPreflightCheckAsync, scheduleDaemonSelfRestart, writePendingRestartNotice } from './self-ops.mjs';
import { checkPluginUpdateAsync } from './plugin-update.mjs';
import {
  buildCurrentOpsCard, buildModelsCard, buildSessionsCard, collectFeishuSessions, collectGitInfoAsync,
  enforceTempFullExpiry, expandHomePath, formatHelpMarkdown, formatTimeoutLabel, formatUptime, getOrCreateChatState,
  normalizeTempMinutes, parseTimeoutArg, replySimpleCard, resetChatToNewSession, resolveDefaultTopicChatId,
  resolveEffectiveTimeoutSeconds, togglePinFavoriteDir,
} from './bridge-helpers.mjs';
import { buildGoalBoardCard, buildPlanBoardCard, buildScheduleBoardCard, buildSwarmBoardCard, collectRunningTasksSnapshot, formatCompactDuration, inspectCommandBoardTelemetry } from './command-boards.mjs';

const PANEL_BTN = [{ label: '⚙️ 控制面板', value: { cmd: 'panel' } }];

export async function handleSlashCommand(ctx, { text, chatId, openId = '', messageId, sessionKey = '', threadRootId = '', replyInThread = false, config }) {
  const { client, startedAt, bootCodeHash, activeRuns, runner, stopWsForRestart, recordCardThread = () => {} } = ctx;
  const trimmed = String(text || '').trim(), wsIdx = trimmed.search(/\s/), cmd = (wsIdx === -1 ? trimmed : trimmed.slice(0, wsIdx)).toLowerCase(), arg = wsIdx === -1 ? '' : trimmed.slice(wsIdx + 1).trim();
  const runKey = sessionKey || chatId || openId;
  let state = loadState(), chatState = getOrCreateChatState(state, runKey, config);
  if (chatState.mode === 'full' && Number(chatState.fullExpiresAt || 0) > 0 && Date.now() >= Number(chatState.fullExpiresAt)) {
    let expired = false;
    state = updateState((l) => { const t = getOrCreateChatState(l, runKey, config); expired = enforceTempFullExpiry(l, t).expired; if (expired) t.persistentSession = false; chatState = t; });
    if (expired) runner?.releasePersistentSession?.(runKey);
  }
  const mutateChat = (fn) => { state = updateState((l) => { const t = getOrCreateChatState(l, runKey, config); fn(t, l); chatState = t; }); };
  const isRunning = Boolean(runKey && activeRuns.has(runKey)), queueLength = runner.getQueueForChat(runKey).length, anyBusy = () => activeRuns.size > 0 || runner.totalQueuedCount() > 0;
  const replyTargetId = replyInThread ? (threadRootId || messageId) : messageId;
  const track = (id) => { if (threadRootId && id) recordCardThread(id, { sessionKey: runKey, threadRootId, chatId }); return id; };
  const replyCard = async (card) => track(await sendReplyCard(client, { messageId: replyTargetId, card, replyInThread }));
  const replySimple = async (opts) => track(await replySimpleCard(client, replyTargetId, { ...opts, replyInThread }));
  const say = (template, title, markdown, buttonRows = [], footer = '') => replySimple({ title, template, markdown, buttonRows, footer });
  const boardReply = (buildFn, extra = {}) => replyCard(buildFn({ chatState, config, isRunning, telemetry: inspectCommandBoardTelemetry(chatState.conversationId), ...extra }));
  const showSkills = () => { try { refreshDisabledPluginsInBackground(config); } catch {} return replyCard(buildAgySkillsCard({ pendingCommand: getActivePendingCommand(chatState) })); };
  const replyRestartBusy = () => say('orange', '⏳ 当前有任务运行或排队中', '请等待当前任务及队列执行完成，或先中止/清空后再安全重启。', [[{ label: '🛑 立即中止', type: 'danger', value: { cmd: 'stop' } }, { label: '📋 查看队列', value: { cmd: 'queue_list' } }, { label: '🛡️ 运维与回滚', value: { cmd: 'ops' } }]]);

  const handlers = {
    '/': showSkills, '/skills': showSkills, '/commands': showSkills,
    '/goal': () => (!arg ? boardReply(buildGoalBoardCard) : false),
    '/swarm': () => (!arg ? boardReply(buildSwarmBoardCard, { threadRootId, keepAliveActive: Boolean(runner?.hasPersistentSession?.(runKey)) }) : false),
    '/teamwork': () => handlers['/swarm'](), '/schedule': () => (!arg ? boardReply(buildScheduleBoardCard) : false),
    '/plan': () => (!arg ? boardReply(buildPlanBoardCard) : false), '/grill-me': () => handlers['/plan'](),
    '/agy': () => (!arg ? showSkills() : runner.enqueueOrExecutePrompt({ text: arg, displayPreview: `[agy] ${arg.slice(0, 40)}`, chatId, openId, messageId, sessionKey: runKey, threadRootId, replyInThread, config })),
    '/panel': () => replyCard(buildControlPanelCard({ chatState, config, isRunning, uptimeText: formatUptime(Date.now() - startedAt), queueLength, threadRootId, activeParallelCount: activeRuns.size, parkedSessionCount: runner?.listPersistentSessions?.().length || 0, maxConcurrentRuns: config.agy.maxConcurrentRuns || 4, panelActionUsage: state.panelActionUsage, quotaWarning: ctx.usageTracker?.getLowQuotaFooterWarning?.({ model: chatState.model || config?.agy?.defaultModel || '' }) || '' })),
    '/ops': () => replyCard(buildCurrentOpsCard({ bootCodeHash, isRunning: anyBusy() })),
    '/update': async () => { try { const fn = typeof ctx?.checkPluginUpdate === 'function' ? ctx.checkPluginUpdate : checkPluginUpdateAsync; await replyCard(buildPluginUpdateCard({ updateInfo: await fn({ config }), isRunning: anyBusy() })); } catch (err) { await replyCard(buildPluginUpdateCard({ updateInfo: null, isRunning: anyBusy(), error: err?.message || String(err) })); } },
    '/check': async () => { const check = await runPreflightCheckAsync(); if (cmd === '/snapshot' && check.ok) createBackupSnapshot({ reason: 'manual', force: true }); await replyCard(buildCurrentOpsCard({ bootCodeHash, checkResult: check, isRunning })); },
    '/reload': async () => {
      if (anyBusy()) return replyRestartBusy();
      const check = await runPreflightCheckAsync();
      if (!check.ok) return replyCard(buildCurrentOpsCard({ bootCodeHash, checkResult: check, isRunning: false }));
      if (anyBusy()) return replyRestartBusy();
      writePendingRestartNotice({ chatId, openId, sessionKey: runKey, threadRootId: replyInThread ? (threadRootId || messageId) : '', replyInThread: Boolean(replyInThread), action: 'restart', snapshotId: '', previousHash: bootCodeHash, requestedAt: Date.now() });
      await say('wathet', '♻️ 预检通过，正在安全重启...', `- **预检结果**：✅ 通过（检查 ${check.checkedFiles.length} 个脚本，耗时 ${check.durationMs}ms）\n- **目标代码版本**：\`${check.hash.slice(0, 8)}\`\n\n预计 1~3 秒后自动上线，上线后会推送确认卡片。`, [], '如长时间未收到上线通知，请在本机终端查看 cli.mjs logs');
      scheduleDaemonSelfRestart({ delayMs: 700, onBeforeExit: stopWsForRestart });
    },
    '/rollback': () => { const t = findRollbackTarget(arg); return t ? replyCard(buildCurrentOpsCard({ bootCodeHash, isRunning: anyBusy(), confirmSnapshot: t })) : say('grey', 'ℹ️ 暂无更早的可用快照可回滚', '未找到与当前代码不同的历史快照（或指定的快照 ID 不存在）。', [[{ label: '🛡️ 运维与回滚', value: { cmd: 'ops' } }]]); },
    '/dirs': () => { const sub = arg.trim().toLowerCase(); if (['-a', 'all', 'hidden', 'show', 'on'].includes(sub)) mutateChat((c) => { c.showHiddenDirs = true; }); else if (['hide', 'off', 'nohidden', 'normal'].includes(sub)) mutateChat((c) => { c.showHiddenDirs = false; }); return replyCard(buildDirsCard({ chatState, config })); },
    '/help': () => say('blue', '🤖 Antigravity 飞书遥控指令', formatHelpMarkdown(), [[{ label: '⚙️ 打开控制面板', type: 'primary', value: { cmd: 'panel' } }, { label: '🧩 命令', value: { cmd: 'skills_menu' } }]]),
    '/status': () => {
      const running = activeRuns.get(runKey), isTemp = chatState.mode === 'full' && Number(chatState.fullExpiresAt || 0) > Date.now();
      const modeText = isTemp ? `\`full\`（临时授权，约 ${Math.max(1, Math.ceil((chatState.fullExpiresAt - Date.now()) / 60000))}m 后切回 \`${chatState.fullRevertMode || 'auto'}\`）` : `\`${chatState.mode}\``;
      const nMode = resolveStopNotifyMode(config), awayMin = Math.max(1, Math.round(Number(config?.notifications?.awayIdleSeconds || 120) / 60)), notifyText = nMode === 'on' ? '🔔 始终提醒' : nMode === 'away' ? `🧠 仅离开电脑时（空闲 ≥ ${awayMin}m）` : '🔕 已关闭';
      const ap = getActivePendingCommand(chatState), cu = formatCompactUsageInline(ctx.usageTracker?.getCached?.()?.snapshot || null, { model: chatState.model || config?.agy?.defaultModel || '' });
      const parked = runner?.listPersistentSessions?.().length || 0, eng = String(config?.agy?.engine || 'acp').trim().toLowerCase() === 'stream-json' ? 'stream-json' : 'acp', acp = runner?.acpClient?.getStats?.();
      const lines = [
        threadRootId && `- **所属话题**：\`${threadRootId.slice(0, 12)}\`（独立并行会话）`, `- **工作目录**：\`${chatState.cwd}\``,
        chatState.addDirs?.length && `- **附加目录**：\`${chatState.addDirs.length}\` 个（${chatState.addDirs.slice(0, 3).map((d) => `\`${path.basename(d) || d}\``).join('、')}${chatState.addDirs.length > 3 ? '…' : ''}）`,
        `- **执行引擎**：${eng === 'acp' ? (acp?.running ? `⚡ \`ACP\`（在线 · 已加载 ${acp.loadedSessions} 个会话）` : '⚡ `ACP`（待命）') : `🔁 \`stream-json\`（热池 ${parked} 个）`}`,
        `- **执行模式**：${modeText}`, `- **单轮超时**：\`${formatTimeoutLabel(resolveEffectiveTimeoutSeconds(chatState, config))}\``, `- **当前模型**：\`${chatState.model || 'default (随 CLI 配置)'}\``,
        cu && `- **账户额度**：${cu}`, `- **推理强度**：\`${chatState.effort || config.agy.defaultEffort || 'default (随 CLI 配置)'}\``,
        `- **高危命令审批**：${resolveRiskyApprovalEnabled(config) ? '🛡️ 已开启' : '⚪ 已关闭'}`, `- **电脑端提醒**：${notifyText}`,
        `- **当前会话**：\`${chatState.conversationId || '(未开始，下条消息新建)'}\``,
        chatState.originDesktopSession?.id && `- **关联桌面会话**：${chatState.originDesktopSession.title || '(无标题)'}（\`${chatState.originDesktopSession.id.slice(0, 8)}\`）`,
        chatState.pendingHandoff && `- **待注入电脑端上下文**：\`${chatState.pendingHandoff.id?.slice(0, 8) || '-'}\` · ${chatState.pendingHandoff.title || '(无标题)'}`,
        ap && `- **已预选命令**：\`${ap.prefix}\`（下条消息自动拼接，发 \`/cancel\` 可取消）`,
        `- **运行中任务**：${running ? `是（已运行 ${formatCompactDuration(Math.round((Date.now() - running.startedAt) / 1000))}）` : '空闲'}`,
        activeRuns.size > 0 && `- **全局并行运行**：\`${activeRuns.size}/${config.agy.maxConcurrentRuns || 4}\``, parked > 0 && `- **后台保活会话**：\`${parked}\` 个（发 \`/ps\` 查看活性与进度）`,
        `- **排队中任务**：\`${queueLength}\` 条`, `- **守护进程在线**：\`${formatUptime(Date.now() - startedAt)}\``,
      ].filter(Boolean);
      return say('blue', '📊 当前状态', lines.join('\n'), chunkButtons([{ label: '⚙️ 打开控制面板', type: 'primary', value: { cmd: 'panel' } }, { label: '📡 运行任务', value: { cmd: 'running_list', inplace: true } }, { label: '📊 查看额度', value: { cmd: 'usage', inplace: true } }, { label: '🧩 命令', value: { cmd: 'skills_menu' } }, { label: '📋 查看队列', value: { cmd: 'queue_list' } }], 3));
    },
    '/ps': () => replyCard(buildRunningTasksCard({ items: collectRunningTasksSnapshot({ activeRuns, sessionPool: runner?.sessionPool, state }), currentRunKey: runKey, maxConcurrent: config?.agy?.maxConcurrentRuns || 4, totalQueued: runner.totalQueuedCount() })),
    '/usage': async () => {
      const force = /^(refresh|reload|now|force|-f|刷新)$/i.test(arg), tracker = ctx.usageTracker || defaultUsageTracker, cm = chatState.model || config?.agy?.defaultModel || '';
      if (!force && tracker.hasFreshCache()) return replyCard(buildUsageCard({ snapshot: tracker.getCached().snapshot, currentModel: cm, fromCache: true }));
      let pid = ''; try { pid = await replyCard(buildCard({ title: '⏳ 正在查询账户额度...', template: 'wathet', markdown: '正在查询 Antigravity 5 小时与每周剩余额度（通常需 5~15 秒）...' })); } catch {}
      const r = await tracker.getUsage(config, { forceRefresh: force }), card = buildUsageCard({ snapshot: r.snapshot, currentModel: cm, fromCache: r.fromCache, stale: r.stale, error: r.error });
      if (pid) { try { await patchCard(client, { messageId: pid, card: replyInThread && threadRootId ? stampCardThreadRoot(card, threadRootId) : card }); return; } catch {} }
      await replyCard(card);
    },
    '/new': () => { runner?.releasePersistentSession?.(runKey); mutateChat(resetChatToNewSession); return replyCard(buildNewSessionCard({ chatState, config, threadRootId })); },
    '/unlink': () => { mutateChat((c) => { c.topicClosed = true; c.originDesktopSession = null; c.pendingHandoff = null; }); return say('grey', '🔓 已结束当前对话的电脑端自动回流追踪', '后续电脑端若再运行原对话，完成通知将回到私聊总收件箱，不再推送到此话题楼。', [PANEL_BTN]); },
    '/topic': () => {
      const sub = arg.trim().toLowerCase();
      if (sub === 'set') {
        if (!replyInThread || !chatId) return say('orange', '⚠️ 请在话题群内使用 `/topic set`', '请在飞书「话题群」的任意消息或话题楼里发送 `/topic set`，即可将该群设为「🧵 新开话题接管」的默认目标群。');
        updateConfig((c) => { c.notifications.defaultTopicChatId = chatId; }); config.notifications.defaultTopicChatId = chatId; state = updateState((s) => { s.lastTopicChatId = chatId; });
        return say('green', '🧵 已绑定默认接管话题群', `已将当前话题群（\`${chatId}\`）设为默认接管群。以后在私聊点「🧵 新开话题接管」时，会自动在此群创建独立话题楼。`);
      }
      if (sub === 'clear' || sub === 'reset') { updateConfig((c) => { c.notifications.defaultTopicChatId = ''; }); config.notifications.defaultTopicChatId = ''; return say('grey', '🧹 已清除手动指定的默认话题群', '后续将恢复自动识别最近活跃的话题群。'); }
      const res = resolveDefaultTopicChatId(state, config, chatId, Boolean(replyInThread)), cfgId = String(config?.notifications?.defaultTopicChatId || '').trim();
      return say(res ? 'blue' : 'grey', '🧵 默认接管话题群', `- **当前生效话题群**：\`${res || '(未绑定，请先在话题群发消息或 /topic set)'}\`\n${cfgId ? '- **来源**：手动指定（`defaultTopicChatId`）' : '- **来源**：自动记忆最近活跃话题群'}\n\n用法：在话题群发送 \`/topic set\` 绑定，\`/topic clear\` 清除手动绑定。`);
    },
    '/handoff': async () => {
      const target = arg.trim().toLowerCase() === 'desktop' ? 'desktop' : 'cli', s = readMobileSession({ conversationId: chatState.conversationId || '', cwd: chatState.cwd, originDesktopId: chatState.originDesktopSession?.id || '' });
      if (!s.found) return say('grey', 'ℹ️ 暂无可交回电脑的手机端会话', s.error || '请先在飞书端发送一条任务消息后再使用 `/handoff`。', [PANEL_BTN]);
      const clip = await copyToSystemClipboardAsync(target === 'desktop' ? s.desktopHandoffPrompt : s.cliResumeCommand), snap = writeHandoffSnapshot(s);
      await replyCard(buildHandoffCard({ session: s, clipboardResult: clip, copiedTarget: target, snapshotPath: snap.latestPath }));
    },
    '/guard': () => {
      const sub = arg.trim().toLowerCase();
      if (['on', 'enable', '开', 'off', 'disable', '关'].includes(sub)) { const nv = ['on', 'enable', '开'].includes(sub) ? 'on' : 'off'; updateConfig((c) => { c.security.riskyCommandApproval = nv; }); config.security.riskyCommandApproval = nv; }
      else if (sub) return say('orange', '⚠️ /guard 用法提示', '用法：`/guard`（查看状态）、`/guard on`（开启高危命令审批）、`/guard off`（关闭）。', [PANEL_BTN]);
      const en = resolveRiskyApprovalEnabled(config), sec = Math.max(15, Math.min(160, Number(config.security?.approvalTimeoutSeconds || 120)));
      return say(en ? 'green' : 'grey', '🛡️ 高危命令飞书审批', `- **当前状态**：${en ? '🛡️ **已开启**' : '⚪ **已关闭**'}\n- **审批超时**：\`${sec}s\`（超时默认拒绝 Fail-Closed）\n- **拦截范围**：\`rm -rf\`、\`git push --force\`、\`git reset --hard\`、\`sudo\`、\`curl | sh\`、系统目录覆写等高危命令`, [[{ label: en ? '⚪ 关闭高危审批' : '🛡️ 开启高危审批', type: en ? 'default' : 'primary', value: { cmd: 'guard_toggle', arg: en ? 'off' : 'on', inplace: true } }, ...PANEL_BTN]]);
    },
    '/sessions': () => { const scope = ['current', 'here', 'local', 'topic', 'this', '本话题', '本窗口', '当前'].includes(arg.trim().toLowerCase()) ? 'current' : 'all'; mutateChat((c) => { c.lastSessionsScope = scope; }); return replyCard(buildSessionsCard(chatState, { state, sessionKey: runKey, scope })); },
    '/desktop': () => replyCard(buildDesktopSessionsCard({ items: listDesktopSessions({ query: arg, filter: 'all', limit: 10 }), query: arg, filter: 'all', currentConvId: chatState.conversationId, pendingHandoffId: chatState.pendingHandoff?.id || '' })),
    '/use': () => {
      if (!arg) return say('orange', '⚠️ 用法提示', '请提供序号或会话 ID，例如 `/use 1` 或 `/use a466b643`。', [PANEL_BTN]);
      const scope = chatState.lastSessionsScope === 'current' ? 'current' : 'all';
      let matched = null, targetId = '';
      if (/^\d+$/.test(arg)) { const list = collectFeishuSessions(state, runKey, { scope, limit: 10 }), idx = Number(arg) - 1; if (idx >= 0 && idx < list.length) { matched = list[idx]; targetId = matched.id; } }
      else { matched = collectFeishuSessions(state, runKey, { scope: 'all', limit: 50 }).find((i) => i.id === arg || i.id.startsWith(arg)) || null; targetId = matched ? matched.id : arg; }
      if (!targetId) return say('red', '❌ 未找到对应会话', `未在历史记录中找到 \`${arg}\`，请先发 \`/sessions\` 查看编号。`, [PANEL_BTN]);
      if (!isSafeCliConversationId(targetId)) return say('red', '❌ 无效会话 ID 格式', '会话 ID 仅允许字母、数字、`.`、`_`、`-`。', [PANEL_BTN]);
      runner?.releasePersistentSession?.(runKey);
      let cwdSynced = ''; if (matched && matched.sourceKind !== 'current' && matched.cwd) try { if (fs.statSync(matched.cwd).isDirectory()) cwdSynced = matched.cwd; } catch {}
      mutateChat((c) => { resetChatToNewSession(c); c.conversationId = targetId; if (cwdSynced) c.cwd = cwdSynced; });
      return say('green', '🔁 已切换会话', `当前对话已绑定到 \`${targetId}\`。${cwdSynced ? `\n- **已同步工作目录**：\`${cwdSynced}\`` : ''}`, [PANEL_BTN]);
    },
    '/cd': () => {
      if (!arg) return say('blue', '📂 当前工作目录', `\`${chatState.cwd}\``, [[{ label: '📁 切换目录', value: { cmd: 'dirs' } }, ...PANEL_BTN]]);
      const applyDir = (d) => mutateChat((c, s) => { c.cwd = d; if (threadRootId && chatId) getOrCreateChatState(s, chatId, config).cwd = d; }), target = expandHomePath(arg, chatState.cwd), pinBtns = [[{ label: '📌 收藏当前目录', value: { cmd: 'pin' } }, ...PANEL_BTN]];
      let isDir = false; try { isDir = fs.statSync(target).isDirectory(); } catch {}
      if (isDir) { applyDir(target); return say('green', '📂 已切换工作目录', `当前目录：\`${target}\``, pinBtns); }
      const matches = searchDirsFuzzy(arg, { config, currentCwd: chatState.cwd });
      if (matches.length === 1) { applyDir(matches[0]); return say('green', '📂 已模糊匹配并切换工作目录', `关键词 \`${arg}\` 唯一匹配：\n\`${matches[0]}\``, pinBtns); }
      return matches.length > 1 ? replyCard(buildDirSearchCard({ query: arg, matches, currentCwd: chatState.cwd })) : say('red', '❌ 未找到匹配目录', `路径不存在且未在常用目录中找到匹配 \`${arg}\` 的文件夹。`, [[{ label: '📁 切换目录', value: { cmd: 'dirs' } }, ...PANEL_BTN]]);
    },
    '/send': async () => {
      const forceFile = /(?:^|\s)--file(?:\s|$)/i.test(arg), pathArg = arg.replace(/(?:^|\s)--file(?:\s|$)/gi, ' ').trim();
      if (!pathArg) return say('orange', '⚠️ 发送文件用法', '格式：`/send <本机文件路径>`（支持相对当前工作目录或 `~` 路径）\n- 图片（png/jpg/webp/gif 等）默认以图片消息发送\n- 加 `--file` 可强制按普通文件附件发送，例如：`/send --file ./preview.png`', [PANEL_BTN]);
      const targetFile = expandHomePath(pathArg, chatState.cwd);
      try { const sent = await sendLocalMedia(client, { receiveId: chatId || openId, receiveIdType: chatId ? 'chat_id' : 'open_id', filePath: targetFile, forceFile, replyToMessageId: replyTargetId, replyInThread }); await say('green', sent.kind === 'image' ? '🖼️ 图片已发送' : '📎 文件已发送', `- **文件名**：\`${sent.fileName}\`\n- **路径**：\`${targetFile}\`\n- **大小**：\`${(sent.sizeBytes / 1024).toFixed(1)} KB\``); }
      catch (err) { await say('red', '❌ 发送文件失败', `${err?.message || err}\n\n如提示无权限，请在飞书开放平台开通 \`im:resource\` 权限并发布版本。`); }
    },
    '/pin': () => { const { resolved, removed } = togglePinFavoriteDir(updateConfig, config, chatState.cwd, canonicalizeDirPath); return say('green', '📌 快捷目录已更新', `${removed ? '已从快捷目录取消收藏' : '已收藏到控制面板快捷目录'}：\`${resolved}\``, [[{ label: '⚙️ 打开控制面板', type: 'primary', value: { cmd: 'panel' } }]]); },
    '/add-dir': () => {
      const sub = arg.trim(), cur = Array.isArray(chatState.addDirs) ? [...chatState.addDirs] : [], save = (n) => { mutateChat((t) => { t.addDirs = n; }); runner?.releasePersistentSession?.(runKey); };
      if (!sub || /^list$/i.test(sub)) return say('blue', '📂 会话附加目录 (--add-dir)', `当前主目录：\`${chatState.cwd}\`\n\n${cur.length ? cur.map((d, i) => `${i + 1}. \`${d}\``).join('\n') : '_（当前未附加额外参考目录）_'}\n\n用法：\`/add-dir <路径>\` · \`/add-dir rm <序号|路径>\` · \`/add-dir clear\``);
      if (/^(clear|reset|none)$/i.test(sub)) { save([]); return say('green', '🧹 已清空附加目录', '已清空当前会话的所有 `--add-dir` 附加目录，下轮对话生效。'); }
      const rm = sub.match(/^(?:rm|remove|del)\s+(.+)$/i);
      if (rm) {
        const t = rm[1].trim(); let next;
        if (/^\d+$/.test(t)) { const i = Number(t) - 1; if (i < 0 || i >= cur.length) return say('orange', '⚠️ 序号无效', `未找到序号 \`${t}\`（共 ${cur.length} 个附加目录）。`); next = cur.filter((_, k) => k !== i); }
        else { const cRm = canonicalizeDirPath(expandHomePath(t, chatState.cwd)); next = cur.filter((d) => canonicalizeDirPath(d) !== cRm && d !== t); }
        if (next.length === cur.length) return say('orange', '⚠️ 未找到目录', `当前附加列表中未匹配到 \`${t}\`。`);
        save(next); return say('green', '✅ 已移除附加目录', `剩余附加目录 \`${next.length}\` 个（下轮对话生效）。`);
      }
      const res = expandHomePath(sub, chatState.cwd); try { if (!fs.statSync(res).isDirectory()) throw 0; } catch { return say('red', '❌ 目录不存在', `路径不存在或不是目录：\`${res}\``); }
      if (cur.some((d) => canonicalizeDirPath(d) === canonicalizeDirPath(res))) return say('blue', 'ℹ️ 目录已存在', `该目录已在当前会话附加列表中：\`${res}\``);
      if (cur.length >= 8) return say('orange', '⚠️ 已达上限', '单个会话最多附加 8 个额外目录，请先 `/add-dir rm <序号>` 或 `/add-dir clear`。');
      save([...cur, res]); return say('green', '📂 已附加参考目录', `- 新增目录：\`${res}\`\n- 当前共 \`${cur.length + 1}\` 个（将随 \`--add-dir\` 传入下一轮 \`agy\` 会话）`);
    },
    '/engine': () => {
      const req = arg.trim().toLowerCase(), cur = String(config?.agy?.engine || 'acp').trim().toLowerCase() === 'stream-json' ? 'stream-json' : 'acp', acp = runner?.acpClient?.getStats?.() || null;
      if (!req) return say('blue', '⚡ 执行引擎配置', `- **当前引擎**：\`${cur}\`${cur === 'acp' ? (acp?.running ? `（在线 · PID \`${acp.pid}\` · 已加载 ${acp.loadedSessions} 个会话）` : '（待命）') : ''}\n- **\`acp\`（默认推荐）**：单常驻 \`agy acp --stdio\` 复用，低内存、4ms 热切模式/模型、原生多模态直传、零轮询审批（异步定时/多代理自动路由热池）\n- **\`stream-json\`**：传统多进程热池模式（兼容旧版 \`agy\` 或排障使用）\n\n用法：\`/engine acp\` 或 \`/engine stream-json\``);
      if (req !== 'acp' && req !== 'stream-json') return say('orange', '⚠️ 无效引擎名称', '仅支持 `/engine acp` 或 `/engine stream-json`。');
      updateConfig((c) => { c.agy.engine = req; }); config.agy.engine = req;
      let note = '';
      if (req === 'stream-json') { if ((acp?.activeTurns || 0) > 0) note = `\n\n> ⚠️ 当前仍有 \`${acp.activeTurns}\` 个进行中的 ACP 任务，已保留其运行直至自然完成，新对话将立即改用 \`stream-json\`。`; else runner?.acpClient?.disposeAll?.({ immediate: true }); }
      else runner?.releasePersistentSession?.(runKey);
      return say('green', '✅ 执行引擎已切换', `已切换全局执行引擎为 \`${req}\`（下轮对话即生效）。${note}`);
    },
    '/mode': () => {
      if (!arg) { const isTemp = chatState.mode === 'full' && Number(chatState.fullExpiresAt || 0) > Date.now(); return say('blue', '🛡️ 当前执行模式', `当前模式：${isTemp ? `\`full\`（⏱️ 临时授权，约 ${Math.max(1, Math.ceil((chatState.fullExpiresAt - Date.now()) / 60000))} 分钟后自动切回 \`${chatState.fullRevertMode || 'auto'}\`）` : `\`${chatState.mode}\``}\n\n可选模式：\`${VALID_MODES.join('` · `')}\`\n临时授权用法：\`/mode full 30m\`（执行完整能力并在到期后自动切回安全模式）`, [PANEL_BTN]); }
      const tokens = arg.split(/\s+/).filter(Boolean), first = tokens[0].toLowerCase();
      if ((first === 'temp' || (first === 'full' && tokens[1] && /^\d+(?:m|min)?$/i.test(tokens[1]))) && (!tokens[1] || /^\d+(?:m|min)?$/i.test(tokens[1]))) {
        const mins = normalizeTempMinutes(tokens[1], 30); runner?.releasePersistentSession?.(runKey);
        mutateChat((c) => { c.fullRevertMode = c.mode && c.mode !== 'full' ? c.mode : (c.fullRevertMode && c.fullRevertMode !== 'full' ? c.fullRevertMode : 'auto'); c.mode = 'full'; c.fullExpiresAt = Date.now() + mins * 60_000; c.persistentSession = false; });
        return say('orange', '⚡ 已开启临时全权限', `- **当前模式**：\`full\`（临时 ${mins} 分钟）\n- **到期自动切回**：\`${chatState.fullRevertMode}\``, [PANEL_BTN]);
      }
      if (!VALID_MODES.includes(first)) return say('red', '❌ 无效模式', `不支持的模式 \`${arg}\`。\n可选：\`${VALID_MODES.join('` · `')}\` 或 \`full 30m\``, [PANEL_BTN]);
      runner?.releasePersistentSession?.(runKey); mutateChat((c) => { c.mode = first; c.fullExpiresAt = 0; c.persistentSession = false; });
      return say('green', '🛡️ 已切换执行模式', `当前执行模式已设置为：\`${first}\``, [PANEL_BTN]);
    },
    '/timeout': () => {
      if (!arg) return replyCard(buildTimeoutCard({ chatState, config }));
      const secs = parseTimeoutArg(arg);
      if (secs === null) return say('orange', '⚠️ 超时参数格式无效', `未能解析 \`${arg}\`。\n示例：\`/timeout 60\`、\`/timeout 2h\`、\`/timeout 90s\`、\`/timeout 0\`（不限时）`, [[{ label: '⏱️ 超时设置', value: { cmd: 'timeout_menu' } }, ...PANEL_BTN]]);
      updateConfig((c) => { c.agy.timeoutSeconds = secs; }); config.agy.timeoutSeconds = secs;
      const hadOv = chatState.timeoutSeconds !== undefined && chatState.timeoutSeconds !== null; if (hadOv) mutateChat((c) => { delete c.timeoutSeconds; });
      return say('green', '⏱️ 已更新单轮超时设置', [`- **最新超时**：\`${formatTimeoutLabel(secs)}\``, hadOv && '- **已清除本会话覆盖**：当前会话将立即使用新的全局超时', secs === 0 ? '- **说明**：任务将一直运行到自然结束（可随时点卡片「🛑 立即中止」或发 `/stop`）' : '- **说明**：超过 10 分钟的长任务会自动切为全卡节流刷新，保证持续更新与最终送达'].filter(Boolean).join('\n'), [[{ label: '⏱️ 超时设置', value: { cmd: 'timeout_menu' } }, ...PANEL_BTN]]);
    },
    '/effort': () => {
      if (!arg) return replyCard(buildEffortCard(chatState.effort || config.agy.defaultEffort || ''));
      const norm = arg.trim().toLowerCase(), isDef = ['default', 'auto', 'reset'].includes(norm), eff = norm === 'off' ? 'none' : norm;
      if (!isDef && !VALID_EFFORTS.includes(eff)) return say('red', '❌ 无效推理强度', `不支持的强度 \`${arg}\`。\n可选：\`${VALID_EFFORTS.join('` · `')}\` · \`default\``, [[{ label: '🎛️ 选择推理强度', value: { cmd: 'effort_menu' } }]]);
      runner?.releasePersistentSession?.(runKey); mutateChat((c) => { c.effort = isDef ? '' : eff; });
      return say('green', '🎛️ 已切换推理强度', `当前推理强度已设置为：\`${isDef ? 'default (随 CLI 配置)' : eff}\``, [PANEL_BTN]);
    },
    '/notify': () => {
      const apply = (mode, awaySec) => { updateConfig((c) => { if (awaySec !== undefined) c.notifications.awayIdleSeconds = awaySec; c.notifications.stopNotifyMode = mode; c.notifications.stopHookEnabled = mode !== 'off'; }); if (awaySec !== undefined) config.notifications.awayIdleSeconds = awaySec; config.notifications.stopNotifyMode = mode; config.notifications.stopHookEnabled = mode !== 'off'; return replyCard(buildNotifyCard({ config })); };
      if (cmd === '/mute') return apply('off'); if (cmd === '/unmute') return apply('on'); if (!arg) return replyCard(buildNotifyCard({ config }));
      const [mArg, tArg] = arg.trim().toLowerCase().split(/\s+/);
      if (['on', 'always', '开'].includes(mArg)) return apply('on'); if (['off', 'mute', '关'].includes(mArg)) return apply('off');
      if (['away', 'auto', '离开'].includes(mArg)) {
        let next = config.notifications.awayIdleSeconds;
        if (tArg) { const m = Number(tArg.replace(/m(?:in)?$/i, '')); if (!Number.isFinite(m) || m <= 0 || m > 60) return say('orange', '⚠️ 用法提示', '离开超时分钟数请填 `1~60`，例如 `/notify away 2` 或 `/notify away 5`。'); next = Math.max(30, Math.round(m * 60)); }
        return apply('away', next);
      }
      return say('orange', '⚠️ 无效提醒模式', '支持：`/notify on`（始终）、`/notify away [分钟]`（离开电脑时）、`/notify off`（关闭）。', [[{ label: '🔔 打开提醒设置', value: { cmd: 'notify_menu' } }]]);
    },
    '/git': async () => replyCard(buildGitStatusCard({ cwd: chatState.cwd, gitInfo: await collectGitInfoAsync(chatState.cwd) })),
    '/scopes': async () => { try { await replyCard(buildScopesCard(await queryAppScopes(client))); } catch (e) { await say('red', '❌ 查询飞书权限失败', String(e?.message || e)); } },
    '/queue': () => replyCard(buildQueueListCard({ running: activeRuns.get(runKey) || null, queue: runner.getQueueForChat(runKey) })),
    '/doc': async () => {
      if (!arg) return say('blue', '📄 飞书云文档用法', '- **直接读取**：消息中贴飞书文档/知识库链接会自动读取，也可发 `/doc <文档链接或ID>`\n- **新建文档**：`/doc create 文档标题 | Markdown 内容`\n- **追加写入**：`/doc write <文档链接或ID> | Markdown 内容`', [PANEL_BTN]);
      const isCreate = /^create\s+/i.test(arg), isWrite = /^write\s+/i.test(arg);
      if (isCreate || isWrite) {
        const body = arg.replace(/^(?:create|write)\s+/i, ''), sep = body.search(/[|｜]/), left = sep !== -1 ? body.slice(0, sep).trim() : '', right = sep !== -1 ? body.slice(sep + 1).trim() : '';
        if (!left || !right) return say('orange', '⚠️ 参数格式提示', isCreate ? '格式：`/doc create 文档标题 | Markdown 内容`' : '格式：`/doc write <文档链接或ID> | Markdown 内容`');
        try { const r = await writeFeishuDoc(client, { title: isCreate ? left : '', documentId: isWrite ? left : '', markdown: right, grantOpenId: resolveOwnerOpenId(config, openId), domain: config.feishu.domain }); await say('green', r.created ? '📄 已创建飞书云文档' : '📝 已追加写入飞书云文档', `- **文档标题**：${r.title}\n- **文档链接**：${r.url}\n- **写入块数**：\`${r.blocksInserted}\`${r.permissionWarning ? `\n\n⚠️ ${r.permissionWarning}` : ''}`); }
        catch (e) { await say('red', '❌ 写入飞书云文档失败', String(e?.message || e)); }
        return;
      }
      try { const d = await readFeishuDoc(client, arg, { maxChars: 6000, domain: config.feishu.domain }); await say('blue', `📄 ${d.title}`, `链接：${d.url}（共 ${d.totalChars} 字）\n\n${d.content || '_（文档内容为空）_'}`); }
      catch (e) { await say('red', '❌ 读取飞书云文档失败', String(e?.message || e)); }
    },
    '/tasks': async () => {
      const authUrl = config?.feishu?.appId ? buildOAuthAuthorizeUrl({ appId: config.feishu.appId, domain: config.feishu.domain }) : '';
      const errC = (e, filter = 'open') => replyCard(buildTasksCard({ items: [], filter, authStatus: getUserAuthStatus(), error: e?.message || String(e), authUrl }));
      if (/^auth$/i.test(arg)) return replyCard(buildTasksCard({ items: [], filter: 'open', authStatus: getUserAuthStatus(), authUrl }));
      if (/^add\s+/i.test(arg)) {
        const body = arg.replace(/^add\s+/i, ''), sep = body.search(/[|｜]/), summary = (sep !== -1 ? body.slice(0, sep) : body).trim(), description = sep !== -1 ? body.slice(sep + 1).trim() : '';
        if (!summary) return say('orange', '⚠️ 新建待办用法', '格式：`/tasks add 任务标题 | 可选描述`', [[{ label: '✅ 查看飞书待办', value: { cmd: 'tasks', filter: 'open' } }]]);
        try { const c = await createFeishuTask(config, { summary, description, assigneeOpenId: openId || config.security.allowedOpenIds?.[0] || '' }); await say('green', '✅ 已创建飞书任务', [`- **任务标题**：${c.summary}`, c.description && `- **任务说明**：${c.description}`, c.guid && `- **GUID**：\`${c.guid}\``].filter(Boolean).join('\n'), [[{ label: '✅ 查看飞书待办', type: 'primary', value: { cmd: 'tasks', filter: 'open' } }, ...PANEL_BTN]]); } catch (e) { await errC(e); }
        return;
      }
      const tgl = arg.match(/^(complete|done|reopen|undo)\s+(\S+)$/i);
      if (tgl) { const done = ['complete', 'done'].includes(tgl[1].toLowerCase()); try { const u = await setFeishuTaskCompleted(config, tgl[2].trim(), done); await say(done ? 'green' : 'blue', done ? '✅ 任务已标记完成' : '↩️ 任务已重新打开', `- **任务**：${u.summary}\n- **GUID**：\`${u.guid}\``, [[{ label: '✅ 查看飞书待办', type: 'primary', value: { cmd: 'tasks', filter: 'open' } }]]); } catch (e) { await errC(e); } return; }
      const fa = arg.trim().toLowerCase(), filter = ['done', 'completed'].includes(fa) ? 'done' : ['all', '-a'].includes(fa) ? 'all' : 'open';
      try { const r = await listFeishuTasks(config, { filter, pageSize: 20 }); await replyCard(buildTasksCard({ items: r.items, filter: r.filter, authStatus: getUserAuthStatus(), authUrl })); } catch (e) { await errC(e, filter); }
    },
    '/model': () => {
      if (!arg) return say('blue', '🧠 当前模型', `当前模型：\`${chatState.model || 'default'}\`\n\n发送 \`/models\` 查看可用列表，发送 \`/model <模型名>\` 切换。`, [PANEL_BTN]);
      if (arg !== 'default' && !isValidModelName(arg)) return say('red', '❌ 无效模型名称', '模型名称仅允许字母、数字及 `. _ : / @ + -` 字符。', [PANEL_BTN]);
      mutateChat((c) => { c.model = arg === 'default' ? '' : arg; }); return say('green', '🧠 已更新模型设置', `当前模型已设置为：\`${chatState.model || 'default'}\``, [PANEL_BTN]);
    },
    '/models': async () => { try { await replyCard(buildModelsCard(await listAgyModels(config), chatState.model, chatState.effort || config.agy.defaultEffort || '')); } catch (e) { await say('red', '❌ 查询模型失败', String(e.message || e)); } },
    '/stop': () => {
      const running = activeRuns.get(runKey);
      if (!running) { const p = getActivePendingCommand(chatState); if (p) { mutateChat((c) => { c.pendingCommand = null; }); return say('green', '✅ 已取消预选命令', `已取消待拼接的命令前缀 \`${p.prefix}\`，下条消息将按普通对话发送。`, [[{ label: '🧩 重新选择命令', value: { cmd: 'skills_menu' } }, ...PANEL_BTN]]); } return say('grey', 'ℹ️ 当前无运行中任务', '这个对话目前是空闲状态。', [PANEL_BTN]); }
      running.controller.abort();
      return say('orange', '🛑 正在中止任务', `已发送终止信号给正在运行的 \`agy\` 进程。${queueLength > 0 ? `\n\n队列中仍有 ${queueLength} 条排队任务，将在中止完成后自动接续。` : ''}`, [[...PANEL_BTN, ...(queueLength > 0 ? [{ label: `📋 管理队列(${queueLength})`, value: { cmd: 'queue_list' } }] : [])]]);
    },
    '/bind': () => say('green', '✅ 当前账号已授权', '你的飞书账号已在白名单中，可以直接发送任务指令。'),
  };
  const aliases = { '/menu': '/panel', '/backups': '/ops', '/snapshot': '/check', '/restart': '/reload', '/running': '/ps', '/quota': '/usage', '/close': '/unlink', '/back': '/handoff', '/return': '/handoff', '/approval': '/guard', '/pc': '/desktop', '/cwd': '/cd', '/sendfile': '/send', '/adddir': '/add-dir', '/mute': '/notify', '/unmute': '/notify', '/perms': '/scopes', '/todo': '/tasks', '/cancel': '/stop' };
  const fn = handlers[aliases[cmd] || cmd];
  return fn ? (await fn()) !== false : false;
}
