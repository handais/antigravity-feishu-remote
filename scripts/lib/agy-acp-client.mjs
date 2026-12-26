import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { detectAgyBin, resolveRiskyApprovalEnabled } from './config.mjs';
import { classifyCommandRisk, classifyWritePathRisk, extractApplyPatchPaths } from './command-guard.mjs';
import { isSensitiveFilePath } from './security.mjs';
import { setBounded } from './io-utils.mjs';
import { buildChildEnv, isChildAlive, isSafeCliConversationId, isValidModelName, killChildTree, normalizeAddDirs, prepareSpawnTarget, scheduleSigkill, seedAgyModelsCache, summarizeToolParameters } from './agy-runner.mjs';
import { hasActiveScheduleInTurn } from './agy-session-pool.mjs';

const ACP_PROTOCOL_VERSION = 1, INIT_TIMEOUT_MS = 12_000, RPC_TIMEOUT_MS = 25_000, MAX_LOADED_SESSIONS = 12;
const MAX_MEDIA_ITEMS = 4, MAX_MEDIA_BYTES = Math.floor(3.5 * 1024 * 1024), MAX_TOTAL_BYTES = 12 * 1024 * 1024;
const ACP_TOOL_ERR_STATES = new Set(['failed', 'error', 'denied', 'cancelled', 'canceled']);
const SHELL_TOOL_RE = /^(?:run_command|execute_command|bash|shell)$/i;
const WRITE_TOOL_RE = /^(?:write_file|edit_file|write_to_file|replace_file_content|multi_replace_file_content|create_file|apply_patch)$/i;
const IMG_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
const AUD_MIME = { '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.amr': 'audio/amr' };
const MULTIMODAL_HINT = '\n\n[说明：上述图片/语音已通过原生多模态直接附带在本次消息中，请直接理解内容，无需再调用 read_file 读取。]';

function resolveMediaSpec(item) {
  const localPath = String(item?.localPath || '').trim();
  if (!localPath || isSensitiveFilePath(localPath)) return null;
  const ext = path.extname(localPath).toLowerCase(), kind = String(item?.kind || '').toLowerCase();
  if ((kind === 'image' || IMG_MIME[ext]) && IMG_MIME[ext]) return { localPath, type: 'image', mimeType: IMG_MIME[ext] };
  if ((kind === 'audio' || AUD_MIME[ext]) && AUD_MIME[ext]) return { localPath, type: 'audio', mimeType: AUD_MIME[ext] };
  return null;
}

const isValidMediaStat = (st, total) => Boolean(st?.isFile?.() && st.size > 0 && st.size <= MAX_MEDIA_BYTES && total + st.size <= MAX_TOTAL_BYTES);
const finalizeAcpBlocks = (prompt, blocks) => { const base = String(prompt ?? ''); return [{ type: 'text', text: blocks.length ? `${base}${MULTIMODAL_HINT}` : base }, ...blocks]; };

export function buildAcpPromptBlocks(prompt, mediaFiles = []) {
  const blocks = [];
  let total = 0;
  for (const item of Array.isArray(mediaFiles) ? mediaFiles : []) {
    if (blocks.length >= MAX_MEDIA_ITEMS) break;
    const spec = resolveMediaSpec(item); if (!spec) continue;
    try {
      const st = fs.statSync(spec.localPath);
      if (!isValidMediaStat(st, total)) continue;
      blocks.push({ type: spec.type, data: fs.readFileSync(spec.localPath).toString('base64'), mimeType: spec.mimeType });
      total += st.size;
    } catch {}
  }
  return finalizeAcpBlocks(prompt, blocks);
}

export async function buildAcpPromptBlocksAsync(prompt, mediaFiles = []) {
  const blocks = [];
  let total = 0;
  for (const item of Array.isArray(mediaFiles) ? mediaFiles : []) {
    if (blocks.length >= MAX_MEDIA_ITEMS) break;
    const spec = resolveMediaSpec(item); if (!spec) continue;
    try {
      const st = await fs.promises.stat(spec.localPath);
      if (!isValidMediaStat(st, total)) continue;
      blocks.push({ type: spec.type, data: (await fs.promises.readFile(spec.localPath)).toString('base64'), mimeType: spec.mimeType });
      total += st.size;
    } catch {}
  }
  return finalizeAcpBlocks(prompt, blocks);
}

export const isAcpUnsupportedError = (err) => Boolean(err && (err.acpUnsupported === true || err.code === 'ACP_UNSUPPORTED'));
const extractChunkText = (u) => !u || typeof u !== 'object' ? '' : typeof u.text === 'string' ? u.text : typeof u.content === 'string' ? u.content : u.content && !Array.isArray(u.content) && typeof u.content.text === 'string' ? u.content.text : Array.isArray(u.content) ? u.content.map((b) => (typeof b === 'string' ? b : typeof b?.text === 'string' ? b.text : '')).join('') : '';

