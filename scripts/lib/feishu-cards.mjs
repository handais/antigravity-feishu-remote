import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getPluginRoot, resolveRiskyApprovalEnabled, resolveStopNotifyMode } from './config.mjs';
import { DEFAULT_CRITICAL_QUOTA_THRESHOLD, DEFAULT_LOW_QUOTA_THRESHOLD, formatQuotaBar, formatResetCountdown, resolveUsageGroupForModel } from './agy-usage.mjs';
import { safeSliceUtf16, truncateSafe } from './io-utils.mjs';

export const PENDING_COMMAND_TTL_MS = 30 * 60 * 1000;
export const AGY_PRESET_COMMANDS = [
  { prefix: '/plan', icon: '🧭' }, { prefix: '/grill-me', icon: '🎤' }, { prefix: '/boost', icon: '🚀' },
  { prefix: '/goal', icon: '🎯' }, { prefix: '/schedule', icon: '⏰' }, { prefix: '/browser', icon: '🌐' },
  { prefix: '/learn', icon: '📝' }, { prefix: '/teamwork', icon: '🤝' }, { prefix: '/swarm', icon: '🐝' },
];

const SKILLS_CACHE_TTL_MS = 30_000, DIR_CACHE_TTL_MS = 10_000;
const skillsCache = new Map(), childDirCache = new Map(), realpathCache = new Map(), searchCandidateCache = new Map();
const SKIP_SEARCH_DIRS = new Set(['node_modules', 'Library', 'Applications']);

const PANEL_CATALOG = {
  new: { label: '🆕 新对话', value: { cmd: 'new', inplace: true } },
  sessions: { label: '🗂️ 最近会话', value: { cmd: 'sessions', inplace: true } },
  desktop_list: { label: '💻 电脑对话', value: { cmd: 'desktop_list', filter: 'all', inplace: true } },
  handoff: { label: '💻 交回电脑', value: { cmd: 'handoff', inplace: true } },
  tasks: { label: '✅ 飞书待办', value: { cmd: 'tasks', filter: 'open', inplace: true } },
  dirs: { label: '📁 切换目录', value: { cmd: 'dirs', inplace: true } },
  git: { label: '🌿 Git', value: { cmd: 'git', inplace: true } },
  models: { label: '🧠 模型', value: { cmd: 'models', inplace: true } },
  effort_menu: { label: '🎛️ 强度', value: { cmd: 'effort_menu', inplace: true } },
  skills_menu: { label: '🧩 命令', value: { cmd: 'skills_menu', inplace: true } },
  safe_restart: { label: '♻️ 安全重启', value: { cmd: 'safe_restart', inplace: true } },
  notify_menu: { label: '🔔 桌面提醒', value: { cmd: 'notify_menu', inplace: true } },
  timeout_menu: { label: '⏱️ 单轮超时', value: { cmd: 'timeout_menu', inplace: true } },
  scopes: { label: '🔐 应用权限', value: { cmd: 'scopes', inplace: true } },
  ops: { label: '⏪ 快照回滚', value: { cmd: 'ops', inplace: true } },
  usage: { label: '📊 账户额度', value: { cmd: 'usage', inplace: true } },
  running_list: { label: '📡 运行任务', value: { cmd: 'running_list', inplace: true } },
};
const TRACKED_DIRECT_PANEL_CMDS = new Set([...Object.keys(PANEL_CATALOG), 'guard_toggle', 'mode_temp_full']);
const TRACKED_MODE_ARGS = new Set(['auto', 'plan', 'full']);
const KEY_APP_SCOPES = [
  ['im:resource', '图片/文件收发'], ['cardkit:card:write', 'CardKit 2.0 打字机流式'], ['im:message.reactions:write_only', '消息表情反馈'],
  ['im:message:readonly', '引用历史消息读取'], ['docx:document:readonly', '云文档只读'], ['docx:document:write_only', '云文档写入'],
  ['docx:document.block:convert', 'Markdown 转云文档块'], ['docs:permission.member:create', '云文档协作者授权'], ['wiki:node:read', 'Wiki 知识库节点解析'],
  ['task:task:read', '飞书任务只读（个人/话题待办）'], ['task:task:write', '飞书任务新建/完成'], ['task:tasklist:read', '飞书任务清单只读'],
].map(([name, label]) => ({ name, label }));

const btn = (label, value, type = 'default') => ({ label, type, value });
const ipBtn = (label, cmd, extra = {}, type = 'default') => btn(label, { cmd, ...extra, inplace: true }, type);
const pad2 = (n) => String(n).padStart(2, '0');
const escapeFooter = (footer) => String(footer || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const pagerButtons = (cmd, safePage, totalPages) => totalPages > 1 ? [
  ...(safePage > 0 ? [ipBtn(`◀️ 上一页 (${safePage}/${totalPages})`, cmd, { [cmd === 'dirs' ? 'page' : 'skillPage']: safePage - 1 })] : []),
  ...(safePage < totalPages - 1 ? [ipBtn(`▶️ 下一页 (${safePage + 2}/${totalPages})`, cmd, { [cmd === 'dirs' ? 'page' : 'skillPage']: safePage + 1 }, 'primary')] : []),
] : [];

export const sanitizeForFeishuMarkdown = (text) => (!text ? '' : String(text).replace(/\0/g, '').replace(/\[([^\]]+)\]\(file:\/\/[^)]+\)/g, '`$1`'));

function stampElementThreadRoot(el, threadRootId) {
  if (!el || typeof el !== 'object') return el;
  if (el.tag === 'button' && Array.isArray(el.behaviors)) {
    return { ...el, behaviors: el.behaviors.map((b) => (b?.type === 'callback' && b.value && typeof b.value === 'object' && !Array.isArray(b.value) && !b.value.threadRootId ? { ...b, value: { ...b.value, threadRootId } } : b)) };
  }
  if (el.tag === 'column_set' && Array.isArray(el.columns)) {
    return { ...el, columns: el.columns.map((c) => (c && Array.isArray(c.elements) ? { ...c, elements: c.elements.map((x) => stampElementThreadRoot(x, threadRootId)) } : c)) };
  }
  return Array.isArray(el.elements) ? { ...el, elements: el.elements.map((x) => stampElementThreadRoot(x, threadRootId)) } : el;
}

export function stampCardThreadRoot(card, threadRootId) {
  const cleanRoot = String(threadRootId || '').trim();
  if (!cleanRoot || !card?.body || !Array.isArray(card.body.elements)) return card;
  return { ...card, body: { ...card.body, elements: card.body.elements.map((el) => stampElementThreadRoot(el, cleanRoot)) } };
}

function updateFenceState(line, activeFence) {
  const match = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
  if (!match) return activeFence;
  const marker = match[1], char = marker[0];
  if (!activeFence) return { char, len: marker.length, header: line.trimEnd() };
  return activeFence.char === char && marker.length >= activeFence.len && match[2].trim() === '' ? null : activeFence;
}

