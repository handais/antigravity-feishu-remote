import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeAskQuestions } from './ask-question-bridge.mjs';

const TRANSCRIPT_TAIL_BYTES = 1536 * 1024, PLANNER_NEEDLE = Buffer.from('PLANNER_RESPONSE'), USER_INPUT_NEEDLE = Buffer.from('USER_INPUT'), TURN_NEEDLES = [PLANNER_NEEDLE, USER_INPUT_NEEDLE];
const SAMPLE_BYTES = 64, SEAM_SCRATCH = Buffer.allocUnsafe(64), CARRY_SCRATCH = Buffer.allocUnsafe(32);
const SUMMARY_COLS = 'conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, nesting_depth, app_data_dir';
const DB_POOL = new Map(), META_QUERY_CACHE = new Map(), LIST_QUERY_CACHE = new Map(), REPLY_CACHE = new Map(), TURNS_CACHE = new Map();
let cliNativeCache = { dir: '', mtimeNs: -1n, size: -1n, stamp: '', ids: new Set() };
let storesCache = { root: null, stores: [] };

export const getGeminiRoot = () => process.env.FEISHU_REMOTE_GEMINI_DIR || path.join(os.homedir(), '.gemini');
const resolveAppDataDir = (raw, fb) => { const r = String(raw || '').trim(); return !r ? fb : path.isAbsolute(r) ? r : path.join(getGeminiRoot(), r); };
const getAppStores = () => {
  const r = getGeminiRoot();
  if (storesCache.root === r) return storesCache.stores;
  const make = (source, sourceLabel, sub) => { const dir = path.join(r, sub), dbPath = path.join(dir, 'conversation_summaries.db'); return { source, sourceLabel, dir, dbPath, walPath: `${dbPath}-wal` }; };
  storesCache = { root: r, stores: [make('cli', 'CLI 会话', 'antigravity-cli'), make('desktop', '桌面端 App', 'antigravity'), make('ide', '桌面 IDE', 'antigravity-ide')] };
  return storesCache.stores;
};
const parseTimestampMs = (raw) => { const t = String(raw || '').trim(); if (!t) return 0; const ms = Date.parse(t.includes('T') ? t : t.replace(' ', 'T')); return Number.isFinite(ms) ? ms : 0; };
const decodeWorkspaceUris = (raw) => { if (!raw) return ''; try { const a = JSON.parse(raw), f = Array.isArray(a) ? String(a[0] || '').trim() : ''; return f ? (f.startsWith('file://') ? fileURLToPath(f) : f) : ''; } catch { return ''; } };
const setBounded = (cache, k, v, max = 512) => { if (cache.size >= max) cache.delete(cache.keys().next().value); cache.set(k, v); };

function getCliNativeConversationSet() {
  const dir = path.join(getGeminiRoot(), 'antigravity-cli', 'conversations');
  let st = null;
  try { st = fs.statSync(dir, { bigint: true, throwIfNoEntry: false }); } catch {}
  if (!st || !st.isDirectory()) return (cliNativeCache = { dir, mtimeNs: -1n, size: -1n, stamp: '', ids: new Set() }).ids;
  if (cliNativeCache.dir === dir && cliNativeCache.mtimeNs === st.mtimeNs && cliNativeCache.size === st.size) return cliNativeCache.ids;
  const ids = new Set(); try { for (const n of fs.readdirSync(dir)) if (n.endsWith('.db')) ids.add(n.slice(0, -3)); } catch {}
  return (cliNativeCache = { dir, mtimeNs: st.mtimeNs, size: st.size, stamp: `${st.mtimeNs}:${st.size}`, ids }).ids;
}

export function getDbStamp(dbPath) {
  try {
    const st = fs.statSync(dbPath, { bigint: true, throwIfNoEntry: false });
    if (!st) return '';
    const w = fs.statSync(`${dbPath}-wal`, { bigint: true, throwIfNoEntry: false });
    return w ? `${st.ino}:${st.mtimeNs}:${st.size}:${w.mtimeNs}:${w.size}` : `${st.ino}:${st.mtimeNs}:${st.size}:0:0`;
  } catch { return ''; }
}

