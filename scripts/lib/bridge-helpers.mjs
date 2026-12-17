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

export function normalizeTempMinutes(raw, fallback = 30) {
  const n = Number(String(raw || '').trim().replace(/m(?:in)?$/i, ''));
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(240, Math.round(n))) : fallback;
}

export function stripMentions(text, mentions = []) {
  let out = String(text || '').replace(/@_user_\d+/g, '');
  for (const m of Array.isArray(mentions) ? mentions : []) {
    const name = String(m?.name || '').trim();
    if (name) out = out.replace(new RegExp(`@${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`, 'g'), '');
  }
  return out.replace(/\s+/g, (m) => (m.includes('\n') ? m : ' ')).trim();
}

export const makeSessionKey = (chatId, threadRootId = '') => {
  const cid = String(chatId || '').trim(), tid = String(threadRootId || '').trim();
  return cid && tid ? `${cid}#${tid}` : cid;
};

export function parseSessionKey(sessionKey) {
  const raw = String(sessionKey || '').trim(), idx = raw.indexOf('#');
  return idx < 0 ? { chatId: raw, threadRootId: '' } : { chatId: raw.slice(0, idx), threadRootId: raw.slice(idx + 1) };
}

export function getOrCreateChatState(state, chatId, config) {
  if (!state.chats[chatId]) {
    const { chatId: parentChatId, threadRootId } = parseSessionKey(chatId);
    const parent = threadRootId && parentChatId ? state.chats[parentChatId] : null;
    const baseMode = parent?.mode && parent.mode !== 'full' ? parent.mode : (config.agy.defaultMode || 'auto');
    state.chats[chatId] = {
      conversationId: '', cwd: parent?.cwd || config.agy.defaultCwd || os.homedir(), mode: baseMode,
      model: parent?.model !== undefined ? parent.model : (config.agy.defaultModel || ''),
      effort: parent?.effort !== undefined ? parent.effort : (config.agy.defaultEffort || ''),
      recentConversations: [], addDirs: Array.isArray(parent?.addDirs) ? [...parent.addDirs] : [],
      pendingHandoff: null, pendingCommand: null, originDesktopSession: null,
      lastTurnArtifacts: null, topicClosed: false, fullExpiresAt: 0, fullRevertMode: baseMode, lastActiveAt: Date.now(),
    };
  } else {
    const c = state.chats[chatId];
    for (const [k, def] of [['fullExpiresAt', 0], ['effort', ''], ['addDirs', []], ['pendingHandoff', null], ['pendingCommand', null], ['originDesktopSession', null], ['lastTurnArtifacts', null], ['topicClosed', false]]) {
      if (c[k] === undefined) c[k] = def;
    }
    if (!c.fullRevertMode) c.fullRevertMode = config.agy.defaultMode || 'auto';
    c.lastActiveAt = Date.now();
  }
  return state.chats[chatId];
}

export function resolveDefaultTopicChatId(state, config, currentChatId = '', isTopicThread = false) {
  if (isTopicThread && currentChatId) return String(currentChatId).trim();
  const configured = String(config?.notifications?.defaultTopicChatId || '').trim() || String(state?.lastTopicChatId || '').trim();
  if (configured) return configured;
  let bestChatId = '', bestAt = -1;
  for (const [key, info] of Object.entries(state?.chats || {})) {
    if (!key.includes('#')) continue;
    const { chatId } = parseSessionKey(key), at = Number(info?.lastActiveAt || 0);
    if (chatId && at > bestAt) { bestAt = at; bestChatId = chatId; }
  }
  return bestChatId;
}

export function findBoundTopicForConversation(state, conversationId) {
  const id = String(conversationId || '').trim();
  if (!id) return null;
  let best = null, bestAt = -1;
  for (const [key, info] of Object.entries(state?.chats || {})) {
    if (!key.includes('#') || !info || info.topicClosed) continue;
    const { chatId, threadRootId } = parseSessionKey(key);
    if (!chatId || !threadRootId) continue;
    const matchType = info.conversationId === id ? 'cli' : (info.originDesktopSession?.id === id || info.pendingHandoff?.id === id) ? 'desktop' : '';
    const at = Number(info.lastActiveAt || 0);
    if (matchType && (!best || at > bestAt)) { bestAt = at; best = { sessionKey: key, chatId, threadRootId, chatState: info, matchType }; }
  }
  return best;
}

