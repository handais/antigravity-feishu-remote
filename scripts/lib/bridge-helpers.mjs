import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { VALID_EFFORTS, VALID_MODES } from './agy-runner.mjs';
import { expandHomePath } from './io-utils.mjs';
import { buildCard, buildOpsCard, chunkButtons, replyCard, sanitizeForFeishuMarkdown, sendCard } from './feishu-api.mjs';
import { computePluginCodeHash, listBackupSnapshots } from './self-ops.mjs';

const execFileAsync = promisify(execFile);
export { expandHomePath };

export const normalizeTempMinutes = (raw, fb = 30) => { const n = Number(String(raw || '').trim().replace(/m(?:in)?$/i, '')); return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(240, Math.round(n))) : fb; };
export function stripMentions(text, mentions = []) {
  let out = String(text || '').replace(/@_user_\d+/g, '');
  for (const m of Array.isArray(mentions) ? mentions : []) { const n = String(m?.name || '').trim(); if (n) out = out.replace(new RegExp(`@${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`, 'g'), ''); }
  return out.replace(/\s+/g, (m) => (m.includes('\n') ? m : ' ')).trim();
}
export const makeSessionKey = (chatId, threadRootId = '') => { const c = String(chatId || '').trim(), t = String(threadRootId || '').trim(); return c && t ? `${c}#${t}` : c; };
export const parseSessionKey = (key) => { const r = String(key || '').trim(), i = r.indexOf('#'); return i < 0 ? { chatId: r, threadRootId: '' } : { chatId: r.slice(0, i), threadRootId: r.slice(i + 1) }; };

export function resolveChatStateSnapshot(state, chatId, config) {
  const existing = state?.chats?.[chatId];
  if (!existing) {
    const { chatId: pCid, threadRootId } = parseSessionKey(chatId), parent = threadRootId && pCid ? state?.chats?.[pCid] : null, baseMode = parent?.mode && parent.mode !== 'full' ? parent.mode : (config.agy.defaultMode || 'auto');
    return { conversationId: '', cwd: parent?.cwd || config.agy.defaultCwd || os.homedir(), mode: baseMode, model: parent?.model !== undefined ? parent.model : (config.agy.defaultModel || ''), effort: parent?.effort !== undefined ? parent.effort : (config.agy.defaultEffort || ''), recentConversations: [], addDirs: Array.isArray(parent?.addDirs) ? [...parent.addDirs] : [], pendingHandoff: null, pendingCommand: null, originDesktopSession: null, lastTurnArtifacts: null, topicClosed: false, fullExpiresAt: 0, fullRevertMode: baseMode, lastActiveAt: Date.now() };
  }
  return {
    fullExpiresAt: 0, effort: '', addDirs: [], pendingHandoff: null, pendingCommand: null, originDesktopSession: null, lastTurnArtifacts: null, topicClosed: false,
    ...existing,
    fullRevertMode: existing.fullRevertMode || config.agy.defaultMode || 'auto',
    addDirs: Array.isArray(existing.addDirs) ? [...existing.addDirs] : [],
  };
}

export function getOrCreateChatState(state, chatId, config) {
  if (!state.chats[chatId]) {
    const { chatId: pCid, threadRootId } = parseSessionKey(chatId), parent = threadRootId && pCid ? state.chats[pCid] : null, baseMode = parent?.mode && parent.mode !== 'full' ? parent.mode : (config.agy.defaultMode || 'auto');
    state.chats[chatId] = { conversationId: '', cwd: parent?.cwd || config.agy.defaultCwd || os.homedir(), mode: baseMode, model: parent?.model !== undefined ? parent.model : (config.agy.defaultModel || ''), effort: parent?.effort !== undefined ? parent.effort : (config.agy.defaultEffort || ''), recentConversations: [], addDirs: Array.isArray(parent?.addDirs) ? [...parent.addDirs] : [], pendingHandoff: null, pendingCommand: null, originDesktopSession: null, lastTurnArtifacts: null, topicClosed: false, fullExpiresAt: 0, fullRevertMode: baseMode, lastActiveAt: Date.now() };
  } else {
    const c = state.chats[chatId];
    for (const [k, def] of [['fullExpiresAt', 0], ['effort', ''], ['addDirs', []], ['pendingHandoff', null], ['pendingCommand', null], ['originDesktopSession', null], ['lastTurnArtifacts', null], ['topicClosed', false]]) if (c[k] === undefined) c[k] = def;
    if (!c.fullRevertMode) c.fullRevertMode = config.agy.defaultMode || 'auto';
    c.lastActiveAt = Date.now();
  }
  return state.chats[chatId];
}

