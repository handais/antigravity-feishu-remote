import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getPluginRoot, loadConfigReadonly, loadStateReadonly, maskProxyUrl, maskSecret, resolveOwnerOpenId, stripProcessProxyEnv } from './lib/config.mjs';
import { expandHomePath } from './lib/io-utils.mjs';
import { isSensitiveFilePath } from './lib/security.mjs';

let apiP, docsP, tasksP, handoffP, daemonP, cachedClientKey = '', cachedFeishuClient = null;
const loadApi = () => (apiP ||= import('./lib/feishu-api.mjs')), loadDocs = () => (docsP ||= import('./lib/feishu-docs.mjs'));
const loadTasks = () => (tasksP ||= import('./lib/feishu-tasks.mjs')), loadHandoff = () => (handoffP ||= import('./lib/mobile-handoff.mjs')), loadDaemon = () => (daemonP ||= import('./lib/daemon-ctl.mjs'));
const VALID_CARD_COLORS = new Set(['blue', 'wathet', 'turquoise', 'green', 'yellow', 'orange', 'red', 'carmine', 'violet', 'purple', 'indigo', 'grey']);
const inferReceiveIdType = (id, fb = 'open_id') => { const s = String(id || '').trim(); return s.startsWith('oc_') ? 'chat_id' : s.startsWith('ou_') ? 'open_id' : s.includes('@') ? 'email' : (fb || 'open_id'); };

function collectAllowedTargets(config, state, env = process.env) {
  const allowedOpenIds = new Set((Array.isArray(config?.security?.allowedOpenIds) ? config.security.allowedOpenIds : []).map((id) => String(id || '').trim()).filter(Boolean));
  const allowedChatIds = new Set(), allowedThreadRootIds = new Set(), defId = String(config?.notifications?.defaultReceiveId || '').trim();
  if (defId) { const dt = inferReceiveIdType(defId, config?.notifications?.defaultReceiveIdType || 'open_id'); if (dt === 'chat_id') allowedChatIds.add(defId); else if (dt === 'open_id') allowedOpenIds.add(defId); }
  for (const c of [config?.notifications?.defaultTopicChatId, state?.lastTopicChatId, ...Object.values(state?.lastP2pChatByOpenId || {})]) { const s = String(c || '').trim(); if (s) allowedChatIds.add(s); }
  for (const key of Object.keys(state?.chats || {})) { const [b, tr] = String(key || '').split('#'); if (b?.trim().startsWith('oc_')) allowedChatIds.add(b.trim()); if (tr?.trim()) allowedThreadRootIds.add(tr.trim()); }
  if (env?.FEISHU_REMOTE_BRIDGE_CHILD === '1') { const bc = String(env.FEISHU_REMOTE_CHAT_ID || '').trim(), bt = String(env.FEISHU_REMOTE_THREAD_ROOT_ID || '').trim(); if (bc.startsWith('oc_')) allowedChatIds.add(bc); if (bt) allowedThreadRootIds.add(bt); }
  return { allowedOpenIds, allowedChatIds, allowedThreadRootIds };
}

function assertAuthorized(targets, { receiveId = '', receiveIdType = 'open_id', replyToMessageId = '' }, config) {
  if (config?.security?.allowExternalMcpTargets === true) return;
  const id = String(receiveId || '').trim(), reply = String(replyToMessageId || '').trim();
  if (id) {
    const ok = (receiveIdType === 'open_id' && targets.allowedOpenIds.has(id)) || (receiveIdType === 'chat_id' && targets.allowedChatIds.has(id));
    const defId = String(config?.notifications?.defaultReceiveId || '').trim(), isDef = defId && id === defId && receiveIdType === inferReceiveIdType(defId, config?.notifications?.defaultReceiveIdType || 'open_id');
    if (!ok && !isDef) throw new Error(`Target ${receiveIdType}:${id} is outside authorized Feishu targets (allowedOpenIds / known chats). Set security.allowExternalMcpTargets=true to override.`);
  }
  if (reply && !targets.allowedThreadRootIds.has(reply)) throw new Error(`Reply target message_id:${reply} is outside authorized Feishu topic threads. Set security.allowExternalMcpTargets=true to override.`);
}

async function getReusableClient(config) {
  const { createFeishuClient } = await loadApi(), key = [config?.feishu?.appId || '', config?.feishu?.appSecret || '', config?.feishu?.domain || 'feishu', config?.feishu?.proxy || ''].join('|');
  if (!cachedFeishuClient || cachedClientKey !== key) { cachedFeishuClient = createFeishuClient(config, { quiet: true }); cachedClientKey = key; }
  return cachedFeishuClient;
}