export function normalizeAcpUsage(raw, contextTokens = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const input_tokens = Number(raw.inputTokens ?? raw.input_tokens ?? 0) || 0, output_tokens = Number(raw.outputTokens ?? raw.output_tokens ?? 0) || 0;
  const cache_read_tokens = Number(raw.cachedReadTokens ?? raw.cache_read_tokens ?? 0) || 0, total_tokens = Number(raw.totalTokens ?? raw.total_tokens ?? 0) || (input_tokens + output_tokens);
  if (input_tokens <= 0 && output_tokens <= 0 && cache_read_tokens <= 0 && total_tokens <= 0) return null;
  return { input_tokens, output_tokens, cache_read_tokens, total_tokens, ...(Number(contextTokens) > 0 ? { context_tokens: Number(contextTokens) } : {}) };
}

export function extractModelsFromSessionResult(result) {
  const opt = (Array.isArray(result?.configOptions) ? result.configOptions : []).find((c) => c?.id === 'model' || c?.category === 'model');
  const fromOpt = Array.isArray(opt?.options) ? opt.options.map((o) => String(o?.value || '').trim()).filter(Boolean) : [];
  const fromAvail = !fromOpt.length && Array.isArray(result?.models?.availableModels) ? result.models.availableModels.map((m) => String(m?.modelId || '').trim()).filter(Boolean) : [];
  return [...new Set([...fromOpt, ...fromAvail])];
}

export function resolveAcpModelAndImpliedEffort(requestedModel, configOptions = []) {
  const clean = String(requestedModel || '').trim();
  if (!clean || clean === 'default') return { model: '', impliedEffort: '' };
  if (!isValidModelName(clean)) throw new Error(`Invalid model name rejected: ${clean}`);
  const opt = (Array.isArray(configOptions) ? configOptions : []).find((c) => c?.id === 'model' || c?.category === 'model');
  const opts = Array.isArray(opt?.options) ? opt.options.map((o) => String(o?.value || '').trim()).filter(Boolean) : [];
  if (!opts.length || opts.includes(clean)) return { model: clean, impliedEffort: '' };
  const m = clean.match(/^(.+)-(none|low|medium|high|xhigh|max)$/i);
  return m && opts.includes(m[1]) ? { model: m[1], impliedEffort: m[2].toLowerCase() } : { model: clean, impliedEffort: '' };
}

export function resolveAcpEffortValue(requestedEffort, configOptions = []) {
  const clean = String(requestedEffort || '').trim().toLowerCase(); if (!clean) return '';
  const opt = (Array.isArray(configOptions) ? configOptions : []).find((c) => c?.id === 'thought_level' || c?.category === 'thought_level');
  const allowed = Array.isArray(opt?.options) ? opt.options.map((o) => String(o?.value || '').trim().toLowerCase()).filter(Boolean) : [];
  if (!allowed.length || allowed.includes(clean)) return clean;
  return clean === 'max' && allowed.includes('xhigh') ? 'xhigh' : clean === 'none' && allowed.includes('low') ? 'low' : '';
}

export const mapModeToAcp = (mode) => { const m = String(mode || 'auto').trim().toLowerCase(); return m === 'full' ? 'auto' : ['default', 'accept-edits', 'auto', 'plan'].includes(m) ? m : 'auto'; };

const PERM_REJECT_RE = /reject|deny|cancel|decline|refuse|disallow/i;
const PERM_ALLOW_RE = /(?<!dis)allow|approve|proceed|accept|permit|grant|yes|confirm/i;

export function pickPermissionOptionId(options = [], wantAllow = true) {
  const list = Array.isArray(options) ? options : [];
  const label = (o) => `${o?.kind || ''} ${o?.optionId || ''} ${o?.name || ''}`;
  if (wantAllow) {
    return (
      list.find((o) => o?.kind === 'allow_once')
      || list.find((o) => !PERM_REJECT_RE.test(label(o)) && /(?<!dis)allow/i.test(`${o?.optionId || ''} ${o?.name || ''}`))
      || list.find((o) => !PERM_REJECT_RE.test(label(o)))
    )?.optionId || '';
  }
  // Strictly fail-closed (F-CE2): NEVER select an allow/approve/proceed/yes/confirm option when rejecting.
  return (
    list.find((o) => o?.kind === 'reject_once')
    || list.find((o) => o?.kind === 'reject_always')
    || list.find((o) => PERM_REJECT_RE.test(label(o)) && !PERM_ALLOW_RE.test(label(o)) && !/^allow/i.test(String(o?.kind || '')))
  )?.optionId || '';
}

function parseToolArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    let cur = raw.trim();
    for (let depth = 0; depth < 4 && typeof cur === 'string'; depth += 1) {
      const t = cur.trim();
      if (!t) return {};
      if (t.startsWith('{') || t.startsWith('"')) {
        try {
          const p = JSON.parse(t);
          if (p && typeof p === 'object' && !Array.isArray(p)) return p;
          if (typeof p === 'string') { cur = p; continue; }
        } catch {
          return { _rawText: t };
        }
      }
      return { _rawText: t };
    }
    return typeof cur === 'string' && cur.trim() ? { _rawText: cur.trim() } : {};
  }
  return {};
}

