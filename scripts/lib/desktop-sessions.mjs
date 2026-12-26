import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeAskQuestions } from './ask-question-bridge.mjs';
import { formatRelativeTime, readFileSliceSync, safeSliceUtf16, setBounded } from './io-utils.mjs';

export { formatRelativeTime };

const TRANSCRIPT_TAIL_BYTES = 1536 * 1024, PLANNER_NEEDLE = Buffer.from('PLANNER_RESPONSE'), USER_INPUT_NEEDLE = Buffer.from('USER_INPUT'), TURN_NEEDLES = [PLANNER_NEEDLE, USER_INPUT_NEEDLE];
const SAMPLE_BYTES = 64, SMALL_HASH_MAX = 256 * 1024, REPLY_INLINE_MAX = 256, SEAM_SCRATCH = Buffer.allocUnsafe(64), CARRY_SCRATCH = Buffer.allocUnsafe(32), VERIFY_SCRATCH = Buffer.allocUnsafe(256), SCAN_SCRATCH = Buffer.allocUnsafe(8192);
const SUMMARY_COLS = 'conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status, nesting_depth, app_data_dir';
const DB_POOL = new Map(), META_QUERY_CACHE = new Map(), LIST_QUERY_CACHE = new Map(), REPLY_CACHE = new Map(), TURNS_CACHE = new Map();
const DB_STAMP_CACHE = new Map(), WATCHED_DIRS = new Map();
let smallHashScratch = null;
let cliNativeCache = { dir: '', mtimeMs: -1, size: -1, settledAtMs: Infinity, stamp: '', ids: new Set(), watchClean: false };
let storesCache = { root: null, stores: [], byFilter: { all: [], cli: [], desktop: [] } };
let transcriptPathMemo = { input: '', fullPath: '', mainPath: '' };
let storeEpoch = 1;

const hashBuf = (buf) => (typeof crypto.hash === 'function' ? crypto.hash('sha1', buf, 'latin1') : crypto.createHash('sha1').update(buf).digest('latin1'));
function readExactInto(fd, buf, offset, len) {
  let tot = 0;
  while (tot < len) {
    const n = fs.readSync(fd, buf, tot, len - tot, offset + tot);
    if (n <= 0) break;
    tot += n;
  }
  return buf.subarray(0, tot);
}
function hashFdRange(fd, offset, len) {
  if (len <= 0) return '';
  if (len <= SMALL_HASH_MAX) {
    if (!smallHashScratch) smallHashScratch = Buffer.allocUnsafe(SMALL_HASH_MAX);
    return hashBuf(readExactInto(fd, smallHashScratch, offset, len));
  }
  const h = crypto.createHash('sha1');
  if (!smallHashScratch) smallHashScratch = Buffer.allocUnsafe(SMALL_HASH_MAX);
  let pos = offset, rem = len;
  while (rem > 0) {
    const take = Math.min(rem, SMALL_HASH_MAX);
    const sub = readExactInto(fd, smallHashScratch, pos, take);
    if (!sub.length) break;
    h.update(sub);
    pos += sub.length;
    rem -= sub.length;
  }
  return h.digest('latin1');
}

function clearRootWatchers() {
  for (const entry of WATCHED_DIRS.values()) try { entry.watcher.close(); } catch {}
  WATCHED_DIRS.clear();
  DB_STAMP_CACHE.clear();
  cliNativeCache.watchClean = false;
  storeEpoch += 1;
}

function ensureDirWatched(dir, onDirty) {
  if (!dir) return null;
  let entry = WATCHED_DIRS.get(dir);
  if (entry) {
    entry.dirtyCbs.add(onDirty);
    return entry;
  }
  try {
    const dirtyCbs = new Set([onDirty]);
    const fireDirty = () => {
      for (const cb of dirtyCbs) try { cb(); } catch {}
      storeEpoch += 1;
    };
    const watcher = fs.watch(dir, { persistent: false }, fireDirty);
    entry = { watcher, dirtyCbs };
    watcher.on('error', () => {
      if (WATCHED_DIRS.get(dir) === entry) WATCHED_DIRS.delete(dir);
      fireDirty();
      try { watcher.close(); } catch {}
    });
    watcher.unref?.();
    WATCHED_DIRS.set(dir, entry);
    return entry;
  } catch { return null; }
}

