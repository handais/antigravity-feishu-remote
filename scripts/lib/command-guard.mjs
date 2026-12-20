import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ensureConfigDir, getApprovalsDir, getConfigDir } from './config.mjs';
import { expandHomePath, pollForDecision, readJsonSafe, writeExclusiveJson, writePrivateJsonAtomic } from './io-utils.mjs';
import { buildCard, sanitizeForFeishuMarkdown } from './card-primitives.mjs';
import { isSensitiveFilePath } from './security.mjs';

const APPROVAL_ID_RE = /^apr-[a-z0-9-]+$/i;
const QUOTED_ARG = '(?:"[^"\\n]*"|\'[^\'\\n]*\'|\\S+)';
const GIT_GLOBAL_FLAGS = `(?:\\s+(?:-C\\s+${QUOTED_ARG}|-c\\s+${QUOTED_ARG}|--git-dir(?:=${QUOTED_ARG}|\\s+${QUOTED_ARG})|--work-tree(?:=${QUOTED_ARG}|\\s+${QUOTED_ARG})|--no-pager))*`;
const WRAPPERS = '(?:(?:command|env(?:\\s+(?:-[a-zA-Z]+(?:\\s+\\S+)?|--))*|nohup|time|nice(?:\\s+-n\\s+-?\\d+)?|timeout(?:\\s+(?:--?[a-zA-Z0-9_-]+(?:=\\S+)?))*\\s+\\S+|stdbuf(?:\\s+(?:-[ioe]\\s+\\S+|--?[a-zA-Z0-9_-]+(?:=\\S+)?))*)\\s+)*';
const BOUNDARY = `(?:^|(?:[;&|(\`{\\n]|\\b(?:then|do|else|elif)\\b|!)\\s*)(?:[A-Za-z_]\\w*=[^\\s]*\\s+)*${WRAPPERS}`;
const OPT_FLAGS = '(?:\\s+--?[a-zA-Z0-9_-]+(?:=\\S+)?)*';

