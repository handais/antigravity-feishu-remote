import fs from 'node:fs';
import path from 'node:path';
import { getConfigDir } from './config.mjs';
import { expandHomePath } from './io-utils.mjs';

const SAFE_ENV_TEMPLATES = new Set(['.env.example', '.env.sample', '.env.template', '.env.dist']);
const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|p8|kdbx)$/i;
const SSH_KEY_RE = /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.ppk)?$/i;
const SECRET_JSON_RE = /(?:^.*secret.*\.json$|^secrets?\.(?:ya?ml|toml|ini|json)$)/i;
const SENSITIVE_SEGMENTS = ['/.ssh/', '/.aws/', '/.gnupg/', '/.gemini/', '/.config/gcloud/', '/library/keychains/', '/antigravity-feishu/', '/.config/antigravity-feishu/'];
const SENSITIVE_SUFFIXES = ['/.git-credentials', '/.bash_history', '/.zsh_history', '/.sh_history', '/.node_repl_history', '/.python_history', '/.npmrc', '/.netrc', '/.pypirc', '/.docker/config.json', '/.kube/config'];
const CONFIG_SENSITIVE_FILES = new Set(['config.json', 'user-auth.json', 'state.json', 'pending-restart.json', 'stop-notify-dedup.json', 'daemon.pid', 'daemon.log', 'daemon.err.log']);
const CONFIG_SENSITIVE_DIRS = new Set(['approvals', 'backups', 'handoffs']);
const DIFF_UNQUOTED_RE = /^diff --git a\/(.+?) b\/(.+)$/;
const DIFF_QUOTED_RE = /^diff --git "a\/((?:[^"\\]|\\.)+)" "b\/((?:[^"\\]|\\.)+)"$/;

let cachedCfgDir = { raw: null, norm: '' };
const normalizePosixLower = (p) => path.normalize(String(p || '')).replace(/\\/g, '/').toLowerCase();

function getCfgDirNorm() {
  const raw = getConfigDir();
  if (cachedCfgDir.raw === raw) return cachedCfgDir.norm;
  let norm = '';
  try {
    const resolved = path.resolve(raw);
    try { norm = normalizePosixLower(fs.realpathSync(resolved)); } catch { norm = normalizePosixLower(resolved); }
  } catch { norm = normalizePosixLower(raw); }
  cachedCfgDir = { raw, norm };
  return norm;
}

function resolveNormalizedPath(expanded, realpathMemo = null) {
  if (realpathMemo?.has(expanded)) return realpathMemo.get(expanded);
  let resolved = '';
  try {
    resolved = fs.realpathSync(expanded);
  } catch {
    let cur = path.dirname(expanded);
    const tail = [path.basename(expanded)];
    while (cur && cur !== path.dirname(cur)) {
      if (realpathMemo?.has(cur)) {
        const base = realpathMemo.get(cur);
        resolved = base ? path.join(base, ...tail.reverse()) : '';
        break;
      }
      try { resolved = path.join(fs.realpathSync(cur), ...tail.reverse()); break; } catch {}
      tail.push(path.basename(cur));
      cur = path.dirname(cur);
    }
  }
  const norm = resolved ? normalizePosixLower(resolved) : '';
  if (realpathMemo) realpathMemo.set(expanded, norm);
  return norm;
}

function checkNormalizedPathSensitivity(normalized, cfgDirNorm) {
  if (!normalized) return false;
  const base = path.posix.basename(normalized);
  if (base === '.env' || (base.startsWith('.env.') && !SAFE_ENV_TEMPLATES.has(base))) return true;
  if (SENSITIVE_EXT_RE.test(base) || SSH_KEY_RE.test(base)) return true;
  if (base === 'user-auth.json' || base === 'credentials.json' || base === 'application_default_credentials.json' || SECRET_JSON_RE.test(base)) return true;
  if (SENSITIVE_SEGMENTS.some((seg) => normalized.includes(seg)) || SENSITIVE_SUFFIXES.some((sfx) => normalized.endsWith(sfx))) return true;
  if (cfgDirNorm && (normalized === cfgDirNorm || normalized.startsWith(`${cfgDirNorm}/`))) {
    if (normalized === cfgDirNorm) return true;
    const rel = normalized.slice(cfgDirNorm.length + 1);
    if (CONFIG_SENSITIVE_FILES.has(rel) || CONFIG_SENSITIVE_DIRS.has(rel.split('/')[0] || '')) return true;
  }
  return false;
}

export function isSensitiveFilePath(filePath, { realpathMemo = null, baseCwd = '' } = {}) {
  const raw = String(filePath || '').trim();
  if (!raw) return false;
  const cfgDirNorm = getCfgDirNorm();
  const rawNorm = normalizePosixLower(raw);
  if (checkNormalizedPathSensitivity(rawNorm, cfgDirNorm)) return true;
  const expanded = expandHomePath(raw, baseCwd);
  const expNorm = normalizePosixLower(expanded);
  if (expNorm !== rawNorm && checkNormalizedPathSensitivity(expNorm, cfgDirNorm)) return true;
  const realNorm = resolveNormalizedPath(expanded, realpathMemo);
  return Boolean(realNorm && realNorm !== expNorm && checkNormalizedPathSensitivity(realNorm, cfgDirNorm));
}

function unquoteGitPath(raw) {
  const bytes = [];
  const escapes = { n: 10, r: 13, t: 9, b: 8, f: 12, a: 7, v: 11, '"': 34, '\\': 92 };
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '\\' && i + 1 < raw.length) {
      const oct = raw.slice(i + 1, i + 4).match(/^[0-7]{3}/);
      if (oct) { bytes.push(Number.parseInt(oct[0], 8)); i += 3; continue; }
      const next = raw[i + 1];
      bytes.push(escapes[next] ?? next.charCodeAt(0));
      i += 1;
      continue;
    }
    for (const b of Buffer.from(raw[i], 'utf8')) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf8');
}

export function filterSensitiveGitDiff(diffText, { cwd = '' } = {}) {
  const raw = String(diffText || '');
  if (!raw.trim()) return { diff: '', skippedFiles: [] };
  const kept = [], skipped = new Set(), realpathMemo = new Map();
  let skipping = false;
  for (const line of raw.split('\n')) {
    const m = line.match(DIFF_UNQUOTED_RE) || line.match(DIFF_QUOTED_RE);
    if (m) {
      const quoted = line.startsWith('diff --git "');
      const aPath = quoted ? unquoteGitPath(m[1]) : m[1];
      const bPath = quoted ? unquoteGitPath(m[2]) : m[2];
      if (isSensitiveFilePath(aPath, { realpathMemo, baseCwd: cwd }) || (bPath !== aPath && isSensitiveFilePath(bPath, { realpathMemo, baseCwd: cwd }))) {
        skipping = true;
        skipped.add(bPath || aPath);
        continue;
      }
      skipping = false;
    }
    if (!skipping) kept.push(line);
  }
  return { diff: kept.join('\n').trim(), skippedFiles: [...skipped] };
}
