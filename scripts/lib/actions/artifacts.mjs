import fs from 'node:fs';
import path from 'node:path';
import { resolveRiskyApprovalEnabled, updateConfig } from '../config.mjs';
import { filterSensitiveGitDiff, isSensitiveFilePath } from '../security.mjs';
import { buildCard, buildSystemSettingsCard, chunkButtons, sendLocalMedia } from '../feishu-api.mjs';
import { buildGoalBoardCard } from '../command-boards.mjs';
import { collectTurnDiffAsync, formatUptime, respondCardOrSend, toastCardResponse } from '../bridge-helpers.mjs';
import { getLocalPluginVersionLabel } from '../plugin-update.mjs';
import { buildAcpPermissionCard, buildApprovalCard, readApprovalRequest, tryWriteApprovalDecisionExclusive } from '../command-guard.mjs';
import { buildAskQuestionCard, readAskDecision, readAskRequest, resolveSelectedAnswers, toggleAskSelection, tryWriteAskDecisionExclusive } from '../ask-question-bridge.mjs';

export { isSensitiveFilePath };

const clampFileBtn = (f, max = 16) => { const b = path.basename(String(f || '')); if (b.length <= max) return b; const ext = path.extname(b); return ext && ext.length <= 6 && max - ext.length - 1 >= 4 ? `${b.slice(0, max - ext.length - 1)}…${ext}` : `${b.slice(0, max - 1)}…`; };
const renderResolvedAsk = (req, rec) => { const st = String(rec?.status || 'expired'); return st === 'answered' ? toastCardResponse('info', '该选择题已提交过', buildAskQuestionCard({ request: req, status: 'answered', answers: rec?.answers, decidedBy: rec?.decidedBy || '' })) : st === 'cancelled' ? toastCardResponse('info', '已切换为文字回复', buildAskQuestionCard({ request: req, status: 'cancelled' })) : toastCardResponse('warning', '⏱️ 该选项等待已超时', buildAskQuestionCard({ request: req, status: 'expired' })); };
function checkAskExpiry(askId, req) {
  const ex = readAskDecision(askId); if (ex) return renderResolvedAsk(req, ex);
  if (!(Number(req.createdAt || 0) > 0 && Date.now() > Number(req.createdAt) + Math.max(30, Math.min(280, Number(req.timeoutSeconds || 240))) * 1000)) return null;
  const c = tryWriteAskDecisionExclusive(askId, { status: 'expired', answers: [], decidedBy: '' }), r = c.written ? c.record : c.existing;
  return r && r.status !== 'expired' ? renderResolvedAsk(req, r) : toastCardResponse('warning', '⏱️ 该选项等待已超时', buildAskQuestionCard({ request: req, status: 'expired' }));
}
function commitAsk(askId, req, openId) {
  const res = resolveSelectedAnswers(req); if (!res.complete) return toastCardResponse('warning', `请先完成第 ${res.missingIndex + 1} 题的选择`, buildAskQuestionCard({ request: req, status: 'pending' }));
  const c = tryWriteAskDecisionExclusive(askId, { status: 'answered', answers: res.answers, decidedBy: openId });
  return !c.written ? renderResolvedAsk(req, c.existing) : toastCardResponse('success', '✅ 已提交你的选择，正在继续执行', buildAskQuestionCard({ request: req, status: 'answered', answers: res.answers, decidedBy: openId }));
}

