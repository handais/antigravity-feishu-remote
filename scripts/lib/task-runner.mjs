import path from 'node:path';
import { loadStateReadonly, updateState } from './config.mjs';
import { buildCard, buildQueuedCard, chunkButtons, deliverFinalCard, patchCard, replyCard } from './feishu-api.mjs';
import { isSafeCliConversationId, runAgyTurn } from './agy-runner.mjs';
import { createAgyAcpClient, isAcpUnsupportedError } from './agy-acp-client.mjs';
import { buildAcpPermissionCard } from './command-guard.mjs';
import { getGeminiRoot } from './desktop-sessions.mjs';
import { ASYNC_ORCHESTRATION_TOOLS, createAgySessionPool, isAsyncWorkflowPrompt } from './agy-session-pool.mjs';
import { addMessageReaction, createStreamingCardSession, removeMessageReaction } from './cardkit-stream.mjs';
import { enforceTempFullExpiry, formatTimeoutLabel, getOrCreateChatState, makeSessionKey, recordRecentConversation, resolveChatStateSnapshot, resolveEffectiveTimeoutSeconds, sendCardToTarget } from './bridge-helpers.mjs';
import { checkOriginDesktopDrift } from './mobile-handoff.mjs';
import { detectTurnCommandBoard, formatCompactDuration, getActivePendingSchedule, hasRunningChildSubagents, readTranscriptCommandTelemetry } from './command-boards.mjs';
import { readFileTail } from './io-utils.mjs';

