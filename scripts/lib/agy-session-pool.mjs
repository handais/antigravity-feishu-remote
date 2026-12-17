import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { buildAgyStreamInputLine, createStreamTurnAccumulator, isSafeCliConversationId, killChildTree, normalizeAddDirs, parseAgyStreamLine, runAgyTurn, scheduleSigkill, serializeSettingsArg, spawnAgyStreamProcess } from './agy-runner.mjs';
import { getGeminiRoot } from './desktop-sessions.mjs';

export const ASYNC_ORCHESTRATION_TOOLS = new Set(['invoke_subagent', 'send_message', 'manage_subagents', 'swarm', 'schedule', 'manage_task', 'run_workflow']);
export const isAsyncWorkflowPrompt = (text = '') => /^\/(?:teamwork|swarm|schedule)(?:\s|$)/i.test(String(text || '').trim().replace(/^\[agy\]\s*/i, ''));
const isChildAlive = (child) => Boolean(child && child.exitCode === null && child.signalCode === null && !child.killed);
const signatureMatches = (a, b) => a?.cwd === b?.cwd && a?.mode === b?.mode && a?.model === b?.model && a?.effort === b?.effort && a?.addDirsKey === b?.addDirsKey && a?.settingsKey === b?.settingsKey && a?.agyBin === b?.agyBin && a?.proxy === b?.proxy && a?.openId === b?.openId;
const clearTimer = (entry, key) => { if (entry?.[key]) { clearTimeout(entry[key]); entry[key] = null; } };

