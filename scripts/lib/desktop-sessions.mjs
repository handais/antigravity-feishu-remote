import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeAskQuestions } from './ask-question-bridge.mjs';

const TRANSCRIPT_TAIL_BYTES = 1536 * 1024;
const SUMMARY_COLS = 'conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, nesting_depth, app_data_dir';
const DB_POOL = new Map();
const META_QUERY_CACHE = new Map();
const LIST_QUERY_CACHE = new Map();
let cliNativeCache = { dir: '', stamp: '', ids: new Set() };

export function getGeminiRoot() {
  return process.env.FEISHU_REMOTE_GEMINI_DIR || path.join(os.homedir(), '.gemini');
}

function resolveAppDataDir(rawValue, fallbackDir) {
  const raw = String(rawValue || '').trim();
  return !raw ? fallbackDir : (path.isAbsolute(raw) ? raw : path.join(getGeminiRoot(), raw));
}

function getAppStores() {
  const root = getGeminiRoot();
  return [
    { source: 'cli', sourceLabel: 'CLI 会话', dir: path.join(root, 'antigravity-cli') },
    { source: 'desktop', sourceLabel: '桌面端 App', dir: path.join(root, 'antigravity') },
    { source: 'ide', sourceLabel: '桌面 IDE', dir: path.join(root, 'antigravity-ide') },
  ];
}

function parseTimestampMs(raw) {
  const text = String(raw || '').trim();
  if (!text) return 0;
  const parsed = Date.parse(text.includes('T') ? text : text.replace(' ', 'T'));
  return Number.isFinite(parsed) ? parsed : 0;
}

function decodeWorkspaceUris(rawJson) {
  if (!rawJson) return '';
  try {
    const arr = JSON.parse(rawJson);
    const first = Array.isArray(arr) && arr.length > 0 ? String(arr[0] || '').trim() : '';
    return first ? (first.startsWith('file://') ? fileURLToPath(first) : first) : '';
  } catch { return ''; }
}

function getDirStatStamp(dirPath) {
  try {
    const st = fs.statSync(dirPath, { bigint: true });
    return st.isDirectory() ? `${st.mtimeNs}:${st.size}` : '';
  } catch { return ''; }
}

function getCliNativeConversationSet() {
  const convDir = path.join(getGeminiRoot(), 'antigravity-cli', 'conversations');
  const stamp = getDirStatStamp(convDir);
  if (!stamp) { cliNativeCache = { dir: convDir, stamp: '', ids: new Set() }; return cliNativeCache.ids; }
  if (cliNativeCache.dir === convDir && cliNativeCache.stamp === stamp) return cliNativeCache.ids;
  const ids = new Set();
  try {
    for (const name of fs.readdirSync(convDir)) {
      if (name.endsWith('.db')) ids.add(name.slice(0, -3));
    }
  } catch {}
  cliNativeCache = { dir: convDir, stamp, ids };
  return ids;
}

function getDbStamp(dbPath) {
  try {
    const st = fs.statSync(dbPath, { bigint: true });
    let walStamp = '0:0';
    try { const wst = fs.statSync(`${dbPath}-wal`, { bigint: true }); walStamp = `${wst.mtimeNs}:${wst.size}`; } catch {}
    return `${st.ino}:${st.mtimeNs}:${st.size}:${walStamp}`;
  } catch { return ''; }
}