export const DEFAULT_CONTEXT_WARN_TOKENS = 200_000;
export const DEFAULT_CONTEXT_CRITICAL_TOKENS = 500_000;
const FILE_MODIFY_TOOL_RE = /^(?:write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|create_file|apply_patch|notebook_edit)$/i;
const clampFileBtnLabel = (filePath, max = 16) => { const base = path.basename(String(filePath || '')); if (base.length <= max) return base; const ext = path.extname(base); return ext && ext.length <= 6 && max - ext.length - 1 >= 4 ? `${base.slice(0, max - ext.length - 1)}…${ext}` : `${base.slice(0, max - 1)}…`; };
const PERMISSION_DENIED_RE = /permission check failed|user denied permission|permission denied to run|requires approval|not allowed in (?:accept-edits|plan) mode|required the ["']?[\w-]+["']? permission|headless mode cannot prompt|auto-denied|permissions\.allow in settings\.json/i;
const BOARD_STREAM_BTN = { swarm: { label: '🐝 看团队进度', value: { cmd: 'cmd_board', board: 'swarm' } }, goal: { label: '🎯 看目标进度', value: { cmd: 'cmd_board', board: 'goal' } }, schedule: { label: '⏰ 看定时任务', value: { cmd: 'cmd_board', board: 'schedule' } } };
const BOARD_END_BTNS = {
  plan: [{ label: '✅ 按计划执行', type: 'primary', value: { cmd: 'plan_decision', decision: 'approve' } }, { label: '🧭 Plan 看板', value: { cmd: 'cmd_board', board: 'plan' } }],
  grill: [{ label: '🧭 Plan 看板', value: { cmd: 'cmd_board', board: 'plan' } }], goal: [{ label: '🎯 Goal 看板', value: { cmd: 'cmd_board', board: 'goal' } }],
  swarm: [{ label: '🐝 Swarm 看板', value: { cmd: 'cmd_board', board: 'swarm' } }], schedule: [{ label: '⏰ 定时看板', value: { cmd: 'cmd_board', board: 'schedule' } }],
};

export const isExplicitFailureStatus = (s) => { const n = String(s || '').trim().toUpperCase(); return Boolean(n && n !== 'SUCCESS' && n !== 'OK'); };
export const isPermissionDeniedError = (text) => PERMISSION_DENIED_RE.test(String(text || ''));
export const resolvePromptWithHandoff = (text, ph) => (ph?.contextBlock ? `${ph.contextBlock}\n\n${text}` : text);
export const shouldClearPendingHandoff = ({ hadConversationId, result } = {}) => !hadConversationId ? Boolean(result?.conversationId) : !result?.aborted && !isExplicitFailureStatus(result?.status) && result?.exitCode === 0;
export const isDaemonToolParams = (p) => Boolean(p && typeof p === 'object' && (p.IsDaemon === true || String(p.IsDaemon || '').trim().toLowerCase() === 'true' || p.isDaemon === true));
export const sanitizeRetryPayload = ({ queueReactionId: _q, ...rest }) => ({ ...rest, queueReactionId: '' });

export function resolveStreamingBoardButtons({ promptText = '', conversationId = '', hasRunningSubagents = undefined, hasActiveSchedule = undefined } = {}) {
  const kind = detectTurnCommandBoard(promptText, []).kind;
  if (kind === 'schedule') return [BOARD_STREAM_BTN.schedule];
  const subs = hasRunningSubagents !== undefined ? Boolean(hasRunningSubagents) : Boolean(conversationId && hasRunningChildSubagents(conversationId));
  if (kind === 'swarm' || subs) return [BOARD_STREAM_BTN.swarm];
  if (BOARD_STREAM_BTN[kind]) return [BOARD_STREAM_BTN[kind]];
  const sched = hasActiveSchedule !== undefined ? Boolean(hasActiveSchedule) : Boolean(conversationId && getActivePendingSchedule(conversationId));
  if (sched) return [BOARD_STREAM_BTN.schedule];
  return [];
}

const extractCommandArg = (tc) => { let a = tc?.args; if (typeof a === 'string') try { a = JSON.parse(a); } catch { a = null; } return String(a?.CommandLine || a?.command || '').replace(/^"|"$/g, '').trim(); };

export function inspectTranscriptLastTurnError(conversationId) {
  if (!isSafeCliConversationId(conversationId)) return null;
  let lines; try { lines = readFileTail(path.join(getGeminiRoot(), 'antigravity-cli', 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl'), 65_536).text.split(/\r?\n/).filter((l) => l.trim()); } catch { return null; }
  let trailingErr = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let e; try { e = JSON.parse(lines[i]); } catch { continue; }
    const type = String(e?.type || '').toUpperCase(), status = String(e?.status || '').toUpperCase();
    if (type === 'USER_INPUT') break;
    if (type === 'PLANNER_RESPONSE') {
      if (trailingErr) {
        const tcs = Array.isArray(e.tool_calls) ? e.tool_calls : [], low = trailingErr.error.toLowerCase();
        const m = tcs.findLast((tc) => { const c = extractCommandArg(tc); return Boolean(c && low.includes(c.toLowerCase().slice(0, 40))); }) || tcs.findLast((tc) => tc?.name && tc.name !== 'update_steps') || tcs.at(-1);
        return { error: trailingErr.error, toolName: String(m?.name || ''), commandLine: extractCommandArg(m), stepIndex: trailingErr.stepIndex };
      }
      return status === 'ERROR' && e.error ? { error: String(e.error).trim(), toolName: '', commandLine: '', stepIndex: e.step_index ?? null } : null;
    }
    if (!trailingErr && status === 'ERROR') { const m = String(e.error || e.content || '').trim(); if (m) trailingErr = { error: m, stepIndex: e.step_index ?? null }; }
  }
  return trailingErr ? { error: trailingErr.error, toolName: '', commandLine: '', stepIndex: trailingErr.stepIndex } : null;
}

export function extractModifiedFilePath(toolName, parameters, cwd = '') {
  if (!FILE_MODIFY_TOOL_RE.test(String(toolName || '').trim()) || !parameters || typeof parameters !== 'object') return '';
  const t = String(parameters.Path || parameters.TargetFile || parameters.path || parameters.file_path || parameters.target_file || parameters.FilePath || '').trim();
  return !t ? '' : path.isAbsolute(t) ? path.normalize(t) : path.resolve(cwd || process.cwd(), t);
}

export function resolveTurnExecutionOverrides({ promptText = '', chatState = {}, config = {} } = {}) {
  const isGoal = detectTurnCommandBoard(promptText, []).kind === 'goal', baseMode = chatState?.mode || config?.agy?.defaultMode || 'auto', baseTimeout = resolveEffectiveTimeoutSeconds(chatState, config);
  if (!isGoal) return { isGoalTurn: false, effectiveMode: baseMode, effectiveTimeoutSeconds: baseTimeout, goalAutoFull: false, goalAutoUnlimited: false };
  const goalAutoFull = baseMode !== 'plan' && baseMode !== 'full';
  return { isGoalTurn: true, effectiveMode: goalAutoFull ? 'full' : baseMode, effectiveTimeoutSeconds: 0, goalAutoFull, goalAutoUnlimited: baseTimeout !== 0 };
}

export const formatTokenCount = (n) => { const v = Number(n); return !Number.isFinite(v) || v <= 0 ? '' : v >= 1_000_000 ? `${(v / 1_000_000).toFixed(1)}M` : v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(Math.round(v)); };
export const formatTurnDuration = (ms) => { const sec = Math.max(0, Number(ms) || 0) / 1000; return sec >= 60 ? formatCompactDuration(Math.round(sec)) : `${sec.toFixed(1)}s`; };
const EFFORT_WORD = { xhigh: 'XHigh', high: 'High', medium: 'Medium', low: 'Low', max: 'Max', none: 'None' };
export function formatShortModelName(rawModel = '') {
  const s = String(rawModel || '').trim();
  if (!s || s.toLowerCase() === 'default') return '';
  const parens = s.match(/^Gemini\s+([A-Za-z0-9._-]+)\s*\(([^)]+)\)$/i);
  if (parens) return `${parens[1]}-${EFFORT_WORD[parens[2].toLowerCase()] || parens[2]}`;
  const clean = s.replace(/^models\//i, '');
  const orch = clean.match(/^gemini-pro-orchestrator(?:-(.+))?$/i);
  if (orch) { const suf = orch[1] ? orch[1].split('-').map((w) => w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : '').join('-') : ''; return suf ? `Orch-${suf}` : 'Orchestrator'; }
  const gem = clean.match(/^gemini-(?:\d+(?:\.\d+)?-)?(neon|carbon|helium|hydrogen|argon)(?:-(xhigh|high|medium|low|max|none))?$/i);
  if (gem) { const base = gem[1][0].toUpperCase() + gem[1].slice(1).toLowerCase(); return gem[2] ? `${base}-${EFFORT_WORD[gem[2].toLowerCase()] || gem[2]}` : base; }
  const claude = clean.match(/^claude-(opus|sonnet|haiku)-(\d+)[-.](\d+)(?:-(xhigh|high|medium|low|max|none))?$/i);
  if (claude) { const tier = claude[1][0].toUpperCase() + claude[1].slice(1).toLowerCase(); return `${tier}-${claude[2]}.${claude[3]}${claude[4] ? `-${EFFORT_WORD[claude[4].toLowerCase()] || claude[4]}` : ''}`; }
  const gpt = clean.match(/^gpt-(.+)$/i);
  if (gpt) return `GPT-${gpt[1]}`;
  return clean.length > 24 ? `${clean.slice(0, 23)}…` : clean;
}
const extractUsageNums = (u = {}) => ({ input: Number(u.input_tokens ?? u.prompt_tokens ?? u.inputTokens ?? 0) || 0, output: Number(u.output_tokens ?? u.completion_tokens ?? u.outputTokens ?? 0) || 0, cacheRead: Number(u.cache_read_tokens ?? u.cacheReadTokens ?? u.cachedReadTokens ?? 0) || 0, total: Number(u.total_tokens ?? u.totalTokens ?? 0) || 0, context: Number(u.context_tokens ?? u.contextTokens ?? 0) || 0 });
export const createTurnUsageAccumulator = () => ({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, total_tokens: 0, steps: 0, _seenSteps: new Set() });

export function recordStepUsage(acc, usage, stepIndex = null, { cumulative = false } = {}) {
  if (!acc || !usage || typeof usage !== 'object') return;
  const { input, output, cacheRead, total: rawT } = extractUsageNums(usage), total = rawT > 0 ? rawT : input + output;
  if (input <= 0 && output <= 0 && cacheRead <= 0 && total <= 0) return;
  if (cumulative) { acc.input_tokens = input; acc.output_tokens = output; acc.cache_read_tokens = cacheRead; acc.total_tokens = total; acc.steps = Math.max(1, acc.steps); return; }
  const hasIdx = stepIndex !== undefined && stepIndex !== null;
  if (hasIdx && acc._seenSteps?.has(stepIndex)) return;
  if (hasIdx) acc._seenSteps?.add(stepIndex);
  acc.input_tokens += input; acc.output_tokens += output; acc.cache_read_tokens = (acc.cache_read_tokens || 0) + cacheRead; acc.total_tokens += total; acc.steps += 1;
}

export const getContextTokenCount = (u) => { if (!u || typeof u !== 'object') return 0; const n = extractUsageNums(u); return n.context > 0 ? n.context : Math.max(n.input + n.cacheRead, n.total); };
export function resolveContextTokenCount({ lastStepUsage = null, transcriptContextTokens = 0, resultUsage = null } = {}) {
  if (lastStepUsage && typeof lastStepUsage === 'object') { const n = extractUsageNums(lastStepUsage); if (n.context > 0) return n.context; const sc = n.input + n.cacheRead > 0 ? n.input + n.cacheRead : n.total; if (sc > 0) return sc; }
  return Number(transcriptContextTokens) || getContextTokenCount(resultUsage);
}
export const formatLargeContextWarning = (u, { threshold = DEFAULT_CONTEXT_WARN_TOKENS, criticalThreshold = DEFAULT_CONTEXT_CRITICAL_TOKENS } = {}) => { const c = typeof u === 'number' ? u : getContextTokenCount(u); return Number.isFinite(c) && c >= threshold ? `${c >= criticalThreshold ? '⚠️' : '📦'} 上下文 ${formatTokenCount(c)}` : ''; };
export function formatUsageSummary(u) { if (!u || typeof u !== 'object') return ''; const { input, output, total: rt } = extractUsageNums(u), t = rt || input + output; return !Number.isFinite(t) || t <= 0 ? '' : input > 0 && output > 0 ? `Token ${formatTokenCount(t)} (${formatTokenCount(input)}→${formatTokenCount(output)})` : `Token ${formatTokenCount(t)}`; }
export function formatCompactTurnUsage(u, { contextTokens = 0, hasContextPill = false } = {}) {
  if (!u || typeof u !== 'object') return '';
  const { input, output, cacheRead, total: rt } = extractUsageNums(u), total = rt || input + output;
  if (input <= 0 && output <= 0 && total <= 0) return '';
  let cachePct = 0;
  if (cacheRead > 0) {
    const inputIncludesCache = rt > 0 && Math.abs(rt - (input + output)) <= Math.max(10, rt * 0.02) && input >= cacheRead;
    const denom = inputIncludesCache ? input : (input + cacheRead);
    if (denom > 0) cachePct = Math.min(100, Math.round((cacheRead / denom) * 100));
  }
  const cacheNote = cachePct >= 50 ? ` (缓存${cachePct}%)` : '';
  if (hasContextPill) {
    if (output > 0 && cachePct >= 50) return `出${formatTokenCount(output)}${cacheNote}`;
    if (output > 0 && input > 0 && contextTokens > 0 && input < contextTokens * 0.5) return `${formatTokenCount(input)}→${formatTokenCount(output)}`;
    if (output > 0) return `出${formatTokenCount(output)}`;
    return '';
  }
  if (input > 0 && output > 0) return `${formatTokenCount(input)}→${formatTokenCount(output)}${cacheNote}`;
  if (output > 0) return `出${formatTokenCount(output)}${cacheNote}`;
  return total > 0 ? `Token ${formatTokenCount(total)}` : '';
}
export function buildTurnFooter({ elapsedMs = 0, toolsCount = 0, usage = null, contextTokens = 0, suppressContext = false, quotaWarning = '', engine = '', isParked = false, isAsyncKeepalive = false, keepaliveReason = '', aborted = false, model = '', effort = '', effortFallback = false, modeText = '', extraNotes = [], cwd = '', conversationId = '' } = {}) {
  const tags = [];
  if (!aborted) {
    if (isAsyncKeepalive) tags.push({ color: 'green', text: keepaliveReason === 'subagent' ? '🟢 保活(子代理)' : keepaliveReason === 'schedule' ? '🟢 保活(定时)' : '🟢 后台保活中' });
    else if (engine === 'acp') tags.push({ color: 'blue', text: '⚡ ACP' });
    else if (isParked) tags.push({ color: 'wathet', text: '⚡ 热池' });
  }
  const ctxText = suppressContext ? '' : formatLargeContextWarning(contextTokens);
  const hasContextPill = Boolean(ctxText);
  if (hasContextPill) tags.push({ color: contextTokens >= DEFAULT_CONTEXT_CRITICAL_TOKENS ? 'red' : 'orange', text: ctxText });
  if (quotaWarning) tags.push({ color: String(quotaWarning).startsWith('🚨') ? 'red' : 'orange', text: quotaWarning });
  tags.push({ color: 'neutral', text: `⏱️ ${formatTurnDuration(elapsedMs)}` });
  if (toolsCount > 0) tags.push({ color: 'neutral', text: `🔧 ${toolsCount}次` });

  const shortModel = formatShortModelName(model);
  const effortSuffixRe = effort ? new RegExp(`-${effort}$`, 'i') : null;
  const effortMeta = effort ? (shortModel && effortSuffixRe?.test(shortModel) ? '' : `强度 ${effort}`) : (effortFallback ? '强度 default(不支持已自动回退)' : '');
  const usageMeta = formatCompactTurnUsage(usage, { contextTokens, hasContextPill });
  const dirLabel = cwd ? (path.basename(cwd) || cwd) : '';
  const convLabel = conversationId ? String(conversationId).slice(0, 8) : '';
  const meta = [shortModel, effortMeta, modeText, usageMeta, ...(Array.isArray(extraNotes) ? extraNotes : []), dirLabel, convLabel].filter(Boolean).join(' · ');
  return { tags, meta };
}
export const isTransientStartupRace = (r) => Boolean(r && !r.aborted && !r.conversationId && (isExplicitFailureStatus(r.status) || r.exitCode !== 0) && /failed to start conversation|initialized by another opener|empty conversation id/i.test(`${r.stderr || ''}\n${r.finishedReason || ''}\n${r.response || ''}`));
export const isConversationNotFoundError = (r, reqId = '') => Boolean(reqId && r && !r.aborted && (isExplicitFailureStatus(r.status) || r.exitCode !== 0) && /(?:conversation|session|trajectory)\s+(?:["'`]?[^\s"'`]+["'`]?\s+)?(?:not\s+found|does\s+not\s+exist)|unknown\s+(?:conversation|session)|failed\s+to\s+(?:read|load|resume)\s+(?:conversation|session)\b/i.test(`${r.stderr || ''}\n${r.error || ''}\n${r.finishedReason || ''}\n${r.response || ''}`));

export function formatTurnHeartbeatText({ startedAt = 0, lastEventAt = 0, toolEntries = [], transcriptTelemetry = null, now = Date.now(), minSilenceMs = 15_000 } = {}) {
  if (!startedAt) return '';
  const silentMs = Math.max(0, now - (lastEventAt || startedAt)); if (silentMs < minSilenceMs) return '';
  const elapsed = formatCompactDuration(Math.max(1, Math.floor((now - startedAt) / 1000))), silentSec = Math.max(1, Math.floor(silentMs / 1000));
  if (transcriptTelemetry?.lastEntryAtMs && transcriptTelemetry.lastEntryAtMs > (lastEventAt || startedAt) + 2000) {
    const diskSec = Math.max(0, Math.floor((now - transcriptTelemetry.lastEntryAtMs) / 1000));
    const stepTag = transcriptTelemetry.lastStepIndex > 0 ? `第 ${transcriptTelemetry.lastStepIndex} 步` : '';
    const toolTag = transcriptTelemetry.lastToolName ? `最近工具 \`${transcriptTelemetry.lastToolName}\`${transcriptTelemetry.lastToolSummary ? `（${String(transcriptTelemetry.lastToolSummary).slice(0, 28)}）` : ''}` : '';
    const ctxTag = Number(transcriptTelemetry.lastContextTokens || 0) >= DEFAULT_CONTEXT_WARN_TOKENS ? `📦 上下文 ${formatTokenCount(transcriptTelemetry.lastContextTokens)}` : '';
    const steps = Array.isArray(transcriptTelemetry.steps) ? transcriptTelemetry.steps : [], inProg = steps.find((s) => s.status === 'in_progress');
    const prog = steps.length ? `\n📋 进度 ${steps.filter((s) => s.status === 'done').length}/${steps.length}${inProg ? ` · ${inProg.title.slice(0, 42)}` : ''}` : '';
    return diskSec >= 180 ? `⏱️ 已运行 ${elapsed} · ⚠️ 后台已静默 ${formatCompactDuration(diskSec)}${stepTag ? `（${stepTag}）` : ''}${prog}` : `⏱️ 已运行 ${elapsed} · 🟢 后台推进中（${[`${formatCompactDuration(diskSec)} 前`, stepTag, toolTag, ctxTag].filter(Boolean).join(' · ')}）${prog}`;
  }
  const activeTool = (Array.isArray(toolEntries) ? toolEntries : []).findLast((e) => e && !e.done && !e.daemon);
  if (activeTool) {
    const toolSec = Math.max(1, Math.floor((now - (activeTool.startedAt || lastEventAt || startedAt)) / 1000));
    if (String(activeTool.toolName || '').toLowerCase() === 'schedule') return `⏱️ 已运行 ${elapsed} · ⏰ 等待定时唤醒（已等 ${formatCompactDuration(toolSec)}）`;
    return `⏱️ 已运行 ${elapsed} · 🔧 \`${activeTool.toolName}\` 执行中（${toolSec >= 60 ? formatCompactDuration(toolSec) : `${toolSec}s`}）`;
  }
  return silentSec >= 180 ? `⏱️ 已运行 ${elapsed} · ⚠️ 已静默 ${formatCompactDuration(silentSec)}（长推理或等待响应中）` : `⏱️ 已运行 ${elapsed} · 🧠 模型思考中（距上次活动 ${formatCompactDuration(silentSec)}）`;
}

export function formatToolStatusMarkdown({ cwd, mode, modeBadge = '', effort = '', isTempFull = false, remainMin = 0, attachmentNote = '', heartbeatText = '', toolEntries = [], transcriptTools = [] }) {
  const modeText = modeBadge || (isTempFull ? `\`full\`（⏱️ 临时约 ${remainMin}m）` : `\`${mode}\``);
  const lines = [`📂 \`${cwd}\` · 🛡️ ${modeText}${effort ? ` · 🎛️ \`${effort}\`` : ''}`, attachmentNote, heartbeatText].filter(Boolean);
  const useT = Array.isArray(transcriptTools) && transcriptTools.length > 0;
  let display = Array.isArray(toolEntries) ? toolEntries.slice(-6) : [];
  if (useT) { const ad = (Array.isArray(toolEntries) ? toolEntries : []).findLast((e) => e?.daemon && !e.done); display = ad && !transcriptTools.some((e) => e?.daemon) ? [ad, ...transcriptTools.slice(-5)] : transcriptTools.slice(-6); }
  if (display.length) lines.push('', useT ? '**执行步骤（本地实时同步）：**' : '**执行步骤：**', ...display.map((e) => {
    const isSched = String(e.toolName || '').toLowerCase() === 'schedule';
    const icon = e.failed ? '❌' : e.done ? '✅' : e.daemon ? '⚙️' : isSched ? '⏰' : '🔧';
    const dur = e.durationSeconds ? (e.durationSeconds >= 60 ? formatCompactDuration(Math.round(e.durationSeconds)) : `${e.durationSeconds.toFixed(1)}s`) : 'done';
    const tail = e.done ? ` (${dur})` : e.daemon ? ' (后台常驻)' : isSched ? ' (定时等待中)' : '...';
    return `- ${icon} \`${e.toolName}\`${e.summary ? ` \`${String(e.summary).replace(/\s+/g, ' ').replace(/`/g, "'").trim()}\`` : ''}${tail}`;
  }));
  return lines.join('\n');
}

const getMaxConcurrent = (cfg) => { const n = Number(cfg?.agy?.maxConcurrentRuns || 4); return !Number.isFinite(n) || n < 1 ? 4 : Math.max(1, Math.min(10, Math.floor(n))); };
const recordLastTask = (map, k, p) => { if (!map || !k) return; map.delete(k); while (map.size >= 200) map.delete(map.keys().next().value); map.set(k, p); };
const fmtErrBody = (resp, detail) => (resp ? `${resp}\n\n---\n**错误信息：**\n\`\`\`\n${detail}\n\`\`\`` : `\`\`\`\n${detail}\n\`\`\``);

export function formatStreamStepSeparator({ prevText = '', gapMs = 0, now = Date.now(), dividerGapMs = 30_000 } = {}) {
  const base = String(prevText || '').replace(/[\r\n]+$/, '');
  if (!base.trim()) return { text: String(prevText || ''), insertedTimeDivider: false };
  if (Number(gapMs) >= Number(dividerGapMs)) {
    const d = new Date(now), hh = String(d.getHours()).padStart(2, '0'), mm = String(d.getMinutes()).padStart(2, '0');
    return { text: `${base}\n\n---\n🕒 **${hh}:${mm} 进展更新**\n\n`, insertedTimeDivider: true };
  }
  return { text: `${base}\n\n`, insertedTimeDivider: false };
}

function createTurnStreamTracker({ getSession, getConvId, getStatusMeta, heartbeatIntervalMs, onActivity }) {
  const state = { toolEntries: [], modifiedFilesSet: new Set(), liveText: '', bufferedStreamHint: '', lastTextStepIndex: null, lastTextAt: 0, hasTimeDivider: false, lastStepUsage: null, turnUsage: createTurnUsageAccumulator(), streamFallbackSynced: false, startedAt: Date.now(), lastEventAt: Date.now(), heartbeatTimer: null };
  const clearHeartbeat = () => { if (state.heartbeatTimer) { clearInterval(state.heartbeatTimer); state.heartbeatTimer = null; } };
  const emitStreamHint = (hint) => { const sess = getSession(); if (sess) sess.updateStream(hint); else state.bufferedStreamHint = hint; };
  const refreshStatus = (now = Date.now()) => {
    const sess = getSession(); if (!sess) return;
    const convId = String(getConvId() || '').trim(), tel = now - state.lastEventAt >= heartbeatIntervalMs && convId ? readTranscriptCommandTelemetry(convId, { maxTailBytes: 512 * 1024, now }) : null;
    const isFb = Boolean(tel?.lastEntryAtMs && tel.lastEntryAtMs > (state.lastEventAt || state.startedAt) + 2000);
    if (isFb && !state.liveText.trim() && !state.streamFallbackSynced) { state.streamFallbackSynced = true; sess.updateStream('_后台持续推进中，已同步最新本地执行步骤，完成后将自动汇总回复..._'); }
    sess.updateStatus(formatToolStatusMarkdown({ ...getStatusMeta(), heartbeatText: formatTurnHeartbeatText({ startedAt: state.startedAt, lastEventAt: state.lastEventAt, toolEntries: state.toolEntries, transcriptTelemetry: tel, now, minSilenceMs: heartbeatIntervalMs }), toolEntries: state.toolEntries, transcriptTools: isFb ? (tel.recentTools || []) : [] }));
  };
  const startHeartbeat = () => { clearHeartbeat(); if (Number.isFinite(heartbeatIntervalMs) && heartbeatIntervalMs > 0) { state.heartbeatTimer = setInterval(() => { const now = Date.now(); if (now - state.lastEventAt >= heartbeatIntervalMs) refreshStatus(now); }, heartbeatIntervalMs); state.heartbeatTimer.unref?.(); } };
  const resetAttempt = () => { state.liveText = ''; state.bufferedStreamHint = ''; state.lastTextStepIndex = null; state.lastTextAt = 0; state.hasTimeDivider = false; state.lastStepUsage = null; state.turnUsage = createTurnUsageAccumulator(); state.streamFallbackSynced = false; state.toolEntries.length = 0; state.modifiedFilesSet.clear(); };
  const ingestEvent = (evt) => {
    state.lastEventAt = Date.now(); onActivity?.(evt, state.lastEventAt);
    if (evt.kind !== 'result' && evt.usage && typeof evt.usage === 'object') { state.lastStepUsage = evt.usage; recordStepUsage(state.turnUsage, evt.usage, evt.stepIndex, { cumulative: Boolean(evt.cumulativeUsage) }); }
    if (evt.kind === 'tool_start') {
      const mod = extractModifiedFilePath(evt.toolName, evt.parameters, getStatusMeta().cwd); if (mod) state.modifiedFilesSet.add(mod);
      state.toolEntries.push({ stepIndex: evt.stepIndex, toolName: evt.toolName, summary: evt.summary || '', done: false, daemon: isDaemonToolParams(evt.parameters), startedAt: state.lastEventAt, durationSeconds: null });
      if (String(evt.toolName || '').toLowerCase() === 'schedule' && !state.liveText.trim()) emitStreamHint('_⏰ 正在等待定时任务唤醒，到点后将自动继续执行..._');
      refreshStatus(state.lastEventAt);
    } else if (evt.kind === 'tool_args') {
      const mod = extractModifiedFilePath(evt.toolName, evt.parameters, getStatusMeta().cwd); if (mod) state.modifiedFilesSet.add(mod);
      const t = state.toolEntries.findLast((e) => e.stepIndex === evt.stepIndex); if (t && evt.summary) { t.summary = evt.summary; refreshStatus(state.lastEventAt); }
    } else if (evt.kind === 'tool_done' || evt.kind === 'tool_error') {
      const t = state.toolEntries.findLast((e) => !e.done && e.stepIndex === evt.stepIndex) || state.toolEntries.findLast((e) => !e.done && e.toolName === evt.toolName);
      if (t) { t.done = true; if (evt.kind === 'tool_error') t.failed = true; t.durationSeconds = evt.durationSeconds ?? null; }
      else state.toolEntries.push({ stepIndex: evt.stepIndex, toolName: evt.toolName, summary: evt.summary || '', done: true, failed: evt.kind === 'tool_error', durationSeconds: evt.durationSeconds ?? null });
      refreshStatus(state.lastEventAt);
    } else if (evt.kind === 'step_update' && evt.stepType === 'checkpoint') {
      if (String(evt.state || '').toUpperCase() === 'DONE' && !state.liveText.trim()) emitStreamHint('✅ 原生 Checkpoint 已生成，正在完成收尾...');
      refreshStatus(state.lastEventAt);
    } else if (evt.kind === 'text_delta') {
      if (state.lastTextStepIndex !== null && evt.stepIndex !== state.lastTextStepIndex && state.liveText.trim()) {
        const gapMs = state.lastTextAt > 0 ? state.lastEventAt - state.lastTextAt : 0;
        const sep = formatStreamStepSeparator({ prevText: state.liveText, gapMs, now: state.lastEventAt });
        state.liveText = sep.text;
        if (sep.insertedTimeDivider) state.hasTimeDivider = true;
      }
      state.lastTextStepIndex = evt.stepIndex; state.lastTextAt = state.lastEventAt; state.bufferedStreamHint = ''; state.liveText += evt.textDelta; getSession()?.updateStream(state.liveText);
    }
  };
  return { state, clearHeartbeat, refreshStatus, startHeartbeat, resetAttempt, ingestEvent };
}

export function createTaskRunner({ client, activeRuns, chatQueues, lastTaskByChat, recordCardThread = () => {}, sessionPool: providedPool = null, acpClient: providedAcpClient = null, usageTracker = null, heartbeatIntervalMs = 15_000 }) {
  const sessionPool = providedPool || createAgySessionPool(), acpClient = providedAcpClient || createAgyAcpClient(), asyncStreamStates = new Map();
  const recordSentThreads = (ids, { runKey, threadRootId, chatId }) => { if (threadRootId && Array.isArray(ids)) for (const id of ids) if (id) recordCardThread(id, { sessionKey: runKey, threadRootId, chatId }); };
  const getQueueForChat = (k) => (k ? chatQueues.get(k) || [] : []);
  const totalQueuedCount = () => { let t = 0; for (const l of chatQueues.values()) t += l.length; return t; };
  const reserveActiveSlot = (runKey, preview = '') => { const controller = new AbortController(), startedAt = Date.now(); activeRuns.set(runKey, { controller, promptPreview: String(preview || '').slice(0, 60), startedAt, pending: true }); return { controller, startedAt }; };
  const safeExecute = (payload, slot) => { void executePrompt(payload, slot).catch((err) => console.error('[feishu-remote] executePrompt fatal catch:', err)); };
  const deliverCard = async ({ card, replyTarget, replyInThread, chatId, openId, runKey, threadRootId }) => {
    const msgId = replyTarget ? await replyCard(client, { messageId: replyTarget, card, replyInThread }) : await sendCardToTarget(client, { chatId, openId, card });
    recordSentThreads([msgId], { runKey, threadRootId, chatId });
    return msgId || '';
  };
  const computeTurnWarnings = ({ ts, convId, resultUsage, model, suppressContext = false }) => {
    const effectiveUsage = ts.turnUsage.steps > 0 ? ts.turnUsage : resultUsage;
    const trTel = convId && (!model || (!suppressContext && !ts.lastStepUsage)) ? readTranscriptCommandTelemetry(convId, { maxTailBytes: 512 * 1024 }) : null;
    const resolvedModel = model || trTel?.lastModel || '';
    const quotaWarning = usageTracker?.getLowQuotaFooterWarning?.({ model: resolvedModel }) || '';
    const trCtx = !suppressContext && !ts.lastStepUsage ? Number(trTel?.lastContextTokens || 0) : 0;
    const contextTokens = suppressContext ? 0 : resolveContextTokenCount({ lastStepUsage: ts.lastStepUsage, transcriptContextTokens: trCtx, resultUsage });
    return { effectiveUsage, resolvedModel, quotaWarning, contextTokens, contextWarning: suppressContext ? '' : formatLargeContextWarning(contextTokens) };
  };

  const drainNextQueuedRun = (preferredKey, config) => {
    if (activeRuns.size >= getMaxConcurrent(config)) return;
    const popAndStart = (key, q) => {
      const next = q.shift(); if (!q.length) chatQueues.delete(key);
      const slot = reserveActiveSlot(key, next?.payload?.displayPreview || next?.payload?.text || '');
      setTimeout(() => {
        if (slot.controller.signal.aborted) { if (activeRuns.get(key)?.controller === slot.controller) activeRuns.delete(key); drainNextQueuedRun(key, config); return; }
        if (sessionPool.isAsyncActive?.(key)) { if (activeRuns.get(key)?.controller === slot.controller) activeRuns.delete(key); const cq = chatQueues.get(key) || []; cq.unshift(next); chatQueues.set(key, cq); return; }
        safeExecute(next.payload, slot);
      }, 150).unref?.();
    };
    const prefQ = preferredKey ? chatQueues.get(preferredKey) : null;
    if (prefQ?.length && !activeRuns.has(preferredKey) && !sessionPool.isAsyncActive?.(preferredKey)) return popAndStart(preferredKey, prefQ);
    for (const [k, q] of chatQueues.entries()) if (!activeRuns.has(k) && !sessionPool.isAsyncActive?.(k) && q?.length) { popAndStart(k, q); break; }
  };

  const handleAsyncSessionEvent = ({ type, runKey, entry, evt, result }) => {
    let st = asyncStreamStates.get(runKey);
    const meta = entry?.meta || {}, cfg = meta.config || {}, chatId = meta.chatId || '', openId = meta.openId || '', threadRootId = meta.threadRootId || '', replyInThread = Boolean(meta.replyInThread && threadRootId);
    if (!st) {
      st = { chain: Promise.resolve(), session: null, lastConvId: '', pendingOps: 0, tracker: createTurnStreamTracker({ getSession: () => st.session, getConvId: () => st.lastConvId || entry?.conversationId || '', getStatusMeta: () => ({ cwd: entry?.signature?.cwd || process.cwd(), mode: entry?.signature?.mode || 'auto', effort: entry?.signature?.effort || '', attachmentNote: '🔔 来自后台子代理 / 定时器的异步回信' }), heartbeatIntervalMs }) };
      asyncStreamStates.set(runKey, st);
    }
    st.pendingOps += 1;
    st.chain = st.chain.then(async () => {
      try {
        if (evt?.conversationId) st.lastConvId = evt.conversationId;
        if (type === 'start') {
          st.tracker.clearHeartbeat(); st.tracker.resetAttempt(); st.tracker.state.startedAt = st.tracker.state.lastEventAt = Date.now();
          st.session = await createStreamingCardSession(client, { replyTargetMessageId: threadRootId, replyInThread, chatId, openId, title: '🔔 后台协作 / 定时任务有新进展', template: 'wathet', initialStatus: formatToolStatusMarkdown({ cwd: entry?.signature?.cwd || process.cwd(), mode: entry?.signature?.mode || 'auto', effort: entry?.signature?.effort || '', attachmentNote: '🔔 来自后台子代理 / 定时器的异步回信', toolEntries: [] }), initialStream: '_正在整理异步进展..._', footer: '🟢 后台保活监听中', stopButton: false });
          recordSentThreads([st.session?.replyMessageId], { runKey, threadRootId, chatId }); st.tracker.startHeartbeat();
        }
        if (type === 'start' || type === 'event') { if (evt) st.tracker.ingestEvent(evt); return; }
        if (type === 'result' && result) {
          st.tracker.clearHeartbeat();
          const ts = st.tracker.state, isFailed = isExplicitFailureStatus(result.status) || result.exitCode !== 0, convId = result.conversationId || entry?.conversationId || '';
          const boardKind = detectTurnCommandBoard('', result.toolsUsed).kind || (convId && hasRunningChildSubagents(convId) ? 'swarm' : '') || String(sessionPool.getMeta(runKey)?.lastAsyncBoardKind || '');
          const isSched = boardKind === 'schedule', usedSched = Array.isArray(result.toolsUsed) && result.toolsUsed.some((t) => String(t || '').toLowerCase() === 'schedule');
          const pendingSched = !isFailed && convId ? getActivePendingSchedule(convId) : null, stillWaitSched = !isFailed && sessionPool.has(runKey) && (usedSched || Boolean(pendingSched));
          const hasSubs = !isFailed && Boolean(convId && hasRunningChildSubagents(convId)), stillBg = hasSubs || stillWaitSched;
          if (!isFailed && !stillBg && String(cfg?.agy?.engine || 'acp').trim().toLowerCase() === 'acp' && acpClient.isRunning?.()) {
            updateState((s) => { if (s?.chats?.[runKey]) getOrCreateChatState(s, runKey, cfg).persistentSession = false; });
            sessionPool.release(runKey);
          }
          const isParked = sessionPool.has(runKey), showKeepalive = Boolean(isParked && stillBg);
          const body = isFailed ? fmtErrBody(result.response, result.stderr || result.error || result.finishedReason || `exit code ${result.exitCode}`) : (result.response || ts.liveText.trim() || (isSched ? '_（定时任务已触发，无附加文本输出）_' : '_（后台协作唤醒完成，无附加文本输出）_'));
          const { effectiveUsage, resolvedModel, quotaWarning, contextTokens, contextWarning } = computeTurnWarnings({ ts, convId, resultUsage: result.usage, model: entry?.signature?.model || cfg?.agy?.defaultModel || '' });
          const footer = buildTurnFooter({ elapsedMs: Date.now() - ts.startedAt, toolsCount: result.toolsUsed?.length || 0, usage: effectiveUsage, contextTokens, quotaWarning, isParked, isAsyncKeepalive: showKeepalive, keepaliveReason: hasSubs ? 'subagent' : stillWaitSched ? 'schedule' : '', model: resolvedModel, effort: entry?.signature?.effort || '', modeText: entry?.signature?.mode || '', cwd: entry?.signature?.cwd || '', conversationId: result.conversationId || convId });
          const buttons = [...(boardKind === 'swarm' ? [{ label: '🐝 Swarm 看板', value: { cmd: 'cmd_board', board: 'swarm' } }] : []), ...(boardKind === 'schedule' ? [{ label: '⏰ 定时看板', value: { cmd: 'cmd_board', board: 'schedule' } }] : []), ...(contextWarning && !isFailed && !stillBg ? [{ label: '🗜️ 压缩上下文', value: { cmd: 'run_agy_cmd', arg: '/compact' } }] : []), ...(showKeepalive ? [{ label: '🔌 释放保活', value: { cmd: 'stop_keepalive' } }] : []), { label: '⚙️ 控制面板', value: { cmd: 'panel' } }];
          const title = isFailed ? (isSched ? '❌ 定时任务执行异常' : '❌ 后台协作异常') : stillWaitSched ? (pendingSched?.kind === 'timer' && pendingSched.remainingSeconds > 0 ? `⏰ 定时等待中（约 ${formatCompactDuration(pendingSched.remainingSeconds)} 后继续）` : pendingSched?.kind === 'cron' && pendingSched.cronExpression ? `⏰ 定时任务运行中（${pendingSched.cronExpression}）` : '⏰ 定时任务等待中（保活中）') : hasSubs ? '🔄 后台协作新进展（进行中）' : isSched ? '⏰ 定时任务已触发' : '✅ 后台协作新进展（已完成）';
          const sentIds = st.session ? await st.session.finish({ title, template: isFailed ? 'red' : stillBg ? 'wathet' : 'green', markdown: body, footer, buttonRows: chunkButtons(buttons, 3), chatId, openId, replyTargetMessageId: threadRootId, replyInThread }) : [];
          recordSentThreads(sentIds, { runKey, threadRootId, chatId });
          const lm = sessionPool.getMeta(runKey), pMsg = String(lm.pendingUserMessageId || meta.pendingUserMessageId || ''), pRx = String(lm.pendingReactionId || meta.pendingReactionId || '');
          if (isFailed) { if (pMsg && pRx) void removeMessageReaction(client, { messageId: pMsg, reactionId: pRx }); sessionPool.updateMeta(runKey, { pendingUserMessageId: '', pendingReactionId: '' }); }
          else if (!stillBg) {
            if (pMsg) { sessionPool.updateMeta(runKey, { pendingUserMessageId: '', pendingReactionId: '' }); if (pRx) await removeMessageReaction(client, { messageId: pMsg, reactionId: pRx }); void addMessageReaction(client, { messageId: pMsg, emojiType: 'DONE' }); }
            else if (sentIds.length) void addMessageReaction(client, { messageId: sentIds.at(-1), emojiType: 'DONE' });
          }
          if (usageTracker) void usageTracker.refreshInBackground(cfg);
          drainNextQueuedRun(runKey, cfg);
        }
      } catch (err) { console.error('[feishu-remote] async stream card error:', err); if (type === 'result') { if (usageTracker) void usageTracker.refreshInBackground(cfg); drainNextQueuedRun(runKey, cfg); } }
      finally { st.pendingOps = Math.max(0, st.pendingOps - 1); if (type === 'result') { st.tracker.clearHeartbeat(); st.session = null; if (asyncStreamStates.get(runKey) === st && st.pendingOps === 0) asyncStreamStates.delete(runKey); } }
    });
  };
  sessionPool.setOnAsyncEvent(handleAsyncSessionEvent);

  const executePrompt = async ({ text, displayPreview = '', attachmentNote = '', mediaFiles = [], chatId = '', openId = '', messageId = '', sessionKey = '', threadRootId = '', replyInThread = false, queueReactionId = '', config }, preSlot = null) => {
    const runKey = sessionKey || makeSessionKey(chatId, threadRootId) || chatId || openId, replyTarget = threadRootId || messageId, summaryText = displayPreview || text;
    const { controller, startedAt: runStartedAt } = preSlot || reserveActiveSlot(runKey, summaryText);
    const activeRunEntry = { controller, promptPreview: summaryText.slice(0, 60), startedAt: runStartedAt, lastEventAt: runStartedAt, lastActivityLabel: '🧠 启动中', cwd: '', conversationId: '', pending: false };
    activeRuns.set(runKey, activeRunEntry);

    let chatState = { cwd: config?.agy?.defaultCwd || process.cwd(), mode: config?.agy?.defaultMode || 'auto', effort: config?.agy?.defaultEffort || '', model: config?.agy?.defaultModel || '', conversationId: '', fullExpiresAt: 0 };
    let streamSession = null, streamSessionPromise = null, turnFinished = false, tracker = null;
    const ensureStreamSession = async () => streamSession || (streamSessionPromise ? (streamSession = await streamSessionPromise) : null);
    const targetCtx = { replyTarget, replyInThread, chatId, openId, runKey, threadRootId };

    try {
      let expiredTempFull = false;
      const peekState = loadStateReadonly(), existingRow = peekState?.chats?.[runKey];
      const needsExpiryPersist = Boolean(existingRow && existingRow.mode === 'full' && Number(existingRow.fullExpiresAt || 0) > 0 && Date.now() >= Number(existingRow.fullExpiresAt));
      if (needsExpiryPersist) {
        updateState((s) => { const lc = getOrCreateChatState(s, runKey, config); if (enforceTempFullExpiry(s, lc).expired) { lc.persistentSession = false; expiredTempFull = true; } chatState = { ...lc }; });
      } else {
        chatState = resolveChatStateSnapshot(peekState, runKey, config);
      }
      activeRunEntry.cwd = chatState.cwd || ''; activeRunEntry.conversationId = chatState.conversationId || '';
      const startGen = Number(chatState.sessionGeneration || 0);
      if (expiredTempFull) sessionPool.release(runKey, { immediate: true, force: true });

      const pendingHandoff = chatState.pendingHandoff || null, hadConvId = Boolean(chatState.conversationId);
      const cleanedSlash = String(text || '').trim().replace(/^\[agy\]\s*/i, ''), isCompact = /^\/compact(?:\s|$)/i.test(cleanedSlash);
      const compactFocus = isCompact ? cleanedSlash.replace(/^\/compact\s*/i, '').trim() : '', promptToRun = isCompact ? cleanedSlash : resolvePromptWithHandoff(text, pendingHandoff);
      recordLastTask(lastTaskByChat, runKey, sanitizeRetryPayload({ text, displayPreview, attachmentNote, mediaFiles, chatId, openId, messageId, sessionKey: runKey, threadRootId, replyInThread, config }));
      if (queueReactionId && messageId) void removeMessageReaction(client, { messageId, reactionId: queueReactionId });

      if (isCompact && !chatState.conversationId) { await deliverCard({ ...targetCtx, card: buildCard({ title: 'ℹ️ 当前暂无可压缩的会话', template: 'grey', markdown: '当前聊天还没有建立活跃会话，无需压缩上下文。', buttonRows: [[{ label: '🆕 新对话', value: { cmd: 'new' } }, { label: '⚙️ 控制面板', value: { cmd: 'panel' } }]] }) }).catch(() => {}); return; }
      const preCompactTokens = isCompact && chatState.conversationId ? readTranscriptCommandTelemetry(chatState.conversationId, { maxTailBytes: 512 * 1024 }).lastContextTokens : 0;
      if (isCompact) sessionPool.release(runKey, { immediate: true, force: true });

      const overrides = resolveTurnExecutionOverrides({ promptText: text, chatState, config }), effectiveMode = isCompact && overrides.effectiveMode === 'plan' ? 'auto' : overrides.effectiveMode;
      const modeBadge = overrides.goalAutoFull ? '`full`（🎯 /goal 自动全权 · 不限时）' : overrides.isGoalTurn ? `\`${effectiveMode}\`（🎯 /goal 不限时）` : isCompact ? `\`${chatState.mode}\`（🗜️ 官方 /compact）` : '';
      const isTempFull = !overrides.goalAutoFull && effectiveMode === 'full' && Number(chatState.fullExpiresAt || 0) > Date.now(), remainMin = isTempFull ? Math.max(1, Math.ceil((chatState.fullExpiresAt - Date.now()) / 60000)) : 0;
      let actualEffort = chatState.effort || config?.agy?.defaultEffort || '', effortFallback = false;
      const getStatusMeta = () => ({ cwd: chatState.cwd, mode: effectiveMode, modeBadge, effort: actualEffort, isTempFull, remainMin, attachmentNote: !isCompact && pendingHandoff?.title ? `${attachmentNote ? `${attachmentNote} · ` : ''}${pendingHandoff.source === 'compact' ? '已注入压缩上下文摘要' : '已注入电脑端上下文'}（${pendingHandoff.title.slice(0, 20)}）` : attachmentNote });

      const initConvId = chatState.conversationId || '';
      const hasSubsInit = Boolean(initConvId && hasRunningChildSubagents(initConvId));
      const hasSchedInit = Boolean(initConvId && getActivePendingSchedule(initConvId));
      const hasLiveAsync = hasSubsInit || hasSchedInit;
      if (chatState.persistentSession && !sessionPool.has(runKey) && !isAsyncWorkflowPrompt(text) && !hasLiveAsync) {
        chatState.persistentSession = false;
        updateState((s) => { const lc = getOrCreateChatState(s, runKey, config); if (Number(lc.sessionGeneration || 0) === startGen) lc.persistentSession = false; });
      }
      const isAsync = Boolean(chatState.persistentSession || isAsyncWorkflowPrompt(text) || hasLiveAsync);
      const turnAddDirs = Array.isArray(chatState.addDirs) ? chatState.addDirs : [], turnSettings = chatState.sessionSettings || config?.agy?.sessionSettings || null;
      const hasSettings = Boolean(turnSettings && (typeof turnSettings === 'string' ? turnSettings.trim() : Object.keys(turnSettings).length > 0));
      const wantsAcp = String(config?.agy?.engine || 'acp').trim().toLowerCase() === 'acp';
      let useAcp = wantsAcp && !isAsync && !hasSettings && !sessionPool.has(runKey);
      const usePersistent = !isCompact && Boolean(config?.agy?.warmSessionPool !== false || sessionPool.has(runKey) || isAsync);

      tracker = createTurnStreamTracker({
        getSession: () => streamSession, getConvId: () => activeRunEntry.conversationId || chatState.conversationId || '', getStatusMeta, heartbeatIntervalMs,
        onActivity: (evt, ts) => {
          activeRunEntry.lastEventAt = ts;
          if (evt.kind === 'init' && evt.conversationId) { activeRunEntry.conversationId = evt.conversationId; if (useAcp && !chatState.conversationId) updateState((f) => { const t = getOrCreateChatState(f, runKey, config); if (!t.conversationId && Number(t.sessionGeneration || 0) === startGen) t.conversationId = evt.conversationId; }); }
          else if (evt.kind === 'step_update' && evt.stepType === 'checkpoint') activeRunEntry.lastActivityLabel = '🗜️ 生成 Checkpoint';
          else if (evt.kind === 'tool_start') {
            if (String(evt.toolName || '').toLowerCase() === 'schedule') activeRunEntry.hasSchedule = true;
            activeRunEntry.lastActivityLabel = isDaemonToolParams(evt.parameters) ? `⚙️ ${evt.toolName}(后台)` : `🔧 ${evt.toolName}`;
          }
          else if (evt.kind === 'tool_done' || evt.kind === 'tool_error') activeRunEntry.lastActivityLabel = `${evt.kind === 'tool_error' ? '❌' : '✅'} ${evt.toolName}`;
          else if (evt.kind === 'text_delta') activeRunEntry.lastActivityLabel = '✍️ 输出中';
        },
      });
      tracker.state.startedAt = tracker.state.lastEventAt = runStartedAt; tracker.startHeartbeat();

      streamSessionPromise = createStreamingCardSession(client, { messageId, replyTargetMessageId: replyTarget, replyInThread, chatId, openId, title: isCompact ? '🗜️ Antigravity 正在压缩上下文...' : '⏳ Antigravity 正在处理...', template: 'blue', initialStatus: formatToolStatusMarkdown({ ...getStatusMeta(), toolEntries: [] }), initialStream: isCompact ? '_正在调用 Antigravity 官方 `/compact` 生成原生 Checkpoint..._' : '_正在等待模型响应..._', footer: '点下方按钮或发送 /stop 可中止', stopButton: true, extraButtons: isCompact ? [] : resolveStreamingBoardButtons({ promptText: text, conversationId: initConvId, hasRunningSubagents: hasSubsInit, hasActiveSchedule: hasSchedInit }) })
        .then((sess) => {
          streamSession = sess;
          recordSentThreads([sess.replyMessageId], { runKey, threadRootId, chatId });
          if (!turnFinished) {
            if (tracker.state.toolEntries.length) tracker.refreshStatus();
            if (tracker.state.liveText) sess.updateStream(tracker.state.liveText);
            else if (tracker.state.bufferedStreamHint) sess.updateStream(tracker.state.bufferedStreamHint);
          }
          return sess;
        })
        .catch((err) => { console.error('[feishu-remote] createStreamingCardSession error:', err); return null; });

      const effTimeout = overrides.effectiveTimeoutSeconds, effCfg = effTimeout === (config?.agy?.timeoutSeconds ?? 3600) ? config : { ...config, agy: { ...(config?.agy || {}), timeoutSeconds: effTimeout } };
      const bridgeMeta = { chatId, openId, sessionKey: runKey, threadRootId, mode: effectiveMode };
      let effConvId = chatState.conversationId || '', staleReset = false;

      const sendAcpPermCard = async ({ request }) => {
        const msgId = await deliverCard({ ...targetCtx, card: buildAcpPermissionCard({ request: { ...request, threadRootId }, status: 'pending' }) });
        return { messageId: msgId, onExpire: async ({ request: er, messageId: mId }) => { if (mId) await patchCard(client, { messageId: mId, card: buildAcpPermissionCard({ request: { ...er, threadRootId }, status: 'expired' }) }).catch(() => {}); } };
      };
      const execStream = (ev) => usePersistent
        ? sessionPool.runTurn({ runKey, prompt: promptToRun, cwd: chatState.cwd, conversationId: effConvId, mode: effectiveMode, model: chatState.model, effort: ev, addDirs: turnAddDirs, settings: turnSettings, timeoutSeconds: effTimeout, config: effCfg, bridgeMeta, meta: { chatId, openId, sessionKey: runKey, threadRootId, replyInThread, config: effCfg }, signal: controller.signal, onEvent: tracker.ingestEvent })
        : runAgyTurn({ prompt: promptToRun, cwd: chatState.cwd, conversationId: effConvId, mode: effectiveMode, model: chatState.model, effort: ev, addDirs: turnAddDirs, settings: turnSettings, config: effCfg, bridgeMeta, signal: controller.signal, onEvent: tracker.ingestEvent });
      const execAttempt = async (ev) => {
        if (!useAcp) return execStream(ev);
        try { return await acpClient.runTurn({ prompt: promptToRun, mediaFiles, cwd: chatState.cwd, conversationId: effConvId, mode: overrides.effectiveMode, model: chatState.model, effort: ev, addDirs: turnAddDirs, timeoutSeconds: effTimeout, config: effCfg, isCompactTurn: isCompact, signal: controller.signal, onEvent: tracker.ingestEvent, onPermissionRequest: sendAcpPermCard }); }
        catch (err) { if (!isAcpUnsupportedError(err)) throw err; useAcp = false; tracker.resetAttempt(); return execStream(ev); }
      };

      let result = await execAttempt(actualEffort);
      if (!isCompact && isConversationNotFoundError(result, effConvId) && !controller.signal.aborted) {
        const staleId = effConvId; staleReset = true; effConvId = ''; chatState.conversationId = ''; activeRunEntry.conversationId = ''; chatState.persistentSession = false;
        sessionPool.release(runKey); await acpClient.closeSession(staleId).catch(() => {});
        updateState((f) => { const t = getOrCreateChatState(f, runKey, config); if (t.conversationId === staleId) t.conversationId = ''; t.persistentSession = false; });
        tracker.resetAttempt(); (await ensureStreamSession())?.updateStream(`_原会话 \`${staleId.slice(0, 8)}\` 已失效或被清理，已自动新开会话继续执行..._`); tracker.refreshStatus();
        result = await execAttempt(actualEffort);
      }
      const errBlob = `${result.stderr || ''}\n${result.error || ''}\n${result.finishedReason || ''}\n${result.response || ''}`;
      if (actualEffort && !result.aborted && result.status !== 'SUCCESS' && result.exitCode !== 0 && /--effort is not supported|invalid model selection/i.test(errBlob)) {
        actualEffort = ''; effortFallback = true; tracker.resetAttempt(); (await ensureStreamSession())?.updateStream('_当前模型不支持指定推理强度，已自动回退 default 强度重试..._'); tracker.refreshStatus();
        result = await execAttempt('');
      }
      if (isTransientStartupRace(result) && !controller.signal.aborted) {
        tracker.resetAttempt(); (await ensureStreamSession())?.updateStream('_检测到会话初始化瞬时冲突，1 秒后自动重试..._'); tracker.refreshStatus();
        await new Promise((r) => setTimeout(r, 1000));
        if (!controller.signal.aborted) result = await execAttempt(actualEffort);
      }

      const ts = tracker.state, modifiedFiles = [...ts.modifiedFilesSet].slice(0, 12);
      const drift = chatState.originDesktopSession?.id ? checkOriginDesktopDrift(chatState.originDesktopSession) : { drifted: false, running: false, detail: null, newSteps: 0 };
      const usedAsyncTools = Array.isArray(result.toolsUsed) && result.toolsUsed.some((t) => ASYNC_ORCHESTRATION_TOOLS.has(String(t || '').toLowerCase()));
      const usedSubTools = Array.isArray(result.toolsUsed) && result.toolsUsed.some((t) => ['send_message', 'invoke_subagent', 'swarm', 'run_workflow'].includes(String(t || '').toLowerCase()));
      const usedSchedTools = Array.isArray(result.toolsUsed) && result.toolsUsed.some((t) => String(t || '').toLowerCase() === 'schedule');
      const isHardFailed = isExplicitFailureStatus(result.status) || result.exitCode !== 0;
      const preConvId = result.conversationId || chatState.conversationId || '';
      const hasSubsNow = !result.aborted && !isHardFailed && Boolean(preConvId && hasRunningChildSubagents(preConvId));
      const pendingSchedNow = !result.aborted && !isHardFailed && preConvId ? getActivePendingSchedule(preConvId) : null;
      const isExplicitAsyncSlash = /^\/(?:teamwork|swarm|schedule)(?:\s|$)/i.test(cleanedSlash);
      const stillNeedsKeepalive = Boolean(!result.aborted && !isHardFailed && (usedAsyncTools || hasSubsNow || pendingSchedNow));

      let freshChat = { ...chatState }, genChanged = false;
      updateState((f) => {
        const t = getOrCreateChatState(f, runKey, config);
        genChanged = Number(t.sessionGeneration || 0) !== startGen;
        if (result.conversationId) recordRecentConversation(t, result.conversationId, isCompact ? (t.recentConversations?.find((c) => c.id === result.conversationId)?.summary || summaryText) : summaryText, { cwd: t.cwd, originDesktopId: t.originDesktopSession?.id || '', originDesktopTitle: t.originDesktopSession?.title || '' });
        if (!genChanged) {
          if (!isCompact && pendingHandoff && shouldClearPendingHandoff({ hadConversationId: hadConvId, result })) t.pendingHandoff = null;
          if (result.conversationId) t.conversationId = result.conversationId;
          if (modifiedFiles.length) t.lastTurnArtifacts = { conversationId: result.conversationId || t.conversationId || '', cwd: t.cwd, files: modifiedFiles, updatedAt: Date.now() };
          if (drift.drifted && drift.detail && t.originDesktopSession) { t.originDesktopSession.lastNotifiedModifiedMs = Math.max(Number(t.originDesktopSession.lastNotifiedModifiedMs || 0), Number(drift.detail.lastModifiedMs || 0)); t.originDesktopSession.lastNotifiedStepCount = Math.max(Number(t.originDesktopSession.lastNotifiedStepCount || 0), Number(drift.detail.stepCount || 0)); }
          if (stillNeedsKeepalive || isExplicitAsyncSlash) t.persistentSession = true;
          else if (!result.aborted && !isHardFailed && t.persistentSession) t.persistentSession = false;
        }
        freshChat = { ...t };
      });

      const finalConvId = genChanged ? (result.conversationId || '') : (result.conversationId || freshChat.conversationId || '');
      const hasSubs = !result.aborted && !isHardFailed && Boolean(finalConvId && (finalConvId === preConvId ? hasSubsNow : hasRunningChildSubagents(finalConvId)));
      const pendingSched = !result.aborted && !isHardFailed && finalConvId ? (finalConvId === preConvId ? pendingSchedNow : getActivePendingSchedule(finalConvId)) : null;
      if (result.engine === 'acp' && !result.aborted && !isHardFailed && (usedAsyncTools || hasSubs || pendingSched) && finalConvId && !sessionPool.has(runKey)) {
        await acpClient.closeSession(finalConvId).catch(() => {});
        sessionPool.attachKeepalive({ runKey, cwd: freshChat.cwd, conversationId: finalConvId, mode: effectiveMode, model: freshChat.model, effort: actualEffort, addDirs: turnAddDirs, settings: turnSettings, config: effCfg, bridgeMeta, meta: { chatId, openId, sessionKey: runKey, threadRootId, replyInThread, config: effCfg } });
      }
      if (overrides.goalAutoFull && !usedAsyncTools && !hasSubs && !pendingSched && !freshChat.persistentSession) sessionPool.release(runKey);
      else if (!stillNeedsKeepalive && !isExplicitAsyncSlash && !result.aborted && !isHardFailed && wantsAcp && acpClient.isRunning?.() && sessionPool.has(runKey)) sessionPool.release(runKey);

      const isParked = sessionPool.has(runKey), isAsyncKeepalive = Boolean(isParked && !result.aborted && (stillNeedsKeepalive || freshChat.persistentSession));
      const keepaliveReason = hasSubs || usedSubTools ? 'subagent' : (pendingSched || usedSchedTools ? 'schedule' : '');
      const compactedOk = Boolean(isCompact && !result.aborted && !isHardFailed && (result.compacted || !result.response));
      const { effectiveUsage, resolvedModel, quotaWarning, contextTokens, contextWarning } = computeTurnWarnings({ ts, convId: finalConvId, resultUsage: result.usage, model: result.model || freshChat.model || config?.agy?.defaultModel || '', suppressContext: compactedOk });
      const liveTempFull = !overrides.goalAutoFull && freshChat.mode === 'full' && Number(freshChat.fullExpiresAt || 0) > Date.now();
      const liveRemainMin = liveTempFull ? Math.max(1, Math.ceil((freshChat.fullExpiresAt - Date.now()) / 60000)) : 0;
      const modeText = overrides.goalAutoFull ? 'full(goal·不限时)' : overrides.isGoalTurn ? `${overrides.effectiveMode}(不限时)` : liveTempFull ? `full(余${liveRemainMin}m)` : freshChat.mode;
      const footer = buildTurnFooter({
        elapsedMs: Date.now() - runStartedAt, toolsCount: result.toolsUsed.length, usage: effectiveUsage, contextTokens, suppressContext: compactedOk, quotaWarning,
        engine: result.engine || '', isParked, isAsyncKeepalive, keepaliveReason, aborted: Boolean(result.aborted),
        model: resolvedModel, effort: actualEffort, effortFallback, modeText, extraNotes: staleReset ? ['已自动重置失效会话'] : [],
        cwd: freshChat.cwd, conversationId: result.conversationId || '',
      });

      let title = '✅ Antigravity 已完成', template = 'green', body = (ts.hasTimeDivider && ts.liveText.trim()) ? ts.liveText.trim() : result.response, isFailed = false, isPermBlocked = false, isTimedOut = false;
      if (result.aborted) { title = '🛑 任务已中止'; template = 'grey'; body = result.response || '任务已被用户中止。'; isFailed = true; }
      else if (compactedOk) {
        title = '🗜️ 上下文已压缩（官方 Checkpoint）';
        if (!body) body = [`- **会话**：\`${(finalConvId || chatState.conversationId || '').slice(0, 8)}\`${preCompactTokens > 0 ? `（压缩前约 \`${formatTokenCount(preCompactTokens)}\` tokens）` : ''}，已在原会话原地生成原生 Checkpoint`, compactFocus && `- **保留重点**：${compactFocus}`, '', '✅ 当前会话上下文已通过 Antigravity 官方 `/compact` 完成压缩精简，直接发送下一条消息即可在原会话无缝继续。'].filter((x) => typeof x === 'string').join('\n');
      } else if (isHardFailed || !body) {
        const lte = result.toolErrors?.at(-1), tErr = lte ? [lte.toolName && `[${lte.toolName}]`, lte.summary, lte.error].filter(Boolean).join(' ') : '';
        isTimedOut = Boolean(result.timedOut || (isHardFailed && /timed out after \d+s/i.test(`${result.finishedReason || ''}\n${result.error || ''}`)));
        const rawStderr = String(result.stderr || '').trim(), genericInterrupted = /^error:\s*interrupted$/i.test(rawStderr);
        let diag = String((isTimedOut || genericInterrupted ? (result.finishedReason || result.error || rawStderr) : (rawStderr || result.error || result.finishedReason)) || tErr || '').trim();
        const trErr = !diag ? inspectTranscriptLastTurnError(finalConvId) : null;
        if (trErr?.error) diag = trErr.error;
        const trimDiag = diag.length > 500 ? `${diag.slice(0, 497)}...` : diag;
        if (isTimedOut) {
          isFailed = true; title = '⏱️ 执行超时（已达单轮上限）'; template = 'orange';
          const limitLabel = effTimeout > 0 ? formatTimeoutLabel(effTimeout) : '超时上限';
          const parts = [
            `本次执行已达到单轮超时上限（\`${limitLabel}\`），进程已按超时策略安全终止。`,
            trimDiag && `**终止详情：** \`${trimDiag}\``,
            ...(usedSchedTools ? ['', '💡 本轮包含 `schedule` 定时任务；长时间巡检建议点击下方「♾️ 本会话不限时」或发 `/timeout 0`，避免被单轮超时截断。'] : []),
            ...(modifiedFiles.length ? ['', `✅ 超时前已完成 **${modifiedFiles.length} 个文件** 的修改（改动已保留），可点击「🔍 看改动 Diff」查看。`] : []),
          ].filter(Boolean);
          body = result.response ? `${result.response}\n\n---\n${parts.join('\n')}` : parts.join('\n');
        } else if (diag && isPermissionDeniedError(diag)) {
          isPermBlocked = isFailed = true; title = '⚠️ 执行在权限检查处中断'; template = 'orange';
          const parts = [`当前会话处于 \`${freshChat.mode}\` 模式，飞书无头模式无法弹出终端确认，命令被系统权限检查自动拦截，导致本轮提前中止。`, ...(trErr?.commandLine ? ['', `**被拦截命令：** \`${trErr.commandLine}\``] : []), '', '**中断详情：**', '```', trimDiag, '```', ...(modifiedFiles.length ? ['', `✅ 中断前已完成 **${modifiedFiles.length} 个文件** 的修改（改动已保留，无需重写），切到 \`auto\` 或 \`full\` 模式后继续验证即可。`] : [])];
          body = result.response ? `${result.response}\n\n---\n${parts.join('\n')}` : parts.join('\n');
        } else if (isHardFailed) { title = '❌ 执行异常'; template = 'red'; isFailed = true; body = fmtErrBody(result.response, trimDiag || `exit code ${result.exitCode}`); }
        else if (trimDiag) { title = '⚠️ 本轮未输出文本回复'; template = 'orange'; isFailed = true; body = ['本轮执行未生成最终文本回复，最后一步存在异常退出记录：', '```', trimDiag, '```', ...(modifiedFiles.length ? ['', `> 提示：中断前已完成 **${modifiedFiles.length} 个文件** 的修改，可点击「🔍 看改动 Diff」或「🔄 重试」。`] : [])].join('\n'); }
        else if (result.compacted) { title = '🗜️ 上下文已压缩'; body = '✅ 当前会话上下文已通过 Antigravity 原生 Checkpoint 完成压缩精简，后续对话响应更快、上下文占用更低。'; }
        else body = modifiedFiles.length ? `_（本次执行已完成 ${modifiedFiles.length} 个文件改动，模型未附带额外文本总结）_` : '_（本次执行没有输出文本回复）_';
      } else if (isParked && usedAsyncTools) {
        if (result.toolsUsed.some((t) => ['send_message', 'invoke_subagent', 'swarm', 'run_workflow'].includes(String(t || '').toLowerCase()))) { title = '⏳ 已派发后台协作（保活等待中）'; template = 'wathet'; }
        else if (result.toolsUsed.some((t) => String(t || '').toLowerCase() === 'schedule')) { title = '⏰ 定时任务已就绪（保活中）'; template = 'wathet'; }
      }
      if (drift.drifted) body += `\n\n---\n> ⚠️ 检测到原电脑端对话在你接管后有新进展${drift.newSteps > 0 ? `（+${drift.newSteps} 步）` : ''}，可点击下方「🔄 同步电脑进展」增量同步。`;

      const turnBoard = !result.aborted && !isFailed ? detectTurnCommandBoard(text, result.toolsUsed) : { kind: '' };
      const buttons = [
        ...(BOARD_END_BTNS[turnBoard.kind] || []), ...(isAsyncKeepalive ? [{ label: '🔌 释放保活', value: { cmd: 'stop_keepalive' } }] : []),
        ...(isTimedOut && effTimeout > 0 ? [{ label: '♾️ 本会话不限时', type: 'primary', value: { cmd: 'timeout_set', arg: '0', scope: 'chat' } }] : []),
        ...(isPermBlocked && freshChat.mode !== 'auto' ? [{ label: '🤖 切自动模式', type: 'primary', value: { cmd: 'mode', arg: 'auto' } }] : []),
        ...(isPermBlocked && freshChat.mode !== 'full' ? [{ label: '⚡ 30m全权', value: { cmd: 'mode_temp_full', arg: '30' } }] : []),
        ...(isFailed ? [{ label: '🔄 重试', type: (isPermBlocked || isTimedOut) ? 'default' : 'primary', value: { cmd: 'retry' } }] : []),
        ...(!result.aborted && modifiedFiles.length ? [{ label: '🔍 看改动 Diff', value: { cmd: 'turn_diff' } }, modifiedFiles.length === 1 ? { label: `📥 发到聊天：${clampFileBtnLabel(modifiedFiles[0])}`, value: { cmd: 'turn_send_file', arg: '0' } } : { label: `📄 查看改动文件(${modifiedFiles.length})`, value: { cmd: 'turn_files' } }] : []),
        ...(drift.drifted ? [{ label: '🔄 同步电脑进展', value: { cmd: 'desktop_sync_latest', arg: freshChat.originDesktopSession.id } }] : []),
        ...(quotaWarning ? [{ label: '📊 查看额度', value: { cmd: 'usage' } }] : []), ...(contextWarning && !result.aborted ? [{ label: '🗜️ 压缩上下文', value: { cmd: 'run_agy_cmd', arg: '/compact' } }] : []),
        ...(freshChat.conversationId ? [{ label: '💻 交回电脑', value: { cmd: 'handoff' } }] : []),
        { label: '🆕 新对话', value: { cmd: 'new' } }, { label: '⚙️ 控制面板', value: { cmd: 'panel' } }, { label: '🗂️ 最近会话', value: { cmd: 'sessions' } },
      ];

      const isWaitingBg = Boolean(isParked && !result.aborted && !isFailed && (usedAsyncTools || (isAsyncWorkflowPrompt(text) && hasSubs)));
      if (isWaitingBg) {
        const usedSub = result.toolsUsed.some((t) => ['send_message', 'invoke_subagent', 'swarm', 'run_workflow'].includes(String(t || '').toLowerCase()));
        const usedSched = result.toolsUsed.some((t) => String(t || '').toLowerCase() === 'schedule');
        sessionPool.updateMeta(runKey, { lastAsyncBoardKind: turnBoard.kind === 'swarm' || usedSub || hasSubs ? 'swarm' : turnBoard.kind === 'schedule' || usedSched ? 'schedule' : '' });
        if (messageId) {
          const pm = sessionPool.getMeta(runKey);
          if (pm?.pendingUserMessageId && pm?.pendingReactionId && pm.pendingUserMessageId !== messageId) void removeMessageReaction(client, { messageId: pm.pendingUserMessageId, reactionId: pm.pendingReactionId });
          sessionPool.updateMeta(runKey, { pendingUserMessageId: messageId, pendingReactionId: '' });
          const typingId = await addMessageReaction(client, { messageId, emojiType: 'Typing' });
          if (typingId && sessionPool.getMeta(runKey)?.pendingUserMessageId === messageId) sessionPool.updateMeta(runKey, { pendingUserMessageId: messageId, pendingReactionId: typingId });
        }
      }

      turnFinished = true;
      tracker.clearHeartbeat();
      try {
        const finalSess = await ensureStreamSession();
        const sentIds = finalSess
          ? await finalSess.finish({ title, template, markdown: body, footer, buttonRows: chunkButtons(buttons, 3), chatId, openId, replyTargetMessageId: replyTarget, replyInThread })
          : await deliverFinalCard(client, { chatId, receiveId: openId, receiveIdType: 'open_id', replyTargetMessageId: replyTarget, replyInThread, title, template, markdown: body, footer, buttonRows: chunkButtons(buttons, 3) });
        recordSentThreads(sentIds, { runKey, threadRootId, chatId });
      }
      catch (fe) { console.error('[feishu-remote] streamSession.finish error after turn completed:', fe); }
      if (usageTracker && !result.aborted) void usageTracker.refreshInBackground(config);
      if (messageId && !result.aborted && !isFailed && !isWaitingBg) void addMessageReaction(client, { messageId, emojiType: 'DONE' });
    } catch (err) {
      turnFinished = true;
      console.error('[feishu-remote] executePrompt error:', err);
      const errButtons = chunkButtons([{ label: '🔄 重试', type: 'primary', value: { cmd: 'retry' } }, { label: '🆕 新对话', value: { cmd: 'new' } }, { label: '⚙️ 控制面板', value: { cmd: 'panel' } }, { label: '🧩 命令', value: { cmd: 'skills_menu' } }], 2);
      const errFooter = `目录 ${path.basename(chatState.cwd) || chatState.cwd}`;
      try {
        const errSess = await ensureStreamSession();
        if (errSess) recordSentThreads(await errSess.finish({ title: '❌ 调起 Antigravity 失败', template: 'red', markdown: String(err?.message || err), footer: errFooter, buttonRows: errButtons, chatId, openId, replyTargetMessageId: replyTarget, replyInThread }), { runKey, threadRootId, chatId });
        else await deliverCard({ ...targetCtx, card: buildCard({ title: '❌ 调起 Antigravity 失败', template: 'red', markdown: String(err?.message || err), footer: errFooter, buttonRows: errButtons }) });
      } catch (se) { console.error('[feishu-remote] Failed to deliver executePrompt error card:', se); }
    } finally {
      tracker?.clearHeartbeat();
      if (activeRuns.get(runKey)?.controller === controller) activeRuns.delete(runKey);
      drainNextQueuedRun(runKey, config);
    }
  };

  const enqueueOrExecutePrompt = async (payload) => {
    const runKey = payload.sessionKey || makeSessionKey(payload.chatId, payload.threadRootId) || payload.chatId || payload.openId; if (!runKey) return;
    const maxConcurrent = getMaxConcurrent(payload.config), replyTarget = payload.threadRootId || payload.messageId, replyInThread = Boolean(payload.replyInThread);
    if (!activeRuns.has(runKey) && !sessionPool.isAsyncActive?.(runKey) && activeRuns.size < maxConcurrent) { safeExecute({ ...payload, sessionKey: runKey }); return; }
    const queue = getQueueForChat(runKey);
    if (queue.length >= 5) { await deliverCard({ replyTarget, replyInThread, chatId: payload.chatId, openId: payload.openId, runKey, threadRootId: payload.threadRootId, card: buildCard({ title: '⚠️ 任务队列已满（最多 5 条）', template: 'orange', markdown: '当前等待执行的任务已达上限，请先查看或清理队列后再发新任务。', buttonRows: [[{ label: '📋 查看队列', value: { cmd: 'queue_list' } }, { label: '🛑 中止当前任务', type: 'danger', value: { cmd: 'stop' } }]] }) }).catch(() => {}); return; }
    const queueId = `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, item = { id: queueId, queuedAt: Date.now(), payload: { ...payload, sessionKey: runKey, queueReactionId: '' }, queueMessageId: '' };
    queue.push(item); chatQueues.set(runKey, queue);
    const activeEntry = activeRuns.get(runKey), isScheduleWait = Boolean(activeEntry?.hasSchedule);
    const runningPreview = activeEntry?.promptPreview || (sessionPool.isAsyncActive?.(runKey) ? '后台协作唤醒执行中' : `全局并行上限已满 (${activeRuns.size}/${maxConcurrent})`);
    item.queueMessageId = await deliverCard({ replyTarget, replyInThread, chatId: payload.chatId, openId: payload.openId, runKey, threadRootId: payload.threadRootId, card: buildQueuedCard({ position: queue.length, queueId, promptPreview: payload.displayPreview || payload.text, runningPreview, isScheduleWait }) }).catch(() => '');
  };

  return {
    sessionPool, acpClient, resolveAcpPermission: (id, o) => acpClient.resolvePermission(id, o), hasPersistentSession: (k) => sessionPool.has(k),
    listPersistentSessions: () => sessionPool.listSessions(), releasePersistentSession: (k, o) => sessionPool.release(k, o),
    getQueueForChat, totalQueuedCount, enqueueOrExecutePrompt, executePrompt, canStartImmediately: (cfg) => activeRuns.size < getMaxConcurrent(cfg), startPromotedItem: (it) => safeExecute(it?.payload || it),
  };
}
