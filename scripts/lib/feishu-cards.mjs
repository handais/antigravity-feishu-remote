import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { prepareSpawnTarget } from './agy-runner.mjs';
import { detectAgyBin, getPluginRoot, resolveRiskyApprovalEnabled, resolveStopNotifyMode } from './config.mjs';
import { DEFAULT_CRITICAL_QUOTA_THRESHOLD, DEFAULT_LOW_QUOTA_THRESHOLD, formatQuotaBar, formatResetCountdown, resolveUsageGroupForModel } from './agy-usage.mjs';
import { formatCompactDuration, formatRelativeTime, formatTimeoutLabel, isValidTimeoutValue, readJsonSafe, resolveEffectiveTimeoutSeconds, safeSliceUtf16, truncateSafe } from './io-utils.mjs';
import { buildButtonRowElement, buildCard, buildSectionedCard, chunkButtons, sanitizeForFeishuMarkdown, stampCardThreadRoot } from './card-primitives.mjs';

export { buildButtonRowElement, buildCard, buildSectionedCard, chunkButtons, sanitizeForFeishuMarkdown, stampCardThreadRoot };
export const PENDING_COMMAND_TTL_MS = 30 * 60 * 1000;
export const AGY_PRESET_COMMANDS = [{ prefix: '/plan', icon: '🧭' }, { prefix: '/grill-me', icon: '🎤' }, { prefix: '/boost', icon: '🚀' }, { prefix: '/goal', icon: '🎯' }, { prefix: '/schedule', icon: '⏰' }, { prefix: '/browser', icon: '🌐' }, { prefix: '/learn', icon: '📝' }, { prefix: '/teamwork', icon: '🤝' }, { prefix: '/swarm', icon: '🐝' }];

const SKILLS_TTL = 30_000, DIR_TTL = 10_000, SEARCH_TTL = 30_000, DISABLED_TTL = 5 * 60_000;
const skillsCache = new Map(), childDirCache = new Map(), realpathCache = new Map(), searchCandidateCache = new Map();
let disabledPluginsState = { names: new Set(), fetchedAt: 0, inFlight: false };
const SKIP_SEARCH_DIRS = new Set(['node_modules', 'Library', 'Applications']);
const btn = (label, value, type = 'default') => ({ label, type, value });
const ipBtn = (label, cmd, extra = {}, type = 'default') => btn(label, { cmd, ...extra, inplace: true }, type);
const pad2 = (n) => String(n).padStart(2, '0');
const cleanMd = (s, max = 0) => { const c = sanitizeForFeishuMarkdown(String(s || '').replace(/\s+/g, ' ').trim()); return max ? safeSliceUtf16(c, 0, max) : c; };
const pagerBtns = (cmd, p, total) => total <= 1 ? [] : [...(p > 0 ? [ipBtn(`◀️ 上一页 (${p}/${total})`, cmd, { [cmd === 'dirs' ? 'page' : 'skillPage']: p - 1 })] : []), ...(p < total - 1 ? [ipBtn(`▶️ 下一页 (${p + 2}/${total})`, cmd, { [cmd === 'dirs' ? 'page' : 'skillPage']: p + 1 }, 'primary')] : [])];
const PANEL_CATALOG = {
  new: ipBtn('🆕 新对话', 'new'), sessions: ipBtn('🗂️ 最近会话', 'sessions'), desktop_list: ipBtn('💻 电脑对话', 'desktop_list', { filter: 'all' }),
  handoff: ipBtn('💻 交回电脑', 'handoff'), tasks: ipBtn('✅ 飞书待办', 'tasks', { filter: 'open' }), dirs: ipBtn('📁 切换目录', 'dirs'),
  git: ipBtn('🌿 Git', 'git'), models: ipBtn('🧠 模型', 'models'), effort_menu: ipBtn('🎛️ 强度', 'effort_menu'), skills_menu: ipBtn('🧩 命令', 'skills_menu'),
  safe_restart: ipBtn('♻️ 安全重启', 'safe_restart'), notify_menu: ipBtn('🔔 桌面提醒', 'notify_menu'), timeout_menu: ipBtn('⏱️ 单轮超时', 'timeout_menu'),
  scopes: ipBtn('🔐 应用权限', 'scopes'), ops: ipBtn('⏪ 快照回滚', 'ops'), usage: ipBtn('📊 账户额度', 'usage'), running_list: ipBtn('📡 运行任务', 'running_list'),
};
const TRACKED_DIRECT_CMDS = new Set([...Object.keys(PANEL_CATALOG), 'guard_toggle', 'mode_temp_full']);
const TRACKED_MODE_ARGS = new Set(['auto', 'plan', 'full']);
const KEY_APP_SCOPES = [['im:resource', '图片/文件收发'], ['cardkit:card:write', 'CardKit 2.0 打字机流式'], ['im:message.reactions:write_only', '消息表情反馈'], ['im:message:readonly', '引用历史消息读取'], ['docx:document:readonly', '云文档只读'], ['docx:document:write_only', '云文档写入'], ['docx:document.block:convert', 'Markdown 转云文档块'], ['docs:permission.member:create', '云文档协作者授权'], ['wiki:node:read', 'Wiki 知识库节点解析'], ['task:task:read', '飞书任务只读（个人/话题待办）'], ['task:task:write', '飞书任务新建/完成'], ['task:tasklist:read', '飞书任务清单只读']];

export function setDisabledPluginsForSkills(names = []) { disabledPluginsState = { names: new Set(Array.isArray(names) ? names.map((n) => String(n || '').trim().toLowerCase()).filter(Boolean) : []), fetchedAt: Date.now(), inFlight: false }; skillsCache.clear(); }

export function refreshDisabledPluginsInBackground(config = null) {
  if (disabledPluginsState.inFlight || Date.now() - disabledPluginsState.fetchedAt < DISABLED_TTL) return;
  const agyBin = config?.agy?.bin?.trim() || detectAgyBin(); if (!agyBin) return;
  disabledPluginsState.inFlight = true;
  try {
    const prep = prepareSpawnTarget(agyBin, ['plugin', 'list', '--json']);
    execFile(prep.command, prep.args, { encoding: 'utf8', timeout: 8000, windowsHide: true, ...prep.opts }, (err, stdout) => {
      disabledPluginsState.inFlight = false; if (err || !stdout) return;
      try { const list = JSON.parse(stdout); if (Array.isArray(list)) { disabledPluginsState = { names: new Set(list.filter((p) => p?.enabled === false && p.name).map((p) => String(p.name).trim().toLowerCase())), fetchedAt: Date.now(), inFlight: false }; skillsCache.clear(); } } catch {}
    });
  } catch { disabledPluginsState.inFlight = false; }
}

function updateFenceStateRange(s, start, end, active) {
  let i = start;
  while (i < end && (s.charCodeAt(i) === 32 || s.charCodeAt(i) === 9)) i += 1;
  if (i >= end) return active;
  const ch = s.charCodeAt(i);
  if (ch !== 96 && ch !== 126) return active;
  let j = i;
  while (j < end && s.charCodeAt(j) === ch) j += 1;
  const flen = j - i;
  if (flen < 3) return active;
  const fChar = ch === 96 ? '`' : '~';
  if (!active) {
    let hdrEnd = end;
    while (hdrEnd > start && (s.charCodeAt(hdrEnd - 1) === 32 || s.charCodeAt(hdrEnd - 1) === 9 || s.charCodeAt(hdrEnd - 1) === 13)) hdrEnd -= 1;
    return { char: fChar, len: flen, fenceStart: i, fenceEnd: j, hdrStart: start, hdrEnd };
  }
  if (active.char === fChar && flen >= active.len) {
    let k = j;
    while (k < end && (s.charCodeAt(k) === 32 || s.charCodeAt(k) === 9 || s.charCodeAt(k) === 13)) k += 1;
    if (k >= end) return null;
  }
  return active;
}

function takePrefixWithinBudget(str, maxChars, maxBytes) {
  let end = Math.min(str.length, Math.max(1, maxChars));
  if (end * 3 > maxBytes || end > maxBytes) {
    let cb = Buffer.byteLength(str.slice(0, end), 'utf8');
    while (end > 1 && cb > maxBytes) {
      end = Math.max(1, Math.min(end - 1, Math.floor(end * (maxBytes / cb) * 0.95)));
      cb = Buffer.byteLength(str.slice(0, end), 'utf8');
    }
  }
  if (end < str.length && end > 0 && str.charCodeAt(end - 1) >= 0xd800 && str.charCodeAt(end - 1) <= 0xdbff) {
    end = end > 1 ? end - 1 : Math.min(str.length, 2);
  }
  const head = str.slice(0, end);
  return { head, rest: str.slice(end), headBytes: Buffer.byteLength(head, 'utf8') };
}

function splitMarkdownChunksFast(norm, charLim, byteLim) {
  if (charLim * 3 > byteLim) return null;
  const totalLen = norm.length;
  let btPos = norm.indexOf('```', 0);
  let tlPos = norm.indexOf('~~~', 0);

  // Pure markdown without any code fences: jump directly to newline boundaries.
  if (btPos < 0 && tlPos < 0) {
    const chunks = [];
    for (let pos = 0; pos < totalLen;) {
      if (totalLen - pos <= charLim) {
        const j = norm.slice(pos).trimEnd();
        if (j) chunks.push(j);
        break;
      }
      const splitAt = norm.lastIndexOf('\n', pos + charLim);
      if (splitAt <= pos) return null;
      const j = norm.slice(pos, splitAt).trimEnd();
      if (j) chunks.push(j);
      pos = splitAt + 1;
    }
    return chunks.length ? chunks : [''];
  }

  // Fence-aware chunk-jump path (valid when charLim * 3 <= byteLim, so length <= charLim guarantees utf8Bytes <= byteLim).
  if (charLim < 24) return null;
  const maxHdrC = Math.min(Math.floor(charLim * 0.45), charLim - 10);
  const chunks = [];
  let activeCh = 0, activeLen = 0, activeHdrStart = 0, activeHdrEnd = 0;
  let prefixHdr = '';

  const advanceFencesTo = (limitEnd) => {
    while (true) {
      let fPos = -1, ch = 0;
      if (btPos >= 0 && btPos < limitEnd && (tlPos < 0 || btPos < tlPos)) { fPos = btPos; ch = 96; }
      else if (tlPos >= 0 && tlPos < limitEnd) { fPos = tlPos; ch = 126; }
      else return true;
      const prevNl = fPos > 0 ? norm.lastIndexOf('\n', fPos - 1) : -1;
      const ls = prevNl + 1;
      let isLineStart = true;
      for (let i = ls; i < fPos; i += 1) {
        const c = norm.charCodeAt(i);
        if (c !== 32 && c !== 9) { isLineStart = false; break; }
      }
      if (!isLineStart) {
        if (ch === 96) btPos = norm.indexOf('```', fPos + 3);
        else tlPos = norm.indexOf('~~~', fPos + 3);
        continue;
      }
      const nl = norm.indexOf('\n', fPos);
      const le = nl >= 0 ? nl : totalLen;
      let j = fPos;
      while (j < le && norm.charCodeAt(j) === ch) j += 1;
      const flen = j - fPos;
      if (activeCh === 0) {
        if (flen > 6 || flen * 2 + 4 > charLim) return false;
        let he = le;
        while (he > ls && (norm.charCodeAt(he - 1) === 32 || norm.charCodeAt(he - 1) === 9 || norm.charCodeAt(he - 1) === 13)) he -= 1;
        if (he - ls > maxHdrC) return false;
        activeCh = ch; activeLen = flen; activeHdrStart = ls; activeHdrEnd = he;
      } else if (activeCh === ch && flen >= activeLen) {
        let k = j;
        while (k < le && (norm.charCodeAt(k) === 32 || norm.charCodeAt(k) === 9 || norm.charCodeAt(k) === 13)) k += 1;
        if (k >= le) {
          if (le - ls !== activeLen || ls !== fPos) return false;
          activeCh = 0; activeLen = 0;
        }
      }
      if (btPos >= 0 && btPos < le) btPos = norm.indexOf('```', le);
      if (tlPos >= 0 && tlPos < le) tlPos = norm.indexOf('~~~', le);
    }
  };

  for (let pos = 0; pos < totalLen;) {
    const prefixLen = prefixHdr ? prefixHdr.length + 1 : 0;
    const maxBody = charLim - prefixLen - 7;
    if (maxBody < 16) return null;
    if (totalLen - pos <= maxBody) {
      if (!advanceFencesTo(totalLen)) return null;
      const body = norm.slice(pos);
      let j = prefixHdr ? `${prefixHdr}\n${body}` : body;
      if (activeCh) j = `${j}\n${(activeCh === 96 ? '`' : '~').repeat(activeLen)}`;
      j = j.trimEnd();
      if (j) chunks.push(j);
      break;
    }
    const splitAt = norm.lastIndexOf('\n', pos + maxBody);
    if (splitAt <= pos) return null;
    if (!advanceFencesTo(splitAt)) return null;
    if (activeCh && activeHdrStart === pos && activeHdrEnd === splitAt) return null;
    const body = norm.slice(pos, splitAt);
    let j = prefixHdr ? `${prefixHdr}\n${body}` : body;
    if (activeCh) j = `${j}\n${(activeCh === 96 ? '`' : '~').repeat(activeLen)}`;
    j = j.trimEnd();
    if (j) chunks.push(j);
    prefixHdr = activeCh ? norm.slice(activeHdrStart, activeHdrEnd) : '';
    pos = splitAt + 1;
  }
  return chunks.length ? chunks : [''];
}

