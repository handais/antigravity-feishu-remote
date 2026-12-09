import { execAgyCommand } from './agy-runner.mjs';

export const USAGE_CACHE_TTL_MS = 5 * 60 * 1000;
export const USAGE_STALE_MAX_MS = 30 * 60 * 1000;
export const USAGE_FAILURE_COOLDOWN_MS = 2 * 60 * 1000;
export const DEFAULT_LOW_QUOTA_THRESHOLD = 0.20;
export const DEFAULT_CRITICAL_QUOTA_THRESHOLD = 0.05;
export const DEFAULT_USAGE_TIMEOUT_MS = 25_000;
const MIN_VALID_RESET_MS = Date.UTC(2000, 0, 1);

const clampFraction = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(1, Number(v))) : null);
const bucketSortOrder = (w) => (w === '5h' ? 0 : w === 'weekly' ? 1 : 2);

function normalizeResetTime(rawReset) {
  const str = String(rawReset || '').trim();
  const ms = str ? Date.parse(str) : NaN;
  return Number.isFinite(ms) && ms >= MIN_VALID_RESET_MS ? { resetTime: new Date(ms).toISOString(), resetAtMs: ms } : { resetTime: '', resetAtMs: 0 };
}

function inferBucketWindow(b = {}) {
  const w = String(b.window || '').trim().toLowerCase();
  if (w === '5h' || w === 'five_hour' || w === 'five-hour') return '5h';
  if (w === 'weekly' || w === 'week' || w === '7d') return 'weekly';
  const idAndName = `${b.id || ''} ${b.name || ''}`.toLowerCase();
  if (/\b5h\b|5-hour|five hour/.test(idAndName)) return '5h';
  if (/weekly|week/.test(idAndName)) return 'weekly';
  return w || 'other';
}

function classifyGroupKey(name = '', buckets = []) {
  const ids = buckets.map((b) => String(b?.id || '').toLowerCase());
  if (ids.some((id) => id.startsWith('3p')) || /claude|gpt|3p|third/i.test(name)) return { key: '3p', shortName: 'Claude/GPT' };
  if (ids.some((id) => id.startsWith('gemini')) || /gemini/i.test(name)) return { key: 'gemini', shortName: 'Gemini' };
  const cleanName = String(name || 'other').trim();
  return { key: cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'other', shortName: cleanName || 'Other' };
}

function extractJsonObject(rawStdout) {
  const trimmed = String(rawStdout || '').trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch { /* scan lines/braces */ }
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (line.startsWith('{') && line.endsWith('}')) {
      try { return JSON.parse(line); } catch { /* keep scanning */ }
    }
  }
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(trimmed.slice(first, last + 1)); } catch { return null; }
  }
  return null;
}

function parseTsvFallbackGroups(responseText) {
  const byGroup = new Map();
  for (const rawLine of String(responseText || '').trim().split(/\r?\n/)) {
    const cols = rawLine.trim().split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;
    const [groupName, bucketName, pctText, resetRaw = ''] = cols;
    const pctMatch = String(pctText || '').match(/(\d+(?:\.\d+)?)\s*%/);
    const frac = groupName && pctMatch ? clampFraction(Number(pctMatch[1]) / 100) : null;
    if (frac === null) continue;
    const win = inferBucketWindow({ name: bucketName });
    const { resetTime, resetAtMs } = normalizeResetTime(resetRaw);
    if (!byGroup.has(groupName)) byGroup.set(groupName, []);
    byGroup.get(groupName).push({ id: `${groupName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${win}`, name: bucketName, description: '', window: win, remainingFraction: frac, remainingPercent: Math.round(frac * 100), resetTime, resetAtMs });
  }
  return [...byGroup.entries()].map(([name, buckets]) => {
    buckets.sort((a, b) => bucketSortOrder(a.window) - bucketSortOrder(b.window));
    return { ...classifyGroupKey(name, buckets), name, description: '', buckets };
  });
}