export function getPooledDb(dbPath, busyTimeoutMs = 1000) {
  const stamp = getDbStamp(dbPath);
  if (!stamp) return null;
  if (process.platform === 'win32') {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
    return { db, stamp, ephemeral: true };
  }
  const existing = DB_POOL.get(dbPath);
  if (existing && existing.stamp === stamp) return existing;
  if (existing) { try { existing.db.close(); } catch {} DB_POOL.delete(dbPath); }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs};`);
  const tryPrepare = (sql) => { try { return db.prepare(sql); } catch { return null; } };
  const entry = {
    db, stamp, ephemeral: false,
    exactStmt: tryPrepare(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE conversation_id = ? LIMIT 1`),
    prefixStmt: tryPrepare(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE conversation_id LIKE ? ESCAPE '\\' ORDER BY last_modified_time DESC LIMIT 1`),
    listAllStmt: tryPrepare(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE COALESCE(nesting_depth, 0) = 0 ORDER BY last_modified_time DESC LIMIT 200`),
    ftsStmt: tryPrepare(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE COALESCE(nesting_depth, 0) = 0 AND conversation_id IN (SELECT DISTINCT conversation_id FROM conversations_fts WHERE conversations_fts MATCH ?) ORDER BY last_modified_time DESC LIMIT 200`),
    depthStmt: tryPrepare('SELECT COALESCE(nesting_depth, 0) AS depth FROM conversation_summaries WHERE conversation_id = ? LIMIT 1'),
  };
  if (DB_POOL.size >= 16) {
    const oldestKey = DB_POOL.keys().next().value;
    const oldest = DB_POOL.get(oldestKey);
    try { oldest?.db?.close(); } catch {}
    DB_POOL.delete(oldestKey);
  }
  DB_POOL.set(dbPath, entry);
  return entry;
}

export const releasePooled = (pooled) => { if (pooled?.ephemeral) { try { pooled.db.close(); } catch {} } };

function setBounded(cache, key, value, max = 512) {
  if (cache.size >= max) cache.delete(cache.keys().next().value);
  cache.set(key, value);
}

function rowToSessionMeta(row, store, cliNativeIds) {
  const id = String(row.conversation_id || '').trim();
  const isNative = store.source === 'cli' || cliNativeIds.has(id);
  const appDataDir = resolveAppDataDir(row.app_data_dir, store.dir);
  return {
    id,
    title: String(row.title || '').trim() || '(无标题对话)',
    preview: String(row.preview || '').trim(),
    source: store.source,
    sourceLabel: store.sourceLabel,
    takeoverMode: isNative ? 'native' : 'handoff',
    takeoverLabel: isNative ? '原生直连' : '摘要接管',
    running: String(row.status || '') === 'CASCADE_RUN_STATUS_RUNNING',
    status: String(row.status || ''),
    stepCount: Number(row.step_count || 0),
    workspace: decodeWorkspaceUris(row.workspace_uris),
    lastModifiedTime: String(row.last_modified_time || ''),
    lastModifiedMs: parseTimestampMs(row.last_modified_time),
    appDataDir,
    brainDir: path.join(appDataDir, 'brain', id),
  };
}

function shouldPreferSessionCandidate(candidate, best) {
  if (!best) return true;
  return (candidate.takeoverMode === 'native' && best.takeoverMode !== 'native') ||
    (candidate.takeoverMode === best.takeoverMode && candidate.lastModifiedMs > best.lastModifiedMs);
}

function queryStoreSessions(store, queryText, cliNativeIds) {
  const dbPath = path.join(store.dir, 'conversation_summaries.db');
  let pooled = null;
  try {
    pooled = getPooledDb(dbPath, 1000);
    if (!pooled) return [];
    const tokens = String(queryText || '').trim().split(/\s+/).map((t) => t.trim()).filter((t) => /[\p{L}\p{N}]/u.test(t));
    let rows = [];
    if (tokens.length > 0) {
      const ftsQuery = tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND ');
      try {
        const ftsStmt = pooled.ftsStmt || pooled.db.prepare(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE COALESCE(nesting_depth, 0) = 0 AND conversation_id IN (SELECT DISTINCT conversation_id FROM conversations_fts WHERE conversations_fts MATCH ?) ORDER BY last_modified_time DESC LIMIT 200`);
        rows = ftsStmt.all(ftsQuery);
      } catch { rows = []; }
      if (rows.length === 0) {
        const clauses = tokens.map(() => "(LOWER(COALESCE(title, '')) LIKE ? OR LOWER(COALESCE(preview, '')) LIKE ? OR LOWER(COALESCE(workspace_uris, '')) LIKE ?)");
        const params = tokens.flatMap((t) => { const p = `%${t.toLowerCase()}%`; return [p, p, p]; });
        rows = pooled.db.prepare(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE COALESCE(nesting_depth, 0) = 0 AND ${clauses.join(' AND ')} ORDER BY last_modified_time DESC LIMIT 200`).all(...params);
      }
    } else {
      rows = pooled.listAllStmt ? pooled.listAllStmt.all() : pooled.db.prepare(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE COALESCE(nesting_depth, 0) = 0 ORDER BY last_modified_time DESC LIMIT 200`).all();
    }
    return rows.map((row) => rowToSessionMeta(row, store, cliNativeIds));
  } catch { return []; }
  finally { releasePooled(pooled); }
}