export function splitMarkdownChunks(text, maxLen = 7000, { maxUtf8Bytes = 22_000 } = {}) {
  let norm = String(text || '').trim();
  if (!norm) return [''];
  if (norm.indexOf('\r') >= 0) {
    norm = norm.replace(/\r\n?/g, '\n').trim();
    if (!norm) return [''];
  }
  const charLim = Math.max(16, Number(maxLen) || 7000);
  const byteLim = Math.max(64, Number(maxUtf8Bytes) || 22_000);
  if (norm.length <= charLim && (norm.length * 3 <= byteLim || Buffer.byteLength(norm, 'utf8') <= byteLim) && norm.indexOf('```') < 0 && norm.indexOf('~~~') < 0) {
    return [norm];
  }
  const fast = splitMarkdownChunksFast(norm, charLim, byteLim);
  if (fast) return fast;

  const chunks = [];
  let cur = null, prefixHdr = '', prefixHdrBytes = 0, rangeStart = -1, rangeEnd = -1, lineCount = 0;
  let cLen = 0, cBytes = 0, cBytesExact = true, measuredEnd = -1, measuredBytes = 0;
  let active = null, fHdr = '', fBytes = 0, fHdrReady = true;
  const canTrackFence = (f) => Boolean(f && f.len * 2 + 4 <= charLim && f.len * 2 + 6 <= byteLim);

  const ensureFenceHdr = () => {
    if (fHdrReady) return;
    fHdrReady = true;
    if (!active) { fHdr = ''; fBytes = 0; return; }
    const maxHdrC = Math.min(Math.floor(charLim * 0.45), charLim - active.len - 4);
    const maxHdrB = Math.min(Math.floor(byteLim * 0.45), byteLim - active.len - 6);
    const hdrLen = active.hdrEnd - active.hdrStart;
    if (hdrLen <= maxHdrC) {
      const s = norm.slice(active.hdrStart, active.hdrEnd);
      const hb = Buffer.byteLength(s, 'utf8');
      if (hb <= maxHdrB) { fHdr = s; fBytes = hb; return; }
    }
    fHdr = active.char.repeat(active.len);
    fBytes = active.len;
  };

  const setActive = (f, bareStr = '') => {
    active = f;
    if (!f) { fHdr = ''; fBytes = 0; fHdrReady = true; return; }
    if (bareStr) { fHdr = bareStr; fBytes = bareStr.length; fHdrReady = true; return; }
    fHdrReady = false;
  };

  // Strictly O(N) byte sync: each byte of `norm` is measured by Buffer.byteLength at most once.
  const syncCurBytes = () => {
    if (cBytesExact) return;
    if (cur !== null) {
      cBytes = cur.length ? Buffer.byteLength(cur.join('\n'), 'utf8') : 0;
    } else if (rangeStart >= 0) {
      if (measuredEnd < rangeEnd) {
        measuredBytes += Buffer.byteLength(norm.slice(measuredEnd, rangeEnd), 'utf8');
        measuredEnd = rangeEnd;
      }
      cBytes = prefixHdr ? prefixHdrBytes + 1 + measuredBytes : measuredBytes;
    } else {
      cBytes = prefixHdr ? prefixHdrBytes : 0;
    }
    cBytesExact = true;
  };

  const materializeCur = () => {
    if (cur !== null) return;
    syncCurBytes();
    cur = [];
    if (prefixHdr) { cur.push(prefixHdr); prefixHdr = ''; prefixHdrBytes = 0; }
    if (rangeStart >= 0) { cur.push(norm.slice(rangeStart, rangeEnd)); rangeStart = -1; rangeEnd = -1; measuredEnd = -1; measuredBytes = 0; }
  };

  const flush = () => {
    if (lineCount === 0) return;
    let j;
    if (cur !== null) {
      if (active) cur.push(active.char.repeat(active.len));
      j = cur.join('\n').trimEnd();
      cur = null;
    } else {
      const body = rangeStart >= 0 ? norm.slice(rangeStart, rangeEnd) : '';
      j = prefixHdr ? (body ? `${prefixHdr}\n${body}` : prefixHdr) : body;
      if (active) j = `${j}\n${active.char.repeat(active.len)}`;
      j = j.trimEnd();
    }
    if (j) chunks.push(j);
    if (active) ensureFenceHdr();
    prefixHdr = active ? fHdr : '';
    prefixHdrBytes = active ? fBytes : 0;
    rangeStart = -1;
    rangeEnd = -1;
    measuredEnd = -1;
    measuredBytes = 0;
    lineCount = prefixHdr ? 1 : 0;
    cLen = prefixHdr ? prefixHdr.length : 0;
    cBytes = prefixHdrBytes;
    cBytesExact = true;
  };

  const pushStrLine = (str, strBytes) => {
    materializeCur();
    const sep = lineCount > 0 ? 1 : 0;
    cur.push(str);
    lineCount += 1;
    cLen += sep + str.length;
    cBytes += sep + strBytes;
  };

  const emitSplitLine = (rawStr) => {
    const closeExtra = active ? active.len + 1 : 0;
    let rem = rawStr;
    let remBytes = Buffer.byteLength(rem, 'utf8');
    while (rem.length > 0) {
      syncCurBytes();
      const sep = lineCount > 0 ? 1 : 0;
      let availC = charLim - cLen - sep - closeExtra;
      let availB = byteLim - cBytes - sep - closeExtra;
      const remChangesFence = updateFenceStateRange(rem, 0, rem.length, active) !== active;
      if (rem.length <= availC && remBytes <= availB && !remChangesFence) {
        pushStrLine(rem, remBytes);
        return;
      }
      if ((rem.length > availC || remBytes > availB) && lineCount > (active ? 1 : 0)) {
        flush();
        continue;
      }
      if (lineCount === 1 && active && cLen > active.len && (availC < 4 || availB < 8)) {
        materializeCur();
        const bare = active.char.repeat(active.len);
        cur[0] = bare;
        cLen = bare.length;
        cBytes = bare.length;
        cBytesExact = true;
        availC = charLim - cLen - 1 - closeExtra;
        availB = byteLim - cBytes - 1 - closeExtra;
      }
      const sliceC = Math.max(2, availC), sliceB = Math.max(4, availB);
      let { head, rest, headBytes } = takePrefixWithinBudget(rem, sliceC, sliceB);
      if (updateFenceStateRange(head, 0, head.length, active) !== active) {
        let ws = 0;
        while (ws < head.length && (head.charCodeAt(ws) === 32 || head.charCodeAt(ws) === 9)) ws += 1;
        const safeC = ws > 0 && ws + 2 > sliceC ? ws : Math.min(sliceC, ws + 2);
        ({ head, rest, headBytes } = takePrefixWithinBudget(rem, Math.max(1, safeC), sliceB));
      }
      if ((head.length > availC || headBytes > availB) && lineCount > (active ? 1 : 0)) {
        flush();
        continue;
      }
      pushStrLine(head, headBytes);
      rem = rest;
      remBytes = rem.length ? Buffer.byteLength(rem, 'utf8') : 0;
    }
  };

  for (let pos = 0, totalLen = norm.length; pos <= totalLen;) {
    const nl = norm.indexOf('\n', pos);
    const lineEnd = nl >= 0 ? nl : totalLen;
    const nextPos = nl >= 0 ? nl + 1 : totalLen + 1;
    const lineLen = lineEnd - pos;

    const c0 = pos < lineEnd ? norm.charCodeAt(pos) : 0;
    const nf = (c0 === 96 || c0 === 126 || c0 === 32 || c0 === 9) ? updateFenceStateRange(norm, pos, lineEnd, active) : active;

    // Case 1: Closing fence line
    if (active && nf === null) {
      const isCleanBare = lineLen === active.len && c0 === active.char.charCodeAt(0);
      if (isCleanBare && cur === null && (rangeStart < 0 || rangeEnd + 1 === pos)) {
        const sep = lineCount > 0 ? 1 : 0;
        if (rangeStart < 0) { rangeStart = pos; measuredEnd = pos; measuredBytes = 0; }
        rangeEnd = lineEnd;
        lineCount += 1;
        cLen += sep + lineLen;
        cBytes += sep + lineLen;
        if (cBytesExact) { measuredEnd = lineEnd; measuredBytes += sep + lineLen; }
      } else {
        const bare = active.char.repeat(active.len);
        pushStrLine(bare, bare.length);
      }
      setActive(null);
      pos = nextPos;
      continue;
    }

    // Case 2: Opening fence line
    if (!active && nf !== null) {
      if (!canTrackFence(nf)) {
        emitSplitLine(norm.slice(pos, lineEnd));
        pos = nextPos;
        continue;
      }
      const closeExtra = nf.len + 1;
      const maxHdrC = Math.min(Math.floor(charLim * 0.45), charLim - nf.len - 4);
      const maxHdrB = Math.min(Math.floor(byteLim * 0.45), byteLim - nf.len - 6);
      const sep = lineCount > 0 ? 1 : 0;
      const upperB = cBytes + sep + lineLen * 3 + closeExtra;
      if (lineLen <= maxHdrC && lineLen * 3 <= maxHdrB && cLen + sep + lineLen + closeExtra <= charLim && upperB <= byteLim) {
        if (cur === null && (rangeStart < 0 || rangeEnd + 1 === pos)) {
          if (rangeStart < 0) { rangeStart = pos; measuredEnd = pos; measuredBytes = 0; }
          rangeEnd = lineEnd;
          lineCount += 1;
          cLen += sep + lineLen;
          cBytes = upperB - closeExtra;
          cBytesExact = false;
        } else {
          const s = norm.slice(pos, lineEnd);
          pushStrLine(s, Buffer.byteLength(s, 'utf8'));
        }
        setActive(nf);
        pos = nextPos;
        continue;
      }
      const lineStr = norm.slice(pos, lineEnd);
      const lb = Buffer.byteLength(lineStr, 'utf8');
      if (lineLen > maxHdrC || lb > maxHdrB || lineLen + closeExtra > charLim || lb + closeExtra > byteLim) {
        const bare = nf.char.repeat(nf.len);
        syncCurBytes();
        const s0 = lineCount > 0 ? 1 : 0;
        if (lineCount > 0 && (bare.length + closeExtra > charLim - cLen - s0 || bare.length + closeExtra > byteLim - cBytes - s0)) {
          flush();
        }
        pushStrLine(bare, bare.length);
        setActive({ char: nf.char, len: nf.len, hdrStart: 0, hdrEnd: 0 }, bare);
        const extra = norm.slice(nf.fenceEnd, lineEnd).trimEnd();
        if (extra) emitSplitLine(extra);
        pos = nextPos;
        continue;
      }
      syncCurBytes();
      if ((lineLen > charLim - cLen - sep - closeExtra || lb > byteLim - cBytes - sep - closeExtra) && lineCount > 0) {
        flush();
      }
      const s2 = lineCount > 0 ? 1 : 0;
      if (cur === null && (rangeStart < 0 || rangeEnd + 1 === pos)) {
        if (rangeStart < 0) { rangeStart = pos; measuredEnd = pos; measuredBytes = 0; }
        rangeEnd = lineEnd;
        lineCount += 1;
        cLen += s2 + lineLen;
        cBytes += s2 + lb;
        measuredEnd = lineEnd;
        measuredBytes += s2 + lb;
        cBytesExact = true;
      } else {
        pushStrLine(lineStr, lb);
      }
      setActive(nf);
      pos = nextPos;
      continue;
    }

    // Case 3: Normal content line (active unchanged)
    const closeExtra = active ? active.len + 1 : 0;
    const sep = lineCount > 0 ? 1 : 0;
    const upperB = cBytes + sep + lineLen * 3 + closeExtra;
    if (cLen + sep + lineLen + closeExtra <= charLim && upperB <= byteLim) {
      if (cur === null && (rangeStart < 0 || rangeEnd + 1 === pos)) {
        if (rangeStart < 0) { rangeStart = pos; measuredEnd = pos; measuredBytes = 0; }
        rangeEnd = lineEnd;
        lineCount += 1;
        cLen += sep + lineLen;
        cBytes = upperB - closeExtra;
        cBytesExact = false;
      } else {
        const s = norm.slice(pos, lineEnd);
        pushStrLine(s, Buffer.byteLength(s, 'utf8'));
      }
      pos = nextPos;
      continue;
    }

    // Exceeded charLim OR upper-bound byteLim: sync exact bytes (O(N) incremental) only when needed.
    if (cLen + sep + lineLen + closeExtra > charLim && lineCount > (active ? 1 : 0)) {
      flush();
    } else {
      syncCurBytes();
    }
    const lineStr = norm.slice(pos, lineEnd);
    const lb = Buffer.byteLength(lineStr, 'utf8');
    let s1 = lineCount > 0 ? 1 : 0;
    let availC = charLim - cLen - s1 - closeExtra;
    let availB = byteLim - cBytes - s1 - closeExtra;
    if ((lineLen > availC || lb > availB) && lineCount > (active ? 1 : 0)) {
      flush();
      s1 = lineCount > 0 ? 1 : 0;
      availC = charLim - cLen - s1 - closeExtra;
      availB = byteLim - cBytes - s1 - closeExtra;
    }
    if (lineLen <= availC && lb <= availB) {
      if (cur === null && (rangeStart < 0 || rangeEnd + 1 === pos)) {
        if (rangeStart < 0) { rangeStart = pos; measuredEnd = pos; measuredBytes = 0; }
        rangeEnd = lineEnd;
        lineCount += 1;
        cLen += s1 + lineLen;
        cBytes += s1 + lb;
        measuredEnd = lineEnd;
        measuredBytes += s1 + lb;
        cBytesExact = true;
      } else {
        pushStrLine(lineStr, lb);
      }
    } else {
      emitSplitLine(lineStr);
    }
    pos = nextPos;
  }

  if (lineCount > (active ? 1 : 0) || (lineCount > 0 && !chunks.length)) {
    flush();
  }
  return chunks.length ? chunks : [''];
}

