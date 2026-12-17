import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getPluginRoot, loadConfig, loadState, maskProxyUrl, maskSecret, resolveOwnerOpenId, stripProcessProxyEnv } from './lib/config.mjs';
import { expandHomePath } from './lib/io-utils.mjs';
import { isSensitiveFilePath } from './lib/security.mjs';
import { getDaemonStatus, readDaemonLogs, restartDaemon, startDaemon, stopDaemon } from './lib/daemon-ctl.mjs';

let feishuApiPromise;
let feishuDocsPromise;
let feishuTasksPromise;
let mobileHandoffPromise;
let cachedClientKey = '';
let cachedFeishuClient = null;

const loadFeishuApi = () => (feishuApiPromise ||= import('./lib/feishu-api.mjs'));
const loadFeishuDocs = () => (feishuDocsPromise ||= import('./lib/feishu-docs.mjs'));
const loadFeishuTasks = () => (feishuTasksPromise ||= import('./lib/feishu-tasks.mjs'));
const loadMobileHandoff = () => (mobileHandoffPromise ||= import('./lib/mobile-handoff.mjs'));

const VALID_CARD_COLORS = new Set([
  'blue', 'wathet', 'turquoise', 'green', 'yellow', 'orange',
  'red', 'carmine', 'violet', 'purple', 'indigo', 'grey',
]);

function inferReceiveIdType(receiveId, fallback = 'open_id') {
  const id = String(receiveId || '').trim();
  if (id.startsWith('oc_')) return 'chat_id';
  if (id.startsWith('ou_')) return 'open_id';
  if (id.includes('@')) return 'email';
  return fallback || 'open_id';
}

function collectAllowedTargets(config, state, env = process.env) {
  const allowedOpenIds = new Set(
    (Array.isArray(config?.security?.allowedOpenIds) ? config.security.allowedOpenIds : []).map((id) => String(id || '').trim()).filter(Boolean),
  );
  const allowedChatIds = new Set();
  const allowedThreadRootIds = new Set();

  const defaultId = String(config?.notifications?.defaultReceiveId || '').trim();
  const defaultType = inferReceiveIdType(defaultId, config?.notifications?.defaultReceiveIdType || 'open_id');
  if (defaultId) {
    if (defaultType === 'chat_id') allowedChatIds.add(defaultId);
    else if (defaultType === 'open_id') allowedOpenIds.add(defaultId);
  }
  const topicId = String(config?.notifications?.defaultTopicChatId || '').trim();
  if (topicId) allowedChatIds.add(topicId);
  if (state?.lastTopicChatId) allowedChatIds.add(String(state.lastTopicChatId).trim());
  for (const chatId of Object.values(state?.lastP2pChatByOpenId || {})) {
    const clean = String(chatId || '').trim();
    if (clean) allowedChatIds.add(clean);
  }
  for (const key of Object.keys(state?.chats || {})) {
    const [rawBase, rawThread] = String(key || '').split('#');
    const base = String(rawBase || '').trim();
    const threadRoot = String(rawThread || '').trim();
    if (base.startsWith('oc_')) allowedChatIds.add(base);
    else if (base.startsWith('ou_') && allowedOpenIds.has(base)) allowedOpenIds.add(base);
    if (threadRoot) allowedThreadRootIds.add(threadRoot);
  }
  if (env?.FEISHU_REMOTE_BRIDGE_CHILD === '1') {
    const bridgeChatId = String(env.FEISHU_REMOTE_CHAT_ID || '').trim();
    if (bridgeChatId.startsWith('oc_')) allowedChatIds.add(bridgeChatId);
    const bridgeThreadRootId = String(env.FEISHU_REMOTE_THREAD_ROOT_ID || '').trim();
    if (bridgeThreadRootId) allowedThreadRootIds.add(bridgeThreadRootId);
  }
  return { allowedOpenIds, allowedChatIds, allowedThreadRootIds };
}

