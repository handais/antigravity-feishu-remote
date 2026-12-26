import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfigDir } from './config.mjs';
import { expandHomePath, setBounded } from './io-utils.mjs';

const SAFE_ENV = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist']);
const SENSITIVE_EXACT_BASES = new Set(['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'id_rsa.ppk', 'id_ed25519.ppk', 'id_ecdsa.ppk', 'id_dsa.ppk', 'user-auth.json', 'credentials.json', 'application_default_credentials.json']);
const SENSITIVE_PATH_BASES = new Set(['.git-credentials', '.bash_history', '.zsh_history', '.sh_history', '.node_repl_history', '.python_history', '.npmrc', '.netrc', '.pypirc']);
const SENSITIVE_EXTS = new Set(['pem', 'key', 'p12', 'pfx', 'jks', 'keystore', 'p8', 'kdbx']);
const SENSITIVE_SECRET_CFG_RE = /^secrets?\.(?:ya?ml|toml|ini|json)$/;
const SENSITIVE_DIR_RE = /\/(?:\.ssh|\.aws|\.gnupg|\.config\/gcloud|library\/keychains|(?:\.config\/)?antigravity-feishu)\//;
const SAFE_GEMINI_ARTIFACT_RE = /\/\.gemini\/antigravity(?:-cli)?\/brain\/[^/.][^/]*\/([^/.][^/]*)$/;
const SAFE_GEMINI_ARTIFACT_EXT_RE = /\.(?:md|markdown|txt|png|jpe?g|webp|gif|svg|pdf|docx?|xlsx?|pptx?|csv|tsv|html?)$/i;
const isSafeGeminiArtifact = (norm) => { const m = norm.match(SAFE_GEMINI_ARTIFACT_RE); return Boolean(m && SAFE_GEMINI_ARTIFACT_EXT_RE.test(m[1])); };
const DIFF_HDR_QUOTED_B_RE = /^diff --git (?:"a\/((?:[^"\\]|\\.)+)"|a\/(.+)) "b\/((?:[^"\\]|\\.)+)"$/;
const DIFF_HDR_QUOTED_A_RE = /^diff --git "a\/((?:[^"\\]|\\.)+)" b\/(.+)$/;
const WIN_DRIVE_RE = /^[a-zA-Z]:/;
// Sound sufficient-condition regex for a guaranteed non-sensitive simple filename (disjoint from isBaseSensitive)
const SAFE_FNAME_SRC = '[A-HJ-RT-Za-hj-rt-z0-9_-][A-Za-z0-9_-]*(?:(?:\\.[A-Za-z0-9_-]+)*\\.[A-IL-OQ-Za-il-oq-z0-9_-][A-Za-z0-9_-]*)?';
const SIMPLE_REL_DIR_RE = /^(?:[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*)?$/;
const DIR_FAST_BAD_RE_CACHE = new Map();
const SETTLE_MS = 50;
const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
const DIR_SYMLINK_CACHE = new Map();
const DIR_REAL_CACHE = new Map();
const UNKNOWN_SYMLINKS = Symbol('unknownSymlinks');

let cachedCfgDir = { raw: null, norm: '', rawNorm: '', exists: false, watchParent: '', parentMtimeMs: -1, parentCtimeMs: -1 };
let cachedBaseInfo = { raw: null, resolvedBase: '', basePrefix: '', baseNorm: '', baseNormPrefix: '' };
const stripTrailingSlash = (s) => (s.endsWith('/') ? s.slice(0, -1) : s);
const toPosixLower = (p) => {
  const s = String(p || '');
  if (!s) return '';
  return (s.includes('\\') || s.includes('..') || s.includes('//') || s.includes('/./')) ? path.normalize(s).replace(/\\/g, '/').toLowerCase() : s.toLowerCase();
};

function matchesCfgPrefix(norm, cfgObj) {
  if (!norm || !cfgObj) return false;
  if (cfgObj.norm && (norm === cfgObj.norm || norm.startsWith(`${cfgObj.norm}/`))) return true;
  if (cfgObj.rawNorm && cfgObj.rawNorm !== cfgObj.norm && (norm === cfgObj.rawNorm || norm.startsWith(`${cfgObj.rawNorm}/`))) return true;
  return false;
}

function dirOverlapsCfg(dirNorm, withSlash, cfgObj) {
  if (!cfgObj) return false;
  for (const c of cfgObj.rawNorm && cfgObj.rawNorm !== cfgObj.norm ? [cfgObj.norm, cfgObj.rawNorm] : [cfgObj.norm]) {
    if (c && (dirNorm === c || dirNorm.startsWith(`${c}/`) || c.startsWith(withSlash))) return true;
  }
  return false;
}

function getCfgDirNorm() {
  const raw = getConfigDir();
  if (cachedCfgDir.raw === raw) {
    if (cachedCfgDir.exists) return cachedCfgDir;
    if (cachedCfgDir.watchParent) {
      const pst = fs.lstatSync(cachedCfgDir.watchParent, { throwIfNoEntry: false });
      if (pst && pst.mtimeMs === cachedCfgDir.parentMtimeMs && pst.ctimeMs === cachedCfgDir.parentCtimeMs) return cachedCfgDir;
    }
  }
  let norm = '', rawNorm = '', exists = false, watchParent = '', parentMtimeMs = -1, parentCtimeMs = -1;
  try {
    const res = path.resolve(raw);
    rawNorm = toPosixLower(res);
    const info = resolveDirInfo(res, null);
    exists = info.exists;
    norm = info.real || rawNorm;
    if (!exists) {
      let cur = path.dirname(res);
      while (cur && cur !== path.dirname(cur)) {
        const pst = fs.lstatSync(cur, { throwIfNoEntry: false });
        if (pst) { watchParent = cur; parentMtimeMs = pst.mtimeMs; parentCtimeMs = pst.ctimeMs; break; }
        cur = path.dirname(cur);
      }
    }
  } catch {
    norm = rawNorm = toPosixLower(raw);
  }
  cachedCfgDir = { raw, norm, rawNorm, exists, watchParent, parentMtimeMs, parentCtimeMs };
  return cachedCfgDir;
}

function isBaseSensitive(base, hasSlash) {
  if (!base) return false;
  if (base === '.env' || (base.startsWith('.env.') && !SAFE_ENV.has(base))) return true;
  if (SENSITIVE_EXACT_BASES.has(base) || (hasSlash && SENSITIVE_PATH_BASES.has(base))) return true;
  const dot = base.lastIndexOf('.');
  if (dot >= 0 && SENSITIVE_EXTS.has(base.slice(dot + 1))) return true;
  if (base.endsWith('.json') && base.includes('secret')) return true;
  if (base.startsWith('secret') && SENSITIVE_SECRET_CFG_RE.test(base)) return true;
  return false;
}

function dirNeedsFullCheck(dirNorm, cfgObj) {
  if (!dirNorm) return true;
  const withSlash = `${dirNorm}/`;
  if (withSlash.includes('/.gemini/') || SENSITIVE_DIR_RE.test(withSlash)) return true;
  if (dirNorm.endsWith('/.docker') || dirNorm.endsWith('/.kube')) return true;
  if (dirOverlapsCfg(dirNorm, withSlash, cfgObj)) return true;
  return false;
}

function resolveDirInfo(dir, memo, cfgObj = null, depth = 0, nowMs = 0) {
  if (memo?.has(dir)) {
    const hit = memo.get(dir);
    if (cfgObj !== null && hit.realNeedsFull === undefined) hit.realNeedsFull = hit.loop || dirNeedsFullCheck(hit.real, cfgObj);
    return hit;
  }
  if (depth >= 16) return { exists: false, real: '', loop: true, realNeedsFull: true };
  let info = null;
  let lst = null;
  let lstatErr = null;
  try { lst = fs.lstatSync(dir, { throwIfNoEntry: false }); } catch (e) { lstatErr = e; }
  if (lstatErr?.code === 'ELOOP') {
    info = { exists: false, real: '', loop: true };
  } else if (!lst) {
    const parent = path.dirname(dir);
    if (!parent || parent === dir) info = { exists: false, real: '', loop: false };
    else {
      const p = resolveDirInfo(parent, memo, cfgObj, depth + 1, nowMs);
      info = { exists: false, real: p.real ? `${stripTrailingSlash(p.real)}/${path.basename(dir).toLowerCase()}` : '', loop: Boolean(p.loop) };
    }
  } else if (lst.isDirectory()) {
    const settled = nowMs > 0 && nowMs - lst.mtimeMs > SETTLE_MS;
    const hit = settled ? DIR_REAL_CACHE.get(dir) : null;
    if (hit && hit.ino === lst.ino && hit.mtimeMs === lst.mtimeMs && hit.ctimeMs === lst.ctimeMs) {
      info = { exists: true, real: hit.real, loop: false, st: lst };
    } else {
      try {
        const real = toPosixLower(fs.realpathSync(dir));
        info = { exists: true, real, loop: false, st: lst };
        if (settled) setBounded(DIR_REAL_CACHE, dir, { ino: lst.ino, mtimeMs: lst.mtimeMs, ctimeMs: lst.ctimeMs, real }, 256);
      } catch (err) {
        info = { exists: false, real: '', loop: err?.code === 'ELOOP' };
      }
    }
  } else if (lst.isSymbolicLink()) {
    try {
      info = { exists: true, real: toPosixLower(fs.realpathSync(dir)), loop: false };
    } catch (err) {
      if (err?.code === 'ELOOP') {
        info = { exists: false, real: '', loop: true };
      } else {
        // Dangling directory symlink or multi-hop symlink chain (F-CE7)
        let cur = dir, loop = false, resolvedReal = '', resolvedExists = false;
        const seen = new Set([cur]);
        for (let hop = 0; hop < 16; hop += 1) {
          let target;
          try { target = fs.readlinkSync(cur); } catch { break; }
          const next = path.resolve(path.dirname(cur), target);
          try {
            resolvedReal = toPosixLower(fs.realpathSync(next));
            resolvedExists = true;
            cur = '';
            break;
          } catch (e2) {
            if (e2?.code === 'ELOOP' || seen.has(next)) { loop = true; cur = ''; break; }
            seen.add(next);
            let nst = null;
            try { nst = fs.lstatSync(next, { throwIfNoEntry: false }); } catch {}
            if (nst && nst.isSymbolicLink()) { cur = next; continue; }
            const p = resolveDirInfo(path.dirname(next), memo, cfgObj, depth + 1, nowMs);
            if (p.loop) loop = true;
            else resolvedReal = p.real ? `${stripTrailingSlash(p.real)}/${path.basename(next).toLowerCase()}` : toPosixLower(next);
            cur = '';
            break;
          }
        }
        if (cur) loop = true;
        info = { exists: resolvedExists, real: resolvedReal, loop };
      }
    }
  } else {
    try { info = { exists: true, real: toPosixLower(fs.realpathSync(dir)), loop: false }; }
    catch (err) { info = { exists: false, real: '', loop: err?.code === 'ELOOP' }; }
  }
  if (cfgObj !== null) info.realNeedsFull = info.loop || dirNeedsFullCheck(info.real, cfgObj);
  memo?.set(dir, info);
  return info;
}

function isSymlinkTargetSensitive(startPath, memo, cfgObj) {
  let cur = startPath;
  const seen = new Set([cur]);
  for (let depth = 0; depth < 16; depth += 1) {
    try {
      const real = toPosixLower(fs.realpathSync(cur));
      return Boolean(real && isNormSensitive(real, cfgObj));
    } catch (err) {
      if (err?.code === 'ELOOP') return true;
      let link;
      try { link = fs.readlinkSync(cur); } catch {
        const dInfo = resolveDirInfo(path.dirname(cur), memo);
        if (dInfo.loop) return true;
        const norm = dInfo.real ? `${stripTrailingSlash(dInfo.real)}/${path.basename(cur).toLowerCase()}` : toPosixLower(cur);
        return Boolean(norm && isNormSensitive(norm, cfgObj));
      }
      cur = path.resolve(path.dirname(cur), link);
      if (seen.has(cur)) return true;
      seen.add(cur);
      if (isNormSensitive(toPosixLower(cur), cfgObj)) return true;
    }
  }
  return true; // fail-closed on symlink loops > 16 hops
}

function resolveNormalizedPath(expanded, memo = null) {
  if (memo?.has(expanded)) {
    const v = memo.get(expanded);
    if (v && typeof v === 'object' && 'norm' in v) return v;
    return { norm: typeof v === 'string' ? v : v.real, loop: Boolean(v?.loop) };
  }
  const dInfo = resolveDirInfo(path.dirname(expanded), memo), baseLow = path.basename(expanded).toLowerCase();
  if (dInfo.loop) {
    const res = { norm: '', loop: true };
    memo?.set(expanded, res);
    return res;
  }
  let norm = dInfo.real ? `${stripTrailingSlash(dInfo.real)}/${baseLow}` : '', loop = false;
  if (dInfo.exists) {
    try {
      const lst = fs.lstatSync(expanded, { throwIfNoEntry: false });
      if (lst && lst.isSymbolicLink()) {
        try { norm = toPosixLower(fs.realpathSync(expanded)); }
        catch (err) {
          if (err?.code === 'ELOOP') { loop = true; }
          else {
            let cur = expanded;
            const seen = new Set([cur]);
            for (let depth = 0; depth < 16; depth += 1) {
              let link;
              try { link = fs.readlinkSync(cur); } catch { break; }
              cur = path.resolve(path.dirname(cur), link);
              if (seen.has(cur)) { loop = true; cur = ''; break; }
              seen.add(cur);
              try { norm = toPosixLower(fs.realpathSync(cur)); cur = ''; break; }
              catch (e2) { if (e2?.code === 'ELOOP') { loop = true; cur = ''; break; } }
            }
            if (cur) {
              const td = resolveDirInfo(path.dirname(cur), memo);
              if (td.loop) loop = true;
              else norm = td.real ? `${stripTrailingSlash(td.real)}/${path.basename(cur).toLowerCase()}` : toPosixLower(cur);
            }
          }
        }
      }
    } catch {}
  }
  const res = { norm, loop };
  memo?.set(expanded, res);
  return res;
}

function isNormSensitive(norm, cfgObj) {
  if (!norm) return false;
  const slash = norm.lastIndexOf('/'), base = slash >= 0 ? norm.slice(slash + 1) : norm;
  if (isBaseSensitive(base, slash >= 0)) return true;
  if (slash >= 0) {
    const dirNorm = norm.slice(0, slash);
    if ((base === 'config.json' && dirNorm.endsWith('/.docker')) || (base === 'config' && dirNorm.endsWith('/.kube'))) return true;
    if (SENSITIVE_DIR_RE.test(norm)) return true;
  }
  if (norm.includes('/.gemini/') && !isSafeGeminiArtifact(norm)) return true;
  if (matchesCfgPrefix(norm, cfgObj)) return true;
  return false;
}

export function isSensitiveFilePath(filePath, { realpathMemo = null, baseCwd = '', _cfgObj = null } = {}) {
  const raw = String(filePath || '').trim();
  if (!raw) return false;
  const cfgObj = _cfgObj ?? getCfgDirNorm();
  // Windows drive-letter & drive-relative paths (B02: C:.env, D:.env.local, C:~/.ssh/id_rsa, C:\Users\alice\.ssh\id_rsa)
  if (WIN_DRIVE_RE.test(raw)) {
    const rest = raw.slice(2).replace(/\\/g, '/');
    if (rest.startsWith('~/') || rest === '~') {
      if (isSensitiveFilePath(rest, { realpathMemo, baseCwd, _cfgObj: cfgObj })) return true;
    }
    const driveNorm = toPosixLower(rest.startsWith('/') ? rest : `/${rest}`);
    if (isNormSensitive(driveNorm, cfgObj)) return true;
  }
  if (raw.includes('..') && isNormSensitive(toPosixLower(raw), cfgObj)) return true;
  const expanded = expandHomePath(raw, baseCwd), expNorm = toPosixLower(expanded);
  if (isNormSensitive(expNorm, cfgObj)) return true;
  const { norm: realNorm, loop } = resolveNormalizedPath(expanded, realpathMemo);
  if (loop) return true;
  if (realNorm && realNorm !== expNorm && isNormSensitive(realNorm, cfgObj)) return true;
  try {
    const lst = fs.lstatSync(expanded, { throwIfNoEntry: false });
    if (lst && lst.isSymbolicLink() && isSymlinkTargetSensitive(expanded, realpathMemo, cfgObj)) return true;
  } catch {}
  return false;
}

function getDirSymlinks(dirAbs, nowMs, knownSt = null) {
  let st = knownSt;
  if (!st) {
    try { st = fs.statSync(dirAbs, { throwIfNoEntry: false }); } catch { return UNKNOWN_SYMLINKS; }
  }
  if (!st || !st.isDirectory()) return null;
  const settled = nowMs - st.mtimeMs > SETTLE_MS;
  if (settled) {
    const hit = DIR_SYMLINK_CACHE.get(dirAbs);
    if (hit && hit.ino === st.ino && hit.mtimeMs === st.mtimeMs && hit.ctimeMs === st.ctimeMs) return hit.symlinks;
  }
  let symlinks = null;
  try {
    for (const e of fs.readdirSync(dirAbs, { withFileTypes: true })) {
      if (e.isSymbolicLink()) {
        if (!symlinks) symlinks = new Set();
        symlinks.add(CASE_INSENSITIVE_FS ? e.name.toLowerCase() : e.name);
      }
    }
  } catch { return UNKNOWN_SYMLINKS; }
  if (settled) setBounded(DIR_SYMLINK_CACHE, dirAbs, { ino: st.ino, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, symlinks }, 256);
  return symlinks;
}

function getBaseInfo(cwd) {
  const baseCwd = cwd || os.homedir();
  if (cachedBaseInfo.raw === baseCwd) return cachedBaseInfo;
  const resolvedBase = path.resolve(baseCwd), baseNorm = toPosixLower(resolvedBase);
  cachedBaseInfo = { raw: baseCwd, resolvedBase, basePrefix: stripTrailingSlash(resolvedBase), baseNorm, baseNormPrefix: stripTrailingSlash(baseNorm) };
  return cachedBaseInfo;
}

function getDiffDirState(relDir, ctx) {
  let dirState = ctx.relDirCache?.get(relDir);
  if (dirState) return dirState;
  const dirAbs = relDir ? (ctx.isWin ? path.join(ctx.resolvedBase, relDir) : `${ctx.basePrefix}/${relDir}`) : ctx.resolvedBase;
  const expDirNorm = relDir ? `${ctx.baseNormPrefix}/${relDir.toLowerCase()}` : ctx.baseNorm;
  const dInfo = resolveDirInfo(dirAbs, ctx.realpathMemo, ctx.cfgObj, 0, ctx.nowMs);
  const expNeedsFull = dirNeedsFullCheck(expDirNorm, ctx.cfgObj);
  const realNeedsFull = dInfo.realNeedsFull ?? (dInfo.loop || dirNeedsFullCheck(dInfo.real, ctx.cfgObj));
  const symlinks = dInfo.exists ? getDirSymlinks(dirAbs, ctx.nowMs, dInfo.st || null) : null;
  dirState = { dirAbs, dirAbsPrefix: stripTrailingSlash(dirAbs), expDirNorm, expDirPrefix: stripTrailingSlash(expDirNorm), dInfo, needsFull: dInfo.loop || expNeedsFull || realNeedsFull, symlinks };
  ctx.relDirCache?.set(relDir, dirState);
  return dirState;
}

function getDirFastBadRe(relDir) {
  let re = DIR_FAST_BAD_RE_CACHE.get(relDir);
  if (re) return re;
  const pfx = relDir ? `${relDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\/` : '';
  re = new RegExp(`^diff --git (?!a\\/${pfx}${SAFE_FNAME_SRC} b\\/${pfx}${SAFE_FNAME_SRC}\\r?$)`, 'gm');
  setBounded(DIR_FAST_BAD_RE_CACHE, relDir, re, 64);
  return re;
}

function isSimpleRelativeDiffPath(p) {
  return Boolean(p) && p[0] !== '/' && p[0] !== '~' && !p.includes('\\') && !p.includes(':') && !p.includes('..') && !p.includes('//') && !p.startsWith('./') && !p.includes('/./');
}

function checkDiffPathSensitive(rawPath, ctx) {
  const raw = rawPath.trim();
  if (!raw) return false;
  if (!isSimpleRelativeDiffPath(raw)) return isSensitiveFilePath(raw, { realpathMemo: ctx.realpathMemo, baseCwd: ctx.baseCwd, _cfgObj: ctx.cfgObj });
  const slash = raw.lastIndexOf('/'), baseOrig = slash >= 0 ? raw.slice(slash + 1) : raw, baseLow = baseOrig.toLowerCase();
  if (isBaseSensitive(baseLow, true)) return true;
  const relDir = slash >= 0 ? raw.slice(0, slash) : '';
  const dirState = getDiffDirState(relDir, ctx);
  if (dirState.dInfo.loop) return true;
  if (dirState.needsFull) {
    const expNorm = `${dirState.expDirPrefix}/${baseLow}`;
    if (isNormSensitive(expNorm, ctx.cfgObj)) return true;
    const realNorm = dirState.dInfo.real ? `${stripTrailingSlash(dirState.dInfo.real)}/${baseLow}` : '';
    if (realNorm && realNorm !== expNorm && isNormSensitive(realNorm, ctx.cfgObj)) return true;
  }
  if (dirState.symlinks === UNKNOWN_SYMLINKS || (dirState.symlinks && dirState.symlinks.has(CASE_INSENSITIVE_FS ? baseLow : baseOrig))) {
    const expanded = ctx.isWin ? path.join(dirState.dirAbs, baseOrig) : `${dirState.dirAbsPrefix}/${baseOrig}`;
    if (isSymlinkTargetSensitive(expanded, ctx.realpathMemo, ctx.cfgObj)) return true;
  }
  return false;
}

function unquoteGitPath(raw) {
  if (raw.indexOf('\\') < 0) return raw;
  const bytes = [], esc = { n: 10, r: 13, t: 9, b: 8, f: 12, a: 7, v: 11, '"': 34, '\\': 92 };
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      const oct = raw.slice(i + 1, i + 4).match(/^[0-7]{3}/);
      if (oct) { bytes.push(Number.parseInt(oct[0], 8)); i += 3; continue; }
      bytes.push(esc[raw[i + 1]] ?? raw.charCodeAt(i + 1)); i += 1; continue;
    }
    const cp = raw.codePointAt(i);
    if (cp < 0x80) bytes.push(cp);
    else {
      for (const b of Buffer.from(String.fromCodePoint(cp), 'utf8')) bytes.push(b);
      if (cp > 0xffff) i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

const unquoteMaybe = (s) => (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"' ? unquoteGitPath(s.slice(1, -1)) : s);

function extractBlockMetaPaths(raw, blockStart, blockEnd) {
  const out = [];
  let pos = raw.indexOf('\n', blockStart);
  if (pos < 0 || pos >= blockEnd) return out;
  pos += 1;
  for (let lines = 0; lines < 8 && pos < blockEnd; lines += 1) {
    const nl = raw.indexOf('\n', pos), end = nl >= 0 && nl < blockEnd ? nl : blockEnd;
    let line = raw.slice(pos, end);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (line.startsWith('@@ ')) break;
    if (line.startsWith('rename from ')) out.push(unquoteMaybe(line.slice(12).trim()));
    else if (line.startsWith('rename to ')) out.push(unquoteMaybe(line.slice(10).trim()));
    else if (line.startsWith('--- ')) {
      const v = unquoteMaybe(line.slice(4).trim());
      if (v && v !== '/dev/null') out.push(v.startsWith('a/') ? v.slice(2) : v);
    } else if (line.startsWith('+++ ')) {
      const v = unquoteMaybe(line.slice(4).trim());
      if (v && v !== '/dev/null') out.push(v.startsWith('b/') ? v.slice(2) : v);
    }
    pos = end + 1;
  }
  return out;
}

function parseDiffHeaderPaths(line, raw, blockStart, blockEnd) {
  if (line.indexOf('"') < 0 && line.startsWith('diff --git a/')) {
    const sep = line.indexOf(' b/', 13);
    if (sep > 13 && line.indexOf(' b/', sep + 3) < 0) return [line.slice(13, sep), line.slice(sep + 3)];
    if (sep > 13) {
      if (line.length > 16 && (line.length - 16) % 2 === 0) {
        const mid = 13 + (line.length - 16) / 2;
        if (line.slice(mid, mid + 3) === ' b/' && line.slice(13, mid) === line.slice(mid + 3)) {
          const p = line.slice(13, mid);
          return [p, p];
        }
      }
      const paths = extractBlockMetaPaths(raw, blockStart, blockEnd);
      for (let idx = sep; idx > 13; idx = line.indexOf(' b/', idx + 3)) {
        paths.push(line.slice(13, idx), line.slice(idx + 3));
      }
      return [...new Set(paths.filter(Boolean))];
    }
  }
  const paths = [];
  const mb = line.match(DIFF_HDR_QUOTED_B_RE);
  if (mb) {
    paths.push(mb[1] !== undefined ? unquoteGitPath(mb[1]) : mb[2], unquoteGitPath(mb[3]));
  } else {
    const ma = line.match(DIFF_HDR_QUOTED_A_RE);
    if (ma) paths.push(unquoteGitPath(ma[1]), ma[2]);
  }
  // Always merge block metadata paths and ambiguous ' b/' / ' "b/' splits when quotes are present (F-CE8)
  const meta = extractBlockMetaPaths(raw, blockStart, blockEnd);
  if (meta.length) {
    for (const mp of meta) if (mp && !paths.includes(mp)) paths.push(mp);
  }
  if (line.startsWith('diff --git a/')) {
    for (let idx = line.indexOf(' "b/', 13); idx > 13; idx = line.indexOf(' "b/', idx + 4)) {
      const a = line.slice(13, idx);
      const bRaw = line.slice(idx + 2);
      const b = bRaw.endsWith('"') ? unquoteGitPath(bRaw.slice(3, -1)) : bRaw.slice(2);
      if (a && !paths.includes(a)) paths.push(a);
      if (b && !paths.includes(b)) paths.push(b);
    }
    for (let idx = line.indexOf(' b/', 13); idx > 13; idx = line.indexOf(' b/', idx + 3)) {
      const a = line.slice(13, idx), b = line.slice(idx + 3);
      if (a && !paths.includes(a)) paths.push(a);
      if (b && !paths.includes(b)) paths.push(b);
    }
  }
  return paths.length ? paths : null;
}

export function filterSensitiveGitDiff(diffText, { cwd = '' } = {}) {
  const raw = typeof diffText === 'string' ? diffText : String(diffText || '');
  if (!raw || (raw.charCodeAt(0) <= 32 && !raw.trim())) return { diff: '', skippedFiles: [] };
  const cfgObj = getCfgDirNorm(), baseInfo = getBaseInfo(cwd), nowMs = Date.now(), isWin = process.platform === 'win32';
  let firstRelDir = '', firstDirState = null;

  // Sound single-dir fast-path before allocating per-call Maps: verify block-0 relDir has no symlinks/loops/sensitive-dir, then verify EVERY `diff --git` line matches safe filenames in that dir.
  if (raw.startsWith('diff --git a/')) {
    const nl0 = raw.indexOf('\n');
    let end0 = nl0 >= 0 ? nl0 : raw.length;
    if (end0 > 0 && raw.charCodeAt(end0 - 1) === 13) end0 -= 1;
    const sep0 = raw.indexOf(' b/', 13);
    if (sep0 > 13 && sep0 < end0) {
      const lastSlash0 = raw.lastIndexOf('/', sep0 - 1);
      firstRelDir = lastSlash0 >= 13 ? raw.slice(13, lastSlash0) : '';
      if (SIMPLE_REL_DIR_RE.test(firstRelDir)) {
        const dirAbs = firstRelDir ? (isWin ? path.join(baseInfo.resolvedBase, firstRelDir) : `${baseInfo.basePrefix}/${firstRelDir}`) : baseInfo.resolvedBase;
        const expDirNorm = firstRelDir ? `${baseInfo.baseNormPrefix}/${firstRelDir.toLowerCase()}` : baseInfo.baseNorm;
        const dInfo = resolveDirInfo(dirAbs, null, cfgObj, 0, nowMs);
        const expNeedsFull = dirNeedsFullCheck(expDirNorm, cfgObj);
        const realNeedsFull = dInfo.realNeedsFull ?? (dInfo.loop || dirNeedsFullCheck(dInfo.real, cfgObj));
        const symlinks = dInfo.exists ? getDirSymlinks(dirAbs, nowMs, dInfo.st || null) : null;
        firstDirState = { dirAbs, dirAbsPrefix: stripTrailingSlash(dirAbs), expDirNorm, expDirPrefix: stripTrailingSlash(expDirNorm), dInfo, needsFull: dInfo.loop || expNeedsFull || realNeedsFull, symlinks };
        if (!firstDirState.needsFull && !dInfo.loop && symlinks === null) {
          const badRe = getDirFastBadRe(firstRelDir);
          badRe.lastIndex = 0;
          if (!badRe.test(raw)) return { diff: raw.charCodeAt(raw.length - 1) <= 32 ? raw.trim() : raw, skippedFiles: [] };
        }
      }
    }
  }

  const relDirCache = new Map();
  if (firstDirState) relDirCache.set(firstRelDir, firstDirState);
  const diffCtx = { baseCwd: baseInfo.raw, cfgObj, resolvedBase: baseInfo.resolvedBase, basePrefix: baseInfo.basePrefix, baseNorm: baseInfo.baseNorm, baseNormPrefix: baseInfo.baseNormPrefix, isWin, nowMs, realpathMemo: new Map(), relDirCache };

  let keptRanges = null;
  const skipped = new Set();
  for (let pos = 0, len = raw.length; pos < len;) {
    const nextIdx = raw.indexOf('\ndiff --git ', pos === 0 ? 1 : pos + 1), blockEnd = nextIdx >= 0 ? nextIdx : len;
    const nl = raw.indexOf('\n', pos);
    let hdrEnd = nl >= 0 && nl < blockEnd ? nl : blockEnd;
    if (hdrEnd > pos && raw.charCodeAt(hdrEnd - 1) === 13) hdrEnd -= 1;
    const hdr = raw.slice(pos, hdrEnd);
    const paths = hdr.startsWith('diff --git ') ? parseDiffHeaderPaths(hdr, raw, pos, blockEnd) : null;
    let sensitiveHit = '';
    if (paths) {
      if (paths.length === 2 && paths[0] === paths[1]) {
        if (checkDiffPathSensitive(paths[0], diffCtx)) sensitiveHit = paths[0];
      } else {
        for (let i = 0; i < paths.length; i += 1) {
          if (checkDiffPathSensitive(paths[i], diffCtx)) { sensitiveHit = paths[i]; break; }
        }
      }
    }
    if (sensitiveHit) {
      if (!keptRanges) keptRanges = pos > 0 ? [[0, pos - 1]] : [];
      skipped.add(paths.length === 2 ? (paths[1] || paths[0]) : sensitiveHit);
    } else if (keptRanges) {
      keptRanges.push([pos, blockEnd]);
    }
    pos = nextIdx >= 0 ? nextIdx + 1 : len;
  }
  if (!skipped.size) return { diff: raw.trim(), skippedFiles: [] };
  return { diff: keptRanges.map(([a, b]) => raw.slice(a, b)).join('\n').trim(), skippedFiles: [...skipped] };
}