export function enforceTempFullExpiry(state, chatState) {
  const expiresAt = Number(chatState?.fullExpiresAt || 0);
  if (chatState?.mode === 'full' && expiresAt > 0 && Date.now() >= expiresAt) {
    const revertTo = chatState.fullRevertMode && chatState.fullRevertMode !== 'full' ? chatState.fullRevertMode : 'auto';
    chatState.mode = revertTo; chatState.fullExpiresAt = 0;
    return { expired: true, previousMode: 'full', revertedTo: revertTo };
  }
  return { expired: false, previousMode: chatState?.mode || '', revertedTo: chatState?.mode || '' };
}

export function recordRecentConversation(chatState, conversationId, prompt, meta = {}) {
  if (!conversationId) return;
  const list = Array.isArray(chatState.recentConversations) ? chatState.recentConversations : [];
  const existing = list.find((item) => item.id === conversationId);
  const entry = { id: conversationId, summary: String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 48), updatedAt: new Date().toISOString() };
  const resolvedCwd = meta.cwd || existing?.cwd || chatState?.cwd || '';
  const originDesktopId = meta.originDesktopId !== undefined ? meta.originDesktopId : (existing?.originDesktopId || '');
  const originDesktopTitle = meta.originDesktopTitle !== undefined ? meta.originDesktopTitle : (existing?.originDesktopTitle || '');
  if (resolvedCwd) entry.cwd = resolvedCwd;
  if (originDesktopId) entry.originDesktopId = originDesktopId;
  if (originDesktopTitle) entry.originDesktopTitle = originDesktopTitle;
  chatState.recentConversations = [entry, ...list.filter((item) => item.id !== conversationId)].slice(0, 10);
}