function takePrefixWithinBudget(str, maxChars, maxBytes) {
  let end = Math.min(str.length, Math.max(1, maxChars));
  while (end > 1) {
    const curBytes = Buffer.byteLength(str.slice(0, end), 'utf8');
    if (curBytes <= maxBytes) break;
    end = Math.max(1, Math.min(end - 1, Math.floor(end * (maxBytes / curBytes) * 0.95)));
  }
  if (end < str.length && end > 1) {
    const code = str.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return { head: str.slice(0, end), rest: str.slice(end) };
}

export function splitMarkdownChunks(text, maxLen = 7000, { maxUtf8Bytes = 22_000 } = {}) {
  const normalized = String(text || '').trim();
  if (!normalized) return [''];
  const byteLimit = Math.max(800, Number(maxUtf8Bytes) || 22_000);
  if (normalized.length <= maxLen && Buffer.byteLength(normalized, 'utf8') <= byteLimit) return [normalized];

  const chunks = [];
  let currentLines = [], currentLen = 0, currentBytes = 0, activeFence = null;
  const safeHdr = (f) => (!f ? '' : Buffer.byteLength(f.header, 'utf8') <= Math.floor(byteLimit * 0.45) && f.header.length <= Math.floor(maxLen * 0.45) ? f.header : f.char.repeat(f.len));
  const resetFromFence = () => { const h = safeHdr(activeFence); currentLines = h ? [h] : []; currentLen = h ? h.length + 1 : 0; currentBytes = h ? Buffer.byteLength(h, 'utf8') + 1 : 0; };
  const flushChunk = () => {
    if (currentLines.length === 0) return;
    if (activeFence) currentLines.push(activeFence.char.repeat(activeFence.len));
    const joined = currentLines.join('\n').trimEnd();
    if (joined) chunks.push(joined);
    resetFromFence();
  };
  const appendLine = (line) => {
    const nextFence = updateFenceState(line, activeFence);
    const reserveChars = nextFence ? nextFence.len + 2 : 0, reserveBytes = nextFence ? nextFence.len + 4 : 0;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (currentLines.length > (activeFence ? 1 : 0) && (currentLen + line.length + 1 + reserveChars > maxLen || currentBytes + lineBytes + 1 + reserveBytes > byteLimit)) flushChunk();
    currentLines.push(line); currentLen += line.length + 1; currentBytes += lineBytes + 1;
  };
  for (const rawLine of normalized.split('\n')) {
    let line = rawLine;
    const hdr = safeHdr(activeFence);
    const sChars = Math.max(40, maxLen - 40 - (activeFence ? hdr.length + activeFence.len + 4 : 0));
    const sBytes = Math.max(120, byteLimit - 48 - (activeFence ? Buffer.byteLength(hdr, 'utf8') + activeFence.len + 8 : 0));
    while (line.length > sChars || Buffer.byteLength(line, 'utf8') > sBytes) {
      if (currentLines.length > (activeFence ? 1 : 0)) flushChunk();
      const { head, rest } = takePrefixWithinBudget(line, sChars, sBytes);
      currentLines.push(head); currentLen += head.length + 1; currentBytes += Buffer.byteLength(head, 'utf8') + 1;
      flushChunk(); line = rest;
    }
    appendLine(line); activeFence = updateFenceState(line, activeFence);
  }
  if (currentLines.length > (activeFence ? 1 : 0) || (currentLines.length > 0 && chunks.length === 0)) {
    if (activeFence) currentLines.push(activeFence.char.repeat(activeFence.len));
    const joined = currentLines.join('\n').trimEnd();
    if (joined) chunks.push(joined);
  }
  return chunks.length > 0 ? chunks : [''];
}

export function chunkButtons(buttons, perRow = 3) {
  const step = Math.max(1, Math.min(5, Number(perRow) || 3)), rows = [];
  for (let i = 0; i < buttons.length; i += step) rows.push(buttons.slice(i, i + step));
  return rows;
}

export const buildButtonRowElement = (row) => ({
  tag: 'column_set', flex_mode: 'flow', horizontal_spacing: 'small',
  columns: row.slice(0, 5).map((b) => ({ tag: 'column', width: 'auto', elements: [{ tag: 'button', text: { tag: 'plain_text', content: b.label }, type: b.type || 'default', size: 'small', behaviors: [{ type: 'callback', value: b.value || {} }] }] })),
});

function pushButtonRows(elements, rows) {
  for (const row of rows) {
    if (!Array.isArray(row) || row.length === 0) continue;
    for (const slice of row.length > 5 ? chunkButtons(row, 5) : [row]) elements.push(buildButtonRowElement(slice));
  }
}

function cardShell({ title, template = 'blue', elements, footer = '', summary = '' }) {
  if (footer) elements.push({ tag: 'markdown', content: `<font color='grey'>${escapeFooter(footer)}</font>`, text_size: 'notation' });
  const summaryText = String(summary || '').trim();
  return { schema: '2.0', config: { wide_screen_mode: true, update_multi: true, ...(summaryText ? { summary: { content: summaryText } } : {}) }, header: { template, title: { tag: 'plain_text', content: title } }, body: { elements } };
}

export function buildCard({ title, template = 'blue', markdown = '', footer = '', buttonRows = [], summary = '' }) {
  const elements = [{ tag: 'markdown', content: markdown || ' ' }];
  pushButtonRows(elements, buttonRows);
  return cardShell({ title, template, elements, footer, summary });
}

export function buildSectionedCard({ title, template = 'blue', markdown = '', sections = [], footer = '', summary = '' }) {
  const elements = [{ tag: 'markdown', content: markdown || ' ' }];
  for (const s of sections) {
    const validRows = Array.isArray(s?.rows) ? s.rows.filter((r) => Array.isArray(r) && r.length > 0) : [];
    const hasMd = Boolean(s?.markdown && String(s.markdown).trim());
    if (validRows.length === 0 && !hasMd) continue;
    if (s.divider !== false) elements.push({ tag: 'hr' });
    if (s.title) elements.push({ tag: 'markdown', content: `<font color='grey'>**${s.title}**</font>`, text_size: 'notation' });
    if (hasMd) elements.push({ tag: 'markdown', content: s.markdown });
    pushButtonRows(elements, validRows);
  }
  return cardShell({ title, template, elements, footer, summary });
}

const isDirectoryEntry = (parentDir, entry) => {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try { return fs.statSync(path.join(parentDir, entry.name)).isDirectory(); } catch { return false; }
};
const isExistingDir = (p) => { try { return Boolean(p && fs.statSync(p).isDirectory()); } catch { return false; } };

export function canonicalizeDirPath(dirPath) {
  if (!dirPath) return '';
  const resolved = path.resolve(String(dirPath));
  const hit = realpathCache.get(resolved);
  if (hit && Date.now() - hit.ts < DIR_CACHE_TTL_MS) return hit.val;
  let val = resolved;
  try { val = fs.realpathSync(resolved); } catch { val = resolved; }
  if (realpathCache.size > 512) realpathCache.clear();
  realpathCache.set(resolved, { ts: Date.now(), val });
  return val;
}

function listChildDirsSafe(parentDir, { includeHidden = false, skipNames = null } = {}) {
  let stat;
  try { stat = fs.statSync(parentDir, { bigint: true }); if (!stat.isDirectory()) return []; } catch { return []; }
  const cacheKey = `${parentDir}:${includeHidden ? 1 : 0}:${skipNames ? 's' : ''}`;
  const cached = childDirCache.get(cacheKey);
  if (cached && cached.mtimeNs === stat.mtimeNs && Date.now() - cached.ts < DIR_CACHE_TTL_MS) return cached.dirs;
  try {
    const dirs = [];
    for (const e of fs.readdirSync(parentDir, { withFileTypes: true })) {
      if ((includeHidden || !e.name.startsWith('.')) && !(skipNames && skipNames.has(e.name)) && isDirectoryEntry(parentDir, e)) dirs.push(e.name);
    }
    if (childDirCache.size > 256) childDirCache.clear();
    childDirCache.set(cacheKey, { ts: Date.now(), mtimeNs: stat.mtimeNs, dirs });
    return dirs;
  } catch { return []; }
}

export function discoverQuickDirs(config, currentCwd = '') {
  const home = os.homedir();
  const candidates = [...(Array.isArray(config?.agy?.favoriteDirs) ? config.agy.favoriteDirs : []), currentCwd, config?.agy?.defaultCwd, home];
  for (const parent of [path.join(home, 'Desktop', 'proj'), path.join(home, 'Projects'), path.join(home, 'projects')]) {
    for (const name of listChildDirsSafe(parent)) candidates.push(path.join(parent, name));
  }
  const seen = new Set(), result = [];
  for (const raw of candidates) {
    if (!raw) continue;
    const resolved = path.resolve(raw);
    if (!isExistingDir(resolved)) continue;
    const canonical = canonicalizeDirPath(resolved);
    if (!seen.has(canonical)) { seen.add(canonical); result.push(resolved); if (result.length >= 5) break; }
  }
  return result;
}

const formatShortDirName = (dirPath, homeDir = os.homedir()) => {
  const resolved = path.resolve(dirPath);
  return truncateSafe(resolved === path.resolve(homeDir) ? '~' : path.basename(resolved) || resolved, 14);
};

function formatQuickDirLabels(dirPaths, homeDir = os.homedir()) {
  const baseLabels = dirPaths.map((d) => formatShortDirName(d, homeDir)), counts = new Map();
  for (const l of baseLabels) counts.set(l, (counts.get(l) || 0) + 1);
  return dirPaths.map((dirPath, idx) => {
    const base = baseLabels[idx];
    if ((counts.get(base) || 0) <= 1) return base;
    const p = path.resolve(dirPath), combined = path.basename(path.dirname(p)) ? `${path.basename(path.dirname(p))}/${path.basename(p)}` : base;
    return combined.length > 14 ? `…${safeSliceUtf16(combined, combined.length - 13)}` : combined;
  });
}

export function resolvePanelActionKey(cmd, arg = '') {
  const c = String(cmd || '').trim().toLowerCase(), a = String(arg || '').trim().toLowerCase();
  if (!c) return '';
  if (c === 'backups') return 'ops';
  if (TRACKED_DIRECT_PANEL_CMDS.has(c)) return c;
  return c === 'mode' && TRACKED_MODE_ARGS.has(a) ? `mode:${a}` : '';
}

export function computePanelActionScore(entry, now = Date.now()) {
  const count = Math.max(0, Number(entry?.count) || 0);
  if (count <= 0) return 0;
  const lastUsedAt = Number(entry?.lastUsedAt || 0);
  const ageDays = lastUsedAt > 0 ? Math.max(0, (now - lastUsedAt) / 86_400_000) : 365;
  return count * (0.35 + 0.65 * Math.pow(0.5, ageDays / 14));
}

export function recordPanelActionUsage(state, cmd, arg = '', now = Date.now()) {
  const key = resolvePanelActionKey(cmd, arg);
  if (!key || !state || typeof state !== 'object') return false;
  if (!state.panelActionUsage || typeof state.panelActionUsage !== 'object' || Array.isArray(state.panelActionUsage)) state.panelActionUsage = {};
  const ts = Number(now) || Date.now();
  state.panelActionUsage[key] = { count: Math.max(0, Number(state.panelActionUsage[key]?.count) || 0) + 1, lastUsedAt: ts };
  const entries = Object.entries(state.panelActionUsage);
  if (entries.length > 30) {
    entries.sort(([, a], [, b]) => computePanelActionScore(b, ts) - computePanelActionScore(a, ts));
    state.panelActionUsage = Object.fromEntries(entries.slice(0, 30));
  }
  return true;
}

function buildDynamicPanelButton(key, { mode, isTempFull, remainingMin, guardEnabled }) {
  if (PANEL_CATALOG[key]) return PANEL_CATALOG[key];
  if (key === 'mode_temp_full') return btn(isTempFull ? `⚡ 全权剩${remainingMin}m` : '⚡ 30m全权', { cmd: 'mode_temp_full', arg: '30', inplace: true }, isTempFull ? 'primary' : 'default');
  if (key === 'mode:auto') return btn('🤖 自动', { cmd: 'mode', arg: 'auto', inplace: true }, mode === 'auto' ? 'primary' : 'default');
  if (key === 'mode:plan') return btn('📖 只读', { cmd: 'mode', arg: 'plan', inplace: true }, mode === 'plan' ? 'primary' : 'default');
  if (key === 'mode:full') return btn('⚡ 常驻全权', { cmd: 'mode', arg: 'full', inplace: true }, mode === 'full' && !isTempFull ? 'primary' : 'default');
  if (key === 'guard_toggle') return btn(guardEnabled ? '🛡️ 高危审批:开' : '⚪ 高危审批:关', { cmd: 'guard_toggle', inplace: true });
  return null;
}

export function buildFrequentPanelButtons({ panelActionUsage, mode = 'auto', isTempFull = false, remainingMin = 0, guardEnabled = true, maxItems = 4, now = Date.now() } = {}) {
  const limit = Math.max(0, Math.min(5, Number(maxItems) || 4));
  if (!panelActionUsage || typeof panelActionUsage !== 'object' || limit === 0) return [];
  const ctx = { mode, isTempFull, remainingMin, guardEnabled };
  return Object.entries(panelActionUsage)
    .map(([key, meta]) => ({ button: Number(meta?.count || 0) > 0 ? buildDynamicPanelButton(key, ctx) : null, score: computePanelActionScore(meta, now), lastUsedAt: Number(meta?.lastUsedAt || 0), count: Number(meta?.count || 0) }))
    .filter((x) => Boolean(x.button))
    .sort((a, b) => (Math.abs(b.score - a.score) > 1e-6 ? b.score - a.score : b.lastUsedAt !== a.lastUsedAt ? b.lastUsedAt - a.lastUsedAt : b.count - a.count))
    .slice(0, limit).map((x) => x.button);
}

export function isValidCommandPrefix(raw) {
  const s = String(raw || '').trim();
  return Boolean(s && !s.includes('..') && /^\/[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u.test(s));
}

export function getActivePendingCommand(chatState, now = Date.now()) {
  const p = chatState?.pendingCommand;
  if (!p || typeof p !== 'object') return null;
  const prefix = String(p.prefix || '').trim(), armedAt = Number(p.armedAt || 0);
  if (!isValidCommandPrefix(prefix) || (armedAt > 0 && now - armedAt > PENDING_COMMAND_TTL_MS)) return null;
  const template = typeof p.template === 'string' ? p.template.trim().slice(0, 48) : '';
  return { prefix, kind: p.kind === 'skill' ? 'skill' : 'builtin', armedAt, ...(template ? { template } : {}) };
}

export function consumePendingCommand(chatState, rawText, { hasAttachments = false, now = Date.now() } = {}) {
  const original = chatState?.pendingCommand;
  if (!original) return { applied: false, expired: false, superseded: false, stateChanged: false, prefix: '' };
  const active = getActivePendingCommand(chatState, now);
  chatState.pendingCommand = null;
  if (!active) return { applied: false, expired: true, superseded: false, stateChanged: true, prefix: '' };
  const trimmed = String(rawText || '').trim();
  if (trimmed.startsWith('/')) return { applied: false, expired: false, superseded: true, stateChanged: true, prefix: '' };
  if (!trimmed && !hasAttachments) { chatState.pendingCommand = original; return { applied: false, expired: false, superseded: false, stateChanged: false, prefix: '' }; }
  return { applied: true, expired: false, superseded: false, stateChanged: true, prefix: active.template ? `${active.prefix} ${active.template}` : active.prefix };
}

function getModeAndNotifyView(chatState, config) {
  const cwd = chatState?.cwd || config?.agy?.defaultCwd || os.homedir(), mode = chatState?.mode || config?.agy?.defaultMode || 'auto';
  const model = chatState?.model || config?.agy?.defaultModel || '', effort = chatState?.effort || config?.agy?.defaultEffort || '';
  const rawExpiresAt = Number(chatState?.fullExpiresAt || 0), isTempFull = mode === 'full' && rawExpiresAt > Date.now();
  const remainingMin = isTempFull ? Math.max(1, Math.ceil((rawExpiresAt - Date.now()) / 60000)) : 0;
  const modeDisplay = isTempFull ? `\`full\`（⏱️ 临时全权，约 ${remainingMin} 分钟后自动切回 \`${chatState?.fullRevertMode || 'auto'}\`）` : `\`${mode}\``;
  const notifyMode = resolveStopNotifyMode(config), idleSeconds = Math.max(10, Number(config?.notifications?.awayIdleSeconds || 120)), awayMin = Math.max(1, Math.round(idleSeconds / 60));
  const notifyLabel = notifyMode === 'on' ? '🔔 始终提醒' : notifyMode === 'away' ? `🧠 仅离开电脑时（空闲 ≥ ${awayMin}m）` : '🔕 已关闭';
  return { cwd, mode, model, effort, isTempFull, remainingMin, modeDisplay, notifyMode, idleSeconds, awayMin, notifyLabel };
}

const formatCardTimeoutLabel = (sec) => { const n = Number(sec); return !n || n <= 0 ? '不限时' : Math.floor(n) >= 60 ? `${Math.round(Math.floor(n) / 60)} 分钟（${Math.floor(n)}s）` : `${Math.floor(n)} 秒`; };
function resolveTimeoutDisplay(chatState, config) {
  const parse = (v) => (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : null);
  const globalSec = parse(config?.agy?.timeoutSeconds) ?? 3600, cSec = parse(chatState?.timeoutSeconds), effectiveSec = cSec ?? globalSec;
  return { effectiveSec, globalSec, hasOverride: cSec !== null, effectiveLabel: formatCardTimeoutLabel(effectiveSec), globalLabel: formatCardTimeoutLabel(globalSec) };
}

export function buildControlPanelCard({ chatState, config, isRunning = false, uptimeText = '', queueLength = 0, threadRootId = '', activeParallelCount = 0, parkedSessionCount = 0, maxConcurrentRuns = 4, panelActionUsage = null, quotaWarning = '' }) {
  const v = getModeAndNotifyView(chatState, config), convId = chatState?.conversationId || '', quickDirs = discoverQuickDirs(config, v.cwd), canonicalCwd = canonicalizeDirPath(v.cwd);
  const isPinned = new Set((Array.isArray(config?.agy?.favoriteDirs) ? config.agy.favoriteDirs : []).map((d) => canonicalizeDirPath(d)).filter(Boolean)).has(canonicalCwd);
  const activePendingCmd = getActivePendingCommand(chatState), pendingHandoff = chatState.pendingHandoff;
  const statusBadges = `${queueLength > 0 ? `（排队 ${queueLength} 条）` : ''}${activeParallelCount > 1 ? ` · 全局并行 ${activeParallelCount}/${maxConcurrentRuns}` : ''}${parkedSessionCount > 0 ? ` · 后台保活 ${parkedSessionCount}` : ''}`;
  const lines = [
    threadRootId ? `- **所属话题**：\`${threadRootId.slice(0, 12)}\`（独立并行会话）` : '',
    `- **工作目录**：\`${v.cwd}\``, `- **执行模式**：${v.modeDisplay}`, `- **当前模型**：\`${v.model || 'default (随 CLI 配置)'}\``,
    quotaWarning ? `- **额度预警**：${quotaWarning}` : '', `- **推理强度**：\`${v.effort || 'default (随 CLI 配置)'}\``, `- **电脑端提醒**：${v.notifyLabel}`,
    `- **当前会话**：\`${convId ? convId.slice(0, 8) : '(未开始，下条消息新建)'}\`${chatState?.originDesktopSession?.id ? ` · 关联桌面 \`${chatState.originDesktopSession.id.slice(0, 8)}\`` : ''}`,
    pendingHandoff ? `- **待注入上下文**：已挂接电脑端「${(pendingHandoff.title || '').slice(0, 24)}」（下条消息自动注入）` : '',
    activePendingCmd ? `- **已预选命令**：\`${activePendingCmd.prefix}\`（下条消息自动拼接）` : '',
    `- **运行状态**：${isRunning ? '⏳ 正在执行任务' : '🟢 空闲'}${statusBadges}`, uptimeText ? `- **守护进程在线**：\`${uptimeText}\`` : '',
  ].filter(Boolean);
  const activeRow = [...(isRunning ? [ipBtn('🛑 立即中止', 'stop', {}, 'danger')] : []), ...(queueLength > 0 ? [ipBtn(`📋 队列(${queueLength})`, 'queue_list')] : []), ...(activePendingCmd ? [ipBtn(`❌ 取消 ${truncateSafe(activePendingCmd.prefix, 9)}`, 'clear_pending_cmd', {}, 'danger')] : []), ...(activeParallelCount > 0 || parkedSessionCount > 0 ? [PANEL_CATALOG.running_list] : [])];
  const topQuickDirs = quickDirs.slice(0, 3), quickLabels = formatQuickDirLabels(topQuickDirs, os.homedir());
  const quickDirRow = [...topQuickDirs.map((d, i) => ipBtn(`📂 ${quickLabels[i]}`, 'cd', { arg: d }, canonicalizeDirPath(d) === canonicalCwd ? 'primary' : 'default')), ipBtn(isPinned ? '📌 取消收藏' : '📌 收藏目录', 'pin')];
  const modeCtx = { mode: v.mode, isTempFull: v.isTempFull, remainingMin: v.remainingMin, guardEnabled: resolveRiskyApprovalEnabled(config) };
  const frequentRow = buildFrequentPanelButtons({ panelActionUsage, ...modeCtx, maxItems: 4 });
  return buildSectionedCard({
    title: '⚙️ Antigravity 控制面板', template: isRunning ? 'wathet' : 'blue', markdown: lines.join('\n'),
    sections: [
      ...(activeRow.length > 0 ? [{ divider: false, rows: [activeRow] }] : []),
      ...(frequentRow.length > 0 ? [{ title: '⭐ 常用操作', divider: true, rows: [frequentRow] }] : []),
      { title: '💬 会话与跨端', divider: true, rows: [[PANEL_CATALOG.new, PANEL_CATALOG.sessions, PANEL_CATALOG.desktop_list, PANEL_CATALOG.handoff]] },
      { title: '📂 任务与工作区', divider: true, rows: [[PANEL_CATALOG.skills_menu, PANEL_CATALOG.tasks, PANEL_CATALOG.dirs, PANEL_CATALOG.git], quickDirRow] },
      { title: '🛡️ 权限与配置', divider: true, rows: [['mode:auto', 'mode:plan', 'mode_temp_full', 'mode:full'].map((k) => buildDynamicPanelButton(k, modeCtx)), [PANEL_CATALOG.models, PANEL_CATALOG.effort_menu, ipBtn('🛠️ 设置', 'system_menu'), ipBtn('🔄 刷新', 'panel'), ipBtn('❓ 帮助', 'help')]] },
    ],
    footer: '安全提示：按需点「⚡ 30m全权」· 通知/高危审批/重启在「🛠️ 设置」',
  });
}

export function buildNewSessionCard({ chatState, config, threadRootId = '', inplace = false } = {}) {
  const v = getModeAndNotifyView(chatState, config), timeoutInfo = resolveTimeoutDisplay(chatState, config);
  const ip = inplace ? { inplace: true } : {};
  const lines = [...(threadRootId ? [`- **所属话题**：\`${threadRootId.slice(0, 12)}\`（独立并行会话）`] : []), `- **工作目录**：\`${v.cwd}\``, `- **执行模式**：${v.modeDisplay}`, `- **当前模型**：\`${v.model || 'default (随 CLI 配置)'}\``, `- **推理强度**：\`${v.effort || 'default (随 CLI 配置)'}\``, `- **单轮超时**：\`${timeoutInfo.effectiveLabel}\``, '', '下条消息将以上述配置开启全新上下文。'];
  return buildCard({
    title: '🆕 已开启新对话', template: 'green', markdown: lines.join('\n'),
    buttonRows: [
      [btn('📁 切换目录', { cmd: 'dirs', ...ip }), btn('🧠 模型', { cmd: 'models', ...ip }), btn('🎛️ 强度', { cmd: 'effort_menu', ...ip })],
      [btn('🧩 命令', { cmd: 'skills_menu', ...ip }), btn(inplace ? '⬅️ 返回面板' : '⚙️ 控制面板', { cmd: 'panel', ...ip })],
    ],
    footer: '目录或模型不对可直接点上方按钮调整，然后发送任务',
  });
}

export function buildSystemSettingsCard({ config, chatState = null, isRunning = false, uptimeText = '', pluginVersion = '' } = {}) {
  const guardEnabled = resolveRiskyApprovalEnabled(config), timeoutSec = Math.max(15, Math.min(160, Number(config?.security?.approvalTimeoutSeconds || 120)));
  const { notifyLabel } = getModeAndNotifyView(chatState, config), timeoutInfo = resolveTimeoutDisplay(chatState, config), defaultTopic = String(config?.notifications?.defaultTopicChatId || '').trim();
  const lines = [
    `- **高危命令审批**：${guardEnabled ? `🛡️ 已开启（超时 \`${timeoutSec}s\` 自动拒绝）` : '⚪ 已关闭'}`, `- **桌面端完成提醒**：${notifyLabel}`,
    `- **单轮超时**：\`${timeoutInfo.effectiveLabel}\`${timeoutInfo.hasOverride ? `（本会话覆盖；全局 \`${timeoutInfo.globalLabel}\`）` : '（全局默认）'}`,
    `- **默认接管话题群**：\`${defaultTopic || '自动记忆最近活跃话题群'}\``, `- **任务状态**：${isRunning ? '⏳ 有任务运行中' : '🟢 空闲'}${uptimeText ? ` · 守护进程在线 \`${uptimeText}\`` : ''}`,
    pluginVersion ? `- **插件版本**：\`${pluginVersion}\`` : '',
  ].filter(Boolean);
  return buildSectionedCard({
    title: '🛠️ 设置', template: 'blue', markdown: lines.join('\n'),
    sections: [
      { title: '🔒 安全与提醒', divider: true, rows: [[ipBtn(guardEnabled ? '🛡️ 高危审批:开' : '⚪ 高危审批:关', 'guard_toggle', { fromSystem: true }, guardEnabled ? 'primary' : 'default'), ipBtn('🔔 桌面提醒设置', 'notify_menu'), ipBtn('⏱️ 单轮超时', 'timeout_menu'), ipBtn('🔐 应用权限自检', 'scopes')]] },
      { title: '⚙️ 运维与控制', divider: true, rows: [[PANEL_CATALOG.usage, ipBtn('⬆️ 检查更新', 'update_check'), PANEL_CATALOG.safe_restart, ipBtn('⏪ 快照与回滚', 'ops'), ipBtn('⬅️ 返回面板', 'panel')]] },
    ],
    footer: '可在话题群发 /topic set 绑定默认群 · /guard on|off 切换审批 · /timeout <时长> · /update 检查更新',
  });
}

