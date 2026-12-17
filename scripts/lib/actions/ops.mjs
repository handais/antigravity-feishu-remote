import os from 'node:os';
import { execAgyCommand } from '../agy-runner.mjs';
import { updateConfig, updateState, VALID_NOTIFY_MODES } from '../config.mjs';
import {
  buildCard,
  buildGitStatusCard,
  buildNotifyCard,
  buildPluginUpdateCard,
  buildScopesCard,
  buildSystemSettingsCard,
  buildTimeoutCard,
  buildUsageCard,
  sanitizeForFeishuMarkdown,
} from '../feishu-api.mjs';
import { defaultUsageTracker } from '../agy-usage.mjs';
import { applyPendingAppScopes, queryAppScopes } from '../feishu-docs.mjs';
import {
  checkPluginUpdateAsync,
  getLocalPluginVersionLabel,
  performSafePluginUpdateAsync,
} from '../plugin-update.mjs';
import {
  createBackupSnapshot,
  findRollbackTarget,
  restoreBackupSnapshotAsync,
  runPreflightCheckAsync,
  scheduleDaemonSelfRestart,
  writePendingRestartNotice,
} from '../self-ops.mjs';
import {
  buildCurrentOpsCard,
  collectGitInfoAsync,
  formatTimeoutLabel,
  formatUptime,
  getOrCreateChatState,
  parseTimeoutArg,
  respondCardOrSend,
  toastCardResponse,
  withOpsMutex,
} from '../bridge-helpers.mjs';

