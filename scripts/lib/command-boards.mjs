import fs from 'node:fs';
import path from 'node:path';
import { isSafeCliConversationId } from './agy-runner.mjs';
import { formatTimeoutLabel, resolveEffectiveTimeoutSeconds } from './bridge-helpers.mjs';
import { resolveRiskyApprovalEnabled } from './config.mjs';
import { getGeminiRoot, getPooledDb, releasePooled } from './desktop-sessions.mjs';
import { buildSectionedCard, chunkButtons, getActivePendingCommand, sanitizeForFeishuMarkdown } from './feishu-cards.mjs';
import { readJsonSafe } from './io-utils.mjs';

export const SCHEDULE_PRESET_TEMPLATES = {
  remind_5m: { label: '⏰ 5分钟后提醒', template: '5分钟后提醒我：' },
  remind_30m: { label: '⏰ 30分钟后提醒', template: '30分钟后提醒我：' },
  hourly_check: { label: '🔁 每小时巡检', template: '每小时巡检一次：' },
  daily_9am: { label: '🌅 每日9点汇报', template: '每天早上9点定时执行：' },
};

export const BOARD_QUICK_PROMPTS = {
  swarm_status: '请汇总当前多 Agent / Swarm 团队成员的实时状态、各自进度和是否存在阻塞（只读汇总，不要修改代码）。',
  schedule_list: '请调用 manage_task(Action="list") 列出当前会话所有活跃的定时任务与 cron，并用简洁清单回报。',
  schedule_cancel_all: '请调用 manage_task(Action="list") 检查当前会话所有活跃的定时任务与 cron，并逐一取消（Action="kill"）后汇报结果。',
  plan_approve: '已确认以上计划，请按计划开始执行，完成后汇报改动与验证结果。',
};

const ASYNC_TOOLS = new Set(['swarm', 'invoke_subagent', 'send_message', 'manage_subagents', 'schedule', 'manage_task', 'run_workflow']);
const telemetryCache = new Map();
const childDbCache = new Map();
const ipBtn = (label, cmd, extra = {}, type = 'default') => ({ label, type, value: { cmd, ...extra, inplace: true } });
const truncateText = (text, maxLen = 280) => { const c = String(text || '').replace(/\s+/g, ' ').trim(); return !c ? '' : c.length > maxLen ? `${c.slice(0, maxLen - 1)}…` : c; };
const getBrainConversationDir = (cid) => (isSafeCliConversationId(cid) ? path.join(getGeminiRoot(), 'antigravity-cli', 'brain', cid) : '');

export function parseMaybeJson(val) {
  if (typeof val !== 'string') return val;
  const t = val.trim();
  if (t && ('"{['.includes(t[0]) || t === 'true' || t === 'false' || t === 'null' || /^-?\d+(?:\.\d+)?$/.test(t))) {
    try { return JSON.parse(t); } catch {}
  }
  return val;
}

const normalizeArgs = (raw) => {
  const p = parseMaybeJson(raw);
  if (!p || typeof p !== 'object' || Array.isArray(p)) return {};
  return Object.fromEntries(Object.entries(p).map(([k, v]) => [k, parseMaybeJson(v)]));
};

export function readSwarmPlanJson(conversationId) {
  const dir = getBrainConversationDir(conversationId);
  const parsed = dir ? readJsonSafe(path.join(dir, '.system_generated', 'swarm', 'plan.json'), null) : null;
  if (!parsed || typeof parsed !== 'object') return null;
  return {
    goal: parsed.goal && typeof parsed.goal === 'object' ? parsed.goal : null,
    tasks: parsed.tasks && typeof parsed.tasks === 'object' ? parsed.tasks : {},
    threads: Array.isArray(parsed.threads) ? parsed.threads : [],
  };
}

function getDbStamp(dbPath) {
  const st = fs.statSync(dbPath, { bigint: true });
  let walStamp = '';
  try { const w = fs.statSync(`${dbPath}-wal`, { bigint: true }); walStamp = `:${w.mtimeNs}:${w.size}`; } catch {}
  return `${st.ino}:${st.mtimeNs}:${st.size}${walStamp}`;
}