export function buildPanelHelpCard() {
  const markdown = [
    '- `⭐ 常用操作`：自动按点击频次与最近使用动态置顶前 4 个高频按钮（含系统二级页快捷入口）', '',
    '**💬 会话与跨端**', '- `🆕 新对话`：清空当前上下文，下条消息开启全新会话', '- `🗂️ 最近会话`：查看并切换近期手机 / CLI 历史会话',
    '- `💻 电脑对话`：查看电脑端 Antigravity IDE / CLI 对话，支持「🧵 新开话题接管」或「📱 当前对话接管」',
    '- `💻 交回电脑`：复制 `agy --conversation` 终端接续命令或桌面端交接提示词，无缝交回电脑继续', '',
    '**📂 任务与工作区**', '- `✅ 飞书待办`：查看并快速完成你的飞书任务列表', '- `📁 切换目录`：可视化切换工作目录（支持翻页与显示隐藏目录）',
    '- `🌿 Git`：查看当前仓库分支、改动文件与最近提交', '- `📂 快捷目录 / 📌 收藏目录`：一键跳回常用目录或收藏/取消收藏当前目录', '',
    '**🛡️ 权限与配置**', '- `🤖 自动` / `📖 只读`：智能平衡自动执行，或只分析规划不改任何文件',
    '- `⚡ 30m全权` / `⚡ 常驻全权`：放开 Shell / MCP 执行权限（30m全权到期后自动降权）', '- `🧠 模型` / `🎛️ 强度`：切换当前会话使用的模型与推理深度',
    '- `🛠️ 设置`：集中管理高危命令审批、桌面完成提醒、单轮超时、应用权限自检、📊 账户额度（`/usage`）、检查更新、安全重启与快照回滚',
    '- `🔄 刷新`：立即同步最新运行状态、目录与队列计数',
  ].join('\n');
  return buildCard({ title: '❓ 控制面板功能说明', template: 'blue', markdown, buttonRows: [[ipBtn('📖 查看全部斜杠指令', 'help_commands', {}, 'primary'), PANEL_CATALOG.skills_menu, ipBtn('⬅️ 返回面板', 'panel')]], footer: '提示：直接发 /help 或点上方按钮查看全部文字指令 · 话题群发 /topic set 可绑定默认接管群' });
}