export const getGeminiRoot = () => process.env.FEISHU_REMOTE_GEMINI_DIR || path.join(os.homedir(), '.gemini');
const resolveAppDataDir = (raw, fb) => { const r = String(raw || '').trim(); return !r ? fb : path.isAbsolute(r) ? r : path.join(getGeminiRoot(), r); };
const getStoresCache = () => {
  const r = getGeminiRoot();
  if (storesCache.root === r) return storesCache;
  clearRootWatchers();
  const make = (source, sourceLabel, sub) => { const dir = path.join(r, sub), dbPath = path.join(dir, 'conversation_summaries.db'); return { source, sourceLabel, dir, dbPath, walPath: `${dbPath}-wal` }; };
  const stores = [make('cli', 'CLI 会话', 'antigravity-cli'), make('desktop', '桌面端 App', 'antigravity'), make('ide', '桌面 IDE', 'antigravity-ide')];
  storesCache = { root: r, cliNativeDir: path.join(r, 'antigravity-cli', 'conversations'), stores, byFilter: { all: stores, cli: stores.filter((s) => s.source === 'cli'), desktop: stores.filter((s) => s.source !== 'cli') } };
  return storesCache;
};
const getAppStores = () => getStoresCache().stores;
const parseTimestampMs = (raw) => { const t = String(raw || '').trim(); if (!t) return 0; const ms = Date.parse(t.includes('T') ? t : t.replace(' ', 'T')); return Number.isFinite(ms) ? ms : 0; };
const decodeWorkspaceUris = (raw) => { if (!raw) return ''; try { const a = JSON.parse(raw), f = Array.isArray(a) ? String(a[0] || '').trim() : ''; return f ? (f.startsWith('file://') ? fileURLToPath(f) : f) : ''; } catch { return ''; } };

function getCliNativeConversationSet() {
  const dir = getStoresCache().cliNativeDir;
  if (cliNativeCache.dir === dir && cliNativeCache.watchClean && Date.now() > cliNativeCache.settledAtMs) {
    return cliNativeCache.ids;
  }
  let st = null;
  try { st = fs.statSync(dir, { throwIfNoEntry: false }); } catch {}
  if (!st || !st.isDirectory()) {
    if (cliNativeCache.stamp !== '') storeEpoch += 1;
    const parent = path.dirname(dir);
    let pst = null;
    try { pst = fs.statSync(parent, { throwIfNoEntry: false }); } catch {}
    const watched = Boolean(pst && ensureDirWatched(parent, () => { cliNativeCache.watchClean = false; }));
    const settledAtMs = pst ? pst.mtimeMs + 50 : Infinity;
    return (cliNativeCache = { dir, mtimeMs: -1, size: -1, settledAtMs, stamp: '', ids: new Set(), watchClean: watched }).ids;
  }
  const watched = Boolean(ensureDirWatched(dir, () => { cliNativeCache.watchClean = false; }));
  const settledAtMs = st.mtimeMs + 50;
  if (cliNativeCache.dir === dir && cliNativeCache.mtimeMs === st.mtimeMs && cliNativeCache.size === st.size) {
    cliNativeCache.watchClean = watched;
    cliNativeCache.settledAtMs = settledAtMs;
    return cliNativeCache.ids;
  }
  const ids = new Set(); try { for (const n of fs.readdirSync(dir)) if (n.endsWith('.db')) ids.add(n.slice(0, -3)); } catch {}
  storeEpoch += 1;
  return (cliNativeCache = { dir, mtimeMs: st.mtimeMs, size: st.size, settledAtMs, stamp: `${st.mtimeMs}:${st.size}`, ids, watchClean: watched }).ids;
}