export function parseAgyUsageOutput(rawStdout, { now = Date.now() } = {}) {
  const parsed = extractJsonObject(rawStdout);
  if (!parsed || typeof parsed !== 'object') throw new Error('无法解析 `agy usage --json` 输出');
  const status = String(parsed.status || '').trim().toUpperCase();
  if (status && status !== 'SUCCESS' && status !== 'OK') throw new Error(String(parsed.error || parsed.error_message || `agy usage 返回状态 ${status}`).trim());
  const data = parsed.command?.data;
  const groups = [];
  for (const rg of Array.isArray(data?.groups) ? data.groups : []) {
    if (!rg || typeof rg !== 'object') continue;
    const name = String(rg.name || '').trim() || 'Quota';
    const buckets = [];
    for (const rb of Array.isArray(rg.buckets) ? rg.buckets : []) {
      if (!rb || typeof rb !== 'object') continue;
      const frac = clampFraction(rb.remaining_fraction ?? rb.remainingFraction);
      if (frac === null) continue;
      const win = inferBucketWindow(rb);
      buckets.push({
        id: String(rb.id || '').trim(),
        name: String(rb.name || '').trim() || (win === '5h' ? 'Five Hour Limit Remaining' : win === 'weekly' ? 'Weekly Limit Remaining' : 'Quota'),
        description: String(rb.description || '').trim(),
        window: win,
        remainingFraction: frac,
        remainingPercent: Math.round(frac * 100),
        ...normalizeResetTime(rb.reset_time ?? rb.resetTime),
      });
    }
    if (buckets.length === 0) continue;
    buckets.sort((a, b) => bucketSortOrder(a.window) - bucketSortOrder(b.window));
    groups.push({ ...classifyGroupKey(name, buckets), name, description: String(rg.description || '').trim(), buckets });
  }
  const finalGroups = groups.length > 0 ? groups : parseTsvFallbackGroups(parsed.response);
  if (finalGroups.length === 0) throw new Error(String(parsed.error || parsed.error_message || '未返回任何额度分组数据').trim());
  return { fetchedAt: Number(now) || Date.now(), description: String(data?.description || '').trim(), groups: finalGroups };
}

export async function fetchAgyUsage(config, { timeoutMs = DEFAULT_USAGE_TIMEOUT_MS } = {}) {
  const { code, stdout, stderr } = await execAgyCommand(config, ['usage', '--json'], { timeoutMs: timeoutMs || DEFAULT_USAGE_TIMEOUT_MS, label: 'agy usage' });
  if (code !== 0 && !stdout.trim()) throw new Error(stderr.trim() || `agy usage exited with code ${code}`);
  try {
    return parseAgyUsageOutput(stdout);
  } catch (err) {
    if (code !== 0 && stderr.trim()) throw new Error(stderr.trim());
    throw err;
  }
}

export function resolveUsageGroupForModel(snapshot, model = '') {
  const groups = Array.isArray(snapshot?.groups) ? snapshot.groups : [];
  if (groups.length === 0) return null;
  const clean = String(model || '').trim().toLowerCase();
  if (/claude|sonnet|opus|haiku|gpt|openai|\bo[134]\b|anthropic/i.test(clean)) {
    return groups.find((g) => g.key === '3p') || groups.find((g) => /claude|gpt/i.test(`${g.name} ${g.description}`)) || groups[0];
  }
  if (!clean || clean === 'default' || /gemini|orchestrator|neon|carbon|hydrogen|argon|flash|pro/i.test(clean)) {
    return groups.find((g) => g.key === 'gemini') || groups.find((g) => /gemini/i.test(`${g.name} ${g.description}`)) || groups[0];
  }
  const tokens = clean.split(/[^a-z0-9.]+/).filter((t) => t.length >= 3);
  return groups.find((g) => tokens.some((tok) => `${g.name} ${g.description}`.toLowerCase().includes(tok))) || groups.find((g) => g.key === 'gemini') || groups[0];
}

export function formatQuotaBar(remainingFraction, width = 10) {
  const w = Math.max(4, Math.min(20, Math.round(Number(width) || 10)));
  const filled = Math.round(Math.max(0, Math.min(1, Number(remainingFraction) || 0)) * w);
  return `${'█'.repeat(filled)}${'░'.repeat(w - filled)}`;
}

export function formatResetCountdown(resetAtMs, now = Date.now()) {
  const target = Number(resetAtMs || 0);
  if (!Number.isFinite(target) || target < MIN_VALID_RESET_MS) return '';
  const diffMs = target - now;
  if (diffMs <= 0) return '即将刷新';
  const totalMin = Math.max(1, Math.ceil(diffMs / 60_000));
  if (totalMin < 60) return `${totalMin}m 后刷新`;
  const totalHours = Math.floor(totalMin / 60);
  if (totalHours < 24) return totalMin % 60 > 0 ? `${totalHours}h ${totalMin % 60}m 后刷新` : `${totalHours}h 后刷新`;
  const days = Math.floor(totalHours / 24);
  return totalHours % 24 > 0 ? `${days}天 ${totalHours % 24}h 后刷新` : `${days}天 后刷新`;
}

const findBucket = (group, win) =>
  (group?.buckets || []).find((b) => b.window === win || (win === '5h' ? /5h/i : /weekly/i).test(b.id || '')) || null;