function readSkillMeta(skillMdPath, fallbackName) {
  let raw = '', fd = null;
  try { fd = fs.openSync(skillMdPath, 'r'); const buf = Buffer.alloc(2048); raw = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0)); }
  catch { return null; } finally { if (fd !== null) try { fs.closeSync(fd); } catch {} }
  let name = fallbackName, description = '';
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1];
  if (fm) {
    name = fm.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, '') || name;
    description = fm.match(/^description:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, '') || '';
  }
  return { name, description: truncateSafe(description.replace(/\s+/g, ' ').trim(), 71) };
}

export function clearSkillsCache() { skillsCache.clear(); childDirCache.clear(); realpathCache.clear(); searchCandidateCache.clear(); }

export function discoverLocalSkills({ homeDir = os.homedir(), maxSkills = 20 } = {}) {
  const cappedMax = Math.max(1, Math.min(40, Number(maxSkills) || 20)), cacheKey = `${path.resolve(homeDir || os.homedir())}:${cappedMax}`;
  const cached = skillsCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < SKILLS_CACHE_TTL_MS) return cached.items;
  const candidates = [];
  const collect = (parentDir, source) => { for (const dirName of listChildDirsSafe(parentDir)) { const skillMd = path.join(parentDir, dirName, 'SKILL.md'); if (fs.existsSync(skillMd)) candidates.push({ skillMd, fallbackName: dirName, source }); } };
  collect(path.join(homeDir, '.gemini', 'config', 'skills'), 'config');
  collect(path.join(homeDir, '.agents', 'skills'), 'agents');
  const pluginsRoot = path.join(homeDir, '.gemini', 'config', 'plugins');
  for (const pluginName of listChildDirsSafe(pluginsRoot)) collect(path.join(pluginsRoot, pluginName, 'skills'), pluginName);
  const byKey = new Map();
  for (const item of candidates) { const meta = readSkillMeta(item.skillMd, item.fallbackName); if (meta?.name && !byKey.has(meta.name.toLowerCase())) byKey.set(meta.name.toLowerCase(), { ...meta, source: item.source }); }
  const discovered = [...byKey.values()].filter((i) => isValidCommandPrefix(`/${i.name}`)).sort((a, b) => a.name.localeCompare(b.name)).slice(0, cappedMax);
  skillsCache.set(cacheKey, { ts: Date.now(), items: discovered });
  return discovered;
}

export function buildAgySkillsCard({ skills = null, homeDir = os.homedir(), pendingCommand = null, skillPage = 0, skillPageSize = 9 } = {}) {
  const resolvedSkills = (Array.isArray(skills) ? skills : discoverLocalSkills({ homeDir })).filter((i) => i?.name && isValidCommandPrefix(`/${i.name}`));
  const activePending = pendingCommand && typeof pendingCommand === 'object' ? getActivePendingCommand({ pendingCommand }) : null;
  const activePrefix = activePending ? activePending.prefix : '';
  const perPage = Math.max(3, Math.min(12, Number(skillPageSize) || 9)), totalPages = Math.max(1, Math.ceil(resolvedSkills.length / perPage));
  const safePage = Math.max(0, Math.min(totalPages - 1, Math.floor(Number(skillPage) || 0))), visibleSkills = resolvedSkills.slice(safePage * perPage, safePage * perPage + perPage);
  const lines = [
    ...(activePrefix ? [`🎯 **已预选命令前缀**：\`${sanitizeForFeishuMarkdown(activePending?.template ? `${activePrefix} ${activePending.template}` : activePrefix)}\``, `> 直接发文字、语音、截图或引用消息，插件会自动拼成 \`${sanitizeForFeishuMarkdown(activePending?.template ? `${activePrefix} ${activePending.template}` : activePrefix)} <你的内容>\` 执行；再点一次按钮或点「❌ 取消预选」可取消。`, ''] : []),
    '**⚡ agy 常用内置命令（点击下方按钮直接预选前缀，免复制）：**',
    '- `/compact`：压缩当前对话上下文（长对话提速省 token，点击立即执行）', '- `/plan <任务>`：先只读调研规划再动手执行（配专属审批看板）',
    '- `/grill-me <需求>`：交互式追问对齐需求细节与架构取舍', '- `/boost <复杂任务>`：深度思考、多角度规划与严格校验',
    '- `/goal <长耗时任务>`：持续推进直到目标达成（配启动检查 & 进度看板）', '- `/schedule <定时任务>`：设置一次性提醒或周期性 cron（配调度看板）',
    '- `/browser <网页任务>`：操控浏览器搜索或操作网页', '- `/learn <规则>`：把本次踩坑或偏好沉淀为长期规则',
    '- `/teamwork` / `/swarm <任务>`：多 Agent 分工协同（配成员状态看板，建议话题楼使用）', '- `/agy /<命令>`：强制透传与飞书插件重名的 `agy` 原始命令（如 `/agy /help`）', '',
    `**🧩 本机已安装技能（Skills，共 ${resolvedSkills.length} 个${totalPages > 1 ? ` · 第 ${safePage + 1}/${totalPages} 页` : ''}）：**`,
    ...(resolvedSkills.length === 0 ? ['- _（暂未扫描到本地 SKILL.md，可检查 `~/.gemini/config/skills/` 或 `~/.agents/skills/`）_'] : visibleSkills.map((s) => `- \`/${sanitizeForFeishuMarkdown(s.name)}\`${s.description ? `：${sanitizeForFeishuMarkdown(s.description)}` : ''}`)),
    '', '💡 用法：点下方任意命令/技能按钮即可预选前缀，或打开「📊 专属命令看板」进行启动配置、进度追踪与方案审批。',
  ];
  const builtinButtons = [btn('🗜️ /compact', { cmd: 'run_agy_cmd', arg: '/compact' }, activePrefix ? 'default' : 'primary'), ...AGY_PRESET_COMMANDS.map((i) => ipBtn(activePrefix === i.prefix ? `✅ ${i.prefix}` : `${i.icon} ${i.prefix}`, 'arm_cmd', { arg: i.prefix, kind: 'builtin', skillPage: safePage }, activePrefix === i.prefix ? 'primary' : 'default'))];
  const sections = [
    { title: '⚡ 常用命令（点选预填前缀，/compact 直接执行）', divider: true, rows: chunkButtons(builtinButtons, 4) },
    { title: '📊 专属命令看板（启动配置 / 进度监控 / 审批闭环）', divider: true, rows: [[ipBtn('🎯 Goal 看板', 'cmd_board', { board: 'goal' }), ipBtn('🐝 Swarm 看板', 'cmd_board', { board: 'swarm' }), ipBtn('⏰ 定时看板', 'cmd_board', { board: 'schedule' }), ipBtn('🧭 Plan 看板', 'cmd_board', { board: 'plan' })]] },
  ];
  if (visibleSkills.length > 0) {
    const skillRows = chunkButtons(visibleSkills.map((s) => { const p = `/${s.name}`, sel = activePrefix === p; return ipBtn(`${sel ? '✅' : '🧩'} ${truncateSafe(s.name, 13)}`, 'arm_cmd', { arg: p, kind: 'skill', skillPage: safePage }, sel ? 'primary' : 'default'); }), 3);
    const pager = pagerButtons('skills_menu', safePage, totalPages);
    if (pager.length > 0) skillRows.push(pager);
    sections.push({ title: totalPages > 1 ? `🧩 本机技能（点选预填 · 第 ${safePage + 1}/${totalPages} 页）` : '🧩 本机技能（点选预填 /技能名）', divider: true, rows: skillRows });
  }
  sections.push({ divider: true, rows: [[...(activePrefix ? [ipBtn('❌ 取消预选', 'clear_pending_cmd', { fromSkills: true, skillPage: safePage }, 'danger')] : []), ipBtn('📖 插件指令', 'help_commands'), ipBtn('📘 面板说明', 'help'), ipBtn('⬅️ 返回面板', 'panel')]] });
  return buildSectionedCard({ title: '🧩 agy 命令与本机技能', template: activePrefix ? 'wathet' : 'blue', markdown: lines.join('\n'), sections, footer: '发 / 或 /skills 可随时唤出 · 可在飞书机器人悬浮菜单配置 event_key: menu_commands' });
}