export function listDesktopSessions({ query = '', filter = 'all', limit = 10 } = {}) {
  const stores = getAppStores();
  const cliNativeIds = getCliNativeConversationSet();
  const normalizedLimit = Math.max(1, Math.min(Number(limit) || 10, 50));
  const stampsKey = JSON.stringify([
    stores.map((s) => [s.dir, getDbStamp(path.join(s.dir, 'conversation_summaries.db'))]),
    cliNativeCache.stamp, query, filter, normalizedLimit,
  ]);
  if (LIST_QUERY_CACHE.has(stampsKey)) return LIST_QUERY_CACHE.get(stampsKey).map((item) => ({ ...item }));

  const merged = new Map();
  for (const store of stores) {
    for (const item of queryStoreSessions(store, query, cliNativeIds)) {
      if (!item.id) continue;
      if (filter === 'running' && !item.running) continue;
      if (filter === 'cli' && item.source !== 'cli') continue;
      if (filter === 'desktop' && item.source === 'cli') continue;
      if (shouldPreferSessionCandidate(item, merged.get(item.id))) merged.set(item.id, item);
    }
  }
  const out = [...merged.values()].sort((a, b) => b.lastModifiedMs - a.lastModifiedMs).slice(0, normalizedLimit);
  setBounded(LIST_QUERY_CACHE, stampsKey, out, 32);
  return out.map((item) => ({ ...item }));
}

const cleanUserInputContent = (raw) => {
  const m = String(raw || '').match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  return (m ? m[1] : String(raw || '')).replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '').replace(/\s+/g, ' ').trim();
};
const extractAskQuestionsFromToolCalls = (tcs) =>
  Array.isArray(tcs) ? tcs.flatMap((tc) => (String(tc?.name || '').trim() === 'ask_question' ? normalizeAskQuestions(tc?.args?.questions) : [])) : [];

function formatAskQuestionToolCalls(toolCalls) {
  const qs = extractAskQuestionsFromToolCalls(toolCalls);
  if (qs.length === 0) return '';
  return `**待确认问题：**\n${qs.map((q, qi) => `${qi + 1}. ${q.question}${q.isMultiSelect ? '（多选）' : ''}\n${q.options.map((o, oi) => `   - ${oi + 1}) ${o}`).join('\n')}`).join('\n')}`;
}

function scanTranscriptReverse(transcriptPath, onEntry, maxBytes = TRANSCRIPT_TAIL_BYTES) {
  const stat = fs.statSync(transcriptPath);
  if (stat.size === 0) return;
  const CHUNK = 65536, minPos = Math.max(0, stat.size - maxBytes);
  let pos = stat.size, tailBuf = Buffer.alloc(0);
  const fd = fs.openSync(transcriptPath, 'r');
  const processLine = (buf) => {
    const t = buf.toString('utf8').trim();
    if (!t) return false;
    try { return onEntry(JSON.parse(t)) === true; } catch { return false; }
  };
  try {
    while (pos > minPos) {
      const readStart = Math.max(minPos, pos - CHUNK), readLen = pos - readStart;
      const chunkBuf = Buffer.allocUnsafe(readLen);
      const n = fs.readSync(fd, chunkBuf, 0, readLen, readStart);
      if (n <= 0) break;
      const combined = tailBuf.length > 0 ? Buffer.concat([chunkBuf.subarray(0, n), tailBuf]) : chunkBuf.subarray(0, n);
      let lineEnd = combined.length;
      while (lineEnd > 0) {
        const nlIdx = combined.lastIndexOf(0x0a, lineEnd - 1);
        if (nlIdx < 0) break;
        const lineBuf = combined.subarray(nlIdx + 1, lineEnd);
        lineEnd = nlIdx;
        if (lineBuf.length > 0 && processLine(lineBuf)) return;
      }
      tailBuf = combined.subarray(0, lineEnd);
      pos = readStart;
    }
    if (pos === 0 && tailBuf.length > 0) processLine(tailBuf);
  } finally { fs.closeSync(fd); }
}

