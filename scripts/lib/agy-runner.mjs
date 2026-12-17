import { spawn } from 'node:child_process';
import readline from 'node:readline';
import path from 'node:path';
import { detectAgyBin } from './config.mjs';

export const VALID_MODES = ['accept-edits', 'plan', 'auto', 'full', 'default'];
export const VALID_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
const SAFE_MODEL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]{0,127}$/;
const SAFE_CONV_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SAFE_COMPACT_RE = /^\/compact(?:\s+[^&|<>^%\r\n"'`]+)?$/i;
const WIN_KEYS = ['USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP', 'ProgramFiles', 'ProgramFiles(x86)'];
const SAFE_ENV_KEYS = ['SSH_AUTH_SOCK', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_CONFIG_HOME', 'LC_ALL', 'LC_CTYPE'];
const MODELS_CACHE_TTL_MS = 10 * 60 * 1000;
const modelsCache = new Map();
const modelsInFlight = new Map();

export const isValidModelName = (model) => {
  const clean = String(model || '').trim();
  return Boolean(clean && SAFE_MODEL_NAME_RE.test(clean));
};

export const isSafeCliConversationId = (id) => {
  const clean = String(id || '').trim();
  return Boolean(clean && !clean.includes('..') && SAFE_CONV_ID_RE.test(clean));
};

export function isSlashCommandPrintPrompt(prompt = '') {
  const clean = String(prompt || '').trim();
  if (!clean || clean.length > 4000) return false;
  return SAFE_COMPACT_RE.test(clean.replace(/^\[agy\]\s*/i, ''));
}

export const buildAgyStreamInputLine = (prompt) =>
  `${JSON.stringify({ event: 'user', message: { content: String(prompt ?? '') } })}\n`;

export function normalizeAddDirs(addDirs) {
  if (!Array.isArray(addDirs)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of addDirs) {
    const trimmed = String(raw || '').trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= 8) break;
  }
  return out;
}

export function serializeSettingsArg(settings) {
  if (!settings) return '';
  if (typeof settings === 'string') return settings.trim();
  if (typeof settings === 'object' && !Array.isArray(settings) && Object.keys(settings).length > 0) return JSON.stringify(settings);
  return '';
}

export function buildAgyArgs({ prompt = '', useStdin = false, conversationId = '', mode = 'auto', model = '', effort = '', addDirs = [], settings = null, timeoutSeconds = 3600 }) {
  const args = useStdin ? ['--input-format', 'stream-json', '--output-format', 'stream-json'] : ['-p', prompt, '--output-format', 'stream-json'];
  if (conversationId) {
    if (!isSafeCliConversationId(conversationId)) throw new Error(`Invalid conversationId rejected: ${conversationId}`);
    args.push('--conversation', conversationId);
  }
  if (mode === 'plan' || mode === 'accept-edits' || mode === 'auto') args.push('--mode', mode);
  else if (mode === 'full') args.push('--dangerously-skip-permissions');
  if (model && model !== 'default') {
    if (!isValidModelName(model)) throw new Error(`Invalid model name rejected: ${model}`);
    args.push('--model', model);
  }
  if (effort && VALID_EFFORTS.includes(effort)) args.push('--effort', effort);
  for (const d of normalizeAddDirs(addDirs)) args.push('--add-dir', d);
  const settingsArg = serializeSettingsArg(settings);
  if (settingsArg) args.push('--settings', settingsArg);
  if (typeof timeoutSeconds === 'number' && timeoutSeconds > 0) args.push('--print-timeout', `${Math.floor(timeoutSeconds)}s`);
  return args;
}

const cleanSummary = (val, maxLen = 80) => String(val || '').replace(/\s+/g, ' ').replace(/`/g, "'").trim().slice(0, maxLen);

function summarizeToolParameters(toolName, params = {}) {
  if (!params || typeof params !== 'object') return '';
  if (params.CommandLine) return cleanSummary(params.CommandLine, 80);
  if (params.Path) return cleanSummary(params.Path, 80);
  if (params.query) return cleanSummary(params.query, 80);
  if (params.Prompt) return cleanSummary(params.Prompt, 60);
  const k = Object.keys(params)[0];
  return k && params[k] !== undefined ? cleanSummary(`${k}=${params[k]}`, 72) : cleanSummary(toolName || '', 40);
}

function extractErrorText(val) {
  if (!val) return '';
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'object') {
    const nested = val.message || val.error || val.detail || val.reason || '';
    if (typeof nested === 'string' && nested.trim()) return nested.trim();
    try { return JSON.stringify(val).trim(); } catch { return ''; }
  }
  return String(val).trim();
}

export function parseAgyStreamLine(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith('{')) return { kind: 'non_json', raw: trimmed };
  let parsed;
  try { parsed = JSON.parse(trimmed); } catch { return { kind: 'non_json', raw: trimmed }; }

  if (parsed.event === 'init') {
    const hasExpanded = Array.isArray(parsed.init?.expanded_commands);
    return { kind: 'init', conversationId: parsed.conversation_id || '', cwd: parsed.init?.cwd || '', permissionMode: parsed.init?.permission_mode || '', ...(hasExpanded ? { expandedCommands: parsed.init.expanded_commands } : {}) };
  }
  if (parsed.event === 'step_update' && parsed.step_update) {
    const su = parsed.step_update;
    const stepType = su.step_type || '';
    const state = su.state || '';
    const toolName = su.tool_name || su.tool_info?.name || 'tool';
    if (stepType === 'tool' && state === 'ACTIVE') {
      return { kind: 'tool_start', stepIndex: su.step_index, toolName, summary: summarizeToolParameters(toolName, su.tool_info?.parameters), parameters: su.tool_info?.parameters || null };
    }
    if (stepType === 'tool' && state === 'DONE') {
      return { kind: 'tool_done', stepIndex: su.step_index, toolName, durationSeconds: su.duration_seconds };
    }
    const upperState = String(state || '').toUpperCase();
    const rawToolErr = extractErrorText(su.error) || extractErrorText(su.error_message) || extractErrorText(su.tool_info?.error);
    const stepUsage = su.usage && typeof su.usage === 'object' ? su.usage : null;
    if (stepType === 'tool' && (['ERROR', 'FAILED', 'DENIED', 'CANCELLED', 'CANCELED'].includes(upperState) || (state !== 'ACTIVE' && Boolean(rawToolErr)))) {
      return { kind: 'tool_error', stepIndex: su.step_index, toolName, state: upperState || 'ERROR', summary: summarizeToolParameters(toolName, su.tool_info?.parameters), error: rawToolErr, durationSeconds: su.duration_seconds };
    }
    if (stepType === 'agent_response' && typeof su.text_delta === 'string') {
      return { kind: 'text_delta', stepIndex: su.step_index, textDelta: su.text_delta, state, usage: stepUsage };
    }
    return { kind: 'step_update', stepType, state, stepIndex: su.step_index, usage: stepUsage };
  }
  if (parsed.event === 'result' && parsed.result) {
    const r = parsed.result;
    return {
      kind: 'result', conversationId: r.conversation_id || '', status: r.status || '', response: r.response || '',
      error: extractErrorText(r.error) || extractErrorText(r.error_message), durationSeconds: r.duration_seconds, finishedReason: r.finished_reason || '', usage: r.usage || null,
    };
  }
  return { kind: 'other', raw: parsed };
}

export function buildChildEnv(config, agyBin, bridgeMeta = {}) {
  const isWin = process.platform === 'win32';
  const delim = path.delimiter;
  const pathParts = [
    path.dirname(process.execPath),
    agyBin ? path.dirname(agyBin) : '',
    ...(isWin ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']),
    ...(process.env.PATH || '').split(delim),
  ].filter(Boolean);
  const env = {
    HOME: process.env.HOME || process.env.USERPROFILE || '',
    USER: process.env.USER || process.env.USERNAME || '',
    LOGNAME: process.env.LOGNAME || process.env.USERNAME || '',
    ...(isWin ? {} : { SHELL: process.env.SHELL || '/bin/zsh' }),
    TERM: 'xterm-256color',
    LANG: process.env.LANG || 'en_US.UTF-8',
    PATH: [...new Set(pathParts)].join(delim),
    FEISHU_REMOTE_BRIDGE_CHILD: '1',
  };
  for (const [metaKey, envKey] of [['chatId', 'FEISHU_REMOTE_CHAT_ID'], ['openId', 'FEISHU_REMOTE_OPEN_ID'], ['sessionKey', 'FEISHU_REMOTE_SESSION_KEY'], ['threadRootId', 'FEISHU_REMOTE_THREAD_ROOT_ID'], ['mode', 'FEISHU_REMOTE_MODE']]) {
    if (bridgeMeta?.[metaKey]) env[envKey] = String(bridgeMeta[metaKey]);
  }
  for (const k of [...(isWin ? WIN_KEYS : []), ...SAFE_ENV_KEYS, 'FEISHU_REMOTE_CONFIG_DIR', 'ANTIGRAVITY_API_KEY', 'GEMINI_API_KEY']) {
    if (process.env[k]) env[k] = process.env[k];
  }
  if (!isWin && process.env.TMPDIR) env.TMPDIR = process.env.TMPDIR;
  const proxy = config?.agy?.proxy?.trim();
  if (proxy) {
    env.http_proxy = env.https_proxy = env.HTTP_PROXY = env.HTTPS_PROXY = proxy;
    env.no_proxy = env.NO_PROXY = '127.0.0.1,localhost,::1';
  }
  return env;
}

export function getWindowsSpawnOpts(binPath) {
  if (process.platform !== 'win32') return {};
  return { windowsHide: true, ...(/\.(cmd|bat)$/i.test(String(binPath || '')) ? { shell: true } : {}) };
}

function quoteWinCmdArg(arg) {
  const s = String(arg ?? '');
  if (!s || /[\s"&|<>^()%!]/.test(s)) return `"${s.replace(/"/g, '\\"')}"`;
  return s;
}