export async function handleArtifactAction(actionCtx) {
  const { client, config, chatState, openId, targetChatId, threadRootId, value, cmd, arg, inplace, sendToTarget, renderPanel } = actionCtx;
  if (cmd === 'turn_diff') {
    const run = async () => {
      const art = chatState.lastTurnArtifacts, cwd = art?.cwd || chatState.cwd, files = Array.isArray(art?.files) ? art.files : [];
      const safeFiles = files.filter((f) => !isSensitiveFilePath(f, { baseCwd: cwd })), sensitive = files.filter((f) => isSensitiveFilePath(f, { baseCwd: cwd }));
      const diffInfo = files.length && !safeFiles.length ? { isRepo: false, stat: '', diff: '', truncated: false, untrackedFiles: [], existingFiles: [] } : await collectTurnDiffAsync(cwd, safeFiles);
      if (diffInfo.diff) { const f = filterSensitiveGitDiff(diffInfo.diff, { cwd }); diffInfo.diff = f.diff; for (const sf of f.skippedFiles) if (!sensitive.includes(sf)) sensitive.push(sf); }
      if (Array.isArray(diffInfo.untrackedFiles)) { for (const uf of diffInfo.untrackedFiles) if (isSensitiveFilePath(uf, { baseCwd: cwd }) && !sensitive.includes(uf)) sensitive.push(uf); diffInfo.untrackedFiles = diffInfo.untrackedFiles.filter((f) => !isSensitiveFilePath(f, { baseCwd: cwd })); }
      const esc = (s) => String(s || '').replace(/```/g, '\\`\\`\\`');
      const lines = [`- **工作目录**：\`${cwd}\``, files.length && `- **本轮触及文件（${files.length}）**：${files.map((f) => `\`${path.basename(f)}\``).join('、')}`, sensitive.length && `> 🔒 出于隐私保护，已自动跳过 ${sensitive.length} 个敏感文件的明文 Diff：${sensitive.map((f) => `\`${path.basename(f)}\``).join('、')}`].filter(Boolean);
      if (diffInfo.isRepo) {
        if (diffInfo.stat) lines.push('', '**变更统计：**', '```text', esc(diffInfo.stat), '```');
        if (diffInfo.diff) lines.push('', '**Git Diff：**', '```diff', esc(diffInfo.diff), '```');
        else if (diffInfo.untrackedFiles.length) lines.push('', '**新增未跟踪文件：**', ...diffInfo.untrackedFiles.map((f) => `- \`${f}\``));
        else lines.push('', '_当前无未提交的 Git diff（可能已提交或仅新建了未跟踪文件）。_');
      } else if (diffInfo.existingFiles.length) lines.push('', '**本地文件状态（非 Git 仓库）：**', ...diffInfo.existingFiles.map((f) => `- \`${f.path}\`（${(f.sizeBytes / 1024).toFixed(1)} KB）`));
      else if (!sensitive.length) lines.push('', '_暂未记录本轮文件改动。_');
      const btns = [...(files.length === 1 ? [{ label: `📥 发到聊天：${clampFileBtn(files[0])}`, type: 'primary', value: { cmd: 'turn_send_file', arg: '0' } }] : files.length > 1 ? [{ label: `📄 查看改动文件(${files.length})`, type: 'primary', value: { cmd: 'turn_files', inplace: true } }] : []), { label: '💻 交回电脑', value: { cmd: 'handoff', inplace: true } }, { label: '⚙️ 控制面板', value: { cmd: 'panel', inplace: true } }];
      return respondCardOrSend({ inplace, sendToTarget, inplaceToast: '本轮文件改动', sendToast: '已发送本轮改动详情', errLabel: 'send turn_diff card', card: buildCard({ title: '🔍 本轮文件改动详情', template: diffInfo.diff || diffInfo.untrackedFiles.length ? 'wathet' : 'blue', markdown: lines.join('\n'), buttonRows: [btns] }) });
    };
    return typeof actionCtx.runWithinBudget === 'function' ? actionCtx.runWithinBudget('🔍 正在汇总本轮改动详情...', run) : run();
  }
  if (cmd === 'turn_files') {
    const files = Array.isArray(chatState.lastTurnArtifacts?.files) ? chatState.lastTurnArtifacts.files : []; if (!files.length) return toastCardResponse('info', '暂无本轮修改文件记录');
    const btns = files.slice(0, 8).map((f, i) => ({ label: `📥 发到聊天：${i + 1}. ${clampFileBtn(f, 14)}`, type: i === 0 ? 'primary' : 'default', value: { cmd: 'turn_send_file', arg: String(i) } }));
    return respondCardOrSend({ inplace, sendToTarget, inplaceToast: '本轮修改文件列表', sendToast: '已打开本轮修改文件列表', errLabel: 'send turn_files card', card: buildCard({ title: '📄 本轮改动文件列表', template: 'blue', markdown: [`共记录 **${files.length}** 个本轮修改文件，点击下方按钮即可直接回传到飞书：`, '', ...files.map((f, i) => `${i + 1}. \`${f}\``)].join('\n'), buttonRows: [...chunkButtons(btns, 2), [{ label: '🔍 看改动 Diff', value: { cmd: 'turn_diff', inplace: true } }, { label: '⚙️ 控制面板', value: { cmd: 'panel', inplace: true } }]] }) });
  }
  if (cmd === 'turn_send_file') {
    const files = Array.isArray(chatState.lastTurnArtifacts?.files) ? chatState.lastTurnArtifacts.files : [], idx = Number(arg); if (!Number.isInteger(idx) || idx < 0 || idx >= files.length) return toastCardResponse('error', '未找到对应的修改文件索引');
    const targetFile = files[idx], base = path.basename(targetFile);
    if (isSensitiveFilePath(targetFile)) return toastCardResponse('warning', `🔒 出于隐私与安全保护，拒绝外发敏感文件：${base}`);
    try { if (!fs.statSync(targetFile).isFile()) return toastCardResponse('error', `文件不存在或不是普通文件：${base}`); } catch (e) { return toastCardResponse('error', `无法读取文件：${e?.message || e}`); }
    Promise.resolve().then(() => sendLocalMedia(client, { receiveId: targetChatId || openId, receiveIdType: targetChatId ? 'chat_id' : 'open_id', filePath: targetFile, replyToMessageId: threadRootId, replyInThread: Boolean(threadRootId) })).catch((e) => { console.error('[feishu-remote] async turn_send_file error:', e?.message || e); void sendToTarget(buildCard({ title: '❌ 文件发送失败', template: 'red', markdown: `发送文件 \`${base}\` 失败：${e?.message || e}` })).catch(() => {}); });
    return toastCardResponse('info', `⏳ 正在发送：${base}`);
  }
  if (cmd === 'acp_perm_decide') {
    const permId = arg.trim(), decision = String(value?.decision || '').trim().toLowerCase(); if (!permId || (decision !== 'allow' && decision !== 'deny')) return toastCardResponse('error', '无效的权限确认参数');
    const res = actionCtx.runner?.resolveAcpPermission?.(permId, { decision, decidedBy: openId }); if (!res?.found) return toastCardResponse('warning', '该权限请求已过期或已处理');
    if (res.alreadyResolved) return toastCardResponse('info', '该权限请求已处理过', buildAcpPermissionCard({ request: res.request, status: res.decision === 'allow' ? 'allowed' : 'denied', decidedBy: res.decidedBy || openId }));
    return toastCardResponse(decision === 'allow' ? 'success' : 'warning', decision === 'allow' ? '✅ 已授权工具继续执行' : '❌ 已拒绝本次工具调用', buildAcpPermissionCard({ request: res.request, status: decision === 'allow' ? 'allowed' : 'denied', decidedBy: openId }));
  }
  if (cmd === 'approval_decide') {
    const id = arg.trim(), decision = String(value?.decision || '').trim().toLowerCase(); if (!id || (decision !== 'allow' && decision !== 'deny')) return toastCardResponse('error', '无效的审批参数');
    const req = readApprovalRequest(id); if (!req) return toastCardResponse('error', '审批请求不存在或已过期清理');
    const past = Number(req.createdAt || 0) > 0 && Date.now() > Number(req.createdAt) + Math.max(15, Math.min(160, Number(req.timeoutSeconds || 120))) * 1000;
    const claim = tryWriteApprovalDecisionExclusive(id, past ? { decision: 'deny', decidedBy: '', expired: true } : { decision, decidedBy: openId });
    if (!claim.written) { const ex = claim.existing; return ex?.expired ? toastCardResponse('warning', past ? '⏱️ 该审批请求已超时自动拒绝' : '⏱️ 该审批刚刚已超时自动拒绝', buildApprovalCard({ request: req, status: 'expired' })) : toastCardResponse('info', '该审批已处理过', buildApprovalCard({ request: req, status: ex?.decision === 'allow' ? 'allowed' : 'denied', decidedBy: ex?.decidedBy || '' })); }
    return past ? toastCardResponse('warning', '⏱️ 该审批请求已超时自动拒绝', buildApprovalCard({ request: req, status: 'expired' })) : toastCardResponse(decision === 'allow' ? 'success' : 'warning', decision === 'allow' ? '✅ 已批准本次高危命令执行' : '❌ 已拒绝本次高危命令', buildApprovalCard({ request: req, status: decision === 'allow' ? 'allowed' : 'denied', decidedBy: openId }));
  }
  if (cmd === 'ask_pick' || cmd === 'ask_submit' || cmd === 'ask_cancel') {
    const askId = arg.trim(); if (!askId) return toastCardResponse('error', '无效的选项参数');
    const req = readAskRequest(askId); if (!req) return toastCardResponse('error', '该选项请求不存在或已过期清理');
    const exp = checkAskExpiry(askId, req); if (exp) return exp;
    if (cmd === 'ask_cancel') { const c = tryWriteAskDecisionExclusive(askId, { status: 'cancelled', answers: [], decidedBy: openId }); return !c.written ? renderResolvedAsk(req, c.existing) : toastCardResponse('info', '💬 已切换为文字回复', buildAskQuestionCard({ request: req, status: 'cancelled' })); }
    if (cmd === 'ask_submit') return commitAsk(askId, req, openId);
    const qi = Number(value?.q), oi = Number(value?.o); if (!Number.isInteger(qi) || !Number.isInteger(oi)) return toastCardResponse('error', '无效的选项参数');
    const upd = toggleAskSelection(askId, qi, oi); if (!upd) return toastCardResponse('error', '更新选项失败，请重试或改用文字回复');
    if (value?.submit) return commitAsk(askId, upd, openId);
    const lbl = upd.questions?.[qi]?.options?.[oi] || '', sel = Array.isArray(upd.selected?.[String(qi)]) && upd.selected[String(qi)].includes(oi);
    return toastCardResponse('info', `${sel ? '已勾选' : '已取消'}：${lbl.slice(0, 18)}`, buildAskQuestionCard({ request: upd, status: 'pending' }));
  }
  if (cmd === 'guard_toggle') {
    const req = arg.trim().toLowerCase(), next = req === 'on' ? true : req === 'off' ? false : !resolveRiskyApprovalEnabled(config);
    updateConfig((c) => { c.security.riskyCommandApproval = next ? 'on' : 'off'; }); config.security.riskyCommandApproval = next ? 'on' : 'off';
    const card = !inplace ? null : value?.fromSystem ? buildSystemSettingsCard({ config, chatState, isRunning: actionCtx.anyBusy?.() || false, uptimeText: formatUptime(Date.now() - (actionCtx.startedAt || Date.now())), pluginVersion: getLocalPluginVersionLabel() }) : value?.board === 'goal' ? buildGoalBoardCard({ chatState, config, isRunning: Boolean(actionCtx.isRunning) }) : renderPanel();
    return toastCardResponse(next ? 'success' : 'warning', next ? '🛡️ 已开启高危命令飞书审批' : '⚪ 已关闭高危命令飞书审批', card);
  }
  return null;
}