export function getDbStamp(dbPath) {
  const cached = DB_STAMP_CACHE.get(dbPath);
  try {
    const st = fs.statSync(dbPath, { throwIfNoEntry: false });
    if (!st) {
      if (cached && cached.stamp !== '') { DB_STAMP_CACHE.delete(dbPath); storeEpoch += 1; }
      return '';
    }
    if (cached && cached.stamp && cached.ino === st.ino && cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs && cached.size === st.size) {
      if (!cached.hadWal && cached.watchClean && Date.now() > cached.settledAtMs) return cached.stamp;
      const w = fs.statSync(cached.walPath, { throwIfNoEntry: false });
      const wMtime = w ? w.mtimeMs : 0, wCtime = w ? w.ctimeMs : 0, wSize = w ? w.size : 0;
      if (cached.walMtimeMs === wMtime && cached.walCtimeMs === wCtime && cached.walSize === wSize) {
        if (!w && !cached.hadWal && WATCHED_DIRS.has(cached.dir)) cached.watchClean = true;
        return cached.stamp;
      }
    }
    const dir = cached ? cached.dir : path.dirname(dbPath), walPath = cached ? cached.walPath : `${dbPath}-wal`;
    const w = fs.statSync(walPath, { throwIfNoEntry: false });
    const stamp = w ? `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}:${w.mtimeMs}:${w.size}` : `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}:0:0`;
    const maxMtimeMs = w && w.mtimeMs > st.mtimeMs ? w.mtimeMs : st.mtimeMs;
    const watched = Boolean(ensureDirWatched(dir, () => { const e = DB_STAMP_CACHE.get(dbPath); if (e) e.watchClean = false; }));
    if (!cached || cached.stamp !== stamp) storeEpoch += 1;
    setBounded(DB_STAMP_CACHE, dbPath, { dir, walPath, ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, hadWal: Boolean(w), walMtimeMs: w ? w.mtimeMs : 0, walCtimeMs: w ? w.ctimeMs : 0, walSize: w ? w.size : 0, stamp, settledAtMs: maxMtimeMs + 50, watchClean: watched }, 32);
    return stamp;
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
  const sc = getStoresCache(), stores = filter === 'cli' ? sc.byFilter.cli : filter === 'desktop' ? sc.byFilter.desktop : sc.byFilter.all;
  const cliIds = getCliNativeConversationSet(), lim = Math.max(1, Math.min(Number(limit) || 10, 50));
  for (let i = 0; i < stores.length; i += 1) getDbStamp(stores[i].dbPath);
  const key = `${storeEpoch}|${query}|${filter}|${lim}`;
  const hit = LIST_QUERY_CACHE.get(key);
  if (hit) {
    const n = hit.length, res = new Array(n);
    for (let i = 0; i < n; i += 1) res[i] = { ...hit[i] };
    return res;
  }
  const merged = new Map(), fetchLim = Math.max(30, lim * 3);
  for (let i = 0; i < stores.length; i += 1) {
    const store = stores[i], stamp = getDbStamp(store.dbPath);
    if (!stamp) continue;
    for (const it of queryStoreSessions(store, query, filter, fetchLim, cliIds, stamp)) if (it.id && (filter !== 'running' || it.running) && preferCand(it, merged.get(it.id))) merged.set(it.id, it);
  }
  const out = [...merged.values()].sort((a, b) => b.lastModifiedMs - a.lastModifiedMs).slice(0, lim);
  setBounded(LIST_QUERY_CACHE, key, out, 32);
  const res = new Array(out.length);
  for (let i = 0; i < out.length; i += 1) res[i] = { ...out[i] };
  return res;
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
  const parseAndRun = (b, lineStart) => { const t = b.toString('utf8').trim(); if (!t) return false; try { return onEntry(JSON.parse(t), lineStart, b.length) === true; } catch { return false; } };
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
      const readStart = Math.max(minPos, pos - chunkSize), readLen = pos - readStart;
      const chunkBuf = readLen <= SCAN_SCRATCH.length && !fragments.length ? SCAN_SCRATCH : Buffer.allocUnsafe(readLen);
      const n = fs.readSync(fd, chunkBuf, 0, readLen, readStart);
      if (n <= 0) break;
      let lineEnd = n;
      while (lineEnd > 0) {
        const nl = chunkBuf.lastIndexOf(0x0a, lineEnd - 1);
        if (nl < 0) break;
        if (finishLine(chunkBuf.subarray(nl + 1, lineEnd), readStart + nl + 1)) return;
        lineEnd = nl;
      }
      if (lineEnd) fragments.push(chunkBuf === SCAN_SCRATCH ? Buffer.from(chunkBuf.subarray(0, lineEnd)) : chunkBuf.subarray(0, lineEnd));
      pos = readStart;
      chunkSize = chunkSize < 65536 ? 65536 : 262144;
    }
    if ((pos === 0 || (pos === minPos && minPosIsLineStart)) && fragments.length) finishLine(Buffer.alloc(0), pos);
  } finally { if (extFd === null) fs.closeSync(fd); }
}

const readSliceSync = readFileSliceSync;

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

function resolveTranscriptPaths(p) {
  if (transcriptPathMemo.input === p) return transcriptPathMemo;
  let fullPath = '', mainPath = '';
  if (p.endsWith('.jsonl')) {
    mainPath = p;
    fullPath = path.basename(p) !== 'transcript_full.jsonl' ? path.join(path.dirname(p), 'transcript_full.jsonl') : '';
  } else {
    const dir = path.join(p, '.system_generated', 'logs');
    fullPath = path.join(dir, 'transcript_full.jsonl');
    mainPath = path.join(dir, 'transcript.jsonl');
  }
  transcriptPathMemo = { input: p, fullPath, mainPath };
  return transcriptPathMemo;
}