export function getPooledDb(dbPath, busyTimeoutMs = 1000, knownStamp = '') {
  const stamp = knownStamp || getDbStamp(dbPath); if (!stamp) return null;
  const ephemeral = process.platform === 'win32';
  if (!ephemeral) {
    const existing = DB_POOL.get(dbPath); if (existing && existing.stamp === stamp) return existing;
    if (existing) { try { existing.db.close(); } catch {} DB_POOL.delete(dbPath); }
  }
  const db = new DatabaseSync(dbPath, { readOnly: true }); db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
  const prep = (sql) => { try { return db.prepare(sql); } catch { return null; } };
  const entry = {
    db, stamp, ephemeral,
    exactStmt: prep(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE conversation_id = ? LIMIT 1`),
    prefixStmt: prep(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE conversation_id LIKE ? ESCAPE '\\' ORDER BY last_modified_time DESC LIMIT 1`),
    listAllStmt: prep(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE COALESCE(nesting_depth, 0) = 0 ORDER BY last_modified_time DESC LIMIT ?`),
    listRunStmt: prep(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE COALESCE(nesting_depth, 0) = 0 AND status = 'CASCADE_RUN_STATUS_RUNNING' ORDER BY last_modified_time DESC LIMIT ?`),
    ftsStmt: prep(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE COALESCE(nesting_depth, 0) = 0 AND conversation_id IN (SELECT DISTINCT conversation_id FROM conversations_fts WHERE conversations_fts MATCH ?) ORDER BY last_modified_time DESC LIMIT 200`),
    depthStmt: prep('SELECT COALESCE(nesting_depth, 0) AS depth FROM conversation_summaries WHERE conversation_id = ? LIMIT 1'),
  };
  if (ephemeral) return entry;
  if (DB_POOL.size >= 16) { const k = DB_POOL.keys().next().value; try { DB_POOL.get(k)?.db?.close(); } catch {} DB_POOL.delete(k); }
  DB_POOL.set(dbPath, entry); return entry;
}

export const releasePooled = (p) => { if (p?.ephemeral) try { p.db.close(); } catch {} };
const withStoreDb = (dbPath, ms, fn, stamp = '') => { let p = null; try { p = getPooledDb(dbPath, ms, stamp); return p ? fn(p) : null; } catch { return null; } finally { releasePooled(p); } };
const rowToMeta = (row, store, cliIds) => {
  const id = String(row.conversation_id || '').trim(), isNat = store.source === 'cli' || cliIds.has(id), appDataDir = resolveAppDataDir(row.app_data_dir, store.dir);
  return { id, title: String(row.title || '').trim() || '(无标题对话)', preview: String(row.preview || '').trim(), source: store.source, sourceLabel: store.sourceLabel, takeoverMode: isNat ? 'native' : 'handoff', takeoverLabel: isNat ? '原生直连' : '摘要接管', running: String(row.status || '') === 'CASCADE_RUN_STATUS_RUNNING', status: String(row.status || ''), stepCount: Number(row.step_count || 0), workspace: decodeWorkspaceUris(row.workspace_uris), lastModifiedTime: String(row.last_modified_time || ''), lastModifiedMs: parseTimestampMs(row.last_modified_time), appDataDir, brainDir: path.join(appDataDir, 'brain', id) };
};
const preferCand = (c, b) => !b || (c.takeoverMode === 'native' && b.takeoverMode !== 'native') || (c.takeoverMode === b.takeoverMode && c.lastModifiedMs > b.lastModifiedMs);

function queryStoreSessions(store, queryText, filter, fetchLimit, cliIds, stamp) {
  return withStoreDb(store.dbPath, 1000, (p) => {
    const tokens = String(queryText || '').trim().split(/\s+/).map((t) => t.trim()).filter((t) => /[\p{L}\p{N}]/u.test(t)); let rows = [];
    if (tokens.length) {
      const ftsQ = tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND ');
      try { rows = (p.ftsStmt || p.db.prepare(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE COALESCE(nesting_depth, 0) = 0 AND conversation_id IN (SELECT DISTINCT conversation_id FROM conversations_fts WHERE conversations_fts MATCH ?) ORDER BY last_modified_time DESC LIMIT 200`)).all(ftsQ); } catch {}
      if (!rows.length) { const cl = tokens.map(() => "(LOWER(COALESCE(title, '')) LIKE ? OR LOWER(COALESCE(preview, '')) LIKE ? OR LOWER(COALESCE(workspace_uris, '')) LIKE ?)"); rows = p.db.prepare(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE COALESCE(nesting_depth, 0) = 0 AND ${cl.join(' AND ')} ORDER BY last_modified_time DESC LIMIT 200`).all(...tokens.flatMap((t) => { const pat = `%${t.toLowerCase()}%`; return [pat, pat, pat]; })); }
    } else rows = (filter === 'running' ? p.listRunStmt : p.listAllStmt)?.all(fetchLimit) || [];
    return rows.map((row) => rowToMeta(row, store, cliIds));
  }, stamp) || [];
}

export function listDesktopSessions({ query = '', filter = 'all', limit = 10 } = {}) {
  const stores = getAppStores().filter((s) => !(filter === 'cli' && s.source !== 'cli') && !(filter === 'desktop' && s.source === 'cli'));
  const cliIds = getCliNativeConversationSet(), lim = Math.max(1, Math.min(Number(limit) || 10, 50)), stamps = stores.map((s) => getDbStamp(s.dbPath));
  const key = `${stores.map((s, i) => `${s.dir}=${stamps[i]}`).join('|')}|${cliNativeCache.stamp}|${query}|${filter}|${lim}`;
  const hit = LIST_QUERY_CACHE.get(key);
  if (hit) return hit.map((i) => ({ ...i }));
  const merged = new Map(), fetchLim = Math.max(30, lim * 3);
  stores.forEach((store, idx) => { if (!stamps[idx]) return; for (const it of queryStoreSessions(store, query, filter, fetchLim, cliIds, stamps[idx])) if (it.id && (filter !== 'running' || it.running) && preferCand(it, merged.get(it.id))) merged.set(it.id, it); });
  const out = [...merged.values()].sort((a, b) => b.lastModifiedMs - a.lastModifiedMs).slice(0, lim);
  setBounded(LIST_QUERY_CACHE, key, out, 32); return out.map((i) => ({ ...i }));
}

const cleanUserInput = (raw) => { const m = String(raw || '').match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i); return (m ? m[1] : String(raw || '')).replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').replace(/\s+/g, ' ').trim(); };
const extractAskQs = (tcs) => Array.isArray(tcs) ? tcs.flatMap((tc) => (String(tc?.name || '').trim() === 'ask_question' ? normalizeAskQuestions(tc?.args?.questions) : [])) : [];
const formatAskQs = (tcs) => { const qs = extractAskQs(tcs); return qs.length ? `**待确认问题：**\n${qs.map((q, qi) => `${qi + 1}. ${q.question}${q.isMultiSelect ? '（多选）' : ''}\n${q.options.map((o, oi) => `   - ${oi + 1}) ${o}`).join('\n')}`).join('\n')}` : ''; };

function singleBufMatchesFilter(b, needles) {
  for (let i = 0; i < needles.length; i += 1) if (b.indexOf(needles[i]) >= 0) return true;
  return false;
}

function partsMatchFilter(head, revFragments, needles) {
  let maxLen = 0;
  for (let i = 0; i < needles.length; i += 1) if (needles[i].length > maxLen) maxLen = needles[i].length;
  if (maxLen <= 1 || maxLen - 1 > CARRY_SCRATCH.length) return true;
  const keep = maxLen - 1;
  let carryLen = 0;
  const checkPart = (p) => {
    if (!p.length) return false;
    if (singleBufMatchesFilter(p, needles)) return true;
    if (carryLen > 0) {
      const take = Math.min(p.length, keep);
      CARRY_SCRATCH.copy(SEAM_SCRATCH, 0, 0, carryLen);
      p.copy(SEAM_SCRATCH, carryLen, 0, take);
      if (singleBufMatchesFilter(SEAM_SCRATCH.subarray(0, carryLen + take), needles)) return true;
    }
    if (p.length >= keep) {
      p.copy(CARRY_SCRATCH, 0, p.length - keep, p.length);
      carryLen = keep;
    } else if (carryLen + p.length <= keep) {
      p.copy(CARRY_SCRATCH, carryLen, 0, p.length);
      carryLen += p.length;
    } else {
      const drop = carryLen + p.length - keep;
      CARRY_SCRATCH.copy(CARRY_SCRATCH, 0, drop, carryLen);
      p.copy(CARRY_SCRATCH, carryLen - drop, 0, p.length);
      carryLen = keep;
    }
    return false;
  };
  if (checkPart(head)) return true;
  for (let i = revFragments.length - 1; i >= 0; i -= 1) if (checkPart(revFragments[i])) return true;
  return false;
}

function scanTranscriptReverse(tp, onEntry, { maxBytes = TRANSCRIPT_TAIL_BYTES, byteFilter = null, knownSize = -1, fd: extFd = null, minPosOverride = -1, minPosIsLineStart = false } = {}) {
  const size = knownSize >= 0 ? knownSize : (fs.statSync(tp, { throwIfNoEntry: false })?.size || 0);
  if (!size) return;
  const minPos = minPosOverride >= 0 ? minPosOverride : Math.max(0, size - maxBytes);
  if (minPos >= size) return;
  const fd = extFd !== null ? extFd : fs.openSync(tp, 'r');
  let pos = size, chunkSize = 8192;
  const needles = !byteFilter ? null : Array.isArray(byteFilter) ? byteFilter : [byteFilter];
  const parseAndRun = (b, lineStart) => { const t = b.toString('utf8').trim(); if (!t) return false; try { return onEntry(JSON.parse(t), lineStart) === true; } catch { return false; } };
  // Keep fragments in reverse read order; join only when the line is complete and matches byteFilter.
  const fragments = [];
  const finishLine = (head, lineStart) => {
    if (!fragments.length) {
      if (!head.length || (needles && !singleBufMatchesFilter(head, needles))) return false;
      return parseAndRun(head, lineStart);
    }
    if (needles && !partsMatchFilter(head, fragments, needles)) { fragments.length = 0; return false; }
    fragments.push(head);
    const line = Buffer.concat(fragments.reverse());
    fragments.length = 0;
    return parseAndRun(line, lineStart);
  };
  try {
    while (pos > minPos) {
      const readStart = Math.max(minPos, pos - chunkSize), readLen = pos - readStart, chunkBuf = Buffer.allocUnsafe(readLen), n = fs.readSync(fd, chunkBuf, 0, readLen, readStart);
      if (n <= 0) break;
      let lineEnd = n;
      while (lineEnd > 0) {
        const nl = chunkBuf.lastIndexOf(0x0a, lineEnd - 1);
        if (nl < 0) break;
        if (finishLine(chunkBuf.subarray(nl + 1, lineEnd), readStart + nl + 1)) return;
        lineEnd = nl;
      }
      if (lineEnd) fragments.push(chunkBuf.subarray(0, lineEnd));
      pos = readStart;
      chunkSize = chunkSize < 65536 ? 65536 : 262144;
    }
    if ((pos === 0 || (pos === minPos && minPosIsLineStart)) && fragments.length) finishLine(Buffer.alloc(0), pos);
  } finally { if (extFd === null) fs.closeSync(fd); }
}

function readSliceSync(fd, offset, len) {
  if (len <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(len);
  const n = fs.readSync(fd, buf, 0, len, offset);
  return n === len ? buf : buf.subarray(0, Math.max(0, n));
}

function findScanBoundary(fd, size, tailSample) {
  if (size <= 0) return 0;
  if (tailSample.length > 0 && tailSample[tailSample.length - 1] === 0x0a) return size;
  const idx = tailSample.lastIndexOf(0x0a);
  if (idx >= 0) return size - tailSample.length + idx + 1;
  const lookback = Math.min(size, 4096);
  const buf = readSliceSync(fd, size - lookback, lookback);
  const nl = buf.lastIndexOf(0x0a);
  return nl >= 0 ? size - lookback + nl + 1 : (lookback === size ? 0 : -1);
}

function resolveTranscriptCandidatesWithStat(input) {
  const p = String(input || '').trim(); if (!p) return [];
  const statFile = (f) => { try { const st = fs.statSync(f, { bigint: true, throwIfNoEntry: false }); return st && st.isFile() ? st : null; } catch { return null; } };
  if (p.endsWith('.jsonl')) {
    const st = statFile(p); if (!st) return [];
    const out = [{ fp: p, st }];
    if (path.basename(p) !== 'transcript_full.jsonl') {
      const full = path.join(path.dirname(p), 'transcript_full.jsonl'), fst = statFile(full);
      if (fst) out.unshift({ fp: full, st: fst });
    }
    return out;
  }
  const dir = path.join(p, '.system_generated', 'logs'), out = [];
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const f = path.join(dir, name), st = statFile(f);
    if (st) out.push({ fp: f, st });
  }
  return out;
}

export function extractLatestAskQuestion(brainDirOrFile) {
  for (const { fp, st } of resolveTranscriptCandidatesWithStat(brainDirOrFile)) {
    let latest = null; try { scanTranscriptReverse(fp, (e) => { if (e?.type === 'PLANNER_RESPONSE') { latest = e; return true; } return false; }, { byteFilter: PLANNER_NEEDLE, knownSize: Number(st.size) }); } catch { continue; }
    if (latest) { const qs = extractAskQs(latest.tool_calls); return qs.length ? qs : null; }
  }
  return null;
}

export function extractLatestAssistantReply(brainDirOrFile, { maxChars = 28000 } = {}) {
  const limit = Math.max(100, Number(maxChars) || 28000);
  for (const { fp, st } of resolveTranscriptCandidatesWithStat(brainDirOrFile)) {
    const size = Number(st.size), key = `${fp}|${limit}`, hit = REPLY_CACHE.get(key);
    if (hit && hit.ino === st.ino && hit.mtimeNs === st.mtimeNs && hit.size === size) { if (hit.val) return { ...hit.val }; continue; }
    let latest = null, combinedText = '', replyStart = -1, fd = null;
    try {
      fd = fs.openSync(fp, 'r');
      const windowMin = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
      let usedIncremental = false;
      if (hit && hit.ino === st.ino && size > hit.size && hit.size > 0 && hit.scanBoundary >= 0 && hit.tailSample.length > 0) {
        const prevTail = readSliceSync(fd, hit.size - hit.tailSample.length, hit.tailSample.length);
        const tailOk = prevTail.equals(hit.tailSample);
        const replyOk = !hit.val || (hit.replyStart >= 0 && readSliceSync(fd, hit.replyStart, hit.replySample.length).equals(hit.replySample));
        if (tailOk && replyOk) {
          usedIncremental = true;
          const scanMin = Math.max(hit.scanBoundary, windowMin);
          scanTranscriptReverse(fp, (e, lineStart) => { if (e?.type !== 'PLANNER_RESPONSE') return false; const c = [typeof e?.content === 'string' ? e.content.replace(/\r\n/g, '\n').trim() : '', formatAskQs(e?.tool_calls)].filter(Boolean).join('\n\n'); if (!c) return false; latest = e; combinedText = c; replyStart = lineStart; return true; }, { byteFilter: PLANNER_NEEDLE, knownSize: size, fd, minPosOverride: scanMin, minPosIsLineStart: scanMin === 0 || scanMin === hit.scanBoundary });
          const tailSample = readSliceSync(fd, Math.max(0, size - SAMPLE_BYTES), Math.min(SAMPLE_BYTES, size));
          const scanBoundary = findScanBoundary(fd, size, tailSample);
          if (latest) {
            const val = { text: combinedText.length > limit ? `${combinedText.slice(0, limit)}\n\n...(内容较长，已截断，完整内容见本机日志文件)` : combinedText, totalChars: combinedText.length, truncated: combinedText.length > limit, stepIndex: latest.step_index ?? null, createdAt: String(latest.created_at || ''), sourceFile: fp, askQuestions: extractAskQs(latest.tool_calls) };
            const replySample = replyStart >= 0 ? readSliceSync(fd, replyStart, Math.min(SAMPLE_BYTES, size - replyStart)) : Buffer.alloc(0);
            setBounded(REPLY_CACHE, key, { ino: st.ino, mtimeNs: st.mtimeNs, size, val, replyStart, replySample, tailSample, scanBoundary }, 64);
            return { ...val };
          }
          const reuseVal = hit.val && hit.replyStart >= windowMin ? hit.val : null;
          setBounded(REPLY_CACHE, key, { ino: st.ino, mtimeNs: st.mtimeNs, size, val: reuseVal, replyStart: reuseVal ? hit.replyStart : -1, replySample: reuseVal ? hit.replySample : Buffer.alloc(0), tailSample, scanBoundary }, 64);
          if (reuseVal) return { ...reuseVal };
          continue;
        }
      }
      if (!usedIncremental) {
        scanTranscriptReverse(fp, (e, lineStart) => { if (e?.type !== 'PLANNER_RESPONSE') return false; const c = [typeof e?.content === 'string' ? e.content.replace(/\r\n/g, '\n').trim() : '', formatAskQs(e?.tool_calls)].filter(Boolean).join('\n\n'); if (!c) return false; latest = e; combinedText = c; replyStart = lineStart; return true; }, { byteFilter: PLANNER_NEEDLE, knownSize: size, fd });
        const val = latest ? { text: combinedText.length > limit ? `${combinedText.slice(0, limit)}\n\n...(内容较长，已截断，完整内容见本机日志文件)` : combinedText, totalChars: combinedText.length, truncated: combinedText.length > limit, stepIndex: latest.step_index ?? null, createdAt: String(latest.created_at || ''), sourceFile: fp, askQuestions: extractAskQs(latest.tool_calls) } : null;
        const tailSample = size > 0 ? readSliceSync(fd, Math.max(0, size - SAMPLE_BYTES), Math.min(SAMPLE_BYTES, size)) : Buffer.alloc(0);
        const scanBoundary = findScanBoundary(fd, size, tailSample);
        const replySample = val && replyStart >= 0 ? readSliceSync(fd, replyStart, Math.min(SAMPLE_BYTES, size - replyStart)) : Buffer.alloc(0);
        setBounded(REPLY_CACHE, key, { ino: st.ino, mtimeNs: st.mtimeNs, size, val, replyStart, replySample, tailSample, scanBoundary }, 64);
        if (val) return { ...val };
      }
    } catch { continue; } finally { if (fd !== null) try { fs.closeSync(fd); } catch {} }
  }
  return null;
}

export function extractStopReplyPreview({ conversationId = '', transcriptPath = '', maxChars = 360 } = {}) {
  const limit = Math.max(80, Number(maxChars) || 360), rawT = String(transcriptPath || '').trim();
  let reply = rawT ? extractLatestAssistantReply(rawT, { maxChars: limit * 4 }) : null;
  if (!reply && conversationId) { const d = getDesktopSessionDetail(conversationId); if (d?.lastAssistantReply) reply = { text: d.lastAssistantReply, totalChars: d.lastAssistantReplyTotalChars || d.lastAssistantReply.length }; }
  if (!reply?.text) return null;
  const norm = String(reply.text).replace(/\r\n/g, '\n').replace(/```[\s\S]*?```/g, '[代码块]').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return norm ? { preview: norm.length > limit ? `${norm.slice(0, limit).trimEnd()}…` : norm, totalChars: Number(reply.totalChars || norm.length), truncated: norm.length > limit } : null;
}

export function extractTranscriptTurns(brainDir, { maxTurns = 6, maxCharsPerTurn = 400 } = {}) {
  if (!brainDir) return [];
  const tp = path.join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
  let st = null; try { st = fs.statSync(tp, { bigint: true, throwIfNoEntry: false }); } catch { return []; }
  if (!st || !st.isFile()) return [];
  const limit = Math.max(1, maxTurns), capChars = Math.max(32, Number(maxCharsPerTurn) || 400), size = Number(st.size);
  const cacheKey = `${tp}|${limit}|${capChars}`, hit = TURNS_CACHE.get(cacheKey);
  if (hit && hit.ino === st.ino && hit.mtimeNs === st.mtimeNs && hit.size === size) return hit.val.map((t) => ({ ...t }));
  const rev = [];
  try {
    scanTranscriptReverse(tp, (e) => {
      const type = String(e?.type || ''); if (type !== 'USER_INPUT' && type !== 'PLANNER_RESPONSE') return false;
      const cleaned = type === 'USER_INPUT' ? cleanUserInput(e.content) : [String(e.content || '').replace(/\s+/g, ' ').trim(), formatAskQs(e.tool_calls)].filter(Boolean).join('\n');
      if (!cleaned) return false;
      rev.push({ role: type === 'USER_INPUT' ? 'user' : 'assistant', stepIndex: e.step_index ?? null, createdAt: String(e.created_at || ''), text: cleaned.length > capChars ? `${cleaned.slice(0, capChars)}...` : cleaned });
      return rev.length >= limit;
    }, { byteFilter: TURN_NEEDLES, knownSize: size });
  } catch { return []; }
  const out = rev.reverse();
  setBounded(TURNS_CACHE, cacheKey, { ino: st.ino, mtimeNs: st.mtimeNs, size, val: out }, 64);
  return out.map((t) => ({ ...t }));
}

export function getDesktopSessionMetaMap(conversationIds = []) {
  const uniqueIds = [...new Set((Array.isArray(conversationIds) ? conversationIds : []).map((id) => String(id || '').trim()).filter(Boolean))], map = new Map();
  if (!uniqueIds.length) return map;
  const cliIds = getCliNativeConversationSet();
  for (const store of getAppStores()) {
    withStoreDb(store.dbPath, 1000, (p) => {
      for (let i = 0; i < uniqueIds.length; i += 200) { const chunk = uniqueIds.slice(i, i + 200); for (const row of p.db.prepare(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE conversation_id IN (${chunk.map(() => '?').join(',')})`).all(...chunk)) { const c = rowToMeta(row, store, cliIds); if (preferCand(c, map.get(c.id))) map.set(c.id, c); } }
    });
  }
  return map;
}

