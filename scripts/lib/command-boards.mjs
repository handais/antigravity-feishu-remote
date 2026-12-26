import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isSafeCliConversationId } from './agy-runner.mjs';
import { formatTimeoutLabel, resolveEffectiveTimeoutSeconds } from './bridge-helpers.mjs';
import { resolveRiskyApprovalEnabled } from './config.mjs';
import { getDbStamp, getGeminiRoot, getPooledDb, releasePooled } from './desktop-sessions.mjs';
import { getActivePendingCommand } from './feishu-cards.mjs';
import { buildSectionedCard, chunkButtons, sanitizeForFeishuMarkdown } from './card-primitives.mjs';
import { formatCompactDuration, readFileSliceSync, readJsonSafe, safeSliceUtf16, setBounded, truncateSafe } from './io-utils.mjs';

export { formatCompactDuration };
export const SCHEDULE_PRESET_TEMPLATES = { remind_5m: { label: '⏰ 5分钟后提醒', template: '5分钟后提醒我：' }, remind_30m: { label: '⏰ 30分钟后提醒', template: '30分钟后提醒我：' }, hourly_check: { label: '🔁 每小时巡检', template: '每小时巡检一次：' }, daily_9am: { label: '🌅 每日9点汇报', template: '每天早上9点定时执行：' } };
export const BOARD_QUICK_PROMPTS = { swarm_status: '请汇总当前多 Agent / Swarm 团队成员的实时状态、各自进度和是否存在阻塞（只读汇总，不要修改代码）。', schedule_list: '请调用 manage_task(Action="list") 列出当前会话所有活跃的定时任务与 cron，并用简洁清单回报。', schedule_cancel_all: '请调用 manage_task(Action="list") 检查当前会话所有活跃的定时任务与 cron，并逐一取消（Action="kill"）后汇报结果。', plan_approve: '已确认以上计划，请按计划开始执行，完成后汇报改动与验证结果。' };

const ASYNC_TOOLS = new Set(['swarm', 'invoke_subagent', 'send_message', 'schedule', 'run_workflow']);
const telemetryCache = new Map(), childDbCache = new Map(), UNIFIED_TELEMETRY_CAP = 512 * 1024, TEL_SAMPLE_BYTES = 64, TEL_SMALL_HASH_MAX = 256 * 1024;
const TEL_VERIFY_SCRATCH = Buffer.allocUnsafe(64);
let telSmallScratch = null;
const telHashBuf = (buf) => (typeof crypto.hash === 'function' ? crypto.hash('sha1', buf, 'latin1') : crypto.createHash('sha1').update(buf).digest('latin1'));
function telReadExact(fd, buf, offset, len) {
  let tot = 0;
  while (tot < len) { const n = fs.readSync(fd, buf, tot, len - tot, offset + tot); if (n <= 0) break; tot += n; }
  return buf.subarray(0, tot);
}
function telHashRange(fd, offset, len) {
  if (len <= 0) return '';
  if (!telSmallScratch) telSmallScratch = Buffer.allocUnsafe(TEL_SMALL_HASH_MAX);
  return telHashBuf(telReadExact(fd, telSmallScratch, offset, len));
}
function telAnchorOk(fd, offset, expected) {
  if (!expected?.length) return true;
  const sub = telReadExact(fd, TEL_VERIFY_SCRATCH, offset, expected.length);
  return sub.length === expected.length && sub.equals(expected);
}
function verifyTelemetryPrefix(fd, cached) {
  const span = Math.max(0, cached.offset - cached.headOffset);
  if (span === 0) return true;
  if (span <= TEL_SMALL_HASH_MAX) return Boolean(cached.prefixHash) && telHashRange(fd, cached.headOffset, span) === cached.prefixHash;
  const a = cached.anchors;
  if (!a || !a.tail?.length) return false;
  return telAnchorOk(fd, cached.headOffset, a.head)
    && telAnchorOk(fd, a.q1Off, a.q1)
    && telAnchorOk(fd, a.midOff, a.mid)
    && telAnchorOk(fd, a.q3Off, a.q3)
    && telAnchorOk(fd, cached.offset - a.tail.length, a.tail);
}
const ipBtn = (label, cmd, extra = {}, type = 'default') => ({ label, type, value: { cmd, ...extra, inplace: true } }), NAV_BTNS = [ipBtn('🧩 命令菜单', 'skills_menu'), ipBtn('⬅️ 返回面板', 'panel')];
const truncateText = (t, max = 280) => { const c = String(t || '').replace(/\s+/g, ' ').trim(); return !c ? '' : truncateSafe(c, max); };
const getBrainDir = (cid) => (isSafeCliConversationId(cid) ? path.join(getGeminiRoot(), 'antigravity-cli', 'brain', cid) : '');

export function parseMaybeJson(val) { if (typeof val !== 'string') return val; const t = val.trim(); if (t && ('"{['.includes(t[0]) || t === 'true' || t === 'false' || t === 'null' || /^-?\d+(?:\.\d+)?$/.test(t))) { try { return JSON.parse(t); } catch {} } return val; }
const getRawArgsObj = (raw) => { const p = parseMaybeJson(raw); return p && typeof p === 'object' && !Array.isArray(p) ? p : {}; }, argVal = (args, k) => parseMaybeJson(args[k]);

export function readSwarmPlanJson(cid) {
  const dir = getBrainDir(cid), p = dir ? readJsonSafe(path.join(dir, '.system_generated', 'swarm', 'plan.json'), null) : null;
  return p && typeof p === 'object' ? { goal: p.goal && typeof p.goal === 'object' ? p.goal : null, tasks: p.tasks && typeof p.tasks === 'object' ? p.tasks : {}, threads: Array.isArray(p.threads) ? p.threads : [] } : null;
}

