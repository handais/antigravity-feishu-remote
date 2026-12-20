import { execAgyCommand } from './agy-runner.mjs';

export const USAGE_CACHE_TTL_MS = 5 * 60 * 1000;
export const USAGE_STALE_MAX_MS = 30 * 60 * 1000;
export const USAGE_FAILURE_COOLDOWN_MS = 2 * 60 * 1000;
export const DEFAULT_LOW_QUOTA_THRESHOLD = 0.20;
export const DEFAULT_CRITICAL_QUOTA_THRESHOLD = 0.05;
export const DEFAULT_USAGE_TIMEOUT_MS = 25_000;
const MIN_VALID_RESET_MS = Date.UTC(2000, 0, 1);

const clampFrac = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(1, Number(v))) : null);
const bucketOrder = (w) => (w === '5h' ? 0 : w === 'weekly' ? 1 : 2);
const normReset = (raw) => { const s = String(raw || '').trim(), ms = s ? Date.parse(s) : NaN; return Number.isFinite(ms) && ms >= MIN_VALID_RESET_MS ? { resetTime: new Date(ms).toISOString(), resetAtMs: ms } : { resetTime: '', resetAtMs: 0 }; };

function inferWindow(b = {}) {
  const w = String(b.window || '').trim().toLowerCase();
  if (w === '5h' || w === 'five_hour' || w === 'five-hour') return '5h';
  if (w === 'weekly' || w === 'week' || w === '7d') return 'weekly';
  const s = `${b.id || ''} ${b.name || ''}`.toLowerCase();
  return /\b5h\b|5-hour|five hour/.test(s) ? '5h' : /weekly|week/.test(s) ? 'weekly' : (w || 'other');
}

function classifyGroup(name = '', buckets = []) {
  const ids = buckets.map((b) => String(b?.id || '').toLowerCase());
  if (ids.some((id) => id.startsWith('3p')) || /claude|gpt|3p|third/i.test(name)) return { key: '3p', shortName: 'Claude/GPT' };
  if (ids.some((id) => id.startsWith('gemini')) || /gemini/i.test(name)) return { key: 'gemini', shortName: 'Gemini' };
  const clean = String(name || 'other').trim();
  return { key: clean.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'other', shortName: clean || 'Other' };
}

function extractJsonObject(raw) {
  const t = String(raw || '').trim();
  if (!t) return null;
  try { return JSON.parse(t); } catch {}
  for (const line of t.split(/\r?\n/).reverse()) {
    const l = line.trim();
    if (l.startsWith('{') && l.endsWith('}')) try { return JSON.parse(l); } catch {}
  }
  const f = t.indexOf('{'), l = t.lastIndexOf('}');
  if (f >= 0 && l > f) try { return JSON.parse(t.slice(f, l + 1)); } catch {}
  return null;
}

function parseTsvFallback(text) {
  const byGroup = new Map();
  for (const rawLine of String(text || '').trim().split(/\r?\n/)) {
    const cols = rawLine.trim().split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;
    const [gName, bName, pctText, resetRaw = ''] = cols, pm = String(pctText || '').match(/(\d+(?:\.\d+)?)\s*%/);
    const frac = gName && pm ? clampFrac(Number(pm[1]) / 100) : null;
    if (frac === null) continue;
    const win = inferWindow({ name: bName });
    if (!byGroup.has(gName)) byGroup.set(gName, []);
    byGroup.get(gName).push({ id: `${gName.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${win}`, name: bName, description: '', window: win, remainingFraction: frac, remainingPercent: Math.round(frac * 100), ...normReset(resetRaw) });
  }
  return [...byGroup.entries()].map(([name, buckets]) => { buckets.sort((a, b) => bucketOrder(a.window) - bucketOrder(b.window)); return { ...classifyGroup(name, buckets), name, description: '', buckets }; });
}