export function getDesktopSessionMeta(conversationId) {
  const target = String(conversationId || '').trim(); if (!target) return null;
  let best = null; const escaped = target.replace(/[\\%_]/g, '\\$&'), cliIds = getCliNativeConversationSet();
  for (const store of getAppStores()) {
    const dbPath = store.dbPath, stamp = getDbStamp(dbPath); if (!stamp) continue;
    const key = `${dbPath}|${stamp}|${cliNativeCache.stamp}|${target}`;
    if (META_QUERY_CACHE.has(key)) { const c = META_QUERY_CACHE.get(key); if (c && preferCand(c, best)) best = c; continue; }
    const cand = withStoreDb(dbPath, 1000, (p) => { const row = p.exactStmt?.get(target) || p.prefixStmt?.get(`${escaped}%`); return row ? rowToMeta(row, store, cliIds) : null; }, stamp);
    setBounded(META_QUERY_CACHE, key, cand, 512); if (cand && preferCand(cand, best)) best = cand;
  }
  return best ? { ...best } : null;
}

export function getDesktopSessionDetail(conversationId) {
  const match = getDesktopSessionMeta(conversationId); if (!match) return null;
  const root = getGeminiRoot(), dirs = [match.brainDir, path.join(root, 'antigravity', 'brain', match.id), path.join(root, 'antigravity-cli', 'brain', match.id)].filter(Boolean);
  let turns = [], latestReply = null;
  for (const d of dirs) { if (!turns.length) turns = extractTranscriptTurns(d, { maxTurns: 6 }); if (!latestReply) latestReply = extractLatestAssistantReply(d); if (turns.length && latestReply) break; }
  return { ...match, turns, lastAssistantReply: latestReply?.text || '', lastAssistantReplyTotalChars: latestReply?.totalChars || 0, lastAssistantReplyTruncated: Boolean(latestReply?.truncated), lastAssistantReplyStepIndex: latestReply?.stepIndex ?? null, lastAssistantReplyCreatedAt: latestReply?.createdAt || '', transcriptFile: latestReply?.sourceFile || '' };
}