function queryChildConversationsInternal(conversationId, maxDepth = 3) {
  if (!isSafeCliConversationId(conversationId)) return [];
  const dbPath = path.join(getGeminiRoot(), 'antigravity-cli', 'conversation_summaries.db'), stamp = getDbStamp(dbPath); if (!stamp) return [];
  const hops = Math.max(1, Math.min(5, Number(maxDepth) || 3)), key = `${dbPath}:${conversationId}:${hops}`, cached = childDbCache.get(key);
  if (cached && cached.stamp === stamp) return cached.rows;
  let pooled = null;
  try {
    pooled = getPooledDb(dbPath, 1000, stamp); if (!pooled) return [];
    const db = pooled.db;
    if (!pooled.childMeta || pooled.childMeta.stamp !== pooled.stamp) {
      const cols = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map((c) => String(c.name || '').trim())), hasParents = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'conversation_parents'").get());
      if (!cols.has('parent_conversation_id') && !hasParents) pooled.childMeta = { stamp: pooled.stamp, supported: false };
      else {
        const co = (c, d) => (cols.has(c) ? c : `${d} AS ${c}`), fields = ['conversation_id', co('title', "''"), co('preview', "''"), co('step_count', '0'), co('last_modified_time', "''"), co('status', "''"), co('agent_name', "''"), co('killed', '0'), co('not_fully_idle', '0')];
        const where = [...(cols.has('parent_conversation_id') ? ['parent_conversation_id = ?'] : []), ...(hasParents ? ['conversation_id IN (SELECT conversation_id FROM conversation_parents WHERE parent_id = ?)'] : [])];
        pooled.childMeta = { stamp: pooled.stamp, supported: true, stmt: db.prepare(`SELECT ${fields.join(', ')} FROM conversation_summaries WHERE ${where.join(' OR ')} ${cols.has('last_modified_time') ? 'ORDER BY last_modified_time DESC' : ''} LIMIT 30`), whereCount: where.length };
      }
    }
    if (!pooled.childMeta.supported) return [];
    const { stmt, whereCount } = pooled.childMeta, visited = new Set([conversationId]), results = [];
    for (let depth = 1, frontier = [conversationId]; depth <= hops && frontier.length && results.length < 30; depth += 1) {
      const next = [];
      for (const pid of frontier) {
        for (const r of stmt.all(...(whereCount === 2 ? [pid, pid] : [pid]))) {
          const cid = String(r.conversation_id || '').trim(); if (!cid || visited.has(cid)) continue;
          visited.add(cid); next.push(cid);
          results.push({ id: cid, name: String(r.agent_name || r.title || cid).trim(), title: String(r.title || '').trim(), preview: String(r.preview || '').trim(), stepCount: Number(r.step_count || 0), lastModifiedTime: String(r.last_modified_time || ''), status: String(r.status || '').trim(), killed: Boolean(r.killed), notFullyIdle: Boolean(r.not_fully_idle), depth });
          if (results.length >= 30) break;
        }
        if (results.length >= 30) break;
      }
      frontier = next;
    }
    if (childDbCache.size > 64) childDbCache.clear(); childDbCache.set(key, { stamp, rows: results });
    return results;
  } catch { return []; } finally { releasePooled(pooled); }
}

export const queryChildConversationsFromDb = (cid, { maxDepth = 3 } = {}) => queryChildConversationsInternal(cid, maxDepth).map((r) => ({ ...r }));
export const hasRunningChildSubagents = (cid) => queryChildConversationsInternal(cid, 3).some((c) => !c.killed && (c.notFullyIdle || /running|active|progress/i.test(c.status)));

const compactPath = (raw) => { const p = String(raw || '').trim().replace(/^"|"$/g, '').replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean); return p.length >= 2 ? `${p.at(-2)}/${p.at(-1)}` : p[0] || String(raw || '').trim(); };
const createEmptyAcc = () => ({ steps: [], swarmTitle: '', workerMap: new Map(), schedules: [], recentTools: [], pendingToolBatch: [], latestPlanPrompt: '', latestPlanContent: '', planSummary: '', inPlanContext: false, hasAsyncActivity: false, lastEntryAtMs: 0, lastToolName: '', lastToolSummary: '', lastStepIndex: 0, lastContextTokens: 0, lastModel: '' });