export function buildDirsCard({ chatState, config, page = 0, pageSize = 12, showHidden }) {
  const cwd = path.resolve(chatState?.cwd || config?.agy?.defaultCwd || os.homedir()), home = path.resolve(os.homedir()), parentDir = path.dirname(cwd);
  const includeHidden = showHidden !== undefined ? Boolean(showHidden) : Boolean(chatState?.showHiddenDirs), canonicalCwd = canonicalizeDirPath(cwd);
  const favoriteSeen = new Set(), favorites = [];
  for (const raw of Array.isArray(config?.agy?.favoriteDirs) ? config.agy.favoriteDirs : []) {
    if (!raw) continue;
    const resolved = path.resolve(raw);
    if (!isExistingDir(resolved)) continue;
    const can = canonicalizeDirPath(resolved);
    if (!favoriteSeen.has(can)) { favoriteSeen.add(can); favorites.push(resolved); }
  }
  const isPinned = favoriteSeen.has(canonicalCwd);
  let allSubDirs = [], hiddenCount = 0, readErr = '';
  try {
    const names = fs.readdirSync(cwd, { withFileTypes: true }).filter((e) => isDirectoryEntry(cwd, e)).map((e) => e.name);
    hiddenCount = names.filter((n) => n.startsWith('.')).length;
    allSubDirs = (includeHidden ? names : names.filter((n) => !n.startsWith('.'))).sort((a, b) => (includeHidden && a.startsWith('.') !== b.startsWith('.') ? (a.startsWith('.') ? -1 : 1) : a.localeCompare(b)));
  } catch (err) { readErr = err?.message || '无法读取目录'; }
  const perPage = Math.max(3, Math.min(18, Number(pageSize) || 12)), totalPages = Math.max(1, Math.ceil(allSubDirs.length / perPage));
  const safePage = Math.max(0, Math.min(totalPages - 1, Math.floor(Number(page) || 0))), startIdx = safePage * perPage, subDirs = allSubDirs.slice(startIdx, startIdx + perPage);
  const hiddenHint = hiddenCount > 0 ? `（另有 ${hiddenCount} 个隐藏目录）` : '', pageHint = totalPages > 1 ? `（第 ${safePage + 1}/${totalPages} 页，显示 ${startIdx + 1}–${startIdx + subDirs.length}）` : '';
  const dirSummaryLine = readErr ? `- **子目录读取失败**：\`${readErr}\`` : includeHidden ? (allSubDirs.length > 0 ? `- **子目录（含隐藏）**：共 ${allSubDirs.length} 个（隐藏 ${hiddenCount} 个）${pageHint}` : '- **子目录（含隐藏）**：当前目录下暂无子文件夹') : (allSubDirs.length > 0 ? `- **可见子目录**：共 ${allSubDirs.length} 个${hiddenHint}${pageHint}` : `- **可见子目录**：当前目录下暂无可见子文件夹${hiddenHint}`);
  const favSlice = favorites.slice(0, 6), favLabels = favSlice.length > 0 ? formatQuickDirLabels(favSlice, home) : [], pagerRow = pagerButtons('dirs', safePage, totalPages);
  return buildCard({
    title: '📁 目录浏览与切换', template: 'blue',
    markdown: [`- **当前目录**：\`${cwd}\``, `- **收藏目录**：${favorites.length} 个${isPinned ? '（当前目录已收藏）' : ''}`, dirSummaryLine].join('\n'),
    buttonRows: [
      [ipBtn('⬅️ 返回面板', 'panel'), ...(parentDir !== cwd ? [ipBtn('⬆️ 上一级', 'dir_nav', { arg: parentDir })] : []), ipBtn('🏠 ~', 'dir_nav', { arg: home }, cwd === home ? 'primary' : 'default'), ipBtn(isPinned ? '📌 取消收藏' : '📌 收藏此目录', 'pin_in_dirs', { page: safePage }), ipBtn(includeHidden ? '👁️ 隐藏:开' : '🙈 显示隐藏', 'dirs', { page: 0, showHidden: !includeHidden }, includeHidden ? 'primary' : 'default')],
      ...chunkButtons(favSlice.map((d, i) => ipBtn(`⭐ ${favLabels[i]}`, 'dir_nav', { arg: d }, canonicalizeDirPath(d) === canonicalCwd ? 'primary' : 'default')), 3),
      ...chunkButtons(subDirs.map((n) => ipBtn(`📁 ${truncateSafe(n, 13)}`, 'dir_nav', { arg: path.join(cwd, n) })), 3),
      ...(pagerRow.length > 0 ? [pagerRow] : []),
    ],
    footer: '点子目录进入，支持翻页与显示隐藏目录（如 .gemini）；也可发 /dirs -a 或 /cd <关键词>',
  });
}

function formatShortTimestamp(isoStr) {
  if (!isoStr) return '-';
  const d = new Date(isoStr);
  return Number.isNaN(d.getTime()) ? String(isoStr).slice(0, 16) : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function buildOpsCard({ snapshots = [], currentHash = '', runningHash = '', checkResult = null, isRunning = false, confirmSnapshot = null } = {}) {
  const hasUnappliedChanges = Boolean(currentHash && runningHash && currentHash !== runningHash);
  const lines = [
    `- **运行中版本**：\`${runningHash ? runningHash.slice(0, 8) : '-'}\``,
    `- **磁盘代码版本**：\`${currentHash ? currentHash.slice(0, 8) : '-'}\` ${hasUnappliedChanges ? '（⚠️ 有新改动待重启生效）' : '（✅ 与运行版本一致）'}`,
    `- **任务状态**：${isRunning ? '⏳ 有任务运行中（重启/回滚前请先中止）' : '🟢 空闲，可安全操作'}`,
    ...(checkResult ? (checkResult.ok ? [`- **最近体检**：✅ 通过（检查 ${checkResult.checkedFiles.length} 个脚本，耗时 ${checkResult.durationMs}ms）`] : [`- **最近体检**：❌ 发现 ${checkResult.errors.length} 处错误`, ...checkResult.errors.slice(0, 5).map((e) => `  - \`${e.file}\` [${e.stage}]：\`${sanitizeForFeishuMarkdown(String(e.error || '').replace(/\s+/g, ' ').trim().slice(0, 140))}\``)]) : []),
    '', '**已存档快照（最多 5 个）：**',
    ...(snapshots.length === 0 ? ['- _（暂无历史快照，点击「📸 保存快照」或重启后自动创建）_'] : snapshots.slice(0, 5).map((s, i) => `${i + 1}. \`${s.shortHash}\` · ${formatShortTimestamp(s.createdAt)} · ${s.reason}${s.hash === currentHash ? ' ✅(磁盘当前)' : ''}`)),
  ];
  if (confirmSnapshot) {
    lines.push('', `⚠️ **确认回滚**：将恢复到快照 \`${confirmSnapshot.shortHash}\`（${formatShortTimestamp(confirmSnapshot.createdAt)}，${confirmSnapshot.reason}）并自动重启守护进程？`);
    return buildCard({ title: '⚠️ 确认回滚快照', template: 'orange', markdown: lines.join('\n'), buttonRows: [[ipBtn('⚠️ 确认回滚并重启', 'rollback_exec', { arg: confirmSnapshot.id }, 'danger'), ipBtn('取消', 'ops'), ipBtn('⬅️ 返回面板', 'panel')]], footer: '每次启动自动存档已知可用快照 · 安全重启前自动执行语法与导入预检' });
  }
  const otherSnaps = snapshots.filter((s) => s.hash !== currentHash);
  const row1 = [ipBtn('♻️ 安全重启', 'safe_restart', {}, hasUnappliedChanges ? 'primary' : 'default'), ipBtn('🧪 代码体检', 'preflight'), ipBtn('📸 保存快照', 'snapshot'), ipBtn('🧹 磁盘瘦身', 'conversations_compact_preview'), ipBtn('⬅️ 返回面板', 'panel')];
  const row2 = [...(otherSnaps[0] ? [ipBtn(`⏪ 回滚上一版 (${otherSnaps[0].shortHash})`, 'rollback_confirm', { arg: otherSnaps[0].id }, 'danger')] : []), ...otherSnaps.slice(1, 4).map((s) => ipBtn(`🕰️ ${formatShortTimestamp(s.createdAt)} (${s.shortHash})`, 'rollback_confirm', { arg: s.id }))];
  return buildCard({ title: '🛡️ 运维与自迭代（重启 / 回滚）', template: checkResult && !checkResult.ok ? 'red' : hasUnappliedChanges ? 'wathet' : 'blue', markdown: lines.join('\n'), buttonRows: row2.length > 0 ? [row1, ...chunkButtons(row2, 2)] : [row1], footer: '每次启动自动存档已知可用快照 · 安全重启前自动执行语法与导入预检' });
}

export function buildPluginUpdateCard({ updateInfo = null, isRunning = false, updateResult = null, error = '' } = {}) {
  const info = updateInfo || {}, localVer = info.localVersion ? `v${info.localVersion}` : '未知';
  const lines = [
    `- **当前版本**：\`${localVer}${info.localCommit ? ` (${info.localCommit})` : ''}\``,
    `- **安装方式**：${info.installType === 'git' ? `Git 仓库（分支 \`${info.branch || '-'}\`，跟踪 \`${info.upstreamRef || '未配置'}\`）` : '非 Git 安装（压缩包 / 静态目录）'}`,
    info.latestRelease ? `- **最新 Release**：\`${sanitizeForFeishuMarkdown(info.latestRelease.tagName || '')}\`${info.latestRelease.publishedAt ? ` · ${String(info.latestRelease.publishedAt).slice(0, 10)}` : ''}${info.hasNewRelease ? '（🆕 有新版发布）' : '（✅ 已对齐）'}` : info.releaseError ? `- **最新 Release**：⚠️ 查询失败（\`${sanitizeForFeishuMarkdown(info.releaseError)}\`）` : '- **最新 Release**：暂未查询到正式 Release（以远端分支提交为准）',
  ];
  if (info.installType === 'git') {
    if (info.gitFetchError) lines.push(`- **远端同步**：⚠️ \`git fetch\` 失败（\`${sanitizeForFeishuMarkdown(info.gitFetchError)}\`）`);
    else if (!info.upstreamRef) lines.push('- **远端提交**：⚠️ 未检测到上游跟踪分支（`origin/main`）');
    else {
      const refDesc = [info.remoteVersion ? `v${info.remoteVersion}` : '', info.remoteCommit].filter(Boolean).join(' · ');
      lines.push(info.behindCount > 0 ? `- **远端提交**：🆕 领先本地 **${info.behindCount}** 个提交${refDesc ? `（\`${refDesc}\`）` : ''}` : `- **远端提交**：✅ 已同步最新${refDesc ? `（\`${refDesc}\`）` : ''}`);
      if (info.aheadCount > 0) lines.push(`- **本地提交**：⚠️ 存在 **${info.aheadCount}** 个未推送本地提交`);
    }
    if (info.isDirty) { const sample = (info.dirtyFiles || []).slice(0, 4).map((f) => `\`${f}\``).join('、'); lines.push(`- **工作区状态**：⚠️ 有未提交本地改动${sample ? `（${sample}）` : ''}`); }
  }
  if (Array.isArray(info.incomingCommits) && info.incomingCommits.length > 0) {
    lines.push('', `**待更新提交（最近 ${Math.min(6, info.incomingCommits.length)} 条）：**`, ...info.incomingCommits.slice(0, 6).map((c) => `- \`${c.hash}\` ${sanitizeForFeishuMarkdown(String(c.subject || '').slice(0, 80))}${c.date ? ` (${c.date})` : ''}`), ...(info.behindCount > 6 ? [`- _…共 ${info.behindCount} 个新提交_`] : []));
  }
  if (info.hasNewRelease && info.latestRelease?.bodySummary) lines.push('', '**Release 说明摘要：**', sanitizeForFeishuMarkdown(info.latestRelease.bodySummary));
  if (error) lines.push('', `❌ **操作失败**：${sanitizeForFeishuMarkdown(String(error))}`);
  else if (updateResult && !updateResult.ok && updateResult.error) lines.push('', `❌ **升级未完成**：${sanitizeForFeishuMarkdown(String(updateResult.error))}`);
  else if (info.hasUpdate && !info.canAutoUpdate && info.autoUpdateBlockedReason) lines.push('', `⚠️ **暂不能一键自动升级**：${sanitizeForFeishuMarkdown(info.autoUpdateBlockedReason)}`, info.installType === 'git' ? '- 如需手动升级，请在本机插件目录执行：`git pull --ff-only && node scripts/cli.mjs safe-restart`' : `- 请前往仓库发布页下载最新版：${info.repoUrl || 'https://github.com/handais/antigravity-feishu-remote'}/releases`);
  else if (info.hasUpdate && info.canAutoUpdate) lines.push('', isRunning ? '⏳ **当前有任务运行或排队中**：请等待任务结束或中止后再点击「🚀 一键安全升级」。' : '🛡️ **安全升级流程**：自动备份快照 → `git merge --ff-only` → 必要时安装依赖 → 语法与导入预检（失败自动回滚）→ 安全重启。');
  else if (!info.gitFetchError && !info.releaseError) lines.push('', '✅ **当前已是最新版本，无需升级。**');

  const canUpgradeNow = Boolean(info.hasUpdate && info.canAutoUpdate), hasErr = Boolean(error || (updateResult && !updateResult.ok));
  return buildCard({
    title: hasErr ? '❌ 插件更新失败' : info.hasUpdate ? '⬆️ 发现插件更新' : '✅ 插件已是最新版本',
    template: hasErr ? 'red' : info.hasUpdate ? (canUpgradeNow ? 'wathet' : 'orange') : 'green',
    markdown: lines.join('\n'),
    buttonRows: [[...(canUpgradeNow ? [ipBtn('🚀 一键安全升级', 'update_exec', {}, 'primary')] : []), ipBtn('🔄 重新检查', 'update_check'), ...(canUpgradeNow ? [] : [ipBtn('⏪ 快照与回滚', 'ops')]), ipBtn('🛠️ 返回设置', 'system_menu'), ipBtn('⬅️ 返回面板', 'panel')]],
    footer: '支持 /update 指令随时检查 · 升级前自动存档快照并在失败时自动回滚',
  });
}

