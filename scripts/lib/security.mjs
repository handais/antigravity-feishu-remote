import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfigDir } from './config.mjs';
import { expandHomePath } from './io-utils.mjs';

const SAFE_ENV = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist']);
const SENSITIVE_EXACT_BASES = new Set(['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'id_rsa.ppk', 'id_ed25519.ppk', 'id_ecdsa.ppk', 'id_dsa.ppk', 'user-auth.json', 'credentials.json', 'application_default_credentials.json']);
const SENSITIVE_PATH_BASES = new Set(['.git-credentials', '.bash_history', '.zsh_history', '.sh_history', '.node_repl_history', '.python_history', '.npmrc', '.netrc', '.pypirc']);
const SENSITIVE_EXTS = new Set(['pem', 'key', 'p12', 'pfx', 'jks', 'keystore', 'p8', 'kdbx']);
const SENSITIVE_SECRET_CFG_RE = /^secrets?\.(?:ya?ml|toml|ini|json)$/;
const SENSITIVE_DIR_RE = /\/(?:\.ssh|\.aws|\.gnupg|\.config\/gcloud|library\/keychains|(?:\.config\/)?antigravity-feishu)\//;
const SAFE_GEMINI_ARTIFACT_RE = /\/\.gemini\/antigravity(?:-cli)?\/brain\/[^/.][^/]*\/([^/.][^/]*)$/;
const SAFE_GEMINI_ARTIFACT_EXT_RE = /\.(?:md|markdown|txt|png|jpe?g|webp|gif|svg|pdf|docx?|xlsx?|pptx?|csv|tsv|html?)$/i;
const isSafeGeminiArtifact = (norm) => { const m = norm.match(SAFE_GEMINI_ARTIFACT_RE); return Boolean(m && SAFE_GEMINI_ARTIFACT_EXT_RE.test(m[1])); };
const CFG_FILES = new Set(['config.json', 'user-auth.json', 'state.json', 'pending-restart.json', 'stop-notify-dedup.json', 'daemon.pid', 'daemon.log', 'daemon.err.log']);
const CFG_DIRS = new Set(['approvals', 'backups', 'handoffs']);
const DIFF_HDR_RE = /^diff --git (?:"a\/((?:[^"\\]|\\.)+)"|a\/(\S+)) (?:"b\/((?:[^"\\]|\\.)+)"|b\/(.+))$/;
const DIFF_UNQUOTED_SPACE_RE = /^diff --git a\/(.+?) b\/(.+)$/;

let cachedCfgDir = { raw: null, norm: '' };
const toPosixLower = (p) => {
  const s = String(p || '');
  if (!s) return '';
  return (s.includes('\\') || s.includes('..') || s.includes('//') || s.includes('/./')) ? path.normalize(s).replace(/\\/g, '/').toLowerCase() : s.toLowerCase();
};

function getCfgDirNorm() {
  const raw = getConfigDir();
  if (cachedCfgDir.raw === raw) return cachedCfgDir.norm;
  let norm = '';
  try { const res = path.resolve(raw); try { norm = toPosixLower(fs.realpathSync(res)); } catch { norm = toPosixLower(res); } } catch { norm = toPosixLower(raw); }
  return (cachedCfgDir = { raw, norm }).norm;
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

function dirNeedsFullCheck(dirNorm, cfgNorm) {
  if (!dirNorm) return true;
  const withSlash = `${dirNorm}/`;
  if (withSlash.includes('/.gemini/') || SENSITIVE_DIR_RE.test(withSlash)) return true;
  if (dirNorm.endsWith('/.docker') || dirNorm.endsWith('/.kube')) return true;
  if (cfgNorm && (dirNorm === cfgNorm || dirNorm.startsWith(`${cfgNorm}/`) || cfgNorm.startsWith(withSlash))) return true;
  return false;
}

function resolveDirInfo(dir, memo, cfgNorm = null) {
  if (memo?.has(dir)) return memo.get(dir);
  let info;
  try { info = { exists: true, real: toPosixLower(fs.realpathSync(dir)) }; }
  catch {
    const parent = path.dirname(dir);
    if (!parent || parent === dir) info = { exists: false, real: '' };
    else { const p = resolveDirInfo(parent, memo, cfgNorm); info = { exists: false, real: p.real ? `${p.real}/${path.basename(dir).toLowerCase()}` : '' }; }
  }
  if (cfgNorm !== null) info.realNeedsFull = dirNeedsFullCheck(info.real, cfgNorm);
  memo?.set(dir, info);
  return info;
}

function resolveNormalizedPath(expanded, memo = null) {
  if (memo?.has(expanded)) { const v = memo.get(expanded); return typeof v === 'string' ? v : v.real; }
  const dInfo = resolveDirInfo(path.dirname(expanded), memo), baseLow = path.basename(expanded).toLowerCase();
  let norm = dInfo.real ? `${dInfo.real}/${baseLow}` : '';
  if (dInfo.exists) {
    try { const lst = fs.lstatSync(expanded, { throwIfNoEntry: false }); if (lst && lst.isSymbolicLink()) norm = toPosixLower(fs.realpathSync(expanded)); } catch {}
  }
  memo?.set(expanded, norm);
  return norm;
}

function isNormSensitive(norm, cfgNorm) {
  if (!norm) return false;
  const slash = norm.lastIndexOf('/'), base = slash >= 0 ? norm.slice(slash + 1) : norm;
  if (isBaseSensitive(base, slash >= 0)) return true;
  if (slash >= 0) {
    const dirNorm = norm.slice(0, slash);
    if ((base === 'config.json' && dirNorm.endsWith('/.docker')) || (base === 'config' && dirNorm.endsWith('/.kube'))) return true;
    if (SENSITIVE_DIR_RE.test(norm)) return true;
  }
  if (norm.includes('/.gemini/') && !isSafeGeminiArtifact(norm)) return true;
  if (cfgNorm && (norm === cfgNorm || norm.startsWith(`${cfgNorm}/`))) {
    if (norm === cfgNorm) return true;
    const rel = norm.slice(cfgNorm.length + 1), first = rel.indexOf('/');
    return CFG_FILES.has(rel) || CFG_DIRS.has(first >= 0 ? rel.slice(0, first) : rel);
  }
  return false;
}

export function isSensitiveFilePath(filePath, { realpathMemo = null, baseCwd = '', _cfgNorm = null } = {}) {
  const raw = String(filePath || '').trim();
  if (!raw) return false;
  const cfgNorm = _cfgNorm ?? getCfgDirNorm();
  if (raw.includes('..') && isNormSensitive(toPosixLower(raw), cfgNorm)) return true;
  const expanded = expandHomePath(raw, baseCwd), expNorm = toPosixLower(expanded);
  if (isNormSensitive(expNorm, cfgNorm)) return true;
  const realNorm = resolveNormalizedPath(expanded, realpathMemo);
  return Boolean(realNorm && realNorm !== expNorm && isNormSensitive(realNorm, cfgNorm));
}

const stripTrailingSlash = (s) => (s.endsWith('/') ? s.slice(0, -1) : s);

function isSimpleRelativeDiffPath(p) {
  return Boolean(p) && p[0] !== '/' && p[0] !== '~' && !p.includes('\\') && !p.includes(':') && !p.includes('..') && !p.includes('//') && !p.startsWith('./') && !p.includes('/./');
}

function checkDiffPathSensitive(rawPath, ctx) {
  const raw = rawPath.trim();
  if (!raw) return false;
  if (!isSimpleRelativeDiffPath(raw)) return isSensitiveFilePath(raw, { realpathMemo: ctx.realpathMemo, baseCwd: ctx.baseCwd, _cfgNorm: ctx.cfgNorm });
  const slash = raw.lastIndexOf('/'), baseLow = (slash >= 0 ? raw.slice(slash + 1) : raw).toLowerCase();
  if (isBaseSensitive(baseLow, true)) return true;
  const relDir = slash >= 0 ? raw.slice(0, slash) : '';
  let dirState = ctx.relDirCache.get(relDir);
  if (!dirState) {
    const dirAbs = relDir ? (ctx.isWin ? path.join(ctx.resolvedBase, relDir) : `${ctx.basePrefix}/${relDir}`) : ctx.resolvedBase;
    const expDirNorm = relDir ? `${ctx.baseNormPrefix}/${relDir.toLowerCase()}` : ctx.baseNorm;
    const dInfo = resolveDirInfo(dirAbs, ctx.realpathMemo, ctx.cfgNorm);
    const expNeedsFull = dirNeedsFullCheck(expDirNorm, ctx.cfgNorm);
    const realNeedsFull = dInfo.realNeedsFull ?? dirNeedsFullCheck(dInfo.real, ctx.cfgNorm);
    dirState = { dirAbs, dirAbsPrefix: stripTrailingSlash(dirAbs), expDirNorm, expDirPrefix: stripTrailingSlash(expDirNorm), dInfo, needsFull: expNeedsFull || realNeedsFull };
    ctx.relDirCache.set(relDir, dirState);
  }
  if (dirState.needsFull) {
    const expNorm = `${dirState.expDirPrefix}/${baseLow}`;
    if (isNormSensitive(expNorm, ctx.cfgNorm)) return true;
    const realNorm = dirState.dInfo.real ? `${stripTrailingSlash(dirState.dInfo.real)}/${baseLow}` : '';
    if (realNorm && realNorm !== expNorm && isNormSensitive(realNorm, ctx.cfgNorm)) return true;
  }
  if (dirState.dInfo.exists) {
    const expanded = ctx.isWin ? path.join(dirState.dirAbs, slash >= 0 ? raw.slice(slash + 1) : raw) : `${dirState.dirAbsPrefix}/${slash >= 0 ? raw.slice(slash + 1) : raw}`;
    try {
      const lst = fs.lstatSync(expanded, { throwIfNoEntry: false });
      if (lst && lst.isSymbolicLink()) {
        const realNorm = toPosixLower(fs.realpathSync(expanded));
        if (realNorm && isNormSensitive(realNorm, ctx.cfgNorm)) return true;
      }
    } catch {}
  }
  return false;
}

function unquoteGitPath(raw) {
  const bytes = [], esc = { n: 10, r: 13, t: 9, b: 8, f: 12, a: 7, v: 11, '"': 34, '\\': 92 };
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      const oct = raw.slice(i + 1, i + 4).match(/^[0-7]{3}/);
      if (oct) { bytes.push(Number.parseInt(oct[0], 8)); i += 3; continue; }
      bytes.push(esc[raw[i + 1]] ?? raw.charCodeAt(i + 1)); i += 1; continue;
    }
    const ch = raw.charCodeAt(i);
    if (ch < 0x80) bytes.push(ch); else for (const b of Buffer.from(raw[i], 'utf8')) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf8');
}

function parseDiffHeaderPaths(line) {
  if (line.indexOf('"') < 0 && line.startsWith('diff --git a/')) {
    const sep = line.indexOf(' b/', 13);
    if (sep > 13 && line.indexOf(' b/', sep + 3) < 0) return [line.slice(13, sep), line.slice(sep + 3)];
  }
  const m = line.match(DIFF_HDR_RE);
  if (m) return [m[1] !== undefined ? unquoteGitPath(m[1]) : m[2], m[3] !== undefined ? unquoteGitPath(m[3]) : m[4]];
  const sp = line.match(DIFF_UNQUOTED_SPACE_RE);
  return sp ? [sp[1], sp[2]] : null;
}

export function filterSensitiveGitDiff(diffText, { cwd = '' } = {}) {
  const raw = String(diffText || '');
  if (!raw.trim()) return { diff: '', skippedFiles: [] };
  const baseCwd = cwd || os.homedir(), cfgNorm = getCfgDirNorm(), resolvedBase = path.resolve(baseCwd), baseNorm = toPosixLower(resolvedBase);
  const diffCtx = { baseCwd, cfgNorm, resolvedBase, basePrefix: stripTrailingSlash(resolvedBase), baseNorm, baseNormPrefix: stripTrailingSlash(baseNorm), isWin: process.platform === 'win32', realpathMemo: new Map(), relDirCache: new Map() };
  const keptRanges = [], skipped = new Set();
  for (let pos = 0, len = raw.length; pos < len;) {
    const nextIdx = raw.indexOf('\ndiff --git ', pos === 0 ? 1 : pos + 1), blockEnd = nextIdx >= 0 ? nextIdx : len;
    const nl = raw.indexOf('\n', pos), hdr = nl >= 0 && nl < blockEnd ? raw.slice(pos, nl) : raw.slice(pos, blockEnd);
    const paths = hdr.startsWith('diff --git ') ? parseDiffHeaderPaths(hdr) : null;
    if (paths && (checkDiffPathSensitive(paths[0], diffCtx) || (paths[1] !== paths[0] && checkDiffPathSensitive(paths[1], diffCtx)))) {
      skipped.add(paths[1] || paths[0]);
    } else keptRanges.push([pos, blockEnd]);
    pos = nextIdx >= 0 ? nextIdx + 1 : len;
  }
  if (!skipped.size) return { diff: raw.trim(), skippedFiles: [] };
  return { diff: keptRanges.map(([a, b]) => raw.slice(a, b)).join('\n').trim(), skippedFiles: [...skipped] };
}