function resolveFreshGroupBuckets(snapshot, model, now, maxStaleMs) {
  if (!snapshot || !Array.isArray(snapshot.groups) || snapshot.groups.length === 0) return null;
  if (snapshot.fetchedAt && now - snapshot.fetchedAt > maxStaleMs) return null;
  const group = resolveUsageGroupForModel(snapshot, model);
  return group ? { group, b5h: findBucket(group, '5h'), bWeekly: findBucket(group, 'weekly') } : null;
}

export function formatLowQuotaFooterWarning(snapshot, { model = '', threshold = DEFAULT_LOW_QUOTA_THRESHOLD, criticalThreshold = DEFAULT_CRITICAL_QUOTA_THRESHOLD, now = Date.now(), maxStaleMs = USAGE_STALE_MAX_MS } = {}) {
  const resolved = resolveFreshGroupBuckets(snapshot, model, now, maxStaleMs);
  if (!resolved) return '';
  const { group, b5h, bWeekly } = resolved;
  const activeLow = (group.buckets || []).filter((b) => b && !(b.resetAtMs && b.resetAtMs <= now) && b.remainingFraction <= threshold);
  if (activeLow.length === 0) return '';
  const icon = Math.min(...activeLow.map((b) => b.remainingFraction)) <= criticalThreshold ? '🚨' : '⚠️';
  const parts = [...(b5h ? [`5h ${b5h.remainingPercent}%`] : []), ...(bWeekly ? [`周 ${bWeekly.remainingPercent}%`] : [])];
  if (parts.length === 0) for (const b of activeLow) parts.push(`${b.window || b.name} ${b.remainingPercent}%`);
  return `${group.key === '3p' ? `${icon} ${group.shortName}额度` : `${icon} 额度`} ${parts.join(' · ')}`;
}

export function formatCompactUsageInline(snapshot, { model = '', now = Date.now(), maxStaleMs = USAGE_STALE_MAX_MS } = {}) {
  const resolved = resolveFreshGroupBuckets(snapshot, model, now, maxStaleMs);
  if (!resolved) return '';
  const parts = [...(resolved.b5h ? [`5h ${resolved.b5h.remainingPercent}%`] : []), ...(resolved.bWeekly ? [`周 ${resolved.bWeekly.remainingPercent}%`] : [])];
  return parts.length > 0 ? `\`${parts.join(' · ')}\`（${resolved.group.shortName}）` : '';
}

export function createUsageTracker({ fetcher = fetchAgyUsage, ttlMs = USAGE_CACHE_TTL_MS, failureCooldownMs = USAGE_FAILURE_COOLDOWN_MS, lowThreshold = DEFAULT_LOW_QUOTA_THRESHOLD, maxStaleMs = USAGE_STALE_MAX_MS, now = () => Date.now() } = {}) {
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
        snapshot = { ...nextSnap, fetchedAt: Number(nextSnap?.fetchedAt) || ts };
        fetchedAt = ts;
        lastError = '';
        lastErrorAt = 0;
        return { ok: true, snapshot, error: '' };
      })
      .catch((err) => {
        lastError = String(err?.message || err || 'unknown error').trim();
        lastErrorAt = now();
        return { ok: false, snapshot: null, error: lastError };
      })
      .finally(() => { inFlight = null; });
    return inFlight;
  };

  return {
    getCached: () => ({ snapshot, fetchedAt, lastError, lastErrorAt, refreshing: Boolean(inFlight) }),
    hasFreshCache,
    getLowQuotaFooterWarning: ({ model = '' } = {}) => formatLowQuotaFooterWarning(snapshot, { model, threshold: lowThreshold, now: now(), maxStaleMs }),
    refreshInBackground(config, { force = false } = {}) {
      if (inFlight) return inFlight.then(() => snapshot);
      if (!force && (hasFreshCache() || (lastErrorAt && now() - lastErrorAt < failureCooldownMs))) return Promise.resolve(snapshot);
      return runFetch(config).then((res) => { if (!res.ok) console.warn(`[feishu-remote] Background usage refresh failed: ${res.error}`); return snapshot; });
    },
    async getUsage(config, { forceRefresh = false } = {}) {
      if (!forceRefresh && hasFreshCache()) return { snapshot, fromCache: true, stale: false, error: '' };
      const res = await runFetch(config);
      if (res.ok) return { snapshot: res.snapshot, fromCache: false, stale: false, error: '' };
      if (snapshot && now() - fetchedAt <= maxStaleMs) return { snapshot, fromCache: true, stale: true, error: res.error };
      return { snapshot: null, fromCache: false, stale: false, error: res.error };
    },
  };
}

export const defaultUsageTracker = createUsageTracker();