function prepareSpawnTarget(binPath, args) {
  const opts = getWindowsSpawnOpts(binPath);
  if (opts.shell) {
    return {
      command: quoteWinCmdArg(binPath),
      args: args.map(quoteWinCmdArg),
      opts,
    };
  }
  return { command: binPath, args, opts };
}

export function killChildTree(child, sig = 'SIGTERM', useDetached = process.platform !== 'win32') {
  if (!child) return;
  if (process.platform === 'win32' && sig === 'SIGKILL' && child.pid) {
    try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).unref(); return; } catch { /* fallback */ }
  }
  if (process.platform !== 'win32' && useDetached && child.pid) {
    try { process.kill(-child.pid, sig); return; } catch { /* fallback */ }
  }
  try { child.kill(sig); } catch { /* ignore */ }
}

export function scheduleSigkill(child, useDetached, delayMs = 3000) {
  const t = setTimeout(() => {
    if (child && child.exitCode === null && child.signalCode === null && !child.killed) killChildTree(child, 'SIGKILL', useDetached);
  }, delayMs);
  t.unref?.();
  return t;
}

export function createStreamTurnAccumulator(initialConvId = '') {
  return {
    startedAt: Date.now(),
    resolvedConvId: initialConvId || '',
    accumulatedText: '',
    toolsUsed: [],
    toolErrors: [],
    compacted: false,
    finalResult: null,
    ingest(evt) {
      if (evt.kind === 'init') {
        if (evt.conversationId) this.resolvedConvId = evt.conversationId;
        if (Array.isArray(evt.expandedCommands) && evt.expandedCommands.some((c) => c?.name === 'compact')) this.compacted = true;
      } else if (evt.kind === 'tool_start') {
        this.toolsUsed.push(evt.toolName);
      } else if (evt.kind === 'tool_error') {
        this.toolErrors.push({ stepIndex: evt.stepIndex, toolName: evt.toolName, summary: evt.summary || '', error: evt.error || '', state: evt.state || 'ERROR' });
      } else if (evt.kind === 'step_update' && evt.stepType === 'checkpoint' && String(evt.state || '').toUpperCase() === 'DONE') {
        this.compacted = true;
      } else if (evt.kind === 'text_delta') {
        this.accumulatedText += evt.textDelta;
      } else if (evt.kind === 'result') {
        this.finalResult = evt;
        if (evt.conversationId) this.resolvedConvId = evt.conversationId;
      }
    },
  };
}