export function resolveDefaultTopicChatId(state, config, currentChatId = '', isTopicThread = false) {
  if (isTopicThread && currentChatId) return String(currentChatId).trim();
  const cfg = String(config?.notifications?.defaultTopicChatId || '').trim() || String(state?.lastTopicChatId || '').trim();
  if (cfg) return cfg;
  let best = '', bestAt = -1;
  for (const [k, info] of Object.entries(state?.chats || {})) { if (!k.includes('#')) continue; const { chatId } = parseSessionKey(k), at = Number(info?.lastActiveAt || 0); if (chatId && at > bestAt) { bestAt = at; best = chatId; } }
  return best;
}

export function findBoundTopicForConversation(state, conversationId) {
  const id = String(conversationId || '').trim(); if (!id) return null;
  let best = null, bestAt = -1;
  for (const [k, info] of Object.entries(state?.chats || {})) {
    if (!k.includes('#') || !info || info.topicClosed) continue;
    const { chatId, threadRootId } = parseSessionKey(k); if (!chatId || !threadRootId) continue;
    const matchType = info.conversationId === id ? 'cli' : (info.originDesktopSession?.id === id || info.pendingHandoff?.id === id) ? 'desktop' : '';
    const at = Number(info.lastActiveAt || 0);
    if (matchType && (!best || at > bestAt)) { bestAt = at; best = { sessionKey: k, chatId, threadRootId, chatState: info, matchType }; }
  }
  return best;
}

export function enforceTempFullExpiry(state, chatState) {
  const exp = Number(chatState?.fullExpiresAt || 0);
  if (chatState?.mode === 'full' && exp > 0 && Date.now() >= exp) { const rev = chatState.fullRevertMode && chatState.fullRevertMode !== 'full' ? chatState.fullRevertMode : 'auto'; chatState.mode = rev; chatState.fullExpiresAt = 0; return { expired: true, previousMode: 'full', revertedTo: rev }; }
  return { expired: false, previousMode: chatState?.mode || '', revertedTo: chatState?.mode || '' };
}

export function recordRecentConversation(chatState, conversationId, prompt, meta = {}) {
  if (!conversationId) return;
  const list = Array.isArray(chatState.recentConversations) ? chatState.recentConversations : [], ex = list.find((i) => i.id === conversationId);
  const entry = { id: conversationId, summary: String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 48), updatedAt: new Date().toISOString() };
  const cwd = meta.cwd || ex?.cwd || chatState?.cwd || '', oid = meta.originDesktopId !== undefined ? meta.originDesktopId : (ex?.originDesktopId || ''), otitle = meta.originDesktopTitle !== undefined ? meta.originDesktopTitle : (ex?.originDesktopTitle || '');
  if (cwd) entry.cwd = cwd; if (oid) entry.originDesktopId = oid; if (otitle) entry.originDesktopTitle = otitle;
  chatState.recentConversations = [entry, ...list.filter((i) => i.id !== conversationId)].slice(0, 10);
}

