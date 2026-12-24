import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getConfigDir } from './config.mjs';
import { expandHomePath } from './io-utils.mjs';

const SAFE_ENV = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist']);
const SENSITIVE_BASE_RE = /^(?:id_(?:rsa|ed25519|ecdsa|dsa)(?:\.ppk)?|user-auth\.json|credentials\.json|application_default_credentials\.json|.*secret.*\.json|secrets?\.(?:ya?ml|toml|ini|json))$|\.(?:pem|key|p12|pfx|jks|keystore|p8|kdbx)$/i;
const SENSITIVE_PATH_RE = /\/(?:\.ssh|\.aws|\.gnupg|\.config\/gcloud|library\/keychains|(?:\.config\/)?antigravity-feishu)\/|\/(?:\.git-credentials|\.(?:bash|zsh|sh|node_repl|python)_history|\.npmrc|\.netrc|\.pypirc|\.docker\/config\.json|\.kube\/config)$/;
const GEMINI_PATH_RE = /\/\.gemini\//;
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

function resolveDirInfo(dir, memo) {
  if (memo?.has(dir)) return memo.get(dir);
  let info;
  try { info = { exists: true, real: toPosixLower(fs.realpathSync(dir)) }; }
  catch {
    const parent = path.dirname(dir);
    if (!parent || parent === dir) info = { exists: false, real: '' };
    else { const p = resolveDirInfo(parent, memo); info = { exists: false, real: p.real ? `${p.real}/${path.basename(dir).toLowerCase()}` : '' }; }
  }
  memo?.set(dir, info);
  return info;
}

function resolveNormalizedPath(expanded, memo = null) {
  if (memo?.has(expanded)) { const v = memo.get(expanded); return typeof v === 'string' ? v : v.real; }
  const dInfo = resolveDirInfo(path.dirname(expanded), memo), baseLow = path.basename(expanded).toLowerCase();
  let norm = dInfo.real ? `${dInfo.real}/${baseLow}` : '';
  if (dInfo.exists) {
    try { if (fs.lstatSync(expanded).isSymbolicLink()) norm = toPosixLower(fs.realpathSync(expanded)); } catch {}
  }
  memo?.set(expanded, norm);
  return norm;
}

function isNormSensitive(norm, cfgNorm) {
  if (!norm) return false;
  const slash = norm.lastIndexOf('/'), base = slash >= 0 ? norm.slice(slash + 1) : norm;
  if (base === '.env' || (base.startsWith('.env.') && !SAFE_ENV.has(base)) || SENSITIVE_BASE_RE.test(base) || SENSITIVE_PATH_RE.test(norm)) return true;
  if (GEMINI_PATH_RE.test(norm) && !isSafeGeminiArtifact(norm)) return true;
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
  const m = line.match(DIFF_HDR_RE);
  if (m) return [m[1] !== undefined ? unquoteGitPath(m[1]) : m[2], m[3] !== undefined ? unquoteGitPath(m[3]) : m[4]];
  const sp = line.match(DIFF_UNQUOTED_SPACE_RE);
  return sp ? [sp[1], sp[2]] : null;
}

export function filterSensitiveGitDiff(diffText, { cwd = '' } = {}) {
  const raw = String(diffText || '');
  if (!raw.trim()) return { diff: '', skippedFiles: [] };
  const baseCwd = cwd || os.homedir(), _cfgNorm = getCfgDirNorm(), realpathMemo = new Map();
  const keptRanges = [], skipped = new Set();
  for (let pos = 0, len = raw.length; pos < len;) {
    const nextIdx = raw.indexOf('\ndiff --git ', pos === 0 ? 1 : pos + 1), blockEnd = nextIdx >= 0 ? nextIdx : len;
    const nl = raw.indexOf('\n', pos), hdr = nl >= 0 && nl < blockEnd ? raw.slice(pos, nl) : raw.slice(pos, blockEnd);
    const paths = hdr.startsWith('diff --git ') ? parseDiffHeaderPaths(hdr) : null;
    if (paths && (isSensitiveFilePath(paths[0], { realpathMemo, baseCwd, _cfgNorm }) || (paths[1] !== paths[0] && isSensitiveFilePath(paths[1], { realpathMemo, baseCwd, _cfgNorm })))) {
      skipped.add(paths[1] || paths[0]);
    } else keptRanges.push([pos, blockEnd]);
    pos = nextIdx >= 0 ? nextIdx + 1 : len;
  }
  if (!skipped.size) return { diff: raw.trim(), skippedFiles: [] };
  return { diff: keptRanges.map(([a, b]) => raw.slice(a, b)).join('\n').trim(), skippedFiles: [...skipped] };
}