function applyTranscriptLines(acc, lines) {
  let planChanged = false;
  for (const line of lines) {
    if (!line) continue; let e; try { e = JSON.parse(line); } catch { continue; } if (!e || typeof e !== 'object') continue;
    const tu = String(e.type || '').toUpperCase(), hasTools = Array.isArray(e.tool_calls) && e.tool_calls.length > 0;
    if (tu === 'USER_INPUT' || e.source === 'USER_EXPLICIT' || tu === 'PLANNER_RESPONSE' || e.source === 'MODEL' || hasTools) { for (const p of acc.pendingToolBatch) if (!p.daemon) p.done = true; acc.pendingToolBatch = []; }
    const cMs = e.created_at ? Date.parse(e.created_at) : 0, stepNum = Number(e.step_index), stepCtx = (Number(e.input_tokens) || 0) + (Number(e.cache_read_tokens) || 0);
    if (Number.isFinite(cMs) && cMs > acc.lastEntryAtMs) acc.lastEntryAtMs = cMs;
    if (Number.isFinite(stepNum) && stepNum > acc.lastStepIndex) acc.lastStepIndex = stepNum;
    if (stepCtx > 0) acc.lastContextTokens = stepCtx;
    if (typeof e.model === 'string' && e.model.trim()) acc.lastModel = e.model.trim();
    if (e.type === 'USER_INPUT' || e.source === 'USER_EXPLICIT') {
      const s = String(e.content || '').trim(), u = (s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i)?.[1] || s).trim();
      if (/^\/(?:teamwork|swarm|schedule|goal)\b/i.test(u)) acc.hasAsyncActivity = true;
      if (/^\/(?:plan|grill-me)\b/i.test(u)) { acc.inPlanContext = true; acc.latestPlanPrompt = u; planChanged = true; } else acc.inPlanContext = false;
    }
    if ((e.type === 'PLANNER_RESPONSE' || e.source === 'MODEL') && typeof e.content === 'string' && e.content.trim() && acc.inPlanContext) { acc.latestPlanContent = e.content.trim(); planChanged = true; }
    if (tu === 'GENERIC' && acc.pendingToolBatch.length) {
      const m = acc.pendingToolBatch.shift(), st = String(e.status || '').trim().toUpperCase();
      if (st === 'RUNNING' || m.daemon) { m.daemon = true; m.done = false; } else { m.done = true; m.failed = st === 'ERROR' || st === 'FAILED'; }
      if (m.toolName === 'schedule' && acc.schedules.length) {
        const tm = String(e.content || '').match(/task id:\s*([^\s\r\n]+)/i);
        if (tm?.[1]) acc.schedules[acc.schedules.length - 1].taskId = tm[1].trim();
      }
    }
    if (!hasTools) continue;
    for (const tc of e.tool_calls) {
      const name = String(tc?.name || '').trim(), args = getRawArgsObj(tc?.args);
      if (name) {
        acc.lastToolName = name; const pArg = args.Path || args.TargetFile || args.path;
        let mcpSummary = '';
        if (name === 'call_mcp_tool' && (args.ServerName || args.ToolName)) {
          const target = [argVal(args, 'ServerName'), argVal(args, 'ToolName')].filter((v) => v && typeof v !== 'object').join(':');
          const inner = argVal(args, 'Arguments');
          const hint = inner && typeof inner === 'object' ? (inner.toolSummary || inner.app || inner.action || inner.query || '') : '';
          mcpSummary = hint && typeof hint !== 'object' ? `${target} (${hint})` : target;
        }
        const rawSum = mcpSummary || (typeof args.toolSummary === 'string' ? args.toolSummary : '') || (typeof pArg === 'string' ? compactPath(pArg) : '') || (typeof args.CommandLine === 'string' ? args.CommandLine : '') || (typeof args.ToolName === 'string' ? args.ToolName : '');
        acc.lastToolSummary = truncateText(rawSum, 48);
        if (name !== 'update_steps') { const isD = argVal(args, 'IsDaemon'), isD2 = argVal(args, 'isDaemon'), rec = { stepIndex: Number.isFinite(stepNum) && stepNum > 0 ? stepNum : 0, toolName: name, summary: acc.lastToolSummary, done: false, failed: false, daemon: isD === true || String(isD || '').trim().toLowerCase() === 'true' || isD2 === true }; acc.recentTools.push(rec); if (acc.recentTools.length > 12) acc.recentTools.shift(); acc.pendingToolBatch.push(rec); }
      }
      if (ASYNC_TOOLS.has(name)) acc.hasAsyncActivity = true;
      if (name === 'update_steps') { const steps = argVal(args, 'steps'); if (Array.isArray(steps)) acc.steps = steps.filter((s) => s?.title).map((s) => ({ title: String(s.title).trim(), status: String(s.status || 'pending').trim().toLowerCase() })); }
      else if (name === 'swarm') {
        const act = String(argVal(args, 'action') || '').trim().toLowerCase(), w = String(argVal(args, 'name') || '').trim();
        if (act === 'title' && args.title) acc.swarmTitle = String(argVal(args, 'title')).trim();
        else if (act === 'add' && w) acc.workerMap.set(w, { name: w, model: args.model ? String(argVal(args, 'model')).trim() : '', brief: args.brief ? truncateText(argVal(args, 'brief'), 120) : '', status: 'active', source: 'swarm' });
        else if (w && (act === 'model' || act === 'kill')) { const ex = acc.workerMap.get(w) || { name: w, source: 'swarm', status: 'active' }; if (act === 'model' && args.model) ex.model = String(argVal(args, 'model')).trim(); if (act === 'kill') ex.status = 'killed'; acc.workerMap.set(w, ex); }
      } else if (name === 'invoke_subagent') {
        const subs = argVal(args, 'Subagents');
        for (const it of Array.isArray(subs) ? subs : [args]) { if (!it || typeof it !== 'object') continue; const w = String(parseMaybeJson(it.Role) || parseMaybeJson(it.TypeName) || 'subagent').trim(), rm = String(parseMaybeJson(it.Model) || '').trim(), pv = parseMaybeJson(it.Prompt); acc.workerMap.set(`sub:${w}:${acc.workerMap.size + 1}`, { name: w, model: rm && rm !== 'inherit' ? rm : '', brief: pv ? truncateText(pv, 120) : '', status: 'invoked', source: 'subagent' }); }
      } else if (name === 'manage_subagents' && String(argVal(args, 'Action') || '').trim().toLowerCase() === 'kill_all') { for (const w of acc.workerMap.values()) if (w.source === 'subagent') w.status = 'killed'; }
      else if (name === 'schedule') { const cron = args.CronExpression ? String(argVal(args, 'CronExpression')).trim() : ''; acc.schedules.push({ kind: cron ? 'cron' : 'timer', cronExpression: cron, durationSeconds: Number(argVal(args, 'DurationSeconds') || 0), isDaemon: Boolean(argVal(args, 'IsDaemon')), maxIterations: Number(argVal(args, 'MaxIterations') || 0), prompt: args.Prompt ? truncateText(argVal(args, 'Prompt'), 100) : '', createdAt: e.created_at || '', createdAtMs: Number.isFinite(cMs) ? cMs : 0, stepIndex: Number.isFinite(stepNum) && stepNum > 0 ? stepNum : 0, taskId: '', cancelled: false }); }
      else if (name === 'manage_task' && String(argVal(args, 'Action') || '').trim().toLowerCase() === 'kill') {
        const killId = String(argVal(args, 'TaskId') || '').trim();
        const exact = killId ? acc.schedules.findLast((s) => !s.cancelled && s.taskId && (s.taskId === killId || s.taskId.endsWith(`/${killId}`))) : null;
        if (exact) exact.cancelled = true;
        else {
          const km = killId.match(/(?:^|\/)task-(\d+)$/i), kStep = km ? Number(km[1]) : 0;
          const byStep = kStep > 0 ? acc.schedules.findLast((s) => !s.cancelled && s.stepIndex > 0 && (s.stepIndex === kStep || s.stepIndex + 1 === kStep)) : null;
          if (byStep) byStep.cancelled = true;
          else if (!kStep) { for (let i = acc.schedules.length - 1; i >= 0; i -= 1) if (!acc.schedules[i].cancelled) { acc.schedules[i].cancelled = true; break; } }
        }
      }
      else if (name === 'exit_plan_mode' && args.plan) { acc.latestPlanContent = String(argVal(args, 'plan')).trim(); planChanged = true; }
    }
  }
  if (planChanged) acc.planSummary = acc.latestPlanContent ? truncateText(acc.latestPlanContent, 320) : acc.latestPlanPrompt ? `最近规划请求：${truncateText(acc.latestPlanPrompt, 160)}` : '';
}

