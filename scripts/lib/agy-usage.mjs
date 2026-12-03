import { spawn } from 'node:child_process';
import { detectAgyBin } from './config.mjs';
import { buildChildEnv, getWindowsSpawnOpts } from './agy-runner.mjs';

export const USAGE_CACHE_TTL_MS = 5 * 60 * 1000;
export const USAGE_STALE_MAX_MS = 30 * 60 * 1000;
export const USAGE_FAILURE_COOLDOWN_MS = 2 * 60 * 1000;
export const DEFAULT_LOW_QUOTA_THRESHOLD = 0.20;
export const DEFAULT_CRITICAL_QUOTA_THRESHOLD = 0.05;
export const DEFAULT_USAGE_TIMEOUT_MS = 25_000;

const MIN_VALID_RESET_MS = Date.UTC(2000, 0, 1);

function clampFraction(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(1, num));
}

function normalizeResetTime(rawReset) {
  const str = String(rawReset || '').trim();
  if (!str) return { resetTime: '', resetAtMs: 0 };
  const ms = Date.parse(str);
  if (!Number.isFinite(ms) || ms < MIN_VALID_RESET_MS) {
    return { resetTime: '', resetAtMs: 0 };
  }
  return { resetTime: new Date(ms).toISOString(), resetAtMs: ms };
}

function inferBucketWindow(rawBucket = {}) {
  const w = String(rawBucket.window || '').trim().toLowerCase();
  if (w === '5h' || w === 'five_hour' || w === 'five-hour') return '5h';
  if (w === 'weekly' || w === 'week' || w === '7d') return 'weekly';
  const idAndName = `${rawBucket.id || ''} ${rawBucket.name || ''}`.toLowerCase();
  if (/\b5h\b|5-hour|five hour/.test(idAndName)) return '5h';
  if (/weekly|week/.test(idAndName)) return 'weekly';
  return w || 'other';
}

function bucketSortOrder(windowKey) {
  if (windowKey === '5h') return 0;
  if (windowKey === 'weekly') return 1;
  return 2;
}

function classifyGroupKey(name = '', buckets = []) {
  const ids = buckets.map((b) => String(b?.id || '').toLowerCase());
  if (ids.some((id) => id.startsWith('3p')) || /claude|gpt|3p|third/i.test(name)) {
    return { key: '3p', shortName: 'Claude/GPT' };
  }
  if (ids.some((id) => id.startsWith('gemini')) || /gemini/i.test(name)) {
    return { key: 'gemini', shortName: 'Gemini' };
  }
  const cleanName = String(name || 'other').trim();
  return {
    key: cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'other',
    shortName: cleanName || 'Other',
  };
}

function extractJsonObject(rawStdout) {
  const trimmed = String(rawStdout || '').trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to line/brace extraction when CLI spinners precede JSON
  }
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('{') || !line.endsWith('}')) continue;
    try {
      return JSON.parse(line);
    } catch {
      // Keep scanning
    }
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    try {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    } catch {
      return null;
    }
  }
  return null;
}

function parseTsvFallbackGroups(responseText) {
  const text = String(responseText || '').trim();
  if (!text) return [];
  const byGroup = new Map();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;
    const [groupName, bucketName, pctText, resetRaw = ''] = cols;
    const pctMatch = String(pctText || '').match(/(\d+(?:\.\d+)?)\s*%/);
    if (!groupName || !pctMatch) continue;
    const frac = clampFraction(Number(pctMatch[1]) / 100);
    if (frac === null) continue;
    const win = inferBucketWindow({ name: bucketName });
    const { resetTime, resetAtMs } = normalizeResetTime(resetRaw);
    if (!byGroup.has(groupName)) {
      byGroup.set(groupName, []);
    }
    byGroup.get(groupName).push({
      id: `${groupName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${win}`,
      name: bucketName,
      description: '',
      window: win,
      remainingFraction: frac,
      remainingPercent: Math.round(frac * 100),
      resetTime,
      resetAtMs,
    });
  }
  const groups = [];
  for (const [name, buckets] of byGroup.entries()) {
    const { key, shortName } = classifyGroupKey(name, buckets);
    buckets.sort((a, b) => bucketSortOrder(a.window) - bucketSortOrder(b.window));
    groups.push({ key, name, shortName, description: '', buckets });
  }
  return groups;
}

/**
 * Parse `agy usage --json` stdout into a normalized quota snapshot.
 */