export function resolveTarget(args, config, state = loadStateReadonly(), env = process.env) {
  const isChild = env?.FEISHU_REMOTE_BRIDGE_CHILD === '1', bridgeChatId = isChild ? String(env?.FEISHU_REMOTE_CHAT_ID || '').trim() : '', bridgeRoot = isChild ? String(env?.FEISHU_REMOTE_THREAD_ROOT_ID || '').trim() : '';
  const explicitId = String(args?.receive_id || '').trim(), explicitReply = String(args?.reply_to_message_id || '').trim(), defaultId = String(config?.notifications?.defaultReceiveId || '').trim();
  const fallbackOpenId = String(config?.security?.allowedOpenIds?.[0] || '').trim(), defaultType = config?.notifications?.defaultReceiveIdType || 'open_id', explicitType = String(args?.receive_id_type || '').trim();
  let receiveId = '', receiveIdType = 'open_id', replyToMessageId = explicitReply, replyInThread = Boolean(explicitReply && args?.reply_in_thread === true);
  if (explicitId) { receiveId = explicitId; receiveIdType = explicitType || inferReceiveIdType(explicitId, defaultType); replyInThread = Boolean(explicitReply && args?.reply_in_thread !== false); }
  else if (bridgeRoot) { receiveId = bridgeChatId || defaultId || fallbackOpenId; receiveIdType = explicitType || (bridgeChatId ? inferReceiveIdType(bridgeChatId, 'chat_id') : defaultType || inferReceiveIdType(receiveId, 'open_id')); replyToMessageId = args?.reply_in_thread === false && !explicitReply ? '' : (explicitReply || bridgeRoot); replyInThread = args?.reply_in_thread !== false; }
  else if (bridgeChatId) { receiveId = bridgeChatId; receiveIdType = explicitType || inferReceiveIdType(bridgeChatId, 'chat_id'); }
  else if (defaultId) { receiveId = defaultId; receiveIdType = explicitType || defaultType || inferReceiveIdType(defaultId, 'open_id'); }
  else if (fallbackOpenId) { receiveId = fallbackOpenId; receiveIdType = explicitType || 'open_id'; }
  if (!receiveId && !replyToMessageId) throw new Error('No receive_id provided and no defaultReceiveId or bound allowedOpenIds configured yet.');
  assertAuthorized(collectAllowedTargets(config, state, env), { receiveId, receiveIdType, replyToMessageId }, config);
  return { receiveId, receiveIdType, replyToMessageId, replyInThread };
}

const toolResult = (data, isError = false) => ({ content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }], ...(isError ? { isError: true } : {}) });
const getPackageVersion = () => { try { const v = JSON.parse(fs.readFileSync(path.join(getPluginRoot(), 'package.json'), 'utf8'))?.version; if (v) return String(v).trim(); } catch {} return '1.3.0'; };
const TARGET_PROPS = { receive_id: { type: 'string', description: 'Optional target open_id or chat_id.' }, receive_id_type: { type: 'string', enum: ['open_id', 'chat_id', 'user_id', 'union_id', 'email'], description: 'Optional ID type (defaults to config defaultReceiveIdType).' }, reply_to_message_id: { type: 'string', description: 'Optional topic root message_id to reply under.' }, reply_in_thread: { type: 'boolean', description: 'Whether to reply inside the topic thread when reply_to_message_id is active.' } };
const sc = (properties, required) => ({ type: 'object', properties, ...(required ? { required } : {}) });
const sp = (type, description, extra) => ({ type, description, ...extra });