export function queryChildConversationsFromDb(conversationId, { maxDepth = 3 } = {}) {
  if (!isSafeCliConversationId(conversationId)) return [];
  const dbPath = path.join(getGeminiRoot(), 'antigravity-cli', 'conversation_summaries.db');
  let stamp;
  try { stamp = getDbStamp(dbPath); } catch { return []; }
  const hops = Math.max(1, Math.min(5, Number(maxDepth) || 3));
  const cacheKey = `${dbPath}:${conversationId}:${hops}`;
  const cached = childDbCache.get(cacheKey);
  if (cached && cached.stamp === stamp) return cached.rows.map((r) => ({ ...r }));

  let pooled = null;
  try {
    pooled = getPooledDb(dbPath, 1000);
    if (!pooled) return [];
    const db = pooled.db;
    if (!pooled.childMeta || pooled.childMeta.stamp !== pooled.stamp) {
      const cols = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map((c) => String(c.name || '').trim()));
      const hasParents = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_parents'").get());
      if (!cols.has('parent_conversation_id') && !hasParents) {
        pooled.childMeta = { stamp: pooled.stamp, supported: false, stmt: null, whereCount: 0 };
      } else {
        const colOr = (c, d) => (cols.has(c) ? c : `${d} AS ${c}`);
        const fields = ['conversation_id', colOr('title', "''"), colOr('preview', "''"), colOr('step_count', '0'), colOr('last_modified_time', "''"), colOr('status', "''"), colOr('agent_name', "''"), colOr('killed', '0'), colOr('not_fully_idle', '0')];
        const where = [...(cols.has('parent_conversation_id') ? ['parent_conversation_id = ?'] : []), ...(hasParents ? ['conversation_id IN (SELECT conversation_id FROM conversation_parents WHERE parent_id = ?)'] : [])];
        const stmt = db.prepare(`SELECT ${fields.join(', ')} FROM conversation_summaries WHERE ${where.join(' OR ')} ${cols.has('last_modified_time') ? 'ORDER BY last_modified_time DESC' : ''} LIMIT 30`);
        pooled.childMeta = { stamp: pooled.stamp, supported: true, stmt, whereCount: where.length };
      }
    }
    if (!pooled.childMeta.supported) return [];
    const { stmt, whereCount } = pooled.childMeta;
    const visited = new Set([conversationId]), results = [];
    let frontier = [conversationId];
    for (let depth = 1; depth <= hops && frontier.length > 0 && results.length < 30; depth += 1) {
      const nextFrontier = [];
      for (const pid of frontier) {
        for (const r of stmt.all(...(whereCount === 2 ? [pid, pid] : [pid]))) {
          const cid = String(r.conversation_id || '').trim();
          if (!cid || visited.has(cid)) continue;
          visited.add(cid); nextFrontier.push(cid);
          results.push({ id: cid, name: String(r.agent_name || r.title || cid).trim(), title: String(r.title || '').trim(), preview: String(r.preview || '').trim(), stepCount: Number(r.step_count || 0), lastModifiedTime: String(r.last_modified_time || ''), status: String(r.status || '').trim(), killed: Boolean(r.killed), notFullyIdle: Boolean(r.not_fully_idle), depth });
          if (results.length >= 30) break;
        }
        if (results.length >= 30) break;
      }
      frontier = nextFrontier;
    }
    if (childDbCache.size > 64) childDbCache.clear();
    childDbCache.set(cacheKey, { stamp, rows: results });
    return results.map((r) => ({ ...r }));
  } catch { return []; }
  finally { releasePooled(pooled); }
}

export const hasRunningChildSubagents = (conversationId) =>
  queryChildConversationsFromDb(conversationId, { maxDepth: 3 }).some((c) => !c.killed && (c.notFullyIdle || /running|active|progress/i.test(c.status)));

function formatCompactPathSummary(rawPath) {
  const parts = String(rawPath || '').trim().replace(/^"|"$/g, '').replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean);
  return parts.length >= 2 ? `${parts[parts.length - 2]}/${parts[parts.length - 1]}` : parts[0] || String(rawPath || '').trim();
}

const createEmptyTelemetryState = () => ({
  steps: [], swarmTitle: '', workerMap: new Map(), schedules: [], recentTools: [], pendingToolBatch: [],
  latestPlanPrompt: '', latestPlanContent: '', inPlanContext: false, hasAsyncActivity: false,
  lastEntryAtMs: 0, lastToolName: '', lastToolSummary: '', lastStepIndex: 0, lastContextTokens: 0,
});