export async function handleOpsAction(actionCtx) {
  const { client, startedAt, bootCodeHash, stopWsForRestart, config, chatState, openId, targetChatId, threadRootId, runKey, value, cmd, arg, inplace, isRunning, anyBusy, sendToTarget } = actionCtx;
  const wrapSlow = (pendingToast, fn, budgetMs) => (typeof actionCtx.runWithinBudget === 'function' ? actionCtx.runWithinBudget(pendingToast, fn, budgetMs) : fn());
  const mutateChat = (fn) => updateState((latest) => {
    const targetChat = getOrCreateChatState(latest, runKey, config);
    const out = fn(targetChat);
    Object.assign(chatState, targetChat);
    return out;
  });

  if (cmd === 'system_menu') {
    return respondCardOrSend({
      inplace, sendToTarget, inplaceToast: '设置', sendToast: '已打开设置', errLabel: 'send system settings card',
      card: buildSystemSettingsCard({ config, chatState, isRunning: anyBusy(), uptimeText: formatUptime(Date.now() - (startedAt || Date.now())), pluginVersion: getLocalPluginVersionLabel() }),
    });
  }

  if (cmd === 'usage' || cmd === 'quota') {
    const forceRefresh = /^(refresh|reload|now|force|-f|刷新)$/i.test(arg);
    const tracker = actionCtx.ctx?.usageTracker || defaultUsageTracker;
    const currentModel = chatState.model || config?.agy?.defaultModel || '';
    const budget = tracker.hasFreshCache() && !forceRefresh ? 1200 : 250;
    return wrapSlow('📊 正在查询账户额度（约 5~15 秒）...', async () => {
      const res = await tracker.getUsage(config, { forceRefresh });
      let toastType = 'success';
      let toastMsg = '✅ 账户额度已刷新';
      if (!res.snapshot && res.error) { toastType = 'error'; toastMsg = `查询额度失败：${res.error}`; }
      else if (res.stale) { toastType = 'warning'; toastMsg = '刷新失败，已显示缓存额度'; }
      else if (res.fromCache) { toastType = 'info'; toastMsg = '📊 账户额度（缓存）'; }
      return respondCardOrSend({
        inplace, sendToTarget, toastType, inplaceToast: toastMsg, errLabel: 'send usage card',
        card: buildUsageCard({ snapshot: res.snapshot, currentModel, fromCache: res.fromCache, stale: res.stale, error: res.error }),
      });
    }, budget);
  }

  if (cmd === 'update_check') {
    return wrapSlow('🔍 正在检查插件更新...', async () => {
      try {
        const checkFn = typeof actionCtx.checkPluginUpdate === 'function'
          ? actionCtx.checkPluginUpdate
          : typeof actionCtx.ctx?.checkPluginUpdate === 'function'
            ? actionCtx.ctx.checkPluginUpdate
            : checkPluginUpdateAsync;
        const updateInfo = await checkFn({ config });
        return respondCardOrSend({
          inplace, sendToTarget, errLabel: 'send plugin update card',
          toastType: inplace ? (updateInfo?.hasUpdate ? 'info' : 'success') : 'info',
          inplaceToast: updateInfo?.hasUpdate ? '⬆️ 发现可用更新' : '✅ 已检查更新',
          card: buildPluginUpdateCard({ updateInfo, isRunning: anyBusy() }),
        });
      } catch (err) {
        const errMsg = err?.message || String(err);
        return toastCardResponse('error', `检查更新失败：${errMsg}`, inplace ? buildPluginUpdateCard({ updateInfo: null, isRunning: anyBusy(), error: errMsg }) : null);
      }
    }, 250);
  }

  if (cmd === 'update_exec') {
    if (anyBusy()) return toastCardResponse('warning', '当前有任务运行或排队中，请先等待完成或中止后再升级');
    return wrapSlow('🚀 正在备份快照并安全拉取更新...', () => withOpsMutex(async () => {
      if (anyBusy()) return toastCardResponse('warning', '当前有任务运行或排队中，请先等待完成或中止后再升级');
      try {
        const execFn = typeof actionCtx.performPluginUpdate === 'function'
          ? actionCtx.performPluginUpdate
          : typeof actionCtx.ctx?.performPluginUpdate === 'function'
            ? actionCtx.ctx.performPluginUpdate
            : performSafePluginUpdateAsync;
        const res = await execFn({ config });
        if (!res?.ok) {
          return toastCardResponse('error', res?.error || '❌ 升级失败', inplace ? buildPluginUpdateCard({ updateInfo: res?.check || null, isRunning: anyBusy(), updateResult: res, error: res?.error || '升级未完成' }) : null);
        }
        if (res.alreadyUpToDate || !res.updated) {
          return toastCardResponse('success', '✅ 当前已是最新版本', inplace ? buildPluginUpdateCard({ updateInfo: res.check || null, isRunning: anyBusy() }) : null);
        }
        if (anyBusy()) return toastCardResponse('warning', '升级已完成，但当前有任务运行或排队中，请稍后手动重启');

        writePendingRestartNotice({
          chatId: targetChatId, openId, sessionKey: runKey, threadRootId, replyInThread: Boolean(threadRootId),
          action: 'update', snapshotId: res.snapshot?.id || '', previousHash: bootCodeHash,
          previousVersion: res.previousVersion, previousCommit: res.previousCommit,
          newVersion: res.newVersion, newCommit: res.newCommit, requestedAt: Date.now(),
        });
        const scheduleRestart = typeof actionCtx.scheduleSelfRestart === 'function'
          ? actionCtx.scheduleSelfRestart
          : typeof actionCtx.ctx?.scheduleSelfRestart === 'function' ? actionCtx.ctx.scheduleSelfRestart : scheduleDaemonSelfRestart;
        scheduleRestart({ delayMs: 700, onBeforeExit: stopWsForRestart });

        const versionDesc = res.newVersion
          ? `\`v${res.previousVersion || '?'} (${res.previousCommit || '-'})\` → \`v${res.newVersion} (${res.newCommit || '-'})\``
          : `\`${res.previousCommit || '-'}\` → \`${res.newCommit || '-'}\``;
        return toastCardResponse('success', '✅ 更新完成，正在安全重启...', buildCard({
          title: '⬆️ 插件已更新，正在重启...', template: 'wathet',
          markdown: [
            `- 版本变更：${versionDesc}`,
            res.snapshot?.id ? `- 升级前快照：\`${res.snapshot.id}\`` : '',
            res.depsInstalled ? '- 依赖更新：✅ 已同步 `npm install --omit=dev`' : '',
            `- 预检结果：✅ 通过（${res.preflight?.checkedFiles?.length || 0} 个脚本）`,
            '',
            '预计 1~3 秒后自动上线，上线后会推送确认卡片。',
          ].filter(Boolean).join('\n'),
          footer: '如遇问题可使用升级前快照一键回滚',
        }));
      } catch (err) {
        return toastCardResponse('error', `升级失败：${err?.message || String(err)}`);
      }
    }), 250);
  }

  if (cmd === 'conversations_compact_preview' || cmd === 'conversations_compact_exec') {
    const isExec = cmd === 'conversations_compact_exec';
    if (isExec && anyBusy()) return toastCardResponse('warning', '当前有任务运行或排队中，请等待空闲后再执行磁盘压缩');
    const runExec = actionCtx.execAgyCommand || actionCtx.ctx?.execAgyCommand || execAgyCommand;
    const redactHome = (raw) => {
      const home = os.homedir();
      return home ? String(raw || '').split(home).join('~') : String(raw || '');
    };
    const runInner = async () => {
      try {
        const res = await runExec(config, ['conversations', 'compact', isExec ? '--yes' : '--dry-run'], {
          timeoutMs: isExec ? 60_000 : 25_000,
          label: `agy conversations compact ${isExec ? '--yes' : '--dry-run'}`,
        });
        const rawOut = redactHome(`${res?.stdout || ''}\n${res?.stderr || ''}`).trim();
        const lines = rawOut.split(/\r?\n/).map((l) => l.trimEnd()).filter(Boolean);
        const matchLine = lines.find((l) => /Matched\s+\d+\s+conversation|Compacted\s+\d+|No idle conversations/i.test(l)) || '';
        const matchedZero = /\bMatched\s+0\b|\bNo\s+(?:idle\s+)?conversations/i.test(rawOut);
        if (res?.code !== 0) {
          return toastCardResponse('error', '❌ 会话磁盘瘦身检查失败', buildCard({
            title: isExec ? '❌ 会话磁盘压缩失败' : '❌ 扫描可压缩会话失败', template: 'red',
            markdown: `错误信息：\n\`\`\`\n${sanitizeForFeishuMarkdown(rawOut.slice(0, 1200) || `exit ${res?.code ?? -1}`)}\n\`\`\``,
            buttonRows: [[{ label: '⬅️ 返回运维', type: 'default', value: { cmd: 'ops', inplace: true } }]],
          }));
        }
        const previewBlock = lines.slice(0, 14).join('\n');
        const buttons = isExec
          ? [[{ label: '⬅️ 返回运维', type: 'default', value: { cmd: 'ops', inplace: true } }, { label: '⚙️ 返回面板', type: 'default', value: { cmd: 'panel', inplace: true } }]]
          : [[...(!matchedZero ? [{ label: '✅ 执行磁盘压缩', type: 'primary', value: { cmd: 'conversations_compact_exec', inplace: true } }] : []), { label: '🔄 重新扫描', type: 'default', value: { cmd: 'conversations_compact_preview', inplace: true } }, { label: '⬅️ 返回运维', type: 'default', value: { cmd: 'ops', inplace: true } }]];
        return respondCardOrSend({
          inplace, sendToTarget,
          toastType: isExec ? 'success' : 'info',
          inplaceToast: isExec ? '✅ 历史会话压缩完成' : (matchLine || '已扫描可压缩会话'),
          errLabel: 'send conversations compact card',
          card: buildCard({
            title: isExec ? '✅ 历史会话磁盘压缩完成' : '🧹 历史会话磁盘瘦身预览',
            template: isExec ? 'green' : 'blue',
            markdown: [
              previewBlock ? `\`\`\`text\n${sanitizeForFeishuMarkdown(previewBlock.slice(0, 1800))}\n\`\`\`` : '_（暂无匹配的闲置可压缩会话）_',
              isExec ? '\n原始会话已安全保留为备份，确认无误后可在终端通过 `agy conversations compact --delete-backups` 进一步释放空间。' : '',
            ].filter(Boolean).join('\n'),
            buttonRows: buttons,
            footer: '调用 agy conversations compact，不会修改当前运行中会话',
          }),
        });
      } catch (err) {
        return toastCardResponse('error', `会话磁盘瘦身失败：${err?.message || err}`);
      }
    };
    return wrapSlow(
      isExec ? '🧹 正在压缩闲置历史会话（保留备份）...' : '🧹 正在扫描可压缩的闲置历史会话...',
      () => (isExec ? withOpsMutex(() => (anyBusy() ? toastCardResponse('warning', '当前有任务运行或排队中，请等待空闲后再执行磁盘压缩') : runInner())) : runInner()),
      250,
    );
  }

  if (cmd === 'ops' || cmd === 'backups') {
    return respondCardOrSend({ inplace, sendToTarget, card: buildCurrentOpsCard({ bootCodeHash, isRunning: anyBusy() }), inplaceToast: '运维与快照', sendToast: '已打开运维与快照面板', errLabel: 'send ops card' });
  }

  if (cmd === 'preflight' || cmd === 'snapshot') {
    const isSnap = cmd === 'snapshot';
    return wrapSlow(isSnap ? '📸 正在创建预检与代码快照...' : '🧪 正在执行代码体检...', async () => {
      const check = await runPreflightCheckAsync();
      if (!check.ok) {
        return toastCardResponse('error', isSnap ? '❌ 当前代码未通过检查，拒绝创建快照' : '❌ 发现代码错误，请先修复或回滚', buildCurrentOpsCard({ bootCodeHash, checkResult: check, isRunning: anyBusy() }));
      }
      const res = isSnap ? createBackupSnapshot({ reason: 'manual', force: true }) : null;
      return toastCardResponse('success', isSnap ? `📸 已保存快照 ${res.snapshot.shortHash}` : '✅ 语法与导入检查全部通过', buildCurrentOpsCard({ bootCodeHash, checkResult: check, isRunning: anyBusy() }));
    });
  }

  if (cmd === 'notify_menu') {
    return respondCardOrSend({ inplace, sendToTarget, card: buildNotifyCard({ config }), inplaceToast: '桌面端完成提醒设置', sendToast: '已打开桌面端提醒设置', errLabel: 'send notify card' });
  }

  if (cmd === 'notify_mode' || cmd === 'notify_idle') {
    if (cmd === 'notify_mode') {
      const modeArg = arg.trim().toLowerCase();
      if (!VALID_NOTIFY_MODES.includes(modeArg)) return toastCardResponse('error', `无效提醒模式：${arg}`);
      updateConfig((c) => { c.notifications.stopNotifyMode = modeArg; c.notifications.stopHookEnabled = modeArg !== 'off'; });
      config.notifications.stopNotifyMode = modeArg;
      config.notifications.stopHookEnabled = modeArg !== 'off';
      const label = modeArg === 'on' ? '🔔 已设为始终提醒' : modeArg === 'away' ? '🧠 已设为仅离开电脑时提醒' : '🔕 已关闭桌面端完成提醒';
      return toastCardResponse('success', label, inplace ? buildNotifyCard({ config }) : null);
    }
    const rawSec = Number(arg);
    const clampedSec = Number.isFinite(rawSec) ? Math.max(30, Math.min(1800, Math.round(rawSec))) : 120;
    updateConfig((c) => { c.notifications.awayIdleSeconds = clampedSec; c.notifications.stopNotifyMode = 'away'; c.notifications.stopHookEnabled = true; });
    config.notifications.awayIdleSeconds = clampedSec;
    config.notifications.stopNotifyMode = 'away';
    config.notifications.stopHookEnabled = true;
    return toastCardResponse('success', `🧠 已设为离开电脑 ≥ ${Math.max(1, Math.round(clampedSec / 60))} 分钟才提醒`, inplace ? buildNotifyCard({ config }) : null);
  }

  if (cmd === 'timeout_menu') {
    return respondCardOrSend({ inplace, sendToTarget, card: buildTimeoutCard({ chatState, config }), inplaceToast: '单轮超时设置', sendToast: '已打开单轮超时设置', errLabel: 'send timeout card' });
  }

  if (cmd === 'timeout_set') {
    const seconds = parseTimeoutArg(arg);
    if (seconds === null) return toastCardResponse('error', `无效超时参数：${arg}`);
    if (String(value?.scope || 'global').trim().toLowerCase() === 'chat') {
      mutateChat((t) => { t.timeoutSeconds = seconds; });
      return toastCardResponse('success', `⏱️ 本会话单轮超时已设为：${formatTimeoutLabel(seconds)}`, inplace ? buildTimeoutCard({ chatState, config }) : null);
    }
    updateConfig((c) => { c.agy.timeoutSeconds = seconds; });
    config.agy.timeoutSeconds = seconds;
    let clearedOverride = false;
    updateState((latest) => {
      const targetChat = getOrCreateChatState(latest, runKey, config);
      if (targetChat.timeoutSeconds !== undefined && targetChat.timeoutSeconds !== null) {
        delete targetChat.timeoutSeconds;
        clearedOverride = true;
      }
      delete chatState.timeoutSeconds;
      Object.assign(chatState, targetChat);
    });
    const toastText = clearedOverride
      ? `⏱️ 全局单轮超时已设为：${formatTimeoutLabel(seconds)}（已清除本会话覆盖）`
      : `⏱️ 全局单轮超时已设为：${formatTimeoutLabel(seconds)}`;
    return toastCardResponse('success', toastText, inplace ? buildTimeoutCard({ chatState, config }) : null);
  }

  if (cmd === 'timeout_clear_override') {
    updateState((latest) => {
      const targetChat = getOrCreateChatState(latest, runKey, config);
      delete targetChat.timeoutSeconds;
      delete chatState.timeoutSeconds;
      Object.assign(chatState, targetChat);
    });
    return toastCardResponse('success', `↩️ 已清除本会话覆盖，恢复跟随全局默认（${formatTimeoutLabel(config?.agy?.timeoutSeconds ?? 3600)}）`, inplace ? buildTimeoutCard({ chatState, config }) : null);
  }

  if (cmd === 'safe_restart' || cmd === 'rollback_exec') {
    const busyToast = cmd === 'safe_restart' ? '当前有任务运行或排队中，请先中止或清空队列后再重启' : '当前有任务运行或排队中，请先中止后再回滚';
    if (anyBusy()) return toastCardResponse('warning', busyToast);
    const pendingToast = cmd === 'safe_restart' ? '♻️ 正在预检并准备安全重启...' : '⏪ 正在校验并恢复快照...';
    return wrapSlow(pendingToast, () => withOpsMutex(async () => {
      if (anyBusy()) return toastCardResponse('warning', busyToast);
      let noticePayload;
      let respToast;
      let respCard;
      if (cmd === 'safe_restart') {
        const check = await runPreflightCheckAsync();
        if (!check.ok) return toastCardResponse('error', '❌ 预检失败，已取消重启（服务保持在线）', buildCurrentOpsCard({ bootCodeHash, checkResult: check, isRunning: anyBusy() }));
        if (anyBusy()) return toastCardResponse('warning', busyToast);
        noticePayload = { action: 'restart', snapshotId: '' };
        respToast = '✅ 预检通过，正在安全重启...';
        respCard = buildCard({
          title: '♻️ 正在安全重启守护进程...',
          template: 'wathet',
          markdown: [`- 预检结果：✅ 通过（${check.checkedFiles.length} 个脚本，耗时 ${check.durationMs}ms）`, `- 目标代码版本：\`${check.hash.slice(0, 8)}\``, '', '预计 1~3 秒后自动上线，上线后会推送确认卡片。'].join('\n'),
          footer: '如长时间未收到上线通知，请在本机终端查看 cli.mjs logs',
        });
      } else {
        const res = await restoreBackupSnapshotAsync(arg);
        if (!res.ok) return toastCardResponse('error', res.error || '❌ 回滚后预检失败', buildCurrentOpsCard({ bootCodeHash, checkResult: res.check, isRunning: anyBusy() }));
        if (anyBusy()) return toastCardResponse('warning', busyToast);
        noticePayload = { action: 'rollback', snapshotId: res.snapshot.id };
        respToast = `⏪ 已回滚到 ${res.snapshot.shortHash}，正在重启...`;
        respCard = buildCard({
          title: '⏪ 已恢复历史快照，正在重启...',
          template: 'orange',
          markdown: [`- 目标快照：\`${res.snapshot.id}\``, `- 恢复文件数：${res.restoredFilesCount}`, '- 预检结果：✅ 通过', '', '预计 1~3 秒后自动重新上线。'].join('\n'),
          footer: '上线后会自动推送确认卡片',
        });
      }
      writePendingRestartNotice({
        chatId: targetChatId, openId, sessionKey: runKey, threadRootId, replyInThread: Boolean(threadRootId),
        ...noticePayload, previousHash: bootCodeHash, requestedAt: Date.now(),
      });
      scheduleDaemonSelfRestart({ delayMs: 700, onBeforeExit: stopWsForRestart });
      return toastCardResponse('success', respToast, respCard);
    }));
  }

  if (cmd === 'rollback_confirm') {
    const target = findRollbackTarget(arg);
    const busy = anyBusy();
    if (!target) return toastCardResponse('info', '暂无更早的可用快照可回滚', buildCurrentOpsCard({ bootCodeHash, isRunning: busy }));
    return toastCardResponse('warning', `请确认回滚到 ${target.shortHash}`, buildCurrentOpsCard({ bootCodeHash, isRunning: busy, confirmSnapshot: target }));
  }

  if (cmd === 'git') {
    return wrapSlow('🌿 正在查询 Git 仓库状态...', async () => respondCardOrSend({
      inplace, sendToTarget,
      card: buildGitStatusCard({ cwd: chatState.cwd, gitInfo: await collectGitInfoAsync(chatState.cwd) }),
      inplaceToast: 'Git 仓库状态', sendToast: '已查询 Git 状态', errLabel: 'send git card',
    }));
  }

  if (cmd === 'scopes') {
    return wrapSlow('🔐 正在查询应用权限状态...', async () => {
      try {
        return respondCardOrSend({ inplace, sendToTarget, card: buildScopesCard(await queryAppScopes(client)), inplaceToast: '应用权限状态', sendToast: '已查询权限状态', errLabel: 'send scopes card' });
      } catch (err) {
        return toastCardResponse('error', `查询权限失败：${err?.message || err}`);
      }
    });
  }

  if (cmd === 'scopes_apply') {
    return wrapSlow('🔐 正在提交权限审批申请...', async () => {
      try {
        const applyResult = await applyPendingAppScopes(client);
        const scopeData = await queryAppScopes(client);
        return toastCardResponse(applyResult.ok ? 'success' : 'warning', applyResult.ok ? '已发送权限审批申请' : applyResult.msg, buildScopesCard({ ...scopeData, applyResult }));
      } catch (err) {
        return toastCardResponse('error', `提交申请失败：${err?.message || err}`);
      }
    });
  }

  return null;
}