const statFileRegular = (f) => {
  if (!f) return null;
  try { const st = fs.statSync(f, { throwIfNoEntry: false }); return st && st.isFile() ? st : null; } catch { return null; }
};

function resolveTranscriptCandidatesWithStat(input) {
  const p = String(input || '').trim(); if (!p) return [];
  const { fullPath, mainPath } = resolveTranscriptPaths(p);
  const out = [];
  if (p.endsWith('.jsonl')) {
    const st = statFileRegular(mainPath); if (!st) return out;
    if (fullPath) { const fst = statFileRegular(fullPath); if (fst) out.push({ fp: fullPath, st: fst }); }
    out.push({ fp: mainPath, st });
    return out;
  }
  const fst = statFileRegular(fullPath); if (fst) out.push({ fp: fullPath, st: fst });
  const mst = statFileRegular(mainPath); if (mst) out.push({ fp: mainPath, st: mst });
  return out;
}

export function extractLatestAskQuestion(brainDirOrFile) {
  for (const { fp, st } of resolveTranscriptCandidatesWithStat(brainDirOrFile)) {
    let latest = null; try { scanTranscriptReverse(fp, (e) => { if (e?.type === 'PLANNER_RESPONSE') { latest = e; return true; } return false; }, { byteFilter: PLANNER_NEEDLE, knownSize: st.size }); } catch { continue; }
    if (latest) { const qs = extractAskQs(latest.tool_calls); return qs.length ? qs : null; }
  }
  return null;
}

const cloneReplyVal = (v) => (!v ? null : {
  ...v,
  askQuestions: v.askQuestions?.length
    ? v.askQuestions.map((q) => ({ ...q, options: Array.isArray(q?.options) ? [...q.options] : [] }))
    : [],
});

function readAnchorMatches(fd, offset, expected) {
  if (!expected?.length) return true;
  const sub = readExactInto(fd, VERIFY_SCRATCH, offset, expected.length);
  return sub.length === expected.length && sub.equals(expected);
}

function buildLargeAnchors(fd, size, prevAnchors = null, knownTail = null) {
  const head = prevAnchors?.head?.length === SAMPLE_BYTES ? prevAnchors.head : readSliceSync(fd, 0, Math.min(SAMPLE_BYTES, size));
  const reuseMid = Boolean(prevAnchors && prevAnchors.midOff >= Math.floor(size * 0.2) && prevAnchors.midOff <= Math.floor(size * 0.8));
  const midOff = reuseMid ? prevAnchors.midOff : (size >> 1);
  const mid = reuseMid ? prevAnchors.mid : readSliceSync(fd, midOff, Math.min(SAMPLE_BYTES, size - midOff));
  const tail = knownTail || readSliceSync(fd, Math.max(0, size - SAMPLE_BYTES), Math.min(SAMPLE_BYTES, size));
  return { head, midOff, mid, tail };
}

function verifyReplyCacheIntegrity(fd, hit, skipTailCheck = false) {
  if (hit.size <= SMALL_HASH_MAX) {
    return Boolean(hit.prefixHash) && hashFdRange(fd, 0, hit.size) === hit.prefixHash;
  }
  const a = hit.anchors;
  if (!a || !a.tail?.length) return false;
  if (!readAnchorMatches(fd, 0, a.head)) return false;
  if (!readAnchorMatches(fd, a.midOff, a.mid)) return false;
  if (!skipTailCheck && !readAnchorMatches(fd, hit.size - a.tail.length, a.tail)) return false;
  if (hit.val) {
    if (hit.replyStart < 0 || hit.replyLen <= 0) return false;
    if (hit.replyStart === 0 && hit.replyLen <= a.head.length) return true;
    if (hit.replyBuf) return readAnchorMatches(fd, hit.replyStart, hit.replyBuf);
    if (!hit.replyHash || hashFdRange(fd, hit.replyStart, hit.replyLen) !== hit.replyHash) return false;
  }
  return true;
}

function captureReplyDigest(fd, replyStart, replyLen) {
  if (replyStart < 0 || replyLen <= 0) return { replyBuf: null, replyHash: '' };
  if (replyLen <= REPLY_INLINE_MAX) return { replyBuf: readSliceSync(fd, replyStart, replyLen), replyHash: '' };
  return { replyBuf: null, replyHash: hashFdRange(fd, replyStart, replyLen) };
}