function assertTargetAuthorized(receiveId, receiveIdType, config, state, env = process.env) {
  if (config?.security?.allowExternalMcpTargets === true) return;
  const { allowedOpenIds, allowedChatIds } = collectAllowedTargets(config, state, env);
  const cleanId = String(receiveId || '').trim();
  if ((receiveIdType === 'open_id' && allowedOpenIds.has(cleanId)) || (receiveIdType === 'chat_id' && allowedChatIds.has(cleanId))) return;
  const configuredDefault = String(config?.notifications?.defaultReceiveId || '').trim();
  if (configuredDefault && cleanId === configuredDefault && receiveIdType === inferReceiveIdType(configuredDefault, config?.notifications?.defaultReceiveIdType || 'open_id')) return;
  throw new Error(`Target ${receiveIdType}:${cleanId} is outside authorized Feishu targets (allowedOpenIds / known chats). Set security.allowExternalMcpTargets=true to override.`);
}

function assertReplyTargetAuthorized(replyToMessageId, config, state, env = process.env) {
  if (config?.security?.allowExternalMcpTargets === true) return;
  const cleanReplyTo = String(replyToMessageId || '').trim();
  if (!cleanReplyTo) return;
  if (collectAllowedTargets(config, state, env).allowedThreadRootIds.has(cleanReplyTo)) return;
  throw new Error(`Reply target message_id:${cleanReplyTo} is outside authorized Feishu topic threads. Set security.allowExternalMcpTargets=true to override.`);
}

async function getReusableClient(config) {
  const { createFeishuClient } = await loadFeishuApi();
  const key = [config?.feishu?.appId || '', config?.feishu?.appSecret || '', config?.feishu?.domain || 'feishu', config?.feishu?.proxy || ''].join('|');
  if (!cachedFeishuClient || cachedClientKey !== key) {
    cachedFeishuClient = createFeishuClient(config, { quiet: true });
    cachedClientKey = key;
  }
  return cachedFeishuClient;
}

export function resolveTarget(args, config, state = loadState(), env = process.env) {
  const isBridgeChild = env?.FEISHU_REMOTE_BRIDGE_CHILD === '1';
  const bridgeChatId = isBridgeChild ? String(env?.FEISHU_REMOTE_CHAT_ID || '').trim() : '';
  const bridgeThreadRootId = isBridgeChild ? String(env?.FEISHU_REMOTE_THREAD_ROOT_ID || '').trim() : '';
  const explicitId = String(args?.receive_id || '').trim();
  const explicitReplyTo = String(args?.reply_to_message_id || '').trim();
  const defaultId = String(config?.notifications?.defaultReceiveId || '').trim();
  const fallbackOpenId = String(config?.security?.allowedOpenIds?.[0] || '').trim();
  const defaultType = config?.notifications?.defaultReceiveIdType || 'open_id';

  let receiveId = '';
  let receiveIdType = 'open_id';
  let replyToMessageId = explicitReplyTo;
  let replyInThread = Boolean(explicitReplyTo && args?.reply_in_thread === true);

  if (explicitId) {
    receiveId = explicitId;
    receiveIdType = String(args?.receive_id_type || '').trim() || inferReceiveIdType(explicitId, defaultType);
    replyInThread = Boolean(explicitReplyTo && args?.reply_in_thread !== false);
  } else if (bridgeThreadRootId) {
    receiveId = bridgeChatId || defaultId || fallbackOpenId;
    receiveIdType = String(args?.receive_id_type || '').trim() || (bridgeChatId ? inferReceiveIdType(bridgeChatId, 'chat_id') : defaultType || inferReceiveIdType(receiveId, 'open_id'));
    replyToMessageId = args?.reply_in_thread === false && !explicitReplyTo ? '' : (explicitReplyTo || bridgeThreadRootId);
    replyInThread = args?.reply_in_thread === false ? false : true;
  } else if (bridgeChatId) {
    receiveId = bridgeChatId;
    receiveIdType = String(args?.receive_id_type || '').trim() || inferReceiveIdType(bridgeChatId, 'chat_id');
  } else if (defaultId) {
    receiveId = defaultId;
    receiveIdType = String(args?.receive_id_type || '').trim() || defaultType || inferReceiveIdType(defaultId, 'open_id');
  } else if (fallbackOpenId) {
    receiveId = fallbackOpenId;
    receiveIdType = String(args?.receive_id_type || '').trim() || 'open_id';
  }

  if (!receiveId && !replyToMessageId) throw new Error('No receive_id provided and no defaultReceiveId or bound allowedOpenIds configured yet.');
  if (receiveId) assertTargetAuthorized(receiveId, receiveIdType, config, state, env);
  if (replyToMessageId) assertReplyTargetAuthorized(replyToMessageId, config, state, env);
  return { receiveId, receiveIdType, replyToMessageId, replyInThread };
}

