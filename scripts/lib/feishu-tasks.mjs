import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { getConfigDir, getPluginRoot, loadUserAuth, saveUserAuth, stripProcessProxyEnv } from './config.mjs';
import { fetchJsonWithOptionalProxy, withFileLockAsync } from './io-utils.mjs';

export const DEFAULT_OAUTH_PORT = 18923, DEFAULT_OAUTH_REDIRECT_URI = `http://127.0.0.1:${DEFAULT_OAUTH_PORT}/callback`;
export const DEFAULT_TASK_OAUTH_SCOPES = ['offline_access', 'task:task:read', 'task:task:write', 'task:tasklist:read'];
const TOKEN_EXPIRED_CODES = new Set([99991668, 99991663, 99991677]);
let refreshInFlight = null;

const getCliHint = () => `node ${path.join(getPluginRoot(), 'scripts', 'cli.mjs')} auth`;
const makeAuthErr = (msg) => Object.assign(new Error(msg), { code: 'FEISHU_USER_AUTH_REQUIRED' });
const pad2 = (n) => String(n).padStart(2, '0'), escHtml = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const normDomain = (d) => (String(d || '').trim().toLowerCase() === 'lark' ? 'lark' : 'feishu');
const syncFeishuProxyEnv = (p = '') => { const d = String(p || '').trim(); if (process.env.all_proxy || process.env.ALL_PROXY || String(process.env.http_proxy || process.env.HTTP_PROXY || '').trim() !== d || String(process.env.https_proxy || process.env.HTTPS_PROXY || '').trim() !== d) stripProcessProxyEnv(d); };
export const getOAuthEndpoints = (domain = 'feishu') => normDomain(domain) === 'lark'
  ? { authorizeBase: 'https://accounts.larksuite.com/open-apis/authen/v1/authorize', apiBase: 'https://open.larksuite.com' }
  : { authorizeBase: 'https://accounts.feishu.cn/open-apis/authen/v1/authorize', apiBase: 'https://open.feishu.cn' };

export function buildOAuthAuthorizeUrl({ appId, domain = 'feishu', redirectUri = DEFAULT_OAUTH_REDIRECT_URI, scopes = DEFAULT_TASK_OAUTH_SCOPES, state = '' } = {}) {
  const u = new URL(getOAuthEndpoints(domain).authorizeBase);
  u.searchParams.set('client_id', String(appId || '').trim()); u.searchParams.set('redirect_uri', String(redirectUri || DEFAULT_OAUTH_REDIRECT_URI)); u.searchParams.set('response_type', 'code');
  const sl = Array.isArray(scopes) ? scopes.map((s) => String(s || '').trim()).filter(Boolean) : String(scopes || '').split(/\s+/).filter(Boolean);
  if (sl.length) u.searchParams.set('scope', sl.join(' ')); if (state) u.searchParams.set('state', String(state));
  return u.toString();
}

export function getUserAuthStatus() {
  const a = loadUserAuth();
  if (!a?.accessToken) return { authorized: false, hasRefreshToken: false, accessExpiresAt: 0, refreshExpiresAt: 0, accessExpired: true, refreshExpired: true, scopes: [], domain: 'feishu', updatedAt: 0 };
  const now = Date.now(), hasR = Boolean(a.refreshToken), aExp = !a.expiresAt || a.expiresAt <= now, rExp = !hasR || (Boolean(a.refreshExpiresAt) && a.refreshExpiresAt <= now);
  return { authorized: !aExp || !rExp, hasRefreshToken: hasR, accessExpiresAt: a.expiresAt || 0, refreshExpiresAt: a.refreshExpiresAt || 0, accessExpired: aExp, refreshExpired: rExp, scopes: a.scope ? a.scope.split(/\s+/).filter(Boolean) : [], domain: a.domain || 'feishu', updatedAt: a.updatedAt || 0 };
}