export const formatRelativeTime = (ms) => { if (!ms) return '未知时间'; const s = Math.max(0, Math.floor((Date.now() - ms) / 1000)), m = Math.floor(s / 60), h = Math.floor(m / 60); return s < 60 ? `${s} 秒前` : m < 60 ? `${m} 分钟前` : h < 24 ? `${h} 小时前` : `${Math.floor(h / 24)} 天前`; };

export function buildDesktopHandoffContext(detail, { maxTurns = 6, maxLastReplyChars = 6000 } = {}) {
  const turns = Array.isArray(detail?.turns) ? detail.turns.slice(-maxTurns) : [], lastReply = String(detail?.lastAssistantReply || '').trim();
  const excerpt = lastReply && turns.length && turns.at(-1)?.role === 'assistant' ? turns.slice(0, -1) : turns, lim = Math.max(200, Number(maxLastReplyChars) || 6000);
  return ['[电脑端对话上下文接管]', `你正在飞书端接管并延续一个来自「${detail?.sourceLabel || '桌面端 App'}」的历史对话（只读上下文接力）：`, `- 原会话 ID：${detail?.id || '未知'}`, `- 原对话标题：${detail?.title || '(无标题)'}`, detail?.workspace && `- 原工作目录：${detail.workspace}`, detail?.stepCount && `- 累计步数：${detail.stepCount}`, detail?.transcriptFile && `- 原对话完整日志：${detail.transcriptFile}`, detail?.running && '- 注意：原桌面端会话在扫描时显示为运行中，请在需要修改文件前先确认当前目录状态。', ...(excerpt.length ? ['', '最近对话摘录：', ...excerpt.map((t) => `- ${t.role === 'user' ? '用户' : '助手'}：${t.text}`)] : !lastReply && detail?.preview ? ['', `对话预览：${detail.preview}`] : []), ...(lastReply ? ['', '电脑端最后一条模型回复：', lastReply.length > lim ? `${lastReply.slice(0, lim)}...\n(完整内容可读取上方原对话完整日志)` : lastReply] : []), '', '请基于以上上下文直接响应用户接下来的请求：'].filter((x) => typeof x === 'string').join('\n');
}

export const isSubagentConversation = (conversationId) => { const id = String(conversationId || '').trim(); return Boolean(id && getAppStores().some((s) => Number(withStoreDb(s.dbPath, 500, (p) => p.depthStmt?.get(id)?.depth || 0)) > 0)); };