const toolResult = (data, isError = false) => ({
  content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

function getPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(getPluginRoot(), 'package.json'), 'utf8'));
    if (pkg?.version) return String(pkg.version).trim();
  } catch {}
  return '1.2.0';
}

const TARGET_PROPS = {
  receive_id: { type: 'string', description: 'Optional target open_id or chat_id.' },
  receive_id_type: { type: 'string', enum: ['open_id', 'chat_id', 'user_id', 'union_id', 'email'], description: 'Optional ID type (defaults to config defaultReceiveIdType).' },
  reply_to_message_id: { type: 'string', description: 'Optional topic root message_id to reply under.' },
  reply_in_thread: { type: 'boolean', description: 'Whether to reply inside the topic thread when reply_to_message_id is active.' },
};
const schema = (properties, required) => ({ type: 'object', properties, ...(required ? { required } : {}) });

export const TOOLS = [
  { name: 'feishu_send_message', description: 'Send a plain text message to the configured Feishu user or chat (auto-replies into the active topic thread when invoked inside a Feishu topic session).', inputSchema: schema({ text: { type: 'string', description: 'Message text to send.' }, ...TARGET_PROPS }, ['text']) },
  { name: 'feishu_send_card', description: 'Send a rich Feishu interactive markdown card to the configured user or chat (auto-replies into the active topic thread when invoked inside a Feishu topic session).', inputSchema: schema({ title: { type: 'string', description: 'Card header title.' }, markdown: { type: 'string', description: 'Card markdown body.' }, color: { type: 'string', description: 'Card header template color (blue, green, orange, red, grey, etc.).' }, ...TARGET_PROPS }, ['title', 'markdown']) },
  { name: 'feishu_send_file', description: 'Upload and send a local image or file to the configured Feishu user or chat (auto-replies into the active topic thread when invoked inside a Feishu topic session).', inputSchema: schema({ file_path: { type: 'string', description: 'Absolute or ~-prefixed path to the local image or file.' }, as_file: { type: 'boolean', description: 'When true, always send as a generic file attachment even if the path is an image.' }, ...TARGET_PROPS }, ['file_path']) },
  { name: 'feishu_read_doc', description: 'Read a Feishu Docx or Wiki page content by URL or document token.', inputSchema: schema({ url_or_token: { type: 'string', description: 'Feishu docx/wiki URL or document token.' }, max_chars: { type: 'number', description: 'Maximum characters to return (default 24000).' }, include_comments: { type: 'boolean', description: 'Whether to include inline and document-level comments/annotations (default true).' } }, ['url_or_token']) },
  { name: 'feishu_write_doc', description: 'Create a new Feishu Docx document or append Markdown content to an existing document.', inputSchema: schema({ title: { type: 'string', description: 'Title for a newly created Feishu document.' }, markdown: { type: 'string', description: 'Markdown content to convert and insert into the document.' }, document_id: { type: 'string', description: 'Optional existing Feishu docx/wiki URL or token to append content into.' }, grant_open_id: { type: 'string', description: 'Optional open_id to grant full_access on newly created documents (defaults to bound owner).' } }, ['markdown']) },
  { name: 'feishu_list_tasks', description: 'List Feishu Task v2 tasks (personal "my_tasks" or a specific tasklist) using authorized user OAuth.', inputSchema: schema({ filter: { type: 'string', enum: ['open', 'done', 'all'], description: 'Filter tasks by completion state (default open).' }, tasklist_guid: { type: 'string', description: 'Optional tasklist GUID to list tasks from a specific shared/group tasklist.' }, include_tasklists: { type: 'boolean', description: 'Also return the user\'s accessible tasklists.' }, limit: { type: 'number', description: 'Maximum tasks to return (1-100, default 50).' } }) },
  { name: 'feishu_create_task', description: 'Create a new Feishu Task v2 task using authorized user OAuth.', inputSchema: schema({ summary: { type: 'string', description: 'Task title / summary.' }, description: { type: 'string', description: 'Optional detailed description.' }, due: { type: 'string', description: 'Optional due date/time (e.g. "2026-11-26" or "2026-11-26 18:00").' }, tasklist_guid: { type: 'string', description: 'Optional tasklist GUID to attach the task to.' }, assign_to_owner: { type: 'boolean', description: 'Assign to the configured default owner open_id (default true).' } }, ['summary']) },
  { name: 'feishu_complete_task', description: 'Mark a Feishu Task v2 task as completed (or reopen it).', inputSchema: schema({ task_guid: { type: 'string', description: 'Feishu Task v2 GUID.' }, completed: { type: 'boolean', description: 'true to mark complete (default), false to reopen.' } }, ['task_guid']) },
  { name: 'feishu_bridge_status', description: 'Check masked Feishu configuration, background daemon status, and active chat sessions.', inputSchema: schema({}) },
  { name: 'feishu_manage_bridge', description: 'Start, stop, restart, or read recent logs of the Feishu remote bridge daemon.', inputSchema: schema({ action: { type: 'string', enum: ['start', 'stop', 'restart', 'logs'], description: 'Action to run against the bridge daemon.' }, lines: { type: 'number', description: 'Number of log lines to return when action=logs (default 50).' } }, ['action']) },
  { name: 'feishu_list_mobile_sessions', description: 'List recent mobile Feishu remote CLI sessions (strictly read-only), ranked by origin_desktop_id and workspace cwd.', inputSchema: schema({ cwd: { type: 'string', description: 'Optional workspace directory path to prioritize matching mobile sessions.' }, origin_desktop_id: { type: 'string', description: 'Optional original Desktop App conversation ID to match sessions handed off from desktop.' }, limit: { type: 'number', description: 'Maximum sessions to return (1-30, default 10).' } }) },
  { name: 'feishu_read_mobile_session', description: 'Read turns, latest assistant reply, modified local files, and desktop return prompt from a mobile Feishu remote session.', inputSchema: schema({ conversation_id: { type: 'string', description: 'Optional mobile CLI conversation ID (full or prefix). If omitted, auto-picks the best match for cwd / origin_desktop_id.' }, cwd: { type: 'string', description: 'Optional workspace directory path used to locate the latest mobile session.' }, origin_desktop_id: { type: 'string', description: 'Optional original Desktop App conversation ID to match the mobile session.' }, max_turns: { type: 'number', description: 'Maximum recent user/assistant turns to include (default 12).' } }) },
];

