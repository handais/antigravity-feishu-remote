import path from 'node:path';
import { updateState } from './config.mjs';
import { buildCard, buildQueuedCard, chunkButtons, replyCard } from './feishu-api.mjs';
import { isSafeCliConversationId, isSlashCommandPrintPrompt, runAgyTurn } from './agy-runner.mjs';
import { extractLatestAssistantReply, extractTranscriptTurns, getGeminiRoot } from './desktop-sessions.mjs';
import { ASYNC_ORCHESTRATION_TOOLS, createAgySessionPool, isAsyncWorkflowPrompt } from './agy-session-pool.mjs';
import { addMessageReaction, createStreamingCardSession, removeMessageReaction } from './cardkit-stream.mjs';
import { enforceTempFullExpiry, getOrCreateChatState, makeSessionKey, recordRecentConversation, resolveEffectiveTimeoutSeconds, sendCardToTarget } from './bridge-helpers.mjs';
import { checkOriginDesktopDrift } from './mobile-handoff.mjs';
import { detectTurnCommandBoard, formatCompactDuration, getActivePendingSchedule, hasAsyncSessionActivity, hasRunningChildSubagents, readTranscriptCommandTelemetry } from './command-boards.mjs';
import { readFileTail } from './io-utils.mjs';

export const DEFAULT_CONTEXT_WARN_TOKENS = 200_000;
const FILE_MODIFY_TOOL_RE = /^(?:write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|create_file|apply_patch|notebook_edit)$/i;
const PERMISSION_DENIED_RE = /permission check failed|user denied permission|permission denied to run|requires approval|not allowed in (?:accept-edits|plan) mode|required the ["']?[\w-]+["']? permission|headless mode cannot prompt|auto-denied|permissions\.allow in settings\.json/i;
const BOARD_STREAM_BTN = { swarm: { label: '🐝 看团队进度', value: { cmd: 'cmd_board', board: 'swarm' } }, goal: { label: '🎯 看目标进度', value: { cmd: 'cmd_board', board: 'goal' } }, schedule: { label: '⏰ 看定时任务', value: { cmd: 'cmd_board', board: 'schedule' } } };
const BOARD_END_BTNS = {
  plan: [{ label: '✅ 按计划执行', type: 'primary', value: { cmd: 'plan_decision', decision: 'approve' } }, { label: '🧭 Plan 看板', value: { cmd: 'cmd_board', board: 'plan' } }],
  grill: [{ label: '🧭 Plan 看板', value: { cmd: 'cmd_board', board: 'plan' } }],
  goal: [{ label: '🎯 Goal 看板', value: { cmd: 'cmd_board', board: 'goal' } }],
  swarm: [{ label: '🐝 Swarm 看板', value: { cmd: 'cmd_board', board: 'swarm' } }],
  schedule: [{ label: '⏰ 定时看板', value: { cmd: 'cmd_board', board: 'schedule' } }],
};

export const isExplicitFailureStatus = (status) => {
  const n = String(status || '').trim().toUpperCase();
  return Boolean(n && n !== 'SUCCESS' && n !== 'OK');
};

export const isPermissionDeniedError = (text) => PERMISSION_DENIED_RE.test(String(text || ''));

export function resolveStreamingBoardButtons({ promptText = '', conversationId = '' } = {}) {
  const kind = detectTurnCommandBoard(promptText, []).kind;
  if (kind === 'swarm' || Boolean(conversationId && hasRunningChildSubagents(conversationId))) return [BOARD_STREAM_BTN.swarm];
  return BOARD_STREAM_BTN[kind] ? [BOARD_STREAM_BTN[kind]] : [];
}

function extractCommandArg(tc) {
  let args = tc?.args;
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = null; } }
  return String(args?.CommandLine || args?.command || '').replace(/^"|"$/g, '').trim();
}

function matchToolCallForError(toolCalls, errorText) {
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return { toolName: '', commandLine: '' };
  const errLower = String(errorText || '').toLowerCase();
  for (let i = toolCalls.length - 1; i >= 0; i -= 1) {
    const cmdLine = extractCommandArg(toolCalls[i]);
    if (cmdLine && errLower.includes(cmdLine.toLowerCase().slice(0, 40))) return { toolName: String(toolCalls[i]?.name || ''), commandLine: cmdLine };
  }
  const last = [...toolCalls].reverse().find((tc) => tc?.name && tc.name !== 'update_steps') || toolCalls[toolCalls.length - 1];
  return { toolName: String(last?.name || ''), commandLine: extractCommandArg(last) };
}

export function inspectTranscriptLastTurnError(conversationId) {
  if (!isSafeCliConversationId(conversationId)) return null;
  const p = path.join(getGeminiRoot(), 'antigravity-cli', 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  let lines;
  try { lines = readFileTail(p, 65_536).text.split(/\r?\n/).filter((l) => l.trim()); } catch { return null; }
  let trailingError = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { continue; }
    const type = String(entry?.type || '').toUpperCase();
    const status = String(entry?.status || '').toUpperCase();
    if (type === 'USER_INPUT') break;
    if (type === 'PLANNER_RESPONSE') {
      if (trailingError) return { error: trailingError.error, ...matchToolCallForError(entry.tool_calls, trailingError.error), stepIndex: trailingError.stepIndex };
      if (status === 'ERROR' && entry.error) return { error: String(entry.error).trim(), toolName: '', commandLine: '', stepIndex: entry.step_index ?? null };
      return null;
    }
    if (!trailingError && status === 'ERROR') {
      const errMsg = String(entry.error || entry.content || '').trim();
      if (errMsg) trailingError = { error: errMsg, stepIndex: entry.step_index ?? null };
    }
  }
  return trailingError ? { error: trailingError.error, toolName: '', commandLine: '', stepIndex: trailingError.stepIndex } : null;
}

export const resolvePromptWithHandoff = (text, pendingHandoff) => (pendingHandoff?.contextBlock ? `${pendingHandoff.contextBlock}\n\n${text}` : text);

export function buildCompactHandoffContext({ conversationId, cwd = '', lastTurnArtifacts = null, focusNote = '' } = {}) {
  const convId = String(conversationId || '').trim();
  if (!isSafeCliConversationId(convId)) return { contextBlock: '', previousContextTokens: 0, turnsCount: 0, stepsCount: 0, filesCount: 0 };
  const brainDir = path.join(getGeminiRoot(), 'antigravity-cli', 'brain', convId);
  const telemetry = readTranscriptCommandTelemetry(convId, { maxTailBytes: 384 * 1024 });
  const turns = extractTranscriptTurns(brainDir, { maxTurns: 8, maxCharsPerTurn: 420 })
    .filter((t) => !(t.role === 'user' && /^\/compact(?:\s|$)/i.test(String(t.text || '').trim())))
    .slice(-6);
  const latestReply = extractLatestAssistantReply(brainDir, { maxChars: 1600 });
  const files = (!lastTurnArtifacts?.conversationId || lastTurnArtifacts.conversationId === convId) && Array.isArray(lastTurnArtifacts?.files)
    ? lastTurnArtifacts.files.slice(0, 10) : [];
  const steps = Array.isArray(telemetry.steps) ? telemetry.steps : [];
  const cleanFocus = String(focusNote || '').trim();
  const parts = [
    `【上下文压缩接力摘要（来自历史会话 ${convId.slice(0, 8)}）】`,
    `你正在无缝接续同一项目的上一个长会话（原会话 ID：${convId}，工作目录：${cwd || process.cwd()}）。以下是自动浓缩后的最新进度与结论，请直接基于此继续响应用户的新消息，不要重复已完成的工作，也无需重新全量读取旧对话。`,
    ...(cleanFocus ? ['', '【用户指定保留重点】', cleanFocus] : []),
    ...(steps.length > 0 ? ['', '【当前任务进度】', ...steps.map((s) => `- ${s.status === 'done' ? '✅' : s.status === 'in_progress' ? '🔄' : '⬜'} ${s.title}`)] : []),
    ...(files.length > 0 ? ['', '【近期改动文件】', ...files.map((f) => `- ${f}`)] : []),
    ...(turns.length > 0 ? ['', '【近期关键对话】', ...turns.map((t) => `${t.role === 'user' ? '用户' : '助手'}：${t.text}`)] : []),
  ];
  if (latestReply?.text) {
    const lastA = [...turns].reverse().find((t) => t.role === 'assistant');
    const pref = lastA ? lastA.text.replace(/\.\.\.$/, '') : '';
    if (!lastA || latestReply.text.length > lastA.text.length || (pref && !latestReply.text.startsWith(pref))) {
      parts.push('', '【上一轮最新结论】', latestReply.text);
    }
  }
  let contextBlock = parts.join('\n').trim();
  if (contextBlock.length > 4500) contextBlock = `${contextBlock.slice(0, 4497)}...`;
  return { contextBlock, previousContextTokens: Number(telemetry.lastContextTokens || 0), turnsCount: turns.length, stepsCount: steps.length, filesCount: files.length };
}