export function parseAgyUsageOutput(rawStdout, { now = Date.now() } = {}) {
  const parsed = extractJsonObject(rawStdout);
  if (!parsed || typeof parsed !== 'object') throw new Error('无法解析 `agy usage --json` 输出');
  const status = String(parsed.status || '').trim().toUpperCase();
  if (status && status !== 'SUCCESS' && status !== 'OK') throw new Error(String(parsed.error || parsed.error_message || `agy usage 返回状态 ${status}`).trim());
  const data = parsed.command?.data, groups = [];
  for (const rg of Array.isArray(data?.groups) ? data.groups : []) {
    if (!rg || typeof rg !== 'object') continue;
    const name = String(rg.name || '').trim() || 'Quota', buckets = [];
    for (const rb of Array.isArray(rg.buckets) ? rg.buckets : []) {
      const frac = rb && typeof rb === 'object' ? clampFrac(rb.remaining_fraction ?? rb.remainingFraction) : null;
      if (frac === null) continue;
      const win = inferWindow(rb);
      buckets.push({ id: String(rb.id || '').trim(), name: String(rb.name || '').trim() || (win === '5h' ? 'Five Hour Limit Remaining' : win === 'weekly' ? 'Weekly Limit Remaining' : 'Quota'), description: String(rb.description || '').trim(), window: win, remainingFraction: frac, remainingPercent: Math.round(frac * 100), ...normReset(rb.reset_time ?? rb.resetTime) });
    }
    if (!buckets.length) continue;
    buckets.sort((a, b) => bucketOrder(a.window) - bucketOrder(b.window));
    groups.push({ ...classifyGroup(name, buckets), name, description: String(rg.description || '').trim(), buckets });
  }
  const finalGroups = groups.length ? groups : parseTsvFallback(parsed.response);
  if (!finalGroups.length) throw new Error(String(parsed.error || parsed.error_message || '未返回任何额度分组数据').trim());
  return { fetchedAt: Number(now) || Date.now(), description: String(data?.description || '').trim(), groups: finalGroups };
}

export async function fetchAgyUsage(config, { timeoutMs = DEFAULT_USAGE_TIMEOUT_MS } = {}) {
  const { code, stdout, stderr } = await execAgyCommand(config, ['usage', '--json'], { timeoutMs: timeoutMs || DEFAULT_USAGE_TIMEOUT_MS, label: 'agy usage' });
  if (code !== 0 && !stdout.trim()) throw new Error(stderr.trim() || `agy usage exited with code ${code}`);
  try { return parseAgyUsageOutput(stdout); }
  catch (err) { if (code !== 0 && stderr.trim()) throw new Error(stderr.trim()); throw err; }
}

export function resolveUsageGroupForModel(snapshot, model = '') {
  const groups = Array.isArray(snapshot?.groups) ? snapshot.groups : [];
  if (!groups.length) return null;
  const clean = String(model || '').trim().toLowerCase();
  if (/claude|sonnet|opus|haiku|gpt|openai|\bo[134]\b|anthropic/i.test(clean)) return groups.find((g) => g.key === '3p') || groups.find((g) => /claude|gpt/i.test(`${g.name} ${g.description}`)) || groups[0];
  if (!clean || clean === 'default' || /gemini|orchestrator|neon|carbon|helium|hydrogen|argon|flash|pro/i.test(clean)) return groups.find((g) => g.key === 'gemini') || groups.find((g) => /gemini/i.test(`${g.name} ${g.description}`)) || groups[0];
  const tokens = clean.split(/[^a-z0-9.]+/).filter((t) => t.length >= 3);
  return groups.find((g) => tokens.some((tok) => `${g.name} ${g.description}`.toLowerCase().includes(tok))) || groups.find((g) => g.key === 'gemini') || groups[0];
}

export function formatQuotaBar(frac, width = 10) {
  const w = Math.max(4, Math.min(20, Math.round(Number(width) || 10)));
  const filled = Math.round(Math.max(0, Math.min(1, Number(frac) || 0)) * w);
  return `${'█'.repeat(filled)}${'░'.repeat(w - filled)}`;
}

export function formatResetCountdown(resetAtMs, now = Date.now()) {
  const target = Number(resetAtMs || 0);
  if (!Number.isFinite(target) || target < MIN_VALID_RESET_MS) return '';
  const diff = target - now;
  if (diff <= 0) return '即将刷新';
  const mins = Math.max(1, Math.ceil(diff / 60_000));
  if (mins < 60) return `${mins}m 后刷新`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return mins % 60 ? `${hrs}h ${mins % 60}m 后刷新` : `${hrs}h 后刷新`;
  const days = Math.floor(hrs / 24);
  return hrs % 24 ? `${days}天 ${hrs % 24}h 后刷新` : `${days}天 后刷新`;
}

