import os from 'node:os';
import { execAgyCommand } from '../agy-runner.mjs';
import { updateConfig, updateState, VALID_NOTIFY_MODES } from '../config.mjs';
import { buildCard, buildGitStatusCard, buildNotifyCard, buildPluginUpdateCard, buildScopesCard, buildSystemSettingsCard, buildTimeoutCard, buildUsageCard, sanitizeForFeishuMarkdown } from '../feishu-api.mjs';
import { defaultUsageTracker } from '../agy-usage.mjs';
import { applyPendingAppScopes, queryAppScopes } from '../feishu-docs.mjs';
import { checkPluginUpdateAsync, getLocalPluginVersionLabel, performSafePluginUpdateAsync } from '../plugin-update.mjs';
import { createBackupSnapshot, findRollbackTarget, restoreBackupSnapshotAsync, runPreflightCheckAsync, scheduleDaemonSelfRestart, writePendingRestartNotice } from '../self-ops.mjs';
import { buildCurrentOpsCard, collectGitInfoAsync, formatTimeoutLabel, formatUptime, getOrCreateChatState, parseTimeoutArg, respondCardOrSend, toastCardResponse, withOpsMutex } from '../bridge-helpers.mjs';

const MAINT_SPECS = {
  compact: { args: (e) => ['conversations', 'compact', e ? '--yes' : '--dry-run'], timeout: (e) => (e ? 60_000 : 25_000), matchRe: /Matched\s+\d+\s+conversation|Compacted\s+\d+|No idle conversations/i, zeroRe: /\bMatched\s+0\b|\bNo\s+(?:idle\s+)?conversations/i, busyMsg: '当前有任务运行或排队中，请等待空闲后再执行磁盘压缩', pending: (e) => (e ? '🧹 正在压缩闲置历史会话（保留备份）...' : '🧹 正在扫描可压缩的闲置历史会话...'), errToast: '❌ 会话磁盘瘦身检查失败', errTitle: (e) => (e ? '❌ 会话磁盘压缩失败' : '❌ 扫描可压缩会话失败'), okToast: (e, m) => (e ? '✅ 历史会话压缩完成' : (m || '已扫描可压缩会话')), okTitle: (e) => (e ? '✅ 历史会话磁盘压缩完成' : '🧹 历史会话磁盘瘦身预览'), emptyMd: '_（暂无匹配的闲置可压缩会话）_', execNote: '\n原始会话已安全保留为备份，确认无误后可在终端通过 `agy conversations compact --delete-backups` 进一步释放空间。', execBtn: { label: '✅ 执行磁盘压缩', type: 'primary', value: { cmd: 'conversations_compact_exec', inplace: true } }, previewCmd: 'conversations_compact_preview', previewTpl: () => 'blue', footer: '调用 agy conversations compact，不会修改当前运行中会话', failLabel: '会话磁盘瘦身失败' },
  clean: { args: (e) => ['conversations', 'clean', '--older-than', '30d', '--keep-recent', '20', e ? '--yes' : '--dry-run'], timeout: (e) => (e ? 45_000 : 20_000), matchRe: /Matched\s+\d+\s+conversation|Deleted\s+\d+|No conversations/i, zeroRe: /\bMatched\s+0\b|\bNo\s+(?:matching\s+)?conversations/i, busyMsg: '当前有任务运行或排队中，请等待空闲后再清理旧会话', pending: (e) => (e ? '🗑️ 正在清理超过 30 天的历史旧会话...' : '🗑️ 正在扫描超过 30 天的历史旧会话...'), errToast: '❌ 清理旧会话检查失败', errTitle: (e) => (e ? '❌ 清理旧会话失败' : '❌ 扫描旧会话失败'), okToast: (e, m) => (e ? '✅ 旧会话已清理' : (m || '已扫描超过 30 天的旧会话')), okTitle: (e) => (e ? '✅ 历史旧会话清理完成' : '🗑️ 清理旧会话预览（>30天 · 保留最近20个）'), emptyMd: '_（暂无超过 30 天的可清理旧会话）_', execNote: '', execBtn: { label: '🗑️ 确认删除旧会话', type: 'danger', value: { cmd: 'conversations_clean_exec', inplace: true } }, previewCmd: 'conversations_clean_preview', previewTpl: (z) => (z ? 'blue' : 'orange'), footer: '调用官方 agy conversations clean --older-than 30d --keep-recent 20', failLabel: '清理旧会话失败' },
};