function applyTranscriptLines(acc, lines) {
  for (const line of lines) {
    if (!line) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (!entry || typeof entry !== 'object') continue;
    const typeUpper = String(entry.type || '').toUpperCase(), hasTools = Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0;
    if (typeUpper === 'USER_INPUT' || entry.source === 'USER_EXPLICIT' || typeUpper === 'PLANNER_RESPONSE' || entry.source === 'MODEL' || hasTools) {
      for (const p of acc.pendingToolBatch) if (!p.daemon) p.done = true;
      acc.pendingToolBatch = [];
    }
    const createdAtMs = entry.created_at ? Date.parse(entry.created_at) : 0, stepNum = Number(entry.step_index);
    if (Number.isFinite(createdAtMs) && createdAtMs > acc.lastEntryAtMs) acc.lastEntryAtMs = createdAtMs;
    if (Number.isFinite(stepNum) && stepNum > acc.lastStepIndex) acc.lastStepIndex = stepNum;
    const stepCtx = (Number(entry.input_tokens) || 0) + (Number(entry.cache_read_tokens) || 0);
    if (stepCtx > 0) acc.lastContextTokens = stepCtx;

    if (entry.type === 'USER_INPUT' || entry.source === 'USER_EXPLICIT') {
      const s = String(entry.content || '').trim(), m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
      const userText = (m ? m[1] : s).trim();
      if (/^\/(?:teamwork|swarm|schedule|goal)\b/i.test(userText)) acc.hasAsyncActivity = true;
      if (/^\/(?:plan|grill-me)\b/i.test(userText)) { acc.inPlanContext = true; acc.latestPlanPrompt = userText; } else acc.inPlanContext = false;
    }
    if ((entry.type === 'PLANNER_RESPONSE' || entry.source === 'MODEL') && typeof entry.content === 'string' && entry.content.trim() && acc.inPlanContext) {
      acc.latestPlanContent = entry.content.trim();
    }
    if (typeUpper === 'GENERIC' && acc.pendingToolBatch.length > 0) {
      const matched = acc.pendingToolBatch.shift(), st = String(entry.status || '').trim().toUpperCase();
      if (st === 'RUNNING' || matched.daemon) { matched.daemon = true; matched.done = false; } else { matched.done = true; matched.failed = st === 'ERROR' || st === 'FAILED'; }
    }
    if (!hasTools) continue;
    for (const tc of entry.tool_calls) {
      const name = String(tc?.name || '').trim(), args = normalizeArgs(tc?.args);
      if (name) {
        acc.lastToolName = name;
        const rawSum = name === 'call_mcp_tool' && args.ToolName ? args.ToolName : args.toolSummary || (args.Path || args.TargetFile || args.path ? formatCompactPathSummary(args.Path || args.TargetFile || args.path) : args.CommandLine || args.ToolName || '');
        acc.lastToolSummary = truncateText(rawSum, 48);
        if (name !== 'update_steps') {
          const rec = { stepIndex: Number.isFinite(stepNum) && stepNum > 0 ? stepNum : 0, toolName: name, summary: acc.lastToolSummary, done: false, failed: false, daemon: args.IsDaemon === true || String(args.IsDaemon || '').trim().toLowerCase() === 'true' || args.isDaemon === true };
          acc.recentTools.push(rec); if (acc.recentTools.length > 12) acc.recentTools.shift();
          acc.pendingToolBatch.push(rec);
        }
      }
      if (ASYNC_TOOLS.has(name)) acc.hasAsyncActivity = true;
      if (name === 'update_steps' && Array.isArray(args.steps)) {
        acc.steps = args.steps.filter((s) => s?.title).map((s) => ({ title: String(s.title).trim(), status: String(s.status || 'pending').trim().toLowerCase() }));
      } else if (name === 'swarm') {
        const act = String(args.action || '').trim().toLowerCase(), w = String(args.name || '').trim();
        if (act === 'title' && args.title) acc.swarmTitle = String(args.title).trim();
        else if (act === 'add' && w) acc.workerMap.set(w, { name: w, model: args.model ? String(args.model).trim() : '', brief: args.brief ? truncateText(args.brief, 120) : '', status: 'active', source: 'swarm' });
        else if (w && (act === 'model' || act === 'kill')) {
          const ex = acc.workerMap.get(w) || { name: w, source: 'swarm', status: 'active' };
          if (act === 'model' && args.model) ex.model = String(args.model).trim();
          if (act === 'kill') ex.status = 'killed';
          acc.workerMap.set(w, ex);
        }
      } else if (name === 'invoke_subagent') {
        const items = Array.isArray(args.Subagents) ? args.Subagents : [args];
        for (const item of items) {
          if (!item || typeof item !== 'object') continue;
          const w = String(item.Role || item.TypeName || 'subagent').trim();
          const model = item.Model && item.Model !== 'inherit' ? String(item.Model).trim() : '';
          const brief = item.Prompt ? truncateText(item.Prompt, 120) : '';
          acc.workerMap.set(`sub:${w}:${acc.workerMap.size + 1}`, { name: w, model, brief, status: 'invoked', source: 'subagent' });
        }
      } else if (name === 'manage_subagents' && String(args.Action || '').trim().toLowerCase() === 'kill_all') {
        for (const w of acc.workerMap.values()) if (w.source === 'subagent') w.status = 'killed';
      } else if (name === 'schedule') {
        const cronExpression = args.CronExpression ? String(args.CronExpression).trim() : '';
        acc.schedules.push({ kind: cronExpression ? 'cron' : 'timer', cronExpression, durationSeconds: Number(args.DurationSeconds || 0), isDaemon: Boolean(args.IsDaemon), maxIterations: Number(args.MaxIterations || 0), prompt: args.Prompt ? truncateText(args.Prompt, 100) : '', createdAt: entry.created_at || '', createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : 0, cancelled: false });
      } else if (name === 'manage_task' && String(args.Action || '').trim().toLowerCase() === 'kill') {
        for (let i = acc.schedules.length - 1; i >= 0; i -= 1) if (!acc.schedules[i].cancelled) { acc.schedules[i].cancelled = true; break; }
      } else if (name === 'exit_plan_mode' && args.plan) acc.latestPlanContent = String(args.plan).trim();
    }
  }
}

function finalizeTelemetry(acc, mtimeMs, now) {
  return {
    steps: acc.steps, swarmTitle: acc.swarmTitle, transcriptWorkers: [...acc.workerMap.values()],
    schedules: acc.schedules.slice(-8).map(({ createdAtMs, ...s }) => ({ ...s, elapsed: !s.cronExpression && s.durationSeconds > 0 && createdAtMs > 0 ? now - createdAtMs >= s.durationSeconds * 1000 : false })),
    planSummary: acc.latestPlanContent ? truncateText(acc.latestPlanContent, 320) : acc.latestPlanPrompt ? `最近规划请求：${truncateText(acc.latestPlanPrompt, 160)}` : '',
    hasAsyncActivity: acc.hasAsyncActivity, lastEntryAtMs: acc.lastEntryAtMs || Math.round(mtimeMs || 0),
    lastToolName: acc.lastToolName, lastToolSummary: acc.lastToolSummary, lastStepIndex: acc.lastStepIndex, lastContextTokens: acc.lastContextTokens, recentTools: acc.recentTools.slice(-6),
  };
}

function consumeBufferIntoTelemetry(acc, buf, baseOffset) {
  if (!buf || buf.length === 0) return baseOffset;
  const lastNl = buf.lastIndexOf(0x0a);
  let consumedOffset = baseOffset;
  if (lastNl >= 0) {
    applyTranscriptLines(acc, buf.subarray(0, lastNl).toString('utf8').split(/\r?\n/));
    consumedOffset = baseOffset + lastNl + 1;
  }
  const rem = lastNl >= 0 ? buf.subarray(lastNl + 1) : buf;
  if (rem.length > 0) {
    const tailText = rem.toString('utf8').trim();
    if (!tailText) {
      consumedOffset = baseOffset + buf.length;
    } else {
      try {
        const parsed = JSON.parse(tailText);
        if (parsed && typeof parsed === 'object') {
          applyTranscriptLines(acc, [tailText]);
          consumedOffset = baseOffset + buf.length;
        }
      } catch { /* Partial trailing line still being written; retry on next poll */ }
    }
  }
  return consumedOffset;
}