const finalizeTelemetry = (acc, mtimeMs, now) => {
  const stepsLen = acc.steps.length, steps = stepsLen ? new Array(stepsLen) : [];
  for (let i = 0; i < stepsLen; i += 1) steps[i] = { ...acc.steps[i] };
  const rtLen = acc.recentTools.length, rtStart = rtLen > 6 ? rtLen - 6 : 0, recentTools = rtLen ? new Array(rtLen - rtStart) : [];
  for (let i = rtStart; i < rtLen; i += 1) recentTools[i - rtStart] = { ...acc.recentTools[i] };
  return {
    steps, swarmTitle: acc.swarmTitle, transcriptWorkers: acc.workerMap.size ? [...acc.workerMap.values()].map((w) => ({ ...w })) : [],
    schedules: acc.schedules.length ? acc.schedules.slice(-8).map(({ createdAtMs, ...s }) => ({ ...s, elapsed: !s.cronExpression && s.durationSeconds > 0 && createdAtMs > 0 ? now - createdAtMs >= s.durationSeconds * 1000 : false })) : [],
    planSummary: acc.planSummary,
    hasAsyncActivity: acc.hasAsyncActivity, lastEntryAtMs: acc.lastEntryAtMs || Math.round(mtimeMs || 0), lastToolName: acc.lastToolName, lastToolSummary: acc.lastToolSummary, lastStepIndex: acc.lastStepIndex, lastContextTokens: acc.lastContextTokens, lastModel: acc.lastModel || '', recentTools,
  };
};

function consumeBuf(acc, buf, baseOffset) {
  if (!buf?.length) return baseOffset;
  const lastNl = buf.lastIndexOf(0x0a); let offset = baseOffset;
  if (lastNl >= 0) { applyTranscriptLines(acc, buf.subarray(0, lastNl).toString('utf8').split(/\r?\n/)); offset = baseOffset + lastNl + 1; }
  const rem = lastNl >= 0 ? buf.subarray(lastNl + 1) : buf;
  if (rem.length) { const t = rem.toString('utf8').trim(); if (!t) offset = baseOffset + buf.length; else try { const p = JSON.parse(t); if (p && typeof p === 'object') { applyTranscriptLines(acc, [t]); offset = baseOffset + buf.length; } } catch {} }
  return offset;
}

export function readTranscriptCommandTelemetry(conversationId, { maxTailBytes = 1024 * 1024, now = Date.now() } = {}) {
  const empty = { steps: [], swarmTitle: '', transcriptWorkers: [], schedules: [], planSummary: '', hasAsyncActivity: false, lastEntryAtMs: 0, lastToolName: '', lastToolSummary: '', lastStepIndex: 0, lastContextTokens: 0, lastModel: '', recentTools: [] };
  const brainDir = getBrainDir(conversationId); if (!brainDir) return empty;
  const tp = path.join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
  let stat = null; try { stat = fs.statSync(tp, { throwIfNoEntry: false }); } catch { return empty; }
  if (!stat) return empty;
  const mtimeMs = stat.mtimeMs, ctimeMs = stat.ctimeMs, size = stat.size, cap = Math.max(UNIFIED_TELEMETRY_CAP, Number(maxTailBytes) || UNIFIED_TELEMETRY_CAP);
  const nowMs = Date.now();
  const cached = telemetryCache.get(tp), canReuse = Boolean(cached && cached.ino === stat.ino && (cached.cap >= cap || size <= cached.cap));
  if (canReuse && cached.size === size && cached.mtimeMs === mtimeMs && cached.ctimeMs === ctimeMs && (nowMs - ctimeMs > 50 || size === 0)) {
    return finalizeTelemetry(cached.acc, mtimeMs, now);
  }
  let fd = null;
  try {
    fd = fs.openSync(tp, 'r');
    if (canReuse && cached.size === size && cached.mtimeMs === mtimeMs && cached.ctimeMs === ctimeMs && verifyTelemetryPrefix(fd, cached)) {
      return finalizeTelemetry(cached.acc, mtimeMs, now);
    }
    let acc, nextOffset = size, effCap = cap, headOffset = 0, usedIncremental = false;
    if (canReuse && size > cached.size && size >= cached.offset && size - cached.offset <= 512 * 1024 && verifyTelemetryPrefix(fd, cached)) {
      usedIncremental = true;
      acc = cached.acc;
      effCap = Math.max(cached.cap || 0, cap);
      headOffset = cached.headOffset;
      nextOffset = size === cached.offset ? cached.offset : consumeBuf(acc, readFileSliceSync(fd, cached.offset, size - cached.offset), cached.offset);
    }
    if (!usedIncremental) {
      acc = createEmptyAcc();
      if (size > 0) {
        const ts = Math.max(0, size - cap), rb = readFileSliceSync(fd, ts, size - ts);
        let bo = ts, sb = rb;
        if (ts > 0) { const nl = sb.indexOf(0x0a); if (nl >= 0) { bo += nl + 1; sb = sb.subarray(nl + 1); } else { bo += sb.length; sb = Buffer.alloc(0); } }
        headOffset = bo;
        nextOffset = consumeBuf(acc, sb, bo);
      } else { headOffset = 0; nextOffset = 0; }
    }
    const span = Math.max(0, nextOffset - headOffset);
    let prefixHash = '', anchors = null;
    if (span > 0 && span <= TEL_SMALL_HASH_MAX) {
      prefixHash = telHashRange(fd, headOffset, span);
    } else if (span > TEL_SMALL_HASH_MAX) {
      const q1Off = headOffset + (span >> 2), midOff = headOffset + (span >> 1), q3Off = headOffset + ((span * 3) >> 2);
      const tailLen = Math.min(TEL_SAMPLE_BYTES, span);
      anchors = {
        head: readFileSliceSync(fd, headOffset, Math.min(TEL_SAMPLE_BYTES, span)),
        q1Off, q1: readFileSliceSync(fd, q1Off, Math.min(TEL_SAMPLE_BYTES, nextOffset - q1Off)),
        midOff, mid: readFileSliceSync(fd, midOff, Math.min(TEL_SAMPLE_BYTES, nextOffset - midOff)),
        q3Off, q3: readFileSliceSync(fd, q3Off, Math.min(TEL_SAMPLE_BYTES, nextOffset - q3Off)),
        tail: readFileSliceSync(fd, nextOffset - tailLen, tailLen),
      };
    }
    setBounded(telemetryCache, tp, { ino: stat.ino, size, offset: nextOffset, mtimeMs, ctimeMs, cap: effCap, headOffset, prefixHash, anchors, acc }, 64);
    return finalizeTelemetry(acc, mtimeMs, now);
  } catch { return empty; } finally { if (fd !== null) try { fs.closeSync(fd); } catch {} }
}

