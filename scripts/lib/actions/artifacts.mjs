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
import { collectTurnDiffAsync, formatUptime, toastCardResponse } from '../bridge-helpers.mjs';
import { getLocalPluginVersionLabel } from '../plugin-update.mjs';
import {
  buildApprovalCard,
  readApprovalRequest,
  tryWriteApprovalDecisionExclusive,
} from '../command-guard.mjs';
import {
  buildAskQuestionCard,
  readAskRequest,
  resolveSelectedAnswers,
  toggleAskSelection,
  tryWriteAskDecisionExclusive,
} from '../ask-question-bridge.mjs';

export { isSensitiveFilePath };

function renderResolvedAskResponse(request, existingRecord) {
  const status = String(existingRecord?.status || 'expired');
  if (status === 'answered') {
    return toastCardResponse(
      'info',
      '该选择题已提交过',
      buildAskQuestionCard({
        request,
        status: 'answered',
        answers: existingRecord?.answers,
        decidedBy: existingRecord?.decidedBy || '',
      }),
    );
  }
  if (status === 'cancelled') {
    return toastCardResponse(
      'info',
      '已切换为文字回复',
      buildAskQuestionCard({ request, status: 'cancelled' }),
    );
  }
  return toastCardResponse(
    'warning',
    '⏱️ 该选项等待已超时',
    buildAskQuestionCard({ request, status: 'expired' }),
  );
}

function checkAskExpiryResponse(askId, request) {
  const timeoutMs = Math.max(30, Math.min(280, Number(request.timeoutSeconds || 240))) * 1000;
  const isPastDeadline = Number(request.createdAt || 0) > 0 && Date.now() > Number(request.createdAt) + timeoutMs;
  if (!isPastDeadline) return null;
  const expClaim = tryWriteAskDecisionExclusive(askId, {
    status: 'expired',
    answers: [],
    decidedBy: '',
  });
  const resolved = expClaim.written ? expClaim.record : expClaim.existing;
  if (resolved && resolved.status !== 'expired') {
    return renderResolvedAskResponse(request, resolved);
  }
  return toastCardResponse(
    'warning',
    '⏱️ 该选项等待已超时',
    buildAskQuestionCard({ request, status: 'expired' }),
  );
}