export function readTranscriptCommandTelemetry(conversationId, { maxTailBytes = 1024 * 1024, now = Date.now() } = {}) {
  const empty = { steps: [], swarmTitle: '', transcriptWorkers: [], schedules: [], planSummary: '', hasAsyncActivity: false, lastEntryAtMs: 0, lastToolName: '', lastToolSummary: '', lastStepIndex: 0, lastContextTokens: 0, recentTools: [] };
  const brainDir = getBrainConversationDir(conversationId);
  if (!brainDir) return empty;
  const transcriptPath = path.join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
  let stat;
  try { stat = fs.statSync(transcriptPath, { bigint: true }); } catch { return empty; }
  const mtimeMs = Number(stat.mtimeMs), size = Number(stat.size), cap = Math.max(1024, Number(maxTailBytes) || 1024 * 1024);
  const cacheKey = transcriptPath, cached = telemetryCache.get(cacheKey);
  const canReuseCached = Boolean(cached && cached.ino === stat.ino && (cached.cap >= cap || size <= cached.cap));
  if (canReuseCached && cached.size === size && cached.mtimeNs === stat.mtimeNs) return finalizeTelemetry(cached.acc, mtimeMs, now);
  try {
    let acc, nextOffset = size, effectiveCap = cap;
    if (canReuseCached && size >= cached.offset && size - cached.offset <= 512 * 1024) {
      acc = cached.acc;
      effectiveCap = Math.max(cached.cap || 0, cap);
      if (size === cached.offset) {
        nextOffset = cached.offset;
      } else {
        const fd = fs.openSync(transcriptPath, 'r');
        try {
          const delta = size - cached.offset, buf = Buffer.allocUnsafe(delta);
          let totalRead = 0;
          while (totalRead < delta) {
            const n = fs.readSync(fd, buf, totalRead, delta - totalRead, cached.offset + totalRead);
            if (n <= 0) break;
            totalRead += n;
          }
          nextOffset = consumeBufferIntoTelemetry(acc, buf.subarray(0, totalRead), cached.offset);
        } finally { try { fs.closeSync(fd); } catch {} }
      }
    } else {
      acc = createEmptyTelemetryState();
      if (size > 0) {
        const fd = fs.openSync(transcriptPath, 'r');
        try {
          const tailStart = Math.max(0, size - cap), toRead = size - tailStart;
          const rawBuf = Buffer.allocUnsafe(toRead);
          let totalRead = 0;
          while (totalRead < toRead) {
            const n = fs.readSync(fd, rawBuf, totalRead, toRead - totalRead, tailStart + totalRead);
            if (n <= 0) break;
            totalRead += n;
          }
          let bufOffset = tailStart, sliceBuf = rawBuf.subarray(0, totalRead);
          if (tailStart > 0) {
            const firstNl = sliceBuf.indexOf(0x0a);
            if (firstNl >= 0) { bufOffset += firstNl + 1; sliceBuf = sliceBuf.subarray(firstNl + 1); }
            else { bufOffset += sliceBuf.length; sliceBuf = Buffer.alloc(0); }
          }
          nextOffset = consumeBufferIntoTelemetry(acc, sliceBuf, bufOffset);
        } finally { try { fs.closeSync(fd); } catch {} }
      } else {
        nextOffset = 0;
      }
    }
    if (telemetryCache.size > 64) telemetryCache.delete(telemetryCache.keys().next().value);
    telemetryCache.set(cacheKey, { ino: stat.ino, size, offset: nextOffset, mtimeNs: stat.mtimeNs, cap: effectiveCap, acc });
    return finalizeTelemetry(acc, mtimeMs, now);
  } catch { return empty; }
}

export const hasAsyncSessionActivity = (cid) =>
  isSafeCliConversationId(cid) && (hasRunningChildSubagents(cid) || readTranscriptCommandTelemetry(cid, { maxTailBytes: 256 * 1024 }).schedules.some((s) => !s.cancelled && !s.elapsed));

export function pickActivePendingSchedule(schedules, now = Date.now()) {
  if (!Array.isArray(schedules) || schedules.length === 0) return null;
  for (let i = schedules.length - 1; i >= 0; i -= 1) {
    const s = schedules[i];
    if (!s || s.cancelled || s.elapsed) continue;
    let remainingSeconds = 0;
    if (s.kind === 'timer' && s.durationSeconds > 0 && s.createdAt) {
      const createdMs = Date.parse(s.createdAt);
      if (Number.isFinite(createdMs)) remainingSeconds = Math.max(1, Math.ceil((createdMs + s.durationSeconds * 1000 - now) / 1000));
    }
    return { ...s, remainingSeconds };
  }
  return null;
}

export const getActivePendingSchedule = (cid, { now = Date.now() } = {}) =>
  isSafeCliConversationId(cid) ? pickActivePendingSchedule(readTranscriptCommandTelemetry(cid, { maxTailBytes: 256 * 1024, now }).schedules, now) : null;

export function formatCompactDuration(seconds) {
  const sec = Math.max(0, Math.floor(Number(seconds) || 0));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  return m < 60 ? (sec % 60 > 0 ? `${m}m ${sec % 60}s` : `${m}m`) : `${Math.floor(m / 60)}h ${m % 60}m`;
}

