import fs from 'node:fs';
import path from 'node:path';
import { resolveRiskyApprovalEnabled, updateConfig } from '../config.mjs';
import { filterSensitiveGitDiff, isSensitiveFilePath } from '../security.mjs';
import {
  buildCard,
  buildSystemSettingsCard,
  chunkButtons,
  sendLocalMedia,
} from '../feishu-api.mjs';
import { buildGoalBoardCard } from '../command-boards.mjs';
import { collectTurnDiffAsync, formatUptime, respondCardOrSend, toastCardResponse } from '../bridge-helpers.mjs';
import { getLocalPluginVersionLabel } from '../plugin-update.mjs';
import {
  buildApprovalCard,
  readApprovalRequest,
  tryWriteApprovalDecisionExclusive,
} from '../command-guard.mjs';
import {
  buildAskQuestionCard,
  readAskDecision,
  readAskRequest,
  resolveSelectedAnswers,
  toggleAskSelection,
  tryWriteAskDecisionExclusive,
} from '../ask-question-bridge.mjs';

export { isSensitiveFilePath };

function renderResolvedAskResponse(request, existingRecord) {
  const status = String(existingRecord?.status || 'expired');
  if (status === 'answered') {
    return toastCardResponse('info', '该选择题已提交过', buildAskQuestionCard({
      request,
      status: 'answered',
      answers: existingRecord?.answers,
      decidedBy: existingRecord?.decidedBy || '',
    }));
  }
  if (status === 'cancelled') {
    return toastCardResponse('info', '已切换为文字回复', buildAskQuestionCard({ request, status: 'cancelled' }));
  }
  return toastCardResponse('warning', '⏱️ 该选项等待已超时', buildAskQuestionCard({ request, status: 'expired' }));
}

function checkAskExpiryResponse(askId, request) {
  const existing = readAskDecision(askId);
  if (existing) return renderResolvedAskResponse(request, existing);
  const timeoutMs = Math.max(30, Math.min(280, Number(request.timeoutSeconds || 240))) * 1000;
  if (!(Number(request.createdAt || 0) > 0 && Date.now() > Number(request.createdAt) + timeoutMs)) return null;
  const expClaim = tryWriteAskDecisionExclusive(askId, { status: 'expired', answers: [], decidedBy: '' });
  const resolved = expClaim.written ? expClaim.record : expClaim.existing;
  if (resolved && resolved.status !== 'expired') return renderResolvedAskResponse(request, resolved);
  return toastCardResponse('warning', '⏱️ 该选项等待已超时', buildAskQuestionCard({ request, status: 'expired' }));
}

function commitAskAnswers(askId, request, openId) {
  const resolved = resolveSelectedAnswers(request);
  if (!resolved.complete) {
    return toastCardResponse('warning', `请先完成第 ${resolved.missingIndex + 1} 题的选择`, buildAskQuestionCard({ request, status: 'pending' }));
  }
  const claim = tryWriteAskDecisionExclusive(askId, { status: 'answered', answers: resolved.answers, decidedBy: openId });
  if (!claim.written) return renderResolvedAskResponse(request, claim.existing);
  return toastCardResponse('success', '✅ 已提交你的选择，正在继续执行', buildAskQuestionCard({
    request,
    status: 'answered',
    answers: resolved.answers,
    decidedBy: openId,
  }));
}