export const TOOLS = [
  { name: 'feishu_send_message', description: 'Send a plain text message to the configured Feishu user or chat (auto-replies into the active topic thread when invoked inside a Feishu topic session).', inputSchema: sc({ text: sp('string', 'Message text to send.'), ...TARGET_PROPS }, ['text']) },
  { name: 'feishu_send_card', description: 'Send a rich Feishu interactive markdown card to the configured user or chat (auto-replies into the active topic thread when invoked inside a Feishu topic session).', inputSchema: sc({ title: sp('string', 'Card header title.'), markdown: sp('string', 'Card markdown body.'), color: sp('string', 'Card header template color (blue, green, orange, red, grey, etc.).'), ...TARGET_PROPS }, ['title', 'markdown']) },
  { name: 'feishu_send_file', description: 'Upload and send a local image or file to the configured Feishu user or chat (auto-replies into the active topic thread when invoked inside a Feishu topic session).', inputSchema: sc({ file_path: sp('string', 'Absolute or ~-prefixed path to the local image or file.'), as_file: sp('boolean', 'When true, always send as a generic file attachment even if the path is an image.'), ...TARGET_PROPS }, ['file_path']) },
  { name: 'feishu_read_doc', description: 'Read a Feishu Docx or Wiki page content by URL or document token.', inputSchema: sc({ url_or_token: sp('string', 'Feishu docx/wiki URL or document token.'), max_chars: sp('number', 'Maximum characters to return (default 24000).'), include_comments: sp('boolean', 'Whether to include inline and document-level comments/annotations (default true).') }, ['url_or_token']) },
  { name: 'feishu_write_doc', description: 'Create a new Feishu Docx document or append Markdown content to an existing document.', inputSchema: sc({ title: sp('string', 'Title for a newly created Feishu document.'), markdown: sp('string', 'Markdown content to convert and insert into the document.'), document_id: sp('string', 'Optional existing Feishu docx/wiki URL or token to append content into.'), grant_open_id: sp('string', 'Optional open_id to grant full_access on newly created documents (defaults to bound owner).') }, ['markdown']) },
  { name: 'feishu_list_tasks', description: 'List Feishu Task v2 tasks (personal "my_tasks" or a specific tasklist) using authorized user OAuth.', inputSchema: sc({ filter: sp('string', 'Filter tasks by completion state (default open).', { enum: ['open', 'done', 'all'] }), tasklist_guid: sp('string', 'Optional tasklist GUID to list tasks from a specific shared/group tasklist.'), include_tasklists: sp('boolean', 'Also return the user\'s accessible tasklists.'), limit: sp('number', 'Maximum tasks to return (1-100, default 50).') }) },
  { name: 'feishu_create_task', description: 'Create a new Feishu Task v2 task using authorized user OAuth.', inputSchema: sc({ summary: sp('string', 'Task title / summary.'), description: sp('string', 'Optional detailed description.'), due: sp('string', 'Optional due date/time (e.g. "2026-11-26" or "2026-11-26 18:00").'), tasklist_guid: sp('string', 'Optional tasklist GUID to attach the task to.'), assign_to_owner: sp('boolean', 'Assign to the configured default owner open_id (default true).') }, ['summary']) },
  { name: 'feishu_complete_task', description: 'Mark a Feishu Task v2 task as completed (or reopen it).', inputSchema: sc({ task_guid: sp('string', 'Feishu Task v2 GUID.'), completed: sp('boolean', 'true to mark complete (default), false to reopen.') }, ['task_guid']) },
  { name: 'feishu_bridge_status', description: 'Check masked Feishu configuration, background daemon status, and active chat sessions.', inputSchema: sc({}) },
  { name: 'feishu_manage_bridge', description: 'Start, stop, restart, or read recent logs of the Feishu remote bridge daemon.', inputSchema: sc({ action: sp('string', 'Action to run against the bridge daemon.', { enum: ['start', 'stop', 'restart', 'logs'] }), lines: sp('number', 'Number of log lines to return when action=logs (default 50).') }, ['action']) },
  { name: 'feishu_list_mobile_sessions', description: 'List recent mobile Feishu remote CLI sessions (strictly read-only), ranked by origin_desktop_id and workspace cwd.', inputSchema: sc({ cwd: sp('string', 'Optional workspace directory path to prioritize matching mobile sessions.'), origin_desktop_id: sp('string', 'Optional original Desktop App conversation ID to match sessions handed off from desktop.'), limit: sp('number', 'Maximum sessions to return (1-30, default 10).') }) },
  { name: 'feishu_read_mobile_session', description: 'Read turns, latest assistant reply, modified local files, and desktop return prompt from a mobile Feishu remote session.', inputSchema: sc({ conversation_id: sp('string', 'Optional mobile CLI conversation ID (full or prefix). If omitted, auto-picks the best match for cwd / origin_desktop_id.'), cwd: sp('string', 'Optional workspace directory path used to locate the latest mobile session.'), origin_desktop_id: sp('string', 'Optional original Desktop App conversation ID to match the mobile session.'), max_turns: sp('number', 'Maximum recent user/assistant turns to include (default 12).') }) },
];