const isDirEntry = (parent, e) => e.isDirectory() || (e.isSymbolicLink() && (() => { try { const st = fs.statSync(path.join(parent, e.name), { throwIfNoEntry: false }); return Boolean(st && st.isDirectory()); } catch { return false; } })());
const isExistingDir = (p) => { try { const st = p ? fs.statSync(p, { throwIfNoEntry: false }) : null; return Boolean(st && st.isDirectory()); } catch { return false; } };

export function canonicalizeDirPath(dirPath) {
  if (!dirPath) return '';
  const res = path.resolve(String(dirPath)), hit = realpathCache.get(res);
  if (hit && Date.now() - hit.ts < DIR_TTL) return hit.val;
  let val = res; try { val = fs.realpathSync(res); } catch {}
  if (realpathCache.size > 512) realpathCache.clear(); realpathCache.set(res, { ts: Date.now(), val });
  return val;
}

function listChildDirsSafe(parentDir, { includeHidden = false, skipNames = null } = {}) {
  let st = null; try { st = fs.statSync(parentDir, { bigint: true, throwIfNoEntry: false }); if (!st || !st.isDirectory()) return []; } catch { return []; }
  const key = `${parentDir}:${includeHidden ? 1 : 0}:${skipNames ? 's' : ''}`, cached = childDirCache.get(key);
  if (cached && cached.mtimeNs === st.mtimeNs && Date.now() - cached.ts < DIR_TTL) return cached.dirs;
  try {
    const dirs = [];
    for (const e of fs.readdirSync(parentDir, { withFileTypes: true })) if ((includeHidden || !e.name.startsWith('.')) && !(skipNames && skipNames.has(e.name)) && isDirEntry(parentDir, e)) dirs.push(e.name);
    if (childDirCache.size > 256) childDirCache.clear(); childDirCache.set(key, { ts: Date.now(), mtimeNs: st.mtimeNs, dirs });
    return dirs;
  } catch { return []; }
}

export function discoverQuickDirs(config, currentCwd = '') {
  const home = os.homedir(), cands = [...(Array.isArray(config?.agy?.favoriteDirs) ? config.agy.favoriteDirs : []), currentCwd, config?.agy?.defaultCwd, home];
  for (const p of [path.join(home, 'Desktop', 'proj'), path.join(home, 'Projects'), path.join(home, 'projects')]) for (const n of listChildDirsSafe(p)) cands.push(path.join(p, n));
  const seen = new Set(), out = [];
  for (const raw of cands) { if (!raw) continue; const r = path.resolve(raw); if (!isExistingDir(r)) continue; const c = canonicalizeDirPath(r); if (!seen.has(c)) { seen.add(c); out.push(r); if (out.length >= 5) break; } }
  return out;
}

const shortDir = (d, home = os.homedir()) => { const r = path.resolve(d); return truncateSafe(r === path.resolve(home) ? '~' : path.basename(r) || r, 14); };
function formatQuickDirLabels(dirs, home = os.homedir()) {
  const bases = dirs.map((d) => shortDir(d, home)), counts = new Map();
  for (const b of bases) counts.set(b, (counts.get(b) || 0) + 1);
  return dirs.map((d, i) => { if ((counts.get(bases[i]) || 0) <= 1) return bases[i]; const p = path.resolve(d), comb = path.basename(path.dirname(p)) ? `${path.basename(path.dirname(p))}/${path.basename(p)}` : bases[i]; return comb.length > 14 ? `…${safeSliceUtf16(comb, comb.length - 13)}` : comb; });
}

export const resolvePanelActionKey = (cmd, arg = '') => { const c = String(cmd || '').trim().toLowerCase(), a = String(arg || '').trim().toLowerCase(); return !c ? '' : c === 'backups' ? 'ops' : TRACKED_DIRECT_CMDS.has(c) ? c : (c === 'mode' && TRACKED_MODE_ARGS.has(a) ? `mode:${a}` : ''); };
export const computePanelActionScore = (entry, now = Date.now()) => { const count = Math.max(0, Number(entry?.count) || 0); if (!count) return 0; const age = Number(entry?.lastUsedAt || 0) > 0 ? Math.max(0, (now - Number(entry.lastUsedAt)) / 86_400_000) : 365; return count * (0.35 + 0.65 * Math.pow(0.5, age / 14)); };

export function recordPanelActionUsage(state, cmd, arg = '', now = Date.now()) {
  const key = resolvePanelActionKey(cmd, arg); if (!key || !state || typeof state !== 'object') return false;
  if (!state.panelActionUsage || typeof state.panelActionUsage !== 'object' || Array.isArray(state.panelActionUsage)) state.panelActionUsage = {};
  const ts = Number(now) || Date.now();
  state.panelActionUsage[key] = { count: Math.max(0, Number(state.panelActionUsage[key]?.count) || 0) + 1, lastUsedAt: ts };
  const entries = Object.entries(state.panelActionUsage);
  if (entries.length > 30) { entries.sort(([, a], [, b]) => computePanelActionScore(b, ts) - computePanelActionScore(a, ts)); state.panelActionUsage = Object.fromEntries(entries.slice(0, 30)); }
  return true;
}

const buildDynPanelBtn = (key, { mode, isTempFull, remainingMin, guardEnabled }) => PANEL_CATALOG[key]
  || (key === 'mode_temp_full' ? ipBtn(isTempFull ? `⚡ 全权剩${remainingMin}m` : '⚡ 30m全权', 'mode_temp_full', { arg: '30' }, isTempFull ? 'primary' : 'default')
  : key === 'mode:auto' ? ipBtn('🤖 自动', 'mode', { arg: 'auto' }, mode === 'auto' ? 'primary' : 'default')
  : key === 'mode:plan' ? ipBtn('📖 只读', 'mode', { arg: 'plan' }, mode === 'plan' ? 'primary' : 'default')
  : key === 'mode:full' ? ipBtn('⚡ 常驻全权', 'mode', { arg: 'full' }, mode === 'full' && !isTempFull ? 'primary' : 'default')
  : key === 'guard_toggle' ? ipBtn(guardEnabled ? '🛡️ 高危审批:开' : '⚪ 高危审批:关', 'guard_toggle') : null);

export function buildFrequentPanelButtons({ panelActionUsage, mode = 'auto', isTempFull = false, remainingMin = 0, guardEnabled = true, maxItems = 4, now = Date.now() } = {}) {
  const limit = Math.max(0, Math.min(5, Number(maxItems) || 4));
  if (!panelActionUsage || typeof panelActionUsage !== 'object' || !limit) return [];
  const ctx = { mode, isTempFull, remainingMin, guardEnabled };
  return Object.entries(panelActionUsage).map(([k, m]) => ({ button: Number(m?.count || 0) > 0 ? buildDynPanelBtn(k, ctx) : null, score: computePanelActionScore(m, now), lastUsedAt: Number(m?.lastUsedAt || 0), count: Number(m?.count || 0) }))
    .filter((x) => Boolean(x.button)).sort((a, b) => (Math.abs(b.score - a.score) > 1e-6 ? b.score - a.score : b.lastUsedAt !== a.lastUsedAt ? b.lastUsedAt - a.lastUsedAt : b.count - a.count)).slice(0, limit).map((x) => x.button);
}