function parseTokenPayload(d, domain, prevR = '') {
  if (!d || typeof d !== 'object') throw new Error('Feishu OAuth token endpoint returned empty response.');
  if (d.error) throw new Error(`Feishu OAuth failed (${d.error}): ${d.error_description || d.msg || 'unknown error'}`);
  if (typeof d.code === 'number' && d.code !== 0) throw new Error(`Feishu OAuth failed (code=${d.code}): ${d.msg || 'unknown error'}`);
  const accessToken = String(d.access_token || '').trim(); if (!accessToken) throw new Error('Feishu OAuth response missing access_token.');
  const now = Date.now(), exp = Number(d.expires_in || 7200), rExp = Number(d.refresh_token_expires_in || 0);
  return { accessToken, refreshToken: String(d.refresh_token || prevR || '').trim(), expiresAt: now + (Number.isFinite(exp) && exp > 0 ? exp : 7200) * 1000, refreshExpiresAt: Number.isFinite(rExp) && rExp > 0 ? now + rExp * 1000 : 0, scope: String(d.scope || '').trim(), tokenType: String(d.token_type || 'Bearer').trim() || 'Bearer', domain, updatedAt: now };
}

async function postOAuthToken(config, domainFb, payload, errPrefix) {
  const appId = String(config?.feishu?.appId || '').trim(), appSecret = String(config?.feishu?.appSecret || '').trim();
  if (!appId || !appSecret) throw new Error('Feishu appId and appSecret are required.');
  const domain = normDomain(config?.feishu?.domain || domainFb); syncFeishuProxyEnv(config?.feishu?.proxy);
  const resp = await fetchJsonWithOptionalProxy(`${getOAuthEndpoints(domain).apiBase}/open-apis/authen/v2/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify({ client_id: appId, client_secret: appSecret, ...payload }), proxy: config?.feishu?.proxy, timeoutMs: 15_000 });
  if (!resp.ok && !resp.data?.error && resp.data?.code === undefined) throw new Error(`${errPrefix} HTTP ${resp.status}`);
  return { data: resp.data, domain };
}

export async function exchangeOAuthCode(config, { code, redirectUri = DEFAULT_OAUTH_REDIRECT_URI } = {}) {
  const cleanCode = String(code || '').trim(); if (!cleanCode) throw new Error('Missing OAuth authorization code.');
  const { data, domain } = await postOAuthToken(config, 'feishu', { grant_type: 'authorization_code', code: cleanCode, redirect_uri: redirectUri }, 'Feishu OAuth');
  saveUserAuth(parseTokenPayload(data, domain)); return getUserAuthStatus();
}

export async function refreshUserAccessToken(config, existingAuth = loadUserAuth()) {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = withFileLockAsync(path.join(getConfigDir(), '.user-auth.lock'), async () => {
    const disk = loadUserAuth(), freshDisk = disk?.accessToken && Number(disk.expiresAt || 0) - Date.now() > 120_000;
    const auth = freshDisk && (!existingAuth?.updatedAt || Number(disk.updatedAt || 0) > Number(existingAuth.updatedAt || 0)) ? disk : (disk?.accessToken ? disk : existingAuth);
    if (auth && existingAuth && auth !== existingAuth && auth.accessToken && Number(auth.expiresAt || 0) - Date.now() > 120_000) return auth;
    if (!auth?.refreshToken) throw makeAuthErr(`缺少 refresh_token，请重新运行 \`${getCliHint()}\` 完成飞书用户授权。`);
    try { const { data, domain } = await postOAuthToken(config, auth.domain, { grant_type: 'refresh_token', refresh_token: auth.refreshToken }, 'Feishu OAuth refresh'); return saveUserAuth(parseTokenPayload(data, domain, auth.refreshToken)); }
    catch (err) { const rel = loadUserAuth(); if (rel?.accessToken && rel.updatedAt > Number(auth.updatedAt || 0) && Number(rel.expiresAt || 0) - Date.now() > 60_000) return rel; throw err; }
  }, { timeoutMs: 20_000, staleMs: 25_000, pollMs: 25 });
  try { return await refreshInFlight; } finally { refreshInFlight = null; }
}