export const shouldClearPendingHandoff = ({ hadConversationId, result } = {}) =>
  !hadConversationId ? Boolean(result?.conversationId) : !result?.aborted && !isExplicitFailureStatus(result?.status) && result?.exitCode === 0;

export function extractModifiedFilePath(toolName, parameters, cwd = '') {
  if (!FILE_MODIFY_TOOL_RE.test(String(toolName || '').trim()) || !parameters || typeof parameters !== 'object') return '';
  const trimmed = String(parameters.Path || parameters.TargetFile || parameters.path || parameters.file_path || parameters.target_file || parameters.FilePath || '').trim();
  return !trimmed ? '' : path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.resolve(cwd || process.cwd(), trimmed);
}

export function resolveTurnExecutionOverrides({ promptText = '', chatState = {}, config = {} } = {}) {
  const isGoalTurn = detectTurnCommandBoard(promptText, []).kind === 'goal';
  const baseMode = chatState?.mode || config?.agy?.defaultMode || 'auto';
  const baseTimeoutSeconds = resolveEffectiveTimeoutSeconds(chatState, config);
  if (!isGoalTurn) return { isGoalTurn: false, effectiveMode: baseMode, effectiveTimeoutSeconds: baseTimeoutSeconds, goalAutoFull: false, goalAutoUnlimited: false };
  const goalAutoFull = baseMode !== 'plan' && baseMode !== 'full';
  return { isGoalTurn: true, effectiveMode: goalAutoFull ? 'full' : baseMode, effectiveTimeoutSeconds: 0, goalAutoFull, goalAutoUnlimited: baseTimeoutSeconds !== 0 };
}

export const isDaemonToolParams = (p) => Boolean(p && typeof p === 'object' && (p.IsDaemon === true || String(p.IsDaemon || '').trim().toLowerCase() === 'true' || p.isDaemon === true));

export function formatTurnHeartbeatText({ startedAt = 0, lastEventAt = 0, toolEntries = [], transcriptTelemetry = null, now = Date.now(), minSilenceMs = 15_000 } = {}) {
  if (!startedAt) return '';
  const silentMs = Math.max(0, now - (lastEventAt || startedAt));
  if (silentMs < minSilenceMs) return '';
  const elapsedLabel = formatCompactDuration(Math.max(1, Math.floor((now - startedAt) / 1000)));
  const silentSec = Math.max(1, Math.floor(silentMs / 1000));
  if (transcriptTelemetry?.lastEntryAtMs && transcriptTelemetry.lastEntryAtMs > (lastEventAt || startedAt) + 2000) {
    const diskSilentSec = Math.max(0, Math.floor((now - transcriptTelemetry.lastEntryAtMs) / 1000));
    const stepTag = transcriptTelemetry.lastStepIndex > 0 ? `第 ${transcriptTelemetry.lastStepIndex} 步` : '';
    const toolSummary = transcriptTelemetry.lastToolSummary ? `（${String(transcriptTelemetry.lastToolSummary).slice(0, 28)}）` : '';
    const toolTag = transcriptTelemetry.lastToolName ? `最近工具 \`${transcriptTelemetry.lastToolName}\`${toolSummary}` : '';
    const ctxTag = Number(transcriptTelemetry.lastContextTokens || 0) >= DEFAULT_CONTEXT_WARN_TOKENS ? `📦 上下文 ${formatTokenCount(transcriptTelemetry.lastContextTokens)}` : '';
    const steps = Array.isArray(transcriptTelemetry.steps) ? transcriptTelemetry.steps : [];
    const inProgress = steps.find((s) => s.status === 'in_progress');
    const progressLine = steps.length > 0 ? `\n📋 进度 ${steps.filter((s) => s.status === 'done').length}/${steps.length}${inProgress ? ` · ${inProgress.title.slice(0, 42)}` : ''}` : '';
    if (diskSilentSec >= 180) return `⏱️ 已运行 ${elapsedLabel} · ⚠️ 后台已静默 ${formatCompactDuration(diskSilentSec)}${stepTag ? `（${stepTag}）` : ''}${progressLine}`;
    return `⏱️ 已运行 ${elapsedLabel} · 🟢 后台推进中（${[`${diskSilentSec}s 前`, stepTag, toolTag, ctxTag].filter(Boolean).join(' · ')}）${progressLine}`;
  }
  const activeTool = [...(Array.isArray(toolEntries) ? toolEntries : [])].reverse().find((e) => e && !e.done && !e.daemon);
  if (activeTool) return `⏱️ 已运行 ${elapsedLabel} · 🔧 \`${activeTool.toolName}\` 执行中（${Math.max(1, Math.floor((now - (activeTool.startedAt || lastEventAt || startedAt)) / 1000))}s）`;
  if (silentSec >= 180) return `⏱️ 已运行 ${elapsedLabel} · ⚠️ 已静默 ${formatCompactDuration(silentSec)}（长推理或等待响应中）`;
  return `⏱️ 已运行 ${elapsedLabel} · 🧠 模型思考中（距上次活动 ${formatCompactDuration(silentSec)}）`;
}

export function formatToolStatusMarkdown({ cwd, mode, modeBadge = '', effort = '', isTempFull = false, remainMin = 0, attachmentNote = '', heartbeatText = '', toolEntries = [], transcriptTools = [] }) {
  const modeText = modeBadge || (isTempFull ? `\`full\`（⏱️ 临时约 ${remainMin}m）` : `\`${mode}\``);
  const lines = [`📂 \`${cwd}\` · 🛡️ ${modeText}${effort ? ` · 🎛️ \`${effort}\`` : ''}`, ...(attachmentNote ? [attachmentNote] : []), ...(heartbeatText ? [heartbeatText] : [])];
  const useTranscript = Array.isArray(transcriptTools) && transcriptTools.length > 0;
  let display = Array.isArray(toolEntries) ? toolEntries.slice(-6) : [];
  if (useTranscript) {
    const activeDaemon = [...(Array.isArray(toolEntries) ? toolEntries : [])].reverse().find((e) => e && e.daemon && !e.done);
    display = activeDaemon && !transcriptTools.some((e) => e?.daemon) ? [activeDaemon, ...transcriptTools.slice(-5)] : transcriptTools.slice(-6);
  }
  if (display.length > 0) {
    lines.push('', useTranscript ? '**执行步骤（本地实时同步）：**' : '**执行步骤：**');
    for (const e of display) {
      const icon = e.failed ? '❌' : e.done ? '✅' : e.daemon ? '⚙️' : '🔧';
      const detail = e.summary ? ` \`${String(e.summary).replace(/\s+/g, ' ').replace(/`/g, "'").trim()}\`` : '';
      const dur = e.done ? ` (${e.durationSeconds ? `${e.durationSeconds.toFixed(1)}s` : 'done'})` : e.daemon ? ' (后台常驻)' : '...';
      lines.push(`- ${icon} \`${e.toolName}\`${detail}${dur}`);
    }
  }
  return lines.join('\n');
}

export function formatTokenCount(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  return num >= 1000 ? `${(num / 1000).toFixed(1)}k` : String(Math.round(num));
}

const extractUsageNums = (u = {}) => ({
  input: Number(u.input_tokens ?? u.prompt_tokens ?? u.inputTokens ?? 0) || 0,
  output: Number(u.output_tokens ?? u.completion_tokens ?? u.outputTokens ?? 0) || 0,
  cacheRead: Number(u.cache_read_tokens ?? u.cacheReadTokens ?? 0) || 0,
  total: Number(u.total_tokens ?? u.totalTokens ?? 0) || 0,
});

export const createTurnUsageAccumulator = () => ({ input_tokens: 0, output_tokens: 0, total_tokens: 0, steps: 0, _seenSteps: new Set() });

export function recordStepUsage(acc, usage, stepIndex = null) {
  if (!acc || !usage || typeof usage !== 'object') return;
  const hasIdx = stepIndex !== undefined && stepIndex !== null;
  if (hasIdx && acc._seenSteps?.has(stepIndex)) return;
  const { input, output, total: rawTotal } = extractUsageNums(usage);
  const total = rawTotal > 0 ? rawTotal : input + output;
  if (input <= 0 && output <= 0 && total <= 0) return;
  if (hasIdx) acc._seenSteps?.add(stepIndex);
  acc.input_tokens += input;
  acc.output_tokens += output;
  acc.total_tokens += total;
  acc.steps += 1;
}

