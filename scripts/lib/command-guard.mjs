import fs from 'node:fs';
import path from 'node:path';
import { ensureConfigDir, getApprovalsDir, getConfigDir } from './config.mjs';
import { createFileDecisionStore, expandHomePath } from './io-utils.mjs';
import { buildCard, sanitizeForFeishuMarkdown } from './card-primitives.mjs';
import { classifyCommandRisk, extractApplyPatchPaths } from './command-risk.mjs';
import { isSensitiveFilePath } from './security.mjs';

export { classifyCommandRisk, extractApplyPatchPaths };

const approvalStore = createFileDecisionStore({
  prefix: 'apr',
  idRe: /^apr-[a-z0-9-]+$/i,
  label: 'approval request',
  getDir: getApprovalsDir,
  ensureDir: ensureConfigDir,
  swallowInvalidId: true,
  isValidDecision: (p) => p?.decision === 'allow' || p?.decision === 'deny',
  makeDecision: (cleanId, { decision, decidedBy = '', expired = false } = {}) => {
    const norm = String(decision || '').trim().toLowerCase();
    if (norm !== 'allow' && norm !== 'deny') throw new Error(`Invalid approval decision: ${decision}`);
    return { id: cleanId, decision: norm, decidedBy: String(decidedBy || ''), expired: Boolean(expired), decidedAt: Date.now() };
  },
  formatDecision: (r) => ({ decided: !r.expired, timedOut: Boolean(r.expired), decision: r.decision, decidedBy: r.decidedBy || '' }),
  makeExpiredOpts: () => ({ decision: 'deny', decidedBy: '', expired: true }),
  makeExpiredOutcome: () => ({ decided: false, timedOut: true, decision: 'deny', decidedBy: '' }),
  defaultTimeoutMs: 120_000,
});

export function classifyWritePathRisk(filePath, { baseCwd = '' } = {}) {
  const raw = String(filePath || '').trim();
  if (!raw) return { risky: false, level: 'safe', rule: '', summary: '' };
  const normalized = path.normalize(expandHomePath(raw, baseCwd)).replace(/\\/g, '/').toLowerCase();
  let cfgDirNorm = '';
  try { cfgDirNorm = path.normalize(path.resolve(getConfigDir())).replace(/\\/g, '/').toLowerCase(); } catch {}
  if (isSensitiveFilePath(raw, { baseCwd }) || (cfgDirNorm && (normalized === cfgDirNorm || normalized.startsWith(`${cfgDirNorm}/`))) || /\/(?:\.config\/antigravity-feishu|\.ssh|\.aws|\.gnupg)\//.test(normalized)) {
    return { risky: true, level: 'critical', rule: 'sensitive-file-write', summary: '改写插件运行时配置/状态目录或本机敏感密钥目录' };
  }
  return { risky: false, level: 'safe', rule: '', summary: '' };
}

export const getApprovalPaths = (id) => approvalStore.getPaths(id);
export function createApprovalRequest({ commandLine, cwd = '', risk, chatId = '', openId = '', sessionKey = '', threadRootId = '', timeoutSeconds = 120 }) {
  return approvalStore.writeRequest({
    id: approvalStore.newId(), commandLine: String(commandLine || ''), cwd: String(cwd || ''), risk: risk || classifyCommandRisk(commandLine),
    chatId: String(chatId || ''), openId: String(openId || ''), sessionKey: String(sessionKey || ''), threadRootId: String(threadRootId || ''),
    messageId: '', timeoutSeconds: Math.max(15, Math.min(160, Number(timeoutSeconds) || 120)), createdAt: Date.now(),
  });
}
export const readApprovalRequest = (id) => approvalStore.readRequest(id);
export const updateApprovalRequestMeta = (id, patch = {}) => approvalStore.updateRequestMeta(id, patch);
export const writeApprovalDecision = (id, opts) => approvalStore.writeDecision(id, opts);
export const tryWriteApprovalDecisionExclusive = (id, opts) => approvalStore.tryWriteDecisionExclusive(id, opts);
export const readApprovalDecision = (id) => approvalStore.readDecision(id);
export const waitForApprovalDecision = (id, opts) => approvalStore.waitForDecision(id, opts);