export function spawnAgyStreamProcess({ prompt = '', useStdin = true, cwd, conversationId = '', mode = 'auto', model = '', effort = '', addDirs = [], settings = null, timeoutSeconds = 3600, config, bridgeMeta = {} }) {
  const agyBin = config?.agy?.bin?.trim() || detectAgyBin();
  if (!agyBin) throw new Error('Could not find `agy` binary. Set `agy.bin` in config or check PATH.');
  const args = buildAgyArgs({ prompt, useStdin, conversationId, mode, model, effort, addDirs, settings, timeoutSeconds });
  const useDetached = process.platform !== 'win32';
  const prepared = prepareSpawnTarget(agyBin, args);
  const child = spawn(prepared.command, prepared.args, {
    cwd: cwd || config?.agy?.defaultCwd || process.cwd(),
    env: buildChildEnv(config, agyBin, bridgeMeta),
    detached: useDetached,
    stdio: [useStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    ...prepared.opts,
  });
  return { child, useDetached, agyBin };
}

export function runAgyTurn({ prompt, cwd, conversationId = '', mode = 'auto', model = '', effort = '', addDirs = [], settings = null, config, bridgeMeta = {}, onEvent, signal }) {
  return new Promise((resolve, reject) => {
    const useStdin = !isSlashCommandPrintPrompt(prompt);
    let spawned;
    try {
      spawned = spawnAgyStreamProcess({ prompt, useStdin, cwd, conversationId, mode, model, effort, addDirs, settings, timeoutSeconds: config?.agy?.timeoutSeconds ?? 3600, config, bridgeMeta });
    } catch (err) {
      return reject(err);
    }
    const { child, useDetached } = spawned;
    if (useStdin && child.stdin) {
      child.stdin.on('error', () => {});
      try { child.stdin.write(buildAgyStreamInputLine(prompt)); child.stdin.end(); } catch { /* handled by close/error */ }
    }
    const acc = createStreamTurnAccumulator(conversationId);
    let stderr = '';
    let aborted = false;
    let killTimer = null;
    const handleAbort = () => {
      aborted = true;
      if (!child.killed) {
        killChildTree(child, 'SIGTERM', useDetached);
        killTimer = scheduleSigkill(child, useDetached, 3000);
      }
    };
    if (signal) {
      if (signal.aborted) handleAbort();
      else signal.addEventListener('abort', handleAbort, { once: true });
    }
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      const evt = parseAgyStreamLine(line);
      if (!evt) return;
      acc.ingest(evt);
      try { onEvent?.(evt); } catch { /* ignore UI callback errors */ }
    });
    child.stderr.on('data', (chunk) => { if (stderr.length < 8192) stderr = (stderr + chunk.toString('utf8')).slice(0, 8192); });
    const cleanup = () => { if (killTimer) clearTimeout(killTimer); signal?.removeEventListener('abort', handleAbort); rl.close(); };
    child.on('error', (err) => { cleanup(); reject(err); });
    child.on('close', (exitCode) => {
      cleanup();
      const fr = acc.finalResult;
      resolve({
        conversationId: acc.resolvedConvId || fr?.conversationId || '',
        response: (fr?.response || acc.accumulatedText || '').trim(),
        status: aborted ? 'ABORTED' : fr?.status || (exitCode === 0 ? 'SUCCESS' : 'ERROR'),
        finishedReason: fr?.finishedReason || '',
        error: fr?.error || '',
        durationSeconds: fr?.durationSeconds ?? null,
        usage: fr?.usage || null,
        toolsUsed: acc.toolsUsed,
        toolErrors: acc.toolErrors,
        stderr: stderr.trim(),
        exitCode: exitCode ?? -1,
        aborted,
        compacted: acc.compacted,
      });
    });
  });
}