function scanLatestAssistantReply(fp, st, limit, key, hit) {
  const size = st.size, settledAtMs = st.ctimeMs + 50;
  let latest = null, combinedText = '', replyStart = -1, replyLen = 0, fd = null;
  try {
    fd = fs.openSync(fp, 'r');
    const windowMin = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
    if (hit && hit.ino === st.ino && hit.mtimeMs === st.mtimeMs && hit.ctimeMs === st.ctimeMs && hit.size === size) {
      if (size === 0 || verifyReplyCacheIntegrity(fd, hit)) return hit.val ? cloneReplyVal(hit.val) : null;
    }
    let usedIncremental = false;
    if (hit && hit.ino === st.ino && size > hit.size && hit.size > 0 && hit.scanBoundary >= 0) {
      const scanMin = Math.max(hit.scanBoundary, windowMin);
      // Fast combined-tail path for large files (> SMALL_HASH_MAX) with small appends:
      // 1 single readSync verifies old tail anchor, checks appended bytes for PLANNER_NEEDLE, and captures new tail + scanBoundary!
      if (hit.size > SMALL_HASH_MAX && hit.anchors?.tail?.length) {
        const oldTailOff = hit.size - hit.anchors.tail.length;
        const combStart = Math.min(oldTailOff, scanMin);
        const combLen = size - combStart;
        if (combLen <= SCAN_SCRATCH.length && verifyReplyCacheIntegrity(fd, hit, true)) {
          const comb = readExactInto(fd, SCAN_SCRATCH, combStart, combLen);
          const tailRel = oldTailOff - combStart;
          if (comb.length === combLen && comb.subarray(tailRel, tailRel + hit.anchors.tail.length).equals(hit.anchors.tail)) {
            usedIncremental = true;
            const appended = comb.subarray(scanMin - combStart);
            const hasPlanner = appended.indexOf(PLANNER_NEEDLE) >= 0;
            const newTailLen = Math.min(SAMPLE_BYTES, size);
            const newTailSlice = comb.subarray(combLen - newTailLen);
            const reuseMid = hit.anchors.midOff >= Math.floor(size * 0.2) && hit.anchors.midOff <= Math.floor(size * 0.8);
            let anchors = hit.anchors;
            if (reuseMid && hit.anchors.tail.length === newTailLen) {
              newTailSlice.copy(hit.anchors.tail);
            } else {
              anchors = buildLargeAnchors(fd, size, hit.anchors, Buffer.from(newTailSlice));
            }
            const scanBoundary = findScanBoundary(fd, size, anchors.tail);
            if (!hasPlanner) {
              const reuseVal = hit.val && hit.replyStart >= windowMin ? hit.val : null;
              hit.mtimeMs = st.mtimeMs; hit.ctimeMs = st.ctimeMs; hit.settledAtMs = settledAtMs;
              hit.size = size; hit.val = reuseVal; hit.anchors = anchors; hit.scanBoundary = scanBoundary;
              if (!reuseVal) { hit.replyStart = -1; hit.replyLen = 0; hit.replyBuf = null; hit.replyHash = ''; }
              return reuseVal ? cloneReplyVal(reuseVal) : null;
            }
            scanTranscriptReverse(fp, (e, lineStart, lineLen) => { if (e?.type !== 'PLANNER_RESPONSE') return false; const c = [typeof e?.content === 'string' ? e.content.replace(/\r\n/g, '\n').trim() : '', formatAskQs(e?.tool_calls)].filter(Boolean).join('\n\n'); if (!c) return false; latest = e; combinedText = c; replyStart = lineStart; replyLen = lineLen; return true; }, { byteFilter: PLANNER_NEEDLE, knownSize: size, fd, minPosOverride: scanMin, minPosIsLineStart: scanMin === 0 || scanMin === hit.scanBoundary });
            if (latest) {
              const val = { text: combinedText.length > limit ? `${safeSliceUtf16(combinedText, 0, limit)}\n\n...(内容较长，已截断，完整内容见本机日志文件)` : combinedText, totalChars: combinedText.length, truncated: combinedText.length > limit, stepIndex: latest.step_index ?? null, createdAt: String(latest.created_at || ''), sourceFile: fp, askQuestions: extractAskQs(latest.tool_calls) };
              const { replyBuf, replyHash } = captureReplyDigest(fd, replyStart, replyLen);
              setBounded(REPLY_CACHE, key, { ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, settledAtMs, size, val, replyStart, replyLen, replyBuf, replyHash, prefixHash: '', anchors, scanBoundary }, 64);
              return cloneReplyVal(val);
            }
            const reuseVal = hit.val && hit.replyStart >= windowMin ? hit.val : null;
            setBounded(REPLY_CACHE, key, { ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, settledAtMs, size, val: reuseVal, replyStart: reuseVal ? hit.replyStart : -1, replyLen: reuseVal ? hit.replyLen : 0, replyBuf: reuseVal ? hit.replyBuf : null, replyHash: reuseVal ? hit.replyHash : '', prefixHash: '', anchors, scanBoundary }, 64);
            return reuseVal ? cloneReplyVal(reuseVal) : null;
          }
        }
      }
      if (!usedIncremental && verifyReplyCacheIntegrity(fd, hit)) {
        usedIncremental = true;
        scanTranscriptReverse(fp, (e, lineStart, lineLen) => { if (e?.type !== 'PLANNER_RESPONSE') return false; const c = [typeof e?.content === 'string' ? e.content.replace(/\r\n/g, '\n').trim() : '', formatAskQs(e?.tool_calls)].filter(Boolean).join('\n\n'); if (!c) return false; latest = e; combinedText = c; replyStart = lineStart; replyLen = lineLen; return true; }, { byteFilter: PLANNER_NEEDLE, knownSize: size, fd, minPosOverride: scanMin, minPosIsLineStart: scanMin === 0 || scanMin === hit.scanBoundary });
        const prefixHash = size <= SMALL_HASH_MAX ? hashFdRange(fd, 0, size) : '';
        const anchors = size > SMALL_HASH_MAX ? buildLargeAnchors(fd, size, hit.anchors) : null;
        const tailBuf = anchors ? anchors.tail : readSliceSync(fd, Math.max(0, size - SAMPLE_BYTES), Math.min(SAMPLE_BYTES, size));
        const scanBoundary = findScanBoundary(fd, size, tailBuf);
        if (latest) {
          const val = { text: combinedText.length > limit ? `${safeSliceUtf16(combinedText, 0, limit)}\n\n...(内容较长，已截断，完整内容见本机日志文件)` : combinedText, totalChars: combinedText.length, truncated: combinedText.length > limit, stepIndex: latest.step_index ?? null, createdAt: String(latest.created_at || ''), sourceFile: fp, askQuestions: extractAskQs(latest.tool_calls) };
          const { replyBuf, replyHash } = captureReplyDigest(fd, replyStart, replyLen);
          setBounded(REPLY_CACHE, key, { ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, settledAtMs, size, val, replyStart, replyLen, replyBuf, replyHash, prefixHash, anchors, scanBoundary }, 64);
          return cloneReplyVal(val);
        }
        const reuseVal = hit.val && hit.replyStart >= windowMin ? hit.val : null;
        setBounded(REPLY_CACHE, key, { ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, settledAtMs, size, val: reuseVal, replyStart: reuseVal ? hit.replyStart : -1, replyLen: reuseVal ? hit.replyLen : 0, replyBuf: reuseVal ? hit.replyBuf : null, replyHash: reuseVal ? hit.replyHash : '', prefixHash, anchors, scanBoundary }, 64);
        return reuseVal ? cloneReplyVal(reuseVal) : null;
      }
    }
    if (!usedIncremental) {
      scanTranscriptReverse(fp, (e, lineStart, lineLen) => { if (e?.type !== 'PLANNER_RESPONSE') return false; const c = [typeof e?.content === 'string' ? e.content.replace(/\r\n/g, '\n').trim() : '', formatAskQs(e?.tool_calls)].filter(Boolean).join('\n\n'); if (!c) return false; latest = e; combinedText = c; replyStart = lineStart; replyLen = lineLen; return true; }, { byteFilter: PLANNER_NEEDLE, knownSize: size, fd });
      const val = latest ? { text: combinedText.length > limit ? `${safeSliceUtf16(combinedText, 0, limit)}\n\n...(内容较长，已截断，完整内容见本机日志文件)` : combinedText, totalChars: combinedText.length, truncated: combinedText.length > limit, stepIndex: latest.step_index ?? null, createdAt: String(latest.created_at || ''), sourceFile: fp, askQuestions: extractAskQs(latest.tool_calls) } : null;
      const prefixHash = size > 0 && size <= SMALL_HASH_MAX ? hashFdRange(fd, 0, size) : '';
      const anchors = size > SMALL_HASH_MAX ? buildLargeAnchors(fd, size, null) : null;
      const tailBuf = anchors ? anchors.tail : (size > 0 ? readSliceSync(fd, Math.max(0, size - SAMPLE_BYTES), Math.min(SAMPLE_BYTES, size)) : Buffer.alloc(0));
      const scanBoundary = findScanBoundary(fd, size, tailBuf);
      const { replyBuf, replyHash } = val ? captureReplyDigest(fd, replyStart, replyLen) : { replyBuf: null, replyHash: '' };
      setBounded(REPLY_CACHE, key, { ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, settledAtMs, size, val, replyStart, replyLen, replyBuf, replyHash, prefixHash, anchors, scanBoundary }, 64);
      return val ? cloneReplyVal(val) : null;
    }
  } catch { return null; } finally { if (fd !== null) try { fs.closeSync(fd); } catch {} }
  return null;
}