export const isValidCommandPrefix = (raw) => { const s = String(raw || '').trim(); return Boolean(s && !s.includes('..') && /^\/[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u.test(s)); };
export function getActivePendingCommand(chatState, now = Date.now()) {
  const p = chatState?.pendingCommand; if (!p || typeof p !== 'object') return null;
  const prefix = String(p.prefix || '').trim(), armedAt = Number(p.armedAt || 0);
  if (!isValidCommandPrefix(prefix) || (armedAt > 0 && now - armedAt > PENDING_COMMAND_TTL_MS)) return null;
  const template = typeof p.template === 'string' ? safeSliceUtf16(p.template.trim(), 0, 48) : '';
  return { prefix, kind: p.kind === 'skill' ? 'skill' : 'builtin', armedAt, ...(template ? { template } : {}) };
}
export function consumePendingCommand(chatState, rawText, { hasAttachments = false, now = Date.now() } = {}) {
  const orig = chatState?.pendingCommand; if (!orig) return { applied: false, expired: false, superseded: false, stateChanged: false, prefix: '' };
  const active = getActivePendingCommand(chatState, now); chatState.pendingCommand = null;
  if (!active) return { applied: false, expired: true, superseded: false, stateChanged: true, prefix: '' };
  const t = String(rawText || '').trim();
  if (t.startsWith('/')) return { applied: false, expired: false, superseded: true, stateChanged: true, prefix: '' };
  if (!t && !hasAttachments) { chatState.pendingCommand = orig; return { applied: false, expired: false, superseded: false, stateChanged: false, prefix: '' }; }
  return { applied: true, expired: false, superseded: false, stateChanged: true, prefix: active.template ? `${active.prefix} ${active.template}` : active.prefix };
}

function getModeAndNotifyView(chatState, config) {
  const cwd = chatState?.cwd || config?.agy?.defaultCwd || os.homedir(), mode = chatState?.mode || config?.agy?.defaultMode || 'auto';
  const model = chatState?.model || config?.agy?.defaultModel || '', effort = chatState?.effort || config?.agy?.defaultEffort || '';
  const expAt = Number(chatState?.fullExpiresAt || 0), isTempFull = mode === 'full' && expAt > Date.now(), remainingMin = isTempFull ? Math.max(1, Math.ceil((expAt - Date.now()) / 60000)) : 0;
  const modeDisplay = isTempFull ? `\`full\`（⏱️ 临时全权，约 ${remainingMin} 分钟后自动切回 \`${chatState?.fullRevertMode || 'auto'}\`）` : `\`${mode}\``;
  const notifyMode = resolveStopNotifyMode(config), idleSeconds = Math.max(10, Number(config?.notifications?.awayIdleSeconds || 120)), awayMin = Math.max(1, Math.round(idleSeconds / 60));
  return { cwd, mode, model, effort, isTempFull, remainingMin, modeDisplay, notifyMode, idleSeconds, awayMin, notifyLabel: notifyMode === 'on' ? '🔔 始终提醒' : notifyMode === 'away' ? `🧠 仅离开电脑时（空闲 ≥ ${awayMin}m）` : '🔕 已关闭' };
}
const resolveTimeoutDisplay = (chatState, config) => {
  const g = resolveEffectiveTimeoutSeconds(null, config);
  const e = resolveEffectiveTimeoutSeconds(chatState, config);
  const hasOverride = isValidTimeoutValue(chatState?.timeoutSeconds);
  return { effectiveSec: e, globalSec: g, hasOverride, effectiveLabel: formatTimeoutLabel(e), globalLabel: formatTimeoutLabel(g) };
};

export function buildControlPanelCard({ chatState, config, isRunning = false, uptimeText = '', queueLength = 0, threadRootId = '', activeParallelCount = 0, parkedSessionCount = 0, maxConcurrentRuns = 4, panelActionUsage = null, quotaWarning = '' }) {
  const v = getModeAndNotifyView(chatState, config), convId = chatState?.conversationId || '', quickDirs = discoverQuickDirs(config, v.cwd), canCwd = canonicalizeDirPath(v.cwd);
  const isPinned = new Set((Array.isArray(config?.agy?.favoriteDirs) ? config.agy.favoriteDirs : []).map((d) => canonicalizeDirPath(d)).filter(Boolean)).has(canCwd);
  const ap = getActivePendingCommand(chatState), ph = chatState.pendingHandoff;
  const badges = `${queueLength > 0 ? `（排队 ${queueLength} 条）` : ''}${activeParallelCount > 1 ? ` · 全局并行 ${activeParallelCount}/${maxConcurrentRuns}` : ''}${parkedSessionCount > 0 ? ` · 后台保活 ${parkedSessionCount}` : ''}`;
  const lines = [
    threadRootId && `- **所属话题**：\`${threadRootId.slice(0, 12)}\`（独立并行会话）`, `- **工作目录**：\`${v.cwd}\``, `- **执行模式**：${v.modeDisplay}`, `- **当前模型**：\`${v.model || 'default (随 CLI 配置)'}\``,
    quotaWarning && `- **额度预警**：${quotaWarning}`, `- **推理强度**：\`${v.effort || 'default (随 CLI 配置)'}\``, `- **电脑端提醒**：${v.notifyLabel}`,
    `- **当前会话**：\`${convId ? convId.slice(0, 8) : '(未开始，下条消息新建)'}\`${chatState?.originDesktopSession?.id ? ` · 关联桌面 \`${chatState.originDesktopSession.id.slice(0, 8)}\`` : ''}`,
    ph && `- **待注入上下文**：已挂接电脑端「${safeSliceUtf16(ph.title || '', 0, 24)}」（下条消息自动注入）`, ap && `- **已预选命令**：\`${ap.prefix}\`（下条消息自动拼接）`,
    `- **运行状态**：${isRunning ? '⏳ 正在执行任务' : '🟢 空闲'}${badges}`, uptimeText && `- **守护进程在线**：\`${uptimeText}\``,
  ].filter(Boolean);
  const activeRow = [...(isRunning ? [ipBtn('🛑 立即中止', 'stop', {}, 'danger')] : []), ...(queueLength > 0 ? [ipBtn(`📋 队列(${queueLength})`, 'queue_list')] : []), ...(ap ? [ipBtn(`❌ 取消 ${truncateSafe(ap.prefix, 9)}`, 'clear_pending_cmd', {}, 'danger')] : []), ...(activeParallelCount > 0 || parkedSessionCount > 0 ? [PANEL_CATALOG.running_list] : [])];
  const topDirs = quickDirs.slice(0, 3), qLabels = formatQuickDirLabels(topDirs, os.homedir());
  const quickDirRow = [...topDirs.map((d, i) => ipBtn(`📂 ${qLabels[i]}`, 'cd', { arg: d }, canonicalizeDirPath(d) === canCwd ? 'primary' : 'default')), ipBtn(isPinned ? '📌 取消收藏' : '📌 收藏目录', 'pin')];
  const modeCtx = { mode: v.mode, isTempFull: v.isTempFull, remainingMin: v.remainingMin, guardEnabled: resolveRiskyApprovalEnabled(config) };
  const freqRow = buildFrequentPanelButtons({ panelActionUsage, ...modeCtx, maxItems: 4 });
  return buildSectionedCard({
    title: '⚙️ Antigravity 控制面板', template: isRunning ? 'wathet' : 'blue', markdown: lines.join('\n'),
    sections: [
      ...(activeRow.length ? [{ divider: false, rows: [activeRow] }] : []), ...(freqRow.length ? [{ title: '⭐ 常用操作', divider: true, rows: [freqRow] }] : []),
      { title: '💬 会话与跨端', divider: true, rows: [[PANEL_CATALOG.new, PANEL_CATALOG.sessions, PANEL_CATALOG.desktop_list, PANEL_CATALOG.handoff]] },
      { title: '📂 任务与工作区', divider: true, rows: [[PANEL_CATALOG.skills_menu, PANEL_CATALOG.tasks, PANEL_CATALOG.dirs, PANEL_CATALOG.git], quickDirRow] },
      { title: '🛡️ 权限与配置', divider: true, rows: [['mode:auto', 'mode:plan', 'mode_temp_full', 'mode:full'].map((k) => buildDynPanelBtn(k, modeCtx)), [PANEL_CATALOG.models, PANEL_CATALOG.effort_menu, ipBtn('🛠️ 设置', 'system_menu')], [PANEL_CATALOG.usage, ipBtn('🔄 刷新', 'panel'), ipBtn('❓ 帮助', 'help')]] },
    ],
    footer: '安全提示：按需点「⚡ 30m全权」· 通知/高危审批/重启在「🛠️ 设置」',
  });
}

export function buildNewSessionCard({ chatState, config, threadRootId = '', inplace = false } = {}) {
  const v = getModeAndNotifyView(chatState, config), ti = resolveTimeoutDisplay(chatState, config), ip = inplace ? { inplace: true } : {};
  return buildCard({ title: '🆕 已开启新对话', template: 'green', markdown: `${threadRootId ? `- **所属话题**：\`${threadRootId.slice(0, 12)}\`（独立并行会话）\n` : ''}- **工作目录**：\`${v.cwd}\`\n- **执行模式**：${v.modeDisplay}\n- **当前模型**：\`${v.model || 'default (随 CLI 配置)'}\`\n- **推理强度**：\`${v.effort || 'default (随 CLI 配置)'}\`\n- **单轮超时**：\`${ti.effectiveLabel}\`\n\n下条消息将以上述配置开启全新上下文。`, buttonRows: [[btn('📁 切换目录', { cmd: 'dirs', ...ip }), btn('🧠 模型', { cmd: 'models', ...ip }), btn('🎛️ 强度', { cmd: 'effort_menu', ...ip })], [btn('🧩 命令', { cmd: 'skills_menu', ...ip }), btn(inplace ? '⬅️ 返回面板' : '⚙️ 控制面板', { cmd: 'panel', ...ip })]], footer: '目录或模型不对可直接点上方按钮调整，然后发送任务' });
}

export function buildSystemSettingsCard({ config, chatState = null, isRunning = false, uptimeText = '', pluginVersion = '' } = {}) {
  const guardOn = resolveRiskyApprovalEnabled(config), sec = Math.max(15, Math.min(160, Number(config?.security?.approvalTimeoutSeconds || 120))), { notifyLabel } = getModeAndNotifyView(chatState, config), ti = resolveTimeoutDisplay(chatState, config), defTopic = String(config?.notifications?.defaultTopicChatId || '').trim();
  return buildSectionedCard({
    title: '🛠️ 设置', template: 'blue',
    markdown: [`- **高危命令审批**：${guardOn ? `🛡️ 已开启（超时 \`${sec}s\` 自动拒绝）` : '⚪ 已关闭'}`, `- **桌面端完成提醒**：${notifyLabel}`, `- **单轮超时**：\`${ti.effectiveLabel}\`${ti.hasOverride ? `（本会话覆盖；全局 \`${ti.globalLabel}\`）` : '（全局默认）'}`, `- **默认接管话题群**：\`${defTopic || '自动记忆最近活跃话题群'}\``, `- **任务状态**：${isRunning ? '⏳ 有任务运行中' : '🟢 空闲'}${uptimeText ? ` · 守护进程在线 \`${uptimeText}\`` : ''}`, pluginVersion && `- **插件版本**：\`${pluginVersion}\``].filter(Boolean).join('\n'),
    sections: [{ title: '🔒 安全与提醒', divider: true, rows: [[ipBtn(guardOn ? '🛡️ 高危审批:开' : '⚪ 高危审批:关', 'guard_toggle', { fromSystem: true }, guardOn ? 'primary' : 'default'), ipBtn('🔔 桌面提醒', 'notify_menu')], [ipBtn('⏱️ 单轮超时', 'timeout_menu'), ipBtn('🔐 权限自检', 'scopes')]] }, { title: '⚙️ 运维与控制', divider: true, rows: [[PANEL_CATALOG.usage, ipBtn('⬆️ 检查更新', 'update_check'), PANEL_CATALOG.safe_restart], [ipBtn('⏪ 快照与回滚', 'ops'), ipBtn('⬅️ 返回面板', 'panel')]] }],
    footer: '可在话题群发 /topic set 绑定默认群 · /guard on|off 切换审批 · /timeout <时长> · /update 检查更新',
  });
}

export const buildPanelHelpCard = () => buildCard({
  title: '❓ 控制面板功能说明', template: 'blue',
  markdown: `- \`⭐ 常用操作\`：自动按点击频次与最近使用动态置顶前 4 个高频按钮（含系统二级页快捷入口）\n\n**💬 会话与跨端**\n- \`🆕 新对话\`：清空当前上下文，下条消息开启全新会话\n- \`🗂️ 最近会话\`：查看并切换近期手机 / CLI 历史会话\n- \`💻 电脑对话\`：查看电脑端 Antigravity IDE / CLI 对话，支持「🧵 新开话题接管」或「📱 当前对话接管」\n- \`💻 交回电脑\`：复制 \`agy --conversation\` 终端接续命令或桌面端交接提示词，无缝交回电脑继续\n\n**📂 任务与工作区**\n- \`✅ 飞书待办\`：查看并快速完成你的飞书任务列表\n- \`📁 切换目录\`：可视化切换工作目录（支持翻页与显示隐藏目录）\n- \`🌿 Git\`：查看当前仓库分支、改动文件与最近提交\n- \`📂 快捷目录 / 📌 收藏目录\`：一键跳回常用目录或收藏/取消收藏当前目录\n\n**🛡️ 权限与配置**\n- \`🤖 自动\` / \`📖 只读\`：智能平衡自动执行，或只分析规划不改任何文件\n- \`⚡ 30m全权\` / \`⚡ 常驻全权\`：放开 Shell / MCP 执行权限（30m全权到期后自动降权）\n- \`🧠 模型\` / \`🎛️ 强度\`：切换当前会话使用的模型与推理深度\n- \`🛠️ 设置\`：集中管理高危命令审批、桌面完成提醒、单轮超时、应用权限自检、📊 账户额度（\`/usage\`）、检查更新、安全重启与快照回滚\n- \`🔄 刷新\`：立即同步最新运行状态、目录与队列计数`,
  buttonRows: [[ipBtn('📖 查看全部斜杠指令', 'help_commands', {}, 'primary'), PANEL_CATALOG.skills_menu, ipBtn('⬅️ 返回面板', 'panel')]],
  footer: '提示：直接发 /help 或点上方按钮查看全部文字指令 · 话题群发 /topic set 可绑定默认接管群',
});

function readSkillMeta(skillMdPath, fallback) {
  let raw = '', fd = null;
  try { fd = fs.openSync(skillMdPath, 'r'); const buf = Buffer.alloc(2048); raw = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0)); } catch { return null; } finally { if (fd !== null) try { fs.closeSync(fd); } catch {} }
  const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] || '';
  return { name: fm.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, '') || fallback, description: truncateSafe((fm.match(/^description:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, '') || '').replace(/\s+/g, ' ').trim(), 71) };
}

export function clearSkillsCache() { skillsCache.clear(); childDirCache.clear(); realpathCache.clear(); searchCandidateCache.clear(); }