export function execAgyCommand(config, args, { timeoutMs = 15_000, label = `agy ${args[0] || ''}` } = {}) {
  return new Promise((resolve, reject) => {
    const agyBin = config?.agy?.bin?.trim() || detectAgyBin();
    if (!agyBin) return reject(new Error('Could not find `agy` binary.'));
    const effectiveTimeout = Math.max(2000, Number(timeoutMs) || 15_000);
    const prepared = prepareSpawnTarget(agyBin, args);
    const child = spawn(prepared.command, prepared.args, { env: buildChildEnv(config, agyBin), stdio: ['ignore', 'pipe', 'pipe'], ...prepared.opts });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killChildTree(child, 'SIGKILL', false);
      reject(new Error(`${label} timed out after ${Math.round(effectiveTimeout / 1000)}s`));
    }, effectiveTimeout);
    timer.unref?.();
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { if (stderr.length < 8192) stderr += d.toString('utf8'); });
    child.on('error', (err) => { clearTimeout(timer); if (!settled) { settled = true; reject(err); } });
    child.on('close', (code) => { clearTimeout(timer); if (!settled) { settled = true; resolve({ code: code ?? -1, stdout, stderr }); } });
  });
}

export async function listAgyModels(config, { timeoutMs = 15_000, forceRefresh = false } = {}) {
  const agyBin = config?.agy?.bin?.trim() || detectAgyBin();
  const key = `${agyBin}|${config?.agy?.proxy || ''}`;
  const cached = !forceRefresh ? modelsCache.get(key) : null;
  if (cached && Date.now() - cached.ts < MODELS_CACHE_TTL_MS) return [...cached.models];
  if (!forceRefresh && modelsInFlight.has(key)) return [...(await modelsInFlight.get(key))];

  const promise = (async () => {
    const { code, stdout, stderr } = await execAgyCommand(config, ['models'], { timeoutMs, label: 'agy models' });
    if (code !== 0 && !stdout.trim()) throw new Error(stderr.trim() || `agy models exited with code ${code}`);
    const models = stdout.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('Fetching available models'));
    if (models.length > 0) modelsCache.set(key, { ts: Date.now(), models });
    return models;
  })();
  modelsInFlight.set(key, promise);
  try { return [...(await promise)]; } finally { modelsInFlight.delete(key); }
}