export const hasAsyncSessionActivity = (cid) => isSafeCliConversationId(cid) && (hasRunningChildSubagents(cid) || readTranscriptCommandTelemetry(cid, { maxTailBytes: UNIFIED_TELEMETRY_CAP }).schedules.some((s) => !s.cancelled && !s.elapsed));
export function pickActivePendingSchedule(schedules, now = Date.now()) {
  if (!Array.isArray(schedules)) return null;
  for (let i = schedules.length - 1; i >= 0; i -= 1) {
    const s = schedules[i]; if (!s || s.cancelled || s.elapsed) continue;
    let remainingSeconds = 0; if (s.kind === 'timer' && s.durationSeconds > 0 && s.createdAt) { const ms = Date.parse(s.createdAt); if (Number.isFinite(ms)) remainingSeconds = Math.max(1, Math.ceil((ms + s.durationSeconds * 1000 - now) / 1000)); }
    return { ...s, remainingSeconds };
  }
  return null;
}
export const getActivePendingSchedule = (cid, { now = Date.now() } = {}) => isSafeCliConversationId(cid) ? pickActivePendingSchedule(readTranscriptCommandTelemetry(cid, { maxTailBytes: UNIFIED_TELEMETRY_CAP, now }).schedules, now) : null;

export function collectRunningTasksSnapshot({ activeRuns = null, sessionPool = null, state = null, now = Date.now() } = {}) {
  const poolByKey = new Map((sessionPool?.listSessions?.() || []).filter((i) => i?.runKey).map((i) => [i.runKey, i])), items = [];
  for (const runKey of new Set([...(activeRuns instanceof Map ? activeRuns.keys() : []), ...poolByKey.keys()])) {
    const run = activeRuns instanceof Map ? activeRuns.get(runKey) || null : null, pool = poolByKey.get(runKey) || null, chatInfo = state?.chats?.[runKey] || null;
    const conversationId = String(run?.conversationId || pool?.conversationId || chatInfo?.conversationId || '').trim(), cwd = String(run?.cwd || pool?.cwd || chatInfo?.cwd || '').trim();
    const tel = conversationId ? readTranscriptCommandTelemetry(conversationId, { maxTailBytes: UNIFIED_TELEMETRY_CAP, now }) : { steps: [], schedules: [], lastEntryAtMs: 0, lastToolName: '', lastToolSummary: '', lastStepIndex: 0, lastContextTokens: 0 };
    const pendingSchedule = conversationId ? pickActivePendingSchedule(tel.schedules, now) : null, runningSubagents = conversationId ? hasRunningChildSubagents(conversationId) : false;
    const isActiveRun = Boolean(run), isAborting = Boolean(run?.controller?.signal?.aborted), isAsyncActive = Boolean(pool?.asyncActive), startedAt = Number(run?.startedAt || pool?.startedAt || now) || now;
    const lastActivityAt = Math.max(Number(run?.lastEventAt || 0), Number(pool?.lastActiveAt || 0), Number(tel.lastEntryAtMs || 0), startedAt), silentSec = Math.max(0, Math.floor((now - lastActivityAt) / 1000));
    const tHint = tel.lastToolName ? `🔧 ${tel.lastToolName}${tel.lastToolSummary ? ` · ${tel.lastToolSummary}` : ''}` : '', activityHint = String(tel.lastEntryAtMs > Number(run?.lastEventAt || 0) + 2000 && tel.lastToolName ? tHint : (run?.lastActivityLabel || tHint)).trim();
    const steps = tel.steps || [], inProg = steps.find((s) => s.status === 'in_progress'), stepSummary = steps.length ? `${steps.filter((s) => s.status === 'done').length}/${steps.length}${inProg ? ` · ${safeSliceUtf16(inProg.title, 0, 36)}` : ''}` : '';
    let statusLabel = '', suspectedStuck = false;
    if (isAborting) statusLabel = '🛑 正在中止...';
    else if (!isActiveRun && !isAsyncActive && pendingSchedule) statusLabel = pendingSchedule.kind === 'timer' && pendingSchedule.remainingSeconds > 0 ? `⏰ 等待定时器（约 ${formatCompactDuration(pendingSchedule.remainingSeconds)} 后继续）` : `⏰ 定时任务保活中${pendingSchedule.cronExpression ? `（${pendingSchedule.cronExpression}）` : ''}`;
    else if (!isActiveRun && !isAsyncActive && runningSubagents) statusLabel = '🐝 等待后台子代理汇报';
    else if (!isActiveRun && !isAsyncActive) statusLabel = `🟢 后台保活待命（${formatCompactDuration(silentSec)} 前活跃）`;
    else if (silentSec >= 180) { statusLabel = `⚠️ 已静默 ${formatCompactDuration(silentSec)}（疑似卡住或超长推理）`; suspectedStuck = true; }
    else statusLabel = `${silentSec >= 20 ? '🧠 思考/等待中' : '🟢 活跃推进中'}（${formatCompactDuration(silentSec)} 前${activityHint ? `：${activityHint}` : ''}）`;
    items.push({ runKey, conversationId, cwd, pid: Number(pool?.pid || 0), promptPreview: String(run?.promptPreview || '').trim(), isActiveRun, isAborting, isAsyncActive, isParked: Boolean(pool), startedAt, elapsedSec: Math.max(0, Math.floor((now - startedAt) / 1000)), lastActivityAt, silentSec, activityHint, stepSummary, lastStepIndex: Number(tel.lastStepIndex || 0), contextTokens: Number(tel.lastContextTokens || 0), pendingSchedule, runningSubagents, statusLabel, suspectedStuck, priority: isActiveRun || isAsyncActive ? 0 : (pendingSchedule || runningSubagents) ? 1 : 2 });
  }
  return items.sort((a, b) => (a.priority - b.priority) || (a.startedAt - b.startedAt));
}