export function discoverLocalSkills({ homeDir = os.homedir(), maxSkills = 20 } = {}) {
  const cap = Math.max(1, Math.min(40, Number(maxSkills) || 20)), key = `${path.resolve(homeDir || os.homedir())}:${cap}`, cached = skillsCache.get(key);
  if (cached && Date.now() - cached.ts < SKILLS_TTL) return cached.items;
  const cands = [], collect = (dir, source) => { for (const n of listChildDirsSafe(dir)) { const md = path.join(dir, n, 'SKILL.md'); if (fs.existsSync(md)) cands.push({ md, fallback: n, source }); } };
  collect(path.join(homeDir, '.gemini', 'config', 'skills'), 'config'); collect(path.join(homeDir, '.agents', 'skills'), 'agents');
  const pluginsRoot = path.join(homeDir, '.gemini', 'config', 'plugins');
  for (const dirName of listChildDirsSafe(pluginsRoot)) {
    const manifestName = String(readJsonSafe(path.join(pluginsRoot, dirName, 'plugin.json'))?.name || '').trim().toLowerCase();
    if (!disabledPluginsState.names.has(dirName.toLowerCase()) && (!manifestName || !disabledPluginsState.names.has(manifestName))) collect(path.join(pluginsRoot, dirName, 'skills'), dirName);
  }
  const byKey = new Map();
  for (const c of cands) { const m = readSkillMeta(c.md, c.fallback); if (m?.name && !byKey.has(m.name.toLowerCase())) byKey.set(m.name.toLowerCase(), { ...m, source: c.source }); }
  const out = [...byKey.values()].filter((i) => isValidCommandPrefix(`/${i.name}`)).sort((a, b) => a.name.localeCompare(b.name)).slice(0, cap);
  skillsCache.set(key, { ts: Date.now(), items: out });
  return out;
}

export function buildAgySkillsCard({ skills = null, homeDir = os.homedir(), pendingCommand = null, skillPage = 0, skillPageSize = 9 } = {}) {
  const list = (Array.isArray(skills) ? skills : discoverLocalSkills({ homeDir })).filter((i) => i?.name && isValidCommandPrefix(`/${i.name}`));
  const ap = pendingCommand && typeof pendingCommand === 'object' ? getActivePendingCommand({ pendingCommand }) : null, activePrefix = ap ? ap.prefix : '';
  const per = Math.max(3, Math.min(12, Number(skillPageSize) || 9)), total = Math.max(1, Math.ceil(list.length / per)), page = Math.max(0, Math.min(total - 1, Math.floor(Number(skillPage) || 0))), vis = list.slice(page * per, page * per + per);
  const fullPrefix = ap?.template ? `${activePrefix} ${ap.template}` : activePrefix;
  const md = [
    ...(activePrefix ? [`🎯 **已预选命令前缀**：\`${sanitizeForFeishuMarkdown(fullPrefix)}\`\n> 直接发文字、语音、截图或引用消息，插件会自动拼成 \`${sanitizeForFeishuMarkdown(fullPrefix)} <你的内容>\` 执行；再点一次按钮或点「❌ 取消预选」可取消。\n`] : []),
    `**⚡ agy 常用内置命令（点击下方按钮直接预选前缀，免复制）：**\n- \`/compact\`：调用官方原生 Checkpoint 压缩当前上下文（长对话提速省 token，点击立即执行）\n- \`/plan <任务>\`：先只读调研规划再动手执行（配专属审批看板）\n- \`/grill-me <需求>\`：交互式追问对齐需求细节与架构取舍\n- \`/boost <复杂任务>\`：深度思考、多角度规划与严格校验\n- \`/goal <长耗时任务>\`：持续推进直到目标达成（配启动检查 & 进度看板）\n- \`/schedule <定时任务>\`：设置一次性提醒或周期性 cron（配调度看板）\n- \`/browser <网页任务>\`：操控浏览器搜索或操作网页\n- \`/learn <规则>\`：把本次踩坑或偏好沉淀为长期规则\n- \`/teamwork\` / \`/swarm <任务>\`：多 Agent 分工协同（配成员状态看板，建议话题楼使用）\n- \`/agy /<命令>\`：强制透传与飞书插件重名的 \`agy\` 原始命令（如 \`/agy /help\`）\n`,
    `**🧩 本机已安装技能（Skills，共 ${list.length} 个${total > 1 ? ` · 第 ${page + 1}/${total} 页` : ''}）：**`,
    ...(list.length ? vis.map((s) => `- \`/${sanitizeForFeishuMarkdown(s.name)}\`${s.description ? `：${sanitizeForFeishuMarkdown(s.description)}` : ''}`) : ['- _（暂未扫描到本地 SKILL.md，可检查 `~/.gemini/config/skills/` 或 `~/.agents/skills/`）_']),
    '', '💡 用法：点下方任意命令/技能按钮即可预选前缀，或打开「📊 专属命令看板」进行启动配置、进度追踪与方案审批。',
  ].join('\n');
  const builtins = [btn('🗜️ /compact', { cmd: 'run_agy_cmd', arg: '/compact' }, activePrefix ? 'default' : 'primary'), ...AGY_PRESET_COMMANDS.map((i) => ipBtn(activePrefix === i.prefix ? `✅ ${i.prefix}` : `${i.icon} ${i.prefix}`, 'arm_cmd', { arg: i.prefix, kind: 'builtin', skillPage: page }, activePrefix === i.prefix ? 'primary' : 'default'))];
  const sections = [{ title: '⚡ 常用命令（点选预填前缀，/compact 直接执行）', divider: true, rows: chunkButtons(builtins, 4) }, { title: '📊 专属命令看板（启动配置 / 进度监控 / 审批闭环）', divider: true, rows: [[ipBtn('🎯 Goal 看板', 'cmd_board', { board: 'goal' }), ipBtn('🐝 Swarm 看板', 'cmd_board', { board: 'swarm' }), ipBtn('⏰ 定时看板', 'cmd_board', { board: 'schedule' }), ipBtn('🧭 Plan 看板', 'cmd_board', { board: 'plan' })]] }];
  if (vis.length) { const rows = chunkButtons(vis.map((s) => { const p = `/${s.name}`, sel = activePrefix === p; return ipBtn(`${sel ? '✅' : '🧩'} ${truncateSafe(s.name, 13)}`, 'arm_cmd', { arg: p, kind: 'skill', skillPage: page }, sel ? 'primary' : 'default'); }), 3), pg = pagerBtns('skills_menu', page, total); if (pg.length) rows.push(pg); sections.push({ title: total > 1 ? `🧩 本机技能（点选预填 · 第 ${page + 1}/${total} 页）` : '🧩 本机技能（点选预填 /技能名）', divider: true, rows }); }
  sections.push({ divider: true, rows: [[...(activePrefix ? [ipBtn('❌ 取消预选', 'clear_pending_cmd', { fromSkills: true, skillPage: page }, 'danger')] : []), ipBtn('📖 插件指令', 'help_commands'), ipBtn('📘 面板说明', 'help'), ipBtn('⬅️ 返回面板', 'panel')]] });
  return buildSectionedCard({ title: '🧩 agy 命令与本机技能', template: activePrefix ? 'wathet' : 'blue', markdown: md, sections, footer: '发 / 或 /skills 可随时唤出 · 可在飞书机器人悬浮菜单配置 event_key: menu_commands' });
}

export function buildDirsCard({ chatState, config, page = 0, pageSize = 12, showHidden }) {
  const cwd = path.resolve(chatState?.cwd || config?.agy?.defaultCwd || os.homedir()), home = path.resolve(os.homedir()), parentDir = path.dirname(cwd);
  const incHidden = showHidden !== undefined ? Boolean(showHidden) : Boolean(chatState?.showHiddenDirs), canCwd = canonicalizeDirPath(cwd), favSeen = new Set(), favs = [];
  for (const raw of Array.isArray(config?.agy?.favoriteDirs) ? config.agy.favoriteDirs : []) { if (!raw) continue; const r = path.resolve(raw); if (!isExistingDir(r)) continue; const c = canonicalizeDirPath(r); if (!favSeen.has(c)) { favSeen.add(c); favs.push(r); } }
  const isPinned = favSeen.has(canCwd); let allSub = [], hiddenCount = 0, readErr = '';
  try { const names = listChildDirsSafe(cwd, { includeHidden: true }); if (!names.length && !isExistingDir(cwd)) throw new Error('无法读取目录'); hiddenCount = names.filter((n) => n.startsWith('.')).length; allSub = (incHidden ? names : names.filter((n) => !n.startsWith('.'))).sort((a, b) => (incHidden && a.startsWith('.') !== b.startsWith('.') ? (a.startsWith('.') ? -1 : 1) : a.localeCompare(b))); } catch (err) { readErr = err?.message || '无法读取目录'; }
  const per = Math.max(3, Math.min(18, Number(pageSize) || 12)), total = Math.max(1, Math.ceil(allSub.length / per)), safePage = Math.max(0, Math.min(total - 1, Math.floor(Number(page) || 0))), start = safePage * per, sub = allSub.slice(start, start + per);
  const hHint = hiddenCount > 0 ? `（另有 ${hiddenCount} 个隐藏目录）` : '', pHint = total > 1 ? `（第 ${safePage + 1}/${total} 页，显示 ${start + 1}–${start + sub.length}）` : '';
  const summaryLine = readErr ? `- **子目录读取失败**：\`${readErr}\`` : incHidden ? (allSub.length ? `- **子目录（含隐藏）**：共 ${allSub.length} 个（隐藏 ${hiddenCount} 个）${pHint}` : '- **子目录（含隐藏）**：当前目录下暂无子文件夹') : (allSub.length ? `- **可见子目录**：共 ${allSub.length} 个${hHint}${pHint}` : `- **可见子目录**：当前目录下暂无可见子文件夹${hHint}`);
  const favSlice = favs.slice(0, 6), favLbls = favSlice.length ? formatQuickDirLabels(favSlice, home) : [], pagerRow = pagerBtns('dirs', safePage, total);
  const navRows = [[...(parentDir !== cwd ? [ipBtn('⬆️ 上一级', 'dir_nav', { arg: parentDir })] : []), ipBtn('🏠 ~', 'dir_nav', { arg: home }, cwd === home ? 'primary' : 'default'), ipBtn('⬅️ 返回面板', 'panel')], [ipBtn(isPinned ? '📌 取消收藏' : '📌 收藏此目录', 'pin_in_dirs', { page: safePage }), ipBtn(incHidden ? '👁️ 隐藏:开' : '🙈 显示隐藏', 'dirs', { page: 0, showHidden: !incHidden }, incHidden ? 'primary' : 'default')]];
  const sections = [
    { divider: false, rows: navRows },
    ...(favSlice.length ? [{ title: '⭐ 收藏目录', divider: true, rows: chunkButtons(favSlice.map((d, i) => ipBtn(`⭐ ${favLbls[i]}`, 'dir_nav', { arg: d }, canonicalizeDirPath(d) === canCwd ? 'primary' : 'default')), 2) }] : []),
    ...(sub.length || pagerRow.length ? [{ title: total > 1 ? `📂 当前子目录（第 ${safePage + 1}/${total} 页）` : '📂 当前子目录', divider: true, rows: [...chunkButtons(sub.map((n) => ipBtn(`📁 ${truncateSafe(n, 14)}`, 'dir_nav', { arg: path.join(cwd, n) })), 3), ...(pagerRow.length ? [pagerRow] : [])] }] : []),
  ];
  return buildSectionedCard({ title: '📁 目录浏览与切换', template: 'blue', markdown: `- **当前目录**：\`${cwd}\`\n- **收藏目录**：${favs.length} 个${isPinned ? '（当前目录已收藏）' : ''}\n${summaryLine}`, sections, footer: '点子目录进入，支持翻页与显示隐藏目录（如 .gemini）；也可发 /dirs -a 或 /cd <关键词>' });
}

const fmtShortTs = (iso) => { if (!iso) return '-'; const d = new Date(iso); return Number.isNaN(d.getTime()) ? String(iso).slice(0, 16) : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };

export function buildOpsCard({ snapshots = [], currentHash = '', runningHash = '', checkResult = null, isRunning = false, confirmSnapshot = null } = {}) {
  const changed = Boolean(currentHash && runningHash && currentHash !== runningHash);
  const lines = [`- **运行中版本**：\`${runningHash ? runningHash.slice(0, 8) : '-'}\``, `- **磁盘代码版本**：\`${currentHash ? currentHash.slice(0, 8) : '-'}\` ${changed ? '（⚠️ 有新改动待重启生效）' : '（✅ 与运行版本一致）'}`, `- **任务状态**：${isRunning ? '⏳ 有任务运行中（重启/回滚前请先中止）' : '🟢 空闲，可安全操作'}`, ...(checkResult ? (checkResult.ok ? [`- **最近体检**：✅ 通过（检查 ${checkResult.checkedFiles.length} 个脚本，耗时 ${checkResult.durationMs}ms）`] : [`- **最近体检**：❌ 发现 ${checkResult.errors.length} 处错误`, ...checkResult.errors.slice(0, 5).map((e) => `  - \`${e.file}\` [${e.stage}]：\`${cleanMd(e.error, 140)}\``)]) : []), '', '**已存档快照（最多 5 个）：**', ...(snapshots.length ? snapshots.slice(0, 5).map((s, i) => `${i + 1}. \`${s.shortHash}\` · ${fmtShortTs(s.createdAt)} · ${s.reason}${s.hash === currentHash ? ' ✅(磁盘当前)' : ''}`) : ['- _（暂无历史快照，点击「📸 保存快照」或重启后自动创建）_'])];
  if (confirmSnapshot) return buildCard({ title: '⚠️ 确认回滚快照', template: 'orange', markdown: [...lines, '', `⚠️ **确认回滚**：将恢复到快照 \`${confirmSnapshot.shortHash}\`（${fmtShortTs(confirmSnapshot.createdAt)}，${confirmSnapshot.reason}）并自动重启守护进程？`].join('\n'), buttonRows: [[ipBtn('⚠️ 确认回滚并重启', 'rollback_exec', { arg: confirmSnapshot.id }, 'danger'), ipBtn('取消', 'ops'), ipBtn('⬅️ 返回面板', 'panel')]], footer: '每次启动自动存档已知可用快照 · 安全重启前自动执行语法与导入预检' });
  const other = snapshots.filter((s) => s.hash !== currentHash);
  const opsRow1 = [ipBtn('♻️ 安全重启', 'safe_restart', {}, changed ? 'primary' : 'default'), ipBtn('🧪 代码体检', 'preflight'), ipBtn('📸 保存快照', 'snapshot')];
  const opsRow2 = [ipBtn('🧹 磁盘瘦身', 'conversations_compact_preview'), ipBtn('🗑️ 清理旧会话', 'conversations_clean_preview'), ipBtn('⬅️ 返回面板', 'panel')];
  const rbBtns = [...(other[0] ? [ipBtn(`⏪ 回滚上一版 (${other[0].shortHash})`, 'rollback_confirm', { arg: other[0].id }, 'danger')] : []), ...other.slice(1, 4).map((s) => ipBtn(`🕰️ ${fmtShortTs(s.createdAt)} (${s.shortHash})`, 'rollback_confirm', { arg: s.id }))];
  const sections = [{ title: '⚙️ 运维操作', divider: true, rows: [opsRow1, opsRow2] }, ...(rbBtns.length ? [{ title: '⏪ 历史快照回滚', divider: true, rows: chunkButtons(rbBtns, 2) }] : [])];
  return buildSectionedCard({ title: '🛡️ 运维与自迭代（重启 / 回滚）', template: checkResult && !checkResult.ok ? 'red' : changed ? 'wathet' : 'blue', markdown: lines.join('\n'), sections, footer: '每次启动自动存档已知可用快照 · 安全重启前自动执行语法与导入预检' });
}

export function buildPluginUpdateCard({ updateInfo = null, isRunning = false, updateResult = null, error = '' } = {}) {
  const info = updateInfo || {}, lines = [
    `- **当前版本**：\`${info.localVersion ? `v${info.localVersion}` : '未知'}${info.localCommit ? ` (${info.localCommit})` : ''}\``,
    `- **安装方式**：${info.installType === 'git' ? `Git 仓库（分支 \`${info.branch || '-'}\`，跟踪 \`${info.upstreamRef || '未配置'}\`）` : '非 Git 安装（压缩包 / 静态目录）'}`,
    info.latestRelease ? `- **最新 Release**：\`${sanitizeForFeishuMarkdown(info.latestRelease.tagName || '')}\`${info.latestRelease.publishedAt ? ` · ${String(info.latestRelease.publishedAt).slice(0, 10)}` : ''}${info.hasNewRelease ? '（🆕 有新版发布）' : '（✅ 已对齐）'}` : info.releaseError ? `- **最新 Release**：⚠️ 查询失败（\`${sanitizeForFeishuMarkdown(info.releaseError)}\`）` : '- **最新 Release**：暂未查询到正式 Release（以远端分支提交为准）',
  ];
  if (info.installType === 'git') {
    if (info.gitFetchError) lines.push(`- **远端同步**：⚠️ \`git fetch\` 失败（\`${sanitizeForFeishuMarkdown(info.gitFetchError)}\`）`);
    else if (!info.upstreamRef) lines.push('- **远端提交**：⚠️ 未检测到上游跟踪分支（`origin/main`）');
    else { const refDesc = [info.remoteVersion && `v${info.remoteVersion}`, info.remoteCommit].filter(Boolean).join(' · '); lines.push(info.behindCount > 0 ? `- **远端提交**：🆕 领先本地 **${info.behindCount}** 个提交${refDesc ? `（\`${refDesc}\`）` : ''}` : `- **远端提交**：✅ 已同步最新${refDesc ? `（\`${refDesc}\`）` : ''}`); if (info.aheadCount > 0) lines.push(`- **本地提交**：⚠️ 存在 **${info.aheadCount}** 个未推送本地提交`); }
    if (info.isDirty) lines.push(`- **工作区状态**：⚠️ 有未提交本地改动${info.dirtyFiles?.length ? `（${info.dirtyFiles.slice(0, 4).map((f) => `\`${f}\``).join('、')}）` : ''}`);
  }
  if (info.incomingCommits?.length) lines.push('', `**待更新提交（最近 ${Math.min(6, info.incomingCommits.length)} 条）：**`, ...info.incomingCommits.slice(0, 6).map((c) => `- \`${c.hash}\` ${sanitizeForFeishuMarkdown(safeSliceUtf16(String(c.subject || ''), 0, 80))}${c.date ? ` (${c.date})` : ''}`), ...(info.behindCount > 6 ? [`- _…共 ${info.behindCount} 个新提交_`] : []));
  if (info.hasNewRelease && info.latestRelease?.bodySummary) lines.push('', '**Release 说明摘要：**', sanitizeForFeishuMarkdown(info.latestRelease.bodySummary));
  if (error) lines.push('', `❌ **操作失败**：${sanitizeForFeishuMarkdown(String(error))}`);
  else if (updateResult && !updateResult.ok && updateResult.error) lines.push('', `❌ **升级未完成**：${sanitizeForFeishuMarkdown(String(updateResult.error))}`);
  else if (info.hasUpdate && !info.canAutoUpdate && info.autoUpdateBlockedReason) lines.push('', `⚠️ **暂不能一键自动升级**：${sanitizeForFeishuMarkdown(info.autoUpdateBlockedReason)}`, info.installType === 'git' ? '- 如需手动升级，请在本机插件目录执行：`git pull --ff-only && node scripts/cli.mjs safe-restart`' : `- 请前往仓库发布页下载最新版：${info.repoUrl || 'https://github.com/handais/antigravity-feishu-remote'}/releases`);
  else if (info.hasUpdate && info.canAutoUpdate) lines.push('', isRunning ? '⏳ **当前有任务运行或排队中**：请等待任务结束或中止后再点击「🚀 一键安全升级」。' : '🛡️ **安全升级流程**：自动备份快照 → `git merge --ff-only` → 必要时安装依赖 → 语法与导入预检（失败自动回滚）→ 安全重启。');
  else if (!info.gitFetchError && !info.releaseError) lines.push('', '✅ **当前已是最新版本，无需升级。**');
  const canUp = Boolean(info.hasUpdate && info.canAutoUpdate), hasErr = Boolean(error || (updateResult && !updateResult.ok));
  const actionRow = [...(canUp ? [ipBtn('🚀 一键安全升级', 'update_exec', {}, 'primary')] : []), ipBtn('🔄 重新检查', 'update_check'), ...(canUp ? [] : [ipBtn('⏪ 快照与回滚', 'ops')])];
  const navRow = [ipBtn('🛠️ 返回设置', 'system_menu'), ipBtn('⬅️ 返回面板', 'panel')];
  return buildCard({ title: hasErr ? '❌ 插件更新失败' : info.hasUpdate ? '⬆️ 发现插件更新' : '✅ 插件已是最新版本', template: hasErr ? 'red' : info.hasUpdate ? (canUp ? 'wathet' : 'orange') : 'green', markdown: lines.join('\n'), buttonRows: [actionRow, navRow], footer: '支持 /update 指令随时检查 · 升级前自动存档快照并在失败时自动回滚' });
}

export function searchDirsFuzzy(query, { config, currentCwd = '', limit = 8 } = {}) {
  const q = String(query || '').trim().toLowerCase(); if (!q) return [];
  const home = os.homedir(), favs = Array.isArray(config?.agy?.favoriteDirs) ? config.agy.favoriteDirs : [];
  const cacheKey = `${home}|${currentCwd}|${config?.agy?.defaultCwd || ''}|${favs.join(',')}`, hit = searchCandidateCache.get(cacheKey);
  let indexed = hit && Date.now() - hit.ts < SEARCH_TTL ? hit.indexed : null;
  if (!indexed) {
    const favSet = new Set(favs.map((d) => path.resolve(d)));
    const rawSet = new Set(), push = (p) => { if (p) { const r = path.resolve(p); if (isExistingDir(r)) rawSet.add(r); } };
    for (const f of favs) push(f); if (config?.agy?.defaultCwd) push(config.agy.defaultCwd);
    if (currentCwd) { push(currentCwd); const rCwd = path.resolve(currentCwd); for (const s of listChildDirsSafe(currentCwd, { skipNames: SKIP_SEARCH_DIRS })) rawSet.add(path.join(rCwd, s)); }
    for (const s of listChildDirsSafe(home, { skipNames: SKIP_SEARCH_DIRS })) rawSet.add(path.join(home, s));
    for (const r of ['Desktop', 'Projects', 'projects', 'Documents', 'Downloads', 'code', 'workspace', 'dev', path.join('Library', 'CloudStorage')]) {
      const root = path.join(home, r); if (!isExistingDir(root)) continue; rawSet.add(root);
      for (const ch of listChildDirsSafe(root, { skipNames: SKIP_SEARCH_DIRS })) { const cp = path.join(root, ch); rawSet.add(cp); for (const g of listChildDirsSafe(cp, { skipNames: SKIP_SEARCH_DIRS })) rawSet.add(path.join(cp, g)); }
    }
    indexed = [...rawSet].map((dir) => ({ dir, baseLow: path.basename(dir).toLowerCase(), dirLow: dir.toLowerCase(), real: null, fav: favSet.has(dir) }));
    if (searchCandidateCache.size > 16) searchCandidateCache.clear(); searchCandidateCache.set(cacheKey, { ts: Date.now(), indexed });
  }
  const scored = [];
  for (let i = 0; i < indexed.length; i += 1) {
    const it = indexed[i], s = it.baseLow === q ? 100 : it.baseLow.startsWith(q) ? 80 : it.baseLow.includes(q) ? 60 : it.dirLow.includes(q) ? 30 : 0;
    if (s > 0) scored.push({ it, score: s + (it.fav ? 10 : 0) });
  }
  scored.sort((a, b) => b.score - a.score || a.it.dir.length - b.it.dir.length);
  const seen = new Set(), out = [];
  for (const s of scored) {
    const real = s.it.real ?? (s.it.real = canonicalizeDirPath(s.it.dir));
    if (!seen.has(real)) { seen.add(real); out.push(s.it.dir); if (out.length >= limit) break; }
  }
  return out;
}