export function formatUptime(ms) {
  const sec = Math.floor(ms / 1000);
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m ${sec % 60}s`;
}

export function resolveEffectiveTimeoutSeconds(chatState, config) {
  for (const val of [chatState?.timeoutSeconds, config?.agy?.timeoutSeconds]) {
    if (val !== undefined && val !== null && !(typeof val === 'string' && val.trim() === '') && Number.isFinite(Number(val)) && Number(val) >= 0) {
      return Math.floor(Number(val));
    }
  }
  return 3600;
}

export function formatTimeoutLabel(sec) {
  const n = Number(sec);
  if (!n || n <= 0) return '不限时';
  const s = Math.floor(n);
  return s >= 60 ? `${Math.round(s / 60)} 分钟（${s}s）` : `${s} 秒`;
}

export function parseTimeoutArg(rawArg) {
  const raw = String(rawArg || '').trim().toLowerCase();
  if (!raw) return null;
  if (['0', '0s', '0m', '0h', 'off', 'none', 'unlimited', '无限', '不限时'].includes(raw)) return 0;
  const m = raw.match(/^(\d+(?:\.\d+)?)\s*(h|hr|hrs|hour|hours|小时|m|min|mins|minute|minutes|分钟|s|sec|secs|秒)?$/);
  if (!m) return null;
  const val = Number(m[1]), unit = m[2] || 'm';
  if (!Number.isFinite(val) || val < 0) return null;
  if (val === 0) return 0;
  const mult = unit.startsWith('h') || unit === '小时' ? 3600 : unit.startsWith('s') || unit === '秒' ? 1 : 60;
  return Math.max(30, Math.min(86400, Math.round(val * mult)));
}

const runGitSync = (args, cwd, timeout = 3000) => execFileSync('git', args, { cwd, encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'] });
const parseGitInfoOutput = (statusRaw = '', logRaw = '') => {
  const lines = statusRaw.split('\n').map((l) => l.trimEnd()).filter(Boolean), hasBranch = lines[0]?.startsWith('## ');
  return { isRepo: true, branch: hasBranch ? lines[0].slice(3).trim() : '', statusLines: hasBranch ? lines.slice(1) : lines, commits: logRaw.split('\n').map((l) => l.trim()).filter(Boolean), error: '' };
};

export function collectGitInfo(cwd) {
  try { runGitSync(['rev-parse', '--is-inside-work-tree'], cwd); }
  catch (err) { return { isRepo: false, branch: '', statusLines: [], commits: [], error: String(err?.stderr || err?.message || '当前目录不是 Git 仓库').trim() }; }
  let statusRaw = '', logRaw = '';
  try { statusRaw = runGitSync(['status', '--short', '--branch'], cwd); }
  catch (err) { return { isRepo: true, branch: '', statusLines: [], commits: [], error: String(err?.stderr || err?.message || 'git status 失败').trim() }; }
  try { logRaw = runGitSync(['log', '-n', '5', '--oneline'], cwd); } catch {}
  return parseGitInfoOutput(statusRaw, logRaw);
}

function resolveDiffTargets(baseCwd, normalizedFiles) {
  const relTargets = [];
  for (const f of normalizedFiles) {
    const rel = path.relative(baseCwd, path.isAbsolute(f) ? f : path.resolve(baseCwd, f));
    if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) relTargets.push(rel);
  }
  return relTargets;
}

function finalizeTurnDiff({ stat = '', diffRaw = '', statusOut = '', existingFiles = [], maxChars = 4200 }) {
  const limit = Math.max(400, Number(maxChars) || 4200), trimmed = String(diffRaw || '').trim(), truncated = trimmed.length > limit;
  const untrackedFiles = String(statusOut || '').split(/\r?\n/).filter((l) => l.startsWith('?? ')).map((l) => l.slice(3).trim()).filter(Boolean);
  return { isRepo: true, stat: String(stat || '').trim(), diff: truncated ? `${trimmed.slice(0, limit)}\n...(diff 较长已截断，完整内容请回电脑查看)` : trimmed, truncated, untrackedFiles, existingFiles };
}

export function collectTurnDiff(cwd, files = [], { maxChars = 4200 } = {}) {
  const baseCwd = cwd || process.cwd(), normalizedFiles = [...new Set((Array.isArray(files) ? files : []).filter(Boolean))], existingFiles = [];
  for (const f of normalizedFiles) {
    try { const abs = path.isAbsolute(f) ? f : path.resolve(baseCwd, f), st = fs.statSync(abs); if (st.isFile()) existingFiles.push({ path: abs, name: path.basename(abs), sizeBytes: st.size, mtimeIso: st.mtime.toISOString() }); } catch {}
  }
  try { runGitSync(['rev-parse', '--is-inside-work-tree'], baseCwd); } catch { return { isRepo: false, stat: '', diff: '', truncated: false, untrackedFiles: [], existingFiles }; }
  const relTargets = resolveDiffTargets(baseCwd, normalizedFiles);
  if (normalizedFiles.length > 0 && relTargets.length === 0) return { isRepo: true, stat: '', diff: '', truncated: false, untrackedFiles: [], existingFiles };
  const pathArgs = relTargets.length > 0 ? ['--', ...relTargets] : [];
  let stat = '', diffRaw = '', statusOut = '';
  try { stat = runGitSync(['-c', 'core.quotePath=false', 'diff', '--stat', ...pathArgs], baseCwd, 4000); } catch {}
  try { diffRaw = runGitSync(['-c', 'core.quotePath=false', 'diff', '--no-color', ...pathArgs], baseCwd, 4000); } catch {}
  try { statusOut = runGitSync(['-c', 'core.quotePath=false', 'status', '--porcelain', ...pathArgs], baseCwd, 3000); } catch {}
  return finalizeTurnDiff({ stat, diffRaw, statusOut, existingFiles, maxChars });
}

export async function collectGitInfoAsync(cwd) {
  try { await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd, encoding: 'utf8', timeout: 3000 }); }
  catch (err) { return { isRepo: false, branch: '', statusLines: [], commits: [], error: String(err?.stderr || err?.message || '当前目录不是 Git 仓库').trim() }; }
  let statusRaw = '';
  try { statusRaw = (await execFileAsync('git', ['status', '--short', '--branch'], { cwd, encoding: 'utf8', timeout: 3000 })).stdout || ''; }
  catch (err) { return { isRepo: true, branch: '', statusLines: [], commits: [], error: String(err?.stderr || err?.message || 'git status 失败').trim() }; }
  const logRaw = await execFileAsync('git', ['log', '-n', '5', '--oneline'], { cwd, encoding: 'utf8', timeout: 3000 }).then((r) => r.stdout || '').catch(() => '');
  return parseGitInfoOutput(statusRaw, logRaw);
}

export async function collectTurnDiffAsync(cwd, files = [], { maxChars = 4200 } = {}) {
  const baseCwd = cwd || process.cwd(), normalizedFiles = [...new Set((Array.isArray(files) ? files : []).filter(Boolean))];
  const existingFiles = (await Promise.all(normalizedFiles.map(async (f) => {
    try { const abs = path.isAbsolute(f) ? f : path.resolve(baseCwd, f), st = await fs.promises.stat(abs); if (st.isFile()) return { path: abs, name: path.basename(abs), sizeBytes: st.size, mtimeIso: st.mtime.toISOString() }; } catch {}
    return null;
  }))).filter(Boolean);
  try { await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: baseCwd, encoding: 'utf8', timeout: 3000 }); } catch { return { isRepo: false, stat: '', diff: '', truncated: false, untrackedFiles: [], existingFiles }; }
  const relTargets = resolveDiffTargets(baseCwd, normalizedFiles);
  if (normalizedFiles.length > 0 && relTargets.length === 0) return { isRepo: true, stat: '', diff: '', truncated: false, untrackedFiles: [], existingFiles };
  const pathArgs = relTargets.length > 0 ? ['--', ...relTargets] : [];
  const runGit = (args, timeout) => execFileAsync('git', ['-c', 'core.quotePath=false', ...args, ...pathArgs], { cwd: baseCwd, encoding: 'utf8', timeout }).catch(() => ({ stdout: '' }));
  const [statRes, diffRes, statusRes] = await Promise.all([runGit(['diff', '--stat'], 4000), runGit(['diff', '--no-color'], 4000), runGit(['status', '--porcelain'], 3000)]);
  return finalizeTurnDiff({ stat: statRes.stdout, diffRaw: diffRes.stdout, statusOut: statusRes.stdout, existingFiles, maxChars });
}

export function formatHelpMarkdown() {
  return [
    '直接发送任务描述（支持截图/文件/语音、引用历史消息回复、直接贴飞书文档/知识库链接）即可在本机执行。',
    '', '**常用控制指令：**',
    '- `/panel`（或 `/menu`）：打开控制面板（支持一键切换目录/模式/模型/强度、临时全权、Git、权限自检）',
    '- `/git`：秒查当前目录 Git 分支、变更文件与最近 5 条提交',
    '- `/scopes`（或 `/perms`）：自检飞书应用授权状态，支持一键向管理员重发待审权限申请',
    '- `/queue`：查看或取消正在排队等待的任务',
    '- `/doc <链接|ID>` / `/doc create 标题 | Markdown` / `/doc write 链接 | Markdown`：读取或生成飞书云文档',
    '- `/tasks`（或 `/todo`）：查看、新建、勾选完成或一键执行飞书任务中心待办（需先运行 `cli.mjs auth` 授权）',
    '- `/ops`（或 `/backups`）：打开运维与自迭代面板（安全重启 / 代码体检 / 快照回滚）',
    '- `/update`：检查插件 GitHub 更新并支持一键安全升级',
    '- `/reload` / `/check` / `/snapshot` / `/rollback [ID]`：代码检查、快照、安全重启与回滚',
    '- `/dirs` / `/cd <路径或关键词>` / `/pin` / `/add-dir <路径>`：浏览、收藏工作目录或附加参考目录',
    '- `/` 或 `/skills`（悬浮菜单 `menu_commands`）：查看 `agy` 内置命令与本机已安装 Skills 清单（支持点选一键预选命令前缀、一键 `/compact`、`/agy <原始命令>` 强制透传）',
    '- `/status` / `/ps`（别名 `/running`）/ `/new` / `/sessions` / `/use <序号|ID>` / `/help`',
    '- `/desktop [关键词]`（别名 `/pc`）：扫描或全文搜索电脑端历史对话并预览接管',
    '- `/topic [set|clear]` / `/unlink`：查看/设置默认接管话题群，或结束当前话题楼与电脑端的自动回流追踪',
    '- `/handoff [cli|desktop]`（别名 `/back`）：生成回电脑端继续的命令与交接提示词（自动复制剪贴板）',
    '- `/guard [on|off]`（别名 `/approval`）：查看或开关高危命令（如 `rm -rf`、`git push --force`）飞书确认审批',
    '- `/send <文件路径>`（可加 `--file`）：上传并回传本机图片或文件到飞书',
    `- \`/mode [模式|full 30m]\`：切换权限模式（\`${VALID_MODES.join('` / `')}\`，支持 \`/mode full 30m\` 临时授权自动降权）`,
    '- `/timeout [分钟|0]`：查看或设置单轮任务超时时间（如 `/timeout 60`，`/timeout 0` 表示不限时）',
    `- \`/effort [强度|default]\`：切换推理强度（\`${VALID_EFFORTS.join('` / `')}\` / \`default\`）`,
    '- `/model [模型名|default]` / `/models`：查看或切换模型',
    '- `/usage [refresh]`（别名 `/quota`）：查看 5 小时与每周账户剩余额度及刷新倒计时（低余量时页脚自动预警）',
    '- `/notify [on|away|off]`（别名 `/mute`）：切换电脑端完成提醒（始终 / 仅离开电脑 / 关闭）',
    '- `/stop`（或 `/cancel`）：中止当前正在执行的任务',
  ].join('\n');
}

