import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureConfigDir, getApprovalsDir, getConfigDir } from './config.mjs';
import { expandHomePath, pollForDecision, readJsonSafe, writeExclusiveJson, writePrivateJsonAtomic } from './io-utils.mjs';
import { buildCard, sanitizeForFeishuMarkdown } from './card-primitives.mjs';
import { classifyCommandRisk, extractApplyPatchPaths } from './command-risk.mjs';
import { isSensitiveFilePath } from './security.mjs';

export { classifyCommandRisk, extractApplyPatchPaths };

const APPROVAL_ID_RE = /^apr-[a-z0-9-]+$/i;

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

const assertValidApprovalId = (id) => { const c = String(id || '').trim(); if (!APPROVAL_ID_RE.test(c)) throw new Error(`Invalid approval request id: ${id}`); return c; };
export function getApprovalPaths(id) {
  const cleanId = assertValidApprovalId(id), dir = getApprovalsDir();
  return { reqPath: path.join(dir, `${cleanId}.req.json`), resPath: path.join(dir, `${cleanId}.res.json`) };
}

export function createApprovalRequest({ commandLine, cwd = '', risk, chatId = '', openId = '', sessionKey = '', threadRootId = '', timeoutSeconds = 120 }) {
  const id = `apr-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const req = { id, commandLine: String(commandLine || ''), cwd: String(cwd || ''), risk: risk || classifyCommandRisk(commandLine), chatId: String(chatId || ''), openId: String(openId || ''), sessionKey: String(sessionKey || ''), threadRootId: String(threadRootId || ''), messageId: '', timeoutSeconds: Math.max(15, Math.min(160, Number(timeoutSeconds) || 120)), createdAt: Date.now() };
  writePrivateJsonAtomic(getApprovalPaths(id).reqPath, req);
  return req;
}

export function readApprovalRequest(id) {
  try { const p = readJsonSafe(getApprovalPaths(id).reqPath, null); return p && typeof p === 'object' ? p : null; } catch { return null; }
}

export function updateApprovalRequestMeta(id, patch = {}) {
  const existing = readApprovalRequest(id);
  if (!existing) return null;
  const updated = { ...existing, ...patch };
  writePrivateJsonAtomic(getApprovalPaths(id).reqPath, updated);
  return updated;
}

function makeDecisionRecord(id, { decision, decidedBy = '', expired = false } = {}) {
  const norm = String(decision || '').trim().toLowerCase();
  if (norm !== 'allow' && norm !== 'deny') throw new Error(`Invalid approval decision: ${decision}`);
  return { id: assertValidApprovalId(id), decision: norm, decidedBy: String(decidedBy || ''), expired: Boolean(expired), decidedAt: Date.now() };
}

export function writeApprovalDecision(id, opts) {
  const rec = makeDecisionRecord(id, opts);
  writePrivateJsonAtomic(getApprovalPaths(id).resPath, rec);
  return rec;
}

export function tryWriteApprovalDecisionExclusive(id, opts) {
  const rec = makeDecisionRecord(id, opts);
  ensureConfigDir();
  const res = writeExclusiveJson(getApprovalPaths(id).resPath, rec);
  return res?.written ? { written: true, record: rec, existing: null } : { written: false, record: null, existing: readApprovalDecision(id) };
}

export function readApprovalDecision(id) {
  try { const p = readJsonSafe(getApprovalPaths(id).resPath, null); return p && (p.decision === 'allow' || p.decision === 'deny') ? p : null; } catch { return null; }
}

export async function waitForApprovalDecision(id, { timeoutMs = 120_000, pollMs = 300 } = {}) {
  const { resPath } = getApprovalPaths(id);
  const fmt = (r) => ({ decided: !r.expired, timedOut: Boolean(r.expired), decision: r.decision, decidedBy: r.decidedBy || '' });
  const readDirect = () => { const p = readJsonSafe(resPath, null); return p && (p.decision === 'allow' || p.decision === 'deny') ? fmt(p) : null; };
  return pollForDecision(
    path.dirname(resPath), path.basename(resPath), readDirect,
    () => { const c = tryWriteApprovalDecisionExclusive(id, { decision: 'deny', decidedBy: '', expired: true }); return !c.written && c.existing ? fmt(c.existing) : { decided: false, timedOut: true, decision: 'deny', decidedBy: '' }; },
    { timeoutMs: Math.max(50, Number(timeoutMs) || 120_000), pollMs: Math.max(30, Math.min(1000, Number(pollMs) || 300)) },
  );
}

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