function extractRawArgFragments(rawText) {
  const s = String(rawText || '').trim();
  if (!s) return [];
  const out = [s];
  const unesc = (v) => v.replace(/\\(["\\/nrt])/g, (_, ch) => (ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : ch));
  for (const m of s.matchAll(/["']?(?:CommandLine|command|cmd|script|Path|TargetFile|file_path|path|target_file|FilePath|patch|Patch)["']?\s*[:=]\s*"((?:[^"\\]|\\.)*)(?:"|$)/gi)) {
    const v = unesc(m[1]).trim();
    if (v) out.push(v);
  }
  for (const m of s.matchAll(/["']?(?:CommandLine|command|cmd|script|Path|TargetFile|file_path|path|target_file|FilePath|patch|Patch)["']?\s*[:=]\s*'([^']*)(?:'|$)/gi)) {
    const v = m[1].trim();
    if (v) out.push(v);
  }
  return out;
}

function isRiskyAcpToolCall(toolName, rawArgs, cwd, toolTitle = '') {
  const args = parseToolArgs(rawArgs);
  const rawText = typeof args._rawText === 'string' ? args._rawText.trim() : '';
  const isMalformedJson = Boolean(rawText && (rawText.startsWith('{') || rawText.startsWith('"')));
  const isShellTool = SHELL_TOOL_RE.test(toolName) || SHELL_TOOL_RE.test(toolTitle) || /exec|bash|shell|cmd|terminal/i.test(`${toolName} ${toolTitle}`) || !toolName || toolName === 'tool';
  const isWriteTool = WRITE_TOOL_RE.test(toolName) || WRITE_TOOL_RE.test(toolTitle) || /edit|write|patch|delete|move|rename/i.test(`${toolName} ${toolTitle}`);
  const cmd = String(args.CommandLine || args.command || args.cmd || rawText || '').trim();
  if (isShellTool) {
    if (cmd && classifyCommandRisk(cmd).risky) return true;
    if (rawText) {
      for (const frag of extractRawArgFragments(rawText)) if (classifyCommandRisk(frag).risky) return true;
      if (isMalformedJson) return true;
    }
  }
  const target = String(args.Path || args.TargetFile || args.file_path || args.path || args.target_file || args.FilePath || rawText || '').trim();
  if (isWriteTool) {
    if (target && classifyWritePathRisk(target, { baseCwd: cwd }).risky) return true;
    if (rawText) {
      for (const frag of extractRawArgFragments(rawText)) if (classifyWritePathRisk(frag, { baseCwd: cwd }).risky) return true;
      if (isMalformedJson) return true;
    }
  }
  const patchText = args.patch || args.Patch || rawText || '';
  if (patchText) {
    for (const p of extractApplyPatchPaths(patchText)) if (classifyWritePathRisk(p, { baseCwd: cwd }).risky) return true;
    if (rawText && rawText.includes('\\n')) {
      for (const p of extractApplyPatchPaths(rawText.replace(/\\n/g, '\n'))) if (classifyWritePathRisk(p, { baseCwd: cwd }).risky) return true;
    }
  }
  return false;
}

const makeAcpResult = (startedAt, base) => ({ conversationId: '', response: '', status: 'SUCCESS', finishedReason: '', error: '', durationSeconds: (Date.now() - startedAt) / 1000, usage: null, model: '', toolsUsed: [], toolErrors: [], stderr: '', exitCode: 0, aborted: false, compacted: false, persistent: false, engine: 'acp', ...base });

export function createAgyAcpClient({ maxLoadedSessions = MAX_LOADED_SESSIONS, initTimeoutMs = INIT_TIMEOUT_MS } = {}) {
  let proc = null, nextRpcId = 1, cachedModels = [];
  const pendingRpc = new Map(), loadedSessions = new Map(), resumingSessions = new Set(), activeTurns = new Map(), sessionChains = new Map(), pendingPermissions = new Map(), resolvedPermissions = new Map(), unsupportedSigs = new Set();
  const makeSigKey = (cfg) => `${cfg?.agy?.bin?.trim() || detectAgyBin()}|${cfg?.agy?.proxy || ''}`;
  const writeJsonLine = (child, obj) => { if (!child?.stdin || child.stdin.destroyed) throw new Error('ACP stdin closed'); child.stdin.write(`${JSON.stringify(obj)}\n`); };

  const expirePerm = (permId, entry) => {
    if (!entry || entry.resolved) return;
    entry.resolved = true; entry.expired = true; clearTimeout(entry.timer); pendingPermissions.delete(permId);
    try { void entry.onExpire?.({ permId, request: entry.request, messageId: entry.messageId || '' }); } catch {}
    entry.resolve({ decision: 'deny', expired: true, decidedBy: '' });
  };
  const expireSessionPerms = (sid) => { for (const [pid, e] of [...pendingPermissions.entries()]) if (e.sessionId === sid) expirePerm(pid, e); };
  const rejectPendingForProc = (targetProc, err) => {
    for (const [id, e] of [...pendingRpc.entries()]) if (!targetProc || e.proc === targetProc) { clearTimeout(e.timer); pendingRpc.delete(id); e.reject(err); }
    for (const [pid, e] of [...pendingPermissions.entries()]) if (!targetProc || e.proc === targetProc) expirePerm(pid, e);
  };
  const teardownProc = (targetProc, { immediate = false } = {}) => {
    if (!targetProc) return;
    targetProc.disposed = true;
    if (proc === targetProc) { proc = null; loadedSessions.clear(); }
    try { targetProc.rl?.close(); } catch {}
    try { if (targetProc.child?.stdin && !targetProc.child.stdin.destroyed) targetProc.child.stdin.end(); } catch {}
    if (isChildAlive(targetProc.child)) { killChildTree(targetProc.child, 'SIGTERM', targetProc.useDetached); scheduleSigkill(targetProc.child, targetProc.useDetached, immediate ? 1200 : 2500); }
  };

  const handlePermissionRequest = async (targetProc, msg) => {
    const params = msg?.params || {}, sessionId = String(params.sessionId || '').trim(), options = Array.isArray(params.options) ? params.options : [], toolCall = params.toolCall || {}, turn = activeTurns.get(sessionId);
    const reply = (allow) => { const optId = pickPermissionOptionId(options, allow); try { writeJsonLine(targetProc.child, { jsonrpc: '2.0', id: msg.id, result: { outcome: optId ? { outcome: 'selected', optionId: optId } : { outcome: 'cancelled' } } }); } catch {} };
    const effectiveMode = String(turn?.effectiveMode || 'auto').toLowerCase(), toolName = String(toolCall.name || toolCall.kind || 'tool').trim(), toolTitle = String(toolCall.title || '').trim(), args = parseToolArgs(toolCall.args ?? toolCall.rawInput);
    if (effectiveMode === 'plan') return reply(false);
    if (effectiveMode === 'full' && !(resolveRiskyApprovalEnabled(turn?.config) && isRiskyAcpToolCall(toolName, args, turn?.cwd || '', toolTitle))) return reply(true);
    if (typeof turn?.onPermissionRequest !== 'function') return reply(false);

    const permId = `acpp-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`, timeoutSec = Math.max(15, Math.min(180, Number(turn?.config?.security?.approvalTimeoutSeconds || 120)));
    const summary = summarizeToolParameters(toolName, args, toolCall.title || '');
    const request = { id: permId, sessionId, toolName, summary, title: String(toolCall.title || summary || toolName), cwd: turn.cwd || '', mode: effectiveMode, timeoutSeconds: timeoutSec, createdAt: Date.now() };
    let permEntry = null;
    const settled = new Promise((resolve) => { const timer = setTimeout(() => expirePerm(permId, permEntry), timeoutSec * 1000); timer.unref?.(); permEntry = { proc: targetProc, resolve, timer, request, sessionId, messageId: '', onExpire: null, resolved: false, expired: false }; pendingPermissions.set(permId, permEntry); });
    try {
      const meta = await turn.onPermissionRequest({ permId, request, options });
      if (permEntry && meta && typeof meta === 'object') {
        if (meta.messageId) permEntry.messageId = String(meta.messageId);
        if (typeof meta.onExpire === 'function') permEntry.onExpire = meta.onExpire;
        if (permEntry.resolved && permEntry.expired && permEntry.messageId && permEntry.onExpire) try { void permEntry.onExpire({ permId, request, messageId: permEntry.messageId }); } catch {}
      }
    } catch { if (permEntry && !permEntry.resolved) { permEntry.resolved = true; clearTimeout(permEntry.timer); pendingPermissions.delete(permId); permEntry.resolve({ decision: 'deny', expired: false, decidedBy: '' }); } }
    reply((await settled)?.decision === 'allow');
  };

  const handleSessionUpdate = (msg) => {
    const sessionId = String(msg?.params?.sessionId || '').trim(), update = msg?.params?.update;
    if (!sessionId || !update || typeof update !== 'object') return;
    const sess = loadedSessions.get(sessionId), kind = String(update.sessionUpdate || '').trim();
    if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
      if (sess) sess.configOptions = update.configOptions;
      const models = extractModelsFromSessionResult({ configOptions: update.configOptions }); if (models.length) cachedModels = models;
      return;
    }
    const turn = activeTurns.get(sessionId); if (!turn) return;
    if (kind === 'agent_message_chunk') { const delta = extractChunkText(update); if (delta) { turn.accumulatedText += delta; turn.onEvent?.({ kind: 'text_delta', stepIndex: turn.stepSeq, textDelta: delta, state: 'ACTIVE', usage: null }); } return; }
    if (kind === 'usage_update') {
      const ctxUsed = Number(update.used) > 0 ? Number(update.used) : 0;
      const turnU = normalizeAcpUsage(update._meta?.antigravity?.turnUsage, ctxUsed) || (ctxUsed ? { input_tokens: ctxUsed, output_tokens: 0, cache_read_tokens: 0, total_tokens: ctxUsed, context_tokens: ctxUsed } : null);
      if (turnU) { turn.lastUsage = turnU; turn.onEvent?.({ kind: 'step_update', stepType: 'usage', state: 'DONE', stepIndex: 0, usage: turnU, cumulativeUsage: true }); }
      return;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const callId = String(update.toolCallId || '').trim() || `tc-${turn.stepSeq + 1}`, toolName = String(update.name || update.kind || 'tool').trim();
      const parsedParams = parseToolArgs(update.args ?? update.rawInput), params = Object.keys(parsedParams).length ? parsedParams : null;
      const summary = summarizeToolParameters(toolName, params, update.title || ''), status = String(update.status || '').toLowerCase();
      let rec = turn.seenTools.get(callId);
      if (!rec) { rec = { stepIndex: ++turn.stepSeq, toolName, summary, parameters: params, startedAt: Date.now(), finished: false }; turn.seenTools.set(callId, rec); turn.toolsUsed.push(toolName); turn.onEvent?.({ kind: 'tool_start', stepIndex: rec.stepIndex, toolName, summary, parameters: params }); }
      else if (params && Object.keys(params).length && (!rec.parameters || !Object.keys(rec.parameters).length)) { rec.parameters = params; if (summary) rec.summary = summary; turn.onEvent?.({ kind: 'tool_args', stepIndex: rec.stepIndex, toolName: rec.toolName, summary: rec.summary, parameters: params }); }
      if (!rec.finished && status === 'completed') { rec.finished = true; turn.onEvent?.({ kind: 'tool_done', stepIndex: rec.stepIndex, toolName: rec.toolName, durationSeconds: Math.max(0, (Date.now() - rec.startedAt) / 1000) }); }
      else if (!rec.finished && ACP_TOOL_ERR_STATES.has(status)) { rec.finished = true; const errMsg = String(update.error || update.reason || status).trim(); turn.toolErrors.push({ stepIndex: rec.stepIndex, toolName: rec.toolName, summary: rec.summary, error: errMsg, state: status.toUpperCase() }); turn.onEvent?.({ kind: 'tool_error', stepIndex: rec.stepIndex, toolName: rec.toolName, state: status.toUpperCase(), summary: rec.summary, error: errMsg, durationSeconds: Math.max(0, (Date.now() - rec.startedAt) / 1000) }); }
    }
  };

  const rpcCall = (targetProc, method, params, timeoutMs = RPC_TIMEOUT_MS, shouldDeferTimeout = null) => new Promise((resolve, reject) => {
    if (!targetProc || !isChildAlive(targetProc.child)) return reject(new Error(`ACP process is not running (${method})`));
    const id = nextRpcId++;
    let timer = null;
    const armTimer = () => {
      if (timer) clearTimeout(timer);
      if (!(timeoutMs > 0)) return;
      timer = setTimeout(() => {
        if (!pendingRpc.has(id)) return;
        if (typeof shouldDeferTimeout === 'function' && shouldDeferTimeout()) { armTimer(); return; }
        pendingRpc.delete(id);
        reject(Object.assign(new Error(`ACP ${method} timed out after ${Math.round(timeoutMs / 1000)}s`), { timedOut: true }));
      }, timeoutMs);
      timer.unref?.();
    };
    armTimer();
    pendingRpc.set(id, { proc: targetProc, resolve: (v) => { if (timer) clearTimeout(timer); resolve(v); }, reject: (e) => { if (timer) clearTimeout(timer); reject(e); }, get timer() { return timer; } });
    try { writeJsonLine(targetProc.child, { jsonrpc: '2.0', id, method, params }); } catch (err) { if (timer) clearTimeout(timer); pendingRpc.delete(id); reject(err); }
  });

  const ensureReady = async (config) => {
    const agyBin = config?.agy?.bin?.trim() || detectAgyBin();
    if (!agyBin) throw new Error('Could not find `agy` binary. Set `agy.bin` in config or check PATH.');
    const sigKey = makeSigKey(config);
    if (unsupportedSigs.has(sigKey)) throw Object.assign(new Error('ACP mode unsupported by configured agy binary'), { acpUnsupported: true, code: 'ACP_UNSUPPORTED' });
    if (proc && proc.sigKey === sigKey && isChildAlive(proc.child)) { if (proc.ready) return proc; if (proc.initPromise) { await proc.initPromise; return proc; } }
    if (proc) teardownProc(proc, { immediate: true });

    const useDetached = process.platform !== 'win32', prepared = prepareSpawnTarget(agyBin, ['acp', '--stdio']);
    const child = spawn(prepared.command, prepared.args, { cwd: config?.agy?.defaultCwd || process.cwd(), env: buildChildEnv(config, agyBin, { acpMode: true }), detached: useDetached, stdio: ['pipe', 'pipe', 'pipe'], ...prepared.opts });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const entry = { child, rl, useDetached, sigKey, stderr: '', initPromise: null, ready: false, disposed: false };
    proc = entry;

    const onDown = (reasonErr) => { try { entry.rl.close(); } catch {} rejectPendingForProc(entry, reasonErr); if (proc !== entry) return; proc = null; loadedSessions.clear(); };
    child.stdin.on('error', () => {});
    child.stderr.on('data', (c) => { if (entry.stderr.length < 8192) entry.stderr = (entry.stderr + c.toString('utf8')).slice(0, 8192); });
    rl.on('line', (line) => {
      const t = String(line || '').trim(); if (!t.startsWith('{')) return;
      let msg; try { msg = JSON.parse(t); } catch { return; }
      if (!entry.ready && !msg.jsonrpc && msg.event) { const err = Object.assign(new Error('Non-ACP stream-json output received during initialize'), { acpUnsupported: true, code: 'ACP_UNSUPPORTED' }); unsupportedSigs.add(sigKey); onDown(err); teardownProc(entry, { immediate: true }); return; }
      if (msg.method && msg.id !== undefined) {
        if (msg.method === 'session/request_permission') void handlePermissionRequest(entry, msg);
        else try { writeJsonLine(entry.child, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Unsupported client method: ${msg.method}` } }); } catch {}
        return;
      }
      if (msg.id !== undefined && pendingRpc.has(msg.id)) { const w = pendingRpc.get(msg.id); pendingRpc.delete(msg.id); if (msg.error) w.reject(Object.assign(new Error(String(msg.error.message || JSON.stringify(msg.error))), { rpcCode: msg.error.code })); else w.resolve(msg.result); return; }
      if (msg.method === 'session/update') handleSessionUpdate(msg);
    });
    child.on('error', onDown);
    child.on('close', (code) => onDown(new Error(entry.stderr.trim() || `ACP process exited with code ${code ?? -1}`)));

    entry.initPromise = (async () => {
      try {
        const res = await rpcCall(entry, 'initialize', { protocolVersion: ACP_PROTOCOL_VERSION, clientCapabilities: {} }, initTimeoutMs);
        if (!res || typeof res !== 'object') throw new Error('Invalid ACP initialize response');
        entry.ready = true; return entry;
      } catch (err) {
        const wasDisposed = entry.disposed; teardownProc(entry, { immediate: true });
        if (!wasDisposed && /unknown|timed out|exited|Invalid ACP|unrecognized|flag/i.test(String(err?.message || ''))) { unsupportedSigs.add(sigKey); err.acpUnsupported = true; err.code = 'ACP_UNSUPPORTED'; }
        throw err;
      }
    })();
    entry.initPromise.catch(() => {});
    await entry.initPromise;
    return entry;
  };

  const evictIfNeeded = async (targetProc, cap = maxLoadedSessions) => {
    while (loadedSessions.size >= cap) {
      let oldestId = '', oldestAt = Infinity;
      for (const [sid, m] of loadedSessions.entries()) if (!activeTurns.has(sid) && !resumingSessions.has(sid) && m.lastUsedAt < oldestAt) { oldestAt = m.lastUsedAt; oldestId = sid; }
      if (!oldestId) break;
      loadedSessions.delete(oldestId);
      await rpcCall(targetProc, 'session/close', { sessionId: oldestId }, 5000).catch(() => {});
    }
  };
  const setConfigOpt = async (targetProc, sess, configId, value) => { const res = await rpcCall(targetProc, 'session/set_config_option', { sessionId: sess.sessionId, configId, value }, 10_000); if (Array.isArray(res?.configOptions)) sess.configOptions = res.configOptions; };

  const syncSessionConfig = async (targetProc, sess, { mode, model, effort }) => {
    const wantMode = mapModeToAcp(mode), { model: rm, impliedEffort } = resolveAcpModelAndImpliedEffort(model, sess.configOptions), wantModel = rm || sess.defaultModel || '';
    const tasks = [];
    if (wantMode && sess.mode !== wantMode) tasks.push(setConfigOpt(targetProc, sess, 'mode', wantMode).then(() => { sess.mode = wantMode; }));
    if (wantModel && sess.model !== wantModel) tasks.push(setConfigOpt(targetProc, sess, 'model', wantModel).then(() => { sess.model = wantModel; }));
    if (tasks.length) await Promise.all(tasks);
    const wantEffort = resolveAcpEffortValue(effort || impliedEffort, sess.configOptions) || (!effort && !impliedEffort ? (sess.defaultEffort || '') : '');
    if (wantEffort && sess.effort !== wantEffort) { await setConfigOpt(targetProc, sess, 'thought_level', wantEffort); sess.effort = wantEffort; }
  };

  const ensureSession = async (targetProc, { conversationId, cwd, addDirs, config }) => {
    const cleanAddDirs = normalizeAddDirs(addDirs), addDirsKey = cleanAddDirs.join('\0'), resolvedCwd = cwd || config?.agy?.defaultCwd || process.cwd(), convId = String(conversationId || '').trim();
    if (convId && !isSafeCliConversationId(convId)) throw new Error(`Invalid conversationId rejected: ${convId}`);
    let sess = convId ? loadedSessions.get(convId) : null;
    if (sess && (sess.cwd !== resolvedCwd || sess.addDirsKey !== addDirsKey)) { loadedSessions.delete(convId); await rpcCall(targetProc, 'session/close', { sessionId: convId }, 5000).catch(() => {}); sess = null; }
    if (!sess) {
      if (convId) resumingSessions.add(convId);
      try {
        await evictIfNeeded(targetProc, maxLoadedSessions);
        const baseParams = { cwd: resolvedCwd, mcpServers: [], ...(cleanAddDirs.length ? { additionalDirectories: cleanAddDirs } : {}) };
        let res;
        if (convId) {
          try { res = await rpcCall(targetProc, 'session/resume', { sessionId: convId, ...baseParams }, 20_000); }
          catch (resumeErr) {
            if (!/session\/load|failed\s+to\s+read\s+session/i.test(String(resumeErr?.message || ''))) throw resumeErr;
            try { res = await rpcCall(targetProc, 'session/load', { sessionId: convId, ...baseParams }, 20_000); }
            catch { throw resumeErr; }
          }
        } else res = await rpcCall(targetProc, 'session/new', baseParams, 25_000);
        const sid = String(res?.sessionId || convId || '').trim(); if (!sid) throw new Error('ACP failed to return sessionId');
        const cfgOpts = Array.isArray(res?.configOptions) ? res.configOptions : [], curOpt = (id, fb = '') => String(cfgOpts.find((c) => c?.id === id)?.currentValue || fb);
        const models = extractModelsFromSessionResult(res); if (models.length) { cachedModels = models; seedAgyModelsCache(config, models); }
        sess = { sessionId: sid, cwd: resolvedCwd, addDirsKey, mode: curOpt('mode', res?.modes?.currentModeId || 'default'), model: curOpt('model'), effort: curOpt('thought_level'), defaultModel: curOpt('model'), defaultEffort: curOpt('thought_level'), configOptions: cfgOpts, lastUsedAt: Date.now() };
        loadedSessions.set(sid, sess);
        if (loadedSessions.size > maxLoadedSessions) await evictIfNeeded(targetProc, maxLoadedSessions + 1);
      } finally { if (convId) resumingSessions.delete(convId); }
    } else sess.lastUsedAt = Date.now();
    return sess;
  };

  const runTurnUnlocked = async ({ prompt, mediaFiles = [], cwd, conversationId = '', mode = 'auto', model = '', effort = '', addDirs = [], timeoutSeconds = 3600, config, isCompactTurn = false, onEvent, onPermissionRequest, signal }) => {
    const startedAt = Date.now(), isRunningNow = () => Boolean(proc && isChildAlive(proc.child) && proc.ready);
    if (signal?.aborted) return makeAcpResult(startedAt, { conversationId: String(conversationId || '').trim(), status: 'ABORTED', exitCode: 130, aborted: true, persistent: isRunningNow() });
    const targetProc = await ensureReady(config);
    if (signal?.aborted) return makeAcpResult(startedAt, { conversationId: String(conversationId || '').trim(), status: 'ABORTED', exitCode: 130, aborted: true, persistent: isChildAlive(targetProc?.child) });

    let sess = null, sessionId = String(conversationId || '').trim();
    const shouldRestorePlan = isCompactTurn && String(mode || '').toLowerCase() === 'plan', desiredMode = shouldRestorePlan ? 'auto' : mode;
    try { sess = await ensureSession(targetProc, { conversationId, cwd, addDirs, config }); sessionId = sess.sessionId; await syncSessionConfig(targetProc, sess, { mode: desiredMode, model, effort }); }
    catch (err) { if (isAcpUnsupportedError(err)) throw err; const msg = String(err?.message || err); return makeAcpResult(startedAt, { conversationId: sessionId, status: 'ERROR', finishedReason: msg, error: msg, stderr: targetProc?.stderr?.trim() || '', exitCode: 1, persistent: isChildAlive(targetProc?.child) }); }
    if (signal?.aborted) return makeAcpResult(startedAt, { conversationId: sessionId, status: 'ABORTED', exitCode: 130, aborted: true, persistent: isChildAlive(targetProc?.child) });

    const turn = { sessionId, cwd: sess.cwd, effectiveMode: String(desiredMode || 'auto').toLowerCase(), config, accumulatedText: '', toolsUsed: [], toolErrors: [], seenTools: new Map(), stepSeq: 0, lastUsage: null, aborted: false, onEvent, onPermissionRequest };
    activeTurns.set(sessionId, turn);
    try { onEvent?.({ kind: 'init', conversationId: sessionId, cwd: sess.cwd }); } catch {}
    const cancelSession = () => { expireSessionPerms(sessionId); try { writeJsonLine(targetProc.child, { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }); } catch {} };
    const onAbort = () => { turn.aborted = true; cancelSession(); };
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }

    const promptTimeoutMs = Number.isFinite(Number(timeoutSeconds)) && Number(timeoutSeconds) > 0 ? Number(timeoutSeconds) * 1000 : 0;
    try {
      const blocks = isCompactTurn ? [{ type: 'text', text: String(prompt ?? '') }] : await buildAcpPromptBlocksAsync(prompt, mediaFiles);
      const res = await rpcCall(targetProc, 'session/prompt', { sessionId, prompt: blocks }, promptTimeoutMs, () => hasActiveScheduleInTurn(sessionId, turn.toolsUsed)), stopReason = String(res?.stopReason || '').trim();
      const usage = normalizeAcpUsage(res?.usage, turn.lastUsage?.context_tokens || 0) || turn.lastUsage || null;
      const aborted = Boolean(turn.aborted || stopReason === 'cancelled'), isErr = !aborted && Boolean(stopReason && !['end_turn', 'max_tokens'].includes(stopReason));
      return makeAcpResult(startedAt, { conversationId: sessionId, response: turn.accumulatedText.trim(), status: aborted ? 'ABORTED' : isErr ? 'ERROR' : 'SUCCESS', finishedReason: stopReason, error: isErr ? `ACP stopped with reason: ${stopReason}` : '', usage, model: sess?.model || '', toolsUsed: [...turn.toolsUsed], toolErrors: [...turn.toolErrors], exitCode: aborted ? 130 : isErr ? 1 : 0, aborted, compacted: Boolean(isCompactTurn && !aborted && !isErr), persistent: true });
    } catch (err) {
      const msg = String(err?.message || err), aborted = Boolean(turn.aborted), timedOut = Boolean(!aborted && err?.timedOut); cancelSession();
      return makeAcpResult(startedAt, { conversationId: sessionId, response: turn.accumulatedText.trim(), status: aborted ? 'ABORTED' : 'ERROR', finishedReason: msg, error: msg, usage: turn.lastUsage || null, model: sess?.model || '', toolsUsed: [...turn.toolsUsed], toolErrors: [...turn.toolErrors], stderr: targetProc?.stderr?.trim() || '', exitCode: aborted ? 130 : timedOut ? 124 : 1, aborted, ...(timedOut ? { timedOut: true } : {}), persistent: isChildAlive(targetProc?.child) });
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (activeTurns.get(sessionId) === turn) activeTurns.delete(sessionId);
      if (shouldRestorePlan && sess.mode !== 'plan' && isChildAlive(targetProc.child)) await setConfigOpt(targetProc, sess, 'mode', 'plan').then(() => { sess.mode = 'plan'; }).catch(() => {});
      sess.lastUsedAt = Date.now();
      // Formal bound (F-CE18): loadedSessions.size <= max(maxLoadedSessions, activeTurns.size + resumingSessions.size); reclaim burst idle sessions promptly.
      if (loadedSessions.size > maxLoadedSessions && isChildAlive(targetProc.child)) void evictIfNeeded(targetProc, maxLoadedSessions + 1).catch(() => {});
    }
  };

  const runTurn = (opts) => {
    const cid = String(opts?.conversationId || '').trim();
    if (!cid) return runTurnUnlocked(opts);
    const next = (sessionChains.get(cid) || Promise.resolve()).catch(() => {}).then(() => runTurnUnlocked(opts));
    sessionChains.set(cid, next);
    next.finally(() => { if (sessionChains.get(cid) === next) sessionChains.delete(cid); }).catch(() => {});
    return next;
  };

  const resolvePermission = (permId, { decision = 'deny', decidedBy = '' } = {}) => {
    const entry = pendingPermissions.get(permId);
    if (!entry) { const prev = resolvedPermissions.get(permId); return prev ? { found: true, alreadyResolved: true, request: prev.request, decision: prev.decision, decidedBy: prev.decidedBy } : { found: false, request: null }; }
    if (entry.resolved) return { found: true, alreadyResolved: true, request: entry.request, decision: entry.decision || 'deny', decidedBy: entry.decidedBy || '' };
    entry.resolved = true; clearTimeout(entry.timer); pendingPermissions.delete(permId);
    const norm = decision === 'allow' ? 'allow' : 'deny';
    entry.decision = norm; entry.decidedBy = decidedBy;
    setBounded(resolvedPermissions, permId, { request: entry.request, decision: norm, decidedBy, at: Date.now() }, 32);
    entry.resolve({ decision: norm, expired: false, decidedBy });
    return { found: true, alreadyResolved: false, request: entry.request, decision: norm };
  };

  const closeSession = async (sid) => { const s = String(sid || '').trim(); if (!s || !loadedSessions.has(s)) return false; loadedSessions.delete(s); if (proc && isChildAlive(proc.child)) await rpcCall(proc, 'session/close', { sessionId: s }, 5000).catch(() => {}); return true; };

  const prewarm = async (config) => {
    try {
      const targetProc = await ensureReady(config), cwd = config?.agy?.defaultCwd || process.cwd();
      const listRes = await rpcCall(targetProc, 'session/list', { cwd }, 15_000).catch(() => null);
      if (!cachedModels.length && Array.isArray(listRes?.sessions) && listRes.sessions.length) {
        const probe = listRes.sessions.find((s) => s?.sessionId && !loadedSessions.has(s.sessionId) && !activeTurns.has(s.sessionId) && !resumingSessions.has(s.sessionId));
        if (probe?.sessionId && isSafeCliConversationId(probe.sessionId)) {
          const res = await rpcCall(targetProc, 'session/resume', { sessionId: probe.sessionId, cwd: probe.cwd || cwd, mcpServers: [] }, 10_000).catch(() => null);
          const models = extractModelsFromSessionResult(res); if (models.length) { cachedModels = models; seedAgyModelsCache(config, models); }
          if (!loadedSessions.has(probe.sessionId) && !activeTurns.has(probe.sessionId) && !resumingSessions.has(probe.sessionId)) await rpcCall(targetProc, 'session/close', { sessionId: probe.sessionId }, 5000).catch(() => {});
        }
      }
      return true;
    } catch { return false; }
  };

  const isRunning = () => Boolean(proc && isChildAlive(proc.child) && proc.ready);
  return {
    runTurn, resolvePermission, closeSession, prewarm, isRunning,
    getStats: () => ({ running: isRunning(), pid: isRunning() ? (proc?.child?.pid || 0) : 0, loadedSessions: loadedSessions.size, activeTurns: activeTurns.size, cachedModels: cachedModels.length }),
    getCachedModels: () => [...cachedModels],
    disposeAll: ({ immediate = false } = {}) => { const target = proc; rejectPendingForProc(null, new Error('ACP client disposed')); if (target) teardownProc(target, { immediate }); },
  };
}