function resolveTranscriptCandidates(brainDirOrFile) {
  const inputPath = String(brainDirOrFile || '').trim();
  if (!inputPath) return [];
  if (inputPath.endsWith('.jsonl')) {
    try {
      if (!fs.statSync(inputPath).isFile()) return [];
      const out = [inputPath], fullSibling = path.join(path.dirname(inputPath), 'transcript_full.jsonl');
      if (path.basename(inputPath) !== 'transcript_full.jsonl' && fs.existsSync(fullSibling)) out.unshift(fullSibling);
      return out;
    } catch { return []; }
  }
  const logsDir = path.join(inputPath, '.system_generated', 'logs');
  return [path.join(logsDir, 'transcript_full.jsonl'), path.join(logsDir, 'transcript.jsonl')].filter((p) => fs.existsSync(p));
}

export function extractLatestAskQuestion(brainDirOrFile) {
  for (const filePath of resolveTranscriptCandidates(brainDirOrFile)) {
    let latest = null;
    try { scanTranscriptReverse(filePath, (e) => { if (e?.type === 'PLANNER_RESPONSE') { latest = e; return true; } return false; }); } catch { continue; }
    if (!latest) continue;
    const qs = extractAskQuestionsFromToolCalls(latest.tool_calls);
    return qs.length > 0 ? qs : null;
  }
  return null;
}

export function extractLatestAssistantReply(brainDirOrFile, { maxChars = 28000 } = {}) {
  for (const filePath of resolveTranscriptCandidates(brainDirOrFile)) {
    let latestEntry = null, latestCombinedText = '';
    try {
      scanTranscriptReverse(filePath, (entry) => {
        if (entry?.type !== 'PLANNER_RESPONSE') return false;
        const combined = [typeof entry?.content === 'string' ? entry.content.replace(/\r\n/g, '\n').trim() : '', formatAskQuestionToolCalls(entry?.tool_calls)].filter(Boolean).join('\n\n');
        if (!combined) return false;
        latestEntry = entry; latestCombinedText = combined; return true;
      });
    } catch { continue; }
    if (!latestEntry) continue;
    const totalChars = latestCombinedText.length, limit = Math.max(100, Number(maxChars) || 28000), truncated = totalChars > limit;
    return { text: truncated ? `${latestCombinedText.slice(0, limit)}\n\n...(内容较长，已截断，完整内容见本机日志文件)` : latestCombinedText, totalChars, truncated, stepIndex: latestEntry.step_index ?? null, createdAt: String(latestEntry.created_at || ''), sourceFile: filePath };
  }
  return null;
}

export function extractStopReplyPreview({ conversationId = '', transcriptPath = '', maxChars = 360 } = {}) {
  const limit = Math.max(80, Number(maxChars) || 360);
  const rawTranscript = String(transcriptPath || '').trim();
  let reply = rawTranscript ? extractLatestAssistantReply(rawTranscript, { maxChars: limit * 4 }) : null;
  if (!reply && conversationId) {
    const detail = getDesktopSessionDetail(conversationId);
    if (detail?.lastAssistantReply) reply = { text: detail.lastAssistantReply, totalChars: detail.lastAssistantReplyTotalChars || detail.lastAssistantReply.length };
  }
  if (!reply?.text) return null;
  const normalized = String(reply.text).replace(/\r\n/g, '\n').replace(/```[\s\S]*?```/g, '[代码块]').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  if (!normalized) return null;
  const truncated = normalized.length > limit;
  return { preview: truncated ? `${normalized.slice(0, limit).trimEnd()}…` : normalized, totalChars: Number(reply.totalChars || normalized.length), truncated };
}