export const formatUptime = (ms) => { const s = Math.floor(ms / 1000); return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ${s % 60}s`; };
export const resolveEffectiveTimeoutSeconds = (chatState, config) => { for (const v of [chatState?.timeoutSeconds, config?.agy?.timeoutSeconds]) if (v !== undefined && v !== null && !(typeof v === 'string' && !v.trim()) && Number.isFinite(Number(v)) && Number(v) >= 0) return Math.floor(Number(v)); return 3600; };
export const formatTimeoutLabel = (sec) => { const n = Number(sec); return !n || n <= 0 ? '不限时' : Math.floor(n) >= 60 ? `${Math.round(Math.floor(n) / 60)} 分钟（${Math.floor(n)}s）` : `${Math.floor(n)} 秒`; };
export function parseTimeoutArg(rawArg) {
  const raw = String(rawArg || '').trim().toLowerCase(); if (!raw) return null;
  if (['0', '0s', '0m', '0h', 'off', 'none', 'unlimited', '无限', '不限时'].includes(raw)) return 0;
  const m = raw.match(/^(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|小时|m|min|mins|minute|minutes|分钟|s|sec|secs|秒)?$/);
  if (!m) return null;
  const val = Number(m[1]), u = m[2] || 'm';
  return !Number.isFinite(val) || val < 0 ? null : val === 0 ? 0 : Math.max(30, Math.min(86400, Math.round(val * (u.startsWith('h') || u === '小时' ? 3600 : u.startsWith('s') || u === '秒' ? 1 : 60))));
}

const runGitSync = (args, cwd, timeout = 3000) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
const parseGitOut = (st = '', log = '') => { const ls = st.split('\n').map((l) => l.trimEnd()).filter(Boolean), hb = ls[0]?.startsWith('## '); return { isRepo: true, branch: hb ? ls[0].slice(3).trim() : '', statusLines: hb ? ls.slice(1) : ls, commits: log.split('\n').map((l) => l.trim()).filter(Boolean), error: '' }; };

export function collectGitInfo(cwd) {
  try { runGitSync(['rev-parse', '--is-inside-work-tree'], cwd); } catch (e) { return { isRepo: false, branch: '', statusLines: [], commits: [], error: String(e?.stderr || e?.message || '当前目录不是 Git 仓库').trim() }; }
  let st = '', log = '';
  try { st = runGitSync(['status', '--short', '--branch'], cwd); } catch (e) { return { isRepo: true, branch: '', statusLines: [], commits: [], error: String(e?.stderr || e?.message || 'git status 失败').trim() }; }
  try { log = runGitSync(['log', '-n', '5', '--oneline'], cwd); } catch {}
  return parseGitOut(st, log);
}
export async function collectGitInfoAsync(cwd) {
  try { await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd, encoding: 'utf8', timeout: 3000 }); } catch (e) { return { isRepo: false, branch: '', statusLines: [], commits: [], error: String(e?.stderr || e?.message || '当前目录不是 Git 仓库').trim() }; }
  let st = ''; try { st = (await execFileAsync('git', ['status', '--short', '--branch'], { cwd, encoding: 'utf8', timeout: 3000 })).stdout || ''; } catch (e) { return { isRepo: true, branch: '', statusLines: [], commits: [], error: String(e?.stderr || e?.message || 'git status 失败').trim() }; }
  return parseGitOut(st, await execFileAsync('git', ['log', '-n', '5', '--oneline'], { cwd, encoding: 'utf8', timeout: 3000 }).then((r) => r.stdout || '').catch(() => ''));
}

const resolveDiffTargets = (base, files) => files.map((f) => path.relative(base, path.isAbsolute(f) ? f : path.resolve(base, f))).filter((r) => r && r !== '..' && !r.startsWith(`..${path.sep}`) && !path.isAbsolute(r));
const finalizeDiff = ({ stat = '', diffRaw = '', statusOut = '', existingFiles = [], maxChars = 4200 }) => { const lim = Math.max(400, Number(maxChars) || 4200), t = String(diffRaw || '').trim(), trunc = t.length > lim; return { isRepo: true, stat: String(stat || '').trim(), diff: trunc ? `${t.slice(0, lim)}\n...(diff 较长已截断，完整内容请回电脑查看)` : t, truncated: trunc, untrackedFiles: String(statusOut || '').split(/\r?\n/).filter((l) => l.startsWith('?? ')).map((l) => l.slice(3).trim()).filter(Boolean), existingFiles }; };

export function collectTurnDiff(cwd, files = [], { maxChars = 4200 } = {}) {
  const base = cwd || process.cwd(), norm = [...new Set((Array.isArray(files) ? files : []).filter(Boolean))], existingFiles = [];
  for (const f of norm) try { const abs = path.isAbsolute(f) ? f : path.resolve(base, f), st = fs.statSync(abs); if (st.isFile()) existingFiles.push({ path: abs, name: path.basename(abs), sizeBytes: st.size, mtimeIso: st.mtime.toISOString() }); } catch {}
  try { runGitSync(['rev-parse', '--is-inside-work-tree'], base); } catch { return { isRepo: false, stat: '', diff: '', truncated: false, untrackedFiles: [], existingFiles }; }
  const rels = resolveDiffTargets(base, norm); if (norm.length && !rels.length) return { isRepo: true, stat: '', diff: '', truncated: false, untrackedFiles: [], existingFiles };
  const pArgs = rels.length ? ['--', ...rels] : [], g = (a, t) => { try { return runGitSync(['-c', 'core.quotePath=false', ...a, ...pArgs], base, t); } catch { return ''; } };
  return finalizeDiff({ stat: g(['diff', '--stat'], 4000), diffRaw: g(['diff', '--no-color'], 4000), statusOut: g(['status', '--porcelain'], 3000), existingFiles, maxChars });
}
export async function collectTurnDiffAsync(cwd, files = [], { maxChars = 4200 } = {}) {
  const base = cwd || process.cwd(), norm = [...new Set((Array.isArray(files) ? files : []).filter(Boolean))];
  const existingFiles = (await Promise.all(norm.map(async (f) => { try { const abs = path.isAbsolute(f) ? f : path.resolve(base, f), st = await fs.promises.stat(abs); return st.isFile() ? { path: abs, name: path.basename(abs), sizeBytes: st.size, mtimeIso: st.mtime.toISOString() } : null; } catch { return null; } }))).filter(Boolean);
  try { await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: base, encoding: 'utf8', timeout: 3000 }); } catch { return { isRepo: false, stat: '', diff: '', truncated: false, untrackedFiles: [], existingFiles }; }
  const rels = resolveDiffTargets(base, norm); if (norm.length && !rels.length) return { isRepo: true, stat: '', diff: '', truncated: false, untrackedFiles: [], existingFiles };
  const pArgs = rels.length ? ['--', ...rels] : [], g = (a, t) => execFileAsync('git', ['-c', 'core.quotePath=false', ...a, ...pArgs], { cwd: base, encoding: 'utf8', timeout: t }).then((r) => r.stdout || '').catch(() => '');
  const [stat, diffRaw, statusOut] = await Promise.all([g(['diff', '--stat'], 4000), g(['diff', '--no-color'], 4000), g(['status', '--porcelain'], 3000)]);
  return finalizeDiff({ stat, diffRaw, statusOut, existingFiles, maxChars });
}

export const formatHelpMarkdown = () => `直接发送任务描述（支持截图/文件/语音、引用历史消息回复、直接贴飞书文档/知识库链接）即可在本机执行。\n\n**常用控制指令：**\n- \`/panel\`（或 \`/menu\`）：打开控制面板（支持一键切换目录/模式/模型/强度、临时全权、Git、权限自检）\n- \`/git\`：秒查当前目录 Git 分支、变更文件与最近 5 条提交\n- \`/scopes\`（或 \`/perms\`）：自检飞书应用授权状态，支持一键向管理员重发待审权限申请\n- \`/queue\`：查看或取消正在排队等待的任务\n- \`/doc <链接|ID>\` / \`/doc create 标题 | Markdown\` / \`/doc write 链接 | Markdown\`：读取或生成飞书云文档\n- \`/tasks\`（或 \`/todo\`）：查看、新建、勾选完成或一键执行飞书任务中心待办（需先运行 \`cli.mjs auth\` 授权）\n- \`/ops\`（或 \`/backups\`）：打开运维与自迭代面板（安全重启 / 代码体检 / 快照回滚）\n- \`/update\`：检查插件 GitHub 更新并支持一键安全升级\n- \`/reload\` / \`/check\` / \`/snapshot\` / \`/rollback [ID]\`：代码检查、快照、安全重启与回滚\n- \`/dirs\` / \`/cd <路径或关键词>\` / \`/pin\` / \`/add-dir <路径>\`：浏览、收藏工作目录或附加参考目录\n- \`/\` 或 \`/skills\`（悬浮菜单 \`menu_commands\`）：查看 \`agy\` 内置命令与本机已安装 Skills 清单（支持点选一键预选命令前缀、一键 \`/compact\`、\`/agy <原始命令>\` 强制透传）\n- \`/status\` / \`/ps\`（别名 \`/running\`）/ \`/new\` / \`/sessions\` / \`/use <序号|ID>\` / \`/help\`\n- \`/desktop [关键词]\`（别名 \`/pc\`）：扫描或全文搜索电脑端历史对话并预览接管\n- \`/topic [set|clear]\` / \`/unlink\`：查看/设置默认接管话题群，或结束当前话题楼与电脑端的自动回流追踪\n- \`/handoff [cli|desktop]\`（别名 \`/back\`）：生成回电脑端继续的命令与交接提示词（自动复制剪贴板）\n- \`/guard [on|off]\`（别名 \`/approval\`）：查看或开关高危命令（如 \`rm -rf\`、\`git push --force\`）飞书确认审批\n- \`/send <文件路径>\`（可加 \`--file\`）：上传并回传本机图片或文件到飞书\n- \`/mode [模式|full 30m]\`：切换权限模式（\`${VALID_MODES.join('` / `')}\`，支持 \`/mode full 30m\` 临时授权自动降权）\n- \`/timeout [分钟|0]\`：查看或设置单轮任务超时时间（如 \`/timeout 60\`，\`/timeout 0\` 表示不限时）\n- \`/effort [强度|default]\`：切换推理强度（\`${VALID_EFFORTS.join('` / `')}\` / \`default\`）\n- \`/model [模型名|default]\` / \`/models\`：查看或切换模型\n- \`/engine [acp|stream-json]\`：查看或切换底层执行引擎（默认 \`acp\` 单进程极速复用）\n- \`/usage [refresh]\`（别名 \`/quota\`）：查看 5 小时与每周账户剩余额度及刷新倒计时（低余量时页脚自动预警）\n- \`/notify [on|away|off]\`（别名 \`/mute\`）：切换电脑端完成提醒（始终 / 仅离开电脑 / 关闭）\n- \`/stop\`（或 \`/cancel\`）：中止当前正在执行的任务`;

export function collectFeishuSessions(state, currentKey = '', { scope = 'all', limit = 10 } = {}) {
  const nScope = scope === 'current' ? 'current' : 'all', nLim = Math.max(1, Math.min(Number(limit) || 10, 50));
  const { chatId: curCid, threadRootId: curTid } = parseSessionKey(currentKey), p2pSet = new Set(Object.values(state?.lastP2pChatByOpenId || {}).filter(Boolean));
  const srcOf = (k) => k === currentKey ? { sourceKind: 'current', sourceLabel: curTid ? '本话题' : '本窗口' } : k.includes('#') ? (curCid && parseSessionKey(k).chatId === curCid ? { sourceKind: 'same_group_topic', sourceLabel: '同群话题' } : { sourceKind: 'other_topic', sourceLabel: '话题' }) : (p2pSet.has(k) || k.startsWith('ou_') ? { sourceKind: 'p2p', sourceLabel: '私聊' } : { sourceKind: 'other_chat', sourceLabel: '其他群' });
  if (nScope === 'current') { const cur = state?.chats?.[currentKey], src = srcOf(currentKey); return (Array.isArray(cur?.recentConversations) ? cur.recentConversations : []).filter((i) => i?.id).slice(0, nLim).map((i) => ({ id: String(i.id), summary: String(i.summary || ''), updatedAt: String(i.updatedAt || ''), updatedAtMs: Date.parse(i.updatedAt || '') || 0, cwd: String(i.cwd || cur?.cwd || ''), chatKey: currentKey, ...src })); }
  const byId = new Map();
  for (const [k, info] of Object.entries(state?.chats || {})) {
    if (!info || typeof info !== 'object') continue;
    const src = srcOf(k);
    for (const it of Array.isArray(info.recentConversations) ? info.recentConversations : []) {
      const id = String(it?.id || '').trim(); if (!id) continue;
      const uAt = String(it.updatedAt || ''), uMs = Date.parse(uAt) || 0, sum = String(it.summary || ''), cwd = String(it.cwd || info.cwd || ''), prev = byId.get(id);
      if (!prev) { byId.set(id, { id, summary: sum, updatedAt: uAt, updatedAtMs: uMs, cwd, chatKey: k, ...src }); continue; }
      const newer = uMs > prev.updatedAtMs, chosen = src.sourceKind === 'current' ? { chatKey: k, ...src } : prev.sourceKind === 'current' ? { chatKey: prev.chatKey, sourceKind: prev.sourceKind, sourceLabel: prev.sourceLabel } : newer ? { chatKey: k, ...src } : { chatKey: prev.chatKey, sourceKind: prev.sourceKind, sourceLabel: prev.sourceLabel };
      byId.set(id, { id, summary: newer ? (sum || prev.summary) : (prev.summary || sum), updatedAt: newer ? (uAt || prev.updatedAt) : (prev.updatedAt || uAt), updatedAtMs: Math.max(uMs, prev.updatedAtMs), cwd: newer ? (cwd || prev.cwd) : (prev.cwd || cwd), ...chosen });
    }
    const aid = String(info.conversationId || '').trim();
    if (aid && !byId.has(aid)) { const ams = Number(info.lastActiveAt || 0); byId.set(aid, { id: aid, summary: '', updatedAt: ams ? new Date(ams).toISOString() : '', updatedAtMs: ams, cwd: String(info.cwd || ''), chatKey: k, ...src }); }
  }
  return [...byId.values()].sort((a, b) => (b.updatedAtMs - a.updatedAtMs) || ((b.sourceKind === 'current' ? 1 : 0) - (a.sourceKind === 'current' ? 1 : 0))).slice(0, nLim);
}

export function buildSessionsCard(chatState, { state = null, sessionKey = '', scope = 'all' } = {}) {
  const nScope = scope === 'current' ? 'current' : 'all', isTopic = Boolean(parseSessionKey(sessionKey).threadRootId);
  const list = state && sessionKey ? collectFeishuSessions(state, sessionKey, { scope: nScope, limit: 10 }) : (Array.isArray(chatState?.recentConversations) ? chatState.recentConversations.slice(0, 10) : []);
  const tabRow = [{ label: '📱 全部飞书', type: nScope === 'all' ? 'primary' : 'default', value: { cmd: 'sessions', scope: 'all', inplace: true } }, { label: isTopic ? '🧵 本话题' : '💬 本窗口', type: nScope === 'current' ? 'primary' : 'default', value: { cmd: 'sessions', scope: 'current', inplace: true } }, { label: '💻 电脑对话', value: { cmd: 'desktop_list', filter: 'all', inplace: true } }];
  if (!list.length) {
    const hasG = nScope === 'current' && state && collectFeishuSessions(state, sessionKey, { scope: 'all', limit: 1 }).length > 0;
    return buildCard({ title: hasG ? (isTopic ? '🗂️ 最近会话 · 本话题' : '🗂️ 最近会话 · 本窗口') : '🗂️ 最近会话', template: 'grey', markdown: hasG ? `${isTopic ? '当前话题楼' : '当前窗口'}还没有飞书历史会话记录，可点击 **📱 全部飞书** 查看其他话题/私聊会话，或点 **💻 电脑对话** 扫描本机历史对话。` : '当前聊天还没有飞书历史会话记录，可点击下方按钮扫描电脑端历史对话。', buttonRows: [tabRow, [...(hasG ? [{ label: '🆕 新对话', value: { cmd: 'new', inplace: true } }] : []), { label: '⬅️ 返回面板', value: { cmd: 'panel', inplace: true } }]] });
  }
  const lines = [...list.map((it, i) => `${i + 1}. \`${it.id.slice(0, 8)}\`${nScope === 'all' && it.sourceLabel ? ` [${it.sourceLabel}]` : ''}${it.id === chatState?.conversationId ? ' ✅(当前)' : ''} — ${sanitizeForFeishuMarkdown(it.summary || '(无摘要)')}`), '', nScope === 'all' ? '点击下方按钮直接切换（或发送 `/use 序号`），点 **💻 电脑对话** 可扫描并接管本机 CLI / 桌面端会话。' : '点击下方按钮直接切换（或发送 `/use 序号`），点 **📱 全部飞书** 可查看跨话题/私聊会话。'];
  const btns = list.slice(0, 8).map((it, i) => { const raw = String(it.summary || it.id.slice(0, 8)).replace(/\s+/g, ' ').trim(); return { label: `${i + 1}. ${raw.length > 12 ? `${raw.slice(0, 11)}…` : raw}`, type: it.id === chatState?.conversationId ? 'primary' : 'default', value: { cmd: 'use', arg: it.id, scope: nScope, inplace: true } }; });
  return buildCard({ title: `🗂️ 最近会话 · ${nScope === 'all' ? '全部飞书' : isTopic ? '本话题' : '本窗口'}（最多 10 条）`, template: 'blue', markdown: lines.join('\n'), buttonRows: [tabRow, ...chunkButtons(btns, 2), [{ label: '🆕 新对话', value: { cmd: 'new', inplace: true } }, { label: '⬅️ 返回面板', value: { cmd: 'panel', inplace: true } }]] });
}

export const parseModelLine = (line) => { const raw = String(line || '').trim(), p = raw.split(/\t+|\s{2,}/).map((s) => s.trim()).filter(Boolean); return p.length >= 2 ? { id: p[0], label: p[1] } : { id: raw.split(/\s+/)[0] || '', label: raw }; };
const MODEL_EFFORT_CAP = { xhigh: 'XHigh', high: 'High', medium: 'Medium', low: 'Low', max: 'Max', none: 'None' };
const MODEL_EFFORT_ORDER = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const MODEL_EFFORT_SUFFIX_RE = /-(none|low|medium|high|xhigh|max)$/i;
const LABEL_EFFORT_SUFFIX_RE = /\s*\((none|low|medium|high|xhigh|max)\)\s*$/i;
export const stripModelEffortSuffix = (id) => { const s = String(id || '').trim(), m = s.match(MODEL_EFFORT_SUFFIX_RE); return m ? s.slice(0, -m[0].length) : s; };
export function formatModelDisplayName(id, label = '') {
  const rawId = String(id || '').trim(), rawLbl = String(label || '').trim();
  if (rawLbl && rawLbl !== rawId) return rawLbl;
  const clean = rawId.replace(/^models\//i, '');
  const orch = clean.match(/^gemini-pro-orchestrator(?:-(.+))?$/i);
  if (orch) { const suf = orch[1] ? orch[1].split('-').map((w) => w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : '').join('-') : ''; return suf ? `Orch (${suf})` : 'Orchestrator'; }
  const gem = clean.match(/^gemini-(?:(\d+(?:\.\d+)?)-)?(neon|carbon|helium|hydrogen|argon)(?:-(xhigh|high|medium|low|max|none))?$/i);
  if (gem) { const ver = gem[1] ? `${gem[1]} ` : '', fam = gem[2][0].toUpperCase() + gem[2].slice(1).toLowerCase(), eff = gem[3] ? ` (${MODEL_EFFORT_CAP[gem[3].toLowerCase()] || gem[3]})` : ''; return `Gemini ${ver}${fam}${eff}`; }
  const claude = clean.match(/^claude-(opus|sonnet|haiku)-(\d+)[-.](\d+)(?:-(xhigh|high|medium|low|max|none))?$/i);
  if (claude) { const tier = claude[1][0].toUpperCase() + claude[1].slice(1).toLowerCase(), eff = claude[4] ? ` (${MODEL_EFFORT_CAP[claude[4].toLowerCase()] || claude[4]})` : ''; return `Claude ${tier} ${claude[2]}.${claude[3]}${eff}`; }
  const gpt = clean.match(/^gpt-(.+)$/i);
  if (gpt) return `GPT-${gpt[1]}`;
  return clean;
}
const formatModelButtonLabel = (text, max = 18) => { const s = String(text || '').trim().replace(/^Orchestrator\s*\(/i, 'Orch ('); return s.length <= max ? s : `${s.slice(0, Math.max(6, max - 8))}…${s.slice(-7)}`; };
export function foldModelsByBase(modelLines) {
  const map = new Map();
  for (const raw of Array.isArray(modelLines) ? modelLines : []) {
    const parsed = parseModelLine(raw); if (!parsed.id) continue;
    const m = parsed.id.match(MODEL_EFFORT_SUFFIX_RE), baseId = m ? parsed.id.slice(0, -m[0].length) : parsed.id, eff = m ? m[1].toLowerCase() : '';
    const cleanedLbl = parsed.label && parsed.label !== parsed.id ? parsed.label.replace(LABEL_EFFORT_SUFFIX_RE, '').trim() : '';
    let entry = map.get(baseId);
    if (!entry) { entry = { id: baseId, label: cleanedLbl, efforts: [] }; map.set(baseId, entry); }
    else if (!entry.label && cleanedLbl) entry.label = cleanedLbl;
    if (eff && !entry.efforts.includes(eff)) entry.efforts.push(eff);
  }
  const out = [];
  for (const it of map.values()) { it.efforts.sort((a, b) => MODEL_EFFORT_ORDER.indexOf(a) - MODEL_EFFORT_ORDER.indexOf(b)); out.push(it); }
  return out;
}
export function buildModelsCard(modelLines, currentModel = '', currentEffort = '') {
  const folded = foldModelsByBase(modelLines), picked = [], activeBase = stripModelEffortSuffix(currentModel);
  for (const id of ['gemini-4-neon', 'gemini-4-carbon', 'gemini-helium', 'gemini-4-hydrogen', 'gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'claude-opus-5-5', 'claude-sonnet-5-5']) { const f = folded.find((m) => m.id === id); if (f && picked.length < 16) picked.push(f); }
  for (const it of folded) if (picked.length < 16 && !picked.some((p) => p.id === it.id)) picked.push(it);
  const topRow = [{ label: 'default (CLI 默认)', type: !currentModel ? 'primary' : 'default', value: { cmd: 'model', arg: 'default', inplace: true } }, { label: '🎛️ 推理强度', value: { cmd: 'effort_menu', inplace: true } }];
  const modelBtns = picked.map((m) => ({ label: formatModelButtonLabel(formatModelDisplayName(m.id, m.label)), type: activeBase === m.id ? 'primary' : 'default', value: { cmd: 'model', arg: m.id, inplace: true } }));
  const mdLines = folded.map((m) => { const disp = formatModelDisplayName(m.id, m.label), effTag = m.efforts.length ? ` · \`${m.efforts.join('/')}\`` : ''; return disp && disp !== m.id ? `- \`${m.id}\`（${disp}）${effTag}` : `- \`${m.id}\`${effTag}`; });
  const headerLines = [`- **当前模型**：\`${currentModel || 'default (随 CLI 配置)'}\``, `- **推理强度**：\`${currentEffort || 'default (随 CLI 配置)'}\`（与模型分开设置，点下方 **🎛️ 推理强度** 调整）`];
  return buildCard({ title: `🧠 本机可用模型（共 ${folded.length} 个）`, template: 'blue', markdown: folded.length ? [...headerLines, '', ...mdLines].join('\n') : '未查询到可用模型。', buttonRows: [topRow, ...chunkButtons(modelBtns, 2), [{ label: '📊 查看额度', value: { cmd: 'usage', inplace: true } }, { label: '⬅️ 返回面板', value: { cmd: 'panel', inplace: true } }]], footer: '模型与推理强度已解耦；也可直接发送 /model <模型名> 或 /effort <强度>' });
}

export const buildCurrentOpsCard = ({ bootCodeHash = '', checkResult = null, isRunning = false, confirmSnapshot = null } = {}) => buildOpsCard({ snapshots: listBackupSnapshots(), currentHash: computePluginCodeHash(), runningHash: bootCodeHash, checkResult, isRunning, confirmSnapshot });
export const toastCardResponse = (type, content, card = null) => ({ toast: { type, content }, ...(card ? { card: { type: 'raw', data: card } } : {}) });
export function respondCardOrSend({ inplace, sendToTarget, card, toastType = 'info', inplaceToast = '', sendToast = inplaceToast, errLabel = 'send card' }) {
  if (inplace) return toastCardResponse(toastType, inplaceToast, card);
  void sendToTarget(card).catch((err) => console.error(`[feishu-remote] ${errLabel} error:`, err?.message || err));
  const resp = toastCardResponse(toastType, sendToast); Object.defineProperty(resp, '__alreadySent', { value: true, enumerable: false });
  return resp;
}
let opsMutex = Promise.resolve();
export const withOpsMutex = (fn) => { const n = opsMutex.then(fn, fn); opsMutex = n.catch(() => {}); return n; };
export function togglePinFavoriteDir(updateConfigFn, config, currentCwd, canonicalizeFn) {
  const resolved = path.resolve(currentCwd), canCur = canonicalizeFn(resolved); let removed = false, nextFavorites = [];
  updateConfigFn((c) => { const ex = Array.isArray(c.agy?.favoriteDirs) ? c.agy.favoriteDirs.map((d) => path.resolve(d)) : []; removed = ex.some((d) => canonicalizeFn(d) === canCur); nextFavorites = removed ? ex.filter((d) => canonicalizeFn(d) !== canCur) : [resolved, ...ex]; c.agy.favoriteDirs = nextFavorites; });
  if (config?.agy) config.agy.favoriteDirs = nextFavorites;
  return { resolved, removed, nextFavorites };
}
export const resetChatToNewSession = (t) => Object.assign(t, { conversationId: '', persistentSession: false, pendingHandoff: null, pendingCommand: null, originDesktopSession: null, lastTurnArtifacts: null, topicClosed: false, sessionGeneration: (Number(t?.sessionGeneration) || 0) + 1 });
export const sendCardToTarget = (client, { chatId, openId, card, replyToMessageId = '', replyInThread = false }) => replyInThread && replyToMessageId ? replyCard(client, { messageId: replyToMessageId, card, replyInThread: true }) : (chatId || openId) ? sendCard(client, { receiveId: chatId || openId, receiveIdType: chatId ? 'chat_id' : 'open_id', card }) : Promise.resolve('');
export const replySimpleCard = (client, messageId, { title, template = 'blue', markdown, footer = '', buttonRows = [], replyInThread = false }) => replyCard(client, { messageId, card: buildCard({ title, template, markdown: sanitizeForFeishuMarkdown(markdown), footer, buttonRows }), replyInThread });
