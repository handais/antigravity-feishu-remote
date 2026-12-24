import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { buildAgyStreamInputLine, createStreamTurnAccumulator, isChildAlive, isSafeCliConversationId, killChildTree, normalizeAddDirs, parseAgyStreamLine, runAgyTurn, scheduleSigkill, serializeSettingsArg, spawnAgyStreamProcess } from './agy-runner.mjs';
import { pickActivePendingSchedule, readTranscriptCommandTelemetry } from './command-boards.mjs';
import { getGeminiRoot } from './desktop-sessions.mjs';

export const ASYNC_ORCHESTRATION_TOOLS = new Set(['invoke_subagent', 'send_message', 'swarm', 'schedule', 'run_workflow']);
const NATURAL_ASYNC_RE = /(?:\d+\s*(?:秒|分钟?|小时|天)\s*(?:之?后|后).{0,18}(?:提醒|通知|告诉|叫我|发给我|检查|复查|核对|查看|看下|看一下|跟进|巡检|汇报|执行|跑)|(?:每隔|每天|每小时|定时|定期|闹钟).{0,16}(?:提醒|巡检|复查|查看|看下|跟进|监控|汇报|执行|检查|跑|盯)|(?:帮我|帮忙)?(?:盯一下|盯着|守着|通宵|过夜|持续监控).{0,18}(?:晚上|今晚|夜间|明早|失败|failed|报错|巡检|debug|构建|测试|部署|作业|任务|日志|log|进度|跑完|编译|回归)|(?:启动|派发|开|用).{0,10}(?:子代理|subagent|多\s*agent|并行代理)|\b(?:remind\s+me\s+in|in\s+\d+\s*(?:sec|second|min|minute|hour)s?\b.{0,24}\b(?:remind|ping|notify|check|recheck|run)|cron\s+job|every\s+\d+\s*(?:min|minute|hour)s?\b|spawn\s+(?:a\s+)?subagent)\b)/i;
export const isAsyncWorkflowPrompt = (text = '') => { const c = String(text || '').trim().replace(/^\[agy\]\s*/i, ''); return /^\/(?:teamwork|swarm|schedule)(?:\s|$)/i.test(c) || NATURAL_ASYNC_RE.test(c); };
export function hasActiveScheduleInTurn(convId = '', toolsUsed = []) {
  const usedSched = Array.isArray(toolsUsed) && toolsUsed.some((n) => String(n || '').toLowerCase() === 'schedule');
  if (convId && isSafeCliConversationId(convId)) {
    const tel = readTranscriptCommandTelemetry(convId, { maxTailBytes: 512 * 1024 });
    if (Array.isArray(tel?.schedules) && tel.schedules.length > 0) return Boolean(pickActivePendingSchedule(tel.schedules));
  }
  return usedSched;
}

const makeSig = ({ cwd, mode, model, effort, addDirs, settings, config, bridgeMeta }) => {
  const cleanAddDirs = normalizeAddDirs(addDirs), cleanSettings = serializeSettingsArg(settings);
  return { cleanAddDirs, cleanSettings, signature: { cwd: cwd || config?.agy?.defaultCwd || process.cwd(), mode: mode || 'auto', model: model || '', effort: effort || '', addDirsKey: cleanAddDirs.join('\0'), settingsKey: cleanSettings, agyBin: config?.agy?.bin || '', proxy: config?.agy?.proxy || '', openId: bridgeMeta?.openId || '' } };
};
const sigMatches = (a, b) => a?.cwd === b?.cwd && a?.mode === b?.mode && a?.model === b?.model && a?.effort === b?.effort && a?.addDirsKey === b?.addDirsKey && a?.settingsKey === b?.settingsKey && a?.agyBin === b?.agyBin && a?.proxy === b?.proxy && a?.openId === b?.openId;
const clearTimer = (e, k) => { if (e?.[k]) { clearTimeout(e[k]); e[k] = null; } };
const defaultTranscriptActive = (cid, graceMs) => { if (!isSafeCliConversationId(cid) || !Number.isFinite(graceMs) || graceMs <= 0) return false; try { const st = fs.statSync(path.join(getGeminiRoot(), 'antigravity-cli', 'brain', cid, '.system_generated', 'logs', 'transcript.jsonl')); return Boolean(st.isFile() && st.mtimeMs > 0 && Date.now() - st.mtimeMs <= graceMs); } catch { return false; } };
const buildPoolResult = (acc, fb, stderr, { status, finishedReason = '', error = '', durationSeconds = null, usage = null, exitCode = 0, aborted = false, timedOut = false, persistent = false }) => ({ conversationId: acc.resolvedConvId || acc.finalResult?.conversationId || fb || '', response: (acc.finalResult?.response || acc.accumulatedText || '').trim(), status, finishedReason, error, durationSeconds, usage, toolsUsed: [...acc.toolsUsed], toolErrors: [...acc.toolErrors], stderr: String(stderr || '').trim(), exitCode, aborted, ...(timedOut ? { timedOut: true } : {}), persistent, compacted: Boolean(acc.compacted) });