export function searchDirsFuzzy(query, { config, currentCwd = '', limit = 8 } = {}) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const home = os.homedir(), favs = Array.isArray(config?.agy?.favoriteDirs) ? config.agy.favoriteDirs : [], favoriteSet = new Set(favs.map((d) => path.resolve(d)));
  const cacheKey = `${home}|${currentCwd}|${config?.agy?.defaultCwd || ''}|${favs.join(',')}`, hit = searchCandidateCache.get(cacheKey);
  let rawSet = hit && Date.now() - hit.ts < 5000 ? hit.rawSet : null;
  if (!rawSet) {
    rawSet = new Set();
    const pushIfDir = (p) => { if (p && isExistingDir(path.resolve(p))) rawSet.add(path.resolve(p)); };
    for (const fav of favs) pushIfDir(fav);
    if (config?.agy?.defaultCwd) pushIfDir(config.agy.defaultCwd);
    if (currentCwd) { pushIfDir(currentCwd); for (const sub of listChildDirsSafe(currentCwd, { skipNames: SKIP_SEARCH_DIRS })) rawSet.add(path.join(path.resolve(currentCwd), sub)); }
    for (const sub of listChildDirsSafe(home, { skipNames: SKIP_SEARCH_DIRS })) rawSet.add(path.join(home, sub));
    for (const r of ['Desktop', 'Projects', 'projects', 'Documents', 'Downloads', 'code', 'workspace', 'dev', path.join('Library', 'CloudStorage')]) {
      const root = path.join(home, r);
      if (!isExistingDir(root)) continue;
      rawSet.add(root);
      for (const child of listChildDirsSafe(root, { skipNames: SKIP_SEARCH_DIRS })) {
        const cp = path.join(root, child); rawSet.add(cp);
        for (const grand of listChildDirsSafe(cp, { skipNames: SKIP_SEARCH_DIRS })) rawSet.add(path.join(cp, grand));
      }
    }
    if (searchCandidateCache.size > 16) searchCandidateCache.clear();
    searchCandidateCache.set(cacheKey, { ts: Date.now(), rawSet });
  }
  const scored = [];
  for (const dir of rawSet) {
    const base = path.basename(dir).toLowerCase(), score = base === q ? 100 : base.startsWith(q) ? 80 : base.includes(q) ? 60 : dir.toLowerCase().includes(q) ? 30 : 0;
    if (score > 0) scored.push({ dir, score: score + (favoriteSet.has(dir) ? 10 : 0) });
  }
  scored.sort((a, b) => b.score - a.score || a.dir.length - b.dir.length);
  const seenReal = new Set(), out = [];
  for (const item of scored) {
    const real = canonicalizeDirPath(item.dir);
    if (!seenReal.has(real)) { seenReal.add(real); out.push(item.dir); if (out.length >= limit) break; }
  }
  return out;
}

export function buildDirSearchCard({ query, matches = [], currentCwd = '' }) {
  const home = path.resolve(os.homedir()), resolvedCwd = currentCwd ? path.resolve(currentCwd) : '';
  return buildCard({
    title: '🔍 匹配到多个目录，请点击切换', template: 'blue',
    markdown: [`- **搜索关键词**：\`${sanitizeForFeishuMarkdown(query)}\``, `- **匹配目录（前 ${matches.length} 个）**：`, '', ...matches.map((d, i) => `${i + 1}. \`${d}\`${d === resolvedCwd ? ' ✅(当前)' : ''}`)].join('\n'),
    buttonRows: [...chunkButtons(matches.map((d) => ipBtn(`📂 ${formatShortDirName(d, home)}`, 'cd', { arg: d }, d === resolvedCwd ? 'primary' : 'default')), 2), [ipBtn('📁 切换目录', 'dirs'), ipBtn('⬅️ 返回面板', 'panel')]],
    footer: '点击按钮直接切换工作目录，也可发 /pin 收藏目录',
  });
}

export function buildQueuedCard({ position, queueId, promptPreview = '', runningPreview = '' }) {
  const clean = (s) => sanitizeForFeishuMarkdown(String(s || '').replace(/\s+/g, ' ').trim().slice(0, 80));
  const pClean = clean(promptPreview), rClean = clean(runningPreview);
  return buildCard({
    title: `📥 已加入任务队列（第 ${position} 位）`, template: 'wathet',
    markdown: [`- **队列位置**：第 \`${position}\` 位（当前任务完成后将自动开始）`, pClean ? `- **排队指令**：\`${pClean}\`` : '', rClean ? `- **当前运行**：\`${rClean}\`` : ''].filter(Boolean).join('\n'),
    buttonRows: [[btn('🛑 中止当前并立刻执行', { cmd: 'queue_promote', arg: queueId }, 'danger'), btn('🗑️ 取消排队', { cmd: 'queue_cancel', arg: queueId }), btn('📋 查看队列', { cmd: 'queue_list' })]],
    footer: '任务排队中 · 支持发多条指令自动接力，也可用 /queue 管理',
  });
}

export function buildQueueListCard({ running = null, queue = [] }) {
  const lines = [
    running ? `- **运行中（${Math.round((Date.now() - (running.startedAt || Date.now())) / 1000)}s）**：\`${sanitizeForFeishuMarkdown(String(running.promptPreview || '').replace(/\s+/g, ' ').trim().slice(0, 60)) || '正在处理'}\`` : '- **运行中**：空闲',
    '', `**等待队列（共 ${queue.length} 条）：**`,
    ...(queue.length === 0 ? ['- _（队列为空）_'] : queue.map((it, i) => `${i + 1}. \`${sanitizeForFeishuMarkdown(String(it?.payload?.displayPreview || it?.payload?.text || '').replace(/\s+/g, ' ').trim().slice(0, 50)) || '待执行任务'}\``)),
  ];
  const cancelButtons = queue.slice(0, 4).map((item, idx) => ipBtn(`🗑️ 取消第${idx + 1}条`, 'queue_cancel', { arg: item.id }));
  return buildCard({ title: '📋 任务排队队列', template: queue.length > 0 ? 'wathet' : 'blue', markdown: lines.join('\n'), buttonRows: [...chunkButtons(cancelButtons, 2), [...(running ? [ipBtn('🛑 中止当前任务', 'stop', {}, 'danger')] : []), ...(queue.length > 0 ? [ipBtn('🗑️ 清空队列', 'queue_clear', {}, 'danger')] : []), ipBtn('🔄 刷新', 'queue_list'), ipBtn('⬅️ 返回面板', 'panel')]] });
}

export function buildScopesCard({ scopes = [], granted = [], pending = [], applyResult = null } = {}) {
  const grantedSet = new Set(granted.map((s) => s.scopeName)), hasScope = (n) => grantedSet.has(n) || (n.startsWith('docx:document:') && grantedSet.has('docx:document'));
  const lines = [
    `- **总计已授权权限**：\`${granted.length} / ${scopes.length}\``, `- **待管理员审核权限**：\`${pending.length}\` 项`, '', '**关键能力权限自检：**',
    ...KEY_APP_SCOPES.map((i) => `- ${hasScope(i.name) ? '✅' : '⚠️'} **${i.label}**（\`${i.name}\`）`),
    ...(pending.length > 0 ? ['', '**待授权（未生效）列表：**', ...pending.slice(0, 10).map((i) => `- \`${i.scopeName}\` (${i.scopeType})`), ...(pending.length > 10 ? [`- _...其余 ${pending.length - 10} 项_`] : [])] : []),
    ...(applyResult ? ['', `${applyResult.ok ? '✅ **申请结果**' : `⚠️ **申请返回（code=${applyResult.code ?? '?'}）**`}：${sanitizeForFeishuMarkdown(applyResult.msg)}`] : []),
  ];
  return buildCard({
    title: '🔐 飞书应用权限自检', template: pending.length > 0 ? 'orange' : 'green', markdown: lines.join('\n'),
    buttonRows: [[...(pending.length > 0 ? [ipBtn('📨 重发管理员审批申请', 'scopes_apply', {}, 'primary')] : []), ipBtn('🔄 刷新权限', 'scopes'), ipBtn('🛠️ 返回设置', 'system_menu'), ipBtn('⬅️ 返回面板', 'panel')]],
    footer: '新权限需先在 open.feishu.cn 权限管理勾选并创建版本；待审权限可点上方按钮触发审批',
  });
}