export function cleanupStaleApprovals(maxAgeMs = 3600_000) {
  let removed = 0;
  try {
    const dir = getApprovalsDir(), cutoff = Date.now() - Math.max(60_000, Number(maxAgeMs) || 3600_000);
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isFile() || (!e.name.endsWith('.req.json') && !e.name.endsWith('.res.json') && !e.name.endsWith('.sock') && !(e.name.startsWith('ask-') && e.name.endsWith('.lock')))) continue;
      const abs = path.join(dir, e.name);
      try { if (fs.statSync(abs).mtimeMs < cutoff) { fs.rmSync(abs, { force: true }); removed += 1; } } catch {}
    }
  } catch {}
  return removed;
}

function buildDecisionCard({ request, status = 'pending', decidedBy = '', isAcp = false }) {
  const timeoutSec = Number(request?.timeoutSeconds || 120), esc = (s) => String(s || '').replace(/```/g, '\\`\\`\\`');
  const lines = isAcp
    ? [`- **请求工具**：\`${sanitizeForFeishuMarkdown(request?.toolName || 'tool')}\`（模式 \`${sanitizeForFeishuMarkdown(request?.mode || 'auto')}\`）`, `- **执行目录**：\`${request?.cwd || '-'}\``, '', '**待授权操作：**', '```text', esc(request?.summary || request?.title || request?.toolName), '```']
    : [`- **风险类型**：${sanitizeForFeishuMarkdown(request?.risk?.summary || '检测到高危 Shell 命令')}（\`${request?.risk?.rule || 'high-risk'}\`）`, `- **执行目录**：\`${request?.cwd || '-'}\``, '', '**待执行命令：**', '```bash', esc(request?.commandLine), '```'];
  const by = decidedBy ? `（操作人 \`${decidedBy.slice(0, 12)}\`）` : '';
  if (status === 'allowed') return buildCard({ title: isAcp ? '✅ 已授权工具调用' : '✅ 已批准高危命令', template: 'green', markdown: [...lines, '', isAcp ? `✅ **已授权继续执行**${by}` : `✅ **已批准本次执行**${by}`].join('\n') });
  if (status === 'denied') return buildCard({ title: isAcp ? '❌ 已拒绝工具调用' : '❌ 已拒绝高危命令', template: 'grey', markdown: [...lines, '', isAcp ? `❌ **已拒绝授权**${by}` : `❌ **已拒绝执行**${by}`].join('\n') });
  if (status === 'expired') return buildCard({ title: isAcp ? '⏱️ 工具授权请求已超时' : '⏱️ 高危命令审批已超时（已自动拒绝）', template: 'grey', markdown: [...lines, '', `⏱️ **${isAcp ? '授权' : '审批'}超时（${timeoutSec}s）**：已自动拒绝执行（Fail-Closed）。`].join('\n') });
  const t = request?.threadRootId ? { threadRootId: request.threadRootId } : {}, cmd = isAcp ? 'acp_perm_decide' : 'approval_decide';
  return buildCard({
    title: isAcp ? '🔐 Antigravity 实时权限确认' : '🛡️ 高危命令审批请求',
    template: isAcp ? 'orange' : (request?.risk?.level === 'critical' ? 'red' : 'orange'),
    markdown: [...lines, '', `⏱️ 请在 **${timeoutSec} 秒** 内确认是否允许本次${isAcp ? '工具调用' : '执行'}；超时将自动拒绝。`].join('\n'),
    buttonRows: [[{ label: '✅ 允许本次执行', type: 'primary', value: { cmd, arg: request?.id || '', decision: 'allow', ...t } }, { label: isAcp ? '❌ 拒绝' : '❌ 拒绝执行', type: 'danger', value: { cmd, arg: request?.id || '', decision: 'deny', ...t } }]],
    footer: isAcp ? '⚡ ACP 零轮询原生审批 · 切换 /mode full 可跳过普通权限确认' : '发送 /guard off 可关闭此高危命令审批拦截',
  });
}

export const buildApprovalCard = (opts = {}) => buildDecisionCard({ ...opts, isAcp: false });
export const buildAcpPermissionCard = (opts = {}) => buildDecisionCard({ ...opts, isAcp: true });