export function collectRunningTasksSnapshot({ activeRuns = null, sessionPool = null, state = null, now = Date.now() } = {}) {
  const poolByKey = new Map();
  for (const item of sessionPool?.listSessions?.() || []) if (item?.runKey) poolByKey.set(item.runKey, item);
  const items = [];
  for (const runKey of new Set([...(activeRuns instanceof Map ? activeRuns.keys() : []), ...poolByKey.keys()])) {
    const run = activeRuns instanceof Map ? activeRuns.get(runKey) || null : null, pool = poolByKey.get(runKey) || null, chatInfo = state?.chats?.[runKey] || null;
    const conversationId = String(run?.conversationId || pool?.conversationId || chatInfo?.conversationId || '').trim();
    const cwd = String(run?.cwd || pool?.cwd || chatInfo?.cwd || '').trim();
    const telemetry = conversationId ? readTranscriptCommandTelemetry(conversationId, { maxTailBytes: 384 * 1024, now }) : { steps: [], schedules: [], lastEntryAtMs: 0, lastToolName: '', lastToolSummary: '', lastStepIndex: 0, lastContextTokens: 0 };
    const pendingSchedule = conversationId ? pickActivePendingSchedule(telemetry.schedules, now) : null;
    const runningSubagents = conversationId ? hasRunningChildSubagents(conversationId) : false;
    const isActiveRun = Boolean(run), isAborting = Boolean(run?.controller?.signal?.aborted), isAsyncActive = Boolean(pool?.asyncActive);
    const startedAt = Number(run?.startedAt || pool?.startedAt || now) || now;
    const lastActivityAt = Math.max(Number(run?.lastEventAt || 0), Number(pool?.lastActiveAt || 0), Number(telemetry.lastEntryAtMs || 0), startedAt);
    const silentSec = Math.max(0, Math.floor((now - lastActivityAt) / 1000));
    const transcriptHint = telemetry.lastToolName ? `🔧 ${telemetry.lastToolName}${telemetry.lastToolSummary ? ` · ${telemetry.lastToolSummary}` : ''}` : '';
    const activityHint = String(telemetry.lastEntryAtMs > Number(run?.lastEventAt || 0) + 2000 && telemetry.lastToolName ? transcriptHint : (run?.lastActivityLabel || transcriptHint)).trim();
    const steps = telemetry.steps || [], inProgress = steps.find((s) => s.status === 'in_progress');
    const stepSummary = steps.length > 0 ? `${steps.filter((s) => s.status === 'done').length}/${steps.length}${inProgress ? ` · ${inProgress.title.slice(0, 36)}` : ''}` : '';

    let statusLabel = '', suspectedStuck = false;
    if (isAborting) statusLabel = '🛑 正在中止...';
    else if (!isActiveRun && !isAsyncActive && pendingSchedule) statusLabel = pendingSchedule.kind === 'timer' && pendingSchedule.remainingSeconds > 0 ? `⏰ 等待定时器（约 ${pendingSchedule.remainingSeconds}s 后继续）` : `⏰ 定时任务保活中${pendingSchedule.cronExpression ? `（${pendingSchedule.cronExpression}）` : ''}`;
    else if (!isActiveRun && !isAsyncActive && runningSubagents) statusLabel = '🐝 等待后台子代理汇报';
    else if (!isActiveRun && !isAsyncActive) statusLabel = `🟢 后台保活待命（${formatCompactDuration(silentSec)} 前活跃）`;
    else if (silentSec >= 180) { statusLabel = `⚠️ 已静默 ${formatCompactDuration(silentSec)}（疑似卡住或超长推理）`; suspectedStuck = true; }
    else statusLabel = `${silentSec >= 20 ? '🧠 思考/等待中' : '🟢 活跃推进中'}（${silentSec}s 前${activityHint ? `：${activityHint}` : ''}）`;

    items.push({ runKey, conversationId, cwd, pid: Number(pool?.pid || 0), promptPreview: String(run?.promptPreview || '').trim(), isActiveRun, isAborting, isAsyncActive, isParked: Boolean(pool), startedAt, elapsedSec: Math.max(0, Math.floor((now - startedAt) / 1000)), lastActivityAt, silentSec, activityHint, stepSummary, lastStepIndex: Number(telemetry.lastStepIndex || 0), contextTokens: Number(telemetry.lastContextTokens || 0), pendingSchedule, runningSubagents, statusLabel, suspectedStuck, priority: isActiveRun || isAsyncActive ? 0 : (pendingSchedule || runningSubagents) ? 1 : 2 });
  }
  return items.sort((a, b) => (a.priority - b.priority) || (a.startedAt - b.startedAt));
}