export async function handleArtifactAction(actionCtx) {
  const { client, config, chatState, openId, targetChatId, threadRootId, value, cmd, arg, inplace, sendToTarget, renderPanel } = actionCtx;

  if (cmd === 'turn_diff') {
    const runTurnDiff = async () => {
      const artifacts = chatState.lastTurnArtifacts;
      const cwd = artifacts?.cwd || chatState.cwd;
      const files = Array.isArray(artifacts?.files) ? artifacts.files : [];
      const safeFiles = files.filter((f) => !isSensitiveFilePath(f, { baseCwd: cwd }));
      const sensitiveFiles = files.filter((f) => isSensitiveFilePath(f, { baseCwd: cwd }));
      const diffInfo = files.length > 0 && safeFiles.length === 0
        ? { isRepo: false, stat: '', diff: '', truncated: false, untrackedFiles: [], existingFiles: [] }
        : await collectTurnDiffAsync(cwd, safeFiles);

      if (diffInfo.diff) {
        const filtered = filterSensitiveGitDiff(diffInfo.diff, { cwd });
        diffInfo.diff = filtered.diff;
        for (const sf of filtered.skippedFiles) {
          if (!sensitiveFiles.includes(sf)) sensitiveFiles.push(sf);
        }
      }
      if (Array.isArray(diffInfo.untrackedFiles)) {
        for (const uf of diffInfo.untrackedFiles) {
          if (isSensitiveFilePath(uf, { baseCwd: cwd }) && !sensitiveFiles.includes(uf)) sensitiveFiles.push(uf);
        }
        diffInfo.untrackedFiles = diffInfo.untrackedFiles.filter((f) => !isSensitiveFilePath(f, { baseCwd: cwd }));
      }

      const escapeFence = (s) => String(s || '').replace(/```/g, '\\`\\`\\`');
      const lines = [`- **工作目录**：\`${cwd}\``];
      if (files.length > 0) lines.push(`- **本轮触及文件（${files.length}）**：${files.map((f) => `\`${path.basename(f)}\``).join('、')}`);
      if (sensitiveFiles.length > 0) {
        lines.push(`> 🔒 出于隐私保护，已自动跳过 ${sensitiveFiles.length} 个敏感文件的明文 Diff：${sensitiveFiles.map((f) => `\`${path.basename(f)}\``).join('、')}`);
      }
      if (diffInfo.isRepo) {
        if (diffInfo.stat) lines.push('', '**变更统计：**', '```text', escapeFence(diffInfo.stat), '```');
        if (diffInfo.diff) lines.push('', '**Git Diff：**', '```diff', escapeFence(diffInfo.diff), '```');
        else if (diffInfo.untrackedFiles.length > 0) lines.push('', '**新增未跟踪文件：**', ...diffInfo.untrackedFiles.map((f) => `- \`${f}\``));
        else lines.push('', '_当前无未提交的 Git diff（可能已提交或仅新建了未跟踪文件）。_');
      } else if (diffInfo.existingFiles.length > 0) {
        lines.push('', '**本地文件状态（非 Git 仓库）：**', ...diffInfo.existingFiles.map((f) => `- \`${f.path}\`（${(f.sizeBytes / 1024).toFixed(1)} KB）`));
      } else if (sensitiveFiles.length === 0) {
        lines.push('', '_暂未记录本轮文件改动。_');
      }

      const buttons = [];
      if (files.length === 1) buttons.push({ label: `📥 发到聊天：${path.basename(files[0]).slice(0, 12)}`, type: 'primary', value: { cmd: 'turn_send_file', arg: '0' } });
      else if (files.length > 1) buttons.push({ label: `📄 查看改动文件(${files.length})`, type: 'primary', value: { cmd: 'turn_files', inplace: true } });
      buttons.push({ label: '💻 交回电脑', value: { cmd: 'handoff', inplace: true } }, { label: '⚙️ 控制面板', value: { cmd: 'panel', inplace: true } });

      return respondCardOrSend({
        inplace,
        sendToTarget,
        inplaceToast: '本轮文件改动',
        sendToast: '已发送本轮改动详情',
        errLabel: 'send turn_diff card',
        card: buildCard({
          title: '🔍 本轮文件改动详情',
          template: diffInfo.diff || diffInfo.untrackedFiles.length > 0 ? 'wathet' : 'blue',
          markdown: lines.join('\n'),
          buttonRows: [buttons],
        }),
      });
    };
    return typeof actionCtx.runWithinBudget === 'function'
      ? actionCtx.runWithinBudget('🔍 正在汇总本轮改动详情...', runTurnDiff)
      : runTurnDiff();
  }

  if (cmd === 'turn_files') {
    const files = Array.isArray(chatState.lastTurnArtifacts?.files) ? chatState.lastTurnArtifacts.files : [];
    if (files.length === 0) return toastCardResponse('info', '暂无本轮修改文件记录');
    const fileButtons = files.slice(0, 8).map((f, idx) => ({
      label: `📥 发到聊天：${idx + 1}. ${path.basename(f).slice(0, 12)}`,
      type: idx === 0 ? 'primary' : 'default',
      value: { cmd: 'turn_send_file', arg: String(idx) },
    }));
    return respondCardOrSend({
      inplace,
      sendToTarget,
      inplaceToast: '本轮修改文件列表',
      sendToast: '已打开本轮修改文件列表',
      errLabel: 'send turn_files card',
      card: buildCard({
        title: '📄 本轮改动文件列表',
        template: 'blue',
        markdown: [`共记录 **${files.length}** 个本轮修改文件，点击下方按钮即可直接回传到飞书：`, '', ...files.map((f, idx) => `${idx + 1}. \`${f}\``)].join('\n'),
        buttonRows: [...chunkButtons(fileButtons, 2), [{ label: '🔍 看改动 Diff', value: { cmd: 'turn_diff', inplace: true } }, { label: '⚙️ 控制面板', value: { cmd: 'panel', inplace: true } }]],
      }),
    });
  }

  if (cmd === 'turn_send_file') {
    const files = Array.isArray(chatState.lastTurnArtifacts?.files) ? chatState.lastTurnArtifacts.files : [];
    const idx = Number(arg);
    if (!Number.isInteger(idx) || idx < 0 || idx >= files.length) return toastCardResponse('error', '未找到对应的修改文件索引');
    const targetFile = files[idx];
    const baseName = path.basename(targetFile);
    if (isSensitiveFilePath(targetFile)) return toastCardResponse('warning', `🔒 出于隐私与安全保护，拒绝外发敏感文件：${baseName}`);
    try {
      if (!fs.statSync(targetFile).isFile()) return toastCardResponse('error', `文件不存在或不是普通文件：${baseName}`);
    } catch (err) {
      return toastCardResponse('error', `无法读取文件：${err?.message || err}`);
    }
    const receiveId = targetChatId || openId;
    const receiveIdType = targetChatId ? 'chat_id' : 'open_id';
    Promise.resolve()
      .then(() => sendLocalMedia(client, { receiveId, receiveIdType, filePath: targetFile, replyToMessageId: threadRootId, replyInThread: Boolean(threadRootId) }))
      .catch((err) => {
        console.error('[feishu-remote] async turn_send_file error:', err?.message || err);
        void sendToTarget(buildCard({ title: '❌ 文件发送失败', template: 'red', markdown: `发送文件 \`${baseName}\` 失败：${err?.message || err}` })).catch(() => {});
      });
    return toastCardResponse('info', `⏳ 正在发送：${baseName}`);
  }

  if (cmd === 'approval_decide') {
    const approvalId = arg.trim();
    const decision = String(value?.decision || '').trim().toLowerCase();
    if (!approvalId || (decision !== 'allow' && decision !== 'deny')) return toastCardResponse('error', '无效的审批参数');
    const request = readApprovalRequest(approvalId);
    if (!request) return toastCardResponse('error', '审批请求不存在或已过期清理');
    const timeoutMs = Math.max(15, Math.min(160, Number(request.timeoutSeconds || 120))) * 1000;
    const isPastDeadline = Number(request.createdAt || 0) > 0 && Date.now() > Number(request.createdAt) + timeoutMs;
    const claim = tryWriteApprovalDecisionExclusive(
      approvalId,
      isPastDeadline ? { decision: 'deny', decidedBy: '', expired: true } : { decision, decidedBy: openId },
    );
    if (!claim.written) {
      const existing = claim.existing;
      if (existing?.expired) {
        return toastCardResponse('warning', isPastDeadline ? '⏱️ 该审批请求已超时自动拒绝' : '⏱️ 该审批刚刚已超时自动拒绝', buildApprovalCard({ request, status: 'expired' }));
      }
      return toastCardResponse('info', '该审批已处理过', buildApprovalCard({ request, status: existing?.decision === 'allow' ? 'allowed' : 'denied', decidedBy: existing?.decidedBy || '' }));
    }
    if (isPastDeadline) {
      return toastCardResponse('warning', '⏱️ 该审批请求已超时自动拒绝', buildApprovalCard({ request, status: 'expired' }));
    }
    return toastCardResponse(
      decision === 'allow' ? 'success' : 'warning',
      decision === 'allow' ? '✅ 已批准本次高危命令执行' : '❌ 已拒绝本次高危命令',
      buildApprovalCard({ request, status: decision === 'allow' ? 'allowed' : 'denied', decidedBy: openId }),
    );
  }

  if (cmd === 'ask_pick' || cmd === 'ask_submit' || cmd === 'ask_cancel') {
    const askId = arg.trim();
    if (!askId) return toastCardResponse('error', '无效的选项参数');
    const request = readAskRequest(askId);
    if (!request) return toastCardResponse('error', '该选项请求不存在或已过期清理');
    const expiredOrResolved = checkAskExpiryResponse(askId, request);
    if (expiredOrResolved) return expiredOrResolved;

    if (cmd === 'ask_cancel') {
      const claim = tryWriteAskDecisionExclusive(askId, { status: 'cancelled', answers: [], decidedBy: openId });
      if (!claim.written) return renderResolvedAskResponse(request, claim.existing);
      return toastCardResponse('info', '💬 已切换为文字回复', buildAskQuestionCard({ request, status: 'cancelled' }));
    }
    if (cmd === 'ask_submit') return commitAskAnswers(askId, request, openId);

    const qIdx = Number(value?.q);
    const optIdx = Number(value?.o);
    if (!Number.isInteger(qIdx) || !Number.isInteger(optIdx)) return toastCardResponse('error', '无效的选项参数');
    const updatedReq = toggleAskSelection(askId, qIdx, optIdx);
    if (!updatedReq) return toastCardResponse('error', '更新选项失败，请重试或改用文字回复');
    if (value?.submit) return commitAskAnswers(askId, updatedReq, openId);
    const chosenLabel = updatedReq.questions?.[qIdx]?.options?.[optIdx] || '';
    const isNowSelected = Array.isArray(updatedReq.selected?.[String(qIdx)]) && updatedReq.selected[String(qIdx)].includes(optIdx);
    return toastCardResponse('info', `${isNowSelected ? '已勾选' : '已取消'}：${chosenLabel.slice(0, 18)}`, buildAskQuestionCard({ request: updatedReq, status: 'pending' }));
  }

  if (cmd === 'guard_toggle') {
    const requested = arg.trim().toLowerCase();
    const nextEnabled = requested === 'on' ? true : requested === 'off' ? false : !resolveRiskyApprovalEnabled(config);
    updateConfig((c) => { c.security.riskyCommandApproval = nextEnabled ? 'on' : 'off'; });
    config.security.riskyCommandApproval = nextEnabled ? 'on' : 'off';
    return toastCardResponse(
      nextEnabled ? 'success' : 'warning',
      nextEnabled ? '🛡️ 已开启高危命令飞书审批' : '⚪ 已关闭高危命令飞书审批',
      inplace
        ? value?.fromSystem
          ? buildSystemSettingsCard({
              config,
              chatState,
              isRunning: actionCtx.anyBusy?.() || false,
              uptimeText: formatUptime(Date.now() - (actionCtx.startedAt || Date.now())),
              pluginVersion: getLocalPluginVersionLabel(),
            })
          : value?.board === 'goal'
            ? buildGoalBoardCard({ chatState, config, isRunning: Boolean(actionCtx.isRunning) })
            : renderPanel()
        : null,
    );
  }

  return null;
}