export async function getValidUserAccessToken(config, { forceRefresh = false } = {}) {
  const auth = loadUserAuth();
  if (!auth?.accessToken) throw makeAuthErr(`尚未完成飞书用户授权（Task v2 个人/话题待办需要 user_access_token）。请先在飞书开放平台添加重定向 URL \`http://127.0.0.1:18923/callback\` 并开通 \`offline_access\`、\`task:task:read\`、\`task:task:write\`、\`task:tasklist:read\`，再执行 \`${getCliHint()}\`。`);
  const now = Date.now();
  if (!forceRefresh && auth.expiresAt - now > 120_000) return auth.accessToken;
  if (auth.refreshToken && (!auth.refreshExpiresAt || auth.refreshExpiresAt > now + 10_000)) return (await refreshUserAccessToken(config, auth)).accessToken;
  throw makeAuthErr(`飞书用户授权已过期，请重新执行 \`${getCliHint()}\` 授权。`);
}

function tryOpenBrowser(url) {
  try {
    if (!/^https?:\/\//i.test(String(url || ''))) return;
    if (process.platform === 'win32') spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Process -FilePath $env:FEISHU_OAUTH_URL'], { detached: true, windowsHide: true, stdio: 'ignore', env: { ...process.env, FEISHU_OAUTH_URL: url } }).unref();
    else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  } catch {}
}

export async function runInteractiveOAuthFlow(config, { port = DEFAULT_OAUTH_PORT, timeoutSeconds = 180, scopes = DEFAULT_TASK_OAUTH_SCOPES, openBrowser = true } = {}) {
  const appId = String(config?.feishu?.appId || '').trim(), appSecret = String(config?.feishu?.appSecret || '').trim();
  if (!appId || !appSecret) throw new Error('Feishu appId and appSecret are required. Run `cli.mjs setup` first.');
  const listenPort = Number(port) || DEFAULT_OAUTH_PORT, redirectUri = `http://127.0.0.1:${listenPort}/callback`, expectedState = crypto.randomBytes(16).toString('hex');
  const authorizeUrl = buildOAuthAuthorizeUrl({ appId, domain: config?.feishu?.domain || 'feishu', redirectUri, scopes, state: expectedState });
  return new Promise((resolve, reject) => {
    let settled = false, timer = null;
    const finish = (s, err, val) => { if (settled) return; settled = true; if (timer) clearTimeout(timer); try { s.closeAllConnections?.(); s.close(); } catch {} err ? reject(err) : resolve(val); };
    const html = (res, st, body) => { res.writeHead(st, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(`<!doctype html><html><body style="font-family:sans-serif;padding:24px;">${body}</body></html>`); };
    const server = http.createServer(async (req, res) => {
      try {
        const u = new URL(req.url || '/', `http://127.0.0.1:${listenPort}`); if (u.pathname !== '/callback') { res.writeHead(404); res.end('Not found'); return; }
        const errP = u.searchParams.get('error'), code = u.searchParams.get('code') || '', state = u.searchParams.get('state') || '';
        if (errP) { html(res, 400, `<h2>授权已取消或失败</h2><p>${escHtml(errP)}</p>`); finish(server, new Error(`Feishu OAuth denied: ${errP}`)); return; }
        if (state !== expectedState) { html(res, 400, '<h2>State 校验失败</h2><p>请使用最新打开的授权页面继续。</p>'); return; }
        const auth = await exchangeOAuthCode(config, { code, redirectUri });
        html(res, 200, '<h2>✅ 飞书用户授权成功</h2><p>凭证已安全保存至 <code>~/.config/antigravity-feishu/user-auth.json</code>，现在可以关闭此标签页并在飞书发送 <code>/tasks</code> 查看待办。</p>');
        finish(server, null, { ok: true, redirectUri, authorizeUrl, auth });
      } catch (err) { html(res, 500, `<h2>❌ 换取 Token 失败</h2><p>${escHtml(err?.message || err)}</p>`); finish(server, err); }
    });
    server.on('error', (err) => finish(server, new Error(`OAuth callback server failed on ${redirectUri}: ${err?.message || err}`)));
    server.listen(listenPort, '127.0.0.1', () => {
      console.error(`[feishu-remote] Open this URL in browser to authorize Feishu Tasks:\n${authorizeUrl}`);
      if (openBrowser) tryOpenBrowser(authorizeUrl);
      const ms = Math.max(15, Number(timeoutSeconds) || 180) * 1000;
      timer = setTimeout(() => finish(server, new Error(`OAuth authorization timed out after ${Math.round(ms / 1000)}s.`)), ms); timer.unref();
    });
  });
}

async function callUserApi(config, method, apiPath, { query = null, body = undefined } = {}) {
  syncFeishuProxyEnv(config?.feishu?.proxy);
  const u = new URL(`${getOAuthEndpoints(config?.feishu?.domain).apiBase}${apiPath}`);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
  for (let a = 0; a < 2; a += 1) {
    const token = await getValidUserAccessToken(config, { forceRefresh: a === 1 });
    const resp = await fetchJsonWithOptionalProxy(u.toString(), { method, headers: { Authorization: `Bearer ${token}`, ...(body !== undefined ? { 'Content-Type': 'application/json; charset=utf-8' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined, proxy: config?.feishu?.proxy, timeoutMs: 15_000 });
    const d = resp.data || {};
    if ((resp.status === 401 || TOKEN_EXPIRED_CODES.has(Number(d?.code))) && a === 0) continue;
    if (!resp.ok && d?.code === undefined) throw new Error(`Feishu Task API HTTP ${resp.status}`);
    if (typeof d?.code === 'number' && d.code !== 0) throw new Error(`Feishu Task API failed (code=${d.code}): ${d.msg || 'unknown error'}`);
    return d?.data ?? {};
  }
  throw new Error('Feishu Task API retry exhausted.');
}

export function parseDueTimeInput(rawDue) {
  const t = String(rawDue ?? '').trim(); if (!t) return null;
  if (/^\d{13}$/.test(t)) return { timestamp: t, is_all_day: false };
  if (/^\d{10}$/.test(t)) return { timestamp: String(Number(t) * 1000), is_all_day: false };
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) { const [y, m, d] = t.split('-').map(Number), dt = new Date(y, m - 1, d, 23, 59, 59, 0); return Number.isNaN(dt.getTime()) ? null : { timestamp: String(dt.getTime()), is_all_day: true }; }
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}(?::\d{2})?$/.test(t) ? t.replace(/\s+/, 'T') : t);
  return Number.isFinite(ms) ? { timestamp: String(ms), is_all_day: false } : null;
}

export function formatTaskDueText(due) {
  const s = String(due?.timestamp ?? due ?? '').trim(), n = Number(s); if (!s || s === '0' || !Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n < 1e11 ? n * 1000 : n); if (Number.isNaN(d.getTime())) return '';
  const dp = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  return due?.is_all_day ? dp : `${dp} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function normalizeTaskItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const cAt = String(raw.completed_at || '0').trim(), completed = Boolean(cAt && cAt !== '0');
  return { guid: String(raw.guid || ''), taskId: String(raw.task_id || ''), summary: String(raw.summary || '(无标题任务)').trim(), description: String(raw.description || '').trim(), completed, completedAt: completed ? cAt : '0', dueTimestamp: String(raw.due?.timestamp || ''), dueIsAllDay: Boolean(raw.due?.is_all_day), dueText: formatTaskDueText(raw.due), url: String(raw.url || ''), members: Array.isArray(raw.members) ? raw.members : [], tasklists: Array.isArray(raw.tasklists) ? raw.tasklists : [] };
}

const buildListQuery = (filter, pageSize, pageToken, extra = {}) => { const f = ['open', 'done', 'all'].includes(String(filter || '').toLowerCase()) ? String(filter).toLowerCase() : 'open'; return { f, query: { ...extra, page_size: Math.max(1, Math.min(100, Number(pageSize) || 50)), user_id_type: 'open_id', ...(pageToken ? { page_token: pageToken } : {}), ...(f === 'open' ? { completed: 'false' } : f === 'done' ? { completed: 'true' } : {}) } }; };
const fmtTasks = (d, f, extra = {}) => ({ items: (Array.isArray(d?.items) ? d.items : []).map(normalizeTaskItem).filter(Boolean), hasMore: Boolean(d?.has_more), pageToken: String(d?.page_token || ''), filter: f, ...extra });

export const listFeishuTasks = async (config, { filter = 'open', pageSize = 50, pageToken = '', type = 'my_tasks' } = {}) => { const { f, query } = buildListQuery(filter, pageSize, pageToken, { type }); return fmtTasks(await callUserApi(config, 'GET', '/open-apis/task/v2/tasks', { query }), f); };
export const getFeishuTask = async (config, taskGuid) => { const g = String(taskGuid || '').trim(); if (!g) throw new Error('task_guid is required.'); const t = normalizeTaskItem((await callUserApi(config, 'GET', `/open-apis/task/v2/tasks/${encodeURIComponent(g)}`, { query: { user_id_type: 'open_id' } }))?.task || {}); if (!t?.guid) throw new Error(`Task not found: ${g}`); return t; };
export const listFeishuTasklists = async (config, { pageSize = 50, pageToken = '' } = {}) => { const d = await callUserApi(config, 'GET', '/open-apis/task/v2/tasklists', { query: { page_size: Math.max(1, Math.min(100, Number(pageSize) || 50)), user_id_type: 'open_id', ...(pageToken ? { page_token: pageToken } : {}) } }); return { items: (Array.isArray(d?.items) ? d.items : []).map((tl) => ({ guid: String(tl.guid || ''), name: String(tl.name || '(未命名清单)').trim(), url: String(tl.url || '') })), hasMore: Boolean(d?.has_more), pageToken: String(d?.page_token || '') }; };
export const listFeishuTasklistTasks = async (config, tasklistGuid, { filter = 'open', pageSize = 50, pageToken = '' } = {}) => { const g = String(tasklistGuid || '').trim(); if (!g) throw new Error('tasklist_guid is required.'); const { f, query } = buildListQuery(filter, pageSize, pageToken); return fmtTasks(await callUserApi(config, 'GET', `/open-apis/task/v2/tasklists/${encodeURIComponent(g)}/tasks`, { query }), f, { tasklistGuid: g }); };
export async function createFeishuTask(config, { summary, description = '', due = '', tasklistGuid = '', assigneeOpenId = '' } = {}) {
  const s = String(summary || '').trim(); if (!s) throw new Error('Task summary is required.');
  const body = { summary: s }, desc = String(description || '').trim(), pd = parseDueTimeInput(due), lid = String(tasklistGuid || '').trim(), aId = String(assigneeOpenId || '').trim();
  if (desc) body.description = desc; if (pd) body.due = pd; if (lid) body.tasklists = [{ tasklist_guid: lid }]; if (aId) body.members = [{ id: aId, type: 'user', role: 'assignee' }];
  const d = await callUserApi(config, 'POST', '/open-apis/task/v2/tasks', { query: { user_id_type: 'open_id' }, body }); return normalizeTaskItem(d?.task || d);
}
export async function setFeishuTaskCompleted(config, taskGuid, completed = true) {
  const g = String(taskGuid || '').trim(); if (!g) throw new Error('task_guid is required.');
  const d = await callUserApi(config, 'PATCH', `/open-apis/task/v2/tasks/${encodeURIComponent(g)}`, { query: { user_id_type: 'open_id' }, body: { update_fields: ['completed_at'], task: { completed_at: completed ? String(Date.now()) : '0' } } }); return normalizeTaskItem(d?.task || d);
}