export async function handleArtifactAction(actionCtx) {
  const {
    client,
    config,
    state,
    chatState,
    openId,
    targetChatId,
    threadRootId,
    value,
    cmd,
    arg,
    inplace,
    sendToTarget,
    renderPanel,
  } = actionCtx;

  if (cmd === 'turn_diff') {
    const artifacts = chatState.lastTurnArtifacts;
    const cwd = artifacts?.cwd || chatState.cwd;
    const files = Array.isArray(artifacts?.files) ? artifacts.files : [];
    const safeFiles = files.filter((f) => !isSensitiveFilePath(f));
    const sensitiveFiles = files.filter((f) => isSensitiveFilePath(f));
    const diffInfo = files.length > 0 && safeFiles.length === 0
      ? { isRepo: false, stat: '', diff: '', truncated: false, untrackedFiles: [], existingFiles: [] }
      : await collectTurnDiffAsync(cwd, safeFiles);
    if (files.length === 0) {
      if (diffInfo.diff) {
        const filtered = filterSensitiveGitDiff(diffInfo.diff);
        diffInfo.diff = filtered.diff;
        for (const sf of filtered.skippedFiles) {
          sensitiveFiles.push(sf);
        }
      }
      if (Array.isArray(diffInfo.untrackedFiles)) {
        for (const uf of diffInfo.untrackedFiles) {
          if (isSensitiveFilePath(uf)) sensitiveFiles.push(uf);
        }
        diffInfo.untrackedFiles = diffInfo.untrackedFiles.filter((f) => !isSensitiveFilePath(f));
      }
    }

    const escapeFence = (s) => String(s || '').replace(/```/g, '\\`\\`\\`');
    const lines = [`- **工作目录**：\`${cwd}\``];
    if (files.length > 0) {
      lines.push(`- **本轮触及文件（${files.length}）**：${files.map((f) => `\`${path.basename(f)}\``).join('、')}`);
    }
    if (sensitiveFiles.length > 0) {
      lines.push(
        `> 🔒 出于隐私保护，已自动跳过 ${sensitiveFiles.length} 个敏感文件的明文 Diff：${sensitiveFiles.map((f) => `\`${path.basename(f)}\``).join('、')}`,
      );
    }

    if (diffInfo.isRepo) {
      if (diffInfo.stat) {
        lines.push('', '**变更统计：**', '```text', escapeFence(diffInfo.stat), '```');
      }
      if (diffInfo.diff) {
        lines.push('', '**Git Diff：**', '```diff', escapeFence(diffInfo.diff), '```');
      } else if (diffInfo.untrackedFiles.length > 0) {
        lines.push('', '**新增未跟踪文件：**', ...diffInfo.untrackedFiles.map((f) => `- \`${f}\``));
      } else {
        lines.push('', '_当前无未提交的 Git diff（可能已提交或仅新建了未跟踪文件）。_');
      }
    } else if (diffInfo.existingFiles.length > 0) {
      lines.push('', '**本地文件状态（非 Git 仓库）：**');
      for (const f of diffInfo.existingFiles) {
        lines.push(`- \`${f.path}\`（${(f.sizeBytes / 1024).toFixed(1)} KB）`);
      }
    } else if (sensitiveFiles.length === 0) {
      lines.push('', '_暂未记录本轮文件改动。_');
    }

    const buttons = [];
    if (files.length === 1) {
      buttons.push({ label: `📥 发到聊天：${path.basename(files[0]).slice(0, 12)}`, type: 'primary', value: { cmd: 'turn_send_file', arg: '0' } });
    } else if (files.length > 1) {
      buttons.push({ label: `📄 查看改动文件(${files.length})`, type: 'primary', value: { cmd: 'turn_files', inplace: true } });
    }
    buttons.push({ label: '💻 交回电脑', value: { cmd: 'handoff', inplace: true } });
    buttons.push({ label: '⚙️ 控制面板', value: { cmd: 'panel', inplace: true } });

    const card = buildCard({
      title: '🔍 本轮文件改动详情',
      template: diffInfo.diff || diffInfo.untrackedFiles.length > 0 ? 'wathet' : 'blue',
      markdown: lines.join('\n'),
      buttonRows: [buttons],
    });
    if (inplace) {
      return toastCardResponse('info', '本轮文件改动', card);
    }
    void sendToTarget(card).catch((err) => {
      console.error('[feishu-remote] send turn_diff card error:', err.message);
    });
    return toastCardResponse('info', '已发送本轮改动详情');
  }

  if (cmd === 'turn_files') {
    const files = Array.isArray(chatState.lastTurnArtifacts?.files)
      ? chatState.lastTurnArtifacts.files
      : [];
    if (files.length === 0) {
      return toastCardResponse('info', '暂无本轮修改文件记录');
    }
    const lines = [
      `共记录 **${files.length}** 个本轮修改文件，点击下方按钮即可直接回传到飞书：`,
      '',
      ...files.map((f, idx) => `${idx + 1}. \`${f}\``),
    ];
    const fileButtons = files.slice(0, 8).map((f, idx) => ({
      label: `📥 发到聊天：${idx + 1}. ${path.basename(f).slice(0, 12)}`,
      type: idx === 0 ? 'primary' : 'default',
      value: { cmd: 'turn_send_file', arg: String(idx) },
    }));
    const card = buildCard({
      title: '📄 本轮改动文件列表',
      template: 'blue',
      markdown: lines.join('\n'),
      buttonRows: [
        ...chunkButtons(fileButtons, 2),
        [
          { label: '🔍 看改动 Diff', value: { cmd: 'turn_diff', inplace: true } },
          { label: '⚙️ 控制面板', value: { cmd: 'panel', inplace: true } },
        ],
      ],
    });
    if (inplace) {
      return toastCardResponse('info', '本轮修改文件列表', card);
    }
    void sendToTarget(card).catch((err) => {
      console.error('[feishu-remote] send turn_files card error:', err.message);
    });
    return toastCardResponse('info', '已打开本轮修改文件列表');
  }

  if (cmd === 'turn_send_file') {
    const files = Array.isArray(chatState.lastTurnArtifacts?.files)
      ? chatState.lastTurnArtifacts.files
      : [];
    const idx = Number(arg);
    if (!Number.isInteger(idx) || idx < 0 || idx >= files.length) {
      return toastCardResponse('error', '未找到对应的修改文件索引');
    }
    const targetFile = files[idx];
    const baseName = path.basename(targetFile);
    if (isSensitiveFilePath(targetFile)) {
      return toastCardResponse(
        'warning',
        `🔒 出于隐私与安全保护，拒绝外发敏感文件：${baseName}`,
      );
    }
    try {
      if (!fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
        return toastCardResponse('error', `文件不存在或不是普通文件：${baseName}`);
      }
    } catch (err) {
      return toastCardResponse('error', `无法读取文件：${err?.message || err}`);
    }
    const receiveId = targetChatId || openId;
    const receiveIdType = targetChatId ? 'chat_id' : 'open_id';
    Promise.resolve()
      .then(() =>
        sendLocalMedia(client, {
          receiveId,
          receiveIdType,
          filePath: targetFile,
          replyToMessageId: threadRootId,
          replyInThread: Boolean(threadRootId),
        }),
      )
      .catch((err) => {
        console.error('[feishu-remote] async turn_send_file error:', err?.message || err);
        const errCard = buildCard({
          title: '❌ 文件发送失败',
          template: 'red',
          markdown: `发送文件 \`${baseName}\` 失败：${err?.message || err}`,
        });
        void sendToTarget(errCard).catch((notifyErr) => {
          console.error('[feishu-remote] async turn_send_file error-card fallback failed:', notifyErr?.message || notifyErr);
        });
      });
    return toastCardResponse('info', `⏳ 正在发送：${baseName}`);
  }

  if (cmd === 'approval_decide') {
    const approvalId = arg.trim();
    const decision = String(value?.decision || '').trim().toLowerCase();
    if (!approvalId || (decision !== 'allow' && decision !== 'deny')) {
      return toastCardResponse('error', '无效的审批参数');
    }
    const request = readApprovalRequest(approvalId);
    if (!request) {
      return toastCardResponse('error', '审批请求不存在或已过期清理');
    }
    const timeoutMs = Math.max(15, Math.min(160, Number(request.timeoutSeconds || 120))) * 1000;
    const isPastDeadline = Number(request.createdAt || 0) > 0 && Date.now() > Number(request.createdAt) + timeoutMs;
    if (isPastDeadline) {
      const expClaim = tryWriteApprovalDecisionExclusive(approvalId, {
        decision: 'deny',
        decidedBy: '',
        expired: true,
      });
      const resolved = expClaim.written ? expClaim.record : expClaim.existing;
      if (resolved && !resolved.expired) {
        const card = buildApprovalCard({
          request,
          status: resolved.decision === 'allow' ? 'allowed' : 'denied',
          decidedBy: resolved.decidedBy,
        });
        return toastCardResponse('info', '该审批已处理过', card);
      }
      return toastCardResponse(
        'warning',
        '⏱️ 该审批请求已超时自动拒绝',
        buildApprovalCard({ request, status: 'expired' }),
      );
    }

    const claim = tryWriteApprovalDecisionExclusive(approvalId, { decision, decidedBy: openId });
    if (!claim.written) {
      const existing = claim.existing;
      if (existing?.expired) {
        return toastCardResponse(
          'warning',
          '⏱️ 该审批刚刚已超时自动拒绝',
          buildApprovalCard({ request, status: 'expired' }),
        );
      }
      const card = buildApprovalCard({
        request,
        status: existing?.decision === 'allow' ? 'allowed' : 'denied',
        decidedBy: existing?.decidedBy || '',
      });
      return toastCardResponse('info', '该审批已处理过', card);
    }

    const card = buildApprovalCard({
      request,
      status: decision === 'allow' ? 'allowed' : 'denied',
      decidedBy: openId,
    });
    return toastCardResponse(
      decision === 'allow' ? 'success' : 'warning',
      decision === 'allow' ? '✅ 已批准本次高危命令执行' : '❌ 已拒绝本次高危命令',
      card,
    );
  }

  if (cmd === 'ask_pick') {
    const askId = arg.trim();
    const qIdx = Number(value?.q);
    const optIdx = Number(value?.o);
    if (!askId || !Number.isInteger(qIdx) || !Number.isInteger(optIdx)) {
      return toastCardResponse('error', '无效的选项参数');
    }
    const request = readAskRequest(askId);
    if (!request) {
      return toastCardResponse('error', '该选项请求不存在或已过期清理');
    }
    const expiredRes = checkAskExpiryResponse(askId, request);
    if (expiredRes) return expiredRes;

    const updatedReq = toggleAskSelection(askId, qIdx, optIdx);
    if (!updatedReq) {
      return toastCardResponse('error', '更新选项失败，请重试或改用文字回复');
    }

    if (value?.submit) {
      const resolved = resolveSelectedAnswers(updatedReq);
      if (!resolved.complete) {
        return toastCardResponse(
          'warning',
          `请先完成第 ${resolved.missingIndex + 1} 题的选择`,
          buildAskQuestionCard({ request: updatedReq, status: 'pending' }),
        );
      }
      const claim = tryWriteAskDecisionExclusive(askId, {
        status: 'answered',
        answers: resolved.answers,
        decidedBy: openId,
      });
      if (!claim.written) {
        return renderResolvedAskResponse(updatedReq, claim.existing);
      }
      return toastCardResponse(
        'success',
        '✅ 已提交你的选择，正在继续执行',
        buildAskQuestionCard({
          request: updatedReq,
          status: 'answered',
          answers: resolved.answers,
          decidedBy: openId,
        }),
      );
    }

    const chosenLabel = updatedReq.questions?.[qIdx]?.options?.[optIdx] || '';
    const isNowSelected = Array.isArray(updatedReq.selected?.[String(qIdx)]) &&
      updatedReq.selected[String(qIdx)].includes(optIdx);
    return toastCardResponse(
      'info',
      isNowSelected ? `已勾选：${chosenLabel.slice(0, 18)}` : `已取消：${chosenLabel.slice(0, 18)}`,
      buildAskQuestionCard({ request: updatedReq, status: 'pending' }),
    );
  }

  if (cmd === 'ask_submit') {
    const askId = arg.trim();
    if (!askId) {
      return toastCardResponse('error', '无效的提交参数');
    }
    const request = readAskRequest(askId);
    if (!request) {
      return toastCardResponse('error', '该选项请求不存在或已过期清理');
    }
    const expiredRes = checkAskExpiryResponse(askId, request);
    if (expiredRes) return expiredRes;

    const resolved = resolveSelectedAnswers(request);
    if (!resolved.complete) {
      return toastCardResponse(
        'warning',
        `请先完成第 ${resolved.missingIndex + 1} 题的选择`,
        buildAskQuestionCard({ request, status: 'pending' }),
      );
    }
    const claim = tryWriteAskDecisionExclusive(askId, {
      status: 'answered',
      answers: resolved.answers,
      decidedBy: openId,
    });
    if (!claim.written) {
      return renderResolvedAskResponse(request, claim.existing);
    }
    return toastCardResponse(
      'success',
      '✅ 已提交全部选择，正在继续执行',
      buildAskQuestionCard({
        request,
        status: 'answered',
        answers: resolved.answers,
        decidedBy: openId,
      }),
    );
  }

  if (cmd === 'ask_cancel') {
    const askId = arg.trim();
    if (!askId) {
      return toastCardResponse('error', '无效的取消参数');
    }
    const request = readAskRequest(askId);
    if (!request) {
      return toastCardResponse('error', '该选项请求不存在或已过期清理');
    }
    const expiredRes = checkAskExpiryResponse(askId, request);
    if (expiredRes) return expiredRes;

    const claim = tryWriteAskDecisionExclusive(askId, {
      status: 'cancelled',
      answers: [],
      decidedBy: openId,
    });
    if (!claim.written) {
      return renderResolvedAskResponse(request, claim.existing);
    }
    return toastCardResponse(
      'info',
      '💬 已切换为文字回复',
      buildAskQuestionCard({ request, status: 'cancelled' }),
    );
  }

  if (cmd === 'guard_toggle') {
    const requested = arg.trim().toLowerCase();
    const currentlyEnabled = resolveRiskyApprovalEnabled(config);
    const nextEnabled = requested === 'on'
      ? true
      : requested === 'off'
        ? false
        : !currentlyEnabled;
    updateConfig((c) => {
      c.security.riskyCommandApproval = nextEnabled ? 'on' : 'off';
    });
    config.security.riskyCommandApproval = nextEnabled ? 'on' : 'off';
    return toastCardResponse(
      nextEnabled ? 'success' : 'warning',
      nextEnabled ? '🛡️ 已开启高危命令飞书审批' : '⚪ 已关闭高危命令飞书审批',
      inplace
        ? value?.fromSystem
          ? buildSystemSettingsCard({
              config,
              chatState: actionCtx.chatState,
              isRunning: actionCtx.anyBusy?.() || false,
              uptimeText: formatUptime(Date.now() - (actionCtx.startedAt || Date.now())),
              pluginVersion: getLocalPluginVersionLabel(),
            })
          : value?.board === 'goal'
            ? buildGoalBoardCard({
                chatState: actionCtx.chatState,
                config,
                isRunning: Boolean(actionCtx.isRunning),
              })
            : renderPanel()
        : null,
    );
  }

  return null;
}