export function extractTranscriptTurns(brainDir, { maxTurns = 6, maxCharsPerTurn = 400 } = {}) {
  if (!brainDir) return [];
  const transcriptPath = path.join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(transcriptPath)) return [];
  const limit = Math.max(1, maxTurns), turnsRev = [];
  try {
    scanTranscriptReverse(transcriptPath, (entry) => {
      const type = String(entry?.type || '');
      if (type !== 'USER_INPUT' && type !== 'PLANNER_RESPONSE') return false;
      const cleaned = type === 'USER_INPUT'
        ? cleanUserInputContent(entry.content)
        : [String(entry.content || '').replace(/\s+/g, ' ').trim(), formatAskQuestionToolCalls(entry.tool_calls)].filter(Boolean).join('\n');
      if (!cleaned) return false;
      turnsRev.push({ role: type === 'USER_INPUT' ? 'user' : 'assistant', stepIndex: entry.step_index ?? null, createdAt: String(entry.created_at || ''), text: cleaned.length > maxCharsPerTurn ? `${cleaned.slice(0, maxCharsPerTurn)}...` : cleaned });
      return turnsRev.length >= limit;
    });
  } catch { return []; }
  return turnsRev.reverse();
}

export function getDesktopSessionMetaMap(conversationIds = []) {
  const uniqueIds = [...new Set((Array.isArray(conversationIds) ? conversationIds : []).map((id) => String(id || '').trim()).filter(Boolean))];
  const resultMap = new Map();
  if (uniqueIds.length === 0) return resultMap;
  const cliNativeIds = getCliNativeConversationSet();
  for (const store of getAppStores()) {
    const dbPath = path.join(store.dir, 'conversation_summaries.db');
    let pooled = null;
    try {
      pooled = getPooledDb(dbPath, 1000);
      if (!pooled) continue;
      for (let i = 0; i < uniqueIds.length; i += 200) {
        const chunk = uniqueIds.slice(i, i + 200);
        const rows = pooled.db.prepare(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE conversation_id IN (${chunk.map(() => '?').join(',')})`).all(...chunk);
        for (const row of rows) {
          const candidate = rowToSessionMeta(row, store, cliNativeIds);
          if (shouldPreferSessionCandidate(candidate, resultMap.get(candidate.id))) resultMap.set(candidate.id, candidate);
        }
      }
    } catch {}
    finally { releasePooled(pooled); }
  }
  return resultMap;
}

export function getDesktopSessionMeta(conversationId) {
  const target = String(conversationId || '').trim();
  if (!target) return null;
  let best = null;
  const escapedTarget = target.replace(/[\\%_]/g, '\\$&');
  const cliNativeIds = getCliNativeConversationSet();
  for (const store of getAppStores()) {
    const dbPath = path.join(store.dir, 'conversation_summaries.db');
    const stamp = getDbStamp(dbPath);
    if (!stamp) continue;
    const cacheKey = JSON.stringify([dbPath, stamp, cliNativeCache.stamp, target]);
    if (META_QUERY_CACHE.has(cacheKey)) {
      const cached = META_QUERY_CACHE.get(cacheKey);
      if (cached && shouldPreferSessionCandidate(cached, best)) best = cached;
      continue;
    }
    let pooled = null;
    try {
      pooled = getPooledDb(dbPath, 1000);
      if (!pooled) continue;
      const row = (pooled.exactStmt ? pooled.exactStmt.get(target) : pooled.db.prepare(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE conversation_id = ? LIMIT 1`).get(target))
        || (pooled.prefixStmt ? pooled.prefixStmt.get(`${escapedTarget}%`) : pooled.db.prepare(`SELECT ${SUMMARY_COLS} FROM conversation_summaries WHERE conversation_id LIKE ? ESCAPE '\\' ORDER BY last_modified_time DESC LIMIT 1`).get(`${escapedTarget}%`));
      const candidate = row ? rowToSessionMeta(row, store, cliNativeIds) : null;
      setBounded(META_QUERY_CACHE, cacheKey, candidate, 512);
      if (candidate && shouldPreferSessionCandidate(candidate, best)) best = candidate;
    } catch {}
    finally { releasePooled(pooled); }
  }
  return best ? { ...best } : null;
}