export function extractLatestAssistantReply(brainDirOrFile, { maxChars = 28000 } = {}) {
  const p = typeof brainDirOrFile === 'string' ? brainDirOrFile.trim() : String(brainDirOrFile || '').trim();
  if (!p) return null;
  const limit = Math.max(100, Number(maxChars) || 28000);
  const { fullPath, mainPath } = resolveTranscriptPaths(p);
  const nowMs = Date.now();
  const tryOne = (fp, st) => {
    const key = `${fp}|${limit}`, hit = REPLY_CACHE.get(key);
    if (hit && hit.ino === st.ino && hit.mtimeMs === st.mtimeMs && hit.ctimeMs === st.ctimeMs && hit.size === st.size && (nowMs > hit.settledAtMs || st.size === 0)) {
      return hit.val ? cloneReplyVal(hit.val) : null;
    }
    return scanLatestAssistantReply(fp, st, limit, key, hit);
  };
  if (p.endsWith('.jsonl')) {
    const mst = statFileRegular(mainPath); if (!mst) return null;
    if (fullPath) { const fst = statFileRegular(fullPath); if (fst) { const r = tryOne(fullPath, fst); if (r) return r; } }
    return tryOne(mainPath, mst);
  }
  const fst = statFileRegular(fullPath); if (fst) { const r = tryOne(fullPath, fst); if (r) return r; }
  const mst = statFileRegular(mainPath); if (mst) return tryOne(mainPath, mst);
  return null;
}