const findBucket = (g, win) => (g?.buckets || []).find((b) => b.window === win || (win === '5h' ? /5h/i : /weekly/i).test(b.id || '')) || null;
function resolveFreshGroup(snapshot, model, now, maxStaleMs) {
  if (!snapshot?.groups?.length || (snapshot.fetchedAt && now - snapshot.fetchedAt > maxStaleMs)) return null;
  const group = resolveUsageGroupForModel(snapshot, model);
  return group ? { group, b5h: findBucket(group, '5h'), bWeekly: findBucket(group, 'weekly') } : null;
}

export function formatLowQuotaFooterWarning(snapshot, { model = '', threshold = DEFAULT_LOW_QUOTA_THRESHOLD, criticalThreshold = DEFAULT_CRITICAL_QUOTA_THRESHOLD, now = Date.now(), maxStaleMs = USAGE_STALE_MAX_MS } = {}) {
  const r = resolveFreshGroup(snapshot, model, now, maxStaleMs);
  if (!r) return '';
  const low = (r.group.buckets || []).filter((b) => b && !(b.resetAtMs && b.resetAtMs <= now) && b.remainingFraction <= threshold);
  if (!low.length) return '';
  const icon = Math.min(...low.map((b) => b.remainingFraction)) <= criticalThreshold ? '🚨' : '⚠️';
  const parts = [...(r.b5h ? [`5h ${r.b5h.remainingPercent}%`] : []), ...(r.bWeekly ? [`周 ${r.bWeekly.remainingPercent}%`] : [])];
  if (!parts.length) for (const b of low) parts.push(`${b.window || b.name} ${b.remainingPercent}%`);
  return `${r.group.key === '3p' ? `${icon} ${r.group.shortName}额度` : `${icon} 额度`} ${parts.join(' · ')}`;
}

export function formatCompactUsageInline(snapshot, { model = '', now = Date.now(), maxStaleMs = USAGE_STALE_MAX_MS } = {}) {
  const r = resolveFreshGroup(snapshot, model, now, maxStaleMs);
  if (!r) return '';
  const parts = [...(r.b5h ? [`5h ${r.b5h.remainingPercent}%`] : []), ...(r.bWeekly ? [`周 ${r.bWeekly.remainingPercent}%`] : [])];
  return parts.length ? `\`${parts.join(' · ')}\`（${r.group.shortName}）` : '';
}

export function createUsageTracker({ fetcher = fetchAgyUsage, ttlMs = USAGE_CACHE_TTL_MS, failureCooldownMs = USAGE_FAILURE_COOLDOWN_MS, lowThreshold = DEFAULT_LOW_QUOTA_THRESHOLD, maxStaleMs = USAGE_STALE_MAX_MS, now = () => Date.now() } = {}) {
  let snapshot = null, fetchedAt = 0, lastError = '', lastErrorAt = 0, inFlight = null;
  const hasFreshCache = () => Boolean(snapshot && now() - fetchedAt < ttlMs);
  const runFetch = (config) => inFlight || (inFlight = Promise.resolve().then(() => fetcher(config)).then((next) => {
    const ts = now(); snapshot = { ...next, fetchedAt: Number(next?.fetchedAt) || ts }; fetchedAt = ts; lastError = ''; lastErrorAt = 0;
    return { ok: true, snapshot, error: '' };
  }).catch((err) => { lastError = String(err?.message || err || 'unknown error').trim(); lastErrorAt = now(); return { ok: false, snapshot: null, error: lastError }; }).finally(() => { inFlight = null; }));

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
      return snapshot && now() - fetchedAt <= maxStaleMs ? { snapshot, fromCache: true, stale: true, error: res.error } : { snapshot: null, fromCache: false, stale: false, error: res.error };
    },
  };
}

export const defaultUsageTracker = createUsageTracker();