export function buildGitStatusCard({ cwd, gitInfo }) {
  if (!gitInfo?.isRepo) return buildCard({ title: '🌿 Git 状态', template: 'grey', markdown: `- **当前目录**：\`${cwd}\`\n- **状态**：当前目录不是 Git 仓库（\`${sanitizeForFeishuMarkdown(gitInfo?.error || 'not a git repository')}\`）`, buttonRows: [[ipBtn('📁 切换目录', 'dirs'), ipBtn('⬅️ 返回面板', 'panel')]] });
  const statusLines = Array.isArray(gitInfo.statusLines) ? gitInfo.statusLines : [], commits = Array.isArray(gitInfo.commits) ? gitInfo.commits : [];
  const lines = [
    `- **当前目录**：\`${cwd}\``, `- **当前分支**：\`${sanitizeForFeishuMarkdown(gitInfo.branch || 'HEAD')}\``, `- **工作区变更**：${statusLines.length > 0 ? `${statusLines.length} 个文件` : '✅ 干净（无未提交改动）'}`,
    ...(statusLines.length > 0 ? ['', '```text', `${statusLines.slice(0, 20).join('\n')}${statusLines.length > 20 ? `\n...其余 ${statusLines.length - 20} 条` : ''}`, '```'] : []),
    ...(commits.length > 0 ? ['', '**最近 5 条提交：**', '```text', commits.join('\n'), '```'] : []),
  ];
  return buildCard({ title: '🌿 Git 仓库状态', template: statusLines.length > 0 ? 'wathet' : 'green', markdown: lines.join('\n'), buttonRows: [[ipBtn('🔄 刷新 Git', 'git', {}, 'primary'), ipBtn('📁 切换目录', 'dirs'), ipBtn('⬅️ 返回面板', 'panel')]], footer: '零延迟本地查询（不消耗模型额度）' });
}

export function buildEffortCard(currentEffort = '') {
  const buttons = [['default', 'default (随 CLI)'], ['none', '💨 none (关闭思考)'], ['low', '⚡ low (极速)'], ['medium', '⚖️ medium (均衡)'], ['high', '🧠 high (深入)'], ['xhigh', '🔥 xhigh (深度)'], ['max', '🚀 max (极限)']].map(([id, label]) => ipBtn(label, 'effort', { arg: id }, (id === 'default' ? !currentEffort : currentEffort === id) ? 'primary' : 'default'));
  return buildCard({ title: '🎛️ 推理强度设置 (Reasoning Effort)', template: 'blue', markdown: `- **当前强度**：\`${currentEffort || 'default (随 CLI 配置)'}\`\n\n简单查找可用 \`none\` / \`low\` 提速；日常均衡用 \`medium\`；复杂架构改造或定位疑难 bug 可调为 \`high\` / \`xhigh\` / \`max\`。`, buttonRows: [...chunkButtons(buttons, 2), [ipBtn('⬅️ 返回面板', 'panel')]], footer: '也可在聊天发送 /effort <none|low|medium|high|xhigh|max|default>' });
}

function formatCompactTimeAgo(ms) {
  if (!ms) return '未知时间';
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000)), min = Math.floor(sec / 60), hr = Math.floor(min / 60);
  return sec < 60 ? `${sec}秒前` : min < 60 ? `${min}分钟前` : hr < 24 ? `${hr}小时前` : `${Math.floor(hr / 24)}天前`;
}

export function buildDesktopSessionsCard({ items = [], query = '', filter = 'all', currentConvId = '', pendingHandoffId = '' } = {}) {
  const safeQuery = String(query || '').trim(), visible = items.slice(0, 8), lines = safeQuery ? [`🔍 搜索关键词：\`${safeQuery}\`（命中 ${items.length} 条）`, ''] : [];
  if (visible.length === 0) lines.push(safeQuery ? '未在本地电脑端历史对话中找到匹配记录。可尝试换个关键词或切换筛选范围。' : '暂未扫描到电脑端历史对话记录。');
  else {
    visible.forEach((it, idx) => lines.push(`${idx + 1}. **${sanitizeForFeishuMarkdown(it.title || '(无标题)').replace(/\s+/g, ' ').slice(0, 40)}**${it.id === currentConvId ? ' **✅当前**' : it.id === pendingHandoffId ? ' **🔗待注入**' : ''}`, `   ${it.source === 'cli' ? '⌨️ CLI' : '🖥️ 桌面'} · ${it.running ? '🟡 运行中' : '⚪ 空闲'} · ${it.takeoverMode === 'native' ? '原生直连' : '摘要接管'} · \`${it.workspace ? path.basename(it.workspace) : '无目录'}\` · ${it.stepCount || 0}步 · ${formatCompactTimeAgo(it.lastModifiedMs)}`));
    lines.push('', '点击下方编号按钮预览最近对话并选择接管方式，或发送 `/desktop <关键词>` 搜索。');
  }
  const fBtn = (label, f) => ipBtn(label, 'desktop_list', { filter: f, query: safeQuery }, filter === f ? 'primary' : 'default');
  return buildCard({
    title: '💻 电脑端历史对话', template: visible.some((i) => i.running) ? 'orange' : 'blue', markdown: lines.join('\n'),
    buttonRows: [[ipBtn('📱 飞书会话', 'sessions'), fBtn('💻 全部电脑', 'all'), fBtn('⚡ 运行中', 'running')], [fBtn('🖥️ 桌面 App', 'desktop'), fBtn('⌨️ CLI', 'cli'), ipBtn('🔄 刷新扫描', 'desktop_list', { filter, query: safeQuery })], ...chunkButtons(visible.slice(0, 6).map((it, i) => ipBtn(`${i + 1}. ${(it.title || it.id.slice(0, 8)).replace(/\s+/g, ' ').slice(0, 10)}`, 'desktop_preview', { arg: it.id, filter, query: safeQuery }, it.id === currentConvId ? 'primary' : 'default')), 2), [ipBtn('⬅️ 返回面板', 'panel')]],
    footer: 'CLI 对话支持 --conversation 原生直连；桌面 App 对话自动通过只读摘要无损接力',
  });
}

export function buildDesktopSessionPreviewCard(detail, { filter = 'all', query = '' } = {}) {
  const safeQuery = String(query || '').trim(), turns = Array.isArray(detail?.turns) ? detail.turns : [];
  const lines = [
    `### ${sanitizeForFeishuMarkdown(detail?.title || '(无标题对话)')}`,
    `- **来源**：${detail?.sourceLabel || '电脑端'}（${detail?.running ? '🟡 运行中' : '⚪ 空闲'}）`,
    `- **接管模式**：${detail?.takeoverMode === 'native' ? '✅ **原生直连**（直接续接 CLI 会话历史，保留完整轨迹）' : '🔄 **只读摘要接管**（桌面端独立存储，自动切目录并在下条消息注入最近对话上下文）'}`,
    `- **工作目录**：\`${detail?.workspace || '(未记录，将沿用当前目录)'}\``, `- **累计步数**：\`${detail?.stepCount || 0}\` 步 · **最近更新**：${formatCompactTimeAgo(detail?.lastModifiedMs)}`,
    `- **会话 ID**：\`${detail?.id || ''}\``, ...(detail?.running ? ['> ⚠️ 该会话在扫描时显示为运行中，接管或操作文件前建议先检查目录变更状态。'] : []),
    ...(turns.length > 0 ? ['', '**最近对话摘要：**', ...turns.slice(-4).map((t) => `- **${t.role === 'user' ? '👤 用户' : '🤖 助手'}**：${sanitizeForFeishuMarkdown(String(t.text || '')).replace(/\n+/g, ' ').slice(0, 180)}${String(t.text || '').length > 180 ? '...' : ''}`)] : detail?.preview ? ['', `**预览**：${sanitizeForFeishuMarkdown(detail.preview).replace(/\n+/g, ' ').slice(0, 260)}`] : ['', '_暂未提取到对话正文，将仅使用标题与工作目录接管。_']),
  ];
  return buildCard({
    title: '🔍 电脑端对话详情预览', template: detail?.running ? 'orange' : 'blue', markdown: lines.join('\n'),
    buttonRows: [[btn('🧵 新开话题接管', { cmd: 'takeover_new_topic', arg: detail.id, summarize: false }, 'primary'), ipBtn('📱 当前对话接管', 'desktop_takeover', { arg: detail.id, summarize: false }), btn('👀 接管并总结', { cmd: 'desktop_takeover', arg: detail.id, summarize: true, inplace: false })], [...(detail?.lastAssistantReply ? [btn('📄 查看最新回复', { cmd: 'desktop_last_reply', arg: detail.id })] : []), ipBtn('⬅️ 返回列表', 'desktop_list', { filter, query: safeQuery }), ipBtn('⚙️ 控制面板', 'panel')]],
    footer: '「新开话题接管」彻底隔离上下文 · 「当前对话接管」适合临时追问',
  });
}

export function buildNotifyCard({ config } = {}) {
  const { notifyMode: mode, idleSeconds, awayMin } = getModeAndNotifyView(null, config);
  const modeDesc = mode === 'on' ? '🔔 **始终提醒（`on`）** — 桌面端每次任务完成都会推飞书卡片' : mode === 'away' ? `🧠 **仅离开电脑时提醒（\`away\`）** — 键鼠空闲超过 **${awayMin} 分钟**（\`${idleSeconds}s\`）才推飞书，在电脑前操作时自动静音` : '🔕 **已关闭（`off`）** — 不再推送桌面端完成通知（飞书远程发起的任务正常流式回复）';
  return buildCard({
    title: '🔔 桌面端完成提醒设置', template: mode === 'off' ? 'grey' : mode === 'away' ? 'wathet' : 'blue',
    markdown: `- **当前模式**：${modeDesc}\n\n**说明**：\`away\` 模式通过系统键鼠空闲时长（macOS \`HIDIdleTime\`）判断你是否在电脑前；切换后立即生效，无需重启守护进程。`,
    buttonRows: [[['🔔 始终提醒', 'on'], ['🧠 仅离开电脑时', 'away'], ['🔕 关闭提醒', 'off']].map(([l, a]) => ipBtn(l, 'notify_mode', { arg: a }, mode === a ? 'primary' : 'default')), [['⏱️ 离开 1 分钟', '60'], ['⏱️ 离开 2 分钟', '120'], ['⏱️ 离开 5 分钟', '300']].map(([l, a]) => ipBtn(l, 'notify_idle', { arg: a }, mode === 'away' && idleSeconds === Number(a) ? 'primary' : 'default')), [ipBtn('🛠️ 返回设置', 'system_menu'), ipBtn('⬅️ 返回面板', 'panel')]],
    footer: '也可在聊天发送 /notify <on|away|off> 或 /mute',
  });
}

export function buildTimeoutCard({ chatState = null, config = {} } = {}) {
  const { effectiveSec, hasOverride, effectiveLabel, globalLabel } = resolveTimeoutDisplay(chatState, config);
  const globalButtons = [['30 分钟', '30m', 1800], ['60 分钟', '60m', 3600], ['2 小时', '2h', 7200], ['4 小时', '4h', 14400], ['♾️ 不限时', '0', 0]].map(([l, arg, s]) => ipBtn(l, 'timeout_set', { arg, scope: 'global' }, !hasOverride && effectiveSec === s ? 'primary' : 'default'));
  const chatRow = [...[['⏱️ 本会话 30m', '30m', 1800], ['⏱️ 本会话 2h', '2h', 7200], ['♾️ 本会话不限时', '0', 0]].map(([l, arg, s]) => ipBtn(l, 'timeout_set', { arg, scope: 'chat' }, hasOverride && effectiveSec === s ? 'primary' : 'default')), ...(hasOverride ? [ipBtn('↩️ 跟随全局默认', 'timeout_clear_override')] : [])];
  return buildSectionedCard({
    title: '⏱️ 单轮任务超时设置', template: effectiveSec === 0 ? 'wathet' : 'blue',
    markdown: `- **当前生效**：\`${effectiveLabel}\`${hasOverride ? '（本会话单独覆盖）' : '（跟随全局默认）'}\n- **全局默认**：\`${globalLabel}\`\n\n超过 10 分钟的长任务会自动切为全卡节流刷新；设为不限时后可随时点「🛑 立即中止」或发 \`/stop\` 结束。`,
    sections: [{ title: '🌍 设为全局默认（本会话立即生效）', divider: true, rows: [globalButtons.slice(0, 3), globalButtons.slice(3)] }, { title: '💬 仅当前会话覆盖', divider: true, rows: [chatRow] }, { divider: true, rows: [[ipBtn('🛠️ 返回设置', 'system_menu'), ipBtn('⬅️ 返回面板', 'panel')]] }],
    footer: '自定义时长可发送 /timeout 90m、/timeout 3h 或 /timeout 0（不限时）',
  });
}