export function getDesktopSessionDetail(conversationId) {
  const match = getDesktopSessionMeta(conversationId);
  if (!match) return null;
  const root = getGeminiRoot();
  const dirs = [match.brainDir, path.join(root, 'antigravity', 'brain', match.id), path.join(root, 'antigravity-cli', 'brain', match.id)].filter(Boolean);
  let turns = [], latestReply = null;
  for (const dir of dirs) { if (turns.length === 0) turns = extractTranscriptTurns(dir, { maxTurns: 6 }); if (!latestReply) latestReply = extractLatestAssistantReply(dir); if (turns.length > 0 && latestReply) break; }
  return {
    ...match, turns,
    lastAssistantReply: latestReply?.text || '',
    lastAssistantReplyTotalChars: latestReply?.totalChars || 0,
    lastAssistantReplyTruncated: Boolean(latestReply?.truncated),
    lastAssistantReplyStepIndex: latestReply?.stepIndex ?? null,
    lastAssistantReplyCreatedAt: latestReply?.createdAt || '',
    transcriptFile: latestReply?.sourceFile || '',
  };
}

export function formatRelativeTime(ms) {
  if (!ms) return '未知时间';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  return diffHour < 24 ? `${diffHour} 小时前` : `${Math.floor(diffHour / 24)} 天前`;
}

export function buildDesktopHandoffContext(detail, { maxTurns = 6, maxLastReplyChars = 6000 } = {}) {
  const turns = Array.isArray(detail?.turns) ? detail.turns.slice(-maxTurns) : [];
  const lastReply = String(detail?.lastAssistantReply || '').trim();
  const headerLines = [
    '[电脑端对话上下文接管]',
    `你正在飞书端接管并延续一个来自「${detail?.sourceLabel || '桌面端 App'}」的历史对话（只读上下文接力）：`,
    `- 原会话 ID：${detail?.id || '未知'}`,
    `- 原对话标题：${detail?.title || '(无标题)'}`,
    detail?.workspace ? `- 原工作目录：${detail.workspace}` : '',
    detail?.stepCount ? `- 累计步数：${detail.stepCount}` : '',
    detail?.transcriptFile ? `- 原对话完整日志：${detail.transcriptFile}` : '',
    detail?.running ? '- 注意：原桌面端会话在扫描时显示为运行中，请在需要修改文件前先确认当前目录状态。' : '',
  ].filter(Boolean);
  const turnsForExcerpt = lastReply && turns.length > 0 && turns[turns.length - 1]?.role === 'assistant' ? turns.slice(0, -1) : turns;
  if (turnsForExcerpt.length > 0) headerLines.push('', '最近对话摘录：', ...turnsForExcerpt.map((t) => `- ${t.role === 'user' ? '用户' : '助手'}：${t.text}`));
  else if (!lastReply && detail?.preview) headerLines.push('', `对话预览：${detail.preview}`);
  if (lastReply) {
    const replyLimit = Math.max(200, Number(maxLastReplyChars) || 6000);
    headerLines.push('', '电脑端最后一条模型回复：', lastReply.length > replyLimit ? `${lastReply.slice(0, replyLimit)}...\n(完整内容可读取上方原对话完整日志)` : lastReply);
  }
  headerLines.push('', '请基于以上上下文直接响应用户接下来的请求：');
  return headerLines.join('\n');
}

export function isSubagentConversation(conversationId) {
  const id = String(conversationId || '').trim();
  if (!id) return false;
  for (const store of getAppStores()) {
    let pooled = null;
    try {
      pooled = getPooledDb(path.join(store.dir, 'conversation_summaries.db'), 500);
      if (!pooled) continue;
      const row = pooled.depthStmt ? pooled.depthStmt.get(id) : pooled.db.prepare('SELECT COALESCE(nesting_depth, 0) AS depth FROM conversation_summaries WHERE conversation_id = ? LIMIT 1').get(id);
      if (row && Number(row.depth) > 0) return true;
    } catch {}
    finally { releasePooled(pooled); }
  }
  return false;
}