export function createAgySessionPool({ maxSessions = 4, idleTtlMs = 30 * 60_000, asyncTurnWatchdogMs = 15 * 60_000, transcriptGraceMs = 3 * 60_000, isTranscriptRecentlyActive = null, onAsyncEvent = null } = {}) {
  const sessions = new Map();
  let asyncHandler = typeof onAsyncEvent === 'function' ? onAsyncEvent : null, asyncTurnSeq = 0;

  const terminateEntry = (e, { immediate = false } = {}) => {
    if (!e) return;
    clearTimer(e, 'idleTimer'); clearTimer(e, 'asyncWatchdogTimer');
    try { e.rl?.close(); } catch {} try { if (e.child?.stdin && !e.child.stdin.destroyed) e.child.stdin.end(); } catch {}
    if (!isChildAlive(e.child)) return;
    const termTimer = immediate ? (killChildTree(e.child, 'SIGTERM', e.useDetached), null) : (() => { const t = setTimeout(() => { if (isChildAlive(e.child)) killChildTree(e.child, 'SIGTERM', e.useDetached); }, 1000); t.unref?.(); return t; })();
    const killTimer = scheduleSigkill(e.child, e.useDetached, immediate ? 1500 : 3000);
    e.child.once('close', () => { if (termTimer) clearTimeout(termTimer); clearTimeout(killTimer); });
  };
  const release = (runKey, { immediate = false, force = false } = {}) => {
    const e = sessions.get(runKey); if (!e) return false;
    if ((e.busy || e.asyncTurn) && !force) { e.releaseWhenIdle = true; return false; }
    sessions.delete(runKey); terminateEntry(e, { immediate }); return true;
  };
  const armIdleTimer = (e) => { clearTimer(e, 'idleTimer'); if (Number.isFinite(idleTtlMs) && idleTtlMs > 0) { e.idleTimer = setTimeout(() => { if (sessions.get(e.key) === e && !e.busy && !e.asyncTurn) release(e.key); }, idleTtlMs); e.idleTimer.unref?.(); } };
  const evictOldestIdle = () => { let oldest = null; for (const e of sessions.values()) if (!e.busy && !e.asyncTurn && (!oldest || e.lastActiveAt < oldest.lastActiveAt)) oldest = e; if (oldest) release(oldest.key); };

  const spawnEntry = ({ runKey, cwd, conversationId, mode, model, effort, addDirs, settings, signature, config, bridgeMeta, meta }) => {
    const { child, useDetached } = spawnAgyStreamProcess({ cwd, conversationId, mode, model, effort, addDirs, settings, timeoutSeconds: 0, config, bridgeMeta });
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const entry = { key: runKey, child, rl, useDetached, signature, conversationId: conversationId || '', busy: false, releaseWhenIdle: false, activeTurn: null, asyncTurn: null, meta: meta || {}, stderr: '', idleTimer: null, asyncWatchdogTimer: null, createdAt: Date.now(), lastActiveAt: Date.now() };
    const emitAsync = (p) => { if (asyncHandler) try { Promise.resolve(asyncHandler(p)).catch((e) => console.error('[feishu-remote] async session event handler error:', e)); } catch (e) { console.error('[feishu-remote] async session event handler sync error:', e); } };
    const finishAsyncTurn = (status, extra = {}) => {
      clearTimer(entry, 'asyncWatchdogTimer');
      const finished = entry.asyncTurn; entry.asyncTurn = null;
      const stderrCopy = extra.stderr ?? entry.stderr; if (extra.stderr === undefined) entry.stderr = '';
      emitAsync({ type: 'result', runKey: entry.key, entry, turnId: finished?.turnId || 0, ...(extra.evt ? { evt: extra.evt } : {}), result: buildPoolResult(finished, entry.conversationId, stderrCopy, { status, durationSeconds: (Date.now() - finished.startedAt) / 1000, ...extra }) });
      if (entry.releaseWhenIdle && !entry.busy) release(entry.key, { force: true });
    };
    const armWatchdog = () => {
      clearTimer(entry, 'asyncWatchdogTimer');
      if (!Number.isFinite(asyncTurnWatchdogMs) || asyncTurnWatchdogMs <= 0) return;
      entry.asyncWatchdogTimer = setTimeout(() => {
        if (!entry.asyncTurn) return;
        const check = typeof isTranscriptRecentlyActive === 'function' ? isTranscriptRecentlyActive : defaultTranscriptActive;
        if (entry.conversationId && check(entry.conversationId, transcriptGraceMs)) { console.warn(`[feishu-remote] Async watchdog extended: transcript still active for conv=${entry.conversationId.slice(0, 8)}`); entry.lastActiveAt = Date.now(); armWatchdog(); return; }
        finishAsyncTurn('ERROR', { finishedReason: `Async session wakeup timed out after ${Math.round(asyncTurnWatchdogMs / 1000)}s.`, exitCode: 1 });
        release(entry.key, { immediate: true, force: true });
      }, asyncTurnWatchdogMs);
      entry.asyncWatchdogTimer.unref?.();
    };
    child.stdin.on('error', () => {});
    child.stderr.on('data', (c) => { if (entry.stderr.length < 8192) entry.stderr = (entry.stderr + c.toString('utf8')).slice(0, 8192); });
    rl.on('line', (line) => {
      const evt = parseAgyStreamLine(line); if (!evt) return;
      entry.lastActiveAt = Date.now();
      if (entry.activeTurn) {
        const turn = entry.activeTurn; turn.acc.ingest(evt); if (turn.acc.resolvedConvId) entry.conversationId = turn.acc.resolvedConvId;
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
      armIdleTimer(entry); armWatchdog(); entry.asyncTurn.ingest(evt);
      if (evt.kind !== 'result') { emitAsync({ type: 'event', runKey: entry.key, entry, turnId: entry.asyncTurn.turnId, evt }); return; }
      if (evt.conversationId) entry.conversationId = evt.conversationId;
      finishAsyncTurn(evt.status || 'SUCCESS', { evt, finishedReason: evt.finishedReason || '', error: evt.error || '', usage: evt.usage || null, exitCode: evt.status && evt.status !== 'SUCCESS' ? 1 : 0, persistent: !entry.releaseWhenIdle });
    });
    const cleanupOnExit = () => { clearTimer(entry, 'idleTimer'); clearTimer(entry, 'asyncWatchdogTimer'); if (sessions.get(entry.key) === entry) sessions.delete(entry.key); try { entry.rl.close(); } catch {} };
    child.on('error', (err) => { cleanupOnExit(); if (entry.activeTurn) entry.activeTurn.reject(err); else if (entry.asyncTurn) finishAsyncTurn('ERROR', { finishedReason: err?.message || String(err), stderr: entry.stderr || err?.message || String(err), exitCode: 1 }); });
    child.on('close', (code) => {
      cleanupOnExit();
      if (entry.activeTurn) { const t = entry.activeTurn; t.settle(buildPoolResult(t.acc, entry.conversationId, entry.stderr, { status: t.aborted ? 'ABORTED' : t.timedOut ? 'ERROR' : code === 0 ? 'SUCCESS' : 'ERROR', finishedReason: t.timedOut ? `Turn timed out after ${t.timeoutSeconds}s.` : '', durationSeconds: (Date.now() - t.startedAt) / 1000, exitCode: t.timedOut ? 124 : (code ?? -1), aborted: Boolean(t.aborted), timedOut: Boolean(t.timedOut) })); }
      else if (entry.asyncTurn) finishAsyncTurn(code === 0 ? 'SUCCESS' : 'ERROR', { exitCode: code ?? -1 });
    });
    sessions.set(runKey, entry);
    return entry;
  };

  const runOneShot = ({ prompt, conversationId, signature, cleanAddDirs, cleanSettings, timeoutSeconds, config, bridgeMeta, onEvent, signal }) => runAgyTurn({ prompt, cwd: signature.cwd, conversationId, mode: signature.mode, model: signature.model, effort: signature.effort, addDirs: cleanAddDirs, settings: cleanSettings, config: timeoutSeconds != null ? { ...config, agy: { ...(config?.agy || {}), timeoutSeconds } } : config, bridgeMeta, onEvent, signal }).then((res) => ({ ...res, persistent: false }));

  const runTurn = ({ runKey, prompt, cwd, conversationId = '', mode = 'auto', model = '', effort = '', addDirs = [], settings = null, timeoutSeconds = null, config, bridgeMeta = {}, meta = {}, onEvent, signal }) => {
    const { cleanAddDirs, cleanSettings, signature } = makeSig({ cwd, mode, model, effort, addDirs, settings, config, bridgeMeta }), cap = Math.max(1, Number(maxSessions) || 4);
    let entry = sessions.get(runKey);
    if (entry?.asyncTurn) return runOneShot({ prompt, conversationId, signature, cleanAddDirs, cleanSettings, timeoutSeconds, config, bridgeMeta, onEvent, signal });
    const canReuse = Boolean(entry && isChildAlive(entry.child) && !entry.busy && !entry.releaseWhenIdle && !entry.asyncTurn && sigMatches(entry.signature, signature) && (!conversationId ? !entry.conversationId : (!entry.conversationId || entry.conversationId === conversationId)));
    if (!canReuse) {
      if (entry && !entry.asyncTurn) release(runKey, { force: true });
      if (sessions.size >= cap) evictOldestIdle();
      if (sessions.size >= cap) return runOneShot({ prompt, conversationId, signature, cleanAddDirs, cleanSettings, timeoutSeconds, config, bridgeMeta, onEvent, signal });
      entry = spawnEntry({ runKey, cwd: signature.cwd, conversationId, mode: signature.mode, model: signature.model, effort: signature.effort, addDirs: cleanAddDirs, settings: cleanSettings, signature, config, bridgeMeta, meta });
    } else entry.meta = { ...entry.meta, ...meta };

    clearTimer(entry, 'idleTimer'); entry.busy = true; entry.lastActiveAt = Date.now();
    return new Promise((resolve, reject) => {
      let settled = false, killTimer = null, timeoutTimer = null;
      const done = (fn, val) => { if (settled) return; settled = true; if (timeoutTimer) clearTimeout(timeoutTimer); if (killTimer) clearTimeout(killTimer); signal?.removeEventListener('abort', onAbort); entry.busy = false; entry.activeTurn = null; fn(val); };
      const term = () => { if (isChildAlive(entry.child)) { killChildTree(entry.child, 'SIGTERM', entry.useDetached); killTimer = scheduleSigkill(entry.child, entry.useDetached, 3000); } };
      const onAbort = () => { if (entry.activeTurn) { entry.activeTurn.aborted = true; term(); } };
      const normT = Number.isFinite(Number(timeoutSeconds)) && Number(timeoutSeconds) > 0 ? Number(timeoutSeconds) : 0;
      const armTurnTimeout = () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (normT <= 0) return;
        timeoutTimer = setTimeout(() => {
          const t = entry.activeTurn;
          if (!t || t.aborted) return;
          const cid = t.acc?.resolvedConvId || entry.conversationId || '';
          if (hasActiveScheduleInTurn(cid, t.acc?.toolsUsed)) {
            console.warn(`[feishu-remote] Turn timeout deferred: active schedule pending for conv=${cid.slice(0, 8) || entry.key}`);
            armTurnTimeout();
            return;
          }
          t.timedOut = true;
          term();
        }, normT * 1000);
        timeoutTimer.unref?.();
      };
      armTurnTimeout();
      const acc = createStreamTurnAccumulator(conversationId || entry.conversationId || '');
      entry.activeTurn = { startedAt: acc.startedAt, acc, aborted: false, timedOut: false, timeoutSeconds: normT, onEvent, settle: (r) => done(resolve, r), reject: (e) => done(reject, e) };
      if (signal?.aborted) { entry.activeTurn.aborted = true; term(); entry.activeTurn.settle(buildPoolResult(acc, entry.conversationId, entry.stderr, { status: 'ABORTED', exitCode: -1, aborted: true })); release(runKey, { immediate: true, force: true }); return; }
      signal?.addEventListener('abort', onAbort, { once: true });
      try { entry.child.stdin.write(buildAgyStreamInputLine(prompt)); } catch (err) { release(runKey, { force: true }); entry.activeTurn.reject(err); }
    });
  };

  const attachKeepalive = ({ runKey, cwd, conversationId = '', mode = 'auto', model = '', effort = '', addDirs = [], settings = null, config, bridgeMeta = {}, meta = {} }) => {
    if (!runKey || !conversationId || !isSafeCliConversationId(conversationId)) return false;
    const ex = sessions.get(runKey);
    if (ex && isChildAlive(ex.child) && ex.conversationId === conversationId) { ex.meta = { ...ex.meta, ...meta }; armIdleTimer(ex); return true; }
    if (ex?.asyncTurn) return false;
    const { cleanAddDirs, cleanSettings, signature } = makeSig({ cwd, mode, model, effort, addDirs, settings, config, bridgeMeta }), cap = Math.max(1, Number(maxSessions) || 4);
    if (ex) release(runKey, { force: true });
    if (sessions.size >= cap) evictOldestIdle();
    if (sessions.size >= cap) return false;
    try { armIdleTimer(spawnEntry({ runKey, cwd: signature.cwd, conversationId, mode: signature.mode, model: signature.model, effort: signature.effort, addDirs: cleanAddDirs, settings: cleanSettings, signature, config, bridgeMeta, meta })); return true; } catch { return false; }
  };

  return {
    runTurn, attachKeepalive, release, disposeAll: ({ immediate = true } = {}) => { for (const k of [...sessions.keys()]) release(k, { immediate, force: true }); },
    has: (k) => Boolean(sessions.get(k) && isChildAlive(sessions.get(k).child)), isAsyncActive: (k) => Boolean(sessions.get(k)?.asyncTurn), size: () => sessions.size,
    getInfo: (k) => { const e = sessions.get(k); return e ? { key: e.key, pid: e.child?.pid || 0, conversationId: e.conversationId || '', busy: Boolean(e.busy), lastActiveAt: e.lastActiveAt } : null; },
    listSessions: () => [...sessions.values()].filter((e) => isChildAlive(e.child)).map((e) => ({ runKey: e.key, pid: e.child?.pid || 0, conversationId: e.conversationId || '', cwd: e.signature?.cwd || '', mode: e.signature?.mode || '', model: e.signature?.model || '', busy: Boolean(e.busy), asyncActive: Boolean(e.asyncTurn), startedAt: e.activeTurn?.startedAt || e.asyncTurn?.startedAt || e.createdAt || e.lastActiveAt, lastActiveAt: e.lastActiveAt, meta: e.meta || {} })),
    getMeta: (k) => sessions.get(k)?.meta || {}, updateMeta: (k, patch = {}) => { const e = sessions.get(k); if (!e || !patch || typeof patch !== 'object') return null; return (e.meta = { ...(e.meta || {}), ...patch }); },
    setOnAsyncEvent: (fn) => { asyncHandler = typeof fn === 'function' ? fn : null; },
  };
}