export function buildTasksCard({ items = [], filter = 'open', authStatus = null, error = '' } = {}) {
  const safeFilter = ['open', 'done', 'all'].includes(filter) ? filter : 'open';
  if (!authStatus?.authorized || /FEISHU_USER_AUTH_REQUIRED|尚未完成飞书用户授权|授权已过期|缺少 refresh_token/i.test(String(error || ''))) {
    return buildCard({
      title: '✅ 飞书任务中心（待授权）', template: 'orange',
      markdown: ['- **当前状态**：🔒 尚未完成飞书用户 OAuth 授权（或授权已过期）', error ? `- **详细信息**：\`${sanitizeForFeishuMarkdown(String(error).slice(0, 220))}\`` : '', '', '**一次性授权步骤（3 步）：**', '1. 飞书开放平台 → **安全设置 → 重定向 URL**：添加 `http://127.0.0.1:18923/callback`', '2. 飞书开放平台 → **权限管理** 开通权限：`offline_access`、`task:task:read`、`task:task:write`、`task:tasklist:read` 并发布新版本', '3. 在本机终端运行一次（会自动启动本机回调服务并弹出带 state 校验的安全授权页）：', '```bash', `node ${path.join(getPluginRoot(), 'scripts', 'cli.mjs')} auth`, '```'].filter(Boolean).join('\n'),
      buttonRows: [[ipBtn('🔄 重新检查', 'tasks', { filter: safeFilter }, 'primary'), ipBtn('🔐 权限自检', 'scopes'), ipBtn('⬅️ 返回面板', 'panel')]],
      footer: '授权凭证以本地受保护存储存于 ~/.config/antigravity-feishu/user-auth.json（0600），支持自动刷新续期',
    });
  }
  const visible = Array.isArray(items) ? items.slice(0, 10) : [], filterTitle = safeFilter === 'open' ? '未完成' : safeFilter === 'done' ? '已完成' : '全部';
  const lines = [
    `- **视图**：\`${filterTitle}\`（展示 ${visible.length}${Array.isArray(items) && items.length > visible.length ? ` / ${items.length}` : ''} 条）`,
    ...(error ? [`- **接口提示**：\`${sanitizeForFeishuMarkdown(String(error).slice(0, 200))}\``] : []), '',
    ...(visible.length === 0 ? ['_（当前视图下暂无任务）_'] : visible.flatMap((it, i) => [`${i + 1}. ${it.completed ? '✅' : '⬜'} **${sanitizeForFeishuMarkdown(String(it.summary || '(无标题任务)').replace(/\s+/g, ' ').trim())}**${it.dueText ? ` · ⏰ \`${it.dueText}\`` : ''}${it.guid ? ` \`${it.guid.slice(0, 8)}\`` : ''}`, ...(it.description ? [`   > ${sanitizeForFeishuMarkdown(truncateSafe(String(it.description).replace(/\s+/g, ' ').trim(), 59))}`] : [])])),
  ];
  const actionButtons = visible.slice(0, 4).flatMap((it, i) => (it.guid ? [btn(`🤖 执行 #${i + 1}`, { cmd: 'task_run', arg: it.guid }, 'primary'), ipBtn(it.completed ? `↩️ 重开 #${i + 1}` : `✅ 完成 #${i + 1}`, 'task_toggle', { arg: it.guid, done: !it.completed, filter: safeFilter })] : []));
  return buildCard({
    title: `✅ 飞书任务中心（${filterTitle}）`, template: error ? 'orange' : 'blue', markdown: lines.join('\n'),
    buttonRows: [[ipBtn('📋 未完成', 'tasks', { filter: 'open' }, safeFilter === 'open' ? 'primary' : 'default'), ipBtn('✅ 已完成', 'tasks', { filter: 'done' }, safeFilter === 'done' ? 'primary' : 'default'), ipBtn('📑 全部', 'tasks', { filter: 'all' }, safeFilter === 'all' ? 'primary' : 'default'), ipBtn('🔄 刷新', 'tasks', { filter: safeFilter }), ipBtn('⬅️ 返回面板', 'panel')], ...chunkButtons(actionButtons, 2)],
    footer: '支持 /tasks add 标题 | 说明 新建待办；直接发或引用任务卡片也可触发执行',
  });
}

export function buildUsageCard({ snapshot = null, currentModel = '', fromCache = false, stale = false, error = '', now = Date.now() } = {}) {
  if (!snapshot) return buildCard({ title: '❌ 查询账户额度失败', template: 'red', markdown: `错误信息：\`${sanitizeForFeishuMarkdown(error || '未知错误')}\`\n\n可能原因：网络连接瞬时波动或代理不可达，可点击下方「🔄 重试查询」。`, buttonRows: [[ipBtn('🔄 重试查询', 'usage', { arg: 'refresh' }, 'primary'), ipBtn('⬅️ 返回面板', 'panel')]] });
  const activeGroup = resolveUsageGroupForModel(snapshot, currentModel), activeBuckets = (activeGroup?.buckets || []).filter((b) => !b.resetAtMs || b.resetAtMs > now);
  const minFrac = activeBuckets.length > 0 ? Math.min(...activeBuckets.map((b) => b.remainingFraction)) : 1;
  const template = minFrac <= DEFAULT_CRITICAL_QUOTA_THRESHOLD ? 'red' : (minFrac <= DEFAULT_LOW_QUOTA_THRESHOLD || stale) ? 'orange' : 'blue';
  const lines = [
    ...(stale && error ? [`> ⚠️ 实时刷新失败（${sanitizeForFeishuMarkdown(error)}），以下展示缓存数据`, ''] : []),
    `- **当前模型**：\`${currentModel || 'default (随 CLI 配置)'}\`${activeGroup ? `（归属 **${activeGroup.name}**）` : ''}`,
    ...(snapshot.groups || []).flatMap((g) => ['', `**${g.name}**${activeGroup && g.key === activeGroup.key ? '（当前使用）' : ''}`, ...(g.buckets || []).map((b) => {
      const label = b.window === '5h' ? '5 小时余量' : b.window === 'weekly' ? '每周余量' : b.name, reset = Boolean(b.resetAtMs && b.resetAtMs <= now);
      const badge = !reset && b.remainingFraction <= DEFAULT_CRITICAL_QUOTA_THRESHOLD ? ' 🚨' : !reset && b.remainingFraction <= DEFAULT_LOW_QUOTA_THRESHOLD ? ' ⚠️' : '', cd = formatResetCountdown(b.resetAtMs, now);
      return `- ${label}：\`${formatQuotaBar(b.remainingFraction)}\` **${b.remainingPercent}%**${badge}${cd ? ` · ${cd}` : b.remainingPercent >= 100 ? ' · 满额' : ''}`;
    })]),
  ];
  const ageMin = Math.floor((snapshot.fetchedAt ? Math.max(0, now - Number(snapshot.fetchedAt)) : 0) / 60_000);
  return buildCard({ title: '📊 Antigravity 账户额度', template, markdown: lines.join('\n'), buttonRows: [[ipBtn('🔄 刷新额度', 'usage', { arg: 'refresh' }, 'primary'), ipBtn('🧠 切换模型', 'models'), ipBtn('⬅️ 返回面板', 'panel')]], footer: `更新于 ${ageMin < 1 ? '刚刚' : `${ageMin} 分钟前`}${fromCache ? '（缓存）' : '（实时）'} · 页脚仅在当前分组余量 ≤ 20% 时自动预警` });
}

const formatRunElapsed = (seconds) => { const sec = Math.max(0, Math.floor(Number(seconds) || 0)), m = Math.floor(sec / 60); return sec < 60 ? `${sec}s` : m < 60 ? (sec % 60 > 0 ? `${m}m ${sec % 60}s` : `${m}m`) : `${Math.floor(m / 60)}h ${m % 60}m`; };

export function buildRunningTasksCard({ items = [], currentRunKey = '', maxConcurrent = 4, totalQueued = 0 } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return buildCard({ title: '📡 运行中与后台任务（0）', template: 'green', markdown: '当前没有正在执行或后台保活的任务。', buttonRows: [[ipBtn('🔄 刷新', 'running_list'), ipBtn('⬅️ 返回面板', 'panel')]], footer: '零延迟本地状态自检（不消耗模型额度）' });
  const activeCount = list.filter((i) => i.isActiveRun || i.isAsyncActive).length, parkedCount = list.filter((i) => i.isParked).length;
  const lines = [
    `全局并行：\`${activeCount}/${maxConcurrent}\` · 后台保活：\`${parkedCount}\` · 排队：\`${totalQueued}\``,
    ...list.slice(0, 8).flatMap((it, i) => [
      '', `**${i + 1}. \`${it.cwd ? path.basename(it.cwd) || it.cwd : '-'}\`${currentRunKey && it.runKey === currentRunKey ? '（当前聊天）' : ''}**（会话 \`${it.conversationId ? it.conversationId.slice(0, 8) : '-'}\`${it.pid ? ` · PID \`${it.pid}\`` : ''}）`,
      `- 状态：${it.statusLabel} · 已运行 \`${formatRunElapsed(it.elapsedSec)}\``,
      ...(it.stepSummary ? [`- 进度：${sanitizeForFeishuMarkdown(it.stepSummary)}`] : []),
      ...(Number(it.contextTokens || 0) >= 200_000 ? [`- 上下文：📦 \`${(it.contextTokens / 1000).toFixed(0)}k\`（建议结束后 \`/compact\`）`] : []),
      ...(it.promptPreview ? [`- 任务：${sanitizeForFeishuMarkdown(it.promptPreview)}`] : []),
    ]),
    ...(list.length > 8 ? ['', `_仅展示前 8 项，共 ${list.length} 项_`] : []),
  ];
  const quickButtons = list.slice(0, 3).flatMap((it, i) => (it.isActiveRun && !it.isAborting ? [ipBtn(`🛑 中止 #${i + 1}`, 'stop_run', { arg: it.runKey }, 'danger')] : it.isParked && !it.isActiveRun ? [ipBtn(`🔌 释放 #${i + 1}`, 'release_run', { arg: it.runKey })] : []));
  return buildCard({ title: `📡 运行中与后台任务（${list.length}）`, template: list.some((i) => i.suspectedStuck) ? 'orange' : 'blue', markdown: lines.join('\n'), buttonRows: [...chunkButtons(quickButtons, 3), [ipBtn('🔄 刷新状态', 'running_list', {}, 'primary'), ipBtn('⬅️ 返回面板', 'panel')]], footer: '零延迟本地状态自检（不消耗模型额度）' });
}