export function collectFeishuSessions(state, currentSessionKey = '', { scope = 'all', limit = 10 } = {}) {
  const normalizedScope = scope === 'current' ? 'current' : 'all', normalizedLimit = Math.max(1, Math.min(Number(limit) || 10, 50));
  const { chatId: curChatId, threadRootId: curThreadRootId } = parseSessionKey(currentSessionKey);
  const p2pChatIds = new Set(Object.values(state?.lastP2pChatByOpenId || {}).filter(Boolean));
  const classifySource = (k) => {
    if (k === currentSessionKey) return { sourceKind: 'current', sourceLabel: curThreadRootId ? '本话题' : '本窗口' };
    if (k.includes('#')) return curChatId && parseSessionKey(k).chatId === curChatId ? { sourceKind: 'same_group_topic', sourceLabel: '同群话题' } : { sourceKind: 'other_topic', sourceLabel: '话题' };
    return (p2pChatIds.has(k) || k.startsWith('ou_')) ? { sourceKind: 'p2p', sourceLabel: '私聊' } : { sourceKind: 'other_chat', sourceLabel: '其他群' };
  };
  if (normalizedScope === 'current') {
    const cur = state?.chats?.[currentSessionKey], src = classifySource(currentSessionKey);
    return (Array.isArray(cur?.recentConversations) ? cur.recentConversations : []).filter((i) => i?.id).slice(0, normalizedLimit)
      .map((i) => ({ id: String(i.id), summary: String(i.summary || ''), updatedAt: String(i.updatedAt || ''), updatedAtMs: Date.parse(i.updatedAt || '') || 0, cwd: String(i.cwd || cur?.cwd || ''), chatKey: currentSessionKey, ...src }));
  }
  const byId = new Map();
  for (const [chatKey, info] of Object.entries(state?.chats || {})) {
    if (!info || typeof info !== 'object') continue;
    const src = classifySource(chatKey);
    for (const item of Array.isArray(info.recentConversations) ? info.recentConversations : []) {
      const id = String(item?.id || '').trim();
      if (!id) continue;
      const updatedAt = String(item.updatedAt || ''), updatedAtMs = Date.parse(updatedAt) || 0, summary = String(item.summary || ''), cwd = String(item.cwd || info.cwd || '');
      const prev = byId.get(id);
      if (!prev) { byId.set(id, { id, summary, updatedAt, updatedAtMs, cwd, chatKey, ...src }); continue; }
      const isNewer = updatedAtMs > prev.updatedAtMs;
      const chosenSource = src.sourceKind === 'current' ? { chatKey, ...src } : prev.sourceKind === 'current' ? { chatKey: prev.chatKey, sourceKind: prev.sourceKind, sourceLabel: prev.sourceLabel } : isNewer ? { chatKey, ...src } : { chatKey: prev.chatKey, sourceKind: prev.sourceKind, sourceLabel: prev.sourceLabel };
      byId.set(id, { id, summary: isNewer ? (summary || prev.summary) : (prev.summary || summary), updatedAt: isNewer ? (updatedAt || prev.updatedAt) : (prev.updatedAt || updatedAt), updatedAtMs: Math.max(updatedAtMs, prev.updatedAtMs), cwd: isNewer ? (cwd || prev.cwd) : (prev.cwd || cwd), ...chosenSource });
    }
    const activeId = String(info.conversationId || '').trim();
    if (activeId && !byId.has(activeId)) {
      const activeMs = Number(info.lastActiveAt || 0);
      byId.set(activeId, { id: activeId, summary: '', updatedAt: activeMs ? new Date(activeMs).toISOString() : '', updatedAtMs: activeMs, cwd: String(info.cwd || ''), chatKey, ...src });
    }
  }
  return [...byId.values()].sort((a, b) => (b.updatedAtMs - a.updatedAtMs) || ((b.sourceKind === 'current' ? 1 : 0) - (a.sourceKind === 'current' ? 1 : 0))).slice(0, normalizedLimit);
}