export function parseAgyUsageOutput(rawStdout, { now = Date.now() } = {}) {
  const parsed = extractJsonObject(rawStdout);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('无法解析 `agy usage --json` 输出');
  }

  const status = String(parsed.status || '').trim().toUpperCase();
  if (status && status !== 'SUCCESS' && status !== 'OK') {
    throw new Error(String(parsed.error || parsed.error_message || `agy usage 返回状态 ${status}`).trim());
  }

  const data = parsed.command?.data;
  const rawGroups = Array.isArray(data?.groups) ? data.groups : [];
  const groups = [];

  for (const rawGroup of rawGroups) {
    if (!rawGroup || typeof rawGroup !== 'object') continue;
    const name = String(rawGroup.name || '').trim() || 'Quota';
    const rawBuckets = Array.isArray(rawGroup.buckets) ? rawGroup.buckets : [];
    const buckets = [];
    for (const rawBucket of rawBuckets) {
      if (!rawBucket || typeof rawBucket !== 'object') continue;
      const frac = clampFraction(rawBucket.remaining_fraction ?? rawBucket.remainingFraction);
      if (frac === null) continue;
      const win = inferBucketWindow(rawBucket);
      const { resetTime, resetAtMs } = normalizeResetTime(rawBucket.reset_time ?? rawBucket.resetTime);
      buckets.push({
        id: String(rawBucket.id || '').trim(),
        name: String(rawBucket.name || '').trim() || (win === '5h' ? 'Five Hour Limit Remaining' : win === 'weekly' ? 'Weekly Limit Remaining' : 'Quota'),
        description: String(rawBucket.description || '').trim(),
        window: win,
        remainingFraction: frac,
        remainingPercent: Math.round(frac * 100),
        resetTime,
        resetAtMs,
      });
    }
    if (buckets.length === 0) continue;
    buckets.sort((a, b) => bucketSortOrder(a.window) - bucketSortOrder(b.window));
    const { key, shortName } = classifyGroupKey(name, buckets);
    groups.push({
      key,
      name,
      shortName,
      description: String(rawGroup.description || '').trim(),
      buckets,
    });
  }

  const finalGroups = groups.length > 0 ? groups : parseTsvFallbackGroups(parsed.response);
  if (finalGroups.length === 0) {
    throw new Error(String(parsed.error || parsed.error_message || '未返回任何额度分组数据').trim());
  }

  return {
    fetchedAt: Number(now) || Date.now(),
    description: String(data?.description || '').trim(),
    groups: finalGroups,
  };
}

/**
 * Execute `agy usage --json` in a bounded subprocess and return the parsed snapshot.
 */
export function fetchAgyUsage(config, { timeoutMs = DEFAULT_USAGE_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const agyBin = config?.agy?.bin?.trim() || detectAgyBin();
    if (!agyBin) {
      reject(new Error('Could not find `agy` binary.'));
      return;
    }
    const effectiveTimeout = Math.max(2000, Number(timeoutMs) || DEFAULT_USAGE_TIMEOUT_MS);
    const child = spawn(agyBin, ['usage', '--json'], {
      env: buildChildEnv(config, agyBin),
      stdio: ['ignore', 'pipe', 'pipe'],
      ...getWindowsSpawnOpts(agyBin),
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore kill failures
      }
      reject(new Error(`agy usage timed out after ${Math.round(effectiveTimeout / 1000)}s`));
    }, effectiveTimeout);
    timer.unref?.();

    child.stdout.on('data', (d) => {
      stdout += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < 8192) {
        stderr += d.toString('utf8');
      }
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (code !== 0 && !stdout.trim()) {
        reject(new Error(stderr.trim() || `agy usage exited with code ${code}`));
        return;
      }
      try {
        resolve(parseAgyUsageOutput(stdout));
      } catch (err) {
        const errHint = stderr.trim();
        if (code !== 0 && errHint) {
          reject(new Error(errHint));
          return;
        }
        reject(err);
      }
    });
  });
}

/**
 * Resolve the quota group governing `model` (defaults to Gemini group when unset).
 */