export async function handleOpsAction(actionCtx) {
  const { client, startedAt, bootCodeHash, stopWsForRestart, config, chatState, openId, targetChatId, threadRootId, runKey, value, cmd, arg, inplace, anyBusy, sendToTarget } = actionCtx;
  const wrapSlow = (toast, fn, ms) => (typeof actionCtx.runWithinBudget === 'function' ? actionCtx.runWithinBudget(toast, fn, ms) : fn());
  const mut = (fn) => updateState((l) => { const t = getOrCreateChatState(l, runKey, config); const r = fn(t); Object.assign(chatState, t); return r; });

  if (cmd === 'system_menu') return respondCardOrSend({ inplace, sendToTarget, inplaceToast: '设置', sendToast: '已打开设置', errLabel: 'send system settings card', card: buildSystemSettingsCard({ config, chatState, isRunning: anyBusy(), uptimeText: formatUptime(Date.now() - (startedAt || Date.now())), pluginVersion: getLocalPluginVersionLabel() }) });
  if (cmd === 'usage' || cmd === 'quota') {
    const force = /^(refresh|reload|now|force|-f|刷新)$/i.test(arg), tr = actionCtx.ctx?.usageTracker || defaultUsageTracker, model = chatState.model || config?.agy?.defaultModel || '';
    return wrapSlow('📊 正在查询账户额度（约 5~15 秒）...', async () => {
      const r = await tr.getUsage(config, { forceRefresh: force });
      const [tType, tMsg] = !r.snapshot && r.error ? ['error', `查询额度失败：${r.error}`] : r.stale ? ['warning', '刷新失败，已显示缓存额度'] : r.fromCache ? ['info', '📊 账户额度（缓存）'] : ['success', '✅ 账户额度已刷新'];
      return respondCardOrSend({ inplace, sendToTarget, toastType: tType, inplaceToast: tMsg, errLabel: 'send usage card', card: buildUsageCard({ snapshot: r.snapshot, currentModel: model, fromCache: r.fromCache, stale: r.stale, error: r.error }) });
    }, tr.hasFreshCache() && !force ? 1200 : 250);
  }
  if (cmd === 'update_check') {
    return wrapSlow('🔍 正在检查插件更新...', async () => {
      try { const info = await (actionCtx.checkPluginUpdate || actionCtx.ctx?.checkPluginUpdate || checkPluginUpdateAsync)({ config }); return respondCardOrSend({ inplace, sendToTarget, errLabel: 'send plugin update card', toastType: inplace ? (info?.hasUpdate ? 'info' : 'success') : 'info', inplaceToast: info?.hasUpdate ? '⬆️ 发现可用更新' : '✅ 已检查更新', card: buildPluginUpdateCard({ updateInfo: info, isRunning: anyBusy() }) }); }
      catch (e) { const msg = e?.message || String(e); return toastCardResponse('error', `检查更新失败：${msg}`, inplace ? buildPluginUpdateCard({ updateInfo: null, isRunning: anyBusy(), error: msg }) : null); }
    }, 250);
  }
  if (cmd === 'update_exec') {
    if (anyBusy()) return toastCardResponse('warning', '当前有任务运行或排队中，请先等待完成或中止后再升级');
    return wrapSlow('🚀 正在备份快照并安全拉取更新...', () => withOpsMutex(async () => {
      if (anyBusy()) return toastCardResponse('warning', '当前有任务运行或排队中，请先等待完成或中止后再升级');
      try {
        const res = await (actionCtx.performPluginUpdate || actionCtx.ctx?.performPluginUpdate || performSafePluginUpdateAsync)({ config });
        if (!res?.ok) return toastCardResponse('error', res?.error || '❌ 升级失败', inplace ? buildPluginUpdateCard({ updateInfo: res?.check || null, isRunning: anyBusy(), updateResult: res, error: res?.error || '升级未完成' }) : null);
        if (res.alreadyUpToDate || !res.updated) return toastCardResponse('success', '✅ 当前已是最新版本', inplace ? buildPluginUpdateCard({ updateInfo: res.check || null, isRunning: anyBusy() }) : null);
        if (anyBusy()) return toastCardResponse('warning', '升级已完成，但当前有任务运行或排队中，请稍后手动重启');
        writePendingRestartNotice({ chatId: targetChatId, openId, sessionKey: runKey, threadRootId, replyInThread: Boolean(threadRootId), action: 'update', snapshotId: res.snapshot?.id || '', previousHash: bootCodeHash, previousVersion: res.previousVersion, previousCommit: res.previousCommit, newVersion: res.newVersion, newCommit: res.newCommit, requestedAt: Date.now() });
        (actionCtx.scheduleSelfRestart || actionCtx.ctx?.scheduleSelfRestart || scheduleDaemonSelfRestart)({ delayMs: 700, onBeforeExit: stopWsForRestart });
        const vDesc = res.newVersion ? `\`v${res.previousVersion || '?'} (${res.previousCommit || '-'})\` → \`v${res.newVersion} (${res.newCommit || '-'})\`` : `\`${res.previousCommit || '-'}\` → \`${res.newCommit || '-'}\``;
        return toastCardResponse('success', '✅ 更新完成，正在安全重启...', buildCard({ title: '⬆️ 插件已更新，正在重启...', template: 'wathet', markdown: [`- 版本变更：${vDesc}`, res.snapshot?.id && `- 升级前快照：\`${res.snapshot.id}\``, res.depsInstalled && '- 依赖更新：✅ 已同步 `npm install --omit=dev`', `- 预检结果：✅ 通过（${res.preflight?.checkedFiles?.length || 0} 个脚本）`, '', '预计 1~3 秒后自动上线，上线后会推送确认卡片。'].filter((x) => x !== false && x !== '').join('\n'), footer: '如遇问题可使用升级前快照一键回滚' }));
      } catch (e) { return toastCardResponse('error', `升级失败：${e?.message || String(e)}`); }
    }), 250);
  }

  const maint = cmd.match(/^conversations_(compact|clean)_(preview|exec)$/);
  if (maint) {
    const [, kind, phase] = maint, spec = MAINT_SPECS[kind], isExec = phase === 'exec';
    if (isExec && anyBusy()) return toastCardResponse('warning', spec.busyMsg);
    const runExec = actionCtx.execAgyCommand || actionCtx.ctx?.execAgyCommand || execAgyCommand;
    const runInner = async () => {
      try {
        const cliArgs = spec.args(isExec), res = await runExec(config, cliArgs, { timeoutMs: spec.timeout(isExec), label: `agy ${cliArgs.join(' ')}` }), home = os.homedir();
        const rawOut = (home ? `${res?.stdout || ''}\n${res?.stderr || ''}`.split(home).join('~') : `${res?.stdout || ''}\n${res?.stderr || ''}`).trim();
        const lines = rawOut.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean), matchLine = lines.find((l) => spec.matchRe.test(l)) || '', matchedZero = spec.zeroRe.test(rawOut);
        if (res?.code !== 0) return toastCardResponse('error', spec.errToast, buildCard({ title: spec.errTitle(isExec), template: 'red', markdown: `错误信息：\n\`\`\`\n${sanitizeForFeishuMarkdown(rawOut.slice(0, 1200) || `exit ${res?.code ?? -1}`)}\n\`\`\``, buttonRows: [[{ label: '⬅️ 返回运维', value: { cmd: 'ops', inplace: true } }]] }));
        if (isExec && kind === 'clean' && !actionCtx.runner?.acpClient?.getStats?.()?.activeTurns) actionCtx.runner?.acpClient?.disposeAll?.({ immediate: true });
        const block = lines.slice(0, 14).join('\n'), buttons = isExec ? [[{ label: '⬅️ 返回运维', value: { cmd: 'ops', inplace: true } }, { label: '⚙️ 返回面板', value: { cmd: 'panel', inplace: true } }]] : [[...(!matchedZero ? [spec.execBtn] : []), { label: '🔄 重新扫描', value: { cmd: spec.previewCmd, inplace: true } }, { label: '⬅️ 返回运维', value: { cmd: 'ops', inplace: true } }]];
        return respondCardOrSend({ inplace, sendToTarget, toastType: isExec ? 'success' : 'info', inplaceToast: spec.okToast(isExec, matchLine), errLabel: `send conversations ${kind} card`, card: buildCard({ title: spec.okTitle(isExec), template: isExec ? 'green' : spec.previewTpl(matchedZero), markdown: [block ? `\`\`\`text\n${sanitizeForFeishuMarkdown(block.slice(0, 1800))}\n\`\`\`` : spec.emptyMd, isExec ? spec.execNote : ''].filter(Boolean).join('\n'), buttonRows: buttons, footer: spec.footer }) });
      } catch (e) { return toastCardResponse('error', `${spec.failLabel}：${e?.message || e}`); }
    };
    return wrapSlow(spec.pending(isExec), () => (isExec ? withOpsMutex(() => (anyBusy() ? toastCardResponse('warning', spec.busyMsg) : runInner())) : runInner()), 250);
  }

  if (cmd === 'ops' || cmd === 'backups') return respondCardOrSend({ inplace, sendToTarget, card: buildCurrentOpsCard({ bootCodeHash, isRunning: anyBusy() }), inplaceToast: '运维与快照', sendToast: '已打开运维与快照面板', errLabel: 'send ops card' });
  if (cmd === 'preflight' || cmd === 'snapshot') {
    const isSnap = cmd === 'snapshot';
    return wrapSlow(isSnap ? '📸 正在创建预检与代码快照...' : '🧪 正在执行代码体检...', async () => {
      const check = await runPreflightCheckAsync();
      if (!check.ok) return toastCardResponse('error', isSnap ? '❌ 当前代码未通过检查，拒绝创建快照' : '❌ 发现代码错误，请先修复或回滚', buildCurrentOpsCard({ bootCodeHash, checkResult: check, isRunning: anyBusy() }));
      const res = isSnap ? createBackupSnapshot({ reason: 'manual', force: true }) : null;
      return toastCardResponse('success', isSnap ? `📸 已保存快照 ${res.snapshot.shortHash}` : '✅ 语法与导入检查全部通过', buildCurrentOpsCard({ bootCodeHash, checkResult: check, isRunning: anyBusy() }));
    });
  }
  if (cmd === 'notify_menu') return respondCardOrSend({ inplace, sendToTarget, card: buildNotifyCard({ config }), inplaceToast: '桌面端完成提醒设置', sendToast: '已打开桌面端提醒设置', errLabel: 'send notify card' });
  if (cmd === 'notify_mode' || cmd === 'notify_idle') {
    if (cmd === 'notify_mode') {
      const m = arg.trim().toLowerCase(); if (!VALID_NOTIFY_MODES.includes(m)) return toastCardResponse('error', `无效提醒模式：${arg}`);
      updateConfig((c) => { c.notifications.stopNotifyMode = m; c.notifications.stopHookEnabled = m !== 'off'; }); config.notifications.stopNotifyMode = m; config.notifications.stopHookEnabled = m !== 'off';
      return toastCardResponse('success', m === 'on' ? '🔔 已设为始终提醒' : m === 'away' ? '🧠 已设为仅离开电脑时提醒' : '🔕 已关闭桌面端完成提醒', inplace ? buildNotifyCard({ config }) : null);
    }
    const sec = Number.isFinite(Number(arg)) ? Math.max(30, Math.min(1800, Math.round(Number(arg)))) : 120;
    updateConfig((c) => { c.notifications.awayIdleSeconds = sec; c.notifications.stopNotifyMode = 'away'; c.notifications.stopHookEnabled = true; }); Object.assign(config.notifications, { awayIdleSeconds: sec, stopNotifyMode: 'away', stopHookEnabled: true });
    return toastCardResponse('success', `🧠 已设为离开电脑 ≥ ${Math.max(1, Math.round(sec / 60))} 分钟才提醒`, inplace ? buildNotifyCard({ config }) : null);
  }
  if (cmd === 'timeout_menu') return respondCardOrSend({ inplace, sendToTarget, card: buildTimeoutCard({ chatState, config }), inplaceToast: '单轮超时设置', sendToast: '已打开单轮超时设置', errLabel: 'send timeout card' });
  if (cmd === 'timeout_set') {
    const sec = parseTimeoutArg(arg); if (sec === null) return toastCardResponse('error', `无效超时参数：${arg}`);
    if (String(value?.scope || 'global').trim().toLowerCase() === 'chat') { mut((t) => { t.timeoutSeconds = sec; }); return toastCardResponse('success', `⏱️ 本会话单轮超时已设为：${formatTimeoutLabel(sec)}`, inplace ? buildTimeoutCard({ chatState, config }) : null); }
    updateConfig((c) => { c.agy.timeoutSeconds = sec; }); config.agy.timeoutSeconds = sec;
    let cleared = false; mut((t) => { if (t.timeoutSeconds !== undefined && t.timeoutSeconds !== null) { delete t.timeoutSeconds; cleared = true; } delete chatState.timeoutSeconds; });
    return toastCardResponse('success', cleared ? `⏱️ 全局单轮超时已设为：${formatTimeoutLabel(sec)}（已清除本会话覆盖）` : `⏱️ 全局单轮超时已设为：${formatTimeoutLabel(sec)}`, inplace ? buildTimeoutCard({ chatState, config }) : null);
  }
  if (cmd === 'timeout_clear_override') { mut((t) => { delete t.timeoutSeconds; delete chatState.timeoutSeconds; }); return toastCardResponse('success', `↩️ 已清除本会话覆盖，恢复跟随全局默认（${formatTimeoutLabel(config?.agy?.timeoutSeconds ?? 3600)}）`, inplace ? buildTimeoutCard({ chatState, config }) : null); }
  if (cmd === 'safe_restart' || cmd === 'rollback_exec') {
    const isRestart = cmd === 'safe_restart', busyToast = isRestart ? '当前有任务运行或排队中，请先中止或清空队列后再重启' : '当前有任务运行或排队中，请先中止后再回滚';
    if (anyBusy()) return toastCardResponse('warning', busyToast);
    return wrapSlow(isRestart ? '♻️ 正在预检并准备安全重启...' : '⏪ 正在校验并恢复快照...', () => withOpsMutex(async () => {
      if (anyBusy()) return toastCardResponse('warning', busyToast);
      let noticePayload, respToast, respCard;
      if (isRestart) {
        const check = await runPreflightCheckAsync(); if (!check.ok) return toastCardResponse('error', '❌ 预检失败，已取消重启（服务保持在线）', buildCurrentOpsCard({ bootCodeHash, checkResult: check, isRunning: anyBusy() }));
        if (anyBusy()) return toastCardResponse('warning', busyToast);
        noticePayload = { action: 'restart', snapshotId: '' }; respToast = '✅ 预检通过，正在安全重启...';
        respCard = buildCard({ title: '♻️ 正在安全重启守护进程...', template: 'wathet', markdown: `- 预检结果：✅ 通过（${check.checkedFiles.length} 个脚本，耗时 ${check.durationMs}ms）\n- 目标代码版本：\`${check.hash.slice(0, 8)}\`\n\n预计 1~3 秒后自动上线，上线后会推送确认卡片。`, footer: '如长时间未收到上线通知，请在本机终端查看 cli.mjs logs' });
      } else {
        const res = await restoreBackupSnapshotAsync(arg); if (!res.ok) return toastCardResponse('error', res.error || '❌ 回滚后预检失败', buildCurrentOpsCard({ bootCodeHash, checkResult: res.check, isRunning: anyBusy() }));
        if (anyBusy()) return toastCardResponse('warning', busyToast);
        noticePayload = { action: 'rollback', snapshotId: res.snapshot.id }; respToast = `⏪ 已回滚到 ${res.snapshot.shortHash}，正在重启...`;
        respCard = buildCard({ title: '⏪ 已恢复历史快照，正在重启...', template: 'orange', markdown: `- 目标快照：\`${res.snapshot.id}\`\n- 恢复文件数：${res.restoredFilesCount}\n- 预检结果：✅ 通过\n\n预计 1~3 秒后自动重新上线。`, footer: '上线后会自动推送确认卡片' });
      }
      writePendingRestartNotice({ chatId: targetChatId, openId, sessionKey: runKey, threadRootId, replyInThread: Boolean(threadRootId), ...noticePayload, previousHash: bootCodeHash, requestedAt: Date.now() });
      scheduleDaemonSelfRestart({ delayMs: 700, onBeforeExit: stopWsForRestart });
      return toastCardResponse('success', respToast, respCard);
    }));
  }
  if (cmd === 'rollback_confirm') { const t = findRollbackTarget(arg), busy = anyBusy(); return !t ? toastCardResponse('info', '暂无更早的可用快照可回滚', buildCurrentOpsCard({ bootCodeHash, isRunning: busy })) : toastCardResponse('warning', `请确认回滚到 ${t.shortHash}`, buildCurrentOpsCard({ bootCodeHash, isRunning: busy, confirmSnapshot: t })); }
  if (cmd === 'git') return wrapSlow('🌿 正在查询 Git 仓库状态...', async () => respondCardOrSend({ inplace, sendToTarget, card: buildGitStatusCard({ cwd: chatState.cwd, gitInfo: await collectGitInfoAsync(chatState.cwd) }), inplaceToast: 'Git 仓库状态', sendToast: '已查询 Git 状态', errLabel: 'send git card' }));
  if (cmd === 'scopes') return wrapSlow('🔐 正在查询应用权限状态...', async () => { try { return respondCardOrSend({ inplace, sendToTarget, card: buildScopesCard(await queryAppScopes(client)), inplaceToast: '应用权限状态', sendToast: '已查询权限状态', errLabel: 'send scopes card' }); } catch (e) { return toastCardResponse('error', `查询权限失败：${e?.message || e}`); } });
  if (cmd === 'scopes_apply') return wrapSlow('🔐 正在提交权限审批申请...', async () => { try { const r = await applyPendingAppScopes(client), d = await queryAppScopes(client); return toastCardResponse(r.ok ? 'success' : 'warning', r.ok ? '已发送权限审批申请' : r.msg, buildScopesCard({ ...d, applyResult: r })); } catch (e) { return toastCardResponse('error', `提交申请失败：${e?.message || e}`); } });
  return null;
}