export function buildSessionsCard(chatState, { state = null, sessionKey = '', scope = 'all' } = {}) {
  const normalizedScope = scope === 'current' ? 'current' : 'all', isTopic = Boolean(parseSessionKey(sessionKey).threadRootId);
  const currentTabLabel = isTopic ? '🧵 本话题' : '💬 本窗口';
  const list = state && sessionKey ? collectFeishuSessions(state, sessionKey, { scope: normalizedScope, limit: 10 }) : (Array.isArray(chatState?.recentConversations) ? chatState.recentConversations.slice(0, 10) : []);
  const tabRow = [
    { label: '📱 全部飞书', type: normalizedScope === 'all' ? 'primary' : 'default', value: { cmd: 'sessions', scope: 'all', inplace: true } },
    { label: currentTabLabel, type: normalizedScope === 'current' ? 'primary' : 'default', value: { cmd: 'sessions', scope: 'current', inplace: true } },
    { label: '💻 电脑对话', value: { cmd: 'desktop_list', filter: 'all', inplace: true } },
  ];
  if (list.length === 0) {
    const hasGlobal = normalizedScope === 'current' && state && collectFeishuSessions(state, sessionKey, { scope: 'all', limit: 1 }).length > 0;
    return buildCard({
      title: hasGlobal ? (isTopic ? '🗂️ 最近会话 · 本话题' : '🗂️ 最近会话 · 本窗口') : '🗂️ 最近会话', template: 'grey',
      markdown: hasGlobal ? `${isTopic ? '当前话题楼' : '当前窗口'}还没有飞书历史会话记录，可点击 **📱 全部飞书** 查看其他话题/私聊会话，或点 **💻 电脑对话** 扫描本机历史对话。` : '当前聊天还没有飞书历史会话记录，可点击下方按钮扫描电脑端历史对话。',
      buttonRows: [tabRow, [...(hasGlobal ? [{ label: '🆕 新对话', value: { cmd: 'new', inplace: true } }] : []), { label: '⬅️ 返回面板', value: { cmd: 'panel', inplace: true } }]],
    });
  }
  const lines = [
    ...list.map((item, idx) => `${idx + 1}. \`${item.id.slice(0, 8)}\`${normalizedScope === 'all' && item.sourceLabel ? ` [${item.sourceLabel}]` : ''}${item.id === chatState?.conversationId ? ' ✅(当前)' : ''} — ${sanitizeForFeishuMarkdown(item.summary || '(无摘要)')}`),
    '', normalizedScope === 'all' ? '点击下方按钮直接切换（或发送 `/use 序号`），点 **💻 电脑对话** 可扫描并接管本机 CLI / 桌面端会话。' : '点击下方按钮直接切换（或发送 `/use 序号`），点 **📱 全部飞书** 可查看跨话题/私聊会话。',
  ];
  const buttons = list.slice(0, 6).map((item, idx) => ({ label: `${idx + 1}. ${(item.summary || item.id.slice(0, 8)).slice(0, 10)}`, type: item.id === chatState?.conversationId ? 'primary' : 'default', value: { cmd: 'use', arg: item.id, scope: normalizedScope, inplace: true } }));
  return buildCard({
    title: `🗂️ 最近会话 · ${normalizedScope === 'all' ? '全部飞书' : isTopic ? '本话题' : '本窗口'}（最多 10 条）`, template: 'blue', markdown: lines.join('\n'),
    buttonRows: [tabRow, ...chunkButtons(buttons, 3), [{ label: '🆕 新对话', value: { cmd: 'new', inplace: true } }, { label: '⬅️ 返回面板', value: { cmd: 'panel', inplace: true } }]],
  });
}