export const buildDirSearchCard = ({ query, matches = [], currentCwd = '' }) => { const home = path.resolve(os.homedir()), rCwd = currentCwd ? path.resolve(currentCwd) : ''; return buildCard({ title: '🔍 匹配到多个目录，请点击切换', template: 'blue', markdown: [`- **搜索关键词**：\`${sanitizeForFeishuMarkdown(query)}\``, `- **匹配目录（前 ${matches.length} 个）**：`, '', ...matches.map((d, i) => `${i + 1}. \`${d}\`${d === rCwd ? ' ✅(当前)' : ''}`)].join('\n'), buttonRows: [...chunkButtons(matches.map((d) => ipBtn(`📂 ${shortDir(d, home)}`, 'cd', { arg: d }, d === rCwd ? 'primary' : 'default')), 2), [ipBtn('📁 切换目录', 'dirs'), ipBtn('⬅️ 返回面板', 'panel')]], footer: '点击按钮直接切换工作目录，也可发 /pin 收藏目录' }); };
export const buildQueuedCard = ({ position, queueId, promptPreview = '', runningPreview = '', isScheduleWait = false }) => buildCard({ title: `📥 已加入任务队列（第 ${position} 位）`, template: 'wathet', markdown: [`- **队列位置**：第 \`${position}\` 位（当前任务完成后将自动开始）`, cleanMd(promptPreview, 80) && `- **排队指令**：\`${cleanMd(promptPreview, 80)}\``, cleanMd(runningPreview, 80) && `- **当前运行**：\`${cleanMd(runningPreview, 80)}\``, isScheduleWait && '', isScheduleWait && '💡 **提示**：当前话题正在等待定时巡检（`schedule`）；如需立刻并行执行新任务，可直接**另开一个新话题楼**发送，不会互相阻塞。'].filter((x) => typeof x === 'string').join('\n'), buttonRows: [[btn('🛑 中止当前并立刻执行', { cmd: 'queue_promote', arg: queueId }, 'danger'), btn('🗑️ 取消排队', { cmd: 'queue_cancel', arg: queueId }), btn('📋 查看队列', { cmd: 'queue_list' })]], footer: '任务排队中 · 支持发多条指令自动接力，也可用 /queue 管理' });
export const buildQueueListCard = ({ running = null, queue = [] }) => buildCard({ title: '📋 任务排队队列', template: queue.length ? 'wathet' : 'blue', markdown: [running ? `- **运行中（${fmtElapsed(Math.round((Date.now() - (running.startedAt || Date.now())) / 1000))}）**：\`${cleanMd(running.promptPreview, 60) || '正在处理'}\`` : '- **运行中**：空闲', '', `**等待队列（共 ${queue.length} 条）：**`, ...(queue.length ? queue.map((it, i) => `${i + 1}. \`${cleanMd(it?.payload?.displayPreview || it?.payload?.text, 50) || '待执行任务'}\``) : ['- _（队列为空）_'])].join('\n'), buttonRows: [...chunkButtons(queue.slice(0, 4).map((it, i) => ipBtn(`🗑️ 取消第${i + 1}条`, 'queue_cancel', { arg: it.id })), 2), [...(running ? [ipBtn('🛑 中止当前任务', 'stop', {}, 'danger')] : []), ...(queue.length ? [ipBtn('🗑️ 清空队列', 'queue_clear', {}, 'danger')] : []), ipBtn('🔄 刷新', 'queue_list'), ipBtn('⬅️ 返回面板', 'panel')]] });
export const buildScopesCard = ({ scopes = [], granted = [], pending = [], applyResult = null } = {}) => { const gSet = new Set(granted.map((s) => s.scopeName)), has = (n) => gSet.has(n) || (n.startsWith('docx:document:') && gSet.has('docx:document')); return buildCard({ title: '🔐 飞书应用权限自检', template: pending.length ? 'orange' : 'green', markdown: [`- **总计已授权权限**：\`${granted.length} / ${scopes.length}\``, `- **待管理员审核权限**：\`${pending.length}\` 项`, '', '**关键能力权限自检：**', ...KEY_APP_SCOPES.map(([n, l]) => `- ${has(n) ? '✅' : '⚠️'} **${l}**（\`${n}\`）`), ...(pending.length ? ['', '**待授权（未生效）列表：**', ...pending.slice(0, 10).map((i) => `- \`${i.scopeName}\` (${i.scopeType})`), ...(pending.length > 10 ? [`- _...其余 ${pending.length - 10} 项_`] : [])] : []), ...(applyResult ? ['', `${applyResult.ok ? '✅ **申请结果**' : `⚠️ **申请返回（code=${applyResult.code ?? '?'}）**`}：${sanitizeForFeishuMarkdown(applyResult.msg)}`] : [])].join('\n'), buttonRows: [[...(pending.length ? [ipBtn('📨 重发管理员审批申请', 'scopes_apply', {}, 'primary')] : []), ipBtn('🔄 刷新权限', 'scopes'), ipBtn('🛠️ 返回设置', 'system_menu'), ipBtn('⬅️ 返回面板', 'panel')]], footer: '新权限需先在 open.feishu.cn 权限管理勾选并创建版本；待审权限可点上方按钮触发审批' }); };
export const buildGitStatusCard = ({ cwd, gitInfo }) => !gitInfo?.isRepo ? buildCard({ title: '🌿 Git 状态', template: 'grey', markdown: `- **当前目录**：\`${cwd}\`\n- **状态**：当前目录不是 Git 仓库（\`${sanitizeForFeishuMarkdown(gitInfo?.error || 'not a git repository')}\`）`, buttonRows: [[ipBtn('📁 切换目录', 'dirs'), ipBtn('⬅️ 返回面板', 'panel')]] }) : (() => { const st = Array.isArray(gitInfo.statusLines) ? gitInfo.statusLines : [], cm = Array.isArray(gitInfo.commits) ? gitInfo.commits : []; return buildCard({ title: '🌿 Git 仓库状态', template: st.length ? 'wathet' : 'green', markdown: [`- **当前目录**：\`${cwd}\``, `- **当前分支**：\`${sanitizeForFeishuMarkdown(gitInfo.branch || 'HEAD')}\``, `- **工作区变更**：${st.length ? `${st.length} 个文件` : '✅ 干净（无未提交改动）'}`, ...(st.length ? ['', '```text', `${st.slice(0, 20).join('\n')}${st.length > 20 ? `\n...其余 ${st.length - 20} 条` : ''}`, '```'] : []), ...(cm.length ? ['', '**最近 5 条提交：**', '```text', cm.join('\n'), '```'] : [])].join('\n'), buttonRows: [[ipBtn('🔄 刷新 Git', 'git', {}, 'primary'), ipBtn('📁 切换目录', 'dirs'), ipBtn('⬅️ 返回面板', 'panel')]], footer: '零延迟本地查询（不消耗模型额度）' }); })();
export const buildEffortCard = (cur = '') => buildCard({ title: '🎛️ 推理强度设置 (Reasoning Effort)', template: 'blue', markdown: `- **当前强度**：\`${cur || 'default (随 CLI 配置)'}\`\n\n简单查找可用 \`none\` / \`low\` 提速；日常均衡用 \`medium\`；复杂架构改造或定位疑难 bug 可调为 \`high\` / \`xhigh\` / \`max\`。`, buttonRows: [[ipBtn('default (随 CLI)', 'effort', { arg: 'default' }, !cur ? 'primary' : 'default'), ipBtn('🧠 切换模型', 'models')], ...chunkButtons([['none', '💨 none (关闭思考)'], ['low', '⚡ low (极速)'], ['medium', '⚖️ medium (均衡)'], ['high', '🧠 high (深入)'], ['xhigh', '🔥 xhigh (深度)'], ['max', '🚀 max (极限)']].map(([id, l]) => ipBtn(l, 'effort', { arg: id }, cur === id ? 'primary' : 'default')), 2), [ipBtn('⬅️ 返回面板', 'panel')]], footer: '也可在聊天发送 /effort <none|low|medium|high|xhigh|max|default>' });