export function getContextTokenCount(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const { input, cacheRead, total } = extractUsageNums(usage);
  return Math.max(input + cacheRead, total);
}

export function resolveContextTokenCount({ lastStepUsage = null, transcriptContextTokens = 0, resultUsage = null } = {}) {
  if (lastStepUsage && typeof lastStepUsage === 'object') {
    const { input, cacheRead, total } = extractUsageNums(lastStepUsage);
    const stepCtx = input + cacheRead > 0 ? input + cacheRead : total;
    if (stepCtx > 0) return stepCtx;
  }
  return Number(transcriptContextTokens) || getContextTokenCount(resultUsage);
}

export function formatLargeContextWarning(usageOrTokens, { threshold = DEFAULT_CONTEXT_WARN_TOKENS } = {}) {
  const ctx = typeof usageOrTokens === 'number' ? usageOrTokens : getContextTokenCount(usageOrTokens);
  return Number.isFinite(ctx) && ctx >= threshold ? `📦 上下文 ${formatTokenCount(ctx)}（建议 /compact）` : '';
}

export function formatUsageSummary(usage) {
  if (!usage || typeof usage !== 'object') return '';
  const { input, output, total: rawTotal } = extractUsageNums(usage);
  const total = rawTotal || input + output;
  if (!Number.isFinite(total) || total <= 0) return '';
  return input > 0 && output > 0 ? `Token ${formatTokenCount(total)} (${formatTokenCount(input)}→${formatTokenCount(output)})` : `Token ${formatTokenCount(total)}`;
}

export const sanitizeRetryPayload = ({ queueReactionId: _q, ...rest }) => ({ ...rest, queueReactionId: '' });

export function isTransientStartupRace(result) {
  if (!result || result.aborted || result.conversationId || (!isExplicitFailureStatus(result.status) && result.exitCode === 0)) return false;
  return /failed to start conversation|initialized by another opener|empty conversation id/i.test(`${result.stderr || ''}\n${result.finishedReason || ''}\n${result.response || ''}`);
}