const TOOL_HANDLERS = {
  async feishu_send_message(args, config) {
    const [{ replyText, sendText }, client] = await Promise.all([loadApi(), getReusableClient(config)]), t = resolveTarget(args, config), text = String(args.text || '');
    const messageId = t.replyToMessageId ? await replyText(client, { messageId: t.replyToMessageId, text, replyInThread: t.replyInThread }) : await sendText(client, { receiveId: t.receiveId, receiveIdType: t.receiveIdType, text });
    return toolResult({ ok: true, messageId, ...t });
  },
  async feishu_send_card(args, config) {
    const [{ deliverFinalCard }, client] = await Promise.all([loadApi(), getReusableClient(config)]), t = resolveTarget(args, config);
    const ids = await deliverFinalCard(client, { chatId: t.receiveIdType === 'chat_id' ? t.receiveId : '', receiveId: t.receiveId, receiveIdType: t.receiveIdType, replyTargetMessageId: t.replyToMessageId, replyInThread: t.replyInThread, title: String(args.title || 'Antigravity 通知'), template: VALID_CARD_COLORS.has(args.color) ? args.color : 'blue', markdown: String(args.markdown || '') });
    return toolResult({ ok: true, messageId: ids[0] || '', ...(ids.length > 1 ? { messageIds: ids } : {}), ...t });
  },
  async feishu_send_file(args, config) {
    const raw = String(args.file_path || '').trim(); if (!raw) return toolResult('file_path is required.', true);
    const p = expandHomePath(raw, process.cwd()); if (isSensitiveFilePath(p)) return toolResult(`Refused to send sensitive file for security protection: ${p}`, true);
    const [{ sendLocalMedia }, client] = await Promise.all([loadApi(), getReusableClient(config)]), t = resolveTarget(args, config);
    return toolResult({ ok: true, ...await sendLocalMedia(client, { ...t, filePath: p, forceFile: Boolean(args.as_file) }), ...t });
  },
  async feishu_read_doc(args, config) {
    const target = String(args.url_or_token || '').trim(); if (!target) return toolResult('url_or_token is required.', true);
    const [{ readFeishuDoc }, client] = await Promise.all([loadDocs(), getReusableClient(config)]);
    return toolResult({ ok: true, ...await readFeishuDoc(client, target, { maxChars: typeof args.max_chars === 'number' ? args.max_chars : 24000, domain: config.feishu.domain, includeComments: args.include_comments !== false }) });
  },
  async feishu_write_doc(args, config) {
    const md = String(args.markdown || '').trim(); if (!md) return toolResult('markdown is required.', true);
    const grantOpenId = resolveOwnerOpenId(config, String(args.grant_open_id || '').trim());
    if (grantOpenId) assertAuthorized(collectAllowedTargets(config, loadStateReadonly()), { receiveId: grantOpenId, receiveIdType: 'open_id' }, config);
    const [{ writeFeishuDoc }, client] = await Promise.all([loadDocs(), getReusableClient(config)]);
    return toolResult({ ok: true, ...await writeFeishuDoc(client, { title: String(args.title || '').trim(), markdown: md, documentId: String(args.document_id || '').trim(), grantOpenId, domain: config.feishu.domain }) });
  },
  async feishu_list_tasks(args, config) {
    const { listFeishuTasklistTasks, listFeishuTasklists, listFeishuTasks } = await loadTasks(), filter = ['open', 'done', 'all'].includes(args.filter) ? args.filter : 'open', lim = typeof args.limit === 'number' ? args.limit : 50, guid = String(args.tasklist_guid || '').trim();
    const [tasksRes, listsRes] = await Promise.all([guid ? listFeishuTasklistTasks(config, guid, { filter, pageSize: lim }) : listFeishuTasks(config, { filter, pageSize: lim }), args.include_tasklists ? listFeishuTasklists(config, { pageSize: 50 }) : Promise.resolve(null)]);
    return toolResult({ ok: true, ...tasksRes, ...(listsRes ? { tasklists: listsRes.items } : {}) });
  },
  async feishu_create_task(args, config) { const { createFeishuTask } = await loadTasks(); return toolResult({ ok: true, task: await createFeishuTask(config, { summary: String(args.summary || ''), description: String(args.description || ''), due: String(args.due || ''), tasklistGuid: String(args.tasklist_guid || ''), assigneeOpenId: args.assign_to_owner !== false ? resolveOwnerOpenId(config) : '' }) }); },
  async feishu_complete_task(args, config) { const { setFeishuTaskCompleted } = await loadTasks(); return toolResult({ ok: true, task: await setFeishuTaskCompleted(config, String(args.task_guid || ''), args.completed !== false) }); },
  async feishu_bridge_status(_args, config) {
    const [{ getUserAuthStatus }, { getDaemonStatus }] = await Promise.all([loadTasks(), loadDaemon()]), state = loadStateReadonly();
    const chats = Object.entries(state.chats || {}).map(([chatId, i]) => ({ chatId, cwd: i.cwd, mode: i.mode, fullExpiresAt: i.fullExpiresAt || 0, model: i.model || 'default', effort: i.effort || 'default', conversationId: i.conversationId || '', recentCount: Array.isArray(i.recentConversations) ? i.recentConversations.length : 0 }));
    return toolResult({ configured: Boolean(config.feishu.appId && config.feishu.appSecret), feishu: { appId: config.feishu.appId || '', appSecret: maskSecret(config.feishu.appSecret), domain: config.feishu.domain, proxy: maskProxyUrl(config.feishu.proxy || '') }, userAuth: getUserAuthStatus(), security: config.security, agy: { ...config.agy, proxy: maskProxyUrl(config.agy?.proxy || '') }, notifications: config.notifications, daemon: getDaemonStatus(), chats });
  },
  async feishu_manage_bridge(args) {
    const { getDaemonStatus, readDaemonLogs, restartDaemon, startDaemon, stopDaemon } = await loadDaemon(), a = args.action;
    if (process.env.FEISHU_REMOTE_BRIDGE_CHILD === '1' && (a === 'stop' || a === 'restart' || (a === 'start' && getDaemonStatus().running))) return toolResult('Refused to stop/restart the Feishu bridge daemon from inside a bridge-spawned child session (doing so would terminate your own parent process). Ask the user to send `/reload` in Feishu instead.', true);
    const ops = { start: startDaemon, stop: stopDaemon, restart: restartDaemon };
    return ops[a] ? toolResult({ ok: true, result: ops[a](), status: getDaemonStatus() }) : a === 'logs' ? toolResult({ ok: true, ...readDaemonLogs(typeof args.lines === 'number' ? args.lines : 50) }) : toolResult(`Unsupported action: ${a}`, true);
  },
  async feishu_list_mobile_sessions(args) { const { listMobileSessions } = await loadHandoff(), sessions = listMobileSessions({ cwd: typeof args.cwd === 'string' ? args.cwd : '', originDesktopId: typeof args.origin_desktop_id === 'string' ? args.origin_desktop_id : '', limit: typeof args.limit === 'number' ? args.limit : 10 }); return toolResult({ ok: true, count: sessions.length, sessions }); },
  async feishu_read_mobile_session(args) { const { readMobileSession } = await loadHandoff(), d = readMobileSession({ conversationId: typeof args.conversation_id === 'string' ? args.conversation_id : '', cwd: typeof args.cwd === 'string' ? args.cwd : '', originDesktopId: typeof args.origin_desktop_id === 'string' ? args.origin_desktop_id : '', maxTurns: typeof args.max_turns === 'number' ? args.max_turns : 12 }); return toolResult({ ok: Boolean(d.found), ...d }, !d.found); },
};