export function extractStopReplyPreview({ conversationId = '', transcriptPath = '', maxChars = 360 } = {}) {
  const limit = Math.max(80, Number(maxChars) || 360), rawT = String(transcriptPath || '').trim();
  let reply = rawT ? extractLatestAssistantReply(rawT, { maxChars: limit * 4 }) : null;
  if (!reply && conversationId) { const d = getDesktopSessionDetail(conversationId); if (d?.lastAssistantReply) reply = { text: d.lastAssistantReply, totalChars: d.lastAssistantReplyTotalChars || d.lastAssistantReply.length }; }
  if (!reply?.text) return null;
  const norm = String(reply.text).replace(/\r\n/g, '\n').replace(/```[\s\S]*?```/g, '[代码块]').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return norm ? { preview: norm.length > limit ? `${safeSliceUtf16(norm, 0, limit).trimEnd()}…` : norm, totalChars: Number(reply.totalChars || norm.length), truncated: norm.length > limit } : null;
}

export function extractTranscriptTurns(brainDir, { maxTurns = 6, maxCharsPerTurn = 400 } = {}) {
  if (!brainDir) return [];
  const tp = path.join(brainDir, '.system_generated', 'logs', 'transcript.jsonl');
  let st = null; try { st = fs.statSync(tp, { throwIfNoEntry: false }); } catch { return []; }
  if (!st || !st.isFile()) return [];
  const limit = Math.max(1, maxTurns), capChars = Math.max(32, Number(maxCharsPerTurn) || 400), size = st.size;
  const cacheKey = `${tp}|${limit}|${capChars}`, hit = TURNS_CACHE.get(cacheKey);
  if (hit && hit.ino === st.ino && hit.mtimeMs === st.mtimeMs && hit.size === size) return hit.val.map((t) => ({ ...t }));
  const rev = [];
  try {
    scanTranscriptReverse(tp, (e) => {
      const type = String(e?.type || ''); if (type !== 'USER_INPUT' && type !== 'PLANNER_RESPONSE') return false;
      const cleaned = type === 'USER_INPUT' ? cleanUserInput(e.content) : [String(e.content || '').replace(/\s+/g, ' ').trim(), formatAskQs(e.tool_calls)].filter(Boolean).join('\n');
      if (!cleaned) return false;
      rev.push({ role: type === 'USER_INPUT' ? 'user' : 'assistant', stepIndex: e.step_index ?? null, createdAt: String(e.created_at || ''), text: cleaned.length > capChars ? `${safeSliceUtf16(cleaned, 0, capChars)}...` : cleaned });
      return rev.length >= limit;
    }, { byteFilter: TURN_NEEDLES, knownSize: size });
  } catch { return []; }
  const out = rev.reverse();
  setBounded(TURNS_CACHE, cacheKey, { ino: st.ino, mtimeMs: st.mtimeMs, size, val: out }, 64);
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
  const stores = getAppStores(), cliIds = getCliNativeConversationSet();
  for (let i = 0; i < stores.length; i += 1) getDbStamp(stores[i].dbPath);
  const fullKey = `${storeEpoch}|${target}`;
  if (META_QUERY_CACHE.has(fullKey)) {
    const cached = META_QUERY_CACHE.get(fullKey);
    return cached ? { ...cached } : null;
  }
  let best = null;
  const escaped = target.replace(/[\\%_]/g, '\\$&');
  for (let i = 0; i < stores.length; i += 1) {
    const store = stores[i], stamp = getDbStamp(store.dbPath); if (!stamp) continue;
    const cand = withStoreDb(store.dbPath, 1000, (p) => { const row = p.exactStmt?.get(target) || p.prefixStmt?.get(`${escaped}%`); return row ? rowToMeta(row, store, cliIds) : null; }, stamp);
    if (cand && preferCand(cand, best)) best = cand;
  }
  setBounded(META_QUERY_CACHE, fullKey, best, 512);
  return best ? { ...best } : null;
}

