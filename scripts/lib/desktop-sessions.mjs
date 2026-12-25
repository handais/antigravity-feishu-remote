import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeAskQuestions } from './ask-question-bridge.mjs';

const TRANSCRIPT_TAIL_BYTES = 1536 * 1024, PLANNER_NEEDLE = Buffer.from('PLANNER_RESPONSE');
const SUMMARY_COLS = 'conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, nesting_depth, app_data_dir';
const DB_POOL = new Map(), META_QUERY_CACHE = new Map(), LIST_QUERY_CACHE = new Map(), REPLY_CACHE = new Map(), TURNS_CACHE = new Map();
let cliNativeCache = { dir: '', stamp: '', ids: new Set() };

export const getGeminiRoot = () => process.env.FEISHU_REMOTE_GEMINI_DIR || path.join(os.homedir(), '.gemini');
const resolveAppDataDir = (raw, fb) => { const r = String(raw || '').trim(); return !r ? fb : path.isAbsolute(r) ? r : path.join(getGeminiRoot(), r); };
const getAppStores = () => { const r = getGeminiRoot(); return [{ source: 'cli', sourceLabel: 'CLI 会话', dir: path.join(r, 'antigravity-cli') }, { source: 'desktop', sourceLabel: '桌面端 App', dir: path.join(r, 'antigravity') }, { source: 'ide', sourceLabel: '桌面 IDE', dir: path.join(r, 'antigravity-ide') }]; };
const parseTimestampMs = (raw) => { const t = String(raw || '').trim(); if (!t) return 0; const ms = Date.parse(t.includes('T') ? t : t.replace(' ', 'T')); return Number.isFinite(ms) ? ms : 0; };
const decodeWorkspaceUris = (raw) => { if (!raw) return ''; try { const a = JSON.parse(raw), f = Array.isArray(a) ? String(a[0] || '').trim() : ''; return f ? (f.startsWith('file://') ? fileURLToPath(f) : f) : ''; } catch { return ''; } };
const setBounded = (cache, k, v, max = 512) => { if (cache.size >= max) cache.delete(cache.keys().next().value); cache.set(k, v); };

function getCliNativeConversationSet() {
  const dir = path.join(getGeminiRoot(), 'antigravity-cli', 'conversations'); let stamp = '';
  try { const st = fs.statSync(dir, { bigint: true }); if (st.isDirectory()) stamp = `${st.mtimeNs}:${st.size}`; } catch {}
  if (!stamp) return (cliNativeCache = { dir, stamp: '', ids: new Set() }).ids;
  if (cliNativeCache.dir === dir && cliNativeCache.stamp === stamp) return cliNativeCache.ids;
  const ids = new Set(); try { for (const n of fs.readdirSync(dir)) if (n.endsWith('.db')) ids.add(n.slice(0, -3)); } catch {}
  return (cliNativeCache = { dir, stamp, ids }).ids;
}