export function isConversationNotFoundError(result, requestedConversationId = '') {
  if (!requestedConversationId || !result || result.aborted || (!isExplicitFailureStatus(result.status) && result.exitCode === 0)) return false;
  return /conversation\s+["'`]?[^\s"'`]+["'`]?\s+not found|trajectory\s+not\s+found|unknown\s+conversation/i.test(`${result.stderr || ''}\n${result.error || ''}\n${result.finishedReason || ''}\n${result.response || ''}`);
}

const getMaxConcurrent = (config) => {
  const n = Number(config?.agy?.maxConcurrentRuns || 4);
  return !Number.isFinite(n) || n < 1 ? 4 : Math.max(1, Math.min(10, Math.floor(n)));
};

function recordLastTask(lastTaskByChat, runKey, payload) {
  if (!lastTaskByChat || !runKey) return;
  lastTaskByChat.delete(runKey);
  while (lastTaskByChat.size >= 200) lastTaskByChat.delete(lastTaskByChat.keys().next().value);
  lastTaskByChat.set(runKey, payload);
}

function createTurnStreamTracker({ getSession, getConvId, getStatusMeta, heartbeatIntervalMs, onActivity }) {
  const state = {
    toolEntries: [],
    modifiedFilesSet: new Set(),
    liveText: '',
    lastTextStepIndex: null,
    lastStepUsage: null,
    turnUsage: createTurnUsageAccumulator(),
    streamFallbackSynced: false,
    startedAt: Date.now(),
    lastEventAt: Date.now(),
    heartbeatTimer: null,
  };
  const clearHeartbeat = () => { if (state.heartbeatTimer) { clearInterval(state.heartbeatTimer); state.heartbeatTimer = null; } };
  const refreshStatus = (now = Date.now()) => {
    const sess = getSession();
    if (!sess) return;
    const convId = String(getConvId() || '').trim();
    const telemetry = now - state.lastEventAt >= heartbeatIntervalMs && convId ? readTranscriptCommandTelemetry(convId, { maxTailBytes: 384 * 1024, now }) : null;
    const isFallback = Boolean(telemetry?.lastEntryAtMs && telemetry.lastEntryAtMs > (state.lastEventAt || state.startedAt) + 2000);
    if (isFallback && !state.liveText.trim() && !state.streamFallbackSynced) {
      state.streamFallbackSynced = true;
      sess.updateStream('_后台持续推进中，已同步最新本地执行步骤，完成后将自动汇总回复..._');
    }
    sess.updateStatus(formatToolStatusMarkdown({
      ...getStatusMeta(),
      heartbeatText: formatTurnHeartbeatText({ startedAt: state.startedAt, lastEventAt: state.lastEventAt, toolEntries: state.toolEntries, transcriptTelemetry: telemetry, now, minSilenceMs: heartbeatIntervalMs }),
      toolEntries: state.toolEntries,
      transcriptTools: isFallback ? (telemetry.recentTools || []) : [],
    }));
  };
  const startHeartbeat = () => {
    clearHeartbeat();
    if (Number.isFinite(heartbeatIntervalMs) && heartbeatIntervalMs > 0) {
      state.heartbeatTimer = setInterval(() => {
        const now = Date.now();
        if (now - state.lastEventAt >= heartbeatIntervalMs) refreshStatus(now);
      }, heartbeatIntervalMs);
      state.heartbeatTimer.unref?.();
    }
  };
  const resetAttempt = () => {
    state.liveText = '';
    state.lastTextStepIndex = null;
    state.lastStepUsage = null;
    state.turnUsage = createTurnUsageAccumulator();
    state.streamFallbackSynced = false;
    state.toolEntries.length = 0;
    state.modifiedFilesSet.clear();
  };
  const ingestEvent = (evt) => {
    state.lastEventAt = Date.now();
    onActivity?.(evt, state.lastEventAt);
    if (evt.kind !== 'result' && evt.usage && typeof evt.usage === 'object') {
      state.lastStepUsage = evt.usage;
      recordStepUsage(state.turnUsage, evt.usage, evt.stepIndex);
    }
    if (evt.kind === 'tool_start') {
      const daemon = isDaemonToolParams(evt.parameters);
      const cwd = getStatusMeta().cwd;
      const mod = extractModifiedFilePath(evt.toolName, evt.parameters, cwd);
      if (mod) state.modifiedFilesSet.add(mod);
      state.toolEntries.push({ stepIndex: evt.stepIndex, toolName: evt.toolName, summary: evt.summary || '', done: false, daemon, startedAt: state.lastEventAt, durationSeconds: null });
      refreshStatus(state.lastEventAt);
    } else if (evt.kind === 'tool_done' || evt.kind === 'tool_error') {
      let target = [...state.toolEntries].reverse().find((e) => !e.done && e.stepIndex === evt.stepIndex) ||
        [...state.toolEntries].reverse().find((e) => !e.done && e.toolName === evt.toolName);
      if (target) {
        target.done = true;
        if (evt.kind === 'tool_error') target.failed = true;
        target.durationSeconds = evt.durationSeconds ?? null;
      } else {
        state.toolEntries.push({ stepIndex: evt.stepIndex, toolName: evt.toolName, summary: evt.summary || '', done: true, failed: evt.kind === 'tool_error', durationSeconds: evt.durationSeconds ?? null });
      }
      refreshStatus(state.lastEventAt);
    } else if (evt.kind === 'text_delta') {
      if (state.lastTextStepIndex !== null && evt.stepIndex !== state.lastTextStepIndex && state.liveText.trim() && !state.liveText.endsWith('\n')) state.liveText += '\n\n';
      state.lastTextStepIndex = evt.stepIndex;
      state.liveText += evt.textDelta;
      getSession()?.updateStream(state.liveText);
    }
  };
  return { state, clearHeartbeat, refreshStatus, startHeartbeat, resetAttempt, ingestEvent };
}

export function createTaskRunner({ client, activeRuns, chatQueues, lastTaskByChat, recordCardThread = () => {}, sessionPool: providedPool = null, usageTracker = null, heartbeatIntervalMs = 15_000 }) {
  const sessionPool = providedPool || createAgySessionPool();
  const asyncStreamStates = new Map();

  const recordSentThreads = (ids, { runKey, threadRootId, chatId }) => {
    if (!threadRootId || !Array.isArray(ids)) return;
    for (const msgId of ids) if (msgId) recordCardThread(msgId, { sessionKey: runKey, threadRootId, chatId });
  };

  const getQueueForChat = (runKey) => (runKey ? chatQueues.get(runKey) || [] : []);
  const totalQueuedCount = () => { let total = 0; for (const l of chatQueues.values()) total += l.length; return total; };

  const reserveActiveSlot = (runKey, preview = '') => {
    const controller = new AbortController();
    const startedAt = Date.now();
    activeRuns.set(runKey, { controller, promptPreview: String(preview || '').slice(0, 60), startedAt, pending: true });
    return { controller, startedAt };
  };

  const safeExecute = (payload, slot) => {
    void executePrompt(payload, slot).catch((err) => console.error('[feishu-remote] executePrompt fatal catch:', err));
  };

  const drainNextQueuedRun = (preferredKey, config) => {
    const maxConcurrent = getMaxConcurrent(config);
    if (activeRuns.size >= maxConcurrent) return;
    const popAndStart = (key, q) => {
      const nextItem = q.shift();
      if (q.length === 0) chatQueues.delete(key);
      const preview = nextItem?.payload?.displayPreview || nextItem?.payload?.text || '';
      const slot = reserveActiveSlot(key, preview);
      const timer = setTimeout(() => {
        if (slot.controller.signal.aborted) {
          if (activeRuns.get(key)?.controller === slot.controller) activeRuns.delete(key);
          drainNextQueuedRun(key, config);
          return;
        }
        if (sessionPool.isAsyncActive?.(key)) {
          if (activeRuns.get(key)?.controller === slot.controller) activeRuns.delete(key);
          const curQ = chatQueues.get(key) || [];
          curQ.unshift(nextItem);
          chatQueues.set(key, curQ);
          return;
        }
        safeExecute(nextItem.payload, slot);
      }, 150);
      timer.unref?.();
    };
    const prefQ = preferredKey ? chatQueues.get(preferredKey) : null;
    if (prefQ?.length > 0 && !activeRuns.has(preferredKey) && !sessionPool.isAsyncActive?.(preferredKey)) {
      popAndStart(preferredKey, prefQ);
      return;
    }
    for (const [k, q] of chatQueues.entries()) {
      if (!activeRuns.has(k) && !sessionPool.isAsyncActive?.(k) && Array.isArray(q) && q.length > 0) {
        popAndStart(k, q);
        break;
      }
    }
  };

  const handleAsyncSessionEvent = ({ type, runKey, entry, evt, result }) => {
    let stateEntry = asyncStreamStates.get(runKey);
    const meta = entry?.meta || {};
    const cfg = meta.config || {};
    const chatId = meta.chatId || '';
    const openId = meta.openId || '';
    const threadRootId = meta.threadRootId || '';
    const replyInThread = Boolean(meta.replyInThread && threadRootId);

    if (!stateEntry) {
      const tracker = createTurnStreamTracker({
        getSession: () => stateEntry.session,
        getConvId: () => stateEntry.lastConvId || entry?.conversationId || '',
        getStatusMeta: () => ({ cwd: entry?.signature?.cwd || process.cwd(), mode: entry?.signature?.mode || 'auto', effort: entry?.signature?.effort || '', attachmentNote: '🔔 来自后台子代理 / 定时器的异步回信' }),
        heartbeatIntervalMs,
      });
      stateEntry = { chain: Promise.resolve(), session: null, lastConvId: '', pendingOps: 0, tracker };
      asyncStreamStates.set(runKey, stateEntry);
    }

    stateEntry.pendingOps += 1;
    stateEntry.chain = stateEntry.chain.then(async () => {
      try {
        if (evt?.conversationId) stateEntry.lastConvId = evt.conversationId;
        if (type === 'start') {
          stateEntry.tracker.clearHeartbeat();
          stateEntry.tracker.resetAttempt();
          stateEntry.tracker.state.startedAt = Date.now();
          stateEntry.tracker.state.lastEventAt = stateEntry.tracker.state.startedAt;
          stateEntry.session = await createStreamingCardSession(client, {
            replyTargetMessageId: threadRootId, replyInThread, chatId, openId,
            title: '🔔 后台协作 / 定时任务有新进展', template: 'wathet',
            initialStatus: formatToolStatusMarkdown({ cwd: entry?.signature?.cwd || process.cwd(), mode: entry?.signature?.mode || 'auto', effort: entry?.signature?.effort || '', attachmentNote: '🔔 来自后台子代理 / 定时器的异步回信', toolEntries: [] }),
            initialStream: '_正在整理异步进展..._', footer: '🟢 后台保活监听中', stopButton: false,
          });
          recordSentThreads([stateEntry.session?.replyMessageId], { runKey, threadRootId, chatId });
          stateEntry.tracker.startHeartbeat();
        }
        if (type === 'start' || type === 'event') {
          if (evt) stateEntry.tracker.ingestEvent(evt);
          return;
        }
        if (type === 'result' && result) {
          stateEntry.tracker.clearHeartbeat();
          const ts = stateEntry.tracker.state;
          const isFailed = isExplicitFailureStatus(result.status) || result.exitCode !== 0;
          const convId = result.conversationId || entry?.conversationId || '';
          const asyncBoardKind = detectTurnCommandBoard('', result.toolsUsed).kind || (convId && hasRunningChildSubagents(convId) ? 'swarm' : '') || String(sessionPool.getMeta(runKey)?.lastAsyncBoardKind || '');
          const isScheduleWakeup = asyncBoardKind === 'schedule';
          const usedSched = Array.isArray(result.toolsUsed) && result.toolsUsed.some((t) => String(t || '').toLowerCase() === 'schedule');
          const pendingSchedule = !isFailed && convId ? getActivePendingSchedule(convId) : null;
          const stillWaitingSchedule = !isFailed && sessionPool.has(runKey) && (usedSched || Boolean(pendingSchedule));
          const hasSubagents = !isFailed && Boolean(convId && hasRunningChildSubagents(convId));
          const stillRunningBg = hasSubagents || stillWaitingSchedule;
          const errDetail = result.stderr || result.error || result.finishedReason || `exit code ${result.exitCode}`;
          const body = isFailed
            ? (result.response ? `${result.response}\n\n---\n**错误信息：**\n\`\`\`\n${errDetail}\n\`\`\`` : `\`\`\`\n${errDetail}\n\`\`\``)
            : (result.response || ts.liveText.trim() || (isScheduleWakeup ? '_（定时任务已触发，无附加文本输出）_' : '_（后台协作唤醒完成，无附加文本输出）_'));

          const isParked = sessionPool.has(runKey);
          const usageText = formatUsageSummary(ts.turnUsage.steps > 0 ? ts.turnUsage : result.usage);
          const quotaWarning = usageTracker?.getLowQuotaFooterWarning?.({ model: entry?.signature?.model || cfg?.agy?.defaultModel || '' }) || '';
          const transcriptCtx = !ts.lastStepUsage && convId ? readTranscriptCommandTelemetry(convId, { maxTailBytes: 128 * 1024 }).lastContextTokens : 0;
          const contextWarning = formatLargeContextWarning(resolveContextTokenCount({ lastStepUsage: ts.lastStepUsage, transcriptContextTokens: transcriptCtx, resultUsage: result.usage }));
          const footerParts = [
            `耗时 ${((Date.now() - ts.startedAt) / 1000).toFixed(1)}s`,
            ...(result.toolsUsed?.length > 0 ? [`工具 ${result.toolsUsed.length} 次`] : []),
            ...(usageText ? [usageText] : []),
            ...(quotaWarning ? [quotaWarning] : []),
            ...(contextWarning ? [contextWarning] : []),
            ...(isParked ? ['🟢 后台保活中'] : []),
            ...(result.conversationId ? [`会话 ${result.conversationId.slice(0, 8)}`] : []),
          ];
          const buttons = [
            ...(asyncBoardKind === 'swarm' ? [{ label: '🐝 Swarm 看板', value: { cmd: 'cmd_board', board: 'swarm' } }] : []),
            ...(asyncBoardKind === 'schedule' ? [{ label: '⏰ 定时看板', value: { cmd: 'cmd_board', board: 'schedule' } }] : []),
            ...(contextWarning && !isFailed && !stillRunningBg ? [{ label: '🗜️ 压缩上下文', value: { cmd: 'run_agy_cmd', arg: '/compact' } }] : []),
            ...(isParked ? [{ label: '🔌 释放保活', value: { cmd: 'stop_keepalive' } }] : []),
            { label: '⚙️ 控制面板', value: { cmd: 'panel' } },
          ];
          const cardTitle = isFailed
            ? (isScheduleWakeup ? '❌ 定时任务执行异常' : '❌ 后台协作异常')
            : stillWaitingSchedule
              ? (pendingSchedule?.kind === 'timer' && pendingSchedule.remainingSeconds > 0 ? `⏰ 定时等待中（约 ${pendingSchedule.remainingSeconds}s 后继续）` : pendingSchedule?.kind === 'cron' && pendingSchedule.cronExpression ? `⏰ 定时任务运行中（${pendingSchedule.cronExpression}）` : '⏰ 定时任务等待中（保活中）')
              : hasSubagents ? '🔄 后台协作新进展（进行中）' : isScheduleWakeup ? '⏰ 定时任务已触发' : '✅ 后台协作新进展（已完成）';

          let sentIds = [];
          if (stateEntry.session) {
            sentIds = await stateEntry.session.finish({ title: cardTitle, template: isFailed ? 'red' : stillRunningBg ? 'wathet' : 'green', markdown: body, footer: footerParts.join(' · '), buttonRows: chunkButtons(buttons, 3), chatId, openId, replyTargetMessageId: threadRootId, replyInThread });
            recordSentThreads(sentIds, { runKey, threadRootId, chatId });
          }
          const latestMeta = sessionPool.getMeta(runKey);
          const pMsgId = String(latestMeta.pendingUserMessageId || meta.pendingUserMessageId || '');
          const pReactId = String(latestMeta.pendingReactionId || meta.pendingReactionId || '');
          if (isFailed) {
            if (pMsgId && pReactId) void removeMessageReaction(client, { messageId: pMsgId, reactionId: pReactId });
            sessionPool.updateMeta(runKey, { pendingUserMessageId: '', pendingReactionId: '' });
          } else if (!stillRunningBg) {
            if (pMsgId) {
              sessionPool.updateMeta(runKey, { pendingUserMessageId: '', pendingReactionId: '' });
              if (pReactId) await removeMessageReaction(client, { messageId: pMsgId, reactionId: pReactId });
              void addMessageReaction(client, { messageId: pMsgId, emojiType: 'DONE' });
            } else if (Array.isArray(sentIds) && sentIds.length > 0) {
              void addMessageReaction(client, { messageId: sentIds.at(-1), emojiType: 'DONE' });
            }
          }
          if (usageTracker) void usageTracker.refreshInBackground(cfg);
          drainNextQueuedRun(runKey, cfg);
        }
      } catch (err) {
        console.error('[feishu-remote] async stream card error:', err);
        if (type === 'result') {
          if (usageTracker) void usageTracker.refreshInBackground(cfg);
          drainNextQueuedRun(runKey, cfg);
        }
      } finally {
        stateEntry.pendingOps = Math.max(0, stateEntry.pendingOps - 1);
        if (type === 'result') {
          stateEntry.tracker.clearHeartbeat();
          stateEntry.session = null;
          if (asyncStreamStates.get(runKey) === stateEntry && stateEntry.pendingOps === 0) {
            asyncStreamStates.delete(runKey);
          }
        }
      }
    });
  };

  sessionPool.setOnAsyncEvent(handleAsyncSessionEvent);

  const executePrompt = async ({ text, displayPreview = '', attachmentNote = '', chatId = '', openId = '', messageId = '', sessionKey = '', threadRootId = '', replyInThread = false, queueReactionId = '', config }, preAllocatedSlot = null) => {
    const runKey = sessionKey || makeSessionKey(chatId, threadRootId) || chatId || openId;
    const replyTarget = threadRootId || messageId;
    const summaryText = displayPreview || text;
    const slot = preAllocatedSlot || reserveActiveSlot(runKey, summaryText);
    const { controller, startedAt: runStartedAt } = slot;
    const activeRunEntry = { controller, promptPreview: summaryText.slice(0, 60), startedAt: runStartedAt, lastEventAt: runStartedAt, lastActivityLabel: '🧠 启动中', cwd: '', conversationId: '', pending: false };
    activeRuns.set(runKey, activeRunEntry);

    let chatState = { cwd: config?.agy?.defaultCwd || process.cwd(), mode: config?.agy?.defaultMode || 'auto', effort: config?.agy?.defaultEffort || '', model: config?.agy?.defaultModel || '', conversationId: '', fullExpiresAt: 0 };
    let streamSession = null;
    let tracker = null;

    const sendSimpleOutcomeCard = async (card, reactDone = false) => {
      try {
        const msgId = replyTarget ? await replyCard(client, { messageId: replyTarget, card, replyInThread }) : await sendCardToTarget(client, { chatId, openId, card });
        recordSentThreads([msgId], { runKey, threadRootId, chatId });
      } catch (e) { console.error('[feishu-remote] Failed to send card:', e?.message || e); }
      if (reactDone && messageId) void addMessageReaction(client, { messageId, emojiType: 'DONE' });
    };

    try {
      let expiredTempFull = false;
      updateState((state) => {
        const latestChat = getOrCreateChatState(state, runKey, config);
        if (enforceTempFullExpiry(state, latestChat).expired) { latestChat.persistentSession = false; expiredTempFull = true; }
        chatState = { ...latestChat };
      });
      activeRunEntry.cwd = chatState.cwd || '';
      activeRunEntry.conversationId = chatState.conversationId || '';
      const startGeneration = Number(chatState.sessionGeneration || 0);
      if (expiredTempFull) sessionPool.release(runKey, { immediate: true, force: true });

      const pendingHandoff = chatState.pendingHandoff || null;
      const hadConversationId = Boolean(chatState.conversationId);
      const promptToRun = resolvePromptWithHandoff(text, pendingHandoff);
      recordLastTask(lastTaskByChat, runKey, sanitizeRetryPayload({ text, displayPreview, attachmentNote, chatId, openId, messageId, sessionKey: runKey, threadRootId, replyInThread, config }));
      if (queueReactionId && messageId) void removeMessageReaction(client, { messageId, reactionId: queueReactionId });

      const isCompactTurn = isSlashCommandPrintPrompt(text);
      if (isCompactTurn && !chatState.conversationId) {
        await sendSimpleOutcomeCard(buildCard({ title: 'ℹ️ 当前暂无可压缩的会话', template: 'grey', markdown: '当前聊天还没有建立活跃会话，无需压缩上下文。', buttonRows: [[{ label: '🆕 新对话', value: { cmd: 'new' } }, { label: '⚙️ 控制面板', value: { cmd: 'panel' } }]] }));
        return;
      }
      if (isCompactTurn) {
        const oldConvId = chatState.conversationId;
        const focusNote = String(text || '').trim().replace(/^\[agy\]\s*/i, '').replace(/^\/compact\s*/i, '').trim();
        sessionPool.release(runKey, { immediate: true, force: true });
        const compactInfo = buildCompactHandoffContext({ conversationId: oldConvId, cwd: chatState.cwd, lastTurnArtifacts: chatState.lastTurnArtifacts, focusNote });
        updateState((fresh) => {
          const target = getOrCreateChatState(fresh, runKey, config);
          recordRecentConversation(target, oldConvId, focusNote ? `压缩前：${focusNote.slice(0, 40)}` : '上下文压缩前会话', { cwd: target.cwd, originDesktopId: target.originDesktopSession?.id || '', originDesktopTitle: target.originDesktopSession?.title || '' });
          target.conversationId = '';
          target.persistentSession = false;
          target.sessionGeneration = (Number(target.sessionGeneration) || 0) + 1;
          target.pendingHandoff = { id: oldConvId, title: `压缩接力 (${oldConvId.slice(0, 8)})`, source: 'compact', contextBlock: compactInfo.contextBlock, createdAt: Date.now() };
        });
        const prevTokensNote = compactInfo.previousContextTokens > 0 ? `（压缩前约 \`${formatTokenCount(compactInfo.previousContextTokens)}\` tokens，` : '（';
        await sendSimpleOutcomeCard(buildCard({
          title: '🗜️ 上下文已压缩（摘要接力就绪）',
          template: 'green',
          markdown: [
            `- **原会话**：\`${oldConvId.slice(0, 8)}\`${prevTokensNote}已保留在 \`/sessions\` 可随时回切）`,
            `- **新上下文**：已生成约 **${formatTokenCount(compactInfo.contextBlock.length) || compactInfo.contextBlock.length}** 字符精简摘要（保留近期 **${compactInfo.turnsCount}** 轮对话 / **${compactInfo.stepsCount}** 项步骤 / **${compactInfo.filesCount}** 个改动文件）`,
            ...(focusNote ? [`- **保留重点**：${focusNote}`] : []),
            '',
            '直接发送下一条消息即可在**全新轻量化会话**中无缝继续，响应速度将大幅提升。',
          ].join('\n'),
          buttonRows: [[{ label: '🗂️ 最近会话', value: { cmd: 'sessions' } }, { label: '⚙️ 控制面板', value: { cmd: 'panel' } }]],
          footer: '零模型耗时本地压缩 · 原会话可在 /sessions 中随时恢复',
        }), true);
        return;
      }

      const turnOverrides = resolveTurnExecutionOverrides({ promptText: text, chatState, config });
      const modeBadge = turnOverrides.goalAutoFull ? '`full`（🎯 /goal 自动全权 · 不限时）' : turnOverrides.isGoalTurn ? `\`${turnOverrides.effectiveMode}\`（🎯 /goal 不限时）` : '';
      const isTempFull = !turnOverrides.goalAutoFull && turnOverrides.effectiveMode === 'full' && Number(chatState.fullExpiresAt || 0) > Date.now();
      const remainMin = isTempFull ? Math.max(1, Math.ceil((chatState.fullExpiresAt - Date.now()) / 60000)) : 0;
      let actualEffort = chatState.effort || config?.agy?.defaultEffort || '';
      let effortFallbackUsed = false;

      const getStatusMeta = () => ({
        cwd: chatState.cwd, mode: turnOverrides.effectiveMode, modeBadge, effort: actualEffort, isTempFull, remainMin,
        attachmentNote: pendingHandoff?.title ? `${attachmentNote ? `${attachmentNote} · ` : ''}${pendingHandoff.source === 'compact' ? '已注入压缩上下文摘要' : '已注入电脑端上下文'}（${pendingHandoff.title.slice(0, 20)}）` : attachmentNote,
      });

      const isAsyncSession = Boolean(chatState.persistentSession || isAsyncWorkflowPrompt(text) || hasAsyncSessionActivity(chatState.conversationId));
      const usePersistent = Boolean(config?.agy?.warmSessionPool !== false || sessionPool.has(runKey) || isAsyncSession);

      streamSession = await createStreamingCardSession(client, {
        messageId, replyTargetMessageId: replyTarget, replyInThread, chatId, openId,
        title: '⏳ Antigravity 正在处理...', template: 'blue',
        initialStatus: formatToolStatusMarkdown({ ...getStatusMeta(), toolEntries: [] }),
        initialStream: '_正在等待模型响应..._', footer: '点下方按钮或发送 /stop 可中止', stopButton: true,
        extraButtons: resolveStreamingBoardButtons({ promptText: text, conversationId: chatState.conversationId }),
      });
      recordSentThreads([streamSession.replyMessageId], { runKey, threadRootId, chatId });

      tracker = createTurnStreamTracker({
        getSession: () => streamSession,
        getConvId: () => activeRunEntry.conversationId || chatState.conversationId || '',
        getStatusMeta,
        heartbeatIntervalMs,
        onActivity: (evt, ts) => {
          activeRunEntry.lastEventAt = ts;
          if (evt.kind === 'init' && evt.conversationId) activeRunEntry.conversationId = evt.conversationId;
          else if (evt.kind === 'tool_start') activeRunEntry.lastActivityLabel = isDaemonToolParams(evt.parameters) ? `⚙️ ${evt.toolName}(后台)` : `🔧 ${evt.toolName}`;
          else if (evt.kind === 'tool_done' || evt.kind === 'tool_error') activeRunEntry.lastActivityLabel = `${evt.kind === 'tool_error' ? '❌' : '✅'} ${evt.toolName}`;
          else if (evt.kind === 'text_delta') activeRunEntry.lastActivityLabel = '✍️ 输出中';
        },
      });
      tracker.state.startedAt = runStartedAt;
      tracker.state.lastEventAt = runStartedAt;
      tracker.startHeartbeat();

      const effectiveTimeout = turnOverrides.effectiveTimeoutSeconds;
      const effectiveConfig = effectiveTimeout === (config?.agy?.timeoutSeconds ?? 3600) ? config : { ...config, agy: { ...(config?.agy || {}), timeoutSeconds: effectiveTimeout } };
      const bridgeMeta = { chatId, openId, sessionKey: runKey, threadRootId, mode: turnOverrides.effectiveMode };
      let effectiveConversationId = chatState.conversationId || '';
      let staleConversationReset = false;

      const turnAddDirs = Array.isArray(chatState.addDirs) ? chatState.addDirs : [];
      const turnSettings = chatState.sessionSettings || config?.agy?.sessionSettings || null;
      const executeAttempt = (effortValue) => usePersistent
        ? sessionPool.runTurn({ runKey, prompt: promptToRun, cwd: chatState.cwd, conversationId: effectiveConversationId, mode: turnOverrides.effectiveMode, model: chatState.model, effort: effortValue, addDirs: turnAddDirs, settings: turnSettings, timeoutSeconds: effectiveTimeout, config: effectiveConfig, bridgeMeta, meta: { chatId, openId, sessionKey: runKey, threadRootId, replyInThread, config: effectiveConfig }, signal: controller.signal, onEvent: tracker.ingestEvent })
        : runAgyTurn({ prompt: promptToRun, cwd: chatState.cwd, conversationId: effectiveConversationId, mode: turnOverrides.effectiveMode, model: chatState.model, effort: effortValue, addDirs: turnAddDirs, settings: turnSettings, config: effectiveConfig, bridgeMeta, signal: controller.signal, onEvent: tracker.ingestEvent });

      let result = await executeAttempt(actualEffort);
      if (isConversationNotFoundError(result, effectiveConversationId) && !controller.signal.aborted) {
        const staleId = effectiveConversationId;
        staleConversationReset = true;
        effectiveConversationId = '';
        chatState.conversationId = '';
        activeRunEntry.conversationId = '';
        chatState.persistentSession = false;
        sessionPool.release(runKey);
        updateState((fresh) => {
          const t = getOrCreateChatState(fresh, runKey, config);
          if (t.conversationId === staleId) t.conversationId = '';
          t.persistentSession = false;
        });
        tracker.resetAttempt();
        streamSession.updateStream(`_原会话 \`${staleId.slice(0, 8)}\` 已失效或被清理，已自动新开会话继续执行..._`);
        tracker.refreshStatus();
        result = await executeAttempt(actualEffort);
      }

      const attemptErrText = `${result.stderr || ''}\n${result.error || ''}\n${result.finishedReason || ''}\n${result.response || ''}`;
      if (actualEffort && !result.aborted && result.status !== 'SUCCESS' && result.exitCode !== 0 && /--effort is not supported|invalid model selection/i.test(attemptErrText)) {
        actualEffort = '';
        effortFallbackUsed = true;
        tracker.resetAttempt();
        streamSession.updateStream('_当前模型不支持指定推理强度，已自动回退 default 强度重试..._');
        tracker.refreshStatus();
        result = await executeAttempt('');
      }
      if (isTransientStartupRace(result) && !controller.signal.aborted) {
        tracker.resetAttempt();
        streamSession.updateStream('_检测到会话初始化瞬时冲突，1 秒后自动重试..._');
        tracker.refreshStatus();
        await new Promise((r) => setTimeout(r, 1000));
        if (!controller.signal.aborted) result = await executeAttempt(actualEffort);
      }

      const ts = tracker.state;
      const modifiedFiles = [...ts.modifiedFilesSet].slice(0, 12);
      const drift = chatState.originDesktopSession?.id ? checkOriginDesktopDrift(chatState.originDesktopSession) : { drifted: false, running: false, detail: null, newSteps: 0 };
      const usedAsyncTools = Array.isArray(result.toolsUsed) && result.toolsUsed.some((t) => ASYNC_ORCHESTRATION_TOOLS.has(String(t || '').toLowerCase()));

      let freshChat = { ...chatState };
      let generationChanged = false;
      updateState((fresh) => {
        const target = getOrCreateChatState(fresh, runKey, config);
        generationChanged = Number(target.sessionGeneration || 0) !== startGeneration;
        if (result.conversationId) {
          recordRecentConversation(target, result.conversationId, summaryText, { cwd: target.cwd, originDesktopId: target.originDesktopSession?.id || '', originDesktopTitle: target.originDesktopSession?.title || '' });
        }
        if (!generationChanged) {
          if (pendingHandoff && shouldClearPendingHandoff({ hadConversationId, result })) target.pendingHandoff = null;
          if (result.conversationId) target.conversationId = result.conversationId;
          if (modifiedFiles.length > 0) target.lastTurnArtifacts = { conversationId: result.conversationId || target.conversationId || '', cwd: target.cwd, files: modifiedFiles, updatedAt: Date.now() };
          if (drift.drifted && drift.detail && target.originDesktopSession) {
            target.originDesktopSession.lastNotifiedModifiedMs = Math.max(Number(target.originDesktopSession.lastNotifiedModifiedMs || 0), Number(drift.detail.lastModifiedMs || 0));
            target.originDesktopSession.lastNotifiedStepCount = Math.max(Number(target.originDesktopSession.lastNotifiedStepCount || 0), Number(drift.detail.stepCount || 0));
          }
          if ((usedAsyncTools || isAsyncWorkflowPrompt(text)) && !target.persistentSession) target.persistentSession = true;
        }
        freshChat = { ...target };
      });

      const finalConvId = generationChanged ? (result.conversationId || '') : (result.conversationId || freshChat.conversationId || '');
      const hasSubagents = !result.aborted && Boolean(finalConvId && hasRunningChildSubagents(finalConvId));
      // Release /goal's auto-elevated --dangerously-skip-permissions process if no background workflow remains
      if (turnOverrides.goalAutoFull && !usedAsyncTools && !hasSubagents && !freshChat.persistentSession) {
        sessionPool.release(runKey);
      }

      const isParkedAlive = sessionPool.has(runKey);
      const isAsyncKeepalive = Boolean(isParkedAlive && !result.aborted && (usedAsyncTools || isAsyncSession || freshChat.persistentSession));
      const isHardFailed = isExplicitFailureStatus(result.status) || result.exitCode !== 0;
      const usageText = formatUsageSummary(ts.turnUsage.steps > 0 ? ts.turnUsage : result.usage);
      const quotaWarning = usageTracker?.getLowQuotaFooterWarning?.({ model: freshChat.model || config?.agy?.defaultModel || '' }) || '';
      const transcriptCtx = !ts.lastStepUsage && finalConvId ? readTranscriptCommandTelemetry(finalConvId, { maxTailBytes: 128 * 1024 }).lastContextTokens : 0;
      const contextWarning = formatLargeContextWarning(resolveContextTokenCount({ lastStepUsage: ts.lastStepUsage, transcriptContextTokens: transcriptCtx, resultUsage: result.usage }));

      const footerParts = [
        `耗时 ${Math.max(0, (Date.now() - runStartedAt) / 1000).toFixed(1)}s`,
        ...(result.toolsUsed.length > 0 ? [`工具 ${result.toolsUsed.length} 次`] : []),
        ...(usageText ? [usageText] : []),
        ...(quotaWarning ? [quotaWarning] : []),
        ...(contextWarning ? [contextWarning] : []),
        ...(turnOverrides.goalAutoFull ? ['模式 full(goal自动)', '不限时'] : turnOverrides.isGoalTurn ? [`模式 ${turnOverrides.effectiveMode}`, '不限时'] : [`模式 ${freshChat.mode}`]),
        ...(actualEffort ? [`强度 ${actualEffort}`] : effortFallbackUsed ? ['强度 default(不支持已自动回退)'] : []),
        ...(staleConversationReset ? ['已自动重置失效会话'] : []),
        ...(isAsyncKeepalive ? ['🟢 后台保活中'] : isParkedAlive && !result.aborted ? ['⚡ 热池复用'] : []),
        `目录 ${path.basename(freshChat.cwd) || freshChat.cwd}`,
        `会话 ${result.conversationId ? result.conversationId.slice(0, 8) : '-'}`,
      ];

      let title = '✅ Antigravity 已完成';
      let template = 'green';
      let body = result.response;
      let isFailed = false;
      let isPermissionBlocked = false;

      if (result.aborted) {
        title = '🛑 任务已中止'; template = 'grey'; body = result.response || '任务已被用户中止。'; isFailed = true;
      } else if (isHardFailed || !body) {
        const lastToolErr = result.toolErrors?.at(-1);
        const toolErrText = lastToolErr ? [lastToolErr.toolName ? `[${lastToolErr.toolName}]` : '', lastToolErr.summary || '', lastToolErr.error || ''].filter(Boolean).join(' ') : '';
        let diagText = String(result.stderr || result.error || result.finishedReason || toolErrText || '').trim();
        const transcriptErr = !diagText ? inspectTranscriptLastTurnError(finalConvId) : null;
        if (transcriptErr?.error) diagText = transcriptErr.error;
        const trimmedDiag = diagText.length > 500 ? `${diagText.slice(0, 497)}...` : diagText;

        if (diagText && isPermissionDeniedError(diagText)) {
          isPermissionBlocked = true; isFailed = true; title = '⚠️ 执行在权限检查处中断'; template = 'orange';
          const detailParts = [
            `当前会话处于 \`${freshChat.mode}\` 模式，飞书无头模式无法弹出终端确认，命令被系统权限检查自动拦截，导致本轮提前中止。`,
            ...(transcriptErr?.commandLine ? ['', `**被拦截命令：** \`${transcriptErr.commandLine}\``] : []),
            '', '**中断详情：**', '```', trimmedDiag, '```',
            ...(modifiedFiles.length > 0 ? ['', `✅ 中断前已完成 **${modifiedFiles.length} 个文件** 的修改（改动已保留，无需重写），切到 \`auto\` 或 \`full\` 模式后继续验证即可。`] : []),
          ];
          body = result.response ? `${result.response}\n\n---\n${detailParts.join('\n')}` : detailParts.join('\n');
        } else if (isHardFailed) {
          title = '❌ 执行异常'; template = 'red'; isFailed = true;
          const errDetail = trimmedDiag || `exit code ${result.exitCode}`;
          body = result.response ? `${result.response}\n\n---\n**错误信息：**\n\`\`\`\n${errDetail}\n\`\`\`` : `\`\`\`\n${errDetail}\n\`\`\``;
        } else if (trimmedDiag) {
          title = '⚠️ 本轮未输出文本回复'; template = 'orange'; isFailed = true;
          body = ['本轮执行未生成最终文本回复，最后一步存在异常退出记录：', '```', trimmedDiag, '```', ...(modifiedFiles.length > 0 ? ['', `> 提示：中断前已完成 **${modifiedFiles.length} 个文件** 的修改，可点击「🔍 看改动 Diff」或「🔄 重试」。`] : [])].join('\n');
        } else if (result.compacted) {
          title = '🗜️ 上下文已压缩';
          body = '✅ 当前会话上下文已通过 Antigravity 原生 Checkpoint 完成压缩精简，后续对话响应更快、上下文占用更低。';
        } else {
          body = modifiedFiles.length > 0 ? `_（本次执行已完成 ${modifiedFiles.length} 个文件改动，模型未附带额外文本总结）_` : '_（本次执行没有输出文本回复）_';
        }
      } else if (isParkedAlive && usedAsyncTools) {
        if (result.toolsUsed.some((t) => ['send_message', 'invoke_subagent', 'swarm', 'run_workflow'].includes(String(t || '').toLowerCase()))) {
          title = '⏳ 已派发后台协作（保活等待中）'; template = 'wathet';
        } else if (result.toolsUsed.some((t) => String(t || '').toLowerCase() === 'schedule')) {
          title = '⏰ 定时任务已就绪（保活中）'; template = 'wathet';
        }
      }
      if (drift.drifted) {
        body += `\n\n---\n> ⚠️ 检测到原电脑端对话在你接管后有新进展${drift.newSteps > 0 ? `（+${drift.newSteps} 步）` : ''}，可点击下方「🔄 同步电脑进展」增量同步。`;
      }

      const turnBoard = !result.aborted && !isFailed ? detectTurnCommandBoard(text, result.toolsUsed) : { kind: '' };
      const buttons = [
        ...(BOARD_END_BTNS[turnBoard.kind] || []),
        ...(isAsyncKeepalive ? [{ label: '🔌 释放保活', value: { cmd: 'stop_keepalive' } }] : []),
        ...(isPermissionBlocked && freshChat.mode !== 'auto' ? [{ label: '🤖 切自动模式', type: 'primary', value: { cmd: 'mode', arg: 'auto' } }] : []),
        ...(isPermissionBlocked && freshChat.mode !== 'full' ? [{ label: '⚡ 30m全权', value: { cmd: 'mode_temp_full', arg: '30' } }] : []),
        ...(isFailed ? [{ label: '🔄 重试', type: isPermissionBlocked ? 'default' : 'primary', value: { cmd: 'retry' } }] : []),
        ...(!result.aborted && modifiedFiles.length > 0 ? [
          { label: '🔍 看改动 Diff', value: { cmd: 'turn_diff' } },
          modifiedFiles.length === 1 ? { label: `📥 发到聊天：${path.basename(modifiedFiles[0]).slice(0, 12)}`, value: { cmd: 'turn_send_file', arg: '0' } } : { label: `📄 查看改动文件(${modifiedFiles.length})`, value: { cmd: 'turn_files' } },
        ] : []),
        ...(drift.drifted ? [{ label: '🔄 同步电脑进展', value: { cmd: 'desktop_sync_latest', arg: freshChat.originDesktopSession.id } }] : []),
        ...(quotaWarning ? [{ label: '📊 查看额度', value: { cmd: 'usage' } }] : []),
        ...(contextWarning && !result.aborted ? [{ label: '🗜️ 压缩上下文', value: { cmd: 'run_agy_cmd', arg: '/compact' } }] : []),
        ...(freshChat.conversationId ? [{ label: '💻 交回电脑', value: { cmd: 'handoff' } }] : []),
        { label: '🆕 新对话', value: { cmd: 'new' } },
        { label: '⚙️ 控制面板', value: { cmd: 'panel' } },
        { label: '🗂️ 最近会话', value: { cmd: 'sessions' } },
      ];

      const isWaitingOnBg = Boolean(isParkedAlive && !result.aborted && !isFailed && (usedAsyncTools || (isAsyncWorkflowPrompt(text) && hasSubagents)));
      if (isWaitingOnBg) {
        const usedSub = result.toolsUsed.some((t) => ['send_message', 'invoke_subagent', 'swarm', 'run_workflow', 'manage_subagents'].includes(String(t || '').toLowerCase()));
        const usedSched = result.toolsUsed.some((t) => ['schedule', 'manage_task'].includes(String(t || '').toLowerCase()));
        const lastAsyncBoardKind = turnBoard.kind === 'swarm' || usedSub || hasSubagents ? 'swarm' : turnBoard.kind === 'schedule' || usedSched ? 'schedule' : '';
        sessionPool.updateMeta(runKey, { lastAsyncBoardKind });
        if (messageId) {
          const prevMeta = sessionPool.getMeta(runKey);
          if (prevMeta?.pendingUserMessageId && prevMeta?.pendingReactionId && prevMeta.pendingUserMessageId !== messageId) {
            void removeMessageReaction(client, { messageId: prevMeta.pendingUserMessageId, reactionId: prevMeta.pendingReactionId });
          }
          sessionPool.updateMeta(runKey, { pendingUserMessageId: messageId, pendingReactionId: '' });
          const typingId = await addMessageReaction(client, { messageId, emojiType: 'Typing' });
          if (typingId && sessionPool.getMeta(runKey)?.pendingUserMessageId === messageId) {
            sessionPool.updateMeta(runKey, { pendingUserMessageId: messageId, pendingReactionId: typingId });
          }
        }
      }

      tracker.clearHeartbeat();
      try {
        const sentIds = await streamSession.finish({ title, template, markdown: body, footer: footerParts.join(' · '), buttonRows: chunkButtons(buttons, 3), chatId, openId, replyTargetMessageId: replyTarget, replyInThread });
        recordSentThreads(sentIds, { runKey, threadRootId, chatId });
      } catch (finishErr) {
        console.error('[feishu-remote] streamSession.finish error after turn completed:', finishErr);
      }
      if (usageTracker && !result.aborted) void usageTracker.refreshInBackground(config);
      if (messageId && !result.aborted && !isFailed && !isWaitingOnBg) void addMessageReaction(client, { messageId, emojiType: 'DONE' });
    } catch (err) {
      console.error('[feishu-remote] executePrompt error:', err);
      const errButtons = chunkButtons([{ label: '🔄 重试', type: 'primary', value: { cmd: 'retry' } }, { label: '🆕 新对话', value: { cmd: 'new' } }, { label: '⚙️ 控制面板', value: { cmd: 'panel' } }, { label: '🧩 命令', value: { cmd: 'skills_menu' } }], 2);
      const errFooter = `目录 ${path.basename(chatState.cwd) || chatState.cwd}`;
      try {
        if (streamSession) {
          recordSentThreads(await streamSession.finish({ title: '❌ 调起 Antigravity 失败', template: 'red', markdown: String(err?.message || err), footer: errFooter, buttonRows: errButtons, chatId, openId, replyTargetMessageId: replyTarget, replyInThread }), { runKey, threadRootId, chatId });
        } else {
          await sendSimpleOutcomeCard(buildCard({ title: '❌ 调起 Antigravity 失败', template: 'red', markdown: String(err?.message || err), footer: errFooter, buttonRows: errButtons }));
        }
      } catch (sendErr) { console.error('[feishu-remote] Failed to deliver executePrompt error card:', sendErr); }
    } finally {
      tracker?.clearHeartbeat();
      if (activeRuns.get(runKey)?.controller === controller) activeRuns.delete(runKey);
      drainNextQueuedRun(runKey, config);
    }
  };

  const enqueueOrExecutePrompt = async (payload) => {
    const runKey = payload.sessionKey || makeSessionKey(payload.chatId, payload.threadRootId) || payload.chatId || payload.openId;
    if (!runKey) return;
    const maxConcurrent = getMaxConcurrent(payload.config);
    const replyTarget = payload.threadRootId || payload.messageId;
    const replyInThread = Boolean(payload.replyInThread);

    // Gate on both foreground activeRuns and active asyncTurn to prevent collision & killing background wakeups
    if (!activeRuns.has(runKey) && !sessionPool.isAsyncActive?.(runKey) && activeRuns.size < maxConcurrent) {
      safeExecute({ ...payload, sessionKey: runKey });
      return;
    }

    const queue = getQueueForChat(runKey);
    if (queue.length >= 5) {
      const fullCard = buildCard({
        title: '⚠️ 任务队列已满（最多 5 条）', template: 'orange',
        markdown: '当前等待执行的任务已达上限，请先查看或清理队列后再发新任务。',
        buttonRows: [[{ label: '📋 查看队列', value: { cmd: 'queue_list' } }, { label: '🛑 中止当前任务', type: 'danger', value: { cmd: 'stop' } }]],
      });
      try {
        const msgId = replyTarget ? await replyCard(client, { messageId: replyTarget, card: fullCard, replyInThread }) : await sendCardToTarget(client, { chatId: payload.chatId, openId: payload.openId, card: fullCard });
        recordSentThreads([msgId], { runKey, threadRootId: payload.threadRootId, chatId: payload.chatId });
      } catch (err) { console.error('[feishu-remote] Failed to send queue-full card:', err?.message || err); }
      return;
    }

    // Synchronous queue push (zero await before chatQueues.set)
    const queueId = `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const item = { id: queueId, queuedAt: Date.now(), payload: { ...payload, sessionKey: runKey, queueReactionId: '' }, queueMessageId: '' };
    queue.push(item);
    chatQueues.set(runKey, queue);

    const runningPreview = activeRuns.get(runKey)?.promptPreview || (sessionPool.isAsyncActive?.(runKey) ? '后台协作唤醒执行中' : `全局并行上限已满 (${activeRuns.size}/${maxConcurrent})`);
    const card = buildQueuedCard({ position: queue.length, queueId, promptPreview: payload.displayPreview || payload.text, runningPreview });
    try {
      item.queueMessageId = replyTarget ? await replyCard(client, { messageId: replyTarget, card, replyInThread }) : await sendCardToTarget(client, { chatId: payload.chatId, openId: payload.openId, card });
      recordSentThreads([item.queueMessageId], { runKey, threadRootId: payload.threadRootId, chatId: payload.chatId });
    } catch (err) { console.error('[feishu-remote] Failed to send queued card:', err?.message || err); }
  };

  return {
    sessionPool,
    hasPersistentSession: (runKey) => sessionPool.has(runKey),
    listPersistentSessions: () => sessionPool.listSessions(),
    releasePersistentSession: (runKey, opts) => sessionPool.release(runKey, opts),
    getQueueForChat,
    totalQueuedCount,
    enqueueOrExecutePrompt,
    executePrompt,
    canStartImmediately: (cfg) => activeRuns.size < getMaxConcurrent(cfg),
    startPromotedItem: (item) => safeExecute(item?.payload || item),
  };
}