const formatShortTime = (raw) => { const t = String(raw || '').trim(), ms = t ? Date.parse(t.includes('T') ? t : t.replace(' ', 'T')) : NaN; if (!Number.isFinite(ms)) return ''; const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };

export function inspectCommandBoardTelemetry(conversationId, { now = Date.now() } = {}) {
  if (!isSafeCliConversationId(conversationId)) return { steps: [], swarm: { title: '', goal: null, threads: [], workers: [] }, schedules: [], planSummary: '' };
  const planJson = readSwarmPlanJson(conversationId), dbChildren = queryChildConversationsInternal(conversationId), tr = readTranscriptCommandTelemetry(conversationId, { now });
  const merged = new Map(tr.transcriptWorkers.map((tw) => [tw.name.toLowerCase(), { ...tw }]));
  for (const [taskName, desc] of Object.entries(planJson?.tasks || {})) { const k = taskName.toLowerCase(), ex = merged.get(k) || { name: taskName, source: 'swarm', status: 'active' }; ex.brief = String(desc || ex.brief || '').trim(); merged.set(k, ex); }
  const claimed = new Set();
  for (const ch of dbChildren) {
    const k = ch.name.toLowerCase(), ex = k && !claimed.has(k) ? merged.get(k) : null, rt = String(ch.lastModifiedTime || '').trim(), modMs = rt ? Date.parse(rt.includes('T') ? rt : rt.replace(' ', 'T')) : 0;
    const status = ch.killed ? 'killed' : (ch.notFullyIdle || /running|active|progress/i.test(ch.status) || (Number.isFinite(modMs) && modMs > 0 && now - modMs <= 90_000)) ? 'working' : 'done';
    if (ex) { claimed.add(k); Object.assign(ex, { id: ch.id, status, stepCount: ch.stepCount, lastModifiedTime: ch.lastModifiedTime }); if (!ex.brief && ch.preview) ex.brief = truncateText(ch.preview, 100); }
    else merged.set(`db:${ch.id}`, { id: ch.id, name: ch.name || ch.id.slice(0, 8), model: '', brief: truncateText(ch.title || ch.preview, 100), status, stepCount: ch.stepCount, lastModifiedTime: ch.lastModifiedTime, source: 'db' });
  }
  return { steps: tr.steps, swarm: { title: tr.swarmTitle || planJson?.goal?.title || '', goal: planJson?.goal || null, threads: planJson?.threads || [], workers: [...merged.values()] }, schedules: tr.schedules, planSummary: tr.planSummary };
}

const STEP_ICON = { done: '✅', in_progress: '⏳', failed: '❌', skipped: '⏭️' }, WORKER_BADGE = { working: '⏳ 运行中', active: '⏳ 运行中', invoked: '⏳ 运行中', done: '✅ 已完成', killed: '🛑 已终止' };
const stepLines = (steps) => !steps?.length ? [] : ['', `**📋 当前进度清单（${steps.filter((s) => s.status === 'done').length}/${steps.length}）：**`, ...steps.slice(0, 12).map((s) => `- ${STEP_ICON[s.status] || '⬜'} ${sanitizeForFeishuMarkdown(s.title)}`)];