export function parseModelLine(line) {
  const parts = String(line || '').split(/\t+/).map((s) => s.trim()).filter(Boolean);
  return parts.length >= 2 ? { id: parts[0], label: parts[1] } : { id: String(line || '').trim().split(/\s+/)[0] || '', label: String(line || '').trim() };
}

export function buildModelsCard(modelLines, currentModel = '') {
  const parsed = modelLines.map(parseModelLine).filter((m) => m.id), picked = [];
  for (const id of ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gemini-pro-orchestrator-argon', 'gemini-4-neon-high', 'gemini-4-carbon-high', 'gemini-3.8-flash-high']) {
    const f = parsed.find((m) => m.id === id); if (f) picked.push(f);
  }
  for (const item of parsed) { if (picked.length >= 6) break; if (!picked.some((p) => p.id === item.id)) picked.push(item); }
  const buttons = [
    { label: 'default (CLI 默认)', type: !currentModel ? 'primary' : 'default', value: { cmd: 'model', arg: 'default', inplace: true } },
    ...picked.map((m) => ({ label: m.label.length > 18 ? `${m.label.slice(0, 16)}…` : m.label, type: currentModel === m.id ? 'primary' : 'default', value: { cmd: 'model', arg: m.id, inplace: true } })),
  ];
  return buildCard({
    title: '🧠 本机可用模型', template: 'blue',
    markdown: parsed.length > 0 ? [`当前模型：\`${currentModel || 'default (随 CLI 配置)'}\``, '', ...parsed.map((m) => `- \`${m.id}\` (${m.label})`)].join('\n') : '未查询到可用模型。',
    buttonRows: [...chunkButtons(buttons, 2), [{ label: '📊 查看额度', value: { cmd: 'usage', inplace: true } }, { label: '⬅️ 返回面板', value: { cmd: 'panel', inplace: true } }]],
  });
}