export function getDbStamp(dbPath) {
  try { const st = fs.statSync(dbPath, { bigint: true }); let wal = '0:0'; try { const w = fs.statSync(`${dbPath}-wal`, { bigint: true }); wal = `${w.mtimeNs}:${w.size}`; } catch {} return `${st.ino}:${st.mtimeNs}:${st.size}:${wal}`; } catch { return ''; }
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
  return withStoreDb(path.join(store.dir, 'conversation_summaries.db'), 1000, (p) => {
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
  const cliIds = getCliNativeConversationSet(), lim = Math.max(1, Math.min(Number(limit) || 10, 50)), stamps = stores.map((s) => getDbStamp(path.join(s.dir, 'conversation_summaries.db')));
  const key = `${stores.map((s, i) => `${s.dir}=${stamps[i]}`).join('|')}|${cliNativeCache.stamp}|${query}|${filter}|${lim}`;
  if (LIST_QUERY_CACHE.has(key)) return LIST_QUERY_CACHE.get(key).map((i) => ({ ...i }));
  const merged = new Map(), fetchLim = Math.max(30, lim * 3);
  stores.forEach((store, idx) => { if (!stamps[idx]) return; for (const it of queryStoreSessions(store, query, filter, fetchLim, cliIds, stamps[idx])) if (it.id && (filter !== 'running' || it.running) && preferCand(it, merged.get(it.id))) merged.set(it.id, it); });
  const out = [...merged.values()].sort((a, b) => b.lastModifiedMs - a.lastModifiedMs).slice(0, lim);
  setBounded(LIST_QUERY_CACHE, key, out, 32); return out.map((i) => ({ ...i }));
}

const cleanUserInput = (raw) => { const m = String(raw || '').match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i); return (m ? m[1] : String(raw || '')).replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').replace(/\s+/g, ' ').trim(); };
const extractAskQs = (tcs) => Array.isArray(tcs) ? tcs.flatMap((tc) => (String(tc?.name || '').trim() === 'ask_question' ? normalizeAskQuestions(tc?.args?.questions) : [])) : [];
const formatAskQs = (tcs) => { const qs = extractAskQs(tcs); return qs.length ? `**待确认问题：**\n${qs.map((q, qi) => `${qi + 1}. ${q.question}${q.isMultiSelect ? '（多选）' : ''}\n${q.options.map((o, oi) => `   - ${oi + 1}) ${o}`).join('\n')}`).join('\n')}` : ''; };

function scanTranscriptReverse(tp, onEntry, { maxBytes = TRANSCRIPT_TAIL_BYTES, byteFilter = null } = {}) {
  const { size } = fs.statSync(tp); if (!size) return;
  const minPos = Math.max(0, size - maxBytes), fd = fs.openSync(tp, 'r'); let pos = size, chunkSize = 8192;
  const runLine = (b) => { if (byteFilter && b.indexOf(byteFilter) < 0) return false; const t = b.toString('utf8').trim(); if (!t) return false; try { return onEntry(JSON.parse(t)) === true; } catch { return false; } };
  // Keep fragments in reverse read order; join only when the line is complete.
  const fragments = [];
  const finishLine = (head) => {
    if (!fragments.length) return head.length > 0 && runLine(head);
    fragments.push(head);
    const line = Buffer.concat(fragments.reverse());
    fragments.length = 0;
    return runLine(line);
  };
  try {
    while (pos > minPos) {
      const readStart = Math.max(minPos, pos - chunkSize), readLen = pos - readStart, chunkBuf = Buffer.allocUnsafe(readLen), n = fs.readSync(fd, chunkBuf, 0, readLen, readStart);
      if (n <= 0) break;
      let lineEnd = n;
      while (lineEnd > 0) {
        const nl = chunkBuf.lastIndexOf(0x0a, lineEnd - 1);
        if (nl < 0) break;
        if (finishLine(chunkBuf.subarray(nl + 1, lineEnd))) return;
        lineEnd = nl;
      }
      if (lineEnd) fragments.push(chunkBuf.subarray(0, lineEnd));
      pos = readStart;
      chunkSize = 65536;
    }
    if (pos === 0 && fragments.length) finishLine(Buffer.alloc(0));
  } finally { fs.closeSync(fd); }
}

function resolveTranscriptCandidates(input) {
  const p = String(input || '').trim(); if (!p) return [];
  if (p.endsWith('.jsonl')) { try { if (!fs.statSync(p).isFile()) return []; const out = [p], full = path.join(path.dirname(p), 'transcript_full.jsonl'); if (path.basename(p) !== 'transcript_full.jsonl' && fs.existsSync(full)) out.unshift(full); return out; } catch { return []; } }
  const dir = path.join(p, '.system_generated', 'logs'); return [path.join(dir, 'transcript_full.jsonl'), path.join(dir, 'transcript.jsonl')].filter((f) => fs.existsSync(f));
}

export function extractLatestAskQuestion(brainDirOrFile) {
  for (const fp of resolveTranscriptCandidates(brainDirOrFile)) {
    let latest = null; try { scanTranscriptReverse(fp, (e) => { if (e?.type === 'PLANNER_RESPONSE') { latest = e; return true; } return false; }, { byteFilter: PLANNER_NEEDLE }); } catch { continue; }
    if (latest) { const qs = extractAskQs(latest.tool_calls); return qs.length ? qs : null; }
  }
  return null;
}

export function extractLatestAssistantReply(brainDirOrFile, { maxChars = 28000 } = {}) {
  const limit = Math.max(100, Number(maxChars) || 28000);
  for (const fp of resolveTranscriptCandidates(brainDirOrFile)) {
    let st; try { st = fs.statSync(fp, { bigint: true }); } catch { continue; }
    const stamp = `${st.ino}:${st.mtimeNs}:${st.size}`, key = `${fp}|${limit}`, hit = REPLY_CACHE.get(key);
    if (hit && hit.stamp === stamp) { if (hit.val) return { ...hit.val }; continue; }
    let latest = null, combinedText = '';
    try { scanTranscriptReverse(fp, (e) => { if (e?.type !== 'PLANNER_RESPONSE') return false; const c = [typeof e?.content === 'string' ? e.content.replace(/\r\n/g, '\n').trim() : '', formatAskQs(e?.tool_calls)].filter(Boolean).join('\n\n'); if (!c) return false; latest = e; combinedText = c; return true; }, { byteFilter: PLANNER_NEEDLE }); } catch { continue; }
    const val = latest ? { text: combinedText.length > limit ? `${combinedText.slice(0, limit)}\n\n...(内容较长，已截断，完整内容见本机日志文件)` : combinedText, totalChars: combinedText.length, truncated: combinedText.length > limit, stepIndex: latest.step_index ?? null, createdAt: String(latest.created_at || ''), sourceFile: fp, askQuestions: extractAskQs(latest.tool_calls) } : null;
    setBounded(REPLY_CACHE, key, { stamp, val }, 64); if (val) return { ...val };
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
  let st; try { st = fs.statSync(tp, { bigint: true }); } catch { return []; }
  const limit = Math.max(1, maxTurns), capChars = Math.max(32, Number(maxCharsPerTurn) || 400);
  const stamp = `${st.ino}:${st.mtimeNs}:${st.size}`, cacheKey = `${tp}|${limit}|${capChars}`, hit = TURNS_CACHE.get(cacheKey);
  if (hit && hit.stamp === stamp) return hit.val.map((t) => ({ ...t }));
  const rev = [];
  try {
    scanTranscriptReverse(tp, (e) => {
      const type = String(e?.type || ''); if (type !== 'USER_INPUT' && type !== 'PLANNER_RESPONSE') return false;
      const cleaned = type === 'USER_INPUT' ? cleanUserInput(e.content) : [String(e.content || '').replace(/\s+/g, ' ').trim(), formatAskQs(e.tool_calls)].filter(Boolean).join('\n');
      if (!cleaned) return false;
      rev.push({ role: type === 'USER_INPUT' ? 'user' : 'assistant', stepIndex: e.step_index ?? null, createdAt: String(e.created_at || ''), text: cleaned.length > capChars ? `${cleaned.slice(0, capChars)}...` : cleaned });
      return rev.length >= limit;
    });
  } catch { return []; }
  const out = rev.reverse();
  setBounded(TURNS_CACHE, cacheKey, { stamp, val: out }, 64);
  return out.map((t) => ({ ...t }));
}

export function getDesktopSessionMetaMap(conversationIds = []) {
  const uniqueIds = [...new Set((Array.isArray(conversationIds) ? conversationIds : []).map((id) => String(id || '').trim()).filter(Boolean))], map = new Map();
  if (!uniqueIds.length) return map;
  const cliIds = getCliNativeConversationSet();
  for (const store of getAppStores()) {
    withStoreDb(path.join(store.dir, 'conversation_summaries.db'), 1000, (p) => {
      for (let i = 0; i < uniqueIds.length; i += 200) { const chunk = uniqueIds.slice(i, i + 200); for (const row of p.db.prepare(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE conversation_id IN (${chunk.map(() => '?').join(',')})`).all(...chunk)) { const c = rowToMeta(row, store, cliIds); if (preferCand(c, map.get(c.id))) map.set(c.id, c); } }
    });
  }
  return map;
}

export function getDesktopSessionMeta(conversationId) {
  const target = String(conversationId || '').trim(); if (!target) return null;
  let best = null; const escaped = target.replace(/[\\%_]/g, '\\$&'), cliIds = getCliNativeConversationSet();
  for (const store of getAppStores()) {
    const dbPath = path.join(store.dir, 'conversation_summaries.db'), stamp = getDbStamp(dbPath); if (!stamp) continue;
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

export const isSubagentConversation = (conversationId) => { const id = String(conversationId || '').trim(); return Boolean(id && getAppStores().some((s) => Number(withStoreDb(path.join(s.dir, 'conversation_summaries.db'), 500, (p) => p.depthStmt?.get(id)?.depth || 0)) > 0)); };