function defaultIsTranscriptRecentlyActive(conversationId, graceMs) {
  if (!isSafeCliConversationId(conversationId) || !Number.isFinite(graceMs) || graceMs <= 0) return false;
  try {
    const stat = fs.statSync(path.join(getGeminiRoot(), 'antigravity-cli', 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl'));
    return Boolean(stat.isFile() && stat.mtimeMs > 0 && Date.now() - stat.mtimeMs <= graceMs);
  } catch { return false; }
}

const buildPoolResult = (acc, fallbackConvId, stderr, { status, finishedReason = '', error = '', durationSeconds = null, usage = null, exitCode = 0, aborted = false, timedOut = false, persistent = false }) => ({
  conversationId: acc.resolvedConvId || acc.finalResult?.conversationId || fallbackConvId || '',
  response: (acc.finalResult?.response || acc.accumulatedText || '').trim(),
  status, finishedReason, error, durationSeconds, usage,
  toolsUsed: [...acc.toolsUsed], toolErrors: [...acc.toolErrors], stderr: String(stderr || '').trim(),
  exitCode, aborted, ...(timedOut ? { timedOut: true } : {}), persistent, compacted: Boolean(acc.compacted),
});

export function createAgySessionPool({ maxSessions = 4, idleTtlMs = 30 * 60 * 1000, asyncTurnWatchdogMs = 15 * 60 * 1000, transcriptGraceMs = 3 * 60 * 1000, isTranscriptRecentlyActive = null, onAsyncEvent = null } = {}) {
  const sessions = new Map();
  let asyncHandler = typeof onAsyncEvent === 'function' ? onAsyncEvent : null;
  let asyncTurnSeq = 0;

  const terminateEntryProcess = (entry, { immediate = false } = {}) => {
    if (!entry) return;
    clearTimer(entry, 'idleTimer'); clearTimer(entry, 'asyncWatchdogTimer');
    try { entry.rl?.close(); } catch {}
    try { if (entry.child?.stdin && !entry.child.stdin.destroyed) entry.child.stdin.end(); } catch {}
    if (!isChildAlive(entry.child)) return;
    let termTimer = null;
    if (immediate) killChildTree(entry.child, 'SIGTERM', entry.useDetached);
    else { termTimer = setTimeout(() => { if (isChildAlive(entry.child)) killChildTree(entry.child, 'SIGTERM', entry.useDetached); }, 1000); termTimer.unref?.(); }
    const killTimer = scheduleSigkill(entry.child, entry.useDetached, immediate ? 1500 : 3000);
    entry.child.once('close', () => { if (termTimer) clearTimeout(termTimer); clearTimeout(killTimer); });
  };

  const release = (runKey, { immediate = false, force = false } = {}) => {
    const entry = sessions.get(runKey); if (!entry) return false;
    if (entry.busy && !force) { entry.releaseWhenIdle = true; return false; }
    sessions.delete(runKey); terminateEntryProcess(entry, { immediate }); return true;
  };
  const armIdleTimer = (entry) => {
    clearTimer(entry, 'idleTimer');
    if (!Number.isFinite(idleTtlMs) || idleTtlMs <= 0) return;
    entry.idleTimer = setTimeout(() => { if (sessions.get(entry.key) === entry && !entry.busy && !entry.asyncTurn) release(entry.key); }, idleTtlMs);
    entry.idleTimer.unref?.();
  };
  const evictOldestIdle = () => {
    let oldest = null;
    for (const e of sessions.values()) if (!e.busy && !e.asyncTurn && (!oldest || e.lastActiveAt < oldest.lastActiveAt)) oldest = e;
    if (oldest) release(oldest.key);
  };

  const spawnEntry = ({ runKey, cwd, conversationId, mode, model, effort, addDirs, settings, signature, config, bridgeMeta, meta }) => {
    const { child, useDetached } = spawnAgyStreamProcess({ cwd, conversationId, mode, model, effort, addDirs, settings, timeoutSeconds: 0, config, bridgeMeta });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const entry = { key: runKey, child, rl, useDetached, signature, conversationId: conversationId || '', busy: false, releaseWhenIdle: false, activeTurn: null, asyncTurn: null, meta: meta || {}, stderr: '', idleTimer: null, asyncWatchdogTimer: null, createdAt: Date.now(), lastActiveAt: Date.now() };
    const emitAsync = (payload) => { if (asyncHandler) try { Promise.resolve(asyncHandler(payload)).catch((e) => console.error('[feishu-remote] async session event handler error:', e)); } catch (e) { console.error('[feishu-remote] async session event handler sync error:', e); } };
    const finishAsyncTurn = (status, extra = {}) => {
      clearTimer(entry, 'asyncWatchdogTimer');
      const finished = entry.asyncTurn; entry.asyncTurn = null;
      const stderrCopy = extra.stderr ?? entry.stderr;
      if (extra.stderr === undefined) entry.stderr = '';
      emitAsync({ type: 'result', runKey: entry.key, entry, turnId: finished?.turnId || 0, ...(extra.evt ? { evt: extra.evt } : {}), result: buildPoolResult(finished, entry.conversationId, stderrCopy, { status, durationSeconds: (Date.now() - finished.startedAt) / 1000, ...extra }) });
    };
    const armAsyncWatchdog = () => {
      clearTimer(entry, 'asyncWatchdogTimer');
      if (!Number.isFinite(asyncTurnWatchdogMs) || asyncTurnWatchdogMs <= 0) return;
      entry.asyncWatchdogTimer = setTimeout(() => {
        if (!entry.asyncTurn) return;
        const checkActive = typeof isTranscriptRecentlyActive === 'function' ? isTranscriptRecentlyActive : defaultIsTranscriptRecentlyActive;
        if (entry.conversationId && checkActive(entry.conversationId, transcriptGraceMs)) {
          console.warn(`[feishu-remote] Async watchdog extended: transcript still active for conv=${entry.conversationId.slice(0, 8)}`);
          entry.lastActiveAt = Date.now(); armAsyncWatchdog(); return;
        }
        finishAsyncTurn('ERROR', { finishedReason: `Async session wakeup timed out after ${Math.round(asyncTurnWatchdogMs / 1000)}s.`, exitCode: 1 });
        release(entry.key, { immediate: true });
      }, asyncTurnWatchdogMs);
      entry.asyncWatchdogTimer.unref?.();
    };

    child.stdin.on('error', () => {});
    child.stderr.on('data', (chunk) => { if (entry.stderr.length < 8192) entry.stderr = (entry.stderr + chunk.toString('utf8')).slice(0, 8192); });

    rl.on('line', (line) => {
      const evt = parseAgyStreamLine(line); if (!evt) return;
      entry.lastActiveAt = Date.now();
      if (entry.activeTurn) {
        const turn = entry.activeTurn;
        turn.acc.ingest(evt);
        if (turn.acc.resolvedConvId) entry.conversationId = turn.acc.resolvedConvId;
        try { turn.onEvent?.(evt); } catch {}
        if (evt.kind === 'result') {
          const status = turn.aborted ? 'ABORTED' : evt.status || 'SUCCESS', isErr = status !== 'SUCCESS';
          const payload = buildPoolResult(turn.acc, entry.conversationId, entry.stderr, { status, finishedReason: evt.finishedReason || '', error: evt.error || '', durationSeconds: evt.durationSeconds ?? null, usage: evt.usage || null, exitCode: isErr ? 1 : 0, aborted: Boolean(turn.aborted), persistent: !isErr && !turn.aborted && !entry.releaseWhenIdle });
          entry.stderr = ''; turn.settle(payload);
          if (isErr || turn.aborted || entry.releaseWhenIdle) release(entry.key, { force: true }); else armIdleTimer(entry);
        }
        return;
      }
      if (evt.kind === 'init') { if (evt.conversationId) entry.conversationId = evt.conversationId; return; }
      if (evt.kind === 'other' || evt.kind === 'non_json') return;
      if (!entry.asyncTurn) { entry.asyncTurn = createStreamTurnAccumulator(entry.conversationId); entry.asyncTurn.turnId = ++asyncTurnSeq; emitAsync({ type: 'start', runKey: entry.key, entry, turnId: entry.asyncTurn.turnId, evt }); }
      armIdleTimer(entry); armAsyncWatchdog(); entry.asyncTurn.ingest(evt);
      if (evt.kind !== 'result') { emitAsync({ type: 'event', runKey: entry.key, entry, turnId: entry.asyncTurn.turnId, evt }); return; }
      if (evt.conversationId) entry.conversationId = evt.conversationId;
      finishAsyncTurn(evt.status || 'SUCCESS', { evt, finishedReason: evt.finishedReason || '', error: evt.error || '', usage: evt.usage || null, exitCode: evt.status && evt.status !== 'SUCCESS' ? 1 : 0, persistent: true });
    });

    const cleanupOnExit = () => { clearTimer(entry, 'idleTimer'); clearTimer(entry, 'asyncWatchdogTimer'); if (sessions.get(entry.key) === entry) sessions.delete(entry.key); try { entry.rl.close(); } catch {} };
    child.on('error', (err) => { cleanupOnExit(); if (entry.activeTurn) entry.activeTurn.reject(err); else if (entry.asyncTurn) finishAsyncTurn('ERROR', { finishedReason: err?.message || String(err), stderr: entry.stderr || err?.message || String(err), exitCode: 1 }); });
    child.on('close', (exitCode) => {
      cleanupOnExit();
      if (entry.activeTurn) {
        const turn = entry.activeTurn;
        turn.settle(buildPoolResult(turn.acc, entry.conversationId, entry.stderr, { status: turn.aborted ? 'ABORTED' : turn.timedOut ? 'ERROR' : exitCode === 0 ? 'SUCCESS' : 'ERROR', finishedReason: turn.timedOut ? `Turn timed out after ${turn.timeoutSeconds}s.` : '', durationSeconds: (Date.now() - turn.startedAt) / 1000, exitCode: turn.timedOut ? 124 : (exitCode ?? -1), aborted: Boolean(turn.aborted), timedOut: Boolean(turn.timedOut) }));
      } else if (entry.asyncTurn) finishAsyncTurn(exitCode === 0 ? 'SUCCESS' : 'ERROR', { exitCode: exitCode ?? -1 });
    });
    sessions.set(runKey, entry);
    return entry;
  };

  const runTurn = ({ runKey, prompt, cwd, conversationId = '', mode = 'auto', model = '', effort = '', addDirs = [], settings = null, timeoutSeconds = null, config, bridgeMeta = {}, meta = {}, onEvent, signal }) => {
    const cleanAddDirs = normalizeAddDirs(addDirs);
    const cleanSettings = serializeSettingsArg(settings);
    const signature = { cwd: cwd || config?.agy?.defaultCwd || process.cwd(), mode: mode || 'auto', model: model || '', effort: effort || '', addDirsKey: cleanAddDirs.join('\0'), settingsKey: cleanSettings, agyBin: config?.agy?.bin || '', proxy: config?.agy?.proxy || '', openId: bridgeMeta?.openId || '' };
    const cap = Math.max(1, Number(maxSessions) || 4);
    let entry = sessions.get(runKey);
    if (entry?.asyncTurn) {
      const oneShotCfg = timeoutSeconds !== null && timeoutSeconds !== undefined ? { ...config, agy: { ...(config?.agy || {}), timeoutSeconds } } : config;
      return runAgyTurn({ prompt, cwd: signature.cwd, conversationId, mode: signature.mode, model: signature.model, effort: signature.effort, addDirs: cleanAddDirs, settings: cleanSettings, config: oneShotCfg, bridgeMeta, onEvent, signal }).then((res) => ({ ...res, persistent: false }));
    }
    const canReuse = Boolean(entry && isChildAlive(entry.child) && !entry.busy && !entry.releaseWhenIdle && !entry.asyncTurn && signatureMatches(entry.signature, signature) && (!conversationId ? !entry.conversationId : (!entry.conversationId || entry.conversationId === conversationId)));
    if (!canReuse) {
      if (entry && !entry.asyncTurn) release(runKey, { force: true });
      if (sessions.size >= cap) evictOldestIdle();
      if (sessions.size >= cap) {
        const oneShotCfg = timeoutSeconds !== null && timeoutSeconds !== undefined ? { ...config, agy: { ...(config?.agy || {}), timeoutSeconds } } : config;
        return runAgyTurn({ prompt, cwd: signature.cwd, conversationId, mode: signature.mode, model: signature.model, effort: signature.effort, addDirs: cleanAddDirs, settings: cleanSettings, config: oneShotCfg, bridgeMeta, onEvent, signal }).then((res) => ({ ...res, persistent: false }));
      }
      entry = spawnEntry({ runKey, cwd: signature.cwd, conversationId, mode: signature.mode, model: signature.model, effort: signature.effort, addDirs: cleanAddDirs, settings: cleanSettings, signature, config, bridgeMeta, meta });
    } else entry.meta = { ...entry.meta, ...meta };

    clearTimer(entry, 'idleTimer'); entry.busy = true; entry.lastActiveAt = Date.now();
    return new Promise((resolve, reject) => {
      let settled = false, killTimer = null, turnTimeoutTimer = null;
      const done = (fn, val) => { if (settled) return; settled = true; if (turnTimeoutTimer) clearTimeout(turnTimeoutTimer); if (killTimer) clearTimeout(killTimer); signal?.removeEventListener('abort', handleAbort); entry.busy = false; entry.activeTurn = null; fn(val); };
      const terminateActive = () => { if (isChildAlive(entry.child)) { killChildTree(entry.child, 'SIGTERM', entry.useDetached); killTimer = scheduleSigkill(entry.child, entry.useDetached, 3000); } };
      const handleAbort = () => { if (entry.activeTurn) { entry.activeTurn.aborted = true; terminateActive(); } };
      const normTimeout = Number.isFinite(Number(timeoutSeconds)) && Number(timeoutSeconds) > 0 ? Number(timeoutSeconds) : 0;
      if (normTimeout > 0) { turnTimeoutTimer = setTimeout(() => { if (entry.activeTurn) { entry.activeTurn.timedOut = true; terminateActive(); } }, normTimeout * 1000); turnTimeoutTimer.unref?.(); }
      const acc = createStreamTurnAccumulator(conversationId || entry.conversationId || '');
      entry.activeTurn = { startedAt: acc.startedAt, acc, aborted: false, timedOut: false, timeoutSeconds: normTimeout, onEvent, settle: (r) => done(resolve, r), reject: (e) => done(reject, e) };
      if (signal?.aborted) { entry.activeTurn.aborted = true; terminateActive(); entry.activeTurn.settle(buildPoolResult(acc, entry.conversationId, entry.stderr, { status: 'ABORTED', exitCode: -1, aborted: true })); release(runKey, { immediate: true, force: true }); return; }
      signal?.addEventListener('abort', handleAbort, { once: true });
      try { entry.child.stdin.write(buildAgyStreamInputLine(prompt)); } catch (err) { release(runKey, { force: true }); entry.activeTurn.reject(err); }
    });
  };

  return {
    runTurn, release,
    disposeAll: ({ immediate = true } = {}) => { for (const k of [...sessions.keys()]) release(k, { immediate, force: true }); },
    has: (runKey) => Boolean(sessions.get(runKey) && isChildAlive(sessions.get(runKey).child)),
    isAsyncActive: (runKey) => Boolean(sessions.get(runKey)?.asyncTurn),
    size: () => sessions.size,
    getInfo: (runKey) => { const e = sessions.get(runKey); return e ? { key: e.key, pid: e.child?.pid || 0, conversationId: e.conversationId || '', busy: Boolean(e.busy), lastActiveAt: e.lastActiveAt } : null; },
    listSessions: () => [...sessions.values()].filter((e) => isChildAlive(e.child)).map((e) => ({ runKey: e.key, pid: e.child?.pid || 0, conversationId: e.conversationId || '', cwd: e.signature?.cwd || '', mode: e.signature?.mode || '', model: e.signature?.model || '', busy: Boolean(e.busy), asyncActive: Boolean(e.asyncTurn), startedAt: e.activeTurn?.startedAt || e.asyncTurn?.startedAt || e.createdAt || e.lastActiveAt, lastActiveAt: e.lastActiveAt, meta: e.meta || {} })),
    getMeta: (runKey) => sessions.get(runKey)?.meta || {},
    updateMeta: (runKey, patch = {}) => { const e = sessions.get(runKey); if (!e || !patch || typeof patch !== 'object') return null; e.meta = { ...(e.meta || {}), ...patch }; return e.meta; },
    setOnAsyncEvent: (fn) => { asyncHandler = typeof fn === 'function' ? fn : null; },
  };
}