const RISKY_COMMAND_RULES = [
  { rule: 'recursive-delete', level: 'critical', summary: '递归强制删除文件/目录 (rm -rf / rmdir /s / del /s / Remove-Item -Recurse)', pattern: new RegExp(`${BOUNDARY}(?:(?:\\/(?:usr\\/)?bin\\/)?\\\\?rm\\s+(?:[^\\n]*\\s)?(?:-[^\\s]*r[^\\s]*f|-[^\\s]*f[^\\s]*r|--recursive\\b|-r\\b[^\\n]*\\s-f\\b|-f\\b[^\\n]*\\s-r\\b|-[^\\s]*[rR](?:\\s|$))|(?:cmd\\s+\\/c\\s+)?rmdir\\s+\\/s\\b|rd\\s+\\/s\\b|del\\s+(?:[^\\n]*\\s)?\\/[sfq]\\b|remove-item\\b[^\\n]*-recurse|find\\b[^\\n]*\\s-delete(?:\\s|$))`, 'i') },
  { rule: 'git-force-push', level: 'critical', summary: 'Git 强制推送或删除远端分支 (git push --force / -f / +branch / --delete / :branch)', pattern: new RegExp(`${BOUNDARY}(?:\\/\\S*\\/)?\\\\?git${GIT_GLOBAL_FLAGS}\\s+push\\b[^\\n]*(?:--force(?:-with-lease)?|\\s-f(?:\\s|$)|\\s-d(?:\\s|$)|\\s--delete\\b|\\s\\+[a-zA-Z0-9._/-]+(?::[a-zA-Z0-9._/-]+)?(?:\\s|$)|\\s:[a-zA-Z0-9._/-]+(?:\\s|$))`, 'i') },
  { rule: 'git-destructive-reset', level: 'high', summary: 'Git 破坏性重置或清理工作区 (reset --hard / clean -f / branch -D)', pattern: new RegExp(`${BOUNDARY}(?:\\/\\S*\\/)?\\\\?git${GIT_GLOBAL_FLAGS}\\s+(?:reset\\s+--hard|clean\\s+-[^\\n]*f|checkout\\s+--\\s+\\.|branch\\s+-D\\b)`, 'i') },
  { rule: 'privilege-escalation', level: 'high', summary: '使用提权命令 (sudo)', pattern: new RegExp(`${BOUNDARY}(?:\\/(?:usr\\/)?bin\\/)?\\\\?sudo\\b`, 'i') },
  { rule: 'system-mutation', level: 'critical', summary: '系统级磁盘、服务、权限或进程强杀操作', pattern: new RegExp(`${BOUNDARY}(?:\\/(?:usr\\/)?(?:s?bin)\\/)?\\\\?(?:mkfs(?:\\.\\w+)?|dd\\s+if=|diskutil\\s+(?:erase|unmount|partition)|shutdown\\b|reboot\\b|launchctl\\s+(?:unload|remove|bootout)|chmod\\s+-R\\s+777\\b|chown\\s+-R\\b|killall\\b|pkill\\s+-9\\b)`, 'i') },
  { rule: 'pipe-to-shell', level: 'high', summary: '远程脚本直接交由 Shell / 解释器执行 (curl/wget/irm | sh/python/node/iex)', pattern: new RegExp(`(?:(?:\\\\?(?:curl|wget))\\b[^\\n|]*\\|\\s*${WRAPPERS}(?:\\/(?:usr\\/(?:local\\/)?)?bin\\/)?\\\\?(?:(?:ba|z|da)?sh|python\\d*|node|perl|ruby)\\b|(?:(?:ba|z)?sh)\\s+<\\(\\s*(?:curl|wget)\\b|\\b(?:irm|invoke-restmethod|iwr|invoke-webrequest)\\b[^\\n|]*\\|\\s*(?:iex|invoke-expression)\\b)`, 'i') },
  { rule: 'shell-wrapper-or-eval', level: 'critical', summary: '通过子 Shell / eval / xargs / 解释器内联执行高危操作', pattern: new RegExp(`(?:(?:(?:ba|z|da)?sh)\\s+-[a-zA-Z]*c\\s+[\\s\\S]*(?:\\brm\\s+-[^\\s]*r|\\bsudo\\b|\\bmkfs\\b|\\bdd\\s+if=|\\bgit\\s+push\\b[^\\n]*--force)|\\b(?:eval|xargs)\\b[\\s\\S]*(?:\\brm\\s+-[^\\s]*r|\\bsudo\\b|\\bmkfs\\b|\\bdd\\s+if=)|\\bfind\\b[^\\n]*-exec\\b[^\\n]*\\brm\\s+-[^\\s]*r|\\bpython\\d*${OPT_FLAGS}\\s+-[a-zA-Z]*c\\b[\\s\\S]*(?:rmtree|unlink|os\\.remove|os\\.system|popen)|\\bnode${OPT_FLAGS}\\s+(?:-e|--eval)\\b[\\s\\S]*(?:rmSync|unlinkSync|execSync|spawnSync|\\bfs\\.(?:promises\\.)?rm\\b|\\bexec\\s*\\())`, 'i') },
  { rule: 'sensitive-overwrite', level: 'critical', summary: '重定向或改写系统目录、SSH 密钥、云凭证或插件配置目录', pattern: /(?:(?:>{1,2}\s*|\b(?:tee(?:\s+-[a-zA-Z]+)*|cp|mv|install|ln(?:\s+-[a-zA-Z]+)*|rm(?:\s+-[a-zA-Z]+)*|unlink|truncate(?:\s+-[a-zA-Z]+\s+\S+)*|sed\s+-i(?:\s+\S+)*)\b[^\n]*\s)(?:["'])?(?:\/etc\/|\/System\/|\/dev\/(?!null\b)|(?:~|\$HOME|\$\{HOME\}|(?:\/Users|\/home)\/[^/\s"']+)\/(?:\.ssh\/|\.aws\/|\.gnupg\/|\.gemini\/|\.config\/(?:antigravity-feishu|gcloud)\/|\.npmrc\b|\.netrc\b|\.kube\/config\b|\.git-credentials\b|\.docker\/config\.json\b)))/i },
];

// De-obfuscate quote-spliced command heads like "rm", ''rm, r'm', g"i"t without stripping quotes inside arguments
function deobfuscateCommandHeads(cmd) {
  return cmd.replace(/(^|(?:[;&|(`\n{]|\b(?:then|do|else|elif)\b|!)\s*)((?:[A-Za-z_\/\\]|'[^'\s]*'|"[^"\s]*")+)(?=\s|$)/g, (_, pre, tok) => {
    const clean = tok.replace(/['"]/g, '');
    return clean !== tok && /^[A-Za-z0-9_./\\-]+$/.test(clean) ? `${pre}${clean}` : `${pre}${tok}`;
  });
}

export function extractApplyPatchPaths(patchText) {
  const out = [];
  for (const m of String(patchText || '').matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$|^\*\*\*\s+Move\s+to:\s*(.+)$/gm)) {
    const p = String(m[1] || m[2] || '').trim();
    if (p) out.push(p);
  }
  return out;
}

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

export function classifyCommandRisk(commandLine) {
  const cmd = String(commandLine || '').trim();
  if (!cmd) return { risky: false, level: 'safe', rule: '', summary: '' };
  const deobf = deobfuscateCommandHeads(cmd);
  for (const item of RISKY_COMMAND_RULES) {
    if (item.pattern.test(cmd) || (deobf !== cmd && item.pattern.test(deobf))) {
      return { risky: true, level: item.level, rule: item.rule, summary: item.summary };
    }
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