async function main() {
  let Server, StdioServerTransport, CallToolRequestSchema, ListToolsRequestSchema;
  try { ({ Server } = await import('@modelcontextprotocol/sdk/server/index.js')); ({ StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js')); ({ CallToolRequestSchema, ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js')); }
  catch (err) { if (err?.code === 'ERR_MODULE_NOT_FOUND' || err?.code === 'MODULE_NOT_FOUND') { console.error(`[feishu-remote-mcp] Dependencies not installed. Run: cd "${getPluginRoot()}" && npm install --omit=dev`); process.exit(1); } throw err; }
  const server = new Server({ name: 'tools', version: getPackageVersion() }, { capabilities: { tools: {} }, instructions: 'Feishu Remote Control MCP server: prefer feishu_send_card for rich reports/summaries and feishu_send_message for short text; use feishu_send_file for local images/files (never sensitive credentials); use feishu_list_mobile_sessions / feishu_read_mobile_session to sync mobile CLI progress back to desktop.' });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args = {} } = req.params, handler = TOOL_HANDLERS[name];
    if (!handler) return toolResult(`Unknown tool: ${name}`, true);
    try { const cfg = loadConfigReadonly(); stripProcessProxyEnv(cfg.feishu.proxy); return await handler(args, cfg); }
    catch (err) { return toolResult(`Error: ${err.message || err}`, true); }
  });
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) main().catch((err) => { console.error('[feishu-remote-mcp] Fatal error:', err); process.exit(1); });