export const buildCurrentOpsCard = ({ bootCodeHash = '', checkResult = null, isRunning = false, confirmSnapshot = null } = {}) =>
  buildOpsCard({ snapshots: listBackupSnapshots(), currentHash: computePluginCodeHash(), runningHash: bootCodeHash, checkResult, isRunning, confirmSnapshot });

export const toastCardResponse = (type, content, card = null) => ({ toast: { type, content }, ...(card ? { card: { type: 'raw', data: card } } : {}) });

export function respondCardOrSend({ inplace, sendToTarget, card, toastType = 'info', inplaceToast = '', sendToast = inplaceToast, errLabel = 'send card' }) {
  if (inplace) return toastCardResponse(toastType, inplaceToast, card);
  void sendToTarget(card).catch((err) => console.error(`[feishu-remote] ${errLabel} error:`, err?.message || err));
  const resp = toastCardResponse(toastType, sendToast);
  Object.defineProperty(resp, '__alreadySent', { value: true, enumerable: false });
  return resp;
}

let opsMutex = Promise.resolve();
export function withOpsMutex(fn) { const next = opsMutex.then(fn, fn); opsMutex = next.catch(() => {}); return next; }

export function togglePinFavoriteDir(updateConfigFn, config, currentCwd, canonicalizeFn) {
  const resolved = path.resolve(currentCwd), canonicalCurrent = canonicalizeFn(resolved);
  let removed = false, nextFavorites = [];
  updateConfigFn((c) => {
    const existing = Array.isArray(c.agy?.favoriteDirs) ? c.agy.favoriteDirs.map((d) => path.resolve(d)) : [];
    removed = existing.some((d) => canonicalizeFn(d) === canonicalCurrent);
    nextFavorites = removed ? existing.filter((d) => canonicalizeFn(d) !== canonicalCurrent) : [resolved, ...existing];
    c.agy.favoriteDirs = nextFavorites;
  });
  if (config?.agy) config.agy.favoriteDirs = nextFavorites;
  return { resolved, removed, nextFavorites };
}

export function resetChatToNewSession(targetChat) {
  Object.assign(targetChat, {
    conversationId: '', persistentSession: false, pendingHandoff: null, pendingCommand: null,
    originDesktopSession: null, lastTurnArtifacts: null, topicClosed: false,
    sessionGeneration: (Number(targetChat?.sessionGeneration) || 0) + 1,
  });
}

export function sendCardToTarget(client, { chatId, openId, card, replyToMessageId = '', replyInThread = false }) {
  if (replyInThread && replyToMessageId) return replyCard(client, { messageId: replyToMessageId, card, replyInThread: true });
  const receiveId = chatId || openId;
  return receiveId ? sendCard(client, { receiveId, receiveIdType: chatId ? 'chat_id' : 'open_id', card }) : Promise.resolve('');
}

export const replySimpleCard = (client, messageId, { title, template = 'blue', markdown, footer = '', buttonRows = [], replyInThread = false }) =>
  replyCard(client, { messageId, card: buildCard({ title, template, markdown: sanitizeForFeishuMarkdown(markdown), footer, buttonRows }), replyInThread });