function formatShortTime(rawTime) {
  const text = String(rawTime || '').trim();
  const ms = text ? Date.parse(text.includes('T') ? text : text.replace(' ', 'T')) : NaN;
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function inspectCommandBoardTelemetry(conversationId, { now = Date.now() } = {}) {
  if (!isSafeCliConversationId(conversationId)) return { steps: [], swarm: { title: '', goal: null, threads: [], workers: [] }, schedules: [], planSummary: '' };
  const planJson = readSwarmPlanJson(conversationId), dbChildren = queryChildConversationsFromDb(conversationId), transcript = readTranscriptCommandTelemetry(conversationId, { now });
  const mergedByKey = new Map(transcript.transcriptWorkers.map((tw) => [tw.name.toLowerCase(), { ...tw }]));
  for (const [taskName, desc] of Object.entries(planJson?.tasks || {})) {
    const key = taskName.toLowerCase(), ex = mergedByKey.get(key) || { name: taskName, source: 'swarm', status: 'active' };
    ex.brief = String(desc || ex.brief || '').trim();
    mergedByKey.set(key, ex);
  }
  const claimed = new Set();
  for (const child of dbChildren) {
    const key = child.name.toLowerCase(), existing = key && !claimed.has(key) ? mergedByKey.get(key) : null;
    const rawTime = String(child.lastModifiedTime || '').trim();
    const modifiedMs = rawTime ? Date.parse(rawTime.includes('T') ? rawTime : rawTime.replace(' ', 'T')) : 0;
    const derivedStatus = child.killed ? 'killed' : (child.notFullyIdle || /running|active|progress/i.test(child.status) || (Number.isFinite(modifiedMs) && modifiedMs > 0 && now - modifiedMs <= 90_000)) ? 'working' : 'done';
    if (existing) {
      claimed.add(key); Object.assign(existing, { id: child.id, status: derivedStatus, stepCount: child.stepCount, lastModifiedTime: child.lastModifiedTime });
      if (!existing.brief && child.preview) existing.brief = truncateText(child.preview, 100);
    } else {
      mergedByKey.set(`db:${child.id}`, { id: child.id, name: child.name || child.id.slice(0, 8), model: '', brief: truncateText(child.title || child.preview, 100), status: derivedStatus, stepCount: child.stepCount, lastModifiedTime: child.lastModifiedTime, source: 'db' });
    }
  }
  return { steps: transcript.steps, swarm: { title: transcript.swarmTitle || planJson?.goal?.title || '', goal: planJson?.goal || null, threads: planJson?.threads || [], workers: [...mergedByKey.values()] }, schedules: transcript.schedules, planSummary: transcript.planSummary };
}

const STEP_ICON = { done: '✅', in_progress: '⏳', failed: '❌', skipped: '⏭️' };
const WORKER_BADGE = { working: '⏳ 运行中', active: '⏳ 运行中', invoked: '⏳ 运行中', done: '✅ 已完成', killed: '🛑 已终止' };
const formatStepChecklistLines = (steps) =>
  !Array.isArray(steps) || steps.length === 0 ? [] : ['', `**📋 当前进度清单（${steps.filter((s) => s.status === 'done').length}/${steps.length}）：**`, ...steps.slice(0, 12).map((s) => `- ${STEP_ICON[s.status] || '⬜'} ${sanitizeForFeishuMarkdown(s.title)}`)];

export function buildGoalBoardCard({ chatState, config, isRunning = false, telemetry = null } = {}) {
  const timeoutSec = resolveEffectiveTimeoutSeconds(chatState, config);
  const mode = chatState?.mode || config?.agy?.defaultMode || 'auto';
  const resumeMode = config?.agy?.defaultMode && config.agy.defaultMode !== 'plan' ? config.agy.defaultMode : 'auto';
  const guardEnabled = resolveRiskyApprovalEnabled(config);
  const goalArmed = getActivePendingCommand(chatState)?.prefix === '/goal';
  const data = telemetry || inspectCommandBoardTelemetry(chatState?.conversationId);
  const lines = [
    `- **本轮策略**：${mode === 'plan' ? '⚠️ 当前为 `plan` 只读模式（发 `/goal` 自动不限时，但不会越过只读模式，请先切出只读）' : '✅ 发 `/goal` 本轮自动 **不限时 + `full` 全权**（不改写后续普通对话设置）'}`,
    `- **高危命令审批**：${guardEnabled ? '🛡️ 已开启（拦截 `rm -rf` / 强推 / 敏感目录写入）' : '⚪ 已关闭（高危命令不再拦截，请谨慎无人值守）'}`,
    `- **会话默认**：模式 \`${mode}\` · 超时 \`${formatTimeoutLabel(timeoutSec)}\``,
    `- **运行状态**：${isRunning ? '⏳ 任务执行中' : '🟢 空闲'}${chatState?.conversationId ? ` · 会话 \`${chatState.conversationId.slice(0, 8)}\`` : ''}`,
    goalArmed ? '- **已预选命令**：🎯 `/goal`（下条消息直接发目标描述即可启动）' : '- **快速启动**：点下方「🎯 预选 /goal」或直接发送 `/goal 你的目标`',
    ...formatStepChecklistLines(data.steps),
  ];
  return buildSectionedCard({
    title: '🎯 /goal 长目标启动与进度看板', template: goalArmed || isRunning ? 'wathet' : 'blue', markdown: lines.join('\n'),
    sections: [
      { title: '🚀 启动与安全开关', divider: true, rows: [[ipBtn(goalArmed ? '✅ 已预选 /goal' : '🎯 预选 /goal', 'board_arm_cmd', { arg: '/goal', board: 'goal' }, 'primary'), ...(mode === 'plan' ? [ipBtn('🤖 切出只读模式', 'board_set_mode', { arg: resumeMode, board: 'goal' })] : []), ipBtn(guardEnabled ? '🛡️ 高危审批:开' : '⚪ 高危审批:关', 'guard_toggle', { board: 'goal' }, guardEnabled ? 'default' : 'danger'), ...(goalArmed ? [ipBtn('❌ 取消预选', 'board_arm_cmd', { arg: '/goal', board: 'goal' })] : [])]] },
      { title: '📡 进度与导航', divider: true, rows: [[ipBtn('🔄 刷新进度', 'cmd_board', { board: 'goal' }), ...(isRunning ? [ipBtn('🛑 立即中止', 'stop', {}, 'danger')] : []), ipBtn('🧩 命令菜单', 'skills_menu'), ipBtn('⬅️ 返回面板', 'panel')]] },
    ],
    footer: '发 /goal <目标> 自动不限时+全权 · 需放开或开启高危审批可点上方按钮一键切换',
  });
}

export function buildSwarmBoardCard({ chatState, isRunning = false, threadRootId = '', keepAliveActive = false, telemetry = null } = {}) {
  const convId = chatState?.conversationId || '', activePending = getActivePendingCommand(chatState);
  const swarmArmed = activePending?.prefix === '/swarm', teamworkArmed = activePending?.prefix === '/teamwork';
  const { swarm } = telemetry || inspectCommandBoardTelemetry(convId);
  const lines = [
    threadRootId ? `- **隔离模式**：🧵 当前在独立话题楼（\`${threadRootId.slice(0, 12)}\`），适合独立调度多 Agent 协同` : '- **建议用法**：在飞书「话题群」单开一个话题楼发起 `/swarm` / `/teamwork`，输出不会刷屏主群',
    `- **保活状态**：${keepAliveActive ? '🟢 后台常驻保活中（子代理可随时异步回信推飞书）' : '⚪ 当前未保活（下条协作消息将自动开启保活）'}`,
    `- **当前状态**：${isRunning ? '⏳ 协同任务执行中' : '🟢 空闲'}${convId ? ` · 会话 \`${convId.slice(0, 8)}\`` : ''}`,
    ...(swarm.title || swarm.goal?.title ? [`- **协同主题**：${sanitizeForFeishuMarkdown(swarm.title || swarm.goal.title)}`] : []),
    ...(swarm.goal?.line ? [`- **总目标**：${sanitizeForFeishuMarkdown(swarm.goal.line)}`] : []),
    ...(swarm.workers.length > 0
      ? ['', `**🐝 成员状态清单（${swarm.workers.length} 个）：**`, ...swarm.workers.slice(0, 12).map((w) => {
          const t = formatShortTime(w.lastModifiedTime);
          return `- **${sanitizeForFeishuMarkdown(w.name)}**${w.id ? ` \`${sanitizeForFeishuMarkdown(w.id.slice(0, 8))}\`` : ''}（${WORKER_BADGE[w.status] || `🔹 ${w.status || '未知'}`}${w.model ? ` · \`${sanitizeForFeishuMarkdown(w.model)}\`` : ''}${w.stepCount > 0 ? ` · ${w.stepCount}步` : ''}${t ? ` · ${t}` : ''}）${w.brief ? ` — ${sanitizeForFeishuMarkdown(w.brief)}` : ''}`;
        })]
      : ['', '_（当前会话暂未捕获到 Swarm / 子 Agent 记录；点下方 `/swarm` 或 `/teamwork` 即可发任务启动协同。）_']),
  ];
  const hasSwarmActivity = swarm.workers.length > 0 || keepAliveActive || isRunning;
  return buildSectionedCard({
    title: '🐝 多 Agent / Swarm 协同看板', template: isRunning || swarm.workers.length > 0 ? 'wathet' : 'blue', markdown: lines.join('\n'),
    sections: [
      { title: '🐝 发起协同（点选预填前缀）', divider: true, rows: [[ipBtn(swarmArmed ? '✅ /swarm' : '🐝 /swarm', 'board_arm_cmd', { arg: '/swarm', board: 'swarm' }, swarmArmed ? 'primary' : 'default'), ipBtn(teamworkArmed ? '✅ /teamwork' : '🤝 /teamwork', 'board_arm_cmd', { arg: '/teamwork', board: 'swarm' }, teamworkArmed ? 'primary' : 'default'), ...(swarmArmed || teamworkArmed ? [ipBtn('❌ 取消预选', 'board_arm_cmd', { arg: activePending.prefix, board: 'swarm' }, 'danger')] : [])]] },
      { title: '📡 协同监控', divider: true, rows: chunkButtons([ipBtn('🔄 刷新成员状态', 'cmd_board', { board: 'swarm' }), ...(convId && hasSwarmActivity ? [{ label: '📊 汇总实时进展', type: 'default', value: { cmd: 'board_quick_prompt', preset: 'swarm_status' } }] : []), ...(keepAliveActive ? [ipBtn('🔌 释放保活', 'stop_keepalive', { board: 'swarm' }, 'danger')] : []), ...(isRunning ? [ipBtn('🛑 中止任务', 'stop', {}, 'danger')] : []), ipBtn('🧩 命令菜单', 'skills_menu'), ipBtn('⬅️ 返回面板', 'panel')], 3) },
    ],
    footer: '发 /swarm 或 /teamwork（不带内容）可随时打开本看板',
  });
}

export function buildScheduleBoardCard({ chatState, isRunning = false, telemetry = null } = {}) {
  const convId = chatState?.conversationId || '', activePending = getActivePendingCommand(chatState), scheduleArmed = activePending?.prefix === '/schedule';
  const data = telemetry || inspectCommandBoardTelemetry(convId);
  const lines = [
    `- **当前会话**：${convId ? `\`${convId.slice(0, 8)}\`` : '（未开始，下条消息新建）'}${isRunning ? ' · ⏳ 任务运行中' : ''}`,
    scheduleArmed ? `- **已预选模板**：⏰ \`/schedule${sanitizeForFeishuMarkdown(activePending.template ? ` ${activePending.template}` : '')}\`（直接发提醒/任务内容即可）` : '- **快捷创建**：点下方常用定时模板，直接发送要定时执行的内容即可',
    ...(data.schedules.length > 0
      ? ['', `**📅 本会话已捕获定时记录（最近 ${data.schedules.length} 条）：**`, ...data.schedules.map((it) => `- ${it.cancelled ? '🛑 已取消' : it.elapsed ? '✅ 已触发' : '🟢 待触发/运行中'} · ${it.cronExpression ? `cron \`${it.cronExpression}\`${it.isDaemon ? ' (Daemon)' : ''}` : `单次 \`${it.durationSeconds}s\``}${it.prompt ? ` — ${sanitizeForFeishuMarkdown(it.prompt)}` : ''}`)]
      : ['', '_（暂未在本会话记录中发现定时任务；也可点下方「📋 查询实时任务」让当前会话核对后台调度器。）_']),
  ];
  const tplButtons = [
    ...Object.entries(SCHEDULE_PRESET_TEMPLATES).map(([preset, info]) => ipBtn(scheduleArmed && activePending?.template === info.template ? `✅ ${info.label}` : info.label, 'schedule_arm_template', { preset }, scheduleArmed && activePending?.template === info.template ? 'primary' : 'default')),
    ipBtn(scheduleArmed && !activePending?.template ? '✅ 自由 /schedule' : '⏰ 自由 /schedule', 'board_arm_cmd', { arg: '/schedule', board: 'schedule' }, scheduleArmed && !activePending?.template ? 'primary' : 'default'),
  ];
  const hasActiveSchedules = data.schedules.some((item) => !item.cancelled && !item.elapsed);
  const manageButtons = [ipBtn('🔄 刷新看板', 'cmd_board', { board: 'schedule' }), ...(convId ? [{ label: '📋 查询实时任务', type: 'default', value: { cmd: 'board_quick_prompt', preset: 'schedule_list' } }, ...(hasActiveSchedules ? [{ label: '🧹 取消全部定时', type: 'danger', value: { cmd: 'board_quick_prompt', preset: 'schedule_cancel_all' } }] : [])] : []), ipBtn('🧩 命令菜单', 'skills_menu'), ipBtn('⬅️ 返回面板', 'panel')];
  return buildSectionedCard({
    title: '⏰ 定时任务与调度看板 (/schedule)', template: scheduleArmed ? 'wathet' : 'blue', markdown: lines.join('\n'),
    sections: [{ title: '⚡ 快捷定时模板（点选后直接发提醒/任务内容）', divider: true, rows: chunkButtons(tplButtons, 3) }, { title: '📋 定时任务管理', divider: true, rows: chunkButtons(manageButtons, 3) }],
    footer: '发 /schedule（不带内容）或点命令菜单「⏰ 定时看板」可随时查看',
  });
}

export function buildPlanBoardCard({ chatState, config, isRunning = false, telemetry = null } = {}) {
  const convId = chatState?.conversationId || '', mode = chatState?.mode || config?.agy?.defaultMode || 'auto';
  const resumeMode = config?.agy?.defaultMode && config.agy.defaultMode !== 'plan' ? config.agy.defaultMode : 'auto';
  const activePending = getActivePendingCommand(chatState), planArmed = activePending?.prefix === '/plan', grillArmed = activePending?.prefix === '/grill-me';
  const data = telemetry || inspectCommandBoardTelemetry(convId);
  const lines = [
    `- **当前权限模式**：${mode === 'plan' ? '📖 `plan`（只读规划）' : `🛡️ \`${mode}\``}${isRunning ? ' · ⏳ 运行中' : ''}`,
    `- **当前会话**：${convId ? `\`${convId.slice(0, 8)}\`` : '（未开始，下条消息新建）'}`,
    ...(activePending && (planArmed || grillArmed) ? [`- **已预选指令**：\`${sanitizeForFeishuMarkdown(activePending.prefix + (activePending.template ? ` ${activePending.template}` : ''))}\`（直接发送你的需求或修改意见即可）`] : []),
    ...(data.planSummary ? ['', '**📝 最近方案摘要：**', `> ${sanitizeForFeishuMarkdown(data.planSummary)}`] : []),
    ...formatStepChecklistLines(data.steps),
  ];
  return buildSectionedCard({
    title: '🧭 方案规划与需求追问看板 (/plan · /grill-me)', template: planArmed || grillArmed ? 'wathet' : 'blue', markdown: lines.join('\n'),
    sections: [
      { title: '🧭 规划与访谈预选', divider: true, rows: [[ipBtn(planArmed ? '✅ /plan' : '🧭 /plan', 'board_arm_cmd', { arg: '/plan', board: 'plan' }, planArmed ? 'primary' : 'default'), ipBtn(grillArmed ? '✅ /grill-me' : '🎤 /grill-me', 'board_arm_cmd', { arg: '/grill-me', board: 'plan' }, grillArmed ? 'primary' : 'default'), ipBtn(mode === 'plan' ? '🤖 切自动执行' : '📖 切只读规划', 'board_set_mode', { arg: mode === 'plan' ? resumeMode : 'plan', board: 'plan' }), ...(planArmed || grillArmed ? [ipBtn('❌ 取消预选', 'board_arm_cmd', { arg: activePending.prefix, board: 'plan' }, 'danger')] : [])]] },
      ...(convId && (mode === 'plan' || Boolean(data.planSummary)) ? [{ title: '✅ 计划审批闭环', divider: true, rows: [[{ label: '✅ 按计划执行', type: 'primary', value: { cmd: 'plan_decision', decision: 'approve' } }, ipBtn('✏️ 补充修改', 'plan_decision', { decision: 'revise' }), ipBtn('❌ 放弃并新开', 'plan_decision', { decision: 'discard' }, 'danger')]] }] : []),
      { divider: true, rows: [[ipBtn('🔄 刷新状态', 'cmd_board', { board: 'plan' }), ipBtn('🧩 命令菜单', 'skills_menu'), ipBtn('⬅️ 返回面板', 'panel')]] },
    ],
    footer: '确认方案点「✅ 按计划执行」会自动将只读模式切回可执行模式',
  });
}

export function detectTurnCommandBoard(promptText = '', toolsUsed = []) {
  const m = String(promptText || '').trim().replace(/^\[agy\]\s*/i, '').match(/^\/(plan|grill-me|goal|swarm|teamwork|schedule)(?:\s|$)/i);
  if (m) { const k = m[1].toLowerCase(); return { kind: k === 'grill-me' ? 'grill' : k === 'teamwork' ? 'swarm' : k }; }
  const tools = Array.isArray(toolsUsed) ? toolsUsed.map((t) => String(t || '').toLowerCase()) : [];
  if (tools.some((t) => t === 'swarm' || t === 'invoke_subagent' || t === 'send_message' || t === 'manage_subagents' || t === 'run_workflow')) return { kind: 'swarm' };
  if (tools.some((t) => t === 'schedule' || t === 'manage_task')) return { kind: 'schedule' };
  return { kind: '' };
}