export function getDesktopSessionDetail(conversationId) {
  const match = getDesktopSessionMeta(conversationId); if (!match) return null;
  const root = getGeminiRoot(), dirs = [match.brainDir, path.join(root, 'antigravity', 'brain', match.id), path.join(root, 'antigravity-cli', 'brain', match.id)].filter(Boolean);
  let turns = [], latestReply = null;
  for (const d of dirs) { if (!turns.length) turns = extractTranscriptTurns(d, { maxTurns: 6 }); if (!latestReply) latestReply = extractLatestAssistantReply(d); if (turns.length && latestReply) break; }
  return { ...match, turns, lastAssistantReply: latestReply?.text || '', lastAssistantReplyTotalChars: latestReply?.totalChars || 0, lastAssistantReplyTruncated: Boolean(latestReply?.truncated), lastAssistantReplyStepIndex: latestReply?.stepIndex ?? null, lastAssistantReplyCreatedAt: latestReply?.createdAt || '', transcriptFile: latestReply?.sourceFile || '' };
}

export function buildDesktopHandoffContext(detail, { maxTurns = 6, maxLastReplyChars = 6000 } = {}) {
  const turns = Array.isArray(detail?.turns) ? detail.turns.slice(-maxTurns) : [], lastReply = String(detail?.lastAssistantReply || '').trim();
  const excerpt = lastReply && turns.length && turns.at(-1)?.role === 'assistant' ? turns.slice(0, -1) : turns, lim = Math.max(200, Number(maxLastReplyChars) || 6000);
  return ['[电脑端对话上下文接管]', `你正在飞书端接管并延续一个来自「${detail?.sourceLabel || '桌面端 App'}」的历史对话（只读上下文接力）：`, `- 原会话 ID：${detail?.id || '未知'}`, `- 原对话标题：${detail?.title || '(无标题)'}`, detail?.workspace && `- 原工作目录：${detail.workspace}`, detail?.stepCount && `- 累计步数：${detail.stepCount}`, detail?.transcriptFile && `- 原对话完整日志：${detail.transcriptFile}`, detail?.running && '- 注意：原桌面端会话在扫描时显示为运行中，请在需要修改文件前先确认当前目录状态。', ...(excerpt.length ? ['', '最近对话摘录：', ...excerpt.map((t) => `- ${t.role === 'user' ? '用户' : '助手'}：${t.text}`)] : !lastReply && detail?.preview ? ['', `对话预览：${detail.preview}`] : []), ...(lastReply ? ['', '电脑端最后一条模型回复：', lastReply.length > lim ? `${safeSliceUtf16(lastReply, 0, lim)}...\n(完整内容可读取上方原对话完整日志)` : lastReply] : []), '', '请基于以上上下文直接响应用户接下来的请求：'].filter((x) => typeof x === 'string').join('\n');
}

export const isSubagentConversation = (conversationId) => { const id = String(conversationId || '').trim(); return Boolean(id && getAppStores().some((s) => Number(withStoreDb(s.dbPath, 500, (p) => p.depthStmt?.get(id)?.depth || 0)) > 0)); };