const agoCompact = (ms) => formatRelativeTime(ms, { compact: true });
export function buildDesktopSessionsCard({ items = [], query = '', filter = 'all', currentConvId = '', pendingHandoffId = '' } = {}) {
  const sq = String(query || '').trim(), vis = items.slice(0, 8), lines = sq ? [`🔍 搜索关键词：\`${sq}\`（命中 ${items.length} 条）`, ''] : [];
  if (!vis.length) lines.push(sq ? '未在本地电脑端历史对话中找到匹配记录。可尝试换个关键词或切换筛选范围。' : '暂未扫描到电脑端历史对话记录。');
  else { vis.forEach((it, i) => lines.push(`${i + 1}. **${cleanMd(it.title || '(无标题)', 40)}**${it.id === currentConvId ? ' **✅当前**' : it.id === pendingHandoffId ? ' **🔗待注入**' : ''}`, `   ${it.source === 'cli' ? '⌨️ CLI' : '🖥️ 桌面'} · ${it.running ? '🟡 运行中' : '⚪ 空闲'} · ${it.takeoverMode === 'native' ? '原生直连' : '摘要接管'} · \`${it.workspace ? path.basename(it.workspace) : '无目录'}\` · ${it.stepCount || 0}步 · ${agoCompact(it.lastModifiedMs)}`)); lines.push('', '点击下方编号按钮预览最近对话并选择接管方式，或发送 `/desktop <关键词>` 搜索。'); }
  const fBtn = (l, f) => ipBtn(l, 'desktop_list', { filter: f, query: sq }, filter === f ? 'primary' : 'default');
  return buildCard({ title: '💻 电脑端历史对话', template: vis.some((i) => i.running) ? 'orange' : 'blue', markdown: lines.join('\n'), buttonRows: [[ipBtn('📱 飞书会话', 'sessions'), fBtn('💻 全部电脑', 'all'), fBtn('⚡ 运行中', 'running')], [fBtn('🖥️ 桌面 App', 'desktop'), fBtn('⌨️ CLI', 'cli'), ipBtn('🔄 刷新扫描', 'desktop_list', { filter, query: sq })], ...chunkButtons(vis.map((it, i) => ipBtn(`${i + 1}. ${truncateSafe((it.title || it.id.slice(0, 8)).replace(/\s+/g, ' ').trim(), 12)}`, 'desktop_preview', { arg: it.id, filter, query: sq }, it.id === currentConvId ? 'primary' : 'default')), 2), [ipBtn('⬅️ 返回面板', 'panel')]], footer: 'CLI 对话支持 --conversation 原生直连；桌面 App 对话自动通过只读摘要无损接力' });
}
export function buildDesktopSessionPreviewCard(detail, { filter = 'all', query = '' } = {}) {
  const sq = String(query || '').trim(), turns = Array.isArray(detail?.turns) ? detail.turns : [];
  const lines = [`### ${sanitizeForFeishuMarkdown(detail?.title || '(无标题对话)')}`, `- **来源**：${detail?.sourceLabel || '电脑端'}（${detail?.running ? '🟡 运行中' : '⚪ 空闲'}）`, `- **接管模式**：${detail?.takeoverMode === 'native' ? '✅ **原生直连**（直接续接 CLI 会话历史，保留完整轨迹）' : '🔄 **只读摘要接管**（桌面端独立存储，自动切目录并在下条消息注入最近对话上下文）'}`, `- **工作目录**：\`${detail?.workspace || '(未记录，将沿用当前目录)'}\``, `- **累计步数**：\`${detail?.stepCount || 0}\` 步 · **最近更新**：${agoCompact(detail?.lastModifiedMs)}`, `- **会话 ID**：\`${detail?.id || ''}\``, ...(detail?.running ? ['> ⚠️ 该会话在扫描时显示为运行中，接管或操作文件前建议先检查目录变更状态。'] : []), ...(turns.length ? ['', '**最近对话摘要：**', ...turns.slice(-4).map((t) => `- **${t.role === 'user' ? '👤 用户' : '🤖 助手'}**：${cleanMd(t.text, 180)}${String(t.text || '').length > 180 ? '...' : ''}`)] : detail?.preview ? ['', `**预览**：${cleanMd(detail.preview, 260)}`] : ['', '_暂未提取到对话正文，将仅使用标题与工作目录接管。_'])];
  return buildCard({ title: '🔍 电脑端对话详情预览', template: detail?.running ? 'orange' : 'blue', markdown: lines.join('\n'), buttonRows: [[btn('🧵 新开话题接管', { cmd: 'takeover_new_topic', arg: detail.id, summarize: false }, 'primary'), ipBtn('📱 当前对话接管', 'desktop_takeover', { arg: detail.id, summarize: false }), btn('👀 接管并总结', { cmd: 'desktop_takeover', arg: detail.id, summarize: true, inplace: false })], [...(detail?.lastAssistantReply ? [btn('📄 查看最新回复', { cmd: 'desktop_last_reply', arg: detail.id })] : []), ipBtn('⬅️ 返回列表', 'desktop_list', { filter, query: sq }), ipBtn('⚙️ 控制面板', 'panel')]], footer: '「新开话题接管」彻底隔离上下文 · 「当前对话接管」适合临时追问' });
}
export function buildNotifyCard({ config } = {}) {
  const { notifyMode: m, idleSeconds, awayMin } = getModeAndNotifyView(null, config);
  const desc = m === 'on' ? '🔔 **始终提醒（`on`）** — 桌面端每次任务完成都会推飞书卡片' : m === 'away' ? `🧠 **仅离开电脑时提醒（\`away\`）** — 键鼠空闲超过 **${awayMin} 分钟**（\`${idleSeconds}s\`）才推飞书，在电脑前操作时自动静音` : '🔕 **已关闭（`off`）** — 不再推送桌面端完成通知（飞书远程发起的任务正常流式回复）';
  return buildSectionedCard({
    title: '🔔 桌面端完成提醒设置', template: m === 'off' ? 'grey' : m === 'away' ? 'wathet' : 'blue',
    markdown: `- **当前模式**：${desc}\n\n**说明**：\`away\` 模式通过系统键鼠空闲时长（macOS \`HIDIdleTime\`）判断你是否在电脑前；切换后立即生效，无需重启守护进程。`,
    sections: [
      { title: '🔔 提醒模式', divider: true, rows: [[['🔔 始终提醒', 'on'], ['🧠 仅离开电脑时', 'away'], ['🔕 关闭提醒', 'off']].map(([l, a]) => ipBtn(l, 'notify_mode', { arg: a }, m === a ? 'primary' : 'default'))] },
      { title: '⏱️ 离开空闲阈值（仅 away 模式生效）', divider: true, rows: [[['⏱️ 1 分钟', '60'], ['⏱️ 2 分钟', '120'], ['⏱️ 5 分钟', '300']].map(([l, a]) => ipBtn(l, 'notify_idle', { arg: a }, m === 'away' && idleSeconds === Number(a) ? 'primary' : 'default'))] },
      { divider: true, rows: [[ipBtn('🛠️ 返回设置', 'system_menu'), ipBtn('⬅️ 返回面板', 'panel')]] },
    ],
    footer: '也可在聊天发送 /notify <on|away|off> 或 /mute',
  });
}
export function buildTimeoutCard({ chatState = null, config = {} } = {}) {
  const { effectiveSec: eff, hasOverride: ov, effectiveLabel: effL, globalLabel: globL } = resolveTimeoutDisplay(chatState, config);
  const gBtns = [['30 分钟', '30m', 1800], ['60 分钟', '60m', 3600], ['2 小时', '2h', 7200], ['4 小时', '4h', 14400], ['♾️ 不限时', '0', 0]].map(([l, arg, s]) => ipBtn(l, 'timeout_set', { arg, scope: 'global' }, !ov && eff === s ? 'primary' : 'default'));
  const cRow = [...[['⏱️ 本会话 30m', '30m', 1800], ['⏱️ 本会话 2h', '2h', 7200], ['♾️ 本会话不限时', '0', 0]].map(([l, arg, s]) => ipBtn(l, 'timeout_set', { arg, scope: 'chat' }, ov && eff === s ? 'primary' : 'default')), ...(ov ? [ipBtn('↩️ 跟随全局默认', 'timeout_clear_override')] : [])];
  return buildSectionedCard({ title: '⏱️ 单轮任务超时设置', template: eff === 0 ? 'wathet' : 'blue', markdown: `- **当前生效**：\`${effL}\`${ov ? '（本会话单独覆盖）' : '（跟随全局默认）'}\n- **全局默认**：\`${globL}\`\n\n超过 10 分钟的长任务会自动切为全卡节流刷新；设为不限时后可随时点「🛑 立即中止」或发 \`/stop\` 结束。`, sections: [{ title: '🌍 设为全局默认（本会话立即生效）', divider: true, rows: [gBtns.slice(0, 3), gBtns.slice(3)] }, { title: '💬 仅当前会话覆盖', divider: true, rows: [cRow] }, { divider: true, rows: [[ipBtn('🛠️ 返回设置', 'system_menu'), ipBtn('⬅️ 返回面板', 'panel')]] }], footer: '自定义时长可发送 /timeout 90m、/timeout 3h 或 /timeout 0（不限时）' });
}
export function buildTasksCard({ items = [], filter = 'open', authStatus = null, error = '' } = {}) {
  const sf = ['open', 'done', 'all'].includes(filter) ? filter : 'open';
  if (!authStatus?.authorized || /FEISHU_USER_AUTH_REQUIRED|尚未完成飞书用户授权|授权已过期|缺少 refresh_token/i.test(String(error || ''))) {
    return buildCard({ title: '✅ 飞书任务中心（待授权）', template: 'orange', markdown: `- **当前状态**：🔒 尚未完成飞书用户 OAuth 授权（或授权已过期）${error ? `\n- **详细信息**：\`${sanitizeForFeishuMarkdown(safeSliceUtf16(String(error), 0, 220))}\`` : ''}\n\n**一次性授权步骤（3 步）：**\n1. 飞书开放平台 → **安全设置 → 重定向 URL**：添加 \`http://127.0.0.1:18923/callback\`\n2. 飞书开放平台 → **权限管理** 开通权限：\`offline_access\`、\`task:task:read\`、\`task:task:write\`、\`task:tasklist:read\` 并发布新版本\n3. 在本机终端运行一次（会自动启动本机回调服务并弹出带 state 校验的安全授权页）：\n\`\`\`bash\nnode ${path.join(getPluginRoot(), 'scripts', 'cli.mjs')} auth\n\`\`\``, buttonRows: [[ipBtn('🔄 重新检查', 'tasks', { filter: sf }, 'primary'), ipBtn('🔐 权限自检', 'scopes'), ipBtn('⬅️ 返回面板', 'panel')]], footer: '授权凭证以本地受保护存储存于 ~/.config/antigravity-feishu/user-auth.json（0600），支持自动刷新续期' });
  }
  const vis = Array.isArray(items) ? items.slice(0, 10) : [], fTitle = sf === 'open' ? '未完成' : sf === 'done' ? '已完成' : '全部';
  const lines = [`- **视图**：\`${fTitle}\`（展示 ${vis.length}${Array.isArray(items) && items.length > vis.length ? ` / ${items.length}` : ''} 条）`, ...(error ? [`- **接口提示**：\`${sanitizeForFeishuMarkdown(safeSliceUtf16(String(error), 0, 200))}\``] : []), '', ...(vis.length ? vis.flatMap((it, i) => [`${i + 1}. ${it.completed ? '✅' : '⬜'} **${cleanMd(it.summary || '(无标题任务)')}**${it.dueText ? ` · ⏰ \`${it.dueText}\`` : ''}${it.guid ? ` \`${it.guid.slice(0, 8)}\`` : ''}`, ...(it.description ? [`   > ${sanitizeForFeishuMarkdown(truncateSafe(String(it.description).replace(/\s+/g, ' ').trim(), 59))}`] : [])]) : ['_（当前视图下暂无任务）_'])];
  const actBtns = vis.slice(0, 6).flatMap((it, i) => (it.guid ? [btn(`🤖 执行 #${i + 1}`, { cmd: 'task_run', arg: it.guid }, 'primary'), ipBtn(it.completed ? `↩️ 重开 #${i + 1}` : `✅ 完成 #${i + 1}`, 'task_toggle', { arg: it.guid, done: !it.completed, filter: sf })] : []));
  return buildCard({ title: `✅ 飞书任务中心（${fTitle}）`, template: error ? 'orange' : 'blue', markdown: lines.join('\n'), buttonRows: [[ipBtn('📋 未完成', 'tasks', { filter: 'open' }, sf === 'open' ? 'primary' : 'default'), ipBtn('✅ 已完成', 'tasks', { filter: 'done' }, sf === 'done' ? 'primary' : 'default'), ipBtn('📑 全部', 'tasks', { filter: 'all' }, sf === 'all' ? 'primary' : 'default')], ...chunkButtons(actBtns, 2), [ipBtn('🔄 刷新', 'tasks', { filter: sf }), ipBtn('⬅️ 返回面板', 'panel')]], footer: '支持 /tasks add 标题 | 说明 新建待办；直接发或引用任务卡片也可触发执行' });
}
export function buildUsageCard({ snapshot = null, currentModel = '', fromCache = false, stale = false, error = '', now = Date.now() } = {}) {
  if (!snapshot) return buildCard({ title: '❌ 查询账户额度失败', template: 'red', markdown: `错误信息：\`${sanitizeForFeishuMarkdown(error || '未知错误')}\`\n\n可能原因：网络连接瞬时波动或代理不可达，可点击下方「🔄 重试查询」。`, buttonRows: [[ipBtn('🔄 重试查询', 'usage', { arg: 'refresh' }, 'primary'), ipBtn('⬅️ 返回面板', 'panel')]] });
  const ag = resolveUsageGroupForModel(snapshot, currentModel), activeB = (ag?.buckets || []).filter((b) => !b.resetAtMs || b.resetAtMs > now), minFrac = activeB.length ? Math.min(...activeB.map((b) => b.remainingFraction)) : 1;
  const tpl = minFrac <= DEFAULT_CRITICAL_QUOTA_THRESHOLD ? 'red' : (minFrac <= DEFAULT_LOW_QUOTA_THRESHOLD || stale) ? 'orange' : 'blue', ageMin = Math.floor((snapshot.fetchedAt ? Math.max(0, now - Number(snapshot.fetchedAt)) : 0) / 60_000);
  const lines = [...(stale && error ? [`> ⚠️ 实时刷新失败（${sanitizeForFeishuMarkdown(error)}），以下展示缓存数据`, ''] : []), `- **当前模型**：\`${currentModel || 'default (随 CLI 配置)'}\`${ag ? `（归属 **${ag.name}**）` : ''}`, ...(snapshot.groups || []).flatMap((g) => ['', `**${g.name}**${ag && g.key === ag.key ? '（当前使用）' : ''}`, ...(g.buckets || []).map((b) => { const lbl = b.window === '5h' ? '5 小时余量' : b.window === 'weekly' ? '每周余量' : b.name, rst = Boolean(b.resetAtMs && b.resetAtMs <= now), bd = !rst && b.remainingFraction <= DEFAULT_CRITICAL_QUOTA_THRESHOLD ? ' 🚨' : !rst && b.remainingFraction <= DEFAULT_LOW_QUOTA_THRESHOLD ? ' ⚠️' : '', cd = formatResetCountdown(b.resetAtMs, now); return `- ${lbl}：\`${formatQuotaBar(b.remainingFraction)}\` **${b.remainingPercent}%**${bd}${cd ? ` · ${cd}` : b.remainingPercent >= 100 ? ' · 满额' : ''}`; })])];
  return buildCard({ title: '📊 Antigravity 账户额度', template: tpl, markdown: lines.join('\n'), buttonRows: [[ipBtn('🔄 刷新额度', 'usage', { arg: 'refresh' }, 'primary'), ipBtn('🧠 切换模型', 'models'), ipBtn('⬅️ 返回面板', 'panel')]], footer: `更新于 ${ageMin < 1 ? '刚刚' : `${ageMin} 分钟前`}${fromCache ? '（缓存）' : '（实时）'} · 页脚仅在当前分组余量 ≤ 20% 时自动预警` });
}
const fmtElapsed = formatCompactDuration;
export function buildRunningTasksCard({ items = [], currentRunKey = '', maxConcurrent = 4, totalQueued = 0 } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return buildCard({ title: '📡 运行中与后台任务（0）', template: 'green', markdown: '当前没有正在执行或后台保活的任务。', buttonRows: [[ipBtn('🔄 刷新', 'running_list'), ipBtn('⬅️ 返回面板', 'panel')]], footer: '零延迟本地状态自检（不消耗模型额度）' });
  const active = list.filter((i) => i.isActiveRun || i.isAsyncActive).length, parked = list.filter((i) => i.isParked).length;
  const lines = [`全局并行：\`${active}/${maxConcurrent}\` · 后台保活：\`${parked}\` · 排队：\`${totalQueued}\``, ...list.slice(0, 8).flatMap((it, i) => ['', `**${i + 1}. \`${it.cwd ? path.basename(it.cwd) || it.cwd : '-'}\`${currentRunKey && it.runKey === currentRunKey ? '（当前聊天）' : ''}**（会话 \`${it.conversationId ? it.conversationId.slice(0, 8) : '-'}\`${it.pid ? ` · PID \`${it.pid}\`` : ''}）`, `- 状态：${it.statusLabel} · 已运行 \`${fmtElapsed(it.elapsedSec)}\``, ...(it.stepSummary ? [`- 进度：${sanitizeForFeishuMarkdown(it.stepSummary)}`] : []), ...(Number(it.contextTokens || 0) >= 200_000 ? [`- 上下文：📦 \`${(it.contextTokens / 1000).toFixed(0)}k\`（建议结束后 \`/compact\`）`] : []), ...(it.promptPreview ? [`- 任务：${sanitizeForFeishuMarkdown(it.promptPreview)}`] : [])]), ...(list.length > 8 ? ['', `_仅展示前 8 项，共 ${list.length} 项_`] : [])];
  const qBtns = list.slice(0, 6).flatMap((it, i) => (it.isActiveRun && !it.isAborting ? [ipBtn(`🛑 中止 #${i + 1}`, 'stop_run', { arg: it.runKey }, 'danger')] : it.isParked && !it.isActiveRun ? [ipBtn(`🔌 释放 #${i + 1}`, 'release_run', { arg: it.runKey })] : []));
  return buildCard({ title: `📡 运行中与后台任务（${list.length}）`, template: list.some((i) => i.suspectedStuck) ? 'orange' : 'blue', markdown: lines.join('\n'), buttonRows: [...chunkButtons(qBtns, 3), [ipBtn('🔄 刷新状态', 'running_list', {}, 'primary'), ipBtn('⬅️ 返回面板', 'panel')]], footer: '零延迟本地状态自检（不消耗模型额度）' });
}