export function resolveUsageGroupForModel(snapshot, model = '') {
  const groups = Array.isArray(snapshot?.groups) ? snapshot.groups : [];
  if (groups.length === 0) return null;

  const cleanModel = String(model || '').trim().toLowerCase();
  if (/claude|sonnet|opus|haiku|gpt|openai|\bo[134]\b|anthropic/i.test(cleanModel)) {
    return (
      groups.find((g) => g.key === '3p') ||
      groups.find((g) => /claude|gpt/i.test(`${g.name} ${g.description}`)) ||
      groups[0]
    );
  }
  if (!cleanModel || cleanModel === 'default' || /gemini|orchestrator|neon|carbon|hydrogen|argon|flash|pro/i.test(cleanModel)) {
    return (
      groups.find((g) => g.key === 'gemini') ||
      groups.find((g) => /gemini/i.test(`${g.name} ${g.description}`)) ||
      groups[0]
    );
  }

  const tokens = cleanModel.split(/[^a-z0-9.]+/).filter((t) => t.length >= 3);
  for (const g of groups) {
    const desc = `${g.name} ${g.description}`.toLowerCase();
    if (tokens.some((tok) => desc.includes(tok))) {
      return g;
    }
  }
  return groups.find((g) => g.key === 'gemini') || groups[0];
}

/**
 * Render an ASCII quota bar (`█` filled, `░` empty) for a [0, 1] fraction.
 */
export function formatQuotaBar(remainingFraction, width = 10) {
  const w = Math.max(4, Math.min(20, Math.round(Number(width) || 10)));
  const clamped = Math.max(0, Math.min(1, Number(remainingFraction) || 0));
  const filled = Math.round(clamped * w);
  return `${'█'.repeat(filled)}${'░'.repeat(w - filled)}`;
}

/**
 * Format a human-readable countdown string for a bucket reset timestamp.
 */
export function formatResetCountdown(resetAtMs, now = Date.now()) {
  const target = Number(resetAtMs || 0);
  if (!Number.isFinite(target) || target < MIN_VALID_RESET_MS) {
    return '';
  }
  const diffMs = target - now;
  if (diffMs <= 0) {
    return '即将刷新';
  }
  const totalMin = Math.max(1, Math.ceil(diffMs / 60_000));
  if (totalMin < 60) {
    return `${totalMin}m 后刷新`;
  }
  const totalHours = Math.floor(totalMin / 60);
  if (totalHours < 24) {
    const mins = totalMin % 60;
    return mins > 0 ? `${totalHours}h ${mins}m 后刷新` : `${totalHours}h 后刷新`;
  }
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `${days}天 ${remHours}h 后刷新` : `${days}天 后刷新`;
}

function findBucket(group, windowKey) {
  const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
  if (windowKey === '5h') {
    return buckets.find((b) => b.window === '5h' || /5h/i.test(b.id || '')) || null;
  }
  if (windowKey === 'weekly') {
    return buckets.find((b) => b.window === 'weekly' || /weekly/i.test(b.id || '')) || null;
  }
  return null;
}

function isActiveLowBucket(bucket, threshold, now) {
  if (!bucket) return false;
  if (bucket.resetAtMs && bucket.resetAtMs <= now) return false;
  return bucket.remainingFraction <= threshold;
}

/**
 * Format a concise low-quota warning for card footers, or '' when quota is healthy / stale.
 */
export function formatLowQuotaFooterWarning(
  snapshot,
  {
    model = '',
    threshold = DEFAULT_LOW_QUOTA_THRESHOLD,
    criticalThreshold = DEFAULT_CRITICAL_QUOTA_THRESHOLD,
    now = Date.now(),
    maxStaleMs = USAGE_STALE_MAX_MS,
  } = {},
) {
  if (!snapshot || !Array.isArray(snapshot.groups) || snapshot.groups.length === 0) {
    return '';
  }
  if (snapshot.fetchedAt && now - snapshot.fetchedAt > maxStaleMs) {
    return '';
  }
  const group = resolveUsageGroupForModel(snapshot, model);
  if (!group) return '';

  const b5h = findBucket(group, '5h');
  const bWeekly = findBucket(group, 'weekly');
  const activeLowBuckets = (group.buckets || []).filter((b) => isActiveLowBucket(b, threshold, now));
  const hasLow5h = isActiveLowBucket(b5h, threshold, now);
  const hasLowWeekly = isActiveLowBucket(bWeekly, threshold, now);
  if (!hasLow5h && !hasLowWeekly && activeLowBuckets.length === 0) {
    return '';
  }

  const minFraction = Math.min(...activeLowBuckets.map((b) => b.remainingFraction));
  const icon = minFraction <= criticalThreshold ? '🚨' : '⚠️';

  const parts = [];
  if (b5h) parts.push(`5h ${b5h.remainingPercent}%`);
  if (bWeekly) parts.push(`周 ${bWeekly.remainingPercent}%`);
  if (parts.length === 0) {
    for (const b of activeLowBuckets) {
      parts.push(`${b.window || b.name} ${b.remainingPercent}%`);
    }
  }

  const prefix = group.key === '3p' ? `${icon} ${group.shortName}额度` : `${icon} 额度`;
  return `${prefix} ${parts.join(' · ')}`;
}