function createMcpServer({ Server, CallToolRequestSchema, ListToolsRequestSchema }) {
  const server = new Server(
    { name: 'tools', version: getPackageVersion() },
    {
      capabilities: { tools: {} },
      instructions: 'Feishu Remote Control MCP server: prefer feishu_send_card for rich reports/summaries and feishu_send_message for short text; use feishu_send_file for local images/files (never sensitive credentials); use feishu_list_mobile_sessions / feishu_read_mobile_session to sync mobile CLI progress back to desktop.',
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;
    try {
      const config = loadConfig();
      stripProcessProxyEnv(config.feishu.proxy);

      if (name === 'feishu_send_message') {
        const [{ replyText, sendText }, client] = await Promise.all([loadFeishuApi(), getReusableClient(config)]);
        const target = resolveTarget(args, config);
        const text = String(args.text || '');
        const messageId = target.replyToMessageId
          ? await replyText(client, { messageId: target.replyToMessageId, text, replyInThread: target.replyInThread })
          : await sendText(client, { receiveId: target.receiveId, receiveIdType: target.receiveIdType, text });
        return toolResult({ ok: true, messageId, ...target });
      }
      if (name === 'feishu_send_card') {
        const [{ deliverFinalCard }, client] = await Promise.all([loadFeishuApi(), getReusableClient(config)]);
        const target = resolveTarget(args, config);
        const msgIds = await deliverFinalCard(client, {
          chatId: target.receiveIdType === 'chat_id' ? target.receiveId : '',
          receiveId: target.receiveId,
          receiveIdType: target.receiveIdType,
          replyTargetMessageId: target.replyToMessageId,
          replyInThread: target.replyInThread,
          title: String(args.title || 'Antigravity 通知'),
          template: VALID_CARD_COLORS.has(args.color) ? args.color : 'blue',
          markdown: String(args.markdown || ''),
        });
        return toolResult({ ok: true, messageId: msgIds[0] || '', ...(msgIds.length > 1 ? { messageIds: msgIds } : {}), ...target });
      }
      if (name === 'feishu_send_file') {
        const rawPath = String(args.file_path || '').trim();
        if (!rawPath) return toolResult('file_path is required.', true);
        const resolvedPath = expandHomePath(rawPath, process.cwd());
        if (isSensitiveFilePath(resolvedPath)) return toolResult(`Refused to send sensitive file for security protection: ${resolvedPath}`, true);
        const [{ sendLocalMedia }, client] = await Promise.all([loadFeishuApi(), getReusableClient(config)]);
        const target = resolveTarget(args, config);
        const sent = await sendLocalMedia(client, { ...target, filePath: resolvedPath, forceFile: Boolean(args.as_file) });
        return toolResult({ ok: true, ...sent, ...target });
      }
      if (name === 'feishu_read_doc') {
        const target = String(args.url_or_token || '').trim();
        if (!target) return toolResult('url_or_token is required.', true);
        const [{ readFeishuDoc }, client] = await Promise.all([loadFeishuDocs(), getReusableClient(config)]);
        return toolResult({
          ok: true,
          ...await readFeishuDoc(client, target, {
            maxChars: typeof args.max_chars === 'number' ? args.max_chars : 24000,
            domain: config.feishu.domain,
            includeComments: args.include_comments !== false,
          }),
        });
      }
      if (name === 'feishu_write_doc') {
        const markdown = String(args.markdown || '').trim();
        if (!markdown) return toolResult('markdown is required.', true);
        const grantOpenId = resolveOwnerOpenId(config, String(args.grant_open_id || '').trim());
        if (grantOpenId) assertTargetAuthorized(grantOpenId, 'open_id', config, loadState());
        const [{ writeFeishuDoc }, client] = await Promise.all([loadFeishuDocs(), getReusableClient(config)]);
        return toolResult({
          ok: true,
          ...await writeFeishuDoc(client, {
            title: String(args.title || '').trim(), markdown,
            documentId: String(args.document_id || '').trim(), grantOpenId, domain: config.feishu.domain,
          }),
        });
      }
      if (name === 'feishu_list_tasks') {
        const { listFeishuTasklistTasks, listFeishuTasklists, listFeishuTasks } = await loadFeishuTasks();
        const filter = ['open', 'done', 'all'].includes(args.filter) ? args.filter : 'open';
        const limit = typeof args.limit === 'number' ? args.limit : 50;
        const tasklistGuid = String(args.tasklist_guid || '').trim();
        const [tasksRes, tasklistsRes] = await Promise.all([
          tasklistGuid ? listFeishuTasklistTasks(config, tasklistGuid, { filter, pageSize: limit }) : listFeishuTasks(config, { filter, pageSize: limit }),
          args.include_tasklists ? listFeishuTasklists(config, { pageSize: 50 }) : Promise.resolve(null),
        ]);
        return toolResult({ ok: true, ...tasksRes, ...(tasklistsRes ? { tasklists: tasklistsRes.items } : {}) });
      }
      if (name === 'feishu_create_task') {
        const { createFeishuTask } = await loadFeishuTasks();
        return toolResult({
          ok: true,
          task: await createFeishuTask(config, {
            summary: String(args.summary || ''), description: String(args.description || ''),
            due: String(args.due || ''), tasklistGuid: String(args.tasklist_guid || ''),
            assigneeOpenId: args.assign_to_owner !== false ? resolveOwnerOpenId(config) : '',
          }),
        });
      }
      if (name === 'feishu_complete_task') {
        const { setFeishuTaskCompleted } = await loadFeishuTasks();
        return toolResult({ ok: true, task: await setFeishuTaskCompleted(config, String(args.task_guid || ''), args.completed !== false) });
      }
      if (name === 'feishu_bridge_status') {
        const [{ getUserAuthStatus }, state] = await Promise.all([loadFeishuTasks(), loadState()]);
        const chats = Object.entries(state.chats || {}).map(([chatId, info]) => ({
          chatId, cwd: info.cwd, mode: info.mode, fullExpiresAt: info.fullExpiresAt || 0,
          model: info.model || 'default', effort: info.effort || 'default',
          conversationId: info.conversationId || '', recentCount: Array.isArray(info.recentConversations) ? info.recentConversations.length : 0,
        }));
        return toolResult({
          configured: Boolean(config.feishu.appId && config.feishu.appSecret),
          feishu: { appId: config.feishu.appId || '', appSecret: maskSecret(config.feishu.appSecret), domain: config.feishu.domain, proxy: maskProxyUrl(config.feishu.proxy || '') },
          userAuth: getUserAuthStatus(), security: config.security, agy: { ...config.agy, proxy: maskProxyUrl(config.agy?.proxy || '') }, notifications: config.notifications, daemon: getDaemonStatus(), chats,
        });
      }
      if (name === 'feishu_manage_bridge') {
        const action = args.action;
        if (process.env.FEISHU_REMOTE_BRIDGE_CHILD === '1' && (action === 'stop' || action === 'restart' || (action === 'start' && getDaemonStatus().running))) {
          return toolResult('Refused to stop/restart the Feishu bridge daemon from inside a bridge-spawned child session (doing so would terminate your own parent process). Ask the user to send `/reload` in Feishu instead.', true);
        }
        if (action === 'start') return toolResult({ ok: true, result: startDaemon(), status: getDaemonStatus() });
        if (action === 'stop') return toolResult({ ok: true, result: stopDaemon(), status: getDaemonStatus() });
        if (action === 'restart') return toolResult({ ok: true, result: restartDaemon(), status: getDaemonStatus() });
        if (action === 'logs') return toolResult({ ok: true, ...readDaemonLogs(typeof args.lines === 'number' ? args.lines : 50) });
        return toolResult(`Unsupported action: ${action}`, true);
      }
      if (name === 'feishu_list_mobile_sessions') {
        const { listMobileSessions } = await loadMobileHandoff();
        const sessions = listMobileSessions({
          cwd: typeof args.cwd === 'string' ? args.cwd : '',
          originDesktopId: typeof args.origin_desktop_id === 'string' ? args.origin_desktop_id : '',
          limit: typeof args.limit === 'number' ? args.limit : 10,
        });
        return toolResult({ ok: true, count: sessions.length, sessions });
      }
      if (name === 'feishu_read_mobile_session') {
        const { readMobileSession } = await loadMobileHandoff();
        const detail = readMobileSession({
          conversationId: typeof args.conversation_id === 'string' ? args.conversation_id : '',
          cwd: typeof args.cwd === 'string' ? args.cwd : '',
          originDesktopId: typeof args.origin_desktop_id === 'string' ? args.origin_desktop_id : '',
          maxTurns: typeof args.max_turns === 'number' ? args.max_turns : 12,
        });
        return toolResult({ ok: Boolean(detail.found), ...detail }, !detail.found);
      }
      return toolResult(`Unknown tool: ${name}`, true);
    } catch (err) {
      return toolResult(`Error: ${err.message || err}`, true);
    }
  });
  return server;
}

async function main() {
  let Server, StdioServerTransport, CallToolRequestSchema, ListToolsRequestSchema;
  try {
    ({ Server } = await import('@modelcontextprotocol/sdk/server/index.js'));
    ({ StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js'));
    ({ CallToolRequestSchema, ListToolsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js'));
  } catch (err) {
    if (err?.code === 'ERR_MODULE_NOT_FOUND' || err?.code === 'MODULE_NOT_FOUND') {
      console.error(`[feishu-remote-mcp] Dependencies not installed. Run: cd "${getPluginRoot()}" && npm install --omit=dev`);
      process.exit(1);
    }
    throw err;
  }
  const server = createMcpServer({ Server, CallToolRequestSchema, ListToolsRequestSchema });
  await server.connect(new StdioServerTransport());
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main().catch((err) => { console.error('[feishu-remote-mcp] Fatal error:', err); process.exit(1); });
}
