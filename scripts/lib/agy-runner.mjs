import { spawn } from 'node:child_process';
import readline from 'node:readline';
import path from 'node:path';
import { detectAgyBin } from './config.mjs';
import { isSafeCliConversationId, safeSliceUtf16 } from './io-utils.mjs';

export { isSafeCliConversationId };
export const VALID_MODES = ['accept-edits', 'plan', 'auto', 'full', 'default'];
export const VALID_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const SAFE_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,127}$/, SAFE_COMPACT_RE = /^\/compact(?:\s+[^&|<>^%\r\n"'`]+)?$/i;
const TOOL_ERR_STATES = new Set(['ERROR', 'FAILED', 'DENIED', 'CANCELLED', 'CANCELED']);
const WIN_KEYS = ['USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'ProgramFiles', 'ProgramFiles(x86)'];
const SAFE_ENV_KEYS = ['SSH_AUTH_SOCK', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_CONFIG_HOME', 'LC_ALL', 'LC_CTYPE'];
const MODELS_TTL = 10 * 60_000, MODELS_STALE_TTL = 24 * 60 * 60_000, modelsCache = new Map(), modelsInFlight = new Map();

export const isValidModelName = (m) => { const c = String(m || '').trim(); return Boolean(c && SAFE_MODEL_RE.test(c)); };
export const isSlashCommandPrintPrompt = (p = '') => { const c = String(p || '').trim(); return Boolean(c && c.length <= 4000 && SAFE_COMPACT_RE.test(c.replace(/^\[agy\]\s*/i, ''))); };
export const buildAgyStreamInputLine = (prompt) => `${JSON.stringify({ event: 'user', message: { content: String(prompt ?? '') } })}\n`;
export const isChildAlive = (c) => Boolean(c && c.exitCode === null && c.signalCode === null && !c.killed);
export const normalizeAddDirs = (dirs) => { if (!Array.isArray(dirs)) return []; const out = [], seen = new Set(); for (const r of dirs) { const t = String(r || '').trim(); if (t && !seen.has(t)) { seen.add(t); out.push(t); if (out.length >= 8) break; } } return out; };
export function serializeSettingsArg(s) {
  if (!s) return '';
  if (typeof s === 'string') return s.trim();
  if (typeof s !== 'object' || Array.isArray(s)) return '';
  try {
    const json = Object.keys(s).length ? JSON.stringify(s) : '';
    return typeof json === 'string' ? json : '';
  } catch { return ''; }
}

export function buildAgyArgs({ prompt = '', useStdin = false, conversationId = '', mode = 'auto', model = '', effort = '', addDirs = [], settings = null, timeoutSeconds = 3600 }) {
  const args = useStdin ? ['--input-format', 'stream-json', '--output-format', 'stream-json'] : ['-p', prompt, '--output-format', 'stream-json'];
  if (conversationId) { if (!isSafeCliConversationId(conversationId)) throw new Error(`Invalid conversationId rejected: ${conversationId}`); args.push('--conversation', conversationId); }
  if (mode === 'plan' || mode === 'accept-edits' || mode === 'auto') args.push('--mode', mode);
  else if (mode === 'full') args.push('--dangerously-skip-permissions');
  if (model && model !== 'default') { if (!isValidModelName(model)) throw new Error(`Invalid model name rejected: ${model}`); args.push('--model', model); }
  if (effort && VALID_EFFORTS.includes(effort)) args.push('--effort', effort);
  for (const d of normalizeAddDirs(addDirs)) args.push('--add-dir', d);
  const sArg = serializeSettingsArg(settings); if (sArg) args.push('--settings', sArg);
  if (typeof timeoutSeconds === 'number' && timeoutSeconds > 0) args.push('--print-timeout', `${Math.floor(timeoutSeconds)}s`);
  return args;
}

const cleanSum = (v, n = 80) => safeSliceUtf16(String(v || '').replace(/\s+/g, ' ').replace(/`/g, "'").trim(), 0, n);
const NOISY_PARAM_KEYS = new Set(['WaitMsBeforeAsync', 'observe', 'observe_diff', 'Overwrite', 'Append', 'BypassSandbox', 'IsDaemon', 'format', 'action_speed', 'stop_on_error', 'interactive_only', 'max_depth', 'max_nodes', 'StartLine', 'EndLine', 'ByteOffset', 'DurationSeconds', 'TimerCondition', 'ExactTiming', 'MaxIterations', 'NotificationTimeoutSeconds']);
const parseMaybeObj = (v) => { if (v && typeof v === 'object') return v; if (typeof v === 'string' && v.trim().startsWith('{')) { try { const p = JSON.parse(v); return p && typeof p === 'object' ? p : null; } catch {} } return null; };
export function summarizeToolParameters(toolName, params = {}, fallbackTitle = '') {
  if (params && typeof params === 'object') {
    if (params.ServerName || params.ToolName) {
      const target = [params.ServerName, params.ToolName].filter(Boolean).join(':');
      const inner = parseMaybeObj(params.Arguments);
      const hint = inner ? (inner.toolSummary || inner.app || inner.action || inner.query || inner.recipe || inner.path || inner.CommandLine || '') : '';
      return cleanSum(hint && typeof hint !== 'object' ? `${target} (${hint})` : target, 80);
    }
    if (toolName === 'update_steps' && Array.isArray(params.steps) && params.steps.length) {
      const done = params.steps.filter((s) => s?.status === 'done').length, cur = params.steps.find((s) => s?.status === 'in_progress')?.title || params.steps[0]?.title || '';
      return cleanSum(cur ? `${done}/${params.steps.length} · ${cur}` : `${done}/${params.steps.length} steps`, 80);
    }
    if (toolName === 'ask_question' && Array.isArray(params.questions) && params.questions[0]?.question) return cleanSum(params.questions[0].question, 80);
    for (const [k, lim] of [['CommandLine', 80], ['Path', 80], ['TargetFile', 80], ['toolSummary', 80], ['query', 80], ['Prompt', 60], ['app', 48], ['recipe', 48]]) if (params[k] && typeof params[k] !== 'object') return cleanSum(params[k], lim);
    if (!fallbackTitle) {
      for (const [k, v] of Object.entries(params)) {
        if (!NOISY_PARAM_KEYS.has(k) && v !== undefined && v !== null && typeof v !== 'object' && String(v).trim()) return cleanSum(`${k}=${v}`, 72);
      }
    }
  }
  return cleanSum(fallbackTitle || toolName || '', fallbackTitle ? 80 : 40);
}
const extractErrText = (v) => !v ? '' : typeof v === 'string' ? v.trim() : typeof v === 'object' ? (String(v.message || v.error || v.detail || v.reason || '').trim() || (() => { try { return JSON.stringify(v).trim(); } catch { return ''; } })()) : String(v).trim();

export function parseAgyStreamLine(line) {
  const t = String(line || '').trim(); if (!t) return null; if (!t.startsWith('{')) return { kind: 'non_json', raw: t };
  let p; try { p = JSON.parse(t); } catch { return { kind: 'non_json', raw: t }; }
  if (p.event === 'init') return { kind: 'init', conversationId: p.conversation_id || '', cwd: p.init?.cwd || '', permissionMode: p.init?.permission_mode || '', ...(Array.isArray(p.init?.expanded_commands) ? { expandedCommands: p.init.expanded_commands } : {}) };
  if (p.event === 'step_update' && p.step_update) {
    const su = p.step_update, st = su.step_type || '', state = su.state || '', tn = su.tool_name || su.tool_info?.name || 'tool';
    if (st === 'tool' && state === 'ACTIVE') return { kind: 'tool_start', stepIndex: su.step_index, toolName: tn, summary: summarizeToolParameters(tn, su.tool_info?.parameters), parameters: su.tool_info?.parameters || null };
    if (st === 'tool' && state === 'DONE') return { kind: 'tool_done', stepIndex: su.step_index, toolName: tn, durationSeconds: su.duration_seconds };
    const up = String(state || '').toUpperCase(), rawErr = extractErrText(su.error) || extractErrText(su.error_message) || extractErrText(su.tool_info?.error), usage = su.usage && typeof su.usage === 'object' ? su.usage : null;
    if (st === 'tool' && (TOOL_ERR_STATES.has(up) || (state !== 'ACTIVE' && rawErr))) return { kind: 'tool_error', stepIndex: su.step_index, toolName: tn, state: up || 'ERROR', summary: summarizeToolParameters(tn, su.tool_info?.parameters), error: rawErr, durationSeconds: su.duration_seconds };
    if (st === 'agent_response' && typeof su.text_delta === 'string') return { kind: 'text_delta', stepIndex: su.step_index, textDelta: su.text_delta, state, usage };
    return { kind: 'step_update', stepType: st, state, stepIndex: su.step_index, usage };
  }
  if (p.event === 'result' && p.result) { const r = p.result; return { kind: 'result', conversationId: r.conversation_id || '', status: r.status || '', response: r.response || '', error: extractErrText(r.error) || extractErrText(r.error_message), durationSeconds: r.duration_seconds, finishedReason: r.finished_reason || '', usage: r.usage || null }; }
  return { kind: 'other', raw: p };
}

export function buildChildEnv(config, agyBin, bridgeMeta = {}) {
  const isWin = process.platform === 'win32', delim = path.delimiter;
  const parts = [path.dirname(process.execPath), agyBin ? path.dirname(agyBin) : '', ...(isWin ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']), ...(process.env.PATH || '').split(delim)].filter(Boolean);
  const env = { HOME: process.env.HOME || process.env.USERPROFILE || '', USER: process.env.USER || process.env.USERNAME || '', LOGNAME: process.env.LOGNAME || process.env.USERNAME || '', ...(isWin ? {} : { SHELL: process.env.SHELL || '/bin/zsh' }), TERM: 'xterm-256color', LANG: process.env.LANG || 'en_US.UTF-8', PATH: [...new Set(parts)].join(delim), FEISHU_REMOTE_BRIDGE_CHILD: '1', ...(bridgeMeta?.acpMode ? { FEISHU_REMOTE_ACP_MODE: '1' } : {}) };
  for (const [mk, ek] of [['chatId', 'FEISHU_REMOTE_CHAT_ID'], ['openId', 'FEISHU_REMOTE_OPEN_ID'], ['sessionKey', 'FEISHU_REMOTE_SESSION_KEY'], ['threadRootId', 'FEISHU_REMOTE_THREAD_ROOT_ID'], ['mode', 'FEISHU_REMOTE_MODE']]) if (bridgeMeta?.[mk]) env[ek] = String(bridgeMeta[mk]);
  for (const k of [...(isWin ? WIN_KEYS : []), ...SAFE_ENV_KEYS, 'FEISHU_REMOTE_CONFIG_DIR', 'ANTIGRAVITY_API_KEY', 'GEMINI_API_KEY']) if (process.env[k]) env[k] = process.env[k];
  if (!isWin && process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  const proxy = config?.agy?.proxy?.trim();
  if (proxy) { env.http_proxy = env.https_proxy = env.HTTP_PROXY = env.HTTPS_PROXY = proxy; env.no_proxy = env.NO_PROXY = '127.0.0.1,localhost,::1'; }
  return env;
}

export const getWindowsSpawnOpts = (binPath) => (process.platform !== 'win32' ? {} : { windowsHide: true, ...(/\.(cmd|bat)$/i.test(String(binPath || '')) ? { shell: true } : {}) });
const quoteWin = (a) => { const s = String(a ?? ''); return !s || /[\s"&|<>^()%!]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s; };
export const prepareSpawnTarget = (binPath, args) => { const opts = getWindowsSpawnOpts(binPath); return opts.shell ? { command: quoteWin(binPath), args: args.map(quoteWin), opts } : { command: binPath, args, opts }; };

export function killChildTree(child, sig = 'SIGTERM', useDetached = process.platform !== 'win32') {
  if (!child) return;
  if (process.platform === 'win32' && sig === 'SIGKILL' && child.pid) { try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref(); return; } catch {} }
  if (process.platform !== 'win32' && useDetached && child.pid) { try { process.kill(-child.pid, sig); return; } catch {} }
  try { child.kill(sig); } catch {}
}
export const scheduleSigkill = (child, useDetached, delayMs = 3000) => { const t = setTimeout(() => { if (isChildAlive(child)) killChildTree(child, 'SIGKILL', useDetached); }, delayMs); t.unref?.(); return t; };

export function createStreamTurnAccumulator(initialConvId = '') {
  return {
    startedAt: Date.now(), resolvedConvId: initialConvId || '', accumulatedText: '', toolsUsed: [], toolErrors: [], compacted: false, finalResult: null,
    ingest(evt) {
      if (evt.kind === 'init') { if (evt.conversationId) this.resolvedConvId = evt.conversationId; if (Array.isArray(evt.expandedCommands) && evt.expandedCommands.some((c) => c?.name === 'compact')) this.compacted = true; }
      else if (evt.kind === 'tool_start') this.toolsUsed.push(evt.toolName);
      else if (evt.kind === 'tool_error') this.toolErrors.push({ stepIndex: evt.stepIndex, toolName: evt.toolName, summary: evt.summary || '', error: evt.error || '', state: evt.state || 'ERROR' });
      else if (evt.kind === 'step_update' && evt.stepType === 'checkpoint' && String(evt.state || '').toUpperCase() === 'DONE') this.compacted = true;
      else if (evt.kind === 'text_delta') this.accumulatedText += evt.textDelta;
      else if (evt.kind === 'result') { this.finalResult = evt; if (evt.conversationId) this.resolvedConvId = evt.conversationId; }
    },
  };
}

export function spawnAgyStreamProcess({ prompt = '', useStdin = true, cwd, conversationId = '', mode = 'auto', model = '', effort = '', addDirs = [], settings = null, timeoutSeconds = 3600, config, bridgeMeta = {} }) {
  const agyBin = config?.agy?.bin?.trim() || detectAgyBin();
  if (!agyBin) throw new Error('Could not find `agy` binary. Set `agy.bin` in config or check PATH.');
  const useDetached = process.platform !== 'win32', prepared = prepareSpawnTarget(agyBin, buildAgyArgs({ prompt, useStdin, conversationId, mode, model, effort, addDirs, settings, timeoutSeconds }));
  return { child: spawn(prepared.command, prepared.args, { cwd: cwd || config?.agy?.defaultCwd || process.cwd(), env: buildChildEnv(config, agyBin, bridgeMeta), detached: useDetached, stdio: [useStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'], ...prepared.opts }), useDetached, agyBin };
}

export function runAgyTurn({ prompt, cwd, conversationId = '', mode = 'auto', model = '', effort = '', addDirs = [], settings = null, config, bridgeMeta = {}, onEvent, signal }) {
  return new Promise((resolve, reject) => {
    const useStdin = !isSlashCommandPrintPrompt(prompt);
    let spawned; try { spawned = spawnAgyStreamProcess({ prompt, useStdin, cwd, conversationId, mode, model, effort, addDirs, settings, timeoutSeconds: config?.agy?.timeoutSeconds ?? 3600, config, bridgeMeta }); } catch (err) { return reject(err); }
    const { child, useDetached } = spawned, acc = createStreamTurnAccumulator(conversationId);
    if (useStdin && child.stdin) { child.stdin.on('error', () => {}); try { child.stdin.write(buildAgyStreamInputLine(prompt)); child.stdin.end(); } catch {} }
    let stderr = '', aborted = false, killTimer = null;
    const onAbort = () => { aborted = true; if (!child.killed) { killChildTree(child, 'SIGTERM', useDetached); killTimer = scheduleSigkill(child, useDetached, 3000); } };
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => { const evt = parseAgyStreamLine(line); if (evt) { acc.ingest(evt); try { onEvent?.(evt); } catch {} } });
    child.stderr.on('data', (c) => { if (stderr.length < 8192) stderr = (stderr + c.toString('utf8')).slice(0, 8192); });
    const cleanup = () => { if (killTimer) clearTimeout(killTimer); signal?.removeEventListener('abort', onAbort); rl.close(); };
    child.on('error', (err) => { cleanup(); reject(err); });
    child.on('close', (code) => { cleanup(); const fr = acc.finalResult; resolve({ conversationId: acc.resolvedConvId || fr?.conversationId || '', response: (fr?.response || acc.accumulatedText || '').trim(), status: aborted ? 'ABORTED' : fr?.status || (code === 0 ? 'SUCCESS' : 'ERROR'), finishedReason: fr?.finishedReason || '', error: fr?.error || '', durationSeconds: fr?.durationSeconds ?? null, usage: fr?.usage || null, toolsUsed: acc.toolsUsed, toolErrors: acc.toolErrors, stderr: stderr.trim(), exitCode: code ?? -1, aborted, compacted: acc.compacted }); });
  });
}

export function execAgyCommand(config, args, { timeoutMs = 15_000, label = `agy ${args[0] || ''}` } = {}) {
  return new Promise((resolve, reject) => {
    const agyBin = config?.agy?.bin?.trim() || detectAgyBin(); if (!agyBin) return reject(new Error('Could not find `agy` binary.'));
    const effMs = Math.max(2000, Number(timeoutMs) || 15_000), prep = prepareSpawnTarget(agyBin, args);
    const child = spawn(prep.command, prep.args, { env: buildChildEnv(config, agyBin), stdio: ['ignore', 'pipe', 'pipe'], ...prep.opts });
    let stdout = '', stderr = '', settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; killChildTree(child, 'SIGKILL', false); reject(new Error(`${label} timed out after ${Math.round(effMs / 1000)}s`)); } }, effMs);
    timer.unref?.();
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { if (stderr.length < 8192) stderr += d.toString('utf8'); });
    child.on('error', (err) => { clearTimeout(timer); if (!settled) { settled = true; reject(err); } });
    child.on('close', (code) => { clearTimeout(timer); if (!settled) { settled = true; resolve({ code: code ?? -1, stdout, stderr }); } });
  });
}

const modelKey = (c) => `${c?.agy?.bin?.trim() || detectAgyBin()}|${c?.agy?.proxy || ''}`;
export function seedAgyModelsCache(config, models = []) { if (!Array.isArray(models) || !models.length) return; const clean = [...new Set(models.map((m) => String(m || '').trim()).filter(Boolean))]; if (clean.length) modelsCache.set(modelKey(config), { ts: Date.now(), models: clean }); }
function fetchAgyModelsDedup(config, key, timeoutMs) {
  if (modelsInFlight.has(key)) return modelsInFlight.get(key);
  const p = (async () => {
    const { code, stdout, stderr } = await execAgyCommand(config, ['models'], { timeoutMs, label: 'agy models' });
    if (code !== 0 && !stdout.trim()) throw new Error(stderr.trim() || `agy models exited with code ${code}`);
    const models = stdout.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('Fetching available models'));
    if (models.length) modelsCache.set(key, { ts: Date.now(), models });
    return models;
  })();
  modelsInFlight.set(key, p);
  p.finally(() => { if (modelsInFlight.get(key) === p) modelsInFlight.delete(key); }).catch(() => {});
  return p;
}
export async function listAgyModels(config, { timeoutMs = 15_000, forceRefresh = false } = {}) {
  const key = modelKey(config), hit = !forceRefresh ? modelsCache.get(key) : null, age = hit ? Date.now() - hit.ts : Infinity;
  if (hit && age < MODELS_TTL) return [...hit.models];
  if (hit && age < MODELS_STALE_TTL) { void fetchAgyModelsDedup(config, key, timeoutMs).catch(() => {}); return [...hit.models]; }
  return [...(await fetchAgyModelsDedup(config, key, timeoutMs))];
}