/**
 * Format a compact inline quota string for `/status`, or '' when uncached/stale.
 */
export function formatCompactUsageInline(
  snapshot,
  {
    model = '',
    now = Date.now(),
    maxStaleMs = USAGE_STALE_MAX_MS,
  } = {},
) {
  if (!snapshot || !Array.isArray(snapshot.groups) || snapshot.groups.length === 0) {
    return '';
  }
  if (snapshot.fetchedAt && now - snapshot.fetchedAt > maxStaleMs) {
    return '';
  }
  const group = resolveUsageGroupForModel(snapshot, model);
  if (!group) return '';
  const b5h = findBucket(group, '5h');
  const bWeekly = findBucket(group, 'weekly');
  const parts = [];
  if (b5h) parts.push(`5h ${b5h.remainingPercent}%`);
  if (bWeekly) parts.push(`周 ${bWeekly.remainingPercent}%`);
  if (parts.length === 0) return '';
  return `\`${parts.join(' · ')}\`（${group.shortName}）`;
}

/**
 * Create an in-memory quota cache & deduplicated background/foreground fetcher.
 */
export function createUsageTracker({
  fetcher = fetchAgyUsage,
  ttlMs = USAGE_CACHE_TTL_MS,
  failureCooldownMs = USAGE_FAILURE_COOLDOWN_MS,
  lowThreshold = DEFAULT_LOW_QUOTA_THRESHOLD,
  maxStaleMs = USAGE_STALE_MAX_MS,
  now = () => Date.now(),
} = {}) {
  let snapshot = null;
  let fetchedAt = 0;
  let lastError = '';
  let lastErrorAt = 0;
  let inFlight = null;

  const hasFreshCache = () => Boolean(snapshot && now() - fetchedAt < ttlMs);

  const runFetch = (config) => {
    if (inFlight) return inFlight;
    inFlight = Promise.resolve()
      .then(() => fetcher(config))
      .then((nextSnap) => {
        const ts = now();
        snapshot = {
          ...nextSnap,
          fetchedAt: Number(nextSnap?.fetchedAt) || ts,
        };
        fetchedAt = ts;
        lastError = '';
        lastErrorAt = 0;
        return { ok: true, snapshot, error: '' };
      })
      .catch((err) => {
        const errMsg = String(err?.message || err || 'unknown error').trim();
        lastError = errMsg;
        lastErrorAt = now();
        return { ok: false, snapshot: null, error: errMsg };
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };

  return {
    getCached() {
      return {
        snapshot,
        fetchedAt,
        lastError,
        lastErrorAt,
        refreshing: Boolean(inFlight),
      };
    },
    hasFreshCache,
    getLowQuotaFooterWarning({ model = '' } = {}) {
      return formatLowQuotaFooterWarning(snapshot, {
        model,
        threshold: lowThreshold,
        now: now(),
        maxStaleMs,
      });
    },
    refreshInBackground(config, { force = false } = {}) {
      if (inFlight) {
        return inFlight.then(() => snapshot);
      }
      if (!force) {
        if (hasFreshCache()) {
          return Promise.resolve(snapshot);
        }
        if (lastErrorAt && now() - lastErrorAt < failureCooldownMs) {
          return Promise.resolve(snapshot);
        }
      }
      return runFetch(config).then((res) => {
        if (!res.ok) {
          console.warn(`[feishu-remote] Background usage refresh failed: ${res.error}`);
        }
        return snapshot;
      });
    },
    async getUsage(config, { forceRefresh = false } = {}) {
      if (!forceRefresh && hasFreshCache()) {
        return { snapshot, fromCache: true, stale: false, error: '' };
      }
      const res = await runFetch(config);
      if (res.ok) {
        return { snapshot: res.snapshot, fromCache: false, stale: false, error: '' };
      }
      if (snapshot) {
        return { snapshot, fromCache: true, stale: true, error: res.error };
      }
      return { snapshot: null, fromCache: false, stale: false, error: res.error };
    },
  };
}

export const defaultUsageTracker = createUsageTracker();