export function buildGoalBoardCard({ chatState, config, isRunning = false, telemetry = null } = {}) {
  const timeoutSec = resolveEffectiveTimeoutSeconds(chatState, config), mode = chatState?.mode || config?.agy?.defaultMode || 'auto', resumeMode = config?.agy?.defaultMode && config.agy.defaultMode !== 'plan' ? config.agy.defaultMode : 'auto', guardOn = resolveRiskyApprovalEnabled(config);
  const goalArmed = getActivePendingCommand(chatState)?.prefix === '/goal', data = telemetry || inspectCommandBoardTelemetry(chatState?.conversationId);
  return buildSectionedCard({
    title: '🎯 /goal 长目标启动与进度看板', template: goalArmed || isRunning ? 'wathet' : 'blue',
    markdown: [`- **本轮策略**：${mode === 'plan' ? '⚠️ 当前为 `plan` 只读模式（发 `/goal` 自动不限时，但不会越过只读模式，请先切出只读）' : '✅ 发 `/goal` 本轮自动 **不限时 + `full` 全权**（不改写后续普通对话设置）'}`, `- **高危命令审批**：${guardOn ? '🛡️ 已开启（拦截 `rm -rf` / 强推 / 敏感目录写入）' : '⚪ 已关闭（高危命令不再拦截，请谨慎无人值守）'}`, `- **会话默认**：模式 \`${mode}\` · 超时 \`${formatTimeoutLabel(timeoutSec)}\``, `- **运行状态**：${isRunning ? '⏳ 任务执行中' : '🟢 空闲'}${chatState?.conversationId ? ` · 会话 \`${chatState.conversationId.slice(0, 8)}\`` : ''}`, goalArmed ? '- **已预选命令**：🎯 `/goal`（下条消息直接发目标描述即可启动）' : '- **快速启动**：点下方「🎯 预选 /goal」或直接发送 `/goal 你的目标`', ...stepLines(data.steps)].join('\n'),
    sections: [{ title: '🚀 启动与安全开关', divider: true, rows: [[ipBtn(goalArmed ? '✅ 已预选 /goal' : '🎯 预选 /goal', 'board_arm_cmd', { arg: '/goal', board: 'goal' }, 'primary'), ...(mode === 'plan' ? [ipBtn('🤖 切出只读模式', 'board_set_mode', { arg: resumeMode, board: 'goal' })] : []), ipBtn(guardOn ? '🛡️ 高危审批:开' : '⚪ 高危审批:关', 'guard_toggle', { board: 'goal' }, guardOn ? 'default' : 'danger'), ...(goalArmed ? [ipBtn('❌ 取消预选', 'board_arm_cmd', { arg: '/goal', board: 'goal' })] : [])]] }, { title: '📡 进度与导航', divider: true, rows: [[ipBtn('🔄 刷新进度', 'cmd_board', { board: 'goal' }), ...(isRunning ? [ipBtn('🛑 立即中止', 'stop', {}, 'danger')] : []), ...NAV_BTNS]] }],
    footer: '发 /goal <目标> 自动不限时+全权 · 需放开或开启高危审批可点上方按钮一键切换',
  });
}

export function buildSwarmBoardCard({ chatState, isRunning = false, threadRootId = '', keepAliveActive = false, telemetry = null } = {}) {
  const convId = chatState?.conversationId || '', ap = getActivePendingCommand(chatState), sArmed = ap?.prefix === '/swarm', tArmed = ap?.prefix === '/teamwork', { swarm } = telemetry || inspectCommandBoardTelemetry(convId), hasAct = swarm.workers.length > 0 || keepAliveActive || isRunning;
  return buildSectionedCard({
    title: '🐝 多 Agent / Swarm 协同看板', template: isRunning || swarm.workers.length ? 'wathet' : 'blue',
    markdown: [threadRootId ? `- **隔离模式**：🧵 当前在独立话题楼（\`${threadRootId.slice(0, 12)}\`），适合独立调度多 Agent 协同` : '- **建议用法**：在飞书「话题群」单开一个话题楼发起 `/swarm` / `/teamwork`，输出不会刷屏主群', `- **保活状态**：${keepAliveActive ? '🟢 后台常驻保活中（子代理可随时异步回信推飞书）' : '⚪ 当前未保活（下条协作消息将自动开启保活）'}`, `- **当前状态**：${isRunning ? '⏳ 协同任务执行中' : '🟢 空闲'}${convId ? ` · 会话 \`${convId.slice(0, 8)}\`` : ''}`, ...(swarm.title || swarm.goal?.title ? [`- **协同主题**：${sanitizeForFeishuMarkdown(swarm.title || swarm.goal.title)}`] : []), ...(swarm.goal?.line ? [`- **总目标**：${sanitizeForFeishuMarkdown(swarm.goal.line)}`] : []), ...(swarm.workers.length ? ['', `**🐝 成员状态清单（${swarm.workers.length} 个）：**`, ...swarm.workers.slice(0, 12).map((w) => { const t = formatShortTime(w.lastModifiedTime); return `- **${sanitizeForFeishuMarkdown(w.name)}**${w.id ? ` \`${sanitizeForFeishuMarkdown(w.id.slice(0, 8))}\`` : ''}（${WORKER_BADGE[w.status] || `🔹 ${w.status || '未知'}`}${w.model ? ` · \`${sanitizeForFeishuMarkdown(w.model)}\`` : ''}${w.stepCount > 0 ? ` · ${w.stepCount}步` : ''}${t ? ` · ${t}` : ''}）${w.brief ? ` — ${sanitizeForFeishuMarkdown(w.brief)}` : ''}`; })] : ['', '_（当前会话暂未捕获到 Swarm / 子 Agent 记录；点下方 `/swarm` 或 `/teamwork` 即可发任务启动协同。）_'])].join('\n'),
    sections: [{ title: '🐝 发起协同（点选预填前缀）', divider: true, rows: [[ipBtn(sArmed ? '✅ /swarm' : '🐝 /swarm', 'board_arm_cmd', { arg: '/swarm', board: 'swarm' }, sArmed ? 'primary' : 'default'), ipBtn(tArmed ? '✅ /teamwork' : '🤝 /teamwork', 'board_arm_cmd', { arg: '/teamwork', board: 'swarm' }, tArmed ? 'primary' : 'default'), ...(sArmed || tArmed ? [ipBtn('❌ 取消预选', 'board_arm_cmd', { arg: ap.prefix, board: 'swarm' }, 'danger')] : [])]] }, { title: '📡 协同监控', divider: true, rows: chunkButtons([ipBtn('🔄 刷新成员状态', 'cmd_board', { board: 'swarm' }), ...(convId && hasAct ? [{ label: '📊 汇总实时进展', type: 'default', value: { cmd: 'board_quick_prompt', preset: 'swarm_status' } }] : []), ...(keepAliveActive ? [ipBtn('🔌 释放保活', 'stop_keepalive', { board: 'swarm' }, 'danger')] : []), ...(isRunning ? [ipBtn('🛑 中止任务', 'stop', {}, 'danger')] : []), ...NAV_BTNS], 3) }],
    footer: '发 /swarm 或 /teamwork（不带内容）可随时打开本看板',
  });
}

export function buildScheduleBoardCard({ chatState, isRunning = false, telemetry = null } = {}) {
  const convId = chatState?.conversationId || '', ap = getActivePendingCommand(chatState), armed = ap?.prefix === '/schedule', data = telemetry || inspectCommandBoardTelemetry(convId);
  const tplBtns = [...Object.entries(SCHEDULE_PRESET_TEMPLATES).map(([preset, info]) => ipBtn(armed && ap?.template === info.template ? `✅ ${info.label}` : info.label, 'schedule_arm_template', { preset }, armed && ap?.template === info.template ? 'primary' : 'default')), ipBtn(armed && !ap?.template ? '✅ 自由 /schedule' : '⏰ 自由 /schedule', 'board_arm_cmd', { arg: '/schedule', board: 'schedule' }, armed && !ap?.template ? 'primary' : 'default')];
  const mgmtBtns = [ipBtn('🔄 刷新看板', 'cmd_board', { board: 'schedule' }), ...(convId ? [{ label: '📋 查询实时任务', type: 'default', value: { cmd: 'board_quick_prompt', preset: 'schedule_list' } }, ...(data.schedules.some((i) => !i.cancelled && !i.elapsed) ? [{ label: '🧹 取消全部定时', type: 'danger', value: { cmd: 'board_quick_prompt', preset: 'schedule_cancel_all' } }] : [])] : []), ...NAV_BTNS];
  return buildSectionedCard({
    title: '⏰ 定时任务与调度看板 (/schedule)', template: armed ? 'wathet' : 'blue',
    markdown: [`- **当前会话**：${convId ? `\`${convId.slice(0, 8)}\`` : '（未开始，下条消息新建）'}${isRunning ? ' · ⏳ 任务运行中' : ''}`, armed ? `- **已预选模板**：⏰ \`/schedule${sanitizeForFeishuMarkdown(ap.template ? ` ${ap.template}` : '')}\`（直接发提醒/任务内容即可）` : '- **快捷创建**：点下方常用定时模板，直接发送要定时执行的内容即可', ...(data.schedules.length ? ['', `**📅 本会话已捕获定时记录（最近 ${data.schedules.length} 条）：**`, ...data.schedules.map((it) => `- ${it.cancelled ? '🛑 已取消' : it.elapsed ? '✅ 已触发' : '🟢 待触发/运行中'} · ${it.cronExpression ? `cron \`${it.cronExpression}\`${it.isDaemon ? ' (Daemon)' : ''}` : `单次 \`${formatCompactDuration(it.durationSeconds)}\``}${it.prompt ? ` — ${sanitizeForFeishuMarkdown(it.prompt)}` : ''}`)] : ['', '_（暂未在本会话记录中发现定时任务；也可点下方「📋 查询实时任务」让当前会话核对后台调度器。）_'])].join('\n'),
    sections: [{ title: '⚡ 快捷定时模板（点选后直接发提醒/任务内容）', divider: true, rows: chunkButtons(tplBtns, 3) }, { title: '📋 定时任务管理', divider: true, rows: chunkButtons(mgmtBtns, 3) }],
    footer: '发 /schedule（不带内容）或点命令菜单「⏰ 定时看板」可随时查看',
  });
}

export function buildPlanBoardCard({ chatState, config, isRunning = false, telemetry = null } = {}) {
  const convId = chatState?.conversationId || '', mode = chatState?.mode || config?.agy?.defaultMode || 'auto', resumeMode = config?.agy?.defaultMode && config.agy.defaultMode !== 'plan' ? config.agy.defaultMode : 'auto', ap = getActivePendingCommand(chatState), pArmed = ap?.prefix === '/plan', gArmed = ap?.prefix === '/grill-me', data = telemetry || inspectCommandBoardTelemetry(convId);
  return buildSectionedCard({
    title: '🧭 方案规划与需求追问看板 (/plan · /grill-me)', template: pArmed || gArmed ? 'wathet' : 'blue',
    markdown: [`- **当前权限模式**：${mode === 'plan' ? '📖 `plan`（只读规划）' : `🛡️ \`${mode}\``}${isRunning ? ' · ⏳ 运行中' : ''}`, `- **当前会话**：${convId ? `\`${convId.slice(0, 8)}\`` : '（未开始，下条消息新建）'}`, ...(ap && (pArmed || gArmed) ? [`- **已预选指令**：\`${sanitizeForFeishuMarkdown(ap.prefix + (ap.template ? ` ${ap.template}` : ''))}\`（直接发送你的需求或修改意见即可）`] : []), ...(data.planSummary ? ['', '**📝 最近方案摘要：**', `> ${sanitizeForFeishuMarkdown(data.planSummary)}`] : []), ...stepLines(data.steps)].join('\n'),
    sections: [{ title: '🧭 规划与访谈预选', divider: true, rows: [[ipBtn(pArmed ? '✅ /plan' : '🧭 /plan', 'board_arm_cmd', { arg: '/plan', board: 'plan' }, pArmed ? 'primary' : 'default'), ipBtn(gArmed ? '✅ /grill-me' : '🎤 /grill-me', 'board_arm_cmd', { arg: '/grill-me', board: 'plan' }, gArmed ? 'primary' : 'default'), ipBtn(mode === 'plan' ? '🤖 切自动执行' : '📖 切只读规划', 'board_set_mode', { arg: mode === 'plan' ? resumeMode : 'plan', board: 'plan' }), ...(pArmed || gArmed ? [ipBtn('❌ 取消预选', 'board_arm_cmd', { arg: ap.prefix, board: 'plan' }, 'danger')] : [])]] }, ...(convId && (mode === 'plan' || Boolean(data.planSummary)) ? [{ title: '✅ 计划审批闭环', divider: true, rows: [[{ label: '✅ 按计划执行', type: 'primary', value: { cmd: 'plan_decision', decision: 'approve' } }, ipBtn('✏️ 补充修改', 'plan_decision', { decision: 'revise' }), ipBtn('❌ 放弃并新开', 'plan_decision', { decision: 'discard' }, 'danger')]] }] : []), { divider: true, rows: [[ipBtn('🔄 刷新状态', 'cmd_board', { board: 'plan' }), ...NAV_BTNS]] }],
    footer: '确认方案点「✅ 按计划执行」会自动将只读模式切回可执行模式',
  });
}

export function detectTurnCommandBoard(promptText = '', toolsUsed = []) {
  const m = String(promptText || '').trim().replace(/^\[agy\]\s*/i, '').match(/^\/(plan|grill-me|goal|swarm|teamwork|schedule)(?:\s|$)/i);
  if (m) { const k = m[1].toLowerCase(); return { kind: k === 'grill-me' ? 'grill' : k === 'teamwork' ? 'swarm' : k }; }
  const tools = Array.isArray(toolsUsed) ? toolsUsed.map((t) => String(t || '').toLowerCase()) : [];
  return tools.some((t) => ['swarm', 'invoke_subagent', 'send_message', 'manage_subagents', 'run_workflow'].includes(t)) ? { kind: 'swarm' } : tools.some((t) => t === 'schedule') ? { kind: 'schedule' } : { kind: '' };
}
